import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAILY_CANDLE_ANCHOR_MARKER_KEY,
  openDatabase,
  repairDailyCandleAnchors
} from "../../packages/database/src/index";
import { normalizeCandleStartMs } from "../../packages/market-core/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const IST_DAY_START = Date.parse("2026-01-04T18:30:00Z"); // IST 2026-01-05 00:00
const FYERS_DAILY = Date.parse("2026-01-05T00:00:00Z"); // FYERS-style UTC midnight
const UPSTOX_DAILY = IST_DAY_START; // Upstox-style IST midnight
const INTRADAY = Date.parse("2026-01-05T09:15:00+05:30");

type Sql = ReturnType<typeof openDatabase>["sqlite"];

function seed(sql: Sql, rows: Array<[string, string, number, string, string]>, close = 11): void {
  for (const [canonicalId, interval, tsMs, provider, receivedAt] of rows) {
    sql.query(
      `INSERT INTO historical_candles
       (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
       VALUES (?, ?, ?, 10, 12, 9, ?, 100, 50, ?, ?, ?)`
    ).run(
      canonicalId, interval, tsMs, close, provider,
      JSON.stringify({ source: "provider-rest", provider, receivedAt }),
      receivedAt
    );
  }
}

describe("daily candle IST anchor repair pass", () => {
  test("normalizeCandleStartMs: both provider conventions collapse for 1D/1W/1M; intraday untouched", () => {
    const fyersDaily = Date.parse("2026-01-05T00:00:00Z");
    const upstoxDaily = Date.parse("2026-01-05T00:00:00+05:30"); // IST midnight
    expect(normalizeCandleStartMs(fyersDaily, "1D")).toBe(normalizeCandleStartMs(upstoxDaily, "1D"));
    expect(normalizeCandleStartMs(fyersDaily, "1D")).toBe(Date.parse("2026-01-04T18:30:00Z"));
    // Idempotent.
    expect(normalizeCandleStartMs(normalizeCandleStartMs(fyersDaily, "1D"), "1D")).toBe(Date.parse("2026-01-04T18:30:00Z"));

    const fyersWeekly = Date.parse("2026-01-05T00:00:00Z"); // Monday UTC midnight
    const upstoxWeekly = Date.parse("2026-01-05T00:00:00+05:30"); // Monday IST midnight
    expect(normalizeCandleStartMs(fyersWeekly, "1W")).toBe(normalizeCandleStartMs(upstoxWeekly, "1W"));
    expect(normalizeCandleStartMs(fyersWeekly, "1W")).toBe(Date.parse("2026-01-04T18:30:00Z")); // Monday IST

    const fyersMonthly = Date.parse("2026-02-01T00:00:00Z");
    const upstoxMonthly = Date.parse("2026-02-01T00:00:00+05:30");
    expect(normalizeCandleStartMs(fyersMonthly, "1M")).toBe(normalizeCandleStartMs(upstoxMonthly, "1M"));
    expect(normalizeCandleStartMs(fyersMonthly, "1M")).toBe(Date.parse("2026-01-31T18:30:00Z")); // Feb 1 IST

    const intraday = Date.parse("2026-01-05T09:15:00+05:30");
    expect(normalizeCandleStartMs(intraday, "5m")).toBe(intraday);
  });

  test("re-anchors UTC-midnight daily rows and merges same-period duplicates (first observation wins)", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      seed(handle.sqlite, [
        ["cat-A", "1D", FYERS_DAILY, "FYERS", "2026-01-06T10:00:00.000Z"],
        ["cat-A", "1D", UPSTOX_DAILY, "UPSTOX", "2026-01-06T11:00:00.000Z"],
        ["cat-A", "5m", INTRADAY, "UPSTOX", "2026-01-06T12:00:00.000Z"],
        ["cat-B", "1D", FYERS_DAILY, "FYERS", "2026-01-06T10:00:00.000Z"]
      ]);
      const result = repairDailyCandleAnchors(handle.sqlite);
      expect(result.skipped).toBe(false);
      expect(result.updated).toBe(1); // cat-B relocated, no collision
      expect(result.mergedDuplicates).toBe(1); // cat-A merged onto the earlier row
      const catA = handle.sqlite.query("SELECT ts_ms, provider FROM historical_candles WHERE canonical_id = 'cat-A' AND interval = '1D'").all();
      expect(catA).toEqual([{ ts_ms: IST_DAY_START, provider: "FYERS" }]); // earlier observation kept
      const catB = handle.sqlite.query("SELECT ts_ms FROM historical_candles WHERE canonical_id = 'cat-B' AND interval = '1D'").all();
      expect(catB).toEqual([{ ts_ms: IST_DAY_START }]);
      const intraday = handle.sqlite.query("SELECT ts_ms FROM historical_candles WHERE interval = '5m'").all();
      expect(intraday).toEqual([{ ts_ms: INTRADAY }]); // intraday untouched
      const marker = handle.sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(DAILY_CANDLE_ANCHOR_MARKER_KEY);
      expect(marker).not.toBeNull();
      // Second call is a marker-gated no-op.
      const second = repairDailyCandleAnchors(handle.sqlite);
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("marker-exists");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("no-op without a marker when nothing needs repair (later-restored DB still repaired)", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      const result = repairDailyCandleAnchors(handle.sqlite);
      expect(result.skipped).toBe(false);
      expect(result.reason).toBe("nothing-to-repair");
      const marker = handle.sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(DAILY_CANDLE_ANCHOR_MARKER_KEY);
      expect(marker).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("equal received_at ties break deterministically on provider id regardless of insert order", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      const T = "2026-01-06T10:00:00.000Z";
      // Insert the lexicographically LARGER provider first: the tie-break must
      // still keep FYERS (< UPSTOX) on equal received_at.
      seed(handle.sqlite, [
        ["cat-C", "1D", IST_DAY_START, "UPSTOX", T],
        ["cat-C", "1D", FYERS_DAILY, "FYERS", T]
      ]);
      const result = repairDailyCandleAnchors(handle.sqlite);
      expect(result.mergedDuplicates).toBe(1);
      const kept = handle.sqlite.query("SELECT ts_ms, provider FROM historical_candles WHERE canonical_id = 'cat-C'").all();
      expect(kept).toEqual([{ ts_ms: IST_DAY_START, provider: "FYERS" }]);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("merging preserves the rejected observation as a CONFLICT note (equal received_at included)", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      const T = "2026-01-06T10:00:00.000Z";
      // Equal received_at: tie-break keeps FYERS. The UPSTOX row (close 77)
      // is deleted, so its values must survive in conflict metadata.
      seed(handle.sqlite, [["cat-C", "1D", IST_DAY_START, "UPSTOX", T]], 77);
      seed(handle.sqlite, [["cat-C", "1D", FYERS_DAILY, "FYERS", T]], 99);
      const result = repairDailyCandleAnchors(handle.sqlite);
      expect(result.mergedDuplicates).toBe(1);
      expect(result.conflictNotesWritten).toBe(1);
      const kept = handle.sqlite.query("SELECT ts_ms, provider, close FROM historical_candles WHERE canonical_id = 'cat-C'").all();
      expect(kept).toEqual([{ ts_ms: IST_DAY_START, provider: "FYERS", close: 99 }]);
      const notes = handle.sqlite.query(
        "SELECT provider, range_start_ms, kind, reason_json FROM candle_range_notes WHERE canonical_id = 'cat-C'"
      ).all() as Array<{ provider: string; range_start_ms: number; kind: string; reason_json: string }>;
      expect(notes.length).toBe(1);
      expect(notes[0]!.provider).toBe("UPSTOX"); // the rejected observation's provider
      expect(notes[0]!.kind).toBe("CONFLICT");
      expect(notes[0]!.range_start_ms).toBe(IST_DAY_START);
      const reason = JSON.parse(notes[0]!.reason_json) as { stored: { close: number }; competing: { close: number }; competingProvider: string; storedProvider: string };
      expect(reason.storedProvider).toBe("FYERS");
      expect(reason.stored.close).toBe(99);
      expect(reason.competingProvider).toBe("UPSTOX");
      expect(reason.competing.close).toBe(77);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("table-absent upgrade paths are a no-op without a marker", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      handle.sqlite.exec("DROP TABLE historical_candles");
      const result = repairDailyCandleAnchors(handle.sqlite);
      expect(result.skipped).toBe(false);
      expect(result.reason).toBe("table-absent");
      const marker = handle.sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(DAILY_CANDLE_ANCHOR_MARKER_KEY);
      expect(marker).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

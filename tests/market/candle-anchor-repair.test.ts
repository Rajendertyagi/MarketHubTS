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

interface SeedValues { open?: number; high?: number; low?: number; close?: number; volume?: number | null; oi?: number | null }

function seed(sql: Sql, rows: Array<[string, string, number, string, string]>, values: SeedValues = {}): void {
  const v = { open: 10, high: 12, low: 9, close: 11, volume: 100, oi: 50, ...values };
  for (const [canonicalId, interval, tsMs, provider, receivedAt] of rows) {
    sql.query(
      `INSERT INTO historical_candles
       (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      canonicalId, interval, tsMs, v.open, v.high, v.low, v.close, v.volume, v.oi, provider,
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
      seed(handle.sqlite, [["cat-C", "1D", IST_DAY_START, "UPSTOX", T]], { open: 70, high: 80, low: 60, close: 77, volume: 700, oi: 7 });
      seed(handle.sqlite, [["cat-C", "1D", FYERS_DAILY, "FYERS", T]], { open: 90, high: 100, low: 80, close: 99, volume: 900, oi: 9 });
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
      const reason = JSON.parse(notes[0]!.reason_json) as {
        storedProvider: string; stored: Record<string, number>;
        competingProvider: string; competing: Record<string, number>;
      };
      expect(reason.storedProvider).toBe("FYERS");
      // Full OHLCV of the kept row is preserved, not only close.
      expect(reason.stored).toEqual({ open: 90, high: 100, low: 80, close: 99, volume: 900, oi: 9 });
      expect(reason.competingProvider).toBe("UPSTOX");
      expect(reason.competing).toEqual({ open: 70, high: 80, low: 60, close: 77, volume: 700, oi: 7 });
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("repeated merges on the same note key preserve every rejected observation in history", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      const T0 = "2026-01-06T09:00:00.000Z";
      const T1 = "2026-01-06T10:00:00.000Z";
      const T2 = "2026-01-06T11:00:00.000Z";
      // Existing canonical row wins (earliest). Two FYERS rows at different raw
      // timestamps normalize onto it, so the same UPSTOX-keyed note is updated
      // twice: the first reject's values must not be overwritten away.
      seed(handle.sqlite, [["cat-D", "1D", IST_DAY_START, "UPSTOX", T0]], { close: 50 });
      seed(handle.sqlite, [["cat-D", "1D", FYERS_DAILY, "FYERS", T1]], { close: 60 });
      seed(handle.sqlite, [["cat-D", "1D", Date.parse("2026-01-05T06:00:00Z"), "FYERS", T2]], { close: 70 });
      const result = repairDailyCandleAnchors(handle.sqlite);
      expect(result.mergedDuplicates).toBe(2);
      const note = handle.sqlite.query(
        "SELECT reason_json FROM candle_range_notes WHERE canonical_id = 'cat-D' AND kind = 'CONFLICT'"
      ).get() as { reason_json: string };
      const reason = JSON.parse(note.reason_json) as { competingHistory?: Array<{ close: number }> };
      expect(reason.competingHistory?.map((c) => c.close)).toEqual([60, 70]);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("repository-shaped prior note is carried into competingHistory", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      const T0 = "2026-01-06T09:00:00.000Z";
      const T1 = "2026-01-06T10:00:00.000Z";
      seed(handle.sqlite, [["cat-E", "1D", IST_DAY_START, "UPSTOX", T0]], { close: 50 });
      // A note in the repository upsert's shape (not the repair's history shape).
      handle.sqlite.query(
        `INSERT INTO candle_range_notes
         (canonical_id, interval, provider, range_start_ms, kind, range_end_ms, reason_code, reason_json, requested_at, updated_at)
         VALUES ('cat-E', '1D', 'FYERS', ?, 'CONFLICT', ?, NULL, ?, ?, ?)`
      ).run(
        IST_DAY_START, IST_DAY_START,
        JSON.stringify({ storedProvider: "UPSTOX", stored: { close: 50 }, competingProvider: "FYERS", competing: { close: 55 }, tsMs: IST_DAY_START }),
        T0, T0
      );
      seed(handle.sqlite, [["cat-E", "1D", FYERS_DAILY, "FYERS", T1]], { close: 60 });
      repairDailyCandleAnchors(handle.sqlite);
      const note = handle.sqlite.query(
        "SELECT reason_json FROM candle_range_notes WHERE canonical_id = 'cat-E' AND kind = 'CONFLICT'"
      ).get() as { reason_json: string };
      const reason = JSON.parse(note.reason_json) as { competingHistory?: Array<{ close: number; provider?: string }> };
      expect(reason.competingHistory?.map((c) => c.close)).toEqual([55, 60]);
      expect(reason.competingHistory?.[0]?.provider).toBe("FYERS");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("identical observations merge without a CONFLICT note", () => {
    const dir = mkdtempSync(join(tmpdir(), "candle-anchor-"));
    const handle = openDatabase({ dbPath: join(dir, "c.sqlite"), migrate: true });
    try {
      const T = "2026-01-06T10:00:00.000Z";
      seed(handle.sqlite, [["cat-I", "1D", IST_DAY_START, "UPSTOX", T]], { close: 42 });
      seed(handle.sqlite, [["cat-I", "1D", FYERS_DAILY, "FYERS", T + "1"]]);
      // Make both rows identical in market values.
      handle.sqlite.query("UPDATE historical_candles SET open=10, high=12, low=9, close=42, volume=100, oi=50 WHERE canonical_id='cat-I'").run();
      const result = repairDailyCandleAnchors(handle.sqlite);
      expect(result.mergedDuplicates).toBe(1);
      expect(result.conflictNotesWritten).toBe(0); // identical values: no fabricated conflict
      const notes = handle.sqlite.query("SELECT COUNT(*) AS n FROM candle_range_notes WHERE canonical_id='cat-I'").get() as { n: number };
      expect(notes.n).toBe(0);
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

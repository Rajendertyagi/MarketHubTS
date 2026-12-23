import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactProvenanceJson,
  decodeProvenanceJson,
  parseCandleProvenance,
  provenanceSchema,
  type Provenance
} from "../../packages/contracts/src/index";
import { CandleRepository, openDatabase } from "../../packages/database/src/index";
import type { HistoricalCandle } from "../../packages/contracts/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const FULL: Provenance = {
  source: "provider-rest",
  provider: "UPSTOX",
  receivedAt: "2026-12-12T09:15:00.000Z",
  notes: "REST retrieval; not a streaming observation"
};

describe("P2 provenance compaction", () => {
  test("round-trips every required field through the compact form", () => {
    const compact = compactProvenanceJson(FULL);
    expect(compact).not.toBe(JSON.stringify(FULL));
    expect(decodeProvenanceJson(compact)).toEqual(FULL);
  });

  test("compact form is materially smaller than the legacy full JSON", () => {
    const legacy = JSON.stringify(FULL);
    const compact = compactProvenanceJson(FULL);
    // Short keys + epoch timestamps + dictionary-coded note/provider.
    expect(legacy.length).toBeGreaterThan(compact.length + 60);
  });

  test("legacy full JSON rows stay readable (no migration)", () => {
    const legacy = JSON.stringify(FULL);
    expect(parseCandleProvenance(legacy)).toEqual(FULL);
    expect(decodeProvenanceJson(legacy)).toEqual(FULL);
  });

  test("all optional provenance fields survive the round trip", () => {
    const rich: Provenance = {
      source: "UPSTOX_BOD_MASTER",
      provider: "FYERS",
      sourceObservedAt: "2026-12-01T00:00:00.000Z",
      receivedAt: "2026-12-01T00:00:01.000Z",
      syncedAt: "2026-12-01T00:00:02.000Z",
      sourceVersion: "fixture-v1",
      effectiveFrom: "2026-12-01T00:00:03.000Z",
      effectiveTo: "2026-12-02T00:00:03.000Z",
      notes: "custom note kept literally"
    };
    expect(decodeProvenanceJson(compactProvenanceJson(rich))).toEqual(rich);
  });

  test("unknown provider/note values are stored literally, never lost", () => {
    const odd: Provenance = { source: "some-source", provider: "FYERS", notes: "a note not in the dictionary" };
    const compact = compactProvenanceJson(odd);
    expect(decodeProvenanceJson(compact)).toEqual(odd);
  });

  test("invalid stored JSON degrades without throwing on read", () => {
    expect(parseCandleProvenance("{not json")).toEqual({ source: "unknown" });
    expect(parseCandleProvenance("{}")).toEqual({ source: "unknown" });
    expect(parseCandleProvenance(JSON.stringify({ source: "kept" }))).toEqual({ source: "kept" });
  });

  test("encode validates against the shared schema", () => {
    expect(() => compactProvenanceJson({ source: "" } as Provenance)).toThrow();
    expect(provenanceSchema.safeParse(FULL).success).toBe(true);
  });

  test("repository writes the compact form and reads both forms back", () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-provenance-"));
    const handle = openDatabase({ dbPath: join(dir, "p.sqlite"), migrate: true });
    try {
      const repo = new CandleRepository(handle.db, handle.sqlite);
      const candle: HistoricalCandle = {
        canonicalId: "v1|NSE|EQ|EQ|CODE:SBIN", interval: "1D",
        tsMs: Date.parse("2026-12-01T00:00:00+05:30"),
        open: 100, high: 102, low: 99, close: 101, volume: 5, oi: null,
        provider: "UPSTOX", provenance: FULL, receivedAtMs: Date.parse(FULL.receivedAt!)
      };
      repo.upsertCandles([candle]);
      const raw = handle.sqlite.query("SELECT provenance_json FROM historical_candles").get() as { provenance_json: string };
      expect(raw.provenance_json.startsWith('{"v":1')).toBe(true);
      expect(raw.provenance_json.length).toBeLessThan(JSON.stringify(FULL).length);
      // Existing readers get the expanded schema-valid object back.
      expect(repo.getCandles(candle.canonicalId, "1D", candle.tsMs, candle.tsMs)[0]!.provenance).toEqual(FULL);

      // A legacy full-JSON row (written before P2) is still readable.
      handle.sqlite.query(
        `INSERT INTO historical_candles
         (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
         VALUES (?, '1D', ?, 1, 2, 0.5, 1.5, 1, NULL, 'FYERS', ?, '2026-01-01T00:00:00.000Z')`
      ).run(candle.canonicalId, candle.tsMs + 86_400_000, JSON.stringify({ source: "provider-feed", provider: "FYERS", receivedAt: "2026-01-01T00:00:00.000Z" }));
      const legacyRow = repo.getCandles(candle.canonicalId, "1D", candle.tsMs + 86_400_000, candle.tsMs + 86_400_000)[0]!;
      expect(legacyRow.provenance.source).toBe("provider-feed");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

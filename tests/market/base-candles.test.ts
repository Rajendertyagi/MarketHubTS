import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isBaseCandleInterval,
  isDerivedCandleInterval,
  derivationSourceInterval,
  type HistoricalCandle,
  type ProviderId
} from "../../packages/contracts/src/index";
import {
  baseRetentionCutoffs,
  classifyCandleFinalization,
  defaultBackfillRange,
  isCanonicalHistoryInterval
} from "../../packages/market-core/src/index";
import { CandleRepository, openDatabase } from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const CANON = "v1|NSE|EQ|EQ|CODE:SBIN";
const TS = Date.parse("2026-01-07T09:15:00+05:30");
const ELIGIBLE = new Set<ProviderId>(["UPSTOX"]);

function candle(over: Partial<HistoricalCandle> = {}): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1m", tsMs: TS,
    open: 100, high: 102, low: 99, close: 101, volume: 10, oi: null,
    provider: "UPSTOX",
    provenance: { source: "provider-rest", provider: "UPSTOX", receivedAt: "2026-01-07T03:46:00.000Z" },
    receivedAtMs: Date.parse("2026-01-07T03:46:00.000Z"),
    ...over
  };
}

describe("P2 base interval and finalization policy (pure)", () => {
  test("base vs derived classification and derivation source", () => {
    expect(isBaseCandleInterval("1m")).toBe(true);
    expect(isBaseCandleInterval("1D")).toBe(true);
    expect(isBaseCandleInterval("5m")).toBe(false);
    expect(isDerivedCandleInterval("1W")).toBe(true);
    expect(derivationSourceInterval("5m")).toBe("1m");
    expect(derivationSourceInterval("60m")).toBe("1m");
    expect(derivationSourceInterval("1W")).toBe("1D");
    expect(derivationSourceInterval("1M")).toBe("1D");
    expect(derivationSourceInterval("1m")).toBeNull();
    expect(derivationSourceInterval("1D")).toBeNull();
    expect(isCanonicalHistoryInterval("1m")).toBe(true);
    expect(isCanonicalHistoryInterval("15m")).toBe(false);
  });

  test("only eligible-provider final REST may be considered", () => {
    expect(classifyCandleFinalization({ incoming: candle(), existing: null, eligibleProviders: ELIGIBLE })).toBe("INSERT");
    expect(classifyCandleFinalization({
      incoming: candle({ provenance: { source: "provider-feed", provider: "UPSTOX" } }),
      existing: null, eligibleProviders: ELIGIBLE
    })).toBe("REJECT_NOT_FINAL");
    expect(classifyCandleFinalization({
      incoming: candle({ provisional: true }), existing: null, eligibleProviders: ELIGIBLE
    })).toBe("REJECT_NOT_FINAL");
    expect(classifyCandleFinalization({
      incoming: candle({ provider: "FYERS", provenance: { source: "provider-rest", provider: "FYERS" } }),
      existing: null, eligibleProviders: ELIGIBLE
    })).toBe("REJECT_INELIGIBLE_PROVIDER");
    expect(classifyCandleFinalization({
      incoming: candle({ high: 90 }), existing: null, eligibleProviders: ELIGIBLE
    })).toBe("REJECT_INVALID");
    expect(classifyCandleFinalization({
      incoming: candle(), existing: null, eligibleProviders: ELIGIBLE,
      session: { openMs: TS + 60_000, closeMs: TS + 120_000 }
    })).toBe("REJECT_OUT_OF_SESSION");
  });

  test("first write wins, provisional same-provider replaced, everything else conflicts", () => {
    const existingFinal = candle({ close: 101 });
    expect(classifyCandleFinalization({ incoming: candle({ close: 101 }), existing: existingFinal, eligibleProviders: ELIGIBLE })).toBe("UNCHANGED");
    expect(classifyCandleFinalization({ incoming: candle({ close: 101.5, high: 103 }), existing: existingFinal, eligibleProviders: ELIGIBLE })).toBe("CONFLICT");
    const existingProvisional = candle({
      close: 100,
      provenance: { source: "provider-feed", provider: "UPSTOX" }
    });
    expect(classifyCandleFinalization({ incoming: candle({ close: 101 }), existing: existingProvisional, eligibleProviders: ELIGIBLE })).toBe("REPLACE_PROVISIONAL");
    // Cross-provider is never a replacement, even from a final source.
    const fyersFinal = candle({ provider: "FYERS", close: 200, high: 201, low: 99, provenance: { source: "provider-rest", provider: "FYERS" } });
    expect(classifyCandleFinalization({
      incoming: fyersFinal, existing: existingProvisional, eligibleProviders: new Set<ProviderId>(["UPSTOX", "FYERS"])
    })).toBe("CONFLICT");
  });

  test("retention: 1m capped at 365 days, 1D indefinite, nothing without owner settings", () => {
    const now = Date.parse("2026-06-01T00:00:00Z");
    expect(baseRetentionCutoffs(now, undefined)).toEqual({});
    expect(baseRetentionCutoffs(now, 30)).toEqual({ "1m": now - 30 * 86_400_000 });
    expect(baseRetentionCutoffs(now, 999)).toEqual({ "1m": now - 365 * 86_400_000 });
    expect(baseRetentionCutoffs(now, 30)["1D"]).toBeUndefined();
  });

  test("documented bootstrap windows: 30 days 1m, 1 year 1D", () => {
    const now = Date.parse("2026-06-01T00:00:00Z");
    expect(defaultBackfillRange("1m", now)).toEqual({ fromMs: now - 30 * 86_400_000, toMs: now });
    expect(defaultBackfillRange("1D", now)).toEqual({ fromMs: now - 365 * 86_400_000, toMs: now });
  });
});

describe("P2 finalization in the candle repository", () => {
  function withRepo(fn: (repo: CandleRepository, sqlite: ReturnType<typeof openDatabase>["sqlite"]) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "mh-finalize-"));
    const handle = openDatabase({ dbPath: join(dir, "f.sqlite"), migrate: true });
    try {
      fn(new CandleRepository(handle.db, handle.sqlite), handle.sqlite);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  }

  test("provisional candles are never persisted", () => {
    withRepo((repo, sqlite) => {
      const result = repo.upsertCandles([candle({ provisional: true })]);
      expect(result.rejectedProvisional).toBe(1);
      expect(result.inserted).toBe(0);
      expect((sqlite.query("SELECT COUNT(*) AS n FROM historical_candles").get() as { n: number }).n).toBe(0);
    });
  });

  test("a non-final-provenance base-interval row is never inserted", () => {
    withRepo((repo, sqlite) => {
      const count = (): number => (sqlite.query("SELECT COUNT(*) AS n FROM historical_candles").get() as { n: number }).n;
      const feed = (): HistoricalCandle["provenance"] => ({ source: "provider-feed", provider: "UPSTOX" });
      // The plain import path and the finalize path both refuse non-final base rows.
      const plain = repo.upsertCandles([candle({ provenance: feed() })]);
      expect(plain.rejectedProvisional).toBe(1);
      expect(plain.inserted).toBe(0);
      const finalized = repo.upsertCandles([candle({ provenance: feed() })], { finalize: true });
      expect(finalized.rejectedProvisional).toBe(1);
      expect(finalized.inserted).toBe(0);
      expect(count()).toBe(0);
      // Legacy derived-interval imports keep the previous behaviour.
      expect(repo.upsertCandles([candle({ interval: "5m", provenance: feed() })]).inserted).toBe(1);
      expect(count()).toBe(1);
    });
  });

  test("a final REST row replaces a provisional same-provider row (no cross-provider)", () => {
    withRepo((repo, sqlite) => {
      sqlite.query(
        `INSERT INTO historical_candles
         (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
         VALUES (?, '1m', ?, 100, 102, 99, 100, 10, NULL, 'UPSTOX', ?, '2026-01-07T03:45:00.000Z')`
      ).run(CANON, TS, JSON.stringify({ source: "provider-feed", provider: "UPSTOX" }));
      const result = repo.upsertCandles([candle({ close: 101 })], { finalize: true });
      expect(result.finalized).toBe(1);
      const rows = repo.getCandles(CANON, "1m", TS, TS);
      expect(rows.length).toBe(1);
      expect(rows[0]!.close).toBe(101);
      expect(rows[0]!.provenance.source).toBe("provider-rest");
    });
  });

  test("a conflicting final row keeps the original and records a discrepancy note", () => {
    withRepo((repo) => {
      repo.upsertCandles([candle({ close: 101 })], { finalize: true });
      const result = repo.upsertCandles([candle({ close: 150, high: 151, low: 99, receivedAtMs: Date.parse("2026-01-07T04:00:00.000Z") })], { finalize: true });
      expect(result.conflicts).toBe(1);
      expect(repo.getCandles(CANON, "1m", TS, TS)[0]!.close).toBe(101); // original kept
      const notes = repo.getRangeNotes(CANON, "1m", 0, Number.MAX_SAFE_INTEGER);
      const conflict = notes.find((n) => n.kind === "CONFLICT")!;
      const detail = JSON.parse(conflict.reasonJson) as Record<string, unknown>;
      expect(detail.storedProvider).toBe("UPSTOX");
      expect(detail.storedSource).toBe("provider-rest");
      expect(detail.competingSource).toBe("provider-rest");
      expect(detail.resolution).toBe("KEPT_ORIGINAL_FOR_OWNER_REPAIR");
    });
  });

  test("cross-provider final rows never overwrite", () => {
    withRepo((repo) => {
      repo.upsertCandles([candle({ close: 101 })], { finalize: true });
      const result = repo.upsertCandles([candle({
        provider: "FYERS", close: 200, high: 201, low: 99,
        provenance: { source: "provider-rest", provider: "FYERS" }
      })], { finalize: true });
      expect(result.conflicts).toBe(1);
      expect(repo.getCandles(CANON, "1m", TS, TS)[0]!.provider).toBe("UPSTOX");
      expect(repo.getCandles(CANON, "1m", TS, TS)[0]!.close).toBe(101);
    });
  });

  test("baseOnly refuses derived-interval writes and keeps legacy rows untouched", () => {
    withRepo((repo, sqlite) => {
      sqlite.query(
        `INSERT INTO historical_candles
         (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
         VALUES (?, '5m', ?, 1, 2, 0.5, 1.5, 1, NULL, 'UPSTOX', '{"source":"provider-rest","provider":"UPSTOX"}', '2026-01-01T00:00:00.000Z')`
      ).run(CANON, TS);
      const result = repo.upsertCandles([candle({ interval: "5m" })], { baseOnly: true });
      expect(result.rejectedDerived).toBe(1);
      expect(result.inserted).toBe(0);
      // The legacy row is preserved (never deleted by retirement).
      expect((sqlite.query("SELECT COUNT(*) AS n FROM historical_candles WHERE interval='5m'").get() as { n: number }).n).toBe(1);
    });
  });

  test("rejects structurally invalid final rows", () => {
    withRepo((repo) => {
      const result = repo.upsertCandles([candle({ high: 90 })], { finalize: true });
      expect(result.rejectedInvalid).toBe(1);
      expect(repo.getCandles(CANON, "1m", TS, TS).length).toBe(0);
    });
  });
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CandleRangeRequest, HistoricalCandle, HistoricalSyncConfig, ProviderId
} from "../../packages/contracts/src/index";
import { IST_OFFSET_MS, istDateString, istDayStartMs } from "../../packages/contracts/src/index";
import { AppSettings, CandleRepository, openDatabase, SqliteCatalogRepository } from "../../packages/database/src/index";
import { HistoricalCandleService, assessGaps, type HistoricalProvider, type HistoricalFetchOutcome } from "../../packages/market-core/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const CANON = "v1|NSE|EQ|EQ|CODE:SBIN";
const DAY = 24 * 60 * 60 * 1000;

function candle(tsMs: number, close: number, provider: ProviderId = "UPSTOX"): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1D", tsMs, open: close - 1, high: close + 1, low: close - 2, close,
    volume: 100, oi: null, provider,
    provenance: { source: "provider-rest", provider, receivedAt: new Date(tsMs).toISOString() },
    receivedAtMs: tsMs
  };
}

class FakeProvider implements HistoricalProvider {
  calls: CandleRangeRequest[] = [];
  constructor(readonly id: ProviderId, private readonly candles: HistoricalCandle[] = [], private readonly error?: string) {}
  async fetchCandles(request: CandleRangeRequest): Promise<HistoricalFetchOutcome> {
    this.calls.push(request);
    if (this.error) throw new Error(this.error);
    return { candles: this.candles.filter((c) => c.tsMs >= request.fromMs && c.tsMs <= request.toMs) };
  }
}

function harness(providers: HistoricalProvider[]) {
  const dir = mkdtempSync(join(tmpdir(), "mh-historical-"));
  const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
  const candles = new CandleRepository(handle.db, handle.sqlite);
  const settings = new AppSettings(handle.db);
  const service = new HistoricalCandleService({ candles, settings, providers, now: () => Date.parse("2026-06-01T00:00:00.000Z") });
  return { dir, handle, candles, settings, service };
}

function request(overrides: Partial<CandleRangeRequest> = {}): CandleRangeRequest {
  return { canonicalId: CANON, interval: "1D", fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-31T00:00:00Z"), ...overrides };
}

describe("HistoricalCandleService", () => {
  test("disjoint coverage: two fetched windows leave an approximate gap, no fabricated candle", async () => {
    const jan1 = Date.parse("2026-01-01T00:00:00Z");
    const jan20 = Date.parse("2026-01-20T00:00:00Z");
    const p = new FakeProvider("UPSTOX", [candle(jan1, 100), candle(jan20, 110)]);
    const h = harness([p]);
    try {
      // IST-aligned daily range: canonical daily starts are exchange-local, so
      // a UTC-midnight start would exclude the first IST day's candle.
      await h.service.fetchOnDemand(request({ fromMs: istDayStartMs(jan1) }));
      const gaps = h.service.getCoverage(request());
      expect(gaps.length).toBeGreaterThan(0);
      expect(gaps.every((g) => g.basis === "WEEKDAY_ONLY" && g.confirmed === false)).toBe(true);
      expect(h.candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(2); // no fabricated candles
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("out-of-range provider candles are neither returned nor persisted", async () => {
    // A provider that ignores the requested window (e.g. date-only Upstox
    // params returning a full day for a 1-hour request) must not leak
    // out-of-range candles into the result or the store. The service
    // filters every provider outcome to [fromMs, toMs] inclusive on
    // candle-start tsMs before upsert/return.
    const jan1 = Date.parse("2026-01-01T00:00:00Z");
    const jan15 = Date.parse("2026-01-15T00:00:00Z");
    const jan31 = Date.parse("2026-01-31T00:00:00Z");
    const unfiltered: HistoricalProvider = {
      id: "UPSTOX",
      async fetchCandles() {
        return { candles: [
          candle(Date.parse("2025-12-31T00:00:00Z"), 90),
          candle(jan1, 100),
          candle(jan15, 110),
          candle(jan31, 120),
          candle(Date.parse("2026-02-01T00:00:00Z"), 130)
        ] };
      }
    };
    const h = harness([unfiltered]);
    try {
      const result = await h.service.fetchOnDemand(request({ fromMs: istDayStartMs(jan1) }));
      const expected = [jan1, jan15, jan31].map((ts) => istDayStartMs(ts));
      expect(result.candles.map((c) => c.tsMs)).toEqual(expected);
      const stored = h.candles.getCandles(CANON, "1D", 0, 9999999999999);
      expect(stored.map((c) => c.tsMs)).toEqual(expected);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("daily candles from both providers normalize to one exchange-local timestamp per IST date", async () => {
    // FYERS stamps daily candles at UTC midnight of the trading date; Upstox
    // at IST midnight. Same IST trading date must collapse to ONE canonical
    // timestamp (IST day start), not two rows that never conflict.
    const tradingDate = "2026-01-05";
    const fyersTs = Date.parse(`${tradingDate}T00:00:00Z`); // FYERS-style
    const upstoxTs = istDayStartMs(Date.parse(`${tradingDate}T00:00:00Z`)); // Upstox-style
    expect(fyersTs).not.toBe(upstoxTs);
    const expected = istDayStartMs(Date.parse(`${tradingDate}T12:00:00Z`));
    const fyers = new FakeProvider("FYERS", [candle(fyersTs, 100, "FYERS")]);
    const upstox = new FakeProvider("UPSTOX", [candle(upstoxTs, 200, "UPSTOX")]);
    const h = harness([fyers, upstox]);
    try {
      const result = await h.service.fetchOnDemand(request({ routingMode: "PREFER" }));
      const returnedForDate = result.candles.filter(
        (c) => c.interval === "1D" && new Date(c.tsMs + IST_OFFSET_MS).toISOString().startsWith(tradingDate)
      );
      expect(returnedForDate.length).toBe(1);
      expect(returnedForDate[0]!.tsMs).toBe(expected);
      expect(returnedForDate[0]!.close).toBe(100); // first write (FYERS) preserved
      const stored = h.candles.getCandles(CANON, "1D", expected, expected);
      expect(stored.length).toBe(1);
      expect(result.conflicts).toBeGreaterThanOrEqual(1);
      // No duplicate trading dates anywhere in the returned series.
      const dayKeys = result.candles.map((c) => istDateString(c.tsMs));
      expect(new Set(dayKeys).size).toBe(dayKeys.length);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("intraday candle timestamps are not re-anchored", async () => {
    const ts = Date.parse("2026-01-05T09:15:00+05:30");
    const p = new FakeProvider("UPSTOX", [{ ...candle(ts, 100), interval: "5m" }]);
    const h = harness([p]);
    try {
      const result = await h.service.fetchOnDemand(request({ interval: "5m" }));
      expect(result.candles.map((c) => c.tsMs)).toEqual([ts]);
      expect(h.candles.getCandles(CANON, "5m", ts, ts).length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("within-response collapsed duplicates with differing values are counted as conflicts", async () => {
    // Two raw timestamps that normalize to the same IST day with different
    // closes: one candle is kept, the disagreement is counted, never dropped.
    const fyersTs = Date.parse("2026-01-05T00:00:00Z");
    const laterSameDay = Date.parse("2026-01-05T03:00:00Z");
    const p = new FakeProvider("FYERS", [candle(fyersTs, 100, "FYERS"), candle(laterSameDay, 200, "FYERS")]);
    const h = harness([p]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.candles.length).toBe(1);
      expect(result.candles[0]!.close).toBe(100);
      expect(result.conflicts).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("fetch result returns one canonical persisted candle per timestamp, conflicts reported not duplicated", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const fyers = new FakeProvider("FYERS", [candle(ts, 100, "FYERS")]);
    const upstox = new FakeProvider("UPSTOX", [candle(ts, 200, "UPSTOX")]);
    const h = harness([fyers, upstox]);
    try {
      // PREFER keeps the legacy merge-all comparison this test exercises;
      // AUTO resolves the range after the first successful provider.
      const result = await h.service.fetchOnDemand(request({ routingMode: "PREFER" }));
      expect(result.candles.length).toBe(1);
      expect(result.candles[0]!.tsMs).toBe(istDayStartMs(ts));
      expect(result.candles[0]!.close).toBe(100); // persisted first-write value
      expect(result.conflicts).toBe(1);
      const stored = h.candles.getCandles(CANON, "1D", istDayStartMs(ts), istDayStartMs(ts));
      expect(stored.length).toBe(1);
      expect(stored[0]!.close).toBe(100);
      // The rejected observation is preserved in conflict metadata instead.
      const notes = h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999);
      expect(notes.some((n) => n.kind === "CONFLICT")).toBe(true);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("fetch result is not truncated at the store page limit for large ranges", async () => {
    // Read-back must page through the store (default page 5000) so a large
    // request returns every persisted candle, not only the first page.
    const h = harness([new FakeProvider("UPSTOX", [])]);
    const base = Date.parse("2025-01-01T00:00:00Z");
    const total = 5001;
    try {
      h.handle.sqlite.exec("BEGIN IMMEDIATE");
      const stmt = h.handle.sqlite.query(
        `INSERT INTO historical_candles
         (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
         VALUES (?, '5m', ?, 10, 12, 9, 11, 100, 50, 'UPSTOX', '{"source":"provider-rest","provider":"UPSTOX","receivedAt":"2026-01-01T00:00:00.000Z"}', '2026-01-01T00:00:00.000Z')`
      );
      for (let i = 0; i < total; i++) stmt.run(CANON, base + i * 60_000);
      h.handle.sqlite.exec("COMMIT");
      const result = await h.service.fetchOnDemand(request({
        interval: "5m",
        fromMs: base,
        toMs: base + (total - 1) * 60_000
      }));
      expect(result.candles.length).toBe(total);
      expect(new Set(result.candles.map((c) => c.tsMs)).size).toBe(total);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("single-day IST request keeps the provider daily candle stamped UTC midnight", async () => {
    // End-to-end boundary: a provider returns the raw UTC-midnight candle
    // (no pre-normalization window filter), the service normalizes it to the
    // IST start (== toMs) and keeps it.
    const day = Date.parse("2026-01-05T00:00:00+05:30");
    const passthrough: HistoricalProvider = {
      id: "FYERS",
      async fetchCandles() { return { candles: [candle(Date.parse("2026-01-05T00:00:00Z"), 100, "FYERS")] }; }
    };
    const h = harness([passthrough]);
    try {
      const result = await h.service.fetchOnDemand(request({ fromMs: day, toMs: day }));
      expect(result.candles.map((c) => c.tsMs)).toEqual([day]);
      expect(h.candles.getCandles(CANON, "1D", day, day).length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("abort stops the provider loop and is not reported as a provider error", async () => {
    const controller = new AbortController();
    let secondCalls = 0;
    const aborting: HistoricalProvider = {
      id: "FYERS",
      async fetchCandles() { controller.abort(); return { candles: [] }; }
    };
    const second: HistoricalProvider = {
      id: "UPSTOX",
      async fetchCandles() { secondCalls++; return { candles: [] }; }
    };
    const h = harness([aborting, second]);
    try {
      await expect(h.service.fetchOnDemand(request(), { signal: controller.signal })).rejects.toThrow(/abort/i);
      expect(secondCalls).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("a provider deferral is recorded as DEFERRED, not converted to REQUEST_ERROR", async () => {
    const deferred = Object.assign(new Error("RATE_GATE_DEFERRED: WINDOW_CAP"), { code: "RATE_GATE_DEFERRED" });
    const deferring: HistoricalProvider = {
      id: "FYERS",
      async fetchCandles() { throw deferred; }
    };
    const h = harness([deferring]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.providerOutcomes).toEqual([{ provider: "FYERS", outcome: "DEFERRED" }]);
      expect(result.unavailable.length).toBe(0); // not a provider error
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0); // no negative cache
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("a busy write permit propagates instead of becoming a provider report", async () => {
    const p = new FakeProvider("FYERS", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const h = harness([p]);
    const original = h.candles.upsertCandles.bind(h.candles);
    try {
      h.candles.upsertCandles = (() => {
        throw Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
      }) as typeof h.candles.upsertCandles;
      await expect(h.service.fetchOnDemand(request())).rejects.toMatchObject({ code: "CATALOG_WRITE_BUSY" });
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0); // not negative-cached
    } finally {
      h.candles.upsertCandles = original;
      closeDatabaseHandle(h.handle);
      removeTempDir(h.dir);
    }
  });

  test("auth failures set a typed authRequired flag (not a silent no-data result)", async () => {
    const expiring: HistoricalProvider = {
      id: "FYERS",
      async fetchCandles() { throw new Error("FYERS_TOKEN_EXPIRED: FYERS access token expired (daily 06:30 IST)"); }
    };
    const h = harness([expiring]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.authRequired).toBe(true);
      expect(result.candles.length).toBe(0);
      // Not persisted as a permanent UNAVAILABLE note (REQUEST_ERROR only).
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("a provider timeout (AbortError without caller abort) falls through, not cancels the request", async () => {
    const timingOut: HistoricalProvider = {
      id: "FYERS",
      async fetchCandles() { throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" }); }
    };
    let upstoxCalls = 0;
    const upstox: HistoricalProvider = {
      id: "UPSTOX",
      async fetchCandles() { upstoxCalls++; return { candles: [candle(Date.parse("2026-01-05T00:00:00Z"), 100, "UPSTOX")] }; }
    };
    const h = harness([timingOut, upstox]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(upstoxCalls).toBe(1); // fallback proceeded
      expect(result.candles.length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("provider outcomes are classified per provider for the scheduler", async () => {
    const noData: HistoricalProvider = { id: "FYERS", async fetchCandles() { return { candles: [], noData: true }; } };
    const failing: HistoricalProvider = { id: "UPSTOX", async fetchCandles() { throw new Error("upstream 500"); } };
    const h = harness([noData, failing]);
    try {
      const result = await h.service.fetchOnDemand(request());
      const byProvider = Object.fromEntries((result.providerOutcomes ?? []).map((o) => [o.provider, o.outcome]));
      expect(byProvider.FYERS).toBe("NO_DATA");
      expect(byProvider.UPSTOX).toBe("TRANSIENT");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("a later provider's deferral never discards an earlier provider's fetched candles", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const persisted = new FakeProvider("FYERS", [candle(ts, 100, "FYERS")]);
    const deferred: HistoricalProvider = {
      id: "UPSTOX",
      async fetchCandles() { throw Object.assign(new Error("RATE_GATE_DEFERRED: WINDOW_CAP"), { code: "RATE_GATE_DEFERRED" }); }
    };
    const h = harness([persisted, deferred]);
    try {
      const result = await h.service.fetchOnDemand(request({ routingMode: "PREFER" }));
      expect(result.candles.length).toBe(1);
      expect(result.providerOutcomes).toEqual([
        { provider: "FYERS", outcome: "PERSISTED" },
        { provider: "UPSTOX", outcome: "DEFERRED" }
      ]);
      expect(h.candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(1); // persisted, not discarded
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("alternate provider fills a gap; original UNAVAILABLE note retained; no overwrite", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const a = new FakeProvider("UPSTOX", [], "ENTITLEMENT_REQUIRED"); // WP4: explicit adapter marker
    const b = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
    const h = harness([a, b]);
    try {
      const result = await h.service.fetchOnDemand(request({ routingMode: "PREFER" }));
      // WP 4B-1a: deterministic ProviderId order (FYERS < UPSTOX), not registration order.
      expect(result.providersTried).toEqual(["FYERS", "UPSTOX"]);
      expect(result.candles.length).toBe(1);
      expect(result.candles[0]!.provider).toBe("FYERS");
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).some((n) => n.kind === "UNAVAILABLE" && n.reasonCode === "ENTITLEMENT")).toBe(true);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("transient throttle is not stored as a permanent UNAVAILABLE note", async () => {
    const p = new FakeProvider("UPSTOX", [], "HTTP 429 rate limited");
    const h = harness([p]);
    try {
      await h.service.fetchOnDemand(request());
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("gap basis by interval: daily/weekly/monthly/intraday", () => {
    const h = harness([]);
    try {
      const daily = h.service.getCoverage(request({ interval: "1D" }));
      expect(daily.every((g) => g.basis === "WEEKDAY_ONLY" && g.confirmed === false)).toBe(true);
      const weekly = h.service.getCoverage(request({ interval: "1W" }));
      expect(weekly.every((g) => g.basis === "WEEKLY_BUCKET" && g.confirmed === false)).toBe(true);
      const monthly = h.service.getCoverage(request({ interval: "1M" }));
      expect(monthly.every((g) => g.basis === "MONTHLY_BUCKET" && g.confirmed === false)).toBe(true);
      const intraday = h.service.getCoverage(request({ interval: "60m" }));
      expect(intraday.every((g) => g.basis === "SESSION_UNKNOWN" && g.confirmed === false)).toBe(true);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("weekends are excluded from daily candidate gaps", () => {
    const h = harness([]);
    try {
      const gaps = h.service.getCoverage(request({ fromMs: Date.parse("2026-01-03T00:00:00Z"), toMs: Date.parse("2026-01-04T00:00:00Z") })); // Sat/Sun
      expect(gaps.length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("India-local calendar: Monday just after midnight IST is a weekday candidate", () => {
    // 2026-01-05T00:00:30+05:30 = 2026-01-04T18:30:30Z (Sunday in UTC, Monday in IST)
    const mondayIst = Date.parse("2026-01-04T18:30:30.000Z");
    const gaps = assessGaps(request({ fromMs: mondayIst, toMs: mondayIst + 1000 }), []);
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.basis).toBe("WEEKDAY_ONLY");
    expect(gaps[0]!.confirmed).toBe(false);
  });

  test("India-local calendar: Saturday and Sunday IST are excluded from daily candidates", () => {
    // Sat 2026-01-03 00:30 IST = Fri 2026-01-02 19:00Z; Sun 2026-01-04 12:00 IST = 06:30Z
    const satIst = Date.parse("2026-01-02T19:00:00.000Z");
    const sunIst = Date.parse("2026-01-04T06:30:00.000Z");
    expect(assessGaps(request({ fromMs: satIst, toMs: satIst + 1000 }), []).length).toBe(0);
    expect(assessGaps(request({ fromMs: sunIst, toMs: sunIst + 1000 }), []).length).toBe(0);
  });

  test("India-local weekly and monthly buckets use IST calendar boundaries", () => {
    // 2026-02-01T00:30 IST = 2026-01-31T19:00Z (January in UTC, February in IST).
    // Start before the IST month boundary so the February bucket is not clipped.
    const monthly = assessGaps(request({
      interval: "1M",
      fromMs: Date.parse("2026-01-31T18:00:00.000Z"), // 2026-01-31 23:30 IST
      toMs: Date.parse("2026-01-31T19:00:00.000Z")  // 2026-02-01 00:30 IST
    }), []);
    expect(monthly.length).toBe(2); // January + February buckets
    expect(monthly.every((g) => g.basis === "MONTHLY_BUCKET" && g.confirmed === false)).toBe(true);
    expect(monthly[1]!.fromMs).toBe(Date.parse("2026-01-31T18:30:00.000Z")); // 2026-02-01 00:00 IST

    // 2026-01-05 (Monday) 01:00 IST = 2026-01-04 19:30Z (Sunday in UTC).
    // Start before the IST week boundary so the Monday bucket is not clipped.
    const weekly = assessGaps(request({
      interval: "1W",
      fromMs: Date.parse("2026-01-04T18:00:00.000Z"), // 2026-01-04 23:30 IST (Sunday)
      toMs: Date.parse("2026-01-04T19:30:00.000Z")  // 2026-01-05 01:00 IST (Monday)
    }), []);
    expect(weekly.length).toBe(2); // Sunday's week + Monday's week
    expect(weekly.every((g) => g.basis === "WEEKLY_BUCKET" && g.confirmed === false)).toBe(true);
    expect(weekly[1]!.fromMs).toBe(Date.parse("2026-01-04T18:30:00.000Z")); // Monday 00:00 IST
  });

  test("on-demand fetch never reads or mutates sync config", async () => {
    const p = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const h = harness([p]);
    try {
      const config: HistoricalSyncConfig = {
        id: "cfg-1", canonicalId: CANON, interval: "1D", enabled: true,
        dateRangeJson: null, scheduleJson: null, providerPolicyJson: null,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
      };
      // No config is written to the repository; on-demand must still work.
      await h.service.fetchOnDemand(request());
      const rows = h.handle.sqlite.query("SELECT COUNT(*) AS n FROM historical_sync_configs").get() as { n: number };
      expect(rows.n).toBe(0);
      expect(config.id).toBe("cfg-1");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("first-write-wins and explicit refresh through the service", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const p = new FakeProvider("UPSTOX", [candle(ts, 100)]);
    const h = harness([p]);
    try {
      await h.service.fetchOnDemand(request());
      expect(h.candles.getCandles(CANON, "1D", istDayStartMs(ts), istDayStartMs(ts))[0]!.close).toBe(100);
      const refreshed = candle(istDayStartMs(ts), 110);
      refreshed.receivedAtMs = ts + 1000; // strictly newer than the stored row
      expect(h.candles.upsertCandles([refreshed], { refresh: true }).refreshed).toBe(1);
      expect(h.candles.getCandles(CANON, "1D", istDayStartMs(ts), istDayStartMs(ts))[0]!.close).toBe(110);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("a partial-range UNAVAILABLE note does not suppress the fetchable remainder", async () => {
    const p = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-20T00:00:00Z"), 110)]);
    const h = harness([p]);
    try {
      // Note covers only Jan 1-5; the request spans Jan 1-31, so the provider
      // must still be attempted for the fetchable remainder.
      h.candles.addRangeNote({
        canonicalId: CANON, interval: "1D", provider: "UPSTOX",
        rangeStartMs: Date.parse("2026-01-01T00:00:00Z"), kind: "UNAVAILABLE",
        rangeEndMs: Date.parse("2026-01-05T00:00:00Z"), reasonCode: "NO_DATA",
        reasonJson: "{}", requestedAtMs: 1, updatedAtMs: 1
      });
      const result = await h.service.fetchOnDemand(request());
      expect(result.providersTried).toEqual(["UPSTOX"]);
      expect(p.calls.length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("a provider with an existing permanent UNAVAILABLE note is not retried", async () => {
    const a = new FakeProvider("UPSTOX", [], "ENTITLEMENT_REQUIRED");
    const b = new FakeProvider("FYERS", [candle(Date.parse("2026-01-05T00:00:00Z"), 105, "FYERS")]);
    const h = harness([a, b]);
    try {
      const first = await h.service.fetchOnDemand(request({ routingMode: "PREFER" }));
      // WP 4B-1a: deterministic ProviderId order (FYERS < UPSTOX).
      expect(first.providersTried).toEqual(["FYERS", "UPSTOX"]);
      expect(a.calls.length).toBe(1);

      // Second call for the same range: UPSTOX has a permanent note, so it is
      // skipped; FYERS is still attempted (alternate fill remains available).
      const second = await h.service.fetchOnDemand(request({ routingMode: "PREFER" }));
      expect(second.providersTried).toEqual(["FYERS"]);
      expect(a.calls.length).toBe(1); // not retried
      expect(b.calls.length).toBe(2);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("explicit provider no_data is recorded as an authoritative NO_DATA note", async () => {
    const noDataProvider: HistoricalProvider = {
      id: "FYERS",
      fetchCandles: async () => ({ candles: [], noData: true })
    };
    const h = harness([noDataProvider]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.candles.length).toBe(0);
      expect(result.unavailable.some((u) => u.reasonCode === "NO_DATA" && u.provider === "FYERS")).toBe(true);
      const notes = h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999);
      expect(notes.some((n) => n.kind === "UNAVAILABLE" && n.reasonCode === "NO_DATA")).toBe(true);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("no preference: FYERS NO_DATA first (deterministic order), UPSTOX fills, NO_DATA note retained", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const fyersNoData: HistoricalProvider = {
      id: "FYERS",
      fetchCandles: async () => ({ candles: [], noData: true })
    };
    const upstox = new FakeProvider("UPSTOX", [candle(ts, 100, "UPSTOX")]);
    // Registration order reversed on purpose: deterministic ProviderId order
    // (FYERS < UPSTOX), not array order, must decide who is tried first.
    const h = harness([upstox, fyersNoData]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.providersTried).toEqual(["FYERS", "UPSTOX"]);
      expect(result.candles.length).toBe(1);
      expect(result.candles[0]!.provider).toBe("UPSTOX");
      expect(result.candles[0]!.close).toBe(100);
      expect(result.unavailable.some((u) => u.reasonCode === "NO_DATA" && u.provider === "FYERS")).toBe(true);
      // Alternate fill does not erase the original provider's NO_DATA note.
      const notes = h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999);
      expect(notes.some((n) => n.kind === "UNAVAILABLE" && n.reasonCode === "NO_DATA" && n.provider === "FYERS")).toBe(true);
      expect(h.candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("runSync applies the saved provider preference without a fixed priority", async () => {
    const upstox = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const fyers = new FakeProvider("FYERS", [candle(Date.parse("2026-01-06T00:00:00Z"), 101, "FYERS")]);
    const h = harness([upstox, fyers]); // caller order: UPSTOX first
    try {
      const config: HistoricalSyncConfig = {
        id: "cfg-1", canonicalId: CANON, interval: "1D", enabled: true,
        dateRangeJson: JSON.stringify({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-31T00:00:00.000Z" }),
        providerPolicyJson: JSON.stringify({ preferredProvider: "FYERS" }),
        scheduleJson: null,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
      };
      const result = await h.service.runSync(config);
      expect(result.providersTried[0]).toBe("FYERS"); // saved preference wins
      expect(result.providersTried).toContain("UPSTOX"); // fallback retained
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("runSync refuses without explicit bounds instead of an implicit 30-day range", async () => {
    const p = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const h = harness([p]);
    try {
      const config: HistoricalSyncConfig = {
        id: "cfg-1", canonicalId: CANON, interval: "1D", enabled: true,
        dateRangeJson: JSON.stringify({ from: "not-a-date", to: "also-invalid" }),
        scheduleJson: null, providerPolicyJson: null,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
      };
      const result = await h.service.runSync(config);
      expect(result.skipped).toBe(true);
      expect(result.reason).toBe("INITIAL_BACKFILL_REQUIRED");
      expect(result.retryable).toBe(false);
      expect(p.calls.length).toBe(0); // no invented range reached the provider
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("generic 422 invalid input is reported but not persisted as a DATE_LIMIT note", async () => {
    const badInput: HistoricalProvider = {
      id: "FYERS",
      fetchCandles: async () => { throw new Error("REQUEST_SPECIFIC_422"); }
    };
    const h = harness([badInput]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.unavailable.some((u) => u.reasonCode === "REQUEST_ERROR")).toBe(true);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  // WP2: FYERS generic 422 (bare FYERS_HTTP_422 + structured detail) must
  // never classify DATE_LIMIT via RANGE/INTERVAL words in the detail.
  test("WP2: FYERS 422 'invalid range parameter' is REQUEST_ERROR with no permanent note; detail retained in report", async () => {
    const provider: HistoricalProvider = {
      id: "FYERS",
      fetchCandles: async () => {
        throw Object.assign(new Error("FYERS_HTTP_422"), { detail: "invalid range parameter" });
      }
    };
    const h = harness([provider]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.unavailable[0]!.detail).toContain("invalid range parameter");
      expect(result.providerOutcomes).toEqual([{ provider: "FYERS", outcome: "TRANSIENT" }]);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("WP2: FYERS 422 'invalid interval value' is REQUEST_ERROR with no permanent note; detail retained in report", async () => {
    const provider: HistoricalProvider = {
      id: "FYERS",
      fetchCandles: async () => {
        throw Object.assign(new Error("FYERS_HTTP_422"), { detail: "invalid interval value" });
      }
    };
    const h = harness([provider]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.unavailable[0]!.detail).toContain("invalid interval value");
      expect(result.providerOutcomes).toEqual([{ provider: "FYERS", outcome: "TRANSIENT" }]);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("WP3: FYERS 422 adversarial messages are REQUEST_ERROR with no permanent note; detail retained in report", async () => {
    for (const detail of [
      "invalid range parameter; maximum length is 100 characters",
      "unsupported range parameter with max length 10",
      "date range exceeds limit",
      "maximum range exceeded"
    ]) {
      const provider: HistoricalProvider = {
        id: "FYERS",
        fetchCandles: async () => {
          throw Object.assign(new Error("FYERS_HTTP_422"), { detail });
        }
      };
      const h = harness([provider]);
      try {
        const result = await h.service.fetchOnDemand(request());
        expect(result.unavailable, detail).toHaveLength(1);
        expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
        expect(result.unavailable[0]!.detail).toContain(detail);
        expect(result.providerOutcomes).toEqual([{ provider: "FYERS", outcome: "TRANSIENT" }]);
        expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
      } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
    }
  });

  test("WP2: RANGE_ENDS_IN_INCOMPLETE_CANDLE is non-permanent REQUEST_ERROR with no DATE_LIMIT note", async () => {
    const provider: HistoricalProvider = {
      id: "FYERS",
      fetchCandles: async () => { throw new Error("RANGE_ENDS_IN_INCOMPLETE_CANDLE"); }
    };
    const h = harness([provider]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.providerOutcomes).toEqual([{ provider: "FYERS", outcome: "TRANSIENT" }]);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("WP2: Upstox UNSUPPORTED_INTERVAL / UNSUPPORTED_EXPIRED_INTERVAL are non-permanent REQUEST_ERROR with no DATE_LIMIT note", async () => {
    for (const message of ["UNSUPPORTED_INTERVAL:7m", "UNSUPPORTED_EXPIRED_INTERVAL:1M"]) {
      const provider: HistoricalProvider = {
        id: "UPSTOX",
        fetchCandles: async () => { throw new Error(message); }
      };
      const h = harness([provider]);
      try {
        const result = await h.service.fetchOnDemand(request());
        expect(result.unavailable).toHaveLength(1);
        expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
        expect(result.providerOutcomes).toEqual([{ provider: "UPSTOX", outcome: "TRANSIENT" }]);
        expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
      } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
    }
  });

  // WP4: ENTITLEMENT is classified only on the explicit marker thrown by
  // adapter code on HTTP 403. Provider-controlled text (numeric 403 codes, a
  // bare ENTITLEMENT substring, PLUS) is never classified as permanent
  // entitlement. NO_DATA remains a legacy substring (tracked).
  test("WP4: explicit ENTITLEMENT_REQUIRED marker is ENTITLEMENT (permanent note)", async () => {
    const provider = new FakeProvider("UPSTOX", [], "ENTITLEMENT_REQUIRED");
    const h = harness([provider]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.reasonCode).toBe("ENTITLEMENT");
      expect(result.providerOutcomes).toEqual([{ provider: "UPSTOX", outcome: "PERMANENT" }]);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).some(
        (n) => n.kind === "UNAVAILABLE" && n.reasonCode === "ENTITLEMENT"
      )).toBe(true);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("WP4: 403 text without the marker is REQUEST_ERROR with no permanent note", async () => {
    for (const message of ["FYERS_ERROR_-403", "HTTP 403-ish text"]) {
      const provider = new FakeProvider("FYERS", [], message);
      const h = harness([provider]);
      try {
        const result = await h.service.fetchOnDemand(request());
        expect(result.unavailable, message).toHaveLength(1);
        expect(result.unavailable[0]!.reasonCode, message).toBe("REQUEST_ERROR");
        expect(result.providerOutcomes, message).toEqual([{ provider: "FYERS", outcome: "TRANSIENT" }]);
        expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length, message).toBe(0);
      } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
    }
  });

  test("WP4: bare ENTITLEMENT substring is not the marker: REQUEST_ERROR, no permanent note", async () => {
    // The exact text that used to classify as entitlement: marker-only narrowing.
    const provider = new FakeProvider("UPSTOX", [], "ENTITLEMENT denied");
    const h = harness([provider]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.providerOutcomes).toEqual([{ provider: "UPSTOX", outcome: "TRANSIENT" }]);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("WP4: PLUS alone in text is REQUEST_ERROR, not entitlement", async () => {
    const provider = new FakeProvider("UPSTOX", [], "PLUS subscription required");
    const h = harness([provider]);
    try {
      const result = await h.service.fetchOnDemand(request());
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.providerOutcomes).toEqual([{ provider: "UPSTOX", outcome: "TRANSIENT" }]);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("canonical-ID-only request resolves active catalog mapping before provider call", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const p = new FakeProvider("UPSTOX", [candle(ts, 100)]);
    const h = harness([p]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles,
        settings: h.settings,
        providers: [p],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async (canonicalId: string) => canonicalId === CANON
            ? [{ provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: "NSE_EQ|INE002A01018", status: "ACTIVE" }]
            : []
        } as any
      });
      const result = await service.fetchOnDemand(request());
      expect(p.calls.length).toBe(1);
      expect(p.calls[0]!.nativeIdentifier).toBe("NSE_EQ|INE002A01018");
      expect(p.calls[0]!.canonicalId).toBe(CANON);
      expect(result.providersTried).toEqual(["UPSTOX"]);
      expect(result.candles.length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("missing or inactive catalog mapping fails closed with no adapter call", async () => {
    const p = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const fyers = new FakeProvider("FYERS", [candle(Date.parse("2026-01-06T00:00:00Z"), 101, "FYERS")]);
    const h = harness([p, fyers]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles,
        settings: h.settings,
        providers: [p, fyers],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [
            { provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: "NSE_EQ|X", status: "INACTIVE" }
          ]
        } as any
      });
      const result = await service.fetchOnDemand(request());
      expect(p.calls.length).toBe(0);
      expect(fyers.calls.length).toBe(0);
      expect(result.providersTried).toEqual([]);
      expect(result.candles.length).toBe(0);
      expect(result.unavailable).toHaveLength(2);
      expect(result.unavailable.every((u) => u.reasonCode === "REQUEST_ERROR")).toBe(true);
      expect(result.unavailable.every((u) => u.detail === "No active catalog mapping for provider")).toBe(true);
      expect(h.candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  // --- WP 4B-1a: order-independent provider selection ---
  test("reversed registration order produces identical selection and results (no preference)", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const run = async (order: "UPSTOX_FIRST" | "FYERS_FIRST") => {
      const upstox = new FakeProvider("UPSTOX", [candle(ts, 100, "UPSTOX")]);
      const fyers = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
      const providers = order === "UPSTOX_FIRST" ? [upstox, fyers] : [fyers, upstox];
      const h = harness(providers);
      try {
        const result = await h.service.fetchOnDemand(request({ routingMode: "PREFER" }));
        return {
          providersTried: result.providersTried,
          providers: result.candles.map((c) => c.provider),
          closes: result.candles.map((c) => c.close)
        };
      } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
    };
    const a = await run("UPSTOX_FIRST");
    const b = await run("FYERS_FIRST");
    expect(a).toEqual(b);
    // Deterministic ProviderId order: FYERS before UPSTOX regardless of registration.
    expect(a.providersTried).toEqual(["FYERS", "UPSTOX"]);
  });

  test("explicit preference still wins first with fallback, in either registration order", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    for (const reversed of [false, true]) {
      const upstox = new FakeProvider("UPSTOX", [candle(ts, 100, "UPSTOX")]);
      const fyers = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
      const h = harness(reversed ? [fyers, upstox] : [upstox, fyers]);
      try {
        const result = await h.service.fetchOnDemand(request({ provider: "UPSTOX" }));
        expect(result.providersTried).toEqual(["UPSTOX", "FYERS"]); // preference first, fallback retained
      } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
    }
  });

  test("preference provider failing falls back to the other provider and reports both tried", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const upstox = new FakeProvider("UPSTOX", [], "ENTITLEMENT_REQUIRED");
    const fyers = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
    const h = harness([fyers, upstox]); // reversed registration must not matter
    try {
      const result = await h.service.fetchOnDemand(request({ provider: "UPSTOX" }));
      expect(result.providersTried).toEqual(["UPSTOX", "FYERS"]);
      expect(result.candles.length).toBe(1);
      expect(result.candles[0]!.provider).toBe("FYERS");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  // --- WP 4B-1b: expired-identifier resolution seam ---
  test("expired FYERS resolves via closed (REMOVED) mapping and passes the expired symbol to the adapter", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const fyers = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
    const h = harness([fyers]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [fyers],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "NSE:NIFTY26D0822400CE", status: "REMOVED", validFrom: "2026-11-01T00:00:00.000Z", validTo: "2026-12-10T00:00:00.000Z" }
          ]
        } as any
      });
      const result = await service.fetchOnDemand(request({ expired: true, interval: "1D" }));
      expect(fyers.calls.length).toBe(1);
      expect(fyers.calls[0]!.nativeIdentifier).toBe("NSE:NIFTY26D0822400CE");
      expect(fyers.calls[0]!.expired).toBe(true);
      expect(result.providersTried).toEqual(["FYERS"]);
      expect(result.candles.length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired FYERS picks the most recent history mapping regardless of list order", async () => {
    const fyers = new FakeProvider("FYERS", [candle(Date.parse("2026-01-05T00:00:00Z"), 105, "FYERS")]);
    const h = harness([fyers]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [fyers],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "NSE:OLD", status: "REMOVED", validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-02-01T00:00:00.000Z" },
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "NSE:NEW", status: "REMOVED", validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-02-01T00:00:00.000Z" }
          ]
        } as any
      });
      await service.fetchOnDemand(request({ expired: true }));
      expect(fyers.calls[0]!.nativeIdentifier).toBe("NSE:NEW");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired Upstox constructs key as standard key + |DD-MM-YYYY from the derivative contract expiry", async () => {
    const upstox = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const h = harness([upstox]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [upstox],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: "NSE_FO|73507", status: "REMOVED", validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-04-25T00:00:00.000Z" }
          ],
          getDerivativeContract: async () => ({ canonicalId: CANON, expiryDate: "2025-04-24" })
        } as any
      });
      const result = await service.fetchOnDemand(request({ expired: true, interval: "30m" }));
      expect(upstox.calls.length).toBe(1);
      expect(upstox.calls[0]!.nativeIdentifier).toBe("NSE_FO|73507|24-04-2025");
      expect(result.providersTried).toEqual(["UPSTOX"]);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired Upstox accepts an already-suffixed key only when it matches the contract expiry (no double suffix)", async () => {
    const upstox = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const h = harness([upstox]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [upstox],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: "NSE_FO|73507|24-04-2025", status: "REMOVED", validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-04-25T00:00:00.000Z" }
          ],
          getDerivativeContract: async () => ({ canonicalId: CANON, expiryDate: "2025-04-24" })
        } as any
      });
      await service.fetchOnDemand(request({ expired: true, interval: "1D" }));
      expect(upstox.calls[0]!.nativeIdentifier).toBe("NSE_FO|73507|24-04-2025");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired Upstox fails closed on mismatched suffix, missing expiry, and invalid key shape", async () => {
    const cases: Array<{ native: string; contract: unknown }> = [
      { native: "NSE_FO|73507|25-04-2025", contract: { canonicalId: CANON, expiryDate: "2025-04-24" } },
      { native: "NSE_FO|73507", contract: null },
      { native: "73507", contract: { canonicalId: CANON, expiryDate: "2025-04-24" } },
      { native: "NSE_FO||73507", contract: { canonicalId: CANON, expiryDate: "2025-04-24" } }
    ];
    for (const c of cases) {
      const upstox = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
      const h = harness([upstox]);
      try {
        const service = new HistoricalCandleService({
          candles: h.candles, settings: h.settings, providers: [upstox],
          now: () => Date.parse("2026-06-01T00:00:00.000Z"),
          catalog: {
            listMappingsByCanonicalId: async () => [],
            listMappingHistoryByCanonicalId: async () => [
              { provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: c.native, status: "REMOVED", validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-04-25T00:00:00.000Z" }
            ],
            getDerivativeContract: async () => c.contract,
            getInstrumentByCanonicalId: async () => null
          } as any
        });
        const result = await service.fetchOnDemand(request({ expired: true, interval: "1D" }));
        expect(upstox.calls.length).toBe(0);
        expect(result.providersTried).toEqual([]);
        expect(result.unavailable).toHaveLength(1);
        expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
        expect(result.unavailable[0]!.provider).toBe("UPSTOX");
      } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
    }
  });

  test("expired with no mapping at all fails closed as REQUEST_ERROR and never calls a provider", async () => {
    const upstox = new FakeProvider("UPSTOX", [candle(Date.parse("2026-01-05T00:00:00Z"), 100)]);
    const fyers = new FakeProvider("FYERS", [candle(Date.parse("2026-01-05T00:00:00Z"), 105, "FYERS")]);
    const h = harness([upstox, fyers]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [upstox, fyers],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => []
        } as any
      });
      const result = await service.fetchOnDemand(request({ expired: true }));
      expect(upstox.calls.length).toBe(0);
      expect(fyers.calls.length).toBe(0);
      expect(result.providersTried).toEqual([]);
      expect(result.unavailable).toHaveLength(2);
      expect(result.unavailable.every((u) => u.reasonCode === "REQUEST_ERROR")).toBe(true);
      expect(result.unavailable.every((u) => u.detail === "No catalog mapping for expired provider resolution")).toBe(true);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired FYERS with empty/whitespace native identifier fails closed", async () => {
    const fyers = new FakeProvider("FYERS", [candle(Date.parse("2026-01-05T00:00:00Z"), 105, "FYERS")]);
    const h = harness([fyers]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [fyers],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "   ", status: "REMOVED", validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-02-01T00:00:00.000Z" }
          ]
        } as any
      });
      const result = await service.fetchOnDemand(request({ expired: true }));
      expect(fyers.calls.length).toBe(0);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("active (non-expired) request still requires ACTIVE — closed-only mapping is unavailable as before", async () => {
    const fyers = new FakeProvider("FYERS", [candle(Date.parse("2026-01-05T00:00:00Z"), 105, "FYERS")]);
    const h = harness([fyers]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [fyers],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "NSE:NIFTY26D0822400CE", status: "REMOVED" }
          ],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "NSE:NIFTY26D0822400CE", status: "REMOVED", validFrom: "2026-11-01T00:00:00.000Z", validTo: "2026-12-10T00:00:00.000Z" }
          ]
        } as any
      });
      const result = await service.fetchOnDemand(request({ expired: false }));
      expect(fyers.calls.length).toBe(0);
      expect(result.providersTried).toEqual([]);
      expect(result.unavailable).toHaveLength(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.unavailable[0]!.detail).toBe("No active catalog mapping for provider");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired preference/fallback preserved: preferred provider first, per-provider expired identifiers, both tried", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const upstox = new FakeProvider("UPSTOX", [candle(ts, 100, "UPSTOX")]);
    const fyers = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
    const h = harness([fyers, upstox]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [fyers, upstox],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "NSE:NIFTY25APR22400CE", status: "REMOVED", validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-04-25T00:00:00.000Z" },
            { provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: "NSE_FO|73507", status: "REMOVED", validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-04-25T00:00:00.000Z" }
          ],
          getDerivativeContract: async () => ({ canonicalId: CANON, expiryDate: "2025-04-24" })
        } as any
      });
      const result = await service.fetchOnDemand(request({ expired: true, provider: "UPSTOX" }));
      expect(result.providersTried).toEqual(["UPSTOX", "FYERS"]);
      expect(upstox.calls[0]!.nativeIdentifier).toBe("NSE_FO|73507|24-04-2025");
      expect(fyers.calls[0]!.nativeIdentifier).toBe("NSE:NIFTY25APR22400CE");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired preference provider without a mapping falls back to the other provider (reported, not tried)", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const upstox = new FakeProvider("UPSTOX", [candle(ts, 100, "UPSTOX")]);
    const fyers = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
    const h = harness([upstox, fyers]);
    try {
      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [upstox, fyers],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: {
          listMappingsByCanonicalId: async () => [],
          listMappingHistoryByCanonicalId: async () => [
            { provider: "FYERS", canonicalId: CANON, nativeIdentifier: "NSE:NIFTY25APR22400CE", status: "REMOVED", validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-04-25T00:00:00.000Z" }
          ]
        } as any
      });
      const result = await service.fetchOnDemand(request({ expired: true, provider: "UPSTOX" }));
      expect(upstox.calls.length).toBe(0);
      expect(result.providersTried).toEqual(["FYERS"]);
      expect(result.unavailable.some((u) => u.provider === "UPSTOX" && u.reasonCode === "REQUEST_ERROR")).toBe(true);
      expect(result.candles.length).toBe(1);
      expect(result.candles[0]!.provider).toBe("FYERS");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("expired resolution works against a real temp-DB catalog with closed mappings (FYERS raw, Upstox suffixed)", async () => {
    const ts = Date.parse("2026-01-05T00:00:00Z");
    const DERIV = "v1|NSE|FO|OPT|CODE:NIFTY|EXP:2026-12-08|STRIKE:22400|CE";
    const UNDERLYING = "v1|NSE|INDEX|INDEX|CODE:NIFTY50";
    const nowIso = "2026-01-01T00:00:00.000Z";
    const laterIso = "2026-01-02T00:00:00.000Z";
    const fyers = new FakeProvider("FYERS", [candle(ts, 105, "FYERS")]);
    const upstox = new FakeProvider("UPSTOX", [candle(ts, 100, "UPSTOX")]);
    const h = harness([fyers, upstox]);
    try {
      const repo = new SqliteCatalogRepository(h.handle.db, h.handle.sqlite);
      await repo.transaction(async (tx) => {
        await tx.upsertInstrument({
          canonicalId: UNDERLYING,
          identityKey: "test-nifty50-index",
          identityVersion: 1,
          exchange: "NSE", segment: "NSE_INDEX", marketType: "INDEX",
          instrumentCategory: "INDEX",
          canonicalSymbol: "NIFTY50", displayName: "Nifty 50",
          tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE",
          createdAt: nowIso, updatedAt: nowIso
        } as any);
        await tx.upsertInstrument({
          canonicalId: DERIV,
          identityKey: "test-nifty-22400-ce-20261208",
          identityVersion: 1,
          exchange: "NSE", segment: "NSE_FO", marketType: "DERIVATIVE",
          instrumentCategory: "INDEX_OPTION",
          canonicalSymbol: "NIFTY", displayName: "NIFTY 22400 CE",
          underlyingCanonicalId: UNDERLYING,
          tradingStatus: "EXPIRED", lifecycleStatus: "EXPIRED",
          derivative: { underlyingCanonicalId: UNDERLYING, expiryDate: "2026-12-08", strike: 22400, optionType: "CE" },
          createdAt: nowIso, updatedAt: nowIso
        } as any);
        await tx.upsertMapping(
          { provider: "FYERS", nativeIdentifier: "NSE:NIFTY26D0822400CE", canonicalId: DERIV, exchange: "NSE", segment: "NSE_FO", status: "ACTIVE" },
          { now: nowIso, importTimestamp: nowIso }
        );
        await tx.upsertMapping(
          { provider: "UPSTOX", nativeIdentifier: "NSE_FO|12345", canonicalId: DERIV, exchange: "NSE", segment: "NSE_FO", status: "ACTIVE" },
          { now: nowIso, importTimestamp: nowIso }
        );
      });
      // Close both mappings (REMOVED + validTo) via complete-snapshot reconciliation.
      for (const provider of ["FYERS", "UPSTOX"] as const) {
        await repo.transaction(async (tx) => {
          await tx.reconcileProviderMappings({
            provider,
            coverage: [{ exchange: "NSE", segment: "NSE_FO", instrumentCategories: ["INDEX_OPTION"] }],
            activeNativeIdentifiers: new Set(),
            now: laterIso, sourceObservedAt: laterIso
          });
        });
      }
      expect(await repo.listMappingsByCanonicalId(DERIV)).toHaveLength(0);
      expect(await repo.listMappingHistoryByCanonicalId(DERIV)).toHaveLength(2);
      expect((await repo.getDerivativeContract(DERIV))?.expiryDate).toBe("2026-12-08");

      const service = new HistoricalCandleService({
        candles: h.candles, settings: h.settings, providers: [fyers, upstox],
        now: () => Date.parse("2026-06-01T00:00:00.000Z"),
        catalog: repo
      });
      const result = await service.fetchOnDemand({
        canonicalId: DERIV, interval: "1D",
        fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-31T00:00:00Z"),
        expired: true, routingMode: "PREFER"
      });
      expect(result.providersTried).toEqual(["FYERS", "UPSTOX"]);
      expect(fyers.calls[0]!.nativeIdentifier).toBe("NSE:NIFTY26D0822400CE");
      expect(upstox.calls[0]!.nativeIdentifier).toBe("NSE_FO|12345|08-12-2026");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  // WP5P-2 option B: harness clock is 2026-06-01, so FYERS intraday
  // availability starts 2025-06-01 (now - 365 days).
  const FYERS_5M_START = Date.parse("2026-06-01T00:00:00.000Z") - 365 * DAY;

  test("enforced availability: range entirely before FYERS window is DATE_LIMIT without a provider attempt", async () => {
    const p = new FakeProvider("FYERS", []);
    const h = harness([p]);
    try {
      const req = request({ interval: "5m", fromMs: Date.parse("2025-01-01T00:00:00Z"), toMs: Date.parse("2025-01-31T00:00:00Z") });
      const chunk = await h.service.fetchChunk(req, { enforceAvailability: true });
      expect(p.calls.length).toBe(0); // no HTTP attempt consumed
      expect(chunk.providersTried).toEqual([]);
      expect(chunk.providerOutcomes).toEqual([{ provider: "FYERS", outcome: "PERMANENT" }]);
      expect(chunk.notes.length).toBe(1);
      expect(chunk.notes[0]!.reasonCode).toBe("DATE_LIMIT");
      expect(chunk.notes[0]!.rangeStartMs).toBe(req.fromMs);
      expect(chunk.notes[0]!.rangeEndMs).toBe(req.toMs);
      expect(chunk.unavailable[0]!.reasonCode).toBe("DATE_LIMIT");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("enforced availability: partial overlap clamps the provider request and notes the head", async () => {
    const p = new FakeProvider("FYERS", []);
    const h = harness([p]);
    try {
      const fromMs = Date.parse("2025-01-01T00:00:00Z");
      const req = request({ interval: "5m", fromMs, toMs: Date.parse("2025-07-01T00:00:00Z") });
      const chunk = await h.service.fetchChunk(req, { enforceAvailability: true });
      expect(p.calls.length).toBe(1);
      expect(p.calls[0]!.fromMs).toBe(FYERS_5M_START); // clamped to availability start
      expect(chunk.notes.length).toBe(1);
      expect(chunk.notes[0]!.rangeStartMs).toBe(fromMs);
      expect(chunk.notes[0]!.rangeEndMs).toBe(FYERS_5M_START - 1);
      expect(chunk.notes[0]!.reasonCode).toBe("DATE_LIMIT");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("availability is warn-only by default: interactive fetch attempts the provider unchanged", async () => {
    const p = new FakeProvider("FYERS", []);
    const h = harness([p]);
    try {
      const req = request({ interval: "5m", fromMs: Date.parse("2025-01-01T00:00:00Z"), toMs: Date.parse("2025-01-31T00:00:00Z") });
      const chunk = await h.service.fetchChunk(req); // no enforceAvailability flag
      expect(p.calls.length).toBe(1);
      expect(p.calls[0]!.fromMs).toBe(req.fromMs);
      expect(chunk.providersTried).toEqual(["FYERS"]);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("enforced availability boundary equality: toMs=start-1 blocked, toMs=start attempted, fromMs=start unclamped", async () => {
    const p = new FakeProvider("FYERS", []);
    const h = harness([p]);
    try {
      // toMs == start - 1: entirely before availability -> blocked.
      const blocked = await h.service.fetchChunk(
        request({ interval: "5m", fromMs: FYERS_5M_START - 1000, toMs: FYERS_5M_START - 1 }),
        { enforceAvailability: true }
      );
      expect(p.calls.length).toBe(0);
      expect(blocked.providerOutcomes).toEqual([{ provider: "FYERS", outcome: "PERMANENT" }]);
      // toMs == start: attempted (clamped fromMs == start).
      await h.service.fetchChunk(
        request({ interval: "5m", fromMs: FYERS_5M_START - 1000, toMs: FYERS_5M_START }),
        { enforceAvailability: true }
      );
      expect(p.calls.length).toBe(1);
      expect(p.calls[0]!.fromMs).toBe(FYERS_5M_START);
      // fromMs == start: attempted unclamped, no head note.
      const unclamped = await h.service.fetchChunk(
        request({ interval: "5m", fromMs: FYERS_5M_START, toMs: FYERS_5M_START + 1000 }),
        { enforceAvailability: true }
      );
      expect(p.calls.length).toBe(2);
      expect(p.calls[1]!.fromMs).toBe(FYERS_5M_START);
      expect(unclamped.notes.length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("enforced availability skips expired-contract requests (warn-only until separately decided)", async () => {
    const p = new FakeProvider("FYERS", []);
    const h = harness([p]);
    try {
      const req = request({
        interval: "5m", expired: true,
        fromMs: Date.parse("2025-01-01T00:00:00Z"), toMs: Date.parse("2025-01-31T00:00:00Z")
      });
      await h.service.fetchChunk(req, { enforceAvailability: true });
      expect(p.calls.length).toBe(1); // attempted unchanged, no clamp/block
      expect(p.calls[0]!.fromMs).toBe(req.fromMs);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("enforced availability: Upstox absolute intraday start (2022-01-01 IST) blocks earlier ranges", async () => {
    const p = new FakeProvider("UPSTOX", []);
    const h = harness([p]);
    try {
      const req = request({ interval: "5m", fromMs: Date.parse("2021-01-01T00:00:00Z"), toMs: Date.parse("2021-01-31T00:00:00Z") });
      const chunk = await h.service.fetchChunk(req, { enforceAvailability: true });
      expect(p.calls.length).toBe(0);
      expect(chunk.providerOutcomes).toEqual([{ provider: "UPSTOX", outcome: "PERMANENT" }]);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });
});

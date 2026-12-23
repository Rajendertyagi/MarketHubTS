import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseIstDateOnly,
  type CandleRangeRequest,
  type HistoricalCandle,
  type MarketSessionWindow
} from "../../packages/contracts/src/index";
import { HistoricalCandleService, type PreviewQuoteSource } from "../../packages/market-core/src/index";
import { AppSettings, CandleRepository, openDatabase } from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY50";
const MIN = 60_000;
const DAY = parseIstDateOnly("2026-01-07");
const WINDOWS: MarketSessionWindow[] = [{ openMinutes: 555, endMinutes: 945 }];

function candleAt(tsMs: number, over: Partial<HistoricalCandle> = {}): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1m", tsMs,
    open: 100, high: 101, low: 99, close: 100.5, volume: 10, oi: null,
    provider: "UPSTOX",
    provenance: { source: "provider-rest", provider: "UPSTOX", receivedAt: new Date(tsMs).toISOString() },
    receivedAtMs: tsMs,
    ...over
  };
}

function harness(opts: { now?: number; quote?: PreviewQuoteSource | null; calendarState?: "OPEN" | "CLOSED" | "UNKNOWN" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mh-derived-"));
  const handle = openDatabase({ dbPath: join(dir, "d.sqlite"), migrate: true });
  const candles = new CandleRepository(handle.db, handle.sqlite);
  const service = new HistoricalCandleService({
    candles,
    settings: new AppSettings(handle.db),
    providers: [],
    calendar: {
      getSession: ({ sessionDate }) => {
        const weekday = new Date(`${sessionDate}T00:00:00Z`).getUTCDay();
        const closed = weekday === 0 || weekday === 6;
        const state = opts.calendarState ?? (closed ? "CLOSED" : "OPEN");
        return { state, windows: state === "OPEN" ? WINDOWS : [] };
      }
    },
    ...(opts.quote !== undefined ? { live: { getSelectedQuote: () => opts.quote ?? null } } : {}),
    now: () => opts.now ?? DAY + 600 * MIN
  });
  return { dir, handle, candles, service };
}

function request(over: Partial<CandleRangeRequest> = {}): CandleRangeRequest {
  return { canonicalId: CANON, interval: "5m", fromMs: DAY + 555 * MIN, toMs: DAY + 559 * MIN, ...over };
}

describe("P2 derived reads and legacy isolation", () => {
  test("derived reads aggregate base candles and never mix stored legacy 5m rows", () => {
    const h = harness();
    try {
      // Legacy stored 5m row with a value no 1m aggregation could produce.
      h.candles.upsertCandles([candleAt(DAY + 555 * MIN, { interval: "5m", close: 999, open: 998, high: 1000, low: 997 })]);
      for (let i = 0; i < 5; i++) {
        h.candles.upsertCandles([candleAt(DAY + (555 + i) * MIN, { close: 100 + i, high: 101 + i, low: 99 - i, open: 100 })]);
      }
      const derived = h.service.getCached(request());
      expect(derived.length).toBe(1);
      expect(derived[0]!.close).toBe(104);
      expect(derived.some((c) => c.close === 999)).toBe(false);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("with only legacy rows, a derived read is empty (old rows are inaccessible)", () => {
    const h = harness();
    try {
      h.candles.upsertCandles([candleAt(DAY + 555 * MIN, { interval: "5m", close: 999 })]);
      expect(h.service.getCached(request())).toEqual([]);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("W aggregation from 1D is calendar-complete across the trading week", () => {
    const monday = parseIstDateOnly("2026-01-05");
    const h = harness();
    try {
      for (let i = 0; i < 5; i++) {
        h.candles.upsertCandles([candleAt(monday + i * 86_400_000, {
          interval: "1D", open: 100 + i, high: 110 + i, low: 90 - i, close: 105 + i, volume: 5
        })]);
      }
      const result = h.service.getDerivedCandles({
        canonicalId: CANON, interval: "1W", fromMs: monday, toMs: monday + 4 * 86_400_000
      });
      expect(result.candles.length).toBe(1);
      expect(result.candles[0]!.coverage).toBe("COMPLETE");
      expect(result.candles[0]!.volume).toBe(25);
      expect(result.complete).toBe(true);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("W/M over UNKNOWN calendar days is never COMPLETE and counts unverified days", () => {
    const monday = parseIstDateOnly("2026-01-05");
    const h = harness({ calendarState: "UNKNOWN" });
    try {
      h.candles.upsertCandles([candleAt(monday, { interval: "1D" })]);
      for (const interval of ["1W", "1M"] as const) {
        const result = h.service.getDerivedCandles({
          canonicalId: CANON, interval, fromMs: monday, toMs: monday + 4 * 86_400_000
        });
        expect(result.candles.length).toBe(1);
        // UNKNOWN is fail-closed unverified, never "not a trading day".
        expect(result.candles[0]!.coverage).not.toBe("COMPLETE");
        expect(result.unverifiedDays).toBeGreaterThan(0);
        expect(result.complete).toBe(false);
      }
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("derived aggregation is bounded by range", () => {
    const h = harness();
    try {
      const result = h.service.getDerivedCandles(request({ fromMs: DAY, toMs: DAY + 40 * 86_400_000 }));
      expect(result.reason).toContain("exceeds");
      expect(result.candles).toEqual([]);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("provisional preview comes from in-memory OHLC, is flagged provisional and is never stored", () => {
    const quote: PreviewQuoteSource = {
      provider: "UPSTOX",
      receivedAtMs: DAY + 600 * MIN,
      ohlc: [{
        interval: "I1", open: 100, high: 105, low: 99, close: 104, volume: 12,
        timestamp: { raw: null, unit: "UNKNOWN", meaning: "test", normalizedMs: null, trusted: false }
      }]
    };
    const h = harness({ quote });
    try {
      const preview = h.service.getProvisionalPreview(request({ interval: "1m" }));
      expect(preview.candle).not.toBeNull();
      expect(preview.candle!.provisional).toBe(true);
      expect(preview.candle!.close).toBe(104);
      expect(preview.candle!.tsMs).toBe(DAY + 600 * MIN); // 10:00 bucket on the session grid
      expect(h.candles.getCandles(CANON, "1m", DAY, DAY + 86_400_000).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("preview outside the session window is honestly null", () => {
    const quote: PreviewQuoteSource = {
      provider: "UPSTOX", receivedAtMs: DAY + 400 * MIN,
      ohlc: [{
        interval: "I1", open: 1, high: 2, low: 0.5, close: 1.5,
        timestamp: { raw: null, unit: "UNKNOWN", meaning: "test", normalizedMs: null, trusted: false }
      }]
    };
    const h = harness({ quote, now: DAY + 400 * MIN });
    try {
      const preview = h.service.getProvisionalPreview(request({ interval: "1m" }));
      expect(preview.candle).toBeNull();
      expect(preview.reason).toContain("outside");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });
});

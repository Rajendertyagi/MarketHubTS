import { describe, expect, test } from "bun:test";
import {
  istDayStartMs,
  istMonthStartMs,
  istWeekStartMs,
  parseIstDateOnly,
  type HistoricalCandle,
  type MarketSessionWindow
} from "../../packages/contracts/src/index";
import { aggregateCandles, type SessionWindowDay } from "../../packages/market-core/src/index";

const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY50";
const MIN = 60_000;
const DATE = "2026-01-07";
const DAY = parseIstDateOnly(DATE);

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

function at(minutes: number): number {
  return DAY + minutes * MIN;
}

function regularWindows(): (dayStartMs: number) => SessionWindowDay {
  const windows: MarketSessionWindow[] = [{ openMinutes: 555, endMinutes: 945 }];
  return (dayStartMs) => ({ dayStartMs, windows, source: "CALENDAR" });
}

describe("P2 local aggregation", () => {
  test("5m buckets align to the 09:15 session open with first/max/min/last OHLC", () => {
    const source = [0, 1, 2, 3, 4].map((i) => candleAt(at(555 + i), {
      open: 100 + i, high: 105 + i, low: 95 - i, close: 101 + i, volume: 10
    }));
    const result = aggregateCandles({
      canonicalId: CANON, source, sourceInterval: "1m", targetInterval: "5m",
      fromMs: at(555), toMs: at(559), windowsForDay: regularWindows()
    });
    expect(result.candles.length).toBe(1);
    const bar = result.candles[0]!;
    expect(bar.tsMs).toBe(at(555)); // not midnight, not 09:00
    expect(bar.open).toBe(100);
    expect(bar.high).toBe(109);
    expect(bar.low).toBe(91);
    expect(bar.close).toBe(105);
    expect(bar.volume).toBe(50);
    expect(bar.coverage).toBe("COMPLETE");
    expect(result.complete).toBe(true);
  });

  test("special session windows anchor buckets to the official Muhurat open", () => {
    const windows: MarketSessionWindow[] = [{ openMinutes: 18 * 60, endMinutes: 18 * 60 + 30 }];
    // 18:02 candle: bucket start must be 18:00, not 09:15 and not midnight.
    const result = aggregateCandles({
      canonicalId: CANON,
      source: [candleAt(at(18 * 60 + 2))],
      sourceInterval: "1m", targetInterval: "5m",
      fromMs: at(18 * 60), toMs: at(18 * 60 + 29),
      windowsForDay: (dayStartMs) => ({ dayStartMs, windows, source: "CALENDAR" })
    });
    expect(result.candles[0]!.tsMs).toBe(at(18 * 60));
    expect(result.candles[0]!.coverage).toBe("PARTIAL"); // 1 of 5 expected
  });

  test("final short bucket is allowed and sized from the session end", () => {
    const windows: MarketSessionWindow[] = [{ openMinutes: 555, endMinutes: 562 }]; // 7 minutes
    const source = Array.from({ length: 7 }, (_, i) => candleAt(at(555 + i)));
    const result = aggregateCandles({
      canonicalId: CANON, source, sourceInterval: "1m", targetInterval: "5m",
      fromMs: at(555), toMs: at(561),
      windowsForDay: (dayStartMs) => ({ dayStartMs, windows, source: "CALENDAR" })
    });
    expect(result.candles.map((c) => c.tsMs)).toEqual([at(555), at(560)]);
    expect(result.candles.map((c) => c.coverage)).toEqual(["COMPLETE", "COMPLETE"]);
    expect(result.candles[1]!.expectedConstituents).toBe(2); // short bucket
    expect(result.complete).toBe(true);
  });

  test("a missing constituent marks the bucket PARTIAL and hides the volume sum", () => {
    const source = [0, 2, 3, 4].map((i) => candleAt(at(555 + i)));
    const result = aggregateCandles({
      canonicalId: CANON, source, sourceInterval: "1m", targetInterval: "5m",
      fromMs: at(555), toMs: at(559), windowsForDay: regularWindows()
    });
    const bar = result.candles[0]!;
    expect(bar.coverage).toBe("PARTIAL");
    expect(bar.constituentCount).toBe(4);
    expect(bar.expectedConstituents).toBe(5);
    expect(bar.volume).toBeNull(); // summing 4 of 5 would lie
    expect(result.partialBuckets).toContain(at(555));
    expect(result.partialBuckets.length).toBe(1); // only the requested bucket is in range
    expect(result.complete).toBe(false);
  });

  test("volume is summed only when every constituent reports it", () => {
    const withNull = [candleAt(at(555), { volume: 10 }), candleAt(at(556), { volume: null })];
    const result = aggregateCandles({
      canonicalId: CANON, source: withNull, sourceInterval: "1m", targetInterval: "2m",
      fromMs: at(555), toMs: at(556), windowsForDay: regularWindows()
    });
    expect(result.candles[0]!.volume).toBeNull();
  });

  test("OI is the last observation with its timestamp, never a sum", () => {
    const source = [
      candleAt(at(555), { oi: 10 }),
      candleAt(at(556), { oi: 20 }),
      candleAt(at(557), { oi: null }),
      candleAt(at(558), { oi: 30 }),
      candleAt(at(559), { oi: null })
    ];
    const result = aggregateCandles({
      canonicalId: CANON, source, sourceInterval: "1m", targetInterval: "5m",
      fromMs: at(555), toMs: at(559), windowsForDay: regularWindows()
    });
    const bar = result.candles[0]!;
    expect(bar.oi).toBe(30); // not 60
    expect(bar.oiObservedAtMs).toBe(at(558));
  });

  test("no bucket without a constituent (no synthetic zero-volume candle)", () => {
    const result = aggregateCandles({
      canonicalId: CANON, source: [], sourceInterval: "1m", targetInterval: "5m",
      fromMs: at(555), toMs: at(945), windowsForDay: regularWindows()
    });
    expect(result.candles).toEqual([]);
    // Expected buckets are reported missing, never emitted as candles.
    expect(result.partialBuckets.length).toBe(78);
    expect(result.complete).toBe(false);
  });

  test("candles inside a session break belong to no bucket", () => {
    const windows: MarketSessionWindow[] = [
      { openMinutes: 555, endMinutes: 600 },
      { openMinutes: 615, endMinutes: 660 }
    ];
    const result = aggregateCandles({
      canonicalId: CANON,
      source: [candleAt(at(600)) /* break */, candleAt(at(615))],
      sourceInterval: "1m", targetInterval: "15m",
      fromMs: at(555), toMs: at(659),
      windowsForDay: (dayStartMs) => ({ dayStartMs, windows, source: "CALENDAR" })
    });
    expect(result.candles.map((c) => c.tsMs)).toEqual([at(615)]);
  });

  test("W aggregation from 1D: OHLC, summed volume and last OI", () => {
    const monday = parseIstDateOnly("2026-01-05");
    const source = [0, 1, 2, 3, 4].map((i) => candleAt(monday + i * 86_400_000, {
      interval: "1D", open: 100 + i, high: 110 + i, low: 90 - i, close: 105 + i, volume: 5, oi: 7 + i
    }));
    const result = aggregateCandles({
      canonicalId: CANON, source, sourceInterval: "1D", targetInterval: "1W",
      fromMs: monday, toMs: monday + 4 * 86_400_000,
      isTradingDay: (day) => {
        const weekday = new Date(day + 5.5 * 3600_000).getUTCDay();
        return weekday !== 0 && weekday !== 6;
      }
    });
    const week = result.candles[0]!;
    expect(week.tsMs).toBe(istWeekStartMs(monday));
    expect(week.open).toBe(100);
    expect(week.high).toBe(114);
    expect(week.low).toBe(86);
    expect(week.close).toBe(109);
    expect(week.volume).toBe(25);
    expect(week.oi).toBe(11);
    expect(week.coverage).toBe("COMPLETE");
  });

  test("W/M without a calendar is UNVERIFIED, never COMPLETE", () => {
    const monday = parseIstDateOnly("2026-01-05");
    const result = aggregateCandles({
      canonicalId: CANON,
      source: [candleAt(monday, { interval: "1D" })],
      sourceInterval: "1D", targetInterval: "1W",
      fromMs: monday, toMs: monday
    });
    expect(result.candles[0]!.coverage).toBe("UNVERIFIED");
    expect(result.complete).toBe(false);
    expect(result.unverifiedDays).toBeGreaterThan(0);
  });

  test("same-bucket descending timestamps are ignored, never folded into OHLC/volume", () => {
    const source = [0, 1, 2, 3, 4].map((i) => candleAt(at(555 + i), { close: 100 + i }));
    // A late, OLDER candle inside the same bucket: folding it in would
    // overwrite close with an older observation and double-count volume,
    // turning a PARTIAL bucket into a false COMPLETE one.
    source.push(candleAt(at(557), { open: 200, high: 300, low: 50, close: 250, volume: 999 }));
    const result = aggregateCandles({
      canonicalId: CANON, source, sourceInterval: "1m", targetInterval: "5m",
      fromMs: at(555), toMs: at(559), windowsForDay: regularWindows()
    });
    const bar = result.candles[0]!;
    expect(bar.close).toBe(104); // 559's close, not the older 557 candle's 250
    expect(bar.high).toBe(101);
    expect(bar.low).toBe(99);
    expect(bar.volume).toBe(50); // the late candle's volume is not added
    expect(bar.constituentCount).toBe(5);
    expect(result.reason).toContain("out-of-order");
    expect(result.complete).toBe(false);
  });

  test("M aggregation from 1D uses the IST month start", () => {
    const jan5 = parseIstDateOnly("2026-01-05");
    const result = aggregateCandles({
      canonicalId: CANON,
      source: [candleAt(jan5, { interval: "1D" })],
      sourceInterval: "1D", targetInterval: "1M",
      fromMs: jan5, toMs: jan5, isTradingDay: () => true
    });
    expect(result.candles[0]!.tsMs).toBe(istMonthStartMs(jan5));
  });

  test("daily source candles are bucketed by IST day, not UTC", () => {
    const start = istDayStartMs(Date.parse("2026-01-07T12:00:00Z"));
    const result = aggregateCandles({
      canonicalId: CANON,
      source: [candleAt(start, { interval: "1D" })],
      sourceInterval: "1D", targetInterval: "1W",
      fromMs: start, toMs: start, isTradingDay: () => true
    });
    expect(result.candles[0]!.tsMs).toBe(istWeekStartMs(start));
  });
});

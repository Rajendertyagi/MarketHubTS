import {
  DAY_MS,
  candleAggregationResultSchema,
  istDayStartMs,
  istMonthStartMs,
  istWeekStartMs,
  type AggregatedCandle,
  type BaseCandleInterval,
  type CandleAggregationResult,
  type CandleInterval,
  type HistoricalCandle,
  type MarketSessionWindow,
  type ProviderId
} from "@markethub/contracts";

/**
 * Local candle aggregation (DATA_LAYER_UPGRADE_PLAN §6 P2).
 *
 * Pure and streaming: the source iterable is consumed once in ascending
 * timestamp order (the storage seam guarantees that via an indexed range
 * scan), while only one pending bucket plus the (small) aggregated output are
 * retained. No second engine and no full source array.
 *
 * Rules (owner scope item 3):
 * - intraday buckets are aligned to the ACTUAL session open from the calendar
 *   (Muhurat/special sessions included), never midnight;
 * - a final short bucket is allowed (session length not divisible by step);
 * - OHLC = first open / max high / min low / last close;
 * - volume is summed only when every constituent reports it AND the bucket is
 *   COMPLETE (otherwise null: an unknown constituent means a sum would lie);
 * - OI is the LAST observation with its timestamp, never summed;
 * - no bucket without a constituent is emitted (no synthetic candles);
 * - a missing constituent marks the bucket PARTIAL; without a calendar the
 *   bucket is UNVERIFIED, never COMPLETE.
 */

export interface SessionWindowDay {
  /** IST midnight of the session date. */
  dayStartMs: number;
  windows: MarketSessionWindow[];
  source: "CALENDAR" | "DEFAULT";
}

export interface AggregateCandlesInput {
  canonicalId: string;
  source: Iterable<HistoricalCandle>;
  sourceInterval: BaseCandleInterval;
  targetInterval: CandleInterval;
  fromMs: number;
  toMs: number;
  /** Session windows for a day, or null when no calendar can prove one. */
  windowsForDay?: (dayStartMs: number) => SessionWindowDay | null;
  /** Trading-day predicate used only for W/M (1D source); null = unverified. */
  isTradingDay?: (dayStartMs: number) => boolean | null;
  /** Defensive bound on the number of days walked (default 400). */
  maxDays?: number;
}

const MINUTE_MS = 60_000;

function isPeriodTarget(target: CandleInterval): target is "1W" | "1M" {
  return target === "1W" || target === "1M";
}

function inWindow(tsMs: number, dayStartMs: number, window: MarketSessionWindow): boolean {
  const open = dayStartMs + window.openMinutes * MINUTE_MS;
  const end = dayStartMs + window.endMinutes * MINUTE_MS;
  return tsMs >= open && tsMs < end;
}

/** Bucket start on the session grid for an intraday target. */
export function sessionAlignedBucketStart(tsMs: number, dayStartMs: number, window: MarketSessionWindow, stepMs: number): number {
  const open = dayStartMs + window.openMinutes * MINUTE_MS;
  return open + Math.floor((tsMs - open) / stepMs) * stepMs;
}

/** Expected source starts inside [bucketStart, min(bucketStart + step, window end)). */
function expectedInWindow(bucketStart: number, stepMs: number, sourceStepMs: number, dayStartMs: number, window: MarketSessionWindow): number {
  const windowEnd = dayStartMs + window.endMinutes * MINUTE_MS;
  const bucketEnd = Math.min(bucketStart + stepMs, windowEnd);
  let count = 0;
  for (let t = bucketStart; t < bucketEnd; t += sourceStepMs) count++;
  return count;
}

/** Trading days in one week/month bucket; null when any day is unverified. */
function countTradingDays(
  bucketStartMs: number,
  target: "1W" | "1M",
  isTradingDay: (dayStartMs: number) => boolean | null
): number | null {
  const endMs = target === "1W" ? bucketStartMs + 7 * DAY_MS : istMonthStartMs(nextMonthProbe(bucketStartMs));
  let count = 0;
  for (let day = bucketStartMs; day < endMs; day += DAY_MS) {
    const trading = isTradingDay(day);
    if (trading === null) return null;
    if (trading) count++;
  }
  return count;
}

/** Any timestamp inside the following IST month (used only for its month start). */
function nextMonthProbe(monthStartMs: number): number {
  return monthStartMs + 32 * DAY_MS;
}

interface BucketAccumulator {
  startMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeSum: number;
  volumeKnown: boolean;
  oi: number | null;
  oiObservedAtMs: number | null;
  count: number;
  expected: number | null;
  /** Timestamp of the last folded candle (same-bucket ordering guard). */
  lastTsMs: number;
  provider: ProviderId;
  provenance: HistoricalCandle["provenance"];
  receivedAtMs: number;
}

function createBucket(startMs: number, expected: number | null, candle: HistoricalCandle): BucketAccumulator {
  return {
    startMs,
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volumeSum: candle.volume ?? 0,
    volumeKnown: candle.volume !== null,
    oi: candle.oi,
    oiObservedAtMs: candle.oi !== null ? candle.tsMs : null,
    count: 1,
    expected,
    lastTsMs: candle.tsMs,
    provider: candle.provider,
    provenance: candle.provenance,
    receivedAtMs: candle.receivedAtMs
  };
}

function addToBucket(bucket: BucketAccumulator, candle: HistoricalCandle): void {
  if (candle.high > bucket.high) bucket.high = candle.high;
  if (candle.low < bucket.low) bucket.low = candle.low;
  bucket.close = candle.close;
  if (candle.volume === null) bucket.volumeKnown = false;
  else bucket.volumeSum += candle.volume;
  if (candle.oi !== null) {
    bucket.oi = candle.oi;
    bucket.oiObservedAtMs = candle.tsMs; // last observation, never summed
  }
  bucket.count++;
  bucket.lastTsMs = candle.tsMs;
  bucket.provider = candle.provider;
  bucket.provenance = candle.provenance;
  bucket.receivedAtMs = Math.max(bucket.receivedAtMs, candle.receivedAtMs);
}

function finalizeBucket(
  bucket: BucketAccumulator,
  canonicalId: string,
  targetInterval: CandleInterval,
  sourceInterval: BaseCandleInterval
): AggregatedCandle {
  const coverage: AggregatedCandle["coverage"] =
    bucket.expected === null ? "UNVERIFIED" : bucket.count >= bucket.expected ? "COMPLETE" : "PARTIAL";
  return {
    canonicalId,
    interval: targetInterval,
    tsMs: bucket.startMs,
    open: bucket.open,
    high: bucket.high,
    low: bucket.low,
    close: bucket.close,
    // Unknown constituent => the sum would understate; never report it.
    volume: coverage === "COMPLETE" && bucket.volumeKnown ? bucket.volumeSum : null,
    oi: bucket.oi,
    provider: bucket.provider,
    provenance: {
      source: "local-aggregation",
      provider: bucket.provenance.provider,
      receivedAt: new Date(bucket.receivedAtMs).toISOString(),
      notes: `derived from ${sourceInterval}`
    },
    receivedAtMs: bucket.receivedAtMs,
    constituentCount: bucket.count,
    expectedConstituents: bucket.expected,
    coverage,
    oiObservedAtMs: bucket.oiObservedAtMs
  };
}

export function aggregateCandles(input: AggregateCandlesInput): CandleAggregationResult {
  const { canonicalId, sourceInterval, targetInterval, fromMs, toMs } = input;
  const sourceStepMs = sourceInterval === "1m" ? MINUTE_MS : DAY_MS;
  const targetStepMs = intervalStepFor(targetInterval);
  const period = isPeriodTarget(targetInterval);
  const candles: AggregatedCandle[] = [];
  const partialBuckets: number[] = [];
  const observed = new Set<number>();
  let sessionSource: CandleAggregationResult["sessionSource"] = period ? "NONE" : "NONE";
  let pending: BucketAccumulator | null = null;
  let outOfOrder = 0;

  const flush = (): void => {
    if (!pending) return;
    const aggregated = finalizeBucket(pending, canonicalId, targetInterval, sourceInterval);
    if (aggregated.coverage !== "COMPLETE") partialBuckets.push(aggregated.tsMs);
    observed.add(aggregated.tsMs);
    candles.push(aggregated);
    pending = null;
  };

  const bucketFor = (candle: HistoricalCandle): { startMs: number; expected: number | null; source: "CALENDAR" | "DEFAULT" | null } | null => {
    if (period) {
      const startMs = targetInterval === "1W" ? istWeekStartMs(candle.tsMs) : istMonthStartMs(candle.tsMs);
      // Expected constituents need the calendar; null means unverified.
      const expected = input.isTradingDay
        ? countTradingDays(startMs, targetInterval, input.isTradingDay)
        : null;
      return { startMs, expected, source: null };
    }
    const dayStart = istDayStartMs(candle.tsMs);
    const day = input.windowsForDay?.(dayStart) ?? null;
    if (!day || day.windows.length === 0) return null; // no calendar: cannot place the candle
    for (const window of day.windows) {
      if (!inWindow(candle.tsMs, dayStart, window)) continue;
      const startMs = sessionAlignedBucketStart(candle.tsMs, dayStart, window, targetStepMs);
      return { startMs, expected: expectedInWindow(startMs, targetStepMs, sourceStepMs, dayStart, window), source: day.source };
    }
    return null; // inside a break: not part of any bucket
  };

  for (const candle of input.source) {
    if (candle.tsMs < fromMs || candle.tsMs > toMs) continue;
    if (candle.interval !== sourceInterval) continue;
    const bucket = bucketFor(candle);
    if (!bucket) continue;
    if (bucket.source !== null) {
      sessionSource = sessionSource === "NONE" ? bucket.source
        : sessionSource === bucket.source ? sessionSource : "MIXED";
    }
    if (pending && bucket.startMs === pending.startMs) {
      // The source seam promises ascending order; a descending timestamp in
      // the SAME bucket would overwrite close/OI with an older observation
      // (and double-count volume), so it is ignored and reported instead.
      if (candle.tsMs < pending.lastTsMs) { outOfOrder++; continue; }
      addToBucket(pending, candle);
      continue;
    }
    if (pending && bucket.startMs < pending.startMs) { outOfOrder++; continue; }
    flush();
    pending = createBucket(bucket.startMs, bucket.expected, candle);
  }
  flush();

  // Expected buckets: walk the days in range once (bounded). Missing buckets are
  // reported as partial starts, never emitted as fabricated candles.
  let expectedBuckets = 0;
  let unverifiedDays = 0;
  const maxDays = input.maxDays ?? 400;
  let days = 0;
  if (period) {
    const expected = new Set<number>();
    for (let day = istDayStartMs(fromMs); day <= toMs && days < maxDays; day += DAY_MS, days++) {
      const trading = input.isTradingDay?.(day);
      if (trading === null || trading === undefined) { unverifiedDays++; continue; }
      if (trading !== true) continue;
      expected.add(targetInterval === "1W" ? istWeekStartMs(day) : istMonthStartMs(day));
    }
    let inRangeExpected = 0;
    for (const start of expected) {
      const bucketEnd = targetInterval === "1W" ? start + 7 * DAY_MS : istMonthStartMs(nextMonthProbe(start));
      if (start > toMs || bucketEnd <= fromMs) continue;
      inRangeExpected++;
      if (!observed.has(start)) partialBuckets.push(start);
    }
    expectedBuckets = inRangeExpected;
  } else {
    for (let day = istDayStartMs(fromMs); day <= toMs && days < maxDays; day += DAY_MS, days++) {
      const session = input.windowsForDay?.(day);
      if (!session) { unverifiedDays++; continue; }
      for (const window of session.windows) {
        const open = day + window.openMinutes * MINUTE_MS;
        const end = day + window.endMinutes * MINUTE_MS;
        for (let start = open; start < end; start += targetStepMs) {
          if (start < fromMs || start > toMs) continue;
          expectedBuckets++;
          if (!observed.has(start)) partialBuckets.push(start);
        }
      }
    }
  }

  const result: CandleAggregationResult = {
    canonicalId,
    sourceInterval,
    targetInterval,
    fromMs,
    toMs,
    sessionSource,
    candles,
    partialBuckets,
    expectedBuckets,
    unverifiedDays,
    complete: outOfOrder === 0 && partialBuckets.length === 0 && expectedBuckets > 0 && unverifiedDays === 0,
    reason: outOfOrder > 0
      ? `${outOfOrder} out-of-order source candle(s) ignored`
      : unverifiedDays > 0
        ? `${unverifiedDays} day(s) unverified (no calendar), completeness cannot be asserted`
        : candles.length === 0 ? "no source candles in range" : null
  };
  return candleAggregationResultSchema.parse(result);
}

/** Step for a target interval without importing the scheduling module. */
function intervalStepFor(interval: CandleInterval): number {
  const m = /^(\d+)m$/.exec(interval);
  if (m) return Number(m[1]) * MINUTE_MS;
  if (interval === "1D") return DAY_MS;
  if (interval === "1W") return 7 * DAY_MS;
  return 30 * DAY_MS; // 1M is handled as a period class, never here
}

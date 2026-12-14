import {
  DAY_MS,
  IST_OFFSET_MS,
  istDayStartMs,
  istMonthStartMs,
  istWeekStartMs,
  type CandleInterval
} from "@markethub/contracts";

/**
 * Pure scheduling helpers for the historical job runner
 * (SCHEDULER_AND_BACKFILL_PLAN §5.5/§5.7). No I/O, no clock: callers pass
 * `nowMs`. All period arithmetic is exchange-local (IST) calendar arithmetic;
 * UTC ISO strings are never sliced.
 */

const MINUTE_MS = 60_000;

/** Step in ms for intraday intervals; null for period-class intervals. */
export function intervalStepMs(interval: CandleInterval): number | null {
  const m = /^(\d+)m$/.exec(interval);
  if (m) return Number(m[1]) * MINUTE_MS;
  const h = /^(\d+)h$/.exec(interval);
  if (h) return Number(h[1]) * 60 * MINUTE_MS;
  return null;
}

/** Start of the last fully completed candle (never the in-progress one). */
export function lastCompletedCandleStart(nowMs: number, interval: CandleInterval): number {
  const step = intervalStepMs(interval);
  if (step !== null) return Math.floor(nowMs / step) * step - step;
  if (interval === "1D") return istDayStartMs(nowMs) - DAY_MS;
  if (interval === "1W") return istWeekStartMs(nowMs) - 7 * DAY_MS;
  return istMonthStartMs(istMonthStartMs(nowMs) - 1); // previous IST month start
}

/** Start of the period `periods` before the period containing `ms`. */
function periodsBack(ms: number, interval: CandleInterval, periods: number): number {
  const step = intervalStepMs(interval);
  if (step !== null) return ms - periods * step;
  let cursor = ms;
  for (let i = 0; i < periods; i++) {
    if (interval === "1D") cursor = istDayStartMs(cursor) - DAY_MS;
    else if (interval === "1W") cursor = istWeekStartMs(cursor) - 7 * DAY_MS;
    else cursor = istMonthStartMs(istMonthStartMs(cursor) - 1);
  }
  return cursor;
}

export interface IncrementalRangeInput {
  latestStoredMs: number | null;
  /** Cursor floor from terminal jobs (`next_from_ms`, never cleared). */
  floorMs: number | null;
  interval: CandleInterval;
  nowMs: number;
}

export type IncrementalRangePlan =
  | { ok: true; fromMs: number; toMs: number }
  | { ok: false; reason: "INITIAL_BACKFILL_REQUIRED" | "EMPTY_COMPLETED_RANGE" };

/**
 * Incremental plan (plan §5.5): effective start = max(latest stored candle,
 * cursor floor); two-period overlap behind it, clamped at the floor; end at
 * the last completed candle. No stored candle and no floor means an explicit
 * initial backfill is required (never an invented default range).
 */
export function planIncrementalRange(input: IncrementalRangeInput): IncrementalRangePlan {
  // A sentinel/zero floor is not a real cursor: never plan from epoch 0.
  const floorMs = input.floorMs !== null && input.floorMs > 0 ? input.floorMs : null;
  const candidates = [input.latestStoredMs, floorMs].filter((v): v is number => v !== null && Number.isFinite(v));
  if (candidates.length === 0) return { ok: false, reason: "INITIAL_BACKFILL_REQUIRED" };
  const effectiveStart = Math.max(...candidates);
  const toMs = lastCompletedCandleStart(input.nowMs, input.interval);
  let fromMs = periodsBack(effectiveStart, input.interval, 2);
  if (floorMs !== null) fromMs = Math.max(fromMs, floorMs);
  if (fromMs > toMs) return { ok: false, reason: "EMPTY_COMPLETED_RANGE" };
  return { ok: true, fromMs, toMs };
}

/** Add calendar months with IST day-of-month clamping (Jan 31 + 1m = Feb 28/29). */
function addIstMonths(ms: number, months: number): number {
  const shifted = new Date(ms + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + months;
  const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const result = new Date(0);
  result.setUTCFullYear(year, month, Math.min(shifted.getUTCDate(), maxDay));
  result.setUTCHours(shifted.getUTCHours(), shifted.getUTCMinutes(), shifted.getUTCSeconds(), shifted.getUTCMilliseconds());
  return result.getTime() - IST_OFFSET_MS;
}

/**
 * Provider-safe request windows (plan §5.7), common-safe for v1:
 * 1-15m → 1 calendar month (Upstox); >15m and hours → 1 quarter (Upstox,
 * tighter than FYERS 100 days); 1D/1W/1M → 366 days (FYERS). Inclusive and
 * contiguous: the next chunk starts 1 ms after the previous end.
 */
export function planHistoricalChunks(
  fromMs: number,
  toMs: number,
  interval: CandleInterval
): Array<{ fromMs: number; toMs: number }> {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) return [];
  const minutes = intervalStepMs(interval);
  const monthsLimit =
    minutes === null ? null : minutes <= 15 * MINUTE_MS ? 1 : minutes <= 300 * MINUTE_MS || /^\d+h$/.test(interval) ? 3 : null;
  const daysLimit = interval === "1D" || interval === "1W" || interval === "1M" ? 366 : null;
  const chunkEnd = (cursor: number): number => {
    if (daysLimit !== null) return cursor + daysLimit * DAY_MS - 1;
    if (monthsLimit !== null) return addIstMonths(cursor, monthsLimit) - 1;
    return toMs;
  };
  const chunks: Array<{ fromMs: number; toMs: number }> = [];
  let cursor = fromMs;
  while (cursor <= toMs) {
    const end = Math.min(chunkEnd(cursor), toMs);
    chunks.push({ fromMs: cursor, toMs: end });
    if (end >= toMs) break;
    cursor = end + 1;
  }
  return chunks;
}

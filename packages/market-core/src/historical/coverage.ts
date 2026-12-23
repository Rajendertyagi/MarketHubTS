import {
  DAY_MS,
  candleCoverageReportSchema,
  istDayStartMs,
  type CandleCoverageReport,
  type CandleInterval,
  type CandleMissingRange,
  type CandleRangeNote,
  type MarketSessionWindow
} from "@markethub/contracts";

/**
 * Gap-aware coverage (DATA_LAYER_UPGRADE_PLAN §6 P2, owner scope item 4).
 *
 * Coverage is verified against EXPECTED timestamps derived from the verified
 * session calendar (never from the latest stored candle): a session is
 * complete only when no gaps remain. Stored rows are read through bounded
 * keyset pages in ascending order, so the assessment streams both sides and
 * never materializes the full candle array. Authoritative UNAVAILABLE range
 * notes suppress expectations they fully cover (permanent provider limits).
 */

const MINUTE_MS = 60_000;

export interface CoverageDay {
  dayStartMs: number;
  state: "OPEN" | "CLOSED" | "UNKNOWN";
  windows: MarketSessionWindow[];
}

/**
 * One calendar decision per IST day in [fromMs, toMs], bounded by maxDays.
 * A missing decision is UNKNOWN (fail closed), never assumed OPEN/CLOSED.
 */
export function buildCoverageDays(input: {
  fromMs: number;
  toMs: number;
  decideDay: (dayStartMs: number) => { state: "OPEN" | "CLOSED" | "UNKNOWN"; windows: MarketSessionWindow[] } | null;
  maxDays?: number;
}): { days: CoverageDay[]; truncated: boolean } {
  const maxDays = input.maxDays ?? 400;
  const days: CoverageDay[] = [];
  let cursor = istDayStartMs(input.fromMs);
  while (cursor <= input.toMs) {
    if (days.length >= maxDays) return { days, truncated: true };
    const decision = input.decideDay(cursor);
    days.push({
      dayStartMs: cursor,
      state: decision?.state ?? "UNKNOWN",
      windows: decision?.windows ?? []
    });
    cursor += DAY_MS;
  }
  return { days, truncated: false };
}

function expectedForDay(day: CoverageDay, interval: CandleInterval): number[] {
  if (day.state !== "OPEN") return [];
  if (interval === "1D") return [day.dayStartMs];
  const step = intervalStepMs(interval);
  if (step === null) return []; // period classes are not session-scoped
  const starts: number[] = [];
  for (const window of day.windows) {
    const open = day.dayStartMs + window.openMinutes * MINUTE_MS;
    const end = day.dayStartMs + window.endMinutes * MINUTE_MS;
    for (let t = open; t < end; t += step) starts.push(t);
  }
  return starts;
}

/** Intraday step for a candle interval; null for period classes. */
function intervalStepMs(interval: CandleInterval): number | null {
  const m = /^(\d+)m$/.exec(interval);
  if (m) return Number(m[1]) * MINUTE_MS;
  return null;
}

/**
 * An OPEN intraday day whose windows are empty (or all underivable) yields no
 * expectations, so it can never be treated as covered: the calendar said the
 * session was open but gave us nothing to verify against. 1D and period
 * classes are not window-scoped.
 */
function hasUnverifiableWindow(day: CoverageDay, interval: CandleInterval): boolean {
  if (day.state !== "OPEN" || interval === "1D" || intervalStepMs(interval) === null) return false;
  return !day.windows.some((w) => w.endMinutes > w.openMinutes);
}

function coveredByUnavailable(notes: CandleRangeNote[], tsMs: number): boolean {
  return notes.some((n) => n.kind === "UNAVAILABLE" && n.rangeStartMs <= tsMs && n.rangeEndMs >= tsMs);
}

export interface AssessCandleCoverageInput {
  canonicalId: string;
  interval: CandleInterval;
  fromMs: number;
  toMs: number;
  days: CoverageDay[];
  /** True when the day list spans the whole requested range (no day cap hit). */
  daysTruncated?: boolean;
  readStoredPage: (afterTsMs: number | null, limit: number) => number[];
  notes?: CandleRangeNote[];
  pageSize?: number;
  /** Defensive bound on expected starts examined (default 100_000). */
  maxExpectedStarts?: number;
}

export function assessCandleCoverage(input: AssessCandleCoverageInput): CandleCoverageReport {
  const pageSize = Math.max(1, input.pageSize ?? 5000);
  const maxExpected = input.maxExpectedStarts ?? 100_000;
  const notes = input.notes ?? [];
  const calendarBacked = input.days.length > 0 &&
    input.days.every((d) => d.state !== "UNKNOWN") &&
    !input.days.some((d) => hasUnverifiableWindow(d, input.interval));

  // Pull-based stored-timestamp stream: one bounded page at a time.
  let page: number[] = [];
  let pageIndex = 0;
  let lastRead: number | null = null;
  let exhausted = false;
  const nextStored = (): number | null => {
    while (pageIndex >= page.length && !exhausted) {
      page = input.readStoredPage(lastRead, pageSize);
      pageIndex = 0;
      if (page.length === 0) { exhausted = true; break; }
      lastRead = page[page.length - 1]!;
      if (page.length < pageSize) exhausted = true;
    }
    if (pageIndex >= page.length) return null;
    return page[pageIndex++]!;
  };

  let storedTs = nextStored();
  let expectedCount = 0;
  let presentCount = 0;
  let unavailableCovered = 0;
  let truncated = input.daysTruncated === true;
  const missing: CandleMissingRange[] = [];
  let previousMissing: { dayStartMs: number; tsMs: number } | null = null;

  outer:
  for (const day of input.days) {
    for (const ts of expectedForDay(day, input.interval)) {
      if (ts < input.fromMs || ts > input.toMs) continue;
      if (expectedCount >= maxExpected) { truncated = true; break outer; }
      expectedCount++;
      if (coveredByUnavailable(notes, ts)) {
        unavailableCovered++;
        previousMissing = null;
        continue;
      }
      // Advance the stored stream up to this expectation (both ascending).
      while (storedTs !== null && storedTs < ts) storedTs = nextStored();
      if (storedTs === ts) {
        presentCount++;
        storedTs = nextStored();
        previousMissing = null;
        continue;
      }
      // Missing: extend a contiguous run on the same session day, else start one.
      if (previousMissing && previousMissing.dayStartMs === day.dayStartMs) {
        missing[missing.length - 1]!.toMs = ts;
      } else {
        missing.push({ fromMs: ts, toMs: ts });
      }
      previousMissing = { dayStartMs: day.dayStartMs, tsMs: ts };
    }
  }

  const complete = calendarBacked && !truncated && missing.length === 0;
  return candleCoverageReportSchema.parse({
    canonicalId: input.canonicalId,
    interval: input.interval,
    fromMs: input.fromMs,
    toMs: input.toMs,
    basis: calendarBacked ? "CALENDAR_BACKED" : "SESSION_UNKNOWN",
    expectedCount,
    presentCount,
    unavailableCovered,
    missing,
    complete,
    truncated
  });
}

/** Defensive bound for one coverage assessment window in days. */
export const COVERAGE_MAX_DAYS = 400;

/**
 * Merge missing runs separated by at most `maxGapMs` into fetchable spans.
 * Coverage reports keep the exact runs; gap-fill plans merged spans so a
 * multi-day backfill is split by provider limits instead of issuing one
 * request per day. Re-fetching the small covered slivers inside a merged span
 * is idempotent (first write wins) and never fabricates data.
 */
export function mergeMissingRanges(ranges: CandleMissingRange[], maxGapMs: number): CandleMissingRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.fromMs - b.fromMs);
  const merged: CandleMissingRange[] = [{ ...sorted[0]! }];
  for (const range of sorted.slice(1)) {
    const last = merged[merged.length - 1]!;
    if (range.fromMs - last.toMs <= maxGapMs) last.toMs = Math.max(last.toMs, range.toMs);
    else merged.push({ ...range });
  }
  return merged;
}

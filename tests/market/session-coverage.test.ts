import { describe, expect, test } from "bun:test";
import {
  parseIstDateOnly,
  type CandleRangeNote,
  type MarketSessionWindow
} from "../../packages/contracts/src/index";
import { assessCandleCoverage, buildCoverageDays, type CoverageDay } from "../../packages/market-core/src/index";

const CANON = "v1|NSE|EQ|EQ|CODE:SBIN";
const MIN = 60_000;
const DAY_START = parseIstDateOnly("2026-01-07");
const CASH: MarketSessionWindow[] = [{ openMinutes: 555, endMinutes: 930 }]; // 375 minutes

function day(over: Partial<CoverageDay> = {}): CoverageDay {
  return { dayStartMs: DAY_START, state: "OPEN", windows: CASH, ...over };
}

function pagedReader(stored: number[], pageSize: number, calls: Array<number | null> = []) {
  return (after: number | null, limit: number): number[] => {
    calls.push(after);
    const effective = Math.min(limit, pageSize);
    return stored.filter((t) => t >= DAY_START && (after === null || t > after)).slice(0, effective);
  };
}

function note(over: Partial<CandleRangeNote> = {}): CandleRangeNote {
  return {
    canonicalId: CANON, interval: "1m", provider: "UPSTOX",
    rangeStartMs: DAY_START, kind: "UNAVAILABLE", rangeEndMs: DAY_START,
    reasonCode: "ENTITLEMENT", reasonJson: "{}",
    requestedAtMs: 0, updatedAtMs: 0,
    ...over
  };
}

describe("P2 gap-aware coverage", () => {
  test("an empty session is one missing run and never complete", () => {
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day()], readStoredPage: pagedReader([], 100)
    });
    expect(report.expectedCount).toBe(375);
    expect(report.presentCount).toBe(0);
    expect(report.missing).toEqual([{ fromMs: DAY_START + 555 * MIN, toMs: DAY_START + 929 * MIN }]);
    expect(report.complete).toBe(false);
    expect(report.basis).toBe("CALENDAR_BACKED");
  });

  test("a single late candle does not make the session complete", () => {
    // This is the P1 regression: latest candle alone was treated as coverage.
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day()], readStoredPage: pagedReader([DAY_START + 929 * MIN], 100)
    });
    expect(report.presentCount).toBe(1);
    expect(report.complete).toBe(false);
    expect(report.missing.length).toBe(1);
    expect(report.missing[0]).toEqual({ fromMs: DAY_START + 555 * MIN, toMs: DAY_START + 928 * MIN });
  });

  test("a fully stored session is complete", () => {
    const stored: number[] = [];
    for (let m = 555; m < 930; m++) stored.push(DAY_START + m * MIN);
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day()], readStoredPage: pagedReader(stored, 50), pageSize: 50
    });
    expect(report.presentCount).toBe(375);
    expect(report.missing).toEqual([]);
    expect(report.complete).toBe(true);
  });

  test("authoritative UNAVAILABLE notes suppress expectations they cover", () => {
    const stored: number[] = [];
    for (let m = 560; m < 930; m++) stored.push(DAY_START + m * MIN);
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day()],
      readStoredPage: pagedReader(stored, 50),
      pageSize: 50,
      notes: [note({ rangeStartMs: DAY_START + 555 * MIN, rangeEndMs: DAY_START + 559 * MIN })]
    });
    expect(report.unavailableCovered).toBe(5);
    expect(report.missing).toEqual([]);
    expect(report.complete).toBe(true);
  });

  test("a partial note never suppresses the fetchable remainder", () => {
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day()], readStoredPage: pagedReader([], 100),
      notes: [note({ rangeStartMs: DAY_START + 555 * MIN, rangeEndMs: DAY_START + 559 * MIN })]
    });
    expect(report.unavailableCovered).toBe(5);
    expect(report.missing[0]!.fromMs).toBe(DAY_START + 560 * MIN);
  });

  test("stored rows are streamed in bounded pages, not one full array", () => {
    const calls: Array<number | null> = [];
    const stored: number[] = [];
    for (let m = 555; m < 600; m++) stored.push(DAY_START + m * MIN);
    assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day()], readStoredPage: pagedReader(stored, 10, calls), pageSize: 10
    });
    expect(calls.length).toBeGreaterThanOrEqual(5); // 45 rows / 10 per page
    expect(calls[0]).toBeNull();
    expect(calls[1]).not.toBeNull(); // keyset cursor, never a full read
  });

  test("an UNKNOWN day makes the basis unverified and can never be complete", () => {
    const stored: number[] = [];
    for (let m = 555; m < 930; m++) stored.push(DAY_START + m * MIN);
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day({ state: "UNKNOWN", windows: CASH })],
      readStoredPage: pagedReader(stored, 100)
    });
    expect(report.basis).toBe("SESSION_UNKNOWN");
    expect(report.complete).toBe(false);
  });

  test("a CLOSED day expects nothing and is honestly complete", () => {
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day({ state: "CLOSED", windows: [] })], readStoredPage: pagedReader([], 100)
    });
    expect(report.expectedCount).toBe(0);
    expect(report.complete).toBe(true);
  });

  test("an OPEN intraday day with no derivable windows is unverified, never complete", () => {
    // The calendar says OPEN but supplies no usable window: there is nothing
    // to derive expectations from, so an empty read must NOT look complete.
    const noWindows = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day({ windows: [] })], readStoredPage: pagedReader([], 100)
    });
    expect(noWindows.expectedCount).toBe(0);
    expect(noWindows.basis).toBe("SESSION_UNKNOWN");
    expect(noWindows.complete).toBe(false);

    const underivable = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day({ windows: [{ openMinutes: 600, endMinutes: 600 }] })], readStoredPage: pagedReader([], 100)
    });
    expect(underivable.basis).toBe("SESSION_UNKNOWN");
    expect(underivable.complete).toBe(false);
  });

  test("1D coverage does not depend on intraday windows", () => {
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1D", fromMs: DAY_START, toMs: DAY_START + 86_400_000 - 1,
      days: [day({ windows: [] })], readStoredPage: pagedReader([DAY_START], 100)
    });
    expect(report.expectedCount).toBe(1);
    expect(report.complete).toBe(true);
  });

  test("bounded expectation guard marks the report truncated", () => {
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 930 * MIN - 1,
      days: [day()], readStoredPage: pagedReader([], 100), maxExpectedStarts: 10
    });
    expect(report.truncated).toBe(true);
    expect(report.expectedCount).toBe(10);
    expect(report.complete).toBe(false);
  });

  test("break windows exclude minutes outside each window", () => {
    const windows: MarketSessionWindow[] = [
      { openMinutes: 555, endMinutes: 600 },
      { openMinutes: 615, endMinutes: 660 }
    ];
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: DAY_START + 660 * MIN - 1,
      days: [day({ windows })], readStoredPage: pagedReader([], 100)
    });
    expect(report.expectedCount).toBe(45 + 45);
  });

  test("missing runs break at IST day boundaries", () => {
    const nextDay = DAY_START + 86_400_000;
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1m", fromMs: DAY_START, toMs: nextDay + 930 * MIN - 1,
      days: [day(), day({ dayStartMs: nextDay })], readStoredPage: pagedReader([], 100)
    });
    expect(report.missing.length).toBe(2);
    expect(report.missing[0]!.fromMs).toBe(DAY_START + 555 * MIN);
    expect(report.missing[1]!.fromMs).toBe(nextDay + 555 * MIN);
  });

  test("1D expectations are the IST day start, one per verified session", () => {
    const report = assessCandleCoverage({
      canonicalId: CANON, interval: "1D", fromMs: DAY_START, toMs: DAY_START + 86_400_000 - 1,
      days: [day()], readStoredPage: pagedReader([], 100)
    });
    expect(report.expectedCount).toBe(1);
    expect(report.missing).toEqual([{ fromMs: DAY_START, toMs: DAY_START }]);
  });

  test("buildCoverageDays spans the range, marks missing decisions UNKNOWN and caps work", () => {
    const { days, truncated } = buildCoverageDays({
      fromMs: DAY_START, toMs: DAY_START + 3 * 86_400_000,
      decideDay: (dayStart) => dayStart === DAY_START ? { state: "OPEN", windows: CASH } : null
    });
    expect(truncated).toBe(false);
    expect(days.length).toBe(4);
    expect(days[0]!.state).toBe("OPEN");
    expect(days[1]!.state).toBe("UNKNOWN");

    const capped = buildCoverageDays({
      fromMs: DAY_START, toMs: DAY_START + 10 * 86_400_000,
      decideDay: () => ({ state: "OPEN", windows: CASH }), maxDays: 3
    });
    expect(capped.days.length).toBe(3);
    expect(capped.truncated).toBe(true);
  });
});

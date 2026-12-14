import { describe, expect, test } from "bun:test";
import {
  CASH_SESSION,
  EXPIRING_INDEX_DERIVATIVE_SESSION,
  FNO_SESSION,
  containingCandleStart,
  lastCompletedCandleStart,
  planHistoricalChunks,
  planIncrementalRange
} from "../../packages/market-core/src/index";

const IST = (iso: string) => Date.parse(`${iso}+05:30`);
const DAY = 24 * 60 * 60 * 1000;

describe("lastCompletedCandleStart", () => {
  test("intraday excludes the current candle and anchors to the IST session grid", () => {
    // First candle of a session starts at 09:15 IST; before one completes the
    // previous session's last full candle is returned.
    const at0917 = IST("2026-01-05T09:17:00"); // Monday
    expect(lastCompletedCandleStart(at0917, "5m")).toBe(IST("2026-01-02T15:25:00")); // Friday's last 5m
    expect(lastCompletedCandleStart(at0917, "1m")).toBe(IST("2026-01-05T09:16:00")); // 1m candles completed since 09:15
    expect(lastCompletedCandleStart(IST("2026-01-05T09:22:00"), "5m")).toBe(IST("2026-01-05T09:15:00"));
    // Steps that do not divide the 375-minute session stay on the 09:15 grid.
    expect(lastCompletedCandleStart(IST("2026-01-05T10:05:00"), "20m")).toBe(IST("2026-01-05T09:35:00"));
    expect(lastCompletedCandleStart(IST("2026-01-05T10:05:00"), "45m")).toBe(IST("2026-01-05T09:15:00"));
    expect(lastCompletedCandleStart(IST("2026-01-05T10:05:00"), "60m")).toBe(IST("2026-01-02T14:15:00"));
    expect(lastCompletedCandleStart(IST("2026-01-05T14:30:00"), "60m")).toBe(IST("2026-01-05T13:15:00"));
    expect(lastCompletedCandleStart(IST("2026-01-05T11:00:00"), "240m")).toBe(IST("2026-01-02T09:15:00"));
    // After the close the last candle fully inside the session is returned and
    // no candle crossing 15:30 is ever returned.
    expect(lastCompletedCandleStart(IST("2026-01-05T16:00:00"), "20m")).toBe(IST("2026-01-05T14:55:00"));
    expect(lastCompletedCandleStart(IST("2026-01-05T15:10:00"), "45m")).toBe(IST("2026-01-05T13:45:00"));
    // Weekend and pre-open fall back to the previous weekday session.
    expect(lastCompletedCandleStart(IST("2026-01-03T11:00:00"), "5m")).toBe(IST("2026-01-02T15:25:00")); // Saturday
    expect(lastCompletedCandleStart(IST("2026-01-05T09:00:00"), "5m")).toBe(IST("2026-01-02T15:25:00"));
  });

  test("daily/weekly/monthly anchor to the previous IST period", () => {
    const now = IST("2026-01-05T10:00:00"); // Monday
    expect(lastCompletedCandleStart(now, "1D")).toBe(IST("2026-01-04T00:00:00"));
    expect(lastCompletedCandleStart(now, "1W")).toBe(IST("2025-12-29T00:00:00")); // previous Monday
    expect(lastCompletedCandleStart(now, "1M")).toBe(IST("2025-12-01T00:00:00"));
  });
});

describe("containingCandleStart", () => {
  test("uses the IST session grid", () => {
    expect(containingCandleStart(IST("2026-01-05T10:05:00"), "20m")).toBe(IST("2026-01-05T09:55:00"));
    expect(containingCandleStart(IST("2026-01-05T09:20:00"), "20m")).toBe(IST("2026-01-05T09:15:00"));
    expect(containingCandleStart(IST("2026-01-05T10:05:00"), "1D")).toBe(IST("2026-01-05T00:00:00"));
  });
});

describe("session profiles at the close", () => {
  test("F&O 15:45 close extends the completed grid; expiring/cash stays 15:30", () => {
    const at = (iso: string) => IST(iso);
    // 20m at 15:50: F&O last full candle 15:15-15:35; cash 14:55-15:15.
    expect(lastCompletedCandleStart(at("2026-12-14T15:50:00"), "20m", FNO_SESSION)).toBe(at("2026-12-14T15:15:00"));
    expect(lastCompletedCandleStart(at("2026-12-14T15:50:00"), "20m", CASH_SESSION)).toBe(at("2026-12-14T14:55:00"));
    expect(lastCompletedCandleStart(at("2026-12-14T15:50:00"), "20m", EXPIRING_INDEX_DERIVATIVE_SESSION)).toBe(at("2026-12-14T14:55:00"));
    // 1m at 15:44: F&O allows 15:43 as completed; cash stopped at 15:29.
    expect(lastCompletedCandleStart(at("2026-12-14T15:44:00"), "1m", FNO_SESSION)).toBe(at("2026-12-14T15:43:00"));
    expect(lastCompletedCandleStart(at("2026-12-14T15:44:00"), "1m", CASH_SESSION)).toBe(at("2026-12-14T15:29:00"));
    // 45m: no grid difference near the close (both 14:30), but never crosses either close.
    expect(lastCompletedCandleStart(at("2026-12-14T15:20:00"), "45m", FNO_SESSION)).toBe(at("2026-12-14T14:30:00"));
    expect(lastCompletedCandleStart(at("2026-12-14T15:20:00"), "45m", CASH_SESSION)).toBe(at("2026-12-14T14:30:00"));
  });
});

describe("planIncrementalRange", () => {
  const now = IST("2026-01-10T12:00:00");

  test("no stored candle and no floor requires an explicit initial backfill", () => {
    expect(planIncrementalRange({ latestStoredMs: null, floorMs: null, interval: "1D", nowMs: now }))
      .toEqual({ ok: false, reason: "INITIAL_BACKFILL_REQUIRED" });
    // A sentinel/zero floor is not a real cursor (never plan from epoch 0).
    expect(planIncrementalRange({ latestStoredMs: null, floorMs: 0, interval: "1D", nowMs: now }))
      .toEqual({ ok: false, reason: "INITIAL_BACKFILL_REQUIRED" });
  });

  test("a floor with no candles takes precedence over INITIAL_BACKFILL_REQUIRED", () => {
    const floor = IST("2026-01-05T00:00:00");
    const plan = planIncrementalRange({ latestStoredMs: null, floorMs: floor, interval: "1D", nowMs: now });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.fromMs).toBe(floor); // never re-requests a floor-excluded range
  });

  test("two-period overlap behind the effective start, clamped at the floor, ending at the last completed candle", () => {
    const latest = IST("2026-01-08T00:00:00");
    const plan = planIncrementalRange({ latestStoredMs: latest, floorMs: null, interval: "1D", nowMs: now });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.fromMs).toBe(IST("2026-01-06T00:00:00")); // two days back
      expect(plan.toMs).toBe(IST("2026-01-09T00:00:00")); // last completed IST day
    }
    const floor = IST("2026-01-07T00:00:00");
    const clamped = planIncrementalRange({ latestStoredMs: latest, floorMs: floor, interval: "1D", nowMs: now });
    expect(clamped.ok).toBe(true);
    if (clamped.ok) expect(clamped.fromMs).toBe(floor);
  });

  test("inverted completed range is rejected, not requested", () => {
    // Stored candle is already in the future relative to the completed end.
    const latest = IST("2026-01-20T00:00:00");
    expect(planIncrementalRange({ latestStoredMs: latest, floorMs: null, interval: "1D", nowMs: now }))
      .toEqual({ ok: false, reason: "EMPTY_COMPLETED_RANGE" });
  });
});

describe("planHistoricalChunks", () => {
  const contiguous = (chunks: Array<{ fromMs: number; toMs: number }>, fromMs: number, toMs: number) => {
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]!.fromMs).toBe(fromMs);
    expect(chunks[chunks.length - 1]!.toMs).toBe(toMs);
    for (let i = 1; i < chunks.length; i++) expect(chunks[i]!.fromMs).toBe(chunks[i - 1]!.toMs + 1);
  };

  test("single-day request is one exact inclusive chunk", () => {
    const day = IST("2026-01-05T00:00:00");
    expect(planHistoricalChunks(day, day, "1D")).toEqual([{ fromMs: day, toMs: day }]);
  });

  test("minutes 1-15 use one-calendar-month chunks with month-end clamping", () => {
    const from = Date.parse("2026-01-31T00:00:00Z");
    const to = Date.parse("2026-04-05T00:00:00Z");
    const chunks = planHistoricalChunks(from, to, "5m");
    contiguous(chunks, from, to);
    expect(chunks[0]!.toMs).toBe(Date.parse("2026-02-27T23:59:59.999Z")); // Jan 31 + 1 month clamped to Feb 28 00:00 - 1ms
  });

  test("leap-year month clamp: Jan 31 2024 + 1 month ends at Feb 29", () => {
    const from = Date.parse("2024-01-31T00:00:00Z");
    const to = Date.parse("2024-03-15T00:00:00Z");
    const chunks = planHistoricalChunks(from, to, "1m");
    expect(chunks[0]!.toMs).toBe(Date.parse("2024-02-28T23:59:59.999Z")); // Feb 29 00:00 - 1ms
  });

  test(">15m and hours use quarter chunks (Upstox tighter than FYERS 100 days)", () => {
    const from = Date.parse("2026-01-01T00:00:00Z");
    const to = Date.parse("2026-08-01T00:00:00Z");
    const chunks = planHistoricalChunks(from, to, "30m");
    contiguous(chunks, from, to);
    expect(chunks[0]!.toMs).toBe(Date.parse("2026-03-31T23:59:59.999Z")); // Jan 1 + 3 months = Apr 1 00:00 - 1ms
  });

  test("daily/weekly/monthly use 366-day chunks", () => {
    const from = Date.parse("2024-02-29T00:00:00Z");
    const to = Date.parse("2025-06-01T00:00:00Z");
    const chunks = planHistoricalChunks(from, to, "1D");
    contiguous(chunks, from, to);
    expect(chunks[0]!.toMs).toBe(from + 366 * DAY - 1);
  });

  test("inverted range yields no chunks", () => {
    expect(planHistoricalChunks(100, 50, "1D")).toEqual([]);
  });
});

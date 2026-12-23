import { describe, expect, test } from "bun:test";
import {
  FYERS_EMERGENCY_RATE_GATE_LIMITS,
  FYERS_RATE_GATE_LIMITS,
  UPSTOX_RATE_GATE_LIMITS,
  assessRateGate,
  emptyRateGateState,
  parseRateGateState,
  pruneRateGateWindows,
  rateGateLimitsFor,
  rateGateModeFor,
  recordRateGateRequest,
  rollRateGateDay
} from "../../packages/market-core/src/index";

const MIN = 60_000;
const IST_DATE = "2026-12-14";
const NOW = Date.parse("2026-12-14T10:00:00+05:30"); // 04:30Z

describe("rate gate accounting (pure)", () => {
  test("minimum spacing applies to every lane", () => {
    let state = emptyRateGateState(IST_DATE);
    state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW });
    const scheduled = assessRateGate(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW + 300, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS });
    expect(scheduled.admit).toBe(true);
    expect(scheduled.waitMs).toBe(1000); // 1300 - 300
    const interactive = assessRateGate(state, { context: "INTERACTIVE", bucket: "data", nowMs: NOW + 300, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS });
    expect(interactive.admit).toBe(true);
    expect(interactive.waitMs).toBe(1000); // spacing still protects the account
  });

  test("scheduled day ceiling refuses while interactive keeps its reserved share", () => {
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < FYERS_RATE_GATE_LIMITS.maxDayRequests!; i++) {
      state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW + i * 1300 });
    }
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW + 10_000_000, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "SCHEDULED_DAILY_CAP" });
    expect(assessRateGate(state, { context: "INTERACTIVE", bucket: "data", nowMs: NOW + 10_000_000, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }).admit).toBe(true);
    expect(assessRateGate(state, { context: "BACKFILL", bucket: "data", nowMs: NOW + 10_000_000, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "SCHEDULED_DAILY_CAP" });
  });

  test("backfill cap is independent of the overall scheduled ceiling", () => {
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < FYERS_RATE_GATE_LIMITS.maxBackfillDayRequests!; i++) {
      state = recordRateGateRequest(state, { context: "BACKFILL", bucket: "data", nowMs: NOW + i * 1300 });
    }
    expect(assessRateGate(state, { context: "BACKFILL", bucket: "data", nowMs: NOW + 10_000_000, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "BACKFILL_DAILY_CAP" });
    // Scheduled incremental work is not blocked by the backfill cap.
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW + 10_000_000, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }).admit).toBe(true);
  });

  test("Upstox rolling 30-minute window prunes by timestamp and refuses scheduled at the cap", () => {
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < UPSTOX_RATE_GATE_LIMITS.maxRequestsPerWindow!; i++) {
      state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "historical", nowMs: NOW + i * 1000 });
    }
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "historical", nowMs: NOW + 400_000, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "WINDOW_CAP" });
    // A different API family is a different bucket and stays admissible.
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "option-chain", nowMs: NOW + 400_000, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }).admit).toBe(true);
    // 31 minutes later the window has rolled and admission returns.
    state = pruneRateGateWindows(state, NOW + 31 * MIN, UPSTOX_RATE_GATE_LIMITS.windowMs!);
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "historical", nowMs: NOW + 31 * MIN, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }).admit).toBe(true);
  });

  test("IST day rollover resets day counters but never clears rolling windows", () => {
    let state = emptyRateGateState("2026-12-13");
    state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW });
    const rolled = rollRateGateDay(state, IST_DATE);
    expect(rolled.day.requests).toBe(0);
    expect(rolled.day.backfillAttempts).toBe(0);
    expect(rolled.day.historyRequests).toBe(0);
    expect(rolled.day.interactiveRequests).toBe(0);
    expect(rolled.buckets.data!.timestamps.length).toBe(1); // rolling window intact
  });

  // --- P1 lane caps -------------------------------------------------------

  test("Upstox P1: 600/30min, 2,000/day all-lane, 1,200 history reserve", () => {
    expect(UPSTOX_RATE_GATE_LIMITS.maxRequestsPerWindow).toBe(600);
    expect(UPSTOX_RATE_GATE_LIMITS.maxAppDayRequests).toBe(2000);
    expect(UPSTOX_RATE_GATE_LIMITS.reservedDayRequests).toBe(1200);
    expect(UPSTOX_RATE_GATE_LIMITS.maxDayRequests).toBe(1200);
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < 1200; i++) {
      state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "historical", nowMs: NOW + i * 1000 });
    }
    const later = NOW + 1200 * 1000 + 31 * MIN;
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "historical", nowMs: later, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "SCHEDULED_DAILY_CAP" });
    // Interactive keeps its protected 800 share even after history used its 1,200.
    expect(assessRateGate(state, { context: "INTERACTIVE", bucket: "quotes", nowMs: later, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }).admit).toBe(true);
  });

  test("Upstox P1: interactive stops at its 800 share, then the all-lane 2,000 cap applies", () => {
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < 800; i++) {
      state = recordRateGateRequest(state, { context: "INTERACTIVE", bucket: "quotes", nowMs: NOW + i * 1000 });
    }
    const later = NOW + 800 * 1000 + 31 * MIN;
    expect(assessRateGate(state, { context: "INTERACTIVE", bucket: "quotes", nowMs: later, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "APP_DAILY_CAP" });
    // History reserve untouched by interactive traffic.
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "historical", nowMs: later, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }).admit).toBe(true);
    for (let i = 0; i < 1200; i++) {
      state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "historical", nowMs: NOW + 800 * 1000 + i * 1000 });
    }
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "historical", nowMs: later, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "APP_DAILY_CAP" }); // 2,000 all-lane cap wins over the lane cap
  });

  test("FYERS explicit rolling 40/min window beside 1,300 ms spacing", () => {
    expect(FYERS_RATE_GATE_LIMITS.maxRequestsPerWindow).toBe(40);
    expect(FYERS_RATE_GATE_LIMITS.windowMs).toBe(60_000);
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < 40; i++) {
      state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW + i * 1300 });
    }
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW + 40 * 1300, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "WINDOW_CAP" });
    const afterWindow = pruneRateGateWindows(state, NOW + 62_000, FYERS_RATE_GATE_LIMITS.windowMs!);
    expect(assessRateGate(afterWindow, { context: "SCHEDULED", bucket: "data", nowMs: NOW + 62_000, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }).admit).toBe(true);
  });

  test("the rolling window refuses interactive traffic too (no lane bypass)", () => {
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < FYERS_RATE_GATE_LIMITS.maxRequestsPerWindow!; i++) {
      state = recordRateGateRequest(state, { context: "INTERACTIVE", bucket: "data", nowMs: NOW + i * 1300 });
    }
    // Pre-fix INTERACTIVE returned before the window check and was admitted.
    expect(assessRateGate(state, { context: "INTERACTIVE", bucket: "data", nowMs: NOW + 40 * 1300, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "WINDOW_CAP" });
    // Upstox's 600/30 min window applies to interactive as well.
    let upstox = emptyRateGateState(IST_DATE);
    for (let i = 0; i < UPSTOX_RATE_GATE_LIMITS.maxRequestsPerWindow!; i++) {
      upstox = recordRateGateRequest(upstox, { context: "INTERACTIVE", bucket: "quotes", nowMs: NOW + i * 1000 });
    }
    expect(assessRateGate(upstox, { context: "INTERACTIVE", bucket: "quotes", nowMs: NOW + 600 * 1000, istDate: IST_DATE, limits: UPSTOX_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "WINDOW_CAP" });
  });

  test("FYERS normal mode caps all lanes at 750/day with a 500 history reserve", () => {
    expect(FYERS_RATE_GATE_LIMITS.maxAppDayRequests).toBe(750);
    expect(FYERS_RATE_GATE_LIMITS.reservedDayRequests).toBe(500);
    // The 250-request interactive share is exhaustible in normal mode.
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < 250; i++) {
      state = recordRateGateRequest(state, { context: "INTERACTIVE", bucket: "data", nowMs: NOW - 31 * MIN });
    }
    expect(assessRateGate(state, { context: "INTERACTIVE", bucket: "data", nowMs: NOW, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "APP_DAILY_CAP" });
    // The history reserve is untouched by interactive traffic.
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW, istDate: IST_DATE, limits: FYERS_RATE_GATE_LIMITS }).admit).toBe(true);
  });

  test("FYERS emergency mode is explicit and splits 950 EOD + 250 interactive", () => {
    expect(rateGateModeFor(true)).toBe("NORMAL");
    expect(rateGateModeFor(false)).toBe("EMERGENCY");
    expect(rateGateLimitsFor("FYERS")).toBe(FYERS_RATE_GATE_LIMITS);
    expect(rateGateLimitsFor("FYERS", { mode: "EMERGENCY" })).toBe(FYERS_EMERGENCY_RATE_GATE_LIMITS);
    expect(rateGateLimitsFor("UPSTOX", { mode: "EMERGENCY" })).toBe(UPSTOX_RATE_GATE_LIMITS);
    let state = emptyRateGateState(IST_DATE);
    for (let i = 0; i < 950; i++) {
      state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW + i * 1300 });
    }
    const later = NOW + 950 * 1300 + MIN;
    expect(assessRateGate(state, { context: "SCHEDULED", bucket: "data", nowMs: later, istDate: IST_DATE, limits: FYERS_EMERGENCY_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "SCHEDULED_DAILY_CAP" });
    // Interactive reserve is not borrowed by EOD.
    expect(assessRateGate(state, { context: "INTERACTIVE", bucket: "data", nowMs: later, istDate: IST_DATE, limits: FYERS_EMERGENCY_RATE_GATE_LIMITS }).admit).toBe(true);
    for (let i = 0; i < 250; i++) {
      state = recordRateGateRequest(state, { context: "INTERACTIVE", bucket: "data", nowMs: later + i * 1300 });
    }
    expect(assessRateGate(state, { context: "INTERACTIVE", bucket: "data", nowMs: later + 250 * 1300 + MIN, istDate: IST_DATE, limits: FYERS_EMERGENCY_RATE_GATE_LIMITS }))
      .toEqual({ admit: false, reason: "APP_DAILY_CAP" });
  });

  test("v1 gate state upgrades conservatively; corrupt v2 state fails closed", () => {
    const v1 = JSON.stringify({
      version: 1,
      day: { istDate: IST_DATE, requests: 7, backfillAttempts: 2 },
      buckets: { data: { timestamps: [NOW], lastRequestAtMs: NOW } }
    });
    const upgraded = parseRateGateState(v1, IST_DATE);
    expect(upgraded.version).toBe(2);
    expect(upgraded.day.requests).toBe(7);
    expect(upgraded.day.historyRequests).toBe(7); // unlabeled total counts as history
    expect(upgraded.day.interactiveRequests).toBe(0);
    expect(upgraded.buckets.data!.timestamps).toEqual([NOW]);
    expect(() => parseRateGateState(JSON.stringify({ version: 2, day: { istDate: IST_DATE, requests: -1 }, buckets: {} }), IST_DATE))
      .toThrow("RATE_GATE_STATE_CORRUPT");
  });
});

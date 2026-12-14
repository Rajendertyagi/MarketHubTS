import { describe, expect, test } from "bun:test";
import {
  FYERS_RATE_GATE_LIMITS,
  UPSTOX_RATE_GATE_LIMITS,
  assessRateGate,
  emptyRateGateState,
  pruneRateGateWindows,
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

  test("scheduled day ceiling refuses while interactive is only counted, never refused", () => {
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
    expect(rolled.buckets.data!.timestamps.length).toBe(1); // rolling window intact
  });
});

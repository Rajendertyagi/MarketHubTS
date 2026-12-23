import type { ProviderId } from "@markethub/contracts";

/**
 * Shared REST request gate accounting (SCHEDULER_AND_BACKFILL_PLAN §5.2,
 * owner decision Q3; data-layer P1 updates). This module is the PURE core:
 * state, admission and accounting. Persistence (app_meta, `B` priority),
 * request-context propagation (AsyncLocalStorage) and the wrapped `FetchLike`
 * live in the composition layer.
 *
 * Lanes: INTERACTIVE requests skip the history-lane daily ceilings (they are
 * still counted, and minimum spacing plus the rolling window still protect
 * the account); SCHEDULED and BACKFILL requests are subject to the ceilings,
 * and BACKFILL additionally to its own stricter daily cap (owner Q6).
 *
 * P1 caps (DATA_LAYER_UPGRADE_PLAN §8):
 * - Upstox: 600/rolling 30 min (30% of the official 2,000/30 min), 2,000/day
 *   all-lane app cap with a 1,200 history reserve. The reserve is protected
 *   for SCHEDULED/BACKFILL work: interactive/reference lanes stop at
 *   maxAppDayRequests - reservedDayRequests (800) instead of silently
 *   borrowing the reserve. Unused reserve is deferred, never borrowed.
 * - FYERS: 1,300 ms spacing PLUS an explicit rolling 40/min window (spacing
 *   alone cannot prove the documented >3-minute-limit account block is not
 *   approached), a 750/day normal all-lane cap with a 500 history reserve
 *   (interactive sees 250), and an explicit emergency failover limit set
 *   (1,200/day all-lane: 950 EOD + 250 interactive) used only while Upstox is
 *   unavailable.
 *
 * The rolling window is enforced for every lane: interactive traffic is not
 * exempt from a provider's per-window quota.
 */

export type RequestContext = "INTERACTIVE" | "SCHEDULED" | "BACKFILL";

export interface RateGateLimits {
  /** Minimum spacing between physical requests (ms). */
  minSpacingMs: number;
  /** Rolling-window cap (per bucket). */
  maxRequestsPerWindow?: number;
  windowMs?: number;
  /** Scheduled/backfill daily cap (per lane family). */
  maxDayRequests?: number;
  /** Backfill-only daily cap (owner Q6: 100 physical attempts). */
  maxBackfillDayRequests?: number;
  /** All-lane app-wide daily cap (counts every physical attempt). */
  maxAppDayRequests?: number;
  /**
   * Portion of maxAppDayRequests protected for the history lanes
   * (SCHEDULED/BACKFILL). Interactive/reference lanes are refused once
   * day.requests reaches maxAppDayRequests - reservedDayRequests.
   */
  reservedDayRequests?: number;
}

/**
 * Upstox P1 ceilings. Official Standard limits are 50/s, 500/min,
 * 2,000/30 min per API; the app caps stay far below them.
 */
export const UPSTOX_RATE_GATE_LIMITS: RateGateLimits = {
  minSpacingMs: 1000,
  maxRequestsPerWindow: 600,
  windowMs: 30 * 60_000,
  maxDayRequests: 1200, // history lane
  maxBackfillDayRequests: 100,
  maxAppDayRequests: 2000, // all lanes
  reservedDayRequests: 1200 // history reserve; interactive/reference see 800
};

/**
 * FYERS normal ceilings (non-emergency): 500/day history plus the explicit
 * 40/min window, and a 750/day all-lane cap split as 500 history + 250
 * interactive. Every lane counts toward the rolling window.
 */
export const FYERS_RATE_GATE_LIMITS: RateGateLimits = {
  minSpacingMs: 1300,
  maxRequestsPerWindow: 40,
  windowMs: 60_000,
  maxDayRequests: 500,
  maxBackfillDayRequests: 100,
  maxAppDayRequests: 750, // all lanes
  reservedDayRequests: 500 // history reserve; interactive/reference see 250
};

/**
 * FYERS emergency failover ceilings (owner decision 2026-12-23, revised
 * 2026-12-24), selected explicitly when Upstox is unavailable:
 * 1,200/day all lanes = 950 EOD/history + 250 interactive. Spacing and the
 * rolling 40/min guard are unchanged. The 250 interactive share is reserved
 * (never borrowed by EOD); 1,200 is 24% of the official 5,000/day.
 */
export const FYERS_EMERGENCY_RATE_GATE_LIMITS: RateGateLimits = {
  minSpacingMs: 1300,
  maxRequestsPerWindow: 40,
  windowMs: 60_000,
  maxDayRequests: 950, // EOD/history share
  maxBackfillDayRequests: 100,
  maxAppDayRequests: 1200, // all lanes
  reservedDayRequests: 950 // interactive sees 250
};

export type RateGateMode = "NORMAL" | "EMERGENCY";

/** Explicit mode selector: emergency only while the primary provider is unavailable. */
export function rateGateModeFor(upstoxAvailable: boolean): RateGateMode {
  return upstoxAvailable ? "NORMAL" : "EMERGENCY";
}

export interface RateGateBucketState {
  /** Request timestamps inside the rolling window (all lanes). */
  timestamps: number[];
  lastRequestAtMs: number | null;
}

/**
 * Durable gate state. Version 2 adds per-lane day counters so the history
 * reserve is a real lane split (v1 could only count totals). A v1 payload is
 * upgraded conservatively: its total is counted as history, interactive starts
 * at zero, and rolling-window timestamps are preserved (never silently reset).
 */
export interface RateGateState {
  version: 2;
  /** IST-day counters. IST rollover is a documented assumption (official docs do not state a reset timezone). */
  day: {
    istDate: string;
    requests: number;
    backfillAttempts: number;
    historyRequests: number;
    interactiveRequests: number;
  };
  buckets: Record<string, RateGateBucketState>;
}

export function emptyRateGateState(istDate: string): RateGateState {
  return {
    version: 2,
    day: { istDate, requests: 0, backfillAttempts: 0, historyRequests: 0, interactiveRequests: 0 },
    buckets: {}
  };
}

/**
 * Strictly validate persisted gate state. Corrupt/unknown state fails closed
 * (throws) rather than resetting the budget to zero; the owner reset route is
 * the recovery path. A valid v1 payload is upgraded (see RateGateState).
 */
export function parseRateGateState(raw: string | null, istDate: string): RateGateState {
  if (raw === null) return emptyRateGateState(istDate);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("RATE_GATE_STATE_CORRUPT");
  }
  const s = parsed as Partial<RateGateState> | null;
  const validDayV2 =
    typeof s?.day?.istDate === "string" &&
    typeof s.day.requests === "number" && Number.isSafeInteger(s.day.requests) && s.day.requests >= 0 &&
    typeof s.day.backfillAttempts === "number" && Number.isSafeInteger(s.day.backfillAttempts) && s.day.backfillAttempts >= 0;
  if (!s || (s.version !== 2 && s.version !== 1) || !validDayV2 || typeof s.buckets !== "object" || s.buckets === null) {
    throw new Error("RATE_GATE_STATE_CORRUPT");
  }
  for (const bucket of Object.values(s.buckets)) {
    if (
      !bucket || !Array.isArray(bucket.timestamps) ||
      bucket.timestamps.some((t) => !Number.isFinite(t)) ||
      !(bucket.lastRequestAtMs === null || Number.isFinite(bucket.lastRequestAtMs))
    ) {
      throw new Error("RATE_GATE_STATE_CORRUPT");
    }
  }
  if (s.version === 2) {
    const day = s.day as RateGateState["day"];
    if (
      typeof day.historyRequests !== "number" || !Number.isSafeInteger(day.historyRequests) || day.historyRequests < 0 ||
      typeof day.interactiveRequests !== "number" || !Number.isSafeInteger(day.interactiveRequests) || day.interactiveRequests < 0
    ) {
      throw new Error("RATE_GATE_STATE_CORRUPT");
    }
    return { version: 2, day, buckets: s.buckets };
  }
  // v1 upgrade: total counts as history so background work keeps running and
  // the interactive reserve is never borrowed from an unlabeled total.
  const legacyDay = s.day;
  if (!legacyDay) throw new Error("RATE_GATE_STATE_CORRUPT");
  return {
    version: 2,
    day: {
      istDate: legacyDay.istDate, requests: legacyDay.requests, backfillAttempts: legacyDay.backfillAttempts,
      historyRequests: legacyDay.requests, interactiveRequests: 0
    },
    buckets: s.buckets
  };
}

/** Reset day counters on IST date change; rolling windows are timestamp-pruned only, never cleared. */
export function rollRateGateDay(state: RateGateState, istDate: string): RateGateState {
  if (state.day.istDate === istDate) return state;
  return { ...state, day: { istDate, requests: 0, backfillAttempts: 0, historyRequests: 0, interactiveRequests: 0 } };
}

export function pruneRateGateWindows(state: RateGateState, nowMs: number, windowMs: number): RateGateState {
  const cutoff = nowMs - windowMs;
  const buckets: Record<string, RateGateBucketState> = {};
  for (const [bucket, b] of Object.entries(state.buckets)) {
    buckets[bucket] = { ...b, timestamps: b.timestamps.filter((t) => t > cutoff) };
  }
  return { ...state, buckets };
}

export interface RateGateDecisionInput {
  context: RequestContext;
  bucket: string;
  nowMs: number;
  istDate: string;
  limits: RateGateLimits;
}

export type RateGateAdmission =
  | { admit: true; waitMs: number }
  | { admit: false; reason: "SCHEDULED_DAILY_CAP" | "BACKFILL_DAILY_CAP" | "WINDOW_CAP" | "APP_DAILY_CAP" };

/** Decide admission for one physical request. Never mutates state. */
export function assessRateGate(state: RateGateState, input: RateGateDecisionInput): RateGateAdmission {
  const rolled = rollRateGateDay(state, input.istDate);
  const bucket = rolled.buckets[input.bucket];
  const waitMs = bucket?.lastRequestAtMs != null
    ? Math.max(0, bucket.lastRequestAtMs + input.limits.minSpacingMs - input.nowMs)
    : 0;

  // All-lane app cap applies to every context, including interactive.
  if (input.limits.maxAppDayRequests !== undefined && rolled.day.requests >= input.limits.maxAppDayRequests) {
    return { admit: false, reason: "APP_DAILY_CAP" };
  }
  // Rolling-window cap applies to every lane, interactive included: spacing
  // alone cannot prove a per-window provider quota is respected.
  if (input.limits.maxRequestsPerWindow !== undefined && input.limits.windowMs !== undefined) {
    const cutoff = input.nowMs - input.limits.windowMs;
    const inWindow = (bucket?.timestamps ?? []).filter((t) => t > cutoff).length;
    if (inWindow >= input.limits.maxRequestsPerWindow) return { admit: false, reason: "WINDOW_CAP" };
  }
  if (input.context === "INTERACTIVE") {
    // Reserved history share: interactive/reference lanes never consume it.
    if (input.limits.maxAppDayRequests !== undefined && input.limits.reservedDayRequests !== undefined &&
        rolled.day.interactiveRequests >= input.limits.maxAppDayRequests - input.limits.reservedDayRequests) {
      return { admit: false, reason: "APP_DAILY_CAP" };
    }
    return { admit: true, waitMs };
  }
  if (input.limits.maxDayRequests !== undefined && rolled.day.historyRequests >= input.limits.maxDayRequests) {
    return { admit: false, reason: "SCHEDULED_DAILY_CAP" };
  }
  if (input.context === "BACKFILL" && input.limits.maxBackfillDayRequests !== undefined &&
      rolled.day.backfillAttempts >= input.limits.maxBackfillDayRequests) {
    return { admit: false, reason: "BACKFILL_DAILY_CAP" };
  }
  return { admit: true, waitMs };
}

/** Record one admitted physical request (all lanes count in the shared windows). */
export function recordRateGateRequest(
  state: RateGateState,
  input: { context: RequestContext; bucket: string; nowMs: number }
): RateGateState {
  const bucket = state.buckets[input.bucket] ?? { timestamps: [], lastRequestAtMs: null };
  const interactive = input.context === "INTERACTIVE";
  return {
    ...state,
    day: {
      ...state.day,
      requests: state.day.requests + 1,
      backfillAttempts: state.day.backfillAttempts + (input.context === "BACKFILL" ? 1 : 0),
      historyRequests: state.day.historyRequests + (interactive ? 0 : 1),
      interactiveRequests: state.day.interactiveRequests + (interactive ? 1 : 0)
    },
    buckets: {
      ...state.buckets,
      [input.bucket]: { timestamps: [...bucket.timestamps, input.nowMs], lastRequestAtMs: input.nowMs }
    }
  };
}

/**
 * Provider-wide limits selector (one gate per documented quota family).
 * Emergency mode is explicit, never inferred inside the gate: the caller
 * decides from provider availability (`rateGateModeFor`).
 */
export function rateGateLimitsFor(
  provider: ProviderId,
  options: { mode?: RateGateMode } = {}
): RateGateLimits {
  if (provider === "FYERS") {
    return options.mode === "EMERGENCY" ? FYERS_EMERGENCY_RATE_GATE_LIMITS : FYERS_RATE_GATE_LIMITS;
  }
  return UPSTOX_RATE_GATE_LIMITS;
}

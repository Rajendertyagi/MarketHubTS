import type { ProviderId } from "@markethub/contracts";

/**
 * Shared REST request gate accounting (SCHEDULER_AND_BACKFILL_PLAN §5.2,
 * owner decision Q3). This module is the PURE core: state, admission and
 * accounting. Persistence (app_meta, `B` priority), request-context
 * propagation (AsyncLocalStorage) and the wrapped `FetchLike` live in the
 * composition layer.
 *
 * Lanes: INTERACTIVE requests are never refused by the scheduler ceilings
 * (they are still counted, and minimum spacing still protects the account);
 * SCHEDULED and BACKFILL requests are subject to the ceilings, and BACKFILL
 * additionally to its own stricter daily cap (owner Q6).
 */

export type RequestContext = "INTERACTIVE" | "SCHEDULED" | "BACKFILL";

export interface RateGateLimits {
  /** Minimum spacing between physical requests (ms). */
  minSpacingMs: number;
  /** Rolling-window cap (per bucket). Upstox official Standard limits are 50/sec, 500/min, 2,000/30min per API (Historical Candle V3 page; the Rate Limits page currently states the third figure as 2,000/day — discrepancy noted, guardrail far below either); the 200/30min app cap stays far below all of them. */
  maxRequestsPerWindow?: number;
  windowMs?: number;
  /** Scheduled/backfill daily cap (FYERS app cap 500). */
  maxDayRequests?: number;
  /** Backfill-only daily cap (owner Q6: 100 physical attempts). */
  maxBackfillDayRequests?: number;
}

/** Owner Q3/Q6 ceilings, far below official limits. */
export const FYERS_RATE_GATE_LIMITS: RateGateLimits = {
  minSpacingMs: 1300,
  maxDayRequests: 500,
  maxBackfillDayRequests: 100
};

export const UPSTOX_RATE_GATE_LIMITS: RateGateLimits = {
  minSpacingMs: 1000,
  maxRequestsPerWindow: 200,
  windowMs: 30 * 60_000,
  maxBackfillDayRequests: 100
};

export interface RateGateBucketState {
  /** Request timestamps inside the rolling window (all lanes). */
  timestamps: number[];
  lastRequestAtMs: number | null;
}

export interface RateGateState {
  version: 1;
  /** IST-day counters. IST rollover is a documented assumption (official docs do not state a reset timezone). */
  day: { istDate: string; requests: number; backfillAttempts: number };
  buckets: Record<string, RateGateBucketState>;
}

export function emptyRateGateState(istDate: string): RateGateState {
  return { version: 1, day: { istDate, requests: 0, backfillAttempts: 0 }, buckets: {} };
}

/**
 * Strictly validate persisted gate state. Corrupt/unknown state fails closed
 * (throws) rather than resetting the budget to zero; the owner reset route is
 * the recovery path.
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
  if (
    !s || s.version !== 1 ||
    typeof s.day?.istDate !== "string" ||
    typeof s.day?.requests !== "number" || !Number.isSafeInteger(s.day.requests) || s.day.requests < 0 ||
    typeof s.day?.backfillAttempts !== "number" || !Number.isSafeInteger(s.day.backfillAttempts) || s.day.backfillAttempts < 0 ||
    typeof s.buckets !== "object" || s.buckets === null
  ) {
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
  return {
    version: 1,
    day: { istDate: s.day.istDate, requests: s.day.requests, backfillAttempts: s.day.backfillAttempts },
    buckets: s.buckets
  };
}

/** Reset day counters on IST date change; rolling windows are timestamp-pruned only, never cleared. */
export function rollRateGateDay(state: RateGateState, istDate: string): RateGateState {
  if (state.day.istDate === istDate) return state;
  return { ...state, day: { istDate, requests: 0, backfillAttempts: 0 } };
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
  | { admit: false; reason: "SCHEDULED_DAILY_CAP" | "BACKFILL_DAILY_CAP" | "WINDOW_CAP" };

/** Decide admission for one physical request. Never mutates state. */
export function assessRateGate(state: RateGateState, input: RateGateDecisionInput): RateGateAdmission {
  const rolled = rollRateGateDay(state, input.istDate);
  const bucket = rolled.buckets[input.bucket];
  const waitMs = bucket?.lastRequestAtMs != null
    ? Math.max(0, bucket.lastRequestAtMs + input.limits.minSpacingMs - input.nowMs)
    : 0;

  if (input.context !== "INTERACTIVE") {
    if (input.limits.maxDayRequests !== undefined && rolled.day.requests >= input.limits.maxDayRequests) {
      return { admit: false, reason: "SCHEDULED_DAILY_CAP" };
    }
    if (input.context === "BACKFILL" && input.limits.maxBackfillDayRequests !== undefined &&
        rolled.day.backfillAttempts >= input.limits.maxBackfillDayRequests) {
      return { admit: false, reason: "BACKFILL_DAILY_CAP" };
    }
    if (input.limits.maxRequestsPerWindow !== undefined && input.limits.windowMs !== undefined) {
      const cutoff = input.nowMs - input.limits.windowMs;
      const inWindow = (bucket?.timestamps ?? []).filter((t) => t > cutoff).length;
      if (inWindow >= input.limits.maxRequestsPerWindow) return { admit: false, reason: "WINDOW_CAP" };
    }
  }
  return { admit: true, waitMs };
}

/** Record one admitted physical request (all lanes count in the shared windows). */
export function recordRateGateRequest(
  state: RateGateState,
  input: { context: RequestContext; bucket: string; nowMs: number }
): RateGateState {
  const bucket = state.buckets[input.bucket] ?? { timestamps: [], lastRequestAtMs: null };
  return {
    ...state,
    day: {
      ...state.day,
      requests: state.day.requests + 1,
      backfillAttempts: state.day.backfillAttempts + (input.context === "BACKFILL" ? 1 : 0)
    },
    buckets: {
      ...state.buckets,
      [input.bucket]: { timestamps: [...bucket.timestamps, input.nowMs], lastRequestAtMs: input.nowMs }
    }
  };
}

/** Provider-wide limits selector (one gate per documented quota family). */
export function rateGateLimitsFor(provider: ProviderId): RateGateLimits {
  return provider === "FYERS" ? FYERS_RATE_GATE_LIMITS : UPSTOX_RATE_GATE_LIMITS;
}

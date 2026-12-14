import type { BackfillRequest, ProviderId, ProviderInstrumentMapping } from "@markethub/contracts";
import { DAY_MS } from "@markethub/contracts";
import { planHistoricalChunks } from "./schedule";
import type { RateGateLimits } from "./rate-gate";

/**
 * Backfill preview (SCHEDULER_AND_BACKFILL_PLAN §5.6, Phase 3): pure, read-only
 * estimate shown to the local owner before starting a job. It never calls a
 * provider and never writes.
 */

export interface ProviderAvailability {
  /** Standard-plan intraday window as years back from now. */
  intradayYearsBack?: number;
  /** Standard-plan daily window as years back from now. */
  dailyYearsBack?: number;
  /** Absolute documented availability start (IST). */
  intradayAbsoluteFrom?: string;
  dailyAbsoluteFrom?: string;
}

/**
 * Documented availability (official pages consulted 2026-12-13/14):
 * FYERS Standard active history is last ~1 year intraday and ~5 years daily;
 * Upstox V3 active history is available from Jan 2022 intraday and Jan 2000 daily.
 * These are availability hints for a warning only - the provider remains the
 * authority and any restriction is reported honestly at run time.
 */
export const PROVIDER_HISTORY_AVAILABILITY: Record<ProviderId, ProviderAvailability> = {
  FYERS: { intradayYearsBack: 1, dailyYearsBack: 5 },
  UPSTOX: { intradayAbsoluteFrom: "2022-01-01", dailyAbsoluteFrom: "2000-01-01" }
};

function availabilityStartMs(provider: ProviderId, interval: string, nowMs: number): number | null {
  const a = PROVIDER_HISTORY_AVAILABILITY[provider];
  const intraday = interval !== "1D" && interval !== "1W" && interval !== "1M";
  if (intraday) {
    if (a.intradayYearsBack !== undefined) return nowMs - a.intradayYearsBack * 365 * DAY_MS;
    if (a.intradayAbsoluteFrom !== undefined) return Date.parse(`${a.intradayAbsoluteFrom}T00:00:00+05:30`);
  } else {
    if (a.dailyYearsBack !== undefined) return nowMs - a.dailyYearsBack * 365 * DAY_MS;
    if (a.dailyAbsoluteFrom !== undefined) return Date.parse(`${a.dailyAbsoluteFrom}T00:00:00+05:30`);
  }
  return null;
}

export interface BackfillPreviewInput {
  request: BackfillRequest;
  /** Current catalog mappings for the requested canonical id. */
  mappings: ProviderInstrumentMapping[];
  nowMs: number;
  /** Persisted backfill attempts for today (gate state). */
  backfillAttemptsToday: number;
  limits: Record<ProviderId, RateGateLimits>;
}

export type BackfillPreview =
  | {
      ok: true;
      providers: ProviderId[];
      chunkCount: number;
      estimatedRequests: number;
      backfillCapRemaining: number;
      firstChunk: { fromMs: number; toMs: number };
      warnings: string[];
    }
  | { ok: false; reason: "INVALID_RANGE" | "NO_ELIGIBLE_PROVIDER" | "BACKFILL_DAILY_CAP"; message: string };

const PROVIDER_ORDER: ProviderId[] = ["FYERS", "UPSTOX"]; // deterministic (interim fallback order)

export function previewBackfill(input: BackfillPreviewInput): BackfillPreview {
  const { request, mappings, nowMs, backfillAttemptsToday, limits } = input;
  if (!(request.fromMs <= request.toMs)) {
    return { ok: false, reason: "INVALID_RANGE", message: "fromMs must be <= toMs" };
  }
  const eligible = PROVIDER_ORDER.filter((p) => mappings.some((m) => m.provider === p && m.status === "ACTIVE"));
  if (eligible.length === 0) {
    return { ok: false, reason: "NO_ELIGIBLE_PROVIDER", message: "no ACTIVE catalog mapping for any provider" };
  }
  const cap = Math.min(...eligible.map((p) => limits[p].maxBackfillDayRequests ?? Number.POSITIVE_INFINITY));
  const capRemaining = Math.max(0, (Number.isFinite(cap) ? cap : 0) - backfillAttemptsToday);
  if (Number.isFinite(cap) && capRemaining === 0) {
    return {
      ok: false, reason: "BACKFILL_DAILY_CAP",
      message: `backfill daily cap reached (${backfillAttemptsToday}/${cap}); resets on the next IST day`
    };
  }
  const chunks = planHistoricalChunks(request.fromMs, request.toMs, request.interval);
  const warnings: string[] = [];
  for (const provider of eligible) {
    const start = availabilityStartMs(provider, request.interval, nowMs);
    if (start !== null && request.fromMs < start) {
      warnings.push(
        `Requested range starts before the documented ${provider} availability for ${request.interval} (${new Date(start).toISOString()}); that provider may reject the early part.`
      );
    }
  }
  return {
    ok: true,
    providers: eligible,
    chunkCount: chunks.length,
    estimatedRequests: chunks.length,
    backfillCapRemaining: capRemaining,
    firstChunk: chunks[0]!,
    warnings
  };
}

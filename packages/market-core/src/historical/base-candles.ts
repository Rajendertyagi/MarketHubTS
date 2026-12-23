import {
  BASE_BACKFILL_DEFAULTS,
  BASE_CANDLE_RETENTION_DAYS,
  DAY_MS,
  isDerivedCandleInterval,
  isFinalCandleProvenance,
  isProvisionalCandleProvenance,
  isStructurallyValidCandle,
  type BaseCandleInterval,
  type CandleInterval,
  type HistoricalCandle,
  type ProviderId
} from "@markethub/contracts";

/**
 * Base-candle storage policy (DATA_LAYER_UPGRADE_PLAN §6 P2, owner scope 1-2, 5).
 *
 * Pure decisions only: the repository performs the writes, this module states
 * what is allowed. Final REST observations are the canonical history; live
 * forming values are provisional and never durable.
 */

/** Intervals that may be persisted as canonical history. */
export function isCanonicalHistoryInterval(interval: CandleInterval): boolean {
  return !isDerivedCandleInterval(interval);
}

export type FinalizationDecision =
  | "INSERT"
  | "UNCHANGED"
  | "REPLACE_PROVISIONAL"
  | "CONFLICT"
  | "REJECT_NOT_FINAL"
  | "REJECT_INELIGIBLE_PROVIDER"
  | "REJECT_INVALID"
  | "REJECT_OUT_OF_SESSION";

function sameValues(a: HistoricalCandle, b: HistoricalCandle): boolean {
  return a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close &&
    a.volume === b.volume && a.oi === b.oi;
}

export interface FinalizationInput {
  incoming: HistoricalCandle;
  existing: HistoricalCandle | null;
  /** Providers currently eligible for the operation (auth, entitlement, mapping). */
  eligibleProviders: ReadonlySet<ProviderId>;
  /** Verified session bounds for the candle's session date, when known. */
  session?: { openMs: number; closeMs: number } | null;
}

/**
 * Owner scope item 2/5:
 * - only a structurally valid FINAL REST candle from an eligible provider may
 *   be considered at all;
 * - first write wins: a conflicting FINAL row keeps the original and is a
 *   discrepancy for owner-approved repair (the repository records it);
 * - a provisional row may be replaced ONLY by the same provider's final REST
 *   observation (never cross-provider);
 * - provisional candles are never inserted.
 */
export function classifyCandleFinalization(input: FinalizationInput): FinalizationDecision {
  const { incoming, existing } = input;
  if (incoming.provisional === true) return "REJECT_NOT_FINAL";
  if (!isFinalCandleProvenance(incoming.provenance)) return "REJECT_NOT_FINAL";
  if (!input.eligibleProviders.has(incoming.provider)) return "REJECT_INELIGIBLE_PROVIDER";
  if (!isStructurallyValidCandle(incoming)) return "REJECT_INVALID";
  if (input.session && (incoming.tsMs < input.session.openMs || incoming.tsMs >= input.session.closeMs)) {
    return "REJECT_OUT_OF_SESSION";
  }
  if (!existing) return "INSERT";
  if (sameValues(existing, incoming)) return "UNCHANGED";
  if (
    isProvisionalCandleProvenance(existing.provenance) &&
    existing.provider === incoming.provider &&
    incoming.receivedAtMs >= existing.receivedAtMs
  ) {
    return "REPLACE_PROVISIONAL";
  }
  return "CONFLICT";
}

/**
 * Retention cutoffs for base intervals (owner scope item on backfill/retention).
 * `1D` is retained indefinitely; `1m` is capped at the documented 365 days even
 * when the owner configured a longer CANDLE window. Legacy derived rows are
 * intentionally absent: they are preserved until a separately approved
 * export/archive/delete. Returns an empty map when no owner retention is set
 * (nothing is deleted).
 */
export function baseRetentionCutoffs(
  nowMs: number,
  ownerCandleMaxAgeDays: number | undefined
): Partial<Record<CandleInterval, number>> {
  if (ownerCandleMaxAgeDays === undefined) return {};
  const minuteDays = BASE_CANDLE_RETENTION_DAYS["1m"];
  const effective = minuteDays === null ? ownerCandleMaxAgeDays : Math.min(ownerCandleMaxAgeDays, minuteDays);
  return { "1m": nowMs - effective * DAY_MS };
}

/**
 * Documented bootstrap window for a base interval: 30 calendar days of 1m and
 * one year of 1D for the core universe (owner decision). Deeper history stays
 * explicit on-demand. Callers still clamp by provider availability.
 */
export function defaultBackfillRange(interval: BaseCandleInterval, nowMs: number): { fromMs: number; toMs: number } {
  return { fromMs: nowMs - BASE_BACKFILL_DEFAULTS[interval] * DAY_MS, toMs: nowMs };
}

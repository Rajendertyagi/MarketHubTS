import { z } from "zod";
import { provenanceSchema, type Provenance } from "./market";
import type { MarketSessionWindow } from "./market-session";
import { providerIdSchema, type ProviderId } from "./provider-identity";
import { routingModeSchema, type RoutingMode } from "./routing";

// --- Canonical candle intervals (provider-agnostic) ---

export const candleIntervalSchema = z.enum([
  "1m", "2m", "3m", "5m", "10m", "15m", "20m", "30m", "45m", "60m", "120m", "180m", "240m",
  "1D", "1W", "1M"
]);
export type CandleInterval = z.infer<typeof candleIntervalSchema>;

/** Interval class used for gap assessment. No exchange calendar is available in M5. */
export type IntervalClass = "DAILY" | "WEEKLY" | "MONTHLY" | "INTRADAY";

export function intervalClass(interval: CandleInterval): IntervalClass {
  if (interval === "1D") return "DAILY";
  if (interval === "1W") return "WEEKLY";
  if (interval === "1M") return "MONTHLY";
  return "INTRADAY";
}

// --- Canonical candle ---

export interface HistoricalCandle {
  canonicalId: string;
  interval: CandleInterval;
  /** Candle start time as epoch milliseconds (UTC). */
  tsMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Null when the provider did not supply volume — never fabricated. */
  volume: number | null;
  /** Null when the provider did not supply open interest — never fabricated. */
  oi: number | null;
  provider: ProviderId;
  provenance: Provenance;
  receivedAtMs: number;
  /** P2: in-memory forming/partial bucket. Never persisted (storage rejects it). */
  provisional?: boolean;
}

export const historicalCandleSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  tsMs: z.number().int().nonnegative(),
  open: z.number().finite(),
  high: z.number().finite(),
  low: z.number().finite(),
  close: z.number().finite(),
  volume: z.number().int().nonnegative().nullable(),
  oi: z.number().int().nonnegative().nullable(),
  provider: providerIdSchema,
  provenance: provenanceSchema,
  receivedAtMs: z.number().int().nonnegative(),
  /**
   * P2: a forming/partial bucket (in-memory live preview only). Provisional
   * candles are never persisted: the storage layer rejects them.
   */
  provisional: z.boolean().optional()
});

// --- Requests and results ---

export interface CandleRangeRequest {
  canonicalId: string;
  interval: CandleInterval;
  /** Window start, inclusive on canonical candle-start tsMs. For 1D/1W/1M the
   * canonical start is exchange-local (IST day/Monday/month start), so use IST
   * range bounds (e.g. parseIstDateRange) to avoid excluding the first period. */
  fromMs: number;
  /** Window end, inclusive on canonical candle-start tsMs. */
  toMs: number;
  /** Optional provider preference; no fixed priority is implied. When omitted, services use a deterministic ProviderId fallback order — interim only, NOT §5.3 automatic selection (see PRODUCT_REQUIREMENTS §5.3 status). */
  provider?: ProviderId;
  /** Adapter hint: provider-native identifier resolved from catalog mappings by the caller. */
  nativeIdentifier?: string;
  /** Adapter hint: request expired-contract history via the provider's distinct endpoint. */
  expired?: boolean;
  /**
   * Adapter hint: IST session close in minutes after midnight (930 cash and
   * expiring index derivatives, 945 other NSE equity derivatives since
   * 2026-12-07). Defaults to the cash session; it only affects completed-
   * candle boundary calculations.
   */
  sessionEndMinutes?: number;
  /**
   * Requested routing mode (P1). Absent keeps legacy semantics: PREFER when
   * `provider` is set, AUTO otherwise. MANUAL requires `provider` and never
   * falls back; PREFER tries `provider` first and then the rest; AUTO selects
   * among eligible providers deterministically.
   */
  routingMode?: RoutingMode;
}

export const candleRangeRequestSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  provider: providerIdSchema.optional(),
  nativeIdentifier: z.string().optional(),
  expired: z.boolean().optional(),
  sessionEndMinutes: z.number().int().min(930).max(945).optional(),
  routingMode: routingModeSchema.optional()
});

/** Basis of a gap assessment. M5 never asserts confirmed missing candles. */
export const gapBasisSchema = z.enum(["WEEKDAY_ONLY", "WEEKLY_BUCKET", "MONTHLY_BUCKET", "SESSION_UNKNOWN", "CALENDAR_BACKED"]);
export type GapBasis = z.infer<typeof gapBasisSchema>;

export interface CandleGap {
  canonicalId: string;
  interval: CandleInterval;
  fromMs: number;
  toMs: number;
  basis: GapBasis;
  /** Always false in M5 — no verified calendar/session source. */
  confirmed: false;
  reason: string;
}

export const candleGapSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  basis: gapBasisSchema,
  confirmed: z.literal(false),
  reason: z.string()
});

/** Stable reason codes for authoritative (permanent/request-specific) unavailability notes. */
export const unavailableReasonCodeSchema = z.enum(["ENTITLEMENT", "DATE_LIMIT", "NO_DATA"]);
export type UnavailableReasonCode = z.infer<typeof unavailableReasonCodeSchema>;

export const rangeNoteKindSchema = z.enum(["UNAVAILABLE", "CONFLICT"]);
export type RangeNoteKind = z.infer<typeof rangeNoteKindSchema>;

export interface CandleRangeNote {
  canonicalId: string;
  interval: CandleInterval;
  provider: ProviderId;
  rangeStartMs: number;
  kind: RangeNoteKind;
  rangeEndMs: number;
  /** ENTITLEMENT/DATE_LIMIT/NO_DATA for UNAVAILABLE; null for CONFLICT. */
  reasonCode: UnavailableReasonCode | null;
  /** Sanitized detail / competing values. Never contains credentials or account data. */
  reasonJson: string;
  requestedAtMs: number;
  updatedAtMs: number;
}

/** Report-only reason: surfaced in status but never persisted as a permanent note. */
export type ReportReasonCode = UnavailableReasonCode | "REQUEST_ERROR";

export const candleRangeNoteSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  provider: providerIdSchema,
  rangeStartMs: z.number().int().nonnegative(),
  kind: rangeNoteKindSchema,
  rangeEndMs: z.number().int().nonnegative(),
  reasonCode: unavailableReasonCodeSchema.nullable(),
  reasonJson: z.string(),
  requestedAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative()
});

export interface DataUnavailableReport {
  canonicalId: string;
  interval: CandleInterval;
  fromMs: number;
  toMs: number;
  provider: ProviderId;
  reasonCode: ReportReasonCode;
  detail: string;
}

// --- Historical sync configuration (WebUI-owned, distinct from streaming subscriptions) ---

export interface HistoricalSyncConfig {
  id: string;
  canonicalId: string;
  interval: CandleInterval;
  enabled: boolean;
  /** Validated JSON: { from?: string; to?: string; backfill?: boolean } */
  dateRangeJson: string | null;
  /** Validated JSON: cadence description; no scheduler framework in M5. */
  scheduleJson: string | null;
  /** Validated JSON: provider preference policy (never a fixed priority). */
  providerPolicyJson: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Minimal, validated provider preference policy — never a fixed priority. */
export const providerPolicySchema = z.object({
  preferredProvider: providerIdSchema.optional(),
  /** Explicit routing mode for this config (P1). Absent keeps legacy PREFER/AUTO semantics. */
  mode: z.enum(["AUTO", "MANUAL", "PREFER"]).optional()
});
export type ProviderPolicy = z.infer<typeof providerPolicySchema>;

export const historicalSyncConfigSchema = z.object({
  id: z.string().min(1),
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  enabled: z.boolean(),
  dateRangeJson: z.string().nullable(),
  scheduleJson: z.string().nullable(),
  providerPolicyJson: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
});

// --- P2: base intervals, local derivation and finalization policy -------------

/**
 * Native base intervals: the only intervals ever stored as canonical history.
 * Every other interval is derived locally (5m/15m/30m/60m from 1m, W/M from
 * 1D) and legacy derived rows are never served by canonical derived reads.
 */
export const BASE_CANDLE_INTERVALS = ["1m", "1D"] as const;
export type BaseCandleInterval = (typeof BASE_CANDLE_INTERVALS)[number];

export function isBaseCandleInterval(interval: CandleInterval): interval is BaseCandleInterval {
  return interval === "1m" || interval === "1D";
}

/** True for every interval that is not a native base interval (legacy storage only). */
export function isDerivedCandleInterval(interval: CandleInterval): boolean {
  return !isBaseCandleInterval(interval);
}

/**
 * The base interval a derived read aggregates from. A derived interval never
 * reads another derived interval (no chained resampling of legacy rows).
 */
export function derivationSourceInterval(target: CandleInterval): BaseCandleInterval | null {
  if (isBaseCandleInterval(target)) return null;
  if (target === "1W" || target === "1M") return "1D";
  return "1m";
}

/** REST retrieval is the only final candle source; feed/live values are provisional. */
export const FINAL_REST_PROVENANCE_SOURCE = "provider-rest";

export function isFinalCandleProvenance(provenance: Provenance | null | undefined): boolean {
  return provenance?.source === FINAL_REST_PROVENANCE_SOURCE;
}

export function isProvisionalCandleProvenance(provenance: Provenance | null | undefined): boolean {
  return !isFinalCandleProvenance(provenance);
}

/**
 * Structural OHLCV sanity shared by adapters, the finalization policy and
 * aggregation. It never asserts market facts (no positive-volume rule, no
 * price > 0 rule beyond finiteness): it only rejects internally inconsistent
 * or non-finite values that could poison sums and ranges.
 */
export function isStructurallyValidCandle(candle: Pick<HistoricalCandle, "tsMs" | "open" | "high" | "low" | "close" | "volume" | "oi">): boolean {
  const { tsMs, open, high, low, close, volume, oi } = candle;
  if (!Number.isInteger(tsMs) || tsMs < 0) return false;
  for (const value of [open, high, low, close]) if (!Number.isFinite(value)) return false;
  if (high < low) return false;
  if (high < Math.max(open, close)) return false;
  if (low > Math.min(open, close)) return false;
  if (volume !== null && (!Number.isInteger(volume) || volume < 0)) return false;
  if (oi !== null && (!Number.isInteger(oi) || oi < 0)) return false;
  return true;
}

export const candleMissingRangeSchema = z.object({
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative()
});
export type CandleMissingRange = z.infer<typeof candleMissingRangeSchema>;

/**
 * Gap-aware coverage report. `complete` is true only when every expected
 * candle start is present or covered by an authoritative UNAVAILABLE note and
 * nothing was truncated or unverified.
 */
export const candleCoverageReportSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  basis: z.enum(["CALENDAR_BACKED", "SESSION_UNKNOWN"]),
  expectedCount: z.number().int().nonnegative(),
  presentCount: z.number().int().nonnegative(),
  unavailableCovered: z.number().int().nonnegative(),
  missing: z.array(candleMissingRangeSchema),
  complete: z.boolean(),
  truncated: z.boolean()
});
export type CandleCoverageReport = z.infer<typeof candleCoverageReportSchema>;

/**
 * One locally derived candle. `coverage` states whether every expected
 * constituent was present (COMPLETE), at least one was missing (PARTIAL), or
 * the session calendar is unavailable so completeness cannot be asserted
 * (UNVERIFIED). OI is the last observation, never a sum.
 */
export const aggregatedCandleSchema = historicalCandleSchema.extend({
  constituentCount: z.number().int().nonnegative(),
  expectedConstituents: z.number().int().nonnegative().nullable(),
  coverage: z.enum(["COMPLETE", "PARTIAL", "UNVERIFIED"]),
  oiObservedAtMs: z.number().int().nonnegative().nullable()
});
export type AggregatedCandle = z.infer<typeof aggregatedCandleSchema>;

export const candleAggregationResultSchema = z.object({
  canonicalId: z.string().min(1),
  sourceInterval: candleIntervalSchema,
  targetInterval: candleIntervalSchema,
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  sessionSource: z.enum(["CALENDAR", "DEFAULT", "MIXED", "NONE"]),
  candles: z.array(aggregatedCandleSchema),
  partialBuckets: z.array(z.number().int().nonnegative()),
  expectedBuckets: z.number().int().nonnegative(),
  /** Days inside the range whose session/trading status could not be verified. */
  unverifiedDays: z.number().int().nonnegative(),
  complete: z.boolean(),
  reason: z.string().nullable()
});
export type CandleAggregationResult = z.infer<typeof candleAggregationResultSchema>;

/** P2 on-demand gap-fill request: a range request plus a bounded chunk budget. */
export const gapFillRequestSchema = candleRangeRequestSchema.extend({
  maxChunks: z.number().int().min(1).max(200).optional()
});
export type GapFillRequest = z.infer<typeof gapFillRequestSchema>;

export const dataUnavailableReportSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  provider: providerIdSchema,
  reasonCode: z.enum(["ENTITLEMENT", "DATE_LIMIT", "NO_DATA", "REQUEST_ERROR"]),
  detail: z.string()
});

export const gapFillChunkResultSchema = z.object({
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  inserted: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  refreshed: z.number().int().nonnegative(),
  providersTried: z.array(providerIdSchema)
});
export type GapFillChunkResult = z.infer<typeof gapFillChunkResultSchema>;

/**
 * Honest gap-fill outcome. `NO_GAPS` means nothing was missing; `COMPLETE`
 * means every missing range was resolved; `PARTIAL`/`LIMIT_REACHED` keep the
 * remaining missing ranges; `UNAVAILABLE` means a provider could not serve
 * the work (auth/quota/entitlement) and the rest is reported, not retried.
 */
export const gapFillResultSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  status: z.enum(["NO_GAPS", "COMPLETE", "PARTIAL", "LIMIT_REACHED", "UNAVAILABLE"]),
  missingBefore: z.array(candleMissingRangeSchema),
  chunks: z.array(gapFillChunkResultSchema),
  remaining: z.array(candleMissingRangeSchema),
  unavailable: z.array(dataUnavailableReportSchema),
  providersTried: z.array(providerIdSchema),
  /** True when this call joined an identical in-flight fill instead of starting a second one. */
  deduplicated: z.boolean(),
  /** Honest explanation when the status is not NO_GAPS/COMPLETE. */
  reason: z.string().nullable()
});
export type GapFillResult = z.infer<typeof gapFillResultSchema>;

/** P2 provisional live preview: at most one forming bucket, always flagged provisional. */
export const provisionalPreviewSchema = z.object({
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sessionSource: z.enum(["CALENDAR", "DEFAULT", "NONE"]),
  candle: historicalCandleSchema.nullable(),
  reason: z.string().nullable()
});
export type ProvisionalPreview = z.infer<typeof provisionalPreviewSchema>;

/**
 * Documented backfill/retention defaults (P2). Retention values are policy,
 * not configuration: `1D` is retained indefinitely and `1m` for 365 days.
 * Cleanup stays an explicit owner action; nothing here deletes automatically.
 */
export const BASE_BACKFILL_DEFAULTS = { "1m": 30, "1D": 365 } as const;
export const BASE_CANDLE_RETENTION_DAYS: Record<BaseCandleInterval, number | null> = { "1m": 365, "1D": null };

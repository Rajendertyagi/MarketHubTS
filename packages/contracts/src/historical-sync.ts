import { z } from "zod";
import { candleIntervalSchema } from "./historical";
import { providerIdSchema } from "./provider-identity";
import { historicalRoutingSettingsSchema } from "./routing";

// --- Schedule contract (owner decision Q1, 2026-12-13) ---

export const HISTORICAL_SCHEDULE_MIN_MINUTES = 5;
export const HISTORICAL_SCHEDULE_MAX_MINUTES = 1440;
export const HISTORICAL_SCHEDULE_DEFAULT_MINUTES = 60;

/**
 * Validated shape of `HistoricalSyncConfig.scheduleJson` /
 * `OptionChainCaptureConfig.scheduleJson`. `scheduleJson: null` means
 * unscheduled (manual-only); this schema never produces a cadence from null.
 */
export const historicalScheduleSchema = z
  .object({
    everyMinutes: z
      .number()
      .int()
      .min(HISTORICAL_SCHEDULE_MIN_MINUTES)
      .max(HISTORICAL_SCHEDULE_MAX_MINUTES)
      .default(HISTORICAL_SCHEDULE_DEFAULT_MINUTES)
  })
  .strict();
export type HistoricalSchedule = z.infer<typeof historicalScheduleSchema>;

export type HistoricalScheduleParse =
  | { ok: true; schedule: HistoricalSchedule | null }
  | { ok: false; error: string };

/** Parse a stored schedule JSON string. Invalid JSON/shape is inert, never defaulted. */
export function parseHistoricalSchedule(json: string | null): HistoricalScheduleParse {
  if (json === null) return { ok: true, schedule: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, error: "scheduleJson is not valid JSON" };
  }
  const result = historicalScheduleSchema.safeParse(parsed);
  if (!result.success) return { ok: false, error: "scheduleJson does not match { everyMinutes: 5-1440 }" };
  return { ok: true, schedule: result.data };
}

// --- Durable job contracts ---

export const historicalJobKindSchema = z.enum(["SCHEDULED_INCREMENTAL", "MANUAL_INCREMENTAL", "BACKFILL"]);
export type HistoricalJobKind = z.infer<typeof historicalJobKindSchema>;

/** Session-scoped task identity (P1). EOD tasks are one per instrument/interval/session. */
export const historicalTaskKindSchema = z.enum(["EOD"]);
export type HistoricalTaskKind = z.infer<typeof historicalTaskKindSchema>;

export const historicalJobStatusSchema = z.enum([
  "QUEUED", "RUNNING", "PAUSED", "SUCCEEDED", "PARTIAL", "FAILED", "CANCELLED", "INTERRUPTED"
]);
export type HistoricalJobStatus = z.infer<typeof historicalJobStatusSchema>;

export const historicalJobPauseReasonSchema = z.enum([
  "INITIAL_BACKFILL_REQUIRED",
  "AUTH_REQUIRED",
  "AUTH_EXPIRED",
  "RATE_LIMITED",
  "WRITE_COORDINATOR_BUSY",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_EMPTY",
  "CONFIG_DISABLED",
  "CALENDAR_UNKNOWN",
  "SESSION_CLOSED"
]);
export type HistoricalJobPauseReason = z.infer<typeof historicalJobPauseReasonSchema>;

/** Replay-safe per-chunk persistence outcome (plan §5.10). */
export const historyChunkOutcomeSchema = z.object({
  inserted: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  refreshed: z.number().int().nonnegative()
});
export type HistoryChunkOutcome = z.infer<typeof historyChunkOutcomeSchema>;

/** Explicit manual backfill request: one instrument, one interval, explicit range. */
export const backfillRequestSchema = z
  .object({
    canonicalId: z.string().min(1),
    interval: candleIntervalSchema,
    fromMs: z.number().int().nonnegative(),
    toMs: z.number().int().nonnegative(),
    provider: providerIdSchema.optional()
  })
  .refine((r) => r.fromMs <= r.toMs, { message: "fromMs must be <= toMs" });
export type BackfillRequest = z.infer<typeof backfillRequestSchema>;

/** Public job view (safe fields only; no credentials, no raw provider payloads). */
export const historicalSyncJobViewSchema = z.object({
  runId: z.string().min(1),
  configId: z.string().nullable(),
  canonicalId: z.string().min(1),
  interval: candleIntervalSchema,
  kind: historicalJobKindSchema,
  status: historicalJobStatusSchema,
  requestedFromMs: z.number().int().nonnegative(),
  requestedToMs: z.number().int().nonnegative(),
  nextFromMs: z.number().int().nonnegative().nullable(),
  nextAttemptAtMs: z.number().int().nonnegative().nullable(),
  pauseReason: historicalJobPauseReasonSchema.nullable(),
  scheduledForMs: z.number().int().nonnegative().nullable(),
  /** P1 session identity: IST session date and task kind for session-scoped work. */
  sessionDate: z.string().nullable(),
  taskKind: historicalTaskKindSchema.nullable(),
  /** Requested routing mode persisted at enqueue (AUTO | MANUAL | PREFER). */
  requestedMode: z.enum(["AUTO", "MANUAL", "PREFER"]).nullable(),
  attemptCount: z.number().int().nonnegative(),
  providerRequests: z.number().int().nonnegative(),
  consecutiveEmpty: z.number().int().nonnegative(),
  providersTriedJson: z.string(),
  unavailableJson: z.string(),
  candlesInserted: z.number().int().nonnegative(),
  candlesUnchanged: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  candlesRefreshed: z.number().int().nonnegative(),
  lastErrorCode: z.string().nullable(),
  lastErrorDetail: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  updatedAt: z.string()
});
export type HistoricalSyncJobView = z.infer<typeof historicalSyncJobViewSchema>;

// --- Scheduler operational surface (WebUI-owned) ---

export const HISTORICAL_SCHEDULER_ENABLED_KEY = "historical_scheduler_enabled";

export const historicalSchedulerSettingsSchema = z.object({
  enabled: z.boolean(),
  /** P1 session-calendar scheduler cutover (optional keeps the old payload valid). */
  sessionSchedulerEnabled: z.boolean().optional()
}).strict();
export type HistoricalSchedulerSettings = z.infer<typeof historicalSchedulerSettingsSchema>;

export const historicalSchedulerStatusSchema = z.object({
  enabled: z.boolean(),
  /** P1 session-calendar scheduler (OFF keeps the legacy interval policy). */
  sessionSchedulerEnabled: z.boolean(),
  routing: historicalRoutingSettingsSchema,
  jobsByStatus: z.record(z.string(), z.number().int().nonnegative()),
  /** False when persisted gate state is corrupt (recovery: reset-budget). */
  stateValid: z.boolean(),
  backfillCap: z.object({
    remainingByProvider: z.record(z.string(), z.number().int().nonnegative())
  })
});
export type HistoricalSchedulerStatus = z.infer<typeof historicalSchedulerStatusSchema>;

/** Corrupt-gate-state recovery result (WP5P-3 P3: shared contract, no ad-hoc shape). */
export const historicalSchedulerBudgetResetSchema = z.object({
  reset: z.literal(true),
  providers: z.array(z.string()),
  istDate: z.string()
}).strict();
export type HistoricalSchedulerBudgetReset = z.infer<typeof historicalSchedulerBudgetResetSchema>;

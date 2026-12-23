import {
  backfillRequestSchema,
  candleGapSchema,
  candleRangeNoteSchema,
  historicalCandleSchema,
  historicalRoutingSettingsSchema,
  historicalScheduleSchema,
  historicalSchedulerBudgetResetSchema,
  historicalSchedulerSettingsSchema,
  historicalSchedulerStatusSchema,
  historicalSyncConfigSchema,
  historicalSyncJobViewSchema,
  marketSessionRefreshResultSchema,
  marketSessionSchema,
  parseHistoricalSchedule,
  parseIstDateRange,
  retentionCleanupResultSchema,
  retentionSettingsSchema,
  retentionSettingsViewSchema,
  type BackfillRequest,
  type CandleGap,
  type CandleInterval,
  type CandleRangeNote,
  type CandleRangeRequest,
  type DataUnavailableReport,
  type HistoricalCandle,
  type HistoricalRoutingSettings,
  type HistoricalSchedulerSettings,
  type HistoricalSchedulerStatus,
  type HistoricalSyncConfig,
  type HistoricalSyncJobView,
  type MarketSession,
  type MarketSessionRefreshResult,
  type RetentionCleanupResult,
  type RetentionSettings,
  type RetentionSettingsView
} from "@markethub/contracts";

export type HistoricalErrorKind = "forbidden" | "validation" | "unavailable" | "internal";

export class HistoricalHttpError extends Error {
  constructor(readonly kind: HistoricalErrorKind, message: string) {
    super(message);
    this.name = "HistoricalHttpError";
  }
}

function classify(status: number): HistoricalErrorKind {
  if (status === 403) return "forbidden";
  if (status === 400) return "validation";
  if (status === 422 || status === 503) return "unavailable";
  return "internal";
}

function messageOf(payload: unknown, status: number): string {
  if (payload && typeof payload === "object" && "message" in payload) {
    const message = (payload as { message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message;
  }
  return `Historical request failed (${status})`;
}

async function readPayload(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { return null; }
}

function rangeQuery(request: CandleRangeRequest): string {
  const params = new URLSearchParams({
    canonicalId: request.canonicalId,
    interval: request.interval,
    from: String(request.fromMs),
    to: String(request.toMs)
  });
  return params.toString();
}

export interface CachedCandlesResult {
  candles: HistoricalCandle[];
}

export async function fetchCachedCandles(request: CandleRangeRequest): Promise<CachedCandlesResult> {
  const response = await fetch(`/api/historical/candles?${rangeQuery(request)}`, { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const candles = (payload as { candles?: unknown }).candles;
  if (!Array.isArray(candles)) throw new HistoricalHttpError("internal", "Invalid candles payload");
  return { candles: candles.map((c) => historicalCandleSchema.parse(c) as HistoricalCandle) };
}

export interface CoverageResult {
  gaps: CandleGap[];
  basis: string | null;
  confirmed: false;
  /** Authoritative permanent restrictions for the requested window. */
  unavailableNotes: CandleRangeNote[];
}

export async function fetchCoverage(request: CandleRangeRequest): Promise<CoverageResult> {
  const response = await fetch(`/api/historical/coverage?${rangeQuery(request)}`, { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const p = payload as { gaps?: unknown; basis?: unknown; unavailableNotes?: unknown };
  if (!Array.isArray(p.gaps)) throw new HistoricalHttpError("internal", "Invalid coverage payload");
  const notes = Array.isArray(p.unavailableNotes) ? p.unavailableNotes : [];
  return {
    gaps: p.gaps.map((g) => candleGapSchema.parse(g) as CandleGap),
    basis: typeof p.basis === "string" ? p.basis : null,
    confirmed: false,
    unavailableNotes: notes.map((n) => candleRangeNoteSchema.parse(n) as CandleRangeNote)
  };
}

export async function fetchSyncConfigs(): Promise<HistoricalSyncConfig[]> {
  const response = await fetch("/api/historical/sync-configs", { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const configs = (payload as { configs?: unknown }).configs;
  if (!Array.isArray(configs)) throw new HistoricalHttpError("internal", "Invalid sync config payload");
  return configs.map((c) => historicalSyncConfigSchema.parse(c) as HistoricalSyncConfig);
}

export async function createSyncConfig(config: HistoricalSyncConfig): Promise<HistoricalSyncConfig> {
  const response = await fetch("/api/historical/sync-configs", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(historicalSyncConfigSchema.parse(config))
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  return historicalSyncConfigSchema.parse((payload as { config?: unknown }).config) as HistoricalSyncConfig;
}

/** Update an existing sync config (schedule editor). scheduleJson null = unscheduled. */
export async function saveSyncConfig(config: HistoricalSyncConfig): Promise<HistoricalSyncConfig> {
  const response = await fetch(`/api/historical/sync-configs/${encodeURIComponent(config.id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(historicalSyncConfigSchema.parse(config))
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  return historicalSyncConfigSchema.parse((payload as { config?: unknown }).config) as HistoricalSyncConfig;
}

export async function deleteSyncConfig(id: string): Promise<void> {
  const response = await fetch(`/api/historical/sync-configs/${encodeURIComponent(id)}`, { method: "DELETE", headers: { Accept: "application/json" } });
  if (!response.ok) {
    const payload = await readPayload(response);
    throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  }
}

export async function fetchRetention(): Promise<RetentionSettingsView> {
  const response = await fetch("/api/retention", { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  return retentionSettingsViewSchema.parse(payload);
}

export async function saveRetention(settings: RetentionSettings): Promise<RetentionSettingsView> {
  const response = await fetch("/api/retention", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(retentionSettingsSchema.parse(settings))
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  return retentionSettingsViewSchema.parse(payload);
}

export async function runRetentionCleanup(): Promise<RetentionCleanupResult> {
  const response = await fetch("/api/retention/cleanup", { method: "POST", headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  return retentionCleanupResultSchema.parse(payload);
}

export interface FetchOnDemandResult {
  candles: HistoricalCandle[];
  gaps: CandleGap[];
  unavailable: DataUnavailableReport[];
  conflicts: number;
  providersTried: string[];
}

function parseUnavailableReports(value: unknown): DataUnavailableReport[] {
  if (!Array.isArray(value)) throw new HistoricalHttpError("internal", "Invalid on-demand fetch payload");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new HistoricalHttpError("internal", "Invalid on-demand fetch payload");
    const r = entry as Record<string, unknown>;
    if (
      typeof r.canonicalId !== "string"
      || typeof r.interval !== "string"
      || typeof r.fromMs !== "number"
      || typeof r.toMs !== "number"
      || typeof r.provider !== "string"
      || typeof r.reasonCode !== "string"
      || typeof r.detail !== "string"
    ) {
      throw new HistoricalHttpError("internal", "Invalid on-demand fetch payload");
    }
    return {
      canonicalId: r.canonicalId,
      interval: r.interval as DataUnavailableReport["interval"],
      fromMs: r.fromMs,
      toMs: r.toMs,
      provider: r.provider as DataUnavailableReport["provider"],
      reasonCode: r.reasonCode as DataUnavailableReport["reasonCode"],
      detail: r.detail
    };
  });
}

export async function fetchOnDemandCandles(request: CandleRangeRequest): Promise<FetchOnDemandResult> {
  const response = await fetch("/api/historical/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      canonicalId: request.canonicalId,
      interval: request.interval,
      fromMs: request.fromMs,
      toMs: request.toMs
    })
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const p = payload as { candles?: unknown; gaps?: unknown; unavailable?: unknown; conflicts?: unknown; providersTried?: unknown };
  if (!Array.isArray(p.candles) || !Array.isArray(p.gaps) || !Array.isArray(p.providersTried) || typeof p.conflicts !== "number") {
    throw new HistoricalHttpError("internal", "Invalid on-demand fetch payload");
  }
  return {
    candles: p.candles.map((c) => historicalCandleSchema.parse(c) as HistoricalCandle),
    gaps: p.gaps.map((g) => candleGapSchema.parse(g) as CandleGap),
    unavailable: parseUnavailableReports(p.unavailable),
    conflicts: p.conflicts,
    providersTried: p.providersTried.filter((v): v is string => typeof v === "string")
  };
}

// --- Historical jobs: backfill preview/start, job control, schedule editor ---

export interface BackfillPreviewOk {
  ok: true;
  providers: string[];
  chunkCount: number;
  estimatedRequests: number;
  backfillCapRemaining: number;
  firstChunk: { fromMs: number; toMs: number };
  warnings: string[];
}

export interface BackfillPreviewRefused {
  ok: false;
  reason: string;
  message: string;
}

/** Mirrors the API's BackfillPreview union (market-core owns the server type). */
export type BackfillPreview = BackfillPreviewOk | BackfillPreviewRefused;

export type BackfillStartResult =
  | { ok: true; job: HistoricalSyncJobView; preview: BackfillPreviewOk }
  | { ok: false; preview: BackfillPreviewRefused };

export interface BackfillFormValues {
  canonicalId: string;
  interval: CandleInterval;
  from: string;
  to: string;
  provider?: string;
}

export type BackfillRequestBuild =
  | { ok: true; request: BackfillRequest }
  | { ok: false; error: string };

/**
 * Map date-only form values to an inclusive India-local epoch range and
 * validate the result against the shared backfill contract.
 */
export function buildBackfillRequest(form: BackfillFormValues): BackfillRequestBuild {
  const canonicalId = form.canonicalId.trim();
  if (!canonicalId) return { ok: false, error: "Select an instrument first." };
  const range = parseIstDateRange(form.from, form.to);
  if (!range) return { ok: false, error: "Enter a valid from/to date range." };
  const parsed = backfillRequestSchema.safeParse({
    canonicalId,
    interval: form.interval,
    fromMs: range.fromMs,
    toMs: range.toMs,
    ...(form.provider ? { provider: form.provider } : {})
  });
  if (!parsed.success) return { ok: false, error: "The backfill request is invalid." };
  return { ok: true, request: parsed.data };
}

function parseBackfillPreview(payload: unknown): BackfillPreview {
  if (!payload || typeof payload !== "object") throw new HistoricalHttpError("internal", "Invalid backfill preview payload");
  const p = payload as Record<string, unknown>;
  if (p.ok === false) {
    if (typeof p.reason === "string" && typeof p.message === "string") {
      return { ok: false, reason: p.reason, message: p.message };
    }
    throw new HistoricalHttpError("internal", "Invalid backfill preview payload");
  }
  const firstChunk = p.firstChunk;
  if (
    p.ok !== true
    || !Array.isArray(p.providers)
    || typeof p.chunkCount !== "number"
    || typeof p.estimatedRequests !== "number"
    || typeof p.backfillCapRemaining !== "number"
    || !firstChunk || typeof firstChunk !== "object"
    || typeof (firstChunk as { fromMs?: unknown }).fromMs !== "number"
    || typeof (firstChunk as { toMs?: unknown }).toMs !== "number"
    || !Array.isArray(p.warnings)
  ) {
    throw new HistoricalHttpError("internal", "Invalid backfill preview payload");
  }
  const chunk = firstChunk as { fromMs: number; toMs: number };
  return {
    ok: true,
    providers: p.providers.filter((v): v is string => typeof v === "string"),
    chunkCount: p.chunkCount,
    estimatedRequests: p.estimatedRequests,
    backfillCapRemaining: p.backfillCapRemaining,
    firstChunk: { fromMs: chunk.fromMs, toMs: chunk.toMs },
    warnings: p.warnings.filter((v): v is string => typeof v === "string")
  };
}

async function postBackfill(path: string, request: BackfillRequest): Promise<Response> {
  return fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(backfillRequestSchema.parse(request))
  });
}

/** Read-only estimate. A refusal is returned as data; transport/auth errors throw. */
export async function previewBackfill(request: BackfillRequest): Promise<BackfillPreview> {
  const response = await postBackfill("/api/historical/jobs/backfill/preview", request);
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  return parseBackfillPreview(payload);
}

/**
 * Start a backfill job. A 409 is the server's preview refusal (no job is
 * created), returned as data; other failures throw.
 */
export async function startBackfill(request: BackfillRequest): Promise<BackfillStartResult> {
  const response = await postBackfill("/api/historical/jobs/backfill", request);
  const payload = await readPayload(response);
  if (response.status === 409) {
    const preview = parseBackfillPreview(payload);
    if (preview.ok) throw new HistoricalHttpError("internal", "Invalid backfill refusal payload");
    return { ok: false, preview };
  }
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const p = payload as { job?: unknown; preview?: unknown };
  const job = parseJobView(p.job);
  const preview = parseBackfillPreview(p.preview);
  if (!preview.ok) throw new HistoricalHttpError("internal", "Invalid backfill start payload");
  return { ok: true, job, preview };
}

export async function fetchHistoricalJobs(limit = 50): Promise<HistoricalSyncJobView[]> {
  const response = await fetch(`/api/historical/jobs?limit=${encodeURIComponent(String(limit))}`, { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const jobs = (payload as { jobs?: unknown }).jobs;
  if (!Array.isArray(jobs)) throw new HistoricalHttpError("internal", "Invalid jobs payload");
  return jobs.map(parseJobView);
}

export async function fetchHistoricalJob(runId: string): Promise<HistoricalSyncJobView> {
  const response = await fetch(`/api/historical/jobs/${encodeURIComponent(runId)}`, { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  return parseJobView((payload as { job?: unknown }).job);
}

function parseJobView(value: unknown): HistoricalSyncJobView {
  const parsed = historicalSyncJobViewSchema.safeParse(value);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid job view payload");
  return parsed.data as HistoricalSyncJobView;
}

async function controlHistoricalJob(runId: string, action: "cancel" | "resume"): Promise<HistoricalSyncJobView> {
  const response = await fetch(`/api/historical/jobs/${encodeURIComponent(runId)}/${action}`, {
    method: "POST",
    headers: { Accept: "application/json" }
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const p = payload as { ok?: unknown; job?: unknown };
  if (p.ok !== true) throw new HistoricalHttpError("internal", "Invalid job control payload");
  return parseJobView(p.job);
}

export async function cancelHistoricalJob(runId: string): Promise<HistoricalSyncJobView> {
  return controlHistoricalJob(runId, "cancel");
}

export async function resumeHistoricalJob(runId: string): Promise<HistoricalSyncJobView> {
  return controlHistoricalJob(runId, "resume");
}

// --- Scheduler operational surface (WP5P-3) ---

export async function fetchSchedulerStatus(): Promise<HistoricalSchedulerStatus> {
  const response = await fetch("/api/historical/scheduler", { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const parsed = historicalSchedulerStatusSchema.safeParse(payload);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid scheduler status payload");
  return parsed.data;
}

/**
 * Persist the scheduled-enqueue switch. This is an enqueue gate only: it
 * never cancels already-queued scheduled jobs (not a kill switch).
 */
export async function saveSchedulerSettings(enabled: boolean, sessionSchedulerEnabled?: boolean): Promise<HistoricalSchedulerSettings> {
  const settings: HistoricalSchedulerSettings = {
    enabled,
    ...(sessionSchedulerEnabled !== undefined ? { sessionSchedulerEnabled } : {})
  };
  const response = await fetch("/api/historical/scheduler", {
    method: "PUT",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(settings)
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const parsed = historicalSchedulerSettingsSchema.safeParse(payload);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid scheduler settings payload");
  return parsed.data;
}

// --- P1 routing mode (WebUI-owned) ---

export async function fetchRoutingSettings(): Promise<HistoricalRoutingSettings> {
  const response = await fetch("/api/historical/routing", { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const parsed = historicalRoutingSettingsSchema.safeParse(payload);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid routing settings payload");
  return parsed.data;
}

export async function saveRoutingSettings(settings: HistoricalRoutingSettings): Promise<HistoricalRoutingSettings> {
  const response = await fetch("/api/historical/routing", {
    method: "PUT",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(settings)
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const parsed = historicalRoutingSettingsSchema.safeParse(payload);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid routing settings payload");
  return parsed.data;
}

// --- P1 market session calendar (query + explicit operator refresh) ---

export async function fetchMarketSessions(date: string): Promise<MarketSession[]> {
  const response = await fetch(`/api/market/sessions?date=${encodeURIComponent(date)}`, { headers: { Accept: "application/json" } });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const raw = payload as { sessions?: unknown } | null;
  const parsed = marketSessionSchema.array().safeParse(raw?.sessions);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid market sessions payload");
  return parsed.data;
}

export async function refreshMarketCalendar(date: string): Promise<MarketSessionRefreshResult> {
  const response = await fetch("/api/market/sessions/refresh", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ date })
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const parsed = marketSessionRefreshResultSchema.safeParse(payload);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid calendar refresh payload");
  return parsed.data;
}

export interface SchedulerBudgetReset {
  providers: string[];
  istDate: string;
}

/** Recovery for corrupt gate state only; the server refuses (409) when valid. */
export async function resetSchedulerBudget(): Promise<SchedulerBudgetReset> {
  const response = await fetch("/api/historical/scheduler/reset-budget", {
    method: "POST",
    headers: { Accept: "application/json" }
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new HistoricalHttpError(classify(response.status), messageOf(payload, response.status));
  const parsed = historicalSchedulerBudgetResetSchema.safeParse(payload);
  if (!parsed.success) throw new HistoricalHttpError("internal", "Invalid scheduler budget reset payload");
  return { providers: parsed.data.providers, istDate: parsed.data.istDate };
}

// --- Job evidence parsing (WP5P-4/5): defensive, never throws ---

export function parseProvidersTried(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export interface JobUnavailableEntry {
  provider: string;
  reasonCode: string;
  detail: string;
}

export function parseJobUnavailable(json: string): JobUnavailableEntry[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    const entries: JobUnavailableEntry[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const e = item as { provider?: unknown; reasonCode?: unknown; detail?: unknown };
      if (typeof e.provider === "string" && typeof e.reasonCode === "string" && typeof e.detail === "string") {
        entries.push({ provider: e.provider, reasonCode: e.reasonCode, detail: e.detail });
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export type ScheduleMinutesParse =
  | { ok: true; minutes: number | null }
  | { ok: false; error: string };

const SCHEDULE_MINUTES_ERROR = "Enter whole minutes between 5 and 1440, or leave blank for unscheduled.";

/**
 * Parse the schedule editor text against the shared schedule contract.
 * Blank means unscheduled (null); nothing else is defaulted.
 */
export function parseScheduleMinutes(raw: string): ScheduleMinutesParse {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, minutes: null };
  if (!/^[0-9]+$/.test(trimmed)) return { ok: false, error: SCHEDULE_MINUTES_ERROR };
  const parsed = historicalScheduleSchema.safeParse({ everyMinutes: Number(trimmed) });
  if (!parsed.success) return { ok: false, error: SCHEDULE_MINUTES_ERROR };
  return { ok: true, minutes: parsed.data.everyMinutes };
}

/** Read a saved config's cadence; invalid stored JSON is surfaced, never defaulted. */
export function scheduleMinutesOf(scheduleJson: string | null): ScheduleMinutesParse {
  const parsed = parseHistoricalSchedule(scheduleJson);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, minutes: parsed.schedule?.everyMinutes ?? null };
}

/** scheduleJson to persist for a cadence; null keeps the config unscheduled. */
export function scheduleJsonFromMinutes(minutes: number | null): string | null {
  return minutes === null ? null : JSON.stringify({ everyMinutes: minutes });
}

/**
 * Render a job's last error as one bounded, control-free line. The detail is
 * provider text, so collapse whitespace, strip control characters and cap it.
 */
export function sanitizeJobError(code: string | null, detail: string | null): string | null {
  if (code === null && detail === null) return null;
  const cleaned = (detail ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const bounded = cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned;
  if (code === null) return bounded || null;
  return bounded ? `${code}: ${bounded}` : code;
}

import { useEffect, useState } from "react";
import {
  candleIntervalSchema, HISTORICAL_SCHEDULE_MAX_MINUTES, HISTORICAL_SCHEDULE_MIN_MINUTES,
  istDateString, parseIstDateRange
} from "@markethub/contracts";
import type {
  CandleGap, CandleInterval, CandleRangeNote, HistoricalCandle, HistoricalJobStatus, HistoricalRoutingSettings,
  HistoricalSchedulerStatus, HistoricalSyncConfig, HistoricalSyncJobView, MarketSession, RetentionDataClass, RetentionSettingsView
} from "@markethub/contracts";
import {
  buildBackfillRequest, cancelHistoricalJob, createSyncConfig, deleteSyncConfig, fetchCachedCandles, fetchCoverage,
  fetchHistoricalJobs, fetchMarketSessions, fetchOnDemandCandles, fetchRetention, fetchRoutingSettings,
  fetchSchedulerStatus, fetchSyncConfigs,
  HistoricalHttpError, parseJobUnavailable, parseProvidersTried, parseScheduleMinutes, previewBackfill,
  refreshMarketCalendar, resetSchedulerBudget, resumeHistoricalJob,
  runRetentionCleanup, sanitizeJobError, saveRetention, saveRoutingSettings, saveSchedulerSettings, saveSyncConfig,
  scheduleJsonFromMinutes, scheduleMinutesOf, startBackfill,
  type BackfillPreview, type FetchOnDemandResult
} from "../lib/historical";
import {
  draftFromView, retentionSaveDecision, retentionStatusInfo,
  type RetentionDraft, type RetentionDraftErrors, type RetentionLoadState
} from "../lib/retention-form";
import { InstrumentPicker } from "./InstrumentPicker";
import { StatusBadge } from "./StatusBadge";

function errorLabel(kind: string, message: string): string {
  const prefix = kind === "forbidden" ? "Local-owner only"
    : kind === "validation" ? "Validation error"
    : kind === "unavailable" ? "Unavailable"
    : "Error";
  return `${prefix}: ${message}`;
}

function toError(error: unknown): string {
  if (error instanceof HistoricalHttpError) return errorLabel(error.kind, error.message);
  return error instanceof Error ? error.message : "Unexpected error";
}

function jobTone(status: HistoricalJobStatus): "ok" | "warn" | "error" | "neutral" {
  if (status === "SUCCEEDED") return "ok";
  if (status === "FAILED") return "error";
  if (status === "PARTIAL" || status === "PAUSED" || status === "INTERRUPTED") return "warn";
  return "neutral";
}

/** Matches the repository's cancel rule: any non-terminal job. */
function canCancelJob(status: HistoricalJobStatus): boolean {
  return status === "QUEUED" || status === "RUNNING" || status === "PAUSED";
}

/** Matches the repository's resume rule: parked or interrupted jobs only. */
function canResumeJob(status: HistoricalJobStatus): boolean {
  return status === "PAUSED" || status === "INTERRUPTED";
}

export interface HistoricalFocus {
  canonicalId: string; interval: string; fromMs: number; toMs: number;
}

/**
 * Convert an activity historical result ref into the panel's form values.
 * Date inputs are India-local calendar dates, so istDateString (not UTC
 * slicing) is required; the interval is validated against the canonical
 * contract. Returns null for an invalid interval so the panel keeps its
 * current form state rather than navigating with a bogus value.
 */
export function historicalFocusToForm(focus: HistoricalFocus): {
  canonicalId: string; interval: CandleInterval; from: string; to: string
} | null {
  const parsed = candleIntervalSchema.safeParse(focus.interval);
  if (!parsed.success) return null;
  return {
    canonicalId: focus.canonicalId,
    interval: parsed.data,
    from: istDateString(focus.fromMs),
    to: istDateString(focus.toMs)
  };
}

const input = "w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100";
const button = "rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50";

const RETENTION_FIELDS: { dataClass: RetentionDataClass; label: string; ariaLabel: string }[] = [
  { dataClass: "CANDLE", label: "Candle max age (days)", ariaLabel: "Candle max age days" },
  { dataClass: "SNAPSHOT", label: "Snapshot max age (days)", ariaLabel: "Snapshot max age days" },
  { dataClass: "ACTIVITY", label: "Activity max age (days)", ariaLabel: "Activity max age days" }
];

export interface RetentionFieldsViewProps {
  draft: RetentionDraft;
  errors: RetentionDraftErrors;
  status: string;
  saveDisabled: boolean;
  onChange: (dataClass: RetentionDataClass, raw: string) => void;
  onSave: () => void;
  onCleanup: () => void;
}

/**
 * Pure presentational view for the retention form. Kept separate from the
 * data-loading container so rendering can be verified with react-dom/server
 * without a DOM test library. Raw draft text is rendered verbatim so invalid
 * input stays visible; field errors and aria-invalid are driven by `errors`.
 */
export function RetentionFieldsView({ draft, errors, status, saveDisabled, onChange, onSave, onCleanup }: RetentionFieldsViewProps) {
  return (
    <div className="mt-5 border-t border-slate-800 pt-4">
      <h4 className="text-sm font-semibold text-slate-200">Retention</h4>
      <p className="mt-1 text-xs text-slate-400" role="status">{status}</p>
      <p className="mt-1 text-xs text-slate-400">
        Edits are not saved until you select Save retention. Run cleanup uses the saved settings, not this unsaved draft.
        Valid settings with no limits delete nothing.
      </p>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        {RETENTION_FIELDS.map(({ dataClass, label, ariaLabel }) => (
          <label key={dataClass} className="text-xs text-slate-300">
            {label}
            <input
              aria-label={ariaLabel}
              type="text"
              inputMode="numeric"
              className={`${input} mt-1 w-32`}
              value={draft[dataClass]}
              aria-invalid={errors[dataClass] !== undefined}
              onChange={(e) => onChange(dataClass, e.target.value)}
            />
            {errors[dataClass] && (
              <span className="mt-1 block text-xs text-amber-300" role="alert">{errors[dataClass]}</span>
            )}
          </label>
        ))}
        <button type="button" className={button} onClick={onSave} disabled={saveDisabled}>Save retention</button>
        <button type="button" className={button} onClick={onCleanup}>Run cleanup</button>
      </div>
    </div>
  );
}

export interface ScheduleFieldsViewProps {
  configId: string;
  value: string;
  error: string | null;
  savedMinutes: number | null;
  onChange: (configId: string, raw: string) => void;
  onSave: (configId: string) => void;
  onClear: (configId: string) => void;
}

/**
 * Pure presentational schedule editor for one sync config. The raw draft text
 * is rendered verbatim so invalid input stays visible; Save is never disabled
 * because invalid input is rejected before the API call, not hidden.
 */
export function ScheduleFieldsView({ configId, value, error, savedMinutes, onChange, onSave, onClear }: ScheduleFieldsViewProps) {
  return (
    <div className="mt-2 flex flex-wrap items-end gap-2">
      <label className="text-xs text-slate-300">
        Every (minutes)
        <input
          aria-label={`Schedule minutes for ${configId}`}
          type="text"
          inputMode="numeric"
          placeholder={`${HISTORICAL_SCHEDULE_MIN_MINUTES}–${HISTORICAL_SCHEDULE_MAX_MINUTES}`}
          className={`${input} mt-1 w-24`}
          value={value}
          aria-invalid={error !== null}
          onChange={(e) => onChange(configId, e.target.value)}
        />
      </label>
      <button type="button" className={button} onClick={() => onSave(configId)}>Save schedule</button>
      <button type="button" className={button} onClick={() => onClear(configId)}>Clear</button>
      <span className="text-xs text-slate-400">
        {savedMinutes === null ? "Unscheduled" : `Saved: every ${savedMinutes} min`}
      </span>
      {error && <span className="text-xs text-amber-300" role="alert">{error}</span>}
    </div>
  );
}

export function HistoricalPanel({ focus }: { focus?: HistoricalFocus | null }) {
  const [canonicalId, setCanonicalId] = useState("");
  const [interval, setInterval] = useState<CandleInterval>("1D");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [candles, setCandles] = useState<HistoricalCandle[] | null>(null);
  const [gaps, setGaps] = useState<CandleGap[]>([]);
  const [unavailableNotes, setUnavailableNotes] = useState<CandleRangeNote[]>([]);
  const [fetchResult, setFetchResult] = useState<FetchOnDemandResult | null>(null);
  const [configs, setConfigs] = useState<HistoricalSyncConfig[]>([]);
  const [retentionDraft, setRetentionDraft] = useState<RetentionDraft>({ CANDLE: "", SNAPSHOT: "", ACTIVITY: "" });
  const [retentionView, setRetentionView] = useState<RetentionSettingsView | null>(null);
  const [retentionLoadState, setRetentionLoadState] = useState<RetentionLoadState>("loading");
  const [retentionErrors, setRetentionErrors] = useState<RetentionDraftErrors>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [jobs, setJobs] = useState<HistoricalSyncJobView[] | null>(null);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [scheduleDrafts, setScheduleDrafts] = useState<Record<string, string>>({});
  const [scheduleErrors, setScheduleErrors] = useState<Record<string, string>>({});
  const [backfillPreview, setBackfillPreview] = useState<BackfillPreview | null>(null);
  const [backfillBusy, setBackfillBusy] = useState(false);
  const [backfillProvider, setBackfillProvider] = useState("");
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [schedulerStatus, setSchedulerStatus] = useState<HistoricalSchedulerStatus | null>(null);
  const [schedulerLoading, setSchedulerLoading] = useState(false);
  const [schedulerError, setSchedulerError] = useState<string | null>(null);
  const [schedulerBusy, setSchedulerBusy] = useState(false);
  // P1: routing mode and market session calendar (config surfaces only).
  const [routingDraft, setRoutingDraft] = useState<HistoricalRoutingSettings>({ mode: "AUTO", provider: null });
  const [routingBusy, setRoutingBusy] = useState(false);
  const [routingError, setRoutingError] = useState<string | null>(null);
  const [calendarDate, setCalendarDate] = useState(() => istDateString(Date.now()));
  const [calendarSessions, setCalendarSessions] = useState<MarketSession[] | null>(null);
  const [calendarBusy, setCalendarBusy] = useState(false);
  const [calendarError, setCalendarError] = useState<string | null>(null);
  const [calendarMessage, setCalendarMessage] = useState<string | null>(null);

  const loadConfigs = () => {
    void fetchSyncConfigs().then(setConfigs).catch((cause) => setError(toError(cause)));
  };
  const loadRetention = () => {
    setRetentionLoadState("loading");
    void fetchRetention().then((view) => {
      // The persisted view owns the draft on load/reload. An invalid or missing
      // view yields three blank fields; no default retention period is invented.
      setRetentionView(view);
      setRetentionDraft(draftFromView(view));
      setRetentionErrors({});
      setRetentionLoadState("loaded");
    }).catch((cause) => {
      setRetentionLoadState("failed");
      setError(toError(cause));
    });
  };
  const loadJobs = () => {
    setJobsLoading(true);
    setJobsError(null);
    void fetchHistoricalJobs().then(setJobs).catch((cause) => setJobsError(toError(cause))).finally(() => setJobsLoading(false));
  };
  const loadScheduler = async (): Promise<void> => {
    setSchedulerLoading(true);
    setSchedulerError(null);
    try {
      setSchedulerStatus(await fetchSchedulerStatus());
    } catch (cause) {
      setSchedulerError(toError(cause));
    } finally {
      setSchedulerLoading(false);
    }
  };

  // The scheduler switch is an enqueue gate only (default OFF): toggling it
  // never cancels already-queued scheduled jobs. The session-scheduler flag is
  // deliberately not echoed here: it has its own cutover gate and its own
  // toggle, so changing the enqueue gate must never be refused because of it.
  const toggleScheduler = async () => {
    if (!schedulerStatus || schedulerBusy) return;
    setSchedulerBusy(true);
    setSchedulerError(null);
    try {
      await saveSchedulerSettings(!schedulerStatus.enabled);
      await loadScheduler(); // settle before clearing busy: no stale-enabled toggle
      loadJobs();
    } catch (cause) {
      setSchedulerError(toError(cause));
    } finally {
      setSchedulerBusy(false);
    }
  };

  // P1 cutover: OFF keeps the legacy interval policy running. Enabling is
  // refused by the API (409) until Phase 2 acceptance and an owner-approved
  // cutover mechanism exist; the button stays visible so the refusal is
  // explained instead of silently hidden. Disabling is always allowed.
  const toggleSessionScheduler = async () => {
    if (!schedulerStatus || schedulerBusy) return;
    setSchedulerBusy(true);
    setSchedulerError(null);
    try {
      await saveSchedulerSettings(schedulerStatus.enabled, !schedulerStatus.sessionSchedulerEnabled);
      await loadScheduler();
    } catch (cause) {
      setSchedulerError(toError(cause));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const loadRouting = async (): Promise<void> => {
    setRoutingError(null);
    try {
      setRoutingDraft(await fetchRoutingSettings());
    } catch (cause) {
      setRoutingError(toError(cause));
    }
  };

  const persistRouting = async (): Promise<void> => {
    if (routingBusy) return;
    if (routingDraft.mode === "MANUAL" && routingDraft.provider === null) {
      setRoutingError("MANUAL routing requires an explicit provider.");
      return;
    }
    setRoutingBusy(true);
    setRoutingError(null);
    try {
      await saveRoutingSettings(routingDraft);
      await loadScheduler(); // status echoes the persisted routing mode
    } catch (cause) {
      setRoutingError(toError(cause));
    } finally {
      setRoutingBusy(false);
    }
  };

  const loadCalendar = async (): Promise<void> => {
    setCalendarBusy(true);
    setCalendarError(null);
    setCalendarMessage(null);
    try {
      setCalendarSessions(await fetchMarketSessions(calendarDate));
    } catch (cause) {
      setCalendarError(toError(cause));
    } finally {
      setCalendarBusy(false);
    }
  };

  const refreshCalendar = async (): Promise<void> => {
    setCalendarBusy(true);
    setCalendarError(null);
    setCalendarMessage(null);
    try {
      const result = await refreshMarketCalendar(calendarDate);
      setCalendarSessions(result.sessions);
      setCalendarMessage(result.refreshed
        ? `Calendar refreshed for ${calendarDate}.`
        : `Calendar not refreshed for ${calendarDate}: ${result.reason ?? "unknown reason"}.`);
    } catch (cause) {
      setCalendarError(toError(cause));
    } finally {
      setCalendarBusy(false);
    }
  };

  const resetBudget = async () => {
    if (schedulerBusy) return;
    setSchedulerBusy(true);
    setSchedulerError(null);
    try {
      const reset = await resetSchedulerBudget();
      setMessage(`Gate state reset for ${reset.providers.join(", ")} (${reset.istDate}).`);
      await loadScheduler();
    } catch (cause) {
      setSchedulerError(toError(cause));
    } finally {
      setSchedulerBusy(false);
    }
  };

  useEffect(() => { loadConfigs(); loadRetention(); loadJobs(); void loadScheduler(); void loadRouting(); }, []);

  // M6-C: prefill the historical query from an activity result reference.
  // Date inputs are India-local calendar dates, so convert with istDateString
  // (not UTC slicing) and validate the interval against the canonical contract.
  useEffect(() => {
    if (!focus) return;
    const form = historicalFocusToForm(focus);
    if (!form) return;
    setCanonicalId(form.canonicalId);
    setInterval(form.interval);
    setFrom(form.from);
    setTo(form.to);
    setBackfillPreview(null);
  }, [focus]);

  // Any edit to the request fields invalidates a previously previewed request,
  // so Start stays disabled until the owner previews the new values.
  const updateCanonicalId = (value: string) => { setCanonicalId(value); setBackfillPreview(null); };
  const updateInterval = (value: CandleInterval) => { setInterval(value); setBackfillPreview(null); };
  const updateFrom = (value: string) => { setFrom(value); setBackfillPreview(null); };
  const updateTo = (value: string) => { setTo(value); setBackfillPreview(null); };

  const readCached = async () => {
    // Date-only inputs are India-local calendar dates: inclusive local midnight
    // at the start date through the end of the selected final date.
    const range = parseIstDateRange(from, to);
    if (!canonicalId.trim() || !range) {
      setError("Enter a canonical ID and a valid from/to range.");
      return;
    }
    const { fromMs, toMs } = range;
    setLoading(true);
    setError(null);
    setCandles(null);
    setGaps([]);
    setUnavailableNotes([]);
    setFetchResult(null);
    try {
      const request = { canonicalId: canonicalId.trim(), interval, fromMs, toMs };
      const [cached, coverage] = await Promise.all([fetchCachedCandles(request), fetchCoverage(request)]);
      setCandles(cached.candles);
      setGaps(coverage.gaps);
      setUnavailableNotes(coverage.unavailableNotes);
    } catch (cause) {
      setError(toError(cause));
    } finally {
      setLoading(false);
    }
  };

  const fetchFromProvider = async () => {
    const range = parseIstDateRange(from, to);
    if (!canonicalId.trim() || !range) {
      setError("Enter a canonical ID and a valid from/to range.");
      return;
    }
    const { fromMs, toMs } = range;
    setLoading(true);
    setError(null);
    setFetchResult(null);
    try {
      const request = { canonicalId: canonicalId.trim(), interval, fromMs, toMs };
      const result = await fetchOnDemandCandles(request);
      setFetchResult(result);
    } catch (cause) {
      setError(toError(cause));
    } finally {
      setLoading(false);
    }
  };

  const addConfig = async () => {
    if (!canonicalId.trim()) { setError("Enter a canonical ID first."); return; }
    const now = new Date().toISOString();
    const config: HistoricalSyncConfig = {
      id: `sync-${Date.now()}`,
      canonicalId: canonicalId.trim(),
      interval,
      enabled: true,
      dateRangeJson: null,
      scheduleJson: null,
      providerPolicyJson: null,
      createdAt: now,
      updatedAt: now
    };
    try {
      await createSyncConfig(config);
      setMessage("Sync configuration saved.");
      loadConfigs();
    } catch (cause) { setError(toError(cause)); }
  };

  const toggleConfig = async (config: HistoricalSyncConfig) => {
    try {
      await createSyncConfig({ ...config, enabled: !config.enabled, updatedAt: new Date().toISOString() });
      loadConfigs();
    } catch (cause) { setError(toError(cause)); }
  };

  const removeConfig = async (id: string) => {
    try { await deleteSyncConfig(id); loadConfigs(); } catch (cause) { setError(toError(cause)); }
  };

  const scheduleDraftFor = (config: HistoricalSyncConfig): string => {
    const saved = scheduleMinutesOf(config.scheduleJson);
    return scheduleDrafts[config.id] ?? (saved.ok && saved.minutes !== null ? String(saved.minutes) : "");
  };

  const scheduleErrorFor = (config: HistoricalSyncConfig): string | null => {
    const draftError = scheduleErrors[config.id];
    if (draftError !== undefined) return draftError;
    const saved = scheduleMinutesOf(config.scheduleJson);
    return saved.ok ? null : saved.error;
  };

  const persistSchedule = async (config: HistoricalSyncConfig, minutes: number | null) => {
    try {
      await saveSyncConfig({
        ...config,
        scheduleJson: scheduleJsonFromMinutes(minutes),
        updatedAt: new Date().toISOString()
      });
      setMessage(minutes === null ? "Schedule cleared; config is unscheduled." : `Schedule saved (every ${minutes} minutes).`);
      setScheduleDrafts((prev) => { const next = { ...prev }; delete next[config.id]; return next; });
      setScheduleErrors((prev) => { const next = { ...prev }; delete next[config.id]; return next; });
      loadConfigs();
    } catch (cause) { setError(toError(cause)); }
  };

  const saveSchedule = (config: HistoricalSyncConfig) => {
    const parsed = parseScheduleMinutes(scheduleDraftFor(config));
    if (!parsed.ok) {
      // Invalid input is shown in place and never reaches the API.
      setScheduleErrors((prev) => ({ ...prev, [config.id]: parsed.error }));
      return;
    }
    void persistSchedule(config, parsed.minutes);
  };

  const clearSchedule = (config: HistoricalSyncConfig) => { void persistSchedule(config, null); };

  const updateBackfillProvider = (value: string) => { setBackfillProvider(value); setBackfillPreview(null); };

  const runBackfillPreview = async () => {
    const built = buildBackfillRequest({
      canonicalId, interval, from, to, ...(backfillProvider ? { provider: backfillProvider } : {})
    });
    if (!built.ok) { setError(built.error); return; }
    setBackfillBusy(true);
    setError(null);
    setBackfillPreview(null);
    try {
      setBackfillPreview(await previewBackfill(built.request));
    } catch (cause) {
      setError(toError(cause));
    } finally {
      setBackfillBusy(false);
    }
  };

  const runBackfillStart = async () => {
    const built = buildBackfillRequest({
      canonicalId, interval, from, to, ...(backfillProvider ? { provider: backfillProvider } : {})
    });
    if (!built.ok) { setError(built.error); return; }
    setBackfillBusy(true);
    setError(null);
    try {
      const result = await startBackfill(built.request);
      if (result.ok) {
        setMessage(`Backfill job queued: ${result.job.runId}`);
        // A queued job consumed the preview; a fresh preview is required before another start.
        setBackfillPreview(null);
        loadJobs();
      } else {
        // The 409 refusal is shown as preview data; no job was created.
        setBackfillPreview(result.preview);
      }
    } catch (cause) {
      setError(toError(cause));
    } finally {
      setBackfillBusy(false);
    }
  };

  const cancelJob = async (runId: string) => {
    try {
      await cancelHistoricalJob(runId);
      setMessage(`Cancellation requested for job ${runId}.`);
      loadJobs();
    } catch (cause) { setError(toError(cause)); }
  };

  const resumeJob = async (runId: string) => {
    try {
      await resumeHistoricalJob(runId);
      setMessage(`Job ${runId} resumed.`);
      loadJobs();
    } catch (cause) { setError(toError(cause)); }
  };

  const saveRetentionSettings = async () => {
    // Belt-and-suspenders: the Save button is disabled until the initial read
    // succeeds, so a blank draft can never overwrite configured limits.
    if (retentionLoadState !== "loaded") return;
    const decision = retentionSaveDecision(retentionDraft);
    if (decision.kind === "block") {
      // Keep the raw text exactly as typed; the block branch never calls saveRetention.
      setRetentionErrors(decision.errors);
      setMessage(null);
      return;
    }
    setRetentionErrors({});
    try {
      await saveRetention(decision.settings);
      setMessage("Retention settings saved.");
      loadRetention();
    } catch (cause) { setError(toError(cause)); }
  };

  const cleanup = async () => {
    try {
      const result = await runRetentionCleanup();
      setMessage(result.ran
        ? `Cleanup complete: ${result.candlesDeleted} candles, ${result.snapshotsDeleted} snapshots, ${result.activitiesDeleted} activity records deleted.`
        : `Cleanup disabled: ${result.reason ?? "invalid settings"}. Nothing deleted.`);
    } catch (cause) { setError(toError(cause)); }
  };

  const statusInfo = retentionStatusInfo(retentionLoadState, retentionView);

  return (
    <section className="mt-6 rounded-xl border border-slate-800 bg-slate-900/60 p-5">
      <h3 className="text-base font-semibold">Historical candles</h3>
      <p className="mt-1 text-xs text-slate-400">
        Cached reads and coverage are derived from stored candles. No candles are fabricated; gaps are approximate and unconfirmed.
      </p>

      <div className="mt-3 grid gap-2 sm:grid-cols-4">
        <InstrumentPicker
          value={canonicalId}
          onChange={updateCanonicalId}
          label="Instrument"
          placeholder="Search by symbol or name…"
          disabled={loading}
        />
        <select aria-label="Interval" className={input} value={interval} onChange={(e) => updateInterval(e.target.value as CandleInterval)}>
          {candleIntervalSchema.options.map((i) => <option key={i} value={i}>{i}</option>)}
        </select>
        <input aria-label="From" type="date" className={input} value={from} onChange={(e) => updateFrom(e.target.value)} />
        <input aria-label="To" type="date" className={input} value={to} onChange={(e) => updateTo(e.target.value)} />
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={loading} className={button} onClick={() => void readCached()}>Read cached</button>
        <button type="button" disabled={loading} className={button} onClick={() => void fetchFromProvider()}>Fetch from provider</button>
        <button type="button" disabled={loading} className={button} onClick={() => void addConfig()}>Add sync config</button>
        <select aria-label="Backfill provider" className={input} value={backfillProvider} onChange={(e) => updateBackfillProvider(e.target.value)}>
          <option value="">Any provider</option>
          <option value="FYERS">FYERS</option>
          <option value="UPSTOX">UPSTOX</option>
        </select>
        <button type="button" disabled={loading || backfillBusy} className={button} onClick={() => void runBackfillPreview()}>Preview backfill</button>
        <button type="button" disabled={backfillBusy || backfillPreview?.ok !== true} className={button} onClick={() => void runBackfillStart()}>Start backfill</button>
        {backfillBusy && <span className="text-xs text-slate-400" role="status">Working…</span>}
      </div>

      {backfillPreview && (
        <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3 text-xs">
          <h4 className="text-sm font-semibold text-slate-200">Backfill preview</h4>
          {backfillPreview.ok ? (
            <>
              <p className="mt-1 text-slate-400">
                Providers: {backfillPreview.providers.length > 0 ? backfillPreview.providers.join(", ") : "none"}
                {" · "}Chunks: {backfillPreview.chunkCount}
                {" · "}Estimated requests: {backfillPreview.estimatedRequests}
                {" · "}Daily backfill cap remaining: {backfillPreview.backfillCapRemaining}
              </p>
              <p className="mt-1 text-slate-400">
                First chunk: {new Date(backfillPreview.firstChunk.fromMs).toISOString()} → {new Date(backfillPreview.firstChunk.toMs).toISOString()}
              </p>
              {backfillPreview.warnings.length > 0 && (
                <ul className="mt-1 space-y-1">
                  {backfillPreview.warnings.map((warning, i) => <li key={i} className="text-amber-300">{warning}</li>)}
                </ul>
              )}
            </>
          ) : (
            <p className="mt-1 text-amber-300" role="alert">
              Preview refused ({backfillPreview.reason}): {backfillPreview.message}
            </p>
          )}
        </div>
      )}

      {error && <p className="mt-3 rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-100" role="alert">{error}</p>}
      {message && <p className="mt-3 text-xs text-slate-300" role="status">{message}</p>}
      {loading && <p className="mt-3 text-xs text-slate-400" role="status">Loading candles...</p>}

      {fetchResult && (
        <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/40 p-3">
          <h4 className="text-sm font-semibold text-slate-200">Provider fetch result</h4>
          <p className="mt-1 text-xs text-slate-400">
            Providers tried: {fetchResult.providersTried.length > 0 ? fetchResult.providersTried.join(", ") : "none"} · Conflicts: {fetchResult.conflicts}
          </p>
          {fetchResult.unavailable.length > 0 && (
            <div className="mt-2">
              <h5 className="text-xs font-semibold text-amber-200">Unavailable / errors</h5>
              <ul className="mt-1 space-y-1">
                {fetchResult.unavailable.map((u, i) => (
                  <li key={i} className="text-xs text-amber-300">
                    {u.provider} · {u.reasonCode} · {u.detail}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="mt-2">
            <h5 className="text-xs font-semibold text-slate-200">Fetched candles ({fetchResult.candles.length})</h5>
            {fetchResult.candles.length === 0 && <p className="mt-1 text-xs text-slate-400">No candles returned by providers for this range.</p>}
            {fetchResult.candles.length > 0 && (
              <div className="oc-table mt-2 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-slate-400"><tr><th className="py-1">Time</th><th>Open</th><th>High</th><th>Low</th><th>Close</th><th>Volume</th><th>Provider</th></tr></thead>
                  <tbody>
                    {fetchResult.candles.slice(0, 50).map((c) => (
                      <tr key={`${c.tsMs}-${c.provider}-${c.receivedAtMs}`} className="border-t border-slate-800/80 text-slate-200">
                        <td className="py-1">{new Date(c.tsMs).toISOString()}</td>
                        <td>{c.open}</td><td>{c.high}</td><td>{c.low}</td><td>{c.close}</td>
                        <td>{c.volume ?? "—"}</td><td>{c.provider}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {candles && (
        <div className="mt-4">
          <h4 className="text-sm font-semibold text-slate-200">Cached candles ({candles.length})</h4>
          {candles.length === 0 && <p className="mt-1 text-xs text-slate-400">No candles stored for this range.</p>}
          {candles.length > 0 && (
            <div className="oc-table mt-2 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-slate-400"><tr><th className="py-1">Time</th><th>Open</th><th>High</th><th>Low</th><th>Close</th><th>Volume</th><th>Provider</th></tr></thead>
                <tbody>
                  {candles.slice(0, 50).map((c) => (
                    <tr key={`${c.tsMs}-${c.provider}`} className="border-t border-slate-800/80 text-slate-200">
                      <td className="py-1">{new Date(c.tsMs).toISOString()}</td>
                      <td>{c.open}</td><td>{c.high}</td><td>{c.low}</td><td>{c.close}</td>
                      <td>{c.volume ?? "—"}</td><td>{c.provider}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="mt-3">
            <h4 className="text-sm font-semibold text-slate-200">Coverage gaps ({gaps.length})</h4>
            {gaps.length === 0 && <p className="mt-1 text-xs text-slate-400">No candidate gaps in this range.</p>}
            <ul className="mt-1 space-y-1">
              {gaps.slice(0, 20).map((g, i) => (
                <li key={i} className="text-xs text-slate-400">
                  {new Date(g.fromMs).toISOString()} → {new Date(g.toMs).toISOString()} · {g.basis} · unconfirmed
                </li>
              ))}
            </ul>
          </div>
          <div className="mt-3">
            <h4 className="text-sm font-semibold text-slate-200">Unavailable periods ({unavailableNotes.length})</h4>
            {unavailableNotes.length === 0 && <p className="mt-1 text-xs text-slate-400">No known permanent restrictions in this range.</p>}
            <ul className="mt-1 space-y-1">
              {unavailableNotes.slice(0, 20).map((n, i) => (
                <li key={i} className="text-xs text-amber-300">
                  {new Date(n.rangeStartMs).toISOString()} → {new Date(n.rangeEndMs).toISOString()} · {n.provider} · {n.reasonCode ?? "unspecified"}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className="mt-5 border-t border-slate-800 pt-4">
        <h4 className="text-sm font-semibold text-slate-200">Sync configurations</h4>
        {configs.length === 0 && <p className="mt-1 text-xs text-slate-400">No sync configurations saved.</p>}
        <ul className="mt-2 space-y-2">
          {configs.map((config) => {
            const savedSchedule = scheduleMinutesOf(config.scheduleJson);
            return (
              <li key={config.id} className="rounded-lg border border-slate-800 bg-slate-950/40 p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-slate-200 break-all">{config.canonicalId} · {config.interval}</span>
                  <div className="flex items-center gap-2">
                    <StatusBadge label={config.enabled ? "Enabled" : "Disabled"} tone={config.enabled ? "ok" : "neutral"} />
                    <button type="button" className={button} onClick={() => void toggleConfig(config)}>{config.enabled ? "Disable" : "Enable"}</button>
                    <button type="button" className={button} onClick={() => void removeConfig(config.id)}>Remove</button>
                  </div>
                </div>
                <ScheduleFieldsView
                  configId={config.id}
                  value={scheduleDraftFor(config)}
                  error={scheduleErrorFor(config)}
                  savedMinutes={savedSchedule.ok ? savedSchedule.minutes : null}
                  onChange={(configId, raw) => {
                    setScheduleDrafts((prev) => ({ ...prev, [configId]: raw }));
                    if (scheduleErrors[configId] !== undefined) {
                      setScheduleErrors((prev) => { const next = { ...prev }; delete next[configId]; return next; });
                    }
                  }}
                  onSave={() => saveSchedule(config)}
                  onClear={() => clearSchedule(config)}
                />
              </li>
            );
          })}
        </ul>
      </div>

      <div className="mt-5 border-t border-slate-800 pt-4">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-200">Historical scheduler</h4>
          <button type="button" className={button} onClick={() => void loadScheduler()} disabled={schedulerLoading}>Refresh scheduler</button>
        </div>
        {schedulerLoading && <p className="mt-1 text-xs text-slate-400" role="status">Loading scheduler…</p>}
        {schedulerError && <p className="mt-1 text-xs text-amber-300" role="alert">{schedulerError}</p>}
        {schedulerStatus && (
          <div className="mt-2">
            <p className="text-xs text-slate-300">
              Scheduled enqueue: {schedulerStatus.enabled ? "ON" : "OFF (default)"}
            </p>
            <p className="mt-1 text-xs text-slate-400">
              This switch gates new scheduled enqueues only. It does not cancel already-queued
              scheduled jobs and is not a kill switch.
            </p>
            <p className="mt-1 text-xs text-slate-400">
              Jobs by status: {Object.entries(schedulerStatus.jobsByStatus).length === 0
                ? "none"
                : Object.entries(schedulerStatus.jobsByStatus).map(([status, count]) => `${status} ${count}`).join(" · ")}
            </p>
            <p className="mt-1 text-xs text-slate-400">
              Backfill cap remaining today: {Object.entries(schedulerStatus.backfillCap.remainingByProvider).length === 0
                ? "—"
                : Object.entries(schedulerStatus.backfillCap.remainingByProvider).map(([provider, remaining]) => `${provider} ${remaining}`).join(" · ")}
            </p>
            {!schedulerStatus.stateValid && (
              <p className="mt-1 text-xs text-amber-300" role="alert">
                Persisted rate-gate state is corrupt; scheduled fetches fail closed until it is reset.
              </p>
            )}
            <p className="mt-1 text-xs text-slate-300">
              Session-calendar scheduler: {schedulerStatus.sessionSchedulerEnabled ? "ON" : "OFF (legacy interval policy)"}
            </p>
            {!schedulerStatus.sessionSchedulerEnabled && (
              <p className="mt-1 text-xs text-slate-400">
                Enabling requires Phase 2 acceptance and owner cutover approval; the API refuses
                the switch (409) until that cutover mechanism exists. Disabling is always allowed.
              </p>
            )}
            <p className="mt-1 text-xs text-slate-300">
              Routing mode: {schedulerStatus.routing.mode}
              {schedulerStatus.routing.provider ? ` · explicit ${schedulerStatus.routing.provider}` : ""}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className={button} onClick={() => void toggleScheduler()} disabled={schedulerBusy}>
                {schedulerStatus.enabled ? "Disable scheduled enqueue" : "Enable scheduled enqueue"}
              </button>
              <button type="button" className={button} onClick={() => void toggleSessionScheduler()} disabled={schedulerBusy}>
                {schedulerStatus.sessionSchedulerEnabled ? "Disable session scheduler" : "Enable session scheduler"}
              </button>
              {!schedulerStatus.stateValid && (
                <button type="button" className={button} onClick={() => void resetBudget()} disabled={schedulerBusy}>
                  Reset corrupt gate state
                </button>
              )}
            </div>
          </div>
        )}

        <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/40 p-2">
          <p className="text-xs font-medium text-slate-300">Routing mode</p>
          {routingError && <p className="mt-1 text-xs text-amber-300" role="alert">{routingError}</p>}
          <div className="mt-1 flex flex-wrap items-end gap-2">
            <label className="text-xs text-slate-400">
              Mode
              <select
                className={input}
                value={routingDraft.mode}
                onChange={(e) => setRoutingDraft((d) => ({ ...d, mode: e.target.value as HistoricalRoutingSettings["mode"] }))}
              >
                <option value="AUTO">AUTO (capability-aware)</option>
                <option value="MANUAL">MANUAL (strict, no fallback)</option>
                <option value="PREFER">PREFER (prefer then fallback)</option>
              </select>
            </label>
            <label className="text-xs text-slate-400">
              Provider {routingDraft.mode === "MANUAL" ? "(required)" : "(optional)"}
              <select
                className={input}
                value={routingDraft.provider ?? ""}
                onChange={(e) => setRoutingDraft((d) => ({ ...d, provider: e.target.value === "" ? null : e.target.value as "UPSTOX" | "FYERS" }))}
              >
                <option value="">none</option>
                <option value="UPSTOX">UPSTOX</option>
                <option value="FYERS">FYERS</option>
              </select>
            </label>
            <button type="button" className={button} onClick={() => void persistRouting()} disabled={routingBusy}>
              Save routing
            </button>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            AUTO filters by capability, catalog mapping, auth, cooldown and quota. MANUAL tries only the
            selected provider. PREFER keeps the legacy prefer-then-fallback behaviour.
          </p>
        </div>

        <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/40 p-2">
          <p className="text-xs font-medium text-slate-300">Market session calendar</p>
          {calendarError && <p className="mt-1 text-xs text-amber-300" role="alert">{calendarError}</p>}
          {calendarMessage && <p className="mt-1 text-xs text-slate-400" role="status">{calendarMessage}</p>}
          <div className="mt-1 flex flex-wrap items-end gap-2">
            <label className="text-xs text-slate-400">
              Date
              <input type="date" className={input} value={calendarDate} onChange={(e) => setCalendarDate(e.target.value)} />
            </label>
            <button type="button" className={button} onClick={() => void loadCalendar()} disabled={calendarBusy}>
              Check sessions
            </button>
            <button type="button" className={button} onClick={() => void refreshCalendar()} disabled={calendarBusy}>
              Refresh from provider
            </button>
          </div>
          {calendarSessions && (
            <ul className="mt-2 space-y-1 text-xs text-slate-400">
              {calendarSessions.length === 0 && <li>No stored sessions for this date.</li>}
              {calendarSessions.map((session) => (
                <li key={`${session.exchange}-${session.segment}-${session.sessionDate}`}>
                  {session.exchange} {session.segment}: <span className="text-slate-200">{session.state}</span> · {session.source}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="mt-5 border-t border-slate-800 pt-4">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-200">Historical jobs</h4>
          <button type="button" className={button} onClick={loadJobs} disabled={jobsLoading}>Refresh jobs</button>
        </div>
        {jobsLoading && <p className="mt-1 text-xs text-slate-400" role="status">Loading jobs…</p>}
        {jobsError && <p className="mt-1 text-xs text-amber-300" role="alert">{jobsError}</p>}
        {!jobsLoading && !jobsError && jobs !== null && jobs.length === 0 && (
          <p className="mt-1 text-xs text-slate-400">No historical jobs recorded.</p>
        )}
        {jobs !== null && jobs.length > 0 && (
          <ul className="mt-2 space-y-2">
            {jobs.map((job) => {
              const lastError = sanitizeJobError(job.lastErrorCode, job.lastErrorDetail);
              return (
                <li key={job.runId} className="rounded-lg border border-slate-800 bg-slate-950/40 p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge label={job.status} tone={jobTone(job.status)} />
                    <span className="text-xs text-slate-300">{job.kind}</span>
                    <span className="text-xs text-slate-400">{job.canonicalId} · {job.interval}</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">
                    Requested {new Date(job.requestedFromMs).toISOString()} → {new Date(job.requestedToMs).toISOString()}
                  </p>
                  <p className="mt-1 text-xs text-slate-400">
                    Next retry: {job.nextAttemptAtMs === null ? "—" : new Date(job.nextAttemptAtMs).toISOString()}
                    {job.pauseReason ? ` · Paused: ${job.pauseReason}` : ""}
                  </p>
                  {lastError && <p className="mt-1 text-xs text-amber-300 break-all">Last error: {lastError}</p>}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button" className={button}
                      aria-expanded={expandedJobId === job.runId}
                      onClick={() => setExpandedJobId((prev) => (prev === job.runId ? null : job.runId))}
                    >
                      {expandedJobId === job.runId ? "Hide details" : "Details"}
                    </button>
                  </div>
                  {expandedJobId === job.runId && (
                    <div className="mt-2 rounded-lg border border-slate-800 bg-slate-950/40 p-2 text-xs text-slate-400">
                      <p>Cursor (next from): {job.nextFromMs === null ? "—" : new Date(job.nextFromMs).toISOString()}</p>
                      <p className="mt-1">
                        Attempts: {job.attemptCount} · Provider requests: {job.providerRequests} · Consecutive empty: {job.consecutiveEmpty}
                      </p>
                      <p className="mt-1">
                        Candles inserted: {job.candlesInserted} · Unchanged: {job.candlesUnchanged} · Conflicts: {job.conflicts} · Refreshed: {job.candlesRefreshed}
                      </p>
                      <p className="mt-1">
                        Providers tried: {parseProvidersTried(job.providersTriedJson).join(", ") || "—"}
                      </p>
                      {parseJobUnavailable(job.unavailableJson).length > 0 && (
                        <ul className="mt-1 space-y-1">
                          {parseJobUnavailable(job.unavailableJson).map((entry, i) => (
                            <li key={i} className="text-amber-300 break-all">
                              {entry.provider} · {entry.reasonCode} · {entry.detail}
                            </li>
                          ))}
                        </ul>
                      )}
                      <p className="mt-1">
                        Scheduled for: {job.scheduledForMs === null ? "—" : new Date(job.scheduledForMs).toISOString()}
                        {" · "}Started: {job.startedAt ?? "—"}
                        {" · "}Finished: {job.finishedAt ?? "—"}
                        {" · "}Updated: {job.updatedAt}
                      </p>
                    </div>
                  )}
                  {(canCancelJob(job.status) || canResumeJob(job.status)) && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {canCancelJob(job.status) && <button type="button" className={button} onClick={() => void cancelJob(job.runId)}>Cancel</button>}
                      {canResumeJob(job.status) && <button type="button" className={button} onClick={() => void resumeJob(job.runId)}>Resume</button>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <RetentionFieldsView
        draft={retentionDraft}
        errors={retentionErrors}
        status={statusInfo.text}
        saveDisabled={!statusInfo.canSave}
        onChange={(dataClass, raw) => {
          setRetentionDraft((prev) => ({ ...prev, [dataClass]: raw }));
          if (retentionErrors[dataClass] !== undefined) {
            setRetentionErrors((prev) => {
              const next = { ...prev };
              delete next[dataClass];
              return next;
            });
          }
        }}
        onSave={() => void saveRetentionSettings()}
        onCleanup={() => void cleanup()}
      />
    </section>
  );
}

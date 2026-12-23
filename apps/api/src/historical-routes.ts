import type { Hono } from "hono";
import {
  apiErrorSchema,
  backfillRequestSchema,
  candleAggregationResultSchema,
  candleGapSchema,
  candleRangeNoteSchema,
  candleRangeRequestSchema,
  gapFillRequestSchema,
  gapFillResultSchema,
  historicalCandleSchema,
  historicalRoutingSettingsSchema,
  historicalSchedulerBudgetResetSchema,
  historicalSchedulerSettingsSchema,
  historicalSchedulerStatusSchema,
  historicalSyncConfigSchema,
  historicalSyncJobViewSchema,
  HISTORICAL_ROUTING_SETTINGS_KEY,
  HISTORICAL_SCHEDULER_ENABLED_KEY,
  HISTORICAL_SESSION_SCHEDULER_ENABLED_KEY,
  istDateString,
  marketSessionRefreshResultSchema,
  marketSessionSchema,
  parseHistoricalRoutingSettings,
  parseHistoricalSchedule,
  provisionalPreviewSchema,
  retentionCleanupResultSchema,
  retentionSettingsSchema,
  retentionSettingsViewSchema,
  type BackfillRequest,
  type CandleRangeRequest,
  type HistoricalSyncConfig,
  type ProviderId,
  type RetentionCleanupResult as RetentionCleanupResultContract
} from "@markethub/contracts";
import type { CatalogRepository, HistoricalCandleService, MarketSessionCalendar } from "@markethub/market-core";
import {
  baseRetentionCutoffs,
  parseRateGateState,
  previewBackfill,
  rateGateLimitsFor,
  rollRateGateDay,
  runWithRequestContext,
  emptyRateGateState
} from "@markethub/market-core";
import type {
  AppSettings, CandleRepository, HistoricalSyncJobRepository, HistoricalSyncJobRow,
  SnapshotRepository, McpActivityRepository
} from "@markethub/database";
import { isLocalPeer } from "./lib/net";
import { runInteractiveWrite, writeBusyResponse, type ApiWriteGuard } from "./catalog-write-coordinator";
import { rateGateStateKey } from "./rate-gate-store";

export interface HistoricalRouteDependencies {
  service: HistoricalCandleService;
  candles: CandleRepository;
  snapshots: SnapshotRepository;
  settings: AppSettings;
  activities?: McpActivityRepository;
  /** Durable job records and the backfill operations surface (Phase 3). */
  jobs?: HistoricalSyncJobRepository;
  /** Canonical catalog for backfill preview eligibility. */
  catalog?: CatalogRepository;
  /** P1 market session calendar (official schedule cache + refresh). */
  calendar?: MarketSessionCalendar;
  /** G0-C: injected write coordinator for fail-fast interactive writes. */
  writeGuard?: ApiWriteGuard | undefined;
  now?: () => number;
}

/** Kept as a public alias so existing consumers do not break; the shape is contract-owned. */
export type RetentionCleanupResult = RetentionCleanupResultContract;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Operational retention cleanup. Fails closed: a missing, malformed or
 * schema-invalid setting disables all cleanup and deletes nothing. No default
 * duration is substituted. Bounded and FK-safe via the repository methods.
 */
export function applyRetentionCleanup(
  settings: AppSettings,
  candles: CandleRepository,
  snapshots: SnapshotRepository,
  activities: McpActivityRepository | undefined,
  now: () => number = () => Date.now()
): RetentionCleanupResult {
  const read = settings.getRetention();
  if (!read.valid || !read.settings) {
    return { ran: false, reason: read.error ?? "retention settings unavailable", candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 0 };
  }
  const current = now();
  const candleDays = read.settings.classes.CANDLE?.maxAgeDays;
  const snapshotDays = read.settings.classes.SNAPSHOT?.maxAgeDays;
  const activityDays = read.settings.classes.ACTIVITY?.maxAgeDays;
  return {
    ran: true,
    reason: null,
    // P2: base-aware cleanup when the repository supports it (1m capped at
    // 365 days, 1D retained indefinitely, legacy derived rows untouched).
    candlesDeleted: candleDays !== undefined
      ? typeof candles.cleanupBaseCandles === "function"
        ? candles.cleanupBaseCandles(baseRetentionCutoffs(current, candleDays))
        : candles.cleanupCandles(current - candleDays * DAY_MS)
      : 0,
    snapshotsDeleted: snapshotDays !== undefined ? snapshots.cleanupSnapshots(current - snapshotDays * DAY_MS) : 0,
    activitiesDeleted: activityDays !== undefined && activities ? activities.cleanupActivities(current - activityDays * DAY_MS) : 0
  };
}

function parseRange(c: { req: { query: (key: string) => string | undefined } }): CandleRangeRequest | null {
  const canonicalId = c.req.query("canonicalId");
  const interval = c.req.query("interval");
  const fromRaw = c.req.query("from");
  const toRaw = c.req.query("to");
  if (!canonicalId || !interval || !fromRaw || !toRaw) return null;
  const fromMs = Number(fromRaw), toMs = Number(toRaw);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) return null;
  const parsed = candleRangeRequestSchema.safeParse({ canonicalId, interval, fromMs, toMs });
  return parsed.success ? parsed.data as CandleRangeRequest : null;
}

/** Today's persisted backfill attempts per provider (IST-rolled); corrupt state fails closed. */
function readBackfillAttempts(settings: AppSettings, nowMs: number): Partial<Record<ProviderId, number>> | { error: string } {
  try {
    const date = istDateString(nowMs);
    const read = (provider: ProviderId): number =>
      rollRateGateDay(parseRateGateState(settings.getMeta(rateGateStateKey(provider)), date), date).day.backfillAttempts;
    return { FYERS: read("FYERS"), UPSTOX: read("UPSTOX") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Shared scheduler status composition for the REST route and the MCP tool. */
export function composeHistoricalSchedulerStatus(input: {
  settings: AppSettings;
  jobs: HistoricalSyncJobRepository;
  now: () => number;
}): import("@markethub/contracts").HistoricalSchedulerStatus {
  const enabled = input.settings.getMeta(HISTORICAL_SCHEDULER_ENABLED_KEY) === "true";
  const attempts = readBackfillAttempts(input.settings, input.now());
  const remainingByProvider: Record<string, number> = {};
  if (!("error" in attempts)) {
    for (const [provider, used] of Object.entries(attempts)) {
      const cap = rateGateLimitsFor(provider as ProviderId).maxBackfillDayRequests ?? 0;
      remainingByProvider[provider] = Math.max(0, cap - (used ?? 0));
    }
  }
  return historicalSchedulerStatusSchema.parse({
    enabled,
    sessionSchedulerEnabled: input.settings.getMeta(HISTORICAL_SESSION_SCHEDULER_ENABLED_KEY) === "true",
    routing: parseHistoricalRoutingSettings(input.settings.getMeta(HISTORICAL_ROUTING_SETTINGS_KEY)),
    jobsByStatus: input.jobs.countsByStatus(),
    stateValid: !("error" in attempts),
    backfillCap: { remainingByProvider }
  });
}

/** Cached historical reads, sync config CRUD and validated retention. No market logic here. */
export function registerHistoricalRoutes(app: Hono, deps: HistoricalRouteDependencies): void {
  // Cached candles — read-only, safe for LAN clients.
  app.get("/api/historical/candles", (c) => {
    const request = parseRange(c);
    if (!request) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "canonicalId, interval, from and to are required" }), 400);
    const candles = deps.service.getCached(request).map((candle) => historicalCandleSchema.parse(candle));
    return c.json({ candles });
  });

  // Coverage/status — derived from stored timestamps, never a fabricated claim.
  app.get("/api/historical/coverage", (c) => {
    const request = parseRange(c);
    if (!request) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "canonicalId, interval, from and to are required" }), 400);
    const status = deps.service.getCoverageStatus(request);
    const gaps = status.gaps.map((gap) => candleGapSchema.parse(gap));
    const unavailableNotes = status.unavailableNotes.map((note) => candleRangeNoteSchema.parse(note));
    // P2 coverage metadata (calendar-backed expectation vs stored rows).
    const coverage = deps.service.getLastCoverageReport();
    return c.json({ gaps, basis: gaps[0]?.basis ?? null, confirmed: false, unavailableNotes, coverage });
  });

  // P2 derived-interval read: aggregates base intervals only. Legacy stored
  // 5m+ rows are never consulted or mixed in by this surface.
  app.get("/api/historical/derived", (c) => {
    const request = parseRange(c);
    if (!request) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "canonicalId, interval, from and to are required" }), 400);
    return c.json(candleAggregationResultSchema.parse(deps.service.getDerivedCandles(request)));
  });

  // P2 provisional preview from in-memory live values. Never persisted.
  app.get("/api/historical/preview", (c) => {
    const canonicalId = c.req.query("canonicalId");
    const interval = c.req.query("interval");
    const parsed = candleRangeRequestSchema.safeParse({ canonicalId, interval, fromMs: 0, toMs: 0 });
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "canonicalId and interval are required" }), 400);
    return c.json(provisionalPreviewSchema.parse(deps.service.getProvisionalPreview(parsed.data as CandleRangeRequest)));
  });

  // P2 on-demand gap-fill: fetches only ranges missing from stored rows +
  // authoritative notes + calendar. Each committed chunk is durable before the
  // next provider call (no network I/O inside a SQLite transaction).
  app.post("/api/historical/gap-fill", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Gap fill is local-owner only" }), 403);
    }
    const parsed = gapFillRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid gap-fill request" }), 400);
    const { maxChunks, ...request } = parsed.data;
    try {
      const result = await deps.service.fillGaps(request as CandleRangeRequest, maxChunks !== undefined ? { maxChunks } : {});
      return c.json(gapFillResultSchema.parse(result));
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "CATALOG_WRITE_BUSY") {
        return c.json(apiErrorSchema.parse({ error: "CATALOG_WRITE_BUSY", message: "Catalog refresh owns the database write lock; retry shortly" }), 503);
      }
      throw error;
    }
  });

  // On-demand fetch. Live historical providers are wired under the WP 4B-3
  // allowlist activation (Upstox + FYERS historical); with no eligible
  // provider this honestly reports no data rather than fabricating candles.
  // It never reads or mutates saved sync config.
  app.post("/api/historical/fetch", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "On-demand fetch is local-owner only" }), 403);
    }
    const parsed = candleRangeRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid range request" }), 400);
    // G0-C #21: the write scope spans upsertCandles + addRangeNote only. The
    // provider fetch (broker HTTP) runs BEFORE any scope is held (§5.9).
    // Non-blocking preflight: if the permit is already owned, 503 before any
    // provider call. No write scope is held over HTTP either way.
    const busyPreflight = writeBusyResponse(deps.writeGuard);
    if (busyPreflight) return busyPreflight;
    const rangeRequest = parsed.data as CandleRangeRequest;
    const chunk = await runWithRequestContext("INTERACTIVE", () => deps.service.fetchChunk(rangeRequest));
    const result = await runInteractiveWrite(deps.writeGuard, () => deps.service.persistChunk(rangeRequest, chunk));
    if (result instanceof Response) return result;
    return c.json({
      candles: result.candles.map((candle) => historicalCandleSchema.parse(candle)),
      gaps: result.gaps.map((gap) => candleGapSchema.parse(gap)),
      unavailable: result.unavailable,
      conflicts: result.conflicts,
      providersTried: result.providersTried
    });
  });

  // --- Sync config CRUD (WebUI-owned, local-owner only) ---
  app.get("/api/historical/sync-configs", (c) => {
    return c.json({ configs: deps.candles.listSyncConfigs().map((config) => historicalSyncConfigSchema.parse(config)) });
  });

  app.post("/api/historical/sync-configs", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Configuration is local-owner only" }), 403);
    }
    const parsed = historicalSyncConfigSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid sync config" }), 400);
    const busy = writeBusyResponse(deps.writeGuard); // G0-C #19
    if (busy) return busy;
    const stored = deps.candles.putSyncConfig(parsed.data);
    return c.json({ config: historicalSyncConfigSchema.parse(stored) });
  });

  app.delete("/api/historical/sync-configs/:id", (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Configuration is local-owner only" }), 403);
    }
    const busy = writeBusyResponse(deps.writeGuard); // G0-C #20
    if (busy) return busy;
    deps.candles.deleteSyncConfig(c.req.param("id"));
    return c.json({ ok: true });
  });

  // --- Schedule editor (PUT; scheduleJson validated, null = unscheduled) ---
  app.put("/api/historical/sync-configs/:id", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Configuration is local-owner only" }), 403);
    }
    const parsed = historicalSyncConfigSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.id !== c.req.param("id")) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid sync config" }), 400);
    }
    const schedule = parseHistoricalSchedule(parsed.data.scheduleJson);
    if (!schedule.ok) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: schedule.error }), 400);
    }
    const busy = writeBusyResponse(deps.writeGuard);
    if (busy) return busy;
    const stored = deps.candles.putSyncConfig(parsed.data);
    return c.json({ config: historicalSyncConfigSchema.parse(stored) });
  });

  // --- Historical jobs (Phase 3): backfill preview/start, status, cancel/resume ---
  const now = deps.now ?? (() => Date.now());
  const toJobView = (row: HistoricalSyncJobRow) => historicalSyncJobViewSchema.parse({
    runId: row.runId, configId: row.configId, canonicalId: row.canonicalId,
    interval: row.interval, kind: row.kind, status: row.status,
    requestedFromMs: row.requestedFromMs, requestedToMs: row.requestedToMs,
    nextFromMs: row.nextFromMs, nextAttemptAtMs: row.nextAttemptAtMs,
    pauseReason: row.pauseReason, scheduledForMs: row.scheduledForMs,
    sessionDate: row.sessionDate,
    taskKind: row.taskKind === "EOD" ? "EOD" : null,
    requestedMode: row.requestedMode === "AUTO" || row.requestedMode === "MANUAL" || row.requestedMode === "PREFER"
      ? row.requestedMode : null,
    attemptCount: row.attemptCount, providerRequests: row.providerRequests,
    consecutiveEmpty: row.consecutiveEmpty,
    providersTriedJson: row.providersTriedJson, unavailableJson: row.unavailableJson,
    candlesInserted: row.candlesInserted, candlesUnchanged: row.candlesUnchanged,
    conflicts: row.conflicts, candlesRefreshed: row.candlesRefreshed,
    lastErrorCode: row.lastErrorCode, lastErrorDetail: row.lastErrorDetail,
    createdAt: row.createdAt, startedAt: row.startedAt, finishedAt: row.finishedAt,
    updatedAt: row.updatedAt
  });

  app.get("/api/historical/jobs", (c) => {
    if (!deps.jobs) return c.json(apiErrorSchema.parse({ error: "unavailable", message: "Job records unavailable" }), 503);
    const limit = Number(c.req.query("limit") ?? 50);
    const jobs = deps.jobs.list({ limit: Number.isFinite(limit) ? limit : 50 }).map(toJobView);
    return c.json({ jobs });
  });

  app.get("/api/historical/jobs/:runId", (c) => {
    if (!deps.jobs) return c.json(apiErrorSchema.parse({ error: "unavailable", message: "Job records unavailable" }), 503);
    const row = deps.jobs.get(c.req.param("runId"));
    if (!row) return c.json(apiErrorSchema.parse({ error: "not_found", message: "Job not found" }), 404);
    return c.json({ job: toJobView(row) });
  });

  /** Shared preview computation (read-only: no provider call, no write). */
  const previewFor = async (request: BackfillRequest) => {
    if (!deps.jobs || !deps.catalog) return { error: "unavailable" as const };
    const attempts = readBackfillAttempts(deps.settings, now());
    if ("error" in attempts) return { error: "rate_gate_state_corrupt" as const };
    const mappings = await deps.catalog.listMappingsByCanonicalId(request.canonicalId);
    return {
      preview: previewBackfill({
        request, mappings, nowMs: now(), backfillAttemptsByProvider: attempts,
        limits: { FYERS: rateGateLimitsFor("FYERS"), UPSTOX: rateGateLimitsFor("UPSTOX") }
      })
    };
  };

  app.post("/api/historical/jobs/backfill/preview", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Backfill is local-owner only" }), 403);
    }
    const parsed = backfillRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid backfill request" }), 400);
    const outcome = await previewFor(parsed.data);
    if ("error" in outcome) {
      return c.json(apiErrorSchema.parse({ error: outcome.error, message: "Backfill preview unavailable" }), 503);
    }
    return c.json(outcome.preview);
  });

  app.post("/api/historical/jobs/backfill", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Backfill is local-owner only" }), 403);
    }
    const parsed = backfillRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid backfill request" }), 400);
    const outcome = await previewFor(parsed.data);
    if ("error" in outcome) {
      return c.json(apiErrorSchema.parse({ error: outcome.error, message: "Backfill preview unavailable" }), 503);
    }
    if (!outcome.preview.ok) {
      // No job is created for an invalid/unserviceable/capped request.
      return c.json(outcome.preview, 409);
    }
    const at = new Date(now());
    const snapshot: HistoricalSyncConfig = {
      id: "backfill", canonicalId: parsed.data.canonicalId, interval: parsed.data.interval, enabled: true,
      dateRangeJson: JSON.stringify({ from: new Date(parsed.data.fromMs).toISOString(), to: new Date(parsed.data.toMs).toISOString() }),
      scheduleJson: null,
      providerPolicyJson: parsed.data.provider ? JSON.stringify({ preferredProvider: parsed.data.provider }) : null,
      createdAt: at.toISOString(), updatedAt: at.toISOString()
    };
    const { job } = deps.jobs!.enqueue({
      runId: crypto.randomUUID(), configId: null, canonicalId: parsed.data.canonicalId,
      interval: parsed.data.interval, kind: "BACKFILL",
      requestedFromMs: parsed.data.fromMs, requestedToMs: parsed.data.toMs,
      scheduledForMs: null, configSnapshotJson: JSON.stringify(snapshot), now: at
    });
    return c.json({ job: toJobView(job), preview: outcome.preview }, 202);
  });

  app.post("/api/historical/jobs/:runId/cancel", (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Job control is local-owner only" }), 403);
    }
    if (!deps.jobs) return c.json(apiErrorSchema.parse({ error: "unavailable", message: "Job records unavailable" }), 503);
    if (!deps.jobs.cancel(c.req.param("runId"), new Date(now()))) {
      return c.json(apiErrorSchema.parse({ error: "not_found", message: "Job not found or already finished" }), 404);
    }
    return c.json({ ok: true, job: toJobView(deps.jobs.get(c.req.param("runId"))!) });
  });

  app.post("/api/historical/jobs/:runId/resume", (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Job control is local-owner only" }), 403);
    }
    if (!deps.jobs) return c.json(apiErrorSchema.parse({ error: "unavailable", message: "Job records unavailable" }), 503);
    if (!deps.jobs.resume(c.req.param("runId"), new Date(now()))) {
      return c.json(apiErrorSchema.parse({ error: "not_found", message: "Job not found or not resumable" }), 404);
    }
    return c.json({ ok: true, job: toJobView(deps.jobs.get(c.req.param("runId"))!) });
  });

  // --- Scheduler status and enable switch (WebUI-owned) ---
  app.get("/api/historical/scheduler", (c) => {
    if (!deps.jobs) return c.json(apiErrorSchema.parse({ error: "unavailable", message: "Job records unavailable" }), 503);
    return c.json(composeHistoricalSchedulerStatus({ settings: deps.settings, jobs: deps.jobs, now }));
  });

  app.post("/api/historical/scheduler/reset-budget", (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Scheduler configuration is local-owner only" }), 403);
    }
    const busy = writeBusyResponse(deps.writeGuard);
    if (busy) return busy;
    // Recovery path ONLY for corrupt/unparseable gate state (state
    // deliberately fails closed). A valid provider's counters, windows and
    // spacing history are never cleared by this route.
    const date = istDateString(now());
    const invalid: ProviderId[] = [];
    for (const provider of ["FYERS", "UPSTOX"] as ProviderId[]) {
      try {
        parseRateGateState(deps.settings.getMeta(rateGateStateKey(provider)), date);
      } catch {
        invalid.push(provider);
      }
    }
    if (invalid.length === 0) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "No corrupt gate state to reset" }), 409);
    }
    for (const provider of invalid) {
      deps.settings.setMeta(rateGateStateKey(provider), JSON.stringify(emptyRateGateState(date)));
    }
    return c.json(historicalSchedulerBudgetResetSchema.parse({ reset: true, providers: invalid, istDate: date }));
  });

  app.put("/api/historical/scheduler", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Scheduler configuration is local-owner only" }), 403);
    }
    const parsed = historicalSchedulerSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid scheduler settings" }), 400);
    // P1 cutover gate: the session scheduler changes what EOD completion means,
    // and EOD completion cannot be judged before P2 acceptance. There is no
    // owner cutover mechanism yet, so enabling is refused outright; disabling
    // is always allowed (it returns to the legacy interval policy).
    if (parsed.data.sessionSchedulerEnabled === true) {
      return c.json(apiErrorSchema.parse({
        error: "conflict",
        message: "session scheduler requires Phase 2 acceptance and owner cutover approval"
      }), 409);
    }
    const busy = writeBusyResponse(deps.writeGuard);
    if (busy) return busy;
    deps.settings.setMeta(HISTORICAL_SCHEDULER_ENABLED_KEY, parsed.data.enabled ? "true" : "false");
    if (parsed.data.sessionSchedulerEnabled === false) {
      deps.settings.setMeta(HISTORICAL_SESSION_SCHEDULER_ENABLED_KEY, "false");
    }
    return c.json({
      enabled: parsed.data.enabled,
      ...(parsed.data.sessionSchedulerEnabled !== undefined ? { sessionSchedulerEnabled: parsed.data.sessionSchedulerEnabled } : {})
    });
  });

  // --- Routing mode (P1, WebUI-owned; AUTO default, MANUAL strict) ---
  app.get("/api/historical/routing", (c) => {
    return c.json(parseHistoricalRoutingSettings(deps.settings.getMeta(HISTORICAL_ROUTING_SETTINGS_KEY)));
  });

  app.put("/api/historical/routing", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Routing configuration is local-owner only" }), 403);
    }
    const parsed = historicalRoutingSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(apiErrorSchema.parse({
        error: "invalid_request",
        message: parsed.error.issues[0]?.message ?? "Invalid routing settings"
      }), 400);
    }
    const busy = writeBusyResponse(deps.writeGuard);
    if (busy) return busy;
    deps.settings.setMeta(HISTORICAL_ROUTING_SETTINGS_KEY, JSON.stringify(parsed.data));
    return c.json(parsed.data);
  });

  // --- Market session calendar (P1): query + explicit operator refresh ---
  app.get("/api/market/sessions", (c) => {
    const date = c.req.query("date") ?? istDateString(now());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "date must be YYYY-MM-DD" }), 400);
    }
    if (!deps.calendar) {
      return c.json(apiErrorSchema.parse({ error: "unavailable", message: "Market session calendar unavailable" }), 503);
    }
    return c.json({ date, sessions: deps.calendar.listForDate(date).map((s) => marketSessionSchema.parse(s)) });
  });

  app.post("/api/market/sessions/refresh", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Calendar refresh is local-owner only" }), 403);
    }
    if (!deps.calendar) {
      return c.json(apiErrorSchema.parse({ error: "unavailable", message: "Market session calendar unavailable" }), 503);
    }
    const body = await c.req.json().catch(() => ({})) as { date?: unknown };
    const date = typeof body?.date === "string" ? body.date : istDateString(now());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "date must be YYYY-MM-DD" }), 400);
    }
    const busy = writeBusyResponse(deps.writeGuard);
    if (busy) return busy;
    const result = await deps.calendar.refreshForDate({ sessionDate: date, force: true });
    return c.json(marketSessionRefreshResultSchema.parse(result));
  });

  // --- Retention (validated app_meta, covers both CANDLE and SNAPSHOT classes) ---
  app.get("/api/retention", (c) => {
    const read = deps.settings.getRetention();
    return c.json(retentionSettingsViewSchema.parse({ settings: read.settings, valid: read.valid, error: read.error }));
  });

  app.put("/api/retention", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Retention configuration is local-owner only" }), 403);
    }
    const parsed = retentionSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid retention settings" }), 400);
    const busy = writeBusyResponse(deps.writeGuard); // G0-C #17
    if (busy) return busy;
    deps.settings.setRetention(parsed.data);
    return c.json(retentionSettingsViewSchema.parse({ settings: parsed.data, valid: true, error: null }));
  });

  app.post("/api/retention/cleanup", async (c) => {
    if (!isLocalPeer(c.req.raw, c.env)) {
      return c.json(apiErrorSchema.parse({ error: "forbidden", message: "Retention cleanup is local-owner only" }), 403);
    }
    // G0-C #18: one scope spans all batched DELETE loops; no partial deletion.
    const result = await runInteractiveWrite(deps.writeGuard, () =>
      applyRetentionCleanup(deps.settings, deps.candles, deps.snapshots, deps.activities)
    );
    if (result instanceof Response) return result;
    return c.json(retentionCleanupResultSchema.parse(result));
  });
}

import {
  parseHistoricalSchedule,
  providerPolicySchema,
  istDateString,
  isBaseCandleInterval,
  parseIstDateOnly,
  type CandleInterval,
  type CandleRangeNote,
  type CandleRangeRequest,
  type HistoricalCandle,
  type HistoricalSyncConfig,
  type MarketSegment,
  type ProviderId,
  type ProviderPolicy,
  type RoutingMode
} from "@markethub/contracts";
import {
  CASH_SESSION, EXPIRING_INDEX_DERIVATIVE_SESSION, FNO_SESSION,
  intervalStepMs, lastCompletedCandleStart, planHistoricalChunks, planIncrementalRange, type SessionProfile
} from "./schedule";
import { assessCandleCoverage, type CoverageDay } from "./coverage";
import { runWithRequestContext } from "./request-context";
import type { ChunkFetchOutcome } from "./service";

/**
 * Historical runner (SCHEDULER_AND_BACKFILL_PLAN §5.1/§5.5/§5.9, Phase 2
 * WP 2d + data-layer P1). Per tick: recover stale leases, enqueue at most one
 * coalesced job per due config, then claim and execute due jobs back-to-back
 * within a bounded drain cycle (job count + wall-clock budget), each job
 * executing bounded chunks, checkpointing durably, and finishing or pausing
 * resumably.
 *
 * All seams are structural: market-core never imports the database package.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** Official premarket calendar/catalog refresh time (IST). */
export const PREMARKET_REFRESH_MINUTES = 8 * 60 + 30;
/** EOD work becomes eligible this long after the official session close. */
export const EOD_DUE_DELAY_MINUTES = 15;

export interface RunnerJob {
  runId: string;
  configId: string | null;
  canonicalId: string;
  interval: string;
  kind: "SCHEDULED_INCREMENTAL" | "MANUAL_INCREMENTAL" | "BACKFILL";
  status: string;
  requestedFromMs: number;
  requestedToMs: number;
  nextFromMs: number | null;
  nextAttemptAtMs: number | null;
  pauseReason: string | null;
  cancelRequestedAtMs: number | null;
  scheduledForMs: number | null;
  /** P1 session identity (null for legacy incremental/backfill rows). */
  sessionDate?: string | null;
  taskKind?: string | null;
  requestedMode?: string | null;
  configSnapshotJson: string;
  consecutiveEmpty: number;
  providersTriedJson?: string;
  unavailableJson?: string;
  providerRequests?: number;
  createdAt: string;
  attemptCount: number;
}

export interface RunnerEnqueueInput {
  runId: string;
  configId: string | null;
  canonicalId: string;
  interval: string;
  kind: RunnerJob["kind"];
  requestedFromMs: number;
  requestedToMs: number;
  scheduledForMs?: number | null;
  /** P1 session identity persisted with the job. */
  sessionDate?: string | null;
  taskKind?: string | null;
  requestedMode?: string | null;
  configSnapshotJson: string;
  now: Date;
}

export interface RunnerChunkOutcome {
  inserted: number;
  unchanged: number;
  conflicts: number;
  refreshed: number;
}

/** Session-occurrence identity, shared with the enqueue uniqueness rule. */
export interface SessionJobIdentity {
  canonicalId: string;
  interval: string;
  kind: RunnerJob["kind"];
  sessionDate: string;
  taskKind?: string | null;
}

export interface RunnerJobStore {
  enqueue(input: RunnerEnqueueInput): { job: RunnerJob; created: boolean };
  claimDue(input: { owner: string; now: Date; leaseTtlMs?: number }): RunnerJob | null;
  checkpoint(input: {
    runId: string; owner: string; now: Date; nextFromMs: number; outcome: RunnerChunkOutcome;
    providerRequests?: number; providersTriedJson?: string; unavailableJson?: string; consecutiveEmpty?: number;
    /** Chunk identity for the durable ledger (counters apply once per chunk). */
    chunkFromMs?: number; chunkToMs?: number;
  }): boolean;
  finish(input: {
    runId: string; owner: string; now: Date;
    status: "SUCCEEDED" | "PARTIAL" | "FAILED" | "CANCELLED" | "INTERRUPTED" | "PAUSED";
    pauseReason?: string | null; nextAttemptAtMs?: number | null;
    errorCode?: string | null; errorDetail?: string | null;
    consecutiveEmpty?: number;
    providersTriedJson?: string; unavailableJson?: string; providerRequests?: number;
  }): boolean;
  recoverStale(now: Date): number;
  latestForConfig(configId: string): RunnerJob | null;
  latestFloorFor(configId: string): number | null;
  /**
   * True when a job (any status) already exists for this session occurrence,
   * keyed by the same identity as enqueue uniqueness (canonical, interval,
   * kind, session, task). The runner then skips re-planning work that is
   * already owned. Optional for simple stores.
   */
  hasJobForSession?(occurrence: SessionJobIdentity): boolean;
  /** Extend the lease for the current owner (optional seam for simple stores). */
  heartbeat?(runId: string, owner: string, now: Date): boolean;
  /** Re-read a job (used to observe a durable cancel request mid-flight). */
  get?(runId: string): RunnerJob | null;
}

export interface RunnerConfigSource {
  listSyncConfigs(): HistoricalSyncConfig[];
  /** Current config by id (null = deleted). Optional for simple stores. */
  getSyncConfig?(id: string): HistoricalSyncConfig | null;
}

/** Minimal catalog seam for session-profile and instrument checks. */
export interface RunnerCatalogSource {
  getInstrumentByCanonicalId(canonicalId: string): Promise<{
    exchange?: string;
    segment?: string;
    instrumentCategory?: string;
    derivative?: { expiryDate?: string | null };
  } | null>;
}

/** Normalized calendar decision (implemented by the market session calendar). */
export interface RunnerCalendarDecision {
  state: "OPEN" | "CLOSED" | "UNKNOWN";
  openMinutes: number | null;
  endMinutes: number | null;
  special: boolean;
  source: string;
  /** Official windows when the calendar supplies them (special sessions, breaks). */
  windows?: Array<{ openMinutes: number; endMinutes: number }>;
}

/**
 * Futures rollover event produced by the premarket master pass (front-month
 * contract changed for one underlying). P2 turns it into base-interval
 * backfill work for the NEW contract; the expired contract's rows are kept.
 */
export interface FuturesRolloverEvent {
  underlyingCanonicalId: string;
  previousCanonicalId: string;
  currentCanonicalId: string;
  detectedAtMs: number;
}

/**
 * Calendar seam for the runner. `getSession` is synchronous (durable rows);
 * `refreshForDate` is the premarket/startup refresh and must never throw
 * (failures keep the last verified schedule).
 */
export interface RunnerCalendarSource {
  getSession(input: { exchange: string; segment: MarketSegment; sessionDate: string }): RunnerCalendarDecision;
  refreshForDate?(input: { sessionDate: string; nowMs: number }): Promise<unknown>;
}

export interface RunnerCandleStore {
  getCandles(canonicalId: string, interval: CandleInterval, fromMs: number, toMs: number): Array<{ tsMs: number }>;
  /** Latest stored candle start (indexed ORDER BY ts DESC LIMIT 1). When absent,
   * the runner pages getCandles to the end. */
  getLatestCandleTs?(canonicalId: string, interval: CandleInterval): number | null;
  /** P2 gap-aware coverage: indexed keyset page of stored starts (ascending). */
  getCandleTimestampsPage?(
    canonicalId: string,
    interval: CandleInterval,
    fromMs: number,
    toMs: number,
    afterTsMs: number | null,
    limit?: number
  ): number[];
  upsertCandles(candles: HistoricalCandle[], options?: { refresh?: boolean; finalize?: boolean; baseOnly?: boolean }): {
    conflicts: number; inserted?: number; unchanged?: number; refreshed?: number;
    finalized?: number; rejectedProvisional?: number; rejectedDerived?: number; rejectedInvalid?: number;
  };
  addRangeNote(note: CandleRangeNote): void;
  /**
   * Range notes overlapping a window (authoritative UNAVAILABLE notes suppress
   * coverage expectations). Optional: without this seam no suppression happens
   * (the pre-seam behavior), so simple test doubles stay valid.
   */
  getRangeNotes?(canonicalId: string, interval: CandleInterval, fromMs: number, toMs: number): CandleRangeNote[];
  /** One BEGIN IMMEDIATE at B priority; when absent the runner persists sequentially (test doubles). */
  withWriteTransaction?<T>(fn: () => T): { committed: true; value: T } | { committed: false; reason: "WRITE_BUSY" };
}

export interface RunnerHistoricalService {
  fetchChunk(request: CandleRangeRequest, options?: { signal?: AbortSignal; enforceAvailability?: boolean }): Promise<ChunkFetchOutcome>;
}

export interface HistoricalScheduleRunnerOptions {
  jobs: RunnerJobStore;
  configs: RunnerConfigSource;
  candles: RunnerCandleStore;
  service: RunnerHistoricalService;
  /** Optional catalog for instrument-aware session profiles. */
  catalog?: RunnerCatalogSource;
  now?: () => number;
  ownerId?: string;
  tickIntervalMs?: number;
  leaseTtlMs?: number;
  /** Called once per tick (e.g. flush pending gate counts, prune job history). */
  onTick?: (now: Date) => void;
  /**
   * Scheduled-config enqueue gate (WebUI-owned operational setting). When
   * absent or false, scheduled incremental work is NOT enqueued; manual and
   * backfill jobs still execute. Phase 4 enables it after live approval.
   */
  scheduledEnqueueEnabled?: () => boolean;
  /** Exchange/segment calendar source (P1). Absent keeps the legacy interval policy. */
  calendar?: RunnerCalendarSource;
  /** WebUI-owned cutover switch: when true (and a calendar is configured) scheduled work is session-scoped EOD. */
  sessionSchedulerEnabled?: () => boolean;
  /**
   * P2 futures rollover source (premarket master pass). Each event enqueues a
   * one-time 30-day 1m + 1-year 1D backfill for the NEW front-month contract;
   * the expired contract's rows are untouched. Absent = no rollover work.
   */
  rolloverEvents?: () => FuturesRolloverEvent[];
  /** Requested routing mode persisted at enqueue (WebUI setting); defaults to the config policy or AUTO. */
  requestedRouting?: () => { mode: "AUTO" | "MANUAL" | "PREFER"; provider: ProviderId | null };
  /** Bound on chunks drained per tick for session-scoped jobs (default 100). */
  maxChunksPerTick?: number;
  /** How many missed sessions restart catch-up covers, oldest first (default 5). */
  maxCatchUpSessions?: number;
  /**
   * Bound on jobs claimed and executed back-to-back per tick (default 25).
   * Bounds the successive-job drain together with maxDrainMsPerTick.
   */
  maxJobsPerTick?: number;
  /**
   * Wall-clock budget for the successive-job drain, checked between jobs
   * (default 25 s). A single job's own chunk drain stays bounded by
   * maxChunksPerTick.
   */
  maxDrainMsPerTick?: number;
  /**
   * Calendar refreshes attempted per tick while scanning due sessions for
   * dates with no verified row (default 4). One refresh is one provider round
   * trip, so the scan stays bounded even on a fresh install.
   */
  maxCalendarRefreshesPerTick?: number;
  /**
   * Extra spacing between drained chunks (tests/observability). Production
   * relies on the rate gate's minSpacingMs inside each provider fetch; the
   * default adds no second delay.
   */
  chunkSpacingMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RunnerTickResult {
  action: "idle" | "executed";
  runId?: string;
  outcome?: string;
}

export class HistoricalScheduleRunner {
  private readonly ownerId: string;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private currentRun: Promise<void> | null = null;
  private activeController: AbortController | null = null;
  private stopping = false;
  /** Premarket (08:30 IST) calendar refresh runs at most once per IST date per process. */
  private lastPremarketRefreshDate: string | null = null;
  /**
   * The one startup refresh is tracked separately: running it before 08:30
   * must NOT mark the date as premarket-refreshed, or the real 08:30 refresh
   * would never run that day.
   */
  private startupRefreshDone = false;
  /** Refreshes left in this tick for UNKNOWN dates scanned by dueSessionDates. */
  private calendarRefreshBudgetLeft = 0;

  constructor(private readonly opts: HistoricalScheduleRunnerOptions) {
    this.ownerId = opts.ownerId ?? `scheduler-${process.pid}`;
    this.now = opts.now ?? (() => Date.now());
    this.tickIntervalMs = opts.tickIntervalMs ?? 30_000;
  }

  /** One small app-owned timer, unref'd, never one timer per config. */
  start(): void {
    if (this.timer !== null || this.stopping) return;
    this.timer = setInterval(() => { void this.tick(); }, this.tickIntervalMs);
    (this.timer as { unref?: () => void } | null)?.unref?.();
    // Run once immediately so startup recovery and due work do not wait a tick.
    void this.tick();
  }

  /** Stop the timer, abort the active request, await settlement (shutdown order). */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    this.activeController?.abort();
    if (this.currentRun) await this.currentRun;
  }

  /** Single-flight tick used by the timer and tests. */
  tick(): Promise<void> {
    if (this.currentRun || this.stopping) return this.currentRun ?? Promise.resolve();
    this.currentRun = this.runOnce()
      .then(() => undefined, () => undefined)
      .finally(() => { this.currentRun = null; });
    return this.currentRun;
  }

  async runOnce(nowMs: number = this.now()): Promise<RunnerTickResult> {
    const now = new Date(nowMs);
    try { this.opts.onTick?.(now); } catch { /* best-effort housekeeping must not skip the tick */ }
    this.calendarRefreshBudgetLeft = this.opts.maxCalendarRefreshesPerTick ?? 4;
    this.opts.jobs.recoverStale(now);
    await this.enqueueDue(now);
    // Successive-job drain: one bounded cycle claims and executes due jobs
    // back-to-back instead of one job per 30 s tick (472 single-chunk EOD jobs
    // would otherwise take ~4 hours). Bounded by a job count AND a wall-clock
    // budget checked between jobs, cancellable (`stopping`), and single-flight
    // in the app because it is only entered through tick(). Each job keeps its
    // own lease/heartbeat and its own bounded chunk drain (drainJob).
    const deadlineMs = nowMs + (this.opts.maxDrainMsPerTick ?? 25_000);
    const maxJobs = Math.max(1, this.opts.maxJobsPerTick ?? 25);
    let last: RunnerTickResult = { action: "idle" };
    for (let executedJobs = 0; executedJobs < maxJobs && !this.stopping; executedJobs++) {
      // Time budget is checked between jobs only: the first job always runs
      // so an idle tick never starves, and a running job is never abandoned.
      if (executedJobs > 0 && this.now() >= deadlineMs) break;
      const claimNow = executedJobs === 0 ? now : new Date(this.now());
      const job = this.opts.jobs.claimDue({ owner: this.ownerId, now: claimNow, ...(this.opts.leaseTtlMs !== undefined ? { leaseTtlMs: this.opts.leaseTtlMs } : {}) });
      if (!job) break;
      if (executedJobs > 0) {
        // Pace successive jobs with the same seam as between chunks (after a
        // successful claim, so an idle queue adds no trailing wait). In
        // production the shared rate gate inside every provider fetch already
        // enforces minSpacingMs (1 s Upstox / 1.3 s FYERS) per physical request,
        // so this adds no second delay by default.
        const spacing = this.opts.chunkSpacingMs?.() ?? 0;
        if (spacing > 0) await (this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(spacing);
        if (this.stopping) { this.finish(job, new Date(this.now()), "INTERRUPTED"); break; }
      }
      last = await this.drainJob(job, claimNow);
    }
    return last;
  }

  /**
   * Execute one claimed job: exactly one chunk, then a bounded, paced and
   * cancellable same-job drain for session-scoped work only (legacy jobs keep
   * one chunk per claim).
   */
  private async drainJob(job: RunnerJob, firstNow: Date): Promise<RunnerTickResult> {
    let result = await this.execute(job, firstNow);
    const drainBound = job.sessionDate ? (this.opts.maxChunksPerTick ?? 100) : 1;
    let executed = 1;
    while (result.outcome === "MORE_CHUNKS_DRAIN" && executed < drainBound && !this.stopping) {
      const spacing = this.opts.chunkSpacingMs?.() ?? 0;
      if (spacing > 0) await (this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(spacing);
      if (this.stopping) break;
      result = await this.execute(job, new Date(this.now()));
      executed++;
    }
    if (result.outcome === "MORE_CHUNKS_DRAIN") {
      if (this.stopping) {
        this.finish(job, new Date(this.now()), "INTERRUPTED");
        return { action: "executed", runId: job.runId, outcome: "ABORTED" };
      }
      this.finish(job, new Date(this.now()), "PAUSED", { nextAttemptAtMs: this.now() + this.tickIntervalMs });
      return { action: "executed", runId: job.runId, outcome: "PAUSED_MORE_CHUNKS" };
    }
    return result;
  }

  /** At most one coalesced job per due config (unique scheduled occurrence). */
  private async enqueueDue(now: Date): Promise<void> {
    // Absent callback means OFF: scheduled execution is opt-in by construction.
    if (!this.opts.scheduledEnqueueEnabled?.()) return;
    if (this.opts.calendar && this.opts.sessionSchedulerEnabled?.()) {
      await this.enqueueSessionTasks(now);
      return;
    }
    const nowMs = now.getTime();
    for (const config of this.opts.configs.listSyncConfigs()) {
      if (!config.enabled) continue;
      const parsed = parseHistoricalSchedule(config.scheduleJson);
      if (!parsed.ok || parsed.schedule === null) continue;
      const cadenceMs = parsed.schedule.everyMinutes * 60_000;
      const latest = this.opts.jobs.latestForConfig(config.id);
      const lastMs = latest ? Date.parse(latest.createdAt) : 0;
      // A pending/running job for this config already owns the work: never
      // stack another occurrence behind a paused retry or an active run.
      if (latest && (latest.status === "QUEUED" || latest.status === "RUNNING" || latest.status === "PAUSED")) continue;
      if (latest && nowMs - lastMs < cadenceMs) continue; // coalesced: one per interval
      if ((latest?.nextAttemptAtMs ?? 0) > nowMs) continue; // backoff not elapsed
      const interval = config.interval as CandleInterval;
      // Persist the incremental bounds at enqueue: later executions resume from
      // the job's durable cursor instead of recomputing (and repeating) the
      // first chunk. A sentinel (0/0) keeps the first-run evaluation path.
      const plan = planIncrementalRange({
        latestStoredMs: this.latestStoredMs(config.canonicalId, interval),
        floorMs: this.opts.jobs.latestFloorFor(config.id),
        interval,
        nowMs,
        session: await this.sessionProfileFor(config.canonicalId, interval, nowMs)
      });
      const scheduledForMs = Math.floor(nowMs / cadenceMs) * cadenceMs;
      this.opts.jobs.enqueue({
        runId: crypto.randomUUID(),
        configId: config.id,
        canonicalId: config.canonicalId,
        interval: config.interval,
        kind: "SCHEDULED_INCREMENTAL",
        requestedFromMs: plan.ok ? plan.fromMs : 0,
        requestedToMs: plan.ok ? plan.toMs : 0,
        scheduledForMs,
        configSnapshotJson: JSON.stringify(config),
        now
      });
    }
  }

  private async enqueueSessionTasks(now: Date): Promise<void> {
    const calendar = this.opts.calendar;
    if (!calendar) return;
    const nowMs = now.getTime();
    const today = istDateString(nowMs);
    // Premarket refresh at 08:30 IST (daily) plus one startup refresh even
    // before 08:30. The startup refresh is tracked separately so it never
    // masks the real 08:30 refresh of the same day. A failure is fail-closed:
    // the last verified schedule is used and no retry storm follows.
    const premarketMs = parseIstDateOnly(today) + PREMARKET_REFRESH_MINUTES * 60_000;
    if (calendar.refreshForDate) {
      if (nowMs >= premarketMs && this.lastPremarketRefreshDate !== today) {
        this.lastPremarketRefreshDate = today;
        try {
          await calendar.refreshForDate({ sessionDate: today, nowMs });
        } catch {
          // Fail closed; do not clear the marker (no retry storm within a day).
        }
      } else if (nowMs < premarketMs && !this.startupRefreshDone) {
        this.startupRefreshDone = true;
        try {
          await calendar.refreshForDate({ sessionDate: today, nowMs });
        } catch {
          // Fail closed as above.
        }
      }
    }
    // P2: futures rollover backfills for the NEW front-month contract (the
    // expired contract's rows are preserved). The rollover record is produced
    // by the premarket master pass; absent source = no work.
    this.enqueueRolloverBackfills(now);
    const maxSessions = this.opts.maxCatchUpSessions ?? 5;
    // The due-session scan only depends on (exchange, segment), so it runs at
    // most once per scope per tick instead of once per config.
    const dueDatesByScope = new Map<string, Promise<string[] | null>>();
    for (const config of this.opts.configs.listSyncConfigs()) {
      if (!config.enabled) continue;
      const scope = await this.sessionScopeFor(config.canonicalId);
      const scopeKey = `${scope.exchange}|${scope.segment}`;
      let dueDates = dueDatesByScope.get(scopeKey);
      if (!dueDates) {
        dueDates = this.dueSessionDates({ scope, today, maxSessions, nowMs });
        dueDatesByScope.set(scopeKey, dueDates);
      }
      const due = await dueDates;
      if (due === null) continue; // nothing verified for any scanned date: fail closed, enqueue nothing
      const interval = config.interval as CandleInterval;
      // P2 base-interval retirement: the session scheduler stores native 1m/1D
      // only. Legacy derived-interval configs keep their old interval path
      // (session scheduler OFF) until cutover; no new derived writes here.
      if (!isBaseCandleInterval(interval)) continue;
      const routing = this.requestedRoutingFor(config);
      // Oldest first, bounded: older sessions become explicit backfill work.
      for (const sessionDate of [...due].reverse()) {
        // An existing job for this exact session occurrence (any status)
        // already owns the work: enqueue is idempotent on that identity, so
        // re-planning it is pure waste. A FAILED terminal job is not retried
        // through itself; only an explicit resume or backfill re-runs it.
        if (this.opts.jobs.hasJobForSession?.({
          canonicalId: config.canonicalId,
          interval: config.interval,
          kind: "SCHEDULED_INCREMENTAL",
          sessionDate,
          taskKind: "EOD"
        })) continue;
        const decision = calendar.getSession({ ...scope, sessionDate });
        if (decision.state !== "OPEN" || decision.openMinutes === null || decision.endMinutes === null) continue;
        const dayStart = parseIstDateOnly(sessionDate);
        if (!Number.isFinite(dayStart)) continue;
        const intraday = intervalStepMs(interval) !== null;
        const sessionFromMs = intraday ? dayStart + decision.openMinutes * 60_000 : dayStart;
        const sessionToMs = intraday ? dayStart + decision.endMinutes * 60_000 - 1 : dayStart + 24 * 60 * 60_000 - 1;
        const dueMs = dayStart + (decision.endMinutes + EOD_DUE_DELAY_MINUTES) * 60_000;
        if (dueMs > nowMs) continue; // EOD not due yet
        // P2 gap-aware coverage: expected starts come from the verified session
        // windows, stored rows are streamed in keyset pages. A session is
        // complete only when NO gaps remain (the P1 latest-candle shortcut
        // treated a single late candle as full coverage).
        const coverage = this.assessSessionCoverage({
          canonicalId: config.canonicalId,
          interval,
          sessionDate,
          dayStart,
          decision,
          fromMs: sessionFromMs,
          toMs: sessionToMs
        });
        if (coverage.complete) continue;
        // Incomplete without missing runs (unverifiable window, truncated
        // assessment): there is no range to fetch.
        if (coverage.missing.length === 0) continue;
        // One coalesced span per session occurrence. The durable enqueue
        // identity is (canonical, interval, kind, session, task), so disjoint
        // missing runs cannot be separate jobs; enqueueing only the first run
        // would strand the later gaps forever (the occurrence then owns a job
        // and is never re-planned). Re-fetching present bars between gaps is
        // idempotent (first write wins), so correctness is unaffected.
        // mergeMissingRanges is used by the service for multi-day gap-fill
        // planning, where ranges are not bound to one occurrence.
        const firstMissing = coverage.missing[0]!;
        const lastMissing = coverage.missing[coverage.missing.length - 1]!;
        const step = intervalStepMs(interval);
        const fromMs = firstMissing.fromMs;
        const toMs = Math.min(
          sessionToMs,
          step !== null ? lastMissing.toMs + step - 1 : lastMissing.toMs
        );
        if (fromMs > toMs) continue;
        this.opts.jobs.enqueue({
          runId: crypto.randomUUID(),
          configId: config.id,
          canonicalId: config.canonicalId,
          interval: config.interval,
          kind: "SCHEDULED_INCREMENTAL",
          requestedFromMs: fromMs,
          requestedToMs: toMs,
          scheduledForMs: dueMs,
          sessionDate,
          taskKind: "EOD",
          requestedMode: routing.mode,
          configSnapshotJson: JSON.stringify(config),
          now
        });
      }
    }
  }

  /**
   * One-time base-interval backfill for a rolled future. Bounded (events and
   * intervals per tick), idempotent per (contract, interval, IST day) through
   * the existing job occurrence identity, and never touching the expired
   * contract's history.
   */
  private enqueueRolloverBackfills(now: Date): void {
    const events = this.opts.rolloverEvents?.() ?? [];
    if (events.length === 0) return;
    const nowMs = now.getTime();
    const dayStart = parseIstDateOnly(istDateString(nowMs));
    if (!Number.isFinite(dayStart)) return;
    const plan: Array<{ interval: "1m" | "1D"; days: number }> = [
      { interval: "1m", days: 30 },
      { interval: "1D", days: 365 }
    ];
    for (const event of events.slice(0, 12)) {
      if (!event.currentCanonicalId || event.currentCanonicalId === event.previousCanonicalId) continue;
      for (const { interval, days } of plan) {
        const fromMs = nowMs - days * DAY_MS;
        const config: HistoricalSyncConfig = {
          id: `rollover:${event.currentCanonicalId}:${interval}`,
          canonicalId: event.currentCanonicalId,
          interval,
          enabled: true,
          dateRangeJson: JSON.stringify({ from: new Date(fromMs).toISOString(), to: new Date(nowMs).toISOString() }),
          scheduleJson: null,
          providerPolicyJson: JSON.stringify({ mode: "AUTO" }),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString()
        };
        this.opts.jobs.enqueue({
          runId: crypto.randomUUID(),
          configId: config.id,
          canonicalId: config.canonicalId,
          interval,
          kind: "BACKFILL",
          requestedFromMs: fromMs,
          requestedToMs: nowMs,
          scheduledForMs: dayStart,
          taskKind: "ROLLOVER_BACKFILL",
          requestedMode: "AUTO",
          configSnapshotJson: JSON.stringify(config),
          now
        });
      }
    }
  }

  /**
   * Calendar-backed session coverage: expected starts come from the verified
   * official windows, stored rows from bounded keyset pages. The session is
   * complete only when no gaps remain.
   */
  private assessSessionCoverage(input: {
    canonicalId: string;
    interval: CandleInterval;
    sessionDate: string;
    dayStart: number;
    decision: RunnerCalendarDecision;
    fromMs: number;
    toMs: number;
  }): { complete: boolean; missing: Array<{ fromMs: number; toMs: number }> } {
    const windows = input.decision.windows && input.decision.windows.length > 0
      ? input.decision.windows
      : input.decision.openMinutes !== null && input.decision.endMinutes !== null
        ? [{ openMinutes: input.decision.openMinutes, endMinutes: input.decision.endMinutes }]
        : [];
    const day: CoverageDay = { dayStartMs: input.dayStart, state: "OPEN", windows };
    // Authoritative range notes for this session window: a permanently
    // unavailable range must not be re-enqueued forever. Absent seam = no
    // suppression, exactly the pre-seam behavior.
    const notes = this.opts.candles.getRangeNotes?.(input.canonicalId, input.interval, input.fromMs, input.toMs) ?? [];
    const report = assessCandleCoverage({
      canonicalId: input.canonicalId,
      interval: input.interval,
      fromMs: input.fromMs,
      toMs: input.toMs,
      days: [day],
      notes,
      readStoredPage: (after, limit) =>
        this.readStoredTimestampsPage(input.canonicalId, input.interval, input.fromMs, input.toMs, after, limit)
    });
    return { complete: report.complete, missing: report.missing };
  }

  /** Indexed keyset page when the store supports it; bounded range read otherwise. */
  private readStoredTimestampsPage(
    canonicalId: string,
    interval: CandleInterval,
    fromMs: number,
    toMs: number,
    afterTsMs: number | null,
    limit: number
  ): number[] {
    if (this.opts.candles.getCandleTimestampsPage) {
      return this.opts.candles.getCandleTimestampsPage(canonicalId, interval, fromMs, toMs, afterTsMs, limit);
    }
    const from = afterTsMs === null ? fromMs : Math.max(fromMs, afterTsMs + 1);
    return this.opts.candles.getCandles(canonicalId, interval, from, toMs).map((c) => c.tsMs).slice(0, limit);
  }

  /**
   * Most recent due trading sessions (newest first), bounded. Weekends and
   * holidays are skipped by asking the calendar, never by a hardcoded list.
   *
   * A date without a verified row is refreshed within a per-tick budget and
   * then skipped: an unknown older date never discards independently
   * verified OPEN dates (a fresh install has no calendar rows at all, but
   * today can still be verified). Returns null only when the calendar could
   * not answer for ANY scanned date (fail closed).
   */
  private async dueSessionDates(input: {
    scope: { exchange: string; segment: MarketSegment };
    today: string;
    maxSessions: number;
    nowMs: number;
  }): Promise<string[] | null> {
    const calendar = this.opts.calendar;
    if (!calendar) return null;
    const dates: string[] = [];
    let cursor = parseIstDateOnly(input.today);
    if (!Number.isFinite(cursor)) return null;
    let verified = false;
    // Scan at most 21 days back: enough for long holiday stretches without unbounded work.
    for (let i = 0; i < 21 && dates.length < input.maxSessions; i++, cursor -= 24 * 60 * 60_000) {
      const sessionDate = istDateString(cursor);
      let decision = calendar.getSession({ ...input.scope, sessionDate });
      if (decision.state === "UNKNOWN" && calendar.refreshForDate && this.calendarRefreshBudgetLeft > 0) {
        this.calendarRefreshBudgetLeft--;
        try {
          await calendar.refreshForDate({ sessionDate, nowMs: input.nowMs });
        } catch {
          // Fail closed for this date only: keep the last verified schedule.
        }
        decision = calendar.getSession({ ...input.scope, sessionDate });
      }
      if (decision.state === "OPEN") {
        verified = true;
        dates.push(sessionDate);
      } else if (decision.state === "CLOSED") {
        verified = true;
      }
      // UNKNOWN (still unverified after the bounded refresh) is skipped; keep
      // scanning older dates for independently verified sessions.
    }
    return verified ? dates : null;
  }

  /** Exchange/segment scope from the canonical ID and catalog instrument. */
  private async sessionScopeFor(canonicalId: string): Promise<{ exchange: string; segment: MarketSegment }> {
    const exchange = canonicalId.split("|")[1] ?? "NSE";
    let segment: MarketSegment = "CASH";
    if (this.opts.catalog) {
      try {
        const instrument = await this.opts.catalog.getInstrumentByCanonicalId(canonicalId);
        if (instrument && (instrument.segment === "FO" || instrument.derivative)) segment = "FO";
      } catch {
        segment = "CASH";
      }
    }
    return { exchange, segment };
  }

  /** Parsed per-config provider policy; malformed JSON means no policy. */
  private configPolicy(config: HistoricalSyncConfig): ProviderPolicy {
    if (!config.providerPolicyJson) return {};
    try {
      const parsed = providerPolicySchema.safeParse(JSON.parse(config.providerPolicyJson));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  /**
   * Routing used at enqueue time (persisted with session jobs). The per-config
   * policy wins over the global WebUI routing setting, field by field; the
   * global setting is only the default for what the config does not specify.
   * A policy that names a preferred provider without a mode keeps the legacy
   * PREFER semantics documented on providerPolicySchema, so the global mode
   * applies only when the config specifies no routing at all. AUTO is the
   * final default.
   */
  private requestedRoutingFor(config: HistoricalSyncConfig): { mode: RoutingMode; provider: ProviderId | null } {
    const policy = this.configPolicy(config);
    const global = this.opts.requestedRouting?.();
    const policyMode = policy.mode ?? (policy.preferredProvider ? "PREFER" : undefined);
    return {
      mode: policyMode ?? global?.mode ?? "AUTO",
      provider: policy.preferredProvider ?? global?.provider ?? null
    };
  }

  /**
   * Routing for one job execution. The mode persisted at enqueue is the
   * authority (a later WebUI change never rewrites in-flight work); legacy
   * rows without a persisted mode resolve from the config policy/global
   * setting. Provider semantics follow the mode:
   * - AUTO: never pin a provider; the service fails over across eligible ones.
   * - MANUAL: strict; only the resolved provider is tried (no fallback), and a
   *   missing provider fails closed inside the service.
   * - PREFER: the resolved provider first, then the remaining providers
   *   (legacy merge-all order).
   */
  private jobRouting(job: RunnerJob, config: HistoricalSyncConfig): { mode: RoutingMode; provider?: ProviderId } {
    const requested = this.requestedRoutingFor(config);
    const persisted = job.requestedMode;
    const mode: RoutingMode = persisted === "AUTO" || persisted === "MANUAL" || persisted === "PREFER"
      ? persisted
      : requested.mode;
    if (mode === "AUTO") return { mode };
    return { mode, ...(requested.provider ? { provider: requested.provider } : {}) };
  }

  private async execute(job: RunnerJob, now: Date): Promise<RunnerTickResult> {
    const controller = new AbortController();
    this.activeController = controller;
    const nowMs = now.getTime();
    const interval = job.interval as CandleInterval;
    try {
      // Observe a durable cancel request between drained chunks (the job row
      // is the authority; the claimed copy can be stale).
      const durable = this.opts.jobs.get?.(job.runId);
      if (durable && durable.cancelRequestedAtMs !== null) job.cancelRequestedAtMs = durable.cancelRequestedAtMs;
      if (job.cancelRequestedAtMs !== null) {
        this.finish(job, now, "CANCELLED");
        return { action: "executed", runId: job.runId, outcome: "CANCELLED" };
      }
      // P1 session gate: a session-scoped job never fetches outside a verified
      // official session (special sessions come from the calendar windows).
      if (job.sessionDate && this.opts.calendar) {
        const scope = await this.sessionScopeFor(job.canonicalId);
        const decision = this.opts.calendar.getSession({ ...scope, sessionDate: job.sessionDate });
        if (decision.state === "UNKNOWN") {
          this.finish(job, now, "PAUSED", { pauseReason: "CALENDAR_UNKNOWN", nextAttemptAtMs: nowMs + 60 * 60_000 });
          return { action: "executed", runId: job.runId, outcome: "CALENDAR_UNKNOWN" };
        }
        if (decision.state !== "OPEN") {
          this.finish(job, now, "PAUSED", { pauseReason: "SESSION_CLOSED" });
          return { action: "executed", runId: job.runId, outcome: "SESSION_CLOSED" };
        }
      }
      let config: HistoricalSyncConfig;
      try {
        config = JSON.parse(job.configSnapshotJson) as HistoricalSyncConfig;
      } catch {
        this.finish(job, now, "FAILED", { errorCode: "CONFIG_SNAPSHOT_INVALID" });
        return { action: "executed", runId: job.runId, outcome: "CONFIG_ERROR" };
      }
      // Config disabled/deleted while queued or running: finish the chunk policy.
      if (job.configId !== null) {
        const current = this.opts.configs.getSyncConfig?.(job.configId);
        if (current === null) {
          this.finish(job, now, "CANCELLED", { errorCode: "CONFIG_DELETED" });
          return { action: "executed", runId: job.runId, outcome: "CONFIG_DELETED" };
        }
        if (current && !current.enabled) {
          this.finish(job, now, "PAUSED", { pauseReason: "CONFIG_DISABLED" });
          return { action: "executed", runId: job.runId, outcome: "CONFIG_DISABLED" };
        }
      }

      let fromMs: number;
      let toMs: number;
      const session = await this.sessionProfileFor(job.canonicalId, interval, nowMs, job.sessionDate ?? null);
      if (job.kind === "SCHEDULED_INCREMENTAL") {
        if (job.requestedToMs > job.requestedFromMs) {
          // Durable bounds persisted at enqueue: always resume by cursor.
          fromMs = job.nextFromMs ?? job.requestedFromMs;
          toMs = job.requestedToMs;
        } else {
          // Sentinel bounds (no plan possible at enqueue). If a previous
          // sentinel attempt already advanced the cursor, resume from it
          // instead of re-fetching the same first chunk.
          if (job.nextFromMs !== null && job.nextFromMs > 0) {
            fromMs = job.nextFromMs;
            toMs = lastCompletedCandleStart(nowMs, interval, session);
            if (fromMs > toMs) {
              this.finish(job, now, "SUCCEEDED");
              return { action: "executed", runId: job.runId, outcome: "EMPTY_COMPLETED_RANGE" };
            }
          } else {
            const plan = planIncrementalRange({
              latestStoredMs: this.latestStoredMs(job.canonicalId, interval),
              floorMs: job.configId ? this.opts.jobs.latestFloorFor(job.configId) : null,
              interval,
              nowMs,
              session
            });
            if (!plan.ok) {
              if (plan.reason === "INITIAL_BACKFILL_REQUIRED") {
                this.finish(job, now, "PAUSED", { pauseReason: "INITIAL_BACKFILL_REQUIRED" });
                return { action: "executed", runId: job.runId, outcome: "INITIAL_BACKFILL_REQUIRED" };
              }
              this.finish(job, now, "SUCCEEDED");
              return { action: "executed", runId: job.runId, outcome: "EMPTY_COMPLETED_RANGE" };
            }
            fromMs = plan.fromMs;
            toMs = plan.toMs;
          }
        }
      } else {
        fromMs = job.nextFromMs ?? job.requestedFromMs;
        toMs = job.requestedToMs;
      }

      const chunks = planHistoricalChunks(fromMs, toMs, interval);
      if (chunks.length === 0) {
        this.finish(job, now, "SUCCEEDED");
        return { action: "executed", runId: job.runId, outcome: "EMPTY_RANGE" };
      }
      const chunk = chunks[0]!;
      const routing = this.jobRouting(job, config);
      const request: CandleRangeRequest = {
        canonicalId: job.canonicalId, interval,
        fromMs: chunk.fromMs, toMs: chunk.toMs,
        sessionEndMinutes: session.endMinutes,
        routingMode: routing.mode,
        ...(routing.provider ? { provider: routing.provider } : {})
      };
      this.opts.jobs.heartbeat?.(job.runId, this.ownerId, now);
      const chunkOutcome = await runWithRequestContext(
        job.kind === "BACKFILL" ? "BACKFILL" : "SCHEDULED",
        () => this.opts.service.fetchChunk(request, { signal: controller.signal, enforceAvailability: true })
      );
      // Extend the lease from the actual completion time, not the tick start,
      // and use that time for everything committed after the fetch.
      const commitNow = new Date(this.now());
      const commitMs = commitNow.getTime();
      this.opts.jobs.heartbeat?.(job.runId, this.ownerId, commitNow);

      // A durable cancel request can land mid-flight: re-read it and never
      // checkpoint/succeed after the owner asked to cancel.
      const fresh = this.opts.jobs.get?.(job.runId) ?? job;
      if (controller.signal.aborted || fresh.cancelRequestedAtMs !== null) {
        // Cancelled or shutting down mid-flight: no checkpoint; the confirmed
        // cursor is unchanged and the job is resumable/cancelled explicitly.
        this.finish(job, commitNow, fresh.cancelRequestedAtMs !== null ? "CANCELLED" : "INTERRUPTED");
        return { action: "executed", runId: job.runId, outcome: "ABORTED" };
      }

      // Aggregate provider outcomes (owner decision Q1): advance only when the
      // chunk is conclusively resolved. Any persisted rows count; a zero-counter
      // checkpoint needs at least one provider (tried or note-covered) and all
      // of them authoritative (NO_DATA / PERMANENT), with none unresolved.
      const outcomes = chunkOutcome.providerOutcomes;
      const persistedAny = outcomes.some((o) => o.outcome === "PERSISTED");
      const hasAuth = chunkOutcome.authRequired || outcomes.some((o) => o.outcome === "AUTH");
      const authoritative = outcomes.length > 0 &&
        outcomes.every((o) => o.outcome === "NO_DATA" || o.outcome === "PERMANENT");
      const canAdvance = persistedAny || authoritative;
      // No eligible provider at all (no mapping): never treat as an empty
      // window or consume the empty-park budget.
      if (outcomes.length === 0) {        this.finish(job, commitNow, "PAUSED", {
          pauseReason: "PROVIDER_UNAVAILABLE", nextAttemptAtMs: commitMs + 60_000,
          providersTriedJson: JSON.stringify(chunkOutcome.providersTried),
          unavailableJson: JSON.stringify(chunkOutcome.unavailable),
          providerRequests: chunkOutcome.providersTried.length
        });
        return { action: "executed", runId: job.runId, outcome: "PROVIDER_UNAVAILABLE" };
      }
      if (!canAdvance && outcomes.some((o) => o.outcome === "DEFERRED") &&
          !hasAuth && !outcomes.some((o) => o.outcome === "TRANSIENT")) {
        // A deferral is a quota pause, not an empty window: no cursor move,
        // no empty-park increment (AUTH/TRANSIENT take precedence above).
        this.finish(job, commitNow, "PAUSED", {
          pauseReason: "RATE_LIMITED", nextAttemptAtMs: commitMs + 60_000,
          providersTriedJson: JSON.stringify(chunkOutcome.providersTried),
          unavailableJson: JSON.stringify(chunkOutcome.unavailable),
          providerRequests: chunkOutcome.providersTried.length
        });
        return { action: "executed", runId: job.runId, outcome: "RATE_LIMITED" };
      }
      const nextFrom = chunk.toMs + 1;

      // One atomic transaction: candle writes, notes, ledger-guarded counters
      // and the cursor checkpoint commit together (or roll back together).
      const applyChunk = (): void => {
        // P2 finalization: final REST rows may replace provisional same-provider
        // rows; session jobs additionally refuse any derived-interval write.
        const up = this.opts.candles.upsertCandles(chunkOutcome.candles, {
          finalize: true,
          ...(job.sessionDate ? { baseOnly: true } : {})
        });
        for (const note of chunkOutcome.notes) this.opts.candles.addRangeNote(note);
        if (!canAdvance) return; // candles are kept; the cursor must not move
        const ok = this.opts.jobs.checkpoint({
          runId: job.runId, owner: this.ownerId, now: commitNow,
          nextFromMs: nextFrom,
          outcome: {
            inserted: up.inserted ?? 0, unchanged: up.unchanged ?? 0,
            conflicts: up.conflicts + chunkOutcome.collapsedConflicts, refreshed: up.refreshed ?? 0
          },
          chunkFromMs: chunk.fromMs, chunkToMs: chunk.toMs,
          providerRequests: chunkOutcome.providersTried.length,
          providersTriedJson: JSON.stringify(chunkOutcome.providersTried),
          unavailableJson: JSON.stringify(chunkOutcome.unavailable),
          consecutiveEmpty: 0
        });
        if (!ok) throw Object.assign(new Error("CHECKPOINT_REJECTED"), { code: "CHECKPOINT_REJECTED" });
      };
      const tx = this.opts.candles.withWriteTransaction
        ? this.opts.candles.withWriteTransaction(applyChunk)
        : { committed: true as const, value: applyChunk() };
      if (!tx.committed) {
        this.finish(job, commitNow, "PAUSED", { pauseReason: "WRITE_COORDINATOR_BUSY", nextAttemptAtMs: commitMs + 2_000 });
        return { action: "executed", runId: job.runId, outcome: "WRITE_COORDINATOR_BUSY" };
      }

      if (!canAdvance) {
        const hasTransient = outcomes.some((o) => o.outcome === "TRANSIENT");
        const schedule = parseHistoricalSchedule(config.scheduleJson);
        const baseMs = schedule.ok && schedule.schedule ? schedule.schedule.everyMinutes * 60_000 : 60_000;
        // A non-checkpointing chunk still persists its diagnostics (G4).
        const diagnostics = {
          providersTriedJson: JSON.stringify(chunkOutcome.providersTried),
          unavailableJson: JSON.stringify(chunkOutcome.unavailable),
          providerRequests: chunkOutcome.providersTried.length
        };
        if (hasAuth) {
          this.finish(job, commitNow, "PAUSED", { ...diagnostics, pauseReason: "AUTH_REQUIRED", errorCode: "AUTH_REQUIRED" });
          return { action: "executed", runId: job.runId, outcome: "AUTH_REQUIRED" };
        }
        if (hasTransient) {
          // A transient outage is NOT an empty window: retry with backoff and
          // never consume the empty-park budget.
          const backoff = Math.min(60_000 * 2 ** Math.min(job.attemptCount, 10), DAY_MS);
          this.finish(job, commitNow, "PAUSED", { ...diagnostics, pauseReason: "PROVIDER_UNAVAILABLE", nextAttemptAtMs: commitMs + backoff });
          return { action: "executed", runId: job.runId, outcome: "PROVIDER_UNAVAILABLE" };
        }
        // Only genuine EMPTY outcomes reach here and increment (mixed
        // NO_DATA+EMPTY still counts once).
        const consecutive = job.consecutiveEmpty + 1;
        const capped = consecutive >= 5;
        this.finish(job, commitNow, "PAUSED", {
          ...diagnostics,
          pauseReason: "PROVIDER_EMPTY",
          consecutiveEmpty: consecutive,
          ...(capped ? {} : { nextAttemptAtMs: commitMs + Math.min(baseMs * 2 ** (consecutive - 1), DAY_MS) })
        });
        return { action: "executed", runId: job.runId, outcome: "PROVIDER_EMPTY" };
      }

      if (nextFrom > toMs) {
        this.finish(job, commitNow, "SUCCEEDED");
        return { action: "executed", runId: job.runId, outcome: "SUCCEEDED" };
      }
      if (job.sessionDate) {
        // Session-scoped chunk: keep the lease and let the tick drain the next
        // chunk sequentially (bounded, paced, cancellable in runOnce).
        job.nextFromMs = nextFrom;
        return { action: "executed", runId: job.runId, outcome: "MORE_CHUNKS_DRAIN" };
      }
      this.finish(job, commitNow, "PAUSED", { nextAttemptAtMs: commitMs + this.tickIntervalMs });
      return { action: "executed", runId: job.runId, outcome: "PAUSED_MORE_CHUNKS" };
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const name = (error as Error | null)?.name;
      const message = error instanceof Error ? error.message : String(error);
      if (name === "AbortError" || controller.signal.aborted) {
        this.finish(job, now, job.cancelRequestedAtMs !== null ? "CANCELLED" : "INTERRUPTED");
        return { action: "executed", runId: job.runId, outcome: "ABORTED" };
      }
      if (code === "RATE_GATE_DEFERRED") {
        this.finish(job, now, "PAUSED", { pauseReason: "RATE_LIMITED", nextAttemptAtMs: nowMs + 60_000 });
        return { action: "executed", runId: job.runId, outcome: "RATE_LIMITED" };
      }
      if (code === "CATALOG_WRITE_BUSY" || message.includes("CATALOG_WRITE_BUSY")) {
        this.finish(job, now, "PAUSED", { pauseReason: "WRITE_COORDINATOR_BUSY", nextAttemptAtMs: nowMs + 2_000 });
        return { action: "executed", runId: job.runId, outcome: "WRITE_COORDINATOR_BUSY" };
      }
      if (code === "CHECKPOINT_REJECTED") {
        // The atomic chunk rolled back; retry from the unchanged cursor.
        this.finish(job, now, "PAUSED", { pauseReason: "WRITE_COORDINATOR_BUSY", nextAttemptAtMs: nowMs + 2_000 });
        return { action: "executed", runId: job.runId, outcome: "CHECKPOINT_REJECTED" };
      }
      if (message.includes("AUTH_REQUIRED") || message.includes("TOKEN_EXPIRED")) {
        this.finish(job, now, "PAUSED", { pauseReason: "AUTH_REQUIRED", errorCode: "AUTH_REQUIRED", errorDetail: message.slice(0, 300) });
        return { action: "executed", runId: job.runId, outcome: "AUTH_REQUIRED" };
      }
      // Transient/unknown: keep the cursor and retry with capped exponential backoff.
      const backoffMs = Math.min(2 ** Math.min(job.attemptCount, 16) * 1000, DAY_MS);
      this.finish(job, now, "PAUSED", {
        pauseReason: "PROVIDER_UNAVAILABLE", nextAttemptAtMs: nowMs + backoffMs,
        errorCode: "PROVIDER_ERROR", errorDetail: message.slice(0, 300)
      });
      return { action: "executed", runId: job.runId, outcome: "PROVIDER_UNAVAILABLE" };
    } finally {
      this.activeController = null;
    }
  }

  private finish(
    job: RunnerJob,
    now: Date,
    status: "SUCCEEDED" | "PARTIAL" | "FAILED" | "CANCELLED" | "INTERRUPTED" | "PAUSED",
    extra: { pauseReason?: string | null; nextAttemptAtMs?: number | null; errorCode?: string | null; errorDetail?: string | null; consecutiveEmpty?: number; providersTriedJson?: string; unavailableJson?: string; providerRequests?: number } = {}
  ): boolean {
    return this.opts.jobs.finish({ runId: job.runId, owner: this.ownerId, now, status, ...extra });
  }

  /**
   * Session profile for completed-candle boundaries. When a session calendar
   * is configured and has a verified OPEN decision for the date, its official
   * windows win (special sessions included). Otherwise the legacy heuristics
   * apply: cash instruments 09:15-15:30; NSE equity derivatives 09:15-15:45
   * since 2026-12-07, except expiring index derivatives which still close at
   * 15:30. Unknown instruments default to cash.
   */
  private async sessionProfileFor(
    canonicalId: string,
    interval: CandleInterval,
    nowMs: number,
    sessionDate: string | null = null
  ): Promise<SessionProfile> {
    if (intervalStepMs(interval) === null) return CASH_SESSION; // period classes unaffected
    let instrument: { segment?: string; instrumentCategory?: string; derivative?: { expiryDate?: string | null } } | null = null;
    if (this.opts.catalog) {
      try {
        instrument = await this.opts.catalog.getInstrumentByCanonicalId(canonicalId);
      } catch {
        instrument = null;
      }
    }
    const isDerivative = Boolean(instrument?.derivative) || instrument?.segment === "FO";
    if (this.opts.calendar) {
      const decision = this.opts.calendar.getSession({
        exchange: canonicalId.split("|")[1] ?? "NSE",
        segment: isDerivative ? "FO" : "CASH",
        sessionDate: sessionDate ?? istDateString(nowMs)
      });
      if (decision.state === "OPEN" && decision.openMinutes !== null && decision.endMinutes !== null) {
        return { openMinutes: decision.openMinutes, endMinutes: decision.endMinutes };
      }
    }
    if (!instrument) return CASH_SESSION;
    if (!isDerivative) return CASH_SESSION;
    // Only EXPIRING INDEX derivatives keep the 15:30 close; other derivatives
    // (incl. stock derivatives) follow the 15:45 F&O session.
    const isIndexDerivative = instrument.instrumentCategory?.startsWith("INDEX") ?? false;
    // The expiring-session exception belongs to the SESSION being fetched
    // (next-day catch-up must still use the expiry day's 15:30 close), not to
    // the wall-clock date of the tick.
    const expiringSession = instrument.derivative?.expiryDate === (sessionDate ?? istDateString(nowMs));
    return expiringSession && isIndexDerivative ? EXPIRING_INDEX_DERIVATIVE_SESSION : FNO_SESSION;
  }

  private latestStoredMs(canonicalId: string, interval: CandleInterval): number | null {
    const latest = this.opts.candles.getLatestCandleTs?.(canonicalId, interval);
    if (latest !== undefined) return latest;
    // Fallback: page to the end (bounded pages), never assume the first page
    // is the latest (the store returns ascending, capped pages).
    let cursor = 0;
    let last: number | null = null;
    for (;;) {
      const page = this.opts.candles.getCandles(canonicalId, interval, cursor, Number.MAX_SAFE_INTEGER);
      if (page.length === 0) break;
      last = page[page.length - 1]!.tsMs;
      cursor = last + 1;
    }
    return last;
  }
}

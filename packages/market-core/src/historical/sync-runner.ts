import {
  parseHistoricalSchedule,
  providerPolicySchema,
  istDateString,
  type CandleInterval,
  type CandleRangeNote,
  type CandleRangeRequest,
  type HistoricalCandle,
  type HistoricalSyncConfig,
  type ProviderId
} from "@markethub/contracts";
import {
  CASH_SESSION, EXPIRING_INDEX_DERIVATIVE_SESSION, FNO_SESSION,
  intervalStepMs, lastCompletedCandleStart, planHistoricalChunks, planIncrementalRange, type SessionProfile
} from "./schedule";
import { runWithRequestContext } from "./request-context";
import type { ChunkFetchOutcome } from "./service";

/**
 * One-chunk historical runner (SCHEDULER_AND_BACKFILL_PLAN §5.1/§5.5/§5.9,
 * Phase 2 WP 2d). Per tick: recover stale leases, enqueue at most one
 * coalesced job per due config, claim one job, execute exactly one bounded
 * chunk, checkpoint durably, then finish or pause resumably.
 *
 * All seams are structural: market-core never imports the database package.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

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
  configSnapshotJson: string;
  now: Date;
}

export interface RunnerChunkOutcome {
  inserted: number;
  unchanged: number;
  conflicts: number;
  refreshed: number;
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
    segment?: string;
    instrumentCategory?: string;
    derivative?: { expiryDate?: string | null };
  } | null>;
}

export interface RunnerCandleStore {
  getCandles(canonicalId: string, interval: CandleInterval, fromMs: number, toMs: number): Array<{ tsMs: number }>;
  /** Latest stored candle start (indexed ORDER BY ts DESC LIMIT 1). When absent,
   * the runner pages getCandles to the end. */
  getLatestCandleTs?(canonicalId: string, interval: CandleInterval): number | null;
  upsertCandles(candles: HistoricalCandle[], options?: { refresh?: boolean }): { conflicts: number; inserted?: number; unchanged?: number; refreshed?: number };
  addRangeNote(note: CandleRangeNote): void;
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
    this.opts.jobs.recoverStale(now);
    await this.enqueueDue(now);
    const job = this.opts.jobs.claimDue({ owner: this.ownerId, now, ...(this.opts.leaseTtlMs !== undefined ? { leaseTtlMs: this.opts.leaseTtlMs } : {}) });
    if (!job) return { action: "idle" };
    return this.execute(job, now);
  }

  /** At most one coalesced job per due config (unique scheduled occurrence). */
  private async enqueueDue(now: Date): Promise<void> {
    // Absent callback means OFF: scheduled execution is opt-in by construction.
    if (!this.opts.scheduledEnqueueEnabled?.()) return;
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

  private async execute(job: RunnerJob, now: Date): Promise<RunnerTickResult> {
    const controller = new AbortController();
    this.activeController = controller;
    const nowMs = now.getTime();
    const interval = job.interval as CandleInterval;
    try {
      if (job.cancelRequestedAtMs !== null) {
        this.finish(job, now, "CANCELLED");
        return { action: "executed", runId: job.runId, outcome: "CANCELLED" };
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
      const session = await this.sessionProfileFor(job.canonicalId, interval, nowMs);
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
      const provider = this.preferredProvider(config);
      const request: CandleRangeRequest = {
        canonicalId: job.canonicalId, interval,
        fromMs: chunk.fromMs, toMs: chunk.toMs,
        sessionEndMinutes: session.endMinutes,
        ...(provider ? { provider } : {})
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
        const up = this.opts.candles.upsertCandles(chunkOutcome.candles);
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
   * Session profile for completed-candle boundaries: cash instruments 09:15-15:30;
   * NSE equity derivatives 09:15-15:45 since 2026-12-07, except expiring index
   * derivatives which still close at 15:30. Unknown instruments default to cash.
   */
  private async sessionProfileFor(canonicalId: string, interval: CandleInterval, nowMs: number): Promise<SessionProfile> {
    if (intervalStepMs(interval) === null) return CASH_SESSION; // period classes unaffected
    let instrument: { segment?: string; instrumentCategory?: string; derivative?: { expiryDate?: string | null } } | null = null;
    if (this.opts.catalog) {
      try {
        instrument = await this.opts.catalog.getInstrumentByCanonicalId(canonicalId);
      } catch {
        instrument = null;
      }
    }
    if (!instrument) return CASH_SESSION;
    const isDerivative = Boolean(instrument.derivative) || instrument.segment === "FO";
    if (!isDerivative) return CASH_SESSION;
    // Only EXPIRING INDEX derivatives keep the 15:30 close; other derivatives
    // (incl. stock derivatives) follow the 15:45 F&O session.
    const isIndexDerivative = instrument.instrumentCategory?.startsWith("INDEX") ?? false;
    const expiringToday = instrument.derivative?.expiryDate === istDateString(nowMs);
    return expiringToday && isIndexDerivative ? EXPIRING_INDEX_DERIVATIVE_SESSION : FNO_SESSION;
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

  private preferredProvider(config: HistoricalSyncConfig): ProviderId | undefined {
    if (!config.providerPolicyJson) return undefined;
    try {
      const parsed = providerPolicySchema.safeParse(JSON.parse(config.providerPolicyJson));
      return parsed.success ? parsed.data.preferredProvider : undefined;
    } catch {
      return undefined;
    }
  }
}

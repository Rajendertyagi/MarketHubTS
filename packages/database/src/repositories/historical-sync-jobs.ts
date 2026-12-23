import type { Database } from "bun:sqlite";
import type {
  HistoricalJobKind,
  HistoricalJobPauseReason,
  HistoricalJobStatus,
  HistoryChunkOutcome
} from "@markethub/contracts";
import { historicalSyncJobs } from "../schema";
import type { MarketHubDb } from "../index";

/**
 * Durable historical sync/backfill job records (SCHEDULER_AND_BACKFILL_PLAN
 * §5.4). All state transitions are single SQL statements or bounded
 * `BEGIN IMMEDIATE` transactions; a claim/heartbeat/checkpoint is always
 * conditional on `lease_owner`, so a reclaimed job cannot be advanced by its
 * previous owner.
 *
 * `next_from_ms` is retained on terminal jobs as the cursor floor (never
 * cleared). There is deliberately no FK to `historical_sync_configs`: a job
 * keeps its configuration snapshot and stays meaningful after the config is
 * deleted.
 */
export interface HistoricalSyncJobRow {
  runId: string;
  configId: string | null;
  canonicalId: string;
  interval: string;
  kind: HistoricalJobKind;
  status: HistoricalJobStatus;
  requestedFromMs: number;
  requestedToMs: number;
  nextFromMs: number | null;
  nextAttemptAtMs: number | null;
  pauseReason: HistoricalJobPauseReason | null;
  cancelRequestedAtMs: number | null;
  scheduledForMs: number | null;
  /** P1 session identity (null for legacy incremental/backfill rows). */
  sessionDate: string | null;
  taskKind: string | null;
  /** Requested routing mode persisted at enqueue. */
  requestedMode: string | null;
  configSnapshotJson: string;
  leaseOwner: string | null;
  leaseExpiresAtMs: number | null;
  heartbeatAtMs: number | null;
  attemptCount: number;
  providerRequests: number;
  providersTriedJson: string;
  consecutiveEmpty: number;
  candlesInserted: number;
  candlesUnchanged: number;
  conflicts: number;
  candlesRefreshed: number;
  unavailableJson: string;
  lastErrorCode: string | null;
  lastErrorDetail: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface EnqueueHistoricalJobInput {
  runId: string;
  configId: string | null;
  canonicalId: string;
  interval: string;
  kind: HistoricalJobKind;
  requestedFromMs: number;
  requestedToMs: number;
  scheduledForMs?: number | null;
  /** P1 session-scoped task identity (EOD per instrument/interval/session). */
  sessionDate?: string | null;
  taskKind?: string | null;
  requestedMode?: string | null;
  configSnapshotJson: string;
  now: Date;
}

export interface ClaimHistoricalJobInput {
  owner: string;
  now: Date;
  leaseTtlMs?: number;
}

export interface CheckpointHistoricalJobInput {
  runId: string;
  owner: string;
  now: Date;
  nextFromMs: number;
  outcome: HistoryChunkOutcome;
  providerRequests?: number;
  providersTriedJson?: string;
  consecutiveEmpty?: number;
  unavailableJson?: string;
  /** Chunk identity for the durable ledger: counters apply only to a NEW chunk. */
  chunkFromMs?: number;
  chunkToMs?: number;
}

export interface FinishHistoricalJobInput {
  runId: string;
  owner: string;
  now: Date;
  status: Extract<HistoricalJobStatus, "SUCCEEDED" | "PARTIAL" | "FAILED" | "CANCELLED" | "INTERRUPTED" | "PAUSED">;
  pauseReason?: HistoricalJobPauseReason | null;
  nextAttemptAtMs?: number | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  /** Persists the consecutive-empty counter (reset to 0 on progress). */
  consecutiveEmpty?: number;
  /** Diagnostics for a non-checkpointing chunk (otherwise only checkpoint would write them). */
  providersTriedJson?: string;
  unavailableJson?: string;
  providerRequests?: number;
}

export const HISTORICAL_JOB_LEASE_TTL_MS = 120_000;
export const HISTORICAL_JOB_HEARTBEAT_MS = 30_000;

const TERMINAL_STATUSES: HistoricalJobStatus[] = ["SUCCEEDED", "PARTIAL", "FAILED", "CANCELLED", "INTERRUPTED"];

function rowFromSqlite(r: Record<string, unknown>): HistoricalSyncJobRow {
  return {
    runId: r.run_id as string,
    configId: (r.config_id as string | null) ?? null,
    canonicalId: r.canonical_id as string,
    interval: r.interval as string,
    kind: r.kind as HistoricalJobKind,
    status: r.status as HistoricalJobStatus,
    requestedFromMs: Number(r.requested_from_ms),
    requestedToMs: Number(r.requested_to_ms),
    nextFromMs: r.next_from_ms === null ? null : Number(r.next_from_ms),
    nextAttemptAtMs: r.next_attempt_at_ms === null ? null : Number(r.next_attempt_at_ms),
    pauseReason: (r.pause_reason as HistoricalJobPauseReason | null) ?? null,
    cancelRequestedAtMs: r.cancel_requested_at_ms === null ? null : Number(r.cancel_requested_at_ms),
    scheduledForMs: r.scheduled_for_ms === null ? null : Number(r.scheduled_for_ms),
    sessionDate: (r.session_date as string | null) ?? null,
    taskKind: (r.task_kind as string | null) ?? null,
    requestedMode: (r.requested_mode as string | null) ?? null,
    configSnapshotJson: r.config_snapshot_json as string,
    leaseOwner: (r.lease_owner as string | null) ?? null,
    leaseExpiresAtMs: r.lease_expires_at_ms === null ? null : Number(r.lease_expires_at_ms),
    heartbeatAtMs: r.heartbeat_at_ms === null ? null : Number(r.heartbeat_at_ms),
    attemptCount: Number(r.attempt_count),
    providerRequests: Number(r.provider_requests),
    providersTriedJson: r.providers_tried_json as string,
    consecutiveEmpty: Number(r.consecutive_empty),
    candlesInserted: Number(r.candles_inserted),
    candlesUnchanged: Number(r.candles_unchanged),
    conflicts: Number(r.conflicts),
    candlesRefreshed: Number(r.candles_refreshed),
    unavailableJson: r.unavailable_json as string,
    lastErrorCode: (r.last_error_code as string | null) ?? null,
    lastErrorDetail: (r.last_error_detail as string | null) ?? null,
    createdAt: r.created_at as string,
    startedAt: (r.started_at as string | null) ?? null,
    finishedAt: (r.finished_at as string | null) ?? null,
    updatedAt: r.updated_at as string
  };
}

export class HistoricalSyncJobRepository {
  constructor(private readonly db: MarketHubDb, private readonly sqlite: Database) {}

  /**
   * Insert one job. Enqueue is idempotent on the occurrence identity:
   * - session-scoped jobs: (canonical, interval, kind, session, task) — the
   *   session occurrence, independent of the derived due time, so a corrected
   *   calendar window never enqueues the same session twice;
   * - legacy interval jobs: (config, scheduled_for_ms), falling back to
   *   (canonical, interval, kind, scheduled_for_ms) when there is no config.
   * A duplicate enqueue returns the existing row.
   */
  enqueue(input: EnqueueHistoricalJobInput): { job: HistoricalSyncJobRow; created: boolean } {
    const nowIso = input.now.toISOString();
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      if (input.sessionDate) {
        const existing = this.sqlite.query(
          `SELECT * FROM historical_sync_jobs
           WHERE canonical_id = ? AND interval = ? AND kind = ? AND session_date = ? AND task_kind IS ?`
        ).get(input.canonicalId, input.interval, input.kind, input.sessionDate, input.taskKind ?? null);
        if (existing) {
          this.sqlite.exec("COMMIT");
          return { job: rowFromSqlite(existing as Record<string, unknown>), created: false };
        }
      } else if (input.scheduledForMs !== null && input.scheduledForMs !== undefined) {
        const existing = input.configId !== null
          ? this.sqlite.query(
              "SELECT * FROM historical_sync_jobs WHERE config_id = ? AND scheduled_for_ms = ?"
            ).get(input.configId, input.scheduledForMs)
          : this.sqlite.query(
              `SELECT * FROM historical_sync_jobs
               WHERE canonical_id = ? AND interval = ? AND kind = ? AND scheduled_for_ms = ?`
            ).get(input.canonicalId, input.interval, input.kind, input.scheduledForMs);
        if (existing) {
          this.sqlite.exec("COMMIT");
          return { job: rowFromSqlite(existing as Record<string, unknown>), created: false };
        }
      }
      this.db.insert(historicalSyncJobs).values({
      runId: input.runId,
      configId: input.configId,
      canonicalId: input.canonicalId,
      interval: input.interval,
      kind: input.kind,
      status: "QUEUED",
      requestedFromMs: input.requestedFromMs,
      requestedToMs: input.requestedToMs,
      nextFromMs: input.requestedFromMs,
      nextAttemptAtMs: null,
      pauseReason: null,
      cancelRequestedAtMs: null,
      scheduledForMs: input.scheduledForMs ?? null,
      sessionDate: input.sessionDate ?? null,
      taskKind: input.taskKind ?? null,
      requestedMode: input.requestedMode ?? null,
      configSnapshotJson: input.configSnapshotJson,
      leaseOwner: null,
      leaseExpiresAtMs: null,
      heartbeatAtMs: null,
      attemptCount: 0,
      providerRequests: 0,
      providersTriedJson: "[]",
      consecutiveEmpty: 0,
      candlesInserted: 0,
      candlesUnchanged: 0,
      conflicts: 0,
      candlesRefreshed: 0,
      unavailableJson: "[]",
      lastErrorCode: null,
      lastErrorDetail: null,
      createdAt: nowIso,
      startedAt: null,
      finishedAt: null,
      updatedAt: nowIso
    }).run();
    const row = this.sqlite.query("SELECT * FROM historical_sync_jobs WHERE run_id = ?").get(input.runId) as Record<string, unknown>;
    this.sqlite.exec("COMMIT");
    return { job: rowFromSqlite(row), created: true };
    } catch (error) {
      try { this.sqlite.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  /**
   * Atomically claim one due job for `owner`. QUEUED jobs are always due;
   * PAUSED jobs only when a retry time is set and has elapsed (owner-gated
   * pauses such as AUTH_REQUIRED/INITIAL_BACKFILL_REQUIRED stay parked until
   * `resume`). Expired RUNNING leases are recovered first (§5.4). Returns null
   * when nothing is due.
   */
  claimDue(input: ClaimHistoricalJobInput): HistoricalSyncJobRow | null {
    const nowMs = input.now.getTime();
    const leaseTtl = input.leaseTtlMs ?? HISTORICAL_JOB_LEASE_TTL_MS;
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      this.recoverStale(input.now);
      const candidate = this.sqlite.query(
        `SELECT run_id FROM historical_sync_jobs
         WHERE status = 'QUEUED'
            OR (status = 'PAUSED' AND next_attempt_at_ms IS NOT NULL AND next_attempt_at_ms <= ?)
         ORDER BY COALESCE(next_attempt_at_ms, 0) ASC, created_at ASC
         LIMIT 1`
      ).get(nowMs) as { run_id: string } | null;
      if (!candidate) {
        this.sqlite.exec("COMMIT");
        return null;
      }
      this.sqlite.query(
        `UPDATE historical_sync_jobs
         SET status = 'RUNNING', lease_owner = ?, lease_expires_at_ms = ?, heartbeat_at_ms = ?,
             started_at = COALESCE(started_at, ?), attempt_count = attempt_count + 1,
             pause_reason = NULL, next_attempt_at_ms = NULL, updated_at = ?
         WHERE run_id = ?`
      ).run(input.owner, nowMs + leaseTtl, nowMs, input.now.toISOString(), input.now.toISOString(), candidate.run_id);
      const row = this.sqlite.query("SELECT * FROM historical_sync_jobs WHERE run_id = ?").get(candidate.run_id) as Record<string, unknown>;
      this.sqlite.exec("COMMIT");
      return rowFromSqlite(row);
    } catch (error) {
      try { this.sqlite.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  /** Extend the lease; only the current owner of a RUNNING job. */
  heartbeat(runId: string, owner: string, now: Date, leaseTtlMs = HISTORICAL_JOB_LEASE_TTL_MS): boolean {
    const nowMs = now.getTime();
    const result = this.sqlite.query(
      `UPDATE historical_sync_jobs SET heartbeat_at_ms = ?, lease_expires_at_ms = ?, updated_at = ?
       WHERE run_id = ? AND lease_owner = ? AND status = 'RUNNING'`
    ).run(nowMs, nowMs + leaseTtlMs, now.toISOString(), runId, owner) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Persist one chunk: cursor + counter deltas together, only for the current
   * lease owner of a RUNNING job (a reclaimed job can never be advanced by its
   * previous owner). Counter semantics are the plan §5.10 replay-safe ones.
   */
  checkpoint(input: CheckpointHistoricalJobInput): boolean {
    const o = input.outcome;
    const hasChunk = input.chunkFromMs !== undefined && input.chunkToMs !== undefined;
    // Ledger guard: a replayed chunk identity never applies counters twice.
    const ledgerSet = hasChunk ? ", last_chunk_from_ms = ?, last_chunk_to_ms = ?" : "";
    const ledgerGuard = hasChunk
      ? " AND (last_chunk_from_ms IS NULL OR last_chunk_from_ms != ? OR last_chunk_to_ms IS NULL OR last_chunk_to_ms != ?)"
      : "";
    const result = this.sqlite.query(
      `UPDATE historical_sync_jobs SET
         next_from_ms = ?,
         candles_inserted = candles_inserted + ?,
         candles_unchanged = candles_unchanged + ?,
         conflicts = conflicts + ?,
         candles_refreshed = candles_refreshed + ?,
         provider_requests = provider_requests + ?,
         providers_tried_json = COALESCE(?, providers_tried_json),
         consecutive_empty = COALESCE(?, consecutive_empty),
         unavailable_json = COALESCE(?, unavailable_json),
         updated_at = ?${ledgerSet}
       WHERE run_id = ? AND lease_owner = ? AND status = 'RUNNING'
         AND (next_from_ms IS NULL OR ? > next_from_ms)${ledgerGuard}`
    ).run(
      input.nextFromMs, o.inserted, o.unchanged, o.conflicts, o.refreshed,
      input.providerRequests ?? 0,
      input.providersTriedJson ?? null,
      input.consecutiveEmpty ?? null,
      input.unavailableJson ?? null,
      input.now.toISOString(),
      ...(hasChunk ? [input.chunkFromMs!, input.chunkToMs!] : []),
      input.runId, input.owner, input.nextFromMs,
      ...(hasChunk ? [input.chunkFromMs!, input.chunkToMs!] : [])
    ) as { changes: number };
    return result.changes > 0;
  }

  /** Finalize a job; only the current owner of a RUNNING job. Cursor floor retained. */
  finish(input: FinishHistoricalJobInput): boolean {
    const terminal = TERMINAL_STATUSES.includes(input.status);
    const result = this.sqlite.query(
      `UPDATE historical_sync_jobs SET
         status = ?, pause_reason = ?, next_attempt_at_ms = ?,
         last_error_code = ?, last_error_detail = ?,
         consecutive_empty = COALESCE(?, consecutive_empty),
         providers_tried_json = COALESCE(?, providers_tried_json),
         unavailable_json = COALESCE(?, unavailable_json),
         provider_requests = provider_requests + COALESCE(?, 0),
         finished_at = ?, updated_at = ?,
         lease_owner = NULL, lease_expires_at_ms = NULL, heartbeat_at_ms = NULL
       WHERE run_id = ? AND lease_owner = ? AND status = 'RUNNING'`
    ).run(
      input.status, input.pauseReason ?? null, input.nextAttemptAtMs ?? null,
      input.errorCode ?? null, input.errorDetail ?? null,
      input.consecutiveEmpty ?? null,
      input.providersTriedJson ?? null,
      input.unavailableJson ?? null,
      input.providerRequests ?? null,
      terminal ? input.now.toISOString() : null,
      input.now.toISOString(), input.runId, input.owner
    ) as { changes: number };
    return result.changes > 0;
  }

  /**
   * Durable cancellation. QUEUED/PAUSED jobs become CANCELLED immediately
   * (terminal, finished_at set); a RUNNING job only records the request and
   * its worker stops at the next safe boundary. The request timestamp is kept
   * as evidence on terminal rows.
   */
  cancel(runId: string, now: Date): boolean {
    const nowIso = now.toISOString();
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const row = this.sqlite.query("SELECT status FROM historical_sync_jobs WHERE run_id = ?").get(runId) as { status: HistoricalJobStatus } | null;
      if (!row || TERMINAL_STATUSES.includes(row.status)) {
        this.sqlite.exec("COMMIT");
        return false;
      }
      if (row.status === "RUNNING") {
        this.sqlite.query("UPDATE historical_sync_jobs SET cancel_requested_at_ms = ?, updated_at = ? WHERE run_id = ?")
          .run(now.getTime(), nowIso, runId);
      } else {
        this.sqlite.query(
          `UPDATE historical_sync_jobs SET cancel_requested_at_ms = ?, status = 'CANCELLED', pause_reason = NULL,
             next_attempt_at_ms = NULL, finished_at = ?, updated_at = ?
           WHERE run_id = ?`
        ).run(now.getTime(), nowIso, nowIso, runId);
      }
      this.sqlite.exec("COMMIT");
      return true;
    } catch (error) {
      try { this.sqlite.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  /**
   * Explicit owner/runner resume for a parked or interrupted job: PAUSED or
   * INTERRUPTED becomes QUEUED with its cursor intact (the only path that can
   * un-park an owner-gated pause). An explicit resume is an owner intent, so it
   * also clears a pending cancellation request.
   */
  resume(runId: string, now: Date): boolean {
    const result = this.sqlite.query(
      `UPDATE historical_sync_jobs SET status = 'QUEUED', next_attempt_at_ms = NULL, pause_reason = NULL,
         cancel_requested_at_ms = NULL, consecutive_empty = 0, finished_at = NULL, lease_owner = NULL,
         lease_expires_at_ms = NULL, heartbeat_at_ms = NULL, updated_at = ?
       WHERE run_id = ? AND status IN ('PAUSED','INTERRUPTED')`
    ).run(now.toISOString(), runId) as { changes: number };
    return result.changes > 0;
  }

  /** Expired RUNNING leases become INTERRUPTED with their confirmed cursor kept. */
  recoverStale(now: Date): number {
    const result = this.sqlite.query(
      `UPDATE historical_sync_jobs SET
         status = 'INTERRUPTED', finished_at = ?, updated_at = ?,
         lease_owner = NULL, lease_expires_at_ms = NULL, heartbeat_at_ms = NULL,
         last_error_code = 'LEASE_EXPIRED',
         last_error_detail = COALESCE(last_error_detail, 'lease expired before heartbeat')
       WHERE status = 'RUNNING' AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?`
    ).run(now.toISOString(), now.toISOString(), now.getTime()) as { changes: number };
    return result.changes;
  }

  get(runId: string): HistoricalSyncJobRow | null {
    const row = this.sqlite.query("SELECT * FROM historical_sync_jobs WHERE run_id = ?").get(runId) as Record<string, unknown> | null;
    return row ? rowFromSqlite(row) : null;
  }

  /** Most recent job for one config (any status) — the due-time and backoff anchor. */
  latestForConfig(configId: string): HistoricalSyncJobRow | null {
    const row = this.sqlite.query(
      "SELECT * FROM historical_sync_jobs WHERE config_id = ? ORDER BY created_at DESC, run_id DESC LIMIT 1"
    ).get(configId) as Record<string, unknown> | null;
    return row ? rowFromSqlite(row) : null;
  }

  /**
   * True when a job (any status) already exists for one session occurrence,
   * keyed by the same identity as enqueue uniqueness (canonical, interval,
   * kind, session, task) so a different interval or task for the same config
   * and session is never mistaken for this one. The scheduler uses it to skip
   * re-planning work that is already owned. A FAILED terminal job is not
   * retried through itself; only an explicit resume or backfill re-runs it.
   */
  hasJobForSession(input: {
    canonicalId: string;
    interval: string;
    kind: HistoricalJobKind;
    sessionDate: string;
    taskKind?: string | null;
  }): boolean {
    const row = this.sqlite.query(
      `SELECT 1 AS present FROM historical_sync_jobs
       WHERE canonical_id = ? AND interval = ? AND kind = ? AND session_date = ? AND task_kind IS ?
       LIMIT 1`
    ).get(input.canonicalId, input.interval, input.kind, input.sessionDate, input.taskKind ?? null) as { present: number } | null;
    return row !== null;
  }

  /** Row counts grouped by status (bounded, cheap). */
  countsByStatus(): Record<string, number> {
    const rows = this.sqlite.query("SELECT status, COUNT(*) AS n FROM historical_sync_jobs GROUP BY status").all() as Array<{ status: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  /** Cursor floor for one config: max next_from_ms across its terminal jobs (never cleared). */
  latestFloorFor(configId: string): number | null {
    const row = this.sqlite.query(
      `SELECT MAX(next_from_ms) AS floor FROM historical_sync_jobs
       WHERE config_id = ? AND next_from_ms > 0 AND status IN ('SUCCEEDED','PARTIAL','FAILED','CANCELLED','INTERRUPTED')`
    ).get(configId) as { floor: number | null } | null;
    return row?.floor ?? null;
  }

  list(options: { status?: HistoricalJobStatus; limit?: number } = {}): HistoricalSyncJobRow[] {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    const rows = options.status
      ? this.sqlite.query("SELECT * FROM historical_sync_jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?").all(options.status, limit)
      : this.sqlite.query("SELECT * FROM historical_sync_jobs ORDER BY created_at DESC LIMIT ?").all(limit);
    return (rows as Array<Record<string, unknown>>).map(rowFromSqlite);
  }

  /**
   * Bounded history retention (plan §5.4): SUCCEEDED/CANCELLED older than 90
   * days (latest 5 per config always kept), FAILED/PARTIAL/INTERRUPTED older
   * than 180 days. PAUSED/QUEUED/RUNNING are never pruned.
   */
  prune(now: Date): { deleted: number } {
    const nowMs = now.getTime();
    const day = 24 * 60 * 60 * 1000;
    const cutoff90 = new Date(nowMs - 90 * day).toISOString();
    const cutoff180 = new Date(nowMs - 180 * day).toISOString();
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const old = this.sqlite.query(
        `DELETE FROM historical_sync_jobs WHERE status IN ('FAILED','PARTIAL','INTERRUPTED') AND created_at < ?`
      ).run(cutoff180) as { changes: number };
      const ranked = this.sqlite.query(
        `DELETE FROM historical_sync_jobs WHERE run_id IN (
           SELECT run_id FROM (
             SELECT run_id, created_at,
                    ROW_NUMBER() OVER (PARTITION BY COALESCE(config_id, '') ORDER BY created_at DESC) AS rn
             FROM historical_sync_jobs WHERE status IN ('SUCCEEDED','CANCELLED')
           ) WHERE rn > 5 AND created_at < ?
         )`
      ).run(cutoff90) as { changes: number };
      this.sqlite.exec("COMMIT");
      return { deleted: old.changes + ranked.changes };
    } catch (error) {
      try { this.sqlite.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }
}

// Re-exported helpers for callers that only need due-time arithmetic.
export function isHistoricalJobResumable(status: HistoricalJobStatus): boolean {
  return status === "PAUSED" || status === "INTERRUPTED";
}

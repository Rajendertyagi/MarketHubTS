import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CandleRepository,
  HistoricalSyncJobRepository,
  defaultMigrationsFolder,
  openDatabase,
  runMigrations,
  type EnqueueHistoricalJobInput
} from "../../packages/database/src/index";
import { parseHistoricalSchedule } from "../../packages/contracts/src/index";
import { closeDatabaseHandle, removeTempDir, removeTempDirAsync } from "../helpers/fs-cleanup";

const T0 = new Date("2026-12-14T10:00:00.000Z");

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "mh-jobs-"));
  const handle = openDatabase({ dbPath: join(dir, "jobs.sqlite"), migrate: true });
  const repo = new HistoricalSyncJobRepository(handle.db, handle.sqlite);
  return { dir, handle, repo };
}

let seq = 0;
function job(over: Partial<EnqueueHistoricalJobInput> = {}): EnqueueHistoricalJobInput {
  seq++;
  return {
    runId: `run-${seq}`,
    configId: null,
    canonicalId: "v1|NSE|EQ|EQ|CODE:SBIN",
    interval: "1D",
    kind: "MANUAL_INCREMENTAL",
    requestedFromMs: Date.parse("2026-01-01T00:00:00Z"),
    requestedToMs: Date.parse("2026-01-31T00:00:00Z"),
    configSnapshotJson: "{}",
    now: T0,
    ...over
  };
}

describe("HistoricalSchedule contract (Q1)", () => {
  test("null is unscheduled; missing everyMinutes defaults to 60; bounds are enforced strictly", () => {
    expect(parseHistoricalSchedule(null)).toEqual({ ok: true, schedule: null });
    expect(parseHistoricalSchedule("{}")).toEqual({ ok: true, schedule: { everyMinutes: 60 } });
    expect(parseHistoricalSchedule('{"everyMinutes":5}')).toEqual({ ok: true, schedule: { everyMinutes: 5 } });
    expect(parseHistoricalSchedule('{"everyMinutes":1440}')).toEqual({ ok: true, schedule: { everyMinutes: 1440 } });
    for (const bad of ['{"everyMinutes":4}', '{"everyMinutes":1441}', '{"everyMinutes":60.5}', '{"everyMinutes":"60"}', '{"cron":"* * * * *"}', "not-json"]) {
      expect(parseHistoricalSchedule(bad).ok).toBe(false);
    }
  });
});

describe("HistoricalSyncJobRepository", () => {
  test("enqueue creates a QUEUED job; scheduled occurrences are idempotent", () => {
    const { dir, handle, repo } = fresh();
    try {
      const first = repo.enqueue(job({ configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 1000 }));
      expect(first.created).toBe(true);
      expect(first.job.status).toBe("QUEUED");
      expect(first.job.nextFromMs).toBe(Date.parse("2026-01-01T00:00:00Z"));
      const duplicate = repo.enqueue(job({ configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 1000 }));
      expect(duplicate.created).toBe(false);
      expect(duplicate.job.runId).toBe(first.job.runId);
      const nextOccurrence = repo.enqueue(job({ configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 2000 }));
      expect(nextOccurrence.created).toBe(true);
      expect(repo.list().length).toBe(2);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("claim is exclusive, sets the lease, and respects next_attempt_at_ms for paused jobs", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      const claimed = repo.claimDue({ owner: "worker-1", now: T0 });
      expect(claimed?.runId).toBe(a.runId);
      expect(claimed?.status).toBe("RUNNING");
      expect(claimed?.leaseOwner).toBe("worker-1");
      expect(claimed?.attemptCount).toBe(1);
      expect(repo.claimDue({ owner: "worker-2", now: T0 })).toBeNull(); // nothing else due

      // Pause with a future retry time: not claimable before it.
      expect(repo.finish({
        runId: a.runId, owner: "worker-1", now: T0, status: "PAUSED",
        pauseReason: "RATE_LIMITED", nextAttemptAtMs: T0.getTime() + 60_000
      })).toBe(true);
      const pausedRow = repo.get(a.runId)!;
      expect(pausedRow.finishedAt).toBeNull(); // PAUSED stays resumable
      expect(repo.claimDue({ owner: "worker-2", now: T0 })).toBeNull();
      const later = new Date(T0.getTime() + 61_000);
      expect(repo.claimDue({ owner: "worker-2", now: later })?.runId).toBe(a.runId);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("heartbeat and checkpoint are owner-only and checkpoint accumulates replay-safe counters", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      repo.claimDue({ owner: "worker-1", now: T0 });
      expect(repo.heartbeat(a.runId, "worker-2", T0)).toBe(false);
      expect(repo.heartbeat(a.runId, "worker-1", T0)).toBe(true);
      const base = a.requestedFromMs;
      expect(repo.checkpoint({
        runId: a.runId, owner: "worker-2", now: T0, nextFromMs: base + 2000,
        outcome: { inserted: 1, unchanged: 0, conflicts: 0, refreshed: 0 }
      })).toBe(false);
      expect(repo.checkpoint({
        runId: a.runId, owner: "worker-1", now: T0, nextFromMs: base + 2000,
        outcome: { inserted: 3, unchanged: 1, conflicts: 2, refreshed: 0 }, providerRequests: 2,
        providersTriedJson: '["FYERS"]'
      })).toBe(true);
      expect(repo.checkpoint({
        runId: a.runId, owner: "worker-1", now: T0, nextFromMs: base + 3000,
        outcome: { inserted: 1, unchanged: 0, conflicts: 0, refreshed: 0 }, providerRequests: 1
      })).toBe(true);
      const row = repo.get(a.runId)!;
      expect(row.nextFromMs).toBe(base + 3000);
      expect(row.candlesInserted).toBe(4);
      expect(row.candlesUnchanged).toBe(1);
      expect(row.conflicts).toBe(2);
      expect(row.providerRequests).toBe(3);
      expect(row.providersTriedJson).toBe('["FYERS"]');
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("finish retains the cursor floor and terminal jobs are not claimable", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      repo.claimDue({ owner: "worker-1", now: T0 });
      repo.checkpoint({ runId: a.runId, owner: "worker-1", now: T0, nextFromMs: a.requestedFromMs + 5000, outcome: { inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0 } });
      expect(repo.finish({ runId: a.runId, owner: "worker-1", now: T0, status: "SUCCEEDED" })).toBe(true);
      const row = repo.get(a.runId)!;
      expect(row.status).toBe("SUCCEEDED");
      expect(row.nextFromMs).toBe(a.requestedFromMs + 5000); // floor retained
      expect(row.leaseOwner).toBeNull();
      expect(row.finishedAt).not.toBeNull();
      expect(repo.claimDue({ owner: "worker-2", now: new Date(T0.getTime() + 10 * 60_000) })).toBeNull();
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("cancel is durable and expires the stale lease into INTERRUPTED with the cursor kept", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      repo.claimDue({ owner: "worker-1", now: T0, leaseTtlMs: 1000 });
      repo.checkpoint({ runId: a.runId, owner: "worker-1", now: T0, nextFromMs: a.requestedFromMs + 7000, outcome: { inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0 } });
      expect(repo.cancel(a.runId, T0)).toBe(true);
      expect(repo.get(a.runId)!.cancelRequestedAtMs).toBe(T0.getTime());
      expect(repo.recoverStale(new Date(T0.getTime() + 500))).toBe(0); // lease still valid
      expect(repo.cancel(a.runId, T0)).toBe(true); // pending cancel before recovery
      expect(repo.recoverStale(new Date(T0.getTime() + 2000))).toBe(1);
      const row = repo.get(a.runId)!;
      expect(row.status).toBe("INTERRUPTED");
      expect(row.nextFromMs).toBe(a.requestedFromMs + 7000);
      expect(row.leaseOwner).toBeNull();
      expect(row.lastErrorCode).toBe("LEASE_EXPIRED");
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("prune keeps active jobs, applies 90/180-day windows and keeps the latest 5 per config", () => {
    const { dir, handle, repo } = fresh();
    const day = 24 * 60 * 60 * 1000;
    const age = (runId: string, days: number) => handle.sqlite.query(
      "UPDATE historical_sync_jobs SET created_at = ? WHERE run_id = ?"
    ).run(new Date(T0.getTime() - days * day).toISOString(), runId);
    try {
      for (let i = 0; i < 7; i++) {
        const j = repo.enqueue(job({ configId: "cfg-prune", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 1000 + i })).job;
        repo.claimDue({ owner: "w", now: T0 });
        repo.finish({ runId: j.runId, owner: "w", now: T0, status: "SUCCEEDED" });
        age(j.runId, 100 + i);
      }
      const failedOld = repo.enqueue(job({ kind: "MANUAL_INCREMENTAL" })).job;
      repo.claimDue({ owner: "w", now: T0 });
      repo.finish({ runId: failedOld.runId, owner: "w", now: T0, status: "FAILED" });
      age(failedOld.runId, 200);

      const failedRecent = repo.enqueue(job({ kind: "MANUAL_INCREMENTAL" })).job;
      repo.claimDue({ owner: "w", now: T0 });
      repo.finish({ runId: failedRecent.runId, owner: "w", now: T0, status: "FAILED" });
      age(failedRecent.runId, 100);

      const interruptedOld = repo.enqueue(job({ kind: "MANUAL_INCREMENTAL" })).job;
      repo.claimDue({ owner: "w", now: T0, leaseTtlMs: 1 });
      handle.sqlite.query("UPDATE historical_sync_jobs SET created_at = ? WHERE run_id = ?")
        .run(new Date(T0.getTime() - 200 * day).toISOString(), interruptedOld.runId);
      expect(repo.recoverStale(new Date(T0.getTime() + 10))).toBe(1);

      const cancelledRecent = repo.enqueue(job({ configId: "cfg-c", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 1 })).job;
      repo.cancel(cancelledRecent.runId, T0);
      age(cancelledRecent.runId, 100);

      const paused = repo.enqueue(job()).job;
      repo.claimDue({ owner: "w", now: T0 });
      repo.finish({ runId: paused.runId, owner: "w", now: T0, status: "PAUSED", pauseReason: "AUTH_REQUIRED" });
      age(paused.runId, 400);

      const { deleted } = repo.prune(T0);
      expect(deleted).toBe(4); // 2 old succeeded beyond the latest 5 + 1 failed >180d + 1 interrupted >180d
      const remaining = repo.list({ limit: 500 });
      expect(remaining.filter((r) => r.status === "SUCCEEDED").length).toBe(5);
      expect(remaining.some((r) => r.runId === failedRecent.runId)).toBe(true);
      expect(remaining.some((r) => r.runId === cancelledRecent.runId)).toBe(true);
      expect(remaining.some((r) => r.runId === paused.runId)).toBe(true);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("owner-gated pauses stay parked until explicit resume; stale RUNNING leases recover on claim", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      repo.claimDue({ owner: "w", now: T0, leaseTtlMs: 1000 });
      repo.finish({ runId: a.runId, owner: "w", now: T0, status: "PAUSED", pauseReason: "AUTH_REQUIRED" });
      // No retry time: never claimed implicitly (would erase the reason).
      expect(repo.claimDue({ owner: "w", now: new Date(T0.getTime() + 10 * 60_000) })).toBeNull();
      expect(repo.get(a.runId)!.pauseReason).toBe("AUTH_REQUIRED");
      // Explicit resume is the only un-park path.
      expect(repo.resume(a.runId, T0)).toBe(true);
      expect(repo.claimDue({ owner: "w", now: T0, leaseTtlMs: 1000 })?.runId).toBe(a.runId);

      // Expired lease is recovered inside claimDue, not claimed.
      repo.checkpoint({ runId: a.runId, owner: "w", now: T0, nextFromMs: a.requestedFromMs + 100, outcome: { inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0 } });
      const recovered = repo.claimDue({ owner: "w2", now: new Date(T0.getTime() + 2000) });
      expect(recovered).toBeNull();
      const row = repo.get(a.runId)!;
      expect(row.status).toBe("INTERRUPTED");
      expect(row.nextFromMs).toBe(a.requestedFromMs + 100);
      expect(row.lastErrorCode).toBe("LEASE_EXPIRED");
      // INTERRUPTED is resumable by explicit action only; resume clears the
      // terminal marker and any pending cancel request.
      expect(repo.resume(a.runId, T0)).toBe(true);
      const resumed = repo.get(a.runId)!;
      expect(resumed.finishedAt).toBeNull();
      expect(resumed.cancelRequestedAtMs).toBeNull();
      expect(repo.claimDue({ owner: "w2", now: T0 })?.runId).toBe(a.runId);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("cancel is terminal for queued/paused jobs and flag-only for running jobs", () => {
    const { dir, handle, repo } = fresh();
    try {
      const queued = repo.enqueue(job()).job;
      expect(repo.cancel(queued.runId, T0)).toBe(true);
      const cancelled = repo.get(queued.runId)!;
      expect(cancelled.status).toBe("CANCELLED");
      expect(cancelled.finishedAt).not.toBeNull();
      expect(cancelled.cancelRequestedAtMs).toBe(T0.getTime());
      expect(repo.cancel(queued.runId, T0)).toBe(false); // terminal: no-op
      expect(repo.claimDue({ owner: "w", now: T0 })).toBeNull();

      const running = repo.enqueue(job()).job;
      repo.claimDue({ owner: "w", now: T0 });
      expect(repo.cancel(running.runId, T0)).toBe(true);
      const stillRunning = repo.get(running.runId)!;
      expect(stillRunning.status).toBe("RUNNING"); // worker observes the flag
      expect(stillRunning.cancelRequestedAtMs).toBe(T0.getTime());
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("checkpoint rejects a cursor rewind", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      repo.claimDue({ owner: "w", now: T0 });
      const base = a.requestedFromMs;
      expect(repo.checkpoint({ runId: a.runId, owner: "w", now: T0, nextFromMs: base + 5000, outcome: { inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0 } })).toBe(true);
      expect(repo.checkpoint({ runId: a.runId, owner: "w", now: T0, nextFromMs: base + 4000, outcome: { inserted: 1, unchanged: 0, conflicts: 0, refreshed: 0 } })).toBe(false);
      // Equal cursor = no progress: an exact replay must not double-count.
      expect(repo.checkpoint({ runId: a.runId, owner: "w", now: T0, nextFromMs: base + 5000, outcome: { inserted: 3, unchanged: 0, conflicts: 0, refreshed: 0 } })).toBe(false);
      expect(repo.get(a.runId)!.nextFromMs).toBe(base + 5000);
      expect(repo.get(a.runId)!.candlesInserted).toBe(0); // rejected update changed nothing
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("deleting the sync config leaves its jobs intact (no FK, snapshot retained)", () => {    const { dir, handle, repo } = fresh();
    try {
      handle.sqlite.query(
        `INSERT INTO historical_sync_configs (id, canonical_id, interval, enabled, created_at, updated_at)
         VALUES ('cfg-del', 'v1|NSE|EQ|EQ|CODE:SBIN', '1D', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      ).run();
      const j = repo.enqueue(job({ configId: "cfg-del", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 42 })).job;
      handle.sqlite.query("DELETE FROM historical_sync_configs WHERE id = 'cfg-del'").run();
      expect(repo.get(j.runId)?.configId).toBe("cfg-del");
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("getLatestCandleTs returns the newest stored start, not the first page", () => {    const { dir, handle } = fresh();
    try {
      const candles = new CandleRepository(handle.db, handle.sqlite);
      const insert = (tsMs: number) => handle.sqlite.query(
        `INSERT INTO historical_candles
         (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
         VALUES ('cat-L', '1D', ?, 10, 12, 9, 11, 100, 50, 'FYERS', '{}', '2026-01-01T00:00:00.000Z')`
      ).run(tsMs);
      insert(300); insert(100); insert(200); // out of order
      expect(candles.getLatestCandleTs("cat-L", "1D")).toBe(300);
      expect(candles.getLatestCandleTs("cat-L", "5m")).toBeNull();
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("latestFloorFor ignores the sentinel cursor (0) of a terminal job", () => {
    const { dir, handle, repo } = fresh();
    try {
      const j = repo.enqueue(job({ configId: "cfg-floor" })).job;
      repo.claimDue({ owner: "w", now: T0 });
      repo.finish({ runId: j.runId, owner: "w", now: T0, status: "INTERRUPTED" });
      // Simulate a sentinel job that never advanced its cursor.
      handle.sqlite.query("UPDATE historical_sync_jobs SET next_from_ms = 0 WHERE run_id = ?").run(j.runId);
      expect(repo.latestFloorFor("cfg-floor")).toBeNull();
      handle.sqlite.query("UPDATE historical_sync_jobs SET next_from_ms = 12345 WHERE run_id = ?").run(j.runId);
      expect(repo.latestFloorFor("cfg-floor")).toBe(12345);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("chunk ledger prevents counter double-count on a replayed chunk identity", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      repo.claimDue({ owner: "w", now: T0 });
      const base = a.requestedFromMs;
      expect(repo.checkpoint({
        runId: a.runId, owner: "w", now: T0, nextFromMs: base + 1000,
        outcome: { inserted: 3, unchanged: 0, conflicts: 0, refreshed: 0 },
        chunkFromMs: base, chunkToMs: base + 999
      })).toBe(true);
      // Same chunk identity replayed (even with a further cursor) is rejected.
      expect(repo.checkpoint({
        runId: a.runId, owner: "w", now: T0, nextFromMs: base + 2000,
        outcome: { inserted: 3, unchanged: 0, conflicts: 0, refreshed: 0 },
        chunkFromMs: base, chunkToMs: base + 999
      })).toBe(false);
      const row = repo.get(a.runId)!;
      expect(row.candlesInserted).toBe(3);
      expect(row.nextFromMs).toBe(base + 1000);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("withWriteTransaction rolls back candle writes on failure and commits atomically on success", () => {
    const { dir, handle } = fresh();
    try {
      const candles = new CandleRepository(handle.db, handle.sqlite);
      const row = (tsMs: number) => ({
        canonicalId: "cat-TX", interval: "1D" as const, tsMs, open: 10, high: 12, low: 9, close: 11,
        volume: 100, oi: 50, provider: "FYERS" as const,
        provenance: { source: "provider-rest" as const, provider: "FYERS" as const, receivedAt: "2026-01-01T00:00:00.000Z" },
        receivedAtMs: tsMs
      });
      expect(() => candles.withWriteTransaction(() => {
        candles.upsertCandles([row(1000)]);
        throw new Error("checkpoint failed");
      })).toThrow("checkpoint failed");
      const afterRollback = handle.sqlite.query("SELECT COUNT(*) AS n FROM historical_candles").get() as { n: number };
      expect(afterRollback.n).toBe(0); // candle write rolled back with the failed checkpoint

      const committed = candles.withWriteTransaction(() => candles.upsertCandles([row(1000)]));
      expect(committed.committed).toBe(true);
      const afterCommit = handle.sqlite.query("SELECT COUNT(*) AS n FROM historical_candles").get() as { n: number };
      expect(afterCommit.n).toBe(1);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("withWriteTransaction defers (never queues) when the refresh owns the permit", () => {
    const { dir, handle } = fresh();
    try {
      const busyGuard = {
        assertWritable: () => "SKIP" as const,
        acquireWriteScope: () => ({ priority: "B" as const, id: "x" }),
        releaseWriteScope: () => {}
      };
      const candles = new CandleRepository(handle.db, handle.sqlite, busyGuard as never);
      let ran = false;
      const result = candles.withWriteTransaction(() => { ran = true; return 1; });
      expect(result).toEqual({ committed: false, reason: "WRITE_BUSY" });
      expect(ran).toBe(false);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("finish persists chunk diagnostics for a non-advancing attempt", () => {
    const { dir, handle, repo } = fresh();
    try {
      const a = repo.enqueue(job()).job;
      repo.claimDue({ owner: "w", now: T0 });
      expect(repo.finish({
        runId: a.runId, owner: "w", now: T0, status: "PAUSED", pauseReason: "PROVIDER_UNAVAILABLE",
        nextAttemptAtMs: T0.getTime() + 60_000,
        providersTriedJson: '["FYERS"]', unavailableJson: '[{"provider":"FYERS"}]', providerRequests: 1
      })).toBe(true);
      const row = repo.get(a.runId)!;
      expect(row.providersTriedJson).toBe('["FYERS"]');
      expect(row.unavailableJson).toBe('[{"provider":"FYERS"}]');
      expect(row.providerRequests).toBe(1);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("additive 0015 upgrade applies cleanly to an existing 0014 database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-jobs-upgrade-"));
    const oldMigrations = join(dir, "migrations-0014");
    const path = join(dir, "upgrade.sqlite");
    try {
      mkdirSync(join(oldMigrations, "meta"), { recursive: true });
      const journal = JSON.parse(readFileSync(join(defaultMigrationsFolder, "meta", "_journal.json"), "utf8")) as {
        entries: Array<{ tag: string }>;
      };
      const upTo0014 = journal.entries.slice(0, 15); // 0000..0014
      for (const entry of upTo0014) {
        copyFileSync(join(defaultMigrationsFolder, `${entry.tag}.sql`), join(oldMigrations, `${entry.tag}.sql`));
      }
      writeFileSync(join(oldMigrations, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: upTo0014 }));

      const h1 = openDatabase({ dbPath: path });
      runMigrations(h1.db, { migrationsFolder: oldMigrations, sqlite: h1.sqlite });
      const before = h1.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='historical_sync_jobs'").get();
      expect(before).toBeNull();
      closeDatabaseHandle(h1);

      const h2 = openDatabase({ dbPath: path });
      runMigrations(h2.db, { migrationsFolder: defaultMigrationsFolder, sqlite: h2.sqlite });
      const after = h2.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='historical_sync_jobs'").get();
      expect(after).toBeDefined();
      const journalAfter = h2.sqlite.query("SELECT COUNT(*) AS n FROM __drizzle_migrations").get() as { n: number };
      expect(journalAfter.n).toBe(18); // 0000..0017
      closeDatabaseHandle(h2);
    } finally { await removeTempDirAsync(dir); }
  });
});

describe("HistoricalSyncJobRepository session identity (P1)", () => {
  test("session identity persists and occurrence enqueue is idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-jobs-session-"));
    const handle = openDatabase({ dbPath: join(dir, "jobs.sqlite"), migrate: true });
    try {
      const repo = new HistoricalSyncJobRepository(handle.db, handle.sqlite);
      const first = repo.enqueue(job({
        configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 5000,
        sessionDate: "2026-01-05", taskKind: "EOD", requestedMode: "AUTO"
      }));
      expect(first.created).toBe(true);
      expect(first.job.sessionDate).toBe("2026-01-05");
      expect(first.job.taskKind).toBe("EOD");
      expect(first.job.requestedMode).toBe("AUTO");
      const repeat = repo.enqueue(job({
        configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 5000,
        sessionDate: "2026-01-05", taskKind: "EOD", requestedMode: "AUTO"
      }));
      expect(repeat.created).toBe(false);
      expect(repeat.job.runId).toBe(first.job.runId);
      // A corrected calendar window only changes the derived due time: the
      // session occurrence identity still coalesces (never a second job).
      const corrected = repo.enqueue(job({
        configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 9000,
        sessionDate: "2026-01-05", taskKind: "EOD", requestedMode: "AUTO"
      }));
      expect(corrected.created).toBe(false);
      expect(corrected.job.runId).toBe(first.job.runId);
      // A different session (or task kind) is a different occurrence.
      expect(repo.enqueue(job({
        configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 6000,
        sessionDate: "2026-01-06", taskKind: "EOD", requestedMode: "AUTO"
      })).created).toBe(true);
      // Config-less occurrences dedupe on canonical/interval/kind/occurrence.
      const manual = repo.enqueue(job({ configId: null, scheduledForMs: 7000 }));
      expect(manual.created).toBe(true);
      const manualRepeat = repo.enqueue(job({ configId: null, scheduledForMs: 7000 }));
      expect(manualRepeat.created).toBe(false);
      expect(manualRepeat.job.runId).toBe(manual.job.runId);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });

  test("hasJobForSession keys on the enqueue occurrence identity, not the config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-jobs-occurrence-"));
    const handle = openDatabase({ dbPath: join(dir, "jobs.sqlite"), migrate: true });
    try {
      const repo = new HistoricalSyncJobRepository(handle.db, handle.sqlite);
      repo.enqueue(job({
        configId: "cfg-1", kind: "SCHEDULED_INCREMENTAL", scheduledForMs: 5000,
        sessionDate: "2026-01-05", taskKind: "EOD"
      }));
      const occurrence = {
        canonicalId: "v1|NSE|EQ|EQ|CODE:SBIN", interval: "1D",
        kind: "SCHEDULED_INCREMENTAL" as const, sessionDate: "2026-01-05", taskKind: "EOD" as string | null
      };
      expect(repo.hasJobForSession(occurrence)).toBe(true);
      // Same config and session but different work is NOT skipped.
      expect(repo.hasJobForSession({ ...occurrence, interval: "5m" })).toBe(false);
      expect(repo.hasJobForSession({ ...occurrence, taskKind: null })).toBe(false);
      expect(repo.hasJobForSession({ ...occurrence, kind: "BACKFILL" })).toBe(false);
      expect(repo.hasJobForSession({ ...occurrence, sessionDate: "2026-01-06" })).toBe(false);
      expect(repo.hasJobForSession({ ...occurrence, canonicalId: "v1|NSE|EQ|EQ|CODE:OTHER" })).toBe(false);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });
});

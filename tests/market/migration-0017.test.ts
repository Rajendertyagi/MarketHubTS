/**
 * Migration 0017 rehearsal (P1): apply 0000-0016 to a temp DB, seed existing
 * rows, take a copy, apply 0017 through the project migration workflow, then
 * verify integrity/FK checks, new schema, preserved data and uniqueness.
 * Finally restore the pre-0017 copy (rollback rehearsal) and verify it opens
 * cleanly at the previous version with no 0017 objects.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMigrationsFolder, openDatabase, runMigrations } from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

describe("migration 0017 (market sessions, provider cache, session identity)", () => {
  test("dry-run on a copy: integrity, FK, data preservation, uniqueness and rollback rehearsal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markethub-migration-0017-"));
    const baseFolder = join(dir, "drizzle-0016");
    const dbPath = join(dir, "rehearsal.sqlite");
    const backupPath = join(dir, "pre-0017.sqlite");
    cpSync(defaultMigrationsFolder, baseFolder, { recursive: true });
    // Trim the copied migration chain to 0016 (journal + SQL files).
    const journalPath = join(baseFolder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number; tag: string }> };
    for (const entry of journal.entries.filter((e) => e.idx > 16)) {
      rmSync(join(baseFolder, `${entry.tag}.sql`), { force: true });
    }
    journal.entries = journal.entries.filter((entry) => entry.idx <= 16);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));

    let handle = openDatabase({ dbPath });
    try {
      runMigrations(handle.db, { migrationsFolder: baseFolder, sqlite: handle.sqlite });
      expect(handle.sqlite.query("SELECT COUNT(*) AS n FROM __drizzle_migrations").get()).toEqual({ n: 17 });
      // Existing rows that 0017 must preserve.
      handle.sqlite.query(
        `INSERT INTO historical_sync_jobs
          (run_id, config_id, canonical_id, interval, kind, status, requested_from_ms, requested_to_ms,
           config_snapshot_json, created_at, updated_at)
         VALUES ('run-legacy', 'cfg-1', 'cat:v1|NSE|INDEX|INDEX|CODE:NIFTY', '5m', 'SCHEDULED_INCREMENTAL', 'SUCCEEDED',
                 1000, 2000, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      ).run();
      handle.sqlite.query(
        `INSERT INTO historical_candles
          (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
         VALUES ('cat:v1|NSE|INDEX|INDEX|CODE:NIFTY', '5m', 1000, 1, 2, 0.5, 1.5, NULL, NULL, 'UPSTOX',
                 '{"source":"provider-rest","provider":"UPSTOX","receivedAt":"2026-01-01T00:00:00.000Z"}', '2026-01-01T00:00:00.000Z')`
      ).run();
      closeDatabaseHandle(handle);
      // The "backup" is a byte copy of the pre-0017 database.
      cpSync(dbPath, backupPath);

      handle = openDatabase({ dbPath });
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      expect(handle.sqlite.query("SELECT COUNT(*) AS n FROM __drizzle_migrations").get()).toEqual({ n: 18 });
      const integrity = handle.sqlite.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
      expect(integrity.map((r) => Object.values(r)[0])).toEqual(["ok"]);
      expect(handle.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      // New tables and columns exist.
      const tables = (handle.sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables).toContain("market_sessions");
      expect(tables).toContain("provider_data_cache");
      expect(tables).not.toContain("data_sync_tasks");
      const jobColumns = (handle.sqlite.query("PRAGMA table_info(historical_sync_jobs)").all() as Array<{ name: string }>).map((r) => r.name);
      for (const column of ["session_date", "task_kind", "requested_mode"]) expect(jobColumns).toContain(column);
      // Existing data preserved.
      expect(handle.sqlite.query("SELECT run_id FROM historical_sync_jobs").all()).toEqual([{ run_id: "run-legacy" }]);
      expect(handle.sqlite.query("SELECT COUNT(*) AS n FROM historical_candles").get()).toEqual({ n: 1 });
      // Legacy occurrence uniqueness (non-session rows) is enforced.
      const insertJob = (runId: string, scheduledFor: number) => handle.sqlite.query(
        `INSERT INTO historical_sync_jobs
          (run_id, config_id, canonical_id, interval, kind, status, requested_from_ms, requested_to_ms,
           scheduled_for_ms, config_snapshot_json, created_at, updated_at)
         VALUES (?, NULL, 'cat:v1|NSE|INDEX|INDEX|CODE:NIFTY', '5m', 'SCHEDULED_INCREMENTAL', 'QUEUED', 1, 2, ?, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`
      ).run(runId, scheduledFor);
      insertJob("run-a", 5000);
      expect(() => insertJob("run-b", 5000)).toThrow(); // same canonical/interval/kind/occurrence
      insertJob("run-c", 6000); // different occurrence is fine
      // Session occurrence uniqueness is (canonical, interval, kind, session, task),
      // independent of the derived due time: a corrected calendar window must not
      // enqueue the same session twice.
      const insertSessionJob = (runId: string, sessionDate: string, taskKind: string, scheduledFor: number) => handle.sqlite.query(
        `INSERT INTO historical_sync_jobs
          (run_id, config_id, canonical_id, interval, kind, status, requested_from_ms, requested_to_ms,
           scheduled_for_ms, session_date, task_kind, config_snapshot_json, created_at, updated_at)
         VALUES (?, NULL, 'cat:v1|NSE|INDEX|INDEX|CODE:NIFTY', '5m', 'SCHEDULED_INCREMENTAL', 'QUEUED', 1, 2, ?, ?, ?, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`
      ).run(runId, scheduledFor, sessionDate, taskKind);
      insertSessionJob("run-s1", "2026-01-05", "EOD", 5000);
      expect(() => insertSessionJob("run-s2", "2026-01-05", "EOD", 9000)).toThrow(); // same session, corrected window
      insertSessionJob("run-s3", "2026-01-06", "EOD", 5000); // different session, same due time is fine
      insertSessionJob("run-s4", "2026-01-05", "INTRADAY", 5000); // different task kind is a different occurrence
      closeDatabaseHandle(handle);

      // Rollback rehearsal: restore the pre-0017 copy into a fresh path and
      // verify it opens at 0016 with no 0017 objects (the active file is not
      // deleted: Windows defers SQLite handle release to GC).
      const rollbackPath = join(dir, "rollback.sqlite");
      cpSync(backupPath, rollbackPath);
      handle = openDatabase({ dbPath: rollbackPath });
      expect(handle.sqlite.query("SELECT COUNT(*) AS n FROM __drizzle_migrations").get()).toEqual({ n: 17 });
      const restoredTables = (handle.sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(restoredTables).not.toContain("market_sessions");
      expect(handle.sqlite.query("SELECT run_id FROM historical_sync_jobs").all()).toEqual([{ run_id: "run-legacy" }]);
      const restoredIntegrity = handle.sqlite.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
      expect(restoredIntegrity.map((r) => Object.values(r)[0])).toEqual(["ok"]);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });
});

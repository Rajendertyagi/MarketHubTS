/**
 * M1 audit guard: runMigrations must fail closed when the drizzle journal
 * is not strictly increasing, has a future-dated entry, or when the
 * applied __drizzle_migrations history is not an exact journal prefix.
 * Temp databases and temp copies of the migrations folder only.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertMigrationJournalValid,
  defaultMigrationsFolder,
  openDatabase,
  runMigrations
} from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

function tamperedFolder(dir: string, mutate: (journal: Journal) => void): string {
  const folder = join(dir, "drizzle-tampered");
  cpSync(defaultMigrationsFolder, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  mutate(journal);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return folder;
}

async function freshHandle(dir: string) {
  return openDatabase({ dbPath: join(dir, "test.sqlite") });
}

describe("migration journal guard (M1)", () => {
  test("future-dated journal entry fails closed before any migration is applied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-journal-future-"));
    const handle = await freshHandle(dir);
    try {
      const folder = tamperedFolder(dir, (j) => {
        j.entries[j.entries.length - 1]!.when = Date.now() + 86_400_000;
      });
      let caught: unknown;
      try {
        runMigrations(handle.db, { migrationsFolder: folder, sqlite: handle.sqlite });
      } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("MIGRATION_JOURNAL_INVALID");
      expect((caught as Error & { code?: string }).code).toBe("MIGRATION_JOURNAL_INVALID");
      const problems = (caught as Error & { problems?: Array<{ check: string }> }).problems ?? [];
      expect(problems.some((p) => p.check === "future_entry")).toBe(true);
      // Fail-closed before migrate(): no migration history was written.
      const has = handle.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'").get();
      expect(has).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("non-strictly-increasing journal fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-journal-order-"));
    const handle = await freshHandle(dir);
    try {
      const folder = tamperedFolder(dir, (j) => {
        j.entries[5]!.when = j.entries[4]!.when;
      });
      expect(() => runMigrations(handle.db, { migrationsFolder: folder, sqlite: handle.sqlite }))
        .toThrow("MIGRATION_JOURNAL_INVALID");
      const has = handle.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'").get();
      expect(has).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("applied history that is not an exact journal prefix fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-journal-prefix-"));
    const handle = await freshHandle(dir);
    try {
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      const before = (handle.sqlite.query("SELECT COUNT(*) AS n FROM __drizzle_migrations").get() as { n: number }).n;
      expect(before).toBeGreaterThan(2);
      // Remove a middle applied migration: the remaining history no longer
      // matches the journal prefix (a gap drizzle would silently skip past).
      handle.sqlite.query(
        "DELETE FROM __drizzle_migrations WHERE rowid = (SELECT rowid FROM __drizzle_migrations ORDER BY created_at ASC LIMIT 1 OFFSET 2)"
      ).run();
      let caught: unknown;
      try {
        runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("MIGRATION_JOURNAL_INVALID");
      const problems = (caught as Error & { problems?: Array<{ check: string }> }).problems ?? [];
      expect(problems.some((p) => p.check === "applied_prefix_mismatch")).toBe(true);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("valid journal migrates fresh and re-runs idempotently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-journal-valid-"));
    const handle = await freshHandle(dir);
    try {
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      const journal = JSON.parse(readFileSync(join(defaultMigrationsFolder, "meta", "_journal.json"), "utf8")) as Journal;
      const applied = (handle.sqlite.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at ASC").all() as Array<{ created_at: number }>).map((r) => Number(r.created_at));
      expect(applied).toEqual(journal.entries.map((e) => e.when));
      expect(() => assertMigrationJournalValid(journal)).not.toThrow();
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("runMigrations emits one repair_pass info event per repair pass when a logger is supplied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-journal-logger-"));
    const handle = await freshHandle(dir);
    try {
      const events: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const logger = { info: (msg: string, meta?: Record<string, unknown>) => { events.push({ msg, meta }); } };
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite, logger });
      const repairEvents = events.filter((e) => e.msg === "repair_pass");
      expect(repairEvents.map((e) => e.meta?.pass)).toEqual([
        "staleDerivativeEmbedCheck",
        "repair0012",
        "repairUpstoxTickSizePaise",
        "repairUpstoxMappingDaResidue",
        "repairIndexIdentityMerge",
        "repairBseStockOptionCleanup",
        "repairDailyCandleAnchors"
      ]);
      for (const e of repairEvents) {
        expect(typeof e.meta?.skipped).toBe("boolean");
        expect("reason" in (e.meta ?? {})).toBe(true);
        // Counts only: no marker payloads or row data are logged.
        expect(e.meta).not.toHaveProperty("marker");
      }
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("assertMigrationJournalValid rejects idx mismatch and future entries directly", () => {
    const base = { entries: [{ idx: 0, when: 1000, tag: "0000_x" }, { idx: 1, when: 2000, tag: "0001_y" }] };
    expect(() => assertMigrationJournalValid(base, 3000)).not.toThrow();
    expect(() => assertMigrationJournalValid({ entries: [{ idx: 7, when: 1000, tag: "0000_x" }] }, 3000)).toThrow("MIGRATION_JOURNAL_INVALID");
    expect(() => assertMigrationJournalValid(base, 1500)).toThrow("MIGRATION_JOURNAL_INVALID");
    expect(() => assertMigrationJournalValid({ entries: [{ idx: 0, when: 2000, tag: "a" }, { idx: 1, when: 2000, tag: "b" }] }, 3000)).toThrow("MIGRATION_JOURNAL_INVALID");
  });
});

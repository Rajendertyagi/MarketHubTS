import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "./schema";

export type MarketHubDb = ReturnType<typeof drizzle<typeof schema>>;

export interface DatabaseHandle {
  db: MarketHubDb;
  sqlite: Database;
  path: string;
  close: () => void;
}

export interface OpenDatabaseOptions {
  dbPath?: string;
  migrate?: boolean;
  migrationsFolder?: string;
}

const packageDir = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(packageDir, "../../..");
export const defaultMigrationsFolder = resolve(packageDir, "../drizzle");

export function resolveDatabasePath(dbPath = process.env.MARKETHUB_DB_PATH ?? "./data/markethub.sqlite"): string {
  if (isAbsolute(dbPath)) return resolve(dbPath);
  return resolve(repoRoot, dbPath);
}

export function openDatabase(options: OpenDatabaseOptions | string = {}): DatabaseHandle {
  const opts: OpenDatabaseOptions = typeof options === "string" ? { dbPath: options } : options;
  const path = resolveDatabasePath(opts.dbPath);
  mkdirSync(dirname(path), { recursive: true });

  const sqlite = new Database(path, { create: true, strict: true });
  try {
    sqlite.exec("PRAGMA journal_mode = WAL;");
    sqlite.exec("PRAGMA foreign_keys = ON;");
    sqlite.exec("PRAGMA synchronous = NORMAL;");
    sqlite.exec("PRAGMA busy_timeout = 5000;");
  } catch (error) {
    try {
      sqlite.close();
    } catch {}
    throw error;
  }

  const db = drizzle({ client: sqlite, schema });
  if (opts.migrate) {
    runMigrations(db, { migrationsFolder: opts.migrationsFolder ?? defaultMigrationsFolder, sqlite });
  }

  return {
    db,
    sqlite,
    path,
    close: () => {
      try {
        sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {}
      sqlite.close();
    }
  };
}

export interface RunMigrationsOptions {
  migrationsFolder?: string;
  sqlite?: Database;
  preflight?: boolean;
}

type MigrationJournalEntry = { idx: number; when: number; tag: string; breakpoints?: boolean };
type MigrationJournal = { version: string; dialect: string; entries: MigrationJournalEntry[] };

function readMigrationJournal(migrationsFolder: string): MigrationJournal {
  const journalPath = resolve(migrationsFolder, "meta/_journal.json");
  if (!existsSync(journalPath)) throw new Error(`Can't find meta/_journal.json file in ${migrationsFolder}`);
  return JSON.parse(readFileSync(journalPath, "utf8")) as MigrationJournal;
}

function isMigrationPending(sqlite: Database, entry: MigrationJournalEntry): boolean {
  const hasTable = sqlite
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
    .get() as { name: string } | null;
  if (!hasTable) return true;
  const last = sqlite
    .query("SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
    .get() as { id: number | null; hash: string; created_at: number | string } | null;
  if (!last) return true;
  return Number(last.created_at) < entry.when;
}

function isIsoUtc(value: string | null | undefined): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  const t = Date.parse(value);
  if (Number.isNaN(t)) return false;
  // Accept ISO-8601 datetime strings used by contracts; Date.parse is permissive but adequate for preflight guard.
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value);
}

function preflight0008(sqlite: Database): void {
  const hasMappings = sqlite
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='provider_instrument_mappings'")
    .get() as { name: string } | null;
  if (!hasMappings) return;

  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const dupCurrent = sqlite.query(`
    SELECT provider, native_identifier, COUNT(*) as c
    FROM provider_instrument_mappings
    WHERE valid_to IS NULL
    GROUP BY provider, native_identifier
    HAVING COUNT(*) > 1
    LIMIT 50
  `).all() as Array<{ provider: string; native_identifier: string; c: number }>;
  for (const row of dupCurrent) {
    problems.push({ check: "duplicate_current", detail: { provider: row.provider, nativeIdentifier: row.native_identifier, count: row.c } });
  }

  const rows = sqlite.query(`
    SELECT id, provider, native_identifier, canonical_id, status, valid_from, valid_to, created_at, updated_at
    FROM provider_instrument_mappings
  `).all() as Array<{ id: number; provider: string; native_identifier: string; canonical_id: string; status: string; valid_from: string | null; valid_to: string | null; created_at: string | null; updated_at: string | null }>;

  const allowedStatus = new Set(["ACTIVE", "INACTIVE", "REMOVED", "UNKNOWN"]);
  const canonicalIds = new Set((sqlite.query("SELECT canonical_id FROM canonical_instruments").all() as Array<{ canonical_id: string }>).map((r) => r.canonical_id));

  for (const row of rows) {
    const ref = { id: row.id, provider: row.provider, nativeIdentifier: row.native_identifier };
    if (!allowedStatus.has(row.status)) problems.push({ check: "invalid_status", detail: { ...ref, status: row.status } });
    if (!row.canonical_id || !canonicalIds.has(row.canonical_id)) problems.push({ check: "missing_canonical", detail: { ...ref, canonicalId: row.canonical_id } });
    if (row.created_at == null || !isIsoUtc(row.created_at)) problems.push({ check: "invalid_created_at", detail: { ...ref, createdAt: row.created_at } });
    if (row.updated_at == null || !isIsoUtc(row.updated_at)) problems.push({ check: "invalid_updated_at", detail: { ...ref, updatedAt: row.updated_at } });
    if (row.valid_from != null && !isIsoUtc(row.valid_from)) problems.push({ check: "invalid_valid_from", detail: { ...ref, validFrom: row.valid_from } });
    if (row.valid_to != null && !isIsoUtc(row.valid_to)) problems.push({ check: "invalid_valid_to", detail: { ...ref, validTo: row.valid_to } });
    const effectiveStart = row.valid_from ?? row.created_at;
    if (effectiveStart == null || !isIsoUtc(effectiveStart)) problems.push({ check: "invalid_effective_start", detail: { ...ref, validFrom: row.valid_from, createdAt: row.created_at } });
    if (row.valid_to != null && isIsoUtc(row.valid_to) && effectiveStart != null && isIsoUtc(effectiveStart) && row.valid_to <= effectiveStart) {
      problems.push({ check: "invalid_interval", detail: { ...ref, validFrom: row.valid_from, validTo: row.valid_to, effectiveStart } });
    }
  }

  if (problems.length > 0) {
    const err = new Error(`MIGRATION_0008_VALIDATION_FAILED: ${problems.length} issue(s)`);
    (err as any).code = "MIGRATION_0008_VALIDATION_FAILED";
    (err as any).problems = problems;
    throw err;
  }
}

export function runMigrations(db: MarketHubDb, migrationsFolder?: string): void;
export function runMigrations(db: MarketHubDb, opts: RunMigrationsOptions): void;
export function runMigrations(db: MarketHubDb, migrationsFolderOrOpts: string | RunMigrationsOptions = defaultMigrationsFolder): void {
  const opts: RunMigrationsOptions = typeof migrationsFolderOrOpts === "string" ? { migrationsFolder: migrationsFolderOrOpts } : migrationsFolderOrOpts;
  const migrationsFolder = opts.migrationsFolder ?? defaultMigrationsFolder;
  const preflight = opts.preflight !== false;
  if (!existsSync(migrationsFolder)) {
    throw new Error(`Migrations folder not found: ${migrationsFolder}`);
  }
  const journal = readMigrationJournal(migrationsFolder);
  const entry0008 = journal.entries.find((e) => e.tag.startsWith("0008_"));
  if (entry0008) {
    const sqlite = opts.sqlite;
    if (!sqlite) {
      throw Object.assign(
        new Error("MIGRATION_0008_PREFLIGHT_CONNECTION_REQUIRED: sqlite handle required to determine 0008 pending state"),
        { code: "MIGRATION_0008_PREFLIGHT_CONNECTION_REQUIRED" }
      );
    }
    if (isMigrationPending(sqlite, entry0008)) {
      if (!preflight) {
        throw Object.assign(
          new Error("MIGRATION_0008_PREFLIGHT_REQUIRED: 0008 preflight cannot be skipped while pending"),
          { code: "MIGRATION_0008_PREFLIGHT_REQUIRED" }
        );
      }
      preflight0008(sqlite);
    }
  }
  migrate(db, { migrationsFolder });
}

export function checkDatabase(sqlite: Database): "ok" | "error" {
  try {
    const row = sqlite.query("SELECT 1 as ok").get() as { ok: number } | null;
    return row?.ok === 1 ? "ok" : "error";
  } catch {
    return "error";
  }
}

export function getDatabaseInfo(sqlite: Database): { ok: boolean; journalMode?: string; foreignKeys?: number } {
  try {
    const okRow = sqlite.query("SELECT 1 as ok").get() as { ok: number } | null;
    const journal = sqlite.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
    const fk = sqlite.query("PRAGMA foreign_keys").get() as { foreign_keys?: number } | null;
    const info: { ok: boolean; journalMode?: string; foreignKeys?: number } = { ok: okRow?.ok === 1 };
    if (journal?.journal_mode !== undefined) info.journalMode = journal.journal_mode;
    if (fk?.foreign_keys !== undefined) info.foreignKeys = fk.foreign_keys;
    return info;
  } catch {
    return { ok: false };
  }
}

export { schema };
export { SqliteCatalogRepository } from "./repositories/catalog";
export { CandleRepository } from "./repositories/candles";
export type { UpsertCandlesOptions, UpsertCandlesResult } from "./repositories/candles";
export { SnapshotRepository } from "./repositories/snapshots";
export { McpActivityRepository } from "./repositories/mcp-activity";
export type { ActivityStartOutcome, ActivityCompleteOutcome } from "./repositories/mcp-activity";
export { AppSettings, RETENTION_SETTINGS_KEY } from "./app-settings";
export type { RetentionReadResult } from "./app-settings";
export { SqliteCredentialStore, resolveCredentialKeyPath } from "./credentials";
export { SqliteProviderSettings, PROVIDER_SETTING_KEYS } from "./provider-settings";
export { SqliteProviderAuthStateStore } from "./provider-auth-states";
export { SqliteSubscriptionRepository, STREAMING_GENERATION_KEY } from "./subscriptions";

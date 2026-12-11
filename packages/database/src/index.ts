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

function preflight0009(sqlite: Database): void {
  const hasInstruments = sqlite
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='canonical_instruments'")
    .get() as { name: string } | null;
  if (!hasInstruments) return;

  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const normIndex = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const rows = sqlite.query(`
    SELECT canonical_id, identity_key, exchange, canonical_symbol
    FROM canonical_instruments WHERE instrument_category = 'INDEX'
  `).all() as Array<{ canonical_id: string; identity_key: string; exchange: string; canonical_symbol: string }>;
  const nonIndexKeys = new Set(
    (sqlite.query("SELECT identity_key FROM canonical_instruments WHERE instrument_category <> 'INDEX'").all() as Array<{ identity_key: string }>).map((r) => r.identity_key)
  );
  const byNewKey = new Map<string, string>();
  for (const row of rows) {
    if (!/^[A-Za-z0-9]+$/.test(row.canonical_symbol.trim())) {
      problems.push({ check: "unclean_index_symbol", detail: { canonicalId: row.canonical_id, canonicalSymbol: row.canonical_symbol } });
      continue;
    }
    const newKey = `v1|${row.exchange}|INDEX|INDEX|CODE:${normIndex(row.canonical_symbol)}`;
    const group = `${row.exchange}|${normIndex(row.canonical_symbol)}`;
    const prior = byNewKey.get(newKey);
    if (prior !== undefined && prior !== group) {
      problems.push({ check: "identity_collision", detail: { newKey, groups: [prior, group] } });
    } else {
      byNewKey.set(newKey, group);
    }
    if (nonIndexKeys.has(newKey)) {
      problems.push({ check: "identity_collision_non_index", detail: { newKey, canonicalId: row.canonical_id } });
    }
  }
  if (problems.length > 0) {
    const err = new Error(`MIGRATION_0009_VALIDATION_FAILED: ${problems.length} issue(s)`);
    (err as any).code = "MIGRATION_0009_VALIDATION_FAILED";
    (err as any).problems = problems;
    throw err;
  }
}

/**
 * 0009 companion step (idempotent repair pass after the SQL merge, when
 * stale derivative embeds are detected):
 * derivative canonical IDs embed their underlying index ID, so merging index
 * identities (SQL) would strand derivative PKs embedding old underlying IDs
 * and collide on the natural unique key at next refresh. Rewrite derivative
 * IDs to embed the NEW underlying ID first, deduping contracts that converge.
 * All FK-cascade tables follow the instrument PK update; plain-text tables
 * (candles/notes/subscriptions/sync configs) are remapped explicitly.
 */
function rewriteDerivativeIds0009(sqlite: Database): void {
  // Fresh DBs reach this before any tables exist (0009 pending path): no-op.
  const hasInstruments = sqlite
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='canonical_instruments'")
    .get() as { name: string } | null;
  const hasDerivs = sqlite
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='derivative_contracts'")
    .get() as { name: string } | null;
  if (!hasInstruments || !hasDerivs) return;
  const normIndex = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const idxRows = sqlite.query(`
    SELECT canonical_id, exchange, canonical_symbol, exchange_security_id
    FROM canonical_instruments WHERE instrument_category = 'INDEX'
  `).all() as Array<{ canonical_id: string; exchange: string; canonical_symbol: string; exchange_security_id: string | null }>;
  if (idxRows.length === 0) return;
  const groups = new Map<string, typeof idxRows>();
  for (const r of idxRows) {
    const g = `${r.exchange}|${normIndex(r.canonical_symbol)}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(r);
  }
  const oldToNew = new Map<string, string>();
  const survivorOldByNew = new Map<string, string>();
  for (const [g, rows] of groups) {
    const survivor = [...rows].sort((a, b) =>
      (a.exchange_security_id === null ? 1 : 0) - (b.exchange_security_id === null ? 1 : 0) ||
      a.canonical_id.localeCompare(b.canonical_id))[0]!;
    const newId = `cat:v1|${g.split("|")[0]}|INDEX|INDEX|CODE:${g.split("|")[1]}`;
    survivorOldByNew.set(newId, survivor.canonical_id);
    for (const r of rows) oldToNew.set(r.canonical_id, newId);
  }
  const derivs = sqlite.query(`
    SELECT ci.canonical_id, ci.identity_key, ci.underlying_canonical_id AS root_underlying_canonical_id, dc.underlying_canonical_id
    FROM canonical_instruments ci JOIN derivative_contracts dc ON dc.canonical_id = ci.canonical_id
  `).all() as Array<{ canonical_id: string; identity_key: string; root_underlying_canonical_id: string | null; underlying_canonical_id: string }>;
  // Derivative IDs embed the underlying index ID as a pipe-delimited segment.
  // Resolve the target underlying from the embedded segment first (pre-merge
  // DBs), falling back to the FK column (post-merge DBs with stale embeds).
  // Derivative identity embeds the underlying ID uppercased (norm() in
  // computeIdentityKey), so matching must be case-insensitive.
  const EMBEDDED = /^(cat:v1\|[^|]+\|[^|]+\|[^|]+\|)(cat:v1\|[^|]+\|[^|]+\|[^|]+\|CODE:[^|]+)(\|.*)$/i;
  const EMBEDDED_KEY = /^(v1\|[^|]+\|[^|]+\|[^|]+\|)(cat:v1\|[^|]+\|[^|]+\|[^|]+\|CODE:[^|]+)(\|.*)$/i;
  const oldToNewUpper = new Map<string, string>();
  for (const [k, v] of oldToNew) oldToNewUpper.set(k.toUpperCase(), v);
  type DerivRow = (typeof derivs)[number] & { embedded: string; target: string; newId: string; newKey: string };
  const affected: DerivRow[] = [];
  for (const d of derivs) {
    const m = EMBEDDED.exec(d.canonical_id);
    if (!m) continue;
    const embedded = m[2]!;
    const target = oldToNewUpper.get(embedded.toUpperCase()) ?? oldToNew.get(d.underlying_canonical_id) ?? d.underlying_canonical_id;
    // Importer format embeds the underlying ID uppercased (norm()); only a
    // genuinely different underlying ID (or a stale root column) is stale.
    const targetUpper = target.toUpperCase();
    const newId = m[1]! + targetUpper + m[3]!;
    if (newId === d.canonical_id && d.root_underlying_canonical_id === target) continue;
    const km = EMBEDDED_KEY.exec(d.identity_key);
    const newKey = km ? km[1]! + targetUpper + km[3]! : d.identity_key.split(embedded).join(targetUpper);
    affected.push({ ...d, embedded, target, newId, newKey });
  }
  if (affected.length === 0) return;

  const byNewId = new Map<string, DerivRow[]>();
  for (const d of affected) {
    if (!byNewId.has(d.newId)) byNewId.set(d.newId, []);
    byNewId.get(d.newId)!.push(d);
  }

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const plainTables: Array<{ table: string; keyCols: string[] }> = [
      { table: "historical_candles", keyCols: ["interval", "ts_ms"] },
      { table: "candle_range_notes", keyCols: ["interval", "provider", "range_start_ms", "kind"] },
      { table: "streaming_subscriptions", keyCols: [] },
      { table: "historical_sync_configs", keyCols: ["interval"] }
    ];
    for (const [newId, rows] of byNewId) {
      const survivor = rows.find((r) => r.embedded.toUpperCase() === r.target.toUpperCase()) ??
        rows.find((r) => survivorOldByNew.get(r.target) === r.underlying_canonical_id) ?? rows[0]!;
      const survivorNewKey = survivor.newKey;
      // Move survivor plain-text rows to the final ID first so duplicate
      // dedupe below can detect PK collisions against them.
      for (const { table } of plainTables) {
        sqlite.query(`UPDATE ${table} SET canonical_id = ? WHERE canonical_id = ?`).run(newId, survivor.canonical_id);
      }
      for (const dup of rows) {
        if (dup === survivor) continue;
        // Remap plain-text references from the duplicate derivative to the
        // survivor's final ID, deleting rows that would collide on PK.
        for (const { table, keyCols } of plainTables) {
          const where = keyCols.length
            ? `EXISTS (SELECT 1 FROM ${table} t2 WHERE t2.canonical_id = ? AND ${keyCols.map((c) => `t2.${c} = ${table}.${c}`).join(" AND ")})`
            : `EXISTS (SELECT 1 FROM ${table} t2 WHERE t2.canonical_id = ?)`;
          sqlite.query(`DELETE FROM ${table} WHERE canonical_id = ? AND ${where}`)
            .run(dup.canonical_id, newId);
          sqlite.query(`UPDATE ${table} SET canonical_id = ? WHERE canonical_id = ?`).run(newId, dup.canonical_id);
        }
        // FK tables: move mappings/aliases/history to the survivor derivative
        // (its PK becomes newId below; update to survivor's CURRENT id first).
        sqlite.query("UPDATE provider_instrument_mappings SET canonical_id = ? WHERE canonical_id = ?").run(survivor.canonical_id, dup.canonical_id);
        sqlite.query("DELETE FROM instrument_aliases WHERE canonical_id = ? AND EXISTS (SELECT 1 FROM instrument_aliases a2 WHERE a2.canonical_id = ? AND a2.alias_normalized = instrument_aliases.alias_normalized AND a2.alias_type = instrument_aliases.alias_type AND a2.source = instrument_aliases.source AND a2.exchange_scope = instrument_aliases.exchange_scope AND a2.segment_scope = instrument_aliases.segment_scope)").run(dup.canonical_id, survivor.canonical_id);
        sqlite.query("UPDATE instrument_aliases SET canonical_id = ? WHERE canonical_id = ?").run(survivor.canonical_id, dup.canonical_id);
        sqlite.query("UPDATE instrument_identifier_history SET canonical_id = ? WHERE canonical_id = ?").run(survivor.canonical_id, dup.canonical_id);
        sqlite.query("DELETE FROM derivative_contracts WHERE canonical_id = ?").run(dup.canonical_id);
        sqlite.query("DELETE FROM canonical_instruments WHERE canonical_id = ?").run(dup.canonical_id);
      }
      // Rewrite the survivor derivative PK + identity key (FK cascades carry
      // derivative_contracts/mappings/aliases/history to the new ID). The root
      // underlying_canonical_id column has no FK cascade - remap it explicitly.
      sqlite.query("UPDATE canonical_instruments SET canonical_id = ?, identity_key = ?, underlying_canonical_id = ? WHERE canonical_id = ?")
        .run(newId, survivorNewKey, survivor.target, survivor.canonical_id);
    }
    sqlite.exec("COMMIT");
  } catch (e) {
    sqlite.exec("ROLLBACK");
    throw e;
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
  const entry0009 = journal.entries.find((e) => e.tag.startsWith("0009_"));
  if (entry0009) {
    const sqlite = opts.sqlite;
    if (!sqlite) {
      throw Object.assign(
        new Error("MIGRATION_0009_PREFLIGHT_CONNECTION_REQUIRED: sqlite handle required to determine 0009 pending state"),
        { code: "MIGRATION_0009_PREFLIGHT_CONNECTION_REQUIRED" }
      );
    }
    if (isMigrationPending(sqlite, entry0009)) {
      if (!preflight) {
        throw Object.assign(
          new Error("MIGRATION_0009_PREFLIGHT_REQUIRED: 0009 preflight cannot be skipped while pending"),
          { code: "MIGRATION_0009_PREFLIGHT_REQUIRED" }
        );
      }
      preflight0009(sqlite);
      // NOTE: derivative-ID rewrite runs AFTER migrate() (repair pass below),
      // never before: pre-rewriting root underlying IDs to not-yet-existing
      // index IDs would leave a dangling reference if the process died
      // between the JS commit and the SQL merge. Post-merge state is always
      // FK-consistent; stale embeds are repaired idempotently.
    }
  }
  migrate(db, { migrationsFolder });
  // Repair pass for DBs that already applied 0009 before the derivative-ID
  // rewrite existed: derivative IDs embedding a stale underlying ID are
  // rewritten idempotently (no-op when none are stale).
  if (preflight && opts.sqlite) {
    const hasDerivs = opts.sqlite
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='derivative_contracts'")
      .get() as { name: string } | null;
    const hasInstruments = opts.sqlite
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='canonical_instruments'")
      .get() as { name: string } | null;
    if (hasDerivs && hasInstruments) {
      const stale = opts.sqlite.query(`
        SELECT 1 FROM derivative_contracts dc
        JOIN canonical_instruments ci ON ci.canonical_id = dc.canonical_id
        WHERE instr(upper(ci.canonical_id), upper(dc.underlying_canonical_id)) = 0
           OR ci.underlying_canonical_id <> dc.underlying_canonical_id LIMIT 1
      `).get();
      if (stale) rewriteDerivativeIds0009(opts.sqlite);
    }
  }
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
export {
  DEFAULT_TAXONOMY_SEED_PATH,
  SUPPORTED_TAXONOMY_SEED_VERSION,
  TAXONOMY_SEED_META_KEYS,
  TaxonomySeedError,
  assertSchemaCurrent,
  computeTaxonomySeedChecksum,
  importTaxonomySeed,
  importTaxonomySeedFromFile,
  loadTaxonomySeedFile,
  parseTaxonomySeed
} from "./taxonomy-seed";
export type {
  TaxonomySeedAlias,
  TaxonomySeedEntry,
  TaxonomySeedFile,
  TaxonomySeedImportOptions,
  TaxonomySeedImportResult
} from "./taxonomy-seed";
export { loadTaxonomySnapshot, computeTaxonomySnapshotHash } from "./taxonomy-snapshot";
export {
  MAPPING_TRANSITION_META_KEYS,
  MappingTransitionApplyError,
  loadPendingMappingTransitions,
  applyMappingTransitionDescriptor,
  assertMappingTransitionTablesPresent,
  loadUpstoxMasterRows,
  generateMappingTransitionDescriptorFromMaster
} from "./mapping-transitions";
export type {
  MappingTransitionApplyResult,
  MappingTransitionApplyOptions
} from "./mapping-transitions";
export {
  ExpiryRetirementGenerationError,
  assertExpiryRetirementTablesPresent,
  generateExpiryRetirementDescriptorFromMaster
} from "./expiry-retirements";

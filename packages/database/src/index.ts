import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normIndexCode } from "@markethub/market-core";
import { repairDailyCandleAnchors } from "./candle-anchor-repair";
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
  fyersMasterDir?: string;
  fyersMasters?: Partial<Record<FyersMasterKey, unknown>>;
  fyersMasterExpectedHashes?: Partial<Record<FyersMasterKey, string>>;
  repair0012?: Repair0012Options | false;
  repairUpstoxTickSize?: UpstoxTickSizeCorrectionOptions | false;
  repairUpstoxMappingDaResidue?: UpstoxMappingDaResidueCleanupOptions | false;
  repairIndexIdentityMerge?: IndexIdentityMergeOptions | false;
  repairBseStockOptionCleanup?: BseStockOptionCleanupOptions | false;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void };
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
    sqlite.exec("PRAGMA cache_size = -64000;");
    sqlite.exec("PRAGMA busy_timeout = 5000;");
  } catch (error) {
    try {
      sqlite.close();
    } catch {}
    throw error;
  }

  const db = drizzle({ client: sqlite, schema });
  if (opts.migrate) {
    runMigrations(db, {
      migrationsFolder: opts.migrationsFolder ?? defaultMigrationsFolder,
      sqlite,
      ...(opts.fyersMasterDir !== undefined ? { fyersMasterDir: opts.fyersMasterDir } : {}),
      ...(opts.fyersMasters !== undefined ? { fyersMasters: opts.fyersMasters } : {}),
      ...(opts.fyersMasterExpectedHashes !== undefined ? { fyersMasterExpectedHashes: opts.fyersMasterExpectedHashes } : {}),
      ...(opts.repair0012 !== undefined ? { repair0012: opts.repair0012 } : {}),
      ...(opts.repairUpstoxTickSize !== undefined ? { repairUpstoxTickSize: opts.repairUpstoxTickSize } : {}),
      ...(opts.repairUpstoxMappingDaResidue !== undefined ? { repairUpstoxMappingDaResidue: opts.repairUpstoxMappingDaResidue } : {}),
      ...(opts.repairIndexIdentityMerge !== undefined ? { repairIndexIdentityMerge: opts.repairIndexIdentityMerge } : {}),
      ...(opts.repairBseStockOptionCleanup !== undefined ? { repairBseStockOptionCleanup: opts.repairBseStockOptionCleanup } : {}),
      ...(opts.logger !== undefined ? { logger: opts.logger } : {})
    });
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
  /**
   * Optional structured logger for startup repair-pass outcomes. When
   * provided, runMigrations emits one `repair_pass` info event per repair
   * pass (stale-embed check/0012/tick/DA-residue/F1a/F2) with
   * skipped/reason and counts only (never row data or marker payloads).
   * Absent = silent (library default).
   */
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void };
  fyersMasterDir?: string;
  fyersMasters?: Partial<Record<FyersMasterKey, unknown>>;
  fyersMasterExpectedHashes?: Partial<Record<FyersMasterKey, string>>;
  repair0012?: Repair0012Options | false;
  repairUpstoxTickSize?: UpstoxTickSizeCorrectionOptions | false;
  repairUpstoxMappingDaResidue?: UpstoxMappingDaResidueCleanupOptions | false;
  repairIndexIdentityMerge?: IndexIdentityMergeOptions | false;
  repairBseStockOptionCleanup?: BseStockOptionCleanupOptions | false;
}

type MigrationJournalEntry = { idx: number; when: number; tag: string; breakpoints?: boolean };
type MigrationJournal = { version: string; dialect: string; entries: MigrationJournalEntry[] };

function readMigrationJournal(migrationsFolder: string): MigrationJournal {
  const journalPath = resolve(migrationsFolder, "meta/_journal.json");
  if (!existsSync(journalPath)) throw new Error(`Can't find meta/_journal.json file in ${migrationsFolder}`);
  return JSON.parse(readFileSync(journalPath, "utf8")) as MigrationJournal;
}

/**
 * Fail-closed journal guard (M1 audit): drizzle only applies entries whose
 * `when` is greater than the last applied `created_at`, so a future-dated
 * or non-monotonic journal entry can silently skip a later migration.
 * The journal must be strictly increasing by `when`, idx must match the
 * entry position, and no entry may be dated in the future.
 */
export function assertMigrationJournalValid(journal: MigrationJournal, nowMs: number = Date.now()): void {
  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const entries = (journal as MigrationJournal)?.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    problems.push({ check: "empty_journal", detail: {} });
  } else {
    let prevWhen: number | null = null;
    entries.forEach((entry, i) => {
      const ref = { position: i, idx: entry?.idx ?? null, tag: entry?.tag ?? null, when: entry?.when ?? null };
      if (!entry || !Number.isFinite(entry.when) || !Number.isInteger(entry.when) || entry.when <= 0) {
        problems.push({ check: "invalid_when", detail: ref });
      } else {
        if (entry.idx !== i) problems.push({ check: "idx_mismatch", detail: ref });
        if (prevWhen !== null && entry.when <= prevWhen) {
          problems.push({ check: "not_strictly_increasing", detail: { ...ref, previousWhen: prevWhen } });
        }
        if (entry.when > nowMs) {
          problems.push({ check: "future_entry", detail: { ...ref, nowMs } });
        }
        prevWhen = entry.when;
      }
    });
  }
  if (problems.length > 0) {
    const err = new Error(`MIGRATION_JOURNAL_INVALID: ${problems.length} issue(s)`);
    (err as Error & { code?: string; problems?: unknown }).code = "MIGRATION_JOURNAL_INVALID";
    (err as Error & { code?: string; problems?: unknown }).problems = problems;
    throw err;
  }
}

/**
 * Fail-closed applied-history guard: the timestamps already recorded in
 * `__drizzle_migrations` must be an exact prefix of the journal (in
 * order). A gap, substitution, reordering, or extra applied migration
 * means drizzle's `folderMillis > last applied` rule could skip or
 * misapply entries, so startup stops before any migration runs.
 */
export function assertAppliedMigrationsMatchJournalPrefix(sqlite: Database, journal: MigrationJournal): void {
  const hasTable = sqlite
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
    .get() as { name: string } | null;
  if (!hasTable) return;
  const applied = (sqlite
    .query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at ASC, id ASC")
    .all() as Array<{ created_at: number | string }>).map((r) => Number(r.created_at));
  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  if (applied.length > journal.entries.length) {
    problems.push({ check: "applied_exceeds_journal", detail: { applied: applied.length, journal: journal.entries.length } });
  }
  const n = Math.min(applied.length, journal.entries.length);
  for (let i = 0; i < n; i++) {
    if (applied[i] !== journal.entries[i]!.when) {
      problems.push({
        check: "applied_prefix_mismatch",
        detail: { position: i, tag: journal.entries[i]!.tag, expectedWhen: journal.entries[i]!.when, actualWhen: applied[i] }
      });
    }
  }
  if (problems.length > 0) {
    const err = new Error(`MIGRATION_JOURNAL_INVALID: applied migration history does not match journal prefix (${problems.length} issue(s))`);
    (err as Error & { code?: string; problems?: unknown }).code = "MIGRATION_JOURNAL_INVALID";
    (err as Error & { code?: string; problems?: unknown }).problems = problems;
    throw err;
  }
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

/**
 * 0012 companion repair (forward-only, startup-idempotent):
 * migration 0009 merged INDEX identities but its derivative-ID rewrite
 * only saw rows that already had a derivative_contracts row (JOIN gate).
 * 13,849 FYERS INDEX_OPTION canonicals were left contract-less with a
 * dangling root underlying_canonical_id (old numeric-code INDEX ids).
 * This pass, run on EVERY startup after migrate() (not gated by the
 * drizzle journal) and gated by its own app_meta marker written in the
 * same transaction, merges each stale row into its Upstox survivor when
 * one exists (COLLIDE, 12,377 in the approved snapshot) or renames it
 * and reconstructs its contract from the pinned FYERS master (FREE,
 * 1,472). Detection is by dangling root underlying, never by the
 * derivative_contracts JOIN. Fail-closed: any validation problem,
 * master hash mismatch, or invariant breach aborts with no writes.
 * Count guard is fail-closed by default: without an explicit
 * expectedSnapshot override, ALL counts (base canonicals/contracts/
 * mappings/history plus derived stale/collide/free) must match
 * APPROVED_0012_SNAPSHOT exactly; deviation is allowed only via an
 * explicit expectedSnapshot, which is an explicit acknowledgement
 * that the database may deviate from the approved snapshot (only the
 * fields provided in the override are enforced). Injected masters
 * (fyersMasters) likewise fail closed: every needed master requires
 * an explicit expected SHA-256 over its JSON.stringify payload bytes.
 */
export const MIGRATION_0012_MARKER_KEY = "migration_0012_fyers_index_repair";

export const APPROVED_0012_SNAPSHOT = {
  stale: 13849,
  collide: 12377,
  free: 1472,
  canonicals: 110617,
  contracts: 96393,
  mappings: 145684,
  history: 147297
} as const;

export const PINNED_FYERS_MASTER_HASHES = {
  NSE_FO: "e52187af3f6975827edf67d97c93b8340d800f58d6be550a14ce435aab19a961",
  BSE_FO: "74ab6e920dc060dc731f9d0baa03d723ef47a06e7e335d51a742adbfe1567dce",
  NSE_CM: "644f10ddd2285fab2fb680f06d09a96296aba3ed2b34149b3a6ba2310a3c2fad",
  BSE_CM: "2f28195e2ef78422c638fca22531f280daf2aa3e95cd611d7945fc6954768405"
} as const;

export type FyersMasterKey = keyof typeof PINNED_FYERS_MASTER_HASHES;

const FYERS_MASTER_FILES: Record<FyersMasterKey, string[]> = {
  NSE_FO: ["fyers_NSE_FO.json"],
  BSE_FO: ["fyers_BSE_FO.json"],
  NSE_CM: ["fyers_nse_cm.json", "fyers_NSE_CM.json"],
  BSE_CM: ["fyers_BSE_CM.json"]
};

export interface Repair0012ExpectedSnapshot {
  stale?: number;
  collide?: number;
  free?: number;
  canonicals?: number;
  contracts?: number;
  mappings?: number;
  history?: number;
}

export interface Repair0012Options {
  fyersMasterDir?: string;
  /**
   * Injected master payloads (library/test use). Fail-closed: every
   * needed master must be present and carry an explicit expected
   * SHA-256 in fyersMasterExpectedHashes, verified over the
   * JSON.stringify bytes of the injected payload. The pinned file
   * hashes do not apply in this mode (file bytes differ from
   * re-serialized JSON bytes).
   */
  fyersMasters?: Partial<Record<FyersMasterKey, unknown>>;
  fyersMasterExpectedHashes?: Partial<Record<FyersMasterKey, string>>;
  /**
   * Explicit acknowledgement that this database may deviate from
   * APPROVED_0012_SNAPSHOT. When absent, the repair fails closed
   * unless all base and derived counts match the approved snapshot
   * exactly. When present, only the provided fields are enforced.
   */
  expectedSnapshot?: Repair0012ExpectedSnapshot;
  now?: string;
  /**
   * Test/ops hook invoked inside the transaction after all merge updates
   * and before in-transaction invariants/marker insert. Throwing rolls
   * back the whole repair (used to prove rollback on forced failure).
   */
  beforeCommit?: () => void;
}

export interface Repair0012Result {
  skipped: boolean;
  reason: string | null;
  stale: number;
  collide: number;
  free: number;
  marker: unknown;
  masterHashes: Record<string, string>;
  plainTextRemapped: Record<string, number>;
  plainTextDeduped: Record<string, number>;
  mappingsMoved: number;
  historyMoved: number;
  historyDeduped: number;
  aliasesMoved: number;
  aliasesDeduped: number;
  /** Alias rows with differing data merged into the survivor (not exact duplicates). */
  aliasesMerged: number;
  /** Plain-text rows explicitly reconciled into the survivor before PK dedupe (streaming/historical-sync). */
  plainTextReconciled: Record<string, number>;
  /** provider_mapping_transitions rows whose evidence_json canonical IDs were rewritten. */
  transitionEvidenceRewritten: number;
  survivorDisagreements: {
    byField: Record<string, number>;
    byFieldNote: Record<string, number>;
    rowsWithDisagreements: number;
    masterMissingRows: number;
  };
}

type Row0012 = Record<string, unknown>;

function tableExists0012(sqlite: Database, name: string): boolean {
  const row = sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) as { name: string } | null | undefined;
  return row !== null && row !== undefined;
}

function countTable0012(sqlite: Database, name: string): number {
  if (!tableExists0012(sqlite, name)) return 0;
  const row = sqlite.query(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number } | null;
  return row?.n ?? 0;
}

function runChanges0012(sqlite: Database, sql: string, params: unknown[]): number {
  const result = sqlite.query(sql).run(...(params as never[])) as unknown as { changes?: number } | null;
  return typeof result?.changes === "number" ? result.changes : 0;
}

/** Deterministic transition id, mirroring market-core computeMappingTransitionId. */
function computeTransitionId0012(provider: string, nativeIdentifier: string, oldCanonicalId: string, newCanonicalId: string): string {
  const hex = createHash("sha256").update(`${provider}|${nativeIdentifier}|${oldCanonicalId}|${newCanonicalId}`, "utf8").digest("hex");
  return `sha256:${hex.slice(0, 32)}`;
}

/**
 * Recursively rewrite canonical IDs inside parsed evidence JSON: any
 * string exactly equal to oldId, or containing oldId as a substring, is
 * rewritten to targetId. Returns the rewritten value and whether it changed.
 */
function rewriteEvidenceValue0012(value: unknown, oldId: string, targetId: string): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    if (value === oldId) return { value: targetId, changed: true };
    if (value.includes(oldId)) return { value: value.split(oldId).join(targetId), changed: true };
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const r = rewriteEvidenceValue0012(v, oldId, targetId);
      if (r.changed) changed = true;
      return r.value;
    });
    return { value: out, changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = rewriteEvidenceValue0012(v, oldId, targetId);
      if (r.changed) changed = true;
      out[k] = r.value;
    }
    return { value: out, changed };
  }
  return { value, changed: false };
}

function decNumber0012(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function decInt0012(v: unknown): number | null {
  const n = decNumber0012(v);
  return n === null ? null : Math.trunc(n);
}

function normalizeDecString0012(s: string): string {
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  return String(n);
}

function decString0012(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? normalizeDecString0012(String(v)) : null;
  if (typeof v === "string") {
    const t = v.trim();
    if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) return null;
    return normalizeDecString0012(t);
  }
  return null;
}

function expiryDateFromMaster0012(v: unknown): string | null {
  const n = decNumber0012(v);
  if (n === null) return null;
  const ts = Math.trunc(n);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts * 1000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function observedAtFromLastUpdate0012(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.000Z`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s)) return s;
  return null;
}

interface StaleIdentity0012 {
  exchange: string;
  segment: string;
  category: string;
  oldCode: string;
  expiry: string;
  strike: string;
  optionType: string;
}

function parseStaleIdentity0012(oldId: string): { info: StaleIdentity0012 | null; errors: string[] } {
  const parts = oldId.split("|");
  const errors: string[] = [];
  if (parts.length !== 12) return { info: null, errors: [`expected 12 pipe parts, got ${parts.length}`] };
  if (parts[0] !== "cat:v1") errors.push(`part0 != cat:v1: ${parts[0]}`);
  if (parts[4] !== "CAT:V1") errors.push(`part4 != CAT:V1: ${parts[4]}`);
  if (!parts[8]!.startsWith("CODE:")) errors.push(`part8 not CODE:: ${parts[8]}`);
  if (parts[5] !== parts[1]) errors.push(`embedded exchange ${parts[5]} != exchange ${parts[1]}`);
  if (parts[6] !== "INDEX" || parts[7] !== "INDEX") errors.push(`embedded underlying not INDEX|INDEX: ${parts[6]}|${parts[7]}`);
  if (errors.length > 0) return { info: null, errors };
  return {
    info: {
      exchange: parts[1]!,
      segment: parts[2]!,
      category: parts[3]!,
      oldCode: parts[8]!.slice(5),
      expiry: parts[9]!,
      strike: parts[10]!,
      optionType: parts[11]!
    },
    errors
  };
}

function replaceEmbedded0012(old: string, newUnderlying: string): string | null {
  const parts = old.split("|");
  // Embedded marker is the CAT:V1 segment at index 4; index 0 is the
  // "cat:v1" prefix, which uppercases to the same string — skip it.
  const idx = parts.findIndex((p, i) => i > 0 && p.toUpperCase() === "CAT:V1");
  if (idx < 0) return null;
  return [...parts.slice(0, idx), ...newUnderlying.toUpperCase().split("|"), ...parts.slice(idx + 5)].join("|");
}

function sha256File0012(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function resolveFyersMasterDir0012(opts: Repair0012Options): string | null {
  // Explicit configuration (option or env) wins even if the directory is
  // missing — the caller then fails closed on the missing master file
  // instead of silently falling back to a different directory.
  const explicit = opts.fyersMasterDir ?? process.env.MARKETHUB_FYERS_MASTER_DIR ?? process.env.MARKETHUB_0012_MASTER_DIR;
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(repoRoot, explicit);
  // Repo-relative default only; no developer-machine absolute paths. When
  // neither explicit configuration nor the repo-relative directory exists,
  // return null and the caller fails closed (MIGRATION_0012_MASTER_MISSING).
  const repoRelative = resolve(repoRoot, "data/fyers-masters");
  if (existsSync(repoRelative)) return repoRelative;
  return null;
}

function findMasterFile0012(dir: string, key: FyersMasterKey): string | null {
  for (const name of FYERS_MASTER_FILES[key]) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

function masterError0012(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function loadMasters0012(
  neededExchanges: Set<string>,
  opts: Repair0012Options
): { fo: Map<string, Record<string, Row0012>>; hashes: Record<string, string>; dir: string } {
  const fo = new Map<string, Record<string, Row0012>>();
  const hashes: Record<string, string> = { ...(opts.fyersMasterExpectedHashes ?? {}) };
  if (opts.fyersMasters) {
    // Injected-payload mode: fail closed exactly like file mode. Every
    // needed master must be present AND carry an explicit expected
    // SHA-256 (fyersMasterExpectedHashes) over its canonical payload
    // bytes (JSON.stringify of the injected object); the pinned file
    // hashes do NOT apply here because file bytes and re-serialized
    // JSON bytes differ. Callers that inject masters without hashes
    // (including via openDatabase/runMigrations forwarding) therefore
    // abort instead of bypassing verification.
    for (const [exchange, key] of [["NSE", "NSE_FO"], ["BSE", "BSE_FO"]] as Array<[string, FyersMasterKey]>) {
      const raw = opts.fyersMasters[key];
      const needed = neededExchanges.has(exchange);
      if (raw === undefined || raw === null) {
        if (needed) throw masterError0012("MIGRATION_0012_MASTER_MISSING", `required injected FYERS master ${key} not provided`);
        continue;
      }
      if (typeof raw !== "object" || Array.isArray(raw)) {
        throw masterError0012("MIGRATION_0012_MASTER_INVALID", `injected ${key} master must be a JSON object`);
      }
      const expected = opts.fyersMasterExpectedHashes?.[key];
      if (!expected) {
        throw masterError0012("MIGRATION_0012_MASTER_HASH_REQUIRED", `injected ${key} master requires an explicit expected SHA-256 in fyersMasterExpectedHashes`);
      }
      const digest = createHash("sha256").update(JSON.stringify(raw)).digest("hex");
      if (digest !== expected) {
        throw masterError0012("MIGRATION_0012_MASTER_HASH_MISMATCH", `${key} injected sha256 ${digest} != expected ${expected}`);
      }
      hashes[key] = digest;
      fo.set(exchange, raw as Record<string, Row0012>);
    }
    return { fo, hashes, dir: "injected" };
  }
  const dir = resolveFyersMasterDir0012(opts);
  if (!dir) {
    throw masterError0012("MIGRATION_0012_MASTER_MISSING", "no FYERS master directory found (set fyersMasterDir or MARKETHUB_FYERS_MASTER_DIR)");
  }
  // Verify every present master's SHA-256 BEFORE parsing any of them.
  const files = new Map<FyersMasterKey, string>();
  for (const key of ["NSE_FO", "BSE_FO", "NSE_CM", "BSE_CM"] as FyersMasterKey[]) {
    const path = findMasterFile0012(dir, key);
    const needed = (key === "NSE_FO" && neededExchanges.has("NSE")) || (key === "BSE_FO" && neededExchanges.has("BSE"));
    if (!path) {
      if (needed) throw masterError0012("MIGRATION_0012_MASTER_MISSING", `required FYERS master ${key} not found in ${dir}`);
      continue;
    }
    const digest = sha256File0012(path);
    const expected = opts.fyersMasterExpectedHashes?.[key] ?? PINNED_FYERS_MASTER_HASHES[key];
    if (digest !== expected) {
      throw masterError0012("MIGRATION_0012_MASTER_HASH_MISMATCH", `${key} sha256 ${digest} != expected ${expected} (${path})`);
    }
    hashes[key] = digest;
    files.set(key, path);
  }
  for (const [exchange, key] of [["NSE", "NSE_FO"], ["BSE", "BSE_FO"]] as Array<[string, FyersMasterKey]>) {
    if (!neededExchanges.has(exchange)) continue;
    const path = files.get(key)!;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    } catch {
      throw masterError0012("MIGRATION_0012_MASTER_INVALID", `${key} master is not valid JSON (${path})`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw masterError0012("MIGRATION_0012_MASTER_INVALID", `${key} master must be a JSON object (${path})`);
    }
    fo.set(exchange, parsed as Record<string, Row0012>);
  }
  return { fo, hashes, dir };
}

/**
 * Post-migrate stale gate (hardened for 0012): dangling root underlying
 * (contract-less stale embeds included) OR the original contract-JOIN
 * stale-embed condition. The old JOIN-only gate missed contract-less
 * rows entirely; dangling-root detection catches them.
 */
export function hasStaleDerivativeEmbed(sqlite: Database): boolean {
  if (!tableExists0012(sqlite, "canonical_instruments") || !tableExists0012(sqlite, "derivative_contracts")) return false;
  const dangling = sqlite.query(`
    SELECT 1 FROM canonical_instruments ci
    WHERE ci.underlying_canonical_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM canonical_instruments u WHERE u.canonical_id = ci.underlying_canonical_id)
    LIMIT 1
  `).get();
  if (dangling) return true;
  const contractStale = sqlite.query(`
    SELECT 1 FROM derivative_contracts dc
    JOIN canonical_instruments ci ON ci.canonical_id = dc.canonical_id
    WHERE instr(upper(ci.canonical_id), upper(dc.underlying_canonical_id)) = 0
       OR ci.underlying_canonical_id <> dc.underlying_canonical_id LIMIT 1
  `).get();
  return contractStale !== null && contractStale !== undefined;
}

export const STALE_EMBED_CHECK_MARKER_KEY = "stale_derivative_embed_check_v1";

export interface StaleDerivativeEmbedCheckResult {
  skipped: boolean;
  reason: string | null;
  stale: boolean;
  fingerprint: string | null;
  canonicalCount: number;
  contractCount: number;
}

/**
 * Fingerprint of exactly the inputs hasStaleDerivativeEmbed scans
 * (canonical_id + underlying_canonical_id in both tables), via row
 * counts, length sums, and MAX(updated_at) per table. The known
 * application/repair write paths that can introduce a stale embed
 * change this fingerprint: catalog refresh upserts bump updated_at,
 * inserts/deletes change counts, and the in-place renames by the
 * 0009/0012 repair passes (which do not bump updated_at) change the
 * length sums. A fingerprint match therefore proves the previous
 * clean full check still holds for those paths (study B.6
 * aggregate-fingerprint bound; a same-length content mutation that
 * preserves every aggregate is the accepted residual collision risk,
 * characterized in stale-embed-check.test.ts).
 */
export function computeStaleEmbedFingerprint(sqlite: Database): string | null {
  if (!tableExists0012(sqlite, "canonical_instruments") || !tableExists0012(sqlite, "derivative_contracts")) return null;
  const c = sqlite.query(`
    SELECT COUNT(*) AS n, COUNT(underlying_canonical_id) AS nu,
           COALESCE(MAX(updated_at), '') AS mx,
           COALESCE(SUM(LENGTH(canonical_id)), 0) AS sl,
           COALESCE(SUM(LENGTH(COALESCE(underlying_canonical_id, ''))), 0) AS su
    FROM canonical_instruments
  `).get() as { n: number; nu: number; mx: string; sl: number; su: number } | null;
  const d = sqlite.query(`
    SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), '') AS mx,
           COALESCE(SUM(LENGTH(canonical_id)), 0) AS sl,
           COALESCE(SUM(LENGTH(underlying_canonical_id)), 0) AS su
    FROM derivative_contracts
  `).get() as { n: number; mx: string; sl: number; su: number } | null;
  return createHash("sha256").update(JSON.stringify([c, d]), "utf8").digest("hex");
}

/**
 * Startup stale-embed gate with fingerprint cache (study B.6): when the
 * stored fingerprint matches the current inputs, the full scan is
 * skipped. Otherwise the full hasStaleDerivativeEmbed check runs and
 * the 0009 rewrite repairs as before; the marker is (re)written only
 * after a clean full check, keyed on the post-repair fingerprint. A
 * stale state the rewrite cannot fix (e.g. dangling contract-less
 * rows, repaired later by repair0012) never writes a marker, so the
 * next startup re-checks in full.
 */
export function runStaleDerivativeEmbedCheck(sqlite: Database, opts: { now?: string } = {}): StaleDerivativeEmbedCheckResult {
  if (!tableExists0012(sqlite, "canonical_instruments") || !tableExists0012(sqlite, "derivative_contracts")) {
    return { skipped: true, reason: "no-tables", stale: false, fingerprint: null, canonicalCount: 0, contractCount: 0 };
  }
  const hasAppMeta = tableExists0012(sqlite, "app_meta");
  const fingerprint = computeStaleEmbedFingerprint(sqlite);
  if (hasAppMeta && fingerprint) {
    const row = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(STALE_EMBED_CHECK_MARKER_KEY) as { value: string } | null;
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as { fingerprint?: unknown } | null;
        if (parsed && parsed.fingerprint === fingerprint) {
          return {
            skipped: true, reason: "fingerprint-match", stale: false, fingerprint,
            canonicalCount: countTable0012(sqlite, "canonical_instruments"),
            contractCount: countTable0012(sqlite, "derivative_contracts")
          };
        }
      } catch { /* malformed marker: fall through to the full check */ }
    }
  }
  const writeMarker = (fp: string, canonicalCount: number, contractCount: number) => {
    if (!hasAppMeta) return;
    try {
      const completedAt = opts.now ?? new Date().toISOString();
      const updatedAtMs = opts.now ? (Number.isNaN(Date.parse(opts.now)) ? Date.now() : Date.parse(opts.now)) : Date.now();
      const marker = { version: 1, fingerprint: fp, checkedAt: completedAt, canonicalCount, contractCount };
      sqlite.query("INSERT INTO app_meta(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .run(STALE_EMBED_CHECK_MARKER_KEY, JSON.stringify(marker), updatedAtMs);
    } catch { /* best-effort cache: a failed marker write only costs a re-check next startup */ }
  };
  if (!hasStaleDerivativeEmbed(sqlite)) {
    const canonicalCount = countTable0012(sqlite, "canonical_instruments");
    const contractCount = countTable0012(sqlite, "derivative_contracts");
    if (fingerprint) writeMarker(fingerprint, canonicalCount, contractCount);
    return { skipped: false, reason: "clean", stale: false, fingerprint, canonicalCount, contractCount };
  }
  rewriteDerivativeIds0009(sqlite);
  const afterFingerprint = computeStaleEmbedFingerprint(sqlite);
  const afterCanonicalCount = countTable0012(sqlite, "canonical_instruments");
  const afterContractCount = countTable0012(sqlite, "derivative_contracts");
  if (!hasStaleDerivativeEmbed(sqlite)) {
    if (afterFingerprint) writeMarker(afterFingerprint, afterCanonicalCount, afterContractCount);
    return { skipped: false, reason: "stale-repaired", stale: true, fingerprint: afterFingerprint, canonicalCount: afterCanonicalCount, contractCount: afterContractCount };
  }
  return { skipped: false, reason: "stale-unrepaired", stale: true, fingerprint: afterFingerprint, canonicalCount: afterCanonicalCount, contractCount: afterContractCount };
}

const PLAIN_TABLES_0012: Array<{ table: string; keyCols: string[] }> = [
  { table: "historical_candles", keyCols: ["interval", "ts_ms"] },
  { table: "candle_range_notes", keyCols: ["interval", "provider", "range_start_ms", "kind"] },
  { table: "streaming_subscriptions", keyCols: [] },
  { table: "historical_sync_configs", keyCols: ["interval"] }
];

const HANDLED_REF_COLUMNS_0012 = new Set([
  "canonical_instruments.canonical_id",
  "canonical_instruments.underlying_canonical_id",
  "derivative_contracts.canonical_id",
  "derivative_contracts.underlying_canonical_id",
  "provider_instrument_mappings.canonical_id",
  "instrument_aliases.canonical_id",
  "instrument_identifier_history.canonical_id",
  "index_taxonomy_match_evidence.canonical_id",
  "historical_candles.canonical_id",
  "candle_range_notes.canonical_id",
  "streaming_subscriptions.canonical_id",
  "historical_sync_configs.canonical_id",
  "option_chain_capture_configs.underlying_canonical_id",
  "provider_mapping_transitions.old_canonical_id",
  "provider_mapping_transitions.new_canonical_id"
]);

const HISTORY_FIELDS_0012 = [
  "identifier_type", "identifier_namespace", "identifier_value", "identifier_normalized",
  "exchange", "segment", "exchange_scope", "segment_scope", "source", "provenance_json",
  "valid_from", "valid_to", "status", "created_at", "updated_at"
] as const;

const AUTH_HISTORY_TYPES_0012 = new Set(["ISIN", "EXCHANGE_SECURITY_ID", "STABLE_ID"]);

function authTuple0012(h: Row0012): string {
  return [h.identifier_type, h.identifier_namespace, h.identifier_normalized, h.exchange_scope, h.segment_scope].map(String).join("\x1f");
}

function isAuthCurrent0012(h: Row0012): boolean {
  return h.status === "CURRENT" && AUTH_HISTORY_TYPES_0012.has(String(h.identifier_type));
}

function historyExactKey0012(h: Row0012): string {
  return JSON.stringify(HISTORY_FIELDS_0012.map((f) => h[f] ?? null));
}

interface StalePlan0012 {
  row: Row0012;
  oldId: string;
  newId: string;
  newIk: string;
  newUnderlying: string;
  oldCode: string;
  classification: "COLLIDE" | "FREE";
  proposedContract: Row0012 | null;
  historyDedupeIds: Set<number>;
}

export function repair0012(sqlite: Database, opts: Repair0012Options = {}): Repair0012Result {
  const emptyResult = (reason: string, marker: unknown = null): Repair0012Result => ({
    skipped: true,
    reason,
    stale: 0,
    collide: 0,
    free: 0,
    marker,
    masterHashes: {},
    plainTextRemapped: {},
    plainTextDeduped: {},
    mappingsMoved: 0,
    historyMoved: 0,
    historyDeduped: 0,
    aliasesMoved: 0,
    aliasesDeduped: 0,
    aliasesMerged: 0,
    plainTextReconciled: {},
    transitionEvidenceRewritten: 0,
    survivorDisagreements: { byField: {}, byFieldNote: {}, rowsWithDisagreements: 0, masterMissingRows: 0 }
  });

  if (!tableExists0012(sqlite, "canonical_instruments") || !tableExists0012(sqlite, "derivative_contracts")
    || !tableExists0012(sqlite, "provider_instrument_mappings") || !tableExists0012(sqlite, "instrument_identifier_history")
    || !tableExists0012(sqlite, "app_meta")) {
    return emptyResult("no-tables");
  }

  const markerRow = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string } | null;
  if (markerRow) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(markerRow.value) as unknown; } catch { parsed = markerRow.value; }
    return emptyResult("marker-exists", parsed);
  }

  const staleRows = sqlite.query(`
    SELECT ci.canonical_id, ci.identity_key, ci.exchange, ci.segment, ci.instrument_category,
           ci.canonical_symbol, ci.underlying_canonical_id, ci.created_at, ci.updated_at
    FROM canonical_instruments ci
    WHERE ci.underlying_canonical_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM canonical_instruments u WHERE u.canonical_id = ci.underlying_canonical_id)
      AND NOT EXISTS (SELECT 1 FROM derivative_contracts dc WHERE dc.canonical_id = ci.canonical_id)
    ORDER BY ci.canonical_id
  `).all() as Row0012[];
  if (staleRows.length === 0) return emptyResult("no-stale-rows");

  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const fail = (check: string, detail: Record<string, unknown>) => { problems.push({ check, detail }); };

  // --- Fail-closed preflight: integrity / FK (before any write) ---
  const integrityRows = sqlite.query("PRAGMA integrity_check").all() as Row0012[];
  const integrityValues = integrityRows.map((r) => String(Object.values(r)[0] ?? ""));
  if (!(integrityValues.length === 1 && integrityValues[0] === "ok")) {
    fail("integrity_check", { values: integrityValues });
  }
  const fkRows = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
  if (fkRows.length > 0) fail("foreign_key_check", { count: fkRows.length });

  const beforeCounts = {
    canonicals: countTable0012(sqlite, "canonical_instruments"),
    contracts: countTable0012(sqlite, "derivative_contracts"),
    mappings: countTable0012(sqlite, "provider_instrument_mappings"),
    history: countTable0012(sqlite, "instrument_identifier_history")
  };

  // --- Masters: SHA-256 verified before parsing (file mode) ---
  const neededExchanges = new Set(staleRows.map((r) => String(r.exchange)));
  const { fo: foMasters, hashes: masterHashes, dir: masterDir } = loadMasters0012(neededExchanges, opts);

  // --- Load catalog state ---
  const canonicals = new Map<string, Row0012>();
  const identityKeyToId = new Map<string, string>();
  for (const r of sqlite.query("SELECT * FROM canonical_instruments").all() as Row0012[]) {
    canonicals.set(String(r.canonical_id), r);
    identityKeyToId.set(String(r.identity_key), String(r.canonical_id));
  }
  const contracts = new Map<string, Row0012>();
  const contractsByNatural = new Map<string, string>();
  const naturalKey = (c: Row0012) => [c.exchange, c.segment, c.derivative_class, c.underlying_canonical_id, c.expiry_date, c.strike_key, c.option_type_key].map(String).join("\x1f");
  for (const r of sqlite.query("SELECT * FROM derivative_contracts").all() as Row0012[]) {
    contracts.set(String(r.canonical_id), r);
    contractsByNatural.set(naturalKey(r), String(r.canonical_id));
  }
  const mappingsByCanonical = new Map<string, Row0012[]>();
  const currentByProviderNative = new Map<string, string>();
  for (const r of sqlite.query("SELECT * FROM provider_instrument_mappings").all() as Row0012[]) {
    const cid = String(r.canonical_id);
    if (!mappingsByCanonical.has(cid)) mappingsByCanonical.set(cid, []);
    mappingsByCanonical.get(cid)!.push(r);
    if (r.valid_to === null || r.valid_to === undefined) {
      currentByProviderNative.set(`${String(r.provider)}\x1f${String(r.native_identifier)}`, cid);
    }
  }
  const historyByCanonical = new Map<string, Row0012[]>();
  const authOwner = new Map<string, string>();
  for (const r of sqlite.query("SELECT * FROM instrument_identifier_history").all() as Row0012[]) {
    const cid = String(r.canonical_id);
    if (!historyByCanonical.has(cid)) historyByCanonical.set(cid, []);
    historyByCanonical.get(cid)!.push(r);
    if (isAuthCurrent0012(r)) authOwner.set(authTuple0012(r), cid);
  }
  const aliasesByCanonical = new Map<string, Row0012[]>();
  if (tableExists0012(sqlite, "instrument_aliases")) {
    for (const r of sqlite.query("SELECT * FROM instrument_aliases").all() as Row0012[]) {
      const cid = String(r.canonical_id);
      if (!aliasesByCanonical.has(cid)) aliasesByCanonical.set(cid, []);
      aliasesByCanonical.get(cid)!.push(r);
    }
  }

  const staleIds = staleRows.map((r) => String(r.canonical_id));
  const staleSet = new Set(staleIds);

  // --- Expected reference inventory: unexpected structured refs STOP ---
  const inventory: Record<string, number> = {};
  const refCols = new Set(["canonical_id", "underlying_canonical_id", "old_canonical_id", "new_canonical_id"]);
  const tableRows = sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Row0012[];
  for (const t of tableRows) {
    const table = String(t.name);
    const cols = sqlite.query(`PRAGMA table_info("${table}")`).all() as Row0012[];
    for (const c of cols) {
      const col = String(c.name);
      if (!refCols.has(col)) continue;
      const key = `${table}.${col}`;
      let hits = 0;
      for (const v of sqlite.query(`SELECT "${col}" AS v FROM "${table}" WHERE "${col}" IS NOT NULL`).all() as Row0012[]) {
        if (staleSet.has(String(v.v))) hits += 1;
      }
      inventory[key] = hits;
      if (!HANDLED_REF_COLUMNS_0012.has(key) && hits > 0) {
        fail("unexpected_reference", { table, column: col, staleRows: hits });
      }
    }
  }
  if ((inventory["canonical_instruments.underlying_canonical_id"] ?? 0) > 0) {
    fail("unexpected_reference", { table: "canonical_instruments", column: "underlying_canonical_id", staleRows: inventory["canonical_instruments.underlying_canonical_id"], note: "non-stale canonical points to a stale derivative as underlying" });
  }
  if ((inventory["derivative_contracts.underlying_canonical_id"] ?? 0) > 0) {
    fail("unexpected_reference", { table: "derivative_contracts", column: "underlying_canonical_id", staleRows: inventory["derivative_contracts.underlying_canonical_id"], note: "contract points to a stale derivative as underlying" });
  }

  // --- Per-row classification and validation ---
  const plans: StalePlan0012[] = [];
  const seenNewIds = new Map<string, string>();
  const seenNewIks = new Map<string, string>();
  const disagreeByField: Record<string, number> = {};
  const disagreeByFieldNote: Record<string, number> = {};
  let disagreeRows = 0;
  let masterMissingRows = 0;

  for (const row of staleRows) {
    const oldId = String(row.canonical_id);
    const ref = { canonicalId: oldId };
    const { info, errors: parseErrors } = parseStaleIdentity0012(oldId);
    if (!info) {
      fail("identity_parse_failed", { ...ref, errors: parseErrors });
      continue;
    }
    if (String(row.underlying_canonical_id ?? "").toUpperCase() !== `CAT:V1|${info.exchange}|INDEX|INDEX|CODE:${info.oldCode}`.toUpperCase()) {
      fail("embedded_underlying_mismatch", { ...ref, underlying: row.underlying_canonical_id });
    }
    if (info.exchange !== String(row.exchange)) fail("exchange_mismatch", { ...ref, exchange: row.exchange, embedded: info.exchange });
    if (info.segment !== String(row.segment)) fail("segment_mismatch", { ...ref, segment: row.segment, embedded: info.segment });
    if (info.category !== String(row.instrument_category)) fail("category_mismatch", { ...ref, category: row.instrument_category, embedded: info.category });
    if (String(row.instrument_category) !== "INDEX_OPTION") fail("unclassifiable_category", { ...ref, category: row.instrument_category });

    const symbol = String(row.canonical_symbol);
    const newUnderlying = `cat:v1|${String(row.exchange)}|INDEX|INDEX|CODE:${symbol.toUpperCase()}`;
    const newId = replaceEmbedded0012(oldId, newUnderlying);
    const newIk = replaceEmbedded0012(String(row.identity_key), newUnderlying);
    if (!newId || !newIk) {
      fail("new_id_construction_failed", ref);
      continue;
    }
    const priorNew = seenNewIds.get(newId);
    if (priorNew !== undefined) fail("duplicate_new_id", { ...ref, newId, priorOldId: priorNew });
    seenNewIds.set(newId, oldId);
    const priorIk = seenNewIks.get(newIk);
    if (priorIk !== undefined) fail("duplicate_new_identity_key", { ...ref, newIk, priorOldId: priorIk });
    seenNewIks.set(newIk, oldId);

    const underlyingRow = canonicals.get(newUnderlying);
    if (!underlyingRow) fail("new_underlying_missing", { ...ref, newUnderlying });
    else if (String(underlyingRow.instrument_category) !== "INDEX") fail("new_underlying_not_index", { ...ref, newUnderlying, category: underlyingRow.instrument_category });

    const isCollide = canonicals.has(newId);
    const classification: "COLLIDE" | "FREE" = isCollide ? "COLLIDE" : "FREE";
    const ikOwner = identityKeyToId.get(newIk);
    if (!isCollide && ikOwner !== undefined) fail("identity_key_collision", { ...ref, newIk, owner: ikOwner });
    if (isCollide && ikOwner !== newId) fail("survivor_identity_key_mismatch", { ...ref, newIk, owner: ikOwner ?? null });

    // Mappings: at least one FYERS mapping, single distinct FYERS native.
    const staleMaps = mappingsByCanonical.get(oldId) ?? [];
    const fyersMaps = staleMaps.filter((m) => String(m.provider) === "FYERS");
    if (fyersMaps.length === 0) fail("no_fyers_mapping", { ...ref, mappings: staleMaps.length });
    const nonFyers = staleMaps.filter((m) => String(m.provider) !== "FYERS");
    if (nonFyers.length > 0) fail("non_fyers_mapping_on_stale", { ...ref, providers: nonFyers.map((m) => String(m.provider)) });
    const natives = [...new Set(fyersMaps.map((m) => String(m.native_identifier)))];
    if (natives.length > 1) fail("multiple_fyers_natives", { ...ref, natives });
    const native = natives[0] ?? null;
    for (const m of fyersMaps) {
      const currentOwner = currentByProviderNative.get(`FYERS\x1f${String(m.native_identifier)}`);
      if (currentOwner !== undefined && currentOwner !== oldId && currentOwner !== newId) {
        fail("current_native_third_party", { ...ref, native: m.native_identifier, currentOwner });
      }
    }

    // Authoritative history conflicts.
    const staleHistory = historyByCanonical.get(oldId) ?? [];
    const staleAuth = staleHistory.filter(isAuthCurrent0012);
    for (const h of staleAuth) {
      const owner = authOwner.get(authTuple0012(h));
      if (owner !== undefined && owner !== oldId && owner !== newId) {
        fail("authoritative_history_conflict_other", { ...ref, tuple: authTuple0012(h).split("\x1f"), owner });
      }
    }
    const historyDedupeIds = new Set<number>();
    if (isCollide) {
      const survivorHistory = historyByCanonical.get(newId) ?? [];
      const survivorExact = new Set(survivorHistory.map(historyExactKey0012));
      const survivorAuthTuples = new Map<string, Row0012>();
      for (const h of survivorHistory.filter(isAuthCurrent0012)) survivorAuthTuples.set(authTuple0012(h), h);
      for (const h of staleAuth) {
        const s = survivorAuthTuples.get(authTuple0012(h));
        if (s) {
          if (historyExactKey0012(s) === historyExactKey0012(h)) historyDedupeIds.add(Number(h.id));
          else fail("authoritative_history_conflict_survivor", { ...ref, tuple: authTuple0012(h).split("\x1f") });
        }
      }
      for (const h of staleHistory) {
        if (!isAuthCurrent0012(h) && survivorExact.has(historyExactKey0012(h))) historyDedupeIds.add(Number(h.id));
      }
    }

    const master = native ? (foMasters.get(String(row.exchange))?.[native] ?? null) : null;

    let proposedContract: Row0012 | null = null;
    if (isCollide) {
      const survivor = canonicals.get(newId)!;
      if (String(survivor.underlying_canonical_id) !== newUnderlying) {
        fail("survivor_underlying_mismatch", { ...ref, newId, survivorUnderlying: survivor.underlying_canonical_id });
      }
      const sContract = contracts.get(newId);
      if (!sContract) {
        fail("survivor_missing_contract", { ...ref, newId });
      } else {
        const expectedNat = [row.exchange, row.segment, row.instrument_category, newUnderlying, info.expiry, info.strike, info.optionType].map(String).join("\x1f");
        if (naturalKey(sContract) !== expectedNat) {
          fail("survivor_contract_natural_key_mismatch", { ...ref, newId, expected: expectedNat.split("\x1f"), actual: naturalKey(sContract).split("\x1f") });
        }
        // Survivor contract integrity: log disagreements, never update.
        const disagreements: Array<{ field: string; note?: string }> = [];
        if (!master) {
          disagreements.push({ field: "master_row", note: "native not found in pinned FO master" });
        } else {
          if (sContract.lot_size !== decInt0012(master.minLotSize)) disagreements.push({ field: "lot_size" });
          const sTick = decNumber0012(sContract.tick_size);
          const mTick = decNumber0012(master.tickSize);
          if (sTick !== mTick) {
            const note = sTick !== null && mTick !== null && sTick === mTick * 100 ? "survivor_equals_master_x100" : undefined;
            disagreements.push(note ? { field: "tick_size", note } : { field: "tick_size" });
          }
          if (sContract.quantity_freeze !== decInt0012(master.qtyFreeze)) disagreements.push({ field: "quantity_freeze" });
          if (String(sContract.contract_source ?? "") !== "FYERS_SYMBOL_MASTER") disagreements.push({ field: "contract_source" });
          const sObsDate = String(sContract.contract_observed_at ?? "").slice(0, 10);
          const mObs = typeof master.lastUpdate === "string" ? master.lastUpdate : String(master.lastUpdate ?? "");
          if (sObsDate !== mObs) disagreements.push({ field: "contract_observed_at", note: "date_part_differs" });
        }
        if (disagreements.length > 0) {
          disagreeRows += 1;
          for (const d of disagreements) {
            disagreeByField[d.field] = (disagreeByField[d.field] ?? 0) + 1;
            if (d.field === "master_row") masterMissingRows += 1;
            if (d.note) {
              const k = `${d.field}:${d.note}`;
              disagreeByFieldNote[k] = (disagreeByFieldNote[k] ?? 0) + 1;
            }
          }
        }
      }
    } else {
      // FREE: reconstruct from pinned master; any failure is a STOP.
      if (!native || !master) {
        fail("free_master_missing", { ...ref, native });
      } else {
        if (String(master.underFyTok ?? "") !== info.oldCode) fail("free_master_underFyTok_mismatch", { ...ref, master: master.underFyTok, oldCode: info.oldCode });
        if (String(master.exSymbol ?? "") !== symbol) fail("free_master_exSymbol_mismatch", { ...ref, master: master.exSymbol, symbol });
        if (decNumber0012(master.strikePrice) !== decNumber0012(info.strike)) fail("free_master_strike_mismatch", { ...ref, master: master.strikePrice, strike: info.strike });
        if (String(master.optType ?? "") !== info.optionType) fail("free_master_optType_mismatch", { ...ref, master: master.optType, optionType: info.optionType });
        if (expiryDateFromMaster0012(master.expiryDate) !== info.expiry) fail("free_master_expiry_mismatch", { ...ref, master: master.expiryDate, expiry: info.expiry });
        for (const f of ["minLotSize", "tickSize", "qtyFreeze"] as const) {
          const v = decNumber0012(master[f]);
          if (v === null || v <= 0) fail("free_master_field_invalid", { ...ref, field: f, value: master[f] ?? null });
        }
        if (decNumber0012(master.tradeStatus) !== 1) fail("free_master_tradeStatus", { ...ref, value: master.tradeStatus ?? null });
        const observed = observedAtFromLastUpdate0012(master.lastUpdate);
        if (!observed) fail("free_master_lastUpdate_invalid", { ...ref, value: master.lastUpdate ?? null });
        const nat = [row.exchange, row.segment, row.instrument_category, newUnderlying, info.expiry, info.strike, info.optionType].map(String).join("\x1f");
        const natOwner = contractsByNatural.get(nat);
        if (natOwner !== undefined) fail("free_contract_natural_key_collision", { ...ref, owner: natOwner });
        if (observed && decString0012(master.tickSize) !== null && decInt0012(master.minLotSize) !== null && decInt0012(master.qtyFreeze) !== null) {
          proposedContract = {
            canonical_id: newId,
            exchange: row.exchange,
            segment: row.segment,
            derivative_class: row.instrument_category,
            underlying_canonical_id: newUnderlying,
            expiry_date: info.expiry,
            strike_normalized: info.strike,
            option_type: info.optionType,
            strike_key: info.strike,
            option_type_key: info.optionType,
            lot_size: decInt0012(master.minLotSize),
            tick_size: decString0012(master.tickSize),
            quantity_freeze: decInt0012(master.qtyFreeze),
            contract_lifecycle_status: null,
            contract_source: "FYERS_SYMBOL_MASTER",
            contract_observed_at: observed,
            supplemental_meta_json: null,
            created_at: row.created_at,
            updated_at: row.updated_at
          };
        }
      }
    }

    plans.push({ row, oldId, newId, newIk, newUnderlying, oldCode: info.oldCode, classification, proposedContract, historyDedupeIds });
  }

  const collideCount = plans.filter((p) => p.classification === "COLLIDE").length;
  const freeCount = plans.filter((p) => p.classification === "FREE").length;

  // Transition-ID collision preflight (STOP, never silent recompute):
  // a deterministic transition_id that would be recomputed from the
  // remapped canonical pair must not collide with any other row's
  // (provider, native_identifier, transition_id), nor with another
  // row's recomputed id. Arbitrary (non-deterministic) labels are left
  // untouched and cannot collide by recomputation.
  if (tableExists0012(sqlite, "provider_mapping_transitions") && plans.length > 0) {
    const targetByOldId = new Map(plans.map((p) => [p.oldId, p.newId]));
    const mapId = (v: string) => targetByOldId.get(v) ?? v;
    const transitionRows = sqlite.query(
      "SELECT id, provider, native_identifier, transition_id, old_canonical_id, new_canonical_id FROM provider_mapping_transitions"
    ).all() as Row0012[];
    const existingKeys = new Map<string, number>();
    for (const r of transitionRows) {
      existingKeys.set(`${String(r.provider)}\x1f${String(r.native_identifier)}\x1f${String(r.transition_id)}`, Number(r.id));
    }
    const plannedKeys = new Map<string, number>();
    for (const r of transitionRows) {
      const provider = String(r.provider ?? "");
      const native = String(r.native_identifier ?? "");
      const oldCol = String(r.old_canonical_id ?? "");
      const newCol = String(r.new_canonical_id ?? "");
      const mappedOld = mapId(oldCol);
      const mappedNew = mapId(newCol);
      if (mappedOld === oldCol && mappedNew === newCol) continue;
      const stored = String(r.transition_id ?? "");
      const oldComputed = computeTransitionId0012(provider, native, oldCol, newCol);
      if (stored !== oldComputed) continue;
      const newComputed = computeTransitionId0012(provider, native, mappedOld, mappedNew);
      if (newComputed === oldComputed) continue;
      const key = `${provider}\x1f${native}\x1f${newComputed}`;
      const existingOwner = existingKeys.get(key);
      if (existingOwner !== undefined && existingOwner !== Number(r.id)) {
        fail("transition_id_collision", { transitionRowId: Number(r.id), provider, nativeIdentifier: native, newTransitionId: newComputed, existingRowId: existingOwner });
      }
      const plannedOwner = plannedKeys.get(key);
      if (plannedOwner !== undefined && plannedOwner !== Number(r.id)) {
        fail("transition_id_collision", { transitionRowId: Number(r.id), provider, nativeIdentifier: native, newTransitionId: newComputed, plannedRowId: plannedOwner });
      }
      plannedKeys.set(key, Number(r.id));
    }
  }

  // Counts vs approved snapshot. Fail-closed by default: without an
  // explicit expectedSnapshot override, ALL counts (base canonicals/
  // contracts/mappings/history plus derived stale/collide/free) must
  // match APPROVED_0012_SNAPSHOT exactly — a differently-shaped
  // database with no override aborts instead of proceeding unguarded.
  // Providing expectedSnapshot is an explicit acknowledgement that
  // this database may deviate from the approved snapshot; only the
  // fields provided in the override are enforced.
  const expected = opts.expectedSnapshot;
  const checkCount = (name: string, actual: number, exp: number | undefined) => {
    if (exp !== undefined && actual !== exp) fail("count_mismatch", { check: name, actual, expected: exp });
  };
  if (expected) {
    checkCount("stale", staleRows.length, expected.stale);
    checkCount("collide", collideCount, expected.collide);
    checkCount("free", freeCount, expected.free);
    checkCount("canonicals", beforeCounts.canonicals, expected.canonicals);
    checkCount("contracts", beforeCounts.contracts, expected.contracts);
    checkCount("mappings", beforeCounts.mappings, expected.mappings);
    checkCount("history", beforeCounts.history, expected.history);
  } else {
    checkCount("stale", staleRows.length, APPROVED_0012_SNAPSHOT.stale);
    checkCount("collide", collideCount, APPROVED_0012_SNAPSHOT.collide);
    checkCount("free", freeCount, APPROVED_0012_SNAPSHOT.free);
    checkCount("canonicals", beforeCounts.canonicals, APPROVED_0012_SNAPSHOT.canonicals);
    checkCount("contracts", beforeCounts.contracts, APPROVED_0012_SNAPSHOT.contracts);
    checkCount("mappings", beforeCounts.mappings, APPROVED_0012_SNAPSHOT.mappings);
    checkCount("history", beforeCounts.history, APPROVED_0012_SNAPSHOT.history);
  }

  if (problems.length > 0) {
    const err = new Error(`MIGRATION_0012_VALIDATION_FAILED: ${problems.length} issue(s)`);
    (err as Error & { code?: string; problems?: unknown }).code = "MIGRATION_0012_VALIDATION_FAILED";
    (err as Error & { code?: string; problems?: unknown }).problems = problems;
    throw err;
  }

  const plainTextRemapped: Record<string, number> = {};
  const plainTextDeduped: Record<string, number> = {};
  let mappingsMoved = 0;
  let historyMoved = 0;
  let historyDeduped = 0;
  let aliasesMoved = 0;
  let aliasesDeduped = 0;
  let aliasesMerged = 0;
  const plainTextReconciled: Record<string, number> = {};
  let transitionEvidenceRewritten = 0;
  const oldCodes = [...new Set(plans.map((p) => p.oldCode))];

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const markerInside = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string } | null;
    if (markerInside) {
      sqlite.exec("ROLLBACK");
      let parsed: unknown = null;
      try { parsed = JSON.parse(markerInside.value) as unknown; } catch { parsed = markerInside.value; }
      return emptyResult("marker-exists", parsed);
    }

    const remapPlain = (table: string, keyCols: string[], oldId: string, targetId: string) => {
      if (!tableExists0012(sqlite, table)) return;
      const where = keyCols.length
        ? `EXISTS (SELECT 1 FROM ${table} t2 WHERE t2.canonical_id = ? AND ${keyCols.map((c) => `t2.${c} = ${table}.${c}`).join(" AND ")})`
        : `EXISTS (SELECT 1 FROM ${table} t2 WHERE t2.canonical_id = ?)`;
      const deduped = runChanges0012(sqlite, `DELETE FROM ${table} WHERE canonical_id = ? AND ${where}`, [oldId, targetId]);
      const moved = runChanges0012(sqlite, `UPDATE ${table} SET canonical_id = ? WHERE canonical_id = ?`, [targetId, oldId]);
      plainTextDeduped[table] = (plainTextDeduped[table] ?? 0) + deduped;
      plainTextRemapped[table] = (plainTextRemapped[table] ?? 0) + moved;
    };
    // --- Explicit merge reconciliation (never silently drop differing state) ---
    // JSON-object merge: survivor wins conflicting keys, stale-only keys are
    // preserved. Null/empty takes the other side. Differing non-object JSON
    // is a STOP (rollback), because neither side can be preserved faithfully.
    const mergeJsonObject0012 = (survivorText: unknown, staleText: unknown, ctx: string): string | null => {
      const s = survivorText === null || survivorText === undefined || survivorText === "" ? null : String(survivorText);
      const o = staleText === null || staleText === undefined || staleText === "" ? null : String(staleText);
      if (s === o) return s;
      if (s === null) return o;
      if (o === null) return s;
      let sp: unknown; let op: unknown;
      try { sp = JSON.parse(s); op = JSON.parse(o); } catch {
        throw masterError0012("MIGRATION_0012_MERGE_CONFLICT", `${ctx}: differing non-JSON values cannot be merged`);
      }
      const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
      if (!isObj(sp) || !isObj(op)) {
        throw masterError0012("MIGRATION_0012_MERGE_CONFLICT", `${ctx}: differing non-object JSON values cannot be merged`);
      }
      return JSON.stringify({ ...(op as Record<string, unknown>), ...(sp as Record<string, unknown>) });
    };
    const reconcileStreaming0012 = (oldId: string, targetId: string) => {
      if (!tableExists0012(sqlite, "streaming_subscriptions")) return;
      const surv = sqlite.query("SELECT * FROM streaming_subscriptions WHERE canonical_id = ?").get(targetId) as Row0012 | null;
      const stale = sqlite.query("SELECT * FROM streaming_subscriptions WHERE canonical_id = ?").get(oldId) as Row0012 | null;
      if (!surv || !stale) return;
      const enabled = (Number(surv.enabled) !== 0 || Number(stale.enabled) !== 0) ? 1 : 0;
      const createdAt = String(surv.created_at) < String(stale.created_at) ? String(surv.created_at) : String(stale.created_at);
      const updatedAt = String(surv.updated_at) > String(stale.updated_at) ? String(surv.updated_at) : String(stale.updated_at);
      if (enabled !== Number(surv.enabled) || createdAt !== String(surv.created_at) || updatedAt !== String(surv.updated_at)) {
        runChanges0012(sqlite, "UPDATE streaming_subscriptions SET enabled = ?, created_at = ?, updated_at = ? WHERE canonical_id = ?", [enabled, createdAt, updatedAt, targetId]);
        plainTextReconciled["streaming_subscriptions"] = (plainTextReconciled["streaming_subscriptions"] ?? 0) + 1;
      }
    };
    const reconcileHistoricalSync0012 = (oldId: string, targetId: string) => {
      if (!tableExists0012(sqlite, "historical_sync_configs")) return;
      const staleRows = sqlite.query("SELECT * FROM historical_sync_configs WHERE canonical_id = ?").all(oldId) as Row0012[];
      for (const stale of staleRows) {
        const surv = sqlite.query("SELECT * FROM historical_sync_configs WHERE canonical_id = ? AND interval = ?").get(targetId, String(stale.interval)) as Row0012 | null;
        if (!surv) continue;
        const enabled = (Number(surv.enabled) !== 0 || Number(stale.enabled) !== 0) ? 1 : 0;
        const dateRangeJson = mergeJsonObject0012(surv.date_range_json, stale.date_range_json, `historical_sync_configs.date_range_json:${String(stale.interval)}`);
        const scheduleJson = mergeJsonObject0012(surv.schedule_json, stale.schedule_json, `historical_sync_configs.schedule_json:${String(stale.interval)}`);
        const providerPolicyJson = mergeJsonObject0012(surv.provider_policy_json, stale.provider_policy_json, `historical_sync_configs.provider_policy_json:${String(stale.interval)}`);
        const createdAt = String(surv.created_at) < String(stale.created_at) ? String(surv.created_at) : String(stale.created_at);
        const updatedAt = String(surv.updated_at) > String(stale.updated_at) ? String(surv.updated_at) : String(stale.updated_at);
        if (
          enabled !== Number(surv.enabled) || dateRangeJson !== (surv.date_range_json ?? null) ||
          scheduleJson !== (surv.schedule_json ?? null) || providerPolicyJson !== (surv.provider_policy_json ?? null) ||
          createdAt !== String(surv.created_at) || updatedAt !== String(surv.updated_at)
        ) {
          runChanges0012(sqlite, "UPDATE historical_sync_configs SET enabled = ?, date_range_json = ?, schedule_json = ?, provider_policy_json = ?, created_at = ?, updated_at = ? WHERE id = ?",
            [enabled, dateRangeJson, scheduleJson, providerPolicyJson, createdAt, updatedAt, surv.id]);
          plainTextReconciled["historical_sync_configs"] = (plainTextReconciled["historical_sync_configs"] ?? 0) + 1;
        }
      }
    };
    const reconcileAliases0012 = (oldId: string, targetId: string) => {
      if (!tableExists0012(sqlite, "instrument_aliases")) return;
      const staleRows = sqlite.query("SELECT * FROM instrument_aliases WHERE canonical_id = ?").all(oldId) as Row0012[];
      const exactFields = ["alias", "alias_normalized", "alias_type", "source", "exchange", "segment", "exchange_scope", "segment_scope", "status", "provenance_json"] as const;
      for (const stale of staleRows) {
        const surv = sqlite.query(
          "SELECT * FROM instrument_aliases WHERE canonical_id = ? AND alias_normalized = ? AND alias_type = ? AND source = ? AND exchange_scope = ? AND segment_scope = ?"
        ).get(targetId, String(stale.alias_normalized), String(stale.alias_type), String(stale.source), String(stale.exchange_scope), String(stale.segment_scope)) as Row0012 | null;
        if (!surv) continue;
        const exact = exactFields.every((f) => (surv[f] ?? null) === (stale[f] ?? null));
        if (exact) continue; // generic dedupe below removes only exact duplicates
        const provenanceJson = mergeJsonObject0012(surv.provenance_json, stale.provenance_json, "instrument_aliases.provenance_json");
        const status = surv.status === "ACTIVE" ? surv.status : stale.status;
        const exchange = surv.exchange ?? stale.exchange;
        const segment = surv.segment ?? stale.segment;
        const createdAt = String(surv.created_at) < String(stale.created_at) ? String(surv.created_at) : String(stale.created_at);
        const updatedAt = String(surv.updated_at) > String(stale.updated_at) ? String(surv.updated_at) : String(stale.updated_at);
        runChanges0012(sqlite, "UPDATE instrument_aliases SET exchange = ?, segment = ?, status = ?, provenance_json = ?, created_at = ?, updated_at = ? WHERE id = ?",
          [exchange, segment, status, provenanceJson, createdAt, updatedAt, surv.id]);
        runChanges0012(sqlite, "DELETE FROM instrument_aliases WHERE id = ?", [stale.id]);
        aliasesMerged += 1;
      }
    };
    const remapCaptureAndTransitions = (oldId: string, targetId: string) => {
      if (tableExists0012(sqlite, "option_chain_capture_configs")) {
        const n = runChanges0012(sqlite, "UPDATE option_chain_capture_configs SET underlying_canonical_id = ? WHERE underlying_canonical_id = ?", [targetId, oldId]);
        if (n > 0) plainTextRemapped["option_chain_capture_configs"] = (plainTextRemapped["option_chain_capture_configs"] ?? 0) + n;
      }
      if (tableExists0012(sqlite, "provider_mapping_transitions")) {
        // Rewrite canonical IDs inside evidence_json as well as the columns:
        // pending-transition consumers parse evidence_json (expectedPrevious /
        // new / providerMasterEvidence canonicals), so leaving the merged ID
        // there would resurrect a deleted canonical on the next refresh.
        const rows = sqlite.query(
          "SELECT id, provider, native_identifier, transition_id, old_canonical_id, new_canonical_id, evidence_json FROM provider_mapping_transitions WHERE old_canonical_id = ? OR new_canonical_id = ? OR instr(evidence_json, ?) > 0"
        ).all(oldId, oldId, oldId) as Array<Record<string, unknown>>;
        for (const row of rows) {
          const rawEvidence = String(row.evidence_json ?? "");
          const provider = String(row.provider ?? "");
          const native = String(row.native_identifier ?? "");
          const oldCol = String(row.old_canonical_id ?? "");
          const newCol = String(row.new_canonical_id ?? "");
          const mappedOld = oldCol === oldId ? targetId : oldCol;
          const mappedNew = newCol === oldId ? targetId : newCol;
          const oldTransitionId = computeTransitionId0012(provider, native, oldCol, newCol);
          const newTransitionId = computeTransitionId0012(provider, native, mappedOld, mappedNew);
          let newEvidence = rawEvidence;
          let changed = false;
          try {
            const parsed = JSON.parse(rawEvidence) as unknown;
            const rewritten = rewriteEvidenceValue0012(parsed, oldId, targetId);
            let value = rewritten.value;
            changed = rewritten.changed;
            // Keep a deterministic transitionId consistent when it was the
            // computed hash of the pre-remap pair; arbitrary labels are left.
            if (value !== null && typeof value === "object" && !Array.isArray(value)) {
              const obj = value as Record<string, unknown>;
              if (obj.transitionId === oldTransitionId && newTransitionId !== oldTransitionId) {
                obj.transitionId = newTransitionId;
                changed = true;
              }
            }
            if (changed) newEvidence = JSON.stringify(value);
          } catch {
            if (rawEvidence.includes(oldId)) {
              newEvidence = rawEvidence.split(oldId).join(targetId);
              changed = true;
            }
          }
          const storedTransitionId = String(row.transition_id ?? "");
          let targetTransitionId = storedTransitionId;
          if (storedTransitionId === oldTransitionId && newTransitionId !== oldTransitionId) {
            const clash = sqlite.query(
              "SELECT 1 AS x FROM provider_mapping_transitions WHERE provider = ? AND native_identifier = ? AND transition_id = ? AND id <> ? LIMIT 1"
            ).get(provider, native, newTransitionId, Number(row.id)) as { x: number } | null;
            if (clash) {
              // STOP (fail closed, rollback): never silently keep the old
              // id, recompute over another row, or overwrite the clash.
              throw masterError0012(
                "MIGRATION_0012_TRANSITION_ID_COLLISION",
                `${provider}:${native} recomputed transition_id ${newTransitionId} collides with an existing row`
              );
            }
            targetTransitionId = newTransitionId;
          }
          if (changed || targetTransitionId !== storedTransitionId) {
            runChanges0012(sqlite, "UPDATE provider_mapping_transitions SET evidence_json = ?, transition_id = ? WHERE id = ?", [newEvidence, targetTransitionId, row.id]);
            if (changed) transitionEvidenceRewritten += 1;
          }
        }
        const a = runChanges0012(sqlite, "UPDATE provider_mapping_transitions SET old_canonical_id = ? WHERE old_canonical_id = ?", [targetId, oldId]);
        const b = runChanges0012(sqlite, "UPDATE provider_mapping_transitions SET new_canonical_id = ? WHERE new_canonical_id = ?", [targetId, oldId]);
        if (a + b > 0) plainTextRemapped["provider_mapping_transitions"] = (plainTextRemapped["provider_mapping_transitions"] ?? 0) + a + b;
      }
    };

    for (const plan of plans) {
      if (plan.classification === "COLLIDE") {
        const survivorId = plan.newId;
        // Explicitly reconcile user state into the survivor BEFORE PK
        // dedupe deletes the stale rows (streaming enabled OR-merge,
        // historical-sync settings merge, differing aliases merged).
        reconcileStreaming0012(plan.oldId, survivorId);
        reconcileHistoricalSync0012(plan.oldId, survivorId);
        reconcileAliases0012(plan.oldId, survivorId);
        for (const { table, keyCols } of PLAIN_TABLES_0012) remapPlain(table, keyCols, plan.oldId, survivorId);
        remapCaptureAndTransitions(plan.oldId, survivorId);
        mappingsMoved += runChanges0012(sqlite, "UPDATE provider_instrument_mappings SET canonical_id = ? WHERE canonical_id = ?", [survivorId, plan.oldId]);
        if (tableExists0012(sqlite, "instrument_aliases")) {
          aliasesDeduped += runChanges0012(sqlite, "DELETE FROM instrument_aliases WHERE canonical_id = ? AND EXISTS (SELECT 1 FROM instrument_aliases a2 WHERE a2.canonical_id = ? AND a2.alias_normalized = instrument_aliases.alias_normalized AND a2.alias_type = instrument_aliases.alias_type AND a2.source = instrument_aliases.source AND a2.exchange_scope = instrument_aliases.exchange_scope AND a2.segment_scope = instrument_aliases.segment_scope)", [plan.oldId, survivorId]);
          aliasesMoved += runChanges0012(sqlite, "UPDATE instrument_aliases SET canonical_id = ? WHERE canonical_id = ?", [survivorId, plan.oldId]);
        }
        for (const h of historyByCanonical.get(plan.oldId) ?? []) {
          const hid = Number(h.id);
          if (plan.historyDedupeIds.has(hid)) {
            historyDeduped += runChanges0012(sqlite, "DELETE FROM instrument_identifier_history WHERE id = ?", [hid]);
          } else {
            historyMoved += runChanges0012(sqlite, "UPDATE instrument_identifier_history SET canonical_id = ? WHERE id = ?", [survivorId, hid]);
          }
        }
        if (tableExists0012(sqlite, "index_taxonomy_match_evidence")) {
          runChanges0012(sqlite, "DELETE FROM index_taxonomy_match_evidence WHERE canonical_id = ? AND EXISTS (SELECT 1 FROM index_taxonomy_match_evidence e2 WHERE e2.canonical_id = ? AND e2.run_id = index_taxonomy_match_evidence.run_id AND e2.provider = index_taxonomy_match_evidence.provider AND e2.native_id = index_taxonomy_match_evidence.native_id AND e2.source_field = index_taxonomy_match_evidence.source_field)", [plan.oldId, survivorId]);
          runChanges0012(sqlite, "UPDATE index_taxonomy_match_evidence SET canonical_id = ? WHERE canonical_id = ?", [survivorId, plan.oldId]);
        }
        runChanges0012(sqlite, "DELETE FROM canonical_instruments WHERE canonical_id = ?", [plan.oldId]);
      } else {
        reconcileStreaming0012(plan.oldId, plan.newId);
        reconcileHistoricalSync0012(plan.oldId, plan.newId);
        reconcileAliases0012(plan.oldId, plan.newId);
        for (const { table, keyCols } of PLAIN_TABLES_0012) remapPlain(table, keyCols, plan.oldId, plan.newId);
        remapCaptureAndTransitions(plan.oldId, plan.newId);
        // FK ON UPDATE CASCADE carries mappings/aliases/history/evidence.
        runChanges0012(sqlite, "UPDATE canonical_instruments SET canonical_id = ?, identity_key = ?, underlying_canonical_id = ? WHERE canonical_id = ?", [plan.newId, plan.newIk, plan.newUnderlying, plan.oldId]);
        const c = plan.proposedContract!;
        runChanges0012(sqlite, `INSERT INTO derivative_contracts
          (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, quantity_freeze, contract_lifecycle_status, contract_source, contract_observed_at, supplemental_meta_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [c.canonical_id, c.exchange, c.segment, c.derivative_class, c.underlying_canonical_id, c.expiry_date, c.strike_normalized, c.option_type, c.strike_key, c.option_type_key, c.lot_size, c.tick_size, c.quantity_freeze, c.contract_lifecycle_status, c.contract_source, c.contract_observed_at, c.supplemental_meta_json, c.created_at, c.updated_at]);
      }
    }

    opts.beforeCommit?.();

    // --- In-transaction invariants (rollback on any breach) ---
    const invariantFailures: string[] = [];
    const countWhere = (sql: string) => (sqlite.query(sql).get() as { n: number } | null)?.n ?? 0;
    const danglingAfter = countWhere("SELECT COUNT(*) AS n FROM canonical_instruments ci WHERE ci.underlying_canonical_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM canonical_instruments u WHERE u.canonical_id = ci.underlying_canonical_id)");
    if (danglingAfter !== 0) invariantFailures.push(`dangling_roots=${danglingAfter}`);
    const derivWithoutContract = countWhere("SELECT COUNT(*) AS n FROM canonical_instruments ci WHERE ci.instrument_category IN ('INDEX_OPTION','STOCK_OPTION','INDEX_FUTURE','STOCK_FUTURE') AND NOT EXISTS (SELECT 1 FROM derivative_contracts dc WHERE dc.canonical_id = ci.canonical_id)");
    if (derivWithoutContract !== 0) invariantFailures.push(`derivative_without_contract=${derivWithoutContract}`);
    const mappingsAfter = countTable0012(sqlite, "provider_instrument_mappings");
    if (mappingsAfter !== beforeCounts.mappings) invariantFailures.push(`mappings=${mappingsAfter}!=${beforeCounts.mappings}`);
    const historyAfter = countTable0012(sqlite, "instrument_identifier_history");
    if (historyAfter !== beforeCounts.history - historyDeduped) invariantFailures.push(`history=${historyAfter}!=${beforeCounts.history - historyDeduped}`);
    const canonicalsAfter = countTable0012(sqlite, "canonical_instruments");
    if (canonicalsAfter !== beforeCounts.canonicals - collideCount) invariantFailures.push(`canonicals=${canonicalsAfter}!=${beforeCounts.canonicals - collideCount}`);
    const contractsAfter = countTable0012(sqlite, "derivative_contracts");
    if (contractsAfter !== beforeCounts.contracts + freeCount) invariantFailures.push(`contracts=${contractsAfter}!=${beforeCounts.contracts + freeCount}`);
    for (const code of oldCodes) {
      const embeds = (sqlite.query("SELECT COUNT(*) AS n FROM canonical_instruments WHERE canonical_id LIKE ?").get(`%CODE:${code}%`) as { n: number } | null)?.n ?? 0;
      if (embeds !== 0) invariantFailures.push(`old_code_embeds:${code}=${embeds}`);
    }
    const fkAfter = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
    if (fkAfter.length > 0) invariantFailures.push(`foreign_key_check=${fkAfter.length}`);
    if (invariantFailures.length > 0) {
      throw masterError0012("MIGRATION_0012_INVARIANT_FAILED", invariantFailures.join("; "));
    }

    const completedAt = opts.now ?? new Date().toISOString();
    const updatedAtMs = opts.now ? (Number.isNaN(Date.parse(opts.now)) ? Date.now() : Date.parse(opts.now)) : Date.now();
    const marker = {
      version: 1,
      migration: "0012",
      completedAt,
      stale: staleRows.length,
      collide: collideCount,
      free: freeCount,
      beforeCounts,
      afterCounts: { canonicals: canonicalsAfter, contracts: contractsAfter, mappings: mappingsAfter, history: historyAfter },
      masterHashes,
      masterDir,
      inventory,
      plainTextRemapped,
      plainTextDeduped,
      plainTextReconciled,
      mappingsMoved,
      historyMoved,
      historyDeduped,
      aliasesMoved,
      aliasesDeduped,
      aliasesMerged,
      transitionEvidenceRewritten,
      survivorDisagreements: {
        byField: disagreeByField,
        byFieldNote: disagreeByFieldNote,
        rowsWithDisagreements: disagreeRows,
        masterMissingRows
      }
    };
    runChanges0012(sqlite, "INSERT INTO app_meta(key, value, updated_at) VALUES (?, ?, ?)", [MIGRATION_0012_MARKER_KEY, JSON.stringify(marker), updatedAtMs]);
    sqlite.exec("COMMIT");
    return {
      skipped: false,
      reason: null,
      stale: staleRows.length,
      collide: collideCount,
      free: freeCount,
      marker,
      masterHashes,
      plainTextRemapped,
      plainTextDeduped,
      plainTextReconciled,
      mappingsMoved,
      historyMoved,
      historyDeduped,
      aliasesMoved,
      aliasesDeduped,
      aliasesMerged,
      transitionEvidenceRewritten,
      survivorDisagreements: marker.survivorDisagreements
    };
  } catch (e) {
    try { sqlite.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}

/**
 * Upstox tick-size unit correction (forward-only, startup-idempotent):
 * the Upstox importer historically stored BOD `tick_size` (paise, e.g. 5
 * meaning Rs 0.05) verbatim in `derivative_contracts.tick_size`, while
 * FYERS-sourced rows already store rupees. The importer now converts
 * paise to rupees, but already-stored rows keep mixed units. This pass,
 * run on EVERY startup after migrate() (not gated by the drizzle
 * journal, like repair0012) and gated by its own app_meta marker
 * written in the same transaction, converts ONLY rows provably recorded
 * from Upstox in paise:
 *  - provenance: `contract_source = 'UPSTOX_BOD_MASTER'` (or, when that
 *    is absent, canonical provenance provider/source UPSTOX), AND
 *  - the row's own preserved raw provider value: `tick_size_raw` in the
 *    canonical/mapping/supplemental source_meta (authoritative paise),
 *    or, when no tick_size_raw exists, the Upstox mapping's
 *    `derivativeAttributes.tickSize` recorded at import time (paise in
 *    pre-fix databases), such that stored == rawPaise (convert) or
 *    stored == rawPaise/100 (already rupees, untouched).
 * NEVER converts based on magnitude alone. FYERS-sourced rows,
 * already-rupee rows and rows without trustworthy evidence are reported
 * and left untouched. A candidate row whose stored value matches
 * neither rawPaise nor rawPaise/100, or whose evidence values conflict,
 * is ambiguous and STOPs the real run (fail-closed, no writes);
 * dry-run reports it without writing. Conversion is an exact decimal
 * shift (5->0.05, 1->0.01, 10->0.1, 50->0.5, 0.25->0.0025), never float
 * division. Upstox mapping `derivativeAttributes.tickSize` values equal
 * to the raw paise value are normalized to rupees in the same
 * transaction so stored row and attributes agree; `tick_size_raw`
 * itself is preserved verbatim as audit evidence.
 * An ambiguous row may additionally be resolved ONLY by an explicit,
 * owner-approved, versioned+checksummed resolution file passed via
 * `explicitResolution` (path or parsed object): every listed field
 * must exactly match current DB state, every ambiguous row must be
 * listed, and any mismatch/unlisted row STOPs the real run with no
 * writes. Listed rows convert stored->target exactly (e.g. 1->0.05)
 * with the same mapping normalization; unlisted rows never convert.
 */
export const UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY = "upstox_tick_size_paise_to_rupees_correction";

export interface UpstoxTickSizeCorrectionOptions {
  now?: string;
  /** Report every row that would change, without writing anything. */
  dryRun?: boolean;
  /**
   * Owner-approved explicit resolution for ambiguous rows: a file path
   * to a versioned, checksummed resolution JSON (see
   * UpstoxTickAmbiguousResolutionFile) or the parsed object itself.
   * Every listed row must exactly match current DB state and every
   * ambiguous row must be listed, otherwise the real run STOPs
   * (fail-closed, no writes). Structural/checksum/version errors throw
   * UpstoxTickAmbiguousResolutionError before any DB work.
   */
  explicitResolution?: string | UpstoxTickAmbiguousResolutionFile;
  /**
   * Test/ops hook invoked inside the transaction after updates and
   * before the marker insert/commit. Throwing rolls back the whole
   * correction (used to prove rollback on forced failure).
   */
  beforeCommit?: () => void;
}

export interface UpstoxTickSizeWouldChange {
  canonicalId: string;
  oldTickSize: string;
  newTickSize: string;
  rawPaise: string;
  evidenceKind: "tick_size_raw" | "derivativeAttributes" | "explicit_resolution";
  contractSource: string | null;
}

export interface UpstoxTickSizeAmbiguousRow {
  canonicalId: string;
  tickSize: string | null;
  contractSource: string | null;
  rawPaise: string | null;
  evidenceKind: string | null;
  reason: string;
}

export interface UpstoxTickSizeNoEvidenceRow {
  canonicalId: string;
  tickSize: string | null;
  contractSource: string | null;
  reason: string;
}

export interface UpstoxTickSizeCorrectionPlan {
  totalContracts: number;
  convertible: UpstoxTickSizeWouldChange[];
  alreadyCorrect: number;
  fyersSourced: number;
  unknownSource: number;
  nullTick: number;
  noEvidence: UpstoxTickSizeNoEvidenceRow[];
  ambiguous: UpstoxTickSizeAmbiguousRow[];
  byOldToNew: Record<string, number>;
  byOldValue: Record<string, number>;
  projectedByValue: Record<string, number>;
  beforeCountsByValue: Record<string, number>;
  beforeCountsBySource: Record<string, number>;
  mappingsToNormalize: Array<{ mappingId: number; canonicalId: string; newSourceMetaJson: string }>;
  problems: Array<{ check: string; detail: Record<string, unknown> }>;
  explicitResolution: { version: number; checksum: string; rows: number; resolved: number } | null;
}

export interface UpstoxTickSizeCorrectionPlanOptions {
  explicitResolution?: string | UpstoxTickAmbiguousResolutionFile;
}

export interface UpstoxTickSizeCorrectionResult {
  skipped: boolean;
  reason: string | null;
  dryRun: boolean;
  marker: unknown;
  totalContracts: number;
  convertible: number;
  wouldChange: UpstoxTickSizeWouldChange[];
  alreadyCorrect: number;
  fyersSourced: number;
  unknownSource: number;
  nullTick: number;
  noEvidence: UpstoxTickSizeNoEvidenceRow[];
  ambiguous: UpstoxTickSizeAmbiguousRow[];
  mappingsNormalized: number;
  byOldToNew: Record<string, number>;
  byOldValue: Record<string, number>;
  byNewValue: Record<string, number>;
  beforeCountsByValue: Record<string, number>;
  afterCountsByValue: Record<string, number>;
  beforeCountsBySource: Record<string, number>;
  problems: Array<{ check: string; detail: Record<string, unknown> }>;
  explicitResolutionResolved: number;
  explicitResolutionChecksum: string | null;
}

interface TickDecimalParts { negative: boolean; digits: string; exp10: number }

function parseTickDecimal(value: unknown): TickDecimalParts | null {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    text = String(value);
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    return null;
  }
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m || (!m[2] && !m[3])) return null;
  const intPart = m[2] ?? "";
  const fracPart = m[3] ?? "";
  let exp10 = (m[4] ? Number(m[4]) : 0) - fracPart.length;
  let digits = intPart + fracPart;
  digits = digits.replace(/^0+/, "");
  if (!digits) return { negative: false, digits: "0", exp10: 0 };
  const trailing = /0+$/.exec(digits);
  if (trailing) {
    exp10 += trailing[0].length;
    digits = digits.slice(0, digits.length - trailing[0].length);
  }
  return { negative: m[1] === "-", digits, exp10 };
}

function renderTickDecimal(parts: TickDecimalParts): string {
  if (parts.digits === "0") return "0";
  const sign = parts.negative ? "-" : "";
  const { digits, exp10 } = parts;
  if (exp10 >= 0) return `${sign}${digits}${"0".repeat(exp10)}`;
  const point = digits.length + exp10;
  if (point > 0) return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
  return `${sign}0.${"0".repeat(-point)}${digits}`;
}

/** Exact normalized decimal string (no exponent, no redundant zeros), or null. */
export function normalizeTickDecimalString(value: unknown): string | null {
  const parts = parseTickDecimal(value);
  return parts ? renderTickDecimal(parts) : null;
}

/** Exact decimal-point shift by `shift` places (negative = divide by 10^-shift). */
export function shiftTickDecimalString(value: unknown, shift: number): string | null {
  const parts = parseTickDecimal(value);
  if (!parts) return null;
  return renderTickDecimal({ ...parts, exp10: parts.exp10 + shift });
}

/** Upstox paise -> rupees as an exact decimal string (5->"0.05", 0.25->"0.0025"). */
export function paiseToRupeesDecimalString(value: unknown): string | null {
  return shiftTickDecimalString(value, -2);
}

/**
 * Owner-approved explicit resolution for ambiguous Upstox tick rows.
 * An external, versioned, checksummed JSON file (same pattern as the
 * taxonomy seed / mapping-transition / expiry-retirement artifacts:
 * `checksum` is `sha256:<hex>` over JSON.stringify of the canonical
 * payload without the checksum key, fixed key order). It lists, per
 * row, the exact DB state that was reviewed (canonical id, Upstox and
 * FYERS native identifiers, stored tick, Upstox derivativeAttributes
 * tickSize, FYERS derivativeAttributes tickSize, target tick) plus a
 * per-row reason. It is NOT a heuristic: the correction only converts
 * a listed ambiguous row when every listed field exactly matches the
 * current DB state, and STOPs (fail-closed, no writes) on any mismatch
 * or any unlisted ambiguous row. Unlisted rows are never converted.
 */
export const SUPPORTED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_VERSION = 1;

/**
 * Canonical in-repo location of the owner-approved 243-row resolution.
 * This file is committed (not under the gitignored `data/` directory and
 * never a developer-machine temp path) so the correction is reproducible
 * from a fresh checkout. Production startup must point
 * MARKETHUB_UPSTOX_TICK_RESOLUTION_PATH at it explicitly (see
 * .env.example / OPERATIONS_BACKUP_AND_RECOVERY.md §2.2b); there is no
 * developer-specific default.
 */
export const DEFAULT_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH =
  "packages/database/resolutions/upstox-tick-ambiguous-resolution-v1.json";
export const UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV = "MARKETHUB_UPSTOX_TICK_RESOLUTION_PATH";
/** Pinned internal checksum of the committed v1 artifact (243 rows). */
export const PINNED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM =
  "sha256:30b2a26bb7a95d98e3ab418e076ad0926999a0e372566d2fa7b07ed27e4c05f0";

/** Resolves the configured resolution path: explicit argument, then env var. No temp/developer default. */
export function resolveUpstoxTickAmbiguousResolutionPath(
  explicit?: string,
  env: Record<string, string | undefined> = process.env
): string | null {
  const chosen = explicit ?? env[UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV];
  if (!chosen || chosen.trim() === "") return null;
  return isAbsolute(chosen) ? resolve(chosen) : resolve(repoRoot, chosen);
}

export function isProductionEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env.MARKETHUB_ENV === "production" || env.NODE_ENV === "production";
}

export interface UpstoxTickAmbiguousResolutionRow {
  canonicalId: string;
  nativeIdentifiers: string[];
  fyersNativeIdentifiers: string[];
  storedTickSize: string;
  upstoxTickSize: string;
  fyersTickSize: string;
  targetTickSize: string;
  reason: string;
}

export interface UpstoxTickAmbiguousResolutionFile {
  version: number;
  generatedAt: string;
  basis: string;
  counts: { rows: number };
  rows: UpstoxTickAmbiguousResolutionRow[];
  checksum: string;
}

export class UpstoxTickAmbiguousResolutionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UpstoxTickAmbiguousResolutionError";
    this.code = code;
  }
}

function failUpstoxTickAmbiguousResolution(code: string, message: string): never {
  throw new UpstoxTickAmbiguousResolutionError(code, message);
}

const UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM_RE = /^sha256:[0-9a-f]{64}$/;
const UPSTOX_TICK_AMBIGUOUS_RESOLUTION_KEYS = new Set(["version", "generatedAt", "basis", "counts", "rows", "checksum"]);
const UPSTOX_TICK_AMBIGUOUS_RESOLUTION_ROW_KEYS = new Set([
  "canonicalId", "nativeIdentifiers", "fyersNativeIdentifiers",
  "storedTickSize", "upstoxTickSize", "fyersTickSize", "targetTickSize", "reason"
]);

/** SHA-256 (hex) over the UTF-8 of JSON.stringify(payload without the checksum key). */
export function computeUpstoxTickAmbiguousResolutionChecksum(payloadWithoutChecksum: unknown): string {
  const hex = createHash("sha256").update(JSON.stringify(payloadWithoutChecksum), "utf8").digest("hex");
  return `sha256:${hex}`;
}

function canonicalUpstoxTickAmbiguousResolutionRow(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    canonicalId: raw.canonicalId,
    nativeIdentifiers: raw.nativeIdentifiers,
    fyersNativeIdentifiers: raw.fyersNativeIdentifiers,
    storedTickSize: raw.storedTickSize,
    upstoxTickSize: raw.upstoxTickSize,
    fyersTickSize: raw.fyersTickSize,
    targetTickSize: raw.targetTickSize,
    reason: raw.reason
  };
}

/** Canonical payload (fixed key order) used for checksum computation and verification. */
function canonicalUpstoxTickAmbiguousResolutionPayload(raw: Record<string, unknown>): Record<string, unknown> {
  const rows = Array.isArray(raw.rows)
    ? raw.rows.map((r) => (r && typeof r === "object" && !Array.isArray(r) ? canonicalUpstoxTickAmbiguousResolutionRow(r as Record<string, unknown>) : r))
    : raw.rows;
  const counts = raw.counts && typeof raw.counts === "object" && !Array.isArray(raw.counts)
    ? { rows: (raw.counts as Record<string, unknown>).rows }
    : raw.counts;
  return {
    version: raw.version,
    generatedAt: raw.generatedAt,
    basis: raw.basis,
    counts,
    rows
  };
}

function reqUpstoxTickResolutionString(obj: Record<string, unknown>, field: string, ctx: string): string {
  const value = obj[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: field "${field}" must be a non-empty string`);
  }
  return value as string;
}

function reqNormalizedTickString(obj: Record<string, unknown>, field: string, ctx: string): string {
  const value = reqUpstoxTickResolutionString(obj, field, ctx);
  const normalized = normalizeTickDecimalString(value);
  if (normalized === null || normalized !== value || normalized === "0" || normalized.startsWith("-")) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: field "${field}" must be a normalized positive decimal string (got "${value}")`);
  }
  return value;
}

function reqNativeIdentifierList(obj: Record<string, unknown>, field: string, ctx: string): string[] {
  const value = obj[field];
  if (!Array.isArray(value) || value.length === 0) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: field "${field}" must be a non-empty array`);
  }
  const out: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "string" || item.trim().length === 0) {
      failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: field "${field}" must contain only non-empty strings`);
    }
    if (out.includes(item as string)) {
      failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: field "${field}" contains duplicate "${item as string}"`);
    }
    out.push(item as string);
  }
  return out;
}

function validateUpstoxTickAmbiguousResolutionRecord(parsed: unknown): UpstoxTickAmbiguousResolutionFile {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", "Resolution file must contain a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!UPSTOX_TICK_AMBIGUOUS_RESOLUTION_KEYS.has(key)) {
      failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `resolution: unknown field "${key}"`);
    }
  }
  const checksum = record.checksum;
  if (typeof checksum !== "string" || !UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM_RE.test(checksum)) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", 'Resolution field "checksum" must be a "sha256:<64 hex>" string');
  }
  const computed = computeUpstoxTickAmbiguousResolutionChecksum(canonicalUpstoxTickAmbiguousResolutionPayload(record));
  if (computed !== checksum) {
    failUpstoxTickAmbiguousResolution("CHECKSUM_MISMATCH", `Resolution checksum mismatch: file declares ${checksum}, computed ${computed}`);
  }
  if (record.version !== SUPPORTED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_VERSION) {
    failUpstoxTickAmbiguousResolution(
      "UNSUPPORTED_VERSION",
      `Unsupported Upstox tick ambiguous-resolution version: ${JSON.stringify(record.version)} (supported: ${SUPPORTED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_VERSION})`
    );
  }
  const generatedAt = reqUpstoxTickResolutionString(record, "generatedAt", "resolution");
  if (!isIsoUtc(generatedAt)) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `resolution: generatedAt "${generatedAt}" must be an ISO-8601 UTC timestamp`);
  }
  const basis = reqUpstoxTickResolutionString(record, "basis", "resolution");
  if (!record.counts || typeof record.counts !== "object" || Array.isArray(record.counts)) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", 'Resolution field "counts" must be an object');
  }
  const declaredRows = (record.counts as Record<string, unknown>).rows;
  if (typeof declaredRows !== "number" || !Number.isInteger(declaredRows) || declaredRows < 0) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", 'Resolution field "counts.rows" must be a non-negative integer');
  }
  if (!Array.isArray(record.rows)) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", 'Resolution field "rows" must be an array');
  }
  if (declaredRows !== record.rows.length) {
    failUpstoxTickAmbiguousResolution("COUNTS_MISMATCH", `Resolution counts.rows ${declaredRows} does not match rows length ${record.rows.length}`);
  }
  const rows: UpstoxTickAmbiguousResolutionRow[] = [];
  const seenCanonical = new Set<string>();
  const seenUpstoxNative = new Set<string>();
  record.rows.forEach((rawRow: unknown, i: number) => {
    const ctx = `rows[${i}]`;
    if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) {
      failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx} must be an object`);
    }
    const rowRecord = rawRow as Record<string, unknown>;
    for (const key of Object.keys(rowRecord)) {
      if (!UPSTOX_TICK_AMBIGUOUS_RESOLUTION_ROW_KEYS.has(key)) {
        failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: unknown field "${key}"`);
      }
    }
    const canonicalId = reqUpstoxTickResolutionString(rowRecord, "canonicalId", ctx);
    const nativeIdentifiers = reqNativeIdentifierList(rowRecord, "nativeIdentifiers", ctx);
    const fyersNativeIdentifiers = reqNativeIdentifierList(rowRecord, "fyersNativeIdentifiers", ctx);
    const storedTickSize = reqNormalizedTickString(rowRecord, "storedTickSize", ctx);
    const upstoxTickSize = reqNormalizedTickString(rowRecord, "upstoxTickSize", ctx);
    const fyersTickSize = reqNormalizedTickString(rowRecord, "fyersTickSize", ctx);
    const targetTickSize = reqNormalizedTickString(rowRecord, "targetTickSize", ctx);
    const reason = reqUpstoxTickResolutionString(rowRecord, "reason", ctx);
    const expectedTarget = paiseToRupeesDecimalString(upstoxTickSize);
    if (targetTickSize !== expectedTarget) {
      failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: targetTickSize "${targetTickSize}" must equal Upstox tickSize/100 "${expectedTarget}"`);
    }
    if (targetTickSize !== fyersTickSize) {
      failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: targetTickSize "${targetTickSize}" must equal FYERS tickSize "${fyersTickSize}"`);
    }
    if (seenCanonical.has(canonicalId)) {
      failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: duplicate canonicalId "${canonicalId}"`);
    }
    seenCanonical.add(canonicalId);
    for (const native of nativeIdentifiers) {
      if (seenUpstoxNative.has(native)) {
        failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `${ctx}: duplicate Upstox nativeIdentifier "${native}"`);
      }
      seenUpstoxNative.add(native);
    }
    rows.push({ canonicalId, nativeIdentifiers, fyersNativeIdentifiers, storedTickSize, upstoxTickSize, fyersTickSize, targetTickSize, reason });
  });
  return {
    version: record.version as number,
    generatedAt,
    basis,
    counts: { rows: declaredRows },
    rows,
    checksum
  };
}

/** Parses and structurally validates resolution file text (checksum first). */
export function parseUpstoxTickAmbiguousResolution(raw: string): UpstoxTickAmbiguousResolutionFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `Resolution file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateUpstoxTickAmbiguousResolutionRecord(parsed);
}

/** Validates a parsed resolution object (checksum first). */
export function validateUpstoxTickAmbiguousResolutionObject(value: unknown): UpstoxTickAmbiguousResolutionFile {
  return validateUpstoxTickAmbiguousResolutionRecord(value);
}

/** Loads and validates a resolution file from disk. */
export function loadUpstoxTickAmbiguousResolutionFromFile(path: string): UpstoxTickAmbiguousResolutionFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    failUpstoxTickAmbiguousResolution("INVALID_RESOLUTION", `Cannot read Upstox tick ambiguous-resolution file "${path}": ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseUpstoxTickAmbiguousResolution(text!);
}

/**
 * Loads the production resolution file and additionally verifies its
 * internal checksum against the pinned committed-artifact checksum.
 * A missing file, a structural/version error, an internal checksum
 * mismatch, or a pinned-checksum mismatch all fail closed before any
 * database work.
 */
export function loadPinnedUpstoxTickAmbiguousResolutionFromFile(path: string): UpstoxTickAmbiguousResolutionFile {
  const file = loadUpstoxTickAmbiguousResolutionFromFile(path);
  if (file.checksum !== PINNED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM) {
    failUpstoxTickAmbiguousResolution(
      "PINNED_CHECKSUM_MISMATCH",
      `Upstox tick ambiguous-resolution checksum ${file.checksum} != pinned ${PINNED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM} (${path})`
    );
  }
  return file;
}

/** Builds a checksummed resolution file from rows (generator output). Rows and native lists are sorted for determinism. */
export function buildUpstoxTickAmbiguousResolution(args: {
  generatedAt: string;
  basis: string;
  rows: UpstoxTickAmbiguousResolutionRow[];
}): UpstoxTickAmbiguousResolutionFile {
  const rows = [...args.rows]
    .sort((a, b) => (a.canonicalId < b.canonicalId ? -1 : a.canonicalId > b.canonicalId ? 1 : 0))
    .map((r) => ({
      canonicalId: r.canonicalId,
      nativeIdentifiers: [...new Set(r.nativeIdentifiers)].sort(),
      fyersNativeIdentifiers: [...new Set(r.fyersNativeIdentifiers)].sort(),
      storedTickSize: normalizeTickDecimalString(r.storedTickSize) ?? r.storedTickSize,
      upstoxTickSize: normalizeTickDecimalString(r.upstoxTickSize) ?? r.upstoxTickSize,
      fyersTickSize: normalizeTickDecimalString(r.fyersTickSize) ?? r.fyersTickSize,
      targetTickSize: normalizeTickDecimalString(r.targetTickSize) ?? r.targetTickSize,
      reason: r.reason
    }));
  const payload: Record<string, unknown> = {
    version: SUPPORTED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_VERSION,
    generatedAt: args.generatedAt,
    basis: args.basis,
    counts: { rows: rows.length },
    rows
  };
  return { ...payload, rows, checksum: computeUpstoxTickAmbiguousResolutionChecksum(payload) } as UpstoxTickAmbiguousResolutionFile;
}

function resolveUpstoxTickAmbiguousResolutionInput(
  input: string | UpstoxTickAmbiguousResolutionFile
): UpstoxTickAmbiguousResolutionFile {
  if (typeof input === "string") return loadUpstoxTickAmbiguousResolutionFromFile(input);
  return validateUpstoxTickAmbiguousResolutionRecord(input);
}

function parseJsonObjectTick(text: string | null | undefined): Record<string, unknown> | null {
  if (text == null || text === "") return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function tickEvidenceValues(...values: unknown[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (v === undefined || v === null) continue;
    const n = normalizeTickDecimalString(v);
    if (n !== null && !out.includes(n)) out.push(n);
  }
  return out;
}

export function planUpstoxTickSizeCorrection(sqlite: Database, opts: UpstoxTickSizeCorrectionPlanOptions = {}): UpstoxTickSizeCorrectionPlan {
  // Structural/checksum/version validation of an explicit resolution
  // throws before any DB work (fail-closed); DB-state exact-match
  // validation below is collected into `problems` so a real run STOPs
  // via the existing validation-failed path and a dry run reports it.
  const resolutionFile = opts.explicitResolution !== undefined
    ? resolveUpstoxTickAmbiguousResolutionInput(opts.explicitResolution)
    : null;
  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const empty: UpstoxTickSizeCorrectionPlan = {
    totalContracts: 0, convertible: [], alreadyCorrect: 0, fyersSourced: 0,
    unknownSource: 0, nullTick: 0, noEvidence: [], ambiguous: [],
    byOldToNew: {}, byOldValue: {}, projectedByValue: {},
    beforeCountsByValue: {}, beforeCountsBySource: {},
    mappingsToNormalize: [], problems, explicitResolution: null
  };
  if (!tableExists0012(sqlite, "derivative_contracts") || !tableExists0012(sqlite, "canonical_instruments")
    || !tableExists0012(sqlite, "provider_instrument_mappings") || !tableExists0012(sqlite, "app_meta")) {
    return empty;
  }

  const integrityRows = sqlite.query("PRAGMA integrity_check").all() as Row0012[];
  const integrityValues = integrityRows.map((r) => String(Object.values(r)[0] ?? ""));
  if (!(integrityValues.length === 1 && integrityValues[0] === "ok")) {
    problems.push({ check: "integrity_check", detail: { values: integrityValues } });
  }
  const fkRows = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
  if (fkRows.length > 0) problems.push({ check: "foreign_key_check", detail: { count: fkRows.length } });

  const contracts = sqlite.query(`
    SELECT dc.canonical_id, dc.tick_size, dc.contract_source, dc.supplemental_meta_json,
           ci.source_meta_json AS canonical_source_meta_json, ci.provenance_json AS canonical_provenance_json
    FROM derivative_contracts dc
    JOIN canonical_instruments ci ON ci.canonical_id = dc.canonical_id
    ORDER BY dc.canonical_id
  `).all() as Row0012[];

  const upstoxMappingsByCanonical = new Map<string, Row0012[]>();
  for (const r of sqlite.query("SELECT id, canonical_id, source_meta_json FROM provider_instrument_mappings WHERE provider = 'UPSTOX' ORDER BY id").all() as Row0012[]) {
    const cid = String(r.canonical_id);
    if (!upstoxMappingsByCanonical.has(cid)) upstoxMappingsByCanonical.set(cid, []);
    upstoxMappingsByCanonical.get(cid)!.push(r);
  }
  const fyersDaByCanonical = new Map<string, string[]>();
  for (const r of sqlite.query("SELECT canonical_id, source_meta_json FROM provider_instrument_mappings WHERE provider = 'FYERS'").all() as Row0012[]) {
    const meta = parseJsonObjectTick(r.source_meta_json as string | null);
    const da = meta?.derivativeAttributes as Record<string, unknown> | undefined;
    const vals = tickEvidenceValues(da?.tickSize);
    if (vals.length === 0) continue;
    const cid = String(r.canonical_id);
    const existing = fyersDaByCanonical.get(cid) ?? [];
    for (const v of vals) if (!existing.includes(v)) existing.push(v);
    fyersDaByCanonical.set(cid, existing);
  }

  const plan: UpstoxTickSizeCorrectionPlan = { ...empty, problems, totalContracts: contracts.length };

  for (const row of contracts) {
    const canonicalId = String(row.canonical_id);
    const storedRaw = row.tick_size as string | null;
    const contractSource = (row.contract_source as string | null) ?? null;
    const bySourceKey = contractSource ?? "(null)";
    plan.beforeCountsBySource[bySourceKey] = (plan.beforeCountsBySource[bySourceKey] ?? 0) + 1;
    if (storedRaw != null) {
      plan.beforeCountsByValue[storedRaw] = (plan.beforeCountsByValue[storedRaw] ?? 0) + 1;
      plan.byOldValue[storedRaw] = (plan.byOldValue[storedRaw] ?? 0) + 1;
    }
    if (storedRaw == null || String(storedRaw).trim() === "") { plan.nullTick += 1; continue; }

    const stored = normalizeTickDecimalString(storedRaw);
    if (stored === null || stored === "0" || stored.startsWith("-")) {
      plan.ambiguous.push({ canonicalId, tickSize: storedRaw, contractSource, rawPaise: null, evidenceKind: null, reason: "invalid_stored_tick_size" });
      continue;
    }

    const canonicalMeta = parseJsonObjectTick(row.canonical_source_meta_json as string | null);
    const supplementalMeta = parseJsonObjectTick(row.supplemental_meta_json as string | null);
    const canonicalProvenance = parseJsonObjectTick(row.canonical_provenance_json as string | null);
    const provenanceUpstox = canonicalProvenance?.provider === "UPSTOX" || canonicalProvenance?.source === "UPSTOX_BOD_MASTER";

    if (contractSource === "FYERS_SYMBOL_MASTER") { plan.fyersSourced += 1; continue; }
    const isCandidate = contractSource === "UPSTOX_BOD_MASTER" || (contractSource == null && provenanceUpstox);
    if (!isCandidate) { plan.unknownSource += 1; continue; }

    const mappings = upstoxMappingsByCanonical.get(canonicalId) ?? [];
    const mappingMetas = mappings.map((m) => ({ row: m, meta: parseJsonObjectTick(m.source_meta_json as string | null) }));
    const rawValues = tickEvidenceValues(
      canonicalMeta?.tick_size_raw,
      supplementalMeta?.tick_size_raw,
      ...mappingMetas.map((x) => x.meta?.tick_size_raw)
    );
    const daValues = tickEvidenceValues(
      ...mappingMetas.map((x) => (x.meta?.derivativeAttributes as Record<string, unknown> | undefined)?.tickSize)
    );

    let rawPaise: string | null = null;
    let evidenceKind: "tick_size_raw" | "derivativeAttributes" | null = null;
    if (rawValues.length > 1) {
      plan.ambiguous.push({ canonicalId, tickSize: storedRaw, contractSource, rawPaise: rawValues[0] ?? null, evidenceKind: "tick_size_raw", reason: "conflicting_tick_size_raw_evidence" });
      continue;
    }
    if (rawValues.length === 1) {
      rawPaise = rawValues[0]!;
      evidenceKind = "tick_size_raw";
      const rupees = paiseToRupeesDecimalString(rawPaise)!;
      if (daValues.some((da) => da !== rawPaise && da !== rupees)) {
        plan.ambiguous.push({ canonicalId, tickSize: storedRaw, contractSource, rawPaise, evidenceKind, reason: "derivativeAttributes_conflicts_with_tick_size_raw" });
        continue;
      }
    } else if (daValues.length > 1) {
      plan.ambiguous.push({ canonicalId, tickSize: storedRaw, contractSource, rawPaise: daValues[0] ?? null, evidenceKind: "derivativeAttributes", reason: "conflicting_derivativeAttributes_evidence" });
      continue;
    } else if (daValues.length === 1) {
      rawPaise = daValues[0]!;
      evidenceKind = "derivativeAttributes";
      // Da-only fallback disambiguation: if a FYERS mapping records the
      // same numeric tickSize, the Upstox value may already be rupees
      // (post-fix imports carry tick_size_raw, so this only fires on
      // genuinely ambiguous data) — fail closed instead of guessing.
      const fyersDa = fyersDaByCanonical.get(canonicalId) ?? [];
      if (fyersDa.includes(rawPaise) && stored === rawPaise) {
        plan.ambiguous.push({ canonicalId, tickSize: storedRaw, contractSource, rawPaise, evidenceKind, reason: "derivativeAttributes_ambiguous_rupees_or_paise" });
        continue;
      }
    } else {
      plan.noEvidence.push({ canonicalId, tickSize: storedRaw, contractSource, reason: "no_upstox_raw_evidence" });
      continue;
    }

    const rupees = paiseToRupeesDecimalString(rawPaise)!;
    if (stored === rupees) { plan.alreadyCorrect += 1; continue; }
    if (stored !== rawPaise) {
      plan.ambiguous.push({ canonicalId, tickSize: storedRaw, contractSource, rawPaise, evidenceKind, reason: "stored_matches_neither_raw_nor_raw_div_100" });
      continue;
    }

    // Provably paise: stored == rawPaise, Upstox-sourced.
    plan.convertible.push({ canonicalId, oldTickSize: storedRaw, newTickSize: rupees, rawPaise: rawPaise!, evidenceKind: evidenceKind!, contractSource });
    const pairKey = `${storedRaw}->${rupees}`;
    plan.byOldToNew[pairKey] = (plan.byOldToNew[pairKey] ?? 0) + 1;
    for (const { row: mRow, meta } of mappingMetas) {
      const daObj = meta?.derivativeAttributes as Record<string, unknown> | undefined;
      if (!meta || !daObj || daObj.tickSize === undefined) continue;
      const daNorm = normalizeTickDecimalString(daObj.tickSize);
      if (daNorm !== rawPaise) continue; // already rupees (or checked above)
      const newDaValue = typeof daObj.tickSize === "number" ? Number(rupees) : rupees;
      const newMeta = { ...meta, derivativeAttributes: { ...daObj, tickSize: newDaValue } };
      plan.mappingsToNormalize.push({ mappingId: Number(mRow.id), canonicalId, newSourceMetaJson: JSON.stringify(newMeta) });
    }
  }

  if (resolutionFile) {
    let resolvedCount = 0;
    const arraysEqual = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
    for (const row of resolutionFile.rows) {
      const ambIndex = plan.ambiguous.findIndex((a) => a.canonicalId === row.canonicalId);
      if (ambIndex === -1) {
        problems.push({
          check: "explicit_resolution_row_not_ambiguous",
          detail: {
            canonicalId: row.canonicalId, storedTickSize: row.storedTickSize,
            upstoxTickSize: row.upstoxTickSize, fyersTickSize: row.fyersTickSize, targetTickSize: row.targetTickSize
          }
        });
        continue;
      }
      const amb = plan.ambiguous[ambIndex]!;
      const upMappings = sqlite.query(
        "SELECT id, native_identifier, source_meta_json FROM provider_instrument_mappings WHERE provider = 'UPSTOX' AND canonical_id = ? ORDER BY native_identifier, id"
      ).all(row.canonicalId) as Row0012[];
      const fyMappings = sqlite.query(
        "SELECT id, native_identifier, source_meta_json FROM provider_instrument_mappings WHERE provider = 'FYERS' AND canonical_id = ? ORDER BY native_identifier, id"
      ).all(row.canonicalId) as Row0012[];
      const dbUpNatives = [...new Set(upMappings.map((m) => String(m.native_identifier)))].sort();
      const dbFyNatives = [...new Set(fyMappings.map((m) => String(m.native_identifier)))].sort();
      const dbUpDa = tickEvidenceValues(...upMappings.map((m) => {
        const meta = parseJsonObjectTick(m.source_meta_json as string | null);
        return (meta?.derivativeAttributes as Record<string, unknown> | undefined)?.tickSize;
      }));
      const dbFyDa = tickEvidenceValues(...fyMappings.map((m) => {
        const meta = parseJsonObjectTick(m.source_meta_json as string | null);
        return (meta?.derivativeAttributes as Record<string, unknown> | undefined)?.tickSize;
      }));
      const mismatches: string[] = [];
      if (!arraysEqual(dbUpNatives, [...row.nativeIdentifiers].sort())) mismatches.push("nativeIdentifiers");
      if (!arraysEqual(dbFyNatives, [...row.fyersNativeIdentifiers].sort())) mismatches.push("fyersNativeIdentifiers");
      if (amb.tickSize !== row.storedTickSize) mismatches.push("storedTickSize");
      if (!(dbUpDa.length === 1 && dbUpDa[0] === row.upstoxTickSize)) mismatches.push("upstoxTickSize");
      if (!(dbFyDa.length === 1 && dbFyDa[0] === row.fyersTickSize)) mismatches.push("fyersTickSize");
      if (row.targetTickSize !== paiseToRupeesDecimalString(row.upstoxTickSize)) mismatches.push("targetTickSize");
      if (amb.rawPaise !== null && amb.rawPaise !== row.upstoxTickSize) mismatches.push("rawPaise");
      if (mismatches.length > 0) {
        problems.push({
          check: "explicit_resolution_mismatch",
          detail: {
            canonicalId: row.canonicalId,
            mismatches,
            expected: {
              nativeIdentifiers: row.nativeIdentifiers, fyersNativeIdentifiers: row.fyersNativeIdentifiers,
              storedTickSize: row.storedTickSize, upstoxTickSize: row.upstoxTickSize,
              fyersTickSize: row.fyersTickSize, targetTickSize: row.targetTickSize
            },
            actual: {
              nativeIdentifiers: dbUpNatives, fyersNativeIdentifiers: dbFyNatives,
              storedTickSize: amb.tickSize, upstoxTickSize: dbUpDa, fyersTickSize: dbFyDa, rawPaise: amb.rawPaise
            }
          }
        });
        continue;
      }
      // Exact match: resolve this ambiguous row exactly as listed.
      plan.ambiguous.splice(ambIndex, 1);
      resolvedCount += 1;
      plan.convertible.push({
        canonicalId: row.canonicalId, oldTickSize: row.storedTickSize, newTickSize: row.targetTickSize,
        rawPaise: row.upstoxTickSize, evidenceKind: "explicit_resolution", contractSource: amb.contractSource
      });
      const pairKey = `${row.storedTickSize}->${row.targetTickSize}`;
      plan.byOldToNew[pairKey] = (plan.byOldToNew[pairKey] ?? 0) + 1;
      for (const mRow of upMappings) {
        const meta = parseJsonObjectTick(mRow.source_meta_json as string | null);
        const daObj = meta?.derivativeAttributes as Record<string, unknown> | undefined;
        if (!meta || !daObj || daObj.tickSize === undefined) continue;
        const daNorm = normalizeTickDecimalString(daObj.tickSize);
        if (daNorm !== row.upstoxTickSize) continue;
        const newDaValue = typeof daObj.tickSize === "number" ? Number(row.targetTickSize) : row.targetTickSize;
        const newMeta = { ...meta, derivativeAttributes: { ...daObj, tickSize: newDaValue } };
        plan.mappingsToNormalize.push({ mappingId: Number(mRow.id), canonicalId: row.canonicalId, newSourceMetaJson: JSON.stringify(newMeta) });
      }
    }
    plan.convertible.sort((a, b) => (a.canonicalId < b.canonicalId ? -1 : a.canonicalId > b.canonicalId ? 1 : 0));
    plan.explicitResolution = {
      version: resolutionFile.version, checksum: resolutionFile.checksum,
      rows: resolutionFile.rows.length, resolved: resolvedCount
    };
  }

  plan.projectedByValue = { ...plan.beforeCountsByValue };
  for (const c of plan.convertible) {
    plan.projectedByValue[c.oldTickSize] = (plan.projectedByValue[c.oldTickSize] ?? 0) - 1;
    if (plan.projectedByValue[c.oldTickSize] === 0) delete plan.projectedByValue[c.oldTickSize];
    plan.projectedByValue[c.newTickSize] = (plan.projectedByValue[c.newTickSize] ?? 0) + 1;
  }
  for (const a of plan.ambiguous) {
    problems.push({ check: "ambiguous_row", detail: { canonicalId: a.canonicalId, tickSize: a.tickSize, contractSource: a.contractSource, rawPaise: a.rawPaise, evidenceKind: a.evidenceKind, reason: a.reason } });
  }
  return plan;
}

export function repairUpstoxTickSizePaise(sqlite: Database, opts: UpstoxTickSizeCorrectionOptions = {}): UpstoxTickSizeCorrectionResult {
  const dryRun = opts.dryRun === true;
  const baseResult = (over: Partial<UpstoxTickSizeCorrectionResult>): UpstoxTickSizeCorrectionResult => ({
    skipped: false, reason: null, dryRun, marker: null,
    totalContracts: 0, convertible: 0, wouldChange: [],
    alreadyCorrect: 0, fyersSourced: 0, unknownSource: 0, nullTick: 0,
    noEvidence: [], ambiguous: [], mappingsNormalized: 0,
    byOldToNew: {}, byOldValue: {}, byNewValue: {},
    beforeCountsByValue: {}, afterCountsByValue: {}, beforeCountsBySource: {},
    problems: [], explicitResolutionResolved: 0, explicitResolutionChecksum: null, ...over
  });

  if (!tableExists0012(sqlite, "derivative_contracts") || !tableExists0012(sqlite, "canonical_instruments")
    || !tableExists0012(sqlite, "provider_instrument_mappings") || !tableExists0012(sqlite, "app_meta")) {
    return baseResult({ skipped: true, reason: "no-tables" });
  }

  const markerRow = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string } | null;
  if (markerRow) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(markerRow.value) as unknown; } catch { parsed = markerRow.value; }
    return baseResult({ skipped: true, reason: "marker-exists", marker: parsed });
  }

  // Explicit resolution resolution order: caller option, then the
  // MARKETHUB_UPSTOX_TICK_RESOLUTION_PATH env var (pinned-checksum
  // verified). There is no developer-machine/temp default: with neither
  // configured, ambiguous rows fail closed below (in production with a
  // dedicated NOT_CONFIGURED error naming the env var).
  let effectiveResolution = opts.explicitResolution;
  let resolutionConfigured = effectiveResolution !== undefined;
  if (!resolutionConfigured) {
    const envPath = resolveUpstoxTickAmbiguousResolutionPath();
    if (envPath) {
      effectiveResolution = loadPinnedUpstoxTickAmbiguousResolutionFromFile(envPath);
      resolutionConfigured = true;
    }
  }
  const plan = planUpstoxTickSizeCorrection(sqlite, effectiveResolution !== undefined ? { explicitResolution: effectiveResolution } : {});
  const planResult = (over: Partial<UpstoxTickSizeCorrectionResult>): UpstoxTickSizeCorrectionResult => baseResult({
    totalContracts: plan.totalContracts,
    convertible: plan.convertible.length,
    wouldChange: plan.convertible,
    alreadyCorrect: plan.alreadyCorrect,
    fyersSourced: plan.fyersSourced,
    unknownSource: plan.unknownSource,
    nullTick: plan.nullTick,
    noEvidence: plan.noEvidence,
    ambiguous: plan.ambiguous,
    byOldToNew: plan.byOldToNew,
    byOldValue: plan.byOldValue,
    byNewValue: plan.projectedByValue,
    beforeCountsByValue: plan.beforeCountsByValue,
    afterCountsByValue: plan.projectedByValue,
    beforeCountsBySource: plan.beforeCountsBySource,
    problems: plan.problems,
    explicitResolutionResolved: plan.explicitResolution?.resolved ?? 0,
    explicitResolutionChecksum: plan.explicitResolution?.checksum ?? null,
    ...over
  });

  if (dryRun) {
    // Report the planned mapping count (not 0): dry-run writes nothing,
    // but callers must see how many mappings a real run would normalize.
    return planResult({ skipped: false, reason: "dry-run", mappingsNormalized: plan.mappingsToNormalize.length });
  }

  if (!resolutionConfigured && plan.ambiguous.length > 0 && isProductionEnv()) {
    const err = new Error(
      `UPSTOX_TICK_RESOLUTION_NOT_CONFIGURED: ${plan.ambiguous.length} ambiguous Upstox tick row(s) require an explicit resolution; ` +
      `set ${UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV} to the committed artifact (${DEFAULT_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH})`
    );
    (err as Error & { code?: string; problems?: unknown }).code = "UPSTOX_TICK_RESOLUTION_NOT_CONFIGURED";
    (err as Error & { code?: string; problems?: unknown }).problems = plan.problems;
    throw err;
  }

  if (plan.problems.length > 0) {
    const err = new Error(`UPSTOX_TICK_SIZE_CORRECTION_VALIDATION_FAILED: ${plan.problems.length} issue(s)`);
    (err as Error & { code?: string; problems?: unknown }).code = "UPSTOX_TICK_SIZE_CORRECTION_VALIDATION_FAILED";
    (err as Error & { code?: string; problems?: unknown }).problems = plan.problems;
    throw err;
  }

  if (plan.convertible.length === 0 && plan.mappingsToNormalize.length === 0) {
    // Nothing provably paise (fresh DB / already-rupee DB): no marker,
    // mirroring repair0012's no-stale-rows behaviour, so a later
    // pre-fix-shaped import would still be corrected. Post-fix imports
    // carry tick_size_raw and classify as alreadyCorrect above.
    return planResult({ skipped: true, reason: "no-convertible-rows" });
  }

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const markerInside = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string } | null;
    if (markerInside) {
      sqlite.exec("ROLLBACK");
      let parsed: unknown = null;
      try { parsed = JSON.parse(markerInside.value) as unknown; } catch { parsed = markerInside.value; }
      return baseResult({ skipped: true, reason: "marker-exists", marker: parsed });
    }

    for (const c of plan.convertible) {
      const n = runChanges0012(sqlite, "UPDATE derivative_contracts SET tick_size = ? WHERE canonical_id = ? AND tick_size = ?", [c.newTickSize, c.canonicalId, c.oldTickSize]);
      if (n !== 1) throw Object.assign(new Error(`UPSTOX_TICK_SIZE_CORRECTION_UPDATE_FAILED: ${c.canonicalId}`), { code: "UPSTOX_TICK_SIZE_CORRECTION_UPDATE_FAILED" });
    }
    for (const m of plan.mappingsToNormalize) {
      const n = runChanges0012(sqlite, "UPDATE provider_instrument_mappings SET source_meta_json = ? WHERE id = ?", [m.newSourceMetaJson, m.mappingId]);
      if (n !== 1) throw Object.assign(new Error(`UPSTOX_TICK_SIZE_CORRECTION_MAPPING_UPDATE_FAILED: ${m.mappingId}`), { code: "UPSTOX_TICK_SIZE_CORRECTION_MAPPING_UPDATE_FAILED" });
    }

    opts.beforeCommit?.();

    // --- In-transaction invariants (rollback on any breach) ---
    const invariantFailures: string[] = [];
    for (const c of plan.convertible) {
      const row = sqlite.query("SELECT tick_size FROM derivative_contracts WHERE canonical_id = ?").get(c.canonicalId) as { tick_size: string } | null;
      if (!row || row.tick_size !== c.newTickSize) invariantFailures.push(`tick_not_converted:${c.canonicalId}`);
    }
    const afterCountsByValue: Record<string, number> = {};
    for (const r of sqlite.query("SELECT tick_size, COUNT(*) AS n FROM derivative_contracts GROUP BY tick_size").all() as Row0012[]) {
      afterCountsByValue[String(r.tick_size)] = Number(r.n);
    }
    const projectedKeys = new Set([...Object.keys(plan.projectedByValue), ...Object.keys(afterCountsByValue)]);
    for (const k of projectedKeys) {
      if ((plan.projectedByValue[k] ?? 0) !== (afterCountsByValue[k] ?? 0)) invariantFailures.push(`counts_by_value:${k}`);
    }
    const totalAfter = countTable0012(sqlite, "derivative_contracts");
    if (totalAfter !== plan.totalContracts) invariantFailures.push(`total_contracts=${totalAfter}!=${plan.totalContracts}`);
    const fkAfter = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
    if (fkAfter.length > 0) invariantFailures.push(`foreign_key_check=${fkAfter.length}`);
    if (invariantFailures.length > 0) {
      throw Object.assign(new Error(`UPSTOX_TICK_SIZE_CORRECTION_INVARIANT_FAILED: ${invariantFailures.join("; ")}`), { code: "UPSTOX_TICK_SIZE_CORRECTION_INVARIANT_FAILED" });
    }

    const completedAt = opts.now ?? new Date().toISOString();
    const updatedAtMs = opts.now ? (Number.isNaN(Date.parse(opts.now)) ? Date.now() : Date.parse(opts.now)) : Date.now();
    const marker = {
      version: 1,
      correction: "upstox_tick_size_paise_to_rupees",
      completedAt,
      totalContracts: plan.totalContracts,
      convertible: plan.convertible.length,
      alreadyCorrect: plan.alreadyCorrect,
      fyersSourced: plan.fyersSourced,
      unknownSource: plan.unknownSource,
      nullTick: plan.nullTick,
      noEvidence: plan.noEvidence.length,
      mappingsNormalized: plan.mappingsToNormalize.length,
      byOldToNew: plan.byOldToNew,
      beforeCountsByValue: plan.beforeCountsByValue,
      afterCountsByValue,
      beforeCountsBySource: plan.beforeCountsBySource,
      ...(plan.explicitResolution ? { explicitResolution: plan.explicitResolution } : {})
    };
    runChanges0012(sqlite, "INSERT INTO app_meta(key, value, updated_at) VALUES (?, ?, ?)", [UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY, JSON.stringify(marker), updatedAtMs]);
    sqlite.exec("COMMIT");
    return planResult({ skipped: false, reason: null, marker, mappingsNormalized: plan.mappingsToNormalize.length, afterCountsByValue, byNewValue: afterCountsByValue });
  } catch (e) {
    try { sqlite.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}

/**
 * UPSTOX mapping derivativeAttributes.tickSize residue cleanup
 * (forward-only, startup-idempotent, separate from the contract
 * correction above): the contract correction only normalizes Upstox
 * mappings on contracts it converts, so Upstox mappings on
 * FYERS_SYMBOL_MASTER contracts (already rupee-valued, never converted
 * by that pass) can still carry paise derivativeAttributes.tickSize
 * (e.g. 5 / 1 while the contract tick is 0.05 / 0.01 rupees). This pass
 * normalizes ONLY those mapping attributes, in one transaction under
 * its own app_meta marker, and only with unambiguous evidence:
 *  - DA == 100 x the canonical contract's rupee tick, or
 *  - DA == the same mapping's preserved raw `tick_size_raw` (paise),
 * and every other present evidence agrees on the same rupee target.
 * Already-rupee DA (DA == contract tick, or DA == tick_size_raw/100)
 * is never divided again. DA matching neither rule (or conflicting
 * evidence) is reported as ambiguous and left unchanged; a real run
 * does NOT stop on ambiguous residue (it is pre-existing), it reports
 * counts. Assumes canonical contract ticks are rupee-valued, i.e. it
 * runs after repairUpstoxTickSizePaise in runMigrations. Dry-run
 * reports the planned count and writes nothing.
 */
export const UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY = "upstox_mapping_da_tick_size_residue_cleanup";

export interface UpstoxMappingDaResidueCleanupOptions {
  now?: string;
  /** Report every mapping that would change, without writing anything. */
  dryRun?: boolean;
  /**
   * Test/ops hook invoked inside the transaction after updates and
   * before the marker insert/commit. Throwing rolls back the whole
   * cleanup (used to prove rollback on forced failure).
   */
  beforeCommit?: () => void;
}

export type UpstoxMappingDaResidueEvidenceKind =
  | "contract_tick_x100"
  | "tick_size_raw"
  | "contract_tick_x100_and_tick_size_raw";

export interface UpstoxMappingDaResidueWouldChange {
  mappingId: number;
  canonicalId: string;
  nativeIdentifier: string | null;
  contractSource: string | null;
  contractTickSize: string | null;
  tickSizeRaw: string | null;
  oldDaTickSize: string;
  newDaTickSize: string;
  evidenceKind: UpstoxMappingDaResidueEvidenceKind;
}

export interface UpstoxMappingDaResidueAmbiguousRow {
  mappingId: number;
  canonicalId: string;
  nativeIdentifier: string | null;
  contractSource: string | null;
  contractTickSize: string | null;
  daTickSize: string | null;
  tickSizeRaw: string | null;
  reason: string;
}

export interface UpstoxMappingDaResidueCleanupPlan {
  totalUpstoxMappings: number;
  convertible: UpstoxMappingDaResidueWouldChange[];
  alreadyCorrect: number;
  ambiguous: UpstoxMappingDaResidueAmbiguousRow[];
  noDa: number;
  noContract: number;
  byOldToNew: Record<string, number>;
  byContractSource: Record<string, number>;
  mappingsToNormalize: Array<{ mappingId: number; canonicalId: string; newSourceMetaJson: string }>;
  problems: Array<{ check: string; detail: Record<string, unknown> }>;
}

export interface UpstoxMappingDaResidueCleanupResult {
  skipped: boolean;
  reason: string | null;
  dryRun: boolean;
  marker: unknown;
  totalUpstoxMappings: number;
  convertible: number;
  wouldChange: UpstoxMappingDaResidueWouldChange[];
  alreadyCorrect: number;
  ambiguous: UpstoxMappingDaResidueAmbiguousRow[];
  noDa: number;
  noContract: number;
  /** Real run: mappings actually normalized. Dry-run: planned count. */
  mappingsNormalized: number;
  byOldToNew: Record<string, number>;
  byContractSource: Record<string, number>;
  problems: Array<{ check: string; detail: Record<string, unknown> }>;
}

export function planUpstoxMappingDaResidueCleanup(sqlite: Database): UpstoxMappingDaResidueCleanupPlan {
  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const empty: UpstoxMappingDaResidueCleanupPlan = {
    totalUpstoxMappings: 0, convertible: [], alreadyCorrect: 0, ambiguous: [],
    noDa: 0, noContract: 0, byOldToNew: {}, byContractSource: {},
    mappingsToNormalize: [], problems
  };
  if (!tableExists0012(sqlite, "derivative_contracts") || !tableExists0012(sqlite, "provider_instrument_mappings")
    || !tableExists0012(sqlite, "app_meta")) {
    return empty;
  }

  const integrityRows = sqlite.query("PRAGMA integrity_check").all() as Row0012[];
  const integrityValues = integrityRows.map((r) => String(Object.values(r)[0] ?? ""));
  if (!(integrityValues.length === 1 && integrityValues[0] === "ok")) {
    problems.push({ check: "integrity_check", detail: { values: integrityValues } });
  }
  const fkRows = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
  if (fkRows.length > 0) problems.push({ check: "foreign_key_check", detail: { count: fkRows.length } });

  const contractByCanonical = new Map<string, { tickSize: string | null; contractSource: string | null }>();
  for (const r of sqlite.query("SELECT canonical_id, tick_size, contract_source FROM derivative_contracts").all() as Row0012[]) {
    contractByCanonical.set(String(r.canonical_id), {
      tickSize: (r.tick_size as string | null) ?? null,
      contractSource: (r.contract_source as string | null) ?? null
    });
  }

  const mappings = sqlite.query(
    "SELECT id, canonical_id, native_identifier, source_meta_json FROM provider_instrument_mappings WHERE provider = 'UPSTOX' ORDER BY id"
  ).all() as Row0012[];

  const plan: UpstoxMappingDaResidueCleanupPlan = { ...empty, problems, totalUpstoxMappings: mappings.length };

  for (const mRow of mappings) {
    const mappingId = Number(mRow.id);
    const canonicalId = String(mRow.canonical_id);
    const nativeIdentifier = (mRow.native_identifier as string | null) ?? null;
    const contract = contractByCanonical.get(canonicalId) ?? null;
    if (!contract) plan.noContract += 1;
    const contractSource = contract?.contractSource ?? null;
    const contractTickRaw = contract?.tickSize ?? null;
    const contractNorm = contractTickRaw != null && String(contractTickRaw).trim() !== ""
      ? normalizeTickDecimalString(contractTickRaw)
      : null;
    const contractValid = contractNorm !== null && contractNorm !== "0" && !contractNorm.startsWith("-");
    const contractTick = contractValid ? contractNorm : null;

    const meta = parseJsonObjectTick(mRow.source_meta_json as string | null);
    const daObj = meta?.derivativeAttributes as Record<string, unknown> | undefined;
    const daValue = daObj && typeof daObj === "object" && !Array.isArray(daObj) ? daObj.tickSize : undefined;
    if (daValue === undefined || daValue === null) { plan.noDa += 1; continue; }

    const rawValue = meta?.tick_size_raw;
    const rawPresent = rawValue !== undefined && rawValue !== null;
    const rawNorm = rawPresent ? normalizeTickDecimalString(rawValue) : null;
    const rawValid = rawNorm !== null && rawNorm !== "0" && !rawNorm.startsWith("-");
    const rawTick = rawValid ? rawNorm : null;

    const daNorm = normalizeTickDecimalString(daValue);
    const ambiguous = (reason: string, daTickSize: string | null = daNorm) => {
      plan.ambiguous.push({
        mappingId, canonicalId, nativeIdentifier, contractSource,
        contractTickSize: contractTickRaw, daTickSize, tickSizeRaw: rawPresent ? String(rawValue) : null, reason
      });
    };

    if (daNorm === null || daNorm === "0" || daNorm.startsWith("-")) {
      ambiguous("invalid_derivativeAttributes_tickSize", typeof daValue === "string" || typeof daValue === "number" ? String(daValue) : null);
      continue;
    }
    if (rawPresent && !rawValid) { ambiguous("invalid_tick_size_raw"); continue; }

    const contractX100 = contractTick !== null ? shiftTickDecimalString(contractTick, 2) : null;
    const rawRupees = rawTick !== null ? paiseToRupeesDecimalString(rawTick) : null;
    const alreadyByContract = contractTick !== null && daNorm === contractTick;
    const alreadyByRaw = rawRupees !== null && daNorm === rawRupees;
    const ruleContract = contractX100 !== null && daNorm === contractX100;
    const ruleRaw = rawTick !== null && daNorm === rawTick;

    if (alreadyByContract || alreadyByRaw) {
      // Already rupees: never divide again. If paise evidence also
      // matches, the two interpretations conflict -> ambiguous.
      if (ruleContract || ruleRaw) { ambiguous("conflicting_evidence"); continue; }
      plan.alreadyCorrect += 1;
      continue;
    }

    if (!ruleContract && !ruleRaw) {
      ambiguous(contractTick === null && rawTick === null
        ? "no_unambiguous_evidence"
        : "derivativeAttributes_matches_neither_contract_nor_raw");
      continue;
    }

    const target = ruleContract ? contractTick! : rawRupees!;
    // Every other present evidence must agree on the same target.
    if ((contractTick !== null && target !== contractTick) || (rawRupees !== null && target !== rawRupees)) {
      ambiguous("conflicting_evidence");
      continue;
    }

    const evidenceKind: UpstoxMappingDaResidueEvidenceKind = ruleContract && ruleRaw
      ? "contract_tick_x100_and_tick_size_raw"
      : ruleContract ? "contract_tick_x100" : "tick_size_raw";
    plan.convertible.push({
      mappingId, canonicalId, nativeIdentifier, contractSource,
      contractTickSize: contractTickRaw, tickSizeRaw: rawPresent ? String(rawValue) : null,
      oldDaTickSize: daNorm, newDaTickSize: target, evidenceKind
    });
    const pairKey = `${daNorm}->${target}`;
    plan.byOldToNew[pairKey] = (plan.byOldToNew[pairKey] ?? 0) + 1;
    const sourceKey = contractSource ?? "(null)";
    plan.byContractSource[sourceKey] = (plan.byContractSource[sourceKey] ?? 0) + 1;
    const newDaValue = typeof daValue === "number" ? Number(target) : target;
    const newMeta = { ...meta!, derivativeAttributes: { ...daObj!, tickSize: newDaValue } };
    plan.mappingsToNormalize.push({ mappingId, canonicalId, newSourceMetaJson: JSON.stringify(newMeta) });
  }
  return plan;
}

export function repairUpstoxMappingDaResidue(
  sqlite: Database,
  opts: UpstoxMappingDaResidueCleanupOptions = {}
): UpstoxMappingDaResidueCleanupResult {
  const dryRun = opts.dryRun === true;
  const baseResult = (over: Partial<UpstoxMappingDaResidueCleanupResult>): UpstoxMappingDaResidueCleanupResult => ({
    skipped: false, reason: null, dryRun, marker: null,
    totalUpstoxMappings: 0, convertible: 0, wouldChange: [],
    alreadyCorrect: 0, ambiguous: [], noDa: 0, noContract: 0,
    mappingsNormalized: 0, byOldToNew: {}, byContractSource: {}, problems: [], ...over
  });

  if (!tableExists0012(sqlite, "derivative_contracts") || !tableExists0012(sqlite, "provider_instrument_mappings")
    || !tableExists0012(sqlite, "app_meta")) {
    return baseResult({ skipped: true, reason: "no-tables" });
  }

  const markerRow = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY) as { value: string } | null;
  if (markerRow) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(markerRow.value) as unknown; } catch { parsed = markerRow.value; }
    return baseResult({ skipped: true, reason: "marker-exists", marker: parsed });
  }

  const plan = planUpstoxMappingDaResidueCleanup(sqlite);
  const planResult = (over: Partial<UpstoxMappingDaResidueCleanupResult>): UpstoxMappingDaResidueCleanupResult => baseResult({
    totalUpstoxMappings: plan.totalUpstoxMappings,
    convertible: plan.convertible.length,
    wouldChange: plan.convertible,
    alreadyCorrect: plan.alreadyCorrect,
    ambiguous: plan.ambiguous,
    noDa: plan.noDa,
    noContract: plan.noContract,
    byOldToNew: plan.byOldToNew,
    byContractSource: plan.byContractSource,
    problems: plan.problems,
    ...over
  });

  if (dryRun) {
    return planResult({ skipped: false, reason: "dry-run", mappingsNormalized: plan.mappingsToNormalize.length });
  }

  // Ambiguous residue does NOT stop a real run (pre-existing, reported
  // above); only structural integrity problems fail closed.
  if (plan.problems.length > 0) {
    const err = new Error(`UPSTOX_MAPPING_DA_RESIDUE_VALIDATION_FAILED: ${plan.problems.length} issue(s)`);
    (err as Error & { code?: string; problems?: unknown }).code = "UPSTOX_MAPPING_DA_RESIDUE_VALIDATION_FAILED";
    (err as Error & { code?: string; problems?: unknown }).problems = plan.problems;
    throw err;
  }

  if (plan.mappingsToNormalize.length === 0) {
    // Nothing provably paise: no marker (mirrors the contract
    // correction), so a later residue import would still be cleaned.
    return planResult({ skipped: true, reason: "no-convertible-rows" });
  }

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const markerInside = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY) as { value: string } | null;
    if (markerInside) {
      sqlite.exec("ROLLBACK");
      let parsed: unknown = null;
      try { parsed = JSON.parse(markerInside.value) as unknown; } catch { parsed = markerInside.value; }
      return baseResult({ skipped: true, reason: "marker-exists", marker: parsed });
    }

    for (const m of plan.mappingsToNormalize) {
      const n = runChanges0012(sqlite, "UPDATE provider_instrument_mappings SET source_meta_json = ? WHERE id = ?", [m.newSourceMetaJson, m.mappingId]);
      if (n !== 1) throw Object.assign(new Error(`UPSTOX_MAPPING_DA_RESIDUE_UPDATE_FAILED: ${m.mappingId}`), { code: "UPSTOX_MAPPING_DA_RESIDUE_UPDATE_FAILED" });
    }

    opts.beforeCommit?.();

    // --- In-transaction invariants (rollback on any breach) ---
    const invariantFailures: string[] = [];
    const convertibleById = new Map(plan.convertible.map((c) => [c.mappingId, c]));
    for (const m of plan.mappingsToNormalize) {
      const row = sqlite.query("SELECT source_meta_json FROM provider_instrument_mappings WHERE id = ?").get(m.mappingId) as { source_meta_json: string | null } | null;
      const meta = parseJsonObjectTick(row?.source_meta_json ?? null);
      const da = (meta?.derivativeAttributes as Record<string, unknown> | undefined)?.tickSize;
      const expected = convertibleById.get(m.mappingId)?.newDaTickSize;
      if (!row || expected === undefined || normalizeTickDecimalString(da) !== expected) {
        invariantFailures.push(`mapping_da_not_normalized:${m.mappingId}`);
      }
    }
    const totalAfter = sqlite.query("SELECT COUNT(*) AS n FROM provider_instrument_mappings WHERE provider = 'UPSTOX'").get() as { n: number } | null;
    if ((totalAfter?.n ?? 0) !== plan.totalUpstoxMappings) invariantFailures.push(`total_upstox_mappings=${totalAfter?.n ?? 0}!=${plan.totalUpstoxMappings}`);
    const fkAfter = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
    if (fkAfter.length > 0) invariantFailures.push(`foreign_key_check=${fkAfter.length}`);
    if (invariantFailures.length > 0) {
      throw Object.assign(new Error(`UPSTOX_MAPPING_DA_RESIDUE_INVARIANT_FAILED: ${invariantFailures.join("; ")}`), { code: "UPSTOX_MAPPING_DA_RESIDUE_INVARIANT_FAILED" });
    }

    const ambiguousByReason: Record<string, number> = {};
    for (const a of plan.ambiguous) ambiguousByReason[a.reason] = (ambiguousByReason[a.reason] ?? 0) + 1;
    const completedAt = opts.now ?? new Date().toISOString();
    const updatedAtMs = opts.now ? (Number.isNaN(Date.parse(opts.now)) ? Date.now() : Date.parse(opts.now)) : Date.now();
    const marker = {
      version: 1,
      correction: "upstox_mapping_da_tick_size_residue_cleanup",
      completedAt,
      totalUpstoxMappings: plan.totalUpstoxMappings,
      convertible: plan.convertible.length,
      alreadyCorrect: plan.alreadyCorrect,
      ambiguous: plan.ambiguous.length,
      ambiguousByReason,
      noDa: plan.noDa,
      noContract: plan.noContract,
      mappingsNormalized: plan.mappingsToNormalize.length,
      byOldToNew: plan.byOldToNew,
      byContractSource: plan.byContractSource
    };
    runChanges0012(sqlite, "INSERT INTO app_meta(key, value, updated_at) VALUES (?, ?, ?)", [UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY, JSON.stringify(marker), updatedAtMs]);
    sqlite.exec("COMMIT");
    return planResult({ skipped: false, reason: null, marker, mappingsNormalized: plan.mappingsToNormalize.length });
  } catch (e) {
    try { sqlite.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}

/** Alias for repairUpstoxMappingDaResidue (cleanup-pass naming). */
export const cleanupUpstoxMappingDaResidue = repairUpstoxMappingDaResidue;

/**
 * F1a index-identity variant merge repair (POST_REFRESH_FINDINGS_STUDY
 * 2026-12-12, Addenda 2-3): one-time, marker-guarded, transactional merge of
 * the two split INDEX canonical pairs created before the reviewed variant
 * map existed in shared index identity:
 *  - MIDCAP50:  retired CODE:NIFTYMID50 (FYERS) -> survivor CODE:NIFTYMIDCAP50
 *  - QUALITY30: retired CODE:NIFTY100QUALTY30 (UPSTOX) -> survivor
 *    CODE:NIFTYQUALITY30
 * Per pair, in ONE transaction for both pairs: fail-closed preflight against
 * the exact C1/A3.2 enumeration, remap identifier-history and taxonomy
 * evidence to the survivor, close+insert the retired provider mapping
 * (history preserved; never an in-place canonical rewrite), insert one
 * IDENTITY_MERGE provider_mapping_transitions row directly (no fabricated
 * corporate-action evidence; transitionMapping() is never used), clear the
 * retired taxonomy link+provenance, rewrite the retired identity_key to
 * `retired|<old>` and the survivor identity_key to symbol form, then write
 * the app_meta marker. Any deviation STOPs with rollback and no marker.
 *
 * Parser invariant (A3.4): loadPendingMappingTransitions() joins transitions
 * to a CURRENT mapping on the OLD canonical. After this merge commits, the
 * current FYERS (resp. UPSTOX) mapping for the native identifier points at
 * the survivor, so the IDENTITY_MERGE row can never be selected by that
 * loader. If the invariant were ever broken, the loader fails loud
 * (CORRUPT_TRANSITION_EVIDENCE), never silently.
 *
 * Absent-pair convention (mirrors 0012 no-stale-rows / tick
 * no-convertible-rows): a pair whose canonicals are both absent is skipped
 * gracefully. The marker is written only when at least one pair was present
 * and merged; a database with neither pair (e.g. fresh) is a no-op with NO
 * marker, so a later-restored pre-merge database is still repaired.
 */
export const INDEX_IDENTITY_MERGE_MARKER_KEY = "index_identity_variant_merge_f1a";

export interface IndexIdentityMergeOptions {
  now?: string;
  /**
   * Test/ops hook invoked inside the transaction after mutations and
   * before in-transaction invariants/marker insert. Throwing rolls back
   * the whole merge (used to prove rollback on forced failure).
   */
  beforeCommit?: () => void;
}

export interface IndexIdentityMergePairResult {
  pair: string;
  status: "merged" | "absent";
  variant: { from: string; to: string };
  survivorCanonicalId: string;
  retiredCanonicalId: string;
  provider: string;
  nativeIdentifier: string;
  survivorNativeIdentifier: string | null;
  identifiersRemapped: number;
  evidenceRemapped: number;
  mappingsClosed: number;
  mappingsInserted: number;
  transitionsInserted: number;
  retiredIdentityKeyBefore: string | null;
  retiredIdentityKeyAfter: string | null;
  survivorIdentityKeyBefore: string | null;
  survivorIdentityKeyAfter: string | null;
}

export interface IndexIdentityMergeResult {
  skipped: boolean;
  reason: string | null;
  marker: unknown;
  pairs: IndexIdentityMergePairResult[];
}

/** Deterministic IDENTITY_MERGE transition id (domain-separated; TRANSITION_ID_RE format). */
export function computeIdentityMergeTransitionId(provider: string, nativeIdentifier: string, oldCanonicalId: string, newCanonicalId: string): string {
  const hex = createHash("sha256").update(`IDENTITY_MERGE|${provider}|${nativeIdentifier}|${oldCanonicalId}|${newCanonicalId}`, "utf8").digest("hex");
  return `sha256:${hex.slice(0, 32)}`;
}

interface F1aPairDef {
  pair: string;
  survivorId: string;
  retiredId: string;
  provider: string;
  nativeIdentifier: string;
  survivorProvider: string;
  survivorNativeIdentifier: string | null;
  variantFrom: string;
  variantTo: string;
  rawSymbolKey: string;
  rawProviderSymbol: string;
  expectedRetiredIdentifiers: number;
  expectedSurvivorIdentifiers: number;
  expectedEvidenceTotal: number;
}

const F1A_PAIRS: F1aPairDef[] = [
  {
    pair: "MIDCAP50",
    survivorId: "cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMIDCAP50",
    retiredId: "cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMID50",
    provider: "FYERS",
    nativeIdentifier: "NSE:NIFTYMIDCAP50-INDEX",
    survivorProvider: "UPSTOX",
    // The study pins the survivor's provider but not its exact Upstox
    // instrument_key string; preflight asserts provider + NSE_INDEX shape
    // for this side and records the actual native in the marker.
    survivorNativeIdentifier: null,
    variantFrom: "NIFTYMID50",
    variantTo: "NIFTYMIDCAP50",
    rawSymbolKey: "exSymbol",
    rawProviderSymbol: "NIFTYMID50",
    expectedRetiredIdentifiers: 2,
    expectedSurvivorIdentifiers: 3,
    expectedEvidenceTotal: 6
  },
  {
    pair: "QUALITY30",
    survivorId: "cat:v1|NSE|INDEX|INDEX|CODE:NIFTYQUALITY30",
    retiredId: "cat:v1|NSE|INDEX|INDEX|CODE:NIFTY100QUALTY30",
    provider: "UPSTOX",
    nativeIdentifier: "NSE_INDEX|NIFTY100 Qualty30",
    survivorProvider: "FYERS",
    survivorNativeIdentifier: "NSE:NIFTYQUALITY30-INDEX",
    variantFrom: "NIFTY100QUALTY30",
    variantTo: "NIFTYQUALITY30",
    rawSymbolKey: "name",
    rawProviderSymbol: "NIFTY100 Qualty30",
    expectedRetiredIdentifiers: 3,
    expectedSurvivorIdentifiers: 2,
    expectedEvidenceTotal: 6
  }
];

const F1A_REQUIRED_TABLES = [
  "canonical_instruments", "provider_instrument_mappings", "provider_mapping_transitions",
  "instrument_identifier_history", "index_taxonomy_match_evidence", "app_meta",
  "derivative_contracts", "instrument_aliases", "streaming_subscriptions",
  "historical_sync_configs", "historical_candles", "candle_range_notes",
  "option_chain_capture_configs"
];

interface F1aPlannedPair {
  def: F1aPairDef;
  present: boolean;
  retiredRow: Row0012 | null;
  survivorRow: Row0012 | null;
  oldMappingRow: Row0012 | null;
  survivorMappingRow: Row0012 | null;
  retiredIdentifiers: Row0012[];
  survivorIdentifiers: Row0012[];
  retiredEvidence: Row0012[];
  survivorEvidence: Row0012[];
  retiredIdentityKeyAfter: string | null;
  survivorIdentityKeyAfter: string | null;
  transitionId: string;
  transitionEvidenceJson: string;
  transitionAlreadyPresent: boolean;
}

function f1aCount(sqlite: Database, sql: string, params: unknown[]): number {
  const row = sqlite.query(sql).get(...(params as never[])) as { n: number } | null;
  return row?.n ?? 0;
}

function f1aCanonical(sqlite: Database, canonicalId: string): Row0012 | null {
  const row = sqlite.query("SELECT * FROM canonical_instruments WHERE canonical_id = ?").get(canonicalId) as Row0012 | null;
  return row ?? null;
}

function f1aCurrentMappings(sqlite: Database, canonicalId: string): Row0012[] {
  return sqlite.query(
    "SELECT * FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL ORDER BY id"
  ).all(canonicalId) as Row0012[];
}

function f1aParseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function planIndexIdentityMerge(sqlite: Database, effectiveAt: string): { problems: Array<{ check: string; detail: Record<string, unknown> }>; pairs: F1aPlannedPair[] } {
  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const integrityRows = sqlite.query("PRAGMA integrity_check").all() as Row0012[];
  const integrityValues = integrityRows.map((r) => String(Object.values(r)[0] ?? ""));
  if (!(integrityValues.length === 1 && integrityValues[0] === "ok")) {
    problems.push({ check: "integrity_check", detail: { values: integrityValues } });
  }
  const fkRows = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
  if (fkRows.length > 0) problems.push({ check: "foreign_key_check", detail: { count: fkRows.length } });
  if (!effectiveAt || Number.isNaN(Date.parse(effectiveAt))) {
    problems.push({ check: "invalid_effective_at", detail: { effectiveAt } });
  }

  const pairs: F1aPlannedPair[] = [];
  for (const def of F1A_PAIRS) {
    const retiredRow = f1aCanonical(sqlite, def.retiredId);
    const survivorRow = f1aCanonical(sqlite, def.survivorId);
    const transitionId = computeIdentityMergeTransitionId(def.provider, def.nativeIdentifier, def.retiredId, def.survivorId);
    const planned: F1aPlannedPair = {
      def, present: false, retiredRow, survivorRow,
      oldMappingRow: null, survivorMappingRow: null,
      retiredIdentifiers: [], survivorIdentifiers: [], retiredEvidence: [], survivorEvidence: [],
      retiredIdentityKeyAfter: null, survivorIdentityKeyAfter: null,
      transitionId, transitionEvidenceJson: "", transitionAlreadyPresent: false
    };
    pairs.push(planned);

    if (!retiredRow && !survivorRow) continue; // entirely absent: skip gracefully
    planned.present = true;
    if (!retiredRow || !survivorRow) {
      problems.push({ check: "canonical_missing_partial", detail: { pair: def.pair, retiredPresent: !!retiredRow, survivorPresent: !!survivorRow } });
      continue;
    }

    // Canonical shape: NSE INDEX rows whose symbols are the expected variant forms.
    const shape = (row: Row0012, side: string, expectedCode: string) => {
      if (row.exchange !== "NSE" || row.segment !== "INDEX" || row.instrument_category !== "INDEX") {
        problems.push({ check: "canonical_shape", detail: { pair: def.pair, side, exchange: row.exchange ?? null, segment: row.segment ?? null, instrumentCategory: row.instrument_category ?? null } });
      }
      const symbol = String(row.canonical_symbol ?? "");
      // Raw-code comparison (no variant map): retired must be the variant
      // source form, survivor the variant target form.
      if (normIndexCode(symbol) !== expectedCode) {
        problems.push({ check: "canonical_symbol", detail: { pair: def.pair, side, canonicalSymbol: symbol, expectedCode } });
      }
    };
    shape(retiredRow, "retired", def.variantFrom);
    shape(survivorRow, "survivor", def.variantTo);

    // Exactly one current mapping on each side, with expected provider/native.
    const retiredMaps = f1aCurrentMappings(sqlite, def.retiredId);
    const survivorMaps = f1aCurrentMappings(sqlite, def.survivorId);
    if (retiredMaps.length !== 1) {
      problems.push({ check: "retired_mapping_count", detail: { pair: def.pair, count: retiredMaps.length } });
    } else {
      planned.oldMappingRow = retiredMaps[0]!;
      const m = planned.oldMappingRow;
      if (m.provider !== def.provider || m.native_identifier !== def.nativeIdentifier) {
        problems.push({ check: "retired_mapping_identity", detail: { pair: def.pair, provider: m.provider ?? null, nativeIdentifier: m.native_identifier ?? null } });
      }
      const validFrom = String(m.valid_from ?? m.created_at ?? "");
      if (validFrom && effectiveAt <= validFrom) {
        problems.push({ check: "mapping_interval", detail: { pair: def.pair, validFrom, effectiveAt } });
      }
    }
    if (survivorMaps.length !== 1) {
      problems.push({ check: "survivor_mapping_count", detail: { pair: def.pair, count: survivorMaps.length } });
    } else {
      planned.survivorMappingRow = survivorMaps[0]!;
      const m = planned.survivorMappingRow;
      const nativeOk = def.survivorNativeIdentifier !== null
        ? m.native_identifier === def.survivorNativeIdentifier
        : typeof m.native_identifier === "string" && m.native_identifier.startsWith("NSE_INDEX|");
      if (m.provider !== def.survivorProvider || !nativeOk) {
        problems.push({ check: "survivor_mapping_identity", detail: { pair: def.pair, provider: m.provider ?? null, nativeIdentifier: m.native_identifier ?? null } });
      }
    }

    // Zero-reference enumeration (C1/A3.2): any reference STOPs the merge.
    const zeroChecks: Array<{ check: string; sql: string; params: string[] }> = [
      { check: "derivative_contracts_present", sql: "SELECT COUNT(*) n FROM derivative_contracts WHERE canonical_id IN (?, ?) OR underlying_canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId, def.retiredId, def.survivorId] },
      { check: "underlying_references_present", sql: "SELECT COUNT(*) n FROM canonical_instruments WHERE underlying_canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId] },
      { check: "aliases_present", sql: "SELECT COUNT(*) n FROM instrument_aliases WHERE canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId] },
      { check: "streaming_subscriptions_present", sql: "SELECT COUNT(*) n FROM streaming_subscriptions WHERE canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId] },
      { check: "historical_sync_configs_present", sql: "SELECT COUNT(*) n FROM historical_sync_configs WHERE canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId] },
      { check: "historical_candles_present", sql: "SELECT COUNT(*) n FROM historical_candles WHERE canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId] },
      { check: "candle_range_notes_present", sql: "SELECT COUNT(*) n FROM candle_range_notes WHERE canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId] },
      { check: "option_chain_capture_configs_present", sql: "SELECT COUNT(*) n FROM option_chain_capture_configs WHERE underlying_canonical_id IN (?, ?)", params: [def.retiredId, def.survivorId] }
    ];
    for (const z of zeroChecks) {
      const n = f1aCount(sqlite, z.sql, z.params);
      if (n !== 0) problems.push({ check: z.check, detail: { pair: def.pair, count: n } });
    }

    // Identifier counts: exact enumeration, all CURRENT.
    planned.retiredIdentifiers = sqlite.query("SELECT * FROM instrument_identifier_history WHERE canonical_id = ? ORDER BY id").all(def.retiredId) as Row0012[];
    planned.survivorIdentifiers = sqlite.query("SELECT * FROM instrument_identifier_history WHERE canonical_id = ? ORDER BY id").all(def.survivorId) as Row0012[];
    const idCount = (rows: Row0012[], expected: number, side: string) => {
      const current = rows.filter((r) => r.status === "CURRENT").length;
      if (rows.length !== expected || current !== expected) {
        problems.push({ check: "identifier_counts", detail: { pair: def.pair, side, total: rows.length, current, expected } });
      }
    };
    idCount(planned.retiredIdentifiers, def.expectedRetiredIdentifiers, "retired");
    idCount(planned.survivorIdentifiers, def.expectedSurvivorIdentifiers, "survivor");

    // Current-authoritative identifier collision on remap (STOP).
    const authTypes = new Set(["ISIN", "EXCHANGE_SECURITY_ID", "STABLE_ID"]);
    const authKey = (r: Row0012) => JSON.stringify([r.identifier_type, r.identifier_namespace, r.identifier_normalized, r.exchange_scope, r.segment_scope]);
    const survivorAuth = new Set(planned.survivorIdentifiers.filter((r) => r.status === "CURRENT" && authTypes.has(String(r.identifier_type))).map(authKey));
    for (const r of planned.retiredIdentifiers) {
      if (r.status === "CURRENT" && authTypes.has(String(r.identifier_type)) && survivorAuth.has(authKey(r))) {
        problems.push({ check: "identifier_collision", detail: { pair: def.pair, identifierType: r.identifier_type ?? null, identifierNormalized: r.identifier_normalized ?? null } });
      }
    }

    // Evidence: exact total, and no (runId,provider,nativeId,sourceField) key collision on remap.
    planned.retiredEvidence = sqlite.query("SELECT * FROM index_taxonomy_match_evidence WHERE canonical_id = ? ORDER BY id").all(def.retiredId) as Row0012[];
    planned.survivorEvidence = sqlite.query("SELECT * FROM index_taxonomy_match_evidence WHERE canonical_id = ? ORDER BY id").all(def.survivorId) as Row0012[];
    const evidenceTotal = planned.retiredEvidence.length + planned.survivorEvidence.length;
    if (evidenceTotal !== def.expectedEvidenceTotal) {
      problems.push({ check: "evidence_count", detail: { pair: def.pair, retired: planned.retiredEvidence.length, survivor: planned.survivorEvidence.length, total: evidenceTotal, expected: def.expectedEvidenceTotal } });
    }
    const evidenceKey = (r: Row0012) => JSON.stringify([r.run_id, r.provider, r.native_id, r.source_field]);
    const survivorEvidenceKeys = new Set(planned.survivorEvidence.map(evidenceKey));
    for (const r of planned.retiredEvidence) {
      if (survivorEvidenceKeys.has(evidenceKey(r))) {
        problems.push({ check: "evidence_collision", detail: { pair: def.pair, runId: r.run_id ?? null, provider: r.provider ?? null, nativeId: r.native_id ?? null, sourceField: r.source_field ?? null } });
      }
    }

    // Identity-key rewrites: STOP on collision with any other row.
    planned.retiredIdentityKeyAfter = `retired|${String(retiredRow.identity_key)}`;
    planned.survivorIdentityKeyAfter = `v1|${String(survivorRow.exchange)}|${String(survivorRow.segment)}|INDEX|CODE:${def.variantTo}`;
    const keyOwner = (key: string) => sqlite.query("SELECT canonical_id FROM canonical_instruments WHERE identity_key = ?").get(key) as { canonical_id: string } | null;
    const retiredOwner = keyOwner(planned.retiredIdentityKeyAfter);
    if (retiredOwner && retiredOwner.canonical_id !== def.retiredId) {
      problems.push({ check: "identity_key_collision_retired", detail: { pair: def.pair, identityKey: planned.retiredIdentityKeyAfter, owner: retiredOwner.canonical_id } });
    }
    const survivorOwner = keyOwner(planned.survivorIdentityKeyAfter);
    if (survivorOwner && survivorOwner.canonical_id !== def.survivorId) {
      problems.push({ check: "identity_key_collision_survivor", detail: { pair: def.pair, identityKey: planned.survivorIdentityKeyAfter, owner: survivorOwner.canonical_id } });
    }

    // Transition row: STOP on id collision with differing evidence.
    const evidence = {
      kind: "IDENTITY_MERGE",
      rule: "INDEX_CODE_VARIANT",
      variant: { from: def.variantFrom, to: def.variantTo },
      evidence: {
        providerRawSymbol: def.rawProviderSymbol,
        providerNative: def.nativeIdentifier,
        survivorSymbol: String(survivorRow.canonical_symbol)
      },
      mergedAt: effectiveAt,
      marker: INDEX_IDENTITY_MERGE_MARKER_KEY
    };
    planned.transitionEvidenceJson = JSON.stringify(evidence);
    const existingTransitions = sqlite.query("SELECT * FROM provider_mapping_transitions WHERE transition_id = ?").all(transitionId) as Row0012[];
    for (const t of existingTransitions) {
      const identical = t.provider === def.provider && t.native_identifier === def.nativeIdentifier
        && t.old_canonical_id === def.retiredId && t.new_canonical_id === def.survivorId
        && t.evidence_json === planned.transitionEvidenceJson;
      if (identical) planned.transitionAlreadyPresent = true;
      else problems.push({ check: "transition_id_collision", detail: { pair: def.pair, transitionId, provider: t.provider ?? null, nativeIdentifier: t.native_identifier ?? null } });
    }
  }
  return { problems, pairs };
}

export function repairIndexIdentityMerge(
  sqlite: Database,
  opts: IndexIdentityMergeOptions = {}
): IndexIdentityMergeResult {
  const effectiveAt = opts.now ?? new Date().toISOString();
  const absentPair = (def: F1aPairDef): IndexIdentityMergePairResult => ({
    pair: def.pair, status: "absent", variant: { from: def.variantFrom, to: def.variantTo },
    survivorCanonicalId: def.survivorId, retiredCanonicalId: def.retiredId,
    provider: def.provider, nativeIdentifier: def.nativeIdentifier, survivorNativeIdentifier: null,
    identifiersRemapped: 0, evidenceRemapped: 0, mappingsClosed: 0, mappingsInserted: 0, transitionsInserted: 0,
    retiredIdentityKeyBefore: null, retiredIdentityKeyAfter: null,
    survivorIdentityKeyBefore: null, survivorIdentityKeyAfter: null
  });
  const baseResult = (over: Partial<IndexIdentityMergeResult>): IndexIdentityMergeResult => ({
    skipped: false, reason: null, marker: null, pairs: [], ...over
  });

  if (!F1A_REQUIRED_TABLES.every((t) => tableExists0012(sqlite, t))) {
    return baseResult({ skipped: true, reason: "no-tables" });
  }

  const markerRow = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(INDEX_IDENTITY_MERGE_MARKER_KEY) as { value: string } | null;
  if (markerRow) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(markerRow.value) as unknown; } catch { parsed = markerRow.value; }
    const pairs = (parsed && typeof parsed === "object" && Array.isArray((parsed as { pairs?: unknown }).pairs))
      ? (parsed as { pairs: IndexIdentityMergePairResult[] }).pairs
      : [];
    return baseResult({ skipped: true, reason: "marker-exists", marker: parsed, pairs });
  }

  const plan = planIndexIdentityMerge(sqlite, effectiveAt);
  if (plan.problems.length > 0) {
    const err = new Error(`INDEX_IDENTITY_MERGE_VALIDATION_FAILED: ${plan.problems.length} issue(s)`);
    (err as Error & { code?: string; problems?: unknown }).code = "INDEX_IDENTITY_MERGE_VALIDATION_FAILED";
    (err as Error & { problems?: unknown }).problems = plan.problems;
    throw err;
  }

  const presentPairs = plan.pairs.filter((p) => p.present);
  if (presentPairs.length === 0) {
    // Absent-pair convention: no marker on a database with neither pair
    // (mirrors 0012 no-stale-rows), so a later pre-merge restore still repairs.
    return baseResult({ skipped: true, reason: "no-target-pairs", pairs: plan.pairs.map((p) => absentPair(p.def)) });
  }

  const totalCanonicalsBefore = f1aCount(sqlite, "SELECT COUNT(*) n FROM canonical_instruments", []);
  const totalMappingsBefore = f1aCount(sqlite, "SELECT COUNT(*) n FROM provider_instrument_mappings", []);

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const markerInside = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(INDEX_IDENTITY_MERGE_MARKER_KEY) as { value: string } | null;
    if (markerInside) {
      sqlite.exec("ROLLBACK");
      let parsed: unknown = null;
      try { parsed = JSON.parse(markerInside.value) as unknown; } catch { parsed = markerInside.value; }
      const pairs = (parsed && typeof parsed === "object" && Array.isArray((parsed as { pairs?: unknown }).pairs))
        ? (parsed as { pairs: IndexIdentityMergePairResult[] }).pairs
        : [];
      return baseResult({ skipped: true, reason: "marker-exists", marker: parsed, pairs });
    }

    const pairResults: IndexIdentityMergePairResult[] = [];
    for (const planned of plan.pairs) {
      const def = planned.def;
      if (!planned.present) {
        pairResults.push(absentPair(def));
        continue;
      }
      const retiredRow = planned.retiredRow!;
      const survivorRow = planned.survivorRow!;
      const oldMapping = planned.oldMappingRow!;

      // 1. Remap identifier history retired -> survivor (unique collision STOPs via preflight/DB index).
      const idChanges = runChanges0012(sqlite, "UPDATE instrument_identifier_history SET canonical_id = ? WHERE canonical_id = ?", [def.survivorId, def.retiredId]);
      if (idChanges !== planned.retiredIdentifiers.length) {
        throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_IDENTIFIER_REMAP_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_IDENTIFIER_REMAP_FAILED" });
      }
      // 2. Remap taxonomy evidence retired -> survivor (key collision STOPs via preflight/DB index).
      const evChanges = runChanges0012(sqlite, "UPDATE index_taxonomy_match_evidence SET canonical_id = ? WHERE canonical_id = ?", [def.survivorId, def.retiredId]);
      if (evChanges !== planned.retiredEvidence.length) {
        throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_EVIDENCE_REMAP_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_EVIDENCE_REMAP_FAILED" });
      }
      // 3. Close the old mapping (status unchanged; history preserved).
      const closeChanges = runChanges0012(
        sqlite,
        "UPDATE provider_instrument_mappings SET valid_to = ?, updated_at = ? WHERE id = ? AND valid_to IS NULL AND canonical_id = ?",
        [effectiveAt, effectiveAt, Number(oldMapping.id), def.retiredId]
      );
      if (closeChanges !== 1) {
        throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_CLOSE_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_CLOSE_FAILED" });
      }
      // 4. Insert the new current mapping on the survivor (copy of old row
      // fields; raw provider symbol ensured in sourceMeta + merge note).
      const sourceMeta = f1aParseJsonObject(oldMapping.source_meta_json);
      sourceMeta[def.rawSymbolKey] = def.rawProviderSymbol;
      sourceMeta.identityMerge = {
        kind: "IDENTITY_MERGE",
        variant: { from: def.variantFrom, to: def.variantTo },
        oldCanonicalId: def.retiredId,
        newCanonicalId: def.survivorId,
        mergedAt: effectiveAt,
        marker: INDEX_IDENTITY_MERGE_MARKER_KEY
      };
      const insertChanges = runChanges0012(sqlite, `INSERT INTO provider_instrument_mappings
        (provider, native_identifier, canonical_id, exchange, segment, native_symbol, native_exchange_token, status, source_meta_json, provenance_json, valid_from, valid_to, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`, [
        oldMapping.provider, oldMapping.native_identifier, def.survivorId,
        oldMapping.exchange ?? null, oldMapping.segment ?? null,
        oldMapping.native_symbol ?? null, oldMapping.native_exchange_token ?? null,
        oldMapping.status, JSON.stringify(sourceMeta), oldMapping.provenance_json ?? null,
        effectiveAt, effectiveAt, effectiveAt
      ]);
      if (insertChanges !== 1) {
        throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_INSERT_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_INSERT_FAILED" });
      }
      // 5. IDENTITY_MERGE transition row, inserted directly (never via
      // transitionMapping(); no corporate-action evidence is fabricated).
      // Parser invariant: after this commit the current mapping for this
      // native points at the survivor, so loadPendingMappingTransitions
      // (join on current mapping = old canonical) can never select this row.
      let transitionsInserted = 0;
      if (!planned.transitionAlreadyPresent) {
        const tChanges = runChanges0012(sqlite, `INSERT INTO provider_mapping_transitions
          (provider, native_identifier, transition_id, old_canonical_id, new_canonical_id, effective_at, evidence_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
          def.provider, def.nativeIdentifier, planned.transitionId, def.retiredId, def.survivorId,
          effectiveAt, planned.transitionEvidenceJson, effectiveAt
        ]);
        if (tChanges !== 1) {
          throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_TRANSITION_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_TRANSITION_FAILED" });
        }
        transitionsInserted = 1;
      }
      // 6. Clear retired taxonomy link + provenance (both NULL).
      const clearChanges = runChanges0012(
        sqlite,
        "UPDATE canonical_instruments SET index_taxonomy_id = NULL, index_taxonomy_updated_by_run_id = NULL, updated_at = ? WHERE canonical_id = ?",
        [effectiveAt, def.retiredId]
      );
      if (clearChanges !== 1) {
        throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_TAXONOMY_CLEAR_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_TAXONOMY_CLEAR_FAILED" });
      }
      // 7. Identity keys: retired -> retired|<old>, survivor -> symbol form.
      const retiredKeyChanges = runChanges0012(
        sqlite,
        "UPDATE canonical_instruments SET identity_key = ?, updated_at = ? WHERE canonical_id = ?",
        [planned.retiredIdentityKeyAfter, effectiveAt, def.retiredId]
      );
      if (retiredKeyChanges !== 1) {
        throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_RETIRED_KEY_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_RETIRED_KEY_FAILED" });
      }
      const survivorKeyChanges = runChanges0012(
        sqlite,
        "UPDATE canonical_instruments SET identity_key = ?, updated_at = ? WHERE canonical_id = ?",
        [planned.survivorIdentityKeyAfter, effectiveAt, def.survivorId]
      );
      if (survivorKeyChanges !== 1) {
        throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_SURVIVOR_KEY_FAILED: ${def.pair}`), { code: "INDEX_IDENTITY_MERGE_SURVIVOR_KEY_FAILED" });
      }

      pairResults.push({
        pair: def.pair, status: "merged", variant: { from: def.variantFrom, to: def.variantTo },
        survivorCanonicalId: def.survivorId, retiredCanonicalId: def.retiredId,
        provider: def.provider, nativeIdentifier: def.nativeIdentifier,
        survivorNativeIdentifier: planned.survivorMappingRow ? String(planned.survivorMappingRow.native_identifier) : null,
        identifiersRemapped: planned.retiredIdentifiers.length,
        evidenceRemapped: planned.retiredEvidence.length,
        mappingsClosed: 1, mappingsInserted: 1, transitionsInserted,
        retiredIdentityKeyBefore: String(retiredRow.identity_key),
        retiredIdentityKeyAfter: planned.retiredIdentityKeyAfter,
        survivorIdentityKeyBefore: String(survivorRow.identity_key),
        survivorIdentityKeyAfter: planned.survivorIdentityKeyAfter
      });
    }

    opts.beforeCommit?.();

    // --- In-transaction invariants (rollback on any breach) ---
    const invariantFailures: string[] = [];
    for (const planned of plan.pairs) {
      if (!planned.present) continue;
      const def = planned.def;
      const count = (sql: string, params: unknown[]) => f1aCount(sqlite, sql, params);
      if (count("SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", [def.retiredId]) !== 0) invariantFailures.push(`retired_current_mappings:${def.pair}`);
      if (count("SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", [def.survivorId]) !== 2) invariantFailures.push(`survivor_current_mappings:${def.pair}`);
      if (count("SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", [def.retiredId]) !== 0) invariantFailures.push(`retired_identifiers:${def.pair}`);
      if (count("SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", [def.survivorId]) !== def.expectedRetiredIdentifiers + def.expectedSurvivorIdentifiers) invariantFailures.push(`survivor_identifiers:${def.pair}`);
      if (count("SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", [def.retiredId]) !== 0) invariantFailures.push(`retired_evidence:${def.pair}`);
      if (count("SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", [def.survivorId]) !== def.expectedEvidenceTotal) invariantFailures.push(`survivor_evidence:${def.pair}`);
      const retiredAfter = f1aCanonical(sqlite, def.retiredId);
      if (!retiredAfter || retiredAfter.index_taxonomy_id !== null || retiredAfter.index_taxonomy_updated_by_run_id !== null) invariantFailures.push(`retired_taxonomy_link:${def.pair}`);
      if (!retiredAfter || retiredAfter.identity_key !== planned.retiredIdentityKeyAfter) invariantFailures.push(`retired_identity_key:${def.pair}`);
      const survivorAfter = f1aCanonical(sqlite, def.survivorId);
      if (!survivorAfter || survivorAfter.identity_key !== planned.survivorIdentityKeyAfter) invariantFailures.push(`survivor_identity_key:${def.pair}`);
      if (count("SELECT COUNT(*) n FROM provider_mapping_transitions WHERE transition_id = ?", [planned.transitionId]) < 1) invariantFailures.push(`transition_row:${def.pair}`);
    }
    if (f1aCount(sqlite, "SELECT COUNT(*) n FROM canonical_instruments", []) !== totalCanonicalsBefore) invariantFailures.push("total_canonicals_changed");
    if (f1aCount(sqlite, "SELECT COUNT(*) n FROM provider_instrument_mappings", []) !== totalMappingsBefore + presentPairs.length) invariantFailures.push("total_mappings_changed");
    const fkAfter = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
    if (fkAfter.length > 0) invariantFailures.push(`foreign_key_check=${fkAfter.length}`);
    if (invariantFailures.length > 0) {
      throw Object.assign(new Error(`INDEX_IDENTITY_MERGE_INVARIANT_FAILED: ${invariantFailures.join("; ")}`), { code: "INDEX_IDENTITY_MERGE_INVARIANT_FAILED" });
    }

    const updatedAtMs = Number.isNaN(Date.parse(effectiveAt)) ? Date.now() : Date.parse(effectiveAt);
    const marker = {
      version: 1,
      correction: "index_identity_variant_merge_f1a",
      completedAt: effectiveAt,
      pairs: pairResults
    };
    runChanges0012(sqlite, "INSERT INTO app_meta(key, value, updated_at) VALUES (?, ?, ?)", [INDEX_IDENTITY_MERGE_MARKER_KEY, JSON.stringify(marker), updatedAtMs]);
    sqlite.exec("COMMIT");
    return baseResult({ skipped: false, reason: null, marker, pairs: pairResults });
  } catch (e) {
    try { sqlite.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}

/**
 * F2 — BSE stock-option cleanup (POST_REFRESH_FINDINGS_STUDY_2026-12-12,
 * C3/B5/B6/A3.4): one-time, marker-guarded, transactional cleanup of the
 * FYERS BSE STOCK_OPTION mappings left current since 2026-11-27. BSE stock
 * derivatives are out of product scope (only SENSEX index derivatives on
 * BSE are in scope); the current importer never emits them and never
 * retires out-of-scope categories, so the mappings froze current.
 *
 * Selection (join required — provider_instrument_mappings has no
 * instrument_category column): mappings with provider='FYERS' AND
 * valid_to IS NULL joined to canonical_instruments with exchange='BSE'
 * AND instrument_category='STOCK_OPTION'.
 *
 * Fail-closed preflight (STOP, rollback, no marker): integrity_check ok
 * and foreign_key_check empty; every selected canonical has a
 * derivative_contracts row (count(distinct canonical_id) of contracts for
 * the selected canonicals must equal the selected canonical count —
 * mismatch is never silently excluded); effectiveAt must be after each
 * selected mapping's valid_from; source_meta_json must parse as an object
 * when present. Neighbour counts (FYERS BSE INDEX_OPTION current, UPSTOX
 * BSE STOCK_OPTION current) and total canonical/contract counts are
 * recorded before and asserted unchanged in-transaction.
 *
 * Mutation (one BEGIN IMMEDIATE transaction): each selected mapping is
 * closed with valid_to=effectiveAt, status='REMOVED', updated_at=now, and
 * source_meta_json merged with
 * {outOfScopeCleanup:{reason:"F2_BSE_STOCK_OPTION_OUT_OF_SCOPE",
 * at:effectiveAt, marker:<marker key>}} preserving existing keys.
 * Canonicals, contracts and underlyings are untouched.
 *
 * Absent-target convention (mirrors the F1a pass): 0 selected rows is a
 * no-op skip with NO marker, so a later-restored pre-cleanup database is
 * still cleaned on a subsequent startup. The marker is written only when
 * at least one mapping was closed.
 */
export const BSE_STOCK_OPTION_CLEANUP_MARKER_KEY = "bse_stock_option_cleanup_f2";

export interface BseStockOptionCleanupOptions {
  now?: string;
  /**
   * Test/ops hook invoked inside the transaction after mutations and
   * before in-transaction invariants/marker insert. Throwing rolls back
   * the whole cleanup (used to prove rollback on forced failure).
   */
  beforeCommit?: () => void;
}

export interface BseStockOptionCleanupNeighbours {
  fyersBseIndexOptionCurrent: number;
  upstoxBseStockOptionCurrent: number;
}

export interface BseStockOptionCleanupResult {
  skipped: boolean;
  reason: string | null;
  marker: unknown;
  selected: number;
  distinctCanonicals: number;
  distinctUnderlyings: number;
  neighboursBefore: BseStockOptionCleanupNeighbours | null;
  neighboursAfter: BseStockOptionCleanupNeighbours | null;
}

const F2_REQUIRED_TABLES = [
  "canonical_instruments", "provider_instrument_mappings", "derivative_contracts", "app_meta"
];

const F2_SELECTION_SQL = `
  SELECT m.id AS id, m.canonical_id AS canonical_id, m.provider AS provider,
         m.native_identifier AS native_identifier, m.source_meta_json AS source_meta_json,
         m.valid_from AS valid_from, m.created_at AS created_at,
         c.underlying_canonical_id AS underlying_canonical_id
  FROM provider_instrument_mappings m
  JOIN canonical_instruments c ON c.canonical_id = m.canonical_id
  WHERE m.provider = 'FYERS' AND m.valid_to IS NULL
    AND c.exchange = 'BSE' AND c.instrument_category = 'STOCK_OPTION'
  ORDER BY m.id
`;

function f2Count(sqlite: Database, sql: string, params: unknown[] = []): number {
  const row = sqlite.query(sql).get(...(params as never[])) as { n: number } | null;
  return row?.n ?? 0;
}

function f2Neighbours(sqlite: Database): BseStockOptionCleanupNeighbours {
  const neighbour = (provider: string, category: string) => f2Count(sqlite, `
    SELECT COUNT(*) n FROM provider_instrument_mappings m
    JOIN canonical_instruments c ON c.canonical_id = m.canonical_id
    WHERE m.provider = ? AND m.valid_to IS NULL
      AND c.exchange = 'BSE' AND c.instrument_category = ?
  `, [provider, category]);
  return {
    fyersBseIndexOptionCurrent: neighbour("FYERS", "INDEX_OPTION"),
    upstoxBseStockOptionCurrent: neighbour("UPSTOX", "STOCK_OPTION")
  };
}

function f2ParseSourceMeta(value: unknown): { meta: Record<string, unknown>; ok: boolean } {
  if (value === null || value === undefined || value === "") return { meta: {}, ok: true };
  if (typeof value !== "string") return { meta: {}, ok: false };
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { meta: parsed as Record<string, unknown>, ok: true };
    }
    return { meta: {}, ok: false };
  } catch {
    return { meta: {}, ok: false };
  }
}

export function repairBseStockOptionCleanup(
  sqlite: Database,
  opts: BseStockOptionCleanupOptions = {}
): BseStockOptionCleanupResult {
  const effectiveAt = opts.now ?? new Date().toISOString();
  const baseResult = (over: Partial<BseStockOptionCleanupResult>): BseStockOptionCleanupResult => ({
    skipped: false, reason: null, marker: null, selected: 0, distinctCanonicals: 0,
    distinctUnderlyings: 0, neighboursBefore: null, neighboursAfter: null, ...over
  });

  if (!F2_REQUIRED_TABLES.every((t) => tableExists0012(sqlite, t))) {
    return baseResult({ skipped: true, reason: "no-tables" });
  }

  const markerRow = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(BSE_STOCK_OPTION_CLEANUP_MARKER_KEY) as { value: string } | null;
  if (markerRow) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(markerRow.value) as unknown; } catch { parsed = markerRow.value; }
    const m = (parsed && typeof parsed === "object") ? parsed as Record<string, unknown> : {};
    return baseResult({
      skipped: true, reason: "marker-exists", marker: parsed,
      selected: typeof m.selected === "number" ? m.selected : 0,
      distinctCanonicals: typeof m.distinctCanonicals === "number" ? m.distinctCanonicals : 0,
      distinctUnderlyings: typeof m.distinctUnderlyings === "number" ? m.distinctUnderlyings : 0,
      neighboursBefore: (m.neighboursBefore as BseStockOptionCleanupNeighbours | undefined) ?? null,
      neighboursAfter: (m.neighboursAfter as BseStockOptionCleanupNeighbours | undefined) ?? null
    });
  }

  // --- Fail-closed preflight (before any write) ---
  const problems: Array<{ check: string; detail: Record<string, unknown> }> = [];
  const integrityRows = sqlite.query("PRAGMA integrity_check").all() as Row0012[];
  const integrityValues = integrityRows.map((r) => String(Object.values(r)[0] ?? ""));
  if (!(integrityValues.length === 1 && integrityValues[0] === "ok")) {
    problems.push({ check: "integrity_check", detail: { values: integrityValues } });
  }
  const fkRows = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
  if (fkRows.length > 0) problems.push({ check: "foreign_key_check", detail: { count: fkRows.length } });
  if (!effectiveAt || Number.isNaN(Date.parse(effectiveAt))) {
    problems.push({ check: "invalid_effective_at", detail: { effectiveAt } });
  }

  const selectedRows = sqlite.query(F2_SELECTION_SQL).all() as Row0012[];
  const distinctCanonicalIds = [...new Set(selectedRows.map((r) => String(r.canonical_id)))];
  const distinctUnderlyings = new Set(
    selectedRows.map((r) => r.underlying_canonical_id).filter((v) => v !== null && v !== undefined).map(String)
  ).size;

  if (selectedRows.length > 0) {
    // Contract coverage: count(distinct canonical_id) of contracts for the
    // selected canonicals must equal the selected canonical count (B5/A3.4).
    // Placeholders are generated only from the distinct-id count, never values.
    const placeholders = distinctCanonicalIds.map(() => "?").join(", ");
    const contractCanonicals = f2Count(
      sqlite,
      `SELECT COUNT(DISTINCT canonical_id) n FROM derivative_contracts WHERE canonical_id IN (${placeholders})`,
      distinctCanonicalIds
    );
    if (contractCanonicals !== distinctCanonicalIds.length) {
      problems.push({
        check: "missing_derivative_contracts",
        detail: { selectedCanonicals: distinctCanonicalIds.length, contractCanonicals }
      });
    }
    for (const row of selectedRows) {
      const validFrom = String(row.valid_from ?? row.created_at ?? "");
      if (validFrom && effectiveAt <= validFrom) {
        problems.push({
          check: "mapping_interval",
          detail: { id: row.id ?? null, canonicalId: row.canonical_id ?? null, validFrom, effectiveAt }
        });
      }
      if (!f2ParseSourceMeta(row.source_meta_json).ok) {
        problems.push({
          check: "invalid_source_meta_json",
          detail: { id: row.id ?? null, canonicalId: row.canonical_id ?? null }
        });
      }
    }
  }

  if (problems.length > 0) {
    const err = new Error(`BSE_STOCK_OPTION_CLEANUP_VALIDATION_FAILED: ${problems.length} issue(s)`);
    (err as Error & { code?: string; problems?: unknown }).code = "BSE_STOCK_OPTION_CLEANUP_VALIDATION_FAILED";
    (err as Error & { problems?: unknown }).problems = problems;
    throw err;
  }

  if (selectedRows.length === 0) {
    // Absent-target convention (mirrors F1a): no marker on a database with
    // no selected rows, so a later pre-cleanup restore still repairs.
    return baseResult({ skipped: true, reason: "no-target-rows" });
  }

  const neighboursBefore = f2Neighbours(sqlite);
  const totalCanonicalsBefore = f2Count(sqlite, "SELECT COUNT(*) n FROM canonical_instruments");
  const totalContractsBefore = f2Count(sqlite, "SELECT COUNT(*) n FROM derivative_contracts");
  const totalMappingsBefore = f2Count(sqlite, "SELECT COUNT(*) n FROM provider_instrument_mappings");
  const selectedIds = selectedRows.map((r) => Number(r.id));

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const markerInside = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(BSE_STOCK_OPTION_CLEANUP_MARKER_KEY) as { value: string } | null;
    if (markerInside) {
      sqlite.exec("ROLLBACK");
      let parsed: unknown = null;
      try { parsed = JSON.parse(markerInside.value) as unknown; } catch { parsed = markerInside.value; }
      return baseResult({ skipped: true, reason: "marker-exists", marker: parsed, selected: selectedRows.length });
    }

    // Re-verify the selection inside the transaction (concurrent writers
    // cannot change it under BEGIN IMMEDIATE, but fail closed if they did).
    const insideRows = sqlite.query(F2_SELECTION_SQL).all() as Row0012[];
    const insideIds = insideRows.map((r) => Number(r.id));
    if (insideIds.length !== selectedIds.length || insideIds.some((id, i) => id !== selectedIds[i])) {
      throw Object.assign(new Error("BSE_STOCK_OPTION_CLEANUP_SELECTION_CHANGED"), { code: "BSE_STOCK_OPTION_CLEANUP_SELECTION_CHANGED" });
    }

    for (const row of selectedRows) {
      const { meta } = f2ParseSourceMeta(row.source_meta_json);
      const mergedMeta: Record<string, unknown> = {
        ...meta,
        outOfScopeCleanup: {
          reason: "F2_BSE_STOCK_OPTION_OUT_OF_SCOPE",
          at: effectiveAt,
          marker: BSE_STOCK_OPTION_CLEANUP_MARKER_KEY
        }
      };
      const changes = runChanges0012(sqlite, `
        UPDATE provider_instrument_mappings
        SET valid_to = ?, status = 'REMOVED', updated_at = ?, source_meta_json = ?
        WHERE id = ? AND valid_to IS NULL AND provider = 'FYERS' AND canonical_id = ?
      `, [effectiveAt, effectiveAt, JSON.stringify(mergedMeta), Number(row.id), String(row.canonical_id)]);
      if (changes !== 1) {
        throw Object.assign(
          new Error(`BSE_STOCK_OPTION_CLEANUP_CLOSE_FAILED: mapping ${String(row.id)}`),
          { code: "BSE_STOCK_OPTION_CLEANUP_CLOSE_FAILED" }
        );
      }
    }

    opts.beforeCommit?.();

    // --- In-transaction invariants (rollback on any breach) ---
    const invariantFailures: string[] = [];
    if (f2Count(sqlite, `
      SELECT COUNT(*) n FROM provider_instrument_mappings m
      JOIN canonical_instruments c ON c.canonical_id = m.canonical_id
      WHERE m.provider = 'FYERS' AND m.valid_to IS NULL
        AND c.exchange = 'BSE' AND c.instrument_category = 'STOCK_OPTION'
    `) !== 0) invariantFailures.push("selection_not_closed");
    const neighboursAfter = f2Neighbours(sqlite);
    if (neighboursAfter.fyersBseIndexOptionCurrent !== neighboursBefore.fyersBseIndexOptionCurrent) {
      invariantFailures.push("neighbour_fyers_bse_index_option_changed");
    }
    if (neighboursAfter.upstoxBseStockOptionCurrent !== neighboursBefore.upstoxBseStockOptionCurrent) {
      invariantFailures.push("neighbour_upstox_bse_stock_option_changed");
    }
    if (f2Count(sqlite, "SELECT COUNT(*) n FROM canonical_instruments") !== totalCanonicalsBefore) {
      invariantFailures.push("total_canonicals_changed");
    }
    if (f2Count(sqlite, "SELECT COUNT(*) n FROM derivative_contracts") !== totalContractsBefore) {
      invariantFailures.push("total_contracts_changed");
    }
    if (f2Count(sqlite, "SELECT COUNT(*) n FROM provider_instrument_mappings") !== totalMappingsBefore) {
      invariantFailures.push("total_mappings_changed");
    }
    const fkAfter = sqlite.query("PRAGMA foreign_key_check").all() as Row0012[];
    if (fkAfter.length > 0) invariantFailures.push(`foreign_key_check=${fkAfter.length}`);
    if (invariantFailures.length > 0) {
      throw Object.assign(
        new Error(`BSE_STOCK_OPTION_CLEANUP_INVARIANT_FAILED: ${invariantFailures.join("; ")}`),
        { code: "BSE_STOCK_OPTION_CLEANUP_INVARIANT_FAILED" }
      );
    }

    const updatedAtMs = Number.isNaN(Date.parse(effectiveAt)) ? Date.now() : Date.parse(effectiveAt);
    const marker = {
      version: 1,
      correction: BSE_STOCK_OPTION_CLEANUP_MARKER_KEY,
      completedAt: effectiveAt,
      selected: selectedRows.length,
      distinctCanonicals: distinctCanonicalIds.length,
      distinctUnderlyings,
      neighboursBefore,
      neighboursAfter,
      canonicalsBefore: totalCanonicalsBefore,
      contractsBefore: totalContractsBefore
    };
    runChanges0012(sqlite, "INSERT INTO app_meta(key, value, updated_at) VALUES (?, ?, ?)", [BSE_STOCK_OPTION_CLEANUP_MARKER_KEY, JSON.stringify(marker), updatedAtMs]);
    sqlite.exec("COMMIT");
    return baseResult({
      skipped: false, reason: null, marker,
      selected: selectedRows.length,
      distinctCanonicals: distinctCanonicalIds.length,
      distinctUnderlyings,
      neighboursBefore, neighboursAfter
    });
  } catch (e) {
    try { sqlite.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}

/** Folder-only form: no database handle is available, so the applied-migration
 *  history cannot be validated (only journal validity is checked). Callers that
 *  have a database must pass `{ sqlite }` so the journal guard can verify that
 *  the applied migrations are an exact prefix of the journal. */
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
  // M1 guard: fail closed on a non-monotonic/future journal or an applied
  // history that is not an exact journal prefix, before any migration runs.
  assertMigrationJournalValid(journal);
  if (opts.sqlite) assertAppliedMigrationsMatchJournalPrefix(opts.sqlite, journal);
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
  // rewritten idempotently (no-op when none are stale). Gate hardened for
  // 0012: dangling-root detection (hasStaleDerivativeEmbed) also catches
  // contract-less stale embeds that the old derivative_contracts JOIN
  // gate missed; the 0009 rewrite itself is unchanged (contract rows only).
  if (opts.sqlite) {
    const hasDerivs = opts.sqlite
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='derivative_contracts'")
      .get() as { name: string } | null;
    const hasInstruments = opts.sqlite
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='canonical_instruments'")
      .get() as { name: string } | null;
    if (hasDerivs && hasInstruments) {
      // Stale-embed gate (0009 rewrite): fingerprint-cached in app_meta.
      // A fingerprint match skips the full scan; any fingerprint change
      // (refresh writes, inserts/deletes, repair-pass renames) re-runs
      // the full check and the idempotent rewrite exactly as before.
      if (preflight) {
        const r = runStaleDerivativeEmbedCheck(opts.sqlite);
        opts.logger?.info("repair_pass", {
          pass: "staleDerivativeEmbedCheck", skipped: r.skipped, reason: r.reason,
          stale: r.stale, canonicalCount: r.canonicalCount, contractCount: r.contractCount
        });
      }
      // 0012 companion repair: runs on EVERY startup (not gated by the
      // drizzle journal), marker-gated in app_meta, fail-closed. No-op
      // when the marker exists or no dangling contract-less rows remain.
      if (opts.repair0012 !== false) {
        const r = repair0012(opts.sqlite, {
          ...(opts.repair0012 ?? {}),
          ...(opts.fyersMasterDir !== undefined ? { fyersMasterDir: opts.fyersMasterDir } : {}),
          ...(opts.fyersMasters !== undefined ? { fyersMasters: opts.fyersMasters } : {}),
          ...(opts.fyersMasterExpectedHashes !== undefined ? { fyersMasterExpectedHashes: opts.fyersMasterExpectedHashes } : {})
        });
        opts.logger?.info("repair_pass", {
          pass: "repair0012", skipped: r.skipped, reason: r.reason,
          stale: r.stale, collide: r.collide, free: r.free,
          mappingsMoved: r.mappingsMoved, historyMoved: r.historyMoved, historyDeduped: r.historyDeduped,
          aliasesMoved: r.aliasesMoved, aliasesDeduped: r.aliasesDeduped, aliasesMerged: r.aliasesMerged,
          transitionEvidenceRewritten: r.transitionEvidenceRewritten
        });
      }
      // Upstox tick-size paise->rupees correction: runs on EVERY startup
      // (not gated by the drizzle journal), marker-gated in app_meta,
      // fail-closed on ambiguous evidence. No-op when the marker exists
      // or no provably-paise rows remain. Runs after repair0012 so any
      // contracts it creates/merges are classified in their final state.
      if (opts.repairUpstoxTickSize !== false) {
        const r = repairUpstoxTickSizePaise(opts.sqlite, opts.repairUpstoxTickSize ?? {});
        opts.logger?.info("repair_pass", {
          pass: "repairUpstoxTickSizePaise", skipped: r.skipped, reason: r.reason, dryRun: r.dryRun,
          totalContracts: r.totalContracts, convertible: r.convertible, alreadyCorrect: r.alreadyCorrect,
          mappingsNormalized: r.mappingsNormalized, ambiguous: r.ambiguous.length, noEvidence: r.noEvidence.length,
          problems: r.problems.length
        });
      }
      // Upstox mapping DA residue cleanup: separate marker-gated pass
      // after the contract correction (contracts are rupee-valued by
      // then). Ambiguous residue is reported, never STOPs startup.
      if (opts.repairUpstoxMappingDaResidue !== false) {
        const r = repairUpstoxMappingDaResidue(opts.sqlite, opts.repairUpstoxMappingDaResidue ?? {});
        opts.logger?.info("repair_pass", {
          pass: "repairUpstoxMappingDaResidue", skipped: r.skipped, reason: r.reason, dryRun: r.dryRun,
          totalUpstoxMappings: r.totalUpstoxMappings, convertible: r.convertible, alreadyCorrect: r.alreadyCorrect,
          mappingsNormalized: r.mappingsNormalized, ambiguous: r.ambiguous.length, problems: r.problems.length
        });
      }
      // F1a index-identity variant merge: runs on EVERY startup (not gated
      // by the drizzle journal), marker-gated in app_meta, fail-closed on
      // any preflight deviation. Runs last, after 0012/tick/DA passes, so
      // merged canonicals are in their final state. A database with neither
      // split pair is a no-op WITHOUT a marker (absent-pair convention), so
      // a later pre-merge restore is still repaired on a subsequent startup.
      if (opts.repairIndexIdentityMerge !== false) {
        const r = repairIndexIdentityMerge(opts.sqlite, opts.repairIndexIdentityMerge ?? {});
        opts.logger?.info("repair_pass", {
          pass: "repairIndexIdentityMerge", skipped: r.skipped, reason: r.reason,
          pairs: r.pairs.map((p) => ({
            pair: p.pair, status: p.status,
            identifiersRemapped: p.identifiersRemapped, evidenceRemapped: p.evidenceRemapped,
            mappingsClosed: p.mappingsClosed, mappingsInserted: p.mappingsInserted, transitionsInserted: p.transitionsInserted
          }))
        });
      }
      // F2 BSE stock-option cleanup: runs on EVERY startup (not gated by
      // the drizzle journal), marker-gated in app_meta, fail-closed on
      // any preflight deviation. Runs after the F1a identity merge so
      // canonicals are in their final state. A database with no selected
      // FYERS BSE STOCK_OPTION mappings is a no-op WITHOUT a marker
      // (absent-target convention, mirroring F1a), so a later pre-cleanup
      // restore is still cleaned on a subsequent startup.
      if (opts.repairBseStockOptionCleanup !== false) {
        const r = repairBseStockOptionCleanup(opts.sqlite, opts.repairBseStockOptionCleanup ?? {});
        opts.logger?.info("repair_pass", {
          pass: "repairBseStockOptionCleanup", skipped: r.skipped, reason: r.reason,
          selected: r.selected, distinctCanonicals: r.distinctCanonicals, distinctUnderlyings: r.distinctUnderlyings
        });
      }
      // Daily/weekly/monthly candle IST-anchor repair: runs on EVERY startup
      // (not gated by the drizzle journal), marker-gated in app_meta. Rows
      // written before canonicalization (FYERS UTC midnight vs Upstox IST
      // midnight) are re-anchored; same-period duplicates merge
      // first-observation-wins. A no-op writes no marker (absent-target
      // convention), so a later-restored database is still repaired.
      {
        const r = repairDailyCandleAnchors(opts.sqlite);
        opts.logger?.info("repair_pass", {
          pass: "repairDailyCandleAnchors", skipped: r.skipped, reason: r.reason,
          scanned: r.scanned, updated: r.updated, mergedDuplicates: r.mergedDuplicates
        });
      }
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
export { DAILY_CANDLE_ANCHOR_MARKER_KEY, repairDailyCandleAnchors } from "./candle-anchor-repair";
export type { DailyCandleAnchorRepairResult } from "./candle-anchor-repair";
export { SqliteCatalogRepository, getTaxonomyLinkReconciliationReport } from "./repositories/catalog";
export { CandleRepository } from "./repositories/candles";
export {
  HistoricalSyncJobRepository,
  HISTORICAL_JOB_HEARTBEAT_MS,
  HISTORICAL_JOB_LEASE_TTL_MS,
  isHistoricalJobResumable
} from "./repositories/historical-sync-jobs";
export type {
  CheckpointHistoricalJobInput,
  ClaimHistoricalJobInput,
  EnqueueHistoricalJobInput,
  FinishHistoricalJobInput,
  HistoricalSyncJobRow
} from "./repositories/historical-sync-jobs";
export type { UpsertCandlesOptions, UpsertCandlesResult } from "./repositories/candles";
export { MarketSessionRepository } from "./repositories/market-sessions";
export { ProviderDataCacheRepository } from "./repositories/provider-data-cache";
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
  TAXONOMY_SEED_PATH_ENV,
  TaxonomySeedError,
  assertSchemaCurrent,
  computeTaxonomySeedChecksum,
  importTaxonomySeed,
  importTaxonomySeedFromFile,
  loadTaxonomySeedFile,
  parseTaxonomySeed,
  resolveTaxonomySeedPath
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
export {
  TAXONOMY_EVIDENCE_RETENTION_BACKUP_PREREQUISITE,
  TAXONOMY_EVIDENCE_RETENTION_BATCH_LIMIT,
  TAXONOMY_EVIDENCE_RETENTION_KEEP_PER_TUPLE,
  TAXONOMY_EVIDENCE_RETENTION_META_KEY,
  TAXONOMY_EVIDENCE_RETENTION_RULE_VERSION,
  TaxonomyEvidenceRetentionError,
  assessReconciliationStop,
  findUnfinishedRecentRuns,
  getReferencedCanonicalCounts,
  getReferencedTaxonomyRunIds,
  probeTcpListening,
  pruneTaxonomyEvidence,
  resolveApiProbeTarget,
  selectTaxonomyEvidenceRetentionCandidates
} from "./taxonomy-evidence-retention";
export type {
  TaxonomyEvidenceRetentionBatchInfo,
  TaxonomyEvidenceRetentionCandidate,
  TaxonomyEvidenceRetentionOptions,
  TaxonomyEvidenceRetentionReconciliationSummary,
  TaxonomyEvidenceRetentionRefusalDetails,
  TaxonomyEvidenceRetentionResult,
  TaxonomyEvidenceRetentionSelection
} from "./taxonomy-evidence-retention";

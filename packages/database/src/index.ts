import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
  fyersMasterDir?: string;
  fyersMasters?: Partial<Record<FyersMasterKey, unknown>>;
  fyersMasterExpectedHashes?: Partial<Record<FyersMasterKey, string>>;
  repair0012?: Repair0012Options | false;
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
    runMigrations(db, {
      migrationsFolder: opts.migrationsFolder ?? defaultMigrationsFolder,
      sqlite,
      ...(opts.fyersMasterDir !== undefined ? { fyersMasterDir: opts.fyersMasterDir } : {}),
      ...(opts.fyersMasters !== undefined ? { fyersMasters: opts.fyersMasters } : {}),
      ...(opts.fyersMasterExpectedHashes !== undefined ? { fyersMasterExpectedHashes: opts.fyersMasterExpectedHashes } : {}),
      ...(opts.repair0012 !== undefined ? { repair0012: opts.repair0012 } : {})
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
  fyersMasterDir?: string;
  fyersMasters?: Partial<Record<FyersMasterKey, unknown>>;
  fyersMasterExpectedHashes?: Partial<Record<FyersMasterKey, string>>;
  repair0012?: Repair0012Options | false;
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
  for (const c of ["D:\\Coding\\OpenCode\\user\\tmp\\opencode", resolve(repoRoot, "data/fyers-masters")]) {
    if (existsSync(c)) return c;
  }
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
    const remapCaptureAndTransitions = (oldId: string, targetId: string) => {
      if (tableExists0012(sqlite, "option_chain_capture_configs")) {
        const n = runChanges0012(sqlite, "UPDATE option_chain_capture_configs SET underlying_canonical_id = ? WHERE underlying_canonical_id = ?", [targetId, oldId]);
        if (n > 0) plainTextRemapped["option_chain_capture_configs"] = (plainTextRemapped["option_chain_capture_configs"] ?? 0) + n;
      }
      if (tableExists0012(sqlite, "provider_mapping_transitions")) {
        const a = runChanges0012(sqlite, "UPDATE provider_mapping_transitions SET old_canonical_id = ? WHERE old_canonical_id = ?", [targetId, oldId]);
        const b = runChanges0012(sqlite, "UPDATE provider_mapping_transitions SET new_canonical_id = ? WHERE new_canonical_id = ?", [targetId, oldId]);
        if (a + b > 0) plainTextRemapped["provider_mapping_transitions"] = (plainTextRemapped["provider_mapping_transitions"] ?? 0) + a + b;
      }
    };

    for (const plan of plans) {
      if (plan.classification === "COLLIDE") {
        const survivorId = plan.newId;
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
      mappingsMoved,
      historyMoved,
      historyDeduped,
      aliasesMoved,
      aliasesDeduped,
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
      mappingsMoved,
      historyMoved,
      historyDeduped,
      aliasesMoved,
      aliasesDeduped,
      survivorDisagreements: marker.survivorDisagreements
    };
  } catch (e) {
    try { sqlite.exec("ROLLBACK"); } catch { /* already rolled back */ }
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
      if (preflight && hasStaleDerivativeEmbed(opts.sqlite)) rewriteDerivativeIds0009(opts.sqlite);
      // 0012 companion repair: runs on EVERY startup (not gated by the
      // drizzle journal), marker-gated in app_meta, fail-closed. No-op
      // when the marker exists or no dangling contract-less rows remain.
      if (opts.repair0012 !== false) {
        repair0012(opts.sqlite, {
          ...(opts.repair0012 ?? {}),
          ...(opts.fyersMasterDir !== undefined ? { fyersMasterDir: opts.fyersMasterDir } : {}),
          ...(opts.fyersMasters !== undefined ? { fyersMasters: opts.fyersMasters } : {}),
          ...(opts.fyersMasterExpectedHashes !== undefined ? { fyersMasterExpectedHashes: opts.fyersMasterExpectedHashes } : {})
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

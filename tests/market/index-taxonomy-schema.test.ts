/**
 * Stage 1 - index taxonomy schema (migration 0010).
 *
 * Asserts the migration creates the three taxonomy tables plus the
 * canonical_instruments link and catalog_sync_runs eligibility columns, and
 * that the fail-closed CHECK constraints and FK actions actually reject bad
 * rows. No seed data is involved.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMigrationsFolder, openDatabase, runMigrations } from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = new Date("2026-12-10T10:00:00.000Z").toISOString();

type Sql = ReturnType<typeof openDatabase>["sqlite"];

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "taxonomy-schema-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  return { dir, handle, sql: handle.sqlite };
}

const insertTaxonomy = (sql: Sql, id: string, family = "SECTORAL", scope = "EQUITY", name = `NAME ${id}`) =>
  sql
    .query(
      "INSERT INTO index_taxonomy (taxonomy_id, official_name, family, asset_scope, source_url, verified_at) VALUES (?, ?, ?, ?, 'https://www.niftyindices.com/indices/equity/sectoral-indices', ?)"
    )
    .run(id, name, family, scope, NOW);

const insertInstrument = (sql: Sql, id: string) =>
  sql
    .query(
      "INSERT INTO canonical_instruments (canonical_id, identity_key, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at) VALUES (?, ?, 'NSE', 'INDEX', 'INDEX', 'INDEX', ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)"
    )
    .run(id, id, id, id, NOW, NOW);

const insertRun = (sql: Sql, id: string, eligible = 0, hash: string | null = null) =>
  sql
    .query(
      "INSERT INTO catalog_sync_runs (run_id, source, provider, scope_json, completeness, status, started_at, counts_json, conflicts_json, taxonomy_evidence_eligible, taxonomy_snapshot_hash) VALUES (?, 'UPSTOX', 'UPSTOX', '{}', 'COMPLETE', 'COMPLETED', ?, '{}', '[]', ?, ?)"
    )
    .run(id, NOW, eligible, hash);

const insertAlias = (
  sql: Sql,
  over: { taxonomy?: string; provider?: string; field?: string; exchange?: string; segment?: string; normalized?: string } = {}
) => {
  const r = { taxonomy: "idx-t1", provider: "UPSTOX", field: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalized: "ALIAS", ...over };
  return sql
    .query(
      "INSERT INTO index_taxonomy_alias (taxonomy_id, provider, source_field, exchange, provider_segment, alias, normalized_alias, source_url, verified_at) VALUES (?, ?, ?, ?, ?, 'alias', ?, 'u', ?)"
    )
    .run(r.taxonomy, r.provider, r.field, r.exchange, r.segment, r.normalized, NOW);
};

const insertEvidence = (
  sql: Sql,
  over: { native?: string; outcome?: string; taxonomy?: string | null; candidates?: string | null; provider?: string; field?: string } = {}
) => {
  const r = { native: "NSE_INDEX|X", outcome: "UNMATCHED", taxonomy: null, candidates: null, provider: "UPSTOX", field: "trading_symbol", ...over };
  const scope = r.provider === "UPSTOX" ? ["NSE", "NSE_INDEX"] : ["NSE", "NSE_CM"];
  return sql
    .query(
      "INSERT INTO index_taxonomy_match_evidence (run_id, canonical_id, provider, native_id, provider_instrument_id, source_field, exchange, segment, outcome, taxonomy_id, candidates_json, snapshot_hash, observed_at) VALUES ('run-1', 'cat-1', ?, ?, 'pid', ?, ?, ?, ?, ?, ?, 'h', ?)"
    )
    .run(r.provider, r.native, r.field, scope[0]!, scope[1]!, r.outcome, r.taxonomy, r.candidates, NOW);
};

describe("index taxonomy schema (0010)", () => {
  test("creates the three tables, the canonical link and the run eligibility columns", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const tables = (sql.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
      expect(tables).toContain("index_taxonomy");
      expect(tables).toContain("index_taxonomy_alias");
      expect(tables).toContain("index_taxonomy_match_evidence");
      const link = (sql.query("PRAGMA table_info(canonical_instruments)").all() as { name: string; notnull: number }[]).find((c) => c.name === "index_taxonomy_id");
      expect(link?.notnull).toBe(0); // nullable link
      const runCols = (sql.query("PRAGMA table_info(catalog_sync_runs)").all() as { name: string }[]).map((c) => c.name);
      expect(runCols).toContain("taxonomy_evidence_eligible");
      expect(runCols).toContain("taxonomy_snapshot_hash");
      const evidenceFks = (sql.query("PRAGMA foreign_key_list(index_taxonomy_match_evidence)").all() as { table: string; on_delete: string; on_update: string }[])
        .map((f) => `${f.table}:${f.on_delete}/${f.on_update}`)
        .sort();
      expect(evidenceFks).toEqual(["canonical_instruments:RESTRICT/CASCADE", "catalog_sync_runs:RESTRICT/RESTRICT", "index_taxonomy:RESTRICT/RESTRICT"]);
      const linkFk = (sql.query("PRAGMA foreign_key_list(canonical_instruments)").all() as { table: string; on_delete: string; on_update: string }[]).find((f) => f.table === "index_taxonomy");
      expect(linkFk?.on_delete).toBe("RESTRICT");
      expect(linkFk?.on_update).toBe("RESTRICT");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("taxonomy CHECKs reject bad slugs, families, asset scopes and duplicate official names", () => {
    const { dir, handle, sql } = freshDb();
    try {
      expect(() => insertTaxonomy(sql, "bad_slug")).toThrow();
      expect(() => insertTaxonomy(sql, "idx-ok", "UNKNOWN")).toThrow();
      expect(() => insertTaxonomy(sql, "idx-ok2", "SECTORAL", "OTHER")).toThrow();
      insertTaxonomy(sql, "idx-ok3");
      expect(() => insertTaxonomy(sql, "idx-other", "SECTORAL", "EQUITY", "NAME idx-ok3")).toThrow(); // official_name UNIQUE
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("alias CHECKs enforce provider/field and scope tuples", () => {
    const { dir, handle, sql } = freshDb();
    try {
      insertTaxonomy(sql, "idx-t1");
      insertAlias(sql);
      expect(() => insertAlias(sql, { provider: "FYERS", field: "trading_symbol", exchange: "10", segment: "10", normalized: "A2" })).toThrow();
      expect(() => insertAlias(sql, { provider: "FYERS", exchange: "NSE", segment: "NSE_CM", normalized: "A3" })).toThrow();
      expect(() => insertAlias(sql, { normalized: "lower-case" })).toThrow();
      insertAlias(sql, { provider: "NSE_FEED", field: "indexSymbol", exchange: "NSE", segment: "FEED", normalized: "A4" });
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("evidence outcome-shape, scope and provider CHECKs fail closed", () => {
    const { dir, handle, sql } = freshDb();
    try {
      insertTaxonomy(sql, "idx-t1");
      insertInstrument(sql, "cat-1");
      insertRun(sql, "run-1");
      insertEvidence(sql);
      expect(() => insertEvidence(sql, { native: "n2", outcome: "MATCHED" })).toThrow(); // taxonomy required
      expect(() => insertEvidence(sql, { native: "n3", outcome: "AMBIGUOUS" })).toThrow(); // candidates required
      expect(() => insertEvidence(sql, { native: "n4", outcome: "AMBIGUOUS", candidates: '["idx-a"]' })).toThrow(); // >= 2
      expect(() => insertEvidence(sql, { native: "n5", outcome: "MATCHED", taxonomy: "idx-t1", candidates: '["idx-a","idx-b"]' })).toThrow(); // candidates forbidden
      insertEvidence(sql, { native: "n6", outcome: "MATCHED", taxonomy: "idx-t1" });
      insertEvidence(sql, { native: "n7", outcome: "AMBIGUOUS", candidates: '["idx-a","idx-b"]' });
      expect(() => insertEvidence(sql, { native: "n8", provider: "FYERS", field: "trading_symbol" })).toThrow();
      expect(() => insertEvidence(sql, { native: "n9", provider: "NSE_FEED" })).toThrow();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("run eligibility columns require a hash iff eligible, and FKs restrict deletes", () => {
    const { dir, handle, sql } = freshDb();
    try {
      expect(() => insertRun(sql, "run-bad1", 1, null)).toThrow();
      expect(() => insertRun(sql, "run-bad2", 0, "hash")).toThrow();
      insertRun(sql, "run-ok1", 0, null);
      insertRun(sql, "run-ok2", 1, "hash");
      insertTaxonomy(sql, "idx-t1");
      insertAlias(sql);
      expect(() => sql.query("DELETE FROM index_taxonomy WHERE taxonomy_id = 'idx-t1'").run()).toThrow();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("upgrades a 0009 database with existing sync-run rows without losing data", () => {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-upgrade-"));
    const folder = join(dir, "drizzle0009");
    cpSync(defaultMigrationsFolder, folder, { recursive: true });
    rmSync(join(folder, "0010_parallel_hellion.sql"));
    rmSync(join(folder, "meta", "0010_snapshot.json"));
    const journalPath = join(folder, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number }> };
    journal.entries = journal.entries.filter((e) => e.idx < 10);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
    try {
      // 0009 state, then real pre-existing sync-run data.
      runMigrations(handle.db, { migrationsFolder: folder, sqlite: handle.sqlite });
      handle.sqlite
        .query(
          `INSERT INTO catalog_sync_runs (run_id, source, provider, scope_json, completeness, status, started_at, finished_at, source_version, source_observed_at, counts_json, conflicts_json, error, metadata_json) VALUES ('old-run-1', 'UPSTOX', 'UPSTOX', '{"seg":1}', 'COMPLETE', 'COMPLETED', ?, ?, 'v-old', ?, '{"a":1}', '[{"type":"X"}]', 'kept-error', '{"m":true}')`
        )
        .run(NOW, NOW, NOW);
      // Upgrade to current.
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      const rows = handle.sqlite.query("SELECT * FROM catalog_sync_runs").all();
      expect(rows).toEqual([
        {
          run_id: "old-run-1",
          source: "UPSTOX",
          provider: "UPSTOX",
          scope_json: '{"seg":1}',
          completeness: "COMPLETE",
          status: "COMPLETED",
          started_at: NOW,
          finished_at: NOW,
          source_version: "v-old",
          source_observed_at: NOW,
          counts_json: '{"a":1}',
          conflicts_json: '[{"type":"X"}]',
          error: "kept-error",
          metadata_json: '{"m":true}',
          taxonomy_evidence_eligible: 0,
          taxonomy_snapshot_hash: null
        }
      ]);
      expect(handle.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  }, 20_000);

  test("database trigger rejects taxonomy links on non-index instruments", () => {
    const { dir, handle, sql } = freshDb();
    try {
      insertTaxonomy(sql, "idx-t1");
      insertInstrument(sql, "cat-index");
      sql
        .query(
          "INSERT INTO canonical_instruments (canonical_id, identity_key, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at) VALUES ('cat-eq', 'v1|NSE|CASH|EQUITY|CODE:EQX', 'NSE', 'CASH', 'CASH', 'EQUITY', 'EQX', 'Equity X', 'ACTIVE', 'ACTIVE', ?, ?)"
        )
        .run(NOW, NOW);
      // A valid link on an index instrument is allowed.
      sql.query("UPDATE canonical_instruments SET index_taxonomy_id = 'idx-t1' WHERE canonical_id = 'cat-index'").run();
      // Direct SQL cannot link a non-index instrument...
      expect(() => sql.query("UPDATE canonical_instruments SET index_taxonomy_id = 'idx-t1' WHERE canonical_id = 'cat-eq'").run()).toThrow(/TAXONOMY_LINK_REQUIRES_INDEX_CATEGORY/);
      // ...nor demote a linked index, nor insert a linked non-index row.
      expect(() => sql.query("UPDATE canonical_instruments SET instrument_category = 'EQUITY' WHERE canonical_id = 'cat-index'").run()).toThrow(/TAXONOMY_LINK_REQUIRES_INDEX_CATEGORY/);
      expect(() =>
        sql
          .query(
            "INSERT INTO canonical_instruments (canonical_id, identity_key, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, index_taxonomy_id, created_at, updated_at) VALUES ('cat-eq2', 'v1|NSE|CASH|EQUITY|CODE:EQ2', 'NSE', 'CASH', 'CASH', 'EQUITY', 'EQ2', 'Equity 2', 'ACTIVE', 'ACTIVE', 'idx-t1', ?, ?)"
          )
          .run(NOW, NOW)
      ).toThrow(/TAXONOMY_LINK_REQUIRES_INDEX_CATEGORY/);
      // Clearing is always allowed.
      sql.query("UPDATE canonical_instruments SET index_taxonomy_id = NULL WHERE canonical_id = 'cat-index'").run();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

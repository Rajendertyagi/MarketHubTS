/**
 * F2 — BSE stock-option cleanup pass + search visibility policy
 * (POST_REFRESH_FINDINGS_STUDY_2026-12-12, C3/B5/B6/A2.3/A3.4).
 *
 * Covers: marker-guarded transactional cleanup of FYERS BSE STOCK_OPTION
 * mappings (exact selection, neighbours untouched, canonicals/contracts
 * retained, source_meta reason, marker counts, idempotent second run,
 * forced-failure rollback + retry, missing-contract STOP, absent-target
 * no-marker convention, startup invocation + opt-out); search visibility
 * (default excludes canonicals with no current mapping, includeUnmapped
 * restores, SENSEX options present by default, expired absent by default,
 * category/family compose in SQL, pagination correct with EXISTS);
 * API route param, MCP tool schema + handler forwarding, STDIO client
 * forwarding, and WebUI query builder.
 *
 * All DBs are temp files under the OS temp dir. The live database
 * (data/markethub.sqlite) is never opened.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "../../apps/api/node_modules/hono";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { registerCatalogRoutes } from "../../apps/api/src/catalog-routes";
import { createStdioServices } from "../../apps/mcp-server/src/services";
import { buildCatalogQuery } from "../../apps/web/src/lib/catalog";
import {
  BSE_STOCK_OPTION_CLEANUP_MARKER_KEY,
  SqliteCatalogRepository,
  defaultMigrationsFolder,
  openDatabase,
  repairBseStockOptionCleanup,
  runMigrations
} from "../../packages/database/src/index";
import { createMcpServer, type McpServices } from "../../packages/mcp-core/src/index";
import { catalogSearchInput } from "../../packages/mcp-core/src/schemas";
import { healthStatusSchema } from "../../packages/contracts/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const SEED_NOW = "2026-11-27T00:00:00.000Z";
const EFFECTIVE = "2026-12-12T06:00:00.000Z";

type Sql = ReturnType<typeof openDatabase>["sqlite"];
type Handle = ReturnType<typeof openDatabase>;

const dirs: string[] = [];
const handles: Handle[] = [];

afterEach(async () => {
  while (handles.length) { try { closeDatabaseHandle(handles.pop()!); } catch {} }
  while (dirs.length) { await removeTempDirAsync(dirs.pop()!); }
});

async function migratedDb() {
  const dir = mkdtempSync(join(tmpdir(), "mh-f2-"));
  dirs.push(dir);
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  handles.push(handle);
  runMigrations(handle.db, {
    migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
    repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false,
    repairIndexIdentityMerge: false, repairBseStockOptionCleanup: false
  });
  return { dir, handle, sql: handle.sqlite };
}

function countWhere(sql: Sql, q: string, ...p: unknown[]): number {
  return (sql.query(q).get(...(p as never[])) as { n: number } | null)?.n ?? 0;
}

function getMarker(sql: Sql): Record<string, any> | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(BSE_STOCK_OPTION_CLEANUP_MARKER_KEY) as { value: string } | null;
  return row ? JSON.parse(row.value) as Record<string, any> : null;
}

function mappingRow(sql: Sql, provider: string, native: string): Record<string, any> {
  return sql.query("SELECT * FROM provider_instrument_mappings WHERE provider = ? AND native_identifier = ?").get(provider, native) as Record<string, any>;
}

// ---------- seeding ----------

const REL_BSE_EQ = "cat:v1|BSE|CASH|EQUITY|CODE:RELIANCE";
const TCS_BSE_EQ = "cat:v1|BSE|CASH|EQUITY|CODE:TCS";
const INFY_BSE_EQ = "cat:v1|BSE|CASH|EQUITY|CODE:INFY";
const SENSEX_IDX = "cat:v1|BSE|INDEX|INDEX|CODE:SENSEX";
const REL_NSE_EQ = "cat:v1|NSE|CASH|EQUITY|CODE:RELIANCE";
const UNMAPPED_IDX = "cat:v1|NSE|INDEX|INDEX|CODE:UNMAPPEDIDX";

const BSE_SO_REL_CE = "cat:bse-so-reliance-ce";
const BSE_SO_REL_PE = "cat:bse-so-reliance-pe";
const BSE_SO_TCS_CE = "cat:bse-so-tcs-ce";
const BSE_SO_INFY_CE = "cat:bse-so-infy-ce";
const BSE_IO_SENSEX_CE = "cat:bse-io-sensex-ce";
const BSE_IO_SENSEX_PE = "cat:bse-io-sensex-pe";
const NSE_SO_REL_CE = "cat:nse-so-reliance-ce";
const EXPIRED_SO = "cat:nse-so-expired-ce";

function seedCanonical(sql: Sql, opts: {
  id: string; exchange: string; segment: string; category: string; symbol: string; display: string;
  underlyingId?: string | null; taxonomyId?: string | null;
}) {
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category,
     canonical_symbol, display_name, stable_identifier, underlying_canonical_id, index_taxonomy_id,
     trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(
    opts.id, `v1|${opts.exchange}|${opts.segment}|${opts.category}|CODE:${opts.symbol}`,
    opts.exchange, opts.segment, opts.category === "INDEX" ? "INDEX" : opts.category === "EQUITY" ? "CASH" : "DERIVATIVE",
    opts.category, opts.symbol, opts.display, opts.symbol, opts.underlyingId ?? null, opts.taxonomyId ?? null,
    SEED_NOW, SEED_NOW);
}

function seedContract(sql: Sql, opts: {
  canonicalId: string; exchange: string; segment: string; derivativeClass: string;
  underlyingId: string; strike: string; optionType: "CE" | "PE";
}) {
  sql.query(`INSERT INTO derivative_contracts
    (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date,
     strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size,
     contract_lifecycle_status, contract_source, contract_observed_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '2026-12-31', ?, ?, ?, ?, 250, '0.05', 'ACTIVE', 'TEST', ?, ?, ?)`).run(
    opts.canonicalId, opts.exchange, opts.segment, opts.derivativeClass, opts.underlyingId,
    opts.strike, opts.optionType, opts.strike, opts.optionType, SEED_NOW, SEED_NOW, SEED_NOW);
}

function seedMapping(sql: Sql, opts: {
  provider: string; native: string; canonicalId: string; exchange: string; segment: string;
  sourceMeta?: Record<string, unknown>; validTo?: string | null; status?: string;
}) {
  sql.query(`INSERT INTO provider_instrument_mappings
    (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, source_meta_json, valid_from, valid_to, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    opts.provider, opts.native, opts.canonicalId, opts.exchange, opts.segment, opts.native,
    opts.status ?? "ACTIVE", JSON.stringify(opts.sourceMeta ?? {}),
    SEED_NOW, opts.validTo ?? null, SEED_NOW, SEED_NOW);
}

function seedFixture(sql: Sql, opts: { missingContractFor?: string } = {}) {
  sql.query(`INSERT INTO index_taxonomy (taxonomy_id, official_name, family, asset_scope, source_url, verified_at)
    VALUES ('idx-broad-test', 'Broad Test', 'BROAD_MARKET', 'EQUITY', 'https://example.test/taxonomy', '2026-12-09')`).run();

  // Underlyings / indices
  seedCanonical(sql, { id: REL_BSE_EQ, exchange: "BSE", segment: "CASH", category: "EQUITY", symbol: "RELIANCE", display: "Reliance Industries BSE" });
  seedCanonical(sql, { id: TCS_BSE_EQ, exchange: "BSE", segment: "CASH", category: "EQUITY", symbol: "TCS", display: "TCS BSE" });
  seedCanonical(sql, { id: INFY_BSE_EQ, exchange: "BSE", segment: "CASH", category: "EQUITY", symbol: "INFY", display: "Infosys BSE" });
  seedCanonical(sql, { id: SENSEX_IDX, exchange: "BSE", segment: "INDEX", category: "INDEX", symbol: "SENSEX", display: "SENSEX", taxonomyId: "idx-broad-test" });
  seedCanonical(sql, { id: REL_NSE_EQ, exchange: "NSE", segment: "CASH", category: "EQUITY", symbol: "RELIANCE", display: "Reliance Industries NSE" });
  seedCanonical(sql, { id: UNMAPPED_IDX, exchange: "NSE", segment: "INDEX", category: "INDEX", symbol: "UNMAPPEDIDX", display: "Unmapped Index", taxonomyId: "idx-broad-test" });

  // Derivative canonicals
  seedCanonical(sql, { id: BSE_SO_REL_CE, exchange: "BSE", segment: "BSE_FO", category: "STOCK_OPTION", symbol: "BSESO-RELIANCE-CE", display: "BSE Reliance CE", underlyingId: REL_BSE_EQ });
  seedCanonical(sql, { id: BSE_SO_REL_PE, exchange: "BSE", segment: "BSE_FO", category: "STOCK_OPTION", symbol: "BSESO-RELIANCE-PE", display: "BSE Reliance PE", underlyingId: REL_BSE_EQ });
  seedCanonical(sql, { id: BSE_SO_TCS_CE, exchange: "BSE", segment: "BSE_FO", category: "STOCK_OPTION", symbol: "BSESO-TCS-CE", display: "BSE TCS CE", underlyingId: TCS_BSE_EQ });
  seedCanonical(sql, { id: BSE_SO_INFY_CE, exchange: "BSE", segment: "BSE_FO", category: "STOCK_OPTION", symbol: "BSESO-INFY-CE", display: "BSE Infosys CE", underlyingId: INFY_BSE_EQ });
  seedCanonical(sql, { id: BSE_IO_SENSEX_CE, exchange: "BSE", segment: "BSE_FO", category: "INDEX_OPTION", symbol: "SENSEX26DEC80000CE", display: "Sensex 80000 CE", underlyingId: SENSEX_IDX });
  seedCanonical(sql, { id: BSE_IO_SENSEX_PE, exchange: "BSE", segment: "BSE_FO", category: "INDEX_OPTION", symbol: "SENSEX26DEC80000PE", display: "Sensex 80000 PE", underlyingId: SENSEX_IDX });
  seedCanonical(sql, { id: NSE_SO_REL_CE, exchange: "NSE", segment: "NSE_FO", category: "STOCK_OPTION", symbol: "RELIANCE26DEC2500CE", display: "NSE Reliance CE", underlyingId: REL_NSE_EQ });
  seedCanonical(sql, { id: EXPIRED_SO, exchange: "NSE", segment: "NSE_FO", category: "STOCK_OPTION", symbol: "EXPIREDOPT-CE", display: "Expired Option CE", underlyingId: REL_NSE_EQ });

  // Contracts (all derivatives except optionally the missing-contract fixture)
  const contracts: Array<Parameters<typeof seedContract>[1]> = [
    { canonicalId: BSE_SO_REL_CE, exchange: "BSE", segment: "BSE_FO", derivativeClass: "STOCK_OPTION", underlyingId: REL_BSE_EQ, strike: "2500", optionType: "CE" },
    { canonicalId: BSE_SO_REL_PE, exchange: "BSE", segment: "BSE_FO", derivativeClass: "STOCK_OPTION", underlyingId: REL_BSE_EQ, strike: "2500", optionType: "PE" },
    { canonicalId: BSE_SO_TCS_CE, exchange: "BSE", segment: "BSE_FO", derivativeClass: "STOCK_OPTION", underlyingId: TCS_BSE_EQ, strike: "4000", optionType: "CE" },
    { canonicalId: BSE_SO_INFY_CE, exchange: "BSE", segment: "BSE_FO", derivativeClass: "STOCK_OPTION", underlyingId: INFY_BSE_EQ, strike: "1500", optionType: "CE" },
    { canonicalId: BSE_IO_SENSEX_CE, exchange: "BSE", segment: "BSE_FO", derivativeClass: "INDEX_OPTION", underlyingId: SENSEX_IDX, strike: "80000", optionType: "CE" },
    { canonicalId: BSE_IO_SENSEX_PE, exchange: "BSE", segment: "BSE_FO", derivativeClass: "INDEX_OPTION", underlyingId: SENSEX_IDX, strike: "80000", optionType: "PE" },
    { canonicalId: NSE_SO_REL_CE, exchange: "NSE", segment: "NSE_FO", derivativeClass: "STOCK_OPTION", underlyingId: REL_NSE_EQ, strike: "2500", optionType: "CE" },
    { canonicalId: EXPIRED_SO, exchange: "NSE", segment: "NSE_FO", derivativeClass: "STOCK_OPTION", underlyingId: REL_NSE_EQ, strike: "2400", optionType: "CE" }
  ];
  for (const c of contracts) {
    if (opts.missingContractFor === c.canonicalId) continue;
    seedContract(sql, c);
  }

  // Mappings: FYERS BSE stock options are the F2 selection (3).
  seedMapping(sql, { provider: "FYERS", native: "BSE:RELIANCE26DEC2500CE", canonicalId: BSE_SO_REL_CE, exchange: "BSE", segment: "BSE_FO", sourceMeta: { fyToken: "tok-rel-ce", keepMe: 123 } });
  seedMapping(sql, { provider: "FYERS", native: "BSE:RELIANCE26DEC2500PE", canonicalId: BSE_SO_REL_PE, exchange: "BSE", segment: "BSE_FO", sourceMeta: { fyToken: "tok-rel-pe" } });
  seedMapping(sql, { provider: "FYERS", native: "BSE:TCS26DEC4000CE", canonicalId: BSE_SO_TCS_CE, exchange: "BSE", segment: "BSE_FO", sourceMeta: { fyToken: "tok-tcs-ce" } });
  // Neighbours that must remain untouched:
  seedMapping(sql, { provider: "UPSTOX", native: "BSE_FO|INFY26DEC1500CE", canonicalId: BSE_SO_INFY_CE, exchange: "BSE", segment: "BSE_FO", sourceMeta: { instrument_key: "BSE_FO|INFY26DEC1500CE" } });
  seedMapping(sql, { provider: "FYERS", native: "BSE:SENSEX26DEC80000CE", canonicalId: BSE_IO_SENSEX_CE, exchange: "BSE", segment: "BSE_FO", sourceMeta: { fyToken: "tok-sensex-ce" } });
  seedMapping(sql, { provider: "FYERS", native: "BSE:SENSEX26DEC80000PE", canonicalId: BSE_IO_SENSEX_PE, exchange: "BSE", segment: "BSE_FO", sourceMeta: { fyToken: "tok-sensex-pe" } });
  seedMapping(sql, { provider: "FYERS", native: "NSE:RELIANCE26DEC2500CE", canonicalId: NSE_SO_REL_CE, exchange: "NSE", segment: "NSE_FO", sourceMeta: { fyToken: "tok-nse-rel-ce" } });
  seedMapping(sql, { provider: "FYERS", native: "BSE:SENSEX-INDEX", canonicalId: SENSEX_IDX, exchange: "BSE", segment: "INDEX", sourceMeta: { fyToken: "tok-sensex-idx" } });
  // Expired: only a closed mapping (no current mapping from any provider).
  seedMapping(sql, { provider: "UPSTOX", native: "NSE_FO|EXPIREDOPT", canonicalId: EXPIRED_SO, exchange: "NSE", segment: "NSE_FO", validTo: "2026-01-15T00:00:00.000Z", status: "REMOVED" });
}

function neighbourSnapshot(sql: Sql): string {
  const rows = sql.query(`
    SELECT provider, native_identifier, canonical_id, status, valid_to, source_meta_json, updated_at
    FROM provider_instrument_mappings
    WHERE canonical_id NOT IN (?, ?, ?)
    ORDER BY provider, native_identifier
  `).all(BSE_SO_REL_CE, BSE_SO_REL_PE, BSE_SO_TCS_CE);
  return JSON.stringify(rows);
}

// ================= 1. Cleanup pass =================

describe("F2 BSE stock-option cleanup pass", () => {
  test("closes exactly the FYERS BSE stock-option mappings; neighbours, canonicals and contracts retained; marker; second run no-op", async () => {
    const { sql } = await migratedDb();
    seedFixture(sql);
    const neighboursBefore = neighbourSnapshot(sql);
    const canonicalsBefore = countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments");
    const contractsBefore = countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts");

    const result = repairBseStockOptionCleanup(sql, { now: EFFECTIVE });
    expect(result.skipped).toBe(false);
    expect(result.selected).toBe(3);
    expect(result.distinctCanonicals).toBe(3);
    expect(result.distinctUnderlyings).toBe(2);
    expect(result.neighboursBefore).toEqual({ fyersBseIndexOptionCurrent: 2, upstoxBseStockOptionCurrent: 1 });
    expect(result.neighboursAfter).toEqual(result.neighboursBefore);

    for (const [native, keep] of [["BSE:RELIANCE26DEC2500CE", 123], ["BSE:RELIANCE26DEC2500PE", undefined], ["BSE:TCS26DEC4000CE", undefined]] as const) {
      const row = mappingRow(sql, "FYERS", native);
      expect(row.valid_to).toBe(EFFECTIVE);
      expect(row.status).toBe("REMOVED");
      expect(row.updated_at).toBe(EFFECTIVE);
      const meta = JSON.parse(row.source_meta_json) as Record<string, any>;
      expect(meta.outOfScopeCleanup).toEqual({
        reason: "F2_BSE_STOCK_OPTION_OUT_OF_SCOPE", at: EFFECTIVE, marker: BSE_STOCK_OPTION_CLEANUP_MARKER_KEY
      });
      if (keep !== undefined) expect(meta.keepMe).toBe(keep);
      expect(typeof meta.fyToken).toBe("string");
    }

    // Neighbours byte-identical, totals unchanged, canonicals/contracts retained.
    expect(neighbourSnapshot(sql)).toBe(neighboursBefore);
    expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments")).toBe(canonicalsBefore);
    expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts")).toBe(contractsBefore);
    for (const id of [BSE_SO_REL_CE, BSE_SO_REL_PE, BSE_SO_TCS_CE]) {
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", id)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts WHERE canonical_id = ?", id)).toBe(1);
    }
    expect(countWhere(sql, `
      SELECT COUNT(*) n FROM provider_instrument_mappings m
      JOIN canonical_instruments c ON c.canonical_id = m.canonical_id
      WHERE m.provider = 'FYERS' AND m.valid_to IS NULL AND c.exchange = 'BSE' AND c.instrument_category = 'STOCK_OPTION'
    `)).toBe(0);

    const marker = getMarker(sql)!;
    expect(marker.correction).toBe(BSE_STOCK_OPTION_CLEANUP_MARKER_KEY);
    expect(marker.completedAt).toBe(EFFECTIVE);
    expect(marker.selected).toBe(3);
    expect(marker.distinctUnderlyings).toBe(2);
    expect(marker.neighboursBefore).toEqual({ fyersBseIndexOptionCurrent: 2, upstoxBseStockOptionCurrent: 1 });
    expect(marker.neighboursAfter).toEqual(marker.neighboursBefore);
    expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);

    // Second run: marker-gated no-op, marker byte-identical.
    const markerBefore = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(BSE_STOCK_OPTION_CLEANUP_MARKER_KEY) as { value: string }).value;
    const second = repairBseStockOptionCleanup(sql, { now: EFFECTIVE });
    expect(second.skipped).toBe(true);
    expect(second.reason).toBe("marker-exists");
    expect((sql.query("SELECT value FROM app_meta WHERE key = ?").get(BSE_STOCK_OPTION_CLEANUP_MARKER_KEY) as { value: string }).value).toBe(markerBefore);
  }, 20_000);

  test("forced failure rolls back everything (no marker, mappings unchanged); retry succeeds", async () => {
    const { sql } = await migratedDb();
    seedFixture(sql);
    expect(() => repairBseStockOptionCleanup(sql, {
      now: EFFECTIVE, beforeCommit: () => { throw new Error("forced failure"); }
    })).toThrow("forced failure");
    expect(getMarker(sql)).toBeNull();
    for (const native of ["BSE:RELIANCE26DEC2500CE", "BSE:RELIANCE26DEC2500PE", "BSE:TCS26DEC4000CE"]) {
      const row = mappingRow(sql, "FYERS", native);
      expect(row.valid_to).toBeNull();
      expect(row.status).toBe("ACTIVE");
      expect(JSON.parse(row.source_meta_json).outOfScopeCleanup).toBeUndefined();
    }
    const retry = repairBseStockOptionCleanup(sql, { now: EFFECTIVE });
    expect(retry.skipped).toBe(false);
    expect(retry.selected).toBe(3);
    expect(getMarker(sql)).not.toBeNull();
  }, 20_000);

  test("missing-contract fixture STOPs with no changes and no marker", async () => {
    const { sql } = await migratedDb();
    seedFixture(sql, { missingContractFor: BSE_SO_TCS_CE });
    let caught: unknown = null;
    try { repairBseStockOptionCleanup(sql, { now: EFFECTIVE }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("BSE_STOCK_OPTION_CLEANUP_VALIDATION_FAILED");
    const problems = (caught as Error & { problems?: Array<{ check: string }> }).problems ?? [];
    expect(problems.some((p) => p.check === "missing_derivative_contracts")).toBe(true);
    expect(getMarker(sql)).toBeNull();
    expect(countWhere(sql, `
      SELECT COUNT(*) n FROM provider_instrument_mappings m
      JOIN canonical_instruments c ON c.canonical_id = m.canonical_id
      WHERE m.provider = 'FYERS' AND m.valid_to IS NULL AND c.exchange = 'BSE' AND c.instrument_category = 'STOCK_OPTION'
    `)).toBe(3);
  }, 20_000);

  test("absent target: fresh DB is a no-op without marker", async () => {
    const { sql } = await migratedDb();
    const result = repairBseStockOptionCleanup(sql, { now: EFFECTIVE });
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("no-target-rows");
    expect(getMarker(sql)).toBeNull();
  }, 20_000);

  test("startup invocation: runMigrations runs the pass by default; opt-out leaves mappings current with no marker", async () => {
    const first = await migratedDb();
    seedFixture(first.sql);
    runMigrations(first.handle.db, {
      migrationsFolder: defaultMigrationsFolder, sqlite: first.sql,
      repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false,
      repairIndexIdentityMerge: false, repairBseStockOptionCleanup: { now: EFFECTIVE }
    });
    expect(getMarker(first.sql)).not.toBeNull();
    expect(mappingRow(first.sql, "FYERS", "BSE:RELIANCE26DEC2500CE").status).toBe("REMOVED");

    const second = await migratedDb();
    seedFixture(second.sql);
    runMigrations(second.handle.db, {
      migrationsFolder: defaultMigrationsFolder, sqlite: second.sql,
      repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false,
      repairIndexIdentityMerge: false, repairBseStockOptionCleanup: false
    });
    expect(getMarker(second.sql)).toBeNull();
    expect(mappingRow(second.sql, "FYERS", "BSE:RELIANCE26DEC2500CE").valid_to).toBeNull();
  }, 20_000);
});

// ================= 2. Search visibility (repository) =================

describe("F2 search visibility policy (repository)", () => {
  async function cleanedRepo() {
    const ctx = await migratedDb();
    seedFixture(ctx.sql);
    repairBseStockOptionCleanup(ctx.sql, { now: EFFECTIVE });
    return { ...ctx, repo: new SqliteCatalogRepository(ctx.handle.db, ctx.sql) };
  }

  test("default excludes unmapped BSE stock options; includeUnmapped restores (any-provider EXISTS keeps UPSTOX neighbour)", async () => {
    const { repo } = await cleanedRepo();
    const byDefault = await repo.searchInstruments({ text: "BSESO", limit: 25 });
    expect(byDefault.map((i) => i.canonicalId)).toEqual([BSE_SO_INFY_CE]);
    const historical = await repo.searchInstruments({ text: "BSESO", limit: 25, includeUnmapped: true });
    expect(historical.map((i) => i.canonicalId)).toEqual([
      BSE_SO_INFY_CE, BSE_SO_REL_CE, BSE_SO_REL_PE, BSE_SO_TCS_CE
    ]);
    const explicitFalse = await repo.searchInstruments({ text: "BSESO", limit: 25, includeUnmapped: false });
    expect(explicitFalse.map((i) => i.canonicalId)).toEqual([BSE_SO_INFY_CE]);
  }, 20_000);

  test("SENSEX index options present by default; expired contract absent by default and present with includeUnmapped", async () => {
    const { repo } = await cleanedRepo();
    const sensex = await repo.searchInstruments({ text: "SENSEX26DEC", limit: 25 });
    expect(sensex.map((i) => i.canonicalId)).toEqual([BSE_IO_SENSEX_CE, BSE_IO_SENSEX_PE]);
    expect(await repo.searchInstruments({ text: "EXPIREDOPT", limit: 25 })).toEqual([]);
    const expired = await repo.searchInstruments({ text: "EXPIREDOPT", limit: 25, includeUnmapped: true });
    expect(expired.map((i) => i.canonicalId)).toEqual([EXPIRED_SO]);
  }, 20_000);

  test("category and family filters compose with the EXISTS condition in SQL", async () => {
    const { repo } = await cleanedRepo();
    const byCategory = await repo.searchInstruments({ text: "BSESO", limit: 25, category: "STOCK_OPTION" });
    expect(byCategory.map((i) => i.canonicalId)).toEqual([BSE_SO_INFY_CE]);
    const byCategoryHistorical = await repo.searchInstruments({ text: "BSESO", limit: 25, category: "STOCK_OPTION", includeUnmapped: true });
    expect(byCategoryHistorical.map((i) => i.canonicalId)).toEqual([
      BSE_SO_INFY_CE, BSE_SO_REL_CE, BSE_SO_REL_PE, BSE_SO_TCS_CE
    ]);
    const byFamily = await repo.searchInstruments({ text: "", limit: 25, category: "INDEX", indexFamily: "BROAD_MARKET" });
    expect(byFamily.map((i) => i.canonicalId)).toEqual([SENSEX_IDX]);
    const byFamilyHistorical = await repo.searchInstruments({ text: "", limit: 25, category: "INDEX", indexFamily: "BROAD_MARKET", includeUnmapped: true });
    expect(byFamilyHistorical.map((i) => i.canonicalId)).toEqual([SENSEX_IDX, UNMAPPED_IDX]);
  }, 20_000);

  test("pagination is correct with the EXISTS condition (applied before limit, no post-filter short pages)", async () => {
    const { repo } = await cleanedRepo();
    // EXISTS-before-limit proof: unmapped BSE stock options sort before the
    // mapped NSE stock option; a post-filter would return a short/empty page.
    const firstMapped = await repo.searchInstruments({ text: "RELIANCE", limit: 1, category: "STOCK_OPTION" });
    expect(firstMapped.map((i) => i.canonicalId)).toEqual([NSE_SO_REL_CE]);

    // Historical pagination covers every BSESO row exactly once across pages.
    const page1 = await repo.searchInstruments({ text: "BSESO", limit: 2, includeUnmapped: true });
    expect(page1.map((i) => i.canonicalId)).toEqual([BSE_SO_INFY_CE, BSE_SO_REL_CE, BSE_SO_REL_PE]); // limit+1 lookahead
    const sliced1 = page1.slice(0, 2);
    const cursor = sliced1[sliced1.length - 1]!.canonicalId;
    expect(cursor).toBe(BSE_SO_REL_CE);
    const page2 = await repo.searchInstruments({ text: "BSESO", limit: 2, includeUnmapped: true, afterCanonicalId: cursor });
    expect(page2.map((i) => i.canonicalId)).toEqual([BSE_SO_REL_PE, BSE_SO_TCS_CE]);
    expect([...sliced1.map((i) => i.canonicalId), ...page2.map((i) => i.canonicalId)]).toEqual([
      BSE_SO_INFY_CE, BSE_SO_REL_CE, BSE_SO_REL_PE, BSE_SO_TCS_CE
    ]);
  }, 20_000);
});

// ================= 3. API / MCP / WebUI surfaces =================

describe("F2 search visibility (API route)", () => {
  test("includeUnmapped param is strictly parsed and honored", async () => {
    const { sql, handle } = await migratedDb();
    seedFixture(sql);
    repairBseStockOptionCleanup(sql, { now: EFFECTIVE });
    const repo = new SqliteCatalogRepository(handle.db, sql);
    const app = new Hono();
    registerCatalogRoutes(app, { catalog: repo });

    const byDefault = await (await app.request("/api/catalog/search?text=BSESO")).json() as { instruments: Array<{ canonicalId: string }> };
    expect(byDefault.instruments.map((i) => i.canonicalId)).toEqual([BSE_SO_INFY_CE]);
    for (const raw of ["true", "1"]) {
      const res = await app.request(`/api/catalog/search?text=BSESO&includeUnmapped=${raw}`);
      expect(res.status).toBe(200);
      const json = await res.json() as { instruments: Array<{ canonicalId: string }> };
      expect(json.instruments.map((i) => i.canonicalId)).toEqual([
        BSE_SO_INFY_CE, BSE_SO_REL_CE, BSE_SO_REL_PE, BSE_SO_TCS_CE
      ]);
    }
    for (const raw of ["false", "0"]) {
      const res = await app.request(`/api/catalog/search?text=BSESO&includeUnmapped=${raw}`);
      expect(res.status).toBe(200);
      const json = await res.json() as { instruments: Array<{ canonicalId: string }> };
      expect(json.instruments.map((i) => i.canonicalId)).toEqual([BSE_SO_INFY_CE]);
    }
    for (const raw of ["bogus", "yes", ""]) {
      expect((await app.request(`/api/catalog/search?text=BSESO&includeUnmapped=${raw}`)).status).toBe(400);
    }
  }, 20_000);
});

describe("F2 search visibility (MCP schema + tool handler + STDIO + WebUI)", () => {
  test("catalogSearchInput schema accepts includeUnmapped and defaults to absent", () => {
    expect(catalogSearchInput.parse({ query: "NIFTY" }).includeUnmapped).toBeUndefined();
    expect(catalogSearchInput.parse({ query: "NIFTY", includeUnmapped: true }).includeUnmapped).toBe(true);
    expect(catalogSearchInput.parse({ query: "NIFTY", includeUnmapped: false }).includeUnmapped).toBe(false);
    expect(() => catalogSearchInput.parse({ query: "NIFTY", includeUnmapped: "true" })).toThrow();
  });

  test("catalog_search tool forwards includeUnmapped to searchCatalog (handler-level)", async () => {
    const seen: Array<{ text: string; includeUnmapped?: boolean }> = [];
    const HEALTH = healthStatusSchema.parse({
      status: "ok", service: "markethub-api", timestamp: "2026-01-01T00:00:00.000Z",
      version: "0.1.0", checks: { api: "ok", database: "ok" }
    });
    const unavailable = { ok: false, error: { category: "unavailable", message: "not configured in test" } } as const;
    const services: McpServices = {
      getHealth: async () => ({ ok: true, value: HEALTH }),
      searchCatalog: async (req) => {
        seen.push({ text: req.text, ...(req.includeUnmapped !== undefined ? { includeUnmapped: req.includeUnmapped } : {}) });
        return { ok: true, value: { instruments: [], nextCursor: null } };
      },
      readEventFeed: async () => ({ ok: true, value: { events: [], nextCursor: null, resumeCursor: "r:0" } }),
      getProviderStatus: async () => unavailable as never,
      getLiveSnapshot: async () => unavailable as never,
      getCachedCandles: async () => ({ ok: true, value: { candles: [] } }),
      getCoverage: async () => ({ ok: true, value: { gaps: [], unavailableNotes: [], coverage: null } }),
      fetchHistorical: async () => unavailable as never,
      listSnapshots: async () => ({ ok: true, value: { snapshots: [] } }),
      listSnapshotsPage: async () => ({ ok: true, value: { snapshots: [], nextCursor: null } }),
      getSnapshot: async () => unavailable as never,
      captureSnapshot: async () => ({ ok: true, value: { snapshot: null, error: "no provider available" } }),
      readOnDemandQuotes: async () => unavailable as never,
      readFuturesChain: async () => unavailable as never,
      startActivity: async () => unavailable as never,
      completeActivity: async () => unavailable as never
    };
    const handler = createMcpHandler((ctx) => createMcpServer(ctx, services));
    const client = new Client({ name: "f2-tools-test", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init))
    }));
    try {
      const withFlag = await client.callTool({ name: "catalog_search", arguments: { query: "BSESO", includeUnmapped: true } });
      expect(withFlag.isError).not.toBe(true);
      const withoutFlag = await client.callTool({ name: "catalog_search", arguments: { query: "BSESO" } });
      expect(withoutFlag.isError).not.toBe(true);
      expect(seen).toEqual([
        { text: "BSESO", includeUnmapped: true },
        { text: "BSESO" }
      ]);
    } finally {
      await client.close();
      await handler.close();
    }
  }, 20_000);

  test("STDIO searchCatalog forwards includeUnmapped to /api/catalog/search", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => {
        paths.push(new URL(req.url).pathname + new URL(req.url).search);
        return Response.json({ instruments: [], nextCursor: null });
      }
    });
    try {
      const services = createStdioServices(`http://127.0.0.1:${server.port}`);
      expect((await services.searchCatalog({ text: "BSESO", limit: 10, includeUnmapped: true })).ok).toBe(true);
      expect(paths[0]).toContain("includeUnmapped=true");
      expect((await services.searchCatalog({ text: "BSESO", limit: 10 })).ok).toBe(true);
      expect(paths[1]).not.toContain("includeUnmapped");
      expect((await services.searchCatalog({ text: "BSESO", limit: 10, includeUnmapped: false })).ok).toBe(true);
      expect(paths[2]).toContain("includeUnmapped=false");
    } finally {
      await server.stop(true);
    }
  }, 20_000);

  test("WebUI buildCatalogQuery sends includeUnmapped only when true (default active search unchanged)", () => {
    const withFlag = new URLSearchParams(buildCatalogQuery({ text: "BSESO", includeUnmapped: true }));
    expect(withFlag.get("includeUnmapped")).toBe("true");
    expect(new URLSearchParams(buildCatalogQuery({ text: "BSESO" })).get("includeUnmapped")).toBeNull();
    expect(new URLSearchParams(buildCatalogQuery({ text: "BSESO", includeUnmapped: false })).get("includeUnmapped")).toBeNull();
  });
});

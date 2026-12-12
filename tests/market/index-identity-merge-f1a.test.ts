/**
 * F1a — index identity variants + merge repair
 * (POST_REFRESH_FINDINGS_STUDY_2026-12-12, Addenda 2-3).
 *
 * Covers: reviewed variant map in shared index identity (FYERS/Upstox
 * importer convergence for MIDCAP50 + QUALITY30, BANKNIFTY/NIFTY/NIFTYFPI
 * regression guard); mergeInstrument INDEX flip-guards + upsertInstrument
 * defense-in-depth; marker-guarded close+insert merge pass on temp DBs
 * (remaps, taxonomy clear, identity-key rewrites, IDENTITY_MERGE transition
 * rows, marker, idempotent second run, forced-failure rollback, preflight
 * STOP, absent-pair convention); B-1 regression (real importer-shaped
 * FYERS+Upstox applies after the merge pass succeed with no
 * AMBIGUOUS_IDENTITY and stable identity_key); parser invariant
 * (loadPendingMappingTransitions never selects IDENTITY_MERGE rows).
 *
 * All DBs are temp files under the OS temp dir. The live database
 * (data/markethub.sqlite) is never opened.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanonicalInstrument } from "../../packages/contracts/src/index";
import {
  INDEX_IDENTITY_MERGE_MARKER_KEY,
  SqliteCatalogRepository,
  computeIdentityMergeTransitionId,
  defaultMigrationsFolder,
  getTaxonomyLinkReconciliationReport,
  loadPendingMappingTransitions,
  openDatabase,
  repairIndexIdentityMerge,
  runMigrations
} from "../../packages/database/src/index";
import {
  CatalogSyncService,
  buildFyersImport,
  buildUpstoxImport,
  computeIdentityKey,
  computeIdentityKeyFromInstrument,
  normalizeIndexIdentityCode
} from "../../packages/market-core/src/index";
import { mergeInstrument } from "../../packages/market-core/src/sync/normalize";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const SEED_NOW = "2026-12-10T00:00:00.000Z";
const EFFECTIVE = "2026-12-12T06:00:00.000Z";
const OPTS = { now: SEED_NOW, sourceVersion: "f1a-test", sourceObservedAt: SEED_NOW };

const MID_SURVIVOR = "cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMIDCAP50";
const MID_RETIRED = "cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMID50";
const Q_SURVIVOR = "cat:v1|NSE|INDEX|INDEX|CODE:NIFTYQUALITY30";
const Q_RETIRED = "cat:v1|NSE|INDEX|INDEX|CODE:NIFTY100QUALTY30";
const MID_SURVIVOR_KEY = "v1|NSE|INDEX|INDEX|CODE:NIFTYMIDCAP50";
const Q_SURVIVOR_KEY = "v1|NSE|INDEX|INDEX|CODE:NIFTYQUALITY30";

type Sql = ReturnType<typeof openDatabase>["sqlite"];
type Handle = ReturnType<typeof openDatabase>;

async function migratedDb() {
  const dir = mkdtempSync(join(tmpdir(), "mh-f1a-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, {
    migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
    repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false,
    repairIndexIdentityMerge: false
  });
  return { dir, handle, sql: handle.sqlite };
}

async function teardown(dir: string, handle: Handle) {
  closeDatabaseHandle(handle);
  await removeTempDirAsync(dir);
}

function countWhere(sql: Sql, q: string, ...p: unknown[]): number {
  return (sql.query(q).get(...(p as never[])) as { n: number } | null)?.n ?? 0;
}

function getMarker(sql: Sql): Record<string, any> | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(INDEX_IDENTITY_MERGE_MARKER_KEY) as { value: string } | null;
  return row ? JSON.parse(row.value) as Record<string, any> : null;
}

function canonicalRow(sql: Sql, id: string): Record<string, any> {
  return sql.query("SELECT * FROM canonical_instruments WHERE canonical_id = ?").get(id) as Record<string, any>;
}

// ---------- seeding (mirrors migration-0012.test.ts patterns) ----------

function seedTaxonomy(sql: Sql, id: string, name: string) {
  sql.query(`INSERT INTO index_taxonomy (taxonomy_id, official_name, family, asset_scope, source_url, verified_at)
    VALUES (?, ?, 'BROAD_MARKET', 'EQUITY', 'https://example.test/index', '2026-12-09')`).run(id, name);
}

function seedRun(sql: Sql, runId: string, provider: string, source: string, eligible: boolean) {
  sql.query(`INSERT INTO catalog_sync_runs
    (run_id, source, provider, scope_json, completeness, status, started_at, finished_at, counts_json, conflicts_json, taxonomy_evidence_eligible, taxonomy_snapshot_hash)
    VALUES (?, ?, ?, '{}', 'COMPLETE', 'COMPLETED', ?, ?, '{}', '[]', ?, ?)`).run(
    runId, source, provider, SEED_NOW, SEED_NOW, eligible ? 1 : 0, eligible ? "a".repeat(64) : null);
}

function seedCanonical(sql: Sql, opts: {
  id: string; identityKey: string; symbol: string; displayName: string; stable: string;
  taxonomyId?: string | null; runId?: string | null;
}) {
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category,
     canonical_symbol, display_name, stable_identifier, index_taxonomy_id, index_taxonomy_updated_by_run_id,
     trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', ?, ?, ?, ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(
    opts.id, opts.identityKey, opts.symbol, opts.displayName, opts.stable,
    opts.taxonomyId ?? null, opts.runId ?? null, SEED_NOW, SEED_NOW);
}

function seedMapping(sql: Sql, provider: string, native: string, canonicalId: string, opts: {
  segment: string; nativeSymbol: string; sourceMeta: Record<string, unknown>;
}) {
  sql.query(`INSERT INTO provider_instrument_mappings
    (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, source_meta_json, valid_from, valid_to, created_at, updated_at)
    VALUES (?, ?, ?, 'NSE', ?, ?, 'ACTIVE', ?, ?, NULL, ?, ?)`).run(
    provider, native, canonicalId, opts.segment, opts.nativeSymbol, JSON.stringify(opts.sourceMeta), SEED_NOW, SEED_NOW, SEED_NOW);
}

function seedIdentifier(sql: Sql, canonicalId: string, type: string, value: string, source: string) {
  const normalized = value.trim().toUpperCase().replace(/\s+/g, " ");
  sql.query(`INSERT INTO instrument_identifier_history
    (canonical_id, identifier_type, identifier_namespace, identifier_value, identifier_normalized, exchange, segment, exchange_scope, segment_scope, source, status, created_at, updated_at)
    VALUES (?, ?, 'NSE', ?, ?, 'NSE', 'INDEX', 'NSE', 'INDEX', ?, 'CURRENT', ?, ?)`).run(
    canonicalId, type, value, normalized, source, SEED_NOW, SEED_NOW);
}

function seedEvidence(sql: Sql, opts: {
  runId: string; canonicalId: string; provider: string; nativeId: string; providerInstrumentId: string;
  sourceField: string; rawValue: string; normalizedValue: string; outcome: string; taxonomyId?: string | null;
}) {
  const segment = opts.provider === "UPSTOX" ? "NSE_INDEX" : "NSE_CM";
  sql.query(`INSERT INTO index_taxonomy_match_evidence
    (run_id, canonical_id, provider, native_id, provider_instrument_id, source_field, raw_value, normalized_value, exchange, segment, outcome, taxonomy_id, snapshot_hash, observed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'NSE', ?, ?, ?, ?, ?)`).run(
    opts.runId, opts.canonicalId, opts.provider, opts.nativeId, opts.providerInstrumentId,
    opts.sourceField, opts.rawValue, opts.normalizedValue, segment, opts.outcome,
    opts.taxonomyId ?? null, "b".repeat(64), SEED_NOW);
}

/** Seed both split pairs exactly per the C1/A3.2 enumeration (drifted token identity keys). */
function seedBothPairs(sql: Sql) {
  seedTaxonomy(sql, "idx-nifty-midcap-50", "NIFTY MIDCAP 50");
  seedTaxonomy(sql, "idx-nifty100-quality-30", "NIFTY100 QUALITY 30");
  seedRun(sql, "f1a-fyers-mid", "FYERS", "FYERS_SYMBOL_MASTER", true);
  seedRun(sql, "f1a-upstox-mid-old", "UPSTOX", "UPSTOX_BOD_MASTER", true);
  seedRun(sql, "f1a-upstox-mid", "UPSTOX", "UPSTOX_BOD_MASTER", true);
  seedRun(sql, "f1a-fyers-q", "FYERS", "FYERS_SYMBOL_MASTER", true);
  seedRun(sql, "f1a-upstox-q-old", "UPSTOX", "UPSTOX_BOD_MASTER", true);
  seedRun(sql, "f1a-upstox-q", "UPSTOX", "UPSTOX_BOD_MASTER", true);

  seedCanonical(sql, {
    id: MID_RETIRED, identityKey: "v1|NSE|INDEX|INDEX|CODE:101000000026014",
    symbol: "NIFTYMID50", displayName: "INDEX", stable: "101000000026014",
    taxonomyId: "idx-nifty-midcap-50", runId: "f1a-fyers-mid"
  });
  seedCanonical(sql, {
    id: MID_SURVIVOR, identityKey: "v1|NSE|INDEX|INDEX|CODE:NSEINDEXNIFTYMIDCAP50",
    symbol: "NIFTY MIDCAP 50", displayName: "Nifty Midcap 50", stable: "NSE_INDEX|Nifty Midcap 50",
    taxonomyId: "idx-nifty-midcap-50", runId: "f1a-upstox-mid"
  });
  seedCanonical(sql, {
    id: Q_SURVIVOR, identityKey: "v1|NSE|INDEX|INDEX|CODE:101000000026099",
    symbol: "NIFTY QUALITY 30", displayName: "NIFTY QUALITY 30", stable: "101000000026099"
  });
  seedCanonical(sql, {
    id: Q_RETIRED, identityKey: "v1|NSE|INDEX|INDEX|CODE:NSEINDEXNIFTY100QUALTY30",
    symbol: "NIFTY100 QUALTY30", displayName: "NIFTY100 Qualty30", stable: "NSE_INDEX|Nifty100 Qualty30"
  });

  seedMapping(sql, "FYERS", "NSE:NIFTYMIDCAP50-INDEX", MID_RETIRED, {
    segment: "NSE_CM", nativeSymbol: "NSE:NIFTYMIDCAP50-INDEX",
    sourceMeta: { fyToken: "101000000026014", symTicker: "NSE:NIFTYMIDCAP50-INDEX", provider_segment: "NSE_CM" }
  });
  seedMapping(sql, "UPSTOX", "NSE_INDEX|Nifty Midcap 50", MID_SURVIVOR, {
    segment: "NSE_INDEX", nativeSymbol: "NIFTY MIDCAP 50",
    sourceMeta: { instrument_key: "NSE_INDEX|Nifty Midcap 50", provider_segment: "NSE_INDEX" }
  });
  seedMapping(sql, "FYERS", "NSE:NIFTYQUALITY30-INDEX", Q_SURVIVOR, {
    segment: "NSE_CM", nativeSymbol: "NSE:NIFTYQUALITY30-INDEX",
    sourceMeta: { fyToken: "101000000026099", symTicker: "NSE:NIFTYQUALITY30-INDEX", provider_segment: "NSE_CM" }
  });
  seedMapping(sql, "UPSTOX", "NSE_INDEX|Nifty100 Qualty30", Q_RETIRED, {
    segment: "NSE_INDEX", nativeSymbol: "NIFTY100 QUALTY30",
    sourceMeta: { instrument_key: "NSE_INDEX|Nifty100 Qualty30", provider_segment: "NSE_INDEX" }
  });

  // Identifiers: retired 2 CURRENT + survivor 3 CURRENT per pair.
  seedIdentifier(sql, MID_RETIRED, "STABLE_ID", "101000000026014", "FYERS_SYMBOL_MASTER");
  seedIdentifier(sql, MID_RETIRED, "SYMBOL", "NIFTYMID50", "FYERS_SYMBOL_MASTER");
  seedIdentifier(sql, MID_SURVIVOR, "EXCHANGE_SECURITY_ID", "26014", "UPSTOX_BOD_MASTER");
  seedIdentifier(sql, MID_SURVIVOR, "STABLE_ID", "NSE_INDEX|Nifty Midcap 50", "UPSTOX_BOD_MASTER");
  seedIdentifier(sql, MID_SURVIVOR, "SYMBOL", "NIFTY MIDCAP 50", "UPSTOX_BOD_MASTER");
  seedIdentifier(sql, Q_RETIRED, "STABLE_ID", "NSE_INDEX|Nifty100 Qualty30", "UPSTOX_BOD_MASTER");
  seedIdentifier(sql, Q_RETIRED, "SYMBOL", "NIFTY100 QUALTY30", "UPSTOX_BOD_MASTER");
  seedIdentifier(sql, Q_SURVIVOR, "EXCHANGE_SECURITY_ID", "26099", "FYERS_SYMBOL_MASTER");
  seedIdentifier(sql, Q_SURVIVOR, "STABLE_ID", "101000000026099", "FYERS_SYMBOL_MASTER");
  seedIdentifier(sql, Q_SURVIVOR, "SYMBOL", "NIFTY QUALITY 30", "FYERS_SYMBOL_MASTER");

  // Evidence: 6 per pair (MID: FYERS MATCHED x2 retired + UPSTOX MATCHED x2 / UNMATCHED x2 survivor;
  // Q: FYERS UNMATCHED x2 survivor + UPSTOX UNMATCHED x4 retired).
  seedEvidence(sql, { runId: "f1a-fyers-mid", canonicalId: MID_RETIRED, provider: "FYERS", nativeId: "NSE:NIFTYMIDCAP50-INDEX", providerInstrumentId: "101000000026014", sourceField: "symTicker", rawValue: "NSE:NIFTYMIDCAP50-INDEX", normalizedValue: "NIFTYMIDCAP50", outcome: "MATCHED", taxonomyId: "idx-nifty-midcap-50" });
  seedEvidence(sql, { runId: "f1a-fyers-mid", canonicalId: MID_RETIRED, provider: "FYERS", nativeId: "NSE:NIFTYMIDCAP50-INDEX", providerInstrumentId: "101000000026014", sourceField: "exSymName", rawValue: "NIFTY MIDCAP 50", normalizedValue: "NIFTYMIDCAP50", outcome: "MATCHED", taxonomyId: "idx-nifty-midcap-50" });
  for (const [runId, outcome, tax] of [["f1a-upstox-mid-old", "UNMATCHED", null], ["f1a-upstox-mid", "MATCHED", "idx-nifty-midcap-50"]] as const) {
    seedEvidence(sql, { runId, canonicalId: MID_SURVIVOR, provider: "UPSTOX", nativeId: "NSE_INDEX|Nifty Midcap 50", providerInstrumentId: "NSE_INDEX|Nifty Midcap 50", sourceField: "trading_symbol", rawValue: "NIFTY MIDCAP 50", normalizedValue: "NIFTYMIDCAP50", outcome, taxonomyId: tax });
    seedEvidence(sql, { runId, canonicalId: MID_SURVIVOR, provider: "UPSTOX", nativeId: "NSE_INDEX|Nifty Midcap 50", providerInstrumentId: "NSE_INDEX|Nifty Midcap 50", sourceField: "name", rawValue: "Nifty Midcap 50", normalizedValue: "NIFTYMIDCAP50", outcome, taxonomyId: tax });
  }
  seedEvidence(sql, { runId: "f1a-fyers-q", canonicalId: Q_SURVIVOR, provider: "FYERS", nativeId: "NSE:NIFTYQUALITY30-INDEX", providerInstrumentId: "101000000026099", sourceField: "symTicker", rawValue: "NSE:NIFTYQUALITY30-INDEX", normalizedValue: "NIFTYQUALITY30", outcome: "UNMATCHED" });
  seedEvidence(sql, { runId: "f1a-fyers-q", canonicalId: Q_SURVIVOR, provider: "FYERS", nativeId: "NSE:NIFTYQUALITY30-INDEX", providerInstrumentId: "101000000026099", sourceField: "exSymName", rawValue: "NIFTY QUALITY 30-INDEX", normalizedValue: "NIFTYQUALITY30INDEX", outcome: "UNMATCHED" });
  for (const runId of ["f1a-upstox-q-old", "f1a-upstox-q"]) {
    seedEvidence(sql, { runId, canonicalId: Q_RETIRED, provider: "UPSTOX", nativeId: "NSE_INDEX|Nifty100 Qualty30", providerInstrumentId: "NSE_INDEX|Nifty100 Qualty30", sourceField: "trading_symbol", rawValue: "NIFTY100 QUALTY30", normalizedValue: "NIFTY100QUALTY30", outcome: "UNMATCHED" });
    seedEvidence(sql, { runId, canonicalId: Q_RETIRED, provider: "UPSTOX", nativeId: "NSE_INDEX|Nifty100 Qualty30", providerInstrumentId: "NSE_INDEX|Nifty100 Qualty30", sourceField: "name", rawValue: "Nifty100 Qualty30", normalizedValue: "NIFTY100QUALTY30", outcome: "UNMATCHED" });
  }
}

// ---------- importer-shaped fixtures ----------

function fyersIndexRow(symTicker: string, exSymbol: string, fyToken: string, exToken: number, symDetails: string) {
  return {
    fyToken, exToken, exSymbol, exSeries: "XX", exInstType: 10,
    symTicker, exchangeName: "NSE", optType: "XX", isin: "",
    tradeStatus: 1, lastUpdate: "2026-12-07", symDetails
  };
}

function upstoxIndexRow(name: string, tradingSymbol: string, instrumentKey: string, exchangeToken: string) {
  return {
    segment: "NSE_INDEX", name, exchange: "NSE", instrument_type: "INDEX",
    instrument_key: instrumentKey, exchange_token: exchangeToken, tick_size: 5,
    trading_symbol: tradingSymbol, short_name: tradingSymbol
  };
}

const FYERS_PAIR_FILES = {
  NSE_CM: {
    "NSE:NIFTYMIDCAP50-INDEX": fyersIndexRow("NSE:NIFTYMIDCAP50-INDEX", "NIFTYMID50", "101000000026014", 26014, "INDEX"),
    "NSE:NIFTYQUALITY30-INDEX": fyersIndexRow("NSE:NIFTYQUALITY30-INDEX", "NIFTY QUALITY 30", "101000000026099", 26099, "NIFTY QUALITY 30")
  }
};

const UPSTOX_PAIR_ROWS = [
  upstoxIndexRow("Nifty Midcap 50", "NIFTY MIDCAP 50", "NSE_INDEX|Nifty Midcap 50", "26014"),
  upstoxIndexRow("Nifty100 Qualty30", "NIFTY100 QUALTY30", "NSE_INDEX|Nifty100 Qualty30", "26099")
];

// ================= 1. Variant map in shared identity =================

describe("F1a identity variant map", () => {
  test("normalizeIndexIdentityCode maps only the reviewed variants", () => {
    expect(normalizeIndexIdentityCode("NIFTYMID50")).toBe("NIFTYMIDCAP50");
    expect(normalizeIndexIdentityCode("nifty mid50")).toBe("NIFTYMIDCAP50");
    expect(normalizeIndexIdentityCode("NIFTY100 QUALTY30")).toBe("NIFTYQUALITY30");
    expect(normalizeIndexIdentityCode("NIFTYQUALITY30")).toBe("NIFTYQUALITY30");
    expect(normalizeIndexIdentityCode("NIFTY MIDCAP 50")).toBe("NIFTYMIDCAP50");
    expect(normalizeIndexIdentityCode("BANKNIFTY")).toBe("BANKNIFTY");
    expect(normalizeIndexIdentityCode("NIFTY")).toBe("NIFTY");
  });

  test("computeIdentityKey: FYERS and Upstox spellings converge for both pairs", () => {
    const fyMid = computeIdentityKey({ exchange: "NSE", segment: "INDEX", instrumentCategory: "INDEX", canonicalSymbol: "NIFTYMID50", stableIdentifier: "NIFTYMID50" });
    const upMid = computeIdentityKey({ exchange: "NSE", segment: "INDEX", instrumentCategory: "INDEX", canonicalSymbol: "NIFTY MIDCAP 50", stableIdentifier: "NIFTY MIDCAP 50" });
    expect(fyMid).toBe(upMid);
    expect(fyMid).toBe(MID_SURVIVOR_KEY);
    const fyQ = computeIdentityKey({ exchange: "NSE", segment: "INDEX", instrumentCategory: "INDEX", canonicalSymbol: "NIFTY QUALITY 30", stableIdentifier: "NIFTY QUALITY 30" });
    const upQ = computeIdentityKey({ exchange: "NSE", segment: "INDEX", instrumentCategory: "INDEX", canonicalSymbol: "NIFTY100 QUALTY30", stableIdentifier: "NIFTY100 QUALTY30" });
    expect(fyQ).toBe(upQ);
    expect(fyQ).toBe(Q_SURVIVOR_KEY);
  });

  test("computeIdentityKeyFromInstrument: INDEX uses variant-normalized canonicalSymbol, non-INDEX unchanged", () => {
    const driftedIndex: CanonicalInstrument = {
      canonicalId: MID_SURVIVOR, identityKey: "v1|NSE|INDEX|INDEX|CODE:101000000026014", identityVersion: 1,
      exchange: "NSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "NIFTYMID50", displayName: "INDEX", stableIdentifier: "101000000026014",
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    };
    expect(computeIdentityKeyFromInstrument(driftedIndex)).toBe(MID_SURVIVOR_KEY);

    const equity: CanonicalInstrument = {
      canonicalId: "cat:v1|NSE|CASH|EQUITY|STABLE:OLD", identityKey: "v1|NSE|CASH|EQUITY|STABLE:OLD", identityVersion: 1,
      exchange: "NSE", segment: "CASH", marketType: "CASH", instrumentCategory: "EQUITY",
      canonicalSymbol: "RELIANCE", displayName: "Reliance", stableIdentifier: "OLD",
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    };
    expect(computeIdentityKeyFromInstrument(equity)).toBe("v1|NSE|CASH|EQUITY|STABLE:OLD");
  });

  test("importers: FYERS exSymbol rows and Upstox trading_symbol rows share one canonical per pair", () => {
    const fy = buildFyersImport(FYERS_PAIR_FILES as never, OPTS);
    const up = buildUpstoxImport(UPSTOX_PAIR_ROWS as never, OPTS);
    const fyMid = fy.batch.instruments.find((i) => i.canonicalSymbol === "NIFTYMID50")!;
    const upMid = up.batch.instruments.find((i) => i.canonicalSymbol === "NIFTY MIDCAP 50")!;
    expect(fyMid.canonicalId).toBe(upMid.canonicalId);
    expect(fyMid.canonicalId).toBe(MID_SURVIVOR);
    const fyQ = fy.batch.instruments.find((i) => i.canonicalSymbol === "NIFTY QUALITY 30")!;
    const upQ = up.batch.instruments.find((i) => i.canonicalSymbol === "NIFTY100 QUALTY30")!;
    expect(fyQ.canonicalId).toBe(upQ.canonicalId);
    expect(fyQ.canonicalId).toBe(Q_SURVIVOR);
  });

  test("importers: BANKNIFTY / NIFTY / NIFTYFPI pairs still merge (no global-basis regression)", () => {
    const fy = buildFyersImport({
      NSE_CM: {
        "NSE:BANKNIFTY-INDEX": fyersIndexRow("NSE:BANKNIFTY-INDEX", "BANKNIFTY", "101000000026001", 26001, "NIFTY BANK"),
        "NSE:NIFTY50-INDEX": fyersIndexRow("NSE:NIFTY50-INDEX", "NIFTY", "101000000026000", 26000, "NIFTY 50"),
        "NSE:NIFTYFPI150-INDEX": fyersIndexRow("NSE:NIFTYFPI150-INDEX", "NIFTYFPI", "101000000026002", 26002, "NIFTY FPI")
      }
    } as never, OPTS);
    const up = buildUpstoxImport([
      upstoxIndexRow("Nifty Bank", "BANKNIFTY", "NSE_INDEX|Nifty Bank", "26001"),
      upstoxIndexRow("NIFTY 50", "NIFTY", "NSE_INDEX|Nifty 50", "26000"),
      upstoxIndexRow("Nifty FPI 150", "NIFTYFPI", "NSE_INDEX|Nifty FPI 150", "26002")
    ] as never, OPTS);
    for (const symbol of ["BANKNIFTY", "NIFTY", "NIFTYFPI"]) {
      const f = fy.batch.instruments.find((i) => i.canonicalSymbol === symbol)!;
      const u = up.batch.instruments.find((i) => i.canonicalSymbol === symbol)!;
      expect(f).toBeDefined();
      expect(u).toBeDefined();
      expect(f.canonicalId).toBe(u.canonicalId);
    }
  });
});

// ================= 2. mergeInstrument INDEX rules =================

function makeInstrument(over: Partial<CanonicalInstrument>): CanonicalInstrument {
  return {
    canonicalId: MID_SURVIVOR, identityKey: MID_SURVIVOR_KEY, identityVersion: 1,
    exchange: "NSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
    canonicalSymbol: "NIFTY MIDCAP 50", displayName: "Nifty Midcap 50",
    stableIdentifier: "NSE_INDEX|Nifty Midcap 50",
    tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE",
    createdAt: SEED_NOW, updatedAt: SEED_NOW,
    ...over
  } as CanonicalInstrument;
}

describe("F1a mergeInstrument INDEX rules", () => {
  const existing = makeInstrument({ identityKey: "v1|NSE|INDEX|INDEX|CODE:NSEINDEXNIFTYMIDCAP50" });

  test("FYERS incoming: stable preserved, symbol flip-guard, FYERS display guard, symbol-form identity", () => {
    const incoming = makeInstrument({
      canonicalSymbol: "NIFTYMID50", displayName: "INDEX", stableIdentifier: "101000000026014",
      identityKey: MID_SURVIVOR_KEY,
      provenance: { source: "FYERS_SYMBOL_MASTER", provider: "FYERS" }
    });
    const merged = mergeInstrument(existing, incoming, EFFECTIVE);
    expect(merged.stableIdentifier).toBe("NSE_INDEX|Nifty Midcap 50");
    expect(merged.canonicalSymbol).toBe("NIFTY MIDCAP 50");
    expect(merged.displayName).toBe("Nifty Midcap 50");
    expect(merged.identityKey).toBe(MID_SURVIVOR_KEY);
    expect(merged.canonicalId).toBe(MID_SURVIVOR);
  });

  test("Upstox incoming: stable preserved, displayName may update, symbol-form identity", () => {
    const incoming = makeInstrument({
      canonicalSymbol: "NIFTY MIDCAP 50", displayName: "Nifty Midcap 50 Updated",
      stableIdentifier: "NSE_INDEX|Something Else",
      provenance: { source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" }
    });
    const merged = mergeInstrument(existing, incoming, EFFECTIVE);
    expect(merged.stableIdentifier).toBe("NSE_INDEX|Nifty Midcap 50");
    expect(merged.canonicalSymbol).toBe("NIFTY MIDCAP 50");
    expect(merged.displayName).toBe("Nifty Midcap 50 Updated");
    expect(merged.identityKey).toBe(MID_SURVIVOR_KEY);
  });

  test("QUALITY30 variant flip preserves existing symbol string", () => {
    const qExisting = makeInstrument({
      canonicalId: Q_SURVIVOR, identityKey: "v1|NSE|INDEX|INDEX|CODE:101000000026099",
      canonicalSymbol: "NIFTY QUALITY 30", displayName: "NIFTY QUALITY 30", stableIdentifier: "101000000026099"
    });
    const qIncoming = makeInstrument({
      canonicalId: Q_SURVIVOR, identityKey: Q_SURVIVOR_KEY,
      canonicalSymbol: "NIFTY100 QUALTY30", displayName: "NIFTY100 Qualty30",
      stableIdentifier: "NSE_INDEX|Nifty100 Qualty30",
      provenance: { source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" }
    });
    const merged = mergeInstrument(qExisting, qIncoming, EFFECTIVE);
    expect(merged.canonicalSymbol).toBe("NIFTY QUALITY 30");
    expect(merged.stableIdentifier).toBe("101000000026099");
    expect(merged.identityKey).toBe(Q_SURVIVOR_KEY);
  });

  test("non-INDEX merge is unchanged (incoming stable/symbol/display adopted)", () => {
    const eqExisting: CanonicalInstrument = {
      canonicalId: "cat:v1|NSE|CASH|EQUITY|STABLE:OLD", identityKey: "v1|NSE|CASH|EQUITY|STABLE:OLD", identityVersion: 1,
      exchange: "NSE", segment: "CASH", marketType: "CASH", instrumentCategory: "EQUITY",
      canonicalSymbol: "OLD", displayName: "Old", stableIdentifier: "OLDSTABLE",
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE", createdAt: SEED_NOW, updatedAt: SEED_NOW
    };
    const eqIncoming: CanonicalInstrument = {
      ...eqExisting, canonicalSymbol: "NEW", displayName: "New", stableIdentifier: "NEWSTABLE",
      provenance: { source: "FYERS_SYMBOL_MASTER", provider: "FYERS" }
    };
    const merged = mergeInstrument(eqExisting, eqIncoming, EFFECTIVE);
    expect(merged.stableIdentifier).toBe("NEWSTABLE");
    expect(merged.canonicalSymbol).toBe("NEW");
    expect(merged.displayName).toBe("New");
    expect(merged.identityKey).toBe("v1|NSE|CASH|EQUITY|STABLE:NEWSTABLE");
  });
});

describe("F1a upsertInstrument defense-in-depth", () => {
  test("direct FYERS-shaped upsert preserves INDEX fields and heals identity; Upstox display may update", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedCanonical(sql, {
        id: MID_SURVIVOR, identityKey: "v1|NSE|INDEX|INDEX|CODE:NSEINDEXNIFTYMIDCAP50",
        symbol: "NIFTY MIDCAP 50", displayName: "Nifty Midcap 50", stable: "NSE_INDEX|Nifty Midcap 50"
      });
      const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
      const fyIncoming = makeInstrument({
        canonicalSymbol: "NIFTYMID50", displayName: "INDEX", stableIdentifier: "101000000026014",
        identityKey: "v1|NSE|INDEX|INDEX|CODE:101000000026014",
        provenance: { source: "FYERS_SYMBOL_MASTER", provider: "FYERS" }
      });
      await repo.transaction(async (tx) => { await tx.upsertInstrument(fyIncoming); });
      let row = canonicalRow(sql, MID_SURVIVOR);
      expect(row.stable_identifier).toBe("NSE_INDEX|Nifty Midcap 50");
      expect(row.canonical_symbol).toBe("NIFTY MIDCAP 50");
      expect(row.display_name).toBe("Nifty Midcap 50");
      expect(row.identity_key).toBe(MID_SURVIVOR_KEY);

      const upIncoming = makeInstrument({
        displayName: "Nifty Midcap 50 Updated", stableIdentifier: "NSE_INDEX|Other",
        provenance: { source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" }
      });
      await repo.transaction(async (tx) => { await tx.upsertInstrument(upIncoming); });
      row = canonicalRow(sql, MID_SURVIVOR);
      expect(row.display_name).toBe("Nifty Midcap 50 Updated");
      expect(row.stable_identifier).toBe("NSE_INDEX|Nifty Midcap 50");
      expect(row.identity_key).toBe(MID_SURVIVOR_KEY);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

// ================= 3. Merge repair pass =================

describe("F1a merge repair pass", () => {
  test("end-to-end: close+insert, remaps, taxonomy clear, identity rewrites, transitions, marker; second run no-op", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedBothPairs(sql);
      const result = repairIndexIdentityMerge(sql, { now: EFFECTIVE });
      expect(result.skipped).toBe(false);
      expect(result.pairs.map((p) => p.status)).toEqual(["merged", "merged"]);

      // Mappings: old closed (status unchanged), new current on survivor with raw symbol + merge note.
      const midOld = sql.query("SELECT * FROM provider_instrument_mappings WHERE provider='FYERS' AND native_identifier='NSE:NIFTYMIDCAP50-INDEX' AND valid_to IS NOT NULL").get() as Record<string, any>;
      expect(midOld.canonical_id).toBe(MID_RETIRED);
      expect(midOld.valid_to).toBe(EFFECTIVE);
      expect(midOld.status).toBe("ACTIVE");
      const midNew = sql.query("SELECT * FROM provider_instrument_mappings WHERE provider='FYERS' AND native_identifier='NSE:NIFTYMIDCAP50-INDEX' AND valid_to IS NULL").get() as Record<string, any>;
      expect(midNew.canonical_id).toBe(MID_SURVIVOR);
      expect(midNew.valid_from).toBe(EFFECTIVE);
      const midMeta = JSON.parse(midNew.source_meta_json) as Record<string, any>;
      expect(midMeta.exSymbol).toBe("NIFTYMID50");
      expect(midMeta.fyToken).toBe("101000000026014");
      expect(midMeta.identityMerge.kind).toBe("IDENTITY_MERGE");

      const qNew = sql.query("SELECT * FROM provider_instrument_mappings WHERE provider='UPSTOX' AND native_identifier='NSE_INDEX|Nifty100 Qualty30' AND valid_to IS NULL").get() as Record<string, any>;
      expect(qNew.canonical_id).toBe(Q_SURVIVOR);
      expect(qNew.valid_from).toBe(EFFECTIVE);
      const qMeta = JSON.parse(qNew.source_meta_json) as Record<string, any>;
      expect(qMeta.name).toBe("NIFTY100 Qualty30");
      expect(qMeta.identityMerge.variant).toEqual({ from: "NIFTY100QUALTY30", to: "NIFTYQUALITY30" });

      // Identifiers + evidence remapped.
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", MID_RETIRED)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", MID_SURVIVOR)).toBe(5);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", Q_RETIRED)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", Q_SURVIVOR)).toBe(5);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", MID_RETIRED)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", MID_SURVIVOR)).toBe(6);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", Q_RETIRED)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", Q_SURVIVOR)).toBe(6);

      // Taxonomy: retired cleared (both NULL), survivor unchanged.
      const midRetired = canonicalRow(sql, MID_RETIRED);
      expect(midRetired.index_taxonomy_id).toBeNull();
      expect(midRetired.index_taxonomy_updated_by_run_id).toBeNull();
      const midSurvivor = canonicalRow(sql, MID_SURVIVOR);
      expect(midSurvivor.index_taxonomy_id).toBe("idx-nifty-midcap-50");
      expect(midSurvivor.index_taxonomy_updated_by_run_id).toBe("f1a-upstox-mid");

      // Identity keys rewritten.
      expect(midRetired.identity_key).toBe("retired|v1|NSE|INDEX|INDEX|CODE:101000000026014");
      expect(midSurvivor.identity_key).toBe(MID_SURVIVOR_KEY);
      expect(canonicalRow(sql, Q_RETIRED).identity_key).toBe("retired|v1|NSE|INDEX|INDEX|CODE:NSEINDEXNIFTY100QUALTY30");
      expect(canonicalRow(sql, Q_SURVIVOR).identity_key).toBe(Q_SURVIVOR_KEY);

      // Transition rows: deterministic id formula + evidence shape.
      const transitions = sql.query("SELECT * FROM provider_mapping_transitions ORDER BY provider").all() as Array<Record<string, any>>;
      expect(transitions.length).toBe(2);
      for (const t of transitions) {
        expect(t.transition_id).toMatch(/^sha256:[0-9a-f]{32}$/);
        expect(t.transition_id).toBe(computeIdentityMergeTransitionId(t.provider, t.native_identifier, t.old_canonical_id, t.new_canonical_id));
        const expectedHex = "sha256:" + createHash("sha256")
          .update(`IDENTITY_MERGE|${t.provider}|${t.native_identifier}|${t.old_canonical_id}|${t.new_canonical_id}`, "utf8")
          .digest("hex").slice(0, 32);
        expect(t.transition_id).toBe(expectedHex);
        expect(t.effective_at).toBe(EFFECTIVE);
        const ev = JSON.parse(t.evidence_json) as Record<string, any>;
        expect(ev.kind).toBe("IDENTITY_MERGE");
        expect(ev.rule).toBe("INDEX_CODE_VARIANT");
        expect(ev.mergedAt).toBe(EFFECTIVE);
        expect(ev.marker).toBe(INDEX_IDENTITY_MERGE_MARKER_KEY);
        expect(ev.corporateActionEvidence).toBeUndefined();
      }
      const midTransition = transitions.find((t) => t.provider === "FYERS")!;
      expect(midTransition.old_canonical_id).toBe(MID_RETIRED);
      expect(midTransition.new_canonical_id).toBe(MID_SURVIVOR);
      expect(JSON.parse(midTransition.evidence_json).evidence).toEqual({
        providerRawSymbol: "NIFTYMID50", providerNative: "NSE:NIFTYMIDCAP50-INDEX", survivorSymbol: "NIFTY MIDCAP 50"
      });

      // Marker with per-pair counts.
      const marker = getMarker(sql)!;
      expect(marker.correction).toBe("index_identity_variant_merge_f1a");
      expect(marker.completedAt).toBe(EFFECTIVE);
      const byPair = new Map((marker.pairs as any[]).map((p) => [p.pair, p]));
      expect(byPair.get("MIDCAP50").identifiersRemapped).toBe(2);
      expect(byPair.get("MIDCAP50").evidenceRemapped).toBe(2);
      expect(byPair.get("QUALITY30").identifiersRemapped).toBe(2);
      expect(byPair.get("QUALITY30").evidenceRemapped).toBe(4);

      // Reconciliation: zero issues for the merged pairs.
      const report = getTaxonomyLinkReconciliationReport(sql);
      const pairIssues = report.issues.filter((i) => [MID_RETIRED, MID_SURVIVOR, Q_RETIRED, Q_SURVIVOR].includes(i.canonicalId));
      expect(pairIssues).toEqual([]);
      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);

      // Parser invariant: IDENTITY_MERGE rows are never selected as pending.
      expect(loadPendingMappingTransitions(handle.db, "FYERS")).toEqual([]);
      expect(loadPendingMappingTransitions(handle.db, "UPSTOX")).toEqual([]);

      // Second run: marker-gated no-op, marker byte-identical.
      const markerBefore = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(INDEX_IDENTITY_MERGE_MARKER_KEY) as { value: string }).value;
      const second = repairIndexIdentityMerge(sql, { now: EFFECTIVE });
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("marker-exists");
      expect((sql.query("SELECT value FROM app_meta WHERE key = ?").get(INDEX_IDENTITY_MERGE_MARKER_KEY) as { value: string }).value).toBe(markerBefore);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_mapping_transitions")).toBe(2);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("forced failure rolls back everything (no marker); retry succeeds", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedBothPairs(sql);
      expect(() => repairIndexIdentityMerge(sql, {
        now: EFFECTIVE, beforeCommit: () => { throw new Error("forced failure"); }
      })).toThrow("forced failure");
      // DB unchanged: mappings still current on retired, keys original, no transitions, no marker.
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", MID_RETIRED)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", MID_RETIRED)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", MID_RETIRED)).toBe(2);
      expect(canonicalRow(sql, MID_RETIRED).identity_key).toBe("v1|NSE|INDEX|INDEX|CODE:101000000026014");
      expect(canonicalRow(sql, MID_RETIRED).index_taxonomy_id).toBe("idx-nifty-midcap-50");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_mapping_transitions")).toBe(0);
      expect(getMarker(sql)).toBeNull();

      const retry = repairIndexIdentityMerge(sql, { now: EFFECTIVE });
      expect(retry.skipped).toBe(false);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", MID_RETIRED)).toBe(0);
      expect(getMarker(sql)).not.toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("preflight STOP on deviation (streaming subscription on retired) leaves DB unchanged, no marker", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedBothPairs(sql);
      sql.query("INSERT INTO streaming_subscriptions (canonical_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)").run(MID_RETIRED, SEED_NOW, SEED_NOW);
      let caught: unknown = null;
      try { repairIndexIdentityMerge(sql, { now: EFFECTIVE }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("INDEX_IDENTITY_MERGE_VALIDATION_FAILED");
      const problems = (caught as Error & { problems?: Array<{ check: string }> }).problems ?? [];
      expect(problems.some((p) => p.check === "streaming_subscriptions_present")).toBe(true);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", MID_RETIRED)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_mapping_transitions")).toBe(0);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("absent pairs: fresh DB is a no-op without marker; single-pair DB merges and marks the other absent", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const fresh = repairIndexIdentityMerge(sql, { now: EFFECTIVE });
      expect(fresh.skipped).toBe(true);
      expect(fresh.reason).toBe("no-target-pairs");
      expect(getMarker(sql)).toBeNull();

      // Seed only the MIDCAP50 pair (reuse full seeding then remove QUALITY30 rows).
      seedBothPairs(sql);
      sql.exec(`DELETE FROM index_taxonomy_match_evidence WHERE canonical_id IN ('${Q_SURVIVOR}', '${Q_RETIRED}')`);
      sql.exec(`DELETE FROM instrument_identifier_history WHERE canonical_id IN ('${Q_SURVIVOR}', '${Q_RETIRED}')`);
      sql.exec(`DELETE FROM provider_instrument_mappings WHERE canonical_id IN ('${Q_SURVIVOR}', '${Q_RETIRED}')`);
      sql.exec(`DELETE FROM canonical_instruments WHERE canonical_id IN ('${Q_SURVIVOR}', '${Q_RETIRED}')`);
      const result = repairIndexIdentityMerge(sql, { now: EFFECTIVE });
      expect(result.skipped).toBe(false);
      const byPair = new Map(result.pairs.map((p) => [p.pair, p.status]));
      expect(byPair.get("MIDCAP50")).toBe("merged");
      expect(byPair.get("QUALITY30")).toBe("absent");
      expect(getMarker(sql)).not.toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("startup invocation: runMigrations runs the pass by default (marker-gated)", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedBothPairs(sql);
      runMigrations(handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
        repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false,
        repairIndexIdentityMerge: { now: EFFECTIVE }
      });
      expect(getMarker(sql)).not.toBeNull();
      expect(canonicalRow(sql, MID_SURVIVOR).identity_key).toBe(MID_SURVIVOR_KEY);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_mapping_transitions")).toBe(2);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

// ================= 4. B-1 regression: real applies after merge =================

describe("F1a B-1 regression (post-merge real importer applies)", () => {
  test("FYERS then Upstox applies for both pairs succeed with no AMBIGUOUS_IDENTITY and stable identity_key", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedBothPairs(sql);
      expect(repairIndexIdentityMerge(sql, { now: EFFECTIVE }).skipped).toBe(false);
      const retiredMidKey = canonicalRow(sql, MID_RETIRED).identity_key;
      const retiredQKey = canonicalRow(sql, Q_RETIRED).identity_key;
      expect(retiredMidKey).toMatch(/^retired\|/);
      expect(retiredQKey).toMatch(/^retired\|/);

      const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
      const sync = new CatalogSyncService(repo);

      const fy = buildFyersImport(FYERS_PAIR_FILES as never, OPTS);
      const fyResult = await sync.applyBatch(fy.batch);
      expect(fyResult.status).toBe("COMPLETED");
      expect(fyResult.conflicts.filter((c) => c.type === "AMBIGUOUS_IDENTITY")).toEqual([]);
      expect(canonicalRow(sql, MID_SURVIVOR).identity_key).toBe(MID_SURVIVOR_KEY);
      expect(canonicalRow(sql, Q_SURVIVOR).identity_key).toBe(Q_SURVIVOR_KEY);
      // FYERS display guard through the real apply path: survivor displayNames preserved.
      expect(canonicalRow(sql, MID_SURVIVOR).display_name).toBe("Nifty Midcap 50");

      const up = buildUpstoxImport(UPSTOX_PAIR_ROWS as never, OPTS);
      const upResult = await sync.applyBatch(up.batch);
      expect(upResult.status).toBe("COMPLETED");
      expect(upResult.conflicts.filter((c) => c.type === "AMBIGUOUS_IDENTITY")).toEqual([]);
      expect(canonicalRow(sql, MID_SURVIVOR).identity_key).toBe(MID_SURVIVOR_KEY);
      expect(canonicalRow(sql, Q_SURVIVOR).identity_key).toBe(Q_SURVIVOR_KEY);
      // Upstox name may update displayName (QUALITY30 survivor takes Upstox name via merge;
      // MIDCAP50 survivor name is unchanged text).
      expect(canonicalRow(sql, MID_SURVIVOR).display_name).toBe("Nifty Midcap 50");

      // Alternating back to FYERS stays stable (no flip-flop, no token adoption).
      const fy2 = buildFyersImport(FYERS_PAIR_FILES as never, OPTS);
      const fy2Result = await sync.applyBatch(fy2.batch);
      expect(fy2Result.status).toBe("COMPLETED");
      expect(fy2Result.conflicts.filter((c) => c.type === "AMBIGUOUS_IDENTITY")).toEqual([]);
      expect(canonicalRow(sql, MID_SURVIVOR).identity_key).toBe(MID_SURVIVOR_KEY);
      expect(canonicalRow(sql, Q_SURVIVOR).identity_key).toBe(Q_SURVIVOR_KEY);
      expect(canonicalRow(sql, MID_SURVIVOR).stable_identifier).toBe("NSE_INDEX|Nifty Midcap 50");
      expect(canonicalRow(sql, Q_SURVIVOR).stable_identifier).toBe("101000000026099");

      // Retired canonicals retained historical, untouched by the applies.
      expect(canonicalRow(sql, MID_RETIRED).identity_key).toBe(retiredMidKey);
      expect(canonicalRow(sql, Q_RETIRED).identity_key).toBe(retiredQKey);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", MID_RETIRED)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", Q_RETIRED)).toBe(0);
      // Both providers current on each survivor.
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", MID_SURVIVOR)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ? AND valid_to IS NULL", Q_SURVIVOR)).toBe(2);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

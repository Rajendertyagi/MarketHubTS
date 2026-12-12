/**
 * Stage 3 - index taxonomy resolver, snapshot hash, evidence persistence
 * and pure family derivation (CATALOG_COMPLETENESS_PLAN WP4).
 *
 * Temp databases only. Direct test writes are confined to the taxonomy,
 * evidence, app_meta and catalog_sync_runs tables, plus the minimal
 * canonical-instrument FK fixture that evidence rows require (and the
 * sync-apply path under test, which writes instruments itself).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalInstrumentSchema, catalogSyncBatchSchema, type CanonicalInstrument } from "../../packages/contracts/src/index";
import {
  computeTaxonomySnapshotHash,
  getTaxonomyLinkReconciliationReport,
  loadTaxonomySnapshot,
  openDatabase,
  SqliteCatalogRepository
} from "../../packages/database/src/index";
import {
  aggregateTaxonomyProviderEvidence,
  buildFyersImport,
  buildUpstoxImport,
  CatalogSyncService,
  createTaxonomyResolver,
  createTaxonomySnapshot,
  deriveTaxonomyLink,
  resolveTaxonomyEvidenceFields,
  selectLatestEligibleTaxonomyRun,
  serializeProviderCoverageScope,
  UPSTOX_COVERAGE,
  type TaxonomyEvidenceLike,
  type TaxonomyRunLike,
  type TaxonomySnapshotAliasEntry,
  type TaxonomySnapshotTaxonomyEntry
} from "../../packages/market-core/src/index";
import type { TaxonomyMatchEvidenceRecord } from "../../packages/market-core/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = "2026-12-10T10:00:00.000Z";
const HASH = "a".repeat(64);

const TAXONOMY: TaxonomySnapshotTaxonomyEntry[] = [
  { taxonomyId: "idx-alpha", family: "BROAD_MARKET", assetScope: "EQUITY" },
  { taxonomyId: "idx-beta", family: "SECTORAL", assetScope: "EQUITY" },
  { taxonomyId: "idx-oil", family: "THEMATIC", assetScope: "EQUITY" }
];

const ALIASES: TaxonomySnapshotAliasEntry[] = [
  { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "ALPHA" },
  { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "name", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "ALPHANAME" },
  { taxonomyId: "idx-beta", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "BETA" },
  { taxonomyId: "idx-beta", provider: "UPSTOX", sourceField: "name", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "BETANAME" },
  { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "CONFLICTA" },
  { taxonomyId: "idx-beta", provider: "UPSTOX", sourceField: "name", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "CONFLICTB" },
  { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "SHARED" },
  { taxonomyId: "idx-beta", provider: "UPSTOX", sourceField: "name", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "SHARED" },
  { taxonomyId: "idx-alpha", provider: "FYERS", sourceField: "symTicker", exchange: "10", providerSegment: "10", normalizedAlias: "ALPHA" },
  { taxonomyId: "idx-beta", provider: "FYERS", sourceField: "symTicker", exchange: "10", providerSegment: "10", normalizedAlias: "BETA" },
  { taxonomyId: "idx-oil", provider: "FYERS", sourceField: "exSymName", exchange: "10", providerSegment: "10", normalizedAlias: "NIFTYOILANDGASINDEX" },
  { taxonomyId: "idx-oil", provider: "FYERS", sourceField: "exSymName", exchange: "10", providerSegment: "10", normalizedAlias: "ROGUEOIL" },
  { taxonomyId: "idx-alpha", provider: "NSE_FEED", sourceField: "indexSymbol", exchange: "NSE", providerSegment: "FEED", normalizedAlias: "ALPHA" }
];

function resolver() {
  return createTaxonomyResolver(createTaxonomySnapshot(TAXONOMY, ALIASES));
}

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "taxonomy-stage3-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  const sync = new CatalogSyncService(repo);
  return { dir, handle, sql: handle.sqlite, repo, sync };
}

type Sql = ReturnType<typeof freshDb>["sql"];

function seedTaxonomy(sql: Sql): void {
  for (const t of TAXONOMY) {
    sql.query(
      "INSERT INTO index_taxonomy (taxonomy_id, official_name, official_aliases_json, family, asset_scope, source_url, verified_at) VALUES (?, ?, NULL, ?, ?, 'https://example.test/taxonomy', '2026-12-09')"
    ).run(t.taxonomyId, `${t.taxonomyId} official`, t.family, t.assetScope);
  }
  for (const a of ALIASES) {
    sql.query(
      "INSERT INTO index_taxonomy_alias (taxonomy_id, provider, source_field, exchange, provider_segment, alias, normalized_alias, source_url, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'https://example.test/alias', '2026-12-09')"
    ).run(a.taxonomyId, a.provider, a.sourceField, a.exchange, a.providerSegment, a.normalizedAlias, a.normalizedAlias);
  }
}

/** Minimal canonical FK fixture (evidence rows require a canonical parent). */
function insertCanonical(sql: Sql, canonicalId: string): void {
  sql.query(
    `INSERT INTO canonical_instruments
     (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category,
      canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
     VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'ALPHAIDX', 'Alpha Index', 'ACTIVE', 'ACTIVE', ?, ?)`
  ).run(canonicalId, `v1|NSE|INDEX|INDEX|CODE:ALPHAIDX:${canonicalId}`, NOW, NOW);
}

function insertRun(
  sql: Sql,
  run: {
    runId: string; provider?: string | null; source?: string; scopeJson?: string;
    completeness?: string; status?: string; startedAt?: string; finishedAt?: string | null;
    eligible?: number; hash?: string | null;
  }
): void {
  sql.query(
    `INSERT INTO catalog_sync_runs
     (run_id, source, provider, scope_json, completeness, status, started_at, finished_at,
      counts_json, conflicts_json, taxonomy_evidence_eligible, taxonomy_snapshot_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '[]', ?, ?)`
  ).run(
    run.runId,
    run.source ?? "UPSTOX_BOD_MASTER",
    run.provider ?? "UPSTOX",
    run.scopeJson ?? "{}",
    run.completeness ?? "COMPLETE",
    run.status ?? "COMPLETED",
    run.startedAt ?? NOW,
    run.finishedAt ?? NOW,
    run.eligible ?? 0,
    run.hash ?? null
  );
}

function evidenceRow(overrides: Partial<TaxonomyMatchEvidenceRecord> = {}): TaxonomyMatchEvidenceRecord {
  return {
    runId: "run-1",
    canonicalId: "cat-1",
    provider: "UPSTOX",
    nativeId: "native-1",
    providerInstrumentId: "native-1",
    sourceField: "trading_symbol",
    rawValue: "ALPHA",
    normalizedValue: "ALPHA",
    exchange: "NSE",
    segment: "NSE_INDEX",
    outcome: "MATCHED",
    taxonomyId: "idx-alpha",
    snapshotHash: HASH,
    observedAt: NOW,
    ...overrides
  };
}

function count(sql: Sql, table: string): number {
  return (sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe("taxonomy resolver (pure, in-memory)", () => {
  test("MATCHED on approved UPSTOX fields and FYERS evidence scope (mapped to alias scope)", () => {
    const r = resolver();
    expect(r.resolveField({ provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedAlias: "ALPHA" }))
      .toEqual({ outcome: "MATCHED", taxonomyId: "idx-alpha" });
    expect(r.resolveField({ provider: "UPSTOX", sourceField: "name", exchange: "NSE", segment: "NSE_INDEX", normalizedAlias: "ALPHANAME" }))
      .toEqual({ outcome: "MATCHED", taxonomyId: "idx-alpha" });
    // FYERS evidence scope NSE/NSE_CM maps explicitly to alias scope 10/10.
    expect(r.resolveField({ provider: "FYERS", sourceField: "symTicker", exchange: "NSE", segment: "NSE_CM", normalizedAlias: "BETA" }))
      .toEqual({ outcome: "MATCHED", taxonomyId: "idx-beta" });
    // FYERS alias scope 10/10 is accepted and maps to the same tuple.
    expect(r.resolveField({ provider: "FYERS", sourceField: "symTicker", exchange: "10", segment: "10", normalizedAlias: "ALPHA" }))
      .toEqual({ outcome: "MATCHED", taxonomyId: "idx-alpha" });
  });

  test("UNMATCHED for unknown alias, wrong field, wrong scope and runtime NSE_FEED", () => {
    const r = resolver();
    expect(r.resolveField({ provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedAlias: "NOPE" }).outcome).toBe("UNMATCHED");
    expect(r.resolveField({ provider: "UPSTOX", sourceField: "symTicker", exchange: "NSE", segment: "NSE_INDEX", normalizedAlias: "ALPHA" }).outcome).toBe("UNMATCHED");
    expect(r.resolveField({ provider: "FYERS", sourceField: "symTicker", exchange: "NSE", segment: "NSE_INDEX", normalizedAlias: "ALPHA" }).outcome).toBe("UNMATCHED");
    expect(r.resolveField({ provider: "UPSTOX", sourceField: "trading_symbol", exchange: "BSE", segment: "BSE_INDEX", normalizedAlias: "ALPHA" }).outcome).toBe("UNMATCHED");
    // NSE_FEED aliases are reference evidence only, never runtime matches.
    expect(r.resolveField({ provider: "NSE_FEED", sourceField: "indexSymbol", exchange: "NSE", segment: "FEED", normalizedAlias: "ALPHA" }).outcome).toBe("UNMATCHED");
  });

  test("FYERS exSymName matches only the approved OIL tuple; rogue exSymName never matches", () => {
    const r = resolver();
    expect(r.resolveField({ provider: "FYERS", sourceField: "exSymName", exchange: "NSE", segment: "NSE_CM", normalizedAlias: "NIFTYOILANDGASINDEX" }))
      .toEqual({ outcome: "MATCHED", taxonomyId: "idx-oil" });
    expect(r.resolveField({ provider: "FYERS", sourceField: "exSymName", exchange: "NSE", segment: "NSE_CM", normalizedAlias: "ROGUEOIL" }).outcome).toBe("UNMATCHED");
  });

  test("single-field AMBIGUOUS only from a hand-built duplicate-tuple snapshot", () => {
    const dup = createTaxonomySnapshot(TAXONOMY, [
      { taxonomyId: "idx-beta", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "DUP" },
      { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "DUP" }
    ]);
    const r = createTaxonomyResolver(dup);
    expect(r.resolveField({ provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedAlias: "DUP" }))
      .toEqual({ outcome: "AMBIGUOUS", candidates: ["idx-alpha", "idx-beta"] });
  });

  test("row outcomes: MATCHED agree, FIELD_CONFLICT disagree, UNMATCHED none", () => {
    const r = resolver();
    const matched = r.resolveRow({
      provider: "UPSTOX", exchange: "NSE", segment: "NSE_INDEX",
      fields: [
        { sourceField: "trading_symbol", normalizedAlias: "ALPHA" },
        { sourceField: "name", normalizedAlias: "ALPHANAME" }
      ]
    });
    expect(matched.outcome).toBe("MATCHED");
    if (matched.outcome === "MATCHED") expect(matched.taxonomyId).toBe("idx-alpha");

    const conflict = r.resolveRow({
      provider: "UPSTOX", exchange: "NSE", segment: "NSE_INDEX",
      fields: [
        { sourceField: "trading_symbol", normalizedAlias: "CONFLICTA" },
        { sourceField: "name", normalizedAlias: "CONFLICTB" }
      ]
    });
    expect(conflict).toMatchObject({ outcome: "FIELD_CONFLICT", candidates: ["idx-alpha", "idx-beta"] });

    const unmatched = r.resolveRow({
      provider: "UPSTOX", exchange: "NSE", segment: "NSE_INDEX",
      fields: [{ sourceField: "trading_symbol", normalizedAlias: "NOPE" }]
    });
    expect(unmatched.outcome).toBe("UNMATCHED");
  });

  test("two-row AMBIGUOUS fixture: same normalized value resolving differently across rows", () => {
    const results = resolveTaxonomyEvidenceFields(resolver(), [
      { provider: "UPSTOX", nativeId: "row-a", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "SHARED", rawValue: "SHARED" },
      { provider: "UPSTOX", nativeId: "row-b", sourceField: "name", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "SHARED", rawValue: "SHARED" }
    ]);
    expect(results).toHaveLength(2);
    for (const row of results) {
      expect(row.outcome).toBe("AMBIGUOUS");
      expect(row.candidates).toEqual(["idx-alpha", "idx-beta"]);
      expect(row.taxonomyId).toBeUndefined();
      expect(row.rowOutcome).toBe("AMBIGUOUS");
    }
  });

  test("FIELD_CONFLICT takes precedence over the group pass for its row", () => {
    const results = resolveTaxonomyEvidenceFields(resolver(), [
      // Row C: trading SHARED -> alpha, name CONFLICTB -> beta (field conflict).
      { provider: "UPSTOX", nativeId: "row-c", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "SHARED" },
      { provider: "UPSTOX", nativeId: "row-c", sourceField: "name", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "CONFLICTB" },
      // Row E: name SHARED -> beta; group SHARED resolves to {alpha, beta}.
      { provider: "UPSTOX", nativeId: "row-e", sourceField: "name", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "SHARED" }
    ]);
    const cTrading = results.find((x) => x.nativeId === "row-c" && x.sourceField === "trading_symbol")!;
    const cName = results.find((x) => x.nativeId === "row-c" && x.sourceField === "name")!;
    const eName = results.find((x) => x.nativeId === "row-e")!;
    // Row C keeps per-field MATCHED outcomes; its row outcome is FIELD_CONFLICT.
    expect(cTrading.outcome).toBe("MATCHED");
    expect(cTrading.rowOutcome).toBe("FIELD_CONFLICT");
    expect(cName.outcome).toBe("MATCHED");
    expect(cName.rowOutcome).toBe("FIELD_CONFLICT");
    // Row E is rewritten to AMBIGUOUS by the group pass.
    expect(eName.outcome).toBe("AMBIGUOUS");
    expect(eName.candidates).toEqual(["idx-alpha", "idx-beta"]);
    expect(eName.rowOutcome).toBe("AMBIGUOUS");
  });

  test("same-key duplicates group to one row: different ids AMBIGUOUS, same id MATCHED", () => {
    const results = resolveTaxonomyEvidenceFields(resolver(), [
      { provider: "UPSTOX", nativeId: "row-f", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "ALPHA" },
      { provider: "UPSTOX", nativeId: "row-f", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "BETA" },
      { provider: "UPSTOX", nativeId: "row-g", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "ALPHA" },
      { provider: "UPSTOX", nativeId: "row-g", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedValue: "ALPHA" }
    ]);
    expect(results).toHaveLength(2);
    const f = results.find((x) => x.nativeId === "row-f")!;
    expect(f.outcome).toBe("AMBIGUOUS");
    expect(f.candidates).toEqual(["idx-alpha", "idx-beta"]);
    const g = results.find((x) => x.nativeId === "row-g")!;
    expect(g.outcome).toBe("MATCHED");
    expect(g.taxonomyId).toBe("idx-alpha");
  });

  test("accumulator plumbing emits an eligible envelope in Stage 4 (empty rows => no evidence rows)", () => {
    // Stage 3 asserted types-only plumbing (no evidence). Stage 4 wires
    // emission: with a resolver the batch carries an eligible envelope
    // (hash + rows); with no NSE INDEX rows the rows are empty.
    const up = buildUpstoxImport([], { now: NOW, taxonomyResolver: resolver() });
    expect(up.batch.taxonomyEvidence?.eligible).toBe(true);
    expect(up.batch.taxonomyEvidence?.snapshotHash).toBe(resolver().snapshotHash);
    expect(up.batch.taxonomyEvidence?.rows).toEqual([]);
    const fy = buildFyersImport({}, { now: NOW, taxonomyResolver: resolver() });
    expect(fy.batch.taxonomyEvidence?.eligible).toBe(true);
    expect(fy.batch.taxonomyEvidence?.rows).toEqual([]);
    // No resolver => ineligible envelope, no hash, no rows.
    const none = buildUpstoxImport([], { now: NOW });
    expect(none.batch.taxonomyEvidence).toEqual({ eligible: false, rows: [] });
    expect(none.taxonomyCounters?.ineligible).toBe(1);
  });
});

describe("taxonomy snapshot hash", () => {
  test("deterministic under input reordering and matches an independent computation", () => {
    const h1 = computeTaxonomySnapshotHash(TAXONOMY, ALIASES);
    const h2 = computeTaxonomySnapshotHash([...TAXONOMY].reverse(), [...ALIASES].reverse());
    expect(h2).toBe(h1);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);

    const byId = new Map(TAXONOMY.map((t) => [t.taxonomyId, t]));
    const tuples = ALIASES.map((a) => {
      const t = byId.get(a.taxonomyId)!;
      return [a.taxonomyId, t.family, t.assetScope, a.provider, a.sourceField, a.exchange, a.providerSegment, a.normalizedAlias];
    }).sort((x, y) => {
      for (let i = 0; i < x.length; i++) if (x[i]! < y[i]!) return -1; else if (x[i]! > y[i]!) return 1;
      return 0;
    });
    const expected = createHash("sha256").update(JSON.stringify(tuples), "utf8").digest("hex");
    expect(h1).toBe(expected);
  });

  test("changes when any tuple element changes; empty snapshot hashes the empty array", () => {
    const base = computeTaxonomySnapshotHash(TAXONOMY, ALIASES);
    const changedFamily = computeTaxonomySnapshotHash(
      TAXONOMY.map((t) => (t.taxonomyId === "idx-alpha" ? { ...t, family: "STRATEGY" } : t)),
      ALIASES
    );
    expect(changedFamily).not.toBe(base);
    const changedFeed = computeTaxonomySnapshotHash(TAXONOMY, ALIASES.map((a) => (a.provider === "NSE_FEED" ? { ...a, normalizedAlias: "ALPHA2" } : a)));
    expect(changedFeed).not.toBe(base); // NSE_FEED rows are included in the hash
    expect(computeTaxonomySnapshotHash([], [])).toBe(createHash("sha256").update("[]", "utf8").digest("hex"));
  });
});

describe("taxonomy evidence batch contract (zod)", () => {
  function batchWith(taxonomyEvidence: unknown) {
    return {
      source: "test", provider: "UPSTOX", scope: { source: "test" }, completeness: "COMPLETE",
      instruments: [], mappings: [], aliases: [], identifiers: [], taxonomyEvidence
    };
  }
  const matchedRow = {
    canonicalId: "cat-1", provider: "UPSTOX", nativeId: "n1", providerInstrumentId: "n1",
    sourceField: "trading_symbol", rawValue: "ALPHA", normalizedValue: "ALPHA",
    exchange: "NSE", segment: "NSE_INDEX", outcome: "MATCHED", taxonomyId: "idx-alpha",
    snapshotHash: HASH, observedAt: NOW
  };

  test("accepts a valid eligible batch and an absent/ineligible batch", () => {
    expect(catalogSyncBatchSchema.parse(batchWith({ eligible: true, snapshotHash: HASH, rows: [matchedRow] })).taxonomyEvidence?.eligible).toBe(true);
    expect(catalogSyncBatchSchema.parse(batchWith({ eligible: false, rows: [] })).taxonomyEvidence?.eligible).toBe(false);
    expect(catalogSyncBatchSchema.parse({ source: "t", scope: { source: "t" }, completeness: "COMPLETE" }).taxonomyEvidence).toBeUndefined();
  });

  test("rejects eligibility/hash pair violations and row hash mismatch", () => {
    expect(() => catalogSyncBatchSchema.parse(batchWith({ eligible: true, rows: [] }))).toThrow(/snapshotHash/);
    expect(() => catalogSyncBatchSchema.parse(batchWith({ eligible: false, snapshotHash: HASH, rows: [] }))).toThrow(/snapshotHash/);
    expect(() => catalogSyncBatchSchema.parse(batchWith({ eligible: false, rows: [matchedRow] }))).toThrow(/rows/);
    expect(() => catalogSyncBatchSchema.parse(batchWith({ eligible: true, snapshotHash: "b".repeat(64), rows: [matchedRow] }))).toThrow(/snapshotHash/);
  });

  test("rejects outcome-shape, provider/field/scope and duplicate-key violations", () => {
    const wrap = (row: unknown) => () => catalogSyncBatchSchema.parse(batchWith({ eligible: true, snapshotHash: HASH, rows: [row] }));
    expect(wrap({ ...matchedRow, taxonomyId: undefined })).toThrow(/taxonomyId/);
    expect(wrap({ ...matchedRow, outcome: "UNMATCHED" })).toThrow(/UNMATCHED/);
    expect(wrap({ ...matchedRow, outcome: "AMBIGUOUS", taxonomyId: undefined, candidates: ["idx-alpha"] })).toThrow(/candidates/);
    expect(wrap({ ...matchedRow, outcome: "AMBIGUOUS", taxonomyId: undefined, candidates: ["idx-beta", "idx-alpha"] })).toThrow(/sorted/);
    expect(wrap({ ...matchedRow, provider: "FYERS" })).toThrow(/sourceField|scope/);
    expect(wrap({ ...matchedRow, segment: "NSE_CM" })).toThrow(/scope/);
    expect(() => catalogSyncBatchSchema.parse(batchWith({ eligible: true, snapshotHash: HASH, rows: [matchedRow, matchedRow] }))).toThrow(/duplicate/);
  });
});

describe("family derivation truth table (pure)", () => {
  const ev = (provider: string, outcome: string, taxonomyId?: string, candidates?: string[]): TaxonomyEvidenceLike =>
    ({ provider, outcome, ...(taxonomyId !== undefined ? { taxonomyId } : {}), ...(candidates !== undefined ? { candidates } : {}) });

  test("all MATCHED agree -> SET", () => {
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "MATCHED", "idx-alpha")] },
      { provider: "FYERS", evidence: [ev("FYERS", "MATCHED", "idx-alpha")] }
    ])).toEqual({ action: "SET", taxonomyId: "idx-alpha" });
  });

  test("any AMBIGUOUS or FIELD_CONFLICT -> CLEAR", () => {
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "MATCHED", "idx-alpha")] },
      { provider: "FYERS", evidence: [ev("FYERS", "AMBIGUOUS", undefined, ["idx-alpha", "idx-beta"])] }
    ])).toEqual({ action: "CLEAR" });
    // FIELD_CONFLICT is derived across fields of one provider.
    expect(aggregateTaxonomyProviderEvidence("UPSTOX", [
      ev("UPSTOX", "MATCHED", "idx-alpha"), ev("UPSTOX", "MATCHED", "idx-beta")
    ])).toMatchObject({ outcome: "FIELD_CONFLICT" });
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "MATCHED", "idx-alpha"), ev("UPSTOX", "MATCHED", "idx-beta")] }
    ])).toEqual({ action: "CLEAR" });
  });

  test("two providers MATCHED to different ids -> CLEAR", () => {
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "MATCHED", "idx-alpha")] },
      { provider: "FYERS", evidence: [ev("FYERS", "MATCHED", "idx-beta")] }
    ])).toEqual({ action: "CLEAR" });
  });

  test("one MATCHED + other UNMATCHED or absent -> SET (absence is not disagreement)", () => {
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "MATCHED", "idx-alpha")] },
      { provider: "FYERS", evidence: [ev("FYERS", "UNMATCHED")] }
    ])).toEqual({ action: "SET", taxonomyId: "idx-alpha" });
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "MATCHED", "idx-alpha")] },
      { provider: "FYERS", evidence: [] }
    ])).toEqual({ action: "SET", taxonomyId: "idx-alpha" });
  });

  test("no signals -> UNCHANGED; signals but none MATCHED -> CLEAR", () => {
    expect(deriveTaxonomyLink([])).toEqual({ action: "UNCHANGED" });
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [] },
      { provider: "FYERS", evidence: [] }
    ])).toEqual({ action: "UNCHANGED" });
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "UNMATCHED")] },
      { provider: "FYERS", evidence: [ev("FYERS", "UNMATCHED")] }
    ])).toEqual({ action: "CLEAR" });
  });

  test("ineligible run is ignored (contributes no signal)", () => {
    expect(deriveTaxonomyLink([
      { provider: "UPSTOX", evidence: [ev("UPSTOX", "MATCHED", "idx-alpha")] },
      { provider: "FYERS", evidence: [ev("FYERS", "MATCHED", "idx-beta")], eligible: false }
    ])).toEqual({ action: "SET", taxonomyId: "idx-alpha" });
    expect(deriveTaxonomyLink([
      { provider: "FYERS", evidence: [ev("FYERS", "MATCHED", "idx-beta")], eligible: false }
    ])).toEqual({ action: "UNCHANGED" });
  });

  test("selectLatestEligibleTaxonomyRun filters and orders exactly as specified", () => {
    const scopeJson = serializeProviderCoverageScope(UPSTOX_COVERAGE);
    const run = (over: Record<string, unknown>) => ({
      runId: "r0", provider: "UPSTOX", source: "UPSTOX_BOD_MASTER", scopeJson,
      status: "COMPLETED", completeness: "COMPLETE",
      taxonomyEvidenceEligible: true, taxonomySnapshotHash: HASH,
      startedAt: "2026-12-09T00:00:00.000Z", finishedAt: "2026-12-09T01:00:00.000Z",
      ...over
    });
    const runs = [
      run({ runId: "eligible-old", finishedAt: "2026-12-08T01:00:00.000Z" }),
      run({ runId: "eligible-new", finishedAt: "2026-12-10T01:00:00.000Z" }),
      run({ runId: "ineligible-newest", finishedAt: "2026-12-11T01:00:00.000Z", taxonomyEvidenceEligible: false, taxonomySnapshotHash: null }),
      run({ runId: "failed-newer", finishedAt: "2026-12-10T12:00:00.000Z", status: "FAILED" }),
      run({ runId: "partial-newer", finishedAt: "2026-12-10T12:00:00.000Z", completeness: "PARTIAL" }),
      run({ runId: "wrong-scope", finishedAt: "2026-12-12T01:00:00.000Z", scopeJson: "{}" }),
      run({ runId: "wrong-provider", finishedAt: "2026-12-12T01:00:00.000Z", provider: "FYERS" })
    ];
    expect(selectLatestEligibleTaxonomyRun(runs as TaxonomyRunLike[], { provider: "UPSTOX", source: "UPSTOX_BOD_MASTER", scopeJson })?.runId).toBe("eligible-new");
    // Tie-break: finishedAt equal -> startedAt DESC -> runId DESC.
    const tied = [
      run({ runId: "run-a", startedAt: "2026-12-10T00:00:00.000Z" }),
      run({ runId: "run-b", startedAt: "2026-12-10T00:00:00.000Z" })
    ];
    expect(selectLatestEligibleTaxonomyRun(tied as TaxonomyRunLike[], { provider: "UPSTOX", source: "UPSTOX_BOD_MASTER", scopeJson })?.runId).toBe("run-b");
    expect(selectLatestEligibleTaxonomyRun([], { provider: "UPSTOX", source: "UPSTOX_BOD_MASTER", scopeJson })).toBeNull();
  });
});

describe("evidence persistence (temp DB)", () => {
  test("snapshot loader is read-only and its resolver matches the seeded taxonomy", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedTaxonomy(sql);
      const before = count(sql, "canonical_instruments");
      const snapshot = loadTaxonomySnapshot(handle.db);
      expect(snapshot.taxonomy).toHaveLength(3);
      expect(snapshot.aliases).toHaveLength(ALIASES.length);
      expect(snapshot.snapshotHash).toBe(computeTaxonomySnapshotHash(TAXONOMY, ALIASES));
      expect(count(sql, "canonical_instruments")).toBe(before);
      const r = createTaxonomyResolver(snapshot);
      expect(r.resolveField({ provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX", normalizedAlias: "ALPHA" }))
        .toEqual({ outcome: "MATCHED", taxonomyId: "idx-alpha" });
      expect(r.snapshotHash).toBe(snapshot.snapshotHash);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("evidence insert, read-back and unique-key behavior", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      seedTaxonomy(sql);
      insertCanonical(sql, "cat-1");
      insertRun(sql, { runId: "run-1", eligible: 1, hash: HASH });
      await repo.transaction((tx) => tx.insertTaxonomyEvidence(evidenceRow()));
      const rows = await repo.transaction((tx) => tx.listTaxonomyEvidenceByRun("run-1", "cat-1"));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: "MATCHED", taxonomyId: "idx-alpha", provider: "UPSTOX", nativeId: "native-1" });

      let caught: unknown;
      try {
        await repo.transaction((tx) => tx.insertTaxonomyEvidence(evidenceRow()));
      } catch (e) { caught = e; }
      expect(String(caught)).toMatch(/UNIQUE/i);
      expect(count(sql, "index_taxonomy_match_evidence")).toBe(1);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("outcome-shape and provider/scope CHECKs reject illegal evidence rows", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      seedTaxonomy(sql);
      insertCanonical(sql, "cat-1");
      insertRun(sql, { runId: "run-1", eligible: 1, hash: HASH });
      const bad: Array<{ name: string; row: TaxonomyMatchEvidenceRecord }> = [
        { name: "MATCHED without taxonomyId", row: evidenceRow({ taxonomyId: undefined }) },
        { name: "UNMATCHED with taxonomyId", row: evidenceRow({ outcome: "UNMATCHED" }) },
        { name: "AMBIGUOUS with one candidate", row: evidenceRow({ outcome: "AMBIGUOUS", taxonomyId: undefined, candidates: ["idx-alpha"] }) },
        { name: "FYERS with Upstox segment", row: evidenceRow({ provider: "FYERS", sourceField: "symTicker", segment: "NSE_INDEX", taxonomyId: "idx-alpha" }) }
      ];
      for (const c of bad) {
        let caught: unknown;
        try {
          await repo.transaction((tx) => tx.insertTaxonomyEvidence(c.row));
        } catch (e) { caught = e; }
        expect(caught, c.name).toBeDefined();
        expect(String(caught), c.name).toMatch(/CHECK/i);
        expect(count(sql, "index_taxonomy_match_evidence"), c.name).toBe(0);
      }
      // A well-formed AMBIGUOUS row is accepted.
      await repo.transaction((tx) => tx.insertTaxonomyEvidence(evidenceRow({
        outcome: "AMBIGUOUS", taxonomyId: undefined, candidates: ["idx-alpha", "idx-beta"]
      })));
      expect(count(sql, "index_taxonomy_match_evidence")).toBe(1);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("run eligibility pair CHECK (eligible=1 iff hash present)", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      const base = {
        source: "UPSTOX_BOD_MASTER", provider: "UPSTOX", scopeJson: "{}",
        completeness: "COMPLETE", status: "COMPLETED" as const, startedAt: NOW,
        countsJson: "{}", conflictsJson: "[]"
      };
      await repo.recordSyncRun({ ...base, runId: "ok-eligible", taxonomyEvidenceEligible: true, taxonomySnapshotHash: HASH });
      await repo.recordSyncRun({ ...base, runId: "ok-ineligible", taxonomyEvidenceEligible: false, taxonomySnapshotHash: null });
      await repo.recordSyncRun({ ...base, runId: "ok-default" }); // absent pair defaults to ineligible
      const stored = await repo.getSyncRun("ok-default");
      expect(stored?.taxonomyEvidenceEligible).toBe(false);
      expect(stored?.taxonomySnapshotHash).toBeNull();

      for (const bad of [
        { runId: "bad-1", taxonomyEvidenceEligible: true, taxonomySnapshotHash: null },
        { runId: "bad-2", taxonomyEvidenceEligible: false, taxonomySnapshotHash: HASH }
      ]) {
        let caught: unknown;
        try {
          await repo.recordSyncRun({ ...base, ...bad });
        } catch (e) { caught = e; }
        expect(caught, bad.runId).toBeDefined();
        expect(String(caught), bad.runId).toMatch(/CHECK/i);
        expect(await repo.getSyncRun(bad.runId)).toBeNull();
      }
      expect(count(sql, "catalog_sync_runs")).toBe(3);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("prepareRun persists eligibility/hash from the batch; absent batch field is ineligible", async () => {
    const { dir, handle, repo, sync } = freshDb();
    try {
      const eligible = await sync.applyBatch({
        source: "test", provider: "UPSTOX", scope: { source: "test" }, completeness: "COMPLETE",
        instruments: [], mappings: [], aliases: [], identifiers: [],
        taxonomyEvidence: { eligible: true, snapshotHash: HASH, rows: [] }
      });
      expect(eligible.status).toBe("COMPLETED");
      const run1 = await repo.getSyncRun(eligible.runId);
      expect(run1?.taxonomyEvidenceEligible).toBe(true);
      expect(run1?.taxonomySnapshotHash).toBe(HASH);

      const plain = await sync.applyBatch({
        source: "test", provider: "UPSTOX", scope: { source: "test" }, completeness: "COMPLETE",
        instruments: [], mappings: [], aliases: [], identifiers: []
      });
      const run2 = await repo.getSyncRun(plain.runId);
      expect(run2?.taxonomyEvidenceEligible).toBe(false);
      expect(run2?.taxonomySnapshotHash).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("latest eligible run lookup ignores ineligible, FAILED and wrong-scope runs", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      const scopeJson = serializeProviderCoverageScope(UPSTOX_COVERAGE);
      insertRun(sql, { runId: "eligible-old", scopeJson, eligible: 1, hash: HASH, finishedAt: "2026-12-08T01:00:00.000Z" });
      insertRun(sql, { runId: "eligible-new", scopeJson, eligible: 1, hash: HASH, finishedAt: "2026-12-10T01:00:00.000Z" });
      insertRun(sql, { runId: "ineligible-newest", scopeJson, eligible: 0, hash: null, finishedAt: "2026-12-11T01:00:00.000Z" });
      insertRun(sql, { runId: "failed-newer", scopeJson, eligible: 1, hash: HASH, status: "FAILED", finishedAt: "2026-12-10T12:00:00.000Z" });
      insertRun(sql, { runId: "wrong-scope", scopeJson: "{}", eligible: 1, hash: HASH, finishedAt: "2026-12-12T01:00:00.000Z" });
      const found = await repo.transaction((tx) => tx.getLatestEligibleTaxonomyRun({ provider: "UPSTOX", source: "UPSTOX_BOD_MASTER", scopeJson }));
      expect(found?.runId).toBe("eligible-new");
      expect(found?.taxonomyEvidenceEligible).toBe(true);
      const none = await repo.transaction((tx) => tx.getLatestEligibleTaxonomyRun({ provider: "FYERS", source: "UPSTOX_BOD_MASTER", scopeJson }));
      expect(none).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("latest eligible run query uses the composite index (EXPLAIN QUERY PLAN, #2b)", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      const scopeJson = serializeProviderCoverageScope(UPSTOX_COVERAGE);
      insertRun(sql, { runId: "eligible-old", scopeJson, eligible: 1, hash: HASH, finishedAt: "2026-12-08T01:00:00.000Z" });
      insertRun(sql, { runId: "eligible-new", scopeJson, eligible: 1, hash: HASH, finishedAt: "2026-12-10T01:00:00.000Z" });
      insertRun(sql, { runId: "ineligible-newest", scopeJson, eligible: 0, hash: null, finishedAt: "2026-12-11T01:00:00.000Z" });
      insertRun(sql, { runId: "failed-newer", scopeJson, eligible: 1, hash: HASH, status: "FAILED", finishedAt: "2026-12-10T12:00:00.000Z" });
      insertRun(sql, { runId: "wrong-scope", scopeJson: "{}", eligible: 1, hash: HASH, finishedAt: "2026-12-12T01:00:00.000Z" });

      // Result correctness is unchanged by the index.
      const found = await repo.transaction((tx) => tx.getLatestEligibleTaxonomyRun({ provider: "UPSTOX", source: "UPSTOX_BOD_MASTER", scopeJson }));
      expect(found?.runId).toBe("eligible-new");

      // The exact WHERE/ORDER BY/LIMIT shape of getLatestEligibleTaxonomyRun
      // must be served by the composite index with no TEMP B-TREE sort.
      const plan = sql.query(
        `EXPLAIN QUERY PLAN SELECT * FROM catalog_sync_runs
         WHERE provider = ? AND source = ? AND scope_json = ? AND status = 'COMPLETED'
           AND completeness = 'COMPLETE' AND taxonomy_evidence_eligible = 1
         ORDER BY finished_at DESC, started_at DESC, run_id DESC LIMIT 1`
      ).all("UPSTOX", "UPSTOX_BOD_MASTER", scopeJson) as Array<{ detail: string }>;
      const details = plan.map((r) => r.detail).join("\n");
      expect(details).toContain("catalog_sync_runs_latest_eligible_idx");
      expect(details).not.toContain("TEMP B-TREE");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("taxonomy-link update sets, preserves across instrument upsert, clears, and rejects unknown canonical", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      seedTaxonomy(sql);
      insertCanonical(sql, "cat-link");
      const linkOf = () => (sql.query("SELECT index_taxonomy_id AS id FROM canonical_instruments WHERE canonical_id = 'cat-link'").get() as { id: string | null }).id;
      expect(linkOf()).toBeNull();

      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-link", "idx-alpha"));
      expect(linkOf()).toBe("idx-alpha");

      // Instrument upserts carry no taxonomy link (Stage 3 contract) and must
      // preserve the existing derivation link rather than clearing it.
      const inst: CanonicalInstrument = canonicalInstrumentSchema.parse({
        canonicalId: "cat-link",
        identityKey: "v1|NSE|INDEX|INDEX|CODE:ALPHAIDX:cat-link",
        identityVersion: 1,
        exchange: "NSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
        canonicalSymbol: "ALPHAIDX", displayName: "Alpha Index",
        tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE", createdAt: NOW, updatedAt: NOW
      });
      await repo.transaction((tx) => tx.upsertInstrument(inst));
      expect(linkOf()).toBe("idx-alpha");

      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-link", null));
      expect(linkOf()).toBeNull();

      // A taxonomy link is refused on a non-index instrument; clearing stays allowed.
      sql.query(
        `INSERT INTO canonical_instruments
         (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category,
          canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
         VALUES ('cat-equity', 'v1|NSE|CASH|EQUITY|CODE:EQ:cat-equity', 1, 'NSE', 'CASH', 'CASH', 'EQUITY', 'EQX', 'Equity X', 'ACTIVE', 'ACTIVE', ?, ?)`
      ).run(NOW, NOW);
      await expect(repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-equity", "idx-alpha"))).rejects.toThrow(
        "TAXONOMY_LINK_REQUIRES_INDEX_CATEGORY"
      );
      expect((sql.query("SELECT index_taxonomy_id AS id FROM canonical_instruments WHERE canonical_id = 'cat-equity'").get() as { id: string | null }).id).toBeNull();
      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-equity", null));

      let caught: unknown;
      try {
        await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-missing", "idx-alpha"));
      } catch (e) { caught = e; }
      expect(String(caught)).toMatch(/TAXONOMY_LINK_UNKNOWN_CANONICAL/);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("taxonomy link writes record updated_by_run_id and reconciliation flags unattributable links", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      seedTaxonomy(sql);
      insertCanonical(sql, "cat-link");
      insertCanonical(sql, "cat-legacy");
      insertRun(sql, { runId: "run-eligible", eligible: 1, hash: HASH });
      insertRun(sql, { runId: "run-ineligible", eligible: 0, hash: null });
      await repo.transaction((tx) => tx.insertTaxonomyEvidence(evidenceRow({ runId: "run-eligible", canonicalId: "cat-link" })));
      const runOf = (id: string) => (sql.query("SELECT index_taxonomy_updated_by_run_id AS r FROM canonical_instruments WHERE canonical_id = ?").get(id) as { r: string | null }).r;

      // Attributable write: run id recorded, reconciliation clean.
      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-link", "idx-alpha", "run-eligible"));
      expect(runOf("cat-link")).toBe("run-eligible");
      let report = await repo.transaction((tx) => tx.getTaxonomyLinkReconciliationReport!());
      expect(report).toEqual({ totalLinks: 1, attributable: 1, issues: [] });
      expect(getTaxonomyLinkReconciliationReport(sql)).toEqual(report);

      // Legacy/direct write without a run id: flagged missing_run_id.
      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-legacy", "idx-alpha"));
      expect(runOf("cat-legacy")).toBeNull();
      report = getTaxonomyLinkReconciliationReport(sql);
      expect(report.totalLinks).toBe(2);
      expect(report.attributable).toBe(1);
      expect(report.issues).toEqual([
        { canonicalId: "cat-legacy", taxonomyId: "idx-alpha", updatedByRunId: null, issue: "missing_run_id" }
      ]);

      // Unknown and ineligible attributing runs are flagged distinctly.
      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-legacy", "idx-alpha", "run-ghost"));
      expect(getTaxonomyLinkReconciliationReport(sql).issues).toEqual([
        { canonicalId: "cat-legacy", taxonomyId: "idx-alpha", updatedByRunId: "run-ghost", issue: "unknown_run" }
      ]);
      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-legacy", "idx-alpha", "run-ineligible"));
      expect(getTaxonomyLinkReconciliationReport(sql).issues).toEqual([
        { canonicalId: "cat-legacy", taxonomyId: "idx-alpha", updatedByRunId: "run-ineligible", issue: "run_not_eligible" }
      ]);

      // Eligible run but no MATCHED evidence for this canonical in that run.
      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-legacy", "idx-alpha", "run-eligible"));
      expect(getTaxonomyLinkReconciliationReport(sql).issues).toEqual([
        { canonicalId: "cat-legacy", taxonomyId: "idx-alpha", updatedByRunId: "run-eligible", issue: "no_matching_evidence" }
      ]);

      // Clearing with a run id stays attributable and leaves the report clean for cat-link.
      await repo.transaction((tx) => tx.updateInstrumentTaxonomyLink("cat-legacy", null, "run-eligible"));
      expect(runOf("cat-legacy")).toBe("run-eligible");
      report = getTaxonomyLinkReconciliationReport(sql);
      expect(report.issues).toEqual([]);
      expect(report.totalLinks).toBe(2);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("canonical-id remapping: evidence follows an in-place canonical PK rewrite (ON UPDATE CASCADE)", async () => {
    const { dir, handle, sql, repo } = freshDb();
    try {
      seedTaxonomy(sql);
      insertCanonical(sql, "cat-old");
      insertRun(sql, { runId: "run-1", eligible: 1, hash: HASH });
      await repo.transaction((tx) => tx.insertTaxonomyEvidence(evidenceRow({ canonicalId: "cat-old" })));
      sql.query("UPDATE canonical_instruments SET canonical_id = 'cat-new' WHERE canonical_id = 'cat-old'").run();
      const row = sql.query("SELECT canonical_id FROM index_taxonomy_match_evidence WHERE run_id = 'run-1'").get() as { canonical_id: string };
      expect(row.canonical_id).toBe("cat-new");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("apply remaps evidence canonical ids from incoming to resolved canonical ids", async () => {
    const { dir, handle, sql, repo, sync } = freshDb();
    try {
      seedTaxonomy(sql);
      const instrument = (canonicalId: string): CanonicalInstrument => canonicalInstrumentSchema.parse({
        canonicalId,
        identityKey: "placeholder",
        identityVersion: 1,
        exchange: "NSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
        canonicalSymbol: "ALPHAIDX", displayName: "Alpha Index",
        tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE", createdAt: NOW, updatedAt: NOW
      });
      const first = await sync.applyBatch({
        source: "test", provider: "UPSTOX", scope: { source: "test" }, completeness: "COMPLETE",
        instruments: [instrument("cat-existing")], mappings: [], aliases: [], identifiers: [],
        taxonomyEvidence: { eligible: true, snapshotHash: HASH, rows: [] }
      });
      expect(first.status).toBe("COMPLETED");

      const second = await sync.applyBatch({
        source: "test", provider: "UPSTOX", scope: { source: "test" }, completeness: "COMPLETE",
        instruments: [instrument("cat-incoming")], mappings: [], aliases: [], identifiers: [],
        taxonomyEvidence: {
          eligible: true, snapshotHash: HASH,
          rows: [{
            canonicalId: "cat-incoming", provider: "UPSTOX", nativeId: "native-1", providerInstrumentId: "native-1",
            sourceField: "trading_symbol", rawValue: "ALPHA", normalizedValue: "ALPHA",
            exchange: "NSE", segment: "NSE_INDEX", outcome: "MATCHED", taxonomyId: "idx-alpha",
            snapshotHash: HASH, observedAt: NOW
          }]
        }
      });
      expect(second.status).toBe("COMPLETED");
      const stored = await repo.transaction((tx) => tx.listTaxonomyEvidenceByRun(second.runId, "cat-existing"));
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ canonicalId: "cat-existing", taxonomyId: "idx-alpha" });
      const byIncoming = await repo.transaction((tx) => tx.listTaxonomyEvidenceByRun(second.runId, "cat-incoming"));
      expect(byIncoming).toHaveLength(0);
      expect(count(sql, "index_taxonomy_match_evidence")).toBe(1);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

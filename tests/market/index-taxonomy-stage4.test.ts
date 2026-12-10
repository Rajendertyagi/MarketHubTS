/**
 * Stage 4 - taxonomy wired into the refresh path (CATALOG_COMPLETENESS_PLAN WP4).
 *
 * Covers: importer observations in finish() (Upstox instrument_type gate,
 * FYERS symTicker shape / OIL exception / rogue exSymName, resolver
 * exceptions), batch envelope + counters, derivation inside the apply
 * transaction (set/preserve/clear, provider disagreement), child snapshot
 * loading and load-failure degradation, and no subscription side effects.
 * Temp databases only; no live DB, no network (fixture fetch in child).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  computeTaxonomySnapshotHash,
  openDatabase,
  SqliteCatalogRepository
} from "../../packages/database/src/index";
import {
  buildFyersImport,
  buildUpstoxImport,
  CatalogSyncService,
  createTaxonomyResolver,
  createTaxonomySnapshot,
  parseFyersIndexSymTicker,
  type TaxonomyResolver,
  type TaxonomySnapshotAliasEntry,
  type TaxonomySnapshotTaxonomyEntry
} from "../../packages/market-core/src/index";
import { CatalogRefreshChildManager } from "../../apps/api/src/catalog-refresh-child-manager";
import { closeDatabaseHandle, removeTempDir, removeTempDirAsync } from "../helpers/fs-cleanup";
import { fyersFiles, upstoxRows } from "../fixtures/provider-masters";

const NOW = "2026-12-10T10:00:00.000Z";
const NOW2 = "2026-12-10T11:00:00.000Z";
const NOW3 = "2026-12-10T12:00:00.000Z";
const NOW4 = "2026-12-10T13:00:00.000Z";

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
  { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "NIFTY50" },
  { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "name", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "NIFTY50" },
  { taxonomyId: "idx-alpha", provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX", normalizedAlias: "ALPHAIDX" },
  { taxonomyId: "idx-alpha", provider: "FYERS", sourceField: "symTicker", exchange: "10", providerSegment: "10", normalizedAlias: "ALPHA" },
  { taxonomyId: "idx-beta", provider: "FYERS", sourceField: "symTicker", exchange: "10", providerSegment: "10", normalizedAlias: "BETA" },
  { taxonomyId: "idx-beta", provider: "FYERS", sourceField: "symTicker", exchange: "10", providerSegment: "10", normalizedAlias: "BHARATBONDAPR30" },
  { taxonomyId: "idx-alpha", provider: "FYERS", sourceField: "symTicker", exchange: "10", providerSegment: "10", normalizedAlias: "NIFTY50" },
  { taxonomyId: "idx-oil", provider: "FYERS", sourceField: "exSymName", exchange: "10", providerSegment: "10", normalizedAlias: "NIFTYOILANDGASINDEX" },
  { taxonomyId: "idx-oil", provider: "FYERS", sourceField: "exSymName", exchange: "10", providerSegment: "10", normalizedAlias: "ROGUEOIL" }
];

function resolver(): TaxonomyResolver {
  return createTaxonomyResolver(createTaxonomySnapshot(TAXONOMY, ALIASES));
}

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "taxonomy-stage4-"));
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

function linkOf(sql: Sql, canonicalId: string): string | null {
  const row = sql.query("SELECT index_taxonomy_id AS id FROM canonical_instruments WHERE canonical_id = ?").get(canonicalId) as { id: string | null } | null;
  return row?.id ?? null;
}

function count(sql: Sql, table: string): number {
  return (sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function cloneUpstoxRows(mutate?: (rows: any[]) => void): any[] {
  const rows = JSON.parse(JSON.stringify(upstoxRows)) as any[];
  mutate?.(rows);
  return rows;
}

function nseIndexRow(rows: any[]): any {
  return rows.find((r) => r.segment === "NSE_INDEX")!;
}

function cloneFyersFiles(mutate?: (files: any) => void): any {
  const files = JSON.parse(JSON.stringify(fyersFiles));
  mutate?.(files);
  return files;
}

function fyersNiftyIndexRow(files: any): any {
  return files.NSE_CM["NSE:NIFTY50-INDEX"];
}

describe("Stage 4 importer evidence (Upstox)", () => {
  test("MATCHED rows, eligible envelope, counters and report fields", () => {
    const r = resolver();
    const { batch, report, taxonomyCounters } = buildUpstoxImport(cloneUpstoxRows(), {
      now: NOW, sourceVersion: "v1", taxonomyResolver: r
    });
    expect(batch.taxonomyEvidence?.eligible).toBe(true);
    expect(batch.taxonomyEvidence?.snapshotHash).toBe(r.snapshotHash);
    const rows = batch.taxonomyEvidence!.rows;
    // Base fixture NSE_INDEX: trading "NIFTY 50" + name "NIFTY 50" both -> idx-alpha.
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.outcome === "MATCHED" && x.taxonomyId === "idx-alpha")).toBe(true);
    expect(rows.every((x) => x.snapshotHash === r.snapshotHash && x.provider === "UPSTOX")).toBe(true);
    expect(taxonomyCounters).toMatchObject({ matched: 2, unmatched: 0, ambiguous: 0, fieldConflict: 0, ineligible: 0 });
    expect(report.taxonomyMatched).toBe(2);
    expect(report.taxonomyIneligible).toBe(0);
    expect((batch.metadata as any).taxonomyEvidenceCounters).toMatchObject({ matched: 2, ineligible: 0 });
  });

  test("instrument_type != INDEX is evidence-only UNMATCHED, never an import gate or invalidRows", () => {
    const baseline = buildUpstoxImport(cloneUpstoxRows(), { now: NOW });
    const rows = cloneUpstoxRows((rs) => { nseIndexRow(rs).instrument_type = "EQ"; });
    const { batch, report, taxonomyCounters } = buildUpstoxImport(rows, { now: NOW, taxonomyResolver: resolver() });
    // Imported as before (instrument present), not counted invalid.
    expect(batch.instruments.some((i) => i.instrumentCategory === "INDEX")).toBe(true);
    expect(report.invalidRows).toBe(baseline.report.invalidRows);
    const ev = batch.taxonomyEvidence!.rows;
    expect(ev.length).toBeGreaterThan(0);
    expect(ev.every((x) => x.outcome === "UNMATCHED" && x.outcomeReason === "INSTRUMENT_TYPE_NOT_INDEX")).toBe(true);
    expect(taxonomyCounters).toMatchObject({ matched: 0, unmatched: ev.length });
  });

  test("FIELD_CONFLICT: per-field MATCHED rows, derived conflict counter", () => {
    const rows = cloneUpstoxRows((rs) => {
      const idx = nseIndexRow(rs);
      idx.trading_symbol = "CONFLICTA";
      idx.name = "CONFLICTB";
      idx.instrument_key = "NSE_INDEX|CONFLICT";
    });
    const { batch, taxonomyCounters } = buildUpstoxImport(rows, { now: NOW, taxonomyResolver: resolver() });
    const ev = batch.taxonomyEvidence!.rows;
    expect(ev).toHaveLength(2);
    expect(ev.every((x) => x.outcome === "MATCHED")).toBe(true);
    expect(new Set(ev.map((x) => x.taxonomyId))).toEqual(new Set(["idx-alpha", "idx-beta"]));
    expect(taxonomyCounters?.fieldConflict).toBe(1);
    expect(taxonomyCounters?.matched).toBe(2);
  });

  test("two-row grouping yields AMBIGUOUS per-field rows", () => {
    const rows = cloneUpstoxRows((rs) => {
      const a = nseIndexRow(rs);
      a.trading_symbol = "SHARED";
      a.name = "UNMATCHEDNAMEA";
      a.instrument_key = "NSE_INDEX|SHARED-A";
      rs.push({
        segment: "NSE_INDEX", name: "SHARED", exchange: "NSE", instrument_type: "INDEX",
        instrument_key: "NSE_INDEX|SHARED-B", exchange_token: "8888", tick_size: 0.05,
        trading_symbol: "OTHERIDX", short_name: "OTHERIDX"
      });
    });
    const { batch, taxonomyCounters } = buildUpstoxImport(rows, { now: NOW, taxonomyResolver: resolver() });
    const ev = batch.taxonomyEvidence!.rows;
    const shared = ev.filter((x) => x.normalizedValue === "SHARED");
    expect(shared.length).toBe(2);
    expect(shared.every((x) => x.outcome === "AMBIGUOUS" && x.candidates?.join(",") === "idx-alpha,idx-beta")).toBe(true);
    expect(taxonomyCounters?.ambiguous).toBe(2);
  });

  test("resolver exceptions are caught, counted and emitted as UNMATCHED, never thrown", () => {
    const inner = resolver();
    const throwing: TaxonomyResolver = {
      snapshotHash: inner.snapshotHash,
      resolveField(input) {
        if (input.normalizedAlias === "NIFTY50") throw new Error("resolver boom");
        return inner.resolveField(input);
      },
      resolveRow(input) { return inner.resolveRow(input); }
    };
    const baseline = buildUpstoxImport(cloneUpstoxRows(), { now: NOW });
    let result!: ReturnType<typeof buildUpstoxImport>;
    expect(() => { result = buildUpstoxImport(cloneUpstoxRows(), { now: NOW, taxonomyResolver: throwing }); }).not.toThrow();
    expect(result.report.invalidRows).toBe(baseline.report.invalidRows);
    const ev = result.batch.taxonomyEvidence!.rows;
    expect(ev.length).toBe(2);
    expect(ev.every((x) => x.outcome === "UNMATCHED" && x.outcomeReason?.startsWith("RESOLVER_ERROR"))).toBe(true);
    expect(result.taxonomyCounters?.resolverErrors).toBeGreaterThanOrEqual(1);
    expect(result.taxonomyCounters?.matched).toBe(0);
  });

  test("no resolver: ineligible envelope, no rows, ineligible counter, report shape unchanged", () => {
    const { batch, report, taxonomyCounters } = buildUpstoxImport(cloneUpstoxRows(), { now: NOW });
    expect(batch.taxonomyEvidence).toEqual({ eligible: false, rows: [] });
    expect(taxonomyCounters).toMatchObject({ matched: 0, unmatched: 0, ineligible: 1 });
    expect(report.taxonomyMatched).toBeUndefined();
    expect((batch.metadata as any).taxonomyEvidenceCounters.ineligible).toBe(1);
  });
});

describe("Stage 4 importer evidence (FYERS)", () => {
  test("symTicker shape parser strips only literal prefix/suffix (hyphenated codes survive)", () => {
    expect(parseFyersIndexSymTicker("NSE:NIFTY50-INDEX")).toBe("NIFTY50");
    expect(parseFyersIndexSymTicker("NSE:BHARATBOND-APR30-INDEX")).toBe("BHARATBOND-APR30");
    expect(parseFyersIndexSymTicker("BADTICKER")).toBeNull();
    expect(parseFyersIndexSymTicker("NSE:NIFTY50")).toBeNull();
    expect(parseFyersIndexSymTicker("BSE:SENSEX-INDEX")).toBeNull();
    expect(parseFyersIndexSymTicker("NSE:-INDEX")).toBeNull();
  });

  test("hyphenated symTicker MATCHES on the full stripped code", () => {
    const files = cloneFyersFiles((f) => {
      const row = fyersNiftyIndexRow(f);
      row.symTicker = "NSE:BHARATBOND-APR30-INDEX";
      row.exSymbol = "BHARATBONDAPR30";
    });
    const { batch, taxonomyCounters } = buildFyersImport(files, { now: NOW, taxonomyResolver: resolver() });
    const ev = batch.taxonomyEvidence!.rows.find((x) => x.sourceField === "symTicker" && x.rawValue === "NSE:BHARATBOND-APR30-INDEX")!;
    expect(ev).toBeDefined();
    expect(ev.normalizedValue).toBe("BHARATBONDAPR30");
    expect(ev.outcome).toBe("MATCHED");
    expect(ev.taxonomyId).toBe("idx-beta");
    expect(ev.providerInstrumentId).toBe(fyersNiftyIndexRow(files).fyToken);
    expect(taxonomyCounters?.matched).toBeGreaterThanOrEqual(1);
  });

  test("symTicker shape failure is evidence-only UNMATCHED, never invalidRows", () => {
    const baseline = buildFyersImport(cloneFyersFiles(), { now: NOW });
    const files = cloneFyersFiles((f) => {
      const row = fyersNiftyIndexRow(f);
      row.symTicker = "BADTICKER";
      row.exSymbol = "SHAPEIDX";
    });
    const { batch, report } = buildFyersImport(files, { now: NOW, taxonomyResolver: resolver() });
    expect(report.invalidRows).toBe(baseline.report.invalidRows);
    expect(batch.instruments.some((i) => i.canonicalSymbol === "SHAPEIDX")).toBe(true);
    const ev = batch.taxonomyEvidence!.rows.find((x) => x.nativeId === "BADTICKER")!;
    expect(ev).toBeDefined();
    expect(ev.outcome).toBe("UNMATCHED");
    expect(ev.outcomeReason).toBe("SYMTICKER_SHAPE_INVALID");
    expect(ev.rawValue).toBe("BADTICKER");
  });

  test("OIL exception: exSymName MATCHES only for the approved tuple", () => {
    const files = cloneFyersFiles((f) => {
      const row = fyersNiftyIndexRow(f);
      row.symTicker = "NSE:OILGAS-INDEX";
      row.exSymbol = "OILGAS";
      row.exSymName = "NIFTY OIL AND GAS-INDEX";
    });
    const { batch } = buildFyersImport(files, { now: NOW, taxonomyResolver: resolver() });
    const ev = batch.taxonomyEvidence!.rows;
    const oil = ev.find((x) => x.sourceField === "exSymName")!;
    expect(oil).toBeDefined();
    expect(oil.outcome).toBe("MATCHED");
    expect(oil.taxonomyId).toBe("idx-oil");
    expect(oil.normalizedValue).toBe("NIFTYOILANDGASINDEX");
    const tick = ev.find((x) => x.sourceField === "symTicker")!;
    expect(tick.outcome).toBe("UNMATCHED");
  });

  test("rogue exSymName never matches and emits no exSymName evidence (only OIL emits)", () => {
    const files = cloneFyersFiles((f) => {
      const row = fyersNiftyIndexRow(f);
      row.symTicker = "NSE:ROGUE-INDEX";
      row.exSymbol = "ROGUE";
      row.exSymName = "ROGUEOIL"; // alias exists in snapshot, must never match
    });
    const { batch } = buildFyersImport(files, { now: NOW, taxonomyResolver: resolver() });
    const ev = batch.taxonomyEvidence!.rows;
    expect(ev.some((x) => x.sourceField === "exSymName")).toBe(false);
    expect(ev.some((x) => x.outcome === "MATCHED")).toBe(false);
    // Resolver-level enforcement as well (Stage 3 contract).
    expect(resolver().resolveField({
      provider: "FYERS", sourceField: "exSymName", exchange: "NSE", segment: "NSE_CM", normalizedAlias: "ROGUEOIL"
    }).outcome).toBe("UNMATCHED");
  });

  test("only exInstType=10 NSE rows emit FYERS evidence (BSE SENSEX and equities do not)", () => {
    const { batch } = buildFyersImport(cloneFyersFiles(), { now: NOW, taxonomyResolver: resolver() });
    const ev = batch.taxonomyEvidence!.rows;
    expect(ev.length).toBeGreaterThan(0);
    expect(ev.every((x) => x.provider === "FYERS" && x.exchange === "NSE" && x.segment === "NSE_CM")).toBe(true);
    expect(ev.some((x) => x.nativeId.includes("SENSEX"))).toBe(false);
    expect(ev.some((x) => x.nativeId.includes("RELIANCE-EQ"))).toBe(false);
  });
});

describe("Stage 4 derivation in the apply transaction (temp DB)", () => {
  test("SET on MATCHED, preserved on ineligible refresh, CLEAR on FIELD_CONFLICT", async () => {
    const { dir, handle, sql, repo, sync } = freshDb();
    try {
      seedTaxonomy(sql);
      const subsBefore = count(sql, "streaming_subscriptions");

      const rows1 = cloneUpstoxRows((rs) => {
        const idx = nseIndexRow(rs);
        idx.trading_symbol = "ALPHAIDX";
        idx.name = "ALPHANAME";
        idx.instrument_key = "NSE_INDEX|ALPHAIDX";
      });
      const first = buildUpstoxImport(rows1, { now: NOW, taxonomyResolver: resolver() });
      const canonicalId = first.batch.instruments.find((i) => i.canonicalSymbol === "ALPHAIDX")!.canonicalId;
      const r1 = await sync.applyCompleteProviderSnapshot(first.batch, first.reconciliation);
      expect(r1.status).toBe("COMPLETED");
      expect(linkOf(sql, canonicalId)).toBe("idx-alpha");
      expect(count(sql, "index_taxonomy_match_evidence")).toBe(2);
      const run1 = await repo.getSyncRun(r1.runId);
      expect(run1?.taxonomyEvidenceEligible).toBe(true);
      expect(run1?.taxonomySnapshotHash).toBe(resolver().snapshotHash);

      // Ineligible refresh (no resolver): link preserved, no new evidence.
      const second = buildUpstoxImport(rows1, { now: NOW2 });
      const r2 = await sync.applyCompleteProviderSnapshot(second.batch, second.reconciliation);
      expect(r2.status).toBe("COMPLETED");
      expect(linkOf(sql, canonicalId)).toBe("idx-alpha");
      expect(count(sql, "index_taxonomy_match_evidence")).toBe(2);
      const run2 = await repo.getSyncRun(r2.runId);
      expect(run2?.taxonomyEvidenceEligible).toBe(false);
      expect(run2?.taxonomySnapshotHash).toBeNull();

      // FIELD_CONFLICT refresh (same canonical, name now identifies beta): CLEAR.
      const rows3 = cloneUpstoxRows((rs) => {
        const idx = nseIndexRow(rs);
        idx.trading_symbol = "ALPHAIDX";
        idx.name = "BETANAME";
        idx.instrument_key = "NSE_INDEX|ALPHAIDX";
      });
      const third = buildUpstoxImport(rows3, { now: NOW3, taxonomyResolver: resolver() });
      const r3 = await sync.applyCompleteProviderSnapshot(third.batch, third.reconciliation);
      expect(r3.status).toBe("COMPLETED");
      expect(linkOf(sql, canonicalId)).toBeNull();
      expect(count(sql, "streaming_subscriptions")).toBe(subsBefore);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("provider disagreement CLEARS; one MATCHED + other UNMATCHED SETs again", async () => {
    const { dir, handle, sql, sync } = freshDb();
    try {
      seedTaxonomy(sql);
      const subsBefore = count(sql, "streaming_subscriptions");

      const upRows = cloneUpstoxRows((rs) => {
        const idx = nseIndexRow(rs);
        idx.trading_symbol = "ALPHAIDX";
        idx.name = "ALPHANAME";
        idx.instrument_key = "NSE_INDEX|ALPHAIDX";
      });
      const up = buildUpstoxImport(upRows, { now: NOW, taxonomyResolver: resolver() });
      const canonicalId = up.batch.instruments.find((i) => i.canonicalSymbol === "ALPHAIDX")!.canonicalId;
      expect((await sync.applyCompleteProviderSnapshot(up.batch, up.reconciliation)).status).toBe("COMPLETED");
      expect(linkOf(sql, canonicalId)).toBe("idx-alpha");

      // FYERS identifies the same canonical (exSymbol ALPHAIDX) as beta via symTicker BETA.
      const fyFiles = cloneFyersFiles((f) => {
        const row = fyersNiftyIndexRow(f);
        row.exSymbol = "ALPHAIDX";
        row.symTicker = "NSE:BETA-INDEX";
      });
      const fy = buildFyersImport(fyFiles, { now: NOW2, taxonomyResolver: resolver() });
      expect((await sync.applyCompleteProviderSnapshot(fy.batch, fy.reconciliation)).status).toBe("COMPLETED");
      expect(linkOf(sql, canonicalId)).toBeNull();

      // FYERS now UNMATCHED for the same canonical; Upstox latest MATCHED alpha wins -> SET.
      const fyFiles2 = cloneFyersFiles((f) => {
        const row = fyersNiftyIndexRow(f);
        row.exSymbol = "ALPHAIDX";
        row.symTicker = "NSE:NOPE-INDEX";
      });
      const fy2 = buildFyersImport(fyFiles2, { now: NOW3, taxonomyResolver: resolver() });
      expect((await sync.applyCompleteProviderSnapshot(fy2.batch, fy2.reconciliation)).status).toBe("COMPLETED");
      expect(linkOf(sql, canonicalId)).toBe("idx-alpha");
      expect(count(sql, "streaming_subscriptions")).toBe(subsBefore);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("FYERS shape failure applies successfully (evidence-only) and stores UNMATCHED", async () => {
    const { dir, handle, sql, sync } = freshDb();
    try {
      seedTaxonomy(sql);
      const files = cloneFyersFiles((f) => {
        const row = fyersNiftyIndexRow(f);
        row.symTicker = "BADTICKER";
        row.exSymbol = "SHAPEIDX";
      });
      const fy = buildFyersImport(files, { now: NOW, taxonomyResolver: resolver() });
      const result = await sync.applyCompleteProviderSnapshot(fy.batch, fy.reconciliation);
      expect(result.status).toBe("COMPLETED");
      const ev = sql.query("SELECT outcome, outcome_reason FROM index_taxonomy_match_evidence WHERE native_id = 'BADTICKER'").all() as any[];
      expect(ev).toHaveLength(1);
      expect(ev[0].outcome).toBe("UNMATCHED");
      expect(ev[0].outcome_reason).toBe("SYMTICKER_SHAPE_INVALID");
      expect(count(sql, "streaming_subscriptions")).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

describe("Stage 4 child snapshot loading (real child process, temp DB)", () => {
  const API_SRC = resolve(import.meta.dir, "../../apps/api/src");
  const REPO_ROOT = resolve(API_SRC, "../..");
  const ADAPTER_URL = pathToFileURL(resolve(API_SRC, "catalog-refresh-child-pipeline.ts")).href;

  function makeChildEntry(dir: string, failLoad: boolean): string {
    const path = join(dir, failLoad ? "child-tax-fail.ts" : "child-tax-ok.ts");
    const source = `
import { installChildPipeline } from ${JSON.stringify(ADAPTER_URL)};
const FIXTURES = ${JSON.stringify({ upstox: upstoxRows })};
const fetchFn = async (url) => {
  if (url.includes("upstox")) return new Response(JSON.stringify(FIXTURES.upstox));
  throw new Error("unexpected url " + url);
};
${failLoad
      ? `installChildPipeline({ fetchFn, taxonomySnapshotLoader: () => { throw new Error("snapshot boom"); } });`
      : `installChildPipeline({ fetchFn });`}
`;
    writeFileSync(path, source, "utf8");
    return path;
  }

  async function runChild(failLoad: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-stage4-child-"));
    const dbPath = join(dir, "test.sqlite");
    const parent = openDatabase({ dbPath, migrate: true });
    seedTaxonomy(parent.sqlite);
    const manager = new CatalogRefreshChildManager({
      dbPath, mode: "pipeline", childEntryPath: makeChildEntry(dir, failLoad), cwd: REPO_ROOT,
      pipelineExitTimeoutMs: 30_000
    });
    const runId = failLoad ? "stage4-child-fail-run" : "stage4-child-ok-run";
    try {
      const result = await manager.requestRefresh({
        runId, provider: "UPSTOX", nowIso: NOW, intentKey: "stage4", generation: 0
      });
      return { dir, dbPath, parent, result, runId };
    } catch (e) {
      await manager.shutdown().catch(() => {});
      closeDatabaseHandle(parent);
      await removeTempDirAsync(dir);
      throw e;
    }
  }

  test("child loads snapshot before download: evidence written, run eligible, link SET", async () => {
    const { dir, parent, result, runId } = await runChild(false);
    try {
      expect(result.ok).toBe(true);
      expect(result.terminal?.type).toBe("result");
      const terminal = result.terminal as Extract<typeof result.terminal, { type: "result" }>;
      expect(terminal.status).toBe("COMPLETED");
      expect(terminal.counts.taxonomyMatched).toBe(2);
      expect(terminal.counts.taxonomyIneligible).toBe(0);

      const repo = new SqliteCatalogRepository(parent.db, parent.sqlite);
      const run = await repo.getSyncRun(runId);
      expect(run?.status).toBe("COMPLETED");
      expect(run?.taxonomyEvidenceEligible).toBe(true);
      expect(run?.taxonomySnapshotHash).toBe(computeTaxonomySnapshotHash(TAXONOMY, ALIASES));

      const ev = parent.sqlite.query(
        "SELECT outcome, taxonomy_id FROM index_taxonomy_match_evidence WHERE run_id = ?"
      ).all(runId) as any[];
      expect(ev).toHaveLength(2);
      expect(ev.every((x) => x.outcome === "MATCHED" && x.taxonomy_id === "idx-alpha")).toBe(true);

      const inst = parent.sqlite.query(
        "SELECT canonical_id, index_taxonomy_id FROM canonical_instruments WHERE canonical_symbol = 'NIFTY 50'"
      ).get() as any;
      expect(inst.index_taxonomy_id).toBe("idx-alpha");
      expect(count(parent.sqlite, "streaming_subscriptions")).toBe(0);
    } finally {
      closeDatabaseHandle(parent);
      await removeTempDirAsync(dir);
    }
  }, 30_000);

  test("snapshot load failure: refresh still succeeds, no evidence, run ineligible, counter reported", async () => {
    const { dir, parent, result, runId } = await runChild(true);
    try {
      expect(result.ok).toBe(true);
      expect(result.terminal?.type).toBe("result");
      const terminal = result.terminal as Extract<typeof result.terminal, { type: "result" }>;
      expect(terminal.status).toBe("COMPLETED");
      expect(terminal.counts.taxonomyIneligible).toBe(1);
      expect(terminal.counts.taxonomyMatched ?? 0).toBe(0);

      const repo = new SqliteCatalogRepository(parent.db, parent.sqlite);
      const run = await repo.getSyncRun(runId);
      expect(run?.status).toBe("COMPLETED");
      expect(run?.taxonomyEvidenceEligible).toBe(false);
      expect(run?.taxonomySnapshotHash).toBeNull();
      expect(count(parent.sqlite, "index_taxonomy_match_evidence")).toBe(0);
      expect((await repo.listInstruments()).length).toBeGreaterThan(0);
      const inst = parent.sqlite.query(
        "SELECT index_taxonomy_id FROM canonical_instruments WHERE canonical_symbol = 'NIFTY 50'"
      ).get() as any;
      expect(inst.index_taxonomy_id).toBeNull();
      expect(count(parent.sqlite, "streaming_subscriptions")).toBe(0);
    } finally {
      closeDatabaseHandle(parent);
      await removeTempDirAsync(dir);
    }
  }, 30_000);
});

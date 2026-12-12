/**
 * Item #6 Option A (measure-first instrumentation only):
 * retirement-evidence build timing/counts on the Upstox import result,
 * and their surfacing in the refresh pipeline outcome/event counts.
 * No behavior change: evidence structures and importer outputs are
 * asserted unchanged against the existing fixture expectations.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { openDatabase, SqliteCatalogRepository } from "../../packages/database/src/index";
import {
  CatalogMasterRefresh,
  CatalogSyncService,
  buildFyersImport,
  buildUpstoxImport,
  type CatalogRefreshEvent
} from "../../packages/market-core/src/index";
import { runProviderRefreshPipeline } from "../../packages/market-core/src/sync/refresh";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";
import { fyersFiles, upstoxRows } from "../fixtures/provider-masters";

const NOW = "2026-11-24T10:00:00.000Z";
const OPTS = { now: NOW, sourceVersion: "item6-fixture-v1", sourceObservedAt: NOW };

// Fixture-derived expectations for `upstoxRows` (11 rows):
// cash candidates: NSE_EQ RELIANCE, NSE_INDEX Nifty, BSE_EQ TCS, BSE_INDEX SENSEX = 4
// raw derivative candidates: REL-CE-1, NIFTY-PE-1, TCS-CE-1 (BSE stock, raw-only),
//   SENSEX-PE-1, REL-FUT-1 (future) = 5. NSE_CD / MCX_FO rows are not FO candidates.
// allUnderlyingIdByInstrumentKey: all 4 cash keys resolve = 4
// contract / raw-contract identity keys: 5 distinct raw contracts = 5
// pinned rows: 5 distinct raw instrument keys = 5
const EXPECTED = {
  cashCandidateCount: 4,
  rawDerivativeCandidateCount: 5,
  underlyingIdCount: 4,
  masterContractIdentityKeyCount: 5,
  masterRawContractIdentityKeyCount: 5,
  pinnedMasterRowCount: 5
} as const;

const tempDirs: string[] = [];
const handles: Array<{ close: () => void } | null> = [];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "markethub-item6-"));
  tempDirs.push(dir);
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
  handles.push(handle);
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  const sync = new CatalogSyncService(repo);
  return { repo, sync };
}

afterEach(() => {
  for (const h of handles.splice(0)) closeDatabaseHandle(h as never);
  for (const d of tempDirs.splice(0)) removeTempDir(d);
});

function expectSaneBuildMs(buildMs: number): void {
  expect(Number.isFinite(buildMs)).toBe(true);
  expect(buildMs).toBeGreaterThanOrEqual(0);
  expect(Number.isInteger(buildMs)).toBe(true);
}

describe("item #6 retirement-evidence build metrics (importer)", () => {
  test("present and sane on the pinned-small fixture; counts match fixture and evidence sizes", () => {
    const result = buildUpstoxImport(upstoxRows, OPTS);
    const metrics = result.retirementEvidenceBuild;
    expect(metrics).toBeDefined();
    expectSaneBuildMs(metrics!.buildMs);
    expect(metrics!.cashCandidateCount).toBe(EXPECTED.cashCandidateCount);
    expect(metrics!.rawDerivativeCandidateCount).toBe(EXPECTED.rawDerivativeCandidateCount);
    expect(metrics!.underlyingIdCount).toBe(EXPECTED.underlyingIdCount);
    expect(metrics!.masterContractIdentityKeyCount).toBe(EXPECTED.masterContractIdentityKeyCount);
    expect(metrics!.masterRawContractIdentityKeyCount).toBe(EXPECTED.masterRawContractIdentityKeyCount);
    expect(metrics!.pinnedMasterRowCount).toBe(EXPECTED.pinnedMasterRowCount);
    // Counts-only cross-check against the (unchanged) evidence structures.
    expect(metrics!.masterContractIdentityKeyCount).toBe(result.masterContractIdentityKeys!.size);
    expect(metrics!.masterRawContractIdentityKeyCount).toBe(result.masterRawContractIdentityKeys!.size);
    expect(metrics!.pinnedMasterRowCount).toBe(result.pinnedMasterRowsByNativeIdentifier!.size);
    // Importer outputs unchanged (existing fixture totals).
    expect(result.report.rowsSeen).toBe(11);
    expect(result.batch.instruments.length).toBe(7);
    expect(result.batch.mappings.length).toBe(7);
  });

  test("empty master yields zero counts and a sane buildMs", () => {
    const result = buildUpstoxImport([], OPTS);
    expect(result.retirementEvidenceBuild).toBeDefined();
    expectSaneBuildMs(result.retirementEvidenceBuild!.buildMs);
    expect(result.retirementEvidenceBuild).toMatchObject({
      cashCandidateCount: 0,
      rawDerivativeCandidateCount: 0,
      underlyingIdCount: 0,
      masterContractIdentityKeyCount: 0,
      masterRawContractIdentityKeyCount: 0,
      pinnedMasterRowCount: 0
    });
    expect(result.masterContractIdentityKeys!.size).toBe(0);
    expect(result.pinnedMasterRowsByNativeIdentifier!.size).toBe(0);
  });

  test("duplicate raw instrument key counts as a raw candidate but pins once", () => {
    const rows = [...upstoxRows, { ...upstoxRows[2]!, strike_price: 3100 }];
    const result = buildUpstoxImport(rows, OPTS);
    const metrics = result.retirementEvidenceBuild!;
    expect(metrics.rawDerivativeCandidateCount).toBe(EXPECTED.rawDerivativeCandidateCount + 1);
    expect(metrics.pinnedMasterRowCount).toBe(EXPECTED.pinnedMasterRowCount);
    expect(metrics.pinnedMasterRowCount).toBe(result.pinnedMasterRowsByNativeIdentifier!.size);
  });

  test("FYERS import carries no retirement-evidence metrics (Upstox-only evidence)", () => {
    const result = buildFyersImport(fyersFiles, OPTS);
    expect(result.retirementEvidenceBuild).toBeUndefined();
  });
});

describe("item #6 retirement-evidence build metrics (refresh pipeline)", () => {
  test("pipeline outcome counts carry the evidence fields (child IPC / event payload)", async () => {
    const { sync } = setup();
    const gz = gzipSync(Buffer.from(JSON.stringify(upstoxRows), "utf8"));
    const outcome = await runProviderRefreshPipeline({
      provider: "UPSTOX",
      nowIso: NOW,
      fetchFn: async () => new Response(gz, {
        headers: { "content-type": "application/gzip", "last-modified": "Mon, 24 Nov 2026 00:00:00 GMT" }
      }),
      sync
    });
    expect(outcome.status).toBe("COMPLETED");
    expect(outcome.committed).toBe(true);
    expectSaneBuildMs(outcome.counts.retirementEvidenceBuildMs!);
    expect(outcome.counts.retirementEvidenceCashCandidateCount).toBe(EXPECTED.cashCandidateCount);
    expect(outcome.counts.retirementEvidenceRawDerivativeCandidateCount).toBe(EXPECTED.rawDerivativeCandidateCount);
    expect(outcome.counts.retirementEvidenceUnderlyingIdCount).toBe(EXPECTED.underlyingIdCount);
    expect(outcome.counts.retirementEvidenceMasterContractIdentityKeyCount).toBe(EXPECTED.masterContractIdentityKeyCount);
    expect(outcome.counts.retirementEvidenceMasterRawContractIdentityKeyCount).toBe(EXPECTED.masterRawContractIdentityKeyCount);
    expect(outcome.counts.retirementEvidencePinnedMasterRowCount).toBe(EXPECTED.pinnedMasterRowCount);
  });

  test("CatalogMasterRefresh REFRESHED event counts carry the evidence fields", async () => {
    const { repo, sync } = setup();
    const gz = gzipSync(Buffer.from(JSON.stringify(upstoxRows), "utf8"));
    const events: CatalogRefreshEvent[] = [];
    const refresh = new CatalogMasterRefresh({
      catalog: repo,
      sync,
      now: () => new Date(NOW),
      fetch: async () => new Response(gz, {
        headers: { "content-type": "application/gzip", "last-modified": "Mon, 24 Nov 2026 00:00:00 GMT" }
      }),
      onEvent: (e) => events.push(e)
    });
    await (refresh as unknown as { refreshProvider: (p: string) => Promise<void> }).refreshProvider("UPSTOX");
    const refreshed = events.find((e) => e.provider === "UPSTOX" && e.outcome === "REFRESHED");
    expect(refreshed).toBeDefined();
    expectSaneBuildMs(refreshed!.counts!.retirementEvidenceBuildMs!);
    expect(refreshed!.counts!.retirementEvidenceCashCandidateCount).toBe(EXPECTED.cashCandidateCount);
    expect(refreshed!.counts!.retirementEvidenceRawDerivativeCandidateCount).toBe(EXPECTED.rawDerivativeCandidateCount);
    expect(refreshed!.counts!.retirementEvidenceUnderlyingIdCount).toBe(EXPECTED.underlyingIdCount);
    expect(refreshed!.counts!.retirementEvidenceMasterContractIdentityKeyCount).toBe(EXPECTED.masterContractIdentityKeyCount);
    expect(refreshed!.counts!.retirementEvidenceMasterRawContractIdentityKeyCount).toBe(EXPECTED.masterRawContractIdentityKeyCount);
    expect(refreshed!.counts!.retirementEvidencePinnedMasterRowCount).toBe(EXPECTED.pinnedMasterRowCount);
  });
});

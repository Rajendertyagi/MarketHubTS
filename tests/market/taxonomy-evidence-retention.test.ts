/**
 * Taxonomy evidence retention CLI core (RETENTION_PLAN_2026-12-12 Option A).
 *
 * Temp databases only - never the live DB. Covers: dry-run reporting with
 * zero writes, apply deleting exactly non-K non-referenced finished eligible
 * runs' evidence, K=2 boundary per (provider, source, scope) tuple,
 * referenced-run guard, ineligible/FAILED runs never consuming K slots,
 * per-batch referenced re-check (hook-simulated mid-apply reference),
 * concurrency refusal (recent unfinished run + injected API probe + real
 * TCP probe), batching >1000 rows, interrupted-apply consistency,
 * idempotency + audit marker, reconciliation tripwire, and byte-identical
 * preservation of catalog_sync_runs rows / conflicts_json.
 */
import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TAXONOMY_EVIDENCE_RETENTION_META_KEY,
  TaxonomyEvidenceRetentionError,
  findUnfinishedRecentRuns,
  getReferencedTaxonomyRunIds,
  openDatabase,
  probeTcpListening,
  pruneTaxonomyEvidence,
  assessReconciliationStop,
  resolveApiProbeTarget,
  selectTaxonomyEvidenceRetentionCandidates
} from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const NOW_ISO = NOW.toISOString();
const HASH = "a".repeat(64);
const noApi = async () => false;

type Sql = ReturnType<typeof openDatabase>["sqlite"];

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "taxonomy-retention-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
  return { dir, handle, sql: handle.sqlite };
}

function seedTaxonomy(sql: Sql): void {
  sql.query(
    "INSERT INTO index_taxonomy (taxonomy_id, official_name, official_aliases_json, family, asset_scope, source_url, verified_at) VALUES ('idx-alpha', 'ALPHA INDEX', NULL, 'BROAD_MARKET', 'EQUITY', 'https://example.test/taxonomy', '2026-12-09')"
  ).run();
}

function insertCanonical(
  sql: Sql,
  canonicalId: string,
  opts: { taxonomyId?: string | null; updatedByRunId?: string | null } = {}
): void {
  sql.query(
    `INSERT INTO canonical_instruments
     (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category,
      canonical_symbol, display_name, index_taxonomy_id, index_taxonomy_updated_by_run_id,
      trading_status, lifecycle_status, created_at, updated_at)
     VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', ?, ?, ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`
  ).run(
    canonicalId,
    `v1|NSE|INDEX|INDEX|CODE:${canonicalId.toUpperCase()}`,
    canonicalId.toUpperCase(),
    canonicalId,
    opts.taxonomyId ?? null,
    opts.updatedByRunId ?? null,
    "2026-12-01T00:00:00.000Z",
    "2026-12-01T00:00:00.000Z"
  );
}

function insertRun(
  sql: Sql,
  run: {
    runId: string;
    provider?: string | null;
    source?: string;
    scopeJson?: string;
    completeness?: string;
    status?: string;
    startedAt?: string;
    finishedAt?: string | null;
    eligible?: number;
    conflictsJson?: string;
  }
): void {
  const eligible = run.eligible ?? 0;
  sql.query(
    `INSERT INTO catalog_sync_runs
     (run_id, source, provider, scope_json, completeness, status, started_at, finished_at,
      counts_json, conflicts_json, taxonomy_evidence_eligible, taxonomy_snapshot_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`
  ).run(
    run.runId,
    run.source ?? "UPSTOX_BOD_MASTER",
    run.provider ?? "UPSTOX",
    run.scopeJson ?? "{}",
    run.completeness ?? "COMPLETE",
    run.status ?? "COMPLETED",
    run.startedAt ?? "2026-12-01T00:00:00.000Z",
    run.finishedAt === undefined ? "2026-12-01T01:00:00.000Z" : run.finishedAt,
    run.conflictsJson ?? `[{"run":"${run.runId}"}]`,
    eligible,
    eligible === 1 ? HASH : null
  );
}

function insertEvidence(
  sql: Sql,
  runId: string,
  canonicalId: string,
  provider: "UPSTOX" | "FYERS",
  nativeId: string,
  outcome: "MATCHED" | "UNMATCHED" = "UNMATCHED",
  taxonomyId: string | null = null
): void {
  const scope =
    provider === "UPSTOX"
      ? { sourceField: "trading_symbol", exchange: "NSE", segment: "NSE_INDEX" }
      : { sourceField: "symTicker", exchange: "NSE", segment: "NSE_CM" };
  sql.query(
    `INSERT INTO index_taxonomy_match_evidence
     (run_id, canonical_id, provider, native_id, provider_instrument_id, source_field,
      raw_value, normalized_value, exchange, segment, outcome, outcome_reason, taxonomy_id,
      candidates_json, provider_source_version, snapshot_hash, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?)`
  ).run(
    runId,
    canonicalId,
    provider,
    nativeId,
    nativeId,
    scope.sourceField,
    nativeId.toUpperCase(),
    nativeId.toUpperCase(),
    scope.exchange,
    scope.segment,
    outcome,
    taxonomyId,
    HASH,
    "2026-12-01T01:00:00.000Z"
  );
}

function evidenceCount(sql: Sql, runId?: string): number {
  if (runId === undefined) {
    return (sql.query("SELECT COUNT(*) AS n FROM index_taxonomy_match_evidence").get() as { n: number }).n;
  }
  return (
    sql.query("SELECT COUNT(*) AS n FROM index_taxonomy_match_evidence WHERE run_id = ?").get(runId) as { n: number }
  ).n;
}

function conflictsByRun(sql: Sql): Record<string, string> {
  const rows = sql.query("SELECT run_id, conflicts_json FROM catalog_sync_runs ORDER BY run_id").all() as Array<{
    run_id: string;
    conflicts_json: string;
  }>;
  return Object.fromEntries(rows.map((r) => [r.run_id, r.conflicts_json]));
}

function metaValue(sql: Sql, key: string): string | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? null;
}

function metaCount(sql: Sql): number {
  return (sql.query("SELECT COUNT(*) AS n FROM app_meta").get() as { n: number }).n;
}

/**
 * Main fixture: UPSTOX tuple with 4 eligible runs (K=2 keeps up-4/up-3;
 * up-1 referenced by cat-ref with matching MATCHED evidence; up-2 the only
 * UPSTOX candidate), FYERS tuple with 3 eligible runs (fy-1 candidate), plus
 * a FAILED and an ineligible COMPLETED run newer than all eligible runs
 * (must not consume K slots). Evidence total 13.
 */
function seedMainFixture(sql: Sql): void {
  seedTaxonomy(sql);
  insertCanonical(sql, "cat-1");
  insertCanonical(sql, "cat-ref", { taxonomyId: "idx-alpha", updatedByRunId: "up-1" });

  insertRun(sql, { runId: "up-1", finishedAt: "2026-12-01T01:00:00.000Z", eligible: 1 });
  insertRun(sql, { runId: "up-2", finishedAt: "2026-12-02T01:00:00.000Z", eligible: 1 });
  insertRun(sql, { runId: "up-3", finishedAt: "2026-12-03T01:00:00.000Z", eligible: 1 });
  insertRun(sql, { runId: "up-4", finishedAt: "2026-12-04T01:00:00.000Z", eligible: 1 });
  insertRun(sql, { runId: "up-failed", status: "FAILED", finishedAt: "2026-12-05T01:00:00.000Z", eligible: 0 });
  insertRun(sql, { runId: "up-ineligible", finishedAt: "2026-12-06T01:00:00.000Z", eligible: 0 });
  insertRun(sql, { runId: "fy-1", provider: "FYERS", source: "FYERS_MASTER", finishedAt: "2026-12-01T02:00:00.000Z", eligible: 1 });
  insertRun(sql, { runId: "fy-2", provider: "FYERS", source: "FYERS_MASTER", finishedAt: "2026-12-02T02:00:00.000Z", eligible: 1 });
  insertRun(sql, { runId: "fy-3", provider: "FYERS", source: "FYERS_MASTER", finishedAt: "2026-12-03T02:00:00.000Z", eligible: 1 });

  insertEvidence(sql, "up-1", "cat-ref", "UPSTOX", "up1-matched", "MATCHED", "idx-alpha");
  insertEvidence(sql, "up-1", "cat-1", "UPSTOX", "up1-unmatched");
  insertEvidence(sql, "up-2", "cat-1", "UPSTOX", "up2-a");
  insertEvidence(sql, "up-2", "cat-1", "UPSTOX", "up2-b");
  insertEvidence(sql, "up-2", "cat-1", "UPSTOX", "up2-c");
  insertEvidence(sql, "up-3", "cat-1", "UPSTOX", "up3-a");
  insertEvidence(sql, "up-3", "cat-1", "UPSTOX", "up3-b");
  insertEvidence(sql, "up-4", "cat-1", "UPSTOX", "up4-a");
  insertEvidence(sql, "up-4", "cat-1", "UPSTOX", "up4-b");
  insertEvidence(sql, "fy-1", "cat-1", "FYERS", "fy1-a");
  insertEvidence(sql, "fy-1", "cat-1", "FYERS", "fy1-b");
  insertEvidence(sql, "fy-2", "cat-1", "FYERS", "fy2-a");
  insertEvidence(sql, "fy-3", "cat-1", "FYERS", "fy3-a");
}

/** Single-tuple fixture: up-1..up-4 eligible, nothing referenced. */
function seedSingleTupleFixture(sql: Sql, evidencePerRun: Record<string, number>): void {
  seedTaxonomy(sql);
  insertCanonical(sql, "cat-1");
  const days: Record<string, string> = {
    "up-1": "2026-12-01T01:00:00.000Z",
    "up-2": "2026-12-02T01:00:00.000Z",
    "up-3": "2026-12-03T01:00:00.000Z",
    "up-4": "2026-12-04T01:00:00.000Z"
  };
  for (const [runId, finishedAt] of Object.entries(days)) {
    insertRun(sql, { runId, finishedAt, eligible: 1 });
    const n = evidencePerRun[runId] ?? 0;
    for (let i = 0; i < n; i++) insertEvidence(sql, runId, "cat-1", "UPSTOX", `${runId}-${i}`);
  }
}

describe("taxonomy evidence retention selection", () => {
  test("K=2 boundary per tuple; referenced/ineligible/FAILED excluded correctly", () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      const selection = selectTaxonomyEvidenceRetentionCandidates(sql);
      expect(selection.latestEligibleKept).toBe(4); // up-4, up-3, fy-3, fy-2
      expect(selection.referencedRunsKept).toBe(1); // up-1
      const byRun = new Map(selection.candidates.map((c) => [c.runId, c]));
      expect([...byRun.keys()].sort()).toEqual(["fy-1", "up-2"]);
      expect(byRun.get("up-2")).toMatchObject({
        provider: "UPSTOX",
        source: "UPSTOX_BOD_MASTER",
        scopeJson: "{}",
        finishedAt: "2026-12-02T01:00:00.000Z",
        evidenceRows: 3,
        referencedCanonicalCount: 0
      });
      expect(byRun.get("fy-1")).toMatchObject({ provider: "FYERS", evidenceRows: 2, referencedCanonicalCount: 0 });
      // Referenced-run helper sees exactly the provenance reference.
      expect([...getReferencedTaxonomyRunIds(sql)]).toEqual(["up-1"]);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

describe("taxonomy evidence retention dry-run / apply", () => {
  test("dry-run reports candidates and writes nothing (no marker, no deletes)", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      const before = conflictsByRun(sql);
      const metaBefore = metaCount(sql);
      const result = await pruneTaxonomyEvidence(handle, { now: NOW, probeApiListening: noApi });
      expect(result.pass).toBe("pruneTaxonomyEvidence");
      expect(result.dryRun).toBe(true);
      expect(result.keepPerTuple).toBe(2);
      expect(result.ruleVersion).toBe(1);
      expect(result.candidateRunCount).toBe(2);
      expect(result.totalEvidenceRows).toBe(5);
      expect(result.rowsDeleted).toBe(0);
      expect(result.runsPruned).toEqual([]);
      expect(result.batches).toBe(0);
      expect(result.latestEligibleKept).toBe(4);
      expect(result.referencedRunsKept).toBe(1);
      expect(result.reconciliationStop).toBe(false);
      expect(result.reconciliationBefore).toEqual({ totalLinks: 1, attributable: 1, issueCount: 0, issuesByType: {} });
      expect(result.backupPrerequisite).toBeUndefined();
      // Nothing written.
      expect(evidenceCount(sql)).toBe(13);
      expect(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)).toBeNull();
      expect(metaCount(sql)).toBe(metaBefore);
      expect(conflictsByRun(sql)).toEqual(before);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("apply deletes exactly non-K non-referenced evidence; runs/conflicts byte-identical; marker + reconciliation clean", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      const before = conflictsByRun(sql);
      const runCountBefore = (sql.query("SELECT COUNT(*) AS n FROM catalog_sync_runs").get() as { n: number }).n;
      const result = await pruneTaxonomyEvidence(handle, { apply: true, now: NOW, probeApiListening: noApi });
      expect(result.dryRun).toBe(false);
      expect(result.rowsDeleted).toBe(5);
      expect([...result.runsPruned].sort()).toEqual(["fy-1", "up-2"]);
      expect(result.skippedReferencedDuringApply).toEqual([]);
      expect(result.backupPrerequisite).toContain("backup");
      expect(result.reconciliationStop).toBe(false);
      expect(result.reconciliationBefore.issueCount).toBe(0);
      expect(result.reconciliationAfter.issueCount).toBe(0);

      // K-latest and referenced evidence intact; candidates gone.
      expect(evidenceCount(sql, "up-1")).toBe(2);
      expect(evidenceCount(sql, "up-2")).toBe(0);
      expect(evidenceCount(sql, "up-3")).toBe(2);
      expect(evidenceCount(sql, "up-4")).toBe(2);
      expect(evidenceCount(sql, "fy-1")).toBe(0);
      expect(evidenceCount(sql, "fy-2")).toBe(1);
      expect(evidenceCount(sql, "fy-3")).toBe(1);
      expect(evidenceCount(sql)).toBe(8);

      // Run rows and conflicts_json untouched byte-for-byte.
      expect((sql.query("SELECT COUNT(*) AS n FROM catalog_sync_runs").get() as { n: number }).n).toBe(runCountBefore);
      expect(conflictsByRun(sql)).toEqual(before);

      // FK integrity clean.
      expect(sql.query("PRAGMA foreign_key_check").all()).toEqual([]);

      // Audit marker shape (plan §5.3).
      const marker = JSON.parse(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)!);
      expect(marker.at).toBe(NOW_ISO);
      expect(marker.ruleVersion).toBe(1);
      expect(marker.keepPerTuple).toBe(2);
      expect([...marker.runsPruned].sort()).toEqual(["fy-1", "up-2"]);
      expect(marker.rowsDeleted).toBe(5);
      expect(marker.dryRun).toBe(false);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("idempotency: second apply deletes 0 and updates the marker", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      await pruneTaxonomyEvidence(handle, { apply: true, now: NOW, probeApiListening: noApi });
      const later = new Date("2026-12-11T10:00:00.000Z");
      const second = await pruneTaxonomyEvidence(handle, { apply: true, now: later, probeApiListening: noApi });
      expect(second.candidateRunCount).toBe(0);
      expect(second.rowsDeleted).toBe(0);
      expect(second.runsPruned).toEqual([]);
      expect(evidenceCount(sql)).toBe(8);
      const marker = JSON.parse(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)!);
      expect(marker.at).toBe(later.toISOString());
      expect(marker.rowsDeleted).toBe(0);
      expect(marker.runsPruned).toEqual([]);
      // Still exactly one marker row (upsert, not duplicated).
      expect(
        (sql.query("SELECT COUNT(*) AS n FROM app_meta WHERE key = ?").get(TAXONOMY_EVIDENCE_RETENTION_META_KEY) as { n: number }).n
      ).toBe(1);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

describe("taxonomy evidence retention per-batch referenced re-check", () => {
  test("run referenced between selection and its first batch is skipped entirely", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedSingleTupleFixture(sql, { "up-1": 2, "up-2": 3, "up-3": 1, "up-4": 1 });
      const result = await pruneTaxonomyEvidence(handle, {
        apply: true,
        now: NOW,
        probeApiListening: noApi,
        onBeforeBatch: (info) => {
          if (info.runId === "up-1" && info.runBatchIndex === 0) {
            sql.query("UPDATE canonical_instruments SET index_taxonomy_updated_by_run_id = 'up-1' WHERE canonical_id = 'cat-1'").run();
          }
        }
      });
      expect(result.rowsDeleted).toBe(3); // up-2 only
      expect(result.runsPruned).toEqual(["up-2"]);
      expect(result.skippedReferencedDuringApply).toEqual(["up-1"]);
      expect(evidenceCount(sql, "up-2")).toBe(0);
      expect(evidenceCount(sql, "up-1")).toBe(2);
      expect(result.reconciliationStop).toBe(false);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("run referenced mid-run: earlier batches committed, later batches skipped", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedSingleTupleFixture(sql, { "up-1": 2, "up-2": 3, "up-3": 1, "up-4": 1 });
      const result = await pruneTaxonomyEvidence(handle, {
        apply: true,
        now: NOW,
        probeApiListening: noApi,
        batchLimit: 1,
        onBeforeBatch: (info) => {
          if (info.runId === "up-2" && info.runBatchIndex === 1) {
            sql.query("UPDATE canonical_instruments SET index_taxonomy_updated_by_run_id = 'up-2' WHERE canonical_id = 'cat-1'").run();
          }
        }
      });
      // up-2: first batch (1 row) committed before the reference appeared.
      expect(evidenceCount(sql, "up-2")).toBe(2);
      expect(result.skippedReferencedDuringApply).toContain("up-2");
      expect(result.runsPruned).toContain("up-2"); // partially pruned
      // up-1 pruned normally afterwards.
      expect(evidenceCount(sql, "up-1")).toBe(0);
      expect(result.rowsDeleted).toBe(3);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("interrupted apply: committed batches stay, remainder prunable on re-run, no marker", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedTaxonomy(sql);
      insertCanonical(sql, "cat-1");
      insertRun(sql, { runId: "up-1", finishedAt: "2026-12-01T01:00:00.000Z", eligible: 1 });
      insertRun(sql, { runId: "up-2", finishedAt: "2026-12-02T01:00:00.000Z", eligible: 1 });
      insertRun(sql, { runId: "up-3", finishedAt: "2026-12-03T01:00:00.000Z", eligible: 1 });
      for (let i = 0; i < 5; i++) insertEvidence(sql, "up-1", "cat-1", "UPSTOX", `up1-${i}`);

      await expect(
        pruneTaxonomyEvidence(handle, {
          apply: true,
          now: NOW,
          probeApiListening: noApi,
          batchLimit: 2,
          onBeforeBatch: (info) => {
            if (info.runBatchIndex === 1) throw new Error("simulated interruption");
          }
        })
      ).rejects.toThrow(/simulated interruption/);
      expect(evidenceCount(sql, "up-1")).toBe(3); // first batch of 2 committed
      expect(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)).toBeNull();

      const rerun = await pruneTaxonomyEvidence(handle, { apply: true, now: NOW, probeApiListening: noApi, batchLimit: 2 });
      expect(rerun.rowsDeleted).toBe(3);
      expect(evidenceCount(sql, "up-1")).toBe(0);
      expect(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)).not.toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("batching: >1000 rows pruned in bounded batches", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedTaxonomy(sql);
      insertCanonical(sql, "cat-1");
      insertRun(sql, { runId: "up-1", finishedAt: "2026-12-01T01:00:00.000Z", eligible: 1 });
      insertRun(sql, { runId: "up-2", finishedAt: "2026-12-02T01:00:00.000Z", eligible: 1 });
      insertRun(sql, { runId: "up-3", finishedAt: "2026-12-03T01:00:00.000Z", eligible: 1 });
      const insert = sql.query(
        `INSERT INTO index_taxonomy_match_evidence
         (run_id, canonical_id, provider, native_id, provider_instrument_id, source_field,
          raw_value, normalized_value, exchange, segment, outcome, outcome_reason, taxonomy_id,
          candidates_json, provider_source_version, snapshot_hash, observed_at)
         VALUES ('up-1', 'cat-1', 'UPSTOX', ?, ?, 'trading_symbol', 'X', 'X', 'NSE', 'NSE_INDEX', 'UNMATCHED', NULL, NULL, NULL, NULL, ?, '2026-12-01T01:00:00.000Z')`
      );
      sql.exec("BEGIN IMMEDIATE");
      try {
        for (let i = 0; i < 2500; i++) insert.run(`bulk-${i}`, `bulk-${i}`, HASH);
        sql.exec("COMMIT");
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
      const result = await pruneTaxonomyEvidence(handle, { apply: true, now: NOW, probeApiListening: noApi });
      expect(result.rowsDeleted).toBe(2500);
      expect(result.batches).toBe(3); // 1000 + 1000 + 500 at the default limit
      expect(evidenceCount(sql, "up-1")).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

describe("taxonomy evidence retention concurrency refusal", () => {
  test("recent unfinished run refuses both modes; old unfinished run does not", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      insertRun(sql, {
        runId: "run-old-unfinished",
        status: "RUNNING",
        startedAt: "2026-12-10T05:00:00.000Z", // 5h before NOW: outside the 2h window
        finishedAt: null,
        eligible: 0
      });
      expect(findUnfinishedRecentRuns(sql, NOW)).toEqual([]);
      const dry = await pruneTaxonomyEvidence(handle, { now: NOW, probeApiListening: noApi });
      expect(dry.candidateRunCount).toBe(2);

      insertRun(sql, {
        runId: "run-recent-unfinished",
        status: "RUNNING",
        startedAt: "2026-12-10T09:00:00.000Z", // 1h before NOW: inside the window
        finishedAt: null,
        eligible: 0
      });
      expect(findUnfinishedRecentRuns(sql, NOW)).toEqual([
        { runId: "run-recent-unfinished", startedAt: "2026-12-10T09:00:00.000Z" }
      ]);
      for (const apply of [false, true]) {
        let caught: unknown;
        try {
          await pruneTaxonomyEvidence(handle, { apply, now: NOW, probeApiListening: noApi });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(TaxonomyEvidenceRetentionError);
        expect((caught as TaxonomyEvidenceRetentionError).code).toBe("CONCURRENCY_REFUSAL");
        expect((caught as TaxonomyEvidenceRetentionError).details?.unfinishedRecentRuns).toEqual([
          { runId: "run-recent-unfinished", startedAt: "2026-12-10T09:00:00.000Z" }
        ]);
        expect((caught as TaxonomyEvidenceRetentionError).details?.apiListening).toBe(false);
      }
      // Refusal wrote nothing.
      expect(evidenceCount(sql)).toBe(13);
      expect(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("listening API (injected probe) refuses both modes", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      for (const apply of [false, true]) {
        let caught: unknown;
        try {
          await pruneTaxonomyEvidence(handle, { apply, now: NOW, probeApiListening: async () => true });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(TaxonomyEvidenceRetentionError);
        expect((caught as TaxonomyEvidenceRetentionError).code).toBe("CONCURRENCY_REFUSAL");
        expect((caught as TaxonomyEvidenceRetentionError).details?.apiListening).toBe(true);
        expect((caught as TaxonomyEvidenceRetentionError).message).toContain("127.0.0.1:7070");
      }
      expect(evidenceCount(sql)).toBe(13);
      expect(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("probeTcpListening detects a real listening socket and a closed port", async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    try {
      expect(await probeTcpListening("127.0.0.1", address.port, 1000)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(await probeTcpListening("127.0.0.1", address.port, 300)).toBe(false);
  });

  test("resolveApiProbeTarget: configured host/port preserved; wildcards normalize to loopback", () => {
    expect(resolveApiProbeTarget("127.0.0.1", 7070)).toEqual({ host: "127.0.0.1", port: 7070 });
    expect(resolveApiProbeTarget("127.0.0.1", 18080)).toEqual({ host: "127.0.0.1", port: 18080 });
    expect(resolveApiProbeTarget("192.168.1.10", 7070)).toEqual({ host: "192.168.1.10", port: 7070 });
    expect(resolveApiProbeTarget("0.0.0.0", 7070)).toEqual({ host: "127.0.0.1", port: 7070 });
    expect(resolveApiProbeTarget("::", 7070)).toEqual({ host: "127.0.0.1", port: 7070 });
    expect(resolveApiProbeTarget("0:0:0:0:0:0:0:0", 7070)).toEqual({ host: "127.0.0.1", port: 7070 });
    expect(resolveApiProbeTarget("", 7070)).toEqual({ host: "127.0.0.1", port: 7070 });
  });

  test("assessReconciliationStop: stops on ANY issue-type increase, including equal-total shifts", () => {
    const summary = (issuesByType: Record<string, number>) => ({
      totalLinks: 0, attributable: 0, issueCount: Object.values(issuesByType).reduce((a, b) => a + b, 0), issuesByType
    });
    // No issues -> no stop.
    expect(assessReconciliationStop(summary({}), summary({})).stop).toBe(false);
    // Same type increased.
    const same = assessReconciliationStop(summary({ a: 1 }), summary({ a: 2 }));
    expect(same.stop).toBe(true);
    expect(same.increasedTypes).toEqual(["a"]);
    // Total unchanged but a NEW type appeared while another disappeared:
    // the old total-only check missed this; it must stop.
    const shift = assessReconciliationStop(summary({ a: 1 }), summary({ b: 1 }));
    expect(shift.stop).toBe(true);
    expect(shift.increasedTypes).toEqual(["b"]);
    // Type decreased (cleanup) -> no stop.
    expect(assessReconciliationStop(summary({ a: 2 }), summary({ a: 1 })).stop).toBe(false);
  });

  test("custom probe port: a listening API on a non-default port refuses the run (real TCP probe)", async () => {
    const { dir, handle, sql } = freshDb();
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    try {
      seedMainFixture(sql);
      let caught: unknown = null;
      try {
        await pruneTaxonomyEvidence(handle, {
          now: NOW,
          apiProbeHost: "127.0.0.1",
          apiProbePort: address.port,
          apiProbeTimeoutMs: 1000
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TaxonomyEvidenceRetentionError);
      expect((caught as TaxonomyEvidenceRetentionError).code).toBe("CONCURRENCY_REFUSAL");
      expect((caught as TaxonomyEvidenceRetentionError).message).toContain(`127.0.0.1:${address.port}`);
      expect(evidenceCount(sql)).toBe(13);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

describe("taxonomy evidence retention reconciliation tripwire", () => {
  test("marker-write failure after committed deletions reports counts instead of throwing", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      sql.exec(
        `CREATE TRIGGER block_retention_marker BEFORE INSERT ON app_meta
         WHEN NEW.key = 'taxonomy_evidence_retention_last_run'
         BEGIN SELECT RAISE(ABORT, 'test: marker write blocked'); END;`
      );
      const result = await pruneTaxonomyEvidence(handle, { apply: true, now: NOW, probeApiListening: noApi });
      // Deletions are already committed: the caller must still get the result.
      expect(result.rowsDeleted).toBe(5);
      expect(result.runsPruned).toHaveLength(2);
      expect(result.markerWriteError).toContain("marker write blocked");
      expect(evidenceCount(sql)).toBe(8); // 13 - 5 committed
      expect(metaValue(sql, TAXONOMY_EVIDENCE_RETENTION_META_KEY)).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
  test("issue-count increase during apply reports STOP loudly (committed batches stay)", async () => {
    const { dir, handle, sql } = freshDb();
    try {
      seedMainFixture(sql);
      const result = await pruneTaxonomyEvidence(handle, {
        apply: true,
        now: NOW,
        probeApiListening: noApi,
        onBeforeBatch: (info) => {
          if (info.batchIndex === 0) {
            // Manufacture a no_matching_evidence issue unrelated to pruning:
            // link cat-1 to kept run up-4, which has no MATCHED row for it.
            sql.query(
              "UPDATE canonical_instruments SET index_taxonomy_id = 'idx-alpha', index_taxonomy_updated_by_run_id = 'up-4' WHERE canonical_id = 'cat-1'"
            ).run();
          }
        }
      });
      expect(result.rowsDeleted).toBe(5);
      expect(result.reconciliationBefore.issueCount).toBe(0);
      expect(result.reconciliationAfter.issueCount).toBe(1);
      expect(result.reconciliationAfter.issuesByType).toEqual({ no_matching_evidence: 1 });
      expect(result.reconciliationStop).toBe(true);
      expect(result.stopReason).toContain("STOP");
      expect(result.stopReason).toContain("restore from the pre-apply backup");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

describe("retention CLI --db-path validation (spawned process)", () => {
  const CLI = join(process.cwd(), "packages/database/src/prune-taxonomy-evidence.ts");

  async function runCli(args: string[], cwd: string, env: Record<string, string> = {}) {
    const proc = Bun.spawn(["bun", CLI, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe"
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited
    ]);
    return { stdout, stderr, exitCode };
  }

  test("missing --db-path value is rejected before any database is opened", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-retention-cli-"));
    const sentinel = join(dir, "sentinel.sqlite");
    try {
      const { stderr, exitCode } = await runCli(
        ["--apply", "--confirm", "--db-path"],
        dir,
        { MARKETHUB_DB_PATH: sentinel }
      );
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("--db-path requires a non-empty path value");
      // Real check: pre-fix the parser consumed `undefined` and fell back to
      // MARKETHUB_DB_PATH, creating this database. (The default relative path
      // resolves against the repo root, so its absence cannot be asserted
      // without inspecting the live database.)
      expect(existsSync(sentinel)).toBe(false);
    } finally { removeTempDir(dir); }
  });

  test("empty --db-path value is rejected before any database is opened", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-retention-cli-"));
    const sentinel = join(dir, "sentinel.sqlite");
    try {
      const { stderr, exitCode } = await runCli(
        ["--apply", "--confirm", "--db-path", ""],
        dir,
        { MARKETHUB_DB_PATH: sentinel }
      );
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("--db-path requires a non-empty path value");
      // Pre-fix, "" was falsy and openDatabase({}) resolved to the DEFAULT
      // repo database (the dangerous case); that path cannot be asserted
      // non-destructively here. The sentinel proves no env fallback either.
      expect(existsSync(sentinel)).toBe(false);
    } finally { removeTempDir(dir); }
  });

  test("option-looking --db-path value is rejected, not consumed as a path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-retention-cli-"));
    const repoRoot = process.cwd();
    try {
      const { stderr, exitCode } = await runCli(["--db-path", "--apply", "--confirm"], dir);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("--db-path requires a non-empty path value");
      // Real check: relative db paths resolve against the repo root, so the
      // pre-fix bug created a SQLite file NAMED `--apply` there (observed and
      // removed during remediation). It must never be recreated.
      expect(existsSync(join(repoRoot, "--apply"))).toBe(false);
    } finally { removeTempDir(dir); }
  });

  test("nonexistent --db-path is refused instead of creating an empty database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-retention-cli-"));
    const missing = join(dir, "does-not-exist.sqlite");
    try {
      const { stderr, exitCode } = await runCli(["--db-path", missing], dir);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("database file does not exist");
      expect(existsSync(missing)).toBe(false); // never created
    } finally { removeTempDir(dir); }
  });

  test("nonexistent MARKETHUB_DB_PATH is refused too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-retention-cli-"));
    const missing = join(dir, "missing-env.sqlite");
    try {
      const { stderr, exitCode } = await runCli([], dir, { MARKETHUB_DB_PATH: missing });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("database file does not exist");
      expect(existsSync(missing)).toBe(false);
    } finally { removeTempDir(dir); }
  });

  test("whitespace-only MARKETHUB_DB_PATH is rejected, not opened as a path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-retention-cli-"));
    try {
      const { stderr, exitCode } = await runCli([], dir, { MARKETHUB_DB_PATH: "   " });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("empty");
    } finally { removeTempDir(dir); }
  });

  test("valid explicit --db-path dry-run still works", async () => {
    const { dir, handle } = freshDb();
    const dbPath = join(dir, "test.sqlite");
    try {
      const { stdout, stderr, exitCode } = await runCli(["--db-path", dbPath], dir);
      // A locally listening API makes the CLI refuse (exit 1) by design; the
      // point here is that the explicit path was ACCEPTED, never an arg error.
      expect(stderr).not.toContain("requires a non-empty path value");
      const parsed = JSON.parse(stdout) as { dryRun?: boolean; pass: string; refused?: boolean; code?: string };
      expect(parsed.pass).toBe("pruneTaxonomyEvidence");
      if (parsed.refused) {
        expect(parsed.code).toBe("CONCURRENCY_REFUSAL");
        expect(exitCode).not.toBe(0);
      } else {
        expect(parsed.dryRun).toBe(true);
        expect(exitCode).toBe(0);
      }
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });
});

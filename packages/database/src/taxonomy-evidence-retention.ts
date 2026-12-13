import { connect } from "node:net";
import type { Database } from "bun:sqlite";
import type { MarketHubDb } from "./index";
import { getTaxonomyLinkReconciliationReport } from "./repositories/catalog";
import { appMeta } from "./schema";

/**
 * Evidence-only retention for taxonomy match evidence
 * (RETENTION_PLAN_2026-12-12, Option A; owner decisions 2026-12-12).
 *
 * Deletes `index_taxonomy_match_evidence` rows for superseded eligible runs
 * only. `catalog_sync_runs` rows (including `conflicts_json`, preserved
 * verbatim forever) are never touched. A run's evidence is prunable only if
 * ALL guards hold:
 *   1. the run is taxonomy-eligible (COMPLETED + COMPLETE +
 *      taxonomy_evidence_eligible=1, finished) and is NOT among the latest
 *      K=2 eligible runs for its (provider, source, scope_json) tuple under
 *      `getLatestEligibleTaxonomyRun` ordering (finished_at DESC,
 *      started_at DESC, run_id DESC);
 *   2. no canonical instrument references the run via
 *      `index_taxonomy_updated_by_run_id`;
 *   3. the run is finished (finished_at IS NOT NULL; eligible runs are
 *      COMPLETED by construction, so RUNNING runs are never candidates).
 * No days backstop (owner decision). Ineligible/FAILED runs are never
 * candidates: evidence is only written for eligible runs, and anything
 * outside that invariant is preserved rather than guessed at.
 *
 * Execution is an explicit operator CLI (`db:prune-taxonomy-evidence`),
 * never a startup pass. Dry-run is the default and writes nothing (not even
 * the audit marker). `--apply` deletes in bounded batches (<=1000 evidence
 * ids per batch, each batch its own transaction) with a mandatory per-batch
 * re-check of the referenced-run set. Concurrency refusal (both modes): a
 * listening API at the configured host/port (the CLI resolves it from
 * `loadConfig()` MARKETHUB_HOST/MARKETHUB_PORT via `resolveApiProbeTarget`;
 * the library default is 127.0.0.1:7070), or any unfinished run started
 * within the last 2 hours, refuses the run before anything is selected or
 * deleted.
 */

export const TAXONOMY_EVIDENCE_RETENTION_META_KEY = "taxonomy_evidence_retention_last_run";
export const TAXONOMY_EVIDENCE_RETENTION_RULE_VERSION = 1;
export const TAXONOMY_EVIDENCE_RETENTION_KEEP_PER_TUPLE = 2;
export const TAXONOMY_EVIDENCE_RETENTION_BATCH_LIMIT = 1000;
export const TAXONOMY_EVIDENCE_RETENTION_BACKUP_PREREQUISITE =
  "Before --apply, take a closed-folder backup (database file + data/markethub.key) per OPERATIONS_BACKUP_AND_RECOVERY.md §4.2; a DB-only copy is not a full recovery unit. Deletes are committed per batch and cannot be rolled back in-process - restore from backup is the recovery path.";

const RECENT_UNFINISHED_WINDOW_MS = 2 * 60 * 60 * 1000;
const DEFAULT_API_PROBE_HOST = "127.0.0.1";
const DEFAULT_API_PROBE_PORT = 7070;
const DEFAULT_API_PROBE_TIMEOUT_MS = 500;

export interface TaxonomyEvidenceRetentionCandidate {
  runId: string;
  provider: string | null;
  source: string;
  scopeJson: string;
  finishedAt: string | null;
  evidenceRows: number;
  referencedCanonicalCount: number;
}

export interface TaxonomyEvidenceRetentionReconciliationSummary {
  totalLinks: number;
  attributable: number;
  issueCount: number;
  issuesByType: Record<string, number>;
}

export interface TaxonomyEvidenceRetentionResult {
  pass: "pruneTaxonomyEvidence";
  dryRun: boolean;
  ruleVersion: typeof TAXONOMY_EVIDENCE_RETENTION_RULE_VERSION;
  keepPerTuple: typeof TAXONOMY_EVIDENCE_RETENTION_KEEP_PER_TUPLE;
  at: string;
  candidateRuns: TaxonomyEvidenceRetentionCandidate[];
  candidateRunCount: number;
  totalEvidenceRows: number;
  rowsDeleted: number;
  runsPruned: string[];
  skippedReferencedDuringApply: string[];
  referencedRunsKept: number;
  latestEligibleKept: number;
  batches: number;
  reconciliationBefore: TaxonomyEvidenceRetentionReconciliationSummary;
  reconciliationAfter: TaxonomyEvidenceRetentionReconciliationSummary;
  reconciliationStop: boolean;
  stopReason?: string;
  backupPrerequisite?: string;
  /**
   * Set when deletions committed but the audit marker could not be written.
   * The committed counts above remain valid; the marker is missing, so treat
   * the run as needing operator attention (the CLI exits nonzero).
   */
  markerWriteError?: string;
}

export interface TaxonomyEvidenceRetentionBatchInfo {
  /** Global batch index across the whole apply (0-based). */
  batchIndex: number;
  /** Batch index within the current run (0-based). */
  runBatchIndex: number;
  runId: string;
}

export interface TaxonomyEvidenceRetentionOptions {
  /** False (default) reports candidates only; true deletes evidence rows. */
  apply?: boolean;
  /** Clock for the audit marker / recency checks; defaults to now. */
  now?: Date;
  /** Evidence rows per delete batch; clamped to [1, 1000]. Defaults to 1000. */
  batchLimit?: number;
  /** Injectable API-listening probe (tests); defaults to a real TCP probe. */
  probeApiListening?: () => Promise<boolean>;
  apiProbeHost?: string;
  apiProbePort?: number;
  apiProbeTimeoutMs?: number;
  /**
   * Test/ops seam invoked before each batch's referenced-run re-check.
   * Throwing aborts the apply; batches already committed stay committed
   * (per-batch transactions) and remaining candidates stay prunable.
   */
  onBeforeBatch?: (info: TaxonomyEvidenceRetentionBatchInfo) => void;
}

export interface TaxonomyEvidenceRetentionRefusalDetails {
  apiListening: boolean;
  unfinishedRecentRuns: Array<{ runId: string; startedAt: string }>;
}

export class TaxonomyEvidenceRetentionError extends Error {
  readonly code: string;
  readonly details?: TaxonomyEvidenceRetentionRefusalDetails;
  constructor(code: string, message: string, details?: TaxonomyEvidenceRetentionRefusalDetails) {
    super(`${code}: ${message}`);
    this.name = "TaxonomyEvidenceRetentionError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/**
 * Resolve the API-listening probe target from configured host/port.
 * Wildcard/empty hosts (0.0.0.0, ::, "") normalize to loopback: the probe
 * only needs to know whether *this machine's* API is listening on the
 * configured port, and connecting to a wildcard address is not portable.
 * Any other host (including a LAN address) is probed as configured.
 */
export function resolveApiProbeTarget(host: string, port: number): { host: string; port: number } {
  const trimmed = host.trim();
  if (trimmed === "" || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "0:0:0:0:0:0:0:0") {
    return { host: DEFAULT_API_PROBE_HOST, port };
  }
  return { host: trimmed, port };
}

/** Real TCP probe: true only when a connection to host:port succeeds. */
export function probeTcpListening(
  host: string = DEFAULT_API_PROBE_HOST,
  port: number = DEFAULT_API_PROBE_PORT,
  timeoutMs: number = DEFAULT_API_PROBE_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {}
      resolve(value);
    };
    const socket = connect({ host, port });
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Distinct run ids referenced by any canonical's taxonomy provenance. */
export function getReferencedTaxonomyRunIds(sqlite: Database): Set<string> {
  const rows = sqlite
    .query(
      "SELECT DISTINCT index_taxonomy_updated_by_run_id AS run_id FROM canonical_instruments WHERE index_taxonomy_updated_by_run_id IS NOT NULL"
    )
    .all() as Array<{ run_id: string }>;
  return new Set(rows.map((r) => r.run_id));
}

/** Referenced-canonical count per run id (provenance references only). */
export function getReferencedCanonicalCounts(sqlite: Database): Map<string, number> {
  const rows = sqlite
    .query(
      "SELECT index_taxonomy_updated_by_run_id AS run_id, COUNT(*) AS n FROM canonical_instruments WHERE index_taxonomy_updated_by_run_id IS NOT NULL GROUP BY index_taxonomy_updated_by_run_id"
    )
    .all() as Array<{ run_id: string; n: number }>;
  return new Map(rows.map((r) => [r.run_id, Number(r.n)]));
}

/**
 * Unfinished runs started within the last 2 hours (refresh plausibly
 * active). Unparseable started_at values fail closed (treated as recent).
 */
export function findUnfinishedRecentRuns(
  sqlite: Database,
  now: Date
): Array<{ runId: string; startedAt: string }> {
  const rows = sqlite
    .query("SELECT run_id, started_at FROM catalog_sync_runs WHERE finished_at IS NULL")
    .all() as Array<{ run_id: string; started_at: string }>;
  const cutoffMs = now.getTime() - RECENT_UNFINISHED_WINDOW_MS;
  const out: Array<{ runId: string; startedAt: string }> = [];
  for (const row of rows) {
    const startedMs = Date.parse(row.started_at);
    if (Number.isNaN(startedMs) || startedMs >= cutoffMs) {
      out.push({ runId: row.run_id, startedAt: row.started_at });
    }
  }
  return out;
}

interface EligibleRunRow {
  runId: string;
  provider: string | null;
  source: string;
  scopeJson: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface TaxonomyEvidenceRetentionSelection {
  candidates: TaxonomyEvidenceRetentionCandidate[];
  /** Eligible finished runs kept because they are within the latest K per tuple. */
  latestEligibleKept: number;
  /** Beyond-K eligible runs with evidence kept solely by the referenced guard. */
  referencedRunsKept: number;
}

/**
 * Candidate selection (guards §5.1), computed once up front. Candidates are
 * beyond-K eligible finished runs with evidence rows and zero canonical
 * references at selection time. Ordering follows
 * `getLatestEligibleTaxonomyRun`: finished_at DESC, started_at DESC,
 * run_id DESC, grouped per (provider, source, scope_json) tuple.
 */
export function selectTaxonomyEvidenceRetentionCandidates(
  sqlite: Database,
  keepPerTuple: number = TAXONOMY_EVIDENCE_RETENTION_KEEP_PER_TUPLE
): TaxonomyEvidenceRetentionSelection {
  const runs = sqlite
    .query(
      `SELECT run_id, provider, source, scope_json, started_at, finished_at
       FROM catalog_sync_runs
       WHERE status = 'COMPLETED' AND completeness = 'COMPLETE'
         AND taxonomy_evidence_eligible = 1 AND finished_at IS NOT NULL
       ORDER BY provider ASC, source ASC, scope_json ASC,
                finished_at DESC, started_at DESC, run_id DESC`
    )
    .all() as Array<{
    run_id: string;
    provider: string | null;
    source: string;
    scope_json: string;
    started_at: string;
    finished_at: string | null;
  }>;
  const evidenceCounts = new Map<string, number>(
    (
      sqlite
        .query("SELECT run_id, COUNT(*) AS n FROM index_taxonomy_match_evidence GROUP BY run_id")
        .all() as Array<{ run_id: string; n: number }>
    ).map((r) => [r.run_id, Number(r.n)])
  );
  const referencedCounts = getReferencedCanonicalCounts(sqlite);

  const groups = new Map<string, EligibleRunRow[]>();
  for (const r of runs) {
    const row: EligibleRunRow = {
      runId: r.run_id,
      provider: r.provider,
      source: r.source,
      scopeJson: r.scope_json,
      startedAt: r.started_at,
      finishedAt: r.finished_at
    };
    const key = `${r.provider ?? ""}\u0000${r.source}\u0000${r.scope_json}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  const candidates: TaxonomyEvidenceRetentionCandidate[] = [];
  let latestEligibleKept = 0;
  let referencedRunsKept = 0;
  for (const group of groups.values()) {
    group.forEach((run, index) => {
      const evidenceRows = evidenceCounts.get(run.runId) ?? 0;
      const referencedCanonicalCount = referencedCounts.get(run.runId) ?? 0;
      if (index < keepPerTuple) {
        latestEligibleKept++;
        return;
      }
      if (evidenceRows === 0) return; // nothing to prune; not a candidate
      if (referencedCanonicalCount > 0) {
        referencedRunsKept++;
        return;
      }
      candidates.push({
        runId: run.runId,
        provider: run.provider,
        source: run.source,
        scopeJson: run.scopeJson,
        finishedAt: run.finishedAt,
        evidenceRows,
        referencedCanonicalCount
      });
    });
  }
  return { candidates, latestEligibleKept, referencedRunsKept };
}

function summarizeReconciliation(sqlite: Database): TaxonomyEvidenceRetentionReconciliationSummary {
  const report = getTaxonomyLinkReconciliationReport(sqlite);
  const issuesByType: Record<string, number> = {};
  for (const issue of report.issues) {
    issuesByType[issue.issue] = (issuesByType[issue.issue] ?? 0) + 1;
  }
  return {
    totalLinks: report.totalLinks,
    attributable: report.attributable,
    issueCount: report.issues.length,
    issuesByType
  };
}

/**
 * Tripwire assessment: STOP when ANY issue type increased, not merely when the
 * total increased. A total-only check misses an equal-total shift (one type
 * fixed while another appeared), which the retention plan counts as an
 * increase in an issue category.
 */
export function assessReconciliationStop(
  before: TaxonomyEvidenceRetentionReconciliationSummary,
  after: TaxonomyEvidenceRetentionReconciliationSummary
): { stop: boolean; increasedTypes: string[] } {
  const increasedTypes = Object.entries(after.issuesByType)
    .filter(([type, count]) => count > (before.issuesByType[type] ?? 0))
    .map(([type]) => type)
    .sort();
  return { stop: increasedTypes.length > 0, increasedTypes };
}

function clampBatchLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return TAXONOMY_EVIDENCE_RETENTION_BATCH_LIMIT;
  return Math.max(1, Math.min(Math.trunc(value), TAXONOMY_EVIDENCE_RETENTION_BATCH_LIMIT));
}

/**
 * Runs the retention pass. Dry-run (default) selects and reports only.
 * Apply deletes candidate evidence in per-run bounded batches, re-checking
 * the referenced-run set before every batch, then upserts the audit marker
 * and re-checks reconciliation as a tripwire. Throws
 * TaxonomyEvidenceRetentionError (CONCURRENCY_REFUSAL) before any selection
 * or deletion when the API is listening or a recent unfinished run exists.
 */
export async function pruneTaxonomyEvidence(
  handle: { db: MarketHubDb; sqlite: Database },
  options: TaxonomyEvidenceRetentionOptions = {}
): Promise<TaxonomyEvidenceRetentionResult> {
  const { sqlite } = handle;
  const apply = options.apply ?? false;
  const now = options.now ?? new Date();
  const at = now.toISOString();
  const batchLimit = clampBatchLimit(options.batchLimit);

  // Concurrency refusal (both modes), before selection or any write.
  const probe = options.probeApiListening ?? (() =>
    probeTcpListening(
      options.apiProbeHost ?? DEFAULT_API_PROBE_HOST,
      options.apiProbePort ?? DEFAULT_API_PROBE_PORT,
      options.apiProbeTimeoutMs ?? DEFAULT_API_PROBE_TIMEOUT_MS
    ));
  const apiListening = await probe();
  const unfinishedRecentRuns = findUnfinishedRecentRuns(sqlite, now);
  if (apiListening || unfinishedRecentRuns.length > 0) {
    const reasons: string[] = [];
    if (apiListening) {
      reasons.push(
        `an API instance is listening on ${options.apiProbeHost ?? DEFAULT_API_PROBE_HOST}:${options.apiProbePort ?? DEFAULT_API_PROBE_PORT} (stop the app first)`
      );
    }
    if (unfinishedRecentRuns.length > 0) {
      reasons.push(
        `unfinished catalog sync run(s) started within the last 2 hours: ${unfinishedRecentRuns
          .map((r) => `${r.runId} (started ${r.startedAt})`)
          .join(", ")}`
      );
    }
    throw new TaxonomyEvidenceRetentionError(
      "CONCURRENCY_REFUSAL",
      `refusing to run taxonomy evidence retention: ${reasons.join("; ")}`,
      { apiListening, unfinishedRecentRuns }
    );
  }

  const reconciliationBefore = summarizeReconciliation(sqlite);
  const selection = selectTaxonomyEvidenceRetentionCandidates(sqlite);
  const totalEvidenceRows = selection.candidates.reduce((sum, c) => sum + c.evidenceRows, 0);

  let rowsDeleted = 0;
  let batches = 0;
  const runsPruned: string[] = [];
  const skippedReferencedDuringApply: string[] = [];

  if (apply) {
    const deleteBatch = sqlite.query(
      `DELETE FROM index_taxonomy_match_evidence
       WHERE id IN (SELECT id FROM index_taxonomy_match_evidence WHERE run_id = ? ORDER BY id LIMIT ?)`
    );
    let batchIndex = 0;
    for (const candidate of selection.candidates) {
      let deletedForRun = 0;
      let runBatchIndex = 0;
      let skipped = false;
      while (true) {
        options.onBeforeBatch?.({ batchIndex, runBatchIndex, runId: candidate.runId });
        // Mandatory per-batch re-check of guard 2 (before the transaction,
        // and again inside it): a run referenced since selection is skipped.
        if (getReferencedTaxonomyRunIds(sqlite).has(candidate.runId)) {
          skipped = true;
          break;
        }
        sqlite.exec("BEGIN IMMEDIATE");
        try {
          if (getReferencedTaxonomyRunIds(sqlite).has(candidate.runId)) {
            sqlite.exec("ROLLBACK");
            skipped = true;
            break;
          }
          const result = deleteBatch.run(candidate.runId, batchLimit) as { changes: number };
          sqlite.exec("COMMIT");
          if (result.changes === 0) break;
          batches++;
          batchIndex++;
          runBatchIndex++;
          deletedForRun += result.changes;
          rowsDeleted += result.changes;
          if (result.changes < batchLimit) break;
        } catch (error) {
          try {
            sqlite.exec("ROLLBACK");
          } catch {}
          throw error;
        }
      }
      if (skipped && !skippedReferencedDuringApply.includes(candidate.runId)) {
        skippedReferencedDuringApply.push(candidate.runId);
      }
      if (deletedForRun > 0) runsPruned.push(candidate.runId);
    }
  }

  const reconciliationAfter = summarizeReconciliation(sqlite);
  const reconciliationAssessment = assessReconciliationStop(reconciliationBefore, reconciliationAfter);
  const reconciliationStop = reconciliationAssessment.stop;

  // Audit marker (recurring, not one-shot): records what this apply did.
  // Deletion batches are already committed at this point, so a marker failure
  // must never throw away the structured result (committed counts) from the
  // caller: it is reported as markerWriteError and the CLI surfaces it loudly.
  let markerWriteError: string | undefined;
  if (apply) {
    const marker = {
      at,
      ruleVersion: TAXONOMY_EVIDENCE_RETENTION_RULE_VERSION,
      keepPerTuple: TAXONOMY_EVIDENCE_RETENTION_KEEP_PER_TUPLE,
      runsPruned,
      rowsDeleted,
      dryRun: false
    };
    try {
      handle.db
        .insert(appMeta)
        .values({ key: TAXONOMY_EVIDENCE_RETENTION_META_KEY, value: JSON.stringify(marker), updatedAt: now })
        .onConflictDoUpdate({ target: appMeta.key, set: { value: JSON.stringify(marker), updatedAt: now } })
        .run();
    } catch (error) {
      markerWriteError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    pass: "pruneTaxonomyEvidence",
    dryRun: !apply,
    ruleVersion: TAXONOMY_EVIDENCE_RETENTION_RULE_VERSION,
    keepPerTuple: TAXONOMY_EVIDENCE_RETENTION_KEEP_PER_TUPLE,
    at,
    candidateRuns: selection.candidates,
    candidateRunCount: selection.candidates.length,
    totalEvidenceRows,
    rowsDeleted: apply ? rowsDeleted : 0,
    runsPruned: apply ? runsPruned : [],
    skippedReferencedDuringApply: apply ? skippedReferencedDuringApply : [],
    referencedRunsKept: selection.referencedRunsKept,
    latestEligibleKept: selection.latestEligibleKept,
    batches: apply ? batches : 0,
    reconciliationBefore,
    reconciliationAfter,
    reconciliationStop,
    ...(markerWriteError !== undefined ? { markerWriteError } : {}),
    ...(reconciliationStop
      ? {
          stopReason:
            `STOP: taxonomy-link reconciliation issues increased (${reconciliationAssessment.increasedTypes.join(", ")}) from ${reconciliationBefore.issueCount} to ${reconciliationAfter.issueCount} during pruning. ` +
            "Batches already committed cannot be rolled back in-process; restore from the pre-apply backup (see backupPrerequisite)."
        }
      : {}),
    ...(apply ? { backupPrerequisite: TAXONOMY_EVIDENCE_RETENTION_BACKUP_PREREQUISITE } : {})
  };
}

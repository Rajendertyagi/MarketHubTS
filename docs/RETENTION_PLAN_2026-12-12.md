# Retention Plan — Taxonomy Evidence and Sync-Run Diagnostics — 2026-12-12

> **Status:** PLAN ONLY. No code, schema, or database changes are authorized by this document.
> Implementation requires a separate authorized task and independent audit per repo protocol.
> **Repository:** `D:\Temp\MarketHubTS`, branch `develop` @ `ac78a1f` (`ac78a1fb6b3ee8f360b8a5f9a83c268ab308f967`).
> **Access/measurement date:** 2026-12-12. All live-DB figures below were re-measured read-only
> (`bun:sqlite` `{ readonly: true }`) against `data/markethub.sqlite` for this plan; stale figures
> from earlier documents are flagged where they disagree.
> **Normative inputs:** `docs/MCP_SDK_2_5_UPGRADE_AND_OPTIMIZATION_STUDY_2026-12-12.md` Part B §B.4
> (item #3), `docs/PENDING_OPTIMIZATION_ITEMS.md` item 3, `docs/OPERATIONS_BACKUP_AND_RECOVERY.md`
> §2.2b (verbatim-preservation decision for `conflicts_json`).

---

## 1. Current state (measured 2026-12-12, read-only)

### 1.1 Taxonomy evidence (`index_taxonomy_match_evidence`)

One row per `(run, provider, native id, source field)`, written inside the apply transaction
only for taxonomy-eligible runs (`packages/market-core/src/sync/apply.ts:838-845` →
`packages/database/src/repositories/catalog.ts:706-709` `insertTaxonomyEvidence`). Ineligible or
FAILED runs write no evidence.

| Measure | Value |
|---|---|
| Total evidence rows | **818** across **4 runs** (2 providers × 2 runs) |
| Outcomes | 641 UNMATCHED / 177 MATCHED / 0 AMBIGUOUS |
| UPSTOX | 556 rows (278/run × 2 runs) |
| FYERS | 262 rows (131/run × 2 runs) |
| Payload (`raw_value` + `normalized_value` + `candidates_json`) | 14,360 + 10,826 + 0 = **25,186 bytes total** (~31 bytes/row; `candidates_json` is NULL on every current row) |

Per-run detail (newest first; all four runs are `COMPLETED`/`COMPLETE`/eligible):

| Run | Provider | Finished (UTC) | Evidence rows | `conflicts_json` bytes |
|---|---|---|---|---|
| `50523775-…` | FYERS | 2026-12-12T07:32:49Z | 131 | 2 (`[]`) |
| `6e6efe63-…` | UPSTOX | 2026-12-12T07:26:14Z | 278 | 177,512 |
| `9243ac46-…` | FYERS | 2026-12-11T15:39:54Z | 131 | 178 |
| `c275fd6e-…` | UPSTOX | 2026-12-11T11:17:27Z | 278 | 182 |

**Growth rate:** ~409 rows per full refresh cycle (278 UPSTOX + 131 FYERS), i.e. ~150k rows/year
at one refresh/day/provider, ~5 MB/year of payload plus index overhead. The table is unbounded
today (no retention code exists — `grep retention packages/` finds only the candle/snapshot/activity
retention settings in `packages/contracts/src/snapshots.ts:140-151` and bounded-batch cleanup in
`repositories/candles.ts:235-248` / `repositories/snapshots.ts:171-185`; nothing touches evidence
or sync runs). At the measured rate this is a hygiene issue, not a capacity issue, for years.

### 1.2 Sync-run diagnostics (`catalog_sync_runs.conflicts_json`)

Written verbatim at run completion (`apply.ts:252,940,1111,1152`; starts as `"[]"` at
`apply.ts:276`). Measured:

| Measure | Value |
|---|---|
| Total runs | **134** (11 COMPLETED / 123 FAILED) |
| Total `conflicts_json` | **194,976 bytes** |
| Max single run | **177,512 bytes** (run `6e6efe63-…`, 416 entries, all `WARNING` / `DERIVATIVE_SHARED_FIELD_CONFLICT`, **0 ERROR**) |
| Runs > 10 KB | **1** |
| FAILED runs | 123 runs, 16,369 bytes total (≤334 bytes each, 1 entry each) |
| COMPLETED runs | 11 runs, 178,607 bytes (416 entries total, all in the one run above) |
| Runs older than 30 days | **0** (oldest run started 2026-11-27; DB is 16 days old) |
| Evidence rows in runs >30 days old | **0** |

**Discrepancy (re-confirmed, load-bearing):** `docs/PENDING_OPTIMIZATION_ITEMS.md` item 3 states
"one run stored 23,965 warnings as multi-MB JSON". **No such run exists in the current live DB**
(max 177,512 bytes / 416 entries). The study (§B.4) reached the same conclusion. Do not size any
cap around the 23,965 figure. If that run existed on another DB copy, it is not the DB this plan
targets.

### 1.3 Provenance coupling (why pruning needs guards)

`canonical_instruments.index_taxonomy_updated_by_run_id` (plain text, no FK — `schema.ts:53-59`)
records the run that last set/cleared each taxonomy link. Measured: **140 canonicals** carry a
non-NULL value, pointing at exactly **2 runs** — the latest eligible run per provider
(FYERS `50523775-…`: 129 rows; UPSTOX `6e6efe63-…`: 11 rows). The two 2026-12-11 runs are
referenced by zero canonicals (fully superseded).

The reconciliation report (`catalog.ts:120-168`, `taxonomyLinkReconciliationReport`) flags, per
linked canonical: `missing_run_id` (link without run), `unknown_run` (run row gone),
`run_not_eligible`, and `no_matching_evidence` (SET link with no MATCHED evidence row in the
recorded run). **Pruning evidence for a still-referenced run manufactures
`no_matching_evidence` issues.** Pruning run rows manufactures `unknown_run` issues. Both guards
in §5 exist because of this report.

## 2. The preservation constraint (non-negotiable)

`conflicts_json` is a historical diagnostic snapshot **preserved verbatim forever**:

- Schema comment (`schema.ts:273-278`): "never rewritten by repair/correction passes, and never
  used to resolve instruments."
- Operations decision (`OPERATIONS_BACKUP_AND_RECOVERY.md:49-51`): repair/correction passes
  (`repair0012`, tick correction, DA-residue cleanup, 0009 rewrite) never rewrite it; it has no
  FK and does not cascade; "retention/cleanup of old run diagnostics is a separate, explicitly
  authorized maintenance decision."
- Regression tests (`tests/market/owner-remediation.test.ts:310-350`) assert byte-identical
  preservation across repair passes.

Consequences for any retention design:

1. **No silent startup mutation of `conflicts_json`.** A repair/startup pass that truncates or
   rewrites old rows contradicts the decision and its tests. Any summarization/deletion of
   `conflicts_json` content requires an explicit operator action, an audit trail, and (for
   summarization) a formal qualification of the verbatim decision.
2. Evidence rows are *not* covered by the verbatim decision (they are operational provenance,
   consumed by derivation + reconciliation), but deleting them still degrades reconciliation
   (§1.3) and is irreversible without a backup — so evidence pruning also belongs behind an
   explicit operator action, not a silent startup pass (§5.2).

## 3. Options analysis

### Option A — Evidence-only retention (recommended)

Delete `index_taxonomy_match_evidence` rows for superseded eligible runs, subject to the guards
in §5.1. `catalog_sync_runs` rows and `conflicts_json` are **untouched**.

- Bounds the only unbounded table in this scope; zero conflict with the verbatim decision.
- FK-safe: evidence is the child side (`evidence.run_id → catalog_sync_runs.run_id`
  `ON DELETE RESTRICT`, `schema.ts:352-354`); deleting child rows never violates the FK.
  Deleting runs would require evidence-first ordering and would orphan provenance labels (§1.3).
- Cost: evidence history beyond the kept runs is lost. Acceptable because (a) the latest eligible
  run per provider remains the derivation source of truth, (b) `conflicts_json` + run counts
  remain as the diagnostic record, (c) superseded-run evidence has no runtime consumer once no
  canonical references the run (guard-enforced).

### Option B — `conflicts_json` summarization for old runs (deferred)

Replace old runs' `conflicts_json` with counts + ERROR-severity details, via an explicit operator
command with marker + backup + export-first.

- Directly qualifies the verbatim-preservation decision (§2) — needs a formal owner decision and
  test updates (`owner-remediation.test.ts` asserts byte-identical preservation; a summarizer
  must be scoped so those tests still pass for repair passes, with summarization as a distinct,
  named maintenance action).
- Current data makes the benefit near-zero: total is 195 KB; the one large run contains **zero**
  ERROR entries (416 WARNINGs), so its summarized form would be counts only — pure information
  loss for 177 KB saved.
- **Defer** until a run actually exceeds an agreed size threshold (§5.5). If ever implemented:
  export verbatim JSON first (precedent: live-refresh plan exports run reports verbatim), write a
  versioned summary shape (e.g. `{"version":1,"summarized":true,"counts":{…},"errors":[…]}`),
  record an `app_meta` audit entry, never rewrite in place silently.

### Option C — Do nothing, with monitoring thresholds

Sizes are small (195 KB diagnostics, 818 evidence rows, ~348 MB DB total). At measured growth
rates neither table pressures disk for years. The honest cost of C is unbounded slow growth and
a larger eventual cleanup; the benefit is zero risk and zero work now.

## 4. Recommendation

**Adopt Option A (evidence-only retention) as an explicit operator CLI command, with Option C's
monitoring thresholds as guardrails. Defer Option B indefinitely pending a measured oversized run.**
This matches the study's lean (§B.4: "A now … never silent in-place rewrites") and respects §2:
nothing rewrites `conflicts_json`, nothing deletes silently at startup, and the latest eligible
evidence — the taxonomy source of truth — can never be pruned.

Note on sequencing: migration `0014` (latest-eligible index, `catalog_sync_runs_latest_eligible_idx`)
was **already applied to the live DB** during the 2026-12-12 API starts (verified: 15 journal
entries applied; `catalog_sync_runs_latest_eligible_idx` present in `sqlite_master`). The retention
implementation task re-verified its presence before proceeding — retention interacts with run-table
growth, and the index is the lookup the guards rely on.

## 5. Specification (Option A)

### 5.1 Retention rule and guards

A run's evidence is **eligible for pruning only if all** of the following hold:

1. **Not among the latest K eligible runs** for its `(provider, source, scope_json)` tuple
   under `getLatestEligibleTaxonomyRun` semantics (`catalog.ts:721-741`: `COMPLETED` + `COMPLETE` +
   `taxonomy_evidence_eligible=1`, ordered `finished_at DESC, started_at DESC, run_id DESC`).
   K is computed **per `(provider, source, scope_json)` tuple** (K is an owner decision, §8;
   recommended K=2 keeps one rollback/diagnostic generation behind the live one at negligible cost).
2. **Not referenced:** no row in `canonical_instruments` has
   `index_taxonomy_updated_by_run_id = run_id`. (This guard is independent of rule 1: untouched
   canonicals can retain older run ids indefinitely — §1.3. Referenced runs are never pruned,
   however old.)
3. **Run is finished:** `status != 'RUNNING'` (defensive; evidence is only written for eligible
   runs, but a crashed mid-apply run must never be pruned under a live writer).

Rule is **per-provider-tuple, run-count-based** (not days-based): evidence value is per-run
snapshot semantics, refresh cadence is irregular, and a days rule could prune the only eligible
evidence during a long provider outage — exactly when it is most needed. An optional days
backstop (e.g. "also require `finished_at` older than 90 days") is listed as an owner decision
(§8); if adopted it only ever *narrows* pruning.

### 5.2 Execution vehicle: operator CLI command (not a startup pass)

Recommended: a dedicated operator command (e.g. `bun run db:prune-taxonomy-evidence`, following
the `db:seed-taxonomy` precedent in `OPERATIONS_BACKUP_AND_RECOVERY.md` §2.2a), with:

- **Dry-run by default:** prints candidate runs (run id, provider, finished_at, evidence rows,
  referenced-canonical count) and total rows to delete; writes nothing.
- **`--apply` required to mutate**, plus an explicit confirmation flag; prints the backup
  prerequisite (§5.4) before deleting.
- Structured log output in the `repair_pass` shape (§5.5) and an `app_meta` audit record (§5.3).

Justification vs a startup pass: every existing startup pass is an *idempotent repair* gated by a
one-shot marker (0012, tick correction, F1a, F2 — `index.ts:3983-4061`). Evidence pruning is
*recurring, irreversible deletion of diagnostic history*. Running it silently at startup would
(a) delete data before the operator has taken a backup, (b) couple a destructive action to the
fail-closed startup path, and (c) make "when did my history disappear?" unanswerable. An explicit
command keeps the action deliberate, auditable, and repeatable. (A future settings-driven variant
— extending `RETENTION_SETTINGS_KEY` classes beyond CANDLE/SNAPSHOT/ACTIVITY,
`contracts/src/snapshots.ts:140` — is an owner decision in §8, not part of v1.)

### 5.3 Transaction, marker, idempotency

- **Batched deletes** following the existing bounded-cleanup pattern
  (`candles.ts:235-248`: `DELETE … WHERE id IN (SELECT id … LIMIT ?)` loop, batch ≤ 1000;
  `id` is the evidence PK — clearer than `rowid`),
  each batch in its own transaction, so a large prune never holds one unbounded transaction.
  Candidate-run selection (guards §5.1) is computed once, up front, inside a read snapshot;
  **per-batch re-check of guard 2 is mandatory, not optional**: before each batch delete,
  re-query the referenced-run set (`SELECT DISTINCT index_taxonomy_updated_by_run_id …`)
  and skip any candidate run that has become referenced since selection.
  **Concurrency refusal (concrete mechanism):** the CLI refuses to run (`--apply` and
  dry-run alike) if either (a) a TCP connection to `127.0.0.1:7070` succeeds (API listening), or
  (b) any `catalog_sync_runs` row has `finished_at IS NULL` with `started_at` within the
  last 2 hours (refresh plausibly active). Documented prerequisite remains: stop the app
  first, consistent with the backup procedure.
- **Audit marker (recurring, not one-shot):** after a successful `--apply`, upsert
  `app_meta` key `taxonomy_evidence_retention_last_run` =
  `{at, ruleVersion:1, keepPerTuple:K, runsPruned:[…], rowsDeleted, dryRun:false}`.
  This mirrors the marker discipline of the repair passes without pretending retention is
  one-shot: the marker records *what was done*, it does not gate future runs.
- **Idempotent:** re-running with the same data deletes 0 rows and updates the audit record.
  No schema migration is required (no new tables/columns; `app_meta` already exists).

### 5.4 FK safety, reconciliation interaction, backup/rollback

- **FK safety:** only child rows (`index_taxonomy_match_evidence`) are deleted; parent
  `catalog_sync_runs` rows remain, so `ON DELETE RESTRICT` is never engaged and no ordering
  hazard exists. Run-row pruning is explicitly **out of scope** for v1 (it would orphan
  `index_taxonomy_updated_by_run_id` labels → `unknown_run` reconciliation issues, and would
  need a deliberate nulling decision — §8).
- **Reconciliation guardrail:** the command snapshots `getTaxonomyLinkReconciliationReport()`
  issue counts before pruning and re-checks after; if `no_matching_evidence` (or any issue
  count) increased, it reports STOP loudly (deletes already committed per-batch cannot be
  rolled back in-process — hence dry-run + backup prerequisites; the after-check is a tripwire
  for guard bugs, and its failure mode is "restore from backup", §5.4). With guards §5.1
  correctly implemented the after-check must be a no-op; the test suite (§6) proves it.
- **Backup prerequisite:** operator takes a closed-folder backup (DB + `data/markethub.key`)
  per `OPERATIONS_BACKUP_AND_RECOVERY.md` §4.2 before `--apply`. A DB-only copy is not a full
  recovery unit.
- **Rollback:** restore the backup. There is no code rollback (no schema change); reverting the
  CLI is `git revert` of one additive command.

### 5.5 Observability and monitoring thresholds

- Emit one structured event per invocation in the established `repair_pass` shape
  (`index.ts:3983-4061`): `{pass:"pruneTaxonomyEvidence", dryRun, keepPerTuple, candidateRuns,
  rowsDeleted, referencedRunsKept, latestEligibleKept}` — same field discipline (counts, no
  payloads, no secrets).
- **Monitoring thresholds (Option C guardrails, log/review only — never auto-action):**
  evidence rows > 50,000, or any single `conflicts_json` > 1 MB, or evidence runs > 30 per
  provider tuple → surface in diagnostics/status and trigger a *review* (which may conclude
  "run the CLI" or "authorize Option B"). Threshold values are owner decisions (§8); the
  defaults above are ~60× current evidence rows and ~5.6× current max `conflicts_json`.

## 6. Test plan (for the implementation task)

Fixture DB (in-memory/temp file, never the live DB) with ≥3 eligible runs per provider, one
ineligible run, one RUNNING run, canonicals referencing the oldest eligible run:

1. Dry-run deletes nothing; candidate list excludes latest-K per tuple, referenced runs, RUNNING.
2. `--apply` deletes exactly the unreferenced superseded runs' evidence; latest-K evidence intact.
3. Referenced-run guard: canonical pointing at oldest run → that run's evidence survives even
   when older than K generations.
4. Idempotency: second `--apply` deletes 0; audit marker updated, not duplicated.
5. Reconciliation report identical before/after (no new `no_matching_evidence`/`unknown_run`).
6. `conflicts_json` byte-identical before/after for every run (verbatim decision untouched);
   existing `owner-remediation.test.ts` §2 suite passes unchanged.
7. FK integrity: `PRAGMA foreign_key_check` clean after prune.
8. Batching: prune of >batch-limit rows completes; interrupted run (simulated failure mid-loop)
   leaves a consistent state (remaining candidates prunable on re-run).

## 7. Risks

- **Guard bug deletes live evidence** → reconciliation `no_matching_evidence` storm; mitigated
  by dry-run default, referenced-run guard, before/after reconciliation tripwire, backup
  prerequisite, and tests §6.3/§6.5.
- **Concurrent refresh during CLI run** → new run becomes latest-eligible mid-prune; mitigated
  by "stop the app first" prerequisite + per-batch referenced re-check (§5.3). Single-owner
  local app makes this an operator-discipline risk, not a race to engineer against heavily.
- **False urgency from the stale 23,965-warning figure** → mitigated by §1.2 re-measurement;
  thresholds in §5.5 are set from measured reality.

## 8. Open owner decisions

1. **K (keep generations):** keep latest 1, 2 (recommended), or 3 eligible runs per
   `(provider, source, scope)` tuple?
2. **Days backstop:** add an "older than N days" conjunct (recommended: none for v1; if added,
   suggest 90 days)? Or pure run-count rule?
3. **Vehicle evolution:** CLI-only for v1 (recommended), or also extend
   `RETENTION_SETTINGS_KEY` with a `TAXONOMY_EVIDENCE` class now?
4. **Run-row pruning:** ever authorize deleting `catalog_sync_runs` rows (with deliberate
   handling of orphaned `index_taxonomy_updated_by_run_id` labels), or keep runs forever
   (recommended for v1)?
5. **Option B trigger:** confirm the §5.5 thresholds (50k evidence rows / 1 MB single
   `conflicts_json`) as the point at which summarization (Option B) gets its own plan?
6. **Migration 0014:** applying the latest-eligible index to the live DB — resolved: already
   applied during the 2026-12-12 API starts (15 journal entries; index present), before retention
   implementation (§4).

### Owner decisions (2026-12-12)

1. **K = 2** eligible runs kept per `(provider, source, scope)` tuple.
2. **Days backstop: none** — pure run-count rule.
3. **Vehicle: explicit operator CLI only** (no settings-driven class in v1).
4. **Run rows: kept indefinitely** — no run-row pruning; `conflicts_json` preserved verbatim.
5. **Review thresholds (trigger review only, never automatic deletion):** 50,000 evidence
   rows; 1 MB per single `conflicts_json`; 30 evidence runs per tuple.
6. **Migration 0014:** applied to the live DB during the 2026-12-12 API starts (journal 15
   entries; `catalog_sync_runs_latest_eligible_idx` present); retention implementation
   re-verified its presence before proceeding.

Implementation was unauthorized at plan time until separate approval; these
decisions established direction only. **Superseded — see Outcome addendum below.**

## Outcome addendum (2026-12-13)

Implementation was subsequently authorized and delivered as the operator CLI
`db:prune-taxonomy-evidence` (`e69866f`): evidence-only pruning, K=2 per
`(provider, source, scope_json)`, dry-run default, `--apply --confirm`
required, per-batch referenced-run re-check, reconciliation tripwire,
`catalog_sync_runs`/`conflicts_json` never touched. Deep-audit hardening
(`1ec20de`): the CLI probes the configured `MARKETHUB_HOST`/`MARKETHUB_PORT`
(wildcards normalized to loopback) instead of hardcoded `127.0.0.1:7070`.
**The CLI has since been run live (2026-12-13): dry-run first, then one
authorized `--apply --confirm` after a verified closed-folder backup
(DB + key) pruned 2 superseded runs / 409 evidence rows with 0
reconciliation issues before and after; run rows and `conflicts_json`
were preserved. Record: `docs/evidence/retention-dry-run-and-apply-2026-12-13.md`.
Further applies require a fresh backup and explicit approval (the CLI
prints but does not verify the backup prerequisite).**

## Appendix — measurement method

Read-only `bun:sqlite` queries against `data/markethub.sqlite` (2026-12-12): evidence counts by
run/provider/outcome (join to `catalog_sync_runs` for status/eligibility/`finished_at`);
`length(CAST(conflicts_json AS BLOB))` totals/maxima by status/provider; `json_array_length` +
`json_each` severity/type distribution for the largest run; provenance counts grouped by
`index_taxonomy_updated_by_run_id`; `PRAGMA page_count/page_size` (85,121 × 4,096 ≈ 348 MB,
freelist 0, WAL). No writes, no `VACUUM`/`ANALYZE`, no schema changes were performed.

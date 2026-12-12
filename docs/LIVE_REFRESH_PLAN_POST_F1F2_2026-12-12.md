# Live refresh plan — post F1a/F2/seed-v2 (2026-12-12)

> **Status:** PLAN ONLY. Execution requires separate approval after plan audit.
> No refresh, API start, or DB write is authorized by this document.

## 1. Objective

Run one live catalog refresh cycle (Upstox, then FYERS — the API startup
sequence) against the post-F1a/F2 database so that:

1. Seed v2's 19 new aliases produce MATCHED taxonomy evidence and link the
   currently unlinked approved underlyings:
   FINNIFTY → `idx-nifty-financial-services`,
   MIDCPNIFTY → `idx-nifty-midcap-select`,
   NIFTYFPI → `idx-nifty-india-fpi-150`,
   QUALITY30 survivor → `idx-nifty100-quality-30`,
   NIFTY200QUALTY30 → `idx-nifty200-quality-30`
   (plus evidence completeness for NIFTY/BANKNIFTY/NIFTYNXT50 forms).
2. The pre-existing NIFTYNXT50 reconciliation issue
   (`no_matching_evidence`, link run = FYERS Dec 12 run with only UNMATCHED
   evidence) clears: the new FYERS run emits MATCHED `symTicker NIFTYNXT50`
   evidence and the link provenance updates to that run.
3. INDEX `identity_key` drift (143/146 token-derived at study time) heals
   opportunistically to symbol form via the F1a merge guards — verified, not
   assumed (see §5).
4. Both providers' masters are current as of execution date (last live
   refreshes: 2026-12-12).

Out of scope: any code change, seed change, manual DB repair, or second
refresh cycle. If anything unexpected occurs, stop and diagnose — do not
force, retry-loop, or patch live.

## 2. Preconditions (verify before starting anything)

Current live state (verified 2026-12-12 post-apply, readonly):

- Seed meta v2 (`sha256:17bd1b34…`), 161 entries / 200 aliases.
- F1a marker `index_identity_variant_merge_f1a` present; both pairs merged
  (survivors carry 2 current mappings each; retired canonicals historical).
- F2 marker `bse_stock_option_cleanup_f2` present; FYERS BSE STOCK_OPTION
  current = 0 (2,390 closed with reason), FYERS BSE INDEX_OPTION current = 3,742.
- Integrity ok, FK 0, duplicate current groups 0, canonicals 99,641,
  contracts 99,263.
- Reconciliation: exactly 1 issue (pre-existing NIFTYNXT50, see §1.2).
- Code HEAD `d064fdb` includes F1b `1dff461`, F1a `dcf3ce6`, F2 `05c597a`,
  QUALITY30 def fix `1e52bd8`, Phase 1 optimizations `bf7900e` (incl. migration
  `0014`), MCP SDK 2.5.0 `a297a87`, Phase 3 `ac78a1f`, and the Stage G standing
  activation `8d4e968` (Upstox streaming + M5 reads live). Confirm
  `git status` clean/ahead-0 before execution; local code is what runs.
- **Migration `0014` is pending on the live DB** (journal has 15 entries;
  live DB applied 14 through `0013`; `catalog_sync_runs_latest_eligible_idx`
  absent). API startup runs `runMigrations()`, so starting the API **will
  apply 0014** (additive composite index, Phase-1-audited) as an expected
  startup side effect — verified in §5.

Preconditions checklist:

- [ ] **Freshness gate (BLOCKING) — exact code logic:** per provider, select the
      latest `COMPLETED` run by `started_at DESC`, then compare
      `istDate(finished_at ?? started_at)` against today's IST date; equal ⇒
      `SKIPPED/ALREADY_REFRESHED_TODAY` (`refresh.ts` freshness check). Both
      providers' latest COMPLETED runs finished 2026-12-12 IST, so earliest
      execution is **2026-12-13 IST** (after 00:00 IST rollover =
      2026-12-12 18:30 UTC). Preflight query (readonly, per provider):
      `SELECT started_at, finished_at FROM catalog_sync_runs WHERE provider=?
      AND status='COMPLETED' ORDER BY started_at DESC LIMIT 1` — eligible iff
      IST date of `finished_at ?? started_at` ≠ today IST. There is no
      manual-refresh bypass endpoint. Note: `FRESHNESS_LOOKUP_FAILED` is
      fail-open in code (refresh proceeds after a DIAGNOSTIC event) — if that
      event is observed, treat the preflight as FAILED: stop and diagnose,
      do not mistake it for a successful freshness check.
- [ ] API not running (nothing listening on 7070).
- [ ] Fresh backup taken (§3.1) and integrity-verified.
- [ ] Working tree clean except known untracked files
      (`docs/MAPPING_HISTORY_*V7–V10`, `tmp_dbcheck5.ts`, `typecheck_out.txt`).
- [ ] No other process holds the DB (single-instance assumption).

## 3. Execution

### 3.1 Backup (post-F1a/F2 state — distinct from pre-F1F2 backup)

VACUUM INTO a new timestamped copy under
`D:\Coding\OpenCode\user\tmp\opencode\markethub-backup-pre-refresh-2026-12-12.sqlite`
(readonly connection; verify `integrity_check = ok` and canonical count on the
copy). This is the rollback point for the refresh (§6).

### 3.2 Start API (triggers startup refresh sequence)

`bun run dev:api` in a background shell. Expected startup sequence (observed
2026-12-12): DB ready → migrations (pending `0014` applies) / repair passes
skip via markers → listening
→ ownership RESUME/RESERVED → refreshes → `catalog_master_refresh`
REFRESHED/COMPLETED log per provider. Both providers are kicked off at
startup and serialized by the child-manager queue + executor chain (observed
Upstox first) — not a hard-coded sequential loop.
**Startup side effects (acknowledge at execution approval):** starting the API
starts **both** live streaming drivers (Upstox live under the Stage G standing
activation `8d4e968` with the saved analytics token; FYERS live-composed with
its stale daily token — expected auth errors only) plus the streaming
coordinator and the live M5 read services (on-demand/futures-chain) —
possible credential/network/stream activity unrelated to the catalog refresh.
Startup also applies pending migration `0014` (additive index) via
`runMigrations()`. This matches how the 2026-12-12 refreshes were executed,
except Upstox is now live-standing rather than locked.
If `SKIPPED/ALREADY_REFRESHED_TODAY` is observed for either provider, the
freshness precondition was violated: stop, do not retry same IST day. If
`FRESHNESS_LOOKUP_FAILED` (DIAGNOSTIC) is observed, treat preflight as failed:
stop and diagnose — fail-open proceed is not a successful freshness check.
Reference durations: Upstox ≈ 2 min, FYERS ≈ 3–4 min. Budget 15 minutes total.

### 3.3 Monitor (do not kill early)

Poll `catalog_sync_runs` (readonly) every ~60 s for the two new runs
(started_at > execution start). **Do not stop the API until both runs reach
`COMPLETED`** — stopping mid-FYERS-run previously left a fenced run that
resumed on next start; avoidable confusion. If a run ends `FAILED`, stop,
preserve the run row + API logs, and diagnose (§6) — do not restart blindly.

### 3.4 Pre-stop API spot-checks (while API is up)

- `GET /api/catalog/search?text=FINNIFTY&category=INDEX` → 1 result,
  `indexFamily=SECTORAL`.
- `GET /api/catalog/search?text=MIDCPNIFTY&category=INDEX` → `BROAD_MARKET`.
- `GET /api/catalog/search?text=AXISBANK&category=STOCK_OPTION` → BSE rows
  absent by default; with `&includeUnmapped=true` → BSE stock options present
  (history), NSE options present either way.

### 3.5 Stop API

Stop the process listening on 7070 only after §3.3 completion and §3.4 checks.
Confirm nothing is left running.

## 4. Preservation

Export both new run reports (full `counts_json` + `conflicts_json` verbatim,
with sha256/length) to
`D:\Coding\OpenCode\user\tmp\opencode\post-refresh-reports-<date>.json`,
following the 2026-12-12 pattern. Preserve API log excerpts for both refresh
outcomes in the same folder.

## 5. Post-refresh verification (readonly audit checklist)

All must pass; any failure = halt and diagnose before any further operation.

1. **Runs:** latest UPSTOX and FYERS runs `COMPLETED`/`COMPLETE`, error null,
   taxonomy-evidence eligible, snapshot hash present. Record counts
   (received/upserted/retirements/conflicts by type+field).
2. **Integrity:** `integrity_check = ok`, FK violations 0, duplicate current
   mapping groups 0. Migration `0014` applied during startup: journal count
   15 and `catalog_sync_runs_latest_eligible_idx` present in `sqlite_master`.
3. **Taxonomy links:** FINNIFTY, MIDCPNIFTY, NIFTYFPI, QUALITY30 survivor,
   NIFTY200QUALTY30 linked to the §1.1 entries with provenance = new runs;
   MIDCAP50 survivor link retained; retired canonicals still unlinked.
4. **Reconciliation:** `getTaxonomyLinkReconciliationReport` → **0 issues**
   (NIFTYNXT50 cleared: the new FYERS run emits MATCHED `symTicker NIFTYNXT50`
   evidence and the apply SET path updates the link provenance to the new run).
   Any other issue = failure.
5. **Evidence:** MATCHED rows exist for the new alias forms on the new runs
   (FYERS symTicker FINNIFTY/MIDCPNIFTY/NIFTYFPI150/NIFTYQUALITY30/
   NIFTY200QUALTY30/NIFTYNXT50; UPSTOX trading_symbol/name forms).
6. **Mapping identity:** MIDCAP50 + QUALITY30 survivors still exactly
   2 current mappings each; retired canonicals gained no new mappings;
   transitions total still 132 (no new IDENTITY_MERGE rows; no
   AMBIGUOUS_IDENTITY conflicts in run conflicts).
7. **F2 stability:** FYERS BSE STOCK_OPTION current still 0 (refresh must not
   resurrect out-of-scope mappings — importer scope + coverage exclusion);
   FYERS BSE INDEX_OPTION (SENSEX) current ≈ 3,742 (master drift allowed,
   explain any delta > 0 by expiry/new strikes).
8. **Derivative integrity:** contracts == derivative canonicals; 0 expired
   contracts with a current mapping; 0 orphan contracts/underlyings.
9. **Tick normalization:** UPSTOX-sourced contracts show only plausible rupee
   ticks (0.05/0.01 dominant; no 25/50/100 paise residue); null/non-positive 0.
10. **Identity healing (informational):** count INDEX rows whose
    `identity_key` CODE suffix ≠ `canonical_id` suffix — expect a large drop
    from 143; report the number, investigate any *increase* or collision.
    The 2 retired canonicals keep `retired|…` identity keys by design and are
    counted/excluded explicitly in this metric.

## 6. Failure handling / rollback

- **Refresh run FAILED / AMBIGUOUS_IDENTITY / validation STOP:** stop API,
  preserve logs + run rows, diagnose readonly. Refresh transactions roll back
  per-run (previous FAILED runs left no partial state); F1a/F2 markers remain
  applied (they are already committed history — do not attempt to undo them
  without a separate reviewed plan).
- **Post-refresh verification failure (§5):** stop API (already stopped),
  copy the §3.1 backup over `data/markethub.sqlite`, delete
  `data/markethub.sqlite-wal` and `data/markethub.sqlite-shm` if present,
  then verify integrity + counts on the restored file, and report.
  Restore is itself a live write — execute only on verification failure and
  report immediately.
- **API fails to start:** do not loop-restart; capture logs, check port/process
  state, diagnose.

## 7. Approvals

- Plan audit: required before execution (independent, read-only).
- Execution: separate explicit approval after plan audit READY.
- Any deviation during execution (extra refresh, manual repair, restore):
  stop and re-approve.

## Outcome (executed 2026-12-13 IST — PASS)

Executed under owner conditional GO (after 00:00 IST Dec 13) at HEAD `fb82c9b`:
preflight exact-logic PASS (both providers eligible), verified backup taken,
single API start (migration `0014` already applied during earlier Stage G
starts; journal 15 + index present), UPSTOX `eeb179cf` COMPLETED
18:32:38→18:36:21Z and FYERS `2e350440` COMPLETED 18:36:34→18:39:50Z, both
0 conflicts / 0 retirements / taxonomy-eligible (identical snapshot hash).
Pre-stop spot-checks PASS (FINNIFTY SECTORAL, MIDCPNIFTY BROAD_MARKET,
AXISBANK default BSE=0 vs includeUnmapped BSE present). §5 verification all
pass: reconciliation **0 issues**, identity drift **139 → 0** (excl. retired),
F2 stability intact, derivative/tick integrity exact. Evidence preserved in
`docs/evidence/` (reports, raw verification output, closeout addendum);
independent audit closed PASS on that evidence. API stopped after checks.

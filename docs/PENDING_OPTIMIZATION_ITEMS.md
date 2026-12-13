# Pending optimization items (index taxonomy / catalogue)

> **Status:** Mixed (updated 2026-12-13) — items 1, 2b, 4, 5 implemented; item 3 implemented as CLI (not yet run live); item 6 instrumented and measuring; item 7 deferred with rationale; item 2 STOP/DEFERRED by owner decision. Originally recorded 2026-12-12 from the full independent audit of `develop` @ `e419de7` + working tree.
> No code change is authorized by this document.

| # | Item | Where | Why | Effort / risk | Status (2026-12-13) |
|---|---|---|---|---|---|
| 1 | Replace the catalog-search N+1 with one `LEFT JOIN` | `packages/database/src/repositories/catalog.ts` (search, ~:834-840) | One `derivative_contracts` query per returned row (up to ~100 per page) becomes 1 | Small / low | **Done** (`bf7900e`, Phase 1) |
| 2b | Composite index for the latest eligible taxonomy run | `getLatestEligibleTaxonomyRun`, `catalog.ts:~629-649` | Sync runs grow without bound; add `(provider, source, status, completeness, taxonomy_evidence_eligible, finished_at DESC)` | Small / low | **Done** (migration `0014`, `bf7900e`) |
| 4 | Use the full unique tuple for seed alias lookups | `packages/database/src/taxonomy-seed.ts:~442-448` | Query by `normalized_alias` alone cannot use the 5-column unique index (scan per alias) | Small / low | **Done** (`bf7900e`, Phase 1) |
| 3 | Retention for evidence and sync-run diagnostics | `index_taxonomy_match_evidence`, `catalog_sync_runs.conflicts_json` | Evidence grows ~400 rows per refresh forever; one run stored 23,965 warnings as multi-MB JSON. Keep last N runs; store counts + ERROR details | Medium / medium | **CLI implemented** (`e69866f`, K=2 evidence-only, dry-run default); **not yet run live** — `--apply` disabled pending dry-run review + probe hardening (`1ec20de`) |
| 2 | Fast text search (FTS5 or lowercase indexed column) | search text predicate, `catalog.ts:~802-807` | `lower(col) LIKE '%…%'` scans ~99k rows | Medium / medium (schema + backfill) | **STOP/DEFERRED** by owner decision 2026-12-12 (broader Unicode folding rejected; LIKE untouched) |
| 5 | Cache the startup stale-embed check | `packages/database/src/index.ts:~669-685` | Scan of all contracts on every startup even when clean; key a marker on max `canonical_instruments.updated_at` or short-circuit on the dangling-root query | Small / low | **Done** (`ac78a1f`, Phase 3; fingerprint cache with documented residual collision risk) |
| 7 | Reuse the loaded canonical map in the 0012 pass | `packages/database/src/index.ts` (0012 companion) | One-time per-code `LIKE` scans; acceptable, but avoidable | Small / low | **Deferred** (`ac78a1f` rationale: one-time migration-time pass, acceptable cost) |
| 6 | Measure the Upstox retirement-evidence build | `packages/market-core/src/sync/upstox-master.ts:~812-876` | Runs over ~137k raw rows every refresh even with no collisions; linear and small vs the ~90s apply - measure first, then skip when there are no current mappings | Needs measurement | **Instrumented** (`0548bce`); measuring over future refreshes — revisit lazy-build only if sustained >5% of end-to-end refresh |

**Suggested order:** 1, 2b, 4, 3, then 5/6/7. Items 2 and 3 deserve their own reviewed plan. (Historical suggestion; statuses above supersede it.)

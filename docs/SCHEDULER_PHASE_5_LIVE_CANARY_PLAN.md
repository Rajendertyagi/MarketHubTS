# Historical Scheduler — Phase 5 Live Canary Plan (DRAFT — approval required)

> **Status:** EXECUTED 2026-12-16 — **SUCCESS** (see [`evidence/scheduler-phase5-canary-2026-12-16.md`](evidence/scheduler-phase5-canary-2026-12-16.md)). Owner approved execution + bounded pre-seed on 2026-12-15; provider selection amended to always-query-both (merge-all) on 2026-12-16 before tick 2. Scheduler disabled again after the canary; widening requires a new authorization. Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md); prep outcome: [`SCHEDULER_PHASE_5_PREP_OUTCOME_2026-12-15.md`](SCHEDULER_PHASE_5_PREP_OUTCOME_2026-12-15.md).

## Purpose

Prove scheduled incremental sync works live against real providers with a deliberately tiny blast radius, then decide — on evidence — whether to widen. The canary exercises the full production path: scheduled enqueue → runner → shared rate gate → provider fetch → atomic chunk commit → cursor checkpoint.

## Preconditions (all must hold before execution)

1. **Owner approval** of this plan (explicit go, recorded in the execution evidence).
2. **Fresh FYERS login the same IST day** (token expires 06:30 IST daily) and API restart so the streaming/REST drivers hold the new token. Upstox token validated (currently to 2027-10-12).
3. **Verified backup** of the live database taken immediately before the canary (closed-folder copy, SHA-256 recorded).
4. **Market open** (weekday, within 09:15–15:30 IST session) so scheduled enqueues and completed-candle boundaries behave as designed; no holiday-empty assumptions.
5. Scheduler currently OFF; canary enables it only for the bounded scope below, then disables it again.
6. **Each canary canonical ID already has stored `5m` candles** (verified read-only before execution). A brand-new config has neither `latestStoredMs` nor a cursor floor, so `planIncrementalRange` returns `INITIAL_BACKFILL_REQUIRED` and the job pauses without fetching — with backfill excluded, a fresh instrument would make the canary a no-op. If no stored `5m` candles exist, a separately authorized pre-seed/initial backfill is required first.
7. **No other enabled sync configs exist** (verified read-only). Enabling scheduled enqueue fires `enqueueDue` for *every* enabled config, so any pre-existing enabled config would silently widen the blast radius beyond the canary scope.
8. Provider credential/status validation passes for both providers, and no catalog refresh is running or reserved (write permit IDLE).

## Canary scope (bounded)

| Dimension | Canary bound |
|---|---|
| Instruments | 2 canonical IDs with ACTIVE mappings on both providers (e.g. NIFTY index + one liquid equity) |
| Intervals | `5m` only |
| Configs | 2 new sync configs, `everyMinutes: 60`, enabled only for the canary window |
| Duration | ≤ 2 hours of market time, ≤ 3 scheduled ticks per config |
| Providers | Both eligible, **always queried (merge-all)**; no provider pinning. `fetchChunk` loops every selected provider, merges candles (first-write-wins per timestamp), and records genuine value disagreements as conflicts — cross-provider fill and data-quality evidence by design (owner decision 2026-12-16, superseding the earlier fallback-only assumption) |
| Backfill | **None.** No manual backfill jobs during the canary (separate authorization) |
| Expired contracts | **Excluded** (expired availability windows undecided; FYERS expired intraday stays OFF) |

Expected physical requests: 2 provider calls per config per tick (merge-all) × 2 configs × ≤3 ticks ≈ 12 planned fetches (adapter retries can multiply physical attempts up to ~3× per fetch — still far inside free-tier caps: FYERS 500/day, Upstox 200/30 min per bucket, backfill cap untouched). Per-job `providerRequests` counts provider IDs tried, not physical retry attempts; reconcile against the read-only gate-state inspection.

## Execution sequence

1. Record pre-canary state: scheduler OFF, job counts by status, gate state validity, DB backup hash.
2. Create the 2 canary sync configs via WebUI/API (local-owner), schedule `everyMinutes: 60`.
3. Enable scheduled enqueue (`PUT /api/historical/scheduler {enabled:true}`) — note: enqueue gate only, not a kill switch.
4. Observe ≥ 2 scheduled ticks per config: jobs claimed, chunks fetched, candles persisted, cursor advanced, notes/outcomes recorded.
5. Verify per tick: provider outcomes sane (no AUTH/TRANSIENT storms), gate accounting consistent (see observability note below), no duplicate/conflicting candles, coverage gaps only where honestly reported.
6. Disable scheduled enqueue; disable/delete canary configs (or leave disabled — owner choice recorded). Note: disabling the enqueue gate does **not** cancel an already queued/running job (it is not a kill switch) — confirm no canary job remains QUEUED/RUNNING before declaring the canary over.
7. Record post-canary state and evidence (job views, gate counters, candle counts, any UNAVAILABLE notes).

## Abort / rollback criteria (stop immediately, disable enqueue)

- Any AUTH failure storm, entitlement surprise, or provider block/cooldown triggered.
- Gate accounting diverging from observed physical requests (per-job `providerRequests`/outcomes vs the read-only `app_meta` gate-state inspection declared below).
- Duplicate/conflicting candle writes, cursor regressions, or checkpoint failures.
- Any write-lock contention beyond brief `CATALOG_WRITE_BUSY` retries.
- Rollback = disable enqueue + disable canary configs; data written so far is canonical and retained (no deletion); DB backup exists if a restore is ever needed (separate authorization).

## Success criteria (all required to widen)

- ≥ 2 clean scheduled ticks per config with cursor advancement and persisted candles.
- Zero fabricated candles; UNAVAILABLE/EMPTY outcomes honest and explained.
- Gate accounting consistent (per-job counters reconcile with the gate-state inspection); no cap pressure (≤ 5% of daily caps consumed).
- No operator intervention beyond the planned enable/disable.

## Post-canary decision

Owner reviews the evidence record and chooses: (a) widen scheduled sync (more instruments/intervals, still free-tier bounded), (b) extend canary, or (c) stop and keep scheduler OFF. Widening beyond canary scope is a new authorization, not implied by canary success.

## Explicitly out of scope

Bulk backfill, expired-contract scheduling, snapshot capture scheduling, availability-window changes for expired intervals, any Prime/Plus enablement, any budget increase (FYERS expired-intraday budget stays ≤ 10 and OFF).

## Observability note (gate counters)

`GET /api/historical/scheduler` exposes only `enabled`, `jobsByStatus`, `stateValid`, and `backfillCap.remainingByProvider` — raw gate counters are not on any API/WebUI surface. The canary therefore declares a **read-only `app_meta` inspection** of `historical_scheduler_state.<provider>` (FYERS/UPSTOX) before/after, reconciled against per-job `providerRequests` and provider outcomes in the job views. No writes via this inspection.

## Evidence record

Execution writes `docs/evidence/scheduler-phase5-canary-<date>.md` containing: pre/post scheduler status, canary config IDs + JSON, per-job runIds with final cursor/counters/outcomes (`providersTriedJson`, `unavailableJson`, `consecutiveEmpty`), provider status snapshots, gate-counter inspection method + values, backup hash, final scheduler-OFF confirmation, and the abort/success verdict. `PROJECT_STATUS.md` is updated to match. The canary is executed once, properly planned — no exploratory live calls outside this sequence.

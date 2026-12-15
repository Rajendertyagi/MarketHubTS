# Historical Scheduler — Phase 5 Live Canary Plan (DRAFT — approval required)

> **Status:** DRAFT for owner approval. **Phase 5 live activation is NOT APPROVED by this document.** `historical_scheduler_enabled` remains **OFF** until the owner explicitly approves execution of this plan. No live provider calls, DB writes, or scheduler enablement are authorized here. Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md); prep outcome: [`SCHEDULER_PHASE_5_PREP_OUTCOME_2026-12-15.md`](SCHEDULER_PHASE_5_PREP_OUTCOME_2026-12-15.md).

## Purpose

Prove scheduled incremental sync works live against real providers with a deliberately tiny blast radius, then decide — on evidence — whether to widen. The canary exercises the full production path: scheduled enqueue → runner → shared rate gate → provider fetch → atomic chunk commit → cursor checkpoint.

## Preconditions (all must hold before execution)

1. **Owner approval** of this plan (explicit go, recorded in the execution evidence).
2. **Fresh FYERS login the same IST day** (token expires 06:30 IST daily) and API restart so the streaming/REST drivers hold the new token. Upstox token validated (currently to 2027-10-12).
3. **Verified backup** of the live database taken immediately before the canary (closed-folder copy, SHA-256 recorded).
4. **Market open** (weekday, within 09:15–15:30 IST session) so scheduled enqueues and completed-candle boundaries behave as designed; no holiday-empty assumptions.
5. Scheduler currently OFF; canary enables it only for the bounded scope below, then disables it again.

## Canary scope (bounded)

| Dimension | Canary bound |
|---|---|
| Instruments | 2 canonical IDs with ACTIVE mappings on both providers (e.g. NIFTY index + one liquid equity) |
| Intervals | `5m` only |
| Configs | 2 new sync configs, `everyMinutes: 60`, enabled only for the canary window |
| Duration | ≤ 2 hours of market time, ≤ 3 scheduled ticks per config |
| Providers | Both, via existing deterministic fallback; no provider pinning |
| Backfill | **None.** No manual backfill jobs during the canary (separate authorization) |
| Expired contracts | **Excluded** (expired availability windows undecided; FYERS expired intraday stays OFF) |

Expected physical requests: ≤ 3 ticks × 2 configs × 2 providers ≈ 12, far inside free-tier caps (FYERS 500/day, Upstox 200/30 min per bucket, backfill cap untouched).

## Execution sequence

1. Record pre-canary state: scheduler OFF, job counts by status, gate state validity, DB backup hash.
2. Create the 2 canary sync configs via WebUI/API (local-owner), schedule `everyMinutes: 60`.
3. Enable scheduled enqueue (`PUT /api/historical/scheduler {enabled:true}`) — note: enqueue gate only, not a kill switch.
4. Observe ≥ 2 scheduled ticks per config: jobs claimed, chunks fetched, candles persisted, cursor advanced, notes/outcomes recorded.
5. Verify per tick: provider outcomes sane (no AUTH/TRANSIENT storms), rate-gate counters incremented once per physical attempt, no duplicate/conflicting candles, coverage gaps only where honestly reported.
6. Disable scheduled enqueue; disable/delete canary configs (or leave disabled — owner choice recorded).
7. Record post-canary state and evidence (job views, gate counters, candle counts, any UNAVAILABLE notes).

## Abort / rollback criteria (stop immediately, disable enqueue)

- Any AUTH failure storm, entitlement surprise, or provider block/cooldown triggered.
- Rate-gate counters diverging from observed physical requests.
- Duplicate/conflicting candle writes, cursor regressions, or checkpoint failures.
- Any write-lock contention beyond brief `CATALOG_WRITE_BUSY` retries.
- Rollback = disable enqueue + disable canary configs; data written so far is canonical and retained (no deletion); DB backup exists if a restore is ever needed (separate authorization).

## Success criteria (all required to widen)

- ≥ 2 clean scheduled ticks per config with cursor advancement and persisted candles.
- Zero fabricated candles; UNAVAILABLE/EMPTY outcomes honest and explained.
- Gate accounting exact; no cap pressure (≤ 5% of daily caps consumed).
- No operator intervention beyond the planned enable/disable.

## Post-canary decision

Owner reviews the evidence record and chooses: (a) widen scheduled sync (more instruments/intervals, still free-tier bounded), (b) extend canary, or (c) stop and keep scheduler OFF. Widening beyond canary scope is a new authorization, not implied by canary success.

## Explicitly out of scope

Bulk backfill, expired-contract scheduling, snapshot capture scheduling, availability-window changes for expired intervals, any Prime/Plus enablement, any budget increase (FYERS expired-intraday budget stays ≤ 10 and OFF).

## Evidence record

Execution writes `docs/evidence/scheduler-phase5-canary-<date>.md` (pre/post state, per-tick job views, gate counters, backup hash, abort/success verdict) and updates `PROJECT_STATUS.md`. The canary is executed once, properly planned — no exploratory live calls outside this sequence.

# Phase 4 Outcome Record — Historical Scheduler & Backfill (scheduled-execution readiness)

> **Status:** Phase 4 COMPLETE (scheduled-execution readiness). Independent audit at `cdff5a6` returned **READY**, all findings P3 (2026-12-14). **Live activation did NOT occur.** Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md) §7 Phase 4 and §17 R6g. This record authorizes nothing; Phase 5 (live canary) needs separate approval.

## Delivered

| WP | Commit | Content |
|---|---|---|
| R6g | `a7523f2` | Interactive-first admission with bounded aging (default 60 s, injectable clock), replacing the FIFO bucket lock; bucket exclusive through assess/wait/record/dispatch, released in `finally` |
| 4-surface | `cdff5a6` | `GET /api/historical/scheduler` (enabled flag, jobs by status, per-provider backfill cap remaining, gate-state validity) and local-owner `PUT` toggle (strict schema, write-busy guarded); repository `countsByStatus` |
| 4-lifecycle | `cdff5a6` | Runner start = immediate tick + timer; stop drains an in-flight tick before resolving; tick single-flight |
| 4-final | `<final>` | Permanent `POST /api/historical/scheduler/reset-budget` (local-owner recovery for corrupt gate state), shared setting-key constant, status `stateValid`, discriminating lifecycle test, strict-schema/counts coverage, this record |

## Scheduler setting

`historical_scheduler_enabled` (`app_meta`, WebUI/local-owner, default OFF) gates **new scheduled incremental enqueues**. It is an enqueue gate, **not a kill switch**: disabling it does not cancel an already-queued scheduled job (manual and backfill jobs always run while the worker runs).

## Audit (cdff5a6) dispositions

| Finding (P3) | Disposition |
|---|---|
| Lifecycle stop test not discriminating | **Fixed**: in-flight tick aborted by stop, asserted INTERRUPTED after drain. |
| Surface test gaps | **Fixed**: strict extra-field and non-boolean rejection, non-empty counts, corrupt-state + reset recovery. |
| Enable switch is API-only | **Explicit deferral**: the WebUI scheduler switch is not implemented; scheduled execution stays OFF by default and activation requires owner action. Tracked for the Phase 5 preparation. |
| Missing owner reset route | **Fixed**: `POST /api/historical/scheduler/reset-budget`. |
| Duplicated setting key | **Fixed**: one exported `HISTORICAL_SCHEDULER_ENABLED_KEY`. |
| Corrupt gate state hidden in status | **Fixed**: `stateValid` flag. |
| No Phase 4 outcome record | **This record.** |
| `flushPending`/job `prune` never invoked in production | **Tracked**: natural home is the runner tick; pre-existing, not introduced by Phase 4. |
| Disabling does not cancel queued scheduled jobs | **Documented above** before activation. |

## Post-outcome audit (2026-12-14, second independent round) and dispositions

A further independent audit of `a306533` returned Phase 3/4 NOT READY with 3 P1s. All are fixed (this commit range):

| Finding | Disposition |
|---|---|
| P1 reset-budget cleared valid counters/windows for both providers | **Fixed**: resets ONLY a provider whose persisted state is unparseable; valid state untouched; 409 when nothing is corrupt; tested both cases. |
| P1 a later provider's deferral discarded an earlier provider's fetched candles | **Fixed**: the service records the provider as `DEFERRED` and continues; the runner checkpoints when rows persisted and pauses `RATE_LIMITED` (no empty increment, no cursor move) for a zero-data chunk with any deferral; regression tests. |
| P1 interactive requests bypassed spacing while persistence was busy | **Fixed**: an in-memory shadow state carries unpersisted requests, so spacing still applies; test with continuous save failure. |
| P2 FYERS `X-Retry-After-Ms` ignored | **Fixed**: Retry-After first, then the millisecond header (retry logic + cooldown); tested independently and together. |
| P2 FYERS adapter candle boundary used IST midnight | **Fixed**: the adapter uses the same IST session grid as the scheduler; existing boundary tests updated to session semantics. |
| P2 preview ignored fallback-provider caps | **Fixed**: caps are computed over every eligible provider the runtime may try. |
| P2 availability windows warned, not enforced at runtime | **Tracked**: still warning-only; needs an explicit runtime availability policy (owner decision) before activation. |
| P2 operator UI incomplete (provider selector, cursor/counters, job detail, API evidence fields, preview detail parsing) | **Tracked**: UI work for the activation preparation. |
| P2 gate queue/spacing wait not abort-aware | **Fixed**: admission and spacing waits observe the request signal; queued requests abort without dispatch or budget consumption; tested. |
| Operational: job `prune()` and gate `flushPending()` never invoked; enqueue gate failed open when the callback was absent | **Fixed**: runner `onTick` flushes gate counts and prunes job history; absent `scheduledEnqueueEnabled` now means OFF. |

## Gates retained

Scheduled enqueue OFF by default; no live canary/backfill run; FYERS expired intraday OFF; Upstox expired Plus-denied; free-tier decision unchanged. **Live activation remains a separate Phase 5 authorization.**

## Closure addendum (2026-12-14, after P2 re-audit fix at `a24a69c`)

Phases 1–4 of the Historical Scheduler & Backfill plan are **complete** (offline implementation, independently audited per phase). Two post-outcome P2 rounds were fixed and re-audited before this closure:

| Commit | Fix |
|---|---|
| `5f02d09` | Phase 3/4 re-audit P2/P3: fresh-shadow flush, guarded `onTick`, pause precedence (AUTH/TRANSIENT over DEFERRED). |
| `8cc0b5c` | Shadow IST-day rollover (previous day's counters discarded, absolute window timestamps still merged) and explicit `SessionProfile` (cash 09:15–15:30, F&O 09:15–15:45 since 2026-12-07, expiring index derivatives 15:30) threaded through the schedule helpers, runner and FYERS adapter. |
| `7462a0a` | Production wiring of the catalog-derived session profile (`catalogSessionSource` at the composition root), sentinel-resume session use, index-only 15:30 exception, contract/adapter hint clamping to 930–945. |
| `a24a69c` | FYERS completed-candle clamp at/after session close: completion is judged against `lastCompletedCandleStart`, so a request ending exactly at the last completed candle (cash 15:29, F&O 15:44, expiring-index 15:29) is no longer reduced by one interval. Regression tests at/after close, exactly-at-close, and for a non-dividing 20m interval; rollover test also asserts day-1 rolling-window timestamps survive the IST-day change. |

Independent re-audit of `a24a69c` (`opencode/subq-savant-1.4-free#max`, read-only): **READY** — P2 genuinely fixed, during-session clamps and period intervals preserved, corrected tests honest, no new defect. Verification at `a24a69c`: full suite **2202 pass / 0 fail**, typechecks clean, CI run 49344669315 green.

**Remaining non-blocking P3s (tracked, do not block closure):**

- The sentinel-resume session change has no dedicated regression test (logic verified by inspection).
- Pre-existing edge, unchanged by `a24a69c`: a *future* `range_to` aligned exactly to a candle start after close still clamps to `nowStart − step`, which can omit the final candle; the reopened case (`toMs == lastCompletedCandleStart`) is fixed.
- Tracked from earlier rounds: runtime availability-window enforcement is warning-only; operator UI completeness (provider selector, job detail view, API evidence fields); WebUI scheduler switch not implemented.

**Phase 5 gate (explicit):** Phase 5 (live canary / provider-backed activation) is **NOT APPROVED**. `historical_scheduler_enabled` remains **OFF** by default. Free-tier limits are unchanged (FYERS Standard 500/day + 1.3 s spacing, expired intraday OFF, no Prime attestation, budget never above 10; Upstox 200/30 min per bucket + 1 s, expired history Plus-denied). No live provider calls, DB writes, or scheduler activation were performed for this closure; activation requires a separate owner authorization.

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

## Gates retained

Scheduled enqueue OFF by default; no live canary/backfill run; FYERS expired intraday OFF; Upstox expired Plus-denied; free-tier decision unchanged. **Live activation remains a separate Phase 5 authorization.**

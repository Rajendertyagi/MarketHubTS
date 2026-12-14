# Phase 3 Outcome Record — Historical Scheduler & Backfill

> **Status:** Phase 3 COMPLETE. Independent audit at `c5fc017` returned **READY** with minor findings only (2026-12-14). Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md) §7 Phase 3. This record authorizes nothing; Phase 4 needs its own approval.

## Delivered

| WP | Commit | Content |
|---|---|---|
| 3a | `f0d96f3` | Pure `previewBackfill`: eligible providers (deterministic order), common-safe chunk estimate, per-provider backfill cap remaining, documented availability-window warnings, typed refusals |
| 3b | `f0d96f3` | Local-owner operations: `PUT` schedule editor (validates `{everyMinutes}`, null = unscheduled), jobs list/detail, backfill preview + start (preview re-run; 409 when unserviceable; immutable snapshot), cancel/resume |
| 3c | `c5fc017` | WebUI: schedule editor, backfill form with preview/start, jobs list with cancel/resume (bounded subagent task; 64 web tests) |
| 3d | `c5fc017` | Worker composed at the API root: starts after the listener, drains first on shutdown, scheduled enqueue OFF by default, `BACKFILL` request context |
| 3-audit | `<final>` | Audit minors: preview IST-day rollover, per-provider cap, pinned-provider refusal, estimate note, immediate startup tick, runner stop on startup-failure drain, outcome record |

## Operational setting

`historical_scheduler_enabled` (`app_meta`, WebUI/local-owner setting): when `"true"`, the runner enqueues scheduled incremental jobs for configs with a valid `{everyMinutes}` schedule. Default OFF. Manual and backfill jobs always execute while the worker runs. Scheduled execution stays OFF until the Phase 4 audit and owner activation.

## Independent audit (c5fc017) and dispositions

Verdict READY; no blocking findings. Minor findings:

| Finding | Disposition |
|---|---|
| Preview cap read ignored IST-day rollover | **Fixed** (`rollRateGateDay` before reading). |
| Preview cap was provider-pessimistic (min limit − max attempts) | **Addressed**: per-provider remaining reported (`backfillCapByProvider`) and the refusal names the exhausted provider; the refusal stays conservative (auditor's `min_p` rule). |
| Preview ignored a pinned provider without a mapping | **Fixed**: pinned provider must be eligible, else refused. |
| `estimatedRequests` can understate physical attempts | **Labelled** (`estimateNote`); the gate remains the authority. |
| Job view lacks provider evidence / counts / cursor, no detail view | **Tracked** for the Phase 4 UI work (contract extension + detail view). |
| No provider selector in the backfill form | **Tracked** (Phase 4 UI). |
| No lease renewal during a long chunk | **Tracked** (Phase 3 residual; lease-owner checkpoint guard prevents double advance). |
| Startup stale recovery waited one tick | **Fixed**: one immediate tick on `start()`. |
| `drainStartupFailure` did not stop the runner | **Fixed**. |
| Cancel requested on a RUNNING job that then crashes recovers as INTERRUPTED | **Accepted** durable semantics: Resume is explicit and clears the pending cancel. |
| Test gaps (real SQLite repo + runner end-to-end, mid-flight cancel re-read, gate-ON path, BACKFILL 100-cap through the runtime gate, no job-row render test) | **Tracked backlog** for the Phase 4 integration tests. |

## Gates retained

Scheduled historical execution is OFF by default; no live backfill was run; FYERS expired intraday stays OFF; Upstox expired stays Plus-denied; free-tier decision unchanged. **R6g (interactive-first queue with aging) remains a mandatory Phase 4 activation gate.**

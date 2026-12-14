# Phase 5 Preparation Outcome Record — Historical Scheduler & Backfill (offline only)

> **Status:** Phase 5 preparation COMPLETE (offline). All work packages independently audited **READY** (2026-12-14/15). **Live activation did NOT occur and remains NOT APPROVED.** Governing plan: [`SCHEDULER_PHASE_5_PREP_PLAN.md`](SCHEDULER_PHASE_5_PREP_PLAN.md). This record authorizes nothing; Phase 5 (live canary) needs separate owner approval.

## Delivered

| WP | Commit(s) | Content |
|---|---|---|
| Plan | `e69efc5`, `ce20f1b` | Prep plan (WP5P-1..5), audit advisories folded in (DEFERRED trap, default-OFF/enqueue-gate copy checks). |
| WP5P-1 | `c96f387` | P3 test gaps: sentinel-resume regression test (F&O grid `toMs`); FYERS future-`range_to` clamp anchored on `lastCompletedCandleStart`. |
| WP5P-2 | `8e8720f`, `3e34408` | Runtime availability enforcement (owner decision **option B**): scheduled/backfill fetches clamp to documented availability or record `DATE_LIMIT`/`PERMANENT` without consuming attempts (never `DEFERRED` for fixed ranges); interactive on-demand stays warn-only; expired requests warn-only pending a separate decision; boundary-equality tests. |
| WP5P-3 | `3f14379` | WebUI scheduler section over the existing API surface: enabled state (default OFF), jobs by status, per-provider backfill cap remaining, corrupt-state warning + reset-budget recovery; enqueue-gate-not-kill-switch copy. |
| WP5P-4 (+5) | `1e320c4` | Operator UI: backfill provider selector (Any/FYERS/UPSTOX) with preview invalidation; expandable job detail view (cursor, counters, providers tried, unavailable evidence, timestamps); additive evidence fields (`consecutiveEmpty`, `providersTriedJson`, `unavailableJson`) on the job-view contract; shared `historicalSchedulerBudgetResetSchema`; toggle busy-race fix. |

## Verification

Per WP: targeted tests, full suite, `typecheck`, `typecheck:tests`, CI green on `develop`, independent read-only audit READY before the next WP. Final state at `1e320c4`: full suite **2220 pass / 0 fail**, typechecks clean, CI run 49361195938 green.

## Remaining non-blocking P3s (tracked)

- WP5P-2: no-mapping + fully-out-of-window classification is `DATE_LIMIT` rather than `REQUEST_ERROR` (provider-wide limit, no data risk); no end-to-end PERMANENT-only job test (runner predicate covered with `NO_DATA+PERMANENT`); two-provider alternate-fill for clamped heads correct by inspection, unpinned by test.
- WP5P-3: "OFF (default)" also shows after an explicit disable; no interaction tests for toggle/reset visibility (static render + source assertions only).
- WP5P-4: local `SchedulerBudgetReset` interface remains instead of returning the contract type; detail/toggle/provider-invalidation covered by static/source assertions; in-flight preview can be overwritten by a field change (pre-existing pattern); `createdAt` not shown in detail view.
- Expired-contract availability windows need a separate decision before expired backfills are scheduled through the runner (currently warn-only, unreachable via runner).

## Gates retained

`historical_scheduler_enabled` remains **OFF** by default (enqueue gate, not a kill switch). Free-tier limits unchanged: FYERS Standard (500/day, 1.3 s spacing, expired intraday OFF, no Prime attestation, budget never above 10); Upstox (200/30 min per bucket, 1 s spacing, expired history Plus-denied). No live provider calls, live-DB writes, or scheduler activation were performed. **Phase 5 live activation remains a separate authorization.**

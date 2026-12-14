# Historical Scheduler — Phase 5 Preparation Plan (offline only)

> **Status:** PREPARATION ONLY. Phase 5 live activation (canary / provider-backed scheduled execution) is **NOT APPROVED** by this plan. `historical_scheduler_enabled` remains **OFF** throughout. No live provider calls, DB writes against the live database, or scheduler activation are authorized here. Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md); closure record: [`SCHEDULER_PHASE_4_OUTCOME_2026-12-14.md`](SCHEDULER_PHASE_4_OUTCOME_2026-12-14.md) (closure addendum committed at `f36f9f6`, covering fixes through `a24a69c`).

## Purpose

Close the tracked gaps from the Phase 3/4 audits so that a later, separately authorized Phase 5 activation decision can be made on evidence. Each work package (WP) is implemented test-first, independently audited READY before the next WP starts, and verified with targeted tests, the full suite, typechecks, and CI.

## Invariants (unchanged)

- Free tier only: FYERS Standard (500/day, 1.3 s spacing, expired intraday OFF, no Prime attestation, budget never above 10); Upstox (200/30 min per bucket, 1 s spacing, expired history Plus-denied).
- One canonical foundation serves MCP/REST/WebUI; no duplicate business logic in the WebUI.
- Raw provider fields are never fabricated; unavailable means unavailable (honest `DEFERRED`/`UNAVAILABLE` outcomes, never invented candles).
- AI/MCP must not modify operational configuration; the scheduler toggle remains local-owner WebUI/API only.
- Inclusive candle-start contract preserved (see `a24a69c`).

## Work packages

### WP5P-1 — P3 test gaps (no behavior change intended)

- Dedicated regression test for the sentinel-resume session path (`sync-runner.ts`): a resumed job whose requested bounds are the sentinel (0/0) with `nextFromMs > 0` must plan `toMs` via the session-aware `lastCompletedCandleStart` (F&O 15:45 grid), discriminating against the pre-fix cash-grid result.
- Future `range_to` edge (pre-existing P3 from the `a24a69c` re-audit): a future `range_to` aligned exactly to a candle start after close still clamps to `nowStart − step` in the FYERS adapter, which can omit the final candle. **Disposition:** fix in the adapter (judge future ranges against `lastCompletedCandleStart` consistently) with a discriminating test, or explicitly document as accepted with a test pinning current behavior. Recommendation: fix — same omission class as `a24a69c`.

### WP5P-2 — Runtime availability-window policy (**owner decision required**)

Today `PROVIDER_HISTORY_AVAILABILITY` (`backfill.ts`) produces preview warnings only; the runtime (service/runner) does not enforce it. Options:

| Option | Behavior | Trade-off |
|---|---|---|
| A. Warn-only (status quo) | Preview warns; runtime attempts and reports provider rejection honestly | Simplest; scheduled jobs may burn attempts on ranges the provider will reject |
| B. Runtime clamp/defer (recommended) | Service/runner checks availability per provider before fetch; the requested window is clamped to availability, or the provider records authoritative `UNAVAILABLE` (permanent for that fixed range) without consuming attempts; in-window providers proceed | No wasted attempts; needs careful per-provider outcome semantics and tests. **Not `DEFERRED` for fixed historical ranges:** the runner's DEFERRED branch pauses and retries indefinitely, and a now-relative availability window never moves backward to cover an old range — `DEFERRED` fits only ranges that can become available later |
| C. Enforce only for scheduled jobs | Backfill/manual keep warn-only; scheduled incremental enqueues are clamped to availability | Middle ground; two behaviors to document and test |

**Blocking:** WP5P-2 implementation waits for the owner's choice. The plan recommends **B** for scheduled and backfill jobs, warn-only retained for interactive on-demand fetches (user explicitly asked; provider remains authority).

**Decision (owner, 2026-12-14): Option B** — runtime clamp/`UNAVAILABLE` for scheduled and backfill jobs; interactive on-demand fetches remain warn-only.

### WP5P-3 — WebUI scheduler switch and status section

The API surface exists (`GET`/`PUT /api/historical/scheduler`, `POST .../reset-budget`); the WebUI has no scheduler section. Add to `HistoricalPanel` (or a dedicated section):

- Current enabled state (default OFF), jobs by status, per-provider backfill cap remaining, gate `stateValid`.
- Local-owner enable/disable toggle calling the existing `PUT` (strict schema already enforced server-side); reset-budget action only when `stateValid` is false, with confirmation copy.
- No new backend endpoints unless the audit finds a gap; all state read through the existing surface.
- The WP audit must verify the toggle defaults OFF and the copy states it is an **enqueue gate, not a kill switch** (disabling does not cancel already-queued scheduled jobs).

### WP5P-4 — Operator UI completeness

- **Provider selector:** pin a provider in the backfill form (backend `BackfillRequest.provider` already supported and preview-validated); preview must reflect the pin.
- **Job detail view:** expandable per-job detail showing cursor (`nextFromMs`), attempt/empty counters, pause reason + diagnostics, lease/checkpoint state, and timestamps — from fields already exposed by the job view; additive API fields only if a needed field is missing (WP5P-5).
- **Preview detail:** structured rendering of warnings/caps (already partially present); ensure refusal reasons render verbatim.

### WP5P-5 — API evidence-field audit (additive only)

Verify the job/scheduler views expose every field the operator UI needs (cursor, counters, diagnostics, evidence notes). Additive, backward-compatible fields only; no removals or renames. Any change is covered by API tests.

## Sequence and gates

1. WP5P-1 → audit READY.
2. WP5P-2 after owner policy decision → audit READY.
3. WP5P-3 → audit READY.
4. WP5P-4 (+ WP5P-5 if needed) → audit READY.
5. Prep outcome record + `PROJECT_STATUS.md` update.
6. **Phase 5 activation remains a separate authorization** (live canary plan, FYERS re-login, explicit owner go). Nothing in this prep enables scheduled execution.

## Verification (every WP)

Targeted tests for touched areas; full suite (`bun test`); `bun run typecheck`; `bun run typecheck:tests`; CI green on `develop` before the next WP. Independent read-only audit (`opencode/subq-savant-1.4-free#max`) per WP; loop until READY.

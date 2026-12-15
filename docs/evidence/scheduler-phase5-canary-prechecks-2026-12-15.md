# Phase 5 Canary — Prechecks & Pre-seed Authorization (2026-12-15)

> Plan: [`SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md`](../SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md). Execution pending market-open window + fresh FYERS login.

## Read-only prechecks (2026-12-15 ~22:34 IST, API on 7070)

| Check | Result |
|---|---|
| Scheduler enabled | **OFF** (`enabled:false`) ✓ |
| Gate state valid | `stateValid:true` ✓ |
| Backfill cap remaining | FYERS 100, UPSTOX 100 (untouched) ✓ |
| Existing sync configs | **none** (`configs:[]`) ✓ (plan precondition 7) |
| FYERS auth | AUTHENTICATED, STREAMING, persistenceState **SAVED**, expiry 2026-12-16T01:00Z (06:30 IST) ✓ |
| Upstox auth | Streaming live; authState AUTH_REQUIRED (validation advisory only; token valid to 2027-10-12) — owner to click Validate before execution |
| Stored 5m candles (Nov 1–Dec 15) | NIFTY50 **0**, SBIN **0**, RELIANCE **0**, BANKNIFTY **0** ✗ |
| Stored candles sanity (2026) | NIFTY50 1D **0**, 15m **0**, 5m **0** ✗ |

## Finding

Plan precondition 6 fails: no stored candles exist for the canary instruments, so fresh configs would pause `INITIAL_BACKFILL_REQUIRED` with zero fetches. Per plan, a separately authorized pre-seed is required.

## Owner authorization (2026-12-15)

**Bounded pre-seed + canary approved** for the next market-open window:

1. Fresh FYERS login after 06:30 IST on execution day + API restart; Upstox Validate clicked.
2. Verified closed-folder DB backup (SHA-256 recorded here at execution).
3. Initial backfill: 2 instruments (NIFTY50 index + SBIN equity) × `5m` × last 5 trading days, via the existing backfill jobs (preview first; caps respected).
4. Canary configs (`everyMinutes: 60`) created, scheduled enqueue enabled, ≥2 ticks observed, then disabled per plan.
5. Evidence appended to this record; `PROJECT_STATUS.md` updated.

Scheduler remains OFF until step 4. No live calls were made during prechecks.

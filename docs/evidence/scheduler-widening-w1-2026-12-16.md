# Scheduler Widening W1 — Activation Evidence (2026-12-16)

> Plan: [`SCHEDULER_WIDENING_PLAN.md`](../SCHEDULER_WIDENING_PLAN.md) (READY at `05fce3f`). Owner decision 2026-12-16: **W1 only, conditional** — 24/7 operation approved as the model; W2 not approved until W1 exit criteria met.

## Prerequisites verified before enabling

1. FYERS token fresh for the day: authenticated 2026-12-16, expiry 2026-12-17T01:00Z (06:30 IST), `persistenceState: SAVED` at login; Upstox authenticated (expiry 2027-10-12).
2. Verified backup: `markethub-backup-pre-w1-2026-12-16.sqlite`, SHA-256 `C862680A298344F847B8D53CD80BE3C6C6F24CA7DAEE296A43AA314273433963` (356,274,176 bytes, identical to pre-canary — no writes since) + key copy.
3. Initial gate counters (read-only `app_meta`): FYERS day requests=6 (2 backfill + 4 scheduled), UPSTOX requests=6 — exact reconciliation with canary job evidence. Backfill caps 98/100 each.
4. Config inventory: exactly `canary-nifty` + `canary-sbin` (5m, 60-min), both enabled; scheduler was OFF with 6 SUCCEEDED jobs, none queued/running.

## Activation

Enqueue enabled 2026-12-16 ~20:05 IST. First standing tick: SBIN SUCCEEDED (18 inserted, cursor advanced from canary tick-2 position), NIFTY queued behind it. Both providers tried per merge-all; no unavailable/auth/transient outcomes.

## Standing expectations & monitoring

- Planned: 48 fetches/provider/day (9.6% of FYERS cap); worst-case with retries ≈144 (28.8%) — reconcile gate counters daily; pause on unexplained growth or any abort condition (plan §Abort).
- FYERS daily re-login after 06:30 IST remains the owner's standing prerequisite; ticks during auth outage pause honestly (no fabricated data).
- **W1 exit criteria:** ≥5 consecutive trading days, no AUTH storm, no cursor regression, gate counters reconciling daily. W2 requires a new owner go after exit criteria are met.

## Completion (appended 2026-12-16, WP-C3)

> Sources: live API `GET http://127.0.0.1:7070/api/historical/jobs?limit=10` (reachable 2026-12-16) and read-only `app_meta` inspection (`historical_scheduler_state.FYERS` / `.UPSTOX`) via a `bun:sqlite` readonly script. Actuals below are recorded as returned; nothing is inferred beyond the stated reconciliation.

### Standing NIFTY job — final outcome

- `canary-nifty`, `SCHEDULED_INCREMENTAL`, runId `24e4a7ff-e7c9-4512-bf49-0c017f2a46bf`: **SUCCEEDED**.
- Created `2026-12-16T14:35:27.417Z`, started `2026-12-16T14:35:57.418Z`, finished `2026-12-16T14:35:57.491Z`.
- `requestedFromMs=1797409500001`, `requestedToMs=1797414900000`, `providerRequests=2`, `providersTriedJson=["FYERS","UPSTOX"]`, `candlesInserted=18`, `candlesUnchanged=0`, `conflicts=0`, `unavailableJson=[]`, `lastErrorCode=null`.
- Standing SBIN counterpart (for the pair): runId `8f0879a3-f61b-4951-927f-4d86df78c38b`, SUCCEEDED, `providerRequests=2`, `candlesInserted=18`, same requested range — confirming the Activation note above (SBIN first, NIFTY queued behind it, both providers tried, no unavailable/auth/transient outcomes).

### Post-activation gate-counter reconciliation

Read-only `app_meta` for IST day `2026-12-16`:

- FYERS: `requests=8`, `backfillAttempts=2` (`historical_scheduler_state.FYERS`, updated `2026-12-16T14:35:57.424Z`).
- UPSTOX: `requests=8`, `backfillAttempts=2` (`historical_scheduler_state.UPSTOX`, updated `2026-12-16T14:35:57.470Z`).

Reconciliation (each provider): **8 = 2 backfill + 4 canary scheduled + 2 standing** (one SBIN + one NIFTY standing fetch per provider). This is exactly the pre-activation count of 6 (2 backfill + 4 scheduled, §Prerequisites item 3) plus the 2 standing fetches; `backfillAttempts=2` each is unchanged. Both counters were last written at the standing tick (`14:35:57Z`), consistent with the empty off-session ticks below making no provider API calls.

### Empty off-session ticks

Two post-standing tick pairs completed empty, with no provider calls:

- Created `2026-12-16T15:35:27.765Z`: SBIN runId `04b469b8-3728-4724-b49b-9d9212afef05` and NIFTY runId `5332614c-200a-48ce-bb3f-a129b8da47af` — both **SUCCEEDED**, `requestedFromMs=0`, `requestedToMs=0`, `providerRequests=0`, `providersTriedJson=[]`, `candlesInserted=0`, no error.
- Created `2026-12-16T16:35:28.022Z`: SBIN runId `a30acec6-e9fc-4d00-9661-13dbcc3f7677` and NIFTY runId `00878b4e-8ffd-48fb-a1df-410819846973` — both **SUCCEEDED**, `requestedFromMs=0`, `requestedToMs=0`, `providerRequests=0`, `providersTriedJson=[]`, `candlesInserted=0`, no error.

### Exit-gate tracking

- W1 exit tracking is **open**: the ≥5-consecutive-trading-day count runs **from 2026-12-18** (2026-12-16 was activation/canary day; 2026-12-17 was a recovery day with no qualifying W1 session). Exit requires, per day: no AUTH storm, no cursor regression, and gate counters reconciling daily against the standing plan (48 fetches/provider/day planned).
- No future trading day is claimed as passed in this evidence. W2 remains not approved until the five-day exit criteria are met and a new owner go is given.

### Recovery - controlled startup (2026-12-17, owner-approved)

- The API had been stopped since 2026-12-16 evening, so no W1 ticks ran on 2026-12-17 before recovery; the owner ruled 2026-12-17 a **recovery day**, not a qualifying session.
- Preflight (read-only): exactly 2 enabled W1 configs (`5m`/60m); no QUEUED/RUNNING/PAUSED jobs (12 SUCCEEDED); gate state valid; FYERS token expired at 06:30 IST with no login yet.
- Verified backup after WAL checkpoint (uncheckpointed WAL would have made a plain copy stale): SHA-256 `9A72C057A21D2580DAEF27CED6018C172A17C61352D32F434E930E17FB848EF7`, 356,962,304 bytes, key copied.
- Enqueue temporarily disabled in `app_meta` while the API was stopped (readback `false`); API started with no jobs claimed; FYERS login completed (`AUTHENTICATED`, `persistenceState: SAVED`, expiry `2026-12-18T01:00Z` = 06:30 IST); enqueue re-enabled via the scheduler API.
- Post-recovery tick: SBIN `d1451232-6ae4-4d65-9a72-272eb2028a7b` and NIFTY `b3872f73-aaa4-4e21-9318-6e4c9027492d` both **SUCCEEDED** with `providersTried [FYERS, UPSTOX]`, no unavailable outcomes, 77 candles inserted each, cursors advanced.
- Gate reconciliation (IST 2026-12-17): FYERS requests=2, UPSTOX requests=2 (one physical call per provider per job across 2 jobs), backfillAttempts=0 - exact match with job evidence. No budget reset, config edits, backfill or W2 activation.

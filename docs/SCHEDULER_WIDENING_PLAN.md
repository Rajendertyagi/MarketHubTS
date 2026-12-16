# Historical Scheduler — Widening Plan (standing scheduled sync)

> **Status:** DRAFT for owner approval. The Phase 5 canary succeeded (2026-12-16, [`evidence/scheduler-phase5-canary-2026-12-16.md`](evidence/scheduler-phase5-canary-2026-12-16.md)) but **widening is NOT APPROVED by this document**. `historical_scheduler_enabled` remains **OFF** until the owner approves a stage below. Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md); canary plan: [`SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md`](SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md).

## Purpose

Move from canary-proven scheduled sync to standing operation in stages, each stage separately authorized, with abort criteria and evidence at every step. Merge-all provider semantics (both providers queried per chunk) are the standing design (owner decision 2026-12-16).

## Standing constraints (all stages)

- Free tier only: FYERS Standard (500/day app cap, 1.3 s spacing, expired intraday OFF, no Prime attestation, budget ≤10); Upstox (200/30 min per bucket app cap, 1 s spacing, expired history Plus-denied).
- Merge-all: 2 provider calls per config-tick in total (one per provider). Physical attempts can reach ~3× planned fetches with adapter retries; budget math below uses planned fetches and must be reconciled against gate counters.
- **The runner has no market-hours gate:** `enqueueDue` runs 24/7 whenever the scheduler is enabled, so a 60-min cadence means ~24 ticks/config/day (out-of-session ticks fetch the last completed candles and consume the same daily counters). Volume math below uses 24/7. (Alternative model — enable only during sessions — is an owner decision; it needs daily manual toggling or a future session-gate code change, out of scope here.)
- Enqueue gate is not a kill switch: disabling stops new scheduled jobs only.
- FYERS daily re-login (06:30 IST expiry) remains the standing operational prerequisite; scheduled ticks during FYERS auth outage record AUTH outcomes and pause per existing semantics (no fabricated data).
- No bulk backfill without separate authorization; no expired-contract scheduling until its availability decision is made.
- **Config inventory (verified 2026-12-16):** exactly two configs exist, both enabled in DB with enqueue OFF: `canary-nifty` (`cat:v1|NSE|INDEX|INDEX|CODE:NIFTY`, 5m, 60-min) and `canary-sbin` (`cat:v1|NSE|CASH|EQUITY|ISIN:INE062A01020`, 5m, 60-min). Enabling the gate restarts exactly these two.

## Per-stage execution procedure (all stages)

1. Record initial state (scheduler status, configs inventory, gate counters via read-only `app_meta` inspection, provider status).
2. Verified closed-folder DB backup (SHA-256 recorded in evidence).
3. Pre-seed any new instrument (preview → bounded backfill) if stored candles are absent.
4. Create/enable the stage's configs; enable scheduled enqueue.
5. Observe ≥1 full tick per new config; reconcile gate counters vs per-job `providerRequests`.
6. Record evidence (`docs/evidence/scheduler-widening-<stage>-<date>.md`); update `PROJECT_STATUS.md`.
7. Keep running (standing stages) or disable enqueue per owner decision; confirm no QUEUED/RUNNING jobs remain if disabling.

## Stage W1 — Standing canary configs (lowest risk)

Keep the two proven configs (`canary-nifty`, `canary-sbin`, `5m`, 60-min cadence) running as standing scheduled sync.

- **Volume (24/7, merge-all):** 2 configs × 24 ticks × 2 providers = 96 calls/day total = **48/provider/day ≈ 9.6% of the FYERS 500 cap**. Upstox: at most one tick per config per 30-min window → ≤2 ticks (≤4 requests counting both providers) per 30 min, far under the 200 cap. (At W3 scale: ≤15 configs → ≤15 requests/30 min, still far under 200.)
- **Preconditions:** configs still enabled (verified above), gate valid, fresh FYERS login for the day.
- **Duration:** until owner decides W2 or stops.
- **Exit criteria:** ≥5 consecutive trading days with no AUTH storm, no cursor regression, gate counters reconciling daily.

## Stage W2 — Index set expansion

Add liquid NSE indices (e.g. BANKNIFTY, FINNIFTY, MIDCPNIFTY) at `5m`/60-min, one config per index, added one per day with a tick observed before adding the next.

- **Volume (24/7, merge-all):** 5 configs × 24 × 2 = 240 calls/day total = **120/provider/day ≈ 24% of FYERS cap**.
- **Precondition:** each instrument has stored `5m` candles (bounded pre-seed per instrument, separately previewed) or an authorized initial backfill.

## Stage W3 — Equity watchlist expansion

Add owner-selected liquid equities (suggested ≤10) at `5m`/60-min, same one-per-day cadence and pre-seed rule.

- **Volume (24/7, merge-all):** 15 configs × 24 × 2 = 720 calls/day total = **360/provider/day ≈ 72% of FYERS cap** — too high. W3 therefore requires a cadence change first (e.g. 120-min → ~36%/provider) or fewer equities (≤5 → ~48%/provider at 60-min). Owner decision at W3 gate.
- **Guardrail:** if the FYERS daily counter (including out-of-session ticks) exceeds **50%** on any day, pause expansion and review cadence before adding more.

## Stage W4 — Interval/cadence tuning (optional)

- Consider `15m` for less-liquid names (fewer, larger chunks) or 30-min cadence to cut volume ~50%.
- Daily/weekly configs only with explicit owner request (different availability windows; FYERS daily ~5y, Upstox daily from 2000 — enforcement already handles via DATE_LIMIT).

## Explicitly out of scope (all stages)

- Expired-contract scheduling (availability decision pending).
- Snapshot capture scheduling (separate workstream, freshness-validated).
- Bulk/historical backfill beyond bounded pre-seeds.
- Any budget increase, Prime/Plus enablement, or provider pinning changes.

## Abort criteria (any stage)

- AUTH failure storm, entitlement surprise, or provider block/cooldown triggered by scheduled load.
- Gate counters diverging from per-job `providerRequests` reconciliation.
- Cursor regressions, duplicate/conflicting write growth beyond merge-all baseline, or checkpoint failures.
- Rollback = disable enqueue (stops new jobs; queued/running finish or are cancelled explicitly), disable the newest configs first.

## Evidence per stage

Append to `docs/evidence/scheduler-widening-<stage>-<date>.md`: configs added (IDs/JSON), pre-seed previews/jobs, per-tick job outcomes, gate-counter reconciliation (read-only `app_meta` inspection), abort/success verdict. Update `PROJECT_STATUS.md` per stage. Each stage needs its own owner go; success at one stage does not authorize the next.

## Open owner decisions

1. Approve W1 (standing canary configs) now?
2. Operating model: 24/7 operation (current runner semantics) vs session-only (daily manual toggle, or a future session-gate code change)?
3. W2 index list: BANKNIFTY/FINNIFTY/MIDCPNIFTY — confirm or amend.
4. W3 equities: ≤5 symbols at 60-min (≈48% FYERS cap) or ≤10 at 120-min cadence (≈36%)? Owner supplies the list.
5. Cadence/interval tuning (W4): 15m interval for less-liquid names?

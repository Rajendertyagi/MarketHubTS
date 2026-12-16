# Historical Scheduler — Widening Plan (standing scheduled sync)

> **Status:** DRAFT for owner approval. The Phase 5 canary succeeded (2026-12-16, [`evidence/scheduler-phase5-canary-2026-12-16.md`](evidence/scheduler-phase5-canary-2026-12-16.md)) but **widening is NOT APPROVED by this document**. `historical_scheduler_enabled` remains **OFF** until the owner approves a stage below. Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md); canary plan: [`SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md`](SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md).

## Purpose

Move from canary-proven scheduled sync to standing operation in stages, each stage separately authorized, with abort criteria and evidence at every step. Merge-all provider semantics (both providers queried per chunk) are the standing design (owner decision 2026-12-16).

## Standing constraints (all stages)

- Free tier only: FYERS Standard (500/day app cap, 1.3 s spacing, expired intraday OFF, no Prime attestation, budget ≤10); Upstox (200/30 min per bucket app cap, 1 s spacing, expired history Plus-denied).
- Merge-all doubles per-chunk provider calls vs fallback-only; budget math below uses merge-all.
- Enqueue gate is not a kill switch: disabling stops new scheduled jobs only.
- FYERS daily re-login (06:30 IST expiry) remains the standing operational prerequisite; scheduled ticks during FYERS auth outage record AUTH outcomes and pause per existing semantics (no fabricated data).
- No bulk backfill without separate authorization; no expired-contract scheduling until its availability decision is made.

## Stage W1 — Standing canary configs (lowest risk)

Keep the two proven configs (`canary-nifty`, `canary-sbin`, `5m`, 60-min cadence) running as standing scheduled sync.

- **Volume:** 2 configs × ~7 ticks/day (09:15–15:30) × 2 providers ≈ 28 fetches/day/provider — <6% of FYERS daily cap, trivial for Upstox.
- **Duration:** until owner decides W2 or stops.
- **Exit criteria:** ≥5 consecutive trading days with no AUTH storm, no cursor regression, gate counters reconciling daily.

## Stage W2 — Index set expansion

Add liquid NSE indices (e.g. BANKNIFTY, FINNIFTY, MIDCPNIFTY) at `5m`/60-min, one config per index, added one per day with a tick observed before adding the next.

- **Volume:** +3 configs ≈ +42 fetches/day/provider. Cumulative <15% of FYERS cap.
- **Precondition:** each instrument has stored `5m` candles (bounded pre-seed per instrument, separately previewed) or an authorized initial backfill.

## Stage W3 — Equity watchlist expansion

Add owner-selected liquid equities (suggested ≤10) at `5m`/60-min, same one-per-day cadence and pre-seed rule.

- **Volume:** 10 equities ≈ +140 fetches/day/provider. Cumulative ≈ 35% of FYERS daily cap — still inside free tier with headroom for interactive use.
- **Guardrail:** if FYERS daily counter exceeds 70% by 15:00 IST on any day, pause expansion and review cadence (e.g. 120-min) before adding more.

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
2. W2 index list: BANKNIFTY/FINNIFTY/MIDCPNIFTY — confirm or amend.
3. W3 equity list (≤10 symbols) — owner to supply.
4. Cadence: keep 60-min everywhere, or 15m interval for equities in W3?

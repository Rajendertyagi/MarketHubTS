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

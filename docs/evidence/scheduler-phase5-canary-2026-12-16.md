# Phase 5 Live Canary — Execution Evidence (2026-12-16)

> Plan: [`SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md`](../SCHEDULER_PHASE_5_LIVE_CANARY_PLAN.md) (merge-all amendment 2026-12-16). Prechecks: [`scheduler-phase5-canary-prechecks-2026-12-15.md`](scheduler-phase5-canary-prechecks-2026-12-15.md). **Verdict: SUCCESS** — both success criteria met; scope not widened.

## Preconditions verified

- Owner approval + bounded pre-seed authorization (2026-12-15).
- Fresh FYERS login 2026-12-16 (token expiry 2026-12-17T01:00Z), API restarted, FYERS `AUTHENTICATED` + `STREAMING` + `persistenceState: SAVED`; Upstox validated `AUTHENTICATED` + `STREAMING`.
- Verified backup before any canary write: `markethub-backup-pre-canary-2026-12-16.sqlite`, SHA-256 `C862680A298344F847B8D53CD80BE3C6C6F24CA7DAEE296A43AA314273433963` (356,274,176 bytes) + key copy, in operator tmp.
- Scheduler initially OFF, gate valid, zero pre-existing configs; market open (Wed 2026-12-16).

## Pre-seed (authorized initial backfill)

Canonical IDs resolved via catalog search: NIFTY50 = `cat:v1|NSE|INDEX|INDEX|CODE:NIFTY`, SBIN = `cat:v1|NSE|CASH|EQUITY|ISIN:INE062A01020`. Range 2026-12-09 → 2026-12-16, `5m`, previews OK (1 chunk each, both providers eligible, no warnings).

| Job | RunId | Result | Inserted | Unchanged | Conflicts |
|---|---|---|---|---|---|
| NIFTY backfill | `bb1dfbb6…98974` | SUCCEEDED | 308 | 77 | 385 |
| SBIN backfill | `ea911738…c6ef` | SUCCEEDED | 385 | 0 | 385 |

## Canary ticks (merge-all: both providers queried per chunk)

Configs `canary-nifty` / `canary-sbin` (`5m`, `everyMinutes:60`), enqueue enabled 13:00 IST.

| Tick | Config | RunId | Result | Inserted | Conflicts | Cursor |
|---|---|---|---|---|---|---|
| 1 (13:00 IST) | SBIN | `06a979f2…7854` | SUCCEEDED | 45 | 3 | advanced |
| 1 (13:00 IST) | NIFTY | `9ec447d9…ba` | SUCCEEDED | 45 | 3 | advanced |
| 2 (14:00 IST) | SBIN | `3891ddd9…b503` | SUCCEEDED | 12 | 0 | advanced |
| 2 (14:00 IST) | NIFTY | `74f0fb82…246c` | SUCCEEDED | 12 | 0 | advanced |

All jobs: `providersTried: [FYERS, UPSTOX]`, `unavailable: []`, `attemptCount: 1`, no pause reasons. Tick-2 ranges resumed exactly from tick-1 cursors (`requestedFromMs = 1797405900001`).

## Gate accounting

Backfill cap remaining after canary: FYERS 98/100, UPSTOX 98/100 — exactly the 2 pre-seed attempts per provider. Scheduled ticks use the SCHEDULED lane (daily counters separate); per-job `providerRequests: 2` counts provider IDs tried (merge-all), physical retries included in gate spacing. Consumption ≪ 5% of daily caps. No AUTH/TRANSIENT/DEFERRED outcomes; no cooldowns triggered.

## Conflicts note

Pre-seed conflicts (385/job) are cross-provider same-timestamp observations counted by the store's first-write-wins accounting (identical values counted as conflicts at insert time; tick jobs show 3 then 0 as overlap shrank). No fabricated candles; no data loss (first provider's values retained, disagreements counted, never silent).

## Shutdown

Enqueue disabled (`enabled:false` confirmed), `jobsByStatus: {SUCCEEDED: 6}`, **no QUEUED/RUNNING jobs** at disable time. Canary configs remain enabled in DB but enqueue is OFF (owner may delete/disable configs; no scheduled work will run while OFF).

## Verdict

**SUCCESS.** ≥2 clean scheduled ticks per config with cursor advancement and persisted candles; gate accounting exact; zero operator intervention beyond planned enable/disable. Widening beyond canary scope requires a new authorization (not implied by this result).

# Historical Scheduler — Widening Plan (Standing Scheduled Sync)

> **Status:** W1 is already activated. W2 and later stages are proposals only; this document does not authorize new configs, backfills, scheduler toggles, or code changes.
>
> **Repository baseline:** `Rajendertyagi/MarketHubTS`, `develop@4cf2293da6340987ca8511dfbe3a3a5346916cc1` (2026-12-16).
>
> **Replaces on acceptance:** `docs/SCHEDULER_WIDENING_PLAN.md`. Governing design remains `docs/SCHEDULER_AND_BACKFILL_PLAN.md`.

## 1. Current position

- Owner decision: W1 only; 24/7 scheduling and merge-all provider semantics approved on 2026-12-16.
- W1 was enabled at approximately 20:05 IST on 2026-12-16. The first standing SBIN tick succeeded (18 candles inserted); NIFTY was queued behind it. See `docs/evidence/scheduler-widening-w1-2026-12-16.md`.
- W1 configs: `canary-nifty` and `canary-sbin`, both `5m` with `everyMinutes: 60`.
- W1 has **not** met its exit gate. Count five consecutive trading sessions from the first session after activation. Do not widen before the gate passes.
- The committed evidence is a point-in-time record, not a live runtime read. Recheck the actual config inventory, scheduler state and jobs before every operation.

## 2. Verified implementation constraints

- `HistoricalScheduleRunner` polls every 30 seconds, is single-flight, claims at most one job per tick and processes one bounded chunk per execution. Jobs with more chunks resume from their durable cursor.
- A valid schedule is `{"everyMinutes":5..1440}`. `scheduleJson: null`, disabled configs and invalid schedules are inert. Missed occurrences coalesce; there is no catch-up burst.
- There is **no market-session gate**. Scheduling is 24/7. Incremental planning deliberately overlaps the two latest candle periods, so off-session ticks *may* still issue provider requests even when no new candle has formed. Observed 2026-12-16 post-close: standing ticks with the cursor already at the last completed candle completed empty (`requested 0/0`, `providerRequests 0`, SUCCEEDED, no API calls) — the 24/7 figures in §4 are therefore conservative upper bounds, not expected consumption.
- Enabling `historical_scheduler_enabled` makes every enabled config with a valid non-null schedule eligible—not just the configs named in a stage. Inventory must be checked first.
- Historical fetches use the canonical service and merge-all policy: try each eligible provider; one provider's failure must not prevent the other from contributing. Do not pin a provider or duplicate market-data logic. An AUTH outcome on one provider plus candles from the other still advances the cursor (job SUCCEEDS); only unresolved failures park the job. An `AUTH_REQUIRED` parked job needs an explicit Resume (WebUI/API) after authentication is restored — it does not self-resume.
- One shared gated `FetchLike` counts each physical HTTP attempt, including adapter retries and chunks. FYERS history/quotes/depth/option-chain use the shared FYERS Data API gate; Upstox has separate API buckets, including a dedicated historical-candle bucket.
- `fetchWithRetry` permits up to **three total attempts** by default (five if configured; no caller configures more). The job field `providerRequests` is currently populated from `providersTried.length`; it counts provider IDs tried for a chunk, **not physical attempts**. Do not require it to equal rate-gate counter deltas when retries or other requests occurred. Use gate state for physical totals and job rows for logical provider coverage.
- Turning the scheduler enqueue setting OFF is **not a kill switch**: already queued jobs can still be claimed and run. Disable the newest configs and explicitly cancel queued work during rollback; allow or cancel an in-flight chunk deliberately.

## 3. Quotas: official limits vs MarketHub app guardrails

| Provider | Current official Standard limit | MarketHub guardrail on `develop` |
|---|---|---|
| FYERS Data APIs | 5 requests/sec, 50/min, 5,000/day | 1 request per 1.3 sec; 500/day scheduled/backfill ceiling; 100/day backfill ceiling |
| Upstox Standard APIs | 50 requests/sec, 500/min, 2,000/30 min per API/user (Historical Candle V3 page; the Rate Limits page currently states the third figure as 2,000/day — discrepancy noted, guardrail is far below either) | 1 request/sec; 200 per rolling 30 min per API bucket; 100/day backfill ceiling |

The 500/day FYERS and 200/30 min Upstox values are **conservative application limits**, not the brokers' published limits. FYERS' daily gate is shared across its Data API category. Upstox historical and option-chain requests use separate buckets. Gate counters include physical requests across request contexts; interactive requests are not refused by the scheduled ceiling, but they still consume recorded capacity/headroom. Calls made by other apps are invisible to MarketHub. FYERS' daily counter is keyed to IST in the app; the broker's reset timezone is not established by the official material, so never treat midnight rollover as proof of a broker reset.

### Historical windows that constrain requests

- **Upstox V3:** 1–15 minute requests: one month; minute intervals above 15 and hour intervals: one quarter; daily: one decade; weekly/monthly: no documented range limit.
- **FYERS Standard:** intraday history is limited to the latest year; daily history to the latest five years. Each request accepts up to 100 days for minute resolutions and 366 days for daily/weekly/monthly resolutions.
- MarketHub's common chunk planner uses one month for 1–15m, one quarter for larger intraday/hour intervals, and 366 days for period intervals. Keep this shared planner; do not bypass provider-specific limits.
- Expired history is excluded. Upstox expired instruments require Plus; FYERS Standard expired F&O intraday is limited to 10 requests/day and its reset-boundary/operational gate remains unresolved. No expired scheduling, snapshot scheduling, or bulk backfill is included here.

## 4. Capacity model

Use this conservative 24/7 estimate; it assumes one logical request per provider per config occurrence. Actual physical attempts can be higher due to retries/chunks.

`logical requests/provider/day = Σ(1440 / cadenceMinutes)`

| Active configs and cadence | Logical requests/provider/day | Share of FYERS 500/day app ceiling | Three-attempt stress case |
|---|---:|---:|---:|
| W1: 2 configs × 60m | 48 | 9.6% | 144 (28.8%) |
| W2 maximum: 2 × 60m + 3 × 120m | 84 | 16.8% | 252 (50.4%) |
| W3 ceiling: 2 × 60m + 8 × 120m | 144 | 28.8% | 432 (86.4%) |

These are planning estimates, not a quota guarantee. Retries are bounded but can multiply physical attempts; interactive activity and other FYERS Data API calls consume additional headroom. The application rate gate is the hard backstop, not the operating target. Note the app's FYERS daily counter is keyed to the IST calendar day (§3) — a planning assumption, not proof of the broker's reset boundary.

## 5. Staged rollout

### W1 — Existing standing baseline (already active)

Keep the two existing `5m` / `60m` configs unchanged. Do not re-seed or toggle the scheduler merely to repeat activation.

**Exit gate:** five consecutive trading sessions with (1) no 429/provider block, (2) no unexplained AUTH storm, (3) monotonic cursors and no checkpoint failures, (4) valid gate state and explainable daily physical counts, (5) no growing job backlog or stuck PAUSED/QUEUED jobs, and (6) a daily record of provider status and candle coverage. A single provider may be unavailable while the other succeeds; record that degradation and do not describe it as full two-provider coverage.

### W2 — Small index expansion

After W1 passes, add `BANKNIFTY`, `FINNIFTY` and `MIDCPNIFTY` only when each has a canonical catalogue identity and an ACTIVE native mapping for both providers. Do not infer mapping availability from symbol names.

- Keep interval `5m`; use a **120-minute cadence** for new index configs to protect the shared FYERS Data API budget.
- Add one index at a time. Pre-seed only when required: run the existing backfill preview, then use a separately approved bounded range (maximum seven calendar days at `5m`, merge-all). Never start a broad backfill.
- Observe at least one complete scheduled tick and one full trading day before adding the next index.
- Freeze further additions when FYERS physical gate usage reaches 200/day (40% of the app ceiling) or Upstox historical-bucket usage reaches 80/30 min (40% of its app ceiling). At 250/day FYERS, 100/30 min Upstox, or any provider throttle, execute the rollback below.

### W3 — Limited equity expansion

Only after W2 has remained stable for five trading sessions. Owner supplies the equity list; catalogue identity and both ACTIVE provider mappings are mandatory. Add at most one equity every two trading sessions, `5m` interval and 120-minute cadence. Cap the first expansion wave at **10 total active scheduled configs** (the two W1 configs plus no more than eight additions). Do not widen to 15 configs on the basis of nominal request math alone.

The same thresholds apply: freeze additions at 200 FYERS requests/day or 80 Upstox historical requests/30 min; execute rollback at 250 FYERS requests/day, 100 Upstox historical requests/30 min, or any 429/account block. Any unexplained auth storm or gate corruption is also an immediate stop condition.

### W4 — Not in this rollout

Do not change existing intervals, add daily/weekly/monthly schedules, increase quotas, enable Prime/Plus, schedule expired instruments, or schedule option-chain snapshots as part of W1–W3. Revisit those only in a separate plan with source verification and owner approval.

## 6. Per-instrument execution checklist

1. Read the live scheduler status and list **all** sync configs. Confirm no unintended enabled scheduled config will be activated by the global gate.
2. Read provider status, rate-gate validity, current counters/windows, outstanding jobs and cooldowns. Confirm FYERS has a fresh daily token.
3. Confirm canonical instrument, interval support and ACTIVE mappings for both providers. If either mapping is missing, skip the instrument; do not silently change provider policy.
4. Check cached candle coverage. If pre-seed is required, record preview/caps first and obtain separate authorization for the bounded write.
5. Create one config only. Verify its `enabled`, `scheduleJson`, interval and provider policy before allowing the next candidate.
6. Observe one complete tick; inspect both provider outcomes, cursor, physical gate deltas, inserted/unchanged/conflict counts and job status. Remember `providerRequests` is logical, not physical.
7. Record evidence in `docs/evidence/scheduler-widening-<stage>-<date>.md`. Include start/end gate state, all REST activity in the window, retries/throttles, config JSON, job IDs, provider outcomes, coverage and decision.

## 7. Stop and rollback

**Immediate stop:** any 429 or account block; FYERS daily gate usage ≥250; Upstox historical bucket ≥100/30 min; invalid/corrupt gate state; cursor regression/checkpoint failure; unexpected config activation; unexplained repeated AUTH/transient failures. Freeze expansion earlier at 200 FYERS/day or 80 Upstox/30 min.

Rollback sequence:
1. Disable the newest stage configs first.
2. Explicitly cancel queued jobs for those configs. The global enqueue toggle alone does not stop already queued jobs.
3. Let an in-flight chunk complete and checkpoint, or explicitly cancel it; verify no unintended QUEUED/RUNNING jobs remain.
4. Disable global enqueue only when stopping all new scheduled occurrences is intended.
5. Preserve gate state. Never use the reset-budget route to clear valid counters or cooldown history.
6. Record the stop reason, final counters, job states and recovery decision. Do not re-enable automatically the next day.

## 8. Official references and repository evidence

**Official broker documentation (checked 2026-12-16):**

- FYERS API rate limits and plan data access: https://support.fyers.in/portal/en/kb/articles/what-are-the-fyers-api-rate-limits-for-standard-and-prime-plans
- FYERS October 2026 rate-limit notice: https://fyers.in/notice-board/changes-to-fyers-api-rate-limits-and-usage
- FYERS historical data API (request windows, resolution and partial-candle guidance): https://fyers.in/api-docs/v3/api/market-data/historical-data/
- Upstox rate limits and Standard/Plus data access: https://upstox.com/developer/api-documentation/rate-limiting/
- Upstox V3 historical candle request ranges: https://upstox.com/developer/api-documentation/v3/get-historical-candle-data/

**Repository sources inspected on `develop`:**

- `packages/market-core/src/historical/{sync-runner,schedule,rate-gate,rate-gate-runtime,service}.ts`
- `packages/contracts/src/historical-sync.ts`
- `apps/api/src/{index,historical-routes,rate-gate-store}.ts`
- `packages/database/src/repositories/historical-sync-jobs.ts`
- `docs/SCHEDULER_AND_BACKFILL_PLAN.md`
- `docs/SCHEDULER_PHASE_5_PREP_OUTCOME_2026-12-15.md`
- `docs/evidence/scheduler-phase5-canary-2026-12-16.md`
- `docs/evidence/scheduler-widening-w1-2026-12-16.md`

**No implementation, live API call, scheduler toggle, database write, commit or push is authorized by this plan.**

# Historical Scheduler & Backfill — Phase 0 Preflight Report

> **Status:** Phase 0 COMPLETE (read-only), 2026-12-14. Gate evidence for [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md) §7 Phase 0. No source edit, migration, scheduler start, provider call or DB write was performed for this report.
> **Baseline:** `develop` HEAD `beeb5c2`, working tree clean except the uncommitted plan. Migration journal: 15 entries ending `0014` (`packages/database/drizzle/meta/_journal.json`).

## 1. Call-site map (verified by repository-wide grep)

### 1.1 `runSync()` / `captureScheduled()`

| Symbol | Definition | Non-test callers |
|---|---|---|
| `HistoricalCandleService.runSync` | `packages/market-core/src/historical/service.ts:280` | **None** (only tests: `tests/api/wp5e-integration.test.ts:301`, `tests/api/catalog-write-coordinator.test.ts:365,373`, `tests/market/historical.test.ts:419,435`) |
| `OptionChainSnapshotService.captureScheduled` | `packages/market-core/src/snapshots/service.ts:166` | **None** (only tests: `tests/api/wp5e-integration.test.ts:307`, `tests/api/catalog-write-coordinator.test.ts:400,408`, `tests/market/snapshots.test.ts:157,170,301,497,534`) |

→ Scheduler support remains **NOT ESTABLISHED** in production, matching `M5_PHASE_4B_0_PREFLIGHT_REPORT_2026-12-13.md:18`.

### 1.2 `fetchOnDemand()` production callers

| Caller | Path | Write scope |
|---|---|---|
| REST `POST /api/historical/fetch` | `apps/api/src/historical-routes.ts:108` | route-injected guard |
| MCP `on_demand_retrieval` historical | `apps/api/src/mcp-services.ts:105,109` | `I` scope via `writeGuard.withScope("I", …)` when a guard exists |
| `runSync()` internal | `packages/market-core/src/historical/service.ts:330` | inherits caller |

### 1.3 `scheduleJson`

- Storage: `historical_sync_configs.schedule_json` (`packages/database/src/schema.ts:508`), `option_chain_capture_configs.schedule_json` (`:528`).
- Contracts: `packages/contracts/src/historical.ts:170,189`; `packages/contracts/src/snapshots.ts:99,122` (opaque nullable string; no schedule-shape validator or consumer).
- Repositories pass it through: `packages/database/src/repositories/candles.ts:269,281,312`; `packages/database/src/repositories/snapshots.ts:25,38,56,74`.
- WebUI always writes `null`: `HistoricalPanel.tsx:224`, `SnapshotPanel.tsx:136`.
- 0012 repair merges it as JSON: `packages/database/src/index.ts:1475-1485`.
- **No consumer, no schema, no due-time logic anywhere.**

### 1.4 Provider wrappers and fetch seams

- Wrappers: `apps/api/src/upstox-historical-provider.ts`, `apps/api/src/fyers-historical-provider.ts`; constructed in `apps/api/src/m5-composition.ts`.
- Every REST adapter accepts an injected `fetchImpl` and defaults to `fetchWithTimeout`:
  - Upstox: `historical.ts:15,189,238`, `option-chain.ts:33,48`, auth `index.ts:64,114`.
  - FYERS: `historical.ts:19,198,267`, `option-chain.ts:18,72,93`, auth `index.ts:43,88,218,304-305,360`.
- `fetchWithRetry` wraps these `fetchImpl`s (`broker-*/src/*.ts`), so a gate installed as the injected `fetchImpl` sees every physical attempt and every adapter chunk.
- Option-chain wrappers also default `fetchImpl ?? fetchWithTimeout` and feed the broker adapters: `apps/api/src/upstox-option-chain-provider.ts:97` (adapter call `:166`), `apps/api/src/fyers-option-chain-provider.ts:152` (adapter call `:248`); both constructed at `apps/api/src/m5-composition.ts:130,133`. The `UPSTOX:OPTION_CHAIN` and FYERS option-chain gates must be injected there too (matters for the Phase 6 snapshot workstream, not Phase 1/2).
- API-owned read services (`on-demand-quote-service.ts`, `futures-chain-service.ts`) call provider REST directly with `fetchWithTimeout`/`fetchWithRetry`; they must use the same gate for their quota domains when the gate is wired. `futures-chain-service.ts:758-769` defines a local `defaultFetchWithTimeout` copy that duplicates the signal-overwrite behavior (`:766`), so the cancellation finding applies to that copy as well.

## 2. Quota-domain / call-site matrix

Official basis: Upstox limits are **per API, per user** (rate-limit page); FYERS Data APIs share the **Data API** category (plans-and-limits page). Free tier only.

| Quota domain (gate) | Provider | Endpoints / callers | Physical-request source |
|---|---|---|---|
| `FYERS:DATA_API` | FYERS | `/data/history` (`broker-fyers/src/historical.ts`), `/data/options-chain-v3` (`option-chain.ts:14`), `/data/quotes`, `/data/depth` (`apps/api/src/on-demand-quote-service.ts:69-70`), `/data/futures-chain` (`futures-chain-service.ts:58`), expired history (same history path) | Adapter chunk loops × `fetchWithRetry` attempts; fallback provider calls. Existing shared `FyersRestCooldown` (429/503) and the persistent expired-intraday daily budget (`apps/api/src/fyers-historical-provider.ts:228-307`) are the current reactive guards the new gate must complement, not replace. |
| `FYERS:AUTH` (other category) | FYERS | token exchange/logout/profile (`broker-fyers/src/index.ts`) | Not Data API; separate gate (out of scheduler scope) |
| `UPSTOX:HISTORICAL_V3` | Upstox | `/v3/historical-candle/...` (`broker-upstox/src/historical.ts:235`) via REST `/api/historical/fetch`, MCP on-demand, future scheduler | Chunk loop × retry attempts |
| `UPSTOX:EXPIRED_V2` | Upstox | `/v2/expired-instruments/historical-candle/...` (`historical.ts:234`) — Plus-only, denied today | Same path |
| `UPSTOX:OPTION_CHAIN` | Upstox | `/v2/option/chain` (`broker-upstox/src/option-chain.ts:46`) via capture routes / future capture scheduler | Retry attempts |
| `UPSTOX:QUOTES` | Upstox | `/v3/market-quote/quotes` (`on-demand-quote-service.ts:68`, `futures-chain-service.ts:59`) | Retry attempts |
| `UPSTOX:VALIDATION` | Upstox | `/v2/market/status/NSE` (`constants.ts:1`) | Auth validation only |

**Fallback behavior (verified):** `fetchOnDemand` iterates every selected provider and does **not** stop after a success (`historical/service.ts` loop, comment “Try the next configured provider for this range (alternate fill)”). A provider preference only reorders; it never restricts. → The plan’s “common-safe chunk window for v1” is required; a single provider’s looser limit cannot be assumed.

## 3. Persistence result path (trace)

1. `HistoricalProvider.fetchCandles` → `HistoricalFetchOutcome { candles, noData? }`.
2. `HistoricalCandleService.fetchOnDemand`: normalize → range filter → `CandleStore.upsertCandles(inRange)`.
3. `CandleRepository.upsertCandles` returns `{ inserted, unchanged, conflicts, refreshed }` and writes CONFLICT notes via `recordConflict` (`packages/database/src/repositories/candles.ts:51-105,107-148`).
4. **Gap:** the `CandleStore` structural interface declares only `{ conflicts: number }` (`packages/market-core/src/historical/service.ts:12-18`), so inserted/unchanged/refreshed are lost at the service seam. Plan §5.10 requires extending this contract.
5. No chunk checkpoint exists (no job record yet) → `next_from_ms` + counters cannot currently commit atomically. Phase 1/2 deliver that.

## 4. Cancellation findings (verified)

- `HistoricalProvider.fetchCandles(request)` has **no `AbortSignal`** parameter (`packages/market-core/src/historical/service.ts:32-35`).
- `fetchWithTimeout` constructs its own controller and overwrites the caller’s signal (`packages/market-core/src/provider.ts:171-179`).
- `fetchWithRetry` retries **any thrown error** (`provider.ts:159-162`) and its sleeps are not abortable → a `RATE_GATE_DEFERRED` sentinel must be rethrown by classification, and retry sleeps must accept an abort signal.
- `HistoricalCandleService.fetchOnDemand` converts provider errors to `REQUEST_ERROR` reports (`service.ts:243-254`); a typed deferral must be surfaced (rethrow or typed flag) so the runner does not advance `lastAttemptAt`.

## 5. Write coordination

- `CatalogWriteGuard.assertWritable`: `I`/`INTERNAL` throw when busy; `B` returns `"SKIP"` (`packages/contracts/src/index.ts:81-86`).
- Repository writes assert `I`: `CandleRepository.upsertCandles` (`packages/database/src/repositories/candles.ts:52`), `SnapshotRepository.putSnapshot` (`packages/database/src/repositories/snapshots.ts:90`).
- `runSync`/`captureScheduled` pre-check `B` → a permit acquired between check and write would throw. **Confirmed gap** (plan §5.5.1, Phase 2).
- Coordinator uses async-local scope propagation (`apps/api/src/catalog-write-coordinator.ts:106`).

## 6. Migration finding

Journal has 15 entries ending `0014` (latest `0014_bent_blazing_skull.sql`). Next additive migration number must be re-confirmed at Phase 1 time; the plan assumes `0015` but does not hardcode the filename.

## 7. Provider-limit table

Re-checked 2026-12-14 against the official pages (FYERS Plans & Limits; Upstox Rate Limits): figures unchanged from plan §6 (FYERS Standard Data APIs 5/s · 50/min · 5,000/day, expired intraday 10/day, >3 per-minute breaches/day → rest-of-day block; Upstox Standard APIs 50/s · 500/min · 2,000/30min per API per user, expired instruments Plus-only, V3 intraday from Jan 2022 / daily from Jan 2000). Re-check again before every live phase.

## 8. Contracts / migration outline (Phase 1 input)

- `scheduleJson` → `{ everyMinutes?: number }` with Zod (5–1,440, default 60, null = unscheduled).
- New job contracts: kind/status/pause-reason enums, job view/result, backfill request/preview.
- Additive table `historical_sync_jobs` per plan §5.4 (incl. `consecutive_empty`, cursor floor retention, lease columns, counters) + per-status retention cleanup.

## 9. Unresolved decisions

None blocking. Owner decisions Q1–Q6 remain binding. Separate precondition (not scheduler scope): the repair-path identical-values CONFLICT note fix in `packages/database/src/candle-anchor-repair.ts` (plan §3.3).

## 10. File allowlist (implementation)

`packages/contracts/src/{historical.ts|historical-sync.ts}`, `packages/market-core/src/historical/{schedule,chunk-plan,sync-runner,service}.ts`, `packages/market-core/src/provider.ts`, `packages/broker-{upstox,fyers}/src/{historical,option-chain}.ts`, `packages/database/src/{schema.ts,index.ts,repositories/*}`, `packages/database/drizzle/00NN_*`, `apps/api/src/{historical-sync-scheduler.ts,historical-routes.ts|historical-job-routes.ts,index.ts,app.ts,m5-composition.ts}`, `apps/web/src/{components/HistoricalPanel.tsx,lib/historical.ts}`, `tests/**`.

## 11. Phase breakdown

As in the plan §7: Phase 1 contracts + job repository → Phase 2 one-shot incremental runner → Phase 3 explicit resumable backfill → Phase 4 scheduled execution (disabled by default) → Phase 5 live canary (separate authorization) → Phase 6 snapshot workstream (T0–T3).

**Gate:** PASSED for the items above. Phase 1 may begin only on owner go.

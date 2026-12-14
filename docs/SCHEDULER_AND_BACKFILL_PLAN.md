# Historical Scheduler & Backfill Plan (merged, adopted 2026-12-13)

> **Status:** ADOPTED DESIGN (2026-12-13) with binding remediation decisions (2026-12-14, §16) and a proposed R6 remediation (2026-12-14, §17) — design only. Authorizes nothing. Each implementation phase requires its own bounded assignment and approval under `docs/PROJECT_MANAGER_PROTOCOL.md`.
> **Lineage:** merges the owner-audited plan in this repository with the independent design plan `HISTORICAL_SCHEDULER_AND_BACKFILL_DESIGN_PLAN_2026-12-13.md` (operator Downloads, prepared against `develop@2146246`), adopted by owner instruction 2026-12-13. Where they differ, **§2 owner decisions bind**.
> **Sources:** repository code on `develop`, official provider documentation (§6), and both design plans. No live provider call was made during design.

## 1. Problem and goal

Historical retrieval and option-chain capture are live **on demand only**. `runSync()` and `captureScheduled()` exist, sync/capture configuration CRUD exists in the API/WebUI, but **nothing in production calls them** (zero non-test call sites in `apps/`; `M5_PHASE_4B_0_PREFLIGHT_REPORT_2026-12-13.md:18` records scheduler support as NOT ESTABLISHED). A saved configuration therefore never executes.

**Goal:** a single-process, persistent, sequential historical job runner inside the existing API application, reusing the canonical `HistoricalCandleService`, provider adapters, `CandleRepository`, catalog, credential store and write coordinator. Two capabilities:

1. **Scheduled incremental sync** for explicitly scheduled and enabled configurations.
2. **Manual backfill** initiated by the local owner: one instrument, one interval, explicit `from`/`to`, chunked, checkpointed, resumable, cancellable.

Option-chain snapshot scheduling is a **separate follow-up workstream** (owner decision Q2; §5.13) because snapshots are point-in-time observations, not reconstructable candle ranges.

**Non-goals:** a second server, worker service, external database, queue broker or scheduler dependency; generic job frameworks; bulk exchange-wide backfill; expired-contract backfill in v1 (Upstox Plus required, FYERS expired intraday gated OFF, FYERS expired daily deliberately excluded from v1); any change to provider parsing or the canonical data model except the minimum needed for documented timestamp/cancellation support; Product Requirements §5.3 automatic provider selection.

## 2. Binding owner decisions (2026-12-13)

| # | Decision |
|---|---|
| Q1 | `scheduleJson` = `{ "everyMinutes": 60 }`, configurable 5–1,440; default 60; `null` = unscheduled; missed runs coalesce (no catch-up burst). |
| Q2 | Snapshot capture only 09:15–15:30 IST, Mon–Fri; mandatory timestamp freshness validation, stale skipped; snapshot scheduling is a separate workstream. |
| Q3 | Rate gates shared with manual requests, interactive first, cooldowns honored: **FYERS 500 scheduled Data API requests/day, max 1 request per 1.3 s** (shared Data API quota category); **Upstox 200 scheduled requests per rolling 30 min per applicable API quota bucket, max 1 request/s** (per API, per user). Ceilings, not replacements for provider limits; cannot guarantee no day-block from other clients. |
| Q4 | Accept weekdays-only for v1. Do not assume providers return empty data on holidays. Validate timestamps; skip stale captures. |
| Q5 | Backend first. Schedule editor + job-status view must exist before scheduled execution is enabled or the feature is complete. |
| Q6 | Backfill: ≤5 chunks per scheduler tick globally, sequential; ≤100 actual HTTP attempts per provider per day for backfill, counting retries, failures, timeouts and fallback-provider calls. |

## 3. Verified current state

### 3.1 What exists

| Area | Verified state | Consequence |
|---|---|---|
| Historical contracts | `packages/contracts/src/historical.ts` defines `HistoricalCandle`, `CandleRangeRequest`, `HistoricalSyncConfig`. `scheduleJson`/`dateRangeJson`/`providerPolicyJson` are opaque strings. `fromMs/toMs` are inclusive on canonical candle-start. | Introduce versioned Zod schemas for schedule/backfill/job contracts; stop interpreting arbitrary JSON. |
| Persistence | `historical_candles` PK `(canonical_id, interval, ts_ms)`; `historical_sync_configs` unique `(canonical_id, interval)` with `enabled`, `date_range_json`, `schedule_json`, `provider_policy_json`. | Existing rows retained; one additive migration for durable job state. |
| Candle writes | `packages/database/src/repositories/candles.ts` transactional first-write-wins; conflicts recorded as CONFLICT notes; same-provider refresh is explicit. | Preserve first-write-wins; never silently refresh; distinguish inserted/unchanged/conflict/refreshed without double-counting replayed chunks. |
| Sync-config repository | `CandleRepository.putSyncConfig/getSyncConfig/listSyncConfigs/deleteSyncConfig` (`packages/database/src/repositories/candles.ts`). | Reuse; add a separate job repository rather than overloading config rows. |
| Historical service | `fetchOnDemand()` resolves mappings, tries providers sequentially, normalizes IST period starts, filters the exact window, persists, returns the canonical persisted set (paged read-back). Error path converts provider errors to `REQUEST_ERROR` reports and continues. | Single ingestion path. Scheduler never reparses payloads or writes candles directly. Record and quota-account every actual provider attempt. |
| `runSync()` | Exists; reads `dateRangeJson` + provider preference; **defaults to the last 30 days when bounds are absent**; no schedule interpretation, job record, checkpoint or incremental cursor. | Refactor before any timer connection. A scheduler must never inherit the implicit 30-day fallback. |
| Provider adapters | Upstox filters date-only responses to the chunk on canonical IST starts; FYERS chunks long windows and clamps to completed candles. | Keep protocol/parsing in adapters; runner passes small bounded ranges. |
| Provider wrappers | `apps/api/src/upstox-historical-provider.ts`, `fyers-historical-provider.ts` read credentials per request; FYERS shares cooldown with option-chain; expired-intraday is gated OFF. | Never pin credentials; auth failures become a paused/auth-required job, never no-data. |
| Production composition | `apps/api/src/index.ts` constructs M5 services once; Phase 4B allowlist live for tested scope; no production historical scheduler. | Add exactly one scheduler at this composition root. |
| API | `/api/historical` cached reads, coverage, local-owner on-demand fetch, sync-config CRUD (GET/POST/DELETE). | Add bounded local-owner job operations; keep on-demand endpoint intact. |
| WebUI | `HistoricalPanel.tsx` adds/enables/removes configs; new configs `enabled: true, scheduleJson: null`; no schedule editor or job progress UI. | `scheduleJson: null` stays unscheduled; existing enabled configs never auto-start. |
| Write coordination | `CatalogWriteCoordinator` `I`/`B` priorities with async-local scope propagation; refresh can own the permit. | Short `B` scopes around persistence/checkpoints only; never held over broker HTTP. |
| Shutdown | `apps/api/src/index.ts` drains catalog refresh/children before DB close. | Scheduler stops, aborts, awaits settlement, then the existing sequence continues. |
| Cancellation | `fetchCandles()` has no `AbortSignal`; `fetchWithTimeout()` overwrites `RequestInit.signal` (`packages/market-core/src/provider.ts:179`); retry sleeps are not abortable. | Add cooperative cancellation end-to-end; cancellation intent must be durable. |
| Provider selection | Explicit preference honored; otherwise deterministic ProviderId fallback (FYERS first). Product Requirements §5.3 automatic selection explicitly NOT implemented. | Preserve; do not smuggle §5.3 into this work. |

### 3.2 Current-state conclusion

Configuration persistence and a reusable fetch service exist; **no scheduler** (due-time calculation, run history, durable claim, checkpoint, resumption, retry queue, progress reporting, run/cancel API, lifecycle owner) exists. Existing `scheduleJson: null` configs must not start merely because a scheduler is added.

### 3.3 Baseline preconditions (separate from scheduler scope)

- **Repair-path identical-values note:** `packages/database/src/candle-anchor-repair.ts` records a CONFLICT note for a normalized-key collision even when both candle values are identical; the candle repository distinguishes identical values from true conflicts. Fix and independently audit this small issue before scheduler implementation is authorized; it must not be folded silently into the scheduler feature.
- Re-verify current HEAD, working tree, migration journal and CI before implementation (this document's code inventory can age).

## 4. Constraints (already fixed)

- No generic scheduler/queue/worker framework: “Do not introduce a separate scheduler … without a justified ADR” (`M5_PHASE_4B_EXECUTION_PLAN.md` §8); “No generic ingestion platform, enterprise scheduler, queue or worker framework” (`CHATGPT_HANDOFF_CONTEXT.md` §4); “do not create a second scheduler” (`M6_C_PLAN.md:265`). → S1b ADR is a required work package.
- One canonical services foundation; REST/MCP/WebUI/scheduler share services. No parallel market logic.
- No fabricated data; provider restrictions become UNAVAILABLE reports/notes.
- WebUI owns operational configuration; MCP does not modify schedules, budgets or provider selection.
- Single local owner instance with LAN clients; no distributed coordination. A durable lease is a safety guard, not multi-worker hosting.
- Background work skips, never queues, while catalog refresh owns the write permit (`contracts/src/index.ts:82`).
- Free tier only (owner decision 2026-12-13): FYERS Standard, no Prime, no Upstox Plus.

## 5. Architecture

### 5.1 Ownership and module boundaries

| Responsibility | Owner |
|---|---|
| Schedule/backfill/job contracts | `packages/contracts` (focused `historical-sync.ts` if `historical.ts` is crowded) |
| Pure schedule parsing, due-time, cursor/range planning, chunk planning | `packages/market-core/src/historical/` |
| Provider calls, mapping resolution, IST canonicalization, exact-window filtering, persistence | Existing `HistoricalCandleService` + adapters |
| Durable run records, atomic claims, lease/heartbeat, checkpoints, idempotency, progress queries | `packages/database/src/repositories/` + additive migration |
| Timer, one-worker queue, startup recovery, lifecycle, cancellation/drain | One API-owned `HistoricalSyncScheduler` composed once in `apps/api/src/index.ts` |
| Job CRUD/status/run/backfill/cancel HTTP | `apps/api/src/historical-routes.ts` or focused registered route module |
| Schedule editor, backfill request, run status, progress/cancel | `HistoricalPanel.tsx`, `apps/web/src/lib/historical.ts` |

The scheduler is an orchestrator, not a second business-logic service. MCP historical read/on-demand operations stay unchanged in v1; no scheduler administration over MCP.

### 5.2 Runtime model

- One scheduler per API process, composed after services/repositories.
- Start only after `Bun.serve()` succeeds. One bounded, unreferenced poll timer; never one timer per config.
- One global historical worker: **one active job, one physical provider request at a time**; provider calls sequential per job.
- Interactive on-demand reads have priority over queued background work through the shared request gate (§5.8).
- Missed schedules coalesce into one due run after restart; never replay every missed occurrence.
- Shutdown: stop accepting jobs, abort active fetch/retry sleep, persist resumable/interrupted state, await the worker, then the existing catalog/MCP/server/DB shutdown continues.
- Durable claim/lease so a second accidentally started process cannot run the same queued job concurrently.

### 5.3 Schedule contract (owner Q1)

`scheduleJson` is validated as:

```json
{ "everyMinutes": 60 }
```

- `everyMinutes`: integer 5–1,440; default 60 when omitted; `null` schedule = manual-only.
- `enabled: false` pauses even a valid schedule; `enabled: true` + `scheduleJson: null` remains unscheduled (preserves existing WebUI-created configs).
- Invalid JSON/shape/unknown fields → config inert, reason surfaced; never a default cadence.
- Due computation: `due = max(lastAttemptAt + everyMinutes, nextEligibleAt)`; **one coalesced attempt** when due, no burst. `lastAttemptAt` is derived from the latest job row for the config (its `scheduled_for_ms`/`created_at`), and `nextEligibleAt` is that config's latest `next_attempt_at_ms` (null = none) — no separate fields are duplicated in the gate state.
- No cron expressions, shell execution, user-supplied time zones or cron dependency. Cadence is interval-based, so no timezone is involved in due calculation; IST matters only for the daily counter key (documented assumption, §5.8).

### 5.4 Job types and durable state

One durable run/job record for scheduled incremental work and manual backfill, in a new table via one additive migration (next sequence number verified against the live journal in Phase 0; journal currently has 16 entries through `0015`, hence `0016` for the §16 ledger).

Fields (final names per Drizzle conventions):

| Field | Purpose |
|---|---|
| `run_id` | Stable unique job id |
| `config_id` nullable | Origin config; configuration snapshot retained even if edited/deleted |
| `canonical_id`, `interval` | Immutable target |
| `kind` | `SCHEDULED_INCREMENTAL` \| `MANUAL_INCREMENTAL` \| `BACKFILL` |
| `status` | `QUEUED` \| `RUNNING` \| `PAUSED` \| `SUCCEEDED` \| `PARTIAL` \| `FAILED` \| `CANCELLED` \| `INTERRUPTED` |
| `requested_from_ms`, `requested_to_ms` | Immutable inclusive bounds |
| `next_from_ms` | Durable cursor for the next uncompleted bounded request; retained on terminal jobs as the cursor floor (never cleared) |
| `next_attempt_at_ms` | Durable not-before time; claims respect it |
| `pause_reason` | e.g. `INITIAL_BACKFILL_REQUIRED`, `AUTH_REQUIRED`, `RATE_LIMITED`, `WRITE_COORDINATOR_BUSY`, `PROVIDER_UNAVAILABLE` |
| `cancel_requested_at_ms` | Durable cancellation request |
| `scheduled_for_ms` | Due occurrence; unique with config id for idempotent ticks |
| `config_snapshot_json` | Schedule/provider preference/range captured at enqueue |
| `lease_owner`, `lease_expires_at_ms`, `heartbeat_at_ms` | Atomic claim, stale-run recovery |
| `attempt_count`, `provider_requests`, `providers_tried_json`, `consecutive_empty` | Bounded diagnostics; `consecutive_empty` drives the §5.15 backoff and resets on candles, explicit `no_data` or a verified permanent restriction |
| `candles_inserted`, `candles_unchanged`, `conflicts`, `candles_refreshed`, `unavailable_json` | Replay-safe result counters, committed atomically with the chunk checkpoint |
| `last_chunk_from_ms`, `last_chunk_to_ms` | Durable chunk ledger (migration `0016`): counters are applied only when the checkpointed chunk differs from the last committed one (see §16) |
| `last_error_code`, `last_error_detail` | Sanitized, credential-free |
| `created_at`, `started_at`, `finished_at`, `updated_at` | Lifecycle audit |

Rules: unique idempotency key `(config_id, scheduled_for_ms)` for scheduled runs; atomic claim inside SQLite transaction respecting `next_attempt_at_ms` and expired leases; target/bounds immutable after enqueue (config edits affect future jobs only); cancellation persisted and checked before dispatch, after HTTP, and before the next chunk commit. **Lease/heartbeat:** lease TTL 120 s, heartbeat every 30 s and before/after each chunk, written at `B` priority in a short transaction (a busy permit skips the heartbeat; the lease may then expire, in which case stale recovery marks the job `INTERRUPTED` with its confirmed cursor and it resumes from the checkpoint — never marked succeeded, never double-advanced). **The worker re-validates `lease_owner` immediately before committing each chunk**; if the lease was reclaimed, it abandons without committing. Stale recovery runs at startup and on claim. **Job-history retention (per status, Phase 1 scope):** terminal `SUCCEEDED`/`CANCELLED` jobs are pruned after 90 days (always keeping the latest 5 per config); `FAILED`/`PARTIAL`/`INTERRUPTED` after 180 days; `PAUSED`/`QUEUED`/`RUNNING` are never pruned. The cleanup is part of Phase 1’s repository scope.

Gate budget state (rate counters, backfill attempt counters) remains small operational JSON in `app_meta["historical_scheduler_state"]` (§5.8) with atomic `BEGIN IMMEDIATE` updates; job execution state lives in the job table.

### 5.5 Incremental cursor rules

1. Read the latest stored canonical candle timestamp for `(canonicalId, interval)` **and the persisted cursor floor** = the maximum `next_from_ms` across that config’s terminal jobs (the floor is retained on the terminal job row and never cleared). Effective start = `max(latest stored candle, floor)`.
2. No stored candle **and no floor** → do not invent a start date; mark `INITIAL_BACKFILL_REQUIRED` and require an explicit backfill range. A floor with no candles takes precedence over this rule: continue from the floor.
3. Else compute next completed end bucket using IST period anchors and interval semantics; exclude the current incomplete candle (FYERS `range_to` must be before the active candle end, per docs).
4. Start from a small configurable overlap behind the **effective start** `max(latest stored candle, floor)` (default two interval buckets) so corrections/boundary differences are observable; PK dedupe keeps identical re-fetches idempotent, conflicts are reported not overwritten. The overlap never re-requests a range excluded by the cursor floor.
5. `getCoverage()` approximate gaps are never the backfill cursor source (weekday-only estimate ≠ trading calendar).
6. The end-bucket calculator is a pure, timezone-tested helper using `normalizeCandleStartMs()` and IST date helpers; never slice UTC ISO strings.

### 5.6 Manual backfill rules

- One canonical instrument, one interval, one inclusive range per job; explicit dates only (no null/auto-max/all-instrument).
- Resolve native identifiers through the catalog; never trust a caller-supplied native id when a catalog exists.
- Preview before start: dates, provider policy, availability limitations, estimated chunk count, known unsupported entitlements.
- Chunk into provider-safe windows (§5.7); count every provider attempt and physical request against the correct gate.
- Commit one chunk's candles/notes/counters/checkpoint before advancing `next_from_ms`; a crash may replay a chunk (first-write-wins safe); never advance before persistence confirms.
- Pause with a resumable cursor at the per-run budget; no unbounded loop.
- Scheduled sync never auto-creates a multi-year backfill; backfill stays a separate operator action.
- **Caps (owner Q6):** ≤5 chunks per scheduler tick globally, sequential; ≤100 actual HTTP attempts per provider per IST day for backfill, counting retries, failures, timeouts and fallback-provider calls. Backfill counters are persisted per provider/day and survive restart.

### 5.7 Provider-safe chunk planning

Prefer adapter-owned or provider-owned limit metadata; no duplicated protocol constants in UI.

| Interval | Common-safe maximum when both providers may be tried | Basis |
|---|---|---|
| 1–15 min | 1 calendar month | Upstox V3 tighter than FYERS 100 days |
| >15–300 min | 1 quarter, capped at FYERS 100 days | Upstox quarter vs FYERS 100 days |
| 1–5 h | 1 quarter, capped at FYERS 100 days | same |
| 1D/1W/1M | 366 calendar days | FYERS tighter |

Calendar-aware month/quarter arithmetic with inclusive endpoint tests, not 30/90-day approximations. Adapter chunking stays enabled as defense in depth. **v1 always uses the common-safe window** (even for a provider-pinned job): `fetchOnDemand` falls back to other providers after a preference, so a single provider's looser limit cannot be proven safe yet; relaxing this is deferred until fallback is provably controllable.

Before sending a chunk, check **availability start bounds** separately from per-request maximums: FYERS Standard intraday ≈ last 1 year, daily ≈ last 5 years; Upstox V3 intraday from Jan 2022, daily/weekly/monthly from Jan 2000. Do not retry a provider with an impossible window; report the limitation and let the fallback policy proceed.

### 5.8 Request gate, quota domains and budgets

**Owner Q3 binds: shared gates, interactive priority, ceilings.**

**Quota-domain model:**
- **Upstox:** limits are per API and per user → separate gate per documented API family; historical-candle callers (manual + scheduled) share `UPSTOX:<historical-candle API>`; other families get their own gates. Do not collapse unrelated Upstox APIs into one bucket unless official docs say so.
- **FYERS:** one shared Standard **Data API** category gate across History, Quotes, Depth, Option Chain, Screeners etc.; separate gates for other categories.
- Gate identity = provider + documented quota family (+ stable account identity where safely available; never raw tokens). If account identity is unavailable, document the single-account assumption and use one conservative gate.

**Mechanics:**
- Wrapped `FetchLike` injected at composition into every REST adapter. Every physical HTTP request counts once: adapter chunk loops per chunk, `fetchWithRetry` per attempt, fallback-provider calls included.
- Context via `AsyncLocalStorage` (`INTERACTIVE`/`SCHEDULED`/`BACKFILL`), following `apps/api/src/catalog-write-coordinator.ts:106`.
- Two lanes: interactive first, bounded aging (default 60 s) prevents scheduler starvation.
- **Ceilings (scheduler lane):** FYERS 500 scheduled Data API requests/day, min spacing 1.3 s; Upstox 200 scheduled requests per rolling 30 min per bucket, min spacing 1 s. Interactive requests are counted in the same durable windows but never refused by these ceilings.
- Persisted in `app_meta["historical_scheduler_state"]`: FYERS daily counter (IST-date keyed — a **documented assumption**, since official docs do not state a reset timezone; provider hints/cooldowns take precedence and a rollover is never proof the provider reset), Upstox per-bucket rolling timestamp arrays pruned by time only, and per-provider/IST-day backfill attempt counters (the same IST-key assumption applies to the 100/day backfill cap). Corrupt state fails closed; owner reset route `POST /api/historical/scheduler/reset-budget` (local owner) records the reset.
- State writes use priority `B`; if the permit is busy, scheduled/backfill attempts abandon **before any HTTP** (no state write, no budget consumed; derived/logged skip, retried next tick). Interactive requests are never abandoned by the busy permit; their counts are kept in a bounded in-memory ring and flushed on the next runner tick / successful scheduled state write (loss at shutdown = documented lower bound). `BEGIN IMMEDIATE` covers only the counter update, never the HTTP call.
- `fetchWithRetry` currently retries any thrown error: a typed `RATE_GATE_DEFERRED` sentinel is rethrown immediately, and `HistoricalCandleService.fetchOnDemand`/`capture()` must surface it as a typed deferral (not `REQUEST_ERROR`/string) so the runner does not advance `lastAttemptAt`.
- Honour `Retry-After` (FYERS also `X-Retry-After-Ms`); a 429 pauses that quota-domain queue with durable `next_attempt_at_ms` + pause reason; no hot retry. Treat FYERS repeated per-minute breaches as serious (day-block warning).
- Permanent vs transient outcomes are classified distinctly (auth, entitlement, invalid request, unsupported resolution, plan-window restriction, network). Permanent failures are not retried as transient.
- Outside-MarketHub calls are invisible: document, keep headroom, obey provider headers. Ceilings reduce risk; they cannot guarantee no day-block.

### 5.9 Write coordination and transaction boundaries

Never hold a catalog-write scope over broker HTTP. Per chunk:

1. Claim/heartbeat the run in a short DB transaction.
2. Fetch one bounded chunk through the request gate with an `AbortSignal`; no write scope held during HTTP.
3. Acquire a `B` write scope. If refresh owns/releasing/unknown → release/skip, cursor unchanged, retry later.
4. In a bounded transaction persist candles + conflict/unavailability notes + counter deltas + `next_from_ms` checkpoint together. Crash after candles before checkpoint → replay is safe and must not double-count. **Owner decision 2026-12-14: this must be ONE atomic transaction (candle writes, notes, ledger outcome, counters, cursor). A ledger written separately after candle persistence does not close the crash window. The exact design (transaction-scoped repository operations, no nested `BEGIN IMMEDIATE`) is in §16 WP-R4.**
5. Release before the next provider request.

The current `runSync` `B` preflight vs the repository's `I` assertion must be resolved so background work skips rather than throws; tests prove a refresh acquiring ownership between chunks leaves the chunk resumable.

### 5.10 Progress and replay-safe accounting

- Extend the internal chunk persistence result to `inserted`/`unchanged`/`conflicts`/`refreshed` with stable meanings (inserted = newly committed canonical rows, not provider rows; unchanged = equal existing rows; conflicts = retained conflict evidence without overwrite; refreshed = explicit refresh mode only, normally zero in v1).
- Persist counters, notes and cursor in one transaction where feasible; a failed transaction changes neither.
- If atomicity is impossible, design a durable per-chunk idempotency/ledger key and reconciliation before exposing cumulative counters; at-least-once replay must not double-count.
- UI progress uses persisted counters. Provider rows received, provider requests attempted and canonical rows inserted are named separately. Provider response counts are diagnostics, not committed progress.

### 5.11 Cancellation and shutdown

- Add an optional `AbortSignal` to the historical provider/service boundary.
- `fetchWithTimeout()` composes caller cancellation with its own timeout instead of overwriting the signal.
- Retry delays abortable; never wait out Retry-After/backoff after cancellation or shutdown.
- Cancellation during HTTP never persists a partial/unknown response; cursor stays at the current chunk.
- Graceful shutdown: stop timer, stop claiming, abort HTTP/retry sleep, persist `INTERRUPTED`/`PAUSED` with the confirmed cursor, await worker, then existing shutdown ordering.
- Startup: stale `RUNNING` leases → `INTERRUPTED`, offer safe resumption; never assume a disappeared process finished its job.

### 5.12 API / WebUI / MCP surface (owner Q5 gate)

All mutations local-owner-only via `isLocalPeer()`; no new login model.

| Operation | Behavior |
|---|---|
| List configs + job status | enabled/disabled, scheduled/manual-only, next due, last run, status/progress |
| Save schedule | validate/store `{everyMinutes}`; `null` = unscheduled |
| Run incremental now | enqueue one manual incremental job; no history → `INITIAL_BACKFILL_REQUIRED` |
| Preview backfill | validate target/range/interval/provider constraints, estimated chunks; no provider call |
| Start backfill | one durable backfill job from explicit bounds |
| Read job details | range, cursor, counts, providers attempted, sanitized errors, resumability |
| Cancel job | durable cancel request; worker stops at the next safe boundary retaining checkpoint |

`/api/historical/fetch` stays the synchronous on-demand path (does not mutate saved config) and shares the request gate. WebUI: schedule editor (`everyMinutes`, enable/disable, clear), “Run incremental now”, backfill form with preview, job list/detail (all states; completed-through date, candle/conflict counts, providers tried, next retry, sanitized reason), resume/cancel for resumable/active jobs, no auto-start for existing `enabled: true, scheduleJson: null`. MCP read/on-demand unchanged.

### 5.13 Snapshot scheduling (separate workstream, owner Q2)

- Only 09:15–15:30 IST, Mon–Fri; outside the window a due capture defers to the next session.
- **T0 blocking preflight:** both adapters hardcode `observationTimestamp: null` (`broker-upstox/src/option-chain.ts:127`, `broker-fyers/src/option-chain.ts:201`). Determine from official docs whether an observation timestamp exists; if not, **STOP and re-decide with the owner** (freshness only for providers that have one, or documented capture-time freshness). No silent bypass.
- Freshness enforced at the storage boundary (`OptionChainSnapshotService.capture()` before `putSnapshot`), not the runner: missing or older than a bounded age → `STALE_SKIPPED`, never stored as fresh.
- Holidays: no calendar assumption; `NO_DATA`/`ERROR` recorded honestly, never success.
- `strikeRangeJson` non-null is rejected by the service today → reported as a config error.
- Snapshot captures reuse the runner loop, request gate and `app_meta` state, but do **not** create historical job-table rows in v1 (point-in-time captures have no candle cursor; the historical `kind` enum stays candle-only). Their outcomes go to the scheduler state map, which carries a `captures` map keyed by config id with the last handled `scheduledForMs` (duplicate ticks are idempotent against it). Captures count against the Upstox option-chain bucket (separate from historical); stored snapshots remain governed by existing snapshot retention.
- FYERS expired-intraday stays gated OFF; snapshots use active chains only.

### 5.14 Failure semantics

| Condition | Expected behavior |
|---|---|
| FYERS token missing/expired | Pause/fail the provider attempt as `AUTH_REQUIRED`/`AUTH_EXPIRED`; no login popup, no credential mutation, no false no-data note |
| Upstox token missing | Auth-required attempt; eligible alternate provider may proceed under existing fallback |
| FYERS Standard history bound exceeded | Report provider-specific plan/date limit; never retry the same unsupported window |
| Upstox V3 retrieval window exceeded | Planner prevents it; adapter still validates/chunks defensively |
| 429 / provider rate-limit block | Honor wait hints; stop dispatch to that provider until eligible; retain cursor; resume later |
| 401/403/entitlement denied | No blind retry; report restriction; alternate provider only where legitimate |
| Empty / no-data response | Preserve explicit provider semantics; never infer a market holiday as a confirmed missing candle; range notes scoped to the actual request window (§5.15) |
| One provider fails, other succeeds | Keep the partial provider outcome; job may end `PARTIAL` while recording the failed attempt honestly |
| Both providers fail transiently | Pause/retry later with durable backoff; never mark succeeded |
| Process exits during HTTP or persistence | Re-fetch the current chunk on resume; idempotent keys + checkpoints prevent duplicate completion |
| Catalog refresh owns the write permit | Background chunk skips at the persistence boundary, records a retryable pause, claims no success |
| Config disabled/deleted while queued | Scheduled job does not start. **Policy for a running job:** it finishes the current chunk, persists its checkpoint, then pauses with `pause_reason: CONFIG_DISABLED` (or is cancelled if the config was deleted) and performs no further chunks; its configuration snapshot keeps the job meaningful, and it can be resumed/cancelled manually. |
| Retention cleanup overlaps | Coordinate through the same write guard; retention must not race a historical chunk transaction |

**A job is `SUCCEEDED` only when every requested chunk was completed or explicitly classified as a provider limitation under a defined terminal policy.** A partial provider response, retry wait, missing token or unprocessed cursor is never success.

### 5.15 `no_data` / empty-response policy for recurrent jobs

> **Superseded in part by owner decision 2026-12-14 (§16 WP-R2):** a chunk is checkpointed with zero counters only when at least one provider was tried or skipped via an authoritative note covering the exact range, every such provider returned an authoritative outcome (explicit `NO_DATA` or verified permanent restriction), and none was transient/auth/deferred/empty; the `no_data` bullet below is also subject to that all-provider rule. The remaining text applies to the non-authoritative empty case.

- **Explicit provider `no_data`:** `fetchOnDemand` records an authoritative `UNAVAILABLE` note for that provider covering the request, and `assessGaps` treats those buckets as unavailable. For scheduled jobs the note is scoped to the exact chunk, the job records a `NO_DATA` outcome in `unavailable_json` (job status `SUCCEEDED` if every chunk completed, else `PARTIAL`), and the runner persists a cursor floor (`next_from_ms` = chunk end + 1) so the noted range is not re-requested. §5.5 rule 1 therefore reads: latest stored candle **or** the persisted cursor floor. The note remains authoritative for that provider/range; a later-available range is a new window and notes are never fabricated from emptiness.
- **Empty response without `no_data`:** the cursor does not advance; the job pauses with a durable `next_attempt_at_ms` backoff (doubling from the cadence up to 24 h, `pause_reason: PROVIDER_EMPTY`), and after 5 consecutive empties it pauses until owner resume or config change. No `UNAVAILABLE` note is written.
- Both cases are tested in Phase 2/4 with fake clocks (holiday-style empty result, explicit no_data, repeated empties → bounded backoff).

## 6. Official provider limits (source-verified 2026-12-13)

| Provider | Window | Limit |
|---|---|---|
| FYERS Data APIs Standard | s / min / day | 5 / 50 / 5,000 |
| FYERS Data APIs Prime (N/A) | s / min / day | 10 / 500 / 500,000 |
| FYERS expired F&O intraday Standard | day | 10 requests (path gated OFF) |
| FYERS block rule | — | >3 per-minute breaches/day → rest-of-day block |
| FYERS History size | minutes / 1D-1W-1M | 100 days / 366 days |
| Upstox Other Standard APIs | s / min / 30 min | 50 / 500 / 2,000 |
| Upstox V3 active size | 1–15m / >15m+h / 1D | 1 month / 1 quarter / 1 decade |
| Upstox expired V2 | — | Plus required (not subscribed) |

Sources: FYERS Plans & Limits, rate-limit support article, Historical Data API; Upstox Rate Limits and expired historical candle pages (Appendix A).

## 7. Phased implementation (each phase = a bounded assignment with tests + independent audit)

### Phase 0 — Implementation preflight (read-only)
Reconfirm HEAD/working tree; search every call site of `runSync`, `scheduleJson`, `fetchOnDemand`, provider wrappers, fallback logic, `fetchWithTimeout`, `fetchWithRetry`, REST `fetchImpl`; produce the quota-domain/call-site matrix; trace the persistence result path and atomicity; confirm abort/timeout/retry/write-coordinator semantics; verify the migration journal/next number from the live repo; re-check official pages; deliver call-site map, unresolved decisions, additive schema proposal, exact file allowlist and phased breakdown. **No live call, scheduler start, migration, edit or DB write.**
**Gate:** matrix + verified fallback behavior + persistence/counter path + cancellation findings + migration finding + provider table + contracts/migration outline.

### Phase 1 — Contracts and durable job repository
Versioned schedule/backfill/job contracts; `scheduleJson: null` manual-only preserved; additive migration (journal-verified number) with job state, unique scheduled-occurrence key, cursor, lease, timestamps, sanitized outcome; `HistoricalSyncRepository` with atomic enqueue/claim/heartbeat/checkpoint/finish/cancel enforcing `next_attempt_at_ms`, persisting `cancel_requested_at_ms` and `pause_reason`; replay-safe chunk outcome/ledger design; migration/upgrade/lease/idempotency/FK tests.
**Gate:** fresh + upgrade DB pass; duplicate ticks cannot create duplicate scheduled jobs; no scheduler or provider call started.

### Phase 2 — Safe one-shot incremental runner
Remove the implicit 30-day fallback (`INITIAL_BACKFILL_REQUIRED` instead); pure IST schedule/cursor/completed-candle helpers; bounded window planning from provider-owned constraints; single-worker one-chunk execution with durable checkpoint; background write-scope behavior (§5.9); end-to-end cancellation (§5.11); quota-domain gates connected to every in-scope caller/wrapper (physical requests incl. retries/fallbacks).
**Gate:** fake-provider tests prove chunk bounds, inclusive windows, no cursor advance on failure/skip, replay idempotency and non-duplicated counters, on-demand priority, per-API quota accounting, durable retry timing, end-to-end cancellation, refresh exclusion. No timer-driven execution yet. **Remediation WPs R0–R5 (§16) are part of Phase 2 and must be audited READY before Phase 3.**

### Phase 3 — Explicit resumable backfill
Local-owner preview/start/detail/cancel endpoints + WebUI; one canonical id/interval/explicit range; per-provider eligibility and chunk estimate before Start; one global worker; pause at the per-run budget and resume from `next_from_ms`; Q6 caps enforced and persisted.
**Gate:** offline end-to-end multi-chunk, cancel mid-job, restart recovery, provider-limit pause, auth expiry, partial completion. Live backfill separately authorized.

### Phase 4 — Scheduled incremental execution
Schedule editor/validation; only valid non-null schedule + enabled is eligible; one coalescing poll timer, due calculation, enqueue idempotency, misfire policy, single worker, startup recovery; start after listener, stop/abort/drain before DB close; job status/progress in the Historical Panel and diagnostics.
**Gate:** fake-clock tests for `everyMinutes` schedules, missed schedules, duplicate ticks, disabled configs, restarts, graceful shutdown, one-worker enforcement. Scheduler disabled by default until live activation is separately approved.

### Phase 5 — Controlled live canary (separate authorization)
One low-risk instrument/interval/provider at a time; verified full backup before any risky operation; observe request counts, waits, token expiry, latency, conflicts, coverage, restart recovery; expand only after documented review; never full-catalog backfill by default.
**Gate:** measured evidence, zero unhandled worker failures, no limit breach, clean restart/resume, reconciled counts, owner approval.

### Phase 6 (separate workstream) — Snapshot scheduling
T0 preflight (§5.13); T1 session window + freshness + honest outcomes + config errors; T2 capture due computation/status; T3 offline end-to-end + audit.

## 8. STOP conditions

1. A second scheduler/queue/worker framework would be required.
2. Correctness depends on a holiday calendar no verified source provides (weekday-only accepted, Q4).
3. The write-priority gap cannot be closed without changing interactive semantics.
4. Rate accounting cannot be shared across quota domains, or a 429/day-block occurs during verification.
5. An attempt would run with no saved config or an invalid schedule by defaulting cadence.
6. An attempt would hit an expired path without its gate satisfied.
7. Any test would need a live provider call (live verification is separately authorized).
8. Cancellation cannot be made durable and effective before scheduler activation.
9. Progress counters cannot be made replay-safe before exposing them.
10. The atomic chunk/ledger transaction (§16 WP-R4) cannot be implemented without violating the no-lock-over-HTTP rule.
11. A live interactive path is still classified as scheduled traffic after WP-R3.

## 9. Acceptance criteria (offline)

- No production scheduler call site until the Phase 4 audit is READY; scheduler OFF by default.
- Every job bounded, idempotent, single-flight, durably checkpointed, honestly reported.
- Missed intervals coalesce into one attempt.
- Invalid configs inert; existing `enabled:true, scheduleJson:null` never auto-start.
- No implicit 30-day fallback; no history → `INITIAL_BACKFILL_REQUIRED`.
- Gate state survives restart; FYERS counter IST-keyed as a documented assumption; Upstox windows prune by timestamp; interactive first with bounded fairness and never refused by the ceiling.
- Backfill resumes from the durable cursor, never exceeds provider-safe sizes, and stays within Q6 caps (counted incl. retries/failures/timeouts/fallbacks).
- Counters replay-safe; chunk persistence + checkpoint + counters atomic or ledger-reconciled.
- Cancellation durable and effective end-to-end.
- Snapshot captures only in session, stale skipped.
- One additive migration; existing rows preserved.
- Full suite green; no live provider call in tests.
- Authoritative-empty rule and atomic chunk/ledger commit are implemented as decided (§16); every live interactive path runs in the INTERACTIVE context.

## 10. Required test matrix

See the merged matrix: schedule schema (null, invalid JSON, unknown fields (the Q1 shape has no version field), out-of-range, valid); due-time/coalescing/weekday-independent intervals; config compatibility; cursor calculation (no history, intraday/daily/weekly/monthly anchors, incomplete candle, overlap); chunk planner boundaries (1 month, quarter, 100/366 days, leap years, month/year ends, availability bounds); adapter integration (Upstox date-only inclusive + canonical filter, FYERS completed-candle range); persistence (first-write-wins, dedupe, conflict notes, counter semantics, atomicity/ledger, replay); job repository (claim, lease expiry, unique occurrence, heartbeat, transitions, stale RUNNING recovery); retry/rate (per-physical request, per-API Upstox gates, FYERS category gate, headers, durable next attempt, no hot retry, day-block state); provider independence (both directions, plan windows, request counting); credentials (missing/expired/rotated, no secrets); write coordination (permit before/between chunks, short B scope, no lock over network); cancellation/lifecycle (queued/between chunks/in-flight/retry sleep, drain before DB close, restart resume); UI/API (non-local denied, preview no provider call, validation, status rendering, cancel/resume); regression (on-demand, cached reads, coverage, adapters, MCP reads, option-chain capture, catalog refresh, full CI).

## 11. File-level map (proposed)

| Area | Likely files |
|---|---|
| Contracts | `packages/contracts/src/historical.ts` or new `historical-sync.ts` |
| Pure scheduler/planner | `packages/market-core/src/historical/schedule.ts`, `chunk-plan.ts`, `sync-runner.ts` |
| Historical service | `packages/market-core/src/historical/service.ts` (+ tests) |
| Cancellation/pacing | `packages/market-core/src/provider.ts`, both `broker-*/src/historical.ts`, API wrappers |
| DB schema/migration | `packages/database/src/schema.ts`, next additive `drizzle/00NN_*.sql` + journal/snapshot |
| Job repository | new `packages/database/src/repositories/historical-sync.ts` |
| Scheduler | new `apps/api/src/historical-sync-scheduler.ts`, composed in `apps/api/src/index.ts` |
| Routes | `apps/api/src/historical-routes.ts` or new `historical-job-routes.ts` |
| WebUI | `HistoricalPanel.tsx`, `apps/web/src/lib/historical.ts` |
| Tests | `tests/market/`, `tests/providers/`, `tests/api/`, `tests/web/`, `tests/database*` |

## 12. Risks

| Risk | Mitigation |
|---|---|
| FYERS day-block | spacing 1.3 s, 500/day ceiling, backfill 100/day, reactive cooldown |
| Account-wide usage invisible | documented; headroom; provider headers obeyed |
| Token expiry mid-run | `AUTH_REQUIRED`/`AUTH_EXPIRED` pause latch; no retry storm; no login attempt |
| Two instances | lease/claim guard + documented single-owner assumption; state writes atomic |
| Long backfill vs interactive | sequential worker, ≤5 chunks/tick, interactive lane first |
| No holiday calendar | weekday-only accepted (Q4); never infer missing candle from weekday estimate |
| Config churn | config snapshot at enqueue; job immutable; state pruned on delete |
| Quota reset timezone unknown | IST key documented as assumption; hints/cooldowns take precedence |

## 13. Option and metadata impact assessment

- **Provider options/selectable enums:** none added. No new provider, interval, mode or capability enum; provider identity stays fixed `UPSTOX`/`FYERS`.
- **Metadata surfaces:** the scheduler status is a read-only operational view; schedule values are form inputs validated by a backend-owned contract, not a duplicated frontend option list (AD-025 respected). The provider/capability status rendering is unchanged.
- **MCP:** no new mutation surface; MCP historical read/on-demand behavior unchanged. A read-only status resource is optional and would require an MCP parity note if added.
- **WebUI configuration ownership:** schedule, enable switch and budgets are WebUI/local-owner settings, consistent with existing operational config; AI/MCP never modifies them.
- **Data model:** one additive job table; existing candle/snapshot/config tables unchanged.

## 14. Documentation impact

On implementation: `AGENTS.md`, `PROJECT_STATUS.md`, `DATA_LIFECYCLE_AND_STORAGE.md` (scheduling), `WEBUI_AND_CONFIGURATION.md` (editor/status), `MCP_INTERFACE.md` only if a read-only status resource is added, ADR in `ARCHITECTURE_DECISIONS.md`, and this plan's outcome record.

## 15. Estimated size

Large relative to earlier increments: one additive migration + job repository, contracts, scheduler module, planner, cancellation plumbing, REST routes and WebUI work, across ~6 phases + a separate snapshot workstream. Sequential delivery with per-phase audits.

## 16. Remediation plan for the Phase 2 audit of `b23c765` (binding, 2026-12-14)

> **Status:** owner decisions recorded; implementation NOT yet approved. This section supersedes conflicting text above where noted.
> **Audit basis:** Phase 2 NOT READY (2 P1s + rate-gate/counter P2s); Phase 1 core READY; anchor-repair identical-values note still a prerequisite.

### 16.1 Owner decisions (2026-12-14)

1. **Authoritative-empty checkpointing (Q1):** checkpoint a chunk with zero candle counters only when every eligible provider returned an authoritative outcome for that exact range (explicit `NO_DATA` or verified permanent restriction). Persist unavailable evidence and advance the cursor. Any transient error, timeout, rate-limit deferral, authentication failure or unresolved provider result prevents checkpointing. Reset `consecutive_empty` after authoritative completion.
2. **Migration `0016` chunk ledger (Q2):** durable ledger; no approximate counters after crash replay. Candle writes, conflict/unavailable notes, ledger outcome, job counters and cursor checkpoint must commit **atomically**; a ledger written separately after candle persistence does not close the crash window.
3. **Interactive context now (Q3):** all active REST and MCP paths (quote/depth, futures-chain, manual option-chain snapshot capture) are live user operations and must not be treated as scheduled traffic. Future scheduled snapshot capture stays a separate workstream.

### 16.2 Work packages

| WP | Scope | Files | Tests | Gate |
|---|---|---|---|---|
| R0 | Anchor repair: write a CONFLICT note only when the two normalized rows differ in OHLCV/volume/OI (identical observations merge silently) | `packages/database/src/candle-anchor-repair.ts`, `tests/market/candle-anchor-repair.test.ts` | identical collision → 1 row, 0 notes; differing collision → note preserved | Audited before R1 |
| R1 | Scheduled resume from the job’s durable bounds: compute the incremental plan at enqueue and persist it as `requested_from_ms`/`requested_to_ms`; execution always uses `next_from_ms ?? requested_from_ms` → `requested_to_ms`; plan never recomputed for a bounded job. **Sentinel:** when no plan is possible at enqueue, persist `requested_from_ms = requested_to_ms = 0`; a job with `requested_to_ms > requested_from_ms` resumes by cursor, while the sentinel keeps the existing first-run evaluation (`INITIAL_BACKFILL_REQUIRED` / `EMPTY_COMPLETED_RANGE`) and is never resumed as a range | `packages/market-core/src/historical/sync-runner.ts`, `packages/database/src/repositories/historical-sync-jobs.ts` | multi-chunk scheduled job advances one chunk per tick; restart resumes from checkpoint; empty first chunk parks without advancing; coalescing unchanged | Full suite green |
| R2 | Aggregate provider outcomes before checkpointing: service result gains per-provider `outcome` (`PERSISTED`/`NO_DATA`/`PERMANENT`/`EMPTY`/`TRANSIENT`/`AUTH`/`DEFERRED`). Mapping from existing reports: `NO_DATA`→NO_DATA; `ENTITLEMENT`/`DATE_LIMIT`→PERMANENT; `REQUEST_ERROR`→TRANSIENT; thrown auth→AUTH; `RATE_GATE_DEFERRED`→DEFERRED; successful response with no candles→EMPTY; rows persisted→PERSISTED. **Rule:** if any rows were persisted → checkpoint. For a **zero-counter** checkpoint, require: at least one provider either tried or skipped because an authoritative `UNAVAILABLE` note fully covers the exact range (a skip is classified `PERMANENT`, since the note is the persisted evidence), every such provider ∈ {NO_DATA, PERMANENT}, and none ∈ {TRANSIENT, AUTH, DEFERRED, EMPTY}. Zero eligible providers (no mapping) → no checkpoint, pause `PROVIDER_UNAVAILABLE`. | `packages/market-core/src/historical/service.ts`, `.../sync-runner.ts` | NO_DATA+timeout → no checkpoint; both NO_DATA → zero-counter checkpoint; PERSISTED+timeout → checkpoint; EMPTY → backoff/park; AUTH → auth pause; DEFERRED → rate pause; no eligible provider → pause | Full suite green |
| R3 | Rate gate: INTERACTIVE context on on-demand quote/depth/futures REST, snapshot capture REST and the quote/futures/snapshot MCP operations; serialize admission per bucket **in the one shared gated fetcher instance** (`apps/api/src/index.ts`), so adapters cannot hold separate mutexes (assess → wait → re-assess → reserve); persist pruned state and bound stored windows (keep at most ceiling+1 timestamps per bucket, oldest dropped; Upstox additionally pruned by its 30-min window) | `packages/market-core/src/historical/rate-gate-runtime.ts`, `apps/api/src/on-demand-routes.ts`, `apps/api/src/snapshot-routes.ts`, `apps/api/src/mcp-services.ts`, tests | concurrency respects spacing/caps; saved state has no expired timestamps and is bounded; one composition test per INTERACTIVE path | Full suite green |
| R4 | Atomic chunk + ledger: migration `0016` adds `last_chunk_from_ms`/`last_chunk_to_ms` to `historical_sync_jobs`. Split the service into `fetchChunk()` (provider loop, normalization, window filter, notes to add, per-provider outcomes; **no writes**) and a persist step; `fetchOnDemand()` keeps composing both for REST/MCP (one shared path). New `CandleStore.withWriteTransaction(fn)` seam implemented by `CandleRepository` (guard `B`, one `BEGIN IMMEDIATE`). The repository exposes transaction-scoped `upsertCandlesInTx`/`addRangeNote` so no nested `BEGIN` occurs. Runner: fetch (no lock over HTTP) → if permit busy, skip with cursor unchanged → one transaction { upsert, notes, ledger-guarded counters, cursor } commit/rollback. `provider_requests` = physical attempts from the gate; `providers_tried_json` separate | `packages/market-core/src/historical/{service,sync-runner}.ts`, `packages/database/src/{schema.ts,repositories/candles.ts,repositories/historical-sync-jobs.ts}`, `packages/database/drizzle/0016_*.sql`, tests | checkpoint failure inside tx → no candle rows and no cursor change; exact counters after simulated crash replay; ledger prevents double counting; busy permit → nothing persisted; upgrade `0015→0016` | Full suite green |
| R5 | Independent re-audit of the whole Phase 2 at the final commit | — | Audit report | READY required before Phase 3 |

### 16.3 R4 transaction constraints

- Interactive callers keep their existing `I` write scope; the shared persist path inherits it. The `B` scope is acquired only by the runner path (skip, cursor unchanged, when the permit is busy).
- The `withWriteTransaction` callback must not await while the transaction is open on the shared connection (persist work only: upsert, notes, counters, cursor).
- `checkpoint` is already a bare `UPDATE` (`packages/database/src/repositories/historical-sync-jobs.ts`), so it joins the transaction without its own `BEGIN` or guard; `addRangeNote` likewise has no transaction. Only `upsertCandles` currently owns `BEGIN IMMEDIATE` and is split into a transaction-scoped inner operation shared by both callers.

### 16.4 Acceptance gates

- R0 audited before R1; each WP has targeted RED→GREEN tests, a green full suite and green CI.
- Final independent Phase 2 audit READY with no blocking/major findings before Phase 3.
- Retained gates: scheduler not composed in production, expired paths gated, free tier only, no live calls.

## 17. R6 remediation for the independent audit of 2026-12-14 (binding once approved)

> **Status:** PROPOSED 2026-12-14. Owner has not yet chosen the implementation set; R6f needs an owner decision and R6g is a Phase 4 gate. Authorizes nothing. R6b refines §16.3's scope-lifetime wording (the scope wraps persistence only, never provider HTTP).
> **Audit:** independent read-only audit at `8ca7f0a` — Phase 1 READY; Phase 2 NOT READY (2 P1, 4 P2, 1 Phase 4 gate). The cross-bucket lost-update concern was withdrawn by the auditor (single event loop).

### 17.1 Findings (verified against code)

| # | Sev | Finding | Evidence |
|---|---|---|---|
| G1 | P1 | A `TRANSIENT` provider outcome is handled as `PROVIDER_EMPTY`: it increments `consecutive_empty` and parks after 5 with no retry time | `sync-runner.ts` unresolved branch: `pauseReason` is only AUTH or EMPTY, `consecutiveEmpty: consecutive` always |
| G2 | P1 | Interactive `I` write scope is held over provider HTTP (contradicts §5.9): historical REST route, MCP historical, MCP snapshot capture, REST snapshot capture | `historical-routes.ts` `runInteractiveWrite(..., fetchOnDemand)`; `snapshot-routes.ts:87-89`; `mcp-services.ts` `withScope("I", ...)` around fetch/capture; default drain timeout 2 s (`catalog-write-coordinator.ts:33`) vs 8 s provider timeout + retries |
| G3 | P2 | Auth responses not normalized: HTTP 401 and FYERS body codes `-8/-15/-16/-17` are classified transient | service classifies only message tokens `AUTH_REQUIRED`/`TOKEN_EXPIRED`; FYERS adapter throws `FYERS_HTTP_401`; official FYERS troubleshooting documents those codes as auth errors |
| G4 | P2 | Diagnostics of a non-checkpointing chunk are discarded (providers tried, unavailable, attempts) | only `checkpoint` writes them; a pause does not checkpoint |
| G5 | P2 | Post-fetch heartbeat reuses the tick-start timestamp | both `heartbeat` calls pass the same `now` |
| G6 | P2 | Intraday completed-candle boundaries are UTC-epoch aligned, not IST-session aligned (20m, 45m and hour classes) | `lastCompletedCandleStart` floors `now / step` |
| G7 | Phase 4 | Interactive-first queue with bounded aging is not implemented (the bucket lock is FIFO) | `rate-gate-runtime.ts` promise chain |

### 17.2 Scope decisions

- **R6a–R6e proposed for implementation** (correctness/safety/diagnostics), pending owner selection.
- **R6f (IST session anchoring)** requires an owner decision: anchor intraday candle starts to the 09:15 IST session grid. The session is **375 minutes** (09:15–15:30), whose divisors are 1, 3, 5, 15, 25, 75, 125, 375; steps that do not divide it can place the final candle across the session edge, so the planner must exclude any candle whose end exceeds the session close (never request or store a partial session candle). Recommendation: do it. Alternative: document the limitation and restrict intraday intervals to divisors of 375.
- **R6g stays a Phase 4 gate** before production scheduler activation (as the auditor stated).

### 17.3 Work packages

| WP | Scope | Files | Tests | Gate |
|---|---|---|---|---|
| R6a | Classify unresolved outcomes: any `TRANSIENT` → `PROVIDER_UNAVAILABLE` with retryable backoff and **no** empty-counter increment; only `EMPTY` increments and parks after 5 (reset on authoritative completion, already present). Any `EMPTY` in a mixed outcome still increments the empty counter once per attempt (so repeated `NO_DATA + EMPTY` can park after 5), while `TRANSIENT` never increments. `DEFERRED` never reaches this branch (the service rethrows the sentinel) and is handled by the existing rate-limit pause | `packages/market-core/src/historical/sync-runner.ts` | outage of 5+ attempts never parks; 5 empties park; mixed NO_DATA+TRANSIENT pauses retryably without incrementing; NO_DATA+EMPTY pauses retryably and increments | Full suite |
| R6b | No write scope over HTTP. Historical REST/MCP: a non-blocking preflight still returns 503 when the permit is already busy (no provider call), then fetch via `fetchChunk` (INTERACTIVE context, no scope), then `runInteractiveWrite(..., () => persistChunk(...))` so the scope covers upsert + notes only (G0-C #21 preserved); a permit taken during the fetch is handled by the persist scope returning 503 with the fetched data discarded. Snapshot: same preflight, split capture into fetch and store, scope only around `putSnapshot` | `apps/api/src/historical-routes.ts`, `apps/api/src/mcp-services.ts`, `apps/api/src/snapshot-routes.ts`, `packages/market-core/src/snapshots/service.ts` | a permit taken during a slow provider fetch still lets the request complete its fetch and only the persist returns 503; refresh drain is never blocked by HTTP; snapshot store guarded; already-busy returns 503 before any provider call | Full suite |
| R6c | Normalize auth: Upstox HTTP 401 → auth outcome; FYERS HTTP 401 and body codes `-8/-15/-16/-17` → auth outcome (403 stays entitlement/permanent). Classified in adapters (provider-specific codes) and mapped to `AUTH` by the service | `packages/broker-upstox/src/historical.ts`, `packages/broker-fyers/src/historical.ts`, `packages/market-core/src/historical/service.ts` | each code → AUTH latch, no retry storm, no false no-data note; 403 remains PERMANENT | Full suite |
| R6d | Persist diagnostics on a non-advancing chunk: `finish` accepts providers tried / unavailable / attempt count so a paused row keeps its failure details | `packages/database/src/repositories/historical-sync-jobs.ts`, `packages/market-core/src/historical/sync-runner.ts` | failed chunk retains diagnostics; terminal/paused views show them | Full suite |
| R6e | Heartbeat after the fetch uses the actual completion time | `sync-runner.ts` | lease expiry extended from completion time | Full suite |
| R6f | (pending owner decision) IST-session-anchored completed-candle grid: anchor = IST day start + 09:15, step grid from the anchor, never the in-progress candle, and exclude any candle whose end exceeds the 15:30 session close | `packages/market-core/src/historical/schedule.ts` | 20m/45m/60m/240m boundaries at 09:15 IST; session edge exclusion | Owner decision |
| R6g | (Phase 4 gate, not this round) interactive-first queue with aging | `rate-gate-runtime.ts` | priority + starvation bound | Phase 4 |

### 17.4 STOP conditions

1. R6b cannot remove the scope from HTTP without losing the upsert+notes atomic scope (G0-C #21).
2. R6c would require interpreting provider body codes without an official source (only the documented set is normalized; unknown codes stay transient).
3. R6f anchor assumption contradicts provider session facts.

### 17.5 Acceptance

- R6a–R6e: targeted RED→GREEN tests, full suite green, CI green, focused independent re-audit READY.
- No behavior change for interactive callers beyond not holding the scope over HTTP (busy at persist still returns 503 as today).
- Scheduler remains uncomposed; no live calls.

## Appendix A — Official sources consulted (2026-12-13)

- FYERS Plans & Limits: https://fyers.in/api-docs/v3/getting-started/plans-and-limits
- FYERS rate-limits support article: https://support.fyers.in/portal/en/kb/articles/what-are-the-fyers-api-rate-limits-for-standard-and-prime-plans
- FYERS expired F&O data article: https://support.fyers.in/portal/en/kb/articles/how-do-i-get-data-for-expired-f-o-contracts
- FYERS Historical Data API: https://fyers.in/api-docs/v3/api/market-data/historical-data
- Upstox Rate Limits: https://upstox.com/developer/api-documentation/rate-limiting
- Upstox expired historical candle: https://upstox.com/developer/api-documentation/get-expired-historical-candle-data

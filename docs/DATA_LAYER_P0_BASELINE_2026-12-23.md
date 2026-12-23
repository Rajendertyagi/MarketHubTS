# Data Layer Upgrade — Phase 0 (Contract Freeze & Baseline) Report

> **Status:** READ-ONLY baseline executed 2026-12-23. Authorizes nothing beyond P0; Phase 1 needs owner approval. Plan: [`DATA_LAYER_UPGRADE_PLAN.md`](DATA_LAYER_UPGRADE_PLAN.md) (Revision 4).

## 1. Baseline pin

- **HEAD:** `cc01a81bf996f3ab72aacad58428edbbd4b2c6d2` on `develop` (plan Revision 4 commit; this report is committed after it).
- **SDKs/libraries:** `@modelcontextprotocol/{client,server}` 2.5.0; `fyers-api-v3` 2.4.1; `upstox-js-sdk` 2.31.0.
- **Migration chain:** Drizzle journal has **17 entries**, latest migration `0016_groovy_the_leader.sql` → proposed new migrations start at `0017`. Confirmed against the pinned commit.
- **Runtime DB:** `data/markethub.sqlite`, `journal_mode=WAL`, page_size 4096, page_count 87,539, freelist 0.

## 2. Repository baseline (verified at the pin)

- **Runner** (`packages/market-core/src/historical/sync-runner.ts`): 30 s tick (`tickIntervalMs ?? 30_000`), single-flight `tick()`, one claim and one bounded chunk per execution, coalescing per cadence (`nowMs - lastMs < cadenceMs`), no market-session gate, immediate first tick on start.
- **Rate gate** (`packages/market-core/src/historical/rate-gate.ts`): FYERS app caps 500/day, 1.3 s spacing, 100 backfill/day; Upstox 200 per rolling 30 min, 1 s spacing, 100 backfill/day. Physical attempts are recorded per request; `providerRequests` on job rows is `providersTried.length` (logical).
- **Auth lifecycle** (FYERS/Upstox adapters): lifecycle refcount gates, generation guards, in-flight mutation sets, deferred persistence with `persistenceState` visibility (R1–R6 + follow-ups).
- **MCP** (`packages/mcp-core/src/tools.ts`): 10 tools / 20 descriptors; `market_information` is a stub at `tools.ts:228`.
- **Catalog/global**: canonical catalog with provider mappings/history; upstream F2 search visibility; global instruments supported via provider masters.
- **Streaming merge**: Upstox `market_info` is delivered by the SDK and deliberately discarded (`packages/broker-upstox/src/stream.ts:453-454`) → consumable without SDK replacement.
- **Quotes**: Upstox `/v3/market-quote/quotes` already used (`apps/api/src/on-demand-quote-service.ts:68`, `futures-chain-service.ts:59`).

## 3. Official contract verification

### Verified in this pass (official pages)

| Contract | Result |
|---|---|
| Upstox Intraday Candle V3 `GET /v3/historical-candle/intraday/:instrument_key/:unit/:interval` | Verified. Current trading day only; minutes 1–300, hours 1–5, days 1; 50/s, 500/min, 2,000/30min. **The exact rollover instant after 15:30/15:45 IST is NOT documented.** |
| Upstox Max Pain `GET /v2/market/max-pain` | Verified. `instrument_key`, `expiry` (date **or relative keywords** `current_week`/`next_week`/`far_week`/`current_month`/`next_month`/`far_month`, auto-rollover), `date`, `bucket_interval`. |
| Upstox FII `GET /v2/market/fii` | Verified. `data_type` single **or comma-separated**, `interval` 1D/1M, optional `from`; daily returns up to **30 trading days** per request. Data from 2026-04-01. DII shares the same shape (`/v2/market/dii`). |
| Upstox Rate Limits | Verified 2026-12-16: Standard APIs 50/s, 500/min, 2,000/30 min per API/user; feed limits LTPC 5,000 / Greeks 3,000 / Full 2,000 / D30 Plus-only; 2 connections. |
| Upstox Historical V3 ranges | Verified in Phase C audit: 1–15 min → 1 month; >15 min and hours → 1 quarter; daily → 1 decade; weekly/monthly unrestricted. |
| FYERS Futures Chain & Screeners | Entry points verified on the official Market Data index (GET futures-chain; screeners section), both Oct 14 2026. Individual parameter schemas pending. |
| FYERS Historical / Option Chain / Data Socket | Verified in Phase C audit (endpoints, params, response shapes, error codes). |
| FYERS Plans & Limits | Active history: 1 y intraday / 5 y daily; expired F&O: 2 y (intraday 10/day) — per official docs cited by the owner audit (Oct 14 2026). |

### Not yet verified (gated)

- Upstox PCR and Option Chain relative-expiry keyword acceptance (confirmed for max-pain only; verify at implementation).
- Upstox News and Fundamentals parameter details (page exists; params not re-verified this pass).
- FYERS screeners configuration schema (`supported_params`) and futures-chain response fields.
- FYERS depth handoff/restart requirement in code (documented in plan; code review pending).
- Global instrument keys and India VIX (`NSE_INDEX|India VIX`) behavior in the stream (REST key documented on the Intraday V3 page).

## 4. Four explicit P0 checks

### 4.1 Post-close rollover timing (Intraday V3 vs Historical V3 at 15:45 IST)

**Not documented by Upstox.** Intraday V3 serves "the current trading day"; the exact boundary at which it rolls to the next day is not published. **Design consequence (no dependency):** at 15:45 IST (+15 after close) the EOD job fetches the completed session through Historical V3 only; Intraday V3 is used solely during the session for a provisional preview. This avoids burning retries on an undocumented rollover.

### 4.2 BSE_FO (SENSEX) coverage

Read-only DB evidence: SENSEX has ACTIVE mappings on **both** providers (FYERS 4,017; Upstox 3,476) and derivative contracts (5,564 INDEX_OPTION, **3 INDEX_FUTURE**). Option chain/OI/PCR/max pain use generic `instrument_key` parameters per the official pages (no exchange-specific parameter). **Finding:** the index-futures catalog count (3) looks low for six-ish expiries and needs verification against the master before relying on SENSEX futures-chain. Live verification of SENSEX option chain / futures chain / OI / PCR / max pain is gated to the Phase-1+ live proof (no live calls in P0).

### 4.3 Why the DB backup is already 356 MB

Read-only `dbstat` breakdown (main file 358.6 MB):

| Object | Size |
|---|---|
| provider_instrument_mappings | 93 MB |
| canonical_instruments | 62 MB |
| instrument_identifier_history | 32 MB |
| derivative_contracts | 28 MB |
| indexes (identity/unique/canonical/native) | ~90 MB total |
| historical_candles (1,084 rows) | 0.3 MB |
| everything else (snapshots, activity, notes, credentials) | <1 MB |

Freelist is 0; WAL was 1.7 MB before checkpoint. **The size is the instrument catalog and its indexes, not candles.** Measured candle row cost ≈ 280 B (incl. provenance JSON) → at ~230 instruments a full 1m year is ~21.6M rows ≈ **6 GB at 365-day retention** vs ~**3 GB at 180 days**. Retention choice should weigh backup/restore duration once candles dominate, which they will within a year. (Evidence only; the 365-day decision stands until changed by the owner.)

### 4.4 Can `historical_sync_jobs` carry session-scoped EOD tasks?

**Yes.** The table already has `config_id`, `kind`, `requested_from_ms/to_ms`, `next_from_ms`, `scheduled_for_ms`, `lease_owner`, `lease_expires_at_ms`, `heartbeat_at_ms`, `attempt_count`, per-outcome counters, `last_chunk_from_ms/to_ms`. Session identity can be added by a migration (`session_date` column + a unique occurrence index such as `(config_id, scheduled_for_ms)` or `(canonical_id, interval, kind, scheduled_for_ms)`) without a second state machine. `data_sync_tasks` is therefore **not needed by default** (matches the owner decision).

## 5. Phase 0 verdict

**P0 READY with gated items.** No blocking contract mismatch was found for the planned P1 paths; the rollover timing is undocumented (design avoids depending on it), SENSEX futures catalog needs verification, and the listed endpoints/schemas remain gated for deeper verification at implementation. Phase 1 approval requested; no code, migration, server start or live broker call was made in P0.

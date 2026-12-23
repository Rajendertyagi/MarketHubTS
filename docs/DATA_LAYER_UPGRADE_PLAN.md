# MarketHubTS — Data-layer architecture and upgrade plan

> **Status: P0 ACCEPTED; P1 IMPLEMENTED and audited READY (`4d84bc7`); P2 onward pending separate approval.** This document authorizes no live EOD activation and no WebUI market-data views. Revision 6 incorporates the second external plan audit (2026-12-23): authorization reconciliation, one consolidated capacity model, recovery SLA, P1/P2 cutover gate, provider-neutral enrichment, market-status staleness, exact-expiry defaults, and conditional SQLite wording. P0 report: [`DATA_LAYER_P0_BASELINE_2026-12-23.md`](DATA_LAYER_P0_BASELINE_2026-12-23.md).
>
> **Verified vs proposed:** entries marked "verified" in §3/§7 come from official pages cited in the P0 report; everything else is proposed and gated until verified at implementation (the P0 report lists the open contracts).

## 1. Decision and evidence boundary

Use Upstox and FYERS as independent first-class providers. AUTO is the default for scheduled and interactive operations; MANUAL selects an explicit provider. Upstox's longer-lived token is an availability advantage, not an architectural dependency. FYERS participates automatically whenever authenticated and eligible; no daily login is required for operation when Upstox is available. Neither provider guarantees fresh data when both are unavailable. Preserve the existing Bun/Hono, SQLite/Drizzle, canonical catalog, streaming coordinator, rate gate and MCP factory. No new database, queue broker, server or trading functionality. WebUI work is limited to local-owner configuration surfaces for new operational settings (the existing WebUI-owns-config pattern); no new market-data WebUI views unless separately approved. Annual Upstox token replacement is still necessary. No automated FYERS login workaround.

### Core universe scope (approved)

All F&O trading underlyings, ~220–230 instruments:

- **Major NSE F&O indices:** NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50, plus India VIX as volatility context.
- **BSE F&O index:** SENSEX.
- **All NSE F&O stocks (~210–225 equities):** never a hardcoded manual list. Membership is derived from the official broker instrument master during the daily 08:30 IST pre-market refresh, keeping last-known-good membership when a refresh fails.
- **6 front-month index futures** (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50, SENSEX) derived in the same local master pass by `underlying_key`/`underlying_type`/`instrument_type`/`expiry`, keyed by `instrument_key` (never `exchange_token`). On monthly rollover the new front-month `canonical_id` triggers a 30-day `1m` + 1-year `1D` backfill; the expired contract's history is preserved.
- **Global instruments:** on demand only, excluded from domestic EOD sync.

### Owner decisions approved for Revision 3 (2026-12-23)

| Decision | Resolution |
|---|---|
| Merge-all policy | Explicitly superseded by capability-aware routing and gap-driven failover. |
| W1 operation | Existing W1 configurations keep running without expansion until the replacement is accepted. |
| W1 exit gate | Old five-session widening gate retired; replaced by this architecture's acceptance gates (§8). |
| W2/W3 | Existing widening roadmap cancelled. |
| FYERS-only lag | EOD completion within one trading session under normal conditions; maximum two trading sessions when FYERS is authenticated and operational, or the system reports degraded coverage. |
| FYERS logged out | Provider immediately ineligible; never blocks Upstox scheduling. |
| Authorization | P0 only after V3 approval; P1 onward requires separate approval. |
| Migrations | Start at `0017`, subject to pinned-commit confirmation. |
| Job persistence | Reuse existing job tables and lease/checkpoint mechanisms by default. |
| Storage performance | Gates include database growth, backup duration and restore verification. |
| News retention | Gated until licensing and retention permissions are verified. |
| Routing | Strict `MANUAL` mode (no silent fallback); supersedes the explicit-only WP6B policy. |
| Bootstrap & retention | 30-day `1m` + 1-year `1D` initial backfill; retain `1m` 365 days, `1D` indefinitely; no destructive cleanup without separate approval. |
| Scheduled daily EOD | `1m` + `1D` candles for the ~230 F&O underlyings **plus the 6 front-month index futures** (raw per-contract series, no continuous stitching); FII/DII daily post-market; optional EOD OI/PCR/Max Pain for the major F&O indices + SENSEX. |
| On-demand (cached) | Option chain + Greeks, futures chain, 5-level depth, standard screeners, company fundamentals (by ISIN for F&O stocks), news. |
| FYERS expired intraday | OFF. |

Repository inspected through GitHub read-only: `Rajendertyagi/MarketHubTS`, `develop`, tree `4c7bd36b5b43f994149a9f0b3d9eb266b9046ccd`. Selected files were read from the branch, not a pinned commit; this is a targeted review, not a complete implementation audit. No local DB, runtime, credentials or live broker requests inspected. Phase 0 must pin HEAD and finish the outstanding contract checks before code is authorized. Proposed schema names and TTLs are design decisions, not existing tables.

## 2. Design principles (lean, durable)

- **Extend existing seams; add no engine.** One durable runner, one shared rate gate, one canonical service per domain, one MCP factory. New tables only where the existing ones provably cannot carry the state (§6 makes reuse the default).
- **Base data once, derive locally.** Store native `1m`/`1D`; aggregate everything else deterministically. No duplicate storage per interval.
- **Fail closed, report honestly.** Unknown calendar, stale status, partial payloads and unverified entitlements produce typed unavailable/partial states, never fabricated data or false completion.
- **Physical accounting.** Rate admission counts every physical HTTP attempt (retries and chunks included); job rows remain logical provider coverage. Never conflate the two.
- **Provider independence without exclusion.** AUTO routes by capability/freshness/quota; a logged-out or failing provider is ineligible, not blocking.
- **Reversible, evidence-based change.** Migrations are additive and rehearsed on a backup; every phase is independently audited; live widening requires explicit owner approval.

### Lean optimizations (Revision 5, approved 2026-12-23)

1. **Upstox relative expiry keywords (2026 SEBI-aware, per-endpoint verified only).** The **default is an exact expiry resolved from the canonical catalog**. Relative keywords are used only for individually verified endpoints: `current_week` / `next_week` / `far_week` ONLY for weekly-eligible benchmarks — **NIFTY 50** (Tuesday expiry) and **SENSEX** (Thursday expiry); **BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50 and all NSE F&O stocks are monthly-only** under SEBI rules (`current_month` / `next_month` / `far_month`). P0 verified keywords for `/v2/market/max-pain` only; `/v2/option/chain` and `/v2/market/pcr` stay on exact expiries until each is verified. A historical request never lets a keyword change its expiry automatically.
2. **Zero-API universe discovery, per-contract specs & dual monthly rollover.** A single local pass over the 08:30 IST downloaded master (`underlying_key`, `underlying_type`, `instrument_type`, `expiry`) derives all active NSE F&O equities and the 6 front-month index futures (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50, SENSEX), always keyed by `instrument_key` (never `exchange_token`). Persist **`lot_size` and `freeze_quantity` per contract/expiry** (not one value per underlying — lot revisions differ across expiry months; `derivative_contracts` already has `lot_size`, `tick_size`, `quantity_freeze`). Handle **dual monthly rollover days** (NSE last Tuesday, BSE last Thursday, holiday-adjusted): when a front-month future's `canonical_id` changes, auto-trigger a one-time 30-day `1m` + 1-year `1D` backfill for the new contract while preserving the expired contract's history.
3. **Zero status polling while the WebSocket is connected.** Consume `market_info` (message #1 on Upstox Feed V3) as live segment status; REST `/v2/market/status/{exchange}` only on cold startup or disconnect.
4. **Two-call FII/DII batching.** Comma-separated `data_type` on `/v2/market/fii` (1 call) + `/v2/market/dii` (1 call) = 2 calls/day; each returns up to 30 trading days and self-heals missed days.
5. **Futures-chain OI enrichment and Screeners config.** FYERS `GET /data/futures-chain` returns no Open Interest: enrich with one batched Upstox Full Market Quote V3 call when OI/depth is requested. Fetch and cache (24h) the FYERS Screeners Configuration API and validate every query against its `supported_params` locally (reject `limit`/`offset`/`page`), never spending the 50/day quota on predictable HTTP 400s.
6. **Zero-API derived F&O analytics in `packages/analytics`.** Pure, deterministic metrics from already-fetched data: ATM Straddle & Implied Move %, Max Call/Put OI Walls, Net Change-in-OI direction, Spot–Futures Basis, 4-Quadrant Futures OI Buildup, and Expiry-Week Rollover %.
7. **Opt-in expiry-day option-chain snapshots.** OFF by default, WebUI-configurable, market-hours-only cadence (5–15 min) limited to active weekly-expiry indices (NIFTY / SENSEX), reusing `option_chain_capture_configs` and the existing snapshot tables.
8. **Leaner schema and phase order.** No `news_articles`/`news_instruments` tables in `0017` — `/v2/news` is cached in `provider_data_cache` (15-min TTL; on-demand, 7-day max, license-gated). Extend `historical_sync_jobs` by default instead of a second `data_sync_tasks` state machine unless P0 proves it cannot work. **P5 = F&O specialists** (option chain + Greeks, OI-enriched futures chain, 5-level depth, screeners); **P6 = company fundamentals & news**.
9. **SQLite production and backup discipline.** Startup PRAGMAs `journal_mode=WAL`, `synchronous=NORMAL`, `cache_size=-64000`, `busy_timeout=5000`; one transaction per instrument per EOD commit; periodic `ANALYZE` + `wal_checkpoint(TRUNCATE)`; daily online `.backup` hot backups plus weekly `VACUUM INTO` (gzipped). `ATTACH DATABASE` (`candles.db` split) is the zero-new-engine escape hatch if candle size ever slows daily backups.

### Discovery, query and configuration (no hardcoding)

- **Discover at runtime, never hardcode market facts.** Instruments and keys, NSE F&O membership, expiries, strikes, holidays and session timings, provider capabilities and provider status all come from the official instrument master, official market-information APIs, or the canonical catalog. No literal stock lists, holiday lists, expiry lists, strike lists or provider capability lists in code; the WebUI renders metadata discovered from the backend (AD-025), never its own duplicated lists.
- **Everything queryable.** Each data layer exposes its query surface in the same phase it is built: catalog search, coverage/status, scheduler status, and MCP resources. A capability that cannot be queried is not considered delivered.
- **Owner-configurable through the WebUI.** New operational settings (routing mode AUTO/MANUAL/PREFER, universe selection overrides, sync cadence, retention, cache TTLs, refresh schedules, news-retention enablement once licensed) are persisted with strict validated schemas and owned by the WebUI, local-owner only. MCP and AI clients can read configuration but never modify it. Safe defaults apply when unset; hard contractual limits (rate caps, retained bounds) are not user-editable beyond approved ranges.

## 3. Current versus target

| Evidence | Current | Target |
|---|---|---|
| `AGENTS.md` | Shared canonical foundation; no fabricated fields; live ticks in memory | Preserve; all consumers use the same services |
| `docs/PROVIDER_INTEGRATION.md` §4 | Automatic selection not implemented; deterministic FYERS-first fallback | Capability-based AUTO routing and strict MANUAL selection |
| `docs/PROJECT_STATUS.md` §14 | Historical coverage and first-write-wins; existing adapters | Reuse with explicit reconciliation and base interval storage |
| `docs/SCHEDULER_WIDENING_PLAN.md` | W1 two `5m` configs running 24/7; W2/W3 gated | **Superseded:** W1 keeps running without expansion until replacement acceptance; W2/W3 cancelled; runner durability preserved |
| `apps/api/src/m5-composition.ts` | Existing historical and option-chain adapters and FYERS cooldown | Reuse; single shared admission gate per quota domain |
| `packages/broker-upstox/src/stream.ts` | OHLC extracted; market_info discarded | Preserve normalized forming candles; publish segment status |
| `packages/mcp-core/src/tools.ts:228` | `market_information` stub ("unavailable in M6") | Implement via common service |
| `apps/api/src/on-demand-quote-service.ts:68`, `futures-chain-service.ts:59` | Upstox `/v3/market-quote/quotes` already in use | Reuse batch fallback and component routing |
| `packages/database/src/schema.ts` | `historical_candles` keyed by canonical ID/interval/time; `candle_range_notes` | Reuse; extend only for missing durable state |

The earlier W1 design tested scheduler/provider safety, not optimal production ingestion. Mandatory both-provider coverage conflicts with unattended sync; replace merge-all with gap-driven failover, not provider exclusion. Retire hourly scheduled configs and the W2/W3 rollout criteria only after the replacement passes acceptance; the old five-session widening gate is retired in favour of §8. Preserve historical evidence, jobs, rate counters and existing cancellation/recovery semantics. Existing scheduler status documentation is inconsistent with later activation records; reconcile docs against pinned code. The explicit-only source-selection decision (WP6B) is superseded explicitly for automatic routing, while explicit provider requests remain supported.

## 4. Verified provider capabilities and limits

| Capability | Upstox Standard | FYERS Standard |
|---|---|---|
| Authentication | Free read-only Analytics Token, one year, one active token/account; no static IP for market data | Daily OAuth; repository documents 06:30 IST expiry and SDK singleton token-rotation limitation |
| REST | 50/s, 500/min, 2,000/30min per API/user | Data shared 5/s, 50/min, 5,000/day; >3 minute-limit breaches/day blocks remainder of day |
| Quotes | 500 keys per call; Full Market Quote **V3** (`/v3/market-quote/quotes`, already used by `futures-chain-service.ts:59` and `on-demand-quote-service.ts:68`), LTP/OHLC V3 | 50 symbols per call |
| Stream | 2 connections; LTPC 5,000, Full 2,000, Greeks 3,000 single-mode; mixed-mode limits lower | 100 Data Socket symbols across connections; TBT 1 |
| History | 1m from Jan 2022, max one month/request; daily from Jan 2000, max decade/request | Active contracts: intraday last 1 year, daily last 5 years; Expired F&O: last 2 years (intraday capped at 10 req/day) — verified against the official V3 docs (Oct 14, 2026). Chunk math verified: 100-day intraday / 366-day period requests |
| Expired | Plus only: unavailable | Intraday 10/day; keep disabled pending reset verification; daily eligible on demand |
| Depth | Five levels Standard Full; D30 paid | Five levels; separate price/depth messages |
| Option chain | Standard REST chain and Greeks capabilities | ATM ±50 strikes, optional Greeks, expiry discovery, VIX |
| Screeners | No assumed equivalent | 50/day within shared data quota |

Global instruments: official master supplies keys, latency and schedule. GIFT NIFTY, S&P, USD INR, Brent/WTI are supported by documented quote/history APIs. Do not assume WebSocket support or real-time latency for every global key: validate subscription capability; use batched REST fallback with latency labels. India VIX key `NSE_INDEX|India VIX`. Global data has different sessions; exclude from the domestic EOD scheduler until separately verified. No invented volume for indices. Historical V3 and intraday V3 are distinct; verify same-day finality before selecting an endpoint. Market analytics launch explicitly supports Analytics Token. Individual endpoint parameter schemas and FYERS futures/screener contracts still require pinned contract review (Phase 0); do not guess paths or query names.

## 5. Target architecture and source policy

```
Official broker REST / SDK sockets
  -> existing provider adapters + shared physical-attempt admission
  -> canonical catalog + capability / freshness / auth routing
  -> shared application services
     -> SQLite repositories (final candles, jobs, reference/cache data)
     -> in-memory live components / forming candles
  -> existing Hono REST/SSE + shared MCP HTTP/STDIO factory
```

No duplicate MCP storage or provider clients. Preserve single port 7070. STDIO must use the existing shared-service/ownership mechanism; never start a second scheduler or independent broker rate limiter. Check actual STDIO composition in Phase 0.

Routing table (deterministic, no scoring engine):

| Operation | Automatic | Explicit / failure |
|---|---|---|
| Scheduled history | Select eligible provider for each missing base range; fail over automatically | Manual job uses selected provider only; defer missing ranges if none eligible |
| Calendar/master | Use verified official capability; public masters independent | Cached verified session calendar remains usable; unknown session defers sync |
| Live price/candles | Select fresh eligible stream; switch on failure within subscription limits | Explicit source strict; REST batch fallback in AUTO; no silent field mixing |
| Interactive historical | Local first; AUTO fills missing ranges using either eligible provider | MANUAL fetches only selected provider; cached rows retain original provenance |
| Depth | Select fresh complete five-level source from either provider | Never substitute L1 for L5 |
| Option chain | Select by requested expiry (exact expiry from the canonical catalog by default; relative keywords only per verified endpoint — §2 item 1), strikes and fields; alternate on incomplete coverage | Explicit source strict; preserve actual coverage |
| Futures chain | Eligible native endpoint or existing catalog + batch quotes | Label constructed versus native chain |
| Analytics/fundamentals/news/screeners | Route by verified endpoint capability; single-provider features remain single-provider | Cached stale data or typed unavailable if no equivalent |

AUTO algorithm: filter by verified capability, entitlement, mapping, authentication, cooldown and physical quota; prefer complete fresh results, then fewer requests and available quota, then stable provider ID tie-break. Preserve healthy stream affinity to avoid flapping; re-evaluate on disconnect, stale data or capability change. Historical fallback requests only unresolved ranges, never duplicates successful ranges merely to compare providers. Existing explicit historical prefer-then-fallback behaviour is kept only as an explicitly named PREFER mode if the owner approves; default MANUAL is strict across REST/MCP/jobs. Persist requested mode and actual source outcomes; do not advance unresolved coverage. Manual sync uses the same queue, gate and canonical services as automatic sync. No separate scheduler or provider-specific database.

Eligibility: operation capability, mapping validity at requested time, free entitlement, auth, cooldown/quota, freshness and requested field completeness. Return source, observedAt, receivedAt, freshness, coverage, status and reason. Explicit provider never silently switches. Existing provider-specific provenance retained. Distinguish EMPTY, PARTIAL, STALE, AUTH_REQUIRED, RATE_LIMITED, UNSUPPORTED and UPSTREAM_ERROR. Avoid retry storms; no paid fallback.

## 6. Phased implementation (each phase independently audited)

Each phase P1–P6 ships its REST route and MCP tool in the same phase (plus the WebUI configuration control when it introduces an operational setting), so every layer is verifiable end-to-end as it is built; P7 is final cross-layer parity/acceptance cleanup only.

### P0 — Contract freeze and baseline (blocking)

Pin the branch commit; read AGENTS, the scheduler runner/service, rate-gate store, auth lifecycle, database migrations/repositories, MCP factory/services/descriptors, catalog global handling and streaming merge. Record exact file/line findings, existing tables and indexes, tests, and the current scheduler config/job inventory via separately authorized read-only local inspection. Verify official endpoint method/path, parameters, response schemas, auth scope, quota domain, timestamp units, session semantics and a sample payload for every operation below. No live requests until authorized. Resolve official docs ambiguity with support or mark the capability gated. Confirm FYERS depth handoff and restart requirement in actual code, not only docs. Confirm the existing SDK supports market_info and global instrument keys; if not, gate unsupported functionality rather than replace the SDK blindly. The migration journal currently has 17 entries (migrations through `0016`); proposed additions start at `0017`, confirmed against the pinned commit. Verify the official instrument master provides the dynamic NSE F&O membership used for the core universe. Explicitly verify BSE_FO (SENSEX) coverage on both Upstox and FYERS for option chain, futures chain, OI, PCR and max pain. WebUI: no market-data views; P0 enumerates every new operational setting (name, default, allowed range, storage key, WebUI owner surface) in the configuration contract.

### P1 — Scheduler and routing foundation

Reuse the existing durable runner, single-flight claims, cancellation, leases, checkpointing and physical rate gate. Replace the interval-based enqueue policy with exchange/session calendar due dates. Domestic schedule: premarket 08:30 IST refresh/check of official holiday/timing and public masters; EOD eligible at official session close +15 minutes (normal 15:45), only when closed; special sessions use official timings. Keep polling the local due-job queue every 30s if the existing runner needs it; zero broker polling from that timer. Separate segment calendars for NSE cash/F&O and BSE index scope; weekends/holidays fetch no candles unless an official special session exists. Unknown calendar/status fails closed; a cached verified schedule is allowed for a matching date, otherwise defer. No hardcoded holiday list. Calendar refresh on startup if missing, daily, and on explicit operator request. Catalog refresh uses the existing child/write ownership path and public source dates; failure retains the last good catalog with a stale marker. **Calendar independence:** if the Upstox calendar APIs are unavailable and cached session information is insufficient for a date, never fabricate timings — mark that session UNKNOWN and defer its EOD work; FYERS-only interactive/on-demand operation continues, and scheduled work resumes once a verified calendar is available. Missing historical dates are refreshed within a bounded budget and an unknown older date never blocks an independently verified session (P1-02 fix).

**PREFER mode:** retained as an explicitly named, non-default compatibility mode that preserves the pre-P1 prefer-then-merge-all behaviour; AUTO remains the default and MANUAL stays strict. Its long-term status is an owner decision and it is never selected implicitly. The 08:30 master pass also derives the F&O universe and the 6 nearest-expiry index futures locally (zero API calls) and records rollover events for P2 backfill.

Persist per-session tasks with unique identity (task kind, segment, session date, canonical ID, base interval). Enqueue only missing ranges, not duplicate jobs. On restart, catch up missed completed sessions oldest first, bounded to 5 sessions per run; older ranges become explicit backfill. If close data is not yet available, retry at +30m/+90m and the next premarket within budget, no false completion. No FYERS auth check as a prerequisite. Token expiry warning at 30/7/1 days; on either provider 401 mark that provider ineligible and automatically try eligible alternatives; defer only unresolved tasks and resume on validated authentication. Never advance coverage for failed/partial jobs.

**EOD drain loop (P1):** the current runner executes one chunk per 30 s tick (~4 hours for ~472 EOD chunks). P1 lets the runner drain due scheduled chunks sequentially within a tick, bounded and paced by the rate gate's `minSpacingMs`, honoring cancellation and lease heartbeats, so EOD finishes in ~8–10 minutes on Upstox.

**Rate-gate updates (P1):** `UPSTOX_RATE_GATE_LIMITS.maxRequestsPerWindow` 200 → **600** (per 30 min) plus a **2,000/day** all-lane app cap with a **1,200 history reserve**; `FYERS_RATE_GATE_LIMITS` adds an explicit **rolling 40/min** window beside `minSpacingMs: 1300`, keeping 500/day normal and **1,200/day emergency failover (950 EOD + 250 interactive)**.

**2026 SEBI F&O expiry rules (P1 routing):** weekly expiries exist ONLY for NIFTY 50 (Tuesday) and SENSEX (Thursday); BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50 and all NSE F&O stocks are monthly. Dual monthly futures rollover days: NSE last Tuesday, BSE last Thursday (holiday-adjusted). Three active `INDEX_FUTURE` contracts for SENSEX (near/next/far) is normal.

**Replacement cutover:** existing W1 configurations keep running without expansion until the replacement is accepted. P1 builds the scheduling/routing foundation offline: the session scheduler stays OFF (verified default) until **P2** (base-candle storage, gap detection, finalization) passes acceptance, because successful EOD completion cannot be judged before P2 exists.

At cutover, disable the old enqueue, drain or explicitly cancel old jobs (enqueue OFF is not a kill switch), then enable the replacement; never two schedulers at once. Preserve old W1 jobs for audit. The old five-session widening gate is retired; the §9 acceptance gates apply.

**FYERS-only lag:** target EOD completion within one trading session normally, maximum two when FYERS is authenticated and operational (§8 capacity). If configured capacity cannot meet that bound, report degraded coverage explicitly; never silently accumulate deferred work.

### P2 — Base candles and gap-fill

Store final native `1m` and `1D` candles in the existing `historical_candles` (including the 6 front-month index futures as raw per-contract series, unadjusted, identified by canonical ID + expiry; never a stitched continuous series). On rollover, the new front-month contract gets a 30-day `1m` + 1-year `1D` backfill while the expired contract's rows are preserved. Live marketOHLC I1/1m and 1d values are provisional; keep them in memory, never append every tick. Finalize via official REST reconciliation after close; a live preview may include the current partial bucket, marked provisional. On demand, fetch missing `1m`/`1D` ranges, deduplicate overlapping concurrent requests, split by provider limits, checkpoint per committed chunk. Use intraday V3 for the current session only when documented; historical V3 for completed dates. Store native daily separately rather than deriving daily from incomplete intraday. Use local aggregation for 5m/15m/30m/1h from `1m`, W/M from `1D`. Session-aligned buckets (09:15 for regular NSE, not midnight), final short bucket permitted; special sessions and breaks follow the calendar. OHLC first/max/min/last, volume sum only when known and additive, OI last known observation with an explicit timestamp; never sum OI. No synthetic zero-volume candles or fabricated prices. Missing constituent bars => partial/unconfirmed coverage; no-trade gaps are not automatically errors or complete. Calendar and listing boundaries determine expected ranges. Preserve raw unadjusted series and corporate-action events; no undocumented adjustment or continuous futures stitching. UTC timestamps, IST session date, deterministic ordering. Queries bounded/paginated; SQL indexed range scan + streaming aggregation in market-core, no new engine initially.

Compact `provenance_json` on `historical_candles` to reduce the measured ~280 B/row footprint (~6 GB/year at 365-day retention for 230 instruments). Existing higher-interval rows are not silently deleted or treated as base data. Stop new writes to derived intervals; keep old rows inaccessible to canonical derived reads until a separately approved export/archive/delete. Existing first-write-wins semantics need an explicit finalization policy: only validated eligible-provider final REST may replace a provisional row (prefer no provisional DB writes); conflicting final rows retain the original and record the discrepancy for owner-approved repair with provenance. No cross-provider overwrite. Coverage derives from actual rows and authoritative range notes, not just the cursor. Backfill default 30 calendar days `1m` and 1 year daily for core; deeper on demand. Retention: `1m` 365 days, `1D` indefinite; no deletion until approved and backup tested. Benchmark SQLite before considering DuckDB.

### P3 — Market information

Upstox GET `/v2/market/holidays` (date variant if documented), `/v2/market/timings/{date}`, `/v2/market/status/{exchange}`; exact paths confirmed in P0. Normalize holiday and segment status, preserve unknown enum values safely. Consume the SDK `market_info` event (message #1 on Upstox Feed V3) as live segment status instead of discarding it: **zero status polling while the WebSocket is connected** (P1's REST calendar remains the source of session decisions). A connected socket does not prove its last status observation is current: stamp every observation with received-at time and a max-age bound, and fall back to bounded REST `/v2/market/status/{exchange}` verification when status is missing, stale or inconsistent. Never use stale status as live truth. Add India VIX and global master mappings without broadening domestic derivative scope; separate GLOBAL identity/segment and latency metadata. Do not map GIFT NIFTY to NIFTY. Batch global/VIX quotes when stream is unsupported. Implement the existing market_information MCP stub (`packages/mcp-core/src/tools.ts:228`) with typed kind/date/segment and a bounded instrument list. The P1 calendar service is reused, not duplicated.

### P4 — Market analytics

Upstox `/v2/market/{fii,dii,oi,change-oi,max-pain,pcr}` family. FII/DII scheduled daily post-market: **two calls total** via comma-separated `data_type` on `/v2/market/fii` and `/v2/market/dii` (each returns up to 30 trading days, self-healing missed days); OI/change-OI by underlying/expiry/date; max pain/PCR by date/expiry and supported bucket (exact expiry by default; relative keywords only where individually verified). Validate exact parameters and limits in P0. Use official values, preserve units and observation dates; no local recomputation unless explicitly labeled derived with full chain coverage. Daily FII/DII refresh after publication, retry next morning if pending. OI/PCR/max pain on demand, cached: 60s TTL during market, 24h for completed dates; no broad polling by default. Optional EOD OI/PCR/Max Pain for the major F&O indices + SENSEX, one active expiry each, only after contract verification. Never imply expiry coverage from a partial chain.

### P5 — F&O specialists (option chain, futures chain, depth, screeners)

Reuse existing option-chain snapshots, on-demand depth and futures-chain services. FYERS `/data/options-chain-v3`: nearest expiry discovery then exact expiry timestamp if needed, strikes <=50 each side, greeks=1 when needed; bounded two-call flow, no chain polling. Preserve Upstox option chain as fallback and existing SENSEX limitations. FYERS depth: price sf and dp are independent; preserve five-level dp when a later sf supplies L1, with independent timestamps; reject stale generations and mismatched instruments, never pad missing levels. Verify subscription handoff and unsubscribe ownership; use REST depth on demand if SDK rotation requires a restart, avoid restarting core for FYERS. Futures native endpoint and screeners use official contracts verified in P0, not inferred URLs. FYERS `GET /data/futures-chain` returns no Open Interest: enrich through the shared capability-aware service (not a hardcoded Upstox call) when OI/depth is requested; if no eligible source supplies OI, return it as unavailable. Strict MANUAL mode never silently accesses another provider for enrichment. Screeners: fetch and cache (24h) the FYERS Screeners Configuration API and validate every query against its `supported_params` locally (reject `limit`/`offset`/`page` and other unsupported params) so the 50/day quota is never spent on predictable HTTP 400s; explicit filters/allowlist, no arbitrary remote queries; cache 60s, max 20/day app cap. Expired intraday remains OFF until separate reset-boundary and entitlement approval, then <=5/day app cap and <=10 broker cap; Upstox expired is always unsupported on Standard. No automatic specialist refresh or token babysitting. Zero-API derived F&O metrics (ATM Straddle/Implied Move, OI walls, Net Change-in-OI, Spot–Futures Basis, 4-Quadrant OI Buildup, Rollover %) live in the existing `packages/analytics` package; opt-in (OFF by default) NIFTY/SENSEX expiry-day option-chain snapshots reuse `option_chain_capture_configs`.

### P6 — Company fundamentals and news

Upstox V2 ISIN fundamentals: profile, balance sheet, cash flow, income statement, shareholdings, key ratios, corporate actions, competitors. Use canonical ISIN, not symbol guessing; share data across listings with the same ISIN. Statement type and period/detail parameters are part of the cache key. Profile/competitors 30d; statements/shareholdings 7d; ratios/actions 24h. On demand first; optional bounded refresh of core equities, staggered, no eager all-catalog download. Preserve report periods, units, consolidated/standalone and publication dates where supplied; never imply point-in-time availability if absent. News `/v2/news` category instrument_keys, max 30 keys, last 7 days, page_number/page_size 1–100. Cached in `provider_data_cache` with a 15-min TTL (no dedicated news tables); default on demand and optional two core batches/day, max 3 pages/batch/run; mark truncated if more. Deduplicate articles by stable provider ID or normalized URL hash; many-to-many instrument links. Keep headline, summary, URL, published timestamp and source only as permitted; no scraping/full article download. News retention stays gated until licensing and retention permissions are verified. Private use only; verify FYERS/news storage terms separately.

### P7 — Final cross-layer parity and acceptance

Per-phase parity already shipped in P1–P6; P7 is final cleanup only. Reconcile REST paths and MCP schemas across layers: `/api/market/information`, `/api/market/analytics`, `/api/market/fundamentals/:isin`, `/api/market/news`, `/api/market/screeners` (exact naming reconciled with existing route conventions in P0). GET cached reads; explicit bounded retrieval action for cache miss/refresh consistent with the existing on-demand API. MCP operation descriptors, capability discovery, activity recording and HTTP/STDIO parity final-checked together. WebUI configuration surfaces for the new settings are completed here (settings introduced earlier get theirs in that phase), following the existing local-owner pattern with backend-discovered metadata only; no market-data WebUI views. No credentials or raw upstream error bodies exposed. Local/private access only; no redistribution.

## 7. Proposed SQLite/Drizzle migration contract

Reuse canonical instruments, provider mappings/history, `historical_candles`, `candle_range_notes`, historical sync jobs/configs, snapshots, `app_meta`, credential and subscription tables. No second candle table. New migrations start at `0017` (journal currently 17 entries; pinned-commit confirmation in P0). Exact new logical tables below; P0 checks whether equivalent columns/tables already exist and reuses them instead of duplicating. All timestamps INTEGER UTC ms, session dates TEXT ISO, JSON TEXT validated by shared Zod schemas, FK canonical IDs use the existing column type. Atomic writes through the existing write coordinator; no network I/O inside transactions.

| Table | Columns and keys | Index / lifecycle |
|---|---|---|
| market_sessions | exchange TEXT, segment TEXT, session_date TEXT, state TEXT, windows_json TEXT, source TEXT, fetched_at_ms INTEGER, expires_at_ms INTEGER; PK(exchange,segment,session_date) | date index; retain calendar history; explicit CLOSED/OPEN/UNKNOWN |
| data_sync_tasks (only if proven necessary) | id TEXT PK, task_kind TEXT, scope_key TEXT, session_date TEXT, state TEXT, attempts INTEGER, next_due_ms INTEGER, updated_at_ms INTEGER, job_id nullable TEXT, last_error_code nullable TEXT; UNIQUE(task_kind,scope_key,session_date) | (state,next_due_ms); **default is extending `historical_sync_jobs` and its lease/checkpoint mechanisms** (owner decision); this table is created only if P0 proves the existing job table cannot carry session-scoped tasks |
| provider_data_cache | provider TEXT, kind TEXT, subject_key TEXT, params_key TEXT, schema_version INTEGER, payload_json TEXT, observed_at_ms nullable INTEGER, fetched_at_ms INTEGER, expires_at_ms INTEGER; PK(provider,kind,subject_key,params_key) | expiry index; validated typed payload; one latest result per normalized request; stale retained on failure |


Use cache kinds for fundamentals, analytics and market status, not eight separate tables or generic unvalidated blobs. Historical analytics date/expiry are included in the key; retain dated results subject to policy, refresh TTL independent of retention. Market session windows include open/close and special sessions, not only a boolean. Core watchlist membership derives from the dynamic F&O universe (existing sync configs or equivalent canonical membership), no duplicate watchlist table. Global instrument metadata extends the existing catalog schema only if necessary; preserve provider-native keys and latency. The existing candle PK supports range scan; verify the query plan before adding indexes. Add CHECK constraints for state, nonnegative attempts, valid expiry ordering and foreign keys. Migration dry-run on a backup, integrity_check, rollback/restore rehearsal, no destructive migration. A schema version mismatch invalidates the cache safely.

**SQLite production and backup discipline (Revision 6, conditional).** Retain the existing database architecture and settings until benchmarks justify changes: `journal_mode=WAL`, `foreign_keys`, `synchronous=NORMAL`, `busy_timeout=5000` are already configured (`packages/database/src/index.ts`); `cache_size=-64000` is added by owner decision in P1. `synchronous=NORMAL` is a documented durability trade-off on power loss — keep it until evidence justifies otherwise. One transaction per instrument per EOD commit (never a batch spanning instruments). `ANALYZE` and `wal_checkpoint(TRUNCATE)` run only in an idle window (truncation can interfere with concurrent readers/writers). Daily online `.backup` hot backups plus weekly `VACUUM INTO` (gzipped). Measurable acceptance thresholds (to be confirmed with evidence): 1-day `1m` query p95 <100ms; 30-day aggregation p95 <500ms; full backup <5 minutes and restore-to-queryable <15 minutes at the 10 GB scale, re-measured before retention is extended. `ATTACH DATABASE` (e.g. a `candles.db` split) remains a last-resort escape hatch only: under WAL it carries cross-database crash-atomicity limits and needs its own benchmark and audit. Exact migration SQL requires pinned schema review; not yet verified against the full migration chain.

## 8. Capacity and quota budgets

Assume the approved F&O core universe: ~230 instruments (all NSE F&O trading underlyings: ~210–225 equities derived dynamically from the official master, plus NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50, India VIX and BSE SENSEX), 375 regular session minutes. Core EOD worst case: one `1m` and one `1D` request per instrument = **472 logical calls per provider in single-provider failover** (230 underlyings incl. VIX/SENSEX + 6 front-month futures, ×2 base intervals), or split across providers under AUTO.

**Upstox.** At 1 request/s, 472 calls need ~8 minutes of requests only if the historical bucket's rolling 30-min app cap is raised; under the current 200/30-min guardrail they span three rolling windows (~65–70 minutes). **Decision: raise the Upstox historical bucket app cap from 200 to 600 per rolling 30 minutes** (30% of the official 2,000/30 min). Timing under the raised cap: 472 attempts finish in ~8 minutes (one window); 944 attempts (every call retried once) need two windows ≈ **36 minutes**, not 8. All ~230 instruments fit one WebSocket connection (Full 2,000 keys) and one bulk quote call (500 keys/request). Proposed Upstox app total: **2,000 authenticated REST attempts/day** across categories — 1,200 history (covers 944 worst-case two-attempt EOD + retry headroom), 300 interactive, 500 reference/analytics/news/fundamentals; unused reserve is deferred, never silently borrowed. Per-domain caps remain stricter than official.

**FYERS emergency failover (owner decision 2026-12-23, revised 2026-12-24).** All-lane emergency cap **1,200/day** (24% of the official 5,000/day), split explicitly: **950 emergency EOD + 250 interactive**, retaining 1 request/1.3s and an explicit rolling 40/min guard (so the documented >3-per-minute account block is never approached). Rationale: a full F&O EOD failover needs 472 logical calls (944 at two attempts) plus interactive attempts; the earlier 800–1,000 cap would have cut off EOD on retry days. **Recovery SLA (measurable):** with FYERS-only and an observed retry rate ≤2.0 attempts/request, every session's EOD completes within the next session (944 ≤ 950); backlog is scheduled oldest-session-first. When the retry rate is higher or backlog exceeds one session, the EOD allowance cannot cover it: the system must **report degraded coverage explicitly** (never count it as successful synchronization) and drain oldest-first at the maximum the cap allows. The interactive reserve is not borrowed; in emergency mode interactive work is admitted up to 250 attempts and the remainder defers. In FYERS-only live mode, stream indices plus the top ~90 active F&O stocks on the 100-symbol socket and cover the rest via batched REST quotes inside the same gate.

**Consolidated worst-case model (FYERS-only failover).** Assumptions: one `1m` + one `1D` request per instrument per session; no adapter chunking beyond one chunk per base interval; retries only on failures; interactive excluded.

| Scenario | Physical attempts |
|---|---:|
| Normal EOD (472 logical) | 472 |
| Every request retried once | 944 |
| Two-session backlog, no retries | 944 |
| Two-session backlog, one retry each | 1,888 |
| Emergency EOD allowance | 950 |

| Work | Logical calls/day example |
|---|---:|
| EOD ~230 underlyings ×2 + 6 front-month index futures ×2 | 472 |
| Holiday/timing/status (bounded) | 10 |
| FII/DII and 6 underlyings ×4 analytics | 30 |
| Quote fallback 230 keys, max 12 batches/day | 12 |
| **Baseline total before retry** | **~524** |
| Fundamentals 10 companies ×8, staggered (optional, OFF by default) | 80 |
| News 230 equities /30 rounded up ×2 runs ×3 pages (optional, OFF by default; licensing-gated) | 48 |
| Total with optional rows ON | ~652 |

Two attempts each = ~1,050 baseline (~1,300 with optional rows), within the proposed 2,000/day, but category reserves still enforced. WebSocket updates consume no per-tick REST calls; authorization/reconnect may consume requests and must be counted. One Full connection for ~230 domestic keys is ~12% of the 2,000 single-mode cap. ~230 × 375 = ~86,250 minute rows/session, ~21.6M/year at 250 sessions, plus ~57,500 daily rows/year. Benchmark actual bytes, WAL and query latency; no invented storage size. The performance gate includes database growth, backup duration and restore verification (current backup is 356 MB and will grow several-fold). Initial 30-day `1m` + one-year daily for ~230 instruments needs ~460 requests (calendar boundary may add chunks); a full one-year `1m` backfill is ~2,760 Upstox requests (12 monthly chunks per instrument) or ~920 FYERS requests (100-day chunks), staged across separate bounded backfill days, never simultaneous with EOD.

FYERS background calls are zero when logged out, not prohibited when authenticated. The existing 500/day historical application cap is retained for non-emergency work; the emergency failover ceiling above applies only while Upstox is unavailable, with all-lane accounting and no silent borrowing. FYERS socket capacity is 100 symbols; prioritize configured instruments and batch REST fallback for remaining keys within the same budget. Interactive example: 30 option-chain reads ×2 + 40 depth + 10 futures + 20 screeners + 10 quote batches = 140 logical, ~280 attempts at the two-attempt bound — above the 250 emergency interactive reserve, so in emergency mode only 250 are admitted and the remainder defers; screeners physical cap 20/day means at most 10 two-attempt requests if all retry. Retain the existing 500/day scheduled ceiling as applicable; add the all-lane FYERS cap (1,200 emergency: 950 EOD + 250 interactive), <=1 request/1.3s plus explicit rolling 40/min (spacing alone is insufficient), 20 screener attempts/day, expired intraday OFF. 1,200 is 24% of the broker daily cap. Shared gate across all FYERS data paths; a 429 stops the lane and honors Retry-After; an account block stops all FYERS data. No reset to bypass quotas; the broker day boundary is unknown, so use a conservative rolling 24h for the new daily guard if feasible while preserving existing counters. Count physical attempts, not logical providers tried. No quota guarantees for other apps using the same account; reserve headroom and stop on provider throttle.

## 9. Verification and rollout gates

Each phase: plan audit, implementation, independent read-only code review, deterministic tests, owner approval for the next phase. No live activation or migration without separate approval. Use sanitized official response fixtures and a fake clock; test rate admission under concurrency, restarts, retry, 429, token expiry, stale mapping, partial payload and DB write failure. Test the actual SQLite migration on a copy: integrity_check, FK check, restart, rollback and existing data preservation. Test holidays/weekends/special sessions, close delays, duplicate ticks, crash mid-commit, catch-up, no FYERS login and no Upstox auth. Verify zero FYERS authenticated calls when logged out; test automatic FYERS-only recovery when Upstox fails, reverse failover, both unavailable, partial ranges, strict manual selection, manual sync and quota exhaustion. Verify no unnecessary off-session polling (EOD and bounded catch-up are intentional). Test 1m aggregation boundaries, missing bars, null volume/OI, W/M and corporate actions, provider conflicts, provisional/final reconciliation. Test stream market_info, reconnect, global latency and unsupported keys, five-level depth handoff. Test all six analytics, eight fundamentals, news pagination/dedup/TTL, specialist expiry/Greeks/quotas and unavailable statuses. For each layer assert provider fixture → canonical service → DB/cache → REST → MCP HTTP and STDIO parity; descriptor and activity metadata match.

Live proof, separately authorized: **one smoke session (10–20 instruments) plus one to two full target sessions (~230 instruments)**. Deterministic fake-clock automated tests cover holidays, weekends, crashes, failover, duplicate ticks, partial payloads and quota exhaustion rather than repeated live sessions. Verify actual physical gate counts, no 429, no daily FYERS dependency, coverage and no backlog. Separately verify FYERS-only eligible core coverage with a fresh login (including the two-session maximum or an explicit degraded-coverage report) and specialist operations.

Proposed performance gate: indexed 1-day `1m` query p95 <100ms, 30-day aggregation p95 <500ms on the owner's hardware, no sustained writer contention; database growth, backup duration and restore verification are measured and gated; adjust only with evidence. WebUI configuration surfaces are limited to settings whose backing layer has passed its phase audit; no market-data WebUI views until all accepted layers pass or explicitly gated limitations are documented. Rollback: disable new enqueue, drain/cancel jobs, preserve DB and counters, restore a backup only under owner approval; never reactivate the old dual-provider schedule automatically.

## 10. Owner decisions and blockers

**Approved (2026-12-23):** core universe (dynamic NSE F&O equities + major NSE F&O indices + India VIX + BSE SENSEX); strict `MANUAL` semantics superseding the WP6B explicit-only policy and the W1/W2/W3 widening rollout; routing supersedes merge-all; bootstrap 30-day `1m` + 1-year `1D`; retention `1m` 365 days / `1D` indefinite with no destructive cleanup; the scheduled daily EOD set and on-demand cached set listed in §1; FYERS expired intraday OFF; news retention gated on licensing; migrations from `0017`; existing job tables reused by default. Authorization sequence: P0 accepted; P1 approved, implemented and independently audited READY (`4d84bc7`); P2 onward requires separate owner approval. Capabilities are verified only where the P0 report/pinned source says so; the rest stay gated.

**Still open / verification blockers:** FYERS SDK token rotation, global socket coverage, exact endpoint schemas, full current scheduler source and migration chain at the pinned commit; FYERS active history depth (P0 re-verification); proposed cache TTLs; the existing historical data archive/delete and corporate-action adjustment policy; core watchlist membership beyond the F&O universe. This draft is not authorization to implement. No code, migrations, server, repository writes or broker requests performed.

## 11. Sources (official unless marked reference)

- https://upstox.com/developer/api-documentation/analytics-token/
- https://upstox.com/developer/api-documentation/rate-limiting/
- https://upstox.com/developer/api-documentation/api-usage-policy/
- https://upstox.com/developer/api-documentation/v3/get-market-data-feed/
- https://upstox.com/developer/api-documentation/v3/get-historical-candle-data/
- https://upstox.com/developer/api-documentation/get-market-quote-ohlc-v3/
- https://upstox.com/developer/api-documentation/get-full-market-quote/
- https://upstox.com/developer/api-documentation/announcements/global-instruments/
- https://upstox.com/developer/api-documentation/announcements/analytics-apis/
- https://upstox.com/developer/api-documentation/announcements/company-fundamentals-api/
- https://upstox.com/developer/api-documentation/get-corporate-actions/
- https://upstox.com/developer/api-documentation/get-news/
- https://support.fyers.in/portal/en/kb/articles/what-are-the-fyers-api-rate-limits-for-standard-and-prime-plans (plans & rate limits)
- https://fyers.in/notice-board/changes-to-fyers-api-rate-limits-and-usage
- https://fyers.in/api-docs/v3/api/market-data/
- https://fyers.in/api-docs/v3/api/market-data/option-chain
- https://support.fyers.in/portal/en/kb/articles/how-do-i-fetch-option-chain-data-with-greeks-using-the-api
- Reference: https://github.com/marketcalls/openalgo/blob/main/docs/websocket-architecture.md — shared subscriptions and normalization; do not import ZeroMQ topology.
- Reference: https://docs.openalgo.in/new-features/historify — local base interval storage and resampling; uses DuckDB, not SQLite for candles.
- Repository: https://github.com/Rajendertyagi/MarketHubTS/tree/develop

# Market Data Semantics

> **Status:** Aligned summary. Authoritative details: [MARKET_DATA_AND_CATALOG.md](MARKET_DATA_AND_CATALOG.md), [DATA_LIFECYCLE_AND_STORAGE.md](DATA_LIFECYCLE_AND_STORAGE.md), [ARCHITECTURE.md](ARCHITECTURE.md).
> **Last updated:** 2026-12-13

## Current state
M1/M2 implement the application foundation and canonical catalog domain foundation (contracts, identity, persistence, transactional sync primitives) with synthetic/test validation. M4 Stages A/B/D add canonical live contracts, observation normalization with provenance and session-aware freshness, deterministic source selection, bounded in-memory live state, subscription persistence, a bounded realtime hub and REST/SSE delivery. Stage D production used a locked driver at that stage; production drivers are live standing for the tested scope since Stage G. **M5 historical/option-chain persistence and local API/WebUI panels are implemented; provider-backed on-demand retrieval is live for the tested scope (Phase 4B) and live verification is complete for tested cases.** WebUI selectors use the reusable `InstrumentPicker` backed by backend catalog search; no manual canonical-ID entry remains in those controls (see [METADATA_AND_CAPABILITY_DISCOVERY.md](METADATA_AND_CAPABILITY_DISCOVERY.md)). No raw provider-supplied market fields are fabricated.

## Confirmed canonical rules (target)
- **Single source of truth** for instrument identity, symbol normalization, exchange/segment, quotes, depth, OHLC candles, timestamps, ordering, and freshness.
- Broker adapters normalize into canonical formats; UI/charts/MCP/REST consumers use canonical outputs only.
- No duplicate candle/market calculations across frontend components or adapters.
- Preserve provider attribution, original observation timestamps (where available), and explicit freshness/availability state.
- Preserve provider-specific fields without losing original information.
- **Never fabricate** raw provider-supplied market fields (OI, IV, option Greeks, prices, market depth, volume); report unavailable when missing.
- Technical indicators (EMA/SMA/RSI/MACD etc.) are permitted only as **separately labelled derived indicators**.

## Lifecycle semantics (confirmed)
- Live ticks/quotes/depth: in-memory only, not persisted per event; repopulated from streams after restart.
- Historical candles: retrieved on demand/user-configured sync, cached locally, preserved across disconnect/removal, gap-filled from suitable provider when available.
- Option-chain snapshots: separate persistent store per WebUI capture config; MCP on-demand does not change capture config.

## To be defined/verified from official sources
- Timestamp conventions and timezone handling per broker/feed.
- Candle aggregation/update semantics and late/out-of-order event handling.
- Depth/quote/option-chain field mappings for FYERS and Upstox.
- Freshness/staleness thresholds and reconnect gap behavior.
- Market-wide dataset definitions and source limitations.

Reference behavior from existing MarketHub and sanitized fixtures may inform expectations, but defective behavior must not be reproduced.

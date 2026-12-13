# Provider Integration

> **Status:** Confirmed requirements and adapter design. M1–M3, M4 Stages A/B and **M4 Stages D and E are published on `develop` and accepted** (Stage D final commit `f51e7db`; Stage E commits `ea0cae0`, `00e6830`, `a8f4eef` plus final closeout fixes). **M4 Stage C (FYERS Data Socket adapter) is implemented on `develop`** — production driver live-composed since the Stage G standing activation (verified live 2026-12-12; daily re-login cadence applies). **Upstox/FYERS historical and option-chain REST adapters are implemented** (WP5A–D, offline/mock-tested) **and live on-demand for the tested scope since M5 Phase 4B (2026-12-13)** (see [PROJECT_STATUS.md](PROJECT_STATUS.md) §14 and [M5_PHASE_4B_COVERAGE_CLOSEOUT_2026-12-13.md](M5_PHASE_4B_COVERAGE_CLOSEOUT_2026-12-13.md)). Authentication, app types and published rate limits for both providers are verified from official sources (see [REFERENCES.md](REFERENCES.md)). Items still unknown are marked **(verify)**.
> **Status distinction:** **Offline/mock-tested implementation** is complete (12 M4 Stage G + M5 Phase 4B data-completion work packages). **Production activation is live standing for the tested scope:** Upstox streaming + on-demand REST (owner-approved activation `8d4e968`, 2026-12-12); FYERS streaming verified live 2026-12-12 and REST on-demand live for tested cases (fresh login required daily — token expires 06:30 IST; API process restart required for the streaming SDK singleton to consume a rotated token). **Real-provider verification is complete for the tested scope** (Stage G streaming + Phase 4B on-demand REST; evidence in `docs/evidence/`); unverified cases remain explicitly gated: Upstox expired history (Plus entitlement-denied), FYERS expired intraday (gated OFF by default pending reset-boundary verification), FYERS SENSEX chain, scheduled sync/capture and bulk backfill (no production scheduler). A reversible Upstox-only G4 verification preceded the standing activation and was superseded by it.
> **Last updated:** 2026-12-13
> **Related:** [MARKET_DATA_AND_CATALOG.md](MARKET_DATA_AND_CATALOG.md), [DATA_LIFECYCLE_AND_STORAGE.md](DATA_LIFECYCLE_AND_STORAGE.md), [ARCHITECTURE.md](ARCHITECTURE.md), [REFERENCES.md](REFERENCES.md), [OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md](OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md)

## 1. Providers (initial)

| Provider | Role | Status |
|---|---|---|
| Upstox | Read-only market data via **Analytics Token**; streaming/historical/option-chain as supported | **Implemented:** auth adapter (M3), V3 market-data streaming adapter via official `upstox-js-sdk@2.31.0` (M4 Stage B), and historical/option-chain REST adapters (WP5A–D). **Production activation:** live standing (Stage G owner-approved `8d4e968`; streaming live, REST on-demand live via Phase 4B allowlist for tested scope). **Real-provider verification:** complete for tested scope (Stage G Gates A/B/C PASS; Phase 4B probes/smokes PASS — see close-out §1–§2); expired history entitlement-denied without Plus (`UDAPI1149`). |
| FYERS | Read-only market data via V3 **non-trading (data-only) app**; streaming/historical as supported | **Implemented:** auth adapter (M3), Data Socket streaming adapter (M4 Stage C, official `fyers-api-v3@2.4.1` pinned), and historical/option-chain REST adapters (WP5A–D). **Production activation:** live-composed (streaming verified 2026-12-12; REST on-demand live via Phase 4B allowlist for tested scope; daily re-login required). **Real-provider verification:** complete for tested scope (streaming + regular/expired-daily history + NIFTY option chain); expired intraday unverified and gated OFF by default; SENSEX chain unverified. |

Both must operate **independently and simultaneously** whenever configured. Additional providers may be introduced later without changing MCP or WebUI contracts.

**Owner decision (2026-12-13): operate on free/Standard tiers only.** FYERS Standard plan, no FYERS Prime, no Upstox Plus. Consequences kept as-is:
- FYERS expired-intraday historical stays **gated OFF by default** (`fyers.expiredIntradayEnabled` unset): the Standard cap is 10 requests/day and the reset-boundary timezone is officially unspecified. Do not set the Prime attestation (`fyers.expiredIntradayPrimeVerified`) or raise the budget above 10.
- Upstox expired history stays unavailable (Plus entitlement-denied, `UDAPI1149`); no activation attempt is expected to succeed.
- Standard rate limits apply: FYERS 5/s · 50/min · 5,000/day (>3 per-minute breaches/day = rest-of-day block); Upstox 50/s · 500/min · 2,000/30min.
This decision is revisited only by explicit owner instruction.

## 1A. Verified M3 authentication decisions (owner-directed, 2026-11-16)

These decisions govern M3 implementation. Full source list in [REFERENCES.md](REFERENCES.md).

**Upstox — Analytics Token**
- Free, read-only, 1-year validity, generated in Developer Apps → Analytics tab; no OAuth redirect, no daily re-auth, no static IP for market-data categories.
- Only one token per account; generating a new one revokes the previous. UI must explain manual regeneration/revocation.
- Supported categories include Market Quote, Historical Data, Option Chain, Market Information, Fundamentals, News, IPO, Websocket. GET only; no trading/account APIs.
- **Validation endpoint:** `GET https://api.upstox.com/v2/market/status/NSE` (Exchange Status, Market Information category, non-sensitive, `Authorization: Bearer <token>`). Do **not** use User Profile — the User category requires a static IP.
- Standard daily OAuth and expired-instruments APIs (Upstox Plus) are out of M3 scope.

**FYERS — V3 individual app (non-trading / data-only)**
- A **non-trading app** grants data and user-info APIs with no order placement, no static IP requirement, and multiple apps allowed. This matches the product boundary; the trading app's static-IP mandate is avoided.
- Flow: random `state` generated and verified on callback; `appIdHash = SHA-256(app_id:app_secret)` computed on the backend; single-use auth code exchanged at `POST /api/v3/validate-authcode`; `Authorization: app_id:access_token` on later calls.
- Access tokens expire **daily at 6:30 AM**. The response may include a `refresh_token`, but no refresh endpoint was confirmed — do not assume renewal; re-authenticate.
- Profile endpoint is used **only** to validate credentials; returned personal account data is never persisted or exposed.
- Logout/revoke the token when the user explicitly removes the provider.
- Callback: the registered redirect URI is loopback-only (`http://localhost:7070/api/provider/fyers/callback`); the exact URI must match the app's registration. FYERS permits any redirect URL under the developer's control, but this app registers a loopback URI and rejects non-loopback values. No public callback collector. State is random, short-lived, single-use, invalidated on completion/failure; callback query parameters are never logged. This loopback-only callback is distinct from credential management: provider configuration and credential routes are LAN-accessible when LAN binding is enabled, but starting FYERS login from a separate LAN device is not supported with the current loopback redirect (see §9).
- Design for **Standard** limits (Data APIs 5/s, 50/min, 5,000/day; Transaction/User Info 10/s, 200/min, 100,000/day as of 16 Oct 2026). Prime-only capabilities (expired F&O, historical Greeks, 1,000-symbol quotes, 5,000 data-socket symbols, 15 TBT) are not assumed.

**Shared M3 decisions**
- Bun native `fetch` for REST; no broker SDKs; no new runtime dependencies. **M4 Stage B exception:** Upstox market-data streaming uses the official `upstox-js-sdk@2.31.0` (pinned) — a deliberate, scoped reversal of the no-SDK decision for that one provider's feed only (see §6). **M4 Stage C exception:** FYERS Data Socket streaming uses the official `fyers-api-v3@2.4.1` (pinned) — a second scoped reversal for that one provider's feed only (see §7A). FYERS REST/auth still uses native `fetch`; the SDK is confined to the streaming adapter.
- Credentials stored via a portable encrypted store (see AD-021): encrypted in SQLite with one key file in the app folder; no Windows/OS credential store, no plaintext fallback.
- No hardcoded plan limits; report actual capability and restrictions; unknown entitlements stay unknown.
- Provider configuration and credential management are LAN-accessible when LAN binding is enabled; the FYERS OAuth callback itself remains loopback-only. CORS/Origin is not security; no app-level login introduced.

## 2. Required provider behavior (confirmed)

| Upstox | FYERS | Expected result |
|---|---|---|
| Connected | Connected | Both operate |
| Connected | Disconnected | MarketHub continues working (Upstox) |
| Disconnected | Connected | MarketHub continues working (FYERS) |
| Disconnected | Disconnected | MarketHub still starts and operates using locally available data and non-broker sources |

- One provider disconnects: the other continues.
- A provider is removed: remaining functionality is unaffected.
- Provider-specific logic must stay inside adapters.

## 3. Adapter responsibilities (target)

Each adapter must handle (as applicable and supported):
- **Authentication & token lifecycle:** login/session/token acquisition, refresh/expiry handling, secure storage integration (no plaintext), clear auth state.
- **REST requests:** instrument/master data, quotes, historical candles, option chain/contract info, expired instruments (if supported) — **(verify per provider)**.
- **Market-data connections:** WebSocket/feed connections, encoding/decoding (e.g. protobuf/JSON as applicable) — **(verify)**.
- **Subscriptions/unsubscriptions:** manage instrument subscriptions within provider limits; reflect actual subscription state.
- **Reconnection:** resilient reconnect/backoff, resubscription, state recovery signals.
- **Rate and subscription limits:** respect and expose limits/capacity; never silently change user selections because a limit was exceeded.
- **Health and error reporting:** connection/auth/stream/data health, errors, degradation, staleness indicators.
- **Data normalization:** map provider-native data/IDs/timestamps to canonical models while preserving provider-specific fields and attribution.

## 4. Automatic source selection

> **Status (2026-12-13): NOT IMPLEMENTED as automatic selection.** The bullets below are the target requirement (mirrors PRODUCT_REQUIREMENTS §5.3). No capability/freshness/reliability/quota-aware selection exists yet; current interim behavior is explicit provider preference honored, otherwise deterministic ProviderId fallback order (FYERS before UPSTOX) in the historical/snapshot services. Do not describe the fallback as automatic selection.

- **Default (target):** automatic selection considering actual provider capabilities, data availability, freshness, reliability, and applicable subscription/account limits.
- **Optional:** manual provider preferences as advanced WebUI setting.
- **No fixed Upstox-first or FYERS-first dependency.**
- Preserve provider attribution and timestamps; expose why/which source is used and when unavailable.

## 5. Provider independence and failure handling

- Adapters run independently; failures isolated (no cascading corruption).
- Disconnect/reconnect does not affect other provider or other clients.
- Catalog/data operations must tolerate partial provider availability; failed/incomplete catalog sync must never destroy previous valid catalog.
- When neither provider connected, app remains operational with locally available data and non-broker sources.

## 6. Upstox — verification status

| Area | Status |
|---|---|
| Auth / Analytics Token | **Verified:** free, read-only, 1-year, no OAuth, no static IP for market-data categories; one per account; GET only. See §1A. |
| Validation endpoint | **Verified:** `GET /v2/market/status/NSE` (Exchange Status, Market Information). User Profile is excluded (static IP required). |
| Rate limits | **Verified:** Other Standard APIs 50/s, 500/min, 2000/30min. |
| SDK/Bun | **M3:** direct Bun `fetch`, no broker SDKs. **M4 Stage B (scoped exception):** official `upstox-js-sdk@2.31.0` (pinned) is used for **market-data streaming only**; no order/trading operation is introduced. This deliberately reverses the earlier no-broker-SDK decision for Upstox streaming. |
| Market data feed (V3) | Protobuf WebSocket feed; **M4 Stage B** uses the official SDK instead of the removed custom decoder/proto. SDK declares 9 direct dependencies (measured install: 124 packages, 1 blocked transitive `protobufjs` postinstall). Version-specific workarounds (independently verified 2026-11-17 from the exact `upstox-js-sdk@2.31.0` source): call `autoReconnect(false)` before connect (SDK defaults it on); never use SDK `changeMode()` (it sends `sub` instead of `change_mode`) — use unsubscribe+subscribe; handle Buffer/Uint8Array/string message payloads; wait for SDK protobuf readiness before subscribing. MarketHubTS retains ownership of subscriptions, normalization, freshness and reconnection. Verified limits: 2 connections/user (5 Plus); LTPC 5000/2000, Greeks 3000/2000, Full 2000/1500, Full D30 50/1500 (Plus-only). IV is a separate field, not inside `OptionGreeks`. LTPC is documented as containing **only LTP and close price (CP)** — not a full quote; Full/Full D30 add five/30 market levels, OHLC, `atp`, `vtt`, OI/IV and Greeks. `cp` is the **previous session close** (same canonical meaning as FYERS `prev_close_price`). Field-level capability matrix: [MULTI_PROVIDER_STREAMING_ARCHITECTURE.md](MULTI_PROVIDER_STREAMING_ARCHITECTURE.md) §5, §7.1. |
| Historical / expired instruments | Historical Data supported by Analytics Token; expired-instruments APIs require Upstox Plus — **M5** entitlement decision. Upstox historical candle REST adapter implemented (WP5A). **Production activation / real-provider verification:** live standing for tested scope (Stage G + Phase 4B); active history verified AVAILABLE, expired history entitlement-denied without Plus (`UDAPI1149`) — no expired data returned. |
| Option chain / quotes / depth fields | Streaming quote, depth, OHLC, Greeks and CAS fields are mapped and tested against the SDK's protobuf schema (M4 Stage B). Upstox option-chain REST adapter implemented (WP5B); on-demand quote/depth adapter implemented (WP5F). **Real-provider verification:** complete for tested scope (Stage G Gate B on-demand REST PASS; Phase 4B NIFTY chain 236 strikes AVAILABLE, SENSEX empty-chain recorded honestly). **Production activation:** live standing (tested scope). Never fabricate missing fields. |
| Instruments/master data | File/field details **(verify)** before bulk ingestion (out of M3 scope). |

## 7. FYERS — verification status

| Area | Status |
|---|---|
| Auth / app type | **Verified:** V3 individual-app OAuth; **non-trading (data-only) app** has no static IP requirement and no order placement. See §1A. |
| Redirect URI | **Verified:** any redirect URL under developer control is permitted; loopback is acceptable if registered exactly. |
| Token expiry | **Verified:** daily 6:30 AM; no confirmed refresh endpoint — do not assume renewal. |
| Rate limits | **Verified:** official notice effective 16 Oct 2026 — Standard Data APIs 5/s, 50/min, 5,000/day; Transaction/User Info 10/s, 200/min, 100,000/day. Prime-only capabilities not assumed. |
| SDK/Bun | **M3:** direct Bun `fetch` for REST/auth. **M4 Stage C (scoped exception):** official `fyers-api-v3@2.4.1` (pinned) is used for **Data Socket streaming only**; no order/trading operation is introduced. See §7A. |
| Market data / WebSocket | Data socket 100 symbols (Standard), 5,000 (Prime), per user across all connections; TBT 1/15. Stage C adapter implemented (production activation live-composed since Stage G; verified live 2026-12-12). **Verified 2026-11-17:** price (`sf`) and five-level depth (`dp`) are separate messages/subscriptions; `sf` carries LTP, day OHLC, `prev_close_price`, `vol_traded_today`, `avg_trade_price`, `ch`/`chp`, last-traded fields and L1 bid/ask; index (`if`) explicitly has **no volume or bid/ask**; OI/IV/Greeks are **not** in the Data Socket (REST `include_oi`/`include_greeks` only). `last_traded_time` is documented only as an integer — its unit/precision is **not** stated and must not be inferred from the type (bounded live-validation item). Raw wire protocol is undocumented and only the obfuscated `fyers-api-v3` SDK implements it — a native Bun WebSocket is not viable from documentation alone. Field-level capability matrix and merge/timestamp rules: [MULTI_PROVIDER_STREAMING_ARCHITECTURE.md](MULTI_PROVIDER_STREAMING_ARCHITECTURE.md) §6, §7.1, §9, §12. |
| Historical / expired F&O | Standard: daily 5 yrs, intraday 1 yr, expired F&O daily 2 yrs; broader access is Prime-only — **M5** entitlement decision. FYERS historical candle REST adapter implemented (WP5C). **Production activation / real-provider verification:** live for tested scope (regular + expired-daily AVAILABLE; expired intraday unverified and gated OFF by default pending reset-boundary verification). |
| Quotes/depth/option chain fields | FYERS option-chain REST adapter implemented (WP5D); on-demand quote/depth adapter implemented (WP5F). Field availability beyond tested cases remains **(verify)**; **real-provider verification complete for tested scope** (NIFTY chain 202 strikes AVAILABLE via two-call flow; SENSEX chain unverified; requires daily fresh login). **Production activation:** live-composed (tested scope). Never fabricate missing fields. |

## 7A. M4 Stage C — FYERS Data Socket adapter (decision record)

Stage C adds `packages/broker-fyers/src/stream.ts`: a thin wrapper around the official `fyers-api-v3@2.4.1` SDK. It is **structurally compatible** with the supervisor's `StreamingDriver` seam but defines its own interfaces inside `broker-fyers` and imports nothing from `apps/api`. Production wiring is live via `FyersStreamDriver` (Stage G standing activation); the SDK singleton still requires an API process restart to consume a rotated token.

**Why the SDK (scoped no-SDK exception).** The raw HSM wire protocol is undocumented and only the obfuscated SDK implements it; a native Bun WebSocket reimplementation would be neither lean nor durable. The exception is confined to this one provider's market-data feed, mirroring the Stage B Upstox exception.

**Verified SDK facts (tarball inspection + runtime probes, 2026-11-18).**
- `DataSocket.getInstance(token, logPath, false)` — the third argument disables logging; the token is never logged.
- `autoreconnect()` is **opt-in** and its argument is a retry count (`autoreconnect(false)` would *enable* it). The wrapper never calls it; the supervisor owns retry with a fresh adapter instance.
- The SDK object is a **process-wide singleton**: `getInstance()` returns the same object after `close()` and even with a different token; there is no reset method. The fresh-instance guarantee applies to the **adapter wrapper**, not the SDK object. The adapter calls `close()` on retirement so the shared socket is released before the next instance connects; only one adapter instance may be active at a time.
- `on(event, cb)` is **single-slot** (no `removeListener`/`off`); a second registration overwrites the first, and `close()` does not detach. Every new adapter instance therefore re-registers all four events (`connect`/`message`/`error`/`close`); a generation guard makes any callback firing before re-registration inert. No listener accumulation is possible.
- **Token rotation requires a process restart.** A fresh wrapper cannot guarantee fresh authentication because the singleton does not re-apply credentials. FYERS tokens expire daily at 06:30 IST with no confirmed refresh endpoint; restart (or a process boundary) is a Stage G operational concern, not solvable in-process here.

**Component mapping and protection.** `sf` → quote (LTP, previous close, OHLC, volume, average trade price, change/percent, last-traded fields) plus L1 best bid/ask depth; `dp` → five-level depth only; `if` (index) → reduced quote with no volume or bid/ask. OI/IV/Greeks are absent from the Data Socket and are reported unsupported, never fabricated. `last_traded_time`/`exch_feed_time` units are undocumented: values are stored verbatim with unit `UNKNOWN`, untrusted, and receipt ordering is used (units remain undocumented despite Stage G live verification for the tested scope). The adapter tracks five-level depth per symbol: only a **complete five-level `dp` update that was actually emitted** establishes protection; empty or partial `dp` frames do not, so later `sf` L1 depth is suppressed only after a valid five-level snapshot while quote fields continue. Reset is surgical — protection is cleared only for symbols removed from the subscription set, symbols whose depth subscription is turned off, or on full retirement; retained symbols keep it. An observation is emitted only when a frame carries at least one valid canonical quote value — a native-only, empty, or timestamp-only frame emits none, so it cannot erase a previously valid observation in `LiveStateStore` (which replaces the whole provider observation).

**Limits.** No hardcoded symbol cap and no silent truncation: the desired set is submitted as-is. A connection-preventing over-limit rejection is a typed, non-retryable `DriverTerminalFailure` (`kind: "LIMITED"`, sanitized reason, capability results): the adapter reports it to the supervisor *before* the paired connection failure, then rejects `start()`/`updateSubscriptions()`. The connection state stays honest (`ERROR`); the `LIMITED` restriction lives in the capability results (quote/depth `LIMITED` with reason, derivatives independently `UNSUPPORTED`) exposed on runtime status. The supervisor preserves the reason in `lastError`, keeps the committed desired state and generation, does not advance the applied generation, retires the driver once, and schedules no automatic retry for that generation; a new user-driven generation clears the stale limitation and gets a fresh attempt. Entitlements remain `UNKNOWN` until verified.

## 8. Security and safety

- **No order placement** during testing or in product.
- Credentials are stored via the portable encrypted store (AD-021): encrypted in SQLite with one key file in the app folder; no Windows/OS credential store, no plaintext, no logs, no ordinary data APIs.
- Provider configuration and credential management are LAN-accessible when LAN binding is enabled; the FYERS OAuth callback itself remains loopback-only. CORS/Origin is not security; no app-level login introduced.
- Full backup/restore (AD-014) must include the key file; a database-only copy is not a complete backup. Backup/restore implementation is M9.

## 9. Current implementation status (M1–M3 + M4 Stage B, published on `develop`)

- `packages/database/src/credentials.ts`: `SqliteCredentialStore` — AES-256-GCM encrypted credentials in `provider_credentials`, 32-byte key file beside the database, per-record random nonce, AAD bound to provider/name, format versioning, fail-closed on missing/corrupt key, explicit reset.
- `packages/market-core/src/provider.ts`: minimal `ProviderRegistry` with per-provider fault isolation and sanitized errors; `fetchWithTimeout`.
- `packages/broker-upstox`: Analytics Token adapter validating via `GET /v2/market/status/NSE`; no OAuth/trading endpoints. **M4 Stage B:** V3 market-data streaming via official `upstox-js-sdk@2.31.0` (pinned) — SDK used for market-data streaming only; MarketHubTS retains subscription ownership, normalization, freshness and reconnection.
- **M4 Stage D boundary (historical; superseded by Stage G standing activation):** at Stage D the real Upstox streaming SDK driver was not instantiated in production (`LockedUpstoxDriver`). Since the owner-approved Stage G activation (`8d4e968`, 2026-12-12), production composition constructs the live `UpstoxStreamDriver` via the explicit-mode factory; the locked driver remains for tests/no-provider compositions.
- `packages/broker-fyers`: V3 non-trading-app OAuth adapter with random single-use state, backend `appIdHash`, loopback callback, daily 06:30 IST expiry, profile validation (PII discarded), logout on removal. **M4 Stage C:** Data Socket streaming adapter (`src/stream.ts`) with its own structurally compatible driver interfaces, generation guards, all-four-event re-registration, adapter-side depth protection and canonical component updates; production driver live-composed since Stage G (daily re-login + process restart on token rotation).
- `apps/api`: `GET /api/providers/status` is read-only and credential-free. Provider configuration and credential-changing routes live on the same app and are reachable from LAN clients when the application is bound to LAN (no separate management server, no app-level login). FYERS callback uses single-use state validation; a `localhost` redirect works when the browser runs on the API host, and starting login from another LAN device may require a server-reachable redirect URI registered in the FYERS dashboard.
- Reliability: bounded timeouts, bounded jittered retry for idempotent REST reads (429 respects `Retry-After`; no delay information means no retry), **no retry of the single-use FYERS code exchange**, atomic credential upserts, empty-replacement rejection, fail-closed key handling, and per-provider fault isolation.
- Durable non-secret settings: `provider_settings` table stores FYERS App ID/redirect URI and Upstox/FYERS expiry metadata; loaded on startup. Secrets remain only in the encrypted `CredentialStore`.
- Credential replacement: Upstox candidate tokens are validated before replacing a working token (old token preserved on any failure); FYERS App Secret is stored as a candidate and promoted only after a successful authentication exchange.
- Response validation: HTTP 200 alone is insufficient — Upstox Market Status and FYERS token/profile response shapes are validated; malformed responses produce ERROR status. FYERS profile PII is discarded.
- FYERS redirect URI must be loopback and point to `/api/provider/fyers/callback`; mismatched or non-loopback URIs are rejected.
- WebUI provider panel has functional controls for token/config/secret entry, auth start, validate and remove; status diagnostics remain.
- `apps/web`: minimal provider status panel; no credentials displayed.
- Broker SDKs: official `upstox-js-sdk@2.31.0` (M4 Stage B) and `fyers-api-v3@2.4.1` (M4 Stage C) are installed for market-data streaming only (scoped exceptions); neither is used for orders/trading. Provider adapter tests use mocked responses/fake drivers; historical/option-chain/on-demand REST adapters (WP5A–D, WP5F) are implemented and mock-tested offline. **Production activation:** live standing for the tested scope (Stage G streaming + Phase 4B on-demand REST). **Real-provider verification:** complete for tested scope (Upstox Gates A/B/C PASS + standing activation; FYERS streaming verified 2026-12-12 with fresh token, REST probes/smokes PASS for tested cases — evidence in `docs/evidence/`). Unverified/gated: Upstox expired (Plus), FYERS expired intraday (gated OFF by default), FYERS SENSEX chain, scheduled sync/capture and bulk backfill.

## 10. Open verification items

See [OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md](OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md) and [REFERENCES.md](REFERENCES.md) for remaining gaps: actual account entitlements beyond tested cases, exact provider field availability beyond tested cases, FYERS Data Socket field delivery and timestamp units (adapter implemented in Stage C; streaming verified live 2026-12-12 for tested scope — daily re-login required), SDK execution under Bun (verified in Stage G smokes for tested scope), token rotation via process restart, FYERS expired-intraday reset boundary (unverified; path gated OFF by default), and historical/expired entitlements (M5 Phase 4B tested scope complete; Upstox expired Plus-denied, FYERS expired intraday unverified). Production drivers are live standing for the tested scope; broader coverage (scheduled sync/capture, bulk backfill, unverified entitlement cases) remains separately gated.

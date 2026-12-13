# MarketHubTS — M5 Phase 4B Execution Plan
## Audited plan for provider-backed historical candles and option-chain snapshots

> **Status:** ADOPTED SUPERSEDING PLAN (2026-12-13) — independent review copy, re-verified at current HEAD (see below). Planning only. This document does not authorize code changes, credential use, API startup, live requests, REST registration unlock, backfill, scheduled work, or database writes. Each execution gate requires separate approval.  
> **Repository:** `Rajendertyagi/MarketHubTS`  
> **Branch / inspected HEAD:** `develop` / `d2fbd601c521d633bcc120428560f0d9eab479bd` (source review baseline); **adopted at `ad0ae18`** — code unchanged since the baseline except docs commits (`165f64a`, `ad0ae18` plan wording), and every blocker below was re-verified against current HEAD on 2026-12-13 before adoption.  
> **Prepared:** 2026-12-13  
> **Supersedes:** `docs/M5_PHASE_4B_ACTIVATION_PLAN_2026-12-13.md` (preliminary local plan, now marked superseded in-repo). It also records review corrections to that plan.

---

## 1. Executive recommendation

M5 Phases 1–4A are implemented: canonical contracts and persistence, historical/snapshot services, provider REST adapters with mocked-fetch tests, API routes and WebUI. The API composition deliberately keeps historical and option-chain REST registration locked.

**Do not perform the proposed one-line `locked` → `live` change yet.** The existing factory's `live` mode constructs all four REST providers (Upstox/FYERS × historical/option-chain) at once. It does not support an Upstox-only or one-capability-at-a-time rollout. A controlled staged activation therefore needs a small registration-policy design first.

The source review also found activation blockers that are not addressed by a simple registration switch:

1. Historical provider selection currently depends on the injected provider order when no preference is supplied. Product requirements require automatic selection based on capabilities, availability, freshness, reliability and account limits — not a fixed Upstox-first/FYERS-first order.
2. Historical service resolution currently requires an `ACTIVE` provider mapping. Expired-contract retrieval must be proven to resolve a valid expired native identifier after the ordinary active mapping has ended or been retired.
3. Both option-chain adapters accept a `strikeRangeJson` request field through the service boundary but do not use it. A selected-strike request must not silently return a provider-default range.
4. FYERS expired-history code currently accepts monthly `1M`, while current official expired-F&O documentation says monthly data is “coming soon”. The current adapter also does not enforce the Standard-plan expired-intraday 10-request/day limit.
5. The existing source does not establish that saved historical-sync or snapshot-capture configurations are being executed by a production scheduler. Phase 4B must start with on-demand retrieval only.

**Recommended sequence:** read-only preflight → close code/architecture blockers with offline tests → provider-specific entitlement verification → activate historical on-demand one provider/capability at a time → activate option-chain on-demand separately → measured coverage report. Expired-contract history remains a separate sub-capability within historical data.

## 2. Evidence baseline — repository study

The following files were fetched and inspected from `develop` at the commit recorded above. The branch has since added the preliminary plan file; no source-code change was part of that plan commit.

| Source | Inspected behavior relevant to Phase 4B |
|---|---|
| `apps/api/src/index.ts` | Production calls `createRestProviderRegistration({ mode: "locked" })`; separately composes live streaming supervisors and live on-demand quote/depth/futures-chain services. |
| `apps/api/src/m5-composition.ts` | `locked` returns empty historical and option-chain provider arrays. `live` constructs all four REST wrappers together and shares one FYERS REST cooldown instance. |
| `apps/api/src/*-historical-provider.ts` | Request-time Upstox/FYERS credential wrappers; fail closed on missing/expired known credentials; preserve adapter behavior and cooldown. |
| `apps/api/src/*-option-chain-provider.ts` | Request-time credential wrappers; Upstox wrapper preserves documented response extensions; FYERS wrapper shares cooldown state. |
| `packages/broker-upstox/src/historical.ts` | Active V3 and expired V2 endpoints, active-range chunking, strict interval mapping in the wrapper. |
| `packages/broker-fyers/src/historical.ts` | Regular and expired F&O endpoints, range chunking, OI/columns parsing, throttle handling. |
| `packages/broker-upstox/src/option-chain.ts` | V2 Put/Call Option Chain endpoint and canonical strike parsing. |
| `packages/broker-fyers/src/option-chain.ts` | Two-request expiry discovery/selection flow; currently sends `strikecount=50` and `greeks=1`. |
| `packages/market-core/src/historical/service.ts` | Provider preference/fallback, active catalog mapping resolution, candle persistence, gap/NO_DATA/conflict reporting and write-guard behavior. |
| `packages/market-core/src/snapshots/service.ts` | Product-scope/active-mapping validation, provider choice, on-demand and config-backed capture methods, snapshot persistence and write guard. |
| `apps/api/src/historical-routes.ts` | Local-owner-only `POST /api/historical/fetch`; config CRUD and cached reads. |
| `apps/api/src/snapshot-routes.ts` | Local-owner-only `POST /api/snapshots/capture`; capture-config CRUD and snapshot reads. |
| `packages/contracts/src/historical.ts`, `snapshots.ts` | Provider preference, expired flag, strike-range request and capture-config contract fields. |
| `tests/api/*-provider.test.ts` | Request-time credentials, token rotation, parsing, no-fabrication, cooldown, provenance and service persistence tests. |
| `tests/providers/*-historical.test.ts`, `*-option-chain.test.ts` | Broker adapter request/response, interval, parsing, cooldown and edge-case tests. |
| `tests/market/historical.test.ts`, `snapshots.test.ts` | Service fallback, provider attribution, config immutability, catalog identity/scope and snapshot persistence tests. |
| `docs/STAGE_5_PLAN.md` | M5 architecture, semantics, official-source baseline, offline/Stage-G boundaries and implementation status. |
| `docs/PRODUCT_REQUIREMENTS.md` | Provider independence, automatic selection, NSE/BSE product scope and history/snapshot requirements. |
| `docs/PROJECT_MANAGER_PROTOCOL.md` | Required task structure and Option/Metadata Impact Assessment for implementation assignments. |

### 2.1 Confirmed production state

- Streaming activation and M5 REST activation are separate. Live Upstox/FYERS streaming is not proof of REST entitlement or endpoint availability.
- `createM5ReadServices({ mode: "live", ... })` is a different path for on-demand quote/depth and futures-chain reads. It does not activate historical candles or option-chain snapshots.
- REST registration currently returns empty provider arrays. The historical and snapshot services still exist and their read/config routes remain available.
- `/api/historical/fetch` and `/api/snapshots/capture` are the explicit on-demand routes. They are local-owner-only and use the existing write coordinator.
- The historical service's `runSync()` and snapshot service's `captureScheduled()` methods exist. Config CRUD exists. The inspected production composition and route files did not establish a scheduler that calls these methods. Do not describe recurring sync/capture as available until a separate repository-wide scheduler audit proves it.
- No live REST entitlement or successful live REST retrieval is established by this source review. Account-specific entitlements must be checked with the relevant provider account.

### 2.2 Activation design flaw in the current factory

`createRestProviderRegistration({ mode: "live" })` returns:

- `UpstoxHistoricalProvider`
- `FyersHistoricalProvider`
- `UpstoxOptionChainProvider`
- `FyersOptionChainProvider`

There is no provider/capability allowlist. The proposed single `index.ts` hunk turns on all four at once. It cannot implement the draft's promised Upstox-first verification followed by FYERS later.

**Required design before activation:** introduce an explicit backend-owned registration selection that independently controls each provider/capability pair. For example, the API composition should be able to register only Upstox historical while keeping FYERS historical and both option-chain providers absent. The exact type/name is an implementation decision, but a single global `live` boolean must not remain the production rollout control.

### 2.3 Provider-selection policy flaw

- Historical requests can carry a preferred provider, but the service then appends other providers as fallback. With no preference it uses the provider array order. The current live factory order is Upstox then FYERS.
- Option-chain capture with an explicit provider is exclusive; without one it tries configured providers in array order.
- `tests/market/historical.test.ts` already tests alternate fill and preference-with-fallback. `tests/market/snapshots.test.ts` tests explicit-provider exclusivity and registration-order behavior.

`docs/PRODUCT_REQUIREMENTS.md` §5.3 requires automatic provider selection using actual capability, availability, freshness, reliability and applicable subscription/account limits; it explicitly rejects fixed Upstox-first or FYERS-first priority.

**Required design before general on-demand release:** define and test a shared backend-owned selection policy that does not depend on registration order. Preserve the useful historical alternate-provider fill behavior and `providersTried` reporting, but select only providers eligible for that request and account state. Every returned candle/snapshot must retain its actual provider attribution. An explicit provider request remains exclusive for option-chain capture and must not fall through to another provider. A provider preference for historical data may fall back only under the documented policy and must report that fallback.

For the initial entitlement probes, call each provider wrapper directly and explicitly; do not use an implicit array order to decide which provider is tested.

### 2.4 Option-chain strike-range contract gap

`OptionChainRequest` and capture schemas accept `strikeRangeJson`, but neither `UpstoxOptionChainAdapter` nor `FyersOptionChainAdapter` currently applies it. FYERS sends a fixed `strikecount=50`; Upstox sends no strike-range selector. The current service forwards the request but does not filter the returned strikes to satisfy the requested range.

**Blocker:** before enabling requests that specify a selected range, implement and test provider-specific range semantics or reject unsupported non-null ranges before credentials/network access. Never silently ignore a user-selected range. For FYERS, `strikecount` is the number of strikes around ATM and has a documented maximum of 50; it is not an arbitrary absolute-strike range.

### 2.5 Expired-history catalog-resolution gap

The historical service resolves provider-native identifiers using an `ACTIVE` mapping. Expired-history requests use provider-specific expired endpoints and require an expired instrument key/symbol. The existing code review has not yet proved that an expired canonical instrument whose ordinary current mapping is closed/removed can still be resolved safely to the correct provider-native expired identifier.

**Blocker:** WP 4B-0 must prove this path with source-level repository queries/tests and a concrete mapping lifecycle. Do not bypass mapping status checks, use a stale exchange token, or reuse a current contract's native ID for an expired contract. If the catalog lacks a safe mapping, expired history stays disabled until a separately reviewed identifier-resolution seam is added.

---

## 3. Official provider documentation — verified 2026-12-13

These are current official documentation pages checked for this revision. Published plan limits are not proof of this account's entitlement.

### 3.1 Upstox historical candles

**Active contracts:** V3
`GET /v3/historical-candle/{instrument_key}/{unit}/{interval}/{to_date}/{from_date}`

- Minute intervals 1–15: one-month maximum retrieval window.
- Minute intervals above 15 through 300: one-quarter window.
- Hour intervals 1–5: one-quarter window.
- Daily: one-decade window.
- Weekly/monthly: no documented maximum retrieval window.
- Intraday minute/hour data availability begins January 2022; daily/weekly/monthly begins January 2000.
- Rate limits for the historical API: 50 requests/second, 500/minute and 2,000/30 minutes, per API and per user.
- Existing adapter chunks active history to the V3 retrieval windows. Preserve this; do not replace with one unbounded request.

**Expired contracts:** V2
`GET /v2/expired-instruments/historical-candle/{expired_instrument_key}/{interval}/{to_date}/{from_date}`

- Requires an Upstox Plus plan. The official page documents entitlement error `UDAPI1149`.
- Supported interval strings are exactly `1minute`, `3minute`, `5minute`, `15minute`, `30minute`, and `day`.
- Both `to_date` and `from_date` are required; date format is `YYYY-MM-DD`.
- Obtain the expired key from the official expired option/future contract endpoint. Do not synthesize it from an exchange token or assume the current instrument key is valid.
- Existing app wrapper blocks `1W` and `1M` for expired Upstox history. Preserve that restriction and its tests. Do not rely on extra interval cases accepted by a lower-level helper but not documented by the official expired endpoint.
- Existing adapter deliberately avoids chunking expired requests because the endpoint's window limits were not established in its source comments. Keep that fail-closed behavior until official limits are verified.

**Consequence:** active V3 history can be considered separately from Plus-gated expired V2 history. Do not treat one as proof of the other.

### 3.2 Upstox option chain and contract discovery

- Put/Call Option Chain: `GET /v2/option/chain?instrument_key=...&expiry_date=...`
- `expiry_date` accepts `YYYY-MM-DD` and documented relative weekly/monthly expiry keywords.
- Response includes expiry, strike price, underlying key and spot price, call/put instrument keys, market data (LTP, close price, volume, OI, bid/ask prices and quantities, previous OI) and Greeks (vega, theta, gamma, delta, IV, POP).
- The official page states Put/Call Option Chain is not available for MCX.
- Option Contracts: `GET /v2/option/contract?instrument_key=...&expiry_date=...` returns actual provider contract rows, expiry, instrument key, trading symbol, tick size, lot size, CE/PE, freeze quantity, underlying key and strike price. Use it as an expiry/contract cross-check before a bounded test; do not infer contract availability from a different provider.
- Upstox standard APIs are limited per API/user to 50 requests/second, 500/minute and 2,000/30 minutes.

**Product scope remains controlling:** NSE approved index underlyings and eligible NSE equities, plus BSE SENSEX where applicable. BSE BANKEX, SENSEX50 derivatives, other BSE stock options and unsupported underlyings remain out of scope even if an API or broker master contains them.

### 3.3 FYERS regular historical data

Endpoint: `GET /data/history`.

- Requires the Market Data permission.
- `date_format=0` uses epoch values for `range_from`/`range_to`; `date_format=1` uses `yyyy-mm-dd`.
- `cont_flag=1` requests continuous futures/options history; `oi_flag=1` includes OI.
- Candle arrays contain timestamp, OHLC, volume, and OI when requested.
- Per request: up to 100 days for minute resolutions `1,2,3,5,10,15,20,30,45,60,120,180,240`; up to 366 days for `1D`, `1W`, `1M`.
- Completed candles: `range_to` must end before the current incomplete candle; for 1-minute requests use the previous minute, and for other resolutions subtract the relevant resolution. Existing adapter currently forwards the requested range without enforcing this completion boundary. **Add a tested completed-candle boundary policy before release or explicitly mark current/forming candle data as potentially partial.**
- Standard plan: daily history last 5 years (from 2021), intraday last 1 year (from 2025), seconds unavailable.
- Prime plan: daily 25+ years, intraday 9+ years (entire available history), seconds last 30 days.
- Official docs list 180-minute active history as supported. Current adapter code allows `180` in **both** active and expired allowlists (`broker-fyers/src/historical.ts:52-56`), while its own comment claims 180 is expired-only — a comment/code mismatch. WP 4B-1 must resolve coherently (keep 180 active with URL/response tests and fix the comment, or restrict to expired) and align docs; do not claim the adapter supports every official interval until resolved.

### 3.4 FYERS expired F&O historical data

Endpoint: `GET /data/history/fno/expired/historical-data`.

- Expired contracts only. Use FYERS expired-contract/expiry discovery and the exact expired symbol; do not send an active-contract symbol and assume it is expired.
- Minute resolutions include `1,2,3,5,10,15,20,30,45,60,120,180,240`; max 100 days/request.
- Daily and weekly are available; **monthly is coming soon**; seconds are separately limited to 30 days/request.
- `include_oi=1` adds OI. `include_greeks=1` applies only to CE/PE, not futures.
- Optional fields must be read by name from the response `columns`; only the first six OHLCV columns are fixed. Greek values may legitimately be null.
- Valid no-data response is `s: "no_data"` with empty candles; treat as an empty result, not a fabricated candle or generic network failure. Invalid input can return HTTP 422/code `-50`.
- Standard plan: expired daily last 2 years; expired intraday **10 API requests per day**. Prime plan: daily 7+ years; intraday within Prime's general API limits.
- Historical availability start dates (official): NSE from 2018-10-10, **BSE from 2023-08-07**, MCX from 2018-10-11 — BSE expired history (incl. SENSEX) is bounded to the post-2023-08-07 window regardless of plan.
- Existing `FyersHistoricalAdapter.mapFyersResolution()` allows `1M` for expired F&O even though the current official documentation says monthly is coming soon. This is a **known code/documentation mismatch**. Add a pre-network test and reject `expired && interval === "1M"` before activation.
- Existing adapter chunks up to 100 days per request. Each physical chunk is a separate API request and consumes the expired-intraday quota. The current source does not implement a persistent 10-request/day budget guard. **Keep FYERS expired intraday disabled for Standard accounts until request-budget enforcement and account plan are verified.** Do not rely on a process-local cooldown for a daily quota that survives restart.

### 3.5 FYERS option chain

Endpoint: `GET /data/options-chain-v3`.

- `symbol` identifies the underlying; `strikecount` controls strikes around ATM and has a maximum of 50; `timestamp` selects option-chain data at the specified timestamp; `greeks=1` requests per-leg delta, gamma, theta, vega and IV.
- `expiryData[]` contains display date and expiry timestamp. The official FYERS AI Skills reference confirms the expiry timestamp from `expiryData[]` is used as the `timestamp` in the second request; if omitted, nearest expiry is selected.
- The existing adapter's two-call flow (discover expiry list, then request the exact expiry timestamp) is consistent with that documented flow.
- The first `optionsChain[]` row can represent the underlying (`strike_price=-1`) and is not an option contract row. Keep it separate from CE/PE strikes.
- Every capture consumes at least two Data API requests (expiry discovery + selected expiry), before any retry. Count physical requests, not user actions, in the pacing budget.
- Preserve provider-supplied null/missing fields and provider extensions. Do not compute OI change, IV, Greeks or prices.
- Live attribution of every returned strike row to the exact requested expiry must be confirmed in the controlled verification evidence; the adapter currently checks expiry metadata consistency but source review alone is not live proof.

### 3.6 Current FYERS rate limits and block rule

The FYERS notice board's 16 October 2026 update supersedes older numbers in historical planning notes:

| API category | Standard | Prime |
|---|---:|---:|
| Data APIs per second | 5 | 10 |
| Data APIs per minute | 50 | 500 |
| Data APIs per day | 5,000 | 500,000 |

Data APIs include History, Expired F&O and Option Chain. More than three per-minute-limit breaches in one day blocks API access for the rest of that day. The official API standards say not to blindly replay requests after timeouts and to respect `Retry-After`/`X-Retry-After-Ms`.

**Do not test by deliberately exceeding any limit.** Verify limits from published documentation and account plan. A bounded smoke test should stay far below the limits and stop on the first throttle response. The existing FYERS cooldown is shared across the REST Data API wrappers and has separate runtime state for data-category cooldown and account-level block; preserve it. Its state is process-local, so do not treat it as a persistent daily-quota counter.

---

## 4. Product and data-safety invariants

1. Upstox and FYERS remain independent providers. A failure/disconnect in one must not disable the other.
2. Provider-specific protocol logic stays inside the broker adapters/wrappers; `market-core` remains provider-agnostic.
3. No fixed Upstox-first or FYERS-first order. Auto-selection must use an explicit documented policy; preference/fallback must remain visible through `providersTried` and provenance.
4. A provider-native ID must be resolved and validated against the correct provider and canonical instrument. Never use stale/recycled exchange tokens or a mapping belonging to another canonical ID.
5. Expired history is a separate capability with a separate identifier-resolution path and entitlement. Do not conflate it with active history.
6. Historical candles are first-write-wins across providers. Differing values create conflict notes; stored data/provenance is not overwritten by alternate fill. Coverage/gaps stay derived and unconfirmed where the session/calendar is unknown.
7. Snapshot provider attribution is per successful provider. `capturedAt` is local capture time; `observationTimestamp` remains null when the provider supplies none.
8. Missing fields remain absent; explicit null remains null; valid zero remains zero. No fabricated market fields.
9. All on-demand writes continue through current local-owner route checks and `CatalogWriteCoordinator`. Catalog-write contention must not result in partial writes or a second writer.
10. On-demand historical fetch and option-chain capture must not change saved sync/capture configuration.
11. No migration, schema change, taxonomy change, catalog refresh change, retention cleanup, mapping transition, streaming driver change or MCP change is included by default.
12. API startup can also start provider streaming and may schedule a catalog refresh if freshness checks require it. Never start/restart the production API during a verification window without checking the catalog freshness precondition and getting explicit approval.

## 5. Scope and rollout boundaries

### In scope

- A provider/capability registration control for independent enablement.
- Correct provider selection policy and explicit capability status.
- Read-only preflight of the exact production code/config/test path.
- Account-plan/entitlement verification and a small number of authorized live REST probes.
- On-demand historical REST activation and verification.
- On-demand option-chain REST activation and verification.
- Sanitized evidence and a provider/capability coverage report.

### Out of scope for the initial 4B release

- Scheduled historical sync and recurring option-chain capture until a production scheduler is located and separately audited.
- Bulk history backfill or multi-underlying/expiry sweeps.
- FYERS expired intraday on Standard plan until quota tracking/guarding is implemented and accepted.
- FYERS expired monthly history until officially available and adapter behavior is corrected.
- Any provider/capability whose entitlement or response contract remains UNVERIFIED.
- Changes to live streaming or on-demand quote/depth/futures-chain activation.

---

## 6. Work packages and approval gates

No WP authorizes the next WP. “Plan accepted” is not permission for live requests or production writes.

| WP | Name | Initial permission | Output |
|---|---|---|---|
| 4B-0 | Read-only source/account/scheduler preflight | Read-only repository and account-dashboard inspection only; no API calls | Exact preflight report and resolved blockers |
| 4B-1 | Offline activation-policy corrections | Source/tests only after separate implementation approval | Per-provider/capability registration, selection-policy and adapter correctness tests |
| 4B-2 | Bounded provider REST entitlement probes | Live HTTP probes only after provider/capability-specific approval | Sanitized entitlement/response evidence; no persistent product-data writes |
| 4B-3 | Historical on-demand activation | Production REST wiring and a small authorized data write only after 4B-1/4B-2 pass | Verified historical capability per provider |
| 4B-4 | Option-chain on-demand activation | Separate production activation and capture approval after 4B-1/4B-2 pass | Verified option-chain capability per provider |
| 4B-5 | Coverage/operations close-out | Read-only evidence and reports | Measured coverage matrix and updated project status |

## 7. WP 4B-0 — read-only preflight

No source edits, API starts, credentials read by a script, or provider requests.

### 7.1 Repository and composition

- Re-check HEAD and working-tree state at execution time; this plan is tied to the inspected SHA only as a baseline.
- Inspect `createRestProviderRegistration()` and design the per-provider/per-capability allowlist.
- Trace shared service construction through `apps/api/src/index.ts`, `m5-composition.ts`, `createM5Services`, API routes and MCP composition. Confirm only one instance of each service remains shared.
- Confirm all four wrappers still read credentials at request time and do not make a call on construction.
- Confirm FYERS's exact shared cooldown instance remains shared across its historical and option-chain Data API wrappers.
- Trace API startup, streaming start, catalog refresh freshness, write coordinator, shutdown and port 7070 ownership. No unrelated startup/refresh behavior may be changed.
- Locate every call site of `runSync()` and `captureScheduled()` across the full repository. Until proven, mark scheduled operation **NOT ESTABLISHED** and keep it out of Phase 4B v1.
- Reconcile `docs/STAGE_5_PLAN.md`, `docs/PROJECT_STATUS.md`, the 25-Nov Stage-G plan and the newly added Phase 4B draft. Preserve historical statements but correct current-status claims in a separate documentation close-out.

### 7.2 Mapping/identity preflight

- Prove how the historical service resolves active-contract native IDs for each provider.
- Prove how an expired contract obtains its expired native ID/symbol after the ordinary mapping is closed/removed. Include the relevant repository query/API and a deterministic test.
- Test NSE index, NSE equity and BSE SENSEX product-scope boundaries. Ensure BSE BANKEX/SENSEX50 and BSE equity options are rejected.
- Confirm the option-chain underlying's canonical ID maps to the correct provider-native underlying, exchange and active state.
- Stop if a provider has no unique current/approved mapping. Do not bypass active-map validation by passing caller-supplied native IDs unchecked.

### 7.3 Current tests and missing cases

Existing tests already cover credential lookup/rotation, parsing, provenance, throttle behavior, history alternate fill, snapshot provider exclusivity, scope and config immutability. Do not duplicate these unnecessarily.

Record the missing or correction cases:
- registration allowlist matrix tests (locked; each provider/capability independently enabled; both; none);
- provider-selection result invariant under reversed registration order;
- active FYERS `180m` comment/code mismatch (code allows 180 active+expired; comment claims expired-only — record actual behavior, resolve in 4B-1);
- FYERS expired monthly `1M` must reject before network;
- FYERS Standard expired intraday request budget across all physical range chunks;
- expired contract mapping remains safe when the ordinary provider mapping is inactive/closed;
- option-chain non-null `strikeRangeJson` honored or rejected before network;
- completed-candle `range_to` boundary;
- Fyers option-chain two physical calls per capture and exact expiry timestamp selection;
- no scheduler claim unless actual scheduler call path and tests are located.

**WP 4B-0 acceptance:** every item is classified as source-proven, test-proven, account-verified or still UNVERIFIED. No inferred credentials/entitlements. No live requests or writes.

## 8. WP 4B-1 — offline activation-policy and adapter corrections

This WP requires separate implementation approval. Tests must use temporary DBs, fake credentials, injected `fetchImpl`, and deterministic clocks. No live account, no network, no production database.

### 8.1 Registration control

Replace the global live/locked toggle as the production rollout control with independently selectable provider/capability registration. It must allow these exact configurations without constructing the other providers:

- none (current production locked state);
- Upstox historical only;
- FYERS historical only;
- Upstox option chain only;
- FYERS option chain only;
- explicit approved combinations.

Locked/unselected providers must not read credentials, create live requests, or expose a callable provider instance. The factory must continue to share one FYERS REST cooldown instance between FYERS Data API wrappers whenever both are enabled.

### 8.2 Provider selection

Implement or formally accept a policy that honours `docs/PRODUCT_REQUIREMENTS.md` §5.3:

- capability/entitlement/availability/freshness and account limits determine eligibility;
- caller's explicit provider is respected as exclusive where contract semantics say explicit;
- historical preference may fall back only to another eligible provider and returns `providersTried`;
- no configured-provider array order is treated as provider priority;
- provider identity/provenance is always retained;
- a provider with unknown entitlement or a known exhausted quota is not silently selected as available.

Tests must reverse provider registration order and prove identical policy results for the same capability state. If there is no verified policy state for a capability, it stays unavailable/UNVERIFIED instead of guessing.

### 8.3 Historical adapter correctness

- Reject FYERS expired `1M` before any network request until official documentation announces availability.
- Resolve FYERS `180m` coherently: code currently allows 180 for both active and expired while its comment claims expired-only — either keep active 180 with URL/response tests and fix the comment, or restrict to expired and document the limited adapter support.
- Implement a safe completed-candle range boundary for FYERS, or explicitly expose that the requested final candle may be partial. Prefer complete candles for product historical storage.
- Add/retain explicit Upstox expired interval rejection for every interval outside `1m`, `3m`, `5m`, `15m`, `30m`, `1D`.
- Add a separate FYERS expired-intraday budget guard before any Standard-plan activation. Count actual HTTP requests/chunks and the two-request FYERS option-chain discovery/select sequence separately. Do not let retries or restarts bypass a quota counter where the provider's plan quota is daily.
- Preserve Upstox per-API cooldown scope and FYERS shared Data API cooldown/account-block semantics. Do not deliberately generate 429s in live operation.

### 8.4 Option-chain request correctness

- Enforce `strikeRangeJson`. Implement documented provider-specific support and prove the returned strikes satisfy the request, or reject the non-null range before credential/network work.
- For FYERS, cap documented `strikecount` at 50 around ATM and account for the API's semantics; do not pretend it represents arbitrary absolute-strike boundaries.
- Preserve the FYERS two-call expiry discovery/select flow. Select only the exact expiry timestamp returned in `expiryData[]`; validate the chosen expiry in sanitized live evidence.
- Preserve Upstox's expiry, call/put, spot, market-data, Greeks and provider-extension fields.
- Do not add MCX support to Upstox option chain; it is not in the official endpoint coverage.
- Preserve `observationTimestamp = null` where no observation timestamp is supplied.

### 8.5 Option and Metadata Impact Assessment

Record this assessment in the implementation report (mandatory per `PROJECT_MANAGER_PROTOCOL.md` §4.1):

- No new provider identity or user-visible enum is introduced: existing fixed `UPSTOX`/`FYERS`.
- Capability state and per-provider activation policy must have one backend source of truth; no duplicate frontend provider lists.
- Existing request schemas and saved config own provider/strike selection. Do not silently override them.
- New activation/capability status exposed through existing shared status/contract mechanisms or a documented extension to them; no secret/token/credential fields.
- WebUI and MCP consumers must reflect verified/unverified/unavailable state from the same backend source.
- Do not introduce a separate scheduler, metadata list or new settings store without a justified ADR.

**WP 4B-1 acceptance:** tests cover every activation matrix, selection invariance, mapping, interval, quota and strike-range blocker. Typecheck/build/full suite and CI pass. No live network.

## 9. WP 4B-2 — provider-specific entitlement probes

Requires separate explicit approval naming the exact provider and capability. No data backfill, no DB persistence, and no API start are needed for the initial adapter-level probe if a controlled test runner can use the existing credential store and request-time wrappers without storing the returned data.

**Probe vehicle (specified):** a throwaway bun script in the operator tmp dir that opens a **VACUUM copy** of the live DB (credentials included) read-write *on the copy only*, constructs `SqliteCredentialStore` + the specific provider wrapper directly, executes the bounded probe calls, prints only sanitized evidence (§9.3), and discards the copy. **Key handling (required):** `SqliteCredentialStore` derives the key path from the DB path (`<db-dir>/markethub.key`), so the runner must copy `data/markethub.key` into the same temp dir as the DB copy (preserving its protections), never print it, and **securely delete both the DB copy and the key copy on exit** (the pair together can decrypt credentials). The source DB is opened **read-only** for the VACUUM INTO; only the copy is opened read-write. The live DB file is never opened read-write by probes; no API process is started; returned market data is not persisted anywhere (evidence summaries only). FYERS probes require a same-day fresh login (wrapper expiry guard enforces); Upstox probes use the standing analytics token. If a copy-based runner proves impractical for a capability, that capability's probe falls back to post-activation verification under WP 4B-3/4B-4 smokes instead — recorded as UNVERIFIED until then.

### 9.1 Pre-probe checks

- Verify the account's actual plan/product permission in the provider dashboard; public docs do not prove account entitlement.
- Verify token validity without printing or exporting token values. FYERS login must be fresh before probe; its persisted expiry is checked by the existing wrapper.
- Verify the exact native identifier against the current provider master/approved catalog.
- Select one currently valid instrument and a narrow completed date window or one valid expiry.
- Record today's provider quota budget and ensure the planned call count is far below it.
- Do not probe an intentionally unauthorized endpoint or deliberately exceed a published limit merely to observe an error.

### 9.2 Provider/capability matrix

| Provider | Capability | Minimum bounded verification | Do not infer |
|---|---|---|---|
| Upstox | Active historical V3 | One liquid NSE equity daily and one supported intraday request, each narrow/completed; check timestamp, OHLCV/OI and V3 window behavior | Plus/expired entitlement |
| Upstox | Expired historical V2 | Only if Plus is confirmed and expired key is obtained from official expired-contract discovery; one documented interval | Active V3 result does not prove Plus |
| FYERS | Regular history | One NSE equity daily and one supported intraday request; Market Data permission, `date_format`, completed `range_to`, candle arrays | Prime entitlement or expired F&O |
| FYERS | Expired F&O daily | One genuine expired contract and daily request; validate `columns` names and no-data behavior | Intraday quota or option-chain entitlement |
| FYERS | Expired F&O intraday | Do not enable on Standard unless a daily physical-request budget guard is implemented and the owner's account plan/remaining budget are verified | General Data API quota does not override the narrower 10/day Standard restriction |
| Upstox | Option chain | One approved NSE index underlying/expiry; cross-check with Option Contracts endpoint; check CE/PE instrument keys and field schema | SENSEX or every equity underlying |
| FYERS | Option chain | One approved underlying; expiry discovery call followed by exact timestamp selection call; check returned expiry/strike attribution and fields | One expiry result does not prove every underlying or expiry |

### 9.3 Sanitized evidence

For every probe retain:
- provider/capability, timestamp UTC and IST, test label and source mapping reference;
- plan/permission state from the provider dashboard (no account identifiers);
- sanitized request method/path/query (remove token/header/signature/account identifiers);
- HTTP status and sanitized provider error code/message;
- response keys/columns, candle count or strike count, timestamp range, expiry used;
- expected/actual/pass/fail and any remaining uncertainty;
- sanitized fixture SHA-256 for offline regression.

Never commit raw authorization headers, app secrets, access tokens, request signatures, account IDs or unsanitized payloads.

**Probe PASS requires:** correct endpoint, correct identity, permitted account entitlement, valid documented response shape and no fabricated data. A clean 403/422/429 response proves error handling only; it does not prove that the capability is usable. A capability that cannot be safely tested remains UNVERIFIED and disabled.

## 10. WP 4B-3 — historical on-demand activation

Only after WP 4B-1 and the specific WP 4B-2 historical evidence pass, and after separate implementation/activation approval.

### 10.1 Rollout order

Enable one provider/capability at a time through the allowlist:
1. Upstox active historical;
2. FYERS regular historical;
3. Upstox expired historical only if Plus and expired-key resolution pass;
4. FYERS expired daily only if actual plan/availability pass;
5. FYERS expired intraday only after quota guard and plan-specific approval.

The order above is a verification sequence, not a permanent production priority. Final selection is governed by the policy in WP 4B-1.

### 10.2 Bounded integration smoke

For each enabled capability:
- Run one local-owner on-demand request for a narrow, recently completed range using a verified active mapping.
- Check the requested provider, actual `providersTried`, returned candle provider/provenance, canonical identity and native mapping.
- Check candle timestamp ordering, interval alignment, OHLC validity, volume/OI handling and no incomplete candle marked complete.
- Check persistence and coverage API result. No unconfirmed gap is called a confirmed missing market session.
- Repeat identical range; assert no duplicate rows.
- Use an alternate provider only under the approved fallback policy; assert first-write-wins/conflict note and stored provenance remains unchanged.
- Verify 401/403/422/429/503/malformed/no-data cases with mocks; no retry storm or permanent negative cache for transient throttles.
- Verify catalog refresh contention returns the current safe busy/skip behavior and does not partially persist.

Initial release is **on-demand only**. No bulk backfill, scheduled sync, or multi-instrument batch.

### 10.3 Historical acceptance

- Each enabled provider/capability has separate account evidence.
- Only approved active or expired identifier-resolution paths are available.
- Active/expired endpoint families and plan limits are kept distinct.
- No `1M` FYERS expired call; no FYERS Standard expired intraday without quota guard.
- No registration-order priority or unreported fallback.
- First-write-wins, conflict notes, provenance and gap semantics unchanged.
- No streaming, catalogue, taxonomy, retention or MCP regression.

---

## 11. WP 4B-4 — option-chain on-demand activation

Independent gate from historical activation. Requires separate approval even if history is already live.

### 11.1 Eligible scope

- NSE approved index F&O underlyings: NIFTY 50, BANK NIFTY, FINNIFTY, MIDCPNIFTY, NIFTY NEXT 50 and NIFTY India FPI 150, subject to active provider mapping and actual contract availability.
- NSE equities that are approved/active stock-option underlyings and have an active provider mapping.
- BSE SENSEX where the provider supplies supported contracts.
- Exclude BSE BANKEX, SENSEX50 derivatives, other BSE stock derivatives, MCX option chain and any canonical instrument outside `isDerivativeUnderlyingInProductScope`.

### 11.2 Provider checks

**Upstox**
- Cross-check the underlying/expiry with `GET /v2/option/contract` before `GET /v2/option/chain`.
- Confirm the returned expiry and `underlying_key` match the requested canonical underlying.
- Validate call/put instrument keys, strike, LTP, OI, volume, bid/ask, IV and Greeks; retain documented provider extensions.
- `observationTimestamp` remains null unless the provider actually supplies one.

**FYERS**
- The adapter uses two physical Data API calls per capture: expiry discovery with empty `timestamp`, then exact expiry epoch from `expiryData[]`.
- Validate the exact expiry timestamp and returned `optionsChain` rows against the request in live evidence.
- Record strikecount semantics (maximum 50 strikes around ATM) and request budget (at least two calls per capture plus retry attempts).
- Preserve OI/volume/LTP/bid/ask/Greeks and provider extension fields as supplied. Do not calculate OI changes or use adjacent strikes to fill missing values.

### 11.3 Bounded smoke and acceptance

- One provider, one approved underlying, one verified expiry, one on-demand capture.
- Validate mapping, exchange, expiry, strike identity, CE/PE pairs and data-field semantics before storage.
- Confirm `strikeRangeJson` was honoured or rejected before any HTTP call; no silent default range.
- Confirm stored snapshot uses actual provider/provenance, local `capturedAt`, provider `observationTimestamp` or null.
- Repeat a capture and verify immutability: prior snapshot remains unchanged.
- Verify malformed response, invalid/unavailable expiry, 403/429/503 and null/missing fields through mocks.
- Keep scheduled capture disabled/unclaimed; no recurring or multi-expiry sweep.
- Ensure write guard, API local-owner boundary, stream runtimes and catalog refresh remain unchanged.

## 12. WP 4B-5 — coverage and operations close-out

Report actual measured coverage rather than assuming product-universe completeness.

### 12.1 Historical matrix

By provider and capability:
- active vs expired contract support;
- plan permission and tested entitlement;
- supported resolution set and date-range limits;
- first/last returned candle timestamps;
- requested vs returned windows;
- request/chunk count and applicable daily budget;
- `AVAILABLE`, `NO_DATA`, `ENTITLEMENT_DENIED`, `DATE_LIMIT`, `THROTTLED`, `AUTH_REQUIRED` or `UNVERIFIED` outcome;
- observed gaps/conflicts and provenance;
- known calendar/holiday/session uncertainty.

### 12.2 Option-chain matrix

By provider and approved underlying:
- eligible underlying mapping;
- tested expiry and time;
- contract-discovery result / expiry source;
- strike count and range actually returned;
- CE/PE completeness;
- field availability for OI, volume, LTP, bid/ask, IV and each Greek;
- null/missing field rates;
- physical API calls/cooldown observations;
- unavailable/unsupported underlying and expiry reasons.

A single successful expiry or underlying is evidence only for that tested case. Do not generalize to all F&O.

### 12.3 Operational controls

- Keep separate status for streaming, historical REST active, historical REST expired, and option-chain REST.
- Keep FYERS daily re-login as an operational requirement for FYERS until the credential/auth lifecycle changes and is separately approved.
- Monitor per-provider latency, error code, quota/cooldown state, result counts and freshness without logging secrets.
- No deliberate limit breach. Stop further requests after throttle or account-block indication until trustworthy reset and owner authorization.
- No automatic retry loop that consumes daily expired-F&O calls or FYERS chain discovery/selection quota.
- Do not imply a production scheduler exists until 4B-0 found and verified its call path, lifecycle, cadence, cancellation and write-guard behavior.

## 13. Rollback

- Disable only the affected provider/capability through the registration allowlist; do not disable the other provider or streaming runtime.
- Restore the prior locked/allowlist state and restart only under an approved maintenance window.
- Verify the affected route reports unavailable while cached historical data/snapshots remain readable.
- Do not delete valid candles/snapshots fetched during the smoke test; they remain provider-attributed records and are subject to existing user-controlled retention.
- No schema rollback, catalog mapping rollback or streaming reconfiguration is part of provider activation rollback.
- If identity, expiry attribution, response shape, quota or field semantics are uncertain, immediately disable that capability and retain sanitized evidence.

## 14. STOP conditions

Stop the affected capability if:
1. Account entitlement or plan state is unknown.
2. Provider dashboard state and API behavior disagree.
3. Expired native identifier cannot be resolved through an approved provider-specific path.
4. Mapping is missing, inactive, ambiguous, cross-exchange or belongs to another canonical instrument.
5. API response shape/field semantics differ from the current official docs or adapter contract.
6. FYERS expired monthly `1M` is requested.
7. FYERS Standard expired intraday would exceed or cannot reliably track its 10-call/day budget.
8. A provider/capability cannot be independently enabled without constructing all four wrappers.
9. Provider order determines selection or fallback is not attributable.
10. Non-null selected strike range is ignored, truncated without reporting, or not provider-supported.
11. An incomplete candle could be labelled as complete.
12. A request would intentionally exceed per-second/per-minute/daily limit or test an unauthorized endpoint.
13. FYERS token is expired, known expired, or token expiry cannot be established for the proposed session.
14. API restart could trigger an unwanted catalog refresh or disrupt active streaming without an approved window.
15. Catalog write ownership is active/unknown or existing write guard is bypassed.
16. Scope would require schema migration, catalog identity rewrite, mapping-transition use, retention deletion, or streaming change not separately planned and approved.

## 15. Approval checkpoints

| Gate | Exact approval needed |
|---|---|
| A — Plan review | Approve WP 4B-0 read-only preflight only |
| B — Offline correction | Approve WP 4B-1 implementation/tests only; no live credentials/network |
| C — Entitlement probes | Explicitly authorize named provider + capability + bounded live probe |
| D — Historical on-demand | Approve named provider/capability after B/C evidence; production persistence smoke separately authorized |
| E — Option-chain on-demand | Separate approval after B/C evidence; one bounded snapshot write separately authorized |
| F — Scheduled/backfill | Separate plan and approval after scheduler audit and coverage close-out |

No approval is inherited from Stage G streaming, catalogue refresh, provider authentication, or a previous capability.

## 16. Required implementation-assignment format

Any agent task created from this plan must follow `docs/PROJECT_MANAGER_PROTOCOL.md` §4 and include:

- objective and verified current state with exact commit/source evidence;
- exact scope and architecture;
- files allowed to change and protected paths;
- non-goals and approval boundaries;
- Option and Metadata Impact Assessment (§8.5 above);
- measurable acceptance criteria and required offline tests;
- CI/typecheck/build requirements;
- rollback and STOP conditions;
- expected report with diff, test results, commit, branch/HEAD, `git status`, and complete/incomplete/UNVERIFIED items.

Keep work packages in separate reviewable commits. Do not combine provider activation, scheduled execution and backfill.

## 17. Official references checked 2026-12-13

### Upstox
- V3 Historical Candle Data: https://upstox.com/developer/api-documentation/v3/get-historical-candle-data/
- Expired Historical Candle Data: https://upstox.com/developer/api-documentation/get-expired-historical-candle-data/
- Put/Call Option Chain: https://upstox.com/developer/api-documentation/get-pc-option-chain/
- Option Contracts: https://upstox.com/developer/api-documentation/get-option-contracts/
- Rate Limits: https://upstox.com/developer/api-documentation/rate-limiting/

### FYERS
- Historical Data: https://fyers.in/api-docs/v3/api/market-data/historical-data
- Expired F&O Data: https://fyers.in/api-docs/v3/api/market-data/expired-fo-data/get-expired-fo-data
- Option Chain: https://fyers.in/api-docs/v3/api/market-data/option-chain
- Option Chain AI Skills (expiry timestamp semantics): https://fyers.in/api-docs/ai/skills/option-chain/
- API Standards: https://fyers.in/api-docs/v3/api/api-standards/
- Rate-limit change effective 16 October 2026: https://fyers.in/notice-board/changes-to-fyers-api-rate-limits-and-usage
- Standard/Prime limits: https://support.fyers.in/portal/en/kb/articles/what-are-the-fyers-api-rate-limits-for-standard-and-prime-plans

Official documentation describes published API behavior and plan limits. It does not establish the actual account's subscription, permissions, token validity, remaining quota, exchange-specific coverage or current data availability. Those must be verified at execution time without exceeding limits.

---

## Final recommendation

**Approve WP 4B-0 only.** Do not unlock `createRestProviderRegistration({ mode: "live" })` as a single production switch. First solve independent provider/capability registration, selection-policy order dependence, expired mapping resolution, the FYERS expired-history interval/quota mismatch, and the ignored strike-range input.

After those corrections pass offline tests, verify each provider/capability separately. Activate historical on-demand first and option-chain on-demand in a separate gate. Keep scheduled sync/capture, bulk backfill and FYERS Standard expired intraday disabled until their specific prerequisites are proven and separately approved.

---

## Outcome addendum (2026-12-13) — plan executed; recommendation above is historical

The staged approach above was followed: WP 4B-0 preflight (`23dfef6` + corrections), WP 4B-1 offline corrections (allowlist registration, deterministic fallback selection, FYERS 1M reject, completed-candle clamp, strike-range rejection, expired budget guard + resolution seam), WP 4B-2 entitlement probes, WP 4B-3 historical activation (`590f5af`), WP 4B-4 option-chain activation (`509cf6f`), WP 4B-5 coverage close-out (`9c6831b` + corrections; reconciled in `5341dd2` with evidence preserved in `docs/evidence/`). **M5 Phase 4B is complete for the tested scope** — see [`M5_PHASE_4B_COVERAGE_CLOSEOUT_2026-12-13.md`](M5_PHASE_4B_COVERAGE_CLOSEOUT_2026-12-13.md) §5 for the deep-audit reconciliation.

Deep-audit remediation (2026-12-13, each phase independently audited READY): Upstox window filtering (`71d495d`); §5.3 automatic selection explicitly marked unavailable — deterministic ProviderId order is an interim fallback only (`23daedd`); retention probe targeting + FYERS quota fail-closed/Prime cap/default-off gate (`1ec20de`); evidence preservation + matrix reconciliation (`5341dd2`); docs/comments sweep (this addendum's commit). Retained gates: no retention `--apply` (dry-run review pending), no FYERS expired-intraday enablement (reset boundary unverified), no scheduled sync/capture or bulk backfill (no production scheduler), no broader provider activation beyond tested scope.

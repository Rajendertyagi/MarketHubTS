# WP 4B-0 Read-Only Preflight Report — M5 Phase 4B (2026-12-13)

> **Status:** COMPLETE (read-only). No source edits, API starts, credential
> reads by script, provider requests, or DB writes were performed.
> **Baseline:** `develop` @ `ad0ae18` (execution plan adopted at `27ba133`,
> corrections `d6ca435`); live DB inspected readonly only.
> **Authority:** `docs/M5_PHASE_4B_EXECUTION_PLAN.md` §7 (WP 4B-0).

## 1. Repository and composition (§7.1)

| Item | Classification | Evidence |
|---|---|---|
| HEAD/tree at preflight | source-proven | `ad0ae18` lineage; tree clean except known untracked (`MAPPING_HISTORY_*V7–V10`, tmp files) |
| Factory constructs all 4 wrappers in live mode, no allowlist | **source-proven BLOCKER for activation sequencing** | `m5-composition.ts:69-93` — live returns Upstox/FYERS × historical/option-chain unconditionally, one shared FYERS cooldown (`:77`) |
| Wrappers read credentials at request time, no construction calls | source-proven | `upstox-historical-provider.ts:54-91`, `fyers-historical-provider.ts:92-147`, option-chain wrappers same pattern; fail-closed value-free errors |
| Shared service construction (one instance each) | source-proven | `index.ts:488-496` single `createM5Services` shared by REST + MCP; `app.ts` fallback only when not injected |
| Startup side effects | source-proven | Both streaming drivers live + coordinator + M5 reads live (Stage G standing); REST registration locked (`index.ts:486`); catalog freshness gate may SKIP or run refresh on start — never start API during verification windows without freshness check |
| Scheduler for `runSync()`/`captureScheduled()` | **NOT ESTABLISHED** | Zero non-test call sites in `apps/` or `packages/` (grep); definitions only in market-core services. Scheduled sync/capture stays out of Phase 4B v1 |
| Docs reconciliation | source-proven | Stage-G plan banner current (FYERS live in composition); PROJECT_STATUS §14 current; preliminary 4B plan marked SUPERSEDED |

## 2. Mapping and identity (§7.2)

| Item | Classification | Evidence |
|---|---|---|
| Active-contract native-ID resolution (historical) | source-proven + DB-verified | `historical/service.ts:143` ACTIVE mapping find; readonly DB: MARUTI EQUITY ACTIVE mappings both providers (`NSE_EQ\|INE585B01010`, `NSE:MARUTI-EQ`); NIFTY/BANKNIFTY/FINNIFTY/MIDCPNIFTY/NIFTYNXT50/NIFTYFPI/SENSEX index canonicals present with ACTIVE mappings |
| Expired-contract resolution after mapping closure | **source-proven GAP (blocker)** | Service requires ACTIVE mapping (`service.ts:143-149` → `REQUEST_ERROR` otherwise); live example: NIFTY 2026-12-08 options' mappings are REMOVED/closed (valid_to 2026-12-10/11) — no expired-identifier path exists in the service. Expired capability stays disabled until a reviewed resolution seam (WP 4B-1) |
| Product-scope boundaries | source-proven | `product-scope.ts` (NSE approved underlyings + NSE stock derivatives; BSE SENSEX only; BANKEX/SENSEX50/BSE stock derivatives rejected); F2 cleanup state consistent (2,390 BSE stock-option instruments present but **0 with ACTIVE mappings** — not currently mapped) |
| Option-chain underlying mapping validation | source-proven | `snapshots/service.ts` ACTIVE-mapping + scope validation fail-closed (`:193-272` per prior audits); SENSEX UPSTOX BSE_FO mappings ACTIVE in DB (readonly spot-check) |
| Baseline data state | DB-verified | `historical_candles` = 0 rows, `option_chain_snapshots` = 0 rows (clean baseline for activation verification) |

## 3. Tests inventory (§7.3)

Existing coverage (test-proven): provider wrappers (request-time credentials,
rotation, parsing, no-fabrication, cooldown), broker adapters (interval
mapping, parsing, edge cases), market services (fallback, attribution, config
immutability, scope), routes/WebUI/MCP surfaces.

**Missing cases carried to WP 4B-1** (all currently UNVERIFIED):
registration allowlist matrix; selection invariance under reversed
registration order; FYERS active `180m` comment/code coherence; FYERS expired
`1M` pre-network rejection; FYERS Standard expired-intraday physical-request
budget guard; expired-contract resolution with inactive ordinary mapping;
`strikeRangeJson` honored-or-rejected before network; FYERS completed-candle
`range_to` boundary; FYERS option-chain two-call expiry attribution;
scheduler absence assertion (no production call path).

## 4. Classification summary

- **Source-proven:** composition/factory behavior, request-time credentials,
  shared cooldown, startup side effects, active mapping resolution, product
  scope, scheduler absence, expired-resolution gap.
- **Test-proven:** wrapper/adapter/service behaviors listed in §3 (existing suites).
- **Account-verified:** nothing in WP 4B-0 (by design — no live calls).
  Streaming entitlements were verified under Stage G (separate gate);
  REST historical/option-chain entitlements remain **UNVERIFIED** until WP 4B-2.
- **Blockers carried to WP 4B-1:** per-provider/capability allowlist design;
  selection-policy design (order-independence); strike-range semantics;
  FYERS expired `1M` rejection; Upstox expired-interval rejection for every
  interval outside `1m,3m,5m,15m,30m,1D` (plan §8.3); completed-candle
  boundary; expired-intraday quota guard design; expired-identifier
  resolution seam design.

## 5. Acceptance

WP 4B-0 acceptance met: every §7 item classified above; no inferred
credentials/entitlements; no live requests or writes performed. WP 4B-1
(offline corrections) requires separate implementation approval.

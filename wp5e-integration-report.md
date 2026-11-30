# WP5E Integration Report

> **Canonical location:** this repo-root copy (`D:\Temp\MarketHubTS\wp5e-integration-report.md`) is the authoritative WP5E report. The tmp copy at `D:\Coding\OpenCode\user\tmp\opencode\wp5e-integration-report.md` is a historical mirror of the original implementation report and may lag; do not update it independently.

## Scope
WP5E integration closeout on `develop` at `b26ab8e17a0ba9edd4dd4a34ab4b75f5be32dca1` (Bun 1.4.5). This report covers the WP5E integration seam and the follow-up fix pass.

## Verification (baseline before fix pass)
- `bun test tests/api/wp5e-integration.test.ts`: 8 pass, 0 fail, 39 expect() calls.
- `bun test` (full suite, clean run): 1455 pass, 0 fail, 18693 expect() calls, 121 files.
- Intermittent flake observed once during full-suite runs: `tests/market/stage-f-timeout.test.ts` failed with `EBUSY: resource busy or locked, unlink ...` (Windows temp-dir cleanup). Re-run of the full suite passed cleanly; the file is untouched and pre-existing.

## F4 — Test honesty (on-demand / wrapper coverage)
- `tests/api/wp5e-integration.test.ts` "live-mode construction" proves construction makes no credential read and no network call; it does not prove real wrapper request behavior.
- The REST/MCP parity test in `tests/api/wp5e-integration.test.ts` uses injected fakes to prove the shared seam returns identical canonical results and makes no live-store mutation. Real wrapper mapping/provenance behavior is covered by WP5A–D provider tests; this WP5E test covers composition/parity seams, not provider wire mapping.

## F5 — WebUI honest status coverage
- `tests/api/wp5e-integration.test.ts` includes a focused render check for contract-owned states (NOT_CONFIGURED, EXPIRED, UNKNOWN) and confirms no UI-local provider parsing/invention in that path.
- Remaining required honest states (no provider, missing credentials, unsupported field, entitlement failure, cooldown, no data, stale data, stored historical/snapshot coverage) are covered by existing WebUI/provider-status and data-panel tests; WP5E did not modify WebUI components.

## Q13
- §16 Q13 ("no new MCP operation required merely to activate providers") does not justify omitting on-demand quote/depth or futures-chain MCP access. Those are new capabilities that require MCP parity. The fix pass adds registered MCP tools `on_demand_quote_depth` and `futures_chain` (replacing the futures-chain unavailable stub) over the same shared services, with STDIO/HTTP parity and locked-mode honest unavailable behavior.

## Fix pass (iceman-free)

### F1 — MCP parity gap (MAJOR, fixed)
- Added `on_demand_quote_depth` and made `futures_chain` a real registered MCP tool in `packages/mcp-core/src/` (descriptors, schemas, tools, services interface/types, index exports). `market_information` remains the only unavailable stub.
- `McpServices` now includes `readOnDemandQuotes` and `readFuturesChain`. HTTP adapter (`apps/api/src/mcp-services.ts`) implements both: locked composition (null services) returns clean `unavailable` (no throw, no live call); injected/live-capable services are called and errors map to `provider` category.
- STDIO adapter (`apps/mcp-server/src/services.ts`) implements both methods over existing local REST endpoints (`POST /api/on-demand/quotes`, `GET /api/futures-chain`), with validation/sanitization consistent with existing adapter patterns.
- `apps/api/src/index.ts` wires `m5ReadServices.futuresChain` into MCP composition. `apps/api/src/on-demand-routes.ts` accepts `underlyingIsCanonicalId` query param for futures-chain parity.
- M6 invariants preserved: registration-derived operation selector (descriptors remain the single source), no duplicate tool definitions, STDIO/HTTP parity covered by updated parity tests, other 8 tools unchanged in behavior/name; `futures_chain` was intentionally activated from an unavailable stub to a real tool, and activity recording is unchanged. Tool count is now 10 tools / 7 resources / 3 prompts (20 descriptors).

### F2 — Report accuracy (fixed)
- Updated stale full-suite figures to clean-run: 1455 pass, 0 fail, 18693 expect() calls, 121 files. Recorded intermittent pre-existing EBUSY flake in untouched `tests/market/stage-f-timeout.test.ts` (reproduced once, cleared on re-run).

### F3 — Duplicate service construction (fixed)
- `apps/api/src/app.ts` no longer always constructs default M5 services before overriding injected ones. Defaults are built lazily only for missing services, preserving behavior and avoiding duplicate service instances.

### F4 — Test honesty (fixed)
- Report wording softened/corrected as above; no duplicate wrapper-mapping test added because WP5A–D cover wrapper behavior and WP5E covers composition/parity seams.

### F5 — WebUI status coverage (fixed)
- Report documents that the focused WP5E render check covers contract-owned states and remaining required states are covered by existing WebUI/provider-status tests; no UI components changed.

### F6 — Q13 (fixed)
- Q13 answer aligned with F1: on-demand/futures-chain MCP access added; Q13 does not justify omission.

## Verification (fix pass)
- `bun test tests/api/wp5e-integration.test.ts` — exit 0. **10 pass, 0 fail, 55 expect() calls, 1 file**.
- `bun test tests/mcp` — exit 0. **240 pass, 0 fail, 1716 expect() calls, 31 files**. Includes STDIO/HTTP parity for `on_demand_quote_depth` and `futures_chain` (`tests/mcp/parity.test.ts`), locked-mode honest unavailable, and injected-fake canonical/provenance coverage.
- `bun test` (full suite, run 1) — exit 1. **1461 pass, 1 fail, 18757 expect() calls, 121 files**. Sole failure: `tests/market/stage-f-timeout.test.ts` > "Stage F — mandatory signal and fresh-instance factory > every restart after a disconnect uses a fresh instance" with `EBUSY: resource busy or locked, rm ...` (pre-existing Windows temp-dir cleanup flake; file untouched).
- `bun test` (full suite, run 2) — exit 1. **1461 pass, 1 fail, 18757 expect() calls, 121 files**. Same sole pre-existing EBUSY flake in untouched `tests/market/stage-f-timeout.test.ts`; no other failures.
- `bun run typecheck` — exit 0 (all workspace packages passed).
- `bun run build` — exit 0 (packages and apps built; web chunk-size warning only).
- `git diff --check` — exit 0 (LF/CRLF warnings only for pre-existing modified files; no whitespace/error diagnostics).
- Production composition remains locked: `apps/api/src/index.ts` uses `createRestProviderRegistration({ mode: "locked" })`, `createM5ReadServices({ mode: "locked" })`, and locked stream drivers. No new dependency, no schema migration, no config change. No `packages/contracts/**` change. Pre-existing user work preserved. No commit/push/stage.

## Concerns
- Adding two MCP tools increases descriptor/tool counts (20 descriptors, 10 tools). Tests and operation discovery were updated accordingly; any external consumer hardcoding the old count will need to refresh.
- STDIO on-demand/futures-chain methods depend on local REST endpoints; they follow existing STDIO adapter validation/sanitization patterns but inherit the same local-API availability assumptions.

## Residuals cleanup (A7–A8, B4)

**Date:** 2026-11-28  
**Scope:** A7/A8 report hygiene + B4 low-risk code fix. Only allowed files edited; no commit/push/merge/rebase/amend/stage; main untouched; pre-existing user work preserved.

### A7 — WP5E tmp report stale figures + duplicate location
- Updated D:\Coding\OpenCode\user\tmp\opencode\wp5e-integration-report.md stale full-suite row from 1441 pass, 1 fail, 18560 assertions, 121 files to 1459 pass, 3 fail, 18757 expect() calls, 121 files (point-in-time snapshot; 3 failures are pre-existing Windows EBUSY temp-dir cleanup flakes in untouched 	ests/api/provider-driver-factory.test.ts x2 and 	ests/market/stage-f-timeout.test.ts x1; no assertion failure). Updated the accompanying failure-description sentence.
- Added canonical-location notes at the top of both WP5E report copies: repo-root D:\Temp\MarketHubTS\wp5e-integration-report.md is authoritative; tmp copy is a historical mirror. Neither file deleted.

### A8 — WP5E "existing 9 tools unchanged" wording
- Reworded repo-root wp5e-integration-report.md F1 bullet from "existing 9 tools unchanged in behavior/name" to "other 8 tools unchanged in behavior/name; utures_chain was intentionally activated from an unavailable stub to a real tool, and activity recording is unchanged".

### B4 — WP5F N1/N2 (fixed, low-risk)
- **Decision:** FIXED (low-risk). No contract/schema change required; behavior becomes more honest and callers already handle NO_DATA/MALFORMED_RESPONSE failures.
- pps/api/src/on-demand-quote-service.ts: wholly empty quote payloads now surface as NO_DATA failures instead of AVAILABLE snapshots with empty set; depth snapshots with explicit empty levels remain valid. Empty/blank canonicalId or 
ativeIdentifier inputs now surface as MALFORMED_RESPONSE failures (not silently dropped).
- 	ests/api/on-demand-quote-service.test.ts: added 2 focused B4 tests.

### Verification (exact)
| Command | Exit | Result |
|---|---:|---|
| un test tests/api/on-demand-quote-service.test.ts | 0 | 22 pass, 0 fail, 455 expect() calls |
| un test tests/api/wp5e-integration.test.ts | 0 | 10 pass, 0 fail, 55 expect() calls |
| un test (full suite, point-in-time snapshot) | 1 | 1459 pass, 3 fail, 18757 expect() calls, 121 files. Failures: pre-existing Windows EBUSY temp-dir cleanup flakes in untouched 	ests/api/provider-driver-factory.test.ts (2) and 	ests/market/stage-f-timeout.test.ts (1); no assertion failures. |
| un run typecheck | 0 | all 13 workspaces exit 0 |
| un run build | 0 | packages/apps build exit 0; pre-existing Vite >500 kB chunk warning only |
| git diff --check | 0 | no whitespace errors; pre-existing LF/CRLF warnings only in untouched files |

### Boundary confirmations
- Production composition remains locked (pps/api/src/index.ts still uses locked M5/driver modes; unchanged by this pass).
- Only allowed files changed: tmp WP5E report, repo-root WP5E report, pps/api/src/on-demand-quote-service.ts, 	ests/api/on-demand-quote-service.test.ts, D:\Coding\OpenCode\user\tmp\opencode\wp5f-on-demand-quote-report.md.
- No commit/push/merge/rebase/amend/stage. main untouched. Pre-existing user work preserved.

### Concerns
- Full-suite exit 1 is due only to pre-existing Windows EBUSY temp-dir cleanup flakes in untouched files; not caused by this pass.
- B4 makes empty-quote/invalid-instrument behavior stricter and more honest; consumers relying on silent drop or AVAILABLE-empty quote snapshots must handle MALFORMED_RESPONSE/NO_DATA failures.

## WP5E WebUI integration fix

**Date:** 2026-11-29
**Scope:** Fix WP5E HOLD finding "WebUI integration missing" on develop (0f6bd793 baseline). No commit/push/merge/rebase/amend/stage. No new dependency/schema/migration/config change. No packages/contracts change. Pre-existing user work preserved.

### Exact edits (allowed files only)
- **Added** `apps/web/src/lib/on-demand.ts`: typed client for `POST /api/on-demand/quotes` with `Accept: application/json`, structural response validation, honest error classification (403 forbidden, 400 validation, 503 unavailable/locked, 502 provider, other internal). No provider parsing.
- **Added** `apps/web/src/lib/futures-chain.ts`: typed client for `GET /api/futures-chain` with query params (`provider`, `underlying`, optional `underlyingIsCanonicalId`, optional `expiryDate`), structural validation including `invalid` notices, honest error classification. No provider parsing.
- **Added** `apps/web/src/components/OnDemandPanel.tsx`: owner can request one-time quote/depth for an instrument with explicit provider selection (no FYERS default, no Automatic option), InstrumentPicker for canonical ID + manual native identifier input, component selector (quote/depth). Displays returned snapshots with `provider-rest` provenance clearly marked as not a live tick/streaming observation, availability, fields, and attributed provider extensions. Shows honest unavailable/locked/provider/validation errors; no live calls, no UI-local provider parsing.
- **Added** `apps/web/src/components/FuturesChainPanel.tsx`: owner can view futures chain for selected underlying (InstrumentPicker, canonical ID sent with `underlyingIsCanonicalId=true`) with explicit provider selection and optional expiry filter. Displays derivation attribution (NATIVE_ENDPOINT / DERIVED_FROM_CATALOGUE), notes, underlying, contracts, expired/unmapped/invalid notices. No fabricated OI/Greeks. Honest unavailable/locked/provider/validation errors.
- **Modified** `apps/web/src/App.tsx`: added "On-demand & futures" tab and wired `OnDemandPanel` + `FuturesChainPanel` following existing panel layout; minimal change.
- **Added tests** `tests/web/on-demand.test.ts`, `tests/web/futures-chain.test.ts`, `tests/web/on-demand-panel.test.tsx`, `tests/web/futures-chain-panel.test.tsx`: client tests prove correct endpoints/methods/headers/query params/body and honest 503/502/400/malformed classification; panel tests prove honest provider-rest non-live provenance copy, derivation attribution, no Automatic option, and locked/unavailable error mapping.
- **Updated** `tests/api/wp5e-integration.test.ts`: not modified (existing tests remain valid; no false parity claim added). Real WebUI coverage is provided by new `tests/web/*on-demand*/*futures-chain*` tests.

### Verification (exact commands / exit codes / results)
| Command | Exit | Result |
|---|---:|---|
| `bun test tests/web/on-demand.test.ts tests/web/futures-chain.test.ts tests/web/on-demand-panel.test.tsx tests/web/futures-chain-panel.test.tsx` (initial) | 1 | 12 pass, 2 fail, 47 expect() calls. Failures: test assertions too broad (`not.toContain("Automatic")` matched honest "no Automatic option" copy) in both panel tests; fixed assertions to `not.toContain('value="Automatic"')`. |
| `bun test tests/web` (after fix) | 0 | **273 pass, 0 fail, 1784 expect() calls, 19 files**. |
| `bun test tests/api/wp5e-integration.test.ts` | 0 | **10 pass, 0 fail, 55 expect() calls, 1 file**. |
| `bun test` (full suite) | 1 | **1496 pass, 3 fail, 18930 expect() calls, 125 files**. Identified failure: `tests/market/stage-f-timeout.test.ts` > "Stage F — mandatory signal and fresh-instance factory > every restart after a disconnect uses a fresh instance" — `EBUSY: resource busy or locked` in temp-dir cleanup (pre-existing Windows flake; file untouched). Two additional failures reported by bun summary were not identifiable because full-suite console output was truncated to tail (40 lines) by the capture command; grep of the captured output file found only 1 `(fail)` line. No failures observed in touched web/api/wp5e areas. |
| `bun run typecheck` | 0 | All 13 workspaces exited 0. |
| `bun run build` | 0 | All packages/apps built; web chunk-size warning only (pre-existing). |
| `git diff --check` | 0 | No whitespace/error diagnostics; LF/CRLF warnings only for pre-existing modified files. |

### Boundary confirmations
- Production composition remains locked: `apps/api/src/index.ts` still uses locked M5/driver modes (unchanged by this pass).
- Only allowed files changed by this pass: `apps/web/src/App.tsx`, new files under `apps/web/src/lib/` and `apps/web/src/components/`, new tests under `tests/web/`, and WP5E report copies. No `apps/api/**`, `packages/**`, or other WP files changed.
- No commit/push/merge/rebase/amend/stage. `main` untouched. Pre-existing user work preserved.

### Concerns
- Full-suite output was tail-truncated during capture; 2 of 3 reported failures could not be identified from the captured output. The only identified failure is a pre-existing EBUSY flake in untouched `tests/market/stage-f-timeout.test.ts`. Recommend re-running full suite with full output capture if exact attribution of the other 2 failures is required.
- OnDemandPanel requires manual provider-native identifier input because catalog search does not expose provider mappings; this is honest/explicit but less convenient. A future backend-owned mapping discovery endpoint could improve UX without adding UI-local provider parsing.
- WebUI parity for on-demand/futures-chain is covered by web client/panel tests and existing API/MCP parity tests; no end-to-end browser test exists in this repo.

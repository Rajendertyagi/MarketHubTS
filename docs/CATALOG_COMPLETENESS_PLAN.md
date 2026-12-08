# Catalog Completeness Plan

> **Status:** WP1 done (2026-12-08); WP2/WP3 implemented and migration `0009` deployed to the local DB (2026-12-08); WP4 taxonomy join deferred (category stays `UNKNOWN` until a reliable NSE-list join exists). Implementation was owner-authorized; this document alone authorizes nothing further.
> **Last updated:** 2026-12-08
> **Related:** [MARKET_DATA_AND_CATALOG.md](MARKET_DATA_AND_CATALOG.md) §1.1.1/§1.3/§5/§6, [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md), [PROVIDER_INTEGRATION.md](PROVIDER_INTEGRATION.md), [METADATA_AND_CAPABILITY_DISCOVERY.md](METADATA_AND_CAPABILITY_DISCOVERY.md) (AD-025), [REFERENCES.md](REFERENCES.md) §2–§6, [PROJECT_STATUS.md](PROJECT_STATUS.md)

## 0. Boundary and honesty

- MarketHubTS is a local, read-only market-data platform. It is **not** a full exchange mirror and this plan does not claim one.
- Coverage is **provider-available coverage** from public Upstox BOD and FYERS Symbol Master files plus official exchange definitions where actually obtainable. No figure such as "NSE has 440+ indices" is asserted as current fact; it is only recorded as a previously reported number needing verification (MARKET_DATA_AND_CATALOG §1.1.1).
- No live provider connection, provider activation or Stage G work is involved.
- Four-way distinction stays intact (MARKET_DATA_AND_CATALOG §1.5): exchange-discovered instruments ≠ MarketHubTS product scope ≠ user-enabled selections ≠ actual provider capability.

## 1. Purpose

The supported universe requires a **discoverable NSE cash-index catalogue** that is broader than the six approved index F&O underlyings (MARKET_DATA_AND_CATALOG §1.1.1). Today the catalog import keeps only EQ/INDEX rows **referenced by in-scope derivatives**, so unrelated cash indices (e.g. sector indices) never enter the catalog. This plan closes that specifically, without touching the approved derivative scope.

## 2. Verified current behavior (read-only, source-level)

- `packages/market-core/src/sync/upstox-master.ts:185,235-266` accumulates `referencedUnderlyingKeys` from in-scope FO rows; `finish()` filters EQ/INDEX candidates against that set (header comment `:18-22`).
- `UPSTOX_COVERAGE` (`upstox-master.ts:28-36`) already declares `NSE_INDEX`/`BSE_INDEX` with category `INDEX`; `FYERS_COVERAGE` (`fyers-master.ts:41-47`) declares `NSE_CM` with `EQUITY` + `INDEX`.
- Futures are **already imported** (WP5I; `upstox-master.ts:44-66`, `FUT` derived from `underlying_type`). Catalog completeness here is about the **unreferenced cash-index catalogue**, not futures.
- Product scope: six NSE index F&O underlyings + SENSEX/SENSEX F&O; BSE derivatives limited to SENSEX (`MARKET_DATA_AND_CATALOG` §1.1.2, §1.2). Stock and index F&O for the approved underlyings are imported.
- No plan file for this work existed before this document.

## 2A. Verified provider facts (official docs, accessed 2026-12-08)

### Upstox BOD instrument files
- Source: https://upstox.com/developer/api-documentation/instruments/ — JSON BOD files per exchange (`complete.json.gz`, `NSE.json.gz`, `BSE.json.gz`, `MCX.json.gz` under `https://assets.upstox.com/market-quote/instruments/exchange/`), refreshed daily around 6 AM; the next-day BOD excludes delisted stocks and expired contracts. CSV files are **deprecated**; JSON is the supported format.
- `instrument_key` is the unique identifier across Upstox APIs; `exchange_token` may be reused by the exchange for a different instrument after expiry (never canonical identity).
- Segments include `NSE_EQ`, `NSE_INDEX`, `NSE_FO`, `BSE_EQ`, `BSE_INDEX`, `BSE_FO`, `MCX_FO`, `NCD_FO`, `BCD_FO`, `NSE_COM`. EQ/Futures/Options/Index rows are all in the BOD file.
- Fields: `segment`, `name`, `exchange`, `isin`, `instrument_type`, `instrument_key`, `lot_size`, `freeze_quantity`, `exchange_token`, `tick_size`, `trading_symbol`, `short_name`, `security_type`, `cas_eligible`. **No index category/family field exists in the BOD schema.**
- Implication for WP2: the full NSE index catalogue is exactly the `NSE_INDEX` rows in `NSE.json.gz` (or `complete.json.gz`); no separate index-master file is needed from Upstox.

### FYERS Symbol Master (JSON preferred; CSV lacks fields)
- Sources: https://fyers.in/api-docs/v3/api/market-information/symbol-master/symbol-master-json/ and .../symbol-master-file/ (both last updated 14 Oct 2026).
- JSON files per segment at `https://public.fyers.in/sym_details/{SEGMENT}_sym_master.json` (NSE_FO, NSE_CM, BSE_FO, BSE_CM, NSE_CD, NSE_COM, MCX_COM); CSV equivalents exist but **lack** `tradeStatus`, `qtyFreeze`, `upperPrice`, `lowerPrice`, `isCasEligible` and `stream` — JSON is the only complete source and is what the importer already uses.
- JSON is keyed by ticker; fields include `fyToken` (unique), `isin`, `exSymbol`, `symDetails`, `symTicker`, `exchange`/`segment` (ints), `exToken`, `exSeries` (CM only), `optType` (`CE`/`PE`/`XX`), `underSym`, `underFyTok`, `exInstType`, `minLotSize`, `tickSize`, `tradingSession`, `lastUpdate` (`YYYY-MM-DD`), `expiryDate` (timestamp, derivatives only), `strikePrice`, `qtyFreeze` (empty string when not applicable), `tradeStatus` (1 active / 0 inactive), `currencyCode`, `upperPrice`/`lowerPrice`, `faceValue`, `qtyMultiplier`, `previousClose`, `previousOi`, `asmGsmVal`, `exchangeName`, `symbolDesc`, `is_mtf_tradable`, `mtf_margin`, `stream`, `isCasEligible` (true or absent). `originalExpDate` is documented "kindly ignore".
- **No index category/family field exists in the FYERS schema either.** Index rows live in the CM files (`NSE_CM`/`BSE_CM`) and are identified by instrument type, not by a category field. Officially, `exInstType = 10` means `INDEX` in the CM segment (FYERS instrument-type table). The current importer instead detects indices by string matching (`symTicker.includes("-INDEX") || exSymbol.includes("INDEX")`, `fyers-master.ts` pass 1) — WP1 found zero divergence today, but WP2 must switch to the official `exInstType === 10` field with regression tests.
- Implication for WP2/WP4: category organization cannot come from either provider master. It requires an official NSE taxonomy source (WP1 must confirm whether one is machine-readable); otherwise category stays `UNKNOWN` (WP4).

### NSE official index categories
- NSE publishes separate official index lists by category — Broad Market, Sectoral, Thematic and Strategy (e.g. `nseindia.in/static/products-services/indices-broad-market`, `indices-sectoral`, `indices-thematic`). These are candidate **attributed category sources** for WP4 (join by index identity, never name-guessing without ambiguity reporting).
- NSE Indices reportedly manages around 440 indices (as of 31 Oct 2026, per reviewer research). That is the exchange-managed universe, **not** provider catalogue coverage: WP1 measured only 139 Upstox / 130 FYERS index rows (§2B). Never present provider coverage as the full NSE universe.

### Exchange side (not re-verified 2026-12-08)
- NSE pages timed out on automated fetch in this session; the SEBI expiry circular page returned only its header. Exchange facts in §2/§3 therefore still rest on the repo's 2026-11-16/23 records in [REFERENCES.md](REFERENCES.md) §4–§7 and must be re-verified before implementation if they matter to a work package.

## 2B. WP1 inventory results (read-only, 2026-12-08)

Live public files fetched and counted (no credentials, no code changes):

- **Upstox `NSE.json.gz`:** 89,154 rows total; `NSE_INDEX` = **139 rows**, all `instrument_type = INDEX`, 139 unique `instrument_key`, **0** `exchange_token` collisions today. Sample names include source typos (e.g. `NIFTY100 Qualty30` / trading symbol `NIFTY100 QUALTY30`), so display names are not reliable identity inputs.
- **FYERS `NSE_CM_sym_master.json`:** 10,265 rows; `exInstType = 10` = **130 rows**. String-match detection (`-INDEX`/`INDEX`) also yields exactly 130 with **zero divergence** today (0 string-only, 0 type-only) — the official field and the heuristic agree now, but only the official field is robust.
- **Cross-provider overlap:** 127 of 130 FYERS indices match an Upstox index by normalized symbol (`trading_symbol` vs `exSymbol`, uppercase alphanumeric). 3 FYERS-only (`HANGSENG BEES-NAV`, `NIFTY QUALITY 30` vs Upstox typo `NIFTY100 QUALTY30`, `NIFTYMID50` vs Upstox `NIFTY MIDCAP 50`); 12 Upstox-only (newer indices not yet in FYERS file, e.g. `NIFTY CEMENT`, `NIFTY500 HEALTH`).
- **Token agreement is poor:** among the 127 symbol-matched pairs, exchange tokens agree in only **68** and disagree in **59**. Token-based canonical identity (`CODE:<exchange_token|exToken>`, current `identity.ts` index basis precedence) would therefore create duplicate canonical indices across providers. **Identity strategy (WP2):** index identity basis must be the normalized exchange index symbol (`CODE:<normalized symbol>`), with provider tokens demoted to mappings/metadata; cross-provider divergences (typos, `NIFTYMID50` vs `NIFTY MIDCAP 50`) go through explicit aliases, and ambiguous matches are reported, never guessed. Changing the basis for already-imported indices changes their identity keys, so WP2 must include an alias/migration strategy for existing canonical IDs (no silent duplication).
- **Coverage honesty:** 139/130 provider rows vs ~440 NSE-managed indices — provider-available coverage only, never a full-exchange claim.

## 3. Scope

### In scope
1. Import the **NSE cash-index catalogue** as published by the provider master files (Upstox `NSE_INDEX`; FYERS `NSE_CM` index rows), not only those referenced by derivatives.
2. Keep the catalogue separate from derivative eligibility/product scope and from user-enabled selections.
3. Bounded, paginated read/discovery surface so the WebUI can list indices without a duplicated frontend list (AD-025).
4. Honest import diagnostics (counts, skipped reasons) and tests.

### Out of scope (explicit)
- Full exchange catalogue claims or hardcoded complete index lists.
- BSE beyond SENSEX (BSE cash-index catalogue is not a product requirement; `BSE_INDEX` stays bounded to SENSEX/product scope).
- Per-index streaming or historical synchronization configuration (requires the operational config UI; separate phase).
- Provider activation, Stage G, live data, new migrations unless WP2 proves one is required.

## 4. Work packages

### WP1 — Source and coverage inventory (read-only; done 2026-12-08, results in §2B)
- Fetch/parse the exact files verified in §2A — Upstox `NSE.json.gz` (and `complete.json.gz` for cross-check) and FYERS `NSE_CM_sym_master.json` — and count NSE index rows, duplicates by `instrument_key`/`fyToken`, identity collisions, and how many are already imported as referenced underlyings.
- Confirm whether an official NSE machine-readable index master/taxonomy exists; if not, record "provider-available only, category UNKNOWN" as the honest limit (neither provider master carries a category field — §2A).
- Record exact figures in this plan before WP2. No code changes.

### WP2 — Import the full NSE index catalogue
- In `upstox-master.ts` / `fyers-master.ts`, stop applying the referenced-only filter to **INDEX** rows for NSE; every valid provider-published NSE index row becomes a catalog candidate. EQ rows stay referenced-only (no all-equity broad import).
- FYERS index detection must use the official field **`exInstType === 10`** (CM segment), replacing string matching, with regression tests (including the zero-divergence fixture from WP1).
- Index identity must not use provider/exchange tokens as the canonical basis (WP1: tokens disagree across providers in 59/127 matched pairs and may be reused after expiry). Use the normalized exchange index symbol as the `CODE:` basis, demote tokens to mappings/metadata, handle cross-provider divergences (typos, `NIFTYMID50` vs `NIFTY MIDCAP 50`) via explicit aliases, report ambiguous matches instead of guessing, and include an alias/migration strategy for indices already imported under token-based identity keys.
- Preserve identity rules (`MARKET_DATA_AND_CATALOG` §3.2 index identity), dedupe across providers via mappings, and keep product-scope/eligibility metadata separate.
- Keep BSE_INDEX bounded to the existing product scope (SENSEX).
- Add explicit report counters (e.g. `indicesImported`, `indicesSkippedByReason`) and bounded row caps consistent with existing importer limits.
- Re-check reconciliation: an unreferenced but valid index must not be retired by a later snapshot, and a removed index must follow the existing mapping-history rules (Workstream A) rather than silent deletion.

### WP3 — Bounded read/discovery API
- Reuse the existing bounded `GET /api/catalog/search` with an index-category filter (and pagination) rather than creating a second endpoint, unless WP1/WP3 proves search cannot express the needed query.
- Expose it to the WebUI through the existing discovery pattern (AD-025); no frontend-maintained index list.
- Optional MCP adapter only if a product use case requires it.

### WP4 — Category organization (conditional; deferred — taxonomy join not implemented, category remains `UNKNOWN`)
- Verified 2026-12-08 (§2A): **neither provider master carries an index category/family field.** Category can therefore only come from an official NSE taxonomy source.
- NSE publishes separate official Broad Market, Sectoral, Thematic and Strategy index lists (§2A). WP4 investigates joining provider index rows to those lists as the attributed category source, with ambiguity reported (never guessed); persist values as attributed metadata (`source_meta_json` preferred; a migration only if a first-class column is proven necessary) and expose them via the WP3 search filter.
- If the join cannot be made reliably, report `UNKNOWN` category and **never infer categories from index names**.

### WP5 — Acceptance tests and audit
- Import tests: all provider-published NSE index rows imported; referenced-underlying regression; BSE scope unchanged; duplicate/identity handling; report counters; bounded payload.
- API tests: pagination, filters, empty/unavailable states.
- Query-count/performance checks for the refresh path.
- `bun run typecheck`, `bun run typecheck:tests`, targeted and full suite, `bun run build`.
- Independent diff audit (market-data scope, no fabricated categories, no full-exchange claim, no provider activation).

## 5. Acceptance gates

- NSE index rows published by the provider master are imported without any hardcoded list; no full-exchange claim.
- Approved six index F&O underlyings and SENSEX scope unchanged; no unintended reconciliation retirement.
- Category is attributed or `UNKNOWN`; never name-derived.
- Read surface is bounded/paginated and consumed by discovery, not duplicated in the frontend.
- `typecheck`, tests and build pass with exact commands and results recorded.

## 6. Unresolved questions (resolve before implementation approval)

1. **Product set:** which indices are enabled by default (all imported? a core set?) and the exact category taxonomy require owner confirmation.
2. **Official source:** does NSE publish a machine-readable index master, or is provider master coverage the only honest source?
3. **Configuration ownership:** whether per-index streaming/sync settings belong in this plan or the later operational-config phase.
4. **Row bound:** the maximum acceptable index count in the catalog/refresh path.

## 7. Final boundary

This is a plan only. Implementation requires explicit approval, bounded work packages, and independent audits. No provider activation, no Stage G, no migration, no code change is authorized by this document.

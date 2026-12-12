# Findings study — F1 (index identity/taxonomy) & F2 (FYERS BSE stock options)
Date: 2026-12-12. Read-only study. No code changed, no live DB writes, no refresh.
Evidence: pinned masters in tmp (`fyers_BSE_FO.json` Dec 11, `upstox_complete.json.gz`),
live DB read-only queries, importer code, official docs (FYERS, Upstox, NSE, BSE).

## Correction to the audit's F1 framing
MIDCPNIFTY is **not** a fragment of NIFTY MIDCAP 50. Per NSE official pages and
`product-scope.ts:7`, MIDCPNIFTY = **NIFTY MIDCAP SELECT** (derivatives underlying,
1,655 contracts). F1 splits into F1a (MIDCAP 50 split identity) + F1b (seed alias gaps
for 3 of the 6 approved F&O underlyings).

---

## F1a — NIFTY MIDCAP 50 has two canonicals (identity split, no derivatives)

### Evidence
- `CODE:NIFTYMIDCAP50` "NIFTY MIDCAP 50" — UPSTOX-only (trading_symbol `NIFTY MIDCAP 50`,
  name `Nifty Midcap 50` in pinned Upstox BOD), taxonomy-linked `idx-nifty-midcap-50`.
- `CODE:NIFTYMID50` "NIFTYMID50" — FYERS-only (native `NSE:NIFTYMIDCAP50-INDEX`),
  taxonomy-linked to the same `idx-nifty-midcap-50`.
- Root cause in code: FYERS INDEX identity basis = `exSymbol` (`fyers-master.ts:357,381`
  → `NIFTYMID50`); Upstox basis = `trading_symbol` (`NIFTY MIDCAP 50` → `NIFTYMIDCAP50`).
  `normIndexCode` (`identity.ts:82`) is plain uppercase-alnum, so the two bases diverge.
- The other 3 FYERS exSymbol≠symTicker-code cases merge correctly because Upstox
  trading_symbol equals the FYERS exSymbol short form:
  BANKNIFTY/NIFTYBANK (2,701 deriv contracts on merged canonical), NIFTY/NIFTY50 (5,231),
  NIFTYFPI/NIFTYFPI150 (1,157). MIDCAP 50 is one of two splits (130 FYERS NSE INDEX rows:
  126 merged + these 4 divergences, 3 merged + 1 split; the second split,
  QUALITY30, is folded into F1a by Addendum 3, A3.2).
- Neither MIDCAP 50 canonical has derivative contracts, aliases, streaming subs, or
  historical sync configs (verified). Merge surface per C1 enumeration: 2 mappings
  (1 FYERS current, 1 UPSTOX current), 5 identifier-history rows, 6 evidence rows,
  0 contracts/aliases/subs/configs/candles.

### Official sources
- NSE index: NIFTY MIDCAP 50 (nseindia.com indices). No F&O on MIDCAP 50; F&O underlying
  is MIDCAP SELECT/MIDCPNIFTY (NSE equity-derivatives-nifty-midcap-select page:
  "The underlying index is NIFTY Midcap Select Index"; NSE circular FAOP67372 table
  "Nifty Mid Select — MIDCPNIFTY").
- FYERS Instrument Types appendix (fyers.in/api-docs/v3/api/appendix/instrument-types):
  exInstType 10 = INDEX (CM). FYERS Symbol Master JSON docs list the public master files.
- Upstox Instruments docs (upstox.com/developer/api-documentation/instruments):
  segment `NSE_INDEX`, `instrument_key` = `NSE_INDEX|<name>`.

### Fix (recommended)
1. Reviewed single-entry variant normalization in shared index identity
   (`identity.ts` `indexIdentityBasis`): `NIFTYMID50 → NIFTYMIDCAP50`, with evidence
   comment. Applied via `computeIdentityKey` for both importers — FYERS rows then resolve
   to the Upstox canonical. Do **not** switch FYERS basis to symTicker code globally:
   that would split BANKNIFTY/NIFTY/NIFTYFPI (flagship underlyings with derivatives).
2. Marker-guarded one-time DB merge (transactional): **close + insert** — close the
   FYERS current mapping `NSE:NIFTYMIDCAP50-INDEX` on
   `cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMID50` with `valid_to = effectiveAt`, insert a
   new current mapping on `cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMIDCAP50` with
   `validFrom = effectiveAt`, and record one `IDENTITY_MERGE`
   `provider_mapping_transitions` row in the same transaction (normative
   procedure: Addendum 2, A2.1/A2.4). Old canonical retained historical with taxonomy link +
   provenance cleared (B3); survivor link unchanged.
3. Regression tests: FYERS `NIFTYMID50` exSymbol row + Upstox `NIFTY MIDCAP 50` row →
   one canonical; BANKNIFTY/NIFTY/NIFTYFPI pairs still merge; merge pass idempotent +
   rollback on forced failure.

## F1b — FINNIFTY, MIDCPNIFTY, NIFTYFPI canonicals unlinked (seed alias gaps)

### Evidence
- Taxonomy entries exist: `idx-nifty-financial-services`, `idx-nifty-midcap-select`,
  `idx-nifty-india-fpi-150`. Seed v1 has **zero** aliases for all three.
- DB evidence rows (Dec 12 runs): FINNIFTY (FYERS symTicker + Upstox trading_symbol),
  MIDCPNIFTY (both), NIFTYFPI150/NIFTYFPI (both) — all UNMATCHED.
- Pinned Upstox BOD NSE_INDEX rows: `FINNIFTY`/`Nifty Fin Service`,
  `MIDCPNIFTY`/`NIFTY MID SELECT`, `NIFTYFPI`/`Nifty FPI 150`.
- Canonicals are single merged identities already (both providers map to each);
  only the taxonomy link is missing. 3 of 6 approved F&O underlyings affected
  (NIFTY, BANKNIFTY, NIFTYNXT50 are linked).

### Official sources
- NSE: FINNIFTY underlying = Nifty Financial Services Index
  (nseindia.com equity-derivatives-finnifty page).
- NSE circular FAOP75239 contract specs: Symbol `NIFTYFPI`, underlying asset
  "Nifty India FPI 150 index". NSE equity-derivatives-nifty-india-fpi page likewise.
- NSE: MIDCPNIFTY underlying = NIFTY Midcap Select (above).
- NSE contract specifications page lists the six index futures underlyings:
  Nifty 50, Nifty Bank, Nifty Financial Services, Nifty Midcap Select,
  Nifty Next 50, Nifty India FPI 150 — matches `product-scope.ts` approved six.

### Fix (recommended)
Seed v2 (version bump; existing checksum gate requires it) adding verified aliases:
- `idx-nifty-financial-services`: FYERS symTicker `FINNIFTY`; UPSTOX trading_symbol
  `FINNIFTY`; UPSTOX name `Nifty Fin Service` (→ NIFTYFINSERVICE)
- `idx-nifty-midcap-select`: FYERS symTicker `MIDCPNIFTY`; UPSTOX trading_symbol
  `MIDCPNIFTY`; UPSTOX name `NIFTY MID SELECT` (→ NIFTYMIDSELECT)
- `idx-nifty-india-fpi-150`: FYERS symTicker `NIFTYFPI150`; UPSTOX trading_symbol
  `NIFTYFPI`; UPSTOX name `Nifty FPI 150` (→ NIFTYFPI150)
Each with verified_at, exact-normalized matching only
(no new fuzzy rules). Effect applies on next authorized refresh (evidence MATCHED →
link set with provenance). No identity change, no DB repair needed.

## F2 — 2,390 FYERS BSE stock-option mappings stale since Nov 27

### Evidence
- All 2,390 canonicals created 2026-11-27 (pre-WP5I scope fix, Nov 29), FYERS-only ever
  (0 UPSTOX mappings), 14 underlyings, expiries 2026-12-31…2027-02-25, 0 expired,
  0 streaming subs. BSE STOCK_FUTURE canonicals: 0.
- Pinned FYERS BSE_FO master (Dec 11, 8,905 rows): exInstType 15 (OPTSTK) = 2,596 rows
  across the same 14 stock underlyings (AXISBANK, CANBK, HDFCBANK, ICICIBANK, INDUSINDBK,
  INFY, ITC, JIOFIN, JSWSTEEL, RELIANCE, SBIN, TATASTEEL, TCS, TITAN). The instruments
  are real and still listed by FYERS today; the DB count (2,390) is lower because the
  Nov 27 master had fewer strikes/expiries.
- Current importer excludes them: product scope (`product-scope.ts:96,110-112` — BSE stock
  derivatives out of scope, only SENSEX on BSE), FYERS pass-1 BSE EQUITY skip
  (`fyers-master.ts:367`), `FYERS_COVERAGE` BSE_FO = INDEX_OPTION/INDEX_FUTURE only
  (`fyers-master.ts:46`), with the deliberate rule (`fyers-master.ts:37-42`) that
  out-of-scope categories are never retired by reconciliation. Hence mappings frozen
  current since Nov 27.
- Upstox BOD BSE_FO underlyings: only FOCIT/SENSEX/BANKEX/SENSEX50 — Upstox lists no
  BSE stock options. (BANKEX/FOCIT/SENSEX50 index options are likewise out of scope;
  their mappings were already closed Dec 10/11 — the same end state F2 cleanup reaches.)

### Official sources
- FYERS Symbol Master JSON docs (fyers.in/api-docs): `BSE_FO_sym_master.json` =
  "BSE - Equity Derivatives" official file. Instrument Types appendix: 15 = OPTSTK,
  14 = OPTIDX, 13 = FUTSTK, 11 = FUTIDX, 10 = INDEX.
- BSE official: Equity Derivatives segment includes stock futures & options
  (bseindia.com position-limits page "Stock Derivatives Stock Futures & Options";
  derivatives chain page). So FYERS data is genuine — exclusion is a MarketHubTS
  product-scope decision (PRODUCT_REQUIREMENTS §4.2), not a data error.
- Upstox Instruments docs: `BSE_FO` segment exists; pinned BOD shows index-only content.

### Fix options
- **A (recommended): one-time marker-guarded cleanup.** Close the 2,390 FYERS mappings
  (valid_to = pass time, status REMOVED) in a transactional, idempotent, rollback-tested
  startup repair (same pattern as tick correction / DA cleanup). Canonicals, contracts,
  BSE equity underlyings retained historical. No importer change. Result: no current
  BSE stock options anywhere — consistent with product scope and with BANKEX/FOCIT
  treatment. Needs owner authorization to apply to live DB.
- B: Reverse product scope and import BSE stock derivatives from FYERS (coverage tuples,
  scope gates, WebUI). Contradicts PRODUCT_REQUIREMENTS §4.2; only on explicit owner
  product decision. Not recommended.
- C: Leave stale. Catalog search keeps showing FYERS-current BSE stock options that no
  refresh corroborates. Not recommended.

## Conditions & safety proofs (required before implementation approval)

### C1 — F1a merge preservation (verified 2026-12-12, read-only)
Full canonical-reference enumeration for `CODE:NIFTYMID50` + `CODE:NIFTYMIDCAP50`:
- Mappings: 2 total, both current — 1 FYERS on NIFTYMID50, 1 UPSTOX on NIFTYMIDCAP50.
- Transitions (old/new): 0 / 0. Aliases: 0. Derivative contracts (as canonical or
  underlying): 0. Canonicals referencing either as underlying: 0.
- Identifier history: 5 CURRENT rows (2 on NIFTYMID50, 3 on NIFTYMIDCAP50).
- Taxonomy evidence: 6 rows (FYERS MATCHED ×2 on NIFTYMID50; UPSTOX MATCHED ×2 +
  UNMATCHED ×2 on NIFTYMIDCAP50).
- Streaming subscriptions: 0. Historical sync configs: 0. Historical candles: 0.
  Candle range notes: 0. Option-chain capture configs: 0.
Implementation must: remap identifier-history and evidence rows to the survivor
(0012-style, dedupe on their unique keys), close the current FYERS mapping on
the old canonical with `valid_to = effectiveAt` and insert a new current
mapping on the survivor with `validFrom = effectiveAt` plus the
`IDENTITY_MERGE` transition row, all in one transaction (normative mutation:
A2.1 close+insert; no in-place mapping update), retain the old canonical
historical — and **STOP
(rollback) on any unique-key collision** (identifier current-authoritative index,
evidence key, mapping current-unique index, transition id). Marker-guarded,
idempotent, restart-safe; forced-failure rollback test required.

### C2 — F1b alias uniqueness (verified 2026-12-12, read-only)
- Zero existing `index_taxonomy_alias` rows carry any of the twelve proposed
  normalized values (FINNIFTY, NIFTYFINSERVICE, MIDCPNIFTY, NIFTYMIDSELECT,
  NIFTYFPI, NIFTYFPI150, NIFTY, BANKNIFTY, NIFTYNXT50, NIFTYQUALITY30,
  NIFTY100QUALTY30, NIFTY200QUALTY30)
  — no collision with any other taxonomy entry under any provider/field.
- Target entries exist exactly once each: `idx-nifty-financial-services`
  (SECTORAL/EQUITY), `idx-nifty-midcap-select` (BROAD_MARKET/EQUITY),
  `idx-nifty-india-fpi-150` (BROAD_MARKET/EQUITY).
- Seed import already enforces the (provider, source_field, exchange, segment,
  normalized_alias) unique tuple and exact `normIndexCode` equality; resolver treats
  multi-candidate matches as AMBIGUOUS → UNKNOWN (fail-closed). No fuzzy matching
  is introduced. Implementation must still assert in tests: each new alias resolves
  to exactly one taxonomy entry and reassigns no previously matched canonical.

### C3 — F2 cleanup selection exactness (verified 2026-12-12, read-only)
Selection predicate `provider='FYERS' AND valid_to IS NULL AND exchange='BSE'
AND instrument_category='STOCK_OPTION'` selects **exactly 2,390** mappings.
Neighbours that must remain untouched, verified counts:
- FYERS BSE STOCK_FUTURE current: 0 (nothing to close; predicate still safe).
- UPSTOX BSE STOCK_OPTION current: 0 (FYERS-only residue).
- FYERS BSE INDEX_OPTION current (SENSEX scope): 3,742 — must be byte-identical
  before/after (assert in tests via counts + spot hashes).
- Distinct underlyings in selection: 14 (matches FYERS OPTSTK master underlyings).
Implementation must: run in one transaction behind a marker, close only predicate
rows (valid_to + REMOVED), retain canonicals/contracts/underlyings, prove second
run selects 0 (idempotent), prove restart after forced failure retries cleanly
(no marker, no partial closes), and assert SENSEX/index-option counts unchanged.

## Suggested order (each step separately authorized; HOLD until then)
1. F1b seed v2 aliases (code/data only; links land on next authorized refresh).
2. F1a identity variant + merge repair (code + marker-guarded DB pass; tests first).
3. F2 cleanup pass (marker-guarded DB pass; tests first).
Independent audit after each, per standing workflow. No live DB application or refresh
without separate approval.

---

## Addendum 2026-12-12 — independent audit blockers (pre-implementation)

Independent audit verdict: **HOLD** — classification accepted, but six implementation
blockers must be addressed in design before coding. Each blocker below was verified
against source at `38a6cf3`. No implementation or live operation is approved yet.
The C3 predicate wording above is superseded by B5.

### B1 (F1b) — Seed v2 deployment path + complete seed
Verified: `SUPPORTED_TAXONOMY_SEED_VERSION = 1` and
`DEFAULT_TAXONOMY_SEED_PATH = "data/index-taxonomy-seed-v1.json"`
(`packages/database/src/taxonomy-seed.ts:24,33`). The parser accepts any positive
integer version (`:183-188`); checksum is SHA-256 over
`JSON.stringify(payload without checksum)` (`:140-143,171-178`).
Complete v2 seed generated and verified (external file, per WP4 design):
`index-taxonomy-seed-v2.json`, checksum
`sha256:17bd1b34fb9437836fa25320e8b50812261a35d00ff375eafcbac03da4825e18`,
161 entries (byte-identical to v1) and 200 aliases (v1's 181 byte-identical, plus
exactly these 19, provider-master URLs as evidence; entries carry NSE-official
source_urls, aliases carry provider-master URLs):

| taxonomyId | provider/field | alias → normalized | sourceUrl |
|---|---|---|---|
| idx-nifty-financial-services | FYERS/symTicker | FINNIFTY → FINNIFTY | https://public.fyers.in/sym_details/NSE_CM_sym_master.json |
| idx-nifty-financial-services | UPSTOX/trading_symbol | FINNIFTY → FINNIFTY | https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz |
| idx-nifty-financial-services | UPSTOX/name | Nifty Fin Service → NIFTYFINSERVICE | (Upstox master URL above) |
| idx-nifty-midcap-select | FYERS/symTicker | MIDCPNIFTY → MIDCPNIFTY | (FYERS master URL above) |
| idx-nifty-midcap-select | UPSTOX/trading_symbol | MIDCPNIFTY → MIDCPNIFTY | (Upstox master URL above) |
| idx-nifty-midcap-select | UPSTOX/name | NIFTY MID SELECT → NIFTYMIDSELECT | (Upstox master URL above) |
| idx-nifty-india-fpi-150 | FYERS/symTicker | NIFTYFPI150 → NIFTYFPI150 | (FYERS master URL above) |
| idx-nifty-india-fpi-150 | UPSTOX/trading_symbol | NIFTYFPI → NIFTYFPI | (Upstox master URL above) |
| idx-nifty-india-fpi-150 | UPSTOX/name | Nifty FPI 150 → NIFTYFPI150 | (Upstox master URL above) |
| idx-nifty-next-50 | FYERS/symTicker | NIFTYNXT50 → NIFTYNXT50 | (FYERS master URL above) |
| idx-nifty-50 | UPSTOX/trading_symbol | NIFTY → NIFTY | (Upstox master URL above) |
| idx-nifty-bank | UPSTOX/trading_symbol | BANKNIFTY → BANKNIFTY | (Upstox master URL above) |
| idx-nifty-next-50 | UPSTOX/trading_symbol | NIFTYNXT50 → NIFTYNXT50 | (Upstox master URL above) |
| idx-nifty100-quality-30 | FYERS/symTicker | NIFTYQUALITY30 → NIFTYQUALITY30 | (FYERS master URL above) |
| idx-nifty100-quality-30 | UPSTOX/trading_symbol | NIFTY100 QUALTY30 → NIFTY100QUALTY30 | (Upstox master URL above) |
| idx-nifty100-quality-30 | UPSTOX/name | NIFTY100 Qualty30 → NIFTY100QUALTY30 | (Upstox master URL above) |
| idx-nifty200-quality-30 | FYERS/symTicker | NIFTY200QUALTY30 → NIFTY200QUALTY30 | (FYERS master URL above) |
| idx-nifty200-quality-30 | UPSTOX/trading_symbol | NIFTY200 QUALTY30 → NIFTY200QUALTY30 | (Upstox master URL above) |
| idx-nifty200-quality-30 | UPSTOX/name | NIFTY200 Qualty30 → NIFTY200QUALTY30 | (Upstox master URL above) |

Deployment decision required at F1b implementation: update
`DEFAULT_TAXONOMY_SEED_PATH` to `data/index-taxonomy-seed-v2.json` as a deliberate
code change (env override `MARKETHUB_TAXONOMY_SEED_PATH` unchanged; the
`SUPPORTED_TAXONOMY_SEED_VERSION` constant is declarative only — see A2.4);
file location stays external per WP4 licensing design unless the owner directs
a committed artifact (tick-resolution precedent). Tests required: v2 validates (checksum/counts/normalized equality/
tuple uniqueness); v1→v2 upgrade adds exactly 19 aliases and modifies/removes
none; same-version checksum gate and downgrade rejection intact.

### B2 (F1a) — Canonical-field overwrite: provider-neutral field policy required
Verified: `upsertInstrument()` replaces the complete canonical row
(`packages/database/src/repositories/catalog.ts:192-200`). FYERS emits
`canonicalSymbol=exSymbol`, `displayName=symDetails`, `stableIdentifier=fyToken`
(`fyers-master.ts:357,392,395`); Upstox emits `canonicalSymbol=trading_symbol`,
`displayName=name`, `stableIdentifier=instrumentKey` (`upstox-master.ts:562,563,566`).
After the identity merge, alternating refreshes would flip these shared fields.
Governing policy: Addendum 2, A2.2 — a scoped INDEX flip-guard applied in both
`mergeInstrument()` and `upsertInstrument()` (preserve `canonicalSymbol`/
`stableIdentifier` only on known-variant flips; FYERS `symDetails` never
overwrites a non-empty INDEX `displayName`; Upstox `name` authoritative;
non-INDEX untouched), with the merge-path test specified there. The earlier
global freeze-on-update proposal is **withdrawn** and must not be implemented.
Raw provider values are retained per mapping (unchanged): add `exSymbol` to
FYERS INDEX mapping `sourceMeta` (currently absent) and `name` to Upstox INDEX
mapping `sourceMeta` (`nativeSymbol` already carries Upstox `trading_symbol`);
the merge pass copies `exSymbol` into the inserted mapping's meta. Rejected
alternative: deterministic normalized `canonicalSymbol` in both importers
(broad change across all 146 INDEX rows and search/display behaviour) — defer
as separate cleanup if ever desired. Tests required: per A2.2 (alternating-
provider merge/upsert leaves INDEX fields stable on variant flips; non-INDEX
unchanged; raw provider symbols present in mapping meta).

### B3 (F1a) — Taxonomy provenance handling on merge
Verified: reconciliation (`catalog.ts:120-168`) requires every linked canonical to
have MATCHED evidence with `runId = index_taxonomy_updated_by_run_id`,
`canonicalId`, and `taxonomyId` all matching; otherwise it flags
`no_matching_evidence`. Moving the old canonical's evidence to the survivor while
retaining its link would fail this check. Decision: the merge transaction clears
the old canonical's `index_taxonomy_id` **and** `index_taxonomy_updated_by_run_id`
(both NULL — the row then exits the report's link-or-run scope). The survivor's
link and provenance are unchanged (its Upstox run has MATCHED evidence on the
survivor; remapped FYERS MATCHED rows also land there). Post-merge reconciliation
must report zero issues — asserted in tests and as an ops verification step.

### B4 (F1a) — Identity-merge audit record (no fabricated corporate action)
Verified: `transitionMapping()` calls `validateTransitionEvidence()`
(`catalog.ts:96-112,362`), which requires `corporateActionEvidence`
(source/reference/effectiveAt) and `providerMasterEvidence` (previous/current).
An identity merge is not a corporate action and `transitionMapping()` must not be
used. Decision: the merge pass writes one `provider_mapping_transitions` row
directly in its transaction — provider `FYERS`, native_identifier
`NSE:NIFTYMIDCAP50-INDEX`, deterministic
`transition_id = "sha256:" + first32hex(sha256("IDENTITY_MERGE|FYERS|NSE:NIFTYMIDCAP50-INDEX|<old>|<new>"))`
(the only format accepted by `TRANSITION_ID_RE`, `mapping-transitions.ts:75` — see A2.4),
old/new canonical ids, `effective_at` = merge time, and
`evidence_json = {kind:"IDENTITY_MERGE", rule:"INDEX_CODE_VARIANT",
variant:{from:"NIFTYMID50", to:"NIFTYMIDCAP50"},
evidence:{fyersSymTicker, fyersExSymbol, upstoxTradingSymbol, upstoxName}, mergedAt}`.
STOP on transition-id collision with differing evidence. No corporate-action
evidence is fabricated.

### B5 (F2) — Selection predicate must join canonicals and verify contracts
Verified: `provider_instrument_mappings` has no `instrument_category` column
(`packages/database/src/schema.ts:141-170`). Correct predicate: mappings
(`provider='FYERS' AND valid_to IS NULL`) joined to `canonical_instruments`
(`exchange='BSE' AND instrument_category='STOCK_OPTION'`). Preflight (STOP, never
silent exclusion): every selected canonical must have a `derivative_contracts`
row — selected-canonical count must equal matching-contract count, else abort and
report. Re-verify the 2,390 count on a DB copy at implementation time (HOLD means
no refresh has run since the study; counts must still be re-proven, not assumed).
Neighbour assertions: FYERS BSE INDEX_OPTION (SENSEX) current count unchanged;
UPSTOX rows untouched (provider predicate).

### B6 (F2) — Search visibility policy for out-of-scope history
Verified: `searchInstruments()` (`catalog.ts:868-919`) filters only by
text/category/family/cursor — no lifecycle-status or current-mapping condition.
Closing mappings alone leaves BSE stock options in ordinary catalog search.
Proposed policy (for approval): default active search excludes canonicals with
no current mapping from any provider (SQL `EXISTS` current-mapping condition,
applied before pagination alongside the family join); an explicit
`includeUnmapped` option restores historical browsing; detail-by-canonicalId is
unchanged. Intentional side effects: expired contracts (2,096), BANKEX/FOCIT/
SENSEX50 options (2,852), and the 3 unmapped BSE indices also leave default
search — they remain accessible as history. Touchpoints to audit at
implementation: repository search, `/api/catalog/search` parameters, MCP
catalog-search parity, WebUI search defaults. Tests required: BSE stock option
absent by default after cleanup and present with `includeUnmapped`; SENSEX
options present by default; expired instruments absent by default; category/
family filters compose with the mapping condition in SQL (no post-filter
pagination errors).

### Updated order (unchanged, still HOLD)
F1b (seed v2 + deployment) → F1a (variant + field policy + merge pass) →
F2 (cleanup + search policy). Each test-first, separately authorized,
independently audited. No implementation or live operation approved yet.

---

## Addendum 2 — re-audit corrections (supersedes conflicting wording above)

Independent re-audit verdict on Addendum 1: **NOT READY (close)** — findings and
C1–C3 evidence verified exact, but three major and three minor gaps remained.
This addendum corrects them. Where it conflicts with earlier sections, this
addendum governs. Full canonical IDs are used from here on:
`cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMID50` (FYERS-side, to be retired) and
`cat:v1|NSE|INDEX|INDEX|CODE:NIFTYMIDCAP50` (survivor).

### A2.1 (Major 1) — F1a mapping mutation: close + insert (single correct mutation)
The single correct mutation for the FYERS mapping `NSE:NIFTYMIDCAP50-INDEX` is
**close + insert**, matching established transition semantics
(`transitionMapping()` close/insert path, `catalog.ts:408-456`):
1. Close the current row on `CODE:NIFTYMID50` with `valid_to = effectiveAt`
   (history preserved; the row truthfully records FYERS mapped to the old
   canonical until merge time).
2. Insert a new current mapping on the survivor with
   `validFrom = effectiveAt`, `validTo = NULL`, carrying the FYERS raw values
   (`exSymbol` copied into `sourceMeta` per B2).
3. Insert the `IDENTITY_MERGE` transition row (A2.4) in the same transaction.
An in-place `canonical_id` update of the existing row is **rejected**: it
rewrites history (the row would falsely claim FYERS mapped to the survivor
since 2026-12-10) and violates condition C1 (preserve mapping history).
Old canonical cleanup: retained historical, taxonomy link + provenance cleared
(B3), no mapping remains current on it. This supersedes F1a step 2's
"move/close" wording and B4's ambiguous mutation description.

### A2.2 (Major 2) — B2 narrowed to an INDEX flip-guard (supersedes global freeze)
The global freeze-on-update proposed in B2 is withdrawn as too broad. Replacement
rule, scoped to INDEX instruments in the merge/upsert path
(`mergeInstrument()` + `upsertInstrument()` — see placement bullet below):
- `canonicalSymbol` / `stableIdentifier`: preserve the existing row's value when
  the incoming value's variant-normalized form (`normIndexCode` after the F1a
  variant map) equals the existing value's variant-normalized form — i.e. only
  known-variant flips are suppressed. A genuinely different value (different
  normalized form) implies a different identity basis and therefore a different
  `identityKey`/`canonicalId` (new row), never an overwrite of this row — so
  legitimate renames are unaffected by construction.
- `displayName`: FYERS `symDetails` never overwrites a non-empty existing INDEX
  `displayName` (observed FYERS value for the retired canonical is the generic
  string `INDEX`); Upstox `name` remains authoritative and may update.
- All other fields update normally; non-INDEX instruments are untouched.
- `apply.ts` merge/enrichment path interaction: the guard must apply in
  **both** places — `mergeInstrument()` (`packages/market-core/src/sync/normalize.ts:101-119`
  spreads incoming over existing, overwriting `canonicalSymbol`/`displayName`
  and preserving only isin/exchangeSecurityId/stableIdentifier, then recomputes
  identity from merged fields at `:120-136`) **and** `upsertInstrument()`
  (defense in depth). A guard only in `upsertInstrument()` would miss the
  merge-time flip. Implementation must make `mergeInstrument()` INDEX-aware
  (apply the flip-guard/display rule there) and add a merge-path test:
  apply-path INDEX merges with variant symbols preserve existing fields and
  identity, while non-INDEX enrichment is unchanged. Accepted residual risk (documented): within one identity, the
  first writer's `canonicalSymbol` string form wins — intended, since raw
  per-provider forms remain in mapping metadata.

### A2.3 (Major 3) — B6 concrete contract touchpoints (supersedes B6 list)
The default-current-mapping search change applies to **all** surfaces
simultaneously (intended parity, now stated explicitly). Every surface below
must either thread `includeUnmapped` or be covered by a parity test proving the
new default:
- Repository: `searchInstruments()` (`catalog.ts:868-919`) + `CatalogRepository`
  interface (`packages/market-core/src/types.ts:121`).
- API REST: `apps/api/src/catalog-routes.ts:33-112` (route schema/params).
- MCP core: `packages/mcp-core/src/services.ts:195` (`searchCatalog` signature),
  `packages/mcp-core/src/tools.ts:65-80` (`catalog_search` tool),
  `packages/mcp-core/src/resources.ts:99`,
  `packages/mcp-core/src/schemas.ts:20` (`catalogSearchInput` Zod schema — must
  accept `includeUnmapped`), `packages/mcp-core/src/operation-descriptors.ts:23-25`
  (operation descriptor text/metadata).
- API in-process MCP: `apps/api/src/mcp-services.ts:67`.
- STDIO MCP client: `apps/mcp-server/src/services.ts:32-45` (passes only
  text/limit/cursor to `/api/catalog/search` today).
- WebUI: `apps/web/src/lib/catalog.ts` (gate/query builder),
  `components/InstrumentPicker.tsx`, `components/SubscriptionPanel.tsx`.
Tests required per surface: default excludes unmapped; `includeUnmapped`
restores; SENSEX options present by default; pagination correct with the SQL
`EXISTS` condition (no post-filtering).

### A2.4 (Minor) — B1/B4 wording corrections
- B1: `SUPPORTED_TAXONOMY_SEED_VERSION` is currently **declarative and never
  enforced as a gate** (declared `taxonomy-seed.ts:24`, re-exported at
  `packages/database/src/index.ts:3038`, referenced nowhere else). The real
  gates are the default path/env resolution (`:33-58`), downgrade rejection,
  and the same-version checksum gate. Deployment therefore = update
  `DEFAULT_TAXONOMY_SEED_PATH` to `data/index-taxonomy-seed-v2.json` (and bump
  or remove the constant for honesty — documentary only, not enforcement).
- B4 precedent: the 0012 repair **updates existing** transition rows; it does
  not INSERT new ones. The merge pass's direct INSERT is new but follows the
  same table/transaction/deterministic-id pattern, with collision-STOP
  precedented by `MIGRATION_0012_TRANSITION_ID_COLLISION`. The transition id
  must use the only accepted format, `TRANSITION_ID_RE`
  (`packages/market-core/src/sync/mapping-transitions.ts:75`:
  `/^sha256:[0-9a-f]{32}$/`, same format as 0012's `computeTransitionId0012`):
  `transition_id = "sha256:" + first32hex(sha256("IDENTITY_MERGE|FYERS|NSE:NIFTYMIDCAP50-INDEX|<oldCanonicalId>|<newCanonicalId>"))`.
  (An earlier draft of this addendum proposed a `markethub-transition-v1:`
  prefix; that string exists nowhere in code and is withdrawn.)
- Evidence remap safety (for the plan): the evidence unique key is
  `(runId, provider, nativeId, sourceField)` — `canonicalId` is not in the key
  (`schema.ts:361`), and the FK is `ON UPDATE cascade`; remapping FYERS evidence
  to the survivor cannot collide with Upstox evidence (different provider).
  STOP if any key collision is nevertheless found.

### A2.5 — Status
With Addendum 2, the study is submitted for re-audit. Implementation remains
**HOLD** pending that verdict and separate per-step authorization
(F1b → F1a → F2). No live operation approved.

---

## Addendum 3 — subq-savant audit corrections (blocking B-1, majors M-1/M-2, minors)

Independent audit by `opencode/subq-savant-1.4-free#max` at `f3adce7`: **NOT READY**.
F2 and (with corrections) F1b sound; F1a as designed was unsafe. All load-bearing
numbers were independently reproduced by that audit. This addendum governs where
it conflicts with earlier text.

### A3.1 (Blocking B-1) — Merge-time INDEX identity: stableIdentifier token adoption
Verified defect: `mergeInstrument()` prefers the **incoming** `stableIdentifier`
(`normalize.ts:110`) and recomputes identity from it (`:120-136`);
`indexIdentityBasis` prefers `stableIdentifier` over symbol (`identity.ts:86-93`).
FYERS emits `stableIdentifier=fyToken`, Upstox emits `instrumentKey` — provider
tokens. Live DB: **143 of 146** INDEX canonicals have `identity_key` CODE suffix ≠
`canonical_id` suffix (token-derived drift, pre-existing; refreshes work today only
because each recomputed token identity is owned by the same canonical row).
Post-merge, a FYERS refresh would recompute the survivor's identity to the retired
canonical's token identity (`CODE:101000000026014`) and abort with
`AMBIGUOUS_IDENTITY` (`apply.ts:521-527`). The A2.2 flip-guard (preserve only on
variant-equal forms) does **not** suppress token adoption, since token ≠ symbol
forms. Correction (supersedes A2.2's `stableIdentifier` clause; the
`canonicalSymbol` flip-guard and displayName rule stand):
1. In `mergeInstrument()`, for INDEX instruments: **never adopt the incoming
   provider token/instrument key as `stableIdentifier`** — preserve the existing
   row's `stableIdentifier`.
2. Identity recompute for INDEX uses the **variant-normalized `canonicalSymbol`**
   as basis (mirroring the importers), not `stableIdentifier`. This heals drift
   opportunistically: each INDEX row's `identity_key` converges to symbol form on
   its next merge (unowned or self-owned; STOP on collision with a different
   canonical per `apply.ts:521-527`).
3. Retired canonical disposition: at merge time rewrite its `identity_key` to the
   deterministic retired form `retired|<old identity_key>` (unique; frees the
   token identity; `canonicalId` PK unchanged; STOP on collision).
4. Required test: run real FYERS + Upstox fixture merges **after** the merge pass
   against the retained retired canonicals — no `AMBIGUOUS_IDENTITY`, identity
   stable thereafter. Systemic note: full renormalization of all 143 drifted
   INDEX identity keys happens opportunistically via (2), not by a separate
   repair; no big-bang rewrite in F1a scope.

### A3.2 (Major M-1) — QUALITY30 is a second split pair, folded into F1a
Verified: `cat:v1|NSE|INDEX|INDEX|CODE:NIFTYQUALITY30` (FYERS-only, native
`NSE:NIFTYQUALITY30-INDEX`, exSymbol `NIFTY QUALITY 30`, exSymName
`NIFTY QUALITY 30-INDEX` in pinned FYERS NSE_CM master) vs
`cat:v1|NSE|INDEX|INDEX|CODE:NIFTY100QUALTY30` (UPSTOX-only, trading_symbol
`NIFTY100 QUALTY30` — provider typo missing "I", name `NIFTY100 Qualty30`).
`CATALOG_COMPLETENESS_PLAN.md:55` already pairs them as the same index
(127/130 cross-provider match; 3 mismatches incl. this pair and MIDCAP50).
Taxonomy entry `idx-nifty100-quality-30` ("NIFTY100 QUALITY 30", STRATEGY) exists
with zero aliases; neither canonical is linked; 0 derivative contracts on either.
Enumeration: 2 mappings (1 FYERS current, 1 UPSTOX current), 5 CURRENT identifier
rows (2+3), 6 evidence rows (FYERS UNMATCHED ×2, UPSTOX UNMATCHED ×4),
0 aliases/subs/configs/candles. Folded into F1a as second variant pair:
variant `NIFTY100QUALTY30 → NIFTYQUALITY30`, survivor
`CODE:NIFTYQUALITY30`, same close+insert procedure (A2.1) with provider UPSTOX
transition row, same A3.1 identity rules, same STOP preflights (exact
symbol/native assertions; any mismatch aborts). Seed v2 now also carries its
3 aliases plus the 3 for `idx-nifty200-quality-30` (merged correctly already;
link-only gap). Owner confirmation of same-index identity is recorded here as
required at implementation preflight (evidence: WP1 pairing + both masters +
taxonomy entry with no other candidate canonical).

### A3.3 (Major M-2) — Reconciliation gate scoped to merged pairs
Verified pre-existing issue: `CODE:NIFTYNXT50` link run `50523775…` (FYERS) holds
only UNMATCHED evidence; its MATCHED evidence is in the Upstox run — reconciliation
flags `no_matching_evidence` **today**, untouched by F1a. The B3 gate is therefore
scoped: post-merge reconciliation must show **no new issues** and zero issues for
the merged pairs; the pre-existing NIFTYNXT50 issue is recorded here and clears
after seed v2 (which now includes the FYERS `symTicker NIFTYNXT50` alias) plus one
authorized FYERS refresh. It is not a merge-pass blocker.

### A3.4 (Minors)
- **B6 side-effects completed:** default-search exclusion also hides 272 TECHM
  pre-split stock options (no current mapping, superseded strikes) and 14 BSE
  equity underlyings (no current mapping, out of scope) — intended, listed here
  so the behavior change is fully declared.
- **`IDENTITY_MERGE` vs pending-transition parser:** `loadPendingMappingTransitions()`
  (`mapping-transitions.ts:102-146`) joins transitions to a **current** mapping on
  the old canonical and throws `CORRUPT_TRANSITION_EVIDENCE` on schema failure.
  Invariant: after the merge transaction commits, the current FYERS (resp. UPSTOX
  for QUALITY30) mapping points at the survivor, so the `IDENTITY_MERGE` row can
  never be selected. Implementation must state this invariant in code comments
  and test that the loader returns no `IDENTITY_MERGE` row post-merge. (If the
  invariant were ever broken, failure is loud/fail-closed, never silent.)
- **Taxonomy clear call:** clearing via `updateInstrumentTaxonomyLink(id, null)`
  **without** a runId (or direct write) so both link and provenance are NULL
  (`catalog.ts:717-737` writes `runId ?? null`).
- **B5 preflight:** compare `count(distinct canonical_id)` of contract rows
  against selected canonical count (not joined row counts).
- **F2 close metadata:** closed mappings record reason/provenance in
  `source_meta` (e.g. `{outOfScopeCleanup:{reason:"F2_BSE_STOCK_OPTION_OUT_OF_SCOPE", at, marker}}`),
  matching expiry-retirement auditability.
- **Transition-id:** formula differs from `computeMappingTransitionId` /
  `computeTransitionId0012` by domain separation (`IDENTITY_MERGE|…` input);
  `TRANSITION_ID_RE` is enforced only in descriptor parsing, not direct inserts —
  pin the exact formula in a unit test.
- **Citations:** INDEX identity lives in `packages/market-core/src/identity.ts`
  (not `sync/identity.ts`).

### A3.5 — Status
Seed v2 regenerated with 19 additions (200 aliases, checksum in B1 above;
entries and first 181 aliases byte-identical to v1, verified). Study submitted
for re-audit. Implementation remains **HOLD** pending verdict and separate
per-step authorization (F1b → F1a → F2). No live operation approved.

---

## Outcome (2026-12-12)

- **Audits:** study READY by both `opencode/iceman-free` and
  `opencode/subq-savant-1.4-free#max` (after Addenda 1–3 corrections).
- **Implemented + audited READY per step + published:** F1b `1dff461`,
  F1a `dcf3ce6` (+ QUALITY30 def fix `1e52bd8`), F2 `05c597a`.
  Full suite 1954 pass / 0 fail; GitHub CI green on `develop`.
- **Applied live 2026-12-12** (explicit owner authorization): seed v2 imported
  (+19 aliases, 0 updated/pruned); `db:migrate` applied the F1a identity merge
  (MIDCAP50 + QUALITY30 pairs, close+insert, `IDENTITY_MERGE` rows) and the F2
  BSE stock-option cleanup (exactly 2,390 mappings closed). Post-apply
  verification: integrity ok, FK 0, duplicates 0, reconciliation exactly the
  1 pre-existing NIFTYNXT50 issue. Pre-application backup preserved in the
  operator tmp dir (`markethub-backup-pre-f1f2-live-2026-12-12.sqlite`).
- **Refresh executed 2026-12-13 IST — PASS** (independent audit closed PASS
  on preserved evidence): UPSTOX `eeb179cf` + FYERS `2e350440` both
  COMPLETED/COMPLETE, 0 conflicts, 0 retirements, taxonomy-eligible with
  identical snapshot hash; FINNIFTY/MIDCPNIFTY/NIFTYFPI/QUALITY30/
  NIFTY200QUALTY30 linked via seed-v2 aliases, reconciliation **0 issues**
  (NIFTYNXT50 cleared), identity drift **139 → 0** (excl. retired), F2
  stability intact, migration `0014` applied. Evidence:
  `docs/evidence/post-refresh-reports-2026-12-13.json`,
  `docs/evidence/post-refresh-verification-2026-12-13.txt`,
  `docs/evidence/post-refresh-closeout-addendum-2026-12-13.txt`.

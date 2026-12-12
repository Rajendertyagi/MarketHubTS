# FTS Search Plan — Fast Substring Search over Canonical Instruments — 2026-12-12

> **Status:** PLAN ONLY — **STOP/DEFERRED** (2026-12-12 owner review). No code, schema, or
> database changes are authorized by this document. Implementation requires a separate
> authorized task and independent audit per repo protocol. The existing LIKE implementation
> stays untouched. Open items before any implementation: §10.1 re-decision on corrected
> non-ASCII facts, broad-query mitigation choice (Appendix B), and plan re-audit.
> **Repository:** `D:\Temp\MarketHubTS`, branch `develop` @ `ac78a1f` (`ac78a1fb6b3ee8f360b8a5f9a83c268ab308f967`).
> **Access/measurement date:** 2026-12-12. Live-DB figures were re-measured read-only
> (`bun:sqlite` `{ readonly: true }`, `EXPLAIN QUERY PLAN` + timed SELECTs) for this plan;
> FTS5/trigram availability was verified in-memory on this machine's Bun build (§8).
> **Normative inputs:** `docs/MCP_SDK_2_5_UPGRADE_AND_OPTIMIZATION_STUDY_2026-12-12.md` Part B §B.5
> (item #2), `docs/PENDING_OPTIMIZATION_ITEMS.md` item 2.

---

## 1. Current state (measured 2026-12-12, read-only)

### 1.1 Code at HEAD

`SqliteCatalogRepository.searchInstruments` (`packages/database/src/repositories/catalog.ts:895-954`).
Note: item #1 from the study (N+1 → `LEFT JOIN derivative_contracts`) has **already landed** at
HEAD (`catalog.ts:940-943`); this plan builds on the current shape, not the study-era shape.

Current text predicate (`catalog.ts:907-912`): substring match over three columns with LIKE
metacharacters escaped literal, composed in `WHERE` with category / index-family (LEFT JOIN +
`UNKNOWN` handling) / cursor (`canonical_id > ?`) / F2 visibility `EXISTS` (current mapping
required unless `includeUnmapped`), then `ORDER BY canonical_id ASC LIMIT limit+1` lookahead.

```sql
(lower(canonical_symbol) LIKE lower(?) ESCAPE '\'
 OR lower(display_name)    LIKE lower(?) ESCAPE '\'
 OR lower(identity_key)    LIKE lower(?) ESCAPE '\')
```

### 1.2 Measured cost (99,641 canonicals, 99,263 derivative contracts, 136,374 current mappings)

`EXPLAIN QUERY PLAN` (RELIANCE query, with F2 `EXISTS`):

```
SCAN ci USING INDEX sqlite_autoindex_canonical_instruments_1   -- PK-ordered scan, early exit on LIMIT
SEARCH m EXISTS USING INDEX provider_mappings_canonical_idx (canonical_id=?)
```

Timed read-only SELECTs (same predicate composition as production, 3 reps each):

| Query | `includeUnmapped=false` (default) | `includeUnmapped=true` |
|---|---|---|
| `RELIANCE` (101 rows returned, early exit) | **37.7–42.0 ms** | 17.9–20.8 ms |
| No-match (`ZZZQQQNOPE`, full scan) | **121–131 ms** | 121–139 ms |
| Short `RE` (101 rows, early exit) | 35.5–37.9 ms | — |
| `A` (101 rows, early exit) | 23.7–31.8 ms | — |

The study measured 44–71 ms typical / 234 ms worst-case; this re-measurement (warm cache) is
faster but the same order: **~40 ms typical, ~125 ms worst-case no-match**. A leading-`%` LIKE
cannot use a B-tree and `lower(col)` defeats it further, so cost is a full PK-ordered scan with
early exit only when matches occur early. This is a latency nicety at current scale (99k rows),
not a correctness blocker — which is why the study sequenced FTS last. The plan below is
justified by worst-case latency (no-match searches, deep pagination) and by catalogue growth,
not by current pain.

Data facts relevant to semantics: **0** symbols contain `%`/`_`; **0** display names contain
non-ASCII; **320** symbols are <3 chars; `identity_key` values contain `|` and `:` separators
(e.g. `v1|NSE|CASH|EQUITY|ISIN:INE585B01010`); `canonical_instruments` is a rowid table
(TEXT PK, not `WITHOUT ROWID` — rowids verified present), which external-content FTS requires.

## 2. Semantics to preserve exactly

The current contract (all must hold after any FTS change, except the one flagged divergence):

1. **Substring** match on any of `canonical_symbol`, `display_name`, `identity_key` — mid-word
   partials match (`RELIA`, `LIAN` inside `RELIANCE`).
2. **Case-insensitive** via SQLite `lower()` — which folds **ASCII A–Z only**. (Divergence note
   in §2.1.)
3. **`%` and `_` in user text are literal** (escaped at `catalog.ts:909`); `\` likewise.
4. **Empty text** is allowed only with category/family present (gate at `catalog.ts:905`);
   empty-text queries apply no text predicate at all.
5. Composition unchanged: category, family (`UNKNOWN` = no taxonomy link), cursor
   (`canonical_id > after`), F2 `EXISTS` visibility, `ORDER BY canonical_id`, `limit+1`
   lookahead — all in `WHERE` before pagination, never post-filtered.
6. Result shape unchanged: derivative enrichment + `indexFamily` label (`UNKNOWN` fallback).

### 2.1 Known divergence: non-ASCII case folding (measured, corrected 2026-12-12)

SQLite `lower()` does **not** fold non-ASCII (e.g. U+00C9 stays U+00C9), so today a query
containing U+00C9 does not match stored U+00E9 text. Measured trigram behavior on this build
(reproduced 2026-12-12, in-memory probe + SQLite 3.54.1 source `fts5_tokenize.c` /
`fts5_unicode2.c`): stored `CAFÉ` (U+00C9) is matched by query `CAFÉ` (U+00C9) **and** by
query `café` (U+00E9) — trigram folds U+00C9 ↔ U+00E9, i.e. its folding is **broader** than
`lower()` for non-ASCII. Unaccented `CAFE` matches neither form on either path. (Earlier
probes in this plan's history reported the opposite for U+00E9; those probes were erroneous
and are superseded by this reproduction + upstream source.) Live impact today is zero
(0 non-ASCII display names), but adopting trigram expands non-ASCII case-insensitivity
relative to `lower()` — a semantics change needing an explicit owner decision (§10.1) plus
a parity-matrix row (§7) documenting it, not silent acceptance.

## 3. Options analysis

### Option A — FTS5 external-content table, trigram tokenizer (recommended)

```sql
CREATE VIRTUAL TABLE canonical_instruments_fts USING fts5(
  canonical_symbol, display_name, identity_key,
  content='canonical_instruments', content_rowid='rowid', tokenize='trigram');
-- + AFTER INSERT / AFTER UPDATE OF <3 cols> / AFTER DELETE triggers (standard SQLite pattern)
```

Search becomes `canonical_instruments.rowid IN (SELECT rowid FROM canonical_instruments_fts WHERE … MATCH ?)`
(qualified outer `rowid` — bare `rowid` is ambiguous across the joined tables in
`searchInstruments`; raw SQL fragment since the Drizzle schema does not expose `rowid`)
composed into the existing query; all other predicates unchanged (§5.3).

- Trigram preserves **substring** semantics for queries ≥3 chars — the current contract.
  Verified in-memory on this build (§8): substring, case, `%`/`_` literal (inside quoted
  phrases); ASCII case/punctuation behave as required; non-ASCII is the documented §2.1
  divergence (zero live rows today); <3-char phrases return no rows (hence the
  LIKE fallback in §5.3).
- External content: the FTS index stores only trigrams + rowids; source columns stay in
  `canonical_instruments`. Backfill is one `rebuild` (measured 394 ms in-memory for 99,641
  synthetic rows, §9).
- Risks: MATCH-string escaping (must quote phrases — unquoted `%` is a syntax error, verified);
  trigger overhead on bulk refresh writes (measured §9); index size on disk (measure on copy).

### Option B — FTS5 trigram standalone table, app-maintained dual-write

Same index, but application code writes both tables on every mutation.

- **Rejected:** every write path must dual-write — refresh apply upserts (`apply.ts:564`),
  taxonomy-link updates, repair passes (0012/F1a/F2/tick/DA rewrites), seed import, 0009
  rewrite. A missed path silently drifts the index with no error. Triggers (Option A)
  centralize the invariant in the database, including for direct-SQL paths — the same reason
  migration `0011` added guard triggers (`0011_taxonomy_link_index_guard.sql`).

### Option C — Lowercase indexed column(s)

Indexed generated columns on `lower(canonical_symbol)` etc.

- **Rejected — breaks the contract:** a B-tree on `lower(col)` only accelerates *prefix*
  patterns (`LIKE 'rel%'`). The contract is substring (`LIKE '%rel%'`, leading wildcard),
  which no B-tree can serve regardless of the expression indexed. C would speed up a search
  shape the UI/MCP do not perform while leaving the actual substring scan untouched.

### Option D — Do nothing / keep LIKE

- Honest baseline: ~125 ms worst-case at 99k rows is tolerable for a local single-owner app.
  D remains the fallback if trigram verification fails on the target build (§8) or if the
  copy-based performance gate (§9) fails. Revisit triggers: catalogue ≥10× growth, or
  user-reported search latency.

## 4. Recommendation

**Adopt Option A** (external-content trigram FTS5 + triggers + LIKE fallback for <3-char
queries), gated on the DB-copy verification in §9. Sequence after the already-landed item #1
JOIN fix; independent of the retention plan.

## 5. Specification (Option A)

### 5.1 Schema (migration `0015`, hand-written SQL)

Drizzle cannot model a virtual table in `schema.ts`; follow the `0011` precedent (hand-written
trigger SQL in the migration file, `schema.ts` unchanged except a comment). Next migration
number after `0014` (note: `0014` is defined at HEAD but not yet applied to the live DB — §4 of
the retention plan; the implementation task must apply pending migrations on a copy first).

```sql
CREATE VIRTUAL TABLE `canonical_instruments_fts` USING fts5(
  `canonical_symbol`, `display_name`, `identity_key`,
  content='canonical_instruments', content_rowid='rowid', tokenize='trigram');

CREATE TRIGGER `canonical_instruments_fts_ai` AFTER INSERT ON `canonical_instruments` BEGIN
  INSERT INTO `canonical_instruments_fts`(rowid, `canonical_symbol`, `display_name`, `identity_key`)
  VALUES (new.rowid, new.`canonical_symbol`, new.`display_name`, new.`identity_key`);
END;

CREATE TRIGGER `canonical_instruments_fts_au`
AFTER UPDATE OF `canonical_symbol`, `display_name`, `identity_key` ON `canonical_instruments`
WHEN old.`canonical_symbol` IS NOT new.`canonical_symbol`
  OR old.`display_name` IS NOT new.`display_name`
  OR old.`identity_key` IS NOT new.`identity_key`
BEGIN
  INSERT INTO `canonical_instruments_fts`(`canonical_instruments_fts`, rowid, `canonical_symbol`, `display_name`, `identity_key`)
  VALUES ('delete', old.rowid, old.`canonical_symbol`, old.`display_name`, old.`identity_key`);
  INSERT INTO `canonical_instruments_fts`(rowid, `canonical_symbol`, `display_name`, `identity_key`)
  VALUES (new.rowid, new.`canonical_symbol`, new.`display_name`, new.`identity_key`);
END;

CREATE TRIGGER `canonical_instruments_fts_ad` AFTER DELETE ON `canonical_instruments` BEGIN
  INSERT INTO `canonical_instruments_fts`(`canonical_instruments_fts`, rowid, `canonical_symbol`, `display_name`, `identity_key`)
  VALUES ('delete', old.rowid, old.`canonical_symbol`, old.`display_name`, old.`identity_key`);
END;

INSERT INTO `canonical_instruments_fts`(`canonical_instruments_fts`) VALUES ('rebuild');
```

Design notes:

- **`UPDATE OF` the three indexed columns only** (precedent: `0011` guard triggers), **plus a
  `WHEN` clause** (`old.col IS NOT new.col` for any indexed column): SQLite fires
  `UPDATE OF` triggers whenever a listed column appears in the `SET` clause — even when the
  value is unchanged — and `upsertInstrument()` updates the entire row via `.set(row)` on
  every refresh upsert. Without `WHEN`, every refresh row would churn delete+insert in the
  FTS index (measured ≈5.09 s per 90k-row refresh = 5.66% of a ~90 s apply — **fails** the
  §10.3 5% gate). With `WHEN`, unchanged rows cost ~nothing (measured ≈0.06 s per 90k =
  0.07% — passes by two orders of magnitude; §9 appendix). Taxonomy-link
  updates (`updateInstrumentTaxonomyLink`, `catalog.ts:743-763`) touch only
  `index_taxonomy_id`/`index_taxonomy_updated_by_run_id` and must not churn the FTS index.
  Canonical-ID renames by repair passes do not change rowid or indexed columns → no FTS work
  needed and none done. (If a future pass updates indexed columns via a path that bypasses
  triggers — e.g. table rebuild — the migration comment must say triggers are dropped and must
  be recreated, mirroring the `0011` NOTE.)
- **Rowid invariants (explicit gates):** external-content FTS correctness relies on
  `canonical_instruments.rowid` stability. (1) No code path may DELETE+INSERT a canonical
  row (which mints a new rowid) except via a controlled rebuild that also rebuilds the FTS
  index in the same operation; current upsert paths update in place (verified in
  `catalog.ts` upsertInstrument). (2) No `VACUUM`/rowid-changing table rebuild may run
  without an FTS `rebuild` immediately after. Any future table-rebuild migration must
  drop/recreate triggers + rebuild FTS (see §5.5).
- Trigger names are distinct from the existing `canonical_instruments_taxonomy_*_ck` guards;
  both sets coexist.
- **Backfill:** `rebuild` in the same migration (external-content rebuild reads the content
  table). For 99,641 rows this is sub-second in-memory (§9); on-disk copy timing is a §9 gate.
  Alternative `INSERT INTO … SELECT rowid, …` is equivalent; `rebuild` is preferred (single
  canonical SQLite idiom, no column-list drift).

### 5.2 Sync mechanism: triggers vs app dual-write (failure analysis)

Triggers chosen (§3 Option B rejection). Failure modes considered:

- *Trigger fires but FTS write fails* (disk full, corrupt index): the enclosing statement/
  transaction fails — refresh apply aborts loudly rather than silently drifting. Acceptable:
  loud failure on a local single-owner DB beats silent index corruption.
- *Index corruption / drift* (e.g. manual SQL bypassing triggers is impossible — triggers are
  in-DB; only a table rebuild drops them): startup integrity check (§5.4) + `rebuild` repair path.
- *Bulk-write overhead:* quantified in §9; gate before merge.

### 5.3 `searchInstruments` integration

In `catalog.ts:895-954`, replace only the text-predicate construction (`:907-912`):

- **FTS path** when the query has at least 3 **Unicode code points** (`[...text].length >= 3`
  after existing `trim()` — NOT JavaScript UTF-16 `text.length`: supplementary-plane
  characters are 2 UTF-16 units but 1 code point, and trigram's minimum is 3 Unicode
  characters) **and** the FTS table exists
  (§5.4): predicate becomes
  `canonical_instruments.rowid IN (SELECT rowid FROM canonical_instruments_fts WHERE canonical_instruments_fts MATCH ?)`
  — the outer `rowid` **must be qualified** to `canonical_instruments` (bare `rowid` is
  ambiguous across the `index_taxonomy`/`derivative_contracts` joins in the same statement),
  expressed as a raw SQL fragment via the `sql` template (the Drizzle schema does not expose
  `rowid` as a column). The inner subquery `rowid` is unambiguous (single FTS table).
  MATCH parameter built as a quoted phrase:
  `'"' + text.replace(/"/g, '""') + '"'`.
  Quoting is mandatory: verified unquoted `A%B` → `fts5: syntax error near "%"`; quoted
  `"A%B"` matches literally. Double-quote doubling is the FTS5 phrase escape. No other
  escaping is needed inside a quoted phrase (`%`, `_`, `\`, `|`, `:` are literal trigram
  content — verified for `%`/`_` in-memory; `|`/`:` covered by parity tests §7).
  Edge cases pinned in tests (§7): quote-only input, whitespace-only input (trimmed to the
  existing empty-text gate), very long input (API bounds it; repository method stays
  defensive), and backslash (literal inside a quoted FTS phrase, unlike the LIKE path's
  escape handling — documented divergence, no live data contains backslashes).
- **LIKE fallback** when the query has fewer than 3 Unicode code points (`[...text].length < 3`;
  trigram minimum: verified `"RE"`/`"R"` return zero
  rows — using FTS there would silently break short-query semantics; 320 live symbols are
  <3 chars and 1–2-char queries are legitimate). Fallback is the existing predicate verbatim.
  Consequence: 1–2-char searches keep today's ~40–125 ms cost. Accepted explicitly (§10.2);
  the alternative (FTS prefix tricks) changes semantics.
- **Empty text:** unchanged — no text predicate (category/family gate at `:905`).
- Everything else byte-identical: category/family/cursor/F2-`EXISTS` conditions, both LEFT
  JOINs, `ORDER BY canonical_id ASC` (FTS rowid order is **not** used; no relevance ranking —
  §10.5), `LIMIT limit+1`, result mapping. The FTS subquery is a pure `WHERE` conjunct, so
  pagination/lookahead semantics cannot shift.

### 5.4 Availability detection and fallback safety

- At repository construction (or first search), feature-detect:
  `SELECT name FROM sqlite_master WHERE type='table' AND name='canonical_instruments_fts'`.
  Absent → LIKE path for all queries + one structured warning log. Search must never fail
  because the index is missing (this is also what makes rollback §5.5 code-safe).
- **Runtime MATCH errors:** if the FTS `MATCH` execution throws (syntax/corruption/tokenizer
  issue), catch it, fall back to the LIKE predicate for that query, and emit a rate-limited
  warning log (once per process per error kind). Search correctness outranks index health;
  a broken FTS index must degrade to today's behavior, never to an error response.
- Integrity check runs **lazily on first FTS search** (not at startup — avoids startup cost):
  `INSERT INTO canonical_instruments_fts(canonical_instruments_fts, rank) VALUES('integrity-check', 1)`
  — the `rank=1` form is **required** for external-content tables (without it SQLite only
  checks internal consistency and misses content/index desync; verified by deliberate-desync
  probe 2026-12-12: no-rank check passed on a desynced index, rank=1 threw). Throws on
  corruption → log + fall back to LIKE for the process lifetime (do not fail
  startup or searches). Measure cost on copy (§9) before enabling.

### 5.5 Migration and rollback

- **Forward:** one Drizzle migration `0015` (§5.1 SQL), hand-written SQL (virtual table +
  triggers + `rebuild` backfill) with `-->` statement-breakpoint formatting consistent with
  drizzle migrations (0011 precedent); `rebuild` runs inside the migration transaction
  context used by the runner. Applies on fresh DBs and on copies of
  the live DB (gate §9). No `schema.ts` table definition (virtual tables are migration-owned,
  `0011` precedent); add a comment in `schema.ts` near `canonicalInstruments` pointing at the
  migration so future readers find the triggers.
- **Rollback:** `DROP TRIGGER …` (×3) + `DROP TABLE canonical_instruments_fts;` — dropping
  the virtual table also removes its shadow tables; source table
  untouched, no data loss (index is derived). Code needs no change to roll back (feature
  detection falls back to LIKE), but the clean rollback is still: revert code + drop objects,
  or drop objects alone (code tolerates absence). Never `DELETE` from the content table as a
  "rollback".

## 6. Performance verification method (gate before merge)

On a **copy** of the live DB (never the live DB itself), in the implementation task:

1. Apply `0015`; record wall time of migration (incl. `rebuild`) and resulting DB size delta
   (trigram index size for 99,641 rows — owner decision §10.4 needs this number).
2. `EXPLAIN QUERY PLAN` for the FTS-path search: must show FTS index usage
   (`USING VIRTUAL TABLE` / MATCH-driven rowid lookup), not a scan of `canonical_instruments`.
3. Timing harness (same queries as §1.2): RELIANCE, no-match, short-query fallback; FTS path
   must be ≪ LIKE path (in-memory prior: MATCH <1 ms vs 125 ms no-match LIKE).
4. **Refresh-overhead measurement:** time a bulk upsert of ~99k canonicals (the apply-loop
   shape, `apply.ts:564` per-row upserts in one transaction) with triggers present vs absent
   on the copy. Prior (in-memory, synthetic, this session): insert 99,641 rows with trigram
   triggers **2.9 s**, update-all **3.3 s**, `rebuild` **0.4 s**, MATCH **<1 ms**. On-disk WAL
   will differ; the gate is "refresh overhead is a small single-digit percentage of the ~90 s
   apply" — if the copy measurement contradicts this, stop and revisit (e.g. deferred rebuild
   after bulk apply) before merging.
5. Result-set equality: FTS-path vs LIKE-path result sets identical for the §7 corpus
   (modulo the documented §2.1 divergence).

## 7. Correctness parity test matrix

Dual-run tests (FTS path vs LIKE path on the same fixture DB) in the implementation task;
existing suites `tests/mcp/catalog-search.test.ts` + catalog-search API tests must pass
unchanged. Minimum corpus:

| # | Case | Expected |
|---|---|---|
| 1 | Substring mid-word (`RELIA`, `LIAN`) | Match (both paths) |
| 2 | Case: upper / lower / mixed query vs stored | Match (both paths) |
| 3 | Literal `%` in query (`A%B`) | Literal match only; no wildcard broadening |
| 4 | Literal `_` in query (`B_C`) | Literal match only |
| 5 | Backslash in query | Literal match |
| 6 | Non-ASCII measured case (stored `CAFÉ` U+00C9; queries `CAFÉ` U+00C9 / `café` U+00E9 / `CAFE`) | `CAFÉ` matches both paths; `café` (U+00E9) matches **FTS only** (broader trigram folding, §2.1 divergence, asserted explicitly); `CAFE` matches neither |
| 7 | Empty text + category | No text predicate; category results (unchanged) |
| 8 | 1-char and 2-char queries (`R`, `RE`) | LIKE fallback; results identical to today |
| 9 | Exactly 3 chars (`REL`) | FTS path; identical results |
| 10 | Punctuation in `identity_key` (`ISIN:INE…`, `\|NSE\|`) | Substring match across separators |
| 11 | Multiword `display_name` phrase (`NIFTY 50`) | Substring match |
| 12 | Quote char in query (`a"b`) | No error; literal-or-empty result, no crash |
| 13 | No-match query | Empty result, fast (§6.3) |
| 14 | `includeUnmapped` true/false × text | F2 visibility identical on both paths |
| 15 | Category + family (`UNKNOWN` and named) × text | Identical filtering |
| 16 | Cursor pagination (`afterCanonicalId`) across pages × text | Stable `canonical_id` order, no dupes/gaps, `limit+1` lookahead intact |
| 17 | FTS table absent (dropped) | LIKE fallback, identical results, warning logged |
| 18 | Write-path sync: insert/update/delete canonical → search reflects change immediately (triggers) | No stale/missing hits |

## 8. Bun SQLite FTS5 / trigram availability

**Verified on this build in this session** (correcting the study's **[UNVERIFIED]**):
Bun 1.4.5 (Windows x64), SQLite 3.54.1, `PRAGMA compile_options` includes `ENABLE_FTS5`;
in-memory `CREATE VIRTUAL TABLE … tokenize='trigram'` succeeds; quoted-phrase MATCH verified
for substring/case/`%`/`_`/unicode; <3-char phrases return zero rows (no error); unquoted `%`
errors as expected. Caveat: this verifies *this* machine/build. The implementation task must
re-verify on the target DB copy (§6) — if trigram is unavailable there, Option A is unavailable
and Option D (keep LIKE) applies. No custom SQLite build is in scope.

## 9. Risks

- **Trigger overhead on refresh bulk writes** (~90k+ row upserts/run via per-row Drizzle
  upserts): in-memory prior +2.9 s insert / +3.3 s update-all per 99,641 rows (§6.4) — small
  vs ~90 s apply, but must be confirmed on-disk on a copy before merge. `UPDATE OF` scoping
  (§5.1) keeps taxonomy-link-only writes free of FTS work.
- **Index size:** trigram indexes are larger than token indexes; 99,641 rows × 3 columns —
  measure delta on copy (§6.1); owner accepts or rejects (§10.4).
- **MATCH injection:** user text enters MATCH only as a quoted, quote-doubled phrase parameter
  (bound parameter, never string-interpolated SQL). Parity case #12 guards this.
- **Silent drift** if a future table-rebuild drops triggers: mitigated by the `0011`-style
  migration NOTE (§5.1) + startup integrity check (§5.4) + write-path test #18.
- **Short-query cliff:** 1–2-char searches stay on the slow LIKE path (§5.3). Accepted
  explicitly; revisit only with a semantics-preserving design.

## 10. Owner decisions (2026-12-12)

1. **Non-ASCII folding (§2.1): DECIDED 2026-12-12 — REJECT broader Unicode folding for now.**
   Preserve the existing SQLite `lower()` search contract. Trigram's broader folding
   (U+00C9 ↔ U+00E9) is an observable semantics change, and the <3-char LIKE fallback could
   then produce different case-matching behaviour from longer FTS queries. Reconsider only
   with a deliberate product-level decision and broader Unicode tests. (Supersedes the
   earlier acceptance, which was based on an erroneous probe.)
2. **<3-char fallback: DECIDED — keep LIKE fallback** for 1–2-char queries (~40–125 ms
   accepted).
3. **Refresh overhead budget: DECIDED — maximum 5% of baseline refresh/apply time**,
   measured on a DB copy (§6.4). Exceeding the budget is a hard stop gate for Option A.
4. **Index size: DECIDED — defer** until the on-disk measurement (§6.1) exists; accept or
   reject then.
5. **Ordering: DECIDED — preserve `canonical_id` order; no relevance ranking.**
6. **Broad-query mitigation: DECIDED 2026-12-12 — DEFER FTS entirely.** Do not accept the
   broad-query regression (Appendix B: `NSE|CASH` 190–311 ms FTS vs 22–40 ms LIKE), and do
   not introduce an unproven count pre-pass or hybrid heuristic. Current LIKE performance
   is acceptable. Revisit FTS only when a design preserves broad-query performance and
   ordering. (This supersedes items 3–4 as implementation gates: with FTS deferred, the
   5% overhead budget and index-size acceptance are moot until a future design is proposed.)

Implementation remains unauthorized until separate approval; FTS must still
pass its on-disk performance and index-size gates (§6).

## Appendix — measurement method

Read-only `bun:sqlite` against `data/markethub.sqlite` (2026-12-12): `EXPLAIN QUERY PLAN` for
the production-shaped search (RELIANCE pattern + F2 `EXISTS` + `LIMIT 101`); timed SELECTs
(3 reps) for RELIANCE / no-match / short queries with and without the `EXISTS` conjunct;
data probes (non-ASCII count via `GLOB`, `%`/`_` symbol count, <3-char symbol count, rowid
presence, existing triggers/indexes via `sqlite_master`). FTS/trigram checks and the
insert/update/rebuild benchmark ran against `:memory:` databases with synthetic rows — priors
for §6, not substitutes for the on-copy gate. No writes to the live DB were performed.

## Appendix B — reproducible copy benchmark (2026-12-12, corrected)

Method: `VACUUM INTO` copy of the live DB (99,641 canonicals); FTS table + triggers created
on the copy only; timings are medians of 5 (search) / 3 (overhead) runs on this machine
(Bun 1.4.5, SQLite 3.54.1). Reproduction scripts were run from the operator tmp dir
(`fts-measure.ts`, `fts-repro.ts`, `fts-repro2.ts`, `fts-broad.ts`); key SQL:

```sql
-- LIKE baseline (production shape, F2 EXISTS composed)
SELECT canonical_id FROM canonical_instruments
WHERE (lower(canonical_symbol) LIKE lower(?) ESCAPE '\' OR lower(display_name) LIKE lower(?) ESCAPE '\'
       OR lower(identity_key) LIKE lower(?) ESCAPE '\')
  AND EXISTS (SELECT 1 FROM provider_instrument_mappings m
              WHERE m.canonical_id = canonical_instruments.canonical_id AND m.valid_to IS NULL)
ORDER BY canonical_id ASC LIMIT 101;
-- EXPLAIN: SCAN canonical_instruments USING INDEX sqlite_autoindex_canonical_instruments_1
--          SEARCH m EXISTS USING INDEX provider_mappings_canonical_idx

-- FTS path (qualified rowid, quoted-phrase MATCH)
SELECT canonical_id FROM canonical_instruments
WHERE canonical_instruments.rowid IN
        (SELECT rowid FROM canonical_instruments_fts WHERE canonical_instruments_fts MATCH ?)
  AND EXISTS (SELECT 1 FROM provider_instrument_mappings m
              WHERE m.canonical_id = canonical_instruments.canonical_id AND m.valid_to IS NULL)
ORDER BY canonical_id ASC LIMIT 101;
-- EXPLAIN: SEARCH canonical_instruments USING INTEGER PRIMARY KEY (rowid=?)
--          LIST SUBQUERY 1 / SCAN canonical_instruments_fts VIRTUAL TABLE INDEX 0:M3
--          SEARCH m EXISTS ... / USE TEMP B-TREE FOR ORDER BY
```

Measured results (medians):

| Query | LIKE | FTS | Notes |
|---|---|---|---|
| `RELIANCE` | 53.6 ms | 3.3 ms | selective |
| `FINNIFTY` | 34.9 ms | 5.1 ms | selective |
| `ZZZQQQ` (no match) | 193.7 ms | 0.1 ms | selective |
| `INE585B01010` | 149.4 ms | 2.8 ms | selective |
| `NIFTY` (broad) | 32.3 ms | 51.8 ms | FTS slower (full match set + sort) |
| `NSE\|CASH` (broad) | 39.7 ms | 311.4 ms (repro: 190–220 ms) | **regression**: 75,308 MATCH rows materialized + TEMP B-TREE sort before LIMIT; LIKE short-circuits on ordered scan |

- Parity battery (15 queries incl. `%`, `_`, `|`, `:`, unicode): ordered result sets
  **identical** FTS vs LIKE on every case.
- Backfill `rebuild`: 1.6 s. Index size delta: **+48.5 MB** (dbstat: fts_data 45.4 MB +
  docsize 1.2 MB) on a 340 MB DB (+14%).
- Integrity-check (`rank=1`): 632 ms one-time (lazy first search).
- Trigger overhead, **without** `WHEN` (original §5.1 design): 0.0566 ms/row →
  **5.09 s per 90k-row refresh = 5.66% of a ~90 s apply — FAILS the §10.3 5% gate.**
- Trigger overhead, **with** `WHEN` (corrected §5.1): 0.06 s per 90k unchanged-value
  upserts = **0.07% — passes**; changed-value rows still pay delete+insert (bounded by
  changed-row count, not refresh size).
- Broad-query regression mitigation options (owner decision): accept slower broad
  separator queries (rare user pattern; selective queries dominate), or hybrid guard
  (e.g. FTS only when estimated matches are small — requires a count pre-pass that itself
  scans the match set), or defer FTS (current LIKE 24–194 ms acceptable at today's scale).

**Status remains STOP/DEFERRED** pending: owner re-decision on §10.1 (non-ASCII folding,
corrected facts), broad-query mitigation choice, and re-audit of this appendix. The
existing LIKE implementation stays untouched.

# Mapping History & Child Lifecycle — v11 Plan (FINAL, FROZEN)

> **Status:** **FROZEN — final design plan.** Planning loop stopped by explicit user direction on 2026-12-02.  
> **Not implementation authorization by itself;** implementation proceeds only under explicit user authorization and bounded scope below.  
> **No code, tests, database schema, migrations, configuration, dependencies, lockfiles, provider activation, commits, or pushes were changed for this plan.**  
> **Preserves:** v7 (`docs/MAPPING_HISTORY_AND_CHILD_LIFECYCLE_V7_PLAN.md`), v8 (`docs/MAPPING_HISTORY_AND_CHILD_LIFECYCLE_V8_PLAN.md`), v9 (`docs/MAPPING_HISTORY_AND_CHILD_LIFECYCLE_V9_PLAN.md`), v10 (`docs/MAPPING_HISTORY_AND_CHILD_LIFECYCLE_V10_PLAN.md`).  
> **Baseline:** `develop` @ `82cd60b3686c8892006c4e4b89bfa5afbbd2ecce`, Bun 1.4.5, SQLite 3.54.1, drizzle-orm 0.45.4, drizzle-kit 0.31.11.  
> **Date:** 2026-12-02 (planning artifact; frozen 2026-12-02).

## Frozen implementation mandate

- **All eight blocking findings from the v11 audit (`opencode/iceman-free`, `ses_dcd02cb13ffemHXKEjFD5mFHdS`) are mandatory implementation acceptance criteria.** None may be ignored or silently waived.
- **Next phase:** bounded implementation, **Workstream A only** (provider mapping history). **Workstream B remains untouched** until A is implemented, tested, and independently reviewed.
- Resolve outstanding A findings in implementation and tests. Preserve existing work and follow repository authorization rules. **No commit or push without explicit approval.**

## 0. Boundary and honesty

- This document is a **design revision**. It does not claim the plan is gap-free and does not guarantee that no unknown gaps exist.
- v10 independent audit (`opencode/iceman-free`, `ses_dcd1441b1ffeApHdQoy7hMszzk`, 2026-12-02) returned **NOT READY AS WRITTEN** for both workstreams (close). The 6 blocking findings and non-blocking items are addressed in §1 and corresponding sections below.
- Contradictions found in v7/v8/v9/v10 are listed in §1 and resolved by v11 rules.
- Implementation requires explicit approval, then Workstream A implementation + independent A audit, then Workstream B implementation + independent B audit.
- Design gate remains: **confirm trusted source for authorized mapping-transition descriptors; no inference from 2× ratio alone; no auto-transitions.**

## 1. Contradictions / gaps resolved

| ID | Source | Issue | v11 resolution |
|---|---|---|---|
| A-v7-1 | v7 audit | `upsertMapping` return/action ambiguous; `transitioned` conflicted with separate transition op | A1: `upsertMapping` returns `action: inserted|refreshed|reactivated` only; never transitions. `transitionMapping` only transition op. Prepared apply separation mandatory. |
| A-v7-2 | v7 audit | `runMigrations` no sqlite handle; `$client` not assumed | A2: backward-compatible overload receives explicit `sqlite: Database`; if 0008 pending and sqlite unavailable, refuse before applying anything. |
| A-v7-3 | v7 audit | `valid_from` NOT NULL + backfill risky under "no hand-edit" | A3: complete SQLite rebuild migration; `COALESCE(valid_from,created_at)`; reviewed/generated SQL acceptable; no hand-edit generated snapshots; pinned verification gate. |
| A-v7-4 | v7 audit | Interface delta not fully specified | A4: complete interface/implementation/caller matrix with exact signatures, filters, ordering, ownership, and compatibility checklist. |
| A-v7-5 | v7 audit | Reconciliation current-row semantics incomplete | A5: exact row-state matrix for ACTIVE/REMOVED/INACTIVE/UNKNOWN present/absent; `examined` counts all current rows in exact scope. |
| B-v7-1 | v7 audit | Child "close safe + UNKNOWN+durable token" not child-owned | B1: child never writes/clears parent `app_meta` ownership token; child reports `UNOBSERVED_TXN_SETTLEMENT`; parent moves ownership to UNKNOWN and retains durable token. |
| B-v7-2 | v7 audit | Outcome contract inconsistent end-to-end | B2: shared pinned `TxnSettledOutcome`/`PipelineSettledOutcome`; both pipeline outcome and terminal IPC carry `applyAttempted, committed, txnSettledOutcome, pipelineSettledOutcome`; `CatalogSyncResult` unchanged. |
| B-v7-3 | v7 audit | Shutdown/ack state machine underspecified | B4/B5: exact child states and per-state event table; pipeline child does not exit on shutdown during active run; explicit ack-complete schema. |
| A-v8-1 | v8 audit | A1.1/A5.2 REMOVED-present contradiction (reactivation vs refresh) | A1.1/A5.2: REMOVED present in active set = same-canonical refresh path (current-row same-canonical) unless authorized transition applies; never close; never reopen closed history; status may become ACTIVE only through normal same-canonical write path. |
| A-v8-2 | v8 audit | Dangling `effectiveBoundary (A3)` / missing temporal precedence | A3-temporal: pinned `effectiveBoundary/effectiveCloseAt` precedence for refresh/reactivation/transition/reconciliation, trust rules, and no-backdating invariants. |
| B-v8-1 | v8 audit | B2 outcome contract not pinned (`*`, §9.3) | B2: exact enum values, exact booleans for every B2.3 row, exact IPC field names/types pinned. |
| B-v8-2 | v8 audit | B6 fenceRepository shape garbled | B6: keep existing positional signature; add options overload `{getGrantedGeneration,onSettled,onFence,onTxnBegin?,onTxnEnd?}`; return `FencedCatalogRepository = CatalogRepository & { waitForTxnSettled(): Promise<TxnSettledOutcome> }`; resolve semantics pinned. |
| B-v8-3 | v8 audit | Ack-complete IPC schema missing | B5: explicit `ackCompleteMessageSchema = z.object({type:z.literal("ack-complete"), runId})` added to parent union; validation/duplicate/wrong-run/late behavior pinned. |
| B-v9-1 | v9 tightening | `txnSettledMessageSchema` rename ambiguous | B2.4: pin rename to `txnSettledOutcome` field with pinned enum; update all callers/tests in same change. |
| B-v9-2 | v9 tightening | `waitForTxnSettled()` no-attempt scope ambiguous | B6.3: pin resolve semantics - last/current attempt outcome; if no attempt occurred, resolves `NOT_ATTEMPTED`; never rejects for normal settlement outcomes. |
| B-v9-3 | v9 tightening | Pre-apply failure terminal shape ambiguous | B2.3: pre-apply failure canonical terminal pinned as `error`; result-shaped terminal not used for pre-apply failures. |
| A-v10-1 | v10 audit | A2 preflight nullability ambiguous for pre-0008 `valid_from NULL` | A2.2: split checks - `valid_from` may be NULL pre-0008; if non-null must be parseable UTC ISO; `valid_to/created_at/updated_at` parseable as required; `COALESCE(valid_from,created_at)` must be parseable UTC ISO. NULL `valid_from` itself not invalid. |
| A-v10-2 | v10 audit | A3 rebuild txn/FK safety not pinned enough | A3.4: pin one approved path - normal Drizzle SQL migration in migrator transaction; mandatory pre-merge verification test on populated fixture/copy with `foreign_keys=ON` proving row/ID/metadata/FK/index integrity and no NULL `valid_from`; no `PRAGMA foreign_keys=OFF`. If verification fails, stop and escalate for audited alternative (no silent fallback). |
| A-v10-3 | v10 audit | A4/A6 interface/caller compatibility migration not fully pinned | A4.3: explicit compatibility matrix + compile-time checklist for `upsertMapping({created})`, `getMapping`, `listMappingsByCanonicalId`, reconciliation callers/tests; pinned type locations. |
| B-v10-1 | v10 audit | `waitForTxnSettled()` lifecycle semantics ambiguous | B6.3: per-repo monotonic attempt tracker; exact behavior for before-first-attempt, in-flight, after-settle, sequential attempts; single terminal resolution per attempt; no rejection on normal outcomes. |
| B-v10-2 | v10 audit | Pre-apply failure terminal dual-shape under-pinned | B2.3: canonical terminal is `error` with pinned code; result-shaped terminal not used for pre-apply failures; manager normalizes any legacy/error path to `FAILED_PRE_APPLY`. |
| B-v10-3 | v10 audit | `fenceRepository` callback/type backward compat not guaranteed | B6.1/B6.4: overload/widen accepted `onSettled` param type so old literal unions still typecheck; type-level regression test required. |

## 2. Proven current behavior (verified, read-only)

| Area | Proven behavior | Evidence |
|---|---|---|
| Mapping schema | `provider_instrument_mappings` has `id` PK, `provider`, `native_identifier`, `canonical_id` FK restrict/cascade, `exchange?`, `segment?`, `native_symbol?`, `native_exchange_token?`, `status`, `source_meta_json?`, `provenance_json?`, `valid_from?`, `valid_to?`, `created_at`, `updated_at`; unique `(provider,native_identifier)`; indexes canonical/provider. | `packages/database/src/schema.ts:106-132` |
| Mapping contract | `providerInstrumentMappingSchema` has same fields; `status` `ACTIVE|INACTIVE|REMOVED|UNKNOWN`; `validFrom/validTo` optional datetime. | `packages/contracts/src/market.ts:178-197` |
| Catalog repo | `getMapping(provider,nativeIdentifier)` filters provider+nativeIdentifier only; `listMappingsByCanonicalId` no status/validity filter; `reconcileProviderMappings` selects only `status='ACTIVE'` in covered scope, sets REMOVED+validTo. | `packages/database/src/repositories/catalog.ts:82-89,214-273,345-355` |
| Catalog types | `CatalogRepositoryTx.upsertMapping` returns `{created:boolean}`; `reconcileProviderMappings` returns `{examined,removedNativeIdentifiers}`; `ProviderMappingReconciliationInput` has `provider,coverage,activeNativeIdentifiers,sourceVersion?,sourceObservedAt?,now`. | `packages/market-core/src/types.ts:98-130` |
| Apply | `applyCompleteProviderSnapshot` single atomic tx; phase 4 persists instruments, phase 5 derivatives, phase 6 mappings; `sourceMetaPatches` key `provider\0nativeIdentifier`; `normalizeMapping`; `resolveCanonicalId`; `MAPPING_UNKNOWN_CANONICAL`; `AMBIGUOUS_MAPPING`; merge `createdAt/sourceMeta`; `upsertMapping`. | `packages/market-core/src/sync/apply.ts:376-543` |
| Sync result | `CatalogSyncResult` has no `applyAttempted`. `ProviderPipelineOutcome` has `applyAttempted`. | `packages/contracts/src/market.ts:289-310`, `packages/market-core/src/sync/refresh.ts:87-95` |
| IPC | `MAX_IPC_MESSAGE_BYTES=65536`; parent union `refresh|cancel|ping|shutdown|txn-granted|txn-refused`; child union `ready|pong|progress|txn-starting|txn-settled|result|cancelled|error`; no `ack-complete`; result has `status,counts,sourceVersion?,conflicts?,error?,generation?`. | `apps/api/src/catalog-refresh-ipc.ts:19-198` |
| Child pipeline | `fenceRepository` positional `(base,sqlite,getGrantedGeneration,onSettled,onFence)` returns `CatalogRepository`; terminal send + `Bun.sleep(10)` + exit; `fail()` sends error only; `shutdown` exits immediately; cancel aborts+rejects grants. | `apps/api/src/catalog-refresh-child-pipeline.ts:84-356` |
| Manager | `onIpc` resolves matching waiters; `waitForMessage` immediate reject; onExit/proc.exited 75ms; `runOne` owns lifecycle; `cancel`; `shutdown`; `mode handshake|pipeline`; finally sends shutdown. No explicit state machine/`settleOnce`. | `apps/api/src/catalog-refresh-child-manager.ts:34,296-665` |
| Cancellation | Post-apply abort can be converted to CANCELLED in refresh/child paths; executor hardcodes `applyAttempted:true` for result. | `packages/market-core/src/sync/refresh.ts:477-527`, `apps/api/src/catalog-refresh-child-pipeline.ts:281-283`, `apps/api/src/index.ts:361-374` |
| Migrations | `runMigrations(db,migrationsFolder)` checks folder exists then `migrate(db,{migrationsFolder})`; no sqlite handle. Drizzle bun-sqlite sync migrator (0.45.4) creates `__drizzle_migrations` if missing, reads last row by `created_at DESC LIMIT 1`, runs `BEGIN`/`COMMIT`/`ROLLBACK`, applies pending migrations where `folderMillis > lastDbMigration.created_at`. `readMigrationFiles` reads `meta/_journal.json` and splits SQL by `--> statement-breakpoint`. | `packages/database/src/index.ts:69-74`, `packages/database/node_modules/drizzle-orm/bun-sqlite/migrator.js`, `.../sqlite-core/dialect.js:643-690`, `.../migrator.js:1-34` |
| Data baseline | 131,571 ACTIVE (`valid_to IS NULL`) + 2,636 REMOVED (`valid_to` set); 2,636 keys only-REMOVED; 0 duplicate-current. | User-provided verified baseline; implementation must re-verify read-only before migration. |

## 3. Workstream A — Provider mapping history (v11)

### A1. Unambiguous write APIs

#### A1.1 `upsertMapping` (same-canonical only)

**Purpose:** initial insertion, same-canonical refresh, same-canonical reactivation. **Never** performs canonical-identity transition.

**Signature (TxRepo / CatalogRepositoryTx):**
```ts
upsertMapping(mapping: ProviderInstrumentMapping, ctx: MappingWriteContext): Promise<UpsertMappingResult>
```

**`MappingWriteContext`** (minimum, pinned in `packages/market-core/src/types.ts`):
```ts
{
  now: string;                 // UTC ISO, observation/write time
  importTimestamp: string;     // UTC ISO, effective boundary candidate per A3-temporal precedence
  sourceMetaPatch?: Record<string, unknown>;
  provenancePatch?: Partial<Provenance>;
}
```

**`UpsertMappingResult`** (discriminated, no redundant `created`, pinned in `packages/market-core/src/types.ts`):
```ts
| { action: "inserted"; mapping: ProviderInstrumentMapping }
| { action: "refreshed"; mapping: ProviderInstrumentMapping }
| { action: "reactivated"; mapping: ProviderInstrumentMapping }
```

**Rules:**
- Lookup current row by `(provider,nativeIdentifier) WHERE valid_to IS NULL`.
- **No current row, no latest row:** `inserted`. Set `valid_from=effectiveBoundary` (A3-temporal), `valid_to=NULL`, `created_at=ctx.now`, `updated_at=ctx.now`.
- **Current row exists, same `canonicalId`:** `refreshed` in place. Preserve `valid_from`, `created_at`; set `updated_at=ctx.now`; merge `sourceMeta` only same-canonical; merge provenance same-canonical; update mutable fields from incoming (`status`, `exchange`, `segment`, `nativeSymbol`, `nativeExchangeToken`, `sourceMeta`, `provenance`, `updatedAt`). This applies regardless of current row status (ACTIVE/INACTIVE/REMOVED/UNKNOWN) as long as it is the current row and same canonical. Incoming `status` is authoritative for the refreshed current row (`status = incoming.status`).
- **No current row, latest row exists, same `canonicalId`:** `reactivated`. Insert new row: new `id`, `valid_from=effectiveBoundary` (A3-temporal), `valid_to=NULL`, `created_at=ctx.now`, `updated_at=ctx.now`, `status = incoming.status ?? "ACTIVE"`, `nativeSymbol/nativeExchangeToken` from incoming, `sourceMeta` from incoming + preserved reconciliation keys only if same canonical, provenance from incoming + reactivation note. Never reopen closed row.
- **Current row exists, different `canonicalId`:** **reject** `MAPPING_TRANSITION_REQUIRED`. Never transition.
- **No current row, latest row exists, different `canonicalId`:** **reject** `MAPPING_TRANSITION_REQUIRED` unless an explicit authorized transition is supplied through `transitionMapping`/prepared apply op. Never auto-transition.
- Closed history immutable.

#### A1.2 `transitionMapping` (only canonical transition op)

**Signature:**
```ts
transitionMapping(input: TransitionMappingInput): Promise<TransitionMappingResult>
```

**`TransitionMappingInput`** (pinned in `packages/market-core/src/types.ts`):
```ts
{
  transition: AuthorizedMappingTransition; // A5
  incomingMapping: ProviderInstrumentMapping; // normalized, resolved to new canonical
  now: string; // UTC ISO
  sourceMetaPatch?: Record<string, unknown>;
}
```

**`TransitionMappingResult`** (pinned in `packages/market-core/src/types.ts`):
```ts
| { action: "transitioned"; mapping: ProviderInstrumentMapping; closedPrevious?: ProviderInstrumentMapping }
| { action: "already_applied"; mapping: ProviderInstrumentMapping; transitionId: string }
```

**Rules:**
- Only operation permitted to transition provider-native identifier to another canonical identity.
- Validate expected previous identity, target identity, effective time, transition evidence, dual evidence (A5).
- Validate batch contains exactly one matching mapping for the key; resolved canonical == `newCanonicalId`.
- If current row exists and same canonical as target and same stored `transitionId` + same evidence hash/payload: `already_applied`.
- If current row exists and different canonical: close current at `effectiveAt` (`valid_to=effectiveAt`, preserve status/history as closed row; do not mutate other historical fields except close fields allowed by schema), insert new current `valid_from=effectiveAt`, `valid_to=NULL`, new id, `created_at=now`, `updated_at=now`, status from incoming, provenance includes transition evidence, sourceMeta built per A7 (no old-canonical leakage). Atomic in same tx.
- If no current row but latest exists: allow only when interval ordering and explicit evidence validate; never reopen/rewrite closed row; insert new current only.
- If evidence differs for same `transitionId`: fail closed `TRANSITION_EVIDENCE_CONFLICT`.
- Same-canonical no-op transition request: reject `TRANSITION_NOT_REQUIRED`.
- Persist `provider_mapping_transitions` row in same tx with unique `(provider,native_identifier,transition_id)`.

#### A1.3 Prepared apply operation separation

`PreparedMappingWrite` (pinned in `packages/market-core/src/types.ts`):
```ts
| { kind: "upsert"; mapping: ProviderInstrumentMapping; ctx: MappingWriteContext }
| { kind: "transition"; input: TransitionMappingInput }
| { kind: "conflict"; conflict: SyncConflict }
```
Apply executes `upsertMapping` only for `kind==="upsert"` and `transitionMapping` only for `kind==="transition"`. No code path may transition through `upsertMapping`.

### A2. Migration pre-validation (0008)

#### A2.1 Signature / overload

Current: `runMigrations(db: MarketHubDb, migrationsFolder = defaultMigrationsFolder): void` (`packages/database/src/index.ts:69-74`).

v11 required backward-compatible shape:
```ts
export function runMigrations(db: MarketHubDb, migrationsFolder?: string): void;
export function runMigrations(db: MarketHubDb, opts: { migrationsFolder?: string; sqlite?: Database; preflight?: boolean }): void;
```
Rules:
- Existing callers passing `(db, migrationsFolder)` remain valid.
- Do **not** assume `db.$client`.
- If migration 0008 is pending and `sqlite` is unavailable, **refuse before applying anything** with `MIGRATION_0008_PREFLIGHT_CONNECTION_REQUIRED`.
- `preflight` defaults to `true`.
- Mechanical caller note: test helpers/openDatabase paths that may encounter pending 0008 must pass sqlite; `upsertMapping` `{created:boolean}` callers must be updated to v11 result shape.

#### A2.2 Preflight algorithm (read-only)

Before invoking Drizzle migrator:
1. Resolve migrations folder and read journal via `readMigrationFiles`/journal file; identify whether journal contains `0008_*` (exact tag from journal). Do not write.
2. Inspect `__drizzle_migrations` only when table exists: `SELECT name FROM sqlite_master WHERE type='table' AND name=?`.
3. Determine pending using pinned Drizzle behavior (v0.45.4): migrator considers migration pending when no lastDbMigration or `Number(lastDbMigration[2]) < migration.folderMillis`. Use same comparison against `SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1` when table exists. If table missing, all journal migrations are pending.
4. If 0008 not pending, skip 0008 preflight.
5. If 0008 pending, require `sqlite` handle; run read-only validation pass:
   - duplicate current candidates: `(provider,native_identifier) WHERE valid_to IS NULL` grouped count>1.
   - `valid_from` may be NULL pre-0008; **NULL `valid_from` itself is not invalid**. If `valid_from` is non-null, it must be parseable as UTC ISO expected by contract.
   - `valid_to`, `created_at`, `updated_at` must be parseable as UTC ISO expected by contract (and non-null where schema requires).
   - `COALESCE(valid_from, created_at)` must be parseable as UTC ISO and produce a valid start time.
   - `valid_to <= valid_from` is invalid when both are present/parseable.
   - invalid `status` not in `ACTIVE|INACTIVE|REMOVED|UNKNOWN`.
   - `canonical_id` not present in `canonical_instruments`.
6. Return/throw structured diagnostics identifying conflicting keys and invalid rows. No DB writes.
7. Only after preflight passes invoke `migrate(db,{migrationsFolder})`.

#### A2.3 Drizzle verification (pinned 0.45.4)

Proven from installed package:
- `readMigrationFiles` reads `meta/_journal.json`, loads `<tag>.sql`, splits by `--> statement-breakpoint`, hashes SQL sha256, uses `journalEntry.when` as `folderMillis`.
- `SQLiteSyncDialect.migrate` creates `__drizzle_migrations(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)` if missing, reads last row by `created_at DESC LIMIT 1`, then `BEGIN`; applies pending migrations where no last or `Number(lastDbMigration[2]) < migration.folderMillis`; inserts hash+folderMillis; `COMMIT`; on error `ROLLBACK` and throw.
- Bun-sqlite migrator calls `db.dialect.migrate(migrations, db.session, config)` synchronously.

v11 implications:
- Preflight must be read-only and must not insert into `__drizzle_migrations`.
- Pending detection must mirror `folderMillis > last.created_at` logic exactly.
- Migration 0008 runs inside Drizzle's migration transaction as one pending migration unit.

### A3. Migration rebuild (0008)

#### A3.1 Decision

v11 chooses `valid_from` **NOT NULL** after migration 0008. This requires a complete SQLite table rebuild because SQLite cannot alter column nullability in place.

#### A3.2 Rebuild contract

The migration must preserve all existing rows and columns. Copy expression:
```sql
COALESCE(valid_from, created_at) AS valid_from
```
Reject rows that cannot produce a valid start time in preflight (A2). Migration SQL must not silently invent invalid timestamps.

Rebuild must preserve: `id`, `provider`, `native_identifier`, `canonical_id`, `exchange`, `segment`, `native_symbol`, `native_exchange_token`, `status`, `source_meta_json`, `provenance_json`, `valid_to`, `created_at`, `updated_at`, and all row values. Preserve FK to `canonical_instruments(canonical_id)` with `ON DELETE RESTRICT ON UPDATE CASCADE`.

#### A3.3 Required 0008 shape (reviewed/generated SQL acceptable)

Expected operations (exact names may follow Drizzle generation but semantics required):
1. Preflight already passed (no writes).
2. Create new table `provider_instrument_mappings__new` with same columns, `valid_from TEXT NOT NULL`, `valid_to TEXT NULL`, same checks/constraints as needed.
3. `INSERT INTO provider_instrument_mappings__new (...) SELECT ..., COALESCE(valid_from, created_at), ... FROM provider_instrument_mappings`.
4. Drop old table.
5. Rename new table to `provider_instrument_mappings`.
6. Recreate indexes: `provider_mappings_canonical_idx`, `provider_mappings_provider_idx`, history index `provider_mappings_provider_native_valid_from_idx(provider,native_identifier,valid_from)`, partial unique `provider_mappings_provider_native_current_uq(provider,native_identifier) WHERE valid_to IS NULL`.
7. Do **not** recreate old `provider_mappings_provider_native_uq`.
8. Create `provider_mapping_transitions` table and unique index.

A reviewed SQL migration is acceptable; **do not hand-edit generated snapshots**. If Drizzle cannot express rebuild safely, use hand-reviewed SQL migration and regenerate snapshot/journal with pinned tooling.

#### A3.4 SQLite/Drizzle transaction & FK verification (pinned path)

- **Pinned path:** 0008 is a normal Drizzle SQL migration executed by the pinned bun-sqlite migrator in its normal transaction (`BEGIN/COMMIT/ROLLBACK` as proven in 0.45.4). No `PRAGMA foreign_keys=OFF`. No out-of-band migration step.
- **Mandatory pre-merge verification gate:** implementation must include a verification test that runs 0008 against a populated fixture/copy with `foreign_keys=ON` and asserts: row count preserved, IDs preserved, all columns/metadata/provenance/timestamps preserved, FK integrity preserved, required indexes/unique constraints present, no NULL `valid_from`, duplicate-current rows rejected. This gate is required before merge; it is not an optional runtime choice.
- **Failure rule:** if verification fails, implementation stops and escalates for an audited alternative; no silent fallback, no `PRAGMA foreign_keys=OFF` workaround.
- Preflight runs before migrator transaction and performs no writes.

#### A3.5 Migration tests

- No NULL `valid_from` remains.
- No mapping rows or metadata lost (row count, IDs, JSON payloads, timestamps preserved).
- Existing DBs and clean installs migrate correctly.
- Failed preflight changes nothing (including `__drizzle_migrations`).
- Duplicate current rows cannot bypass validation.
- Second current rejected by partial unique index after migration.
- FK behavior preserved.

### A3-temporal. Temporal precedence (pinned)

This subsection resolves the v8 dangling `effectiveBoundary (A3)` reference. It applies to refresh, reactivation, transition, and reconciliation.

#### A3-temporal.1 Definitions

- `effectiveBoundary`: the `valid_from` assigned to a newly inserted current mapping row (inserted/reactivated/transitioned new current).
- `effectiveCloseAt`: the `valid_to` assigned when closing a current mapping row.
- All timestamps are UTC ISO-8601 strings comparable lexicographically in the existing contract format.

#### A3-temporal.2 `effectiveBoundary` precedence

For **ordinary import refresh/reactivation/insert** (no authorized transition):
1. `batch.sourceObservedAt` if present and trusted by the import contract.
2. `reconciliation.now` / `runRecord.startedAt` (import observation boundary).
3. `ctx.now` (write time) only as last resort.

For **authorized transition**:
1. `transition.effectiveAt` (authoritative effective boundary). Must be present and valid.

For **reactivation** specifically: use the same ordinary-import precedence; never reuse old closed row `valid_from`; never backdate below the latest closed row's `valid_to` when that would violate interval ordering. If computed boundary <= latest `valid_to`, fail closed with `MAPPING_INTERVAL_INVALID` unless an authorized transition explicitly justifies the boundary.

#### A3-temporal.3 `effectiveCloseAt` precedence

For **reconciliation close**:
1. Trustworthy snapshot/effective timestamp from reconciliation input (`sourceObservedAt`/effective snapshot time) when explicitly trusted.
2. `reconciliation.now`.

For **authorized transition close**:
1. `transition.effectiveAt`.

#### A3-temporal.4 Invariants

- Never backdate over a newer version.
- Never set `valid_to <= valid_from`.
- Never reopen closed history.
- `valid_from` required non-null after migration 0008.
- If a computed boundary violates invariants, fail closed; do not silently clamp except where an explicit, audited rule says otherwise (none in v11).

### A4. Complete interface / implementation / caller matrix

#### A4.1 Interface matrix

| Interface / owner | Method | Return / contract | Notes |
|---|---|---|---|
| `CatalogRepository` (`packages/market-core/src/types.ts`) | `getMapping(provider,nativeIdentifier)` | `Promise<ProviderInstrumentMapping|null>` | Compatibility alias for `getCurrentMapping` (current any status). |
| `CatalogRepository` | `getCurrentMapping(provider,nativeIdentifier)` | `Promise<ProviderInstrumentMapping|null>` | `WHERE provider=? AND native_identifier=? AND valid_to IS NULL`. |
| `CatalogRepository` | `getCurrentActiveMapping(provider,nativeIdentifier)` | `Promise<ProviderInstrumentMapping|null>` | Current and `status='ACTIVE'`. |
| `CatalogRepository` | `getLatestMapping(provider,nativeIdentifier)` | `Promise<ProviderInstrumentMapping|null>` | `ORDER BY valid_from DESC, created_at DESC, id DESC LIMIT 1`. |
| `CatalogRepository` | `listMappingsByCanonicalId(canonicalId)` | `Promise<ProviderInstrumentMapping[]>` | **Current-only** (`valid_to IS NULL`), preserves old "current mapping" behavior; no historical rows. |
| `CatalogRepository` | `listMappingHistoryByCanonicalId(canonicalId)` | `Promise<ProviderInstrumentMapping[]>` | Explicit history; all rows for canonicalId ordered `valid_from DESC, created_at DESC, id DESC`. |
| `CatalogRepository` | `getCurrentMappingsBulk(provider,nativeIdentifiers[])` | `Promise<Map<string,ProviderInstrumentMapping>>` | Bulk current lookup; key normalized nativeIdentifier. Chunk by SQLite param limit. |
| `CatalogRepository` | `getLatestMappingsBulk(provider,nativeIdentifiers[])` | `Promise<Map<string,ProviderInstrumentMapping>>` | Bulk latest lookup; same chunking. |
| `CatalogRepositoryTx` | `getCurrentMapping`, `getCurrentActiveMapping`, `getLatestMapping` | as above | Tx-scoped reads. |
| `CatalogRepositoryTx` | `getCurrentMappingsBulk`, `getLatestMappingsBulk` | as above | Used by apply prefetch. |
| `CatalogRepositoryTx` | `upsertMapping(mapping,ctx)` | `Promise<UpsertMappingResult>` | A1.1; no transition. |
| `CatalogRepositoryTx` | `transitionMapping(input)` | `Promise<TransitionMappingResult>` | A1.2; only transition op. |
| `CatalogRepositoryTx` | `reconcileProviderMappings(input)` | `Promise<ProviderMappingReconciliationResult>` | A5 matrix. |
| `SqliteCatalogRepository` | all `CatalogRepository` methods | concrete | `packages/database/src/repositories/catalog.ts`. |
| `TxRepo` | all `CatalogRepositoryTx` methods | concrete | same file. |
| Contracts / market-core types | `AuthorizedMappingTransition`, `TransitionMappingInput`, `TransitionMappingResult`, `UpsertMappingResult`, `MappingWriteContext`, `PreparedMappingWrite`, mapping conflict codes | typed | `packages/contracts/src/market.ts`, `packages/market-core/src/types.ts`. |

#### A4.2 Caller migration matrix

| Caller | Current use | v11 behavior | Test |
|---|---|---|---|
| `apps/api/src/on-demand-quote-service.ts` | `getMapping`/mapping status reason codes | Use `getCurrentActiveMapping` or current-only semantics; `MAPPING_NOT_FOUND` when no current; `MAPPING_INACTIVE` when current non-ACTIVE. | existing + updated reason-code tests |
| `apps/api/src/futures-chain-service.ts` | `listMappingsByCanonicalId` | Current-only; filter ACTIVE where required; no history. | futures chain tests |
| `apps/api/src/stream-supervisor.ts` | `listMappingsByCanonicalId` + ACTIVE filter | Current-only; must not select closed history. | stream supervisor tests |
| `apps/api/src/sensex-coverage.ts` | `listMappingsByCanonicalId` + ACTIVE filter | Current-only; must not select closed history. | sensex coverage tests |
| `packages/market-core/src/historical/service.ts` | mapping lookup | Current-only/active-only as appropriate; no historical leakage. | historical service tests |
| `packages/market-core/src/snapshots/service.ts` | mapping lookup | Current-only/active-only; preserve reason codes. | snapshot service tests |
| `packages/database/src/repositories/catalog.ts` `listDerivativeExpiries` | `status='ACTIVE'` only | Add `valid_to IS NULL AND status='ACTIVE'`; defensive join. | repo/expiry tests |
| `packages/market-core/src/sync/apply.ts` | `tx.getMapping`, `tx.upsertMapping`, reconciliation | Use prepared op + bulk prefetch + `upsertMapping`/`transitionMapping`; no per-row lookup. | apply/sync tests |
| `packages/database/src/repositories/catalog-mappers.ts` | mapping row mapping | Map `validFrom` as required after 0008; preserve all fields. | mapper tests |
| Tests/helpers calling `runMigrations` | `(db, migrationsFolder)` | Remain valid; helpers that may hit pending 0008 must pass sqlite. | migration/helper tests |

#### A4.3 Compatibility / compile-time checklist (pinned)

| Old API/shape | v11 disposition | Required action |
|---|---|---|
| `CatalogRepositoryTx.upsertMapping(mapping): Promise<{created:boolean}>` | **Atomic signature change** | Update interface, SqliteCatalogRepository/TxRepo, all callers/tests to `upsertMapping(mapping, ctx): Promise<UpsertMappingResult>`. No `{created}` compatibility adapter. |
| `CatalogRepository.getMapping` | **Compatibility alias retained** | Keep as alias for `getCurrentMapping` (current any status). Add explicit tests. |
| `CatalogRepository.listMappingsByCanonicalId` | **Semantic change, same name** | Current-only (`valid_to IS NULL`). Add guard test proving no historical rows returned. Add `listMappingHistoryByCanonicalId` for history. |
| `reconcileProviderMappings` input/result | **Behavioral change, same signature unless extended** | Implement A5 matrix; extend input only if needed for `excludeNativeIdentifiers` (pinned if added). Update tests. |
| `ProviderInstrumentMapping.validFrom` | **Required in output after 0008** | Update mappers/types/tests; pre-0008 rows backfilled. |

Compile-time checklist before merge: `rg -n "upsertMapping\("`, `rg -n "\{ created" packages/database/src/repositories/catalog.ts`, `rg -n "getMapping\("`, `rg -n "listMappingsByCanonicalId\("`, `rg -n "reconcileProviderMappings\("` - all call sites reviewed/updated; typecheck clean.

### A5. Reconciliation behavior (complete)

#### A5.1 Scope

Use exact in-scope coverage tuple and current-row predicate. Current row = `valid_to IS NULL`. Scope is determined by `ProviderMappingReconciliationInput.coverage` (exchange/segment/instrumentCategories) resolved through canonical/derivative scope as existing reconciliation does; do not widen scope.

#### A5.2 Row-state matrix

| Current mapping state | Present in validated snapshot active set | Absent from validated snapshot active set |
|---|---|---|
| `ACTIVE` | Do not close. Same-canonical refresh path (A1.1 current-row same-canonical) applies through normal mapping write path. | Set `status='REMOVED'`, set `valid_to=effectiveCloseAt`, `updated_at=now`; include in `removedNativeIdentifiers`. |
| `REMOVED` | Do not close. Same-canonical refresh path (A1.1 current-row same-canonical) applies unless an authorized transition applies; never reopen closed history; status may become ACTIVE only through normal same-canonical write path. | Keep `status='REMOVED'`; if `valid_to IS NULL` close interval with `valid_to=effectiveCloseAt`, `updated_at=now`; if already closed, no mutation. Include in `removedNativeIdentifiers` only when this run closes the interval; already-closed rows never included. |
| `INACTIVE` | Do not close. Same-canonical refresh path (A1.1 current-row same-canonical) applies through normal mapping write path. | Preserve `status='INACTIVE'`; close interval (`valid_to=effectiveCloseAt`, `updated_at=now`) if open. Include in `removedNativeIdentifiers` only when this run closes the interval. |
| `UNKNOWN` | Do not close. Same-canonical refresh path (A1.1 current-row same-canonical) applies through normal mapping write path. | Preserve `status='UNKNOWN'`; close interval (`valid_to=effectiveCloseAt`, `updated_at=now`) if open. Include in `removedNativeIdentifiers` only when this run closes the interval. |

#### A5.3 Counters / invariants

- `examined` counts every current row in the exact reconciliation scope, regardless of status.
- `removedNativeIdentifiers` contains native identifiers whose current row was closed/marked removed by this reconciliation run per matrix; already-closed historical rows never included.
- Closed historical rows (`valid_to IS NOT NULL`) must never be reconciled or mutated.
- Reappearing mappings must create or refresh the appropriate current version without reopening closed history.
- `effectiveCloseAt` follows A3-temporal.3; never backdate over a newer version; never set `valid_to <= valid_from`.
- `excludeNativeIdentifiers` (for transitioned keys in same tx) applied before closing.
- Preserve existing reconciliation metadata/provenance merge behavior unless explicitly changed by v11; any change must be documented and tested.

### A6. Bulk prefetch / no N+1

- Prepare mapping writes using **two bulk indexed lookups**: current mappings (`valid_to IS NULL`) and latest historical mappings (`ORDER BY valid_from DESC, created_at DESC, id DESC` per key).
- Build in-memory lookup maps keyed by normalized `(provider,nativeIdentifier)`.
- Do not execute `getMapping`/`getLatestMapping` once per imported row.
- Chunk key-restricted queries by SQLite parameter limit (safe chunk size documented in code/tests; e.g. <=900 params per IN clause, or temp-table strategy if selected - implementation must verify and test). Verify query counts and scale with import batch, not N+1.
- Prefetch also serves shared-derivative-field path / sourceMeta patch decisions where mapping identity is needed.

### A7. Metadata and caller gaps

- Metadata from previous canonical identity must never be copied into new identity during transition. `sourceMeta` preserved keys on same-canonical refresh: reconciliation metadata + `sourceMetaPatches`; dropped on transition. Provenance merged same-canonical; transition creates new provenance including transition evidence. `nativeSymbol/nativeExchangeToken` from incoming.
- Current-only migration required for: `on-demand-quote-service.ts`, `futures-chain-service.ts`, `stream-supervisor.ts`, `sensex-coverage.ts`, `listDerivativeExpiries()`.
- `listDerivativeExpiries()` must require `valid_to IS NULL AND status='ACTIVE'`.
- Old historical data remains intact.

### A8. Workstream A acceptance tests

Required coverage:
- Migration/backfill: no NULL `valid_from`, no row/metadata loss, clean install parity, failed preflight no writes, duplicate current cannot bypass.
- Duplicate detection: duplicate-current preflight, duplicate/conflicting batch keys.
- All mapping statuses: ACTIVE/INACTIVE/REMOVED/UNKNOWN current behavior.
- Refresh: same-canonical preserves `valid_from/created_at`; REMOVED-present in active set refreshes in place (no close, no reopen).
- Reactivation: same-canonical after closed history inserts new current; no reopen; boundary respects A3-temporal.
- Transition: authorized only, atomic close+insert, rollback, replay same id same evidence, different evidence rejected, unexplained mismatch fail-closed.
- Reconciliation: matrix above, no closed-history mutation, no backdate, exclude transitioned keys.
- Metadata isolation: no cross-identity sourceMeta/provenance leakage.
- Bulk query counts: no N+1; query count scales by chunks/batch, not rows.
- Every current consumer: on-demand quote, futures chain, stream supervisor, SENSEX coverage, historical, snapshots, derivative expiries.
- Guard test: `listMappingsByCanonicalId` preserves old current-only behavior after history introduced; historical rows only via explicit history API.

## 4. Workstream B — Child-process lifecycle (v11)

### B1. Ownership remains parent-owned

- Child has its own DB connection but **does not own** durable parent `app_meta` ownership token. Child must never write or clear that token.
- On unobserved transaction settlement: child reports `UNOBSERVED_TXN_SETTLEMENT`; parent moves ownership to `UNKNOWN` and retains durable token; normal settlement must not release permit; existing explicit recovery/fencing remains responsible for later recovery.
- Child must not voluntarily exit or close its DB while a transaction is in flight. If settlement cannot be confirmed, parent may perform bounded escalation; failure to observe exit remains fail-closed.
- Child cannot safely "close safe" by writing ownership token. It may only emit terminal protocol failure indicating unobserved settlement and exit non-success without DB writes outside tx; parent owns UNKNOWN transition.

### B2. Consistent end-to-end outcome contract (pinned)

#### B2.1 Shared types (pinned)

```ts
export type TxnSettledOutcome =
  | "NOT_ATTEMPTED"
  | "COMMITTED"
  | "ROLLED_BACK"
  | "FAILED"
  | "FENCED"
  | "UNOBSERVED";

export type PipelineSettledOutcome =
  | "COMMITTED"
  | "FAILED_PRE_APPLY"
  | "CANCELLED_BEFORE_APPLY"
  | "ROLLED_BACK"
  | "FENCED"
  | "UNOBSERVED_TXN_SETTLEMENT";
```

`TxnSettledOutcome.FAILED` is retained for compatibility with current txn-settled semantics and for transaction-attempt failures not classified as ROLLED_BACK/FENCED/UNOBSERVED; if no implementation path emits it, keep it reserved and test that it is handled defensively.

#### B2.2 Carried fields (pinned)

Both `ProviderPipelineOutcome` and child IPC terminal `result` must carry:
- `applyAttempted: boolean` — atomic apply actually entered.
- `committed: boolean` — actual SQLite transaction outcome committed.
- `txnSettledOutcome: TxnSettledOutcome` — transaction settlement outcome.
- `pipelineSettledOutcome: PipelineSettledOutcome` — pipeline-level outcome.

`ProviderPipelineOutcome.cancelled` may be retained for backward compatibility but must be derived from `pipelineSettledOutcome === "CANCELLED_BEFORE_APPLY"`; it is not a source of truth.

`txn-settled` child message carries `txnSettledOutcome: TxnSettledOutcome` (+ `generation` as today). Child manager/executor/refresh owner propagate same semantics. `CatalogSyncResult` unchanged.

#### B2.3 Outcome mapping table (pinned)

| Scenario | applyAttempted | committed | txnSettledOutcome | pipelineSettledOutcome | Terminal IPC | Parent ownership |
|---|---:|---:|---|---|---|---|
| Pre-apply failure (download/parse/validate/grant refused before apply) | false | false | NOT_ATTEMPTED | FAILED_PRE_APPLY | `error` terminal with failure code (canonical). Result-shaped terminal not used for pre-apply failures. | normal failure handling; no UNKNOWN unless unobserved settlement |
| Pre-apply cancellation | false | false | NOT_ATTEMPTED | CANCELLED_BEFORE_APPLY | `cancelled` | no commit; no UNKNOWN |
| Apply committed (any committed CatalogSyncResult status) | true | true | COMMITTED | COMMITTED | `result` | normal settled |
| Apply rolled back | true | false | ROLLED_BACK | ROLLED_BACK | `result` (not cancelled) | no commit; no UNKNOWN |
| Generation fence rejected apply before commit | true | false | FENCED | FENCED | `result` fenced (not cancelled) | fenced; no UNKNOWN |
| Transaction attempt failed (not rolled back/fenced/unobserved) | true | false | FAILED | ROLLED_BACK | `result` (not cancelled) unless protocol requires `error`; manager normalizes to non-committed failure | no commit; no UNKNOWN |
| Unobserved settlement | true | false | UNOBSERVED | UNOBSERVED_TXN_SETTLEMENT | `error` terminal with code `UNOBSERVED_TXN_SETTLEMENT` (pinned) | **UNKNOWN + retain durable token** |

Notes:
- `applyAttempted=true` means the atomic apply/transaction path was entered. For fence-before-commit after entry, it is `true`.
- `committed` represents actual SQLite transaction commit outcome only.
- Post-commit abort never changes a COMMITTED row to cancelled.
- Manager/parent must normalize any pre-apply failure path to `FAILED_PRE_APPLY`.

#### B2.4 IPC schema additions (pinned)

`resultMessageSchema` adds:
```ts
applyAttempted: z.boolean(),
committed: z.boolean(),
txnSettledOutcome: z.enum(["NOT_ATTEMPTED","COMMITTED","ROLLED_BACK","FAILED","FENCED","UNOBSERVED"]),
pipelineSettledOutcome: z.enum(["COMMITTED","FAILED_PRE_APPLY","CANCELLED_BEFORE_APPLY","ROLLED_BACK","FENCED","UNOBSERVED_TXN_SETTLEMENT"])
```

`txnSettledMessageSchema` is pinned to:
```ts
export const txnSettledMessageSchema = z.object({
  type: z.literal("txn-settled"),
  runId,
  txnSettledOutcome: z.enum(["NOT_ATTEMPTED","COMMITTED","ROLLED_BACK","FAILED","FENCED","UNOBSERVED"]),
  generation: z.number().int().nonnegative().optional()
});
```
This renames `outcome` to `txnSettledOutcome`; update all callers/tests in the same change.

### B3. Post-commit cancellation

- Audit and correct all cancellation checks in `refresh.ts`, `apply.ts`, `child-pipeline.ts`, manager/executor.
- Signal after committed apply must never convert outcome to `CANCELLED`.
- DB transaction outcome authoritative: before apply CANCELLED; apply committed => actual committed pipeline result; rolled back => failure; generation fence rejected => FENCED; settlement not observed => UNOBSERVED_TXN_SETTLEMENT.
- `index.ts` executor must not hardcode `applyAttempted:true`.

### B4. Child state machine

States (exact):
- `IDLE_BEFORE_RUN`
- `RUNNING`
- `TERMINAL_SENT_AWAITING_ACK`
- `ACKED_EXITING`
- `FAILED_EXITING`

#### B4.1 State/event table

| State | shutdown | cancel | ack-complete | ack timeout | txn-refused | txn-settled/fence | terminal send |
|---|---|---|---|---|---|---|---|
| `IDLE_BEFORE_RUN` | exit cleanly (handshake behavior preserved separately) | ignore/nack as applicable | ignore/reject wrong-run | n/a | n/a | n/a | n/a |
| `RUNNING` | request controlled cancellation; **do not exit**; no shutdown-as-ack-substitute | abort/cancel; if pre-apply may emit cancelled; if txn in flight wait settlement | ignore (no terminal accepted) | n/a | fail run as protocol/grant refusal; emit terminal per rules | update txn barrier; on fence follow fence rules | send terminal once -> `TERMINAL_SENT_AWAITING_ACK` |
| `TERMINAL_SENT_AWAITING_ACK` | **do not exit**; record shutdown requested; still wait for ack/timeout path | no-op for already-terminal run except internal cleanup | validate runId -> close DB after txn barrier safe -> `ACKED_EXITING` | bounded timeout -> protocol failure/non-success; if txn unsettled follow B1/B7 -> `FAILED_EXITING` | n/a | must not bypass txn barrier | impossible (single terminal) |
| `ACKED_EXITING` | no-op | no-op | ignore duplicate | n/a | n/a | n/a | n/a |
| `FAILED_EXITING` | no-op | no-op | ignore | n/a | n/a | n/a | n/a |

Pipeline child must not exit on `shutdown` during active run. Handshake child remains separate with existing ready/ping/pong/shutdown behavior unchanged.

### B5. Acknowledgement and manager sequence

#### B5.1 Ack-complete IPC schema (pinned)

Add to parent->child union (`apps/api/src/catalog-refresh-ipc.ts`):
```ts
export const ackCompleteMessageSchema = z.object({
  type: z.literal("ack-complete"),
  runId
});
```
Include in `parentMessageSchema` discriminated union. `MAX_IPC_MESSAGE_BYTES` remains 65536 (message is small).

#### B5.2 Ack behavior (pinned)

- Ack confirms terminal receipt, not business success.
- Parent validates terminal message and exact run ID before accepting.
- Parent accepts only first valid terminal.
- Parent sends `ack-complete` exactly once for the accepted terminal.
- Child validates `ack-complete.runId === activeRunId`; wrong-run rejected/recorded as protocol diagnostic, ignored for state transition.
- Duplicate `ack-complete` for same run after ack accepted: ignored.
- Late `ack-complete` after settled: ignored.
- Ack timeout: `ACK_TIMEOUT_MS = 5_000` (bounded constant; no new config surface unless explicitly approved later).
- **Ack-send failure:** if ack send throws or IPC channel is closed, treat as protocol failure; do not mark acked; enter FAILED_EXITING/protocol-failure path; parent escalates per B7.

#### B5.3 Production pipeline sequence

1. Validate terminal message and exact run ID.
2. Accept only first valid terminal.
3. Send `ack-complete` exactly once.
4. Wait for child exit observation.
5. Settle ownership.
6. Release manager slot.

Rules:
- Clean pipeline exit without accepted terminal remains failure.
- Late terminal must never convert settled run into success.
- One idempotent `settleRun` path.
- Preserve existing bounded exit-observation safety behavior; do not remove 75ms mechanism without deterministic evidence it is unnecessary, especially for handshake compatibility.
- **Pipeline mode:** manager sends `ack-complete` (not shutdown) on accepted terminal; shutdown/cancel escalation only per B7; never send shutdown as ack substitute.

### B6. Transaction lifecycle signalling / fenceRepository (pinned)

- `txn-starting` currently means transaction requested, not SQLite entered transaction. Document and keep this distinction.
- Extend `fenceRepository` with backward-compatible signatures.

#### B6.1 Signatures (pinned)

Existing positional signature (kept):
```ts
export function fenceRepository(
  base: CatalogRepository,
  sqlite: Database,
  getGrantedGeneration: () => number | null,
  onSettled: (outcome: TxnSettledOutcome | "COMMITTED" | "ROLLED_BACK" | "FENCED") => void,
  onFence: (generation: number) => void
): FencedCatalogRepository
```

Options overload (added):
```ts
export function fenceRepository(
  base: CatalogRepository,
  sqlite: Database,
  opts: {
    getGrantedGeneration: () => number | null;
    onSettled: (outcome: TxnSettledOutcome) => void;
    onFence: (generation: number) => void;
    onTxnBegin?: () => void;
    onTxnEnd?: (outcome: TxnSettledOutcome) => void;
  }
): FencedCatalogRepository
```

Compatibility rule: the positional `onSettled` parameter type must accept the legacy literal union `"COMMITTED" | "ROLLED_BACK" | "FENCED"` so existing typed callers/tests still compile; implementation may widen internally to `TxnSettledOutcome`.

#### B6.2 Return type (pinned)

```ts
export type FencedCatalogRepository = CatalogRepository & {
  waitForTxnSettled(): Promise<TxnSettledOutcome>;
};
```

#### B6.3 Semantics (pinned)

- `txnInFlight` tracked conservatively before `base.transaction` call; cleared in `finally`.
- `onTxnBegin` fires before `base.transaction` call (if provided).
- `onTxnEnd` fires in `finally` with final `TxnSettledOutcome` (if provided), exactly once per attempt.
- `onSettled` fires in same `finally` as `onTxnEnd` with same outcome; preserved for legacy callers.
- **Monotonic attempt tracker:** each `transaction()` call increments an attempt sequence. `waitForTxnSettled()` resolves with the final `TxnSettledOutcome` of the most recently started attempt.
  - **Before first attempt:** returns a promise that resolves when the first attempt settles; if the fenced repo is retired/closed with no attempt ever started, resolves `NOT_ATTEMPTED`.
  - **In-flight attempt:** resolves when that attempt settles.
  - **After settle:** resolves immediately with that attempt's final outcome.
  - **Sequential attempts:** each attempt has its own terminal resolution; `waitForTxnSettled()` follows the most recently started attempt.
  - Never rejects for normal settlement outcomes.
- No shutdown or child-exit path may bypass this barrier.
- Test both legacy and lifecycle-aware `fenceRepository` signatures.

#### B6.4 Type-level regression test (required)

Add a compile-time/type test proving existing positional callers with `onSettled: (outcome: "COMMITTED" | "ROLLED_BACK" | "FENCED") => void` still typecheck.

### B7. Failure and timeout ownership

| Scenario | Parent behavior | Ownership/token |
|---|---|---|
| No terminal, no transaction attempt | protocol/startup failure; bounded exit observation/escalation | no UNKNOWN from unobserved txn; normal failure rules |
| Terminal accepted, ack sent, exit delayed | wait bounded exit observation; escalate if needed | do not release merely because acked/timeout elapsed; if exit unobserved fail closed |
| Transaction may be in flight, settlement delayed | wait txn settlement barrier bounded; no interrupt of SQLite txn | no release; if settlement unobserved -> UNKNOWN + retain durable token |
| Child reports `UNOBSERVED_TXN_SETTLEMENT` | mark UNKNOWN, retain durable token | **UNKNOWN + retain durable token** |
| Child exit observed with nonzero status | settle per outcome; if settlement known and safe follow existing rules | unobserved settlement still retains UNKNOWN+token |
| Child exit never observed | fail closed, bounded escalation already attempted | UNKNOWN + retain durable token; no second writer |

Parent must not release ownership merely because timeout elapsed or terminal acknowledged. Unobserved settlement retains UNKNOWN ownership and durable token even if ordinary nonzero-exit recovery would otherwise attempt release.

### B8. Workstream B acceptance tests

- Handshake regression.
- Normal acknowledgement and exit.
- Missing, duplicate, delayed, wrong-run, late acknowledgements.
- Missing terminal with clean exit.
- Cancellation before, during, after apply.
- Commit and rollback propagation.
- Fencing.
- Unobserved transaction settlement.
- Forced termination and retained ownership.
- Manager queue and shutdown idempotence.
- Legacy and lifecycle-aware fence-repository behavior.
- IPC schema tests for ack-complete and pinned result/txn-settled fields.
- Type-level regression for legacy `fenceRepository` `onSettled` callback.

## 5. Diagrams

### 5.1 Migration 0008 flow

```mermaid
flowchart TD
  A[runMigrations called] --> B{opts.sqlite provided?}
  B -->|no| C[Read journal + __drizzle_migrations if exists]
  B -->|yes| C
  C --> D{0008 pending?}
  D -->|no| M[migrate(db,{migrationsFolder})]
  D -->|yes| E{sqlite handle available?}
  E -->|no| F[FAIL: MIGRATION_0008_PREFLIGHT_CONNECTION_REQUIRED; no writes]
  E -->|yes| G[Read-only validation pass]
  G --> H{valid?}
  H -->|no| I[Structured diagnostics; no writes]
  H -->|yes| M
  M --> J[Drizzle applies pending migrations in migrator transaction]
  J --> K[0008 rebuild + indexes + transitions table]
  K --> V[Mandatory pre-merge verification gate on populated fixture/copy]
```

### 5.2 Mapping write decision

```mermaid
flowchart TD
  A[Prepared mapping op] --> B{kind}
  B -->|upsert| C[upsertMapping]
  B -->|transition| D[transitionMapping]
  B -->|conflict| E[emit SyncConflict]
  C --> F{current exists?}
  F -->|no| G{latest same canonical?}
  G -->|no latest| H[inserted]
  G -->|same canonical| I[reactivated - new row]
  G -->|different canonical| J[reject MAPPING_TRANSITION_REQUIRED]
  F -->|same canonical| K[refreshed in place - preserves valid_from/created_at]
  F -->|different canonical| J
  D --> L[validate evidence + expected previous + interval]
  L --> M[close current if present]
  M --> N[insert new current]
  N --> O[persist provider_mapping_transitions]
```

### 5.3 Child lifecycle / ownership

```mermaid
stateDiagram-v2
  [*] --> IDLE_BEFORE_RUN
  IDLE_BEFORE_RUN --> RUNNING: refresh accepted
  RUNNING --> TERMINAL_SENT_AWAITING_ACK: terminal sent once
  RUNNING --> FAILED_EXITING: unrecoverable pre-terminal failure
  TERMINAL_SENT_AWAITING_ACK --> ACKED_EXITING: ack-complete(valid runId)
  TERMINAL_SENT_AWAITING_ACK --> FAILED_EXITING: ack timeout / protocol failure
  ACKED_EXITING --> [*]: exit observed
  FAILED_EXITING --> [*]: exit observed/escalated
```

## 6. File / area impact matrix (planned, no changes made)

| Area | Planned files | Purpose |
|---|---|---|
| Contracts | `packages/contracts/src/market.ts` | transition input/result/conflict types; mapping schema clarifications if needed |
| Market-core types | `packages/market-core/src/types.ts` | repo/tx interfaces, reconciliation input/result, prepared op types, outcome types, mapping write context/result |
| DB schema/migration | `packages/database/src/schema.ts`, `packages/database/drizzle/0008_*`, snapshot/journal | mapping history, transitions table, partial unique/current index |
| DB repo | `packages/database/src/repositories/catalog.ts`, `catalog-mappers.ts` | new methods, bulk prefetch, reconciliation matrix, transition/upsert separation |
| DB migration runner | `packages/database/src/index.ts` | backward-compatible preflight signature and 0008 validation |
| Sync/apply | `packages/market-core/src/sync/apply.ts` | prepared ops, bulk prefetch, no N+1, transition separation |
| Refresh/cancel | `packages/market-core/src/sync/refresh.ts` | post-commit cancellation correctness, outcome propagation |
| API child IPC | `apps/api/src/catalog-refresh-ipc.ts` | ack-complete schema, pinned result/txn-settled outcome fields |
| API child pipeline | `apps/api/src/catalog-refresh-child-pipeline.ts` | state machine, ack wait, no shutdown exit during active run, txn barrier, FencedCatalogRepository |
| API child manager | `apps/api/src/catalog-refresh-child-manager.ts` | ack send, settleRun, exit observation, ownership handling |
| API executor/index | `apps/api/src/index.ts` | no hardcoded applyAttempted; UNKNOWN ownership on unobserved settlement |
| Callers | on-demand quote, futures chain, stream supervisor, sensex coverage, historical, snapshots | current-only semantics, reason codes, expiry filter |
| Tests | database/market-core/api tests listed in A8/B8 | acceptance gates |

## 7. Measurable acceptance gates

### A gate
- Migration 0008 preflight detects duplicates/invalid intervals; no writes on failure.
- Rebuild preserves rows/IDs/metadata; no NULL `valid_from`.
- Partial unique current index enforced; history index present.
- `upsertMapping` never transitions; `transitionMapping` only transition path.
- Reconciliation matrix passes for ACTIVE/REMOVED/INACTIVE/UNKNOWN present/absent, including REMOVED-present refresh-in-place.
- No N+1 mapping lookups in apply path (query-count test).
- All listed callers use current-only semantics; `listMappingsByCanonicalId` guard test passes.
- `typecheck`, targeted tests, full tests, build pass with exact commands/results recorded.

### B gate
- Ack-complete protocol implemented per pinned schema; first valid terminal only; ack once.
- Pipeline child never exits on shutdown during active run; handshake unchanged.
- `applyAttempted/committed/txnSettledOutcome/pipelineSettledOutcome` propagated end-to-end per B2.3; no hardcoded `applyAttempted`.
- Post-commit cancellation never converts committed apply to CANCELLED.
- Unobserved settlement => parent UNKNOWN + durable token retained; child never writes ownership token.
- Legacy and lifecycle-aware `fenceRepository` signatures pass, including type-level regression.
- `typecheck`, targeted tests, full tests, build pass with exact commands/results recorded.

## 8. Required independent audit evidence

- Workstream A: independent diff audit confirming no historical leakage, no silent reassignment, no cross-identity metadata merge, no scope widening, no N+1 regression, migration safety.
- Workstream B: independent diff audit confirming ack/state machine correctness, ownership invariants, no child ownership-token writes, no post-commit cancellation corruption, handshake regression absence.
- Final: exact command list and actual outputs for typecheck/tests/build; explicit statement of any not-run checks.

## 9. Unresolved questions (must be resolved before implementation approval)

1. **Trusted transition descriptor source**: which reviewed source/artifact is authoritative for `AuthorizedMappingTransition` descriptors? No ratio inference; no auto-transitions.
2. **SQLite parameter chunk size** for bulk prefetch: confirm safe limit and test.
3. **Reconciliation close timestamp source trust** when snapshot observed time untrusted: A3-temporal.3 gives precedence; implementation must pin which inputs are "trusted" in code.

## 10. Final boundary

v11 is a design revision only. No code, tests, database changes, migrations, provider activation, commits, or pushes. Implementation requires explicit approval and phase-wise independent audits.
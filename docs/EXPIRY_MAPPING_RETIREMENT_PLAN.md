# Expiry-Based Mapping Retirement Plan

> **Status:** Implemented 2026-12-11 - the deterministic rule is in place and WP3 is accepted on a database copy. No live apply, API start or database change is authorized by this document.
> **Scope:** the 44 remaining `AMBIGUOUS_MAPPING` conflicts found after the 130 reviewed Tech Mahindra transitions were supplied (reproduction on a DB copy, 2026-12-11). Provider token reuse after contract expiry.
> **Kept separate from:** the Upstox mapping-transition work (WP2-4, uncommitted) and the index taxonomy work. Do not mix this lifecycle fix into that implementation.

## 1. Evidence (read-only)

- After the 130 reviewed transitions, the reproduction still fails with **44 `AMBIGUOUS_MAPPING` errors** (plus shared-field warnings, which never trigger retirement).
- Example: `NSE_FO|47996` is stored ACTIVE against `NIFTY index option 2026-12-01 27300 CE`, while the current master reports `2027-01-12 24300 PE` for the same native identifier.
- The stored contract's expiry (`2026-12-01`) is **strictly before** the master snapshot date (2026-12-11): the contract expired and the exchange reused the identifier. This is not an identity change of a live instrument (the transition case), so a transition is the wrong tool.
- Upstox documents that `exchange_token` may be reused after expiry; `instrument_key` remains unique. The same reuse is *not* established for FYERS, so retirement must be provider-specific.

## 2. Rules (owner-approved)

1. **Exact collision only.** Retire an old mapping only when the same provider identifier (same provider, same native identifier, current row `valid_to IS NULL`) is being reused for a *different* incoming contract in the same snapshot. No retirement without an incoming row. **Identifier-type proof:** the native identifier must be proven to be the reused exchange token, not a stable instrument identity - the dry run shows the raw master `instrument_key`, raw `exchange_token` and the internal identifier for every candidate; no proof, no retirement.
2. **Verified expiry.** Retire only when the old contract's authoritative expiry (from `derivative_contracts.expiry_date` for the old canonical) is **strictly before** the master snapshot date. An expiry-day contract remains valid that day (`expiry_date = snapshot date` is NOT retired). Evidence must include the old contract's `contractSource` and `contractObservedAt`, and the incoming canonical must have a valid derivative-contract record with expiry on or after the snapshot date. Missing or untrusted evidence means `KEEP_CONFLICT`.
3. **Provider-specific.** Enable retirement only for providers (and identifier types) whose reuse behaviour is established and documented. Initial allowlist: **UPSTOX, NSE_FO only**. FYERS stays disabled until its reuse behaviour is established. The allowlist is explicit code configuration, not inferred.
4. **Atomic replacement.** In the same transaction: close the old mapping (`valid_to` set, history preserved), insert the new mapping, and record the reason (e.g. `source_meta_json` retirement reason `EXPIRED_TOKEN_REUSED`, old expiry, snapshot date). No partial state; rollback restores both. **Temporal boundary:** the old mapping's `valid_to` equals exactly the new mapping's `valid_from`, from one deterministic source timestamp, and must be later than the old mapping's `valid_from`; otherwise keep the conflict.
5. **No guesswork.** Never retire when: the old expiry is missing/unknown; the incoming row is absent; only `contractObservedAt` (or any shared-field) warnings exist; the old canonical is not a derivative; or the provider is not allowlisted. These stay ordinary conflicts.
6. **Dry run first.** Before any apply: enumerate **all 44** conflicts with the exact old/new mappings and the expiry evidence, on a DB copy, writing nothing.

## 3. Where it runs

- In the apply path (`applyBatchInTx`) where a mapping collision is detected today, before emitting `AMBIGUOUS_MAPPING`: evaluate the retirement rule; on success perform the atomic replacement and record it; otherwise emit the conflict exactly as now.
- No change to canonical identity, derivation, taxonomy or subscriptions.
- The retirement applies to the same provider's current mapping row only.

## 4. Dry-run deliverable (WP1)

A read-only command/mode that, on a DB copy and the current master:
- pins the master snapshot: SHA-256 of the master file, source version, provider, scope and snapshot date; lists all 44 collisions: `nativeIdentifier`, internal identifier provenance (raw `instrument_key`, raw `exchange_token`), old mapping row ID and `valid_from`, exact old/new canonical IDs, old canonical expiry + `contractSource` + `contractObservedAt`, new canonical expiry, provider, segment; the apply path revalidates these reviewed records and rejects any changed input;
- classifies each row as `WOULD_RETIRE` (all rules satisfied) or `KEEP_CONFLICT` with the failing rule;
- asserts: 44 rows, all old expiries strictly before the snapshot date, all provider UPSTOX/NSE_FO, no FYERS rows;
- writes nothing and is repeatable.

Owner reviews the 44 rows before any implementation of the apply path.

## 5. Tests (temp DBs only; NOT authorized)

- Exact collision: no retirement without an incoming row; no retirement when the identifier still resolves to the same contract.
- Expiry: strictly-before retires; expiry-day does not; missing expiry does not.
- Provider allowlist: UPSTOX retires; FYERS (disabled) still conflicts.
- Atomicity: forced failure after closing the old row rolls back both the close and the insert.
- History: the old mapping remains queryable with `valid_to` and the recorded reason; the new mapping is current.
- No guesswork: shared-field warnings alone never retire.
- Repeat execution: a second refresh after a successful one is a no-op (no new conflicts, no duplicate mappings).
- Dry run writes nothing; the apply changes only mappings/history for the listed rows.

## 6. Acceptance criteria

- The Upstox refresh completes with **0 `AMBIGUOUS_MAPPING`** (after both the 130 transitions and the 44 retirements).
- Exactly the 44 reviewed rows were retired, each with the recorded reason and preserved history; no FYERS mapping, canonical instrument, taxonomy link or subscription changed.
- A verified DB backup exists before the live apply; rollback restores the exact prior state.
- Full suite green; independent read-only audit of the change.

## 7. Prohibited

- Blanket cleanup across providers or segments; retirement outside the allowlist.
- Retirement based on name similarity, strike ratios, `contractObservedAt` or any fuzzy signal.
- Deleting mappings (close with `valid_to`, never delete).
- Mixing this fix into the uncommitted transition/taxonomy work.

## 8. Work packages (each independently testable; NOT authorized)

1. Read-only dry-run enumerator + review report for the 44 rows.
2. Apply-path retirement rule (allowlisted, expiry-verified, atomic, reason recorded) + tests.
3. End-to-end acceptance on a DB copy (transitions + retirement → refresh completes), then owner-authorized live apply and independent audit.

## 9. Revised retirement rule (owner-approved and implemented 2026-12-11; live apply NOT authorized)

The descriptor-gated approach is a bootstrap, not a permanent mechanism: one deterministic lifecycle rule inside the existing transactional mapping process replaces per-cycle descriptor files. A mapping can be retired only when **all** conditions hold; any failed or uncertain condition means `KEEP_CONFLICT`:

1. Exact collision: same provider and native identifier, different incoming canonical.
2. Provider and segment explicitly allowlisted: `UPSTOX` / `NSE_FO`.
3. Verified complete master snapshot, with its actual SHA-256 and snapshot date.
4. Old derivative expiry strictly before the snapshot date.
5. Old contract absent from the complete master, checked by **exact contract identity** - underlying, expiry, strike and option type - never canonical ID strings and never name similarity.
6. Incoming contract present, valid and independently verified.
7. Raw `instrument_key` and `exchange_token` relationships rechecked during apply.
8. Old mapping closure and new mapping insertion happen atomically, with full audit history.

**Mandatory safeguards (hard requirements for plan and tests):**
- **Absence** is decided on the complete contract identity (underlying, expiry, strike, option type), never on canonical ID strings or name similarity.
- **Completeness** requires download integrity, successful decompression, full JSON parsing and importer validation before absence may be treated as evidence. A complete download is not automatically a complete snapshot.

**Testing strategy:** the original 44 cases become permanent regression fixtures and must all qualify; the 130 Tech Mahindra cases must all remain conflicts for expiry retirement; add incomplete-master, omitted-row, expiry-day, missing-evidence, FYERS and rollback tests; the dry run reports every proposed retirement and its evidence.

The descriptor is now a bootstrap/oracle only; the deterministic rule is implemented, audited READY and accepted on a DB copy.

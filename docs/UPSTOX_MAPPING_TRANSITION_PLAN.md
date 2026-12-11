# Upstox Mapping Transition Plan (post-split strike reuse)

> **Status:** Proposed 2026-12-11 - documentation only. No code, mapping, transition or database change is authorized by this document.
> **Scope:** the 130 `AMBIGUOUS_MAPPING` errors that block the live Upstox catalogue refresh, and the 65,537 `contractObservedAt` warnings. FYERS is unaffected.

## 1. Evidence (read-only investigation, 2026-12-08..11)

- The live Upstox refresh fails closed with **130 `AMBIGUOUS_MAPPING` errors**. Every one is the same underlying (**Tech Mahindra**, ISIN `INE669C01036`), across three expiries (56 + 50 + 24), where the stored Upstox mapping is ACTIVE against the **pre-split** strike (e.g. `2040 CE`) while the current master reports the **post-split** strike (`1020 CE`) for the same native identifier (`NSE_FO|45970`), expiry, option type and ISIN. Every observed pair is exactly halved - a 1:2 split with reused native identifiers.
- Stored mappings date from the last successful refresh (2026-11-27); all 131 Upstox rows for this ISIN are ACTIVE with no history of the post-split contracts.
- Separately, **65,537 `DERIVATIVE_SHARED_FIELD_CONFLICT` warnings** (severity WARNING): `contractObservedAt` differs between the stored canonical value and the provider master. They do not block on their own; the transaction rolls back because of the 130 errors.
- The transition mechanism exists (AD-027): `reconciliation.transitions` -> `transitionMapping`, recorded in `provider_mapping_transitions`. **No production caller supplies transitions today** - only tests do.

## 2. Descriptor file + operator command vs re-keying

| Option | What it does | Assessment |
|---|---|---|
| **A. Reviewed descriptor + operator command** (recommended) | A reviewed file lists the 130 transitions; a command records them; the refresh consumes them | Uses the existing AD-027 mechanism; preserves canonical identity and all history; reversible by deleting unconsumed rows / restoring the backup |
| B. Re-keying (rewrite canonical IDs to the post-split strikes) | Migration rewrites derivative IDs, mappings, candles, notes, subscriptions | Destroys the pre/post-split distinction, touches many tables (0009-scale), needs its own migration + audit; the split is a provider event, not an identity error |

**Recommendation: A.** Re-keying is rejected unless A proves unworkable.

## 3. Handling all 130 Tech Mahindra conflicts

1. Generate the descriptor from the current Upstox master and the stored mappings (read-only): for each conflicting native identifier, `oldCanonicalId` (stored), `newCanonicalId` (computed from the master row), ISIN, expiry, old/new strike.
2. Review every row (130/130), not a sample. Validation rules:
   - each `nativeIdentifier` exists and is currently ACTIVE against `oldCanonicalId`;
   - `newCanonicalId` is exactly what the current master derives for that row;
   - same ISIN, expiry and option type; `oldStrike = 2 x newStrike` (the split ratio is verified per row, never assumed);
   - no duplicate native identifiers, no duplicates of `(old, new)`, no transitions for other providers;
   - `old != new`.
3. Descriptor shape (external, versioned, checksummed, never in the public repo):
   `{"version":1,"provider":"UPSTOX","generatedAt":...,"sourceVersion":...,"transitions":[{"transitionId":"sha256:...","nativeIdentifier":"NSE_FO|45970","oldCanonicalId":"...","newCanonicalId":"...","effectiveAt":"...","evidence":{"isin":"INE669C01036","expiry":"2026-12-29","optionType":"CE","oldStrike":"2040","newStrike":"1020"}}]}`.
4. Operator command (`bun run db:apply-mapping-transitions <file> [--apply]`): validates the descriptor and the DB state, then - only with `--apply` - inserts the rows into `provider_mapping_transitions` in one transaction and records provenance in `app_meta` (version, checksum, source, applied_at, result). Default is a dry run. The command never edits `provider_instrument_mappings` or `canonical_instruments`.
5. Refresh consumption: the child selects transitions whose `nativeIdentifier` currently maps to `oldCanonicalId` (so consumed transitions stop matching after the refresh - no consumed flag is needed) and passes them in `reconciliation.transitions`. The existing apply validation (`newCanonicalId` must equal the target derived from the master) stays in force.

## 4. The 65,537 `contractObservedAt` warnings

Separate work package inside this plan:
1. Reproduce on a DB copy and classify **all** warnings (not just the sample): count by shared field; confirm whether every one is `contractObservedAt`.
2. Decide the semantics: `contractObservedAt` is an observation timestamp, not contract identity. Options: (a) update the canonical value when the provider value is newer, (b) keep the first value and stop warning, (c) keep warning. Decide with evidence, not by assumption.
3. Implement the chosen behaviour with tests; no change to contract identity or mappings.

**WP4 outcome (implemented, WP2–WP4 work packages):** reproduced on a DB copy with the real master (137,960 rows; `sourceObservedAt` = master file time). All 65,537 `DERIVATIVE_SHARED_FIELD_CONFLICT` warnings classified by shared field: `contractObservedAt` 43,450; `quantityFreeze` 10,344; `tickSize` 5,991; `contractSource` 5,748; `lotSize` 4 — so `contractObservedAt` is the largest class but not the only one. **Decision: option (a) for `contractObservedAt` only** — it is an observation timestamp (provider master observed-at time), not a contract term or identity; every refresh legitimately produces a newer value, so preserve-first warned on ~every derivative every refresh while the canonical value stayed stale forever. The canonical value now advances to the newest observation (max of canonical/provider) and never warns; an older provider observation never moves it backwards. The provider-reported value is still retained per-mapping in `derivativeAttributes`. All other shared fields keep preserve-first-and-warn semantics unchanged. No contract identity or mapping change. Post-change E2E on a DB copy: 22,087 warnings remain (tickSize 5,991; contractSource 5,748; quantityFreeze 10,344; lotSize 4), `contractObservedAt` warnings 0, and 43,537 derivative contracts advanced to the master observation time.

## 5. Dry run, validation, rollback, acceptance

- **Dry run:** descriptor validation + a simulated refresh on a DB copy; the output lists every transition and the expected post-state (130 mappings moved, 0 conflicts).
- **Backup:** before `--apply`, take a verified SQLite backup of `data/markethub.sqlite`.
- **Rollback:** (a) before consumption - delete the descriptor's transition rows by `transitionId`; (b) after consumption - restore the backup (the transitions are additive and the mappings were moved by the refresh transaction only).
- **Acceptance criteria:**
  - the next Upstox refresh is `COMPLETED` with **0 `AMBIGUOUS_MAPPING`** errors;
  - 130 mapping transitions recorded, one per native identifier, each matching its descriptor row;
  - the post-split canonical instruments/mappings exist and the pre-split mappings are closed with history preserved;
  - no other provider (FYERS) mapping changed; no subscription change;
  - the descriptor checksum and the applied result are recorded;
  - full suite green; independent read-only audit of the change.

## 6. Prohibited

- **No automatic remapping:** the split ratio, strike relation or name similarity must never trigger a mapping change.
- **No fuzzy matching** anywhere in the transition path.
- **No transitions without a reviewed descriptor row** (each row reviewed by the owner).
- No silent workaround (e.g. switching to FYERS-only).

## 7. Work packages (each independently testable; NOT authorized)

1. Descriptor generator (read-only, produces the 130 rows + a review report).
2. Descriptor validator + operator command (dry-run default, transactional apply, provenance).
3. Refresh consumption of pending transitions.
4. `contractObservedAt` investigation and treatment.
5. End-to-end acceptance on a DB copy, then live apply under owner authorization, then independent audit.

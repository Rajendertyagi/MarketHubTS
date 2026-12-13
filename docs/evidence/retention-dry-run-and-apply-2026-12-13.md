# Taxonomy evidence retention — dry-run and apply (2026-12-13)

> Sanitized operator record. Command: `bun run db:prune-taxonomy-evidence -- --db-path D:\Temp\MarketHubTS\data\markethub.sqlite`
> (dry-run), then the same with `--apply --confirm` after the backup below.
> API stopped (verified: 127.0.0.1:7070 not listening). No scope JSON, no
> credential or account values are reproduced here.

## Pre-apply backup (closed-folder)

- `markethub-backup-pre-retention-2026-12-13.sqlite` + key copy
  `markethub-backup-pre-retention-2026-12-13.key` (operator tmp folder).
- VACUUM INTO from the live DB; verified on the backup itself:
  integrity_check `ok`, foreign_key_check 0 violations, journal 15 entries,
  136 `catalog_sync_runs`, 1,227 `index_taxonomy_match_evidence` rows.
- Size 340,779,008 bytes; SHA-256 `B255C406F6497A973262D7CA81A1AC12038D9C798150CA6ABB0D4564831C6797`.

## Dry-run (before apply)

| Field | Value |
|---|---|
| candidateRunCount | 2 |
| totalEvidenceRows | 409 |
| latestEligibleKept | 4 |
| reconciliation issueCount (before/after) | 0 / 0 |
| reconciliationStop | false |
| rowsDeleted | 0 |

Candidates (superseded beyond K=2 per provider/source/scope tuple, zero
canonical references):

| Run (prefix) | Provider | Source | Evidence rows | Finished |
|---|---|---|---|---|
| `9243ac46…` | FYERS | FYERS_SYMBOL_MASTER | 131 | 2026-12-11T15:39:54.721Z |
| `c275fd6e…` | UPSTOX | UPSTOX_BOD_MASTER | 278 | 2026-12-11T11:17:27.242Z |

## Apply result

| Field | Value |
|---|---|
| rowsDeleted | 409 |
| runsPruned | 2 (the runs above) |
| batches | 2 |
| skippedReferencedDuringApply | none |
| reconciliation issueCount (before/after) | 0 / 0 |
| reconciliationStop | false |

## Post-apply verification (readonly)

- integrity_check `ok`, foreign_key_check 0 violations.
- `index_taxonomy_match_evidence`: 1,227 → 818 rows; 0 remaining for the pruned runs.
- `catalog_sync_runs`: still 136 rows — both pruned runs' rows kept as
  COMPLETED with `conflicts_json` preserved (178 / 182 bytes).
- Audit marker `taxonomy_evidence_retention_last_run` written (ruleVersion 1,
  keepPerTuple 2, rowsDeleted 409).

Recovery path: restore the backup above (database + key file).

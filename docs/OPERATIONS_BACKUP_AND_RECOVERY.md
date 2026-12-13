# Operations, Backup and Recovery

> **Status:** Confirmed operational requirements and target design; most capabilities not yet implemented.
> **Last updated:** 2026-11-16
> **Related:** [ARCHITECTURE.md](ARCHITECTURE.md), [ENGINEERING_STANDARDS.md](ENGINEERING_STANDARDS.md), [DATA_LIFECYCLE_AND_STORAGE.md](DATA_LIFECYCLE_AND_STORAGE.md), [WEBUI_AND_CONFIGURATION.md](WEBUI_AND_CONFIGURATION.md), [PROJECT_STATUS.md](PROJECT_STATUS.md)

## 1. Deployment model (confirmed)

- **Single local owner/application instance:** Windows-first, local-first, runs on the user’s PC. **Single-user means one local application owner, not one connected client.**
- **LAN access is required:** WebUI must be accessible to other devices on the user’s local network, and MCP must be accessible over LAN using HTTP (planned), so other applications, devices, and multiple MCP clients can connect to the same running application.
- **Client/UI form:** local browser-based WebUI is acceptable; a native desktop wrapper is optional (do not prematurely force either).
- **No cloud hosting. No public internet exposure. No application-level user login/authentication requirement.**
- Multiple MCP clients must work normally, sharing the same canonical data/services with client isolation.

## 2. Runtime operations

### 2.1 Startup and background behavior
- Configurable startup/background behavior via WebUI (planned).
- Application must start and operate using locally available data and non-broker sources even when no providers are connected.
- Provider connections established independently based on configuration and availability.

### 2.2 Shutdown and recovery
- **Graceful shutdown:** stop new work, complete/flush critical writes, close streams/clients, checkpoint/close DB safely, release resources.
- **Recovery:** tolerate restarts/crashes; preserve persisted catalog/data integrity; repopulate live in-memory state from provider streams after restart.
- Failed/incomplete catalog sync must never destroy previous valid catalog.

### 2.2a Migration 0012 FYERS master requirement (startup fail-closed)

- Migration `0012_fyers_index_repair` is a journal marker; the data repair runs as a TypeScript companion pass on startup (`repair0012` in `packages/database/src/index.ts`), marker-gated in `app_meta` and fail-closed.
- When contract-less stale FYERS index derivatives are present, FREE rows are reconstructed from the pinned FYERS symbol masters. The master directory is resolved from the `fyersMasterDir` option, then `MARKETHUB_FYERS_MASTER_DIR` (see `.env.example`), then the repo-relative default `data/fyers-masters/`. There is no developer-machine absolute fallback.
- If a required master file is missing, startup fails closed with `MIGRATION_0012_MASTER_MISSING` and no repair writes occur. Remedy: set `MARKETHUB_FYERS_MASTER_DIR` to the directory containing `fyers_NSE_FO.json` / `fyers_BSE_FO.json` (and the CM masters), or place the pinned masters in `data/fyers-masters/`, then restart. A hash mismatch likewise fails closed (`MIGRATION_0012_MASTER_HASH_MISMATCH`).
- The taxonomy seed import (`bun run db:seed-taxonomy`) resolves its path from an explicit argument, then `MARKETHUB_TAXONOMY_SEED_PATH`, then the repo-relative default `data/index-taxonomy-seed-v2.json`; a missing file fails closed.

### 2.2b Upstox tick resolution, 0012 merge semantics, and historical `conflicts_json`

**Upstox tick ambiguous-row resolution (committed, checksum-pinned, explicitly configured in production).**

- The owner-approved 243-row resolution for ambiguous Upstox tick rows (stored `1`, Upstox `derivativeAttributes.tickSize` 5 paise, FYERS `0.05`) is committed at `packages/database/resolutions/upstox-tick-ambiguous-resolution-v1.json` (version 1; internal checksum `sha256:30b2a26bb7a95d98e3ab418e076ad0926999a0e372566d2fa7b07ed27e4c05f0`, verified over the canonical payload without the checksum key). It is not under the gitignored `data/` directory and is never a developer-machine temp path.
- Production startup (`MARKETHUB_ENV=production` or `NODE_ENV=production`) requires explicit configuration via `MARKETHUB_UPSTOX_TICK_RESOLUTION_PATH` (see `.env.example`) pointing at that committed artifact when ambiguous rows remain and the tick correction marker has not yet been written. The env-configured file is additionally verified against the pinned checksum above. An unconfigured production startup with ambiguous rows fails closed (`UPSTOX_TICK_RESOLUTION_NOT_CONFIGURED`, no writes); a missing/mismatched artifact likewise fails closed before any correction writes. Once the correction marker exists, startup skips the pass and does not require the env var. A failed correction writes no marker, so the next startup retries it.
- The importer also emits a bounded, non-failing sanity warning when a normalized Upstox tick falls outside the plausible NSE/BSE tick set (`0.01, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 25, 50, 100` rupees); null/absent ticks are silent. Warnings are capped (20 retained) on the import report and logged as a bounded summary by the refresh pipeline; they never fail an import.

**0012 merge semantics (`repair0012`, COLLIDE merges).**

- Streaming subscriptions: when both the stale row and the survivor have a subscription, the survivor is explicitly reconciled before PK dedupe — `enabled` is the OR of both rows, `created_at` the earliest, `updated_at` the latest — so an enabled selection on either duplicate survives the merge. The stale row is then deduped as redundant.
- Historical sync configs: for the same interval on both rows, `enabled` is OR-merged, timestamps are earliest/latest, and each JSON setting (`date_range_json`, `schedule_json`, `provider_policy_json`) is merged as a JSON object (survivor wins conflicting keys, stale-only keys preserved; null takes the other side). Differing non-object JSON is a STOP with rollback, never a silent discard.
- Aliases/provenance: only exact duplicates (all alias fields including provenance equal) are deduped. Differing alias rows colliding on the unique tuple are merged into the survivor (provenance JSON-object merge as above, ACTIVE status preserved, earliest/latest timestamps) and counted as merged, not deduped; differing non-object provenance is a STOP with rollback. Identifier history follows the same exact-duplicate-only rule (differing non-authoritative rows move; differing authoritative rows STOP in preflight).
- Transition IDs: a deterministic `transition_id` recomputed from a remapped canonical pair that would collide with another row (or another recomputed id) is a STOP in preflight and in-transaction (`transition_id_collision` / `MIGRATION_0012_TRANSITION_ID_COLLISION`, rollback) — never a silent recompute, keep-old-id, or overwrite.

**Historical `catalog_sync_runs.conflicts_json` (stale IDs preserved, never a runtime reference).**

- `conflicts_json` is the diagnostic snapshot written when a sync run finished. Historical rows written before the 0012 merge contain canonical IDs that the merge later retired (measured on the live DB copy: 11,801 distinct stale IDs / 25,454 occurrences across 3 FYERS runs). Those strings are preserved verbatim forever: repair and correction passes (`repair0012`, the Upstox tick correction, the mapping-DA residue cleanup, the 0009 rewrite) never rewrite `conflicts_json`, and no runtime path resolves instruments, mappings, or subscriptions through it. It has no foreign key and does not cascade on canonical rewrites. Treat any ID found only inside historical `conflicts_json` as a historical label for that run's diagnostics, not as a live instrument reference; retention/cleanup of old run diagnostics is a separate, explicitly authorized maintenance decision (see `PENDING_OPTIMIZATION_ITEMS.md` item 3).

### 2.3 Diagnostics and observability
- Clear provider and system diagnostics (connection/auth/stream health, errors, limits, degradation, staleness, data availability).
- Logging and diagnostics configurable via WebUI (planned); logs must not contain credentials or sensitive tokens.
- Expose provider restrictions/limits clearly; never silently change user selections due to limits.

## 3. Security and sensitive data handling

- Broker API credentials and sensitive tokens must be handled responsibly: **never logged, never exposed through ordinary data APIs**.
- Credentials/tokens must **never be stored in plaintext**. M3 implements a portable encrypted store (AD-021): AES-256-GCM ciphertext in SQLite plus a 32-byte key file (`data/markethub.key`) beside the database. No OS credential store or native module is used. Non-secret provider settings (App ID, redirect URI, expiry metadata) are stored in the `provider_settings` SQLite table and are loaded on startup.
- LAN access is required and there is no application-level login/authentication system, but LAN reachability and the single-owner model do not by themselves establish that every LAN client is trusted or authorized for every operation. Safe exposure boundaries for sensitive data and operations must be defined and reviewed (without introducing an application-level login system or changing confirmed product scope); deployment/usage implications should be documented clearly in UI/docs (planned).
- MCP/REST interfaces must enforce input validation and avoid leaking secrets.

## 4. Backup and restore (confirmed requirements)

### 4.1 Scope
- Provide **full database backup and restore**.
- Design must account for the **complete database and any associated key material required to recover encrypted broker credentials** (and any other state required for full recovery).

### 4.2 Critical rule
- **A database-only copy must not be described as a successful full recovery** if required encryption keys or application state are missing. With M3's portable store, the backup unit is the closed data folder (database + key file). Copying both to another installation/OS preserves credentials; copying only the database does not. The accepted tradeoff is that anyone copying the whole folder can decrypt the credentials.

### 4.3 Restore validation
- Restore must be **tested on a clean installation**, not merely asserted from source code.
- Verification should confirm: application starts, configuration/state restored as designed, persisted data accessible, and encrypted broker credentials recoverable (when applicable).

### 4.4 Operational considerations (planned)
- User-initiated backup/restore from WebUI.
- Clear guidance on backup contents, storage location, and security of backup artifacts (may contain sensitive material depending on design).
- Integrity checks (e.g. SQLite integrity verification) as part of maintenance/recovery workflows.

## 5. Data integrity and maintenance

- SQLite WAL mode, foreign keys, controlled writes/transactions, prepared statements (planned), batched persistence where appropriate.
- Versioned migrations; safe application of schema changes.
- Periodic/on-demand integrity verification (planned).
- Retention/cleanup user-controlled and safely executed.

## 6. Network and access configuration

- Configurable LAN access and application address/bind settings via WebUI (planned).
- WebUI and MCP HTTP endpoints intended for local/LAN use only (no public internet exposure).
- Multi-client access supported; client isolation required.

## 7. Current implementation status

- **Implemented:** API graceful shutdown handlers (SIGINT/SIGTERM) stopping the supervisor and realtime hub before closing the server and DB; DB open with WAL/foreign_keys/NORMAL/busy_timeout and best-effort checkpoint on close; basic health diagnostics endpoint. **Implemented (M3):** portable encrypted credential storage with key file and explicit reset path. **Implemented (M4-D):** subscription persistence with durable generation; streaming drivers live since Stage G (locked mode retained for tests/no-provider compositions).
- **Implemented since this note was written:** MCP Streamable HTTP serving at `/mcp` (M6-A) with Host/Origin validation and LAN configuration/binding; M5 offline historical/snapshot local API/WebUI; M6-C activity inspection; Stage G streaming activation + M5 Phase 4B on-demand REST live for the tested scope. Physical second-device LAN verification is outside the revised M6 scope by user decision.
- **Not implemented:** configurable startup/background service behavior, LAN configuration UI, comprehensive diagnostics/logging UI, backup/restore, integrity maintenance workflows.

## 8. Risks and open items

- Credential storage is implemented (portable encrypted SQLite + key file). Backup/restore implementation and clean-install restore drills remain M9; a database-only backup is explicitly insufficient.
- LAN exposure without app-level auth requires careful documentation and safe defaults.
- Restore procedures must be proven on clean installs once implemented. See [OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md](OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md).

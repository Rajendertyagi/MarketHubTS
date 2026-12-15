# Auth P3 Residuals — Cleanup Plan

> **Status:** PLAN for independent audit. No implementation until the plan audit returns READY. Scope: the non-blocking P3 residuals tracked in `PROJECT_STATUS.md` §17 from the R1–R6 audits and follow-ups. Coding and auditing use different agents; each item lands test-first with targeted + full verification and CI green.

## Items

### P3-1 — Reset-gate sliver (FYERS + Upstox)

**Problem:** `resetLocalState()` releases the lifecycle gate when it returns, but the reset route then runs `credentials.reset()` (key rotation + row wipe). A login admitted in that sliver can persist a token after the wipe (encrypted under the pre-rotation key or resurrecting a credential).

**Fix:** hold each adapter's gate across the wipe via a leak-proof seam: `withLocalReset(fn)` on each adapter (increments the refcount, runs `fn` in `try/finally` that decrements — reopen is guaranteed even when cleanup or the wipe throws, including the 503-mapped path). The reset route runs: `withLocalReset` (both adapters, via registry) → cleanup → `credentials.reset()` → reopen in `finally`. The inner `resetLocalState` keeps its own refcount increment (count 2 during cleanup, 1 across the wipe) — never assign 0. Generation bump stays inside cleanup. Overlapping remove/reset refcounts remain correct (count returns to 0 only when the last holder releases).

**Tests:** deterministic interleaving — start reset (paused inside cleanup), attempt `completeAuth`/`setToken` (must be refused), release, assert no credential written after wipe **and re-admission works after completion** (count back to 0, fresh login succeeds); overlapping remove+reset keeps gate closed until both finish.

### P3-2 — Upstox status reset skipped on cleanup error

**Problem:** Upstox `resetLocalState` resets `this.status` after the `try/finally`; if cleanup throws, status reset is skipped and the registry swallows/logs nothing (now aggregates, but status stays stale).

**Fix:** move status reset into the `finally` (or a `catch` that resets then rethrows), so status is always cleared even when a delete fails. FYERS already resets inside its try — align Upstox.

**Tests:** forced delete failure → status still AUTH_REQUIRED-cleared, error still propagates to registry aggregation.

### P3-3 — Message-only busy errors map to 400

**Problem:** `isBusyError` in provider-routes accepts `CatalogWriteBusyError` instances and `CATALOG_WRITE_BUSY`/`SQLITE_BUSY` codes, but a duck-typed busy error carrying only the documented message ("Catalog refresh owns the database write lock…") falls through to 400 on the token/app-secret routes.

**Fix:** extend `isBusyError` with the documented message patterns (same regex family as `mapContentionError` in the coordinator: owns-the-write-lock / database is locked), keeping real validation errors at 400.

**Tests:** route-level: store throwing message-only busy → 503; validation error → still 400.

### P3-4 — Reset/remove overlap test

**Problem:** no test exercises reset overlapping remove (gate refcount under concurrency was verified by inspection only).

**Fix:** deterministic test: pause `remove()` mid-flight (paused logout), run reset, assert gate stays closed while both run, final state fully cleared (no credentials, AUTH_REQUIRED, no persistenceState), and a subsequent `startAuth` succeeds only after both finish.

## Invariants

- No protocol changes; no new endpoints; free-tier limits untouched.
- Fail-closed semantics preserved (busy-rejected reset still cancels nothing).
- Each item independently audited READY before the next; full suite + typechecks + CI green per item.

## Out of scope

- Scheduler P3 residuals and expired-availability decision (separate batches).

## Folded-in wording fix

The reset route's 503 message ("Credential reset aborted before wipe") can be false if `credentials.reset()` partially completed and threw. Soften to "credential reset failed; verify credential state" in the same route edit (plan-audit amendment).

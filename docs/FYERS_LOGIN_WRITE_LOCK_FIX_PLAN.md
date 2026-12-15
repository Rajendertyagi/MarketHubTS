# FYERS Login vs Catalog Write Lock — Fix Plan

> **Problem (owner-reported):** starting/completing FYERS login during a catalog refresh fails with `503 CATALOG_WRITE_BUSY` ("Catalog refresh owns the database write lock; retry shortly"). The owner should not have to wait for a background refresh to log in.

## Root cause

- Catalog refresh runs in a child process. At `txn-starting` the parent grants the write permit (`RELEASING → OWNED` after draining write scopes); the child then holds `BEGIN IMMEDIATE` for the reconcile transaction. Interactive writes fail fast while `OWNED`.
- FYERS `startAuth` (state create) and `completeAuth` (state consume + credential/settings writes) run inside an interactive write scope in `provider-routes.ts`, and the underlying stores also assert writable. So login is refused for the whole refresh transaction — even though login's network phases (redirect, code exchange) need no database write lock.
- `completeAuth` exchanges the single-use authorization code *inside* the scope, so the exchange cannot simply be retried after a busy failure.

## Fix design (decouple login from the catalog permit)

1. **Read-only state peek.** Add `peek(provider, hash)` to `ProviderAuthStateStore` (no write-guard assert; reads are safe during `OWNED`). `completeAuth` peeks instead of consuming first.
2. **Single-use preserved.** A successful peek immediately tombstones the hash in memory (replay rejected in-process); the durable consume happens in the persistence step. Error/missing-code paths also tombstone + consume, preserving today's semantics.
3. **Exchange immediately.** The authorization-code exchange (network, single-use, never retried) runs without needing the write permit.
4. **Persist with retry.** Post-exchange persistence (state consume, candidate-secret promotion, token set, expiry set) is one idempotent unit: tried synchronously first; on busy (`CATALOG_WRITE_BUSY`/`SQLITE_BUSY`) it retries in the background (500 ms interval, bounded attempts) until the permit frees. Login returns `AUTHENTICATED` right after exchange; persistence completes within the refresh duration. Non-busy persistence errors surface as `ERROR` exactly as today.
5. **`startAuth` memory fallback.** If the durable state create is busy, the state hash is kept in memory (same expiry) so the login redirect can proceed; peek checks memory first, then the durable store.
6. **Routes.** `auth/start` and `callback` no longer wrap the adapter in `runInteractiveWrite`; the adapter handles busy internally. All other provider writes (config, app-secret, token set, remove, reset) keep fail-fast `503` behavior.

## Invariants preserved

- OAuth state remains single-use (tombstone + durable consume); wrong/expired/replayed states never trigger a token exchange.
- The authorization code is exchanged exactly once, never retried.
- No credentials or secrets are logged; errors remain sanitized.
- Catalog refresh atomicity is unchanged (permit/drain/grant untouched); login persistence never writes during `OWNED` — it waits and retries.
- If the app restarts before deferred persistence completes, the login is lost and the user logs in again (documented tradeoff; FYERS tokens expire daily regardless).

## Follow-up hardening (post-audit interleaving)

Two further races were closed after the first audit rounds:

- **In-flight exchange vs remove/reset.** An OAuth exchange already in progress when `remove()` starts could finish afterward and queue persistence under the new generation. Fix: `completeAuth` captures the lifecycle generation at callback start and registers an in-flight exchange promise; `cancelPendingAuthPersist()` (used by `remove()` and reset) bumps the generation and awaits both the flush and the exchange; a stale callback refuses to persist or queue credentials. Deterministic test: pause the token exchange, remove, release, assert no credentials are written.
- **Reset cancellation ordering.** Cancellation now runs inside the admitted write scope in the reset route, so a busy-rejected reset (503) cannot cancel a valid pending login.
- **Persist-phase re-queue.** A persist that starts before cancellation and re-queues after a busy failure must carry the callback-start generation (not the current one), consume-only queues from stale callbacks are suppressed, and cancellation loops until both flush and exchange are quiescent. Deterministic test: pause inside the token write, remove, release with busy, assert no resurrection.

## Tests

- Store: `peek` returns true/false correctly and does not consume.
- Adapter: `startAuth` succeeds via memory fallback when create is busy; `completeAuth` during busy exchanges once, returns `AUTHENTICATED`, and persists after the busy clears (injected sleep); replay after error callback still rejected during busy; existing state/expiry/error tests updated to peek semantics.
- Routes: callback during busy guard still redirects with success.
- Full suite, typechecks, CI; independent audit READY before close-out.

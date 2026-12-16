# Corrective WP4 — Provider Error Classification Hardening

> **Status:** PLAN for independent audit. No implementation until plan audit READY. Workflow: plan → plan audit → separate coding agent → separate audit agent → CI → commit. W1 configuration, live scheduler state and the server are untouched; W2 remains NO-GO.

## Problem (verified at `0cbe959`)

1. **`403` substring classification.** `toUnavailable()` in `packages/market-core/src/historical/service.ts` maps ENTITLEMENT when the error text contains `ENTITLEMENT`, `403` or `PLUS`. Both adapters already throw the explicit `ENTITLEMENT_REQUIRED` marker on HTTP 403 (`broker-fyers/src/historical.ts:286`, `broker-upstox/src/historical.ts:257`), so substring matching is unnecessary and admits provider-controlled numeric codes containing `403` (e.g. `-403`, `1403`) as permanent entitlement.
2. **FYERS option-chain code embedding.** `packages/broker-fyers/src/option-chain.ts` throws `FYERS_ERROR_${String(obj.code ?? "unknown")}` with the raw provider-controlled code (objects/arrays stringify into the classification).

## Fix

1. **Explicit trusted markers only.** `toUnavailable()` classifies:
   - `ENTITLEMENT` only on the explicit marker `ENTITLEMENT_REQUIRED` (thrown by adapters on HTTP 403).
   - `NO_DATA` unchanged.
   - Everything else `REQUEST_ERROR`.
   - Remove the `403` and bare `PLUS` substring matches. No producer emits `PLUS` text; Plus denial surfaces as HTTP 403 → `ENTITLEMENT_REQUIRED`, so legitimate Upstox Plus-entitlement handling is preserved.
2. **FYERS option-chain code whitelist.** Same discipline as the historical adapter: `rawCode = String(obj.code ?? "unknown")`; embed only `/^-?\d+$/` codes, else `"unknown"`; raw value travels only on a sanitized, bounded structured `detail` field. Provider messages remain diagnostic-only everywhere (never in classification strings).

## Tests

Service (`tests/market/historical.test.ts`):
- `ENTITLEMENT_REQUIRED` marker → ENTITLEMENT (permanent).
- Text containing `403` without a marker (e.g. `FYERS_ERROR_-403`, `HTTP 403-ish text`) → REQUEST_ERROR, **no permanent note**.
- `PLUS` alone in text → REQUEST_ERROR.
- Existing NO_DATA and availability DATE_LIMIT tests unchanged.

Adapter (`tests/providers/fyers-option-chain.test.ts` or the existing option-chain suite):
- Provider code `-403` (numeric) → classification may contain `-403` but must not yield permanent ENTITLEMENT downstream; assert service-level outcome REQUEST_ERROR for a body without an explicit entitlement marker.
- Adversarial codes: arbitrary string `"DATE_LIMIT"`, object `{a:1}`, array `["x"]` → `FYERS_ERROR_unknown`, raw value only in sanitized detail.

## Invariants

- No protocol change beyond classification; no new endpoints; free-tier limits untouched.
- A provider cannot influence permanent classification except through explicit markers thrown by adapter code.
- W1 configs, scheduler state and server untouched; W2 not activated.
- Independent audit READY before commit; full suite + typechecks + CI green.

## Out of scope

- Any scheduler widening; any re-introduction of range-limit detection from provider text.

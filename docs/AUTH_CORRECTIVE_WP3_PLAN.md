# Corrective WP3 — Remove FYERS 422 Message-Based Permanent Classification

> **Status:** PLAN for independent audit. No implementation until plan audit READY. Workflow: plan → plan audit → separate coding agent → separate audit agent → CI → commit. W1 configuration, live scheduler state and the server are untouched; W2 remains NO-GO.

## Problem (P1, verified at `292d66c`)

`packages/broker-fyers/src/historical.ts` still derives the permanent marker `RANGE_EXCEEDS_PROVIDER_LIMIT` from provider **message text** via a regex. Per the official FYERS error model, `-50` is a general invalid-parameter error and no documented machine-readable code distinguishes a history-range limit. Any heuristic can therefore still mark an invalid-parameter 422 permanent (e.g. an adversarial phrasing), which suppresses the range forever.

## Fix

1. **Remove the message-based regex entirely** in the 422 branch. Every HTTP 422 becomes `FYERS_HTTP_422`.
2. **Diagnostics only:** the sanitized provider message (and body code when present) travels on the structured `detail` field (`sanitizeError(message).slice(0, 120)`), never in the classification string.
3. **Remove the remaining provider-text injection path in `parseBody`:** the provider-controlled `code` value is embedded into error messages (`FYERS_ERROR_${code}`, `FYERS_AUTH_REQUIRED: code ${code}`). A provider body `{s:"error", code:"DATE_LIMIT"}` would still create a permanent note. Whitelist the code: only a numeric code (or `"unknown"`) may appear in the message; any other value is reported as `"unknown"` (raw value may go to the structured detail).
4. **No permanent DATE_LIMIT from provider text.** Delete the `DATE_LIMIT`/`RANGE_EXCEEDS_PROVIDER_LIMIT` branch from `toUnavailable()` entirely (no producer remains; availability notes are created directly at their call sites). Remaining permanent sources are enumerated explicitly:
   - Availability-window `DATE_LIMIT` notes from the documented `PROVIDER_HISTORY_AVAILABILITY` table (direct note creation, not via `toUnavailable`).
   - Explicit provider `no_data` → `NO_DATA` notes.
   - `ENTITLEMENT` via the `ENTITLEMENT`/`403`/`PLUS` substrings — text-derived but safe once the provider code/message cannot be embedded in classification strings; keep as-is and state this.
5. **Chunking verification (read-only, assert in tests):** `fyersMaxChunkMs` enforces 100 days for intraday and 366 days for 1D/1W/1M. The intraday split is already adapter-tested; the 366-day limit exists only in the scheduler planner tests, so the adapter-level 366-day assertion is an explicit **add**. Assert both limits and contiguous multi-chunk splitting.

## Tests

Adapter (`tests/providers/fyers-historical.test.ts`) adversarial 422 messages, each asserting the bare `FYERS_HTTP_422` classification, retained detail, and that the classification string contains neither `DATE_LIMIT` nor `RANGE_EXCEEDS_PROVIDER_LIMIT`:
- `invalid range parameter; maximum length is 100 characters`
- `unsupported range parameter with max length 10`
- `date range exceeds limit`
- `maximum range exceeded`
- Provider body with a non-numeric code (`{s:"error", code:"DATE_LIMIT"}`) → classification is `FYERS_ERROR_unknown` (or numeric-only), never containing `DATE_LIMIT`.
- Adapter 366-day chunking assertion for `1D` (explicit add), alongside the existing 100-day intraday split test.

Explicitly **retire** the adapter-level marker test ("genuine range-limit 422 throws the bare RANGE_EXCEEDS_PROVIDER_LIMIT marker") and the service-level genuine-marker permanent test, since no producer remains.

Service (`tests/market/historical.test.ts`): for each message above (shaped as adapter output: bare `FYERS_HTTP_422` + structured detail), `toUnavailable` yields `REQUEST_ERROR` and **no permanent range note is persisted**; availability-window `DATE_LIMIT` tests remain unchanged.

## Invariants

- No cursor corruption: non-permanent 422s retry with capped backoff, never advance via permanent notes.
- No protocol change beyond classification; no new endpoints; free-tier limits untouched.
- W1 configs, scheduler state and server untouched; W2 not activated.
- Independent audit READY before commit; full suite + typechecks + CI green.

## Out of scope

- Re-introducing range-limit detection if FYERS ever documents a machine-readable code (would be its own verified WP).
- Any scheduler widening.

# Corrective WP3 — Remove FYERS 422 Message-Based Permanent Classification

> **Status:** PLAN for independent audit. No implementation until plan audit READY. Workflow: plan → plan audit → separate coding agent → separate audit agent → CI → commit. W1 configuration, live scheduler state and the server are untouched; W2 remains NO-GO.

## Problem (P1, verified at `292d66c`)

`packages/broker-fyers/src/historical.ts` still derives the permanent marker `RANGE_EXCEEDS_PROVIDER_LIMIT` from provider **message text** via a regex. Per the official FYERS error model, `-50` is a general invalid-parameter error and no documented machine-readable code distinguishes a history-range limit. Any heuristic can therefore still mark an invalid-parameter 422 permanent (e.g. an adversarial phrasing), which suppresses the range forever.

## Fix

1. **Remove the message-based regex entirely** in the 422 branch. Every HTTP 422 becomes `FYERS_HTTP_422`.
2. **Diagnostics only:** the sanitized provider message (and body code when present) travels on the structured `detail` field (`sanitizeError(message).slice(0, 120)`), never in the classification string.
3. **No permanent DATE_LIMIT from message text.** Permanent classification stays restricted to trusted, explicitly identified conditions:
   - Service-level markers thrown by code on known conditions only (e.g. the availability-window `DATE_LIMIT` notes created from the documented `PROVIDER_HISTORY_AVAILABILITY` table, not from provider messages).
   - The existing entitlement/auth/NO_DATA mappings (unchanged).
   - `toUnavailable()` keeps mapping `DATE_LIMIT` only on explicit `DATE_LIMIT` tokens (no provider-message parsing exists there anymore).
4. **Chunking verification (read-only, assert in tests):** `fyersMaxChunkMs` enforces 100 days for intraday resolutions and 366 days for 1D/1W/1M (`historical.ts`), so provider range limits are respected proactively and a 422 should be rare. Add/keep a test asserting both limits and that multi-chunk splitting stays contiguous within them.

## Tests

Adapter (`tests/providers/fyers-historical.test.ts`) adversarial 422 messages, each asserting the bare `FYERS_HTTP_422` classification and retained detail:
- `invalid range parameter; maximum length is 100 characters`
- `unsupported range parameter with max length 10`
- `date range exceeds limit`
- `maximum range exceeded`

Service (`tests/market/historical.test.ts`): for each of the messages above, `toUnavailable` yields `REQUEST_ERROR` and **no permanent range note is persisted** (existing genuine-marker permanent test is replaced/removed since the adapter no longer produces it; availability-window DATE_LIMIT tests remain).

## Invariants

- No cursor corruption: non-permanent 422s retry with capped backoff, never advance via permanent notes.
- No protocol change beyond classification; no new endpoints; free-tier limits untouched.
- W1 configs, scheduler state and server untouched; W2 not activated.
- Independent audit READY before commit; full suite + typechecks + CI green.

## Out of scope

- Re-introducing range-limit detection if FYERS ever documents a machine-readable code (would be its own verified WP).
- Any scheduler widening.

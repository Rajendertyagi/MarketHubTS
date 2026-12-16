# Corrective WP2 — FYERS 422 Marker Classification + Upstox Quota Docs

> **Status:** PLAN for independent audit. No implementation until plan audit READY. Coding and auditing use different agents. W1 unchanged; server stays stopped; W2 remains NO-GO.

## Finding 1 (P1) — FYERS 422 permanent classification via message words

**Problem (verified at `da4d60a`):** the FYERS adapter's generic 422 error embeds the provider message (`FYERS_HTTP_422: invalid range parameter`), and the service's `toUnavailable()` classifies any error containing `RANGE` or `INTERVAL` as permanent `DATE_LIMIT` — so an invalid-parameter 422 can still create a permanent note and suppress future fetches. The adapter's `limit exceeded` regex alternative is also too broad.

**Fix:**
- Adapter: classify permanent range errors ONLY via the explicit machine-readable marker `RANGE_EXCEEDS_PROVIDER_LIMIT` (thrown as a bare marker error with no provider message appended). All other 422s throw `FYERS_HTTP_422` **without** embedding the provider message (message may be logged/sanitized separately, never in the classification string). Tighten the range-limit regex: require range/date/day context near limit/exceed wording (drop bare `limit exceeded`).
- Service `toUnavailable()`: classify `DATE_LIMIT` ONLY on the explicit marker (`RANGE_EXCEEDS_PROVIDER_LIMIT` / `DATE_LIMIT` tokens), never on `RANGE`/`INTERVAL` substrings in arbitrary messages. Keep ENTITLEMENT/NO_DATA mappings unchanged.
- Audit other adapters' 422/error strings for the same substring hazard (Upstox historical/option-chain error messages containing RANGE/INTERVAL) and apply the same marker discipline where needed.

**Tests (service-level, discriminating):**
- FYERS 422 "invalid range parameter" → REQUEST_ERROR, **no** permanent note persisted.
- FYERS 422 "invalid interval value" → REQUEST_ERROR, no permanent note.
- FYERS 422 genuine range-limit message → DATE_LIMIT permanent note (existing behavior preserved).
- Adapter-level: generic 422 error string contains no RANGE/INTERVAL tokens.

## Finding 2 (P2) — False Upstox documentation discrepancy

**Problem (verified):** both current official Upstox pages state 2,000 per 30 minutes; the "Rate Limits page states 2,000/day" discrepancy claim (added in WP-C2) is false and must be removed from `packages/market-core/src/historical/rate-gate.ts`, `docs/REFERENCES.md`, and `docs/SCHEDULER_WIDENING_PLAN.md`. (The Phase B audit's original "2,000/day" reading was itself the error; the raw-HTML table header confirms Per 30 minutes.)

**Fix:** remove the discrepancy claim everywhere; state 50/sec · 500/min · 2,000/30 min plainly. No behavior change (app cap 200/30 min unchanged).

## Invariants

- No protocol changes beyond error classification; no new endpoints; free-tier limits untouched.
- Cursor semantics: non-permanent errors never advance cursor via notes; permanent DATE_LIMIT only via explicit marker.
- Per-item verification: targeted + full suite, typechecks, CI green; independent audit READY before commit.

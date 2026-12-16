# Corrective WP2 — FYERS 422 Marker Classification + Upstox Quota Docs

> **Status:** PLAN for independent audit. No implementation until plan audit READY. Coding and auditing use different agents. W1 unchanged; server stays stopped; W2 remains NO-GO.

## Finding 1 (P1) — FYERS 422 permanent classification via message words

**Problem (verified at `da4d60a`):** the FYERS adapter's generic 422 error embeds the provider message (`FYERS_HTTP_422: invalid range parameter`), and the service's `toUnavailable()` classifies any error containing `RANGE` or `INTERVAL` as permanent `DATE_LIMIT` — so an invalid-parameter 422 can still create a permanent note and suppress future fetches. The adapter's `limit exceeded` regex alternative is also too broad.

**Fix:**
- Adapter: classify permanent range errors ONLY via the explicit machine-readable marker `RANGE_EXCEEDS_PROVIDER_LIMIT` (thrown as a bare marker error with no provider message appended). All other 422s throw `FYERS_HTTP_422` **without** embedding the provider message in the classification string. Tighten the range-limit regex: require range/date/day context near limit/exceed wording (drop bare `limit exceeded`).
- Diagnostics retained: the sanitized provider message travels on a structured `detail` field of the thrown error (consumed by `toUnavailable`'s report detail), never inside the classification string — operators keep diagnosability without substring hazards.
- Service `toUnavailable()`: classify `DATE_LIMIT` ONLY on the explicit marker (`RANGE_EXCEEDS_PROVIDER_LIMIT` / `DATE_LIMIT` tokens), never on `RANGE`/`INTERVAL` substrings in arbitrary messages. Keep ENTITLEMENT/NO_DATA mappings unchanged. (Single caller at `service.ts:359`; direct note sites for availability/NO_DATA unaffected.)

**Explicit disposition for every error currently mapping to DATE_LIMIT:**
| Error | Source | Disposition |
|---|---|---|
| `RANGE_EXCEEDS_PROVIDER_LIMIT` | FYERS historical 422 genuine range-limit | **Permanent DATE_LIMIT** (explicit marker, unchanged) |
| `RANGE_ENDS_IN_INCOMPLETE_CANDLE` | FYERS historical (range wholly in forming candle) | **Non-permanent** — transient by nature (next tick's range differs); becomes REQUEST_ERROR/retry, never a permanent note |
| `UNSUPPORTED_INTERVAL` / `UNSUPPORTED_EXPIRED_INTERVAL` | Upstox historical | **Non-permanent** — config/programming error surfaced as REQUEST_ERROR with backoff; never a permanent DATE_LIMIT note (a permanent note would wrongly suppress the range forever) |
| Generic 422 with range-ish text | FYERS historical | **Non-permanent** (default) |

**Tradeoff (accepted):** invalid-parameter 422s now retry with the runner's capped backoff instead of parking permanently. This is bounded (existing backoff caps) and honest (no fabricated progress); a genuinely misconfigured range surfaces as repeated REQUEST_ERROR jobs for the operator to fix, rather than a silent permanent suppression.

**Tests (service-level, discriminating):**
- FYERS 422 "invalid range parameter" → REQUEST_ERROR, **no** permanent note persisted.
- FYERS 422 "invalid interval value" → REQUEST_ERROR, no permanent note.
- FYERS 422 genuine range-limit message → DATE_LIMIT permanent note (existing behavior preserved).
- FYERS `RANGE_ENDS_IN_INCOMPLETE_CANDLE` → non-permanent (no DATE_LIMIT note).
- Upstox `UNSUPPORTED_INTERVAL` → non-permanent (no DATE_LIMIT note).
- Adapter-level: generic 422 error string contains no RANGE/INTERVAL tokens; sanitized detail retained on the structured field.

## Finding 2 (P2) — False Upstox documentation discrepancy

**Problem (verified):** both current official Upstox pages state 2,000 per 30 minutes; the "Rate Limits page states 2,000/day" discrepancy claim (added in WP-C2) is false and must be removed from `packages/market-core/src/historical/rate-gate.ts`, `docs/REFERENCES.md`, and `docs/SCHEDULER_WIDENING_PLAN.md`. (The Phase B audit's original "2,000/day" reading was itself the error; the raw-HTML table header confirms Per 30 minutes.)

**Fix:** remove the discrepancy claim everywhere — `packages/market-core/src/historical/rate-gate.ts`, `docs/REFERENCES.md`, `docs/SCHEDULER_WIDENING_PLAN.md`, **and `docs/PROJECT_STATUS.md` §17 Phase B line** (currently "corrected to official 50/sec · 500/min · 2,000/day"); state 50/sec · 500/min · 2,000/30 min plainly. No behavior change (app cap 200/30 min unchanged).

## Invariants

- No protocol changes beyond error classification; no new endpoints; free-tier limits untouched.
- Cursor semantics: non-permanent errors never advance cursor via notes; permanent DATE_LIMIT only via explicit marker.
- Per-item verification: targeted + full suite, typechecks, CI green; independent audit READY before commit.

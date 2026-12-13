# WP 4B-2 entitlement probe evidence (2026-12-13)

Vehicle: throwaway bun script on a VACUUM copy of the live DB (+ `markethub.key`
copied beside it, deleted after; copy deleted after). Live DB never opened
read-write; no API start; no persistence of returned data. Sanitized results only.

## Upstox (standing analytics token, expires 2027-10-12)

| Probe | Result |
|---|---|
| U1 active daily MARUTI (1D, 2026-12-07→12) | **PASS** — 5 candles, noData=false |
| U2 active intraday NIFTY 5m (2026-12-11 09:15–10:15 IST window) | **PASS** — 77 candles returned (adapter returned wider intraday set than requested window; entitlement proven, window semantics noted) |
| U3 expired discovery (`GET /v2/expired-instruments/option/contract`, NIFTY expiry 2026-12-08) | **ENTITLEMENT_DENIED** — HTTP 401 `UDAPI1149` (Upstox Plus required, not active on this account) |
| U3b expired candles | SKIPPED — no expired key obtainable without Plus (correct gating) |
| U4 option chain NIFTY expiry 2026-12-15 | **PASS** — envelope with 236 strike rows, expiryDate echoed |
| U4b option contracts cross-check (`GET /v2/option/contract`) | **PASS** — HTTP 200, 236 rows (matches chain count) |

## FYERS (fresh login 2026-12-13, token expires 2026-12-14T01:00Z)

| Probe | Result |
|---|---|
| F1 regular daily MARUTI (1D, 2026-12-07→12) | **PASS** — 5 candles |
| F1b regular intraday MARUTI 5m (2026-12-11 09:15–10:15 IST) | **PASS** — 13 candles (exact window) |
| F2 expired daily NIFTY 22400CE (expiry 2026-12-08, 1D) | **PASS** — 5 candles via expired endpoint |
| F3 option chain NIFTY (expiry 2026-12-15, two-call flow) | **PASS** — 202 strike rows, expiry echoed |
| FYERS expired intraday | NOT PROBED — deferred pending account-plan confirmation (budget guard implemented WP 4B-1b; Standard 10/day cap applies by default) |

Copy + key deleted after probes (verified absent).

## Entitlement matrix (measured)

| Provider | Capability | Verdict |
|---|---|---|
| Upstox | Active historical V3 (daily + intraday) | AVAILABLE |
| Upstox | Expired historical V2 | ENTITLEMENT_DENIED (UDAPI1149, Plus required) |
| Upstox | Option chain + contracts | AVAILABLE |
| FYERS | Regular history (daily + intraday) | AVAILABLE |
| FYERS | Expired F&O daily | AVAILABLE |
| FYERS | Expired F&O intraday | UNVERIFIED (guard implemented; plan/budget confirmation pending) |
| FYERS | Option chain | AVAILABLE |

## Notes
- U2 returned 77 candles for a 1-hour 5m window (expected 12) — adapter/wrapper
  window semantics differ from naive expectation (likely full-day intraday fetch
  clipped by service layer in production path). Entitlement is proven either way;
  window fidelity is a WP 4B-3 smoke check item.
- Copy + key deleted after probes (verified: probe dir absent).

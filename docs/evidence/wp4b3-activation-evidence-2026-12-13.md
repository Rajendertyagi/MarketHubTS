# WP 4B-3 historical activation evidence (2026-12-13)

Change: `createRestProviderRegistration({ mode: "locked" })` →
`{ mode: "allowlist", enabled: { upstoxHistorical: true, fyersHistorical: true }, credentials, settings }`
in `apps/api/src/index.ts`, plus stale-comment updates in historical/snapshot routes.
Option-chain registration remains absent (WP 4B-4 separate gate). Pre-activation
backup: `markethub-backup-pre-4b3-2026-12-13.sqlite` (VACUUM INTO, integrity ok).

## Bounded smokes (local API, local-owner POST /api/historical/fetch)

| # | Request | Result |
|---|---|---|
| S1 | MARUTI 1D 2026-12-07→12 (no preference) | HTTP 200, 10 candles returned, providersTried [FYERS, UPSTOX], conflicts 0, unavailable [] |
| S2 | NIFTY index 5m 2026-12-11 09:15–10:15 IST | HTTP 200, 90 candles, providersTried [FYERS, UPSTOX], conflicts 13 (provider disagreements recorded, first-write-wins) |
| S3 | Expired daily NIFTY 22400CE (expiry 2026-12-08) 1D | HTTP 200, 5 candles (FYERS filled); UPSTOX unavailable REQUEST_ERROR (UDAPI1149 Plus entitlement — honest denial) |
| S4 | Expired intraday NIFTY 22400CE 5m window | HTTP 200, 0 candles; FYERS NO_DATA honest result; budget counter incremented exactly 1 (`provider_settings.fyers.expiredIntraday.2026-12-13 = 1`) |
| S5 | Repeat S1 identical range | Cached MARUTI 1D count unchanged (9 → 9): no duplicates |
| S6 | Coverage MARUTI 1D | gaps [], confirmed=false (honest derived status) |

## Post-smoke DB state (readonly)
- integrity_check ok, FK 0
- historical_candles: 92 total (FYERS 23, UPSTOX 69)
- candle_range_notes: 14
- Budget counter present and correct (above)

## Notes
- S1 returned 10 candles for a 5-trading-day window (both providers filled;
  cached set is 9 after first-write-wins/dedup by timestamp+interval in store).
- S2 conflicts=13 are provider disagreements on overlapping intraday candles,
  recorded as conflict notes per first-write-wins semantics — expected, not fabricated.
- Upstox expired remains entitlement-denied (Plus not active) — capability stays
  effectively disabled for Upstox expired until Plus; FYERS expired daily works,
  FYERS expired intraday works within the WP 4B-1b budget guard (1 call used).
- API stopped after smokes; port 7070 free. Activation code committed only after
  independent audit READY (see commit history).

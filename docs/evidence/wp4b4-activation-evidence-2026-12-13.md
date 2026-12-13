# WP 4B-4 option-chain activation evidence (2026-12-13)

Change: REST registration allowlist += `upstoxOptionChain: true, fyersOptionChain: true`
(`apps/api/src/index.ts`), stale snapshot-route comment updated, composition tests
updated to the all-four allowlist contract. Pre-activation backup:
`markethub-backup-pre-4b4-2026-12-13.sqlite` (VACUUM INTO, integrity ok, 0 snapshots baseline).

## Bounded smokes (local API, POST /api/snapshots/capture)

| # | Request | Result |
|---|---|---|
| O1 | UPSTOX NIFTY expiry 2026-12-15 | HTTP 200, snapshot `f0fb71b1…`, 236 strikes stored |
| O2 | FYERS NIFTY expiry 2026-12-15 | HTTP 200, snapshot `5956d486…`, 202 strikes stored (two-call flow) |
| O3 | UPSTOX SENSEX expiry 2026-12-18 | HTTP 200, snapshot `91a4d756…` stored with **0 strikes** (provider returned empty chain for that underlying/expiry via adapter — recorded honestly, coverage item for WP 4B-5) |
| O4 | strikeRangeJson non-null (UPSTOX NIFTY) | HTTP 422 `capture_unavailable` / `OPTION_CHAIN_STRIKE_RANGE_UNSUPPORTED` — rejected before provider call, no snapshot |
| O5 | Repeat O1 identical | HTTP 200, new snapshot `f01d4cc4…` (236 strikes); prior snapshot unchanged (immutable rows) |

## Post-smoke DB state (readonly)
- integrity_check ok, FK 0
- option_chain_snapshots: 4 total (UPSTOX 3, FYERS 1); expiries 2026-12-15 (×3) + 2026-12-18 (×1, 0 strikes)
- API stopped after smokes; port 7070 free.

## Notes
- FYERS token fresh (owner login 2026-12-13; expires 2026-12-14T01:00Z).
- No scheduled capture enabled; on-demand only per plan. No bulk sweeps.
- SENSEX empty-chain result is provider/adapter behavior for that expiry —
  WP 4B-5 coverage audit must classify it (NO_DATA vs unsupported underlying).

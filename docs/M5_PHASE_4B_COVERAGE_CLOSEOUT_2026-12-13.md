# WP 4B-5 Coverage & Operations Close-Out — M5 Phase 4B (2026-12-13)

> **Status:** COMPLETE (measured coverage from WP 4B-2 probes + WP 4B-3/4B-4
> activation smokes, 2026-12-13). No new live calls were made for this report;
> figures are from preserved probe/smoke evidence and readonly DB queries.
> Authority: `docs/M5_PHASE_4B_EXECUTION_PLAN.md` §12.

## 1. Historical coverage matrix (measured)

| Provider | Capability | Tested case | Outcome | Evidence |
|---|---|---|---|---|
| Upstox | Active daily (V3) | MARUTI 1D 2026-12-07→12 | **AVAILABLE** — 5 candles | WP 4B-2 U1; 4B-3 S1 (stored) |
| Upstox | Active intraday (V3) | NIFTY 5m 2026-12-11 window | **AVAILABLE** — 64 candles stored (provider returned wider set than requested 1h window; window fidelity noted) | WP 4B-2 U2; 4B-3 S2 |
| Upstox | Expired V2 | Discovery for NIFTY 2026-12-08 | **ENTITLEMENT_DENIED** — UDAPI1149 (Plus required, not active) | WP 4B-2 U3 |
| FYERS | Regular daily | MARUTI 1D 2026-12-07→12 | **AVAILABLE** — 5 candles | WP 4B-2 F1; 4B-3 S1 |
| FYERS | Regular intraday | MARUTI 5m 2026-12-11 09:15–10:15 IST | **AVAILABLE** — 13 candles (exact window) | WP 4B-2 F1b |
| FYERS | Expired daily | NIFTY 22400CE expiry 2026-12-08, 1D | **AVAILABLE** — 5 candles | WP 4B-2 F2; 4B-3 S3 |
| FYERS | Expired intraday | NIFTY 22400CE 5m window | **NO_DATA observed in tested case** (honest empty result; entitlement beyond this case UNVERIFIED — budget guard applied, counter = 1) | WP 4B-3 S4 |

Stored state after smokes: 92 candles (FYERS 23: 1D×10 + 5m×13; UPSTOX 69:
1D×5 + 5m×64); 14 range notes (13 CONFLICT from overlapping NIFTY 5m provider
disagreements — first-write-wins preserved FYERS values; 1 UNAVAILABLE/NO_DATA).

## 2. Option-chain coverage matrix (measured)

| Provider | Underlying | Expiry | Strikes | Outcome |
|---|---|---|---|---|
| Upstox | NIFTY | 2026-12-15 | 236 | **AVAILABLE** (contracts cross-check also 236) |
| FYERS | NIFTY | 2026-12-15 | 202 | **AVAILABLE** (two-call flow) |
| Upstox | SENSEX (BSE) | 2026-12-18 | 0 | **NO_DATA (empty chain returned)** — snapshot stored honestly with 0 strikes; classification: provider returned empty for that underlying/expiry via adapter. Not generalized beyond this case |
| FYERS | SENSEX | — | — | **UNVERIFIED** (not probed) |

Snapshots stored: 4 (UPSTOX 3 incl. repeat-capture immutability proof, FYERS 1).
`strikeRangeJson` non-null is rejected pre-call (422) on both paths — verified live.

## 3. Operational controls (standing)

- **Separate status per path:** streaming (both live; FYERS daily-login
  cadence), historical REST active (both live), historical REST expired
  (FYERS daily live; FYERS intraday budget-guarded; Upstox disabled by
  entitlement), option-chain REST (both live for tested underlyings).
- **FYERS daily re-login** remains the operational prerequisite for FYERS
  streaming + REST (token expires 06:30 IST daily).
- **Rate limits:** FYERS Data APIs Standard 5/s·50/min·5,000/day (Prime
  higher); shared cooldown throttles 429/503; no automatic breach counter —
  pacing is operator discipline. Upstox standard 50/s·500/min·2,000/30min.
  Verification usage to date is far below all limits (tens of calls total).
- **No scheduler:** scheduled sync/capture remains NOT ESTABLISHED (no
  production call sites) — all activation is on-demand only. No bulk backfill
  was performed or is authorized by this close-out.
- **Retention:** candle/snapshot retention settings govern stored growth;
  taxonomy-evidence retention CLI available (dry-run default, not yet run live).

## 4. Phase 4B acceptance

- WP 4B-0 preflight: complete (report + audit READY with corrections applied).
- WP 4B-1 offline corrections: complete (4B-1a `c246943`, 4B-1b `ea6e208`).
- WP 4B-2 entitlement probes: complete (Upstox + FYERS matrices above;
  FYERS expired intraday remains UNVERIFIED by design).
- WP 4B-3 historical activation: live (`590f5af`), smokes PASS.
- WP 4B-4 option-chain activation: live (`509cf6f`), smokes PASS.
- WP 4B-5 coverage close-out: this report.

**Phase 4B is complete for the tested scope.** Unverified items stay
explicitly unverified: Upstox expired (Plus), FYERS expired intraday
entitlement, FYERS SENSEX chain, per-underlying chain breadth beyond
NIFTY/SENSEX tested cases, and all scheduled/backfill operation.

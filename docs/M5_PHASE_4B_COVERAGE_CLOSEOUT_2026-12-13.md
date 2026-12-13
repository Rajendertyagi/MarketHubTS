# WP 4B-5 Coverage & Operations Close-Out — M5 Phase 4B (2026-12-13)

> **Status:** COMPLETE (measured coverage from WP 4B-2 probes + WP 4B-3/4B-4
> activation smokes, 2026-12-13). No new live calls were made for this report;
> figures are from preserved probe/smoke evidence and readonly DB queries.
> Authority: `docs/M5_PHASE_4B_EXECUTION_PLAN.md` §12.
> Sanitized evidence preserved in-repo: [`wp4b2-probe-evidence-2026-12-13.md`](evidence/wp4b2-probe-evidence-2026-12-13.md),
> [`wp4b3-activation-evidence-2026-12-13.md`](evidence/wp4b3-activation-evidence-2026-12-13.md),
> [`wp4b4-activation-evidence-2026-12-13.md`](evidence/wp4b4-activation-evidence-2026-12-13.md).
> Reconciled against the live DB and corrected per the 2026-12-13 deep-audit
> remediation — see §5 addendum.

## 1. Historical coverage matrix (measured)

| Provider | Capability | Tested case | Outcome | Evidence |
|---|---|---|---|---|
| Upstox | Active daily (V3) | MARUTI 1D 2026-12-07→12 | **AVAILABLE** — 5 candles | WP 4B-2 U1; 4B-3 S1 (stored) |
| Upstox | Active intraday (V3) | NIFTY 5m 2026-12-11 window | **AVAILABLE** — provider returned 77 candles for the 1-hour window (pre-fix adapter had no window filter; fixed by Phase 1 remediation `71d495d` — future requests return the exact window only); 64 stored as the non-overlapping remainder after 13 conflicts vs FYERS | WP 4B-2 U2; 4B-3 S2 |
| Upstox | Expired V2 | Discovery for NIFTY 2026-12-08 | **ENTITLEMENT_DENIED** — UDAPI1149 (Plus required, not active) | WP 4B-2 U3 |
| FYERS | Regular daily | MARUTI 1D 2026-12-07→12 | **AVAILABLE** — 5 candles | WP 4B-2 F1; 4B-3 S1 |
| FYERS | Regular intraday | MARUTI 5m 2026-12-11 09:15–10:15 IST | **AVAILABLE** — 13 candles (exact window; **probe only** — direct adapter call, not stored via the service; the stored FYERS 5m×13 is the NIFTY S2 case) | WP 4B-2 F1b |
| FYERS | Expired daily | NIFTY 22400CE expiry 2026-12-08, 1D | **AVAILABLE** — 5 candles | WP 4B-2 F2; 4B-3 S3 |
| FYERS | Expired intraday | NIFTY 22400CE 5m window | **NO_DATA observed in tested case** (honest empty result; entitlement beyond this case UNVERIFIED — budget guard applied, counter = 1) | WP 4B-3 S4 |

Stored state after smokes (readonly DB, reconciled 2026-12-13): 92 candles —
FYERS 23 (MARUTI 1D×5, `ISIN:INE585B01010`; NIFTY 22400CE expired 1D×5;
NIFTY index 5m×13, 2026-12-11 09:15–10:15 IST from S2), UPSTOX 69 (MARUTI
1D×5; NIFTY index 5m×64 stored remainder, 10:20–15:35 IST, after conflicts);
14 range notes (13 CONFLICT on UPSTOX NIFTY 5m overlapping the FYERS S2
timestamps — first-write-wins preserved FYERS values; 1 UNAVAILABLE/NO_DATA
on FYERS NIFTY 22400CE 5m from S4). Note (measured state at that time): daily-candle `tsMs` conventions
differed by provider (FYERS MARUTI at 00:00Z vs Upstox at 18:30Z previous day
= same IST dates), so cross-provider daily duplicates did not
conflict-detect. **Post-remediation (2026-12-13):** daily/weekly/monthly starts are now canonical IST period starts
(`normalizeCandleStartMs`, `987ec07`), the stored rows were repaired by the marker-guarded pass
(applied live: scanned 15, merged 5 duplicates; backup `DE0A29A7…0F86` preserved), and the Upstox adapter
filters on canonical starts. **Disclosure:** the live repair ran before the conflict-note preservation fix
(`2146246`), so its marker has no `conflictNotesWritten` field and the 5 merged observations' values are
preserved only in the pre-repair backup (the live DB has no `daily-anchor normalization merge` CONFLICT notes
from that run). Re-running the fixed pass would require an owner-authorized restore of that backup first. (The WP4B-3 evidence note “cached set is 9”
reflects the smoke-time read count; the stored MARUTI daily rows
were 10 at reconciliation (5 per provider under the old conventions), now 5 after the repair. The
evidence file is preserved verbatim; the DB counts above are authoritative.)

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
  (FYERS daily live; FYERS intraday gated OFF by default + budget-guarded
  when explicitly enabled — see below; Upstox enabled in composition but
  provider entitlement-denied (UDAPI1149, Plus required) with no separate
  expired gate — no expired data is returned), option-chain REST (both live
  for tested underlyings).
- **Owner decision (2026-12-13, standing):** free/Standard tiers only (FYERS Standard, no Prime, no Upstox Plus). FYERS expired intraday stays gated OFF by default; never set `fyers.expiredIntradayPrimeVerified` or a budget above 10. Upstox expired history remains Plus-denied. Standard rate limits and pacing discipline apply.
- **FYERS daily re-login** remains the operational prerequisite for FYERS
  streaming + REST (token expires 06:30 IST daily).
- **Rate limits:** FYERS Data APIs Standard 5/s·50/min·5,000/day (Prime
  higher); shared cooldown throttles 429/503 reactively — there is **no
  proactive pacing and no automatic breach counter**, so pacing remains
  operator discipline (repeated per-minute breaches can block the account
  for the rest of the day). Upstox standard 50/s·500/min·2,000/30min.
  Verification usage to date is far below all limits (tens of calls total).
- **No scheduler:** scheduled sync/capture remains NOT ESTABLISHED (no
  production call sites) — all activation is on-demand only. No bulk backfill
  was performed or is authorized by this close-out.
- **Retention:** candle/snapshot retention settings govern stored growth;
  taxonomy-evidence retention CLI available (dry-run default, probes the
  configured `MARKETHUB_HOST`/`MARKETHUB_PORT`). **Dry-run and one authorized
  apply executed 2026-12-13** against the live DB: 2 superseded runs / 409
  evidence rows pruned, reconciliation 0 issues before and after, run rows and
  `conflicts_json` preserved; closed-folder backup taken and verified first
  (SHA-256 `B255C406…6797`). Further applies require a fresh backup and
  explicit approval.

## 4. Phase 4B acceptance

- WP 4B-0 preflight: complete (report + audit READY with corrections applied).
- WP 4B-1 offline corrections: complete (4B-1a `c246943`, 4B-1b `ea6e208`).
- WP 4B-2 entitlement probes: complete (Upstox + FYERS matrices above;
  FYERS expired intraday remains UNVERIFIED by design — now also gated OFF
  by default pending reset-boundary verification, see §5).
- WP 4B-3 historical activation: live (`590f5af`), smokes PASS.
- WP 4B-4 option-chain activation: live (`509cf6f`), smokes PASS.
- WP 4B-5 coverage close-out: this report.

**Phase 4B is complete for the tested scope.** Unverified items stay
explicitly unverified: Upstox expired (Plus), FYERS expired intraday
entitlement, FYERS SENSEX chain, per-underlying chain breadth beyond
NIFTY/SENSEX tested cases, and all scheduled/backfill operation.

## 5. Deep-audit reconciliation addendum (2026-12-13)

An independent deep audit of the full sequence returned **NOT READY
overall** (implementation substantially complete, CI green, but with
correctness, operational-safety and documentation defects). The earlier
“contradiction-free / READY” close-out claim is withdrawn. Remediation,
in audit order:

1. **Upstox window filtering (`71d495d`, audited READY):** the adapter
   dropped candles outside its chunk `[fromMs, toMs]` window and the
   historical service filters every provider outcome before upsert/return.
   The 77-for-1-hour behavior above cannot recur. Later refinement
   (`987ec07` + follow-ups): the adapter now filters on canonical IST candle
   starts, so a UTC-midnight daily candle is not lost at an IST boundary. The
   historical stored data was subsequently repaired by the marker-guarded
   IST-anchor pass (applied live 2026-12-13: scanned 15, merged 5 duplicate
   daily rows; pre-repair backup `DE0A29A7…0F86` preserved) — superseding the
   earlier statement that no stored-data rewrite was performed.
2. **Provider selection (`23daedd`, audited READY):** alphabetical
   ProviderId order is an interim deterministic fallback only.
   PRODUCT_REQUIREMENTS §5.3 automatic selection is explicitly marked
   NOT IMPLEMENTED/unavailable until capability/freshness/reliability/
   quota plumbing exists.
3. **Retention + FYERS quota (`1ec20de`, audited READY):** retention CLI
   probes the configured `MARKETHUB_HOST`/`MARKETHUB_PORT`; FYERS
   expired-intraday counter fails closed on malformed values, overrides
   above the Standard 10 require Prime-verified attestation, and the path
   is gated OFF by default (`fyers.expiredIntradayEnabled`) until the
   IST-midnight reset boundary is verified from official FYERS sources.
   The counter remains an instance-only lower bound on account usage.
4. **Evidence (this addendum):** sanitized WP 4B-2/4B-3/4B-4 records are
   preserved in `docs/evidence/`; the §1 matrix and stored-state figures
   above are corrected to exact canonical IDs/ranges from readonly DB
   queries (probe-only vs stored cases distinguished).
5. **Documentation sweep:** current-state documents and source comments
   corrected in the follow-up docs commit (see PROJECT_STATUS §14).

Until the gated items above are resolved: no further retention `--apply`
(the 2026-12-13 apply ran under explicit authorization after a verified
backup), no FYERS expired-intraday enablement, no scheduler/backfill
activation, and no broader provider activation beyond the tested scope.

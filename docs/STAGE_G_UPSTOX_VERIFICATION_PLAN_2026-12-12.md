# Stage G — Upstox live verification plan (2026-12-12)

> **Status:** PLAN ONLY. No driver unlock, credential use, API start, or live
> connection is authorized by this document. Execution requires plan-audit
> READY plus separate explicit approval. Precedent: reversible G4 Upstox-only
> verification 2026-11-30 (evidence in operator tmp `G4_UPSTOX_EVIDENCE.md`),
> reverted to locked after both gates passed.

## 1. Objective

Verify the already-implemented Upstox streaming path (and on-demand REST
quote/depth) against the real Upstox service using the credentials already
saved in the WebUI credential store, under a reversible activation that is
reverted to `locked` after evidence capture — mirroring the G4 precedent.
FYERS is out of scope for this plan (its saved access token is stale by
design — daily expiry — and its live verification remains separately gated
on user login).

## 2. Verified preconditions (readonly, 2026-12-12)

- Credential store holds UPSTOX `analytics_token` (saved 2026-11-29;
  G4 validation recorded `expiresAt 2027-10-12`). Values never read/printed.
- Production composition: Upstox driver `mode: "locked"`
  (`apps/api/src/index.ts:452`); FYERS driver `mode: "live"` with the shared
  credential store; REST registration + M5 read services `mode: "locked"`.
- Factory already supports live mode: `createUpstoxDriver({ mode: "live", credentials })`
  (`provider-driver-factory.ts:38-45`); G4 used exactly this one-line change.
- G4 bug fixes are in tree: proto3-default `type` normalization
  (`broker-upstox/src/stream.ts`) and on-demand REST `responseKeyHint` lookup
  (`apps/api/src/on-demand-quote-service.ts` — the G4 bug was on the on-demand
  quote path; historical/option-chain lookup was not changed).
- Live DB state: post-F1a/F2 applied; tonight's catalog refresh (separate
  plan) should complete **before** this verification so the two live
  operations never interleave. Recommended order: refresh tonight
  (2026-12-13 IST), Stage G verification after it (same IST day is fine —
  freshness gate skips the catalog refresh on the Stage G process start).

## 3. Change under review (reversible, single file)

`apps/api/src/index.ts` only:

- Gate A hunk: Upstox driver `createUpstoxDriver({ mode: "locked" })` →
  `createUpstoxDriver({ mode: "live", credentials })` (same `credentials`
  object already used by the FYERS live composition).
- Gate B hunk (only if Gate A passes): replace only
  `createM5ReadServices({ mode: "locked", catalog })` (`index.ts:481`) with
  `createM5ReadServices({ mode: "live", credentials, settings, catalog })`.
  REST provider registration (`index.ts:480`) **stays locked** — the on-demand
  quote/depth path uses only `m5ReadServices.onDemand`, not the REST
  registration (which feeds historical/option-chain services).

No other file changes. Revert = restore both hunks to `locked` (exact inverse).

## 4. Scenarios and pass/fail criteria

### Gate A — live streaming (primary)

| # | Scenario | Pass criteria |
|---|---|---|
| A1 | Credential validation `POST /api/provider/UPSTOX/validate` | Status object containing `authState: AUTHENTICATED` and a future `expiresAt` (plus runtime fields); transient `CATALOG_WRITE_BUSY` may be retried (G0 guard) |
| A2 | Subscribe one liquid NSE equity with a current UPSTOX mapping (e.g. MARUTI `NSE_EQ|INE585B01010`, as G4) via `PUT /api/market/subscriptions` with body `{ selections: [{ canonicalId: "cat:v1|NSE|CASH|EQUITY|ISIN:INE585B01010", enabled: true }] }` | Accepted; durable subscription persisted |
| A3 | Runtime reaches `connectionState: STREAMING`, `lastError: null`, resolution available | Observed in runtime/status output |
| A4 | `GET /api/market/snapshot` returns a real Upstox observation | `availability: AVAILABLE`, numeric `ltp`, 5-level depth present, OHLC present; freshness reported honestly (outside market hours: `UNAVAILABLE` freshness with trusted provider timestamp is a PASS, not a failure — no fabricated data) |
| A5 | Restart resilience: restart API, subscription restored from durable store, streaming resumes without re-subscribing | STREAMING again; same canonical observation path |
| A6 | FYERS non-interference | FYERS runtime state/logs unchanged in kind (stale-token auth errors expected and unrelated); Upstox path unaffected |

### Gate B — on-demand REST quote/depth (secondary, only after Gate A passes)

| # | Scenario | Pass criteria |
|---|---|---|
| B1 | `POST /api/on-demand/quotes` with body `{ provider: "UPSTOX", component: "quote", instruments: [{ canonicalId: "cat:v1|NSE|CASH|EQUITY|ISIN:INE585B01010", nativeIdentifier: "NSE_EQ|INE585B01010" }] }` | One complete snapshot: `availability: AVAILABLE`, `complete: true`, provenance `provider-rest`, numeric ltp/OHLC/volume; zero failures after bounded `CATALOG_WRITE_BUSY` retries. Off-hours: honest freshness reporting as in A4 is acceptable |

### Gate C — shutdown safety

| # | Scenario | Pass criteria |
|---|---|---|
| C1 | Orderly API shutdown during streaming | No partial writes (integrity ok after), subscriptions/config persisted, supervisor stops cleanly |

**Fail conditions (any):** auth rejected, connection never reaches STREAMING,
zero observations, fabricated/stale-as-fresh data, AMBIGUOUS/conflict errors
in apply path, FYERS path disturbed, secrets appearing in logs/output.
On any fail: capture evidence, revert (§6), diagnose offline. Do not iterate
live more than twice without re-plan.

## 5. Evidence capture (sanitized)

- API log excerpts for A1–A6/B1/C1 (tokens/credentials never printed; the
  credential store is only read by the driver via its existing seams).
- `GET /api/market/subscriptions` and runtime/status views captured at A3/A5
  (subscription persisted; STREAMING state) as evidence artifacts.
- Run notes: token-expiry-mid-run behavior if observed, reconnect/backoff
  observations beyond first STREAMING, depth-component check optional.
- Snapshot JSON for A4/B1 (market data values are fine to record).
- Evidence file in operator tmp (`G4_UPSTOX_EVIDENCE_2.md` pattern), following
  the 2026-11-30 format. No secrets copied anywhere.

## 6. Revert (mandatory after evidence, regardless of pass/fail)

1. Restore both `index.ts` hunks to `mode: "locked"`.
2. Restart the API cleanly (`bun run dev:api`; watch-mode hot-reload will
   re-read the file, but a clean restart is the unambiguous proof) and
   confirm locked behavior (on-demand reads `503 unavailable`;
   runtimes report locked; no credential reads for Upstox).
3. Full suite + typecheck green; `git diff` shows zero remaining activation
   changes. Standing activation (keeping Upstox live) is a **separate**
   decision after this verification report — not automatic on PASS.

## 7. Risks and mitigations

- **Token validity:** analytics token recorded expiry 2027-10-12 (G4); A1
  re-validates before any stream attempt. Expired/rejected → stop, no retry loop.
- **Market hours:** verification outside market hours still proves the path
  via `initial_feed` (G4 precedent); freshness must report honestly.
- **Catalog refresh interplay:** API startup triggers the freshness-gated
  catalog refresh. Necessary condition: do not run Stage G on a process start
  that will also perform an unplanned refresh. Running after today's refresh
  completes (same IST day — freshness gate skips) is fine; running on a later
  IST day is also fine provided the refresh is planned/expected that day.
- **FYERS stale token noise:** expected auth errors in logs; do not chase
  FYERS login in this plan (separate gate, user browser login required).
- **Rate/subscription limits:** single-instrument subscription only (A2);
  no bulk subscribing.

## 8. Approvals

- Plan audit: required before execution (independent, read-only).
- Execution: separate explicit approval after plan audit READY.
- Standing activation decision: separate approval after verification report.

## Outcome (2026-12-12)

- Plan audit READY (iceman-free, corrections folded at `97830e5`).
- Executed same day under owner approval: Gate A PASS (validate
  AUTHENTICATED exp. 2027-10-12; MARUTI subscription STREAMING with real
  snapshot; restart resilience; FYERS non-interference), Gate B PASS
  (on-demand complete snapshot, zero failures), Gate C PASS (integrity ok
  post-shutdown). Evidence: `G4_UPSTOX_EVIDENCE_2.md` (operator tmp).
- Reverted to locked and re-verified, per plan. **Standing activation then
  approved by owner and committed as `8d4e968`** (Upstox streaming live +
  M5 on-demand/futures-chain reads live with `settings` =
  SqliteProviderSettings; REST historical/option-chain registration remains
  locked pending M5 Phase 4B). Deep audit READY; full suite 1954 pass;
  live smoke of standing config PASS. FYERS live verification remains
  gated on user login (daily token).

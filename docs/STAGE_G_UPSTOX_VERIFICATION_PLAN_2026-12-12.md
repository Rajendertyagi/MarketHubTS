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
  (`broker-upstox/src/stream.ts`) and REST `responseKeyHint` lookup.
- Live DB state: post-F1a/F2 applied; tonight's catalog refresh (separate
  plan) should complete **before** this verification so the two live
  operations never interleave. Recommended order: refresh tonight
  (2026-12-13 IST), Stage G verification next IST day.

## 3. Change under review (reversible, single file)

`apps/api/src/index.ts` only:

- Gate A hunk: Upstox driver `createUpstoxDriver({ mode: "locked" })` →
  `createUpstoxDriver({ mode: "live", credentials })` (same `credentials`
  object already used by the FYERS live composition).
- Gate B hunk (only if Gate A passes): `createM5ReadServices({ mode: "locked", catalog })`
  → live mode with `credentials`/`settings`/`catalog` per the G4 precedent;
  REST provider registration stays locked unless the on-demand path requires
  it (G4 activated M5 read services only — confirm at execution preflight
  against current `m5-composition.ts` signatures).

No other file changes. Revert = restore both hunks to `locked` (exact inverse).

## 4. Scenarios and pass/fail criteria

### Gate A — live streaming (primary)

| # | Scenario | Pass criteria |
|---|---|---|
| A1 | Credential validation `POST /api/provider/UPSTOX/validate` | `authState: AUTHENTICATED`, future `expiresAt`; transient `CATALOG_WRITE_BUSY` may be retried (G0 guard) |
| A2 | Subscribe one liquid NSE equity with a current UPSTOX mapping (e.g. MARUTI `NSE_EQ|INE585B01010`, as G4) via `PUT /api/market/subscriptions` | Accepted; durable subscription persisted |
| A3 | Runtime reaches `connectionState: STREAMING`, `lastError: null`, resolution available | Observed in runtime/status output |
| A4 | `GET /api/market/snapshot` returns a real Upstox observation | `availability: AVAILABLE`, numeric `ltp`, 5-level depth present, OHLC present; freshness reported honestly (outside market hours: `UNAVAILABLE` freshness with trusted provider timestamp is a PASS, not a failure — no fabricated data) |
| A5 | Restart resilience: restart API, subscription restored from durable store, streaming resumes without re-subscribing | STREAMING again; same canonical observation path |
| A6 | FYERS non-interference | FYERS runtime state/logs unchanged in kind (stale-token auth errors expected and unrelated); Upstox path unaffected |

### Gate B — on-demand REST quote/depth (secondary, only after Gate A passes)

| # | Scenario | Pass criteria |
|---|---|---|
| B1 | `POST /api/on-demand/quotes` provider UPSTOX, component `quote`, same instrument/native as A2 | One complete snapshot: `availability: AVAILABLE`, `complete: true`, provenance `provider-rest`, numeric ltp/OHLC/volume; zero failures after bounded `CATALOG_WRITE_BUSY` retries |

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
- Snapshot JSON for A4/B1 (market data values are fine to record).
- Evidence file in operator tmp (`G4_UPSTOX_EVIDENCE_2.md` pattern), following
  the 2026-11-30 format. No secrets copied anywhere.

## 6. Revert (mandatory after evidence, regardless of pass/fail)

1. Restore both `index.ts` hunks to `mode: "locked"`.
2. Restart API; confirm locked behavior (on-demand reads `503 unavailable`;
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
  catalog refresh. Execute Stage G on an IST day whose catalog refresh is
  already done (or accept the refresh running first, per the separate
  refresh plan — never both unplanned).
- **FYERS stale token noise:** expected auth errors in logs; do not chase
  FYERS login in this plan (separate gate, user browser login required).
- **Rate/subscription limits:** single-instrument subscription only (A2);
  no bulk subscribing.

## 8. Approvals

- Plan audit: required before execution (independent, read-only).
- Execution: separate explicit approval after plan audit READY.
- Standing activation decision: separate approval after verification report.

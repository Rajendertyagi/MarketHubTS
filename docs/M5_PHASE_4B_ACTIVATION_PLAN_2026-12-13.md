# M5 Phase 4B Activation Plan — Provider-Backed Historical & Option-Chain Reads (2026-12-13)

> **SUPERSEDED (2026-12-13)** by [`M5_PHASE_4B_EXECUTION_PLAN.md`](M5_PHASE_4B_EXECUTION_PLAN.md).
> Do not execute this plan. Retained as historical record of the preliminary design;
> the execution plan's WP 4B-0…4B-5 sequence governs.

> **Status:** PLAN ONLY. No activation, credential use, API start, or live
> provider call is authorized by this document. Execution requires plan-audit
> READY plus separate explicit approval. Authority:
> `docs/M4_STAGE_G_M5_PHASE_4B_DATA_COMPLETION_PLAN.md` (offline implementation
> complete; remaining work is authorized real-provider verification, not
> rebuilding), `docs/PROJECT_STATUS.md` §14.

## 1. Objective

Activate the already-implemented offline REST providers for historical candles
and option-chain snapshots (WP5A–WP5D adapters, mocked-fetch tested) by
switching the production REST registration from `locked` to `live`, then
verify real retrieval per provider against explicit pass/fail criteria, and
audit actual coverage/entitlement. On-demand quote/depth and futures-chain
reads are already live (Stage G standing activation, `8d4e968`) and are out
of scope except as regression checks.

## 2. Verified current state (2026-12-13)

- Stage G streaming: Upstox standing live (verified 2026-12-12, token valid
  to 2027-10-12); FYERS streaming verified live 2026-12-12 with a fresh token
  (daily 06:30 IST expiry — continuity requires daily re-login).
- REST registration: `createRestProviderRegistration({ mode: "locked" })`
  (`apps/api/src/index.ts:480`) → `historicalProviders`/`optionChainProviders`
  empty; historical/option-chain services therefore have no live providers.
- Live-mode factory exists and is type-enforced:
  `createRestProviderRegistration({ mode: "live", credentials, settings })`
  constructs `UpstoxHistoricalProvider`, `FyersHistoricalProvider`
  (shared FYERS cooldown), `UpstoxOptionChainProvider`,
  `FyersOptionChainProvider` (`m5-composition.ts:69-93`). No calls at
  construction; wrappers read credentials at request time and fail closed
  when none configured.
- **Not yet proven by any live call:** historical-candle retrieval (live or
  expired intervals), option-chain retrieval, account entitlements, and
  rate-limit behavior for either provider. Catalogue-refresh success and
  streaming verification do **not** prove REST entitlement.

## 3. Change under review (one activation hunk + two stale-comment updates, reversible) — SUPERSEDED, DO NOT EXECUTE

`apps/api/src/index.ts` (activation hunk) plus comment-only updates in two route files:

```ts
const restProviders = createRestProviderRegistration({ mode: "locked" });
→
const restProviders = createRestProviderRegistration({ mode: "live", credentials, settings });
```

(`credentials` = SqliteCredentialStore, `settings` = SqliteProviderSettings —
both already constructed in the same composition root.) The activation change
also updates two stale route comments that claim no live providers are wired
(`apps/api/src/historical-routes.ts`, `apps/api/src/snapshot-routes.ts`) —
comment-only, no behavior change. Revert = restore `mode: "locked"` (historical
fetch returns 200 with `providersTried: []`; snapshot capture returns 422
`capture_unavailable`; stored candles/snapshots persist and remain readable).

Sequencing within activation: the single hunk wires **both** providers at
once — code sequencing cannot be Upstox-only. Only *verification* is
Upstox-first (standing long-lived token), then FYERS (requires same-day fresh
login; token expires 06:30 IST next day). FYERS REST calls with a stale token
fail closed per call (`FYERS_TOKEN_EXPIRED`/auth-required) while Upstox works —
that is the expected pre-login state, not an activation failure; FYERS calls
must never fabricate data.

## 4. Preconditions

- [ ] Plan audit READY + separate execution approval.
- [ ] Fresh verified DB backup (VACUUM INTO + integrity check).
- [ ] API stopped; working tree clean except known untracked files.
- [ ] Owner re-verifies the data-only app arrangement remains valid under
      post-April-2026 SEBI retail-algo rules (per upstream plan §5.2/§11.1) —
      recorded as an explicit checklist item, not assumed.
- [ ] FYERS login performed same IST day as FYERS verification steps
      (token valid until next 06:30 IST).
- [ ] ACTIVE catalog mappings confirmed (readonly) for every verification
      symbol/provider pair (historical service requires an ACTIVE mapping per
      provider or returns REQUEST_ERROR; snapshot capture resolves/validates
      mappings fail-closed) — MARUTI/NIFTY/BANKNIFTY/FINNIFTY/SENSEX targets
      must resolve before any live fetch.
- [ ] Upstox token still valid (validate endpoint or expiry setting check).
- [ ] API restarted after the activation code change (clean start; watch-mode
      hot-reload alone is not the proof).
- [ ] Catalog freshness: verification API starts will SKIP catalog refresh if
      already refreshed today IST (expected; not a failure).

## 5. Verification scenarios (pass/fail per provider)

### Gate H — historical candles

| # | Scenario | Pass criteria |
|---|---|---|
| H1 | Live interval fetch: liquid NSE equity (e.g. MARUTI) `1day` recent range via historical service/route | Rows returned, canonical mapping correct, provenance = provider; stored to candle cache |
| H2 | Intraday fetch: NIFTY index `5minute` (or provider-supported interval) recent range | Rows returned or honest UNAVAILABLE with reason; no fabricated candles |
| H3 | Expired contract history: recently expired NIFTY option contract, provider-supported expired interval (Upstox: 1/3/5/15/30min + day, Plus-gated; FYERS: columns-driven) | Rows returned **or** honest no-data/unavailable with entitlement reason recorded — either is a PASS if truthful; fabricated/partial-as-complete is FAIL |
| H4 | Entitlement probe: one request outside documented entitlement (if safely probeable) | Honest error/unavailable surfaced; no retry storm |

### Gate O — option-chain snapshots

| # | Scenario | Pass criteria |
|---|---|---|
| O1 | NIFTY nearest-expiry option chain snapshot capture | Snapshot stored immutably with envelope provenance; strikes/OI/IV/Greeks as provider-supplied (nulls where unavailable, never fabricated) |
| O2 | BANKNIFTY or FINNIFTY chain (second underlying) | Same honesty criteria |
| O3 | SENSEX chain (BSE) | Same honesty criteria; BSE facts recorded with source attribution (upstream caveat: BSE site blocked independent retrieval during study — reconfirm expiry/lot from provider master at execution) |

### Gate R — rate limits & failure honesty

| # | Scenario | Pass criteria |
|---|---|---|
| R1 | FYERS pacing: burst of historical/chain requests within documented limits (5/s, 50/min, 5000/day) | Shared cooldown engages; no account block triggered by the verification itself (pace conservatively, small counts) |
| R2 | Stale-token behavior (FYERS after expiry or Upstox with token removed in a temp composition — never by deleting live credentials) | Honest unavailable/error; no fabricated data; streaming path unaffected |

### Gate C — coverage audit (after H/O pass)

Produce an entitlement/coverage matrix from measured results: per provider ×
dataset (live candles by interval class, expired candles, option chains by
underlying incl. SENSEX, futures chain already live) → AVAILABLE / NO_DATA /
ENTITLEMENT_DENIED / ERROR with dates. Record against documented limits;
anything UNVERIFIED stays explicitly unverified in status docs.

## 6. Evidence capture (sanitized)

- Per-gate request/response summaries (counts, intervals, provenance,
  availability reasons) — never credential values, never raw auth headers.
- Coverage matrix (§5 Gate C) as the durable artifact (operator tmp +
  summary in status docs).
- API log excerpts for activation/verification windows.

## 7. Risks and mitigations

- **FYERS daily token:** REST calls fail after 06:30 IST without re-login —
  honest UNAVAILABLE is the designed behavior; verification must run same-day
  as login. Standing activation therefore has a daily operational prerequisite
  for FYERS (owner decision §9).
- **Rate-limit account block (FYERS):** exceeding per-minute limits >3×/day
  blocks the account for the rest of the day (documented). Verification uses
  minimal request counts; the shared cooldown instance throttles 429/503 with
  Retry-After, but there is **no automatic breach counter** in code
  (`markFyersAccountBlock` is manual/explicit) — account-block avoidance
  depends on conservative operator pacing, not enforcement.
- **Entitlement surprises:** documented limits are not account guarantees;
  H4/O-gates record actuals honestly.
- **Storage growth:** live candle/snapshot writes grow the DB; retention
  settings already govern candles/snapshots (existing retention classes).
  Verification fetches are small; no bulk backfill in this plan.
- **SEBI retail-algo rules (Apr 2026):** arrangement re-verification is a
  precondition (§4), not assumed.

## 8. Rollback

Restore `mode: "locked"` (single line), restart, and confirm the exact
post-rollback response shapes: historical fetch returns 200 with
`providersTried: []` and empty candles/gaps (no provider attempted);
snapshot capture returns 422 `capture_unavailable` ("no provider available");
stored candles/snapshots remain readable via the provider-independent read
paths. Stored candles/snapshots fetched during verification persist (they are
valid provider data with provenance); no deletion on rollback.

## 9. Open owner decisions

1. **FYERS daily-login cadence:** accept that FYERS REST (and streaming)
   require a fresh login every IST day for standing operation?
2. **Backfill scope:** on-demand/scheduled-sync only (recommended for v1 —
   no bulk backfill in this plan), or authorize bounded historical backfill?
3. **Rate-limit pacing budget:** conservative verification counts accepted
   as the standing pacing posture?
4. **Activation timing vs FYERS login:** the single hunk wires both providers
   at once (Upstox-only code sequencing is not possible). Activate on a day
   when FYERS login is fresh and verify Upstox first, or activate any day
   accepting FYERS REST fails closed until the next login?

## 10. Approvals

- Plan audit: required before execution (independent, read-only).
- Execution: separate explicit approval after plan audit READY.
- Standing activation is the execution itself (revert path §8); coverage
  audit (§5 Gate C) closes the phase.

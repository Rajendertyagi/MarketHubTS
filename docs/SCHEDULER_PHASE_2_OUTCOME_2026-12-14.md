# Phase 2 Outcome Record — Historical Scheduler & Backfill

> **Status:** Phase 2 COMPLETE and independently audited **READY** (2026-12-14). Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md) §7 Phase 2. This record authorizes nothing; Phase 3 needs its own approval.

## Delivered

| WP | Commit | Content |
|---|---|---|
| 2a | `a1561ba` | Pure IST schedule/cursor/chunk helpers (`lastCompletedCandleStart`, `planIncrementalRange`, `planHistoricalChunks`) |
| 2b | `3286780` | End-to-end cancellation (`AbortSignal` through timeout/retry/adapters/service/wrappers; abortable waits; never retried) |
| 2c-1 | `55e178a` | Pure shared rate-gate accounting (owner Q3/Q6 ceilings, lanes, per-bucket windows, timestamp-only pruning) |
| 2c-2 | `b18fcbd` | Request-context ALS, durable store seam, gated fetch runtime, `RATE_GATE_DEFERRED` propagation |
| 2d | `8402cca` | One-chunk runner (coalesced enqueue, claim, bounded chunk, checkpoint, finish/pause, cancellation, lifecycle) + replay-safe persisted outcome |
| 2-fix | `c7257eb` | Audit remediation: busy/auth/timeout classification, latest-candle query, empty policy, no 30-day fallback, heartbeat, mid-flight cancel |
| 2-wire | `5df6c42` | Audit B2: shared rate gate wired at composition (per-provider state, URL→quota-domain routing, gated `FetchLike` in every REST adapter, INTERACTIVE context on REST/MCP paths) |
| 2-final | `<this commit>` | Residual minors: auth residual keyed on persisted rows, empty backoff from cadence, resume resets empty counter, deterministic repair docs, window pruning at dispatch, abort-listener cleanup, config deleted/disabled handling, no stacked occurrence behind a pending job, formatting |

## Audit history

- Phase 2 audit of `8402cca`: **NOT READY** (2 blocking, 6 majors, minors).
- Re-audit of `5df6c42`: **READY** (all blocking/major closed; 18 non-blocking minors listed).
- This record commits the cheap minors; the rest are dispositioned below.

## Remaining minors (non-blocking) and dispositions

| # | Item | Disposition |
|---|---|---|
| 1 | Periodic heartbeat during a fetch longer than the 120 s lease | **Deferred to Phase 3** (long backfills). The lease-owner checkpoint guard already prevents a reclaimed job from being advanced; a stalled chunk becomes INTERRUPTED and resumes from its cursor. |
| 3 | Spacing race: assess→sleep→record without re-assessment | **Deferred to Phase 3/4.** Production has one scheduler worker (sequential); concurrent dispatch arises only when manual requests overlap. A serialized dispatch queue belongs with the backfill runner. |
| 4 | Hour-class intervals (`60m`+) use UTC-epoch floors, not IST-session anchors | **Open owner decision.** Never includes the in-progress candle, so no bad data; alignment may lag by <1 bucket for hour classes. Revisit if session anchoring matters. |
| 6 | `providerRequests` stores `providersTried.length`, not physical requests | **Accepted.** Physical request counting is owned by the rate gate; the job field is a diagnostic of providers tried and is named accordingly in the view. |
| 7 | Checkpoint rejection labelled `WRITE_COORDINATOR_BUSY` | **Accepted.** The outcome is retryable; the precise cause (lost lease / non-monotonic cursor) is logged. |
| 9 | Two-bucket overlap removed when a cursor floor exists | **Owner decision recorded:** the floor is authoritative (never re-request an excluded range). Overlap matters only before the first terminal job. |
| 10 | Fixed 60 s retry for `RATE_GATE_DEFERRED` | **Deferred.** The gate state does not expose a wait hint yet; 60 s is conservative and bounded. |
| 14 | INTERACTIVE context not set on quote/futures REST and MCP snapshot capture | **Must be set when those paths are activated** (Phase 3/4). Unclassified callers default to the capped lane, never bypass. |
| 15 | Interactive traffic counts toward the shared FYERS daily counter | **Documented behavior of owner decision Q3:** the counter includes all counted requests; only the ceiling is limited to scheduled/backfill admission. |
| 16 | No owner reset route for corrupt gate state | **Planned in S5** (UI/API phase); recovery is manual until then. |
| 17 | Runner test gaps (auth branch, mid-flight cancel, 5-empty park, repository `latestForConfig`/`latestFloorFor`) | **Tracked backlog.** Core behaviors are covered through the repository and service suites; these runner-level paths are queued for the Phase 3 integration tests. |

## Gates retained

Scheduler is **not composed in production** (Phase 4). No live backfill was run. FYERS expired intraday stays OFF; Upstox expired stays Plus-denied. Free-tier decision (2026-12-13) unchanged.

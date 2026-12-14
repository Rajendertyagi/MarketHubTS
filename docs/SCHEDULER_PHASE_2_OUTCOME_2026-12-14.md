# Phase 2 Outcome Record — Historical Scheduler & Backfill

> **Status:** Phase 2 COMPLETE. Code independently audited **READY** at `c26fb86` (2026-12-14; final confirmation), with final figures 2,146 pass / 0 fail in CI run `49250836404`. Governing plan: [`SCHEDULER_AND_BACKFILL_PLAN.md`](SCHEDULER_AND_BACKFILL_PLAN.md) §7 Phase 2 and §16–§17. This record authorizes nothing; Phase 3 needs its own approval.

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
| 2-final | `d071680` | Residual minors: auth residual keyed on persisted rows, empty backoff from cadence, resume resets empty counter, deterministic repair docs, window pruning at dispatch, abort-listener cleanup, config deleted/disabled handling, no stacked occurrence behind a pending job, formatting |
| R0–R2 | `760425c` | Identical-value repair merge; durable scheduled bounds and cursor resume; per-provider outcome aggregation (owner Q1) |
| R3 | `d6579ca` | INTERACTIVE context on all live REST/MCP paths; per-bucket serialized admission; persisted, bounded windows (owner Q3) |
| R4a | `3556688` | Migration `0016` chunk ledger; atomic `CandleRepository.withWriteTransaction` seam (owner Q2) |
| R4b | `1855d46` | Service `fetchChunk`/`persistChunk` split; runner commits candles, notes, ledger-guarded counters and cursor atomically |
| R5 | `e5280e7` | R5 audit fixes: sentinel never a 1970 floor, BACKFILL context, no-eligible-provider pause, sentinel cursor resume |
| R6a–R6f | `0ddb912` | Transient-vs-empty pause split; no write scope over provider HTTP (preflight 503 only); auth normalization (401, FYERS -8/-15/-16/-17); pause diagnostics; completion-time heartbeat; IST session-anchored intraday grid |
| R6-fix | `c26fb86` | MCP capture INTERACTIVE regression; commit-time stamps on the main branches; no-eligible diagnostics; repository finish-diagnostics test; non-vacuous F5 |

## Audit history

- Phase 2 audit of `8402cca`: **NOT READY** (2 blocking, 6 majors, minors) → remediation `c7257eb` + wiring `5df6c42`.
- Re-audit of `5df6c42`: **READY** (18 non-blocking minors listed).
- Independent full audit at `8ca7f0a`: Phase 1 READY; Phase 2 **NOT READY** (2 P1: transient parked as empty, write scope over HTTP; P2: auth normalization, diagnostics, heartbeat, intraday alignment; Phase 4 gate: interactive queue). R-series approved by the owner.
- R5 re-audit of `1855d46`: **NOT READY** (M-1 sentinel floor) → `e5280e7` → **READY**.
- R6 re-audit of `0ddb912`: **NOT READY** (M1 MCP capture context) → `c26fb86` → **READY (Phase 2 accepted)**.

## Remaining residuals (non-blocking, tracked)

| Item | Disposition |
|---|---|
| Periodic heartbeat during a fetch longer than the 120 s lease | **Deferred to Phase 3.** The lease-owner checkpoint guard prevents a reclaimed job from being advanced; a stalled chunk becomes INTERRUPTED and resumes from its cursor. |
| `providerRequests` records providers tried, not physical requests | **Accepted.** Physical counting is owned by the rate gate; the job field is a diagnostic and named accordingly. |
| Fixed 60 s retry for `RATE_GATE_DEFERRED` | **Deferred.** The gate state exposes no wait hint yet; 60 s is conservative and bounded. |
| No owner reset route for corrupt gate state | **Planned in S5** (UI/API phase); recovery is manual until then. |
| 401 mapping in option-chain adapters and on-demand/futures services | **Tracked, outside R6 scope** (R6c covered the historical adapters). |
| Job-repository writes bypass the write coordinator; heartbeat not `B` priority | **Tracked**; checkpoint is already inside the candle transaction. |
| Load-sensitive Windows teardown flakes (pre-existing tests) | **Environment-only**; CI (Linux) green repeatedly. |
| Runner-level test gaps (e.g. mid-flight cancel re-read) | **Tracked backlog** for Phase 3 integration tests. |

## Gates retained

Scheduler is **not composed in production** (Phase 4). No live backfill was run. FYERS expired intraday stays OFF; Upstox expired stays Plus-denied. Free-tier decision (2026-12-13) unchanged. **R6g (interactive-first queue with bounded aging) is a mandatory Phase 4 activation gate.**

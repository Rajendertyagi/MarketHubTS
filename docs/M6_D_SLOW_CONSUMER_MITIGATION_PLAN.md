# M6-D — Slow-consumer mitigation follow-up (bounded planning only)

> **Document type:** Bounded **planning-only** document. It is **not** an implementation authorization, **not** an acceptance record, **not** a status authority, and **not** a repository-wide permission grant. It grants no permission to change code, tests, manifests, lockfiles, DB, or to commit, push, merge, rebase or perform destructive cleanup.
> **Status:** **PLANNING ONLY — awaiting independent audit before any implementation authorization.**
> **Repository / branch / HEAD:** `Rajendertyagi/MarketHubTS` · `develop` · `7926809adc3fdd80c9ed648602bf21fe554d3674` (verified at planning time; working tree `ahead 3` of `origin/develop`).
> **Date:** 2026-11-24
> **Governing docs:** [`PROJECT_MANAGER_PROTOCOL.md`](PROJECT_MANAGER_PROTOCOL.md) (§4 12-element assignment, §4.1 18-question Option and Metadata Impact Assessment, §4.3 review checklist, §5 reporting, §6 quality/safety); [`ENGINEERING_STANDARDS.md`](ENGINEERING_STANDARDS.md); [`M6_D_E_PLAN.md`](M6_D_E_PLAN.md) (§5.4/§5.7 residual risk, §8.1 gate); [`M6_D_FANOUT_EVIDENCE.md`](M6_D_FANOUT_EVIDENCE.md) (§4 slow-consumer evidence, §6 named decision); [`MCP_INTERFACE.md`](MCP_INTERFACE.md) (§8.1 subscription/notification design); [`M6_PLAN.md`](M6_PLAN.md) (§6 subscriptions, §7 lifecycle); [`TESTING_AND_ACCEPTANCE.md`](TESTING_AND_ACCEPTANCE.md); [`AGENTS.md`](../AGENTS.md) (invariants, protected boundaries).
> **Permission boundary (explicit):** This follow-up is a **separately authorized, narrowly scoped** investigation/mitigation of the named acceptance decision **"D slow-consumer residual risk"**. It does **not** by itself authorize implementation. **M6-D remains unaccepted** until this follow-up is implemented, independently reviewed, its gate passes, **and** the separate M6-D §8.1 gate passes. **Phase 3 and all other gated work stay locked** until this follow-up passes **and** the M6-D gate passes. No commit/push without separate, explicit authorization.

**Fact labels used throughout:**

| Label | Meaning |
|---|---|
| **[VERIFIED]** | Independently read/confirmed in this planning session from the named local file/line or local git state. |
| **[AGENT-REPORTED]** | Reported by the task/product-owner context or prior research; corroborated where a local source exists, but not re-fetched from the network in this session. |
| **[USER-APPROVED]** | Explicit product-owner decision/requirement quoted or paraphrased from the task context. |
| **[RECOMMENDED — NOT APPROVED]** | This plan's recommendation; it is a proposal, not an authorization or an accepted fact. |
| **[UNRESOLVED]** | Must be determined by measurement, implementation or independent review; no value is invented here. |

---

## §0 Read this first — plain English for the product owner

**What the problem is, simply.** When an MCP client asks for live notifications, the server opens a dedicated SSE "listen" stream for that client. The SDK we use (`@modelcontextprotocol/server` 2.4.0) puts each notification frame into that stream's queue. **[VERIFIED]** The SDK does this with a plain `controller.enqueue(...)` call and does **not** check how full the queue is, and it offers **no setting** to cap the number of frames or bytes per stream (`listenRouter-Bartj63y.mjs:182-189, 223`). If a client stops reading its stream but leaves it open, frames keep piling up in memory. With many clients or a long time, that memory could grow without limit.

**What we know today.** The existing fan-out evidence measured only **20 updates** on one deliberately unread stream: **22 queued frames / 4,126 bytes**, and the publisher was not blocked (0.21–0.31 ms) **[VERIFIED]** (`docs/M6_D_FANOUT_EVIDENCE.md` §4). That is a small, short test. It does **not** prove what happens under sustained load, and it does **not** establish a safe upper bound. The named decision **"D slow-consumer residual risk"** is therefore **OPEN** and owned by the product owner, and it blocks M6-D acceptance **[VERIFIED]** (`M6_D_FANOUT_EVIDENCE.md` §6; `M6_D_E_PLAN.md` §5.4/§8.1).

**What the product owner decided.** **[USER-APPROVED]** The product owner does **not** accept the current unbounded per-subscription memory risk. They authorize a **separate, narrowly scoped follow-up** to investigate and implement the **smallest reliable mitigation**, with these requirements: (1) investigate SDK-supported mechanisms first; (2) establish a defensible per-subscription memory or queued-message bound; (3) define safe behavior when a consumer exceeds that bound; (4) verify healthy subscribers and canonical market-data publishing remain unaffected; (5) add sustained-load tests demonstrating bounded resource usage and correct cleanup; (6) avoid a second event system, unnecessary infrastructure, or unrelated changes. Do not expand M6-D scope silently. Keep separately tracked and independently reviewed. M6-D remains unaccepted until this follow-up is complete, reviewed, and its gate passes. Do not unlock Phase 3 or other gated work automatically.

**What this document does and does not do.** It records the investigation, evaluates the realistic options against the actual SDK source, recommends one approach, and defines the tests, bound-derivation procedure, acceptance criteria and file boundaries. It **does not** change any code, run any implementation, or grant commit/push rights. Every recommendation is marked **[RECOMMENDED — NOT APPROVED]** and every number that must be measured is marked **[UNRESOLVED]** rather than invented.

**Next actions (plain English):**
1. An independent reviewer audits this plan (KEEP or findings).
2. Only after separate product-owner authorization, an implementer carries out the bounded assignment in §9 using the narrow file list in §8.
3. The implementer measures sustained load to derive the actual bound (§5), adds the tests (§6), and records evidence in `docs/M6_D_FANOUT_EVIDENCE.md`.
4. Code → verify → `opencode/iceman-free` audit → fix/re-audit until KEEP (§10).
5. Only then can the named decision be proposed as **CLOSED**, and only then can the separate M6-D §8.1 gate be attempted. Phase 3 stays locked throughout.

---

## §1 Verified current state

### 1.1 SDK source evidence (all [VERIFIED] this session)

| Fact | Exact source |
|---|---|
| Installed/pinned SDK version is `2.4.0`. | `package.json:27` — `"@modelcontextprotocol/server": "2.4.0"`. |
| `createListenRouter(options)` reads `bus`, `onerror`, `maxSubscriptions` (default 1024), `keepAliveMs` (default 15000). | `node_modules/.bun/@modelcontextprotocol+server@2.4.0/node_modules/@modelcontextprotocol/server/dist/listenRouter-Bartj63y.mjs:163-165` (option reads; signature at `:162`). |
| New listen streams are refused when `open.size >= maxSubscriptions` (in-band `-32603`, before ack). | `listenRouter-Bartj63y.mjs:167-171`. |
| `writeFrame` calls `controller.enqueue(encoder.encode(frame))` with **no** `desiredSize`/backpressure check; errors go to `onerror`. | `listenRouter-Bartj63y.mjs:182-189`. |
| The `ReadableStream` is created with **no** custom `queuingStrategy` (default strategy only). | `listenRouter-Bartj63y.mjs:223-246`. |
| Teardown paths: `cancel()` → `teardown(false)`; abort signal → `teardown(false)`; graceful `teardown(true)` writes a completion result then closes. | `listenRouter-Bartj63y.mjs:197-222, 243-251`. |
| The handler returns a web-standard `Response(readable, { status: 200, headers: text/event-stream, ... })`. | `listenRouter-Bartj63y.mjs:253-261`. |
| `CreateMcpHandlerOptions` exposes only `legacy`, `onerror`, `responseMode`, `bus`, `maxSubscriptions`, `keepAliveMs`, `maxRequestBodySize` — **no** per-stream queue/byte option. | `createMcpHandler-DzlXH0KL.d.mts:253-325`. |
| `responseMode` `'json'` drops mid-call notifications but **listen streams are always SSE regardless** — so it is not a bound for listen streams. | `createMcpHandler-DzlXH0KL.d.mts:280-292`. |
| The returned handler is `{ fetch, close, notify, bus }`; `fetch` is a bound arrow property that can be detached/wrapped. | `createMcpHandler-DzlXH0KL.d.mts:326-360`. |
| `notify` publishes to **every** open subscription stream opted in via the bus; no per-subscription handle is exposed on the public handler. | `createMcpHandler-DzlXH0KL.d.mts:346-353`. |
| `bus` is a public option; when omitted an in-process `InMemoryServerEventBus` is created. | `createMcpHandler-DzlXH0KL.d.mts:293-301`. |

**Conclusion [VERIFIED]:** SDK 2.4.0 has **no** per-stream byte/frame bound and **no** public per-subscription teardown. Any mitigation must be application-level and minimal.

### 1.2 SDK version / spec facts

- **[VERIFIED locally]** `MCP_INTERFACE.md:138` records the latest stable protocol as `2026-07-28` and the latest stable TypeScript SDK as `2.4.0` (verified 2026-11-19), with a re-verify-at-implementation instruction. `package.json:27` pins 2.4.0.
- **[AGENT-REPORTED]** The task context states SDK 2.4.0 is the latest stable per the GitHub releases API as of 2026-10-23, and that no newer version offers a per-stream bound. This was **not** re-fetched from the network in this planning session; the local docs above corroborate the 2.4.0 pin. Re-verify at implementation start; do not assume a newer version changes the conclusion without reading its source.
- **[AGENT-REPORTED, locally corroborated]** Official MCP 2026-07-28 subscriptions spec: cancellation = client closes the SSE stream (HTTP) or sends `notifications/cancelled` (stdio); server teardown SHOULD send graceful completion then close; on stdio no subscription state survives reconnect; **no protocol-level per-stream memory bound is defined**. Local corroboration: `MCP_INTERFACE.md:32, 38, 109, 111, 115, 138` (listen-only notifications, read-after-notify, reconnect re-open + cursor catch-up, graceful close, cancellation by closing SSE stream).

### 1.3 Bridge and composition (all [VERIFIED])

- `apps/api/src/mcp-notification-bridge.ts`: one process-lifetime bridge; `MARKET_SNAPSHOT_URI = "markethub://market/snapshot"` (`:5`); `start()` subscribes once to `service.subscribe()` (`:36-45`); every `LiveChangeEvent` maps to one `notifier.resourceUpdated(MARKET_SNAPSHOT_URI)` with **no market payload** (`:14-23, 38-44`); errors contained via best-effort `onError` (`:31-33, 41-43`); `stop()` idempotent (`:46-51`).
- `apps/api/src/index.ts:31-38`: `MCP_MAX_SUBSCRIPTIONS = 64`, `MCP_KEEP_ALIVE_MS = 15_000`, `MCP_MAX_REQUEST_BODY_BYTES = 4 MiB`. Comment explicitly notes the SDK has no per-stream frame/byte cap.
- `apps/api/src/index.ts:149-164`: `createMcpHandler(...)` created once with those bounds and `onerror` logging.
- `apps/api/src/index.ts:166-175`: bridge created once with `mcpHandler.notify`, then `start()`.
- `apps/api/src/app.ts:253-254` → `apps/api/src/mcp-routes.ts:60-62`: the handler is mounted by calling `options.handler.fetch(c.req.raw)`. This is the seam where a bounded fetch wrapper can be inserted in composition (`index.ts`) without touching SDK internals.

### 1.4 Fan-out evidence and tests (all [VERIFIED])

- `docs/M6_D_FANOUT_EVIDENCE.md` §4: slow-consumer test — 20 updates, 22 queued frames / 4,126 bytes on one unread stream, publish 0.21–0.31 ms, healthy 20/20, heap Δ ~0 MB, status 200 / `text/event-stream`. §5: `maxSubscriptions` bounds stream count only. §6: decision **"D slow-consumer residual risk"**, owner product owner, **OPEN**, blocks D acceptance; do not change 64 or 50 ms on account of it.
- `tests/mcp/fanout.test.ts:64`: `FANOUT_LATENCY_BUDGET_MS = 50` (do not change merely for consistency). `:134-210`: unread-stream test drains to count frames/bytes and asserts publisher not blocked. `:212-237`: slow notification-handler test.
- `docs/M6_D_E_PLAN.md:197, 199, 354, 371, 373, 392`: records the limitation, the OPEN decision, and that no custom queue was added; §8.1 gate requires the decision to be CLOSED before D acceptance.

### 1.5 Baseline and preserved user work (all [VERIFIED])

- Full-suite baseline at HEAD `7926809`: **1095 pass / 0 fail** (local, not CI) **[AGENT-REPORTED from task context; not re-run in this planning session]**. Re-run at implementation start and record actual results.
- Working tree at planning time: `## develop...origin/develop [ahead 3]`; ` M docs/REFERENCES.md`; `?? docs/PENDING_REQUIREMENT_PREBUILT_OPTIONS.md`. **These are pre-existing user work and must be preserved untouched** — do not stage, modify, revert or delete them.
- No commit, push, merge, rebase or destructive cleanup was performed in this planning session.

---

## §2 Investigation findings — SDK-supported mechanisms examined

Each mechanism below was checked against the SDK source in §1.1. **[VERIFIED]** unless labeled otherwise.

| Mechanism | What it actually does | Sufficient as a per-stream bound? |
|---|---|---|
| `maxSubscriptions` (default 1024; app sets 64) | Refuses new listen streams when `open.size >= maxSubscriptions` (`listenRouter-Bartj63y.mjs:164, 167-171`). | **No.** Bounds **stream count only**, not frames/bytes per stream. Already set to 64; do not change it for this follow-up. |
| `keepAliveMs` (default 15000; app sets 15000) | Periodic `: keepalive\n\n` comment frame (`listenRouter-Bartj63y.mjs:165, 240`). | **No.** It *adds* frames; it is not a bound. |
| `bus` option | Public event source; `serve()` calls `bus.subscribe(listener)` per stream (`listenRouter-Bartj63y.mjs:163, 235-239`; `.d.mts:293-301`). | **Not by itself.** It is the event source, not a per-stream queue. It is a public seam but exposes no per-subscription backpressure signal or teardown handle. |
| Abort signal / `cancel()` | `cancel()` → `teardown(false)`; abort → `teardown(false)` (`listenRouter-Bartj63y.mjs:243-251`). | **No.** Teardown-only, reactive to client disconnect/abort; no proactive bound while the client stays connected but silent. |
| `ReadableStream` queuing strategy | SDK creates the stream internally with the **default** strategy; no `queuingStrategy` option is exposed (`listenRouter-Bartj63y.mjs:223`). | **No — not configurable via options.** A custom strategy would require SDK internals (fork/patch), which is out of scope. |
| `responseMode` | `'json'` drops mid-call notifications, but **listen streams are always SSE** (`.d.mts:280-292`). | **No.** Irrelevant to listen streams. |
| `maxRequestBodySize` | POST body cap (`.d.mts:315-324`). | **No.** Request-side only. |

**Finding [VERIFIED]:** No SDK-supported per-stream byte/frame bound exists in 2.4.0. Any mitigation must be **application-level and minimal**, using only public seams (the replaceable web-standard `Response` body and/or the public `bus` option), with **no SDK fork, no custom protocol, and no second event system**.

---

## §3 Mitigation options — concrete, minimal, evaluated against source

### Option A — Bounded SSE response-body wrapper at the composition layer **[RECOMMENDED — NOT APPROVED]**

**Mechanism (corrected — actively drained, application-owned buffer).** Wrap `handler.fetch` in `apps/api/src/index.ts` composition (the handler is mounted via `handler.fetch(c.req.raw)` at `mcp-routes.ts:62`). For responses whose `Content-Type` is `text/event-stream`, the wrapper takes `response.body.getReader()` on the SDK's `ReadableStream` and runs an **application-owned bounded pull loop**: it actively reads upstream chunks as the SDK produces them and appends them to an **explicit application-owned bounded buffer** (a queue of encoded SSE byte chunks), feeding the downstream `ReadableStream` from that buffer only as the consumer pulls. The cap counts **encoded SSE bytes and/or frames** (each upstream chunk is one SDK `writeFrame` enqueue — `listenRouter-Bartj63y.mjs:182-189`). When the buffer would exceed the cap (consumer not draining), the wrapper calls `reader.cancel(reason)` on the upstream reader and closes/terminates the downstream response.

**Why this actually bounds memory [VERIFIED + RECOMMENDED].** Bytes are buffered in the **application wrapper, not in the SDK**. The wrapper **actively drains** the SDK stream into that buffer, so the SDK's internal `ReadableStream` queue stays near-empty — unread chunks accumulate only in the application-owned bounded buffer, which is capped — and cannot grow past the cap; on overflow the wrapper cancels the upstream reader, which triggers the SDK's `cancel()` → `teardown(false)` → bus unsubscribe, stopping further enqueues at the source. A passive downstream wrapper that only counts chunks when pulled would **not** work: an unread client stops pulls, so the wrapper would never observe the backlog while the SDK's internal queue kept growing. The active pull loop is the essential correction.

**Feasibility against source [VERIFIED]:** `createMcpHandler` returns a web-standard `Response` with a `ReadableStream` body (`listenRouter-Bartj63y.mjs:253-261`); `fetch` is a bound arrow property that can be detached/wrapped (`.d.mts:326-338`); the SDK's `cancel()` teardown is wired to the stream (`listenRouter-Bartj63y.mjs:243-245`). **No SDK internals are touched** — this uses only public web-streams and Response APIs, adds no second event system and no new infrastructure.

**Normative cancellation requirement [RECOMMENDED — NOT APPROVED].** Explicit upstream cancellation leading to SDK `cancel()`/`teardown(false)` is a **design requirement, not a test hope**. The concrete mechanism is `reader.cancel(reason)` on the upstream reader on overflow (equivalently an `AbortController` + `pipeTo(..., { signal })` that aborts the source). The wrapper must **not** rely on downstream close alone. T2 (§6) must prove the resulting teardown by black-box observables (§6 T2), not by inspecting SDK internals.

**Safe overflow behavior — client-visible contract [RECOMMENDED — NOT APPROVED].** Chosen contract: on overflow the wrapper cancels upstream and ends the downstream response with a **plain EOF (clean `controller.close()`)**, with no synthesized completion frame. The client should treat this EOF as **terminal for that listen stream** and re-open `subscriptions/listen`, then re-read `markethub://market/snapshot` / `markethub://events/live` via read-after-notify. This is acceptable under the 2026-07-28 model because notifications are change signals only — no market data is lost when a stream ends, since the client re-reads authoritative state. A spec-perfect graceful completion frame is **optional** and deliberately not synthesized: the SDK generates that frame internally with the subscription ID (`listenRouter-Bartj63y.mjs:197-209`), and reproducing it from the wrapper would duplicate SDK protocol logic and risk an ID mismatch; a plain EOF is fully recoverable via read-after-notify. Diagnostic fields to log via the existing best-effort seam: event name, reason (`slow_consumer_bound_exceeded`), observed buffered bytes/frames vs cap, and a bounded error message. This decision must be recorded in `docs/M6_D_FANOUT_EVIDENCE.md`. **[UNRESOLVED]** The exact cap metric (bytes vs frames vs both) and the close-vs-error choice are fixed by measurement/implementation and verified by §6 before review.

### Option B — Application-level per-subscription watchdog in the bridge/notifier path **[REJECTED as primary]**

**Mechanism considered.** Track outstanding notifications per subscription and tear down the offending subscription when a bound is exceeded.

**Why rejected [VERIFIED]:** The public handler exposes `notify` that publishes to **all** opted-in streams via the bus (`.d.mts:346-353`); there is **no public per-subscription handle or teardown**. The SDK's `unsubscribe`/`teardown` are internal to `serve()` (`listenRouter-Bartj63y.mjs:197-222, 235-241`). Implementing this would require SDK internals or a custom bus that fakes per-subscription identity — i.e., a second event system / SDK fork, which the product owner explicitly excluded. **Infeasible without SDK internals; do not pursue.**

### Option C — Coalesce redundant `resourceUpdated` notifications at the event source **[REJECTED as primary; optional complement]**

**Mechanism considered.** All M6-D notifications are the same change signal for the stable URI `markethub://market/snapshot`, with no payload (`mcp-notification-bridge.ts:14-23`). The spec treats notifications as change signals; clients re-read the snapshot/feed (read-after-notify) (`MCP_INTERFACE.md:32, 109, 111`). Therefore redundant signals within a coalescing window carry no new information and could be dropped.

**Why rejected as the primary bound [VERIFIED + RECOMMENDED]:** Coalescing bounds the **rate** of enqueue (≤1 frame per window), not the **absolute** queue size — a permanently unread stream still accumulates one frame per window indefinitely. It therefore does **not** by itself establish a hard per-subscription bound. It may be kept as an **optional complement** to reduce steady-state pressure, but adding it increases scope; the default recommendation is **Option A alone**, with coalescing considered only if sustained-load evidence shows it is necessary, and only with reviewer approval.

### Recommendation **[RECOMMENDED — NOT APPROVED]**

Adopt **Option A** as the smallest reliable mitigation that actually bounds memory using only public seams. Keep **Option C** as a documented, optional complement (not part of the default scope). Reject **Option B** outright. Do not change `maxSubscriptions = 64`, the 50 ms budget, or any other existing constant for consistency (§5).

---

## §4 Chosen design (if authorized)

**Mechanism [RECOMMENDED — NOT APPROVED].** A small bounded-stream helper, owned by this follow-up, applied in `apps/api/src/index.ts` composition by wrapping the handler's `fetch` before it is passed to `createApp`:

1. Call the original `handler.fetch(request)`.
2. If the returned `Response` is an SSE stream (`Content-Type: text/event-stream`), take `response.body.getReader()` and run an **application-owned bounded pull loop** that actively drains upstream chunks into an **explicit bounded buffer** (encoded SSE bytes/frames, cap from §5), feeding a downstream `ReadableStream` from that buffer only as the consumer pulls.
3. Return a new `Response` with the bounded downstream readable and the original status/headers.
4. On overflow, call `reader.cancel(reason)` (**normative**, §3 Option A), close the downstream response with a plain EOF, and log a diagnostic via the existing `onerror`/logger seam. Upstream cancellation triggers SDK `cancel()` → `teardown(false)` → bus unsubscribe → enqueues stop; downstream close alone is not relied upon.

**Handler identity and shape [RECOMMENDED — NOT APPROVED].** The wrapper must return/preserve the same `McpHttpHandler` object shape: `fetch` wrapped, with `close`, `notify` and `bus` delegated unchanged (`.d.mts:326-360`). It is applied in `apps/api/src/index.ts` **before** the bridge is created and before `createApp`, so the bridge uses the same handler identity (`index.ts:170` — `mcpHandler.notify`), the app receives that same handler (`index.ts:180`), and shutdown calls `close()` on that same identity (`index.ts:192, 215`). The route continues to call `handler.fetch(c.req.raw)` (`mcp-routes.ts:62`). No second handler instance is created.

**Where it lives (narrow).** The helper may live in `apps/api/src/mcp-notification-bridge.ts` (already an allowed file) and be exported for composition use, or in a new D-owned module only if the independent reviewer approves the extra file. Composition wiring is in `apps/api/src/index.ts`. No change to `mcp-routes.ts`, `app.ts`, `packages/mcp-core/src/factory.ts`, or SDK internals is required for the recommended design.

**Safe behavior when the bound is exceeded [RECOMMENDED — NOT APPROVED].** The chosen client-visible contract is a **plain EOF** on the offending subscription's response (no synthesized completion frame — see §3 Option A for justification). The client treats that EOF as terminal for that listen stream, re-opens `subscriptions/listen` and re-reads the snapshot/feed via read-after-notify; no market data is lost because notifications are change signals only. The event is logged via the existing best-effort diagnostic path (event name, reason, observed vs cap, bounded message) and recorded in `docs/M6_D_FANOUT_EVIDENCE.md`; it never throws into a canonical mutation.

**How healthy subscribers and publishing remain unaffected [RECOMMENDED — NOT APPROVED].** The wrapper is per-response and only acts when its **application-owned buffer** actually reaches the measured cap. Healthy subscribers that drain normally never reach the cap and see byte-for-byte identical frames. Canonical publishing (`MarketDataService.track()` → bridge → `notifier.resourceUpdated()`) is unchanged: the bridge still publishes one signal per canonical change; the wrapper acts only on the response of a slow client. The existing fan-out test (`tests/mcp/fanout.test.ts`) must still pass unchanged, proving publisher latency and healthy delivery are unaffected.

**Why no second event system / infrastructure [RECOMMENDED — NOT APPROVED].** The design adds no second event bus, worker, table, broker, Redis, custom SSE, custom resumability or SDK fork. The bounded buffer is an internal implementation detail of the per-response wrapper — not a new event system, queue service or infrastructure component. It uses the web-standard `Response`/`ReadableStream` that the SDK already returns and the existing composition/logging seams. The single canonical source (`MarketDataService.subscribe()`) and the one process-wide bridge remain unchanged.

---

## §5 Defensible bound — measurement-derived, not invented

**Principle [USER-APPROVED + RECOMMENDED].** The bound must be derived from sustained-load measurements, not chosen by arithmetic convenience. No numeric value is asserted in this plan **[UNRESOLVED]**.

**Derivation procedure [RECOMMENDED — NOT APPROVED]:**
1. Extend the local, in-process harness (`tests/mcp/fanout.test.ts` pattern) to publish a **sustained** sequence of canonical changes (e.g. hundreds to thousands over time, with realistic inter-update intervals) through the complete bridge path, with: (a) one deliberately unread stream, (b) one healthy draining subscriber, and (c) the publisher.
2. Record, at intervals: queued frames and encoded bytes on the unread stream (by draining a parallel copy or by instrumenting the wrapper counter), publisher latency, healthy-subscriber delivery count and latency, and heap delta.
3. Identify the **normal burst envelope** for a healthy subscriber (max frames/bytes queued during normal draining) and the **memory ceiling** acceptable for a single local owner with ≤64 streams.
4. Set the high-water mark to a documented multiple of the observed healthy burst envelope (e.g. a small integer multiple, rounded), such that: it is comfortably above normal bursts (no false teardown of healthy clients) and the worst-case memory (`mark × maxSubscriptions × avg frame bytes`) is an explicit, acceptable ceiling. Record the exact number, the raw measurements, and the arithmetic in `docs/M6_D_FANOUT_EVIDENCE.md`.
5. If measurements show a healthy subscriber can transiently exceed the proposed mark, raise the mark with evidence or add the optional coalescing complement (§3 Option C) — never lower it arbitrarily or change `maxSubscriptions`/50 ms.

**Relationship to existing constants [VERIFIED].** `MCP_MAX_SUBSCRIPTIONS = 64` (`index.ts:38`) and `FANOUT_LATENCY_BUDGET_MS = 50` (`fanout.test.ts:64`) are **unchanged** by this follow-up. The new bound is orthogonal: 64 bounds stream count, 50 ms bounds publish latency, the new mark bounds per-stream queued frames/bytes.

**Meaning of "exceeded" and exact safe action [RECOMMENDED — NOT APPROVED].** "Exceeded" = the wrapper's **application-owned buffer** reaches the measured cap (encoded bytes and/or frames) while the consumer has not drained. The exact safe action is: call `reader.cancel(reason)` on the upstream reader (normative — §3 Option A), end that subscription's downstream response with a plain EOF, log via the existing diagnostic seam, leave all other streams and the publisher untouched, and rely on read-after-notify for the client to recover. The precise cap metric (frames vs bytes vs both) and the close-vs-error choice are **[UNRESOLVED]** and must be fixed by the implementation and verified by §6 tests before review.

---

## §6 Tests (sustained-load, deterministic, local-only, no live network)

All tests are local, in-process, synthetic, pinned to `2026-07-28`, and use the real SDK handler + real bridge path (no providers, no external network). **[RECOMMENDED — NOT APPROVED]**

| Test | What it proves | Acceptance mapping |
|---|---|---|
| **T1 — sustained unread stream is bounded** | Publish a long sequence of canonical changes to one deliberately unread stream; assert the **application-owned buffer** never exceeds the measured cap (encoded bytes/frames), that upstream `reader.cancel(reason)` is invoked on overflow, and that the downstream response ends with EOF — using the same test-only composition seam allowed by T2 if direct internal observation is needed (kept out of the production API surface). | Bound established (§7.1); safe overflow (§7.2). |
| **T2 — cleanup / teardown verified (black-box)** | The public handler exposes only `fetch/close/notify/bus` — **no `openCount` and no SDK-internal inspection**. After overflow, prove teardown by: (a) publishing N additional canonical changes and asserting the bounded stream receives **no further `resourceUpdated` frames**; (b) asserting a healthy sibling subscriber **still receives** those N changes; (c) asserting `handler.close()` completes cleanly; (d) optionally, draining for a bounded interval and asserting keepalive no longer advances. If a test-only diagnostic seam is needed (e.g. the wrapper exposing a counter/cancel flag in **test composition only**), state it explicitly and keep it **out of the production API surface**. | Cleanup verified (§7.5); normative cancellation (§3 Option A). |
| **T3 — healthy subscriber unaffected** | With a slow/unread stream present, a healthy draining subscriber receives every notification with latency within the existing 50 ms budget and no drops/duplicates. | Healthy subscribers unaffected (§7.3). |
| **T4 — canonical publishing unaffected** | Assert publisher latency stays within the existing budget and the bridge's `onError` count stays 0; canonical state mutations are unchanged. | Publishing unaffected (§7.3). |
| **T5 — bound derivation evidence** | Record raw sustained-load measurements (frames, bytes, heap, latency) into `docs/M6_D_FANOUT_EVIDENCE.md` with the arithmetic deriving the mark. | Bound established with evidence (§7.1). |
| **T6 — regression** | Existing `tests/mcp/fanout.test.ts`, `tests/mcp/subscriptions.test.ts`, `tests/mcp/notification-bridge.test.ts` and M6-E tests remain unchanged and pass. | No unrelated changes (§7.6). |

**Determinism:** use fixed update counts/intervals and the existing pinned-version client pattern (`fanout.test.ts:81-86`); avoid wall-clock-dependent assertions beyond the existing generous budgets. No live provider connection, no REST verification, no network.

---

## §7 Acceptance criteria

1. **Bound established with evidence** — a per-subscription queued-frame/byte high-water mark is derived from sustained-load measurements, with raw data and arithmetic recorded in `docs/M6_D_FANOUT_EVIDENCE.md`; no invented number.
2. **Safe overflow behavior defined and tested** — the exact action when the mark is exceeded is documented and proven by T1; it never throws into canonical state and never affects other subscribers.
3. **Healthy subscribers and canonical publishing unaffected** — T3/T4 pass; existing fan-out latency (50 ms) and delivery assertions hold; `maxSubscriptions = 64` unchanged.
4. **Sustained-load evidence** — T1/T5 demonstrate bounded resource usage over a sustained sequence, not just 20 updates.
5. **Cleanup verified** — T2 proves teardown, bus unsubscribe and no handle/timer leaks after the bound is hit.
6. **No second event system / infrastructure / unrelated changes** — diff contains only §8 allowed files; no new bus/queue/worker/table/dependency/SDK fork; no provider activation, Stage G, M5 4B or M7 changes; pre-existing user work untouched.
7. **Verification** — focused tests pass; `bun run typecheck`; `bun run build`; diff-check against §8; full suite shows **no new failures vs the accepted baseline 1095 pass / 0 fail at `7926809`** (re-run and record actual results; local, not CI).
8. **Independent review KEEP** — `opencode/iceman-free` audit of the actual diff; fix and re-audit until KEEP (§10).
9. **Decision disposition** — the named decision **"D slow-consumer residual risk"** may be proposed as **CLOSED** only after this follow-up passes its gate and review; owner remains the product owner. **[UNRESOLVED until then]**
10. **M6-D acceptance still separate** — this follow-up passing does **not** accept M6-D; the §8.1 gate must still pass independently.
11. **Phase 3 stays locked** — no gated work is unlocked automatically by this follow-up.

---

## §8 Allowed / protected files (narrow; no repository-wide permission)

**Allowed (only if the bounded assignment needs them):**
- `apps/api/src/mcp-notification-bridge.ts` — host the bounded-stream helper (or export it for composition).
- `apps/api/src/index.ts` — composition wiring of the bounded `fetch` wrapper only.
- `apps/api/src/app.ts` — **only if** composition cannot be wired in `index.ts` (reviewer approval required; not expected for the recommended design).
- `tests/mcp/fanout.test.ts` — extend with sustained-load/slow-consumer assertions (D-owned).
- A new focused slow-consumer test file under `tests/mcp/` (D-owned).
- `docs/M6_D_FANOUT_EVIDENCE.md` — record sustained-load evidence and the derived bound.
- This plan file — corrections/clarifications only, with reviewer approval.

**Protected (must not be modified):**
- SDK internals — **no fork, no patch** of `node_modules` or any SDK dist file.
- `packages/mcp-core/src/factory.ts` and all of `packages/mcp-core` source.
- All other application source not listed above (including `apps/api/src/mcp-routes.ts`, `apps/api/src/app.ts` unless explicitly approved, all provider adapters, realtime/market-core/database packages).
- Manifests, lockfiles, DB/migrations, config schemas.
- M6-B4 files, M6-E files, all other phase plans and acceptance records.
- Provider activation, Stage G, M5 Phase 4B, M7 and any gated work.
- Pre-existing user work: `docs/REFERENCES.md` (modified) and `docs/PENDING_REQUIREMENT_PREBUILT_OPTIONS.md` (untracked) — preserve untouched.
- No commit, push, merge, rebase, amend or destructive cleanup.

---

## §9 Mandatory assignment formats (completed now — no TBD)

> **No `TBD` tokens.** `[UNRESOLVED]` marks measurement/implementation decisions that must be resolved with evidence before review/KEEP; it is not a placeholder or an omitted answer. Every `[UNRESOLVED]` item in this plan has a defined resolution procedure (§5 bound derivation, §3 Option A cap metric/overflow contract) and is closed by recorded evidence, not by assumption.

### 9.1 Twelve-element assignment (protocol §4) — completed

| # | Element | Answer |
|---|---|---|
| 1 | Objective | Investigate and implement the smallest reliable mitigation for slow MCP subscription consumers: a defensible per-subscription queued-frame/byte bound with safe overflow behavior, without a second event system or unrelated changes. Close the named "D slow-consumer residual risk" decision. |
| 2 | Verified current state | SDK 2.4.0 has no per-stream bound (`listenRouter-Bartj63y.mjs:182-189, 223`); options have no queue setting (`.d.mts:253-325`); bridge publishes one stable URI signal (`mcp-notification-bridge.ts`); evidence covers only 20 updates / 22 frames / 4,126 bytes (`M6_D_FANOUT_EVIDENCE.md` §4); decision OPEN (§6); baseline 1095/0 at `7926809`. |
| 3 | Exact scope | Bounded SSE response-body wrapper with measured high-water mark; sustained-load tests; evidence update; decision disposition. No change to 64/50 ms, no new capability. |
| 4 | Architectural direction | One canonical source and one bridge unchanged; use public web-standard Response/ReadableStream seam; no SDK fork, no second event system, no custom protocol; notifications remain change signals with read-after-notify. |
| 5 | Files allowed to change | Narrow list in §8: `mcp-notification-bridge.ts`, `index.ts` (composition), `app.ts` only if needed, D-owned tests, `M6_D_FANOUT_EVIDENCE.md`, this plan. |
| 6 | Protected areas | §8 protected list: SDK internals, `packages/mcp-core`, all other source, manifests/lockfiles/DB, B4/M6-E files, provider activation/Stage G/M5 4B/M7, user work. |
| 7 | Non-goals | No new MCP tool/resource/prompt, no new REST endpoint, no frontend selector, no provider identity change, no live provider connection, no commit/push, no M6-D acceptance, no Phase 3 unlock. |
| 8 | Acceptance criteria | §7 (11 items), including evidence-derived bound, safe overflow, healthy/publisher unaffected, cleanup, no second system, focused+full suite vs 1095/0, typecheck/build/diff-check, independent KEEP. |
| 9 | Required tests | §6 T1–T6: sustained unread bound, cleanup/teardown, healthy subscriber, canonical publishing, bound-derivation evidence, regression. |
| 10 | Verification instructions | Local in-process, pinned `2026-07-28`, no network; run focused tests, `bun run typecheck`, `bun run build`, diff-check, full suite vs baseline; record actual commands/results. |
| 11 | Expected report format | §11: exact HEAD/status before/after, files changed, mechanism and bound evidence, test commands/results, full-suite vs baseline, review outcome, decision disposition, remaining issues. |
| 12 | Option and Metadata Impact Assessment | Completed below (§9.2) — all 18 questions answered with justified N/A. |

### 9.2 Eighteen-question Option and Metadata Impact Assessment (protocol §4.1) — completed

> This is a mitigation of an **existing** capability (M6-D notifications), not a new user-facing option. "N/A" answers are justified by that scope, not blank. All answers are planning answers **[RECOMMENDED — NOT APPROVED]** and must be re-confirmed against live source at implementation start.

| # | Question (protocol §4.1) | Answer |
|---|---|---|
| 1 | New selectable options, capabilities, entities or config fields? | **None.** No new user-facing option, selector or config field. The bound is an internal, measurement-derived constant, not a selectable option. N/A justified by mitigation-only scope. |
| 2 | Who owns their source of truth (exact module/contract/registry)? | Unchanged. Notification topic: `apps/api/src/mcp-notification-bridge.ts` (`MARKET_SNAPSHOT_URI`). Handler bounds: `apps/api/src/index.ts`. The new bound is owned by the D-owned helper/evidence, not a new registry. |
| 3 | Shared contract enums, backend capabilities, domain data or user-managed values? | **None added.** N/A — mitigation only; no enum/capability/domain value introduced. |
| 4 | How does each consumer (WebUI, MCP, REST/SSE, adapters) obtain them? | Unchanged: MCP clients receive `notifications/resources/updated` on `subscriptions/listen` and re-read `markethub://market/snapshot` / `markethub://events/live`; WebUI/REST/SSE use existing routes. No new consumer path. |
| 5 | Does an existing API/schema/registry/repository already provide the information? | **Yes.** The stable URI and read-after-notify mechanism already exist (`mcp-notification-bridge.ts`, `MCP_INTERFACE.md` §8.1). No new source needed. |
| 6 | Is a new discovery/read API necessary, or is a direct shared-package import sufficient? | **No new API.** Direct composition wiring plus existing handler/bridge seams are sufficient. |
| 7 | How does the UI update when new values are registered, without a frontend-list edit? | **No UI change.** No value is registered that the UI could display. N/A — no frontend-list edit. |
| 8 | Cache invalidation / refresh behavior needed? | **None introduced.** Notifications remain change signals; clients re-read snapshot/feed (read-after-notify). No new cache hint or invalidation path. |
| 9 | Any metadata fields sensitive or unsafe to expose? | **None added.** No credentials, tokens, secrets, provider-native identifiers or sensitive config in the bound, tests or docs. N/A — nothing new exposed. |
| 10 | Tests proving frontend/backend consistency and no duplicate definition? | §6 T3/T4/T6 prove healthy delivery and unchanged fan-out behavior; no frontend constant is added, so no duplicate definition is possible. |
| 11 | Shared contract impact — existing enum/schema changed; all consumers updated? | **None.** No shared enum/schema changed; all consumers unchanged. N/A — mitigation only. |
| 12 | Provider/runtime registration impact — fixed `UPSTOX`/`FYERS` contract preserved? | **Preserved.** No provider identity, capability or availability value changes; fixed `UPSTOX`/`FYERS` contract untouched. |
| 13 | MCP tool/resource/prompt impact — descriptor derived from same registration source? | **No new operation.** No tool/resource/prompt added or changed; descriptors remain derived from the same `packages/mcp-core` registration source. |
| 14 | REST/SSE/WebUI consumer impact — which consumers read it, any hardcoding today? | **None.** No consumer reads a new value; no hardcoding introduced or removed. N/A — mitigation only. |
| 15 | Domain-data discovery impact — bounded/paginated domain API if large/changing? | **No new domain API.** Existing bounded/paginated snapshot/feed reads remain the catch-up mechanism; unchanged. |
| 16 | Configuration persistence impact — can MCP on-demand ops avoid silently changing config? | **No config change.** The bound is an internal constant, not user-managed configuration; MCP on-demand operations remain side-effect-free. |
| 17 | Forward compatibility — new value appears without a frontend/second backend list edit? | **No new value introduced.** N/A — no frontend or second backend list edit; mitigation only. |
| 18 | Dependency direction — circular import introduced? | **No new dependency, no circular import.** The helper uses web-standard APIs and existing composition seams; `import type` where applicable; dependency direction unchanged. |

---

## §10 Execution controls

1. **Separate authorization required.** This document grants no implementation permission. Implementation begins only after explicit product-owner authorization of the bounded assignment in §9.
2. **Narrow scope only.** Implement exactly §8 allowed files; stop and ask before touching anything else. Do not expand M6-D scope silently.
3. **Code → verify → audit loop.** Implement, then run §6/§7 verification, then submit the actual diff to `opencode/iceman-free` for independent audit. If findings: fix and re-audit until **KEEP**. Do not claim KEEP or test success without recorded evidence.
4. **No publication.** No commit, push, merge, rebase, amend or destructive cleanup without separate, explicit authorization. Preserve pre-existing user work.
5. **Decision and gates.** The named decision "D slow-consumer residual risk" may be proposed as **CLOSED** only after this follow-up passes its gate and independent review; the product owner owns the disposition. **M6-D remains unaccepted** until this follow-up passes **and** the separate §8.1 gate passes. **Phase 3 and all other gated work stay locked.**
6. **Re-verify at implementation start.** Confirm HEAD, SDK version/source, baseline suite result and preserved user work against live state; record exact SHAs.

---

## §11 Final report format + reference index

### 11.1 Expected implementation report format (when authorized)

- Exact HEAD and `git status --short --branch` before and after; confirm no commit/push.
- Files changed (must match §8) and diff summary; confirm protected files and user work untouched.
- Mechanism implemented: exact bound value, counter semantics, overflow action, and how cancellation/teardown was verified.
- Bound-derivation evidence: raw sustained-load measurements and arithmetic, recorded in `docs/M6_D_FANOUT_EVIDENCE.md`.
- Test commands and actual results: focused tests (T1–T6), `bun run typecheck`, `bun run build`, diff-check, full suite vs baseline **1095 pass / 0 fail at `7926809`** (local, not CI).
- Independent review outcome (`opencode/iceman-free`): KEEP or findings + fixes + re-audit evidence.
- Completed 12-element assignment (§9.1) and 18-question assessment (§9.2) re-confirmed against live source.
- Decision disposition proposed for "D slow-consumer residual risk"; explicit statement that M6-D acceptance and Phase 3 remain gated.
- Complete / incomplete / unverified items and remaining issues.

### 11.2 Reference index

| Reference | Relevance |
|---|---|
| `docs/M6_D_SLOW_CONSUMER_MITIGATION_PLAN.md` (this file) | Planning authority for this follow-up. |
| `docs/M6_D_FANOUT_EVIDENCE.md` §4, §5, §6 | Slow-consumer evidence, `maxSubscriptions` limitation, OPEN decision. |
| `docs/M6_D_E_PLAN.md` §5.4, §5.7, §8.1, §8.3 | Residual-risk record and M6-D acceptance gate. |
| `docs/PROJECT_MANAGER_PROTOCOL.md` §4, §4.1, §4.3, §5, §6 | Assignment format, impact assessment, review/report rules. |
| `docs/ENGINEERING_STANDARDS.md` | Canonical engineering standards. |
| `docs/MCP_INTERFACE.md` §8.1 | Subscription/notification design, read-after-notify, cancellation. |
| `docs/M6_PLAN.md` §6, §7 | Subscription and lifecycle design. |
| `docs/TESTING_AND_ACCEPTANCE.md` | Validation strategy. |
| `AGENTS.md` | Invariants and protected boundaries. |
| `apps/api/src/mcp-notification-bridge.ts` | Bridge and stable URI. |
| `apps/api/src/index.ts:31-38, 149-175` | Handler bounds and composition. |
| `apps/api/src/app.ts:253-254`, `apps/api/src/mcp-routes.ts:60-62` | Handler mount seam. |
| `tests/mcp/fanout.test.ts:64, 134-237` | Existing fan-out and slow-consumer tests. |
| `node_modules/.bun/@modelcontextprotocol+server@2.4.0/.../dist/listenRouter-Bartj63y.mjs:162-261` | SDK listen router source (no per-stream bound). |
| `node_modules/.bun/@modelcontextprotocol+server@2.4.0/.../dist/createMcpHandler-DzlXH0KL.d.mts:253-360` | SDK handler options and shape. |
| `package.json:27` | SDK 2.4.0 pin. |

---

**End of plan. No implementation, commit or push was performed in producing this document.**

# M6-D + M6-E — Notification Bridge, Event Delivery, and Protocol Acceptance

> **Status:** Execution plan for M6-D/E. **Source and tests now exist** — M6-D notification bridge and explicit capabilities (`apps/api/src/mcp-notification-bridge.ts`, `tests/mcp/subscriptions.test.ts`, `tests/mcp/notification-bridge.test.ts`, `tests/mcp/fanout.test.ts`) and M6-E integration/acceptance tests (`tests/mcp/http-integration.test.ts`, `stdio-modern.test.ts`, `legacy-compat.test.ts`, `conformance.test.ts`, `lan-simulation.test.ts`). **M6-D and M6-E are ACCEPTED (2026-11-25)**: the independent review gate (§8.1–§8.3) has passed; formal acceptance records are in §14 and the combined §8.3 gate is **PASSED** (§8.3.1). M6-B4 is separately **ACCEPTED (2026-11-25)** (record in [`M6_B_PLAN.md`](M6_B_PLAN.md) §12); M6-C acceptance is unchanged. The canonical completion plan [`M6_B4_D_E_COMPLETION_PLAN.md`](M6_B4_D_E_COMPLETION_PLAN.md) governed B4/D/E execution; its "Corrections published in `9f99b9a`; awaiting independent review; not implementation-authorized" wording is **historical** (superseded by the 2026-11-25 acceptance records). This document remains the governing plan; §14 is its acceptance record.
> **Last updated:** 2026-11-25 (final acceptance: §8.1/§8.2 checkboxes checked, §8.3 PASSED with §8.3.1 evidence, D/E acceptance records added in §14; earlier same-day reconciliation in §13 is historical; official MCP/SDK research re-verified 2026-11-21, §4)
> **M6-C acceptance baseline:** `32b034a38e9c0db134de13b9b51a9e12d1ffdee7` — the final reviewed M6-C commit, **not necessarily current `develop` HEAD**. Re-fetch `develop` and record its actual HEAD at implementation start (§2.1); this SHA is the accepted foundation the phases build on, not a claim about the live branch tip.
> **Depends on:** M6-A (`7860c7f`: Streamable HTTP at `/mcp` + retained STDIO, shared factory); M6-B1/B2/B3 (`0d58bbb`: tools, resources, prompts, cache hints, snapshot pagination); **M6-C accepted and closed at `32b034a`** (acceptance record in [`M6_C_PLAN.md`](M6_C_PLAN.md) §0). M6-B4 conformance/parity remains separately tracked.
> **Governing design:** [`M6_PLAN.md`](M6_PLAN.md) §3.1 (C1–C21 matrix), §3.2 (extensions), §3.3 (modern vs legacy), §6/§6.1 (subscriptions, cursors), §7 (lifecycle), §9.1 (activity outcomes), §10–§13 (phases, tests, acceptance, gates); [`MCP_INTERFACE.md`](MCP_INTERFACE.md) §8.1; [`TESTING_AND_ACCEPTANCE.md`](TESTING_AND_ACCEPTANCE.md). This is the single execution plan for M6-D and M6-E; it narrows the governing design and does not replace it.
> **Official references:** MCP 2026-07-28 [subscriptions](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions.md), [resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources.md), [discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover.md); TypeScript SDK [support guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md), [protocol versions](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/protocol-versions.md), [v2.4.0 `createMcpHandler` source](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/server/src/server/createMcpHandler.ts), [v2.4.0 `McpServer` source](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/server/src/server/mcp.ts), [latest release](https://api.github.com/repos/modelcontextprotocol/typescript-sdk/releases/latest) (`v2.4.0`, 2026-10-23). Consolidated in [`REFERENCES.md`](REFERENCES.md) §8.

## 1. Objective

Complete the final two M6 phases without creating a second event system or duplicating protocol behavior:

- **M6-D:** connect canonical MarketHub live-state changes to MCP `subscriptions/listen` notifications over the existing Streamable HTTP `/mcp` endpoint. Clients receive only notifications they explicitly requested, then read the relevant canonical resource/feed for data. Subscription lifecycle, acknowledgement, filtering, correlation, cancellation, concurrency limits and graceful close remain SDK-owned.
- **M6-E:** verify the composed behavior with the real official MCP client against the running Hono/Bun listener, verify modern STDIO behavior with a spawned process, prove transport/security/lifecycle behavior, and run one standalone in-process LAN simulation test. Physical LAN reachability is outside the revised M6 scope (user-approved change; §6.4). Close the remaining applicable C1–C21 matrix without confusing in-process tests with real transport evidence.

M6-D is a notification bridge, not a new market-data pipeline. M6-E is an acceptance phase, not a reason to redesign the working M6-A/B/C implementation.

## 2. Entry conditions and scope boundaries

### 2.1 Entry conditions

1. Re-fetch `develop` and inspect actual branch/working-tree state; the baseline above is the reviewed state, not a permanent fact.
2. M6-C must remain accepted and closed at `32b034a` (already satisfied — see `M6_C_PLAN.md` §0). Do not add another activity table, alter retention schema, or modify the activity UI as a prerequisite.
3. Keep **M6-B4** separate. Its conformance/parity unit work is not silently absorbed into M6-D; M6-E may consume B4 evidence and close end-to-end gaps, but B4 remains separately tracked until explicitly closed.
4. Re-verify the latest stable MCP specification and SDK release at implementation start. Reviewed latests: `2026-07-28` / `2.4.0`; do not assume they remain current.
5. M6-D must pass its phase gate (§8.1) before M6-E begins; both must pass the combined gate (§8.3) before either is declared complete.

### 2.2 Explicit non-goals

- No provider activation, authentication, live sockets or Stage G unlock. Tests use synthetic/injected state or the existing honest empty/unavailable provider state.
- No M7 alert-trigger records, alert feed persistence, scanner/watchlist workflows, or fabricated `markethub://events/alerts` data.
- No custom MCP JSON-RPC router, custom SSE implementation, separate legacy HTTP+SSE transport, custom resumability protocol, or hand-written subscription-ID handling.
- No Redis, broker, external pub/sub, database migration, activity schema change, new runtime service, or new third-party dependency.
- No new app login/RBAC layer; preserve the Host/Origin and local-owner/LAN boundary.
- No unrelated UI, REST/SSE, subscription coordinator or WebUI refactor.
- No promise of active live notification delivery over STDIO in M6 (see §5.6).

## 3. Verified repository baseline (re-checked at `32b034a`)

| Fact | Evidence |
|---|---|
| One `createMcpHandler` instance in composition; factory is pure | `apps/api/src/index.ts:125-132`; `packages/mcp-core/src/factory.ts:13-34` |
| Handler exposes `fetch`/`close`/`notify`/`bus`; no public health state | installed SDK `createMcpHandler-*.d.mts:336-360` |
| `ServerEvent` variants: `tools_list_changed`, `prompts_list_changed`, `resources_list_changed`, `resource_updated{uri}` | installed SDK `createMcpHandler-*.d.mts:115-127` |
| `ServerNotifier` = `toolsChanged()/promptsChanged()/resourcesChanged()/resourceUpdated(uri)` | installed SDK `createMcpHandler-*.d.mts:180-189` |
| `SubscriptionFilter` fields: `toolsListChanged`, `promptsListChanged`, `resourcesListChanged`, `resourceSubscriptions` | installed core `schemas-*.mjs:523-528` |
| Client `listen(filter, options?)` → `McpSubscription` with `honoredFilter`, `close()`, `closed: 'local'|'graceful'|'remote'` | installed client `client-*.d.mts:490-515,997` |
| Handler options: `bus?`, `maxSubscriptions?` (default 1024), `keepAliveMs?` (default 15000), `maxRequestBodySize?` (default 4 MiB), `onerror?`, `legacy?`, `responseMode?` | installed SDK `createMcpHandler-*.d.mts:277-324`; v2.4.0 source §4 |
| `MarketDataService.subscribe(listener)` is the canonical change source; `LiveStateStore` emits detached, revisioned `LiveChangeEvent` values and isolates listener exceptions | `packages/market-core/src/live/service.ts:36-37`; `packages/market-core/src/live/store.ts:75,107,117` |
| `LiveChangeEvent` variants: `item-updated`, `item-removed`, `provider-connection-changed` | `packages/contracts/src/live.ts:178-201` |
| `LiveEventHub` subscribes to the same source; bounded replay + `readAfter` with runtime-scoped `resumeCursor` / `snapshot-required` | `packages/realtime/src/hub.ts:201-209,310` |
| `markethub://events/live` resource exists with runtime-scoped cursor | `packages/mcp-core/src/resources.ts:196` |
| Activity records have `summaryJson` for separate notification outcomes | `packages/contracts/src/mcp-activity.ts`; `packages/mcp-core/src/activity.ts` |
| Shutdown order: coordinator → hub → handler → server → DB | `apps/api/src/index.ts:163-181` |
| `tests/mcp/http-smoke.test.ts` (real listener, class b) and `tests/mcp/stdio-modern.test.ts:20-59` (real spawned process) exist | repository |
| No dedicated `subscriptions.test.ts`, `http-integration.test.ts`, `conformance.test.ts`, `legacy-compat.test.ts`, or LAN evidence record | repository |

`GET /api/market/stream` is the application SSE transport, **not** the MCP `subscriptions/listen` channel. Live feed history is in-memory and bounded; a cursor from a previous process is not resumable.

## 4. Official protocol and SDK facts (fetched 2026-11-21)

| Official source | Verified behavior used by this plan |
|---|---|
| [Spec — Subscriptions](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions.md) | `subscriptions/listen` filter is `params.notifications` with `toolsListChanged`/`promptsListChanged`/`resourcesListChanged`/`resourceSubscriptions: string[]`. Server **MUST NOT** send unrequested types. First message **MUST** be `notifications/subscriptions/acknowledged` with `io.modelcontextprotocol/subscriptionId` in `_meta` and the honored subset; no notification before it. Every notification carries that ID; multiple concurrent subscriptions demultiplex by listen request ID. Client cancels by closing the SSE stream (HTTP) or `notifications/cancelled` (stdio); server-initiated close **SHOULD** send a successful `subscriptions/listen` result first. On stdio the client **MUST** re-send `subscriptions/listen` after reconnect — the server holds no subscription state across reconnections. |
| [Spec — Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources.md) | `resources.subscribe` capability enables resource-specific update notifications via the `resourceSubscriptions` listen filter; `resources.listChanged` is independent and only for a changing resource inventory. `notifications/resources/updated` is a change signal; the client re-reads the URI. |
| [Spec — Discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover.md) | Servers **MUST** implement `server/discover`. Response carries `supportedVersions`, `capabilities`, optional `instructions`, `ttlMs`/`cacheScope`, and identity at `_meta['io.modelcontextprotocol/serverInfo']` (not in the body). `serverInfo` is self-reported; MarketHubTS **MUST NOT** use it to drive behavior or security decisions. |
| [SDK — support guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md) | `createMcpHandler` returns `.notify.{toolsChanged,promptsChanged,resourcesChanged,resourceUpdated(uri)}` over an in-process bus (supply `ServerEventBus` for multi-process — not needed here). `serveStdio` routes the pinned instance's `send*ListChanged()` onto active subscriptions automatically. `ClientOptions.listChanged` auto-opens a listen stream intersected with advertised capabilities; `client.listen(filter)` opens explicitly. Graceful close resolves `McpSubscription.closed === 'graceful'`, abrupt `'remote'`. Modern cancellation closes the request SSE stream. Standard headers `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` required on modern request POSTs (mismatch → `-32020`); cache hints default `ttlMs: 0`/`cacheScope: 'private'`; `clientInfo` is a SHOULD. |
| [SDK — protocol versions](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/protocol-versions.md) | `legacy` era = 2024-10-07…2025-11-25 (`initialize`); `modern` = 2026-07-28 (per-request `_meta`). `createMcpHandler`/`serveStdio` serve both unless `legacy: 'reject'`. Change notifications are unsolicited on legacy, listen-only on modern. Deprecation is separate from era. |
| [SDK v2.4.0 `createMcpHandler` source](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/server/src/server/createMcpHandler.ts) | `McpRequestContext` carries `era` and `requestInfo`. For `subscriptions/listen` the factory **is** constructed to read `server.getCapabilities()`; the acknowledged filter reflects what the instance can actually deliver. `handler.close()` calls `listenRouter.closeAll()` (graceful completion for listen streams) **then** closes in-flight exchanges (aborting them). `onerror` is reporting-only. |
| [SDK v2.4.0 `McpServer` source](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/server/src/server/mcp.ts) | **Critical default:** `registerTool`/`registerResource`/`registerPrompt` each call `registerCapabilities({ tools\|resources\|prompts: { listChanged: getCapabilities().<domain>?.listChanged ?? true } })`. Leaving `listChanged` unset therefore advertises `true`. The constructor option shape is `new McpServer(serverInfo, { capabilities: { tools: {...}, resources: {...}, prompts: {...} }, cacheHints: {...} })`; `Server` copies `options.capabilities` into its capability set before registration. The listen router honors a filter bit only when the corresponding capability bit is `true` (`honoredSubset`: `allow = bit => capabilities === undefined || bit === true`). |
| [SDK — latest release](https://api.github.com/repos/modelcontextprotocol/typescript-sdk/releases/latest) | `v2.4.0` is still the latest stable release (published 2026-10-23); no newer stable SDK or protocol revision — target remains `2026-07-28` / SDK `2.4.0`. |

**Reconciliation:** the SDK reads capabilities from the per-request instance for listen, so capability advertisement is the precise control point for the honored filter (§5.3). **Because registration helpers default `listChanged` to `true` when absent, capabilities must be initialized explicitly before `register*` is called** (§5.3). The "ack-first with `subscriptionId`" decision is confirmed and now names the exact ack notification and `_meta` key. "No `resources/subscribe` on modern" is confirmed: use the `resourceSubscriptions` listen filter. "One bridge, no second STDIO bridge" is confirmed by `serveStdio`'s automatic `send*ListChanged()` routing. No capability in this plan depends on an unverified API assumption.

## 5. M6-D — Modern MCP notification bridge and event delivery

### 5.1 Architecture

```text
MarketDataService.subscribe()
        | LiveChangeEvent (revisioned canonical change)
        v
apps/api MCP notification bridge (one process-wide listener)
        | handler.notify.resourceUpdated("markethub://market/snapshot")
        v
createMcpHandler-owned ServerEventBus
        | SDK-owned filter + subscriptionId + SSE delivery
        v
HTTP clients with matching subscriptions/listen streams
        +--> resources/read: markethub://market/snapshot
        +--> resources/read: markethub://events/live?after=<resumeCursor>&limit=100
```

Responsibilities: `MarketDataService` is the canonical change source; `LiveEventHub` remains the bounded feed/replay source for REST/SSE and the existing `events/live` resource, not a second MCP notification source; `apps/api` owns one bridge subscription per process; `createMcpHandler` owns all HTTP listen streams; `packages/mcp-core` registers shared resources/tools/prompts and owns no background publisher. No new bus, queue, worker, table or broker.

### 5.2 Notification mapping

**M6-D notification topic:** `markethub://market/snapshot` (one stable URI). Every `LiveChangeEvent` variant changes or invalidates the canonical snapshot, so the bridge publishes exactly one `resources/updated` signal for that URI. Notifications carry only the URI and SDK metadata — no market payload, credentials or provider-native identifiers, and no custom notification methods.

After notification the client: (1) re-reads `markethub://market/snapshot`; (2) reads `markethub://events/live?after=<resumeCursor>&limit=100` with its saved cursor; (3) on a `snapshotRequired` response, re-reads the snapshot and bootstraps a **no-cursor** feed read (see below). `events/live` is a parameterized template — do not publish cursor-specific template URLs as a fixed resource. The stable snapshot URI is the topic; the feed is the catch-up mechanism.

**Actual MCP resource interface (wire-visible, not the internal method):** clients use `resources/read` on the template `markethub://events/live{?after,limit}` (`packages/mcp-core/src/resources.ts:193-209`). The `after` variable is **required** by the template; the sentinel `after=first` maps to `undefined` via `cursorFrom` (`resources.ts:45-48`). Therefore the bootstrap URI is exactly:

```
markethub://events/live?after=first&limit=100
```

The adapter (`apps/api/src/mcp-services.ts:59-67`, mirrored in `apps/api/src/market-routes.ts:70-73`) maps the internal `readAfter` result to the resource JSON body returned by `contents()` (`resources.ts:50-53`). The MCP result is a `ReadResourceResult`: the body is the serialized JSON in `contents[0].text` with `contents[0].mimeType === "application/json"` — clients must parse `contents[0].text` before inspecting the shapes below; the shapes are **not** top-level fields of the resource result:

- Internal `page` → `{ events, nextCursor, resumeCursor }` — **no `outcome` property is exposed to the MCP client**. `resumeCursor` is the checkpoint after the last returned event (or the current revision for an empty caught-up page); `nextCursor` is non-null only when more pages remain. `resumeCursor` is an **opaque runtime-scoped token** (`hub.ts:54-56,347`) — clients must not decode it; the numeric `lastFeedRevision` is persisted separately alongside it (§5.2).
- Internal `snapshot-required` → `{ events: [], nextCursor: null, snapshotRequired: { reason } }` — **no `outcome`, no cursor**. A successful page's `resumeCursor` is persisted only after its returned events are processed.

The snapshot (`liveSnapshotSchema`, `packages/contracts/src/live.ts:170-171`) and every `LiveChangeEvent` carry a numeric `revision`, so events can be ordered against the snapshot baseline. The feed is bounded to **100 events per read** (`hub.ts:311`).

**Revision continuity (verified assumption):** all five `LiveStateStore` mutation paths — `track` (`store.ts:106-107`), `untrack` (`115-117`), `applyObservation` (`139-143`), `applyComponentUpdate` (`154-157`) and `setConnectionState` (`207-211`) — each increment `revisionValue` exactly once and emit exactly one event with that revision. Revisions are therefore contiguous. However, `LiveEventHub.evictHistory()` (`hub.ts:235-239`) removes the oldest retained events, so a no-cursor bootstrap can return a normal page whose first event is **later than `R+1`** without any `snapshotRequired` signal. Continuity must be validated by the client, not assumed from the absence of `snapshotRequired`.

**Reconnect recovery (normative):** a newly opened listen stream does **not** replay changes missed while disconnected — the SDK owns no subscription state across reconnections and notifications carry no payload. Therefore the client **MUST** perform an immediate feed catch-up read after **every** successful acknowledgement, using its persisted `resumeCursor`, without waiting for another notification. This closes the gap between the last processed event and the moment the new stream became live.

**Race-safe initial synchronization procedure (normative, expressed in MCP resource calls):**

1. **Open the listen stream first** with the `resourceSubscriptions` filter for the snapshot URI. From this point on, every change produces a notification on the stream (buffered by the SDK), so no event after this point can be missed.
2. **Read `markethub://market/snapshot`** and record `snapshotRevision = snapshot.revision` (call it `R`). This value is used **only** to decide which feed events are already reflected in the snapshot and must not be re-applied. It is **not** the feed pagination position.
3. **Maintain two separate pieces of state** (do not conflate them):
   - `snapshotRevision` (`R`): the revision of the **currently adopted** snapshot, for application/deduplication only. Events with `revision <= R` are skipped for application but still consumed from the feed. **Whenever a newly read snapshot replaces the client's current snapshot, update `snapshotRevision` to that snapshot's revision** — `lastFeedRevision` and the opaque cursor stay unchanged, because they represent feed consumption progress, not snapshot state.
   - `lastFeedRevision`: the last event revision actually consumed from the feed, used **only** for feed continuity validation. It advances for every consumed event, including those skipped because `revision <= R`. It is initialized to "none" (before the oldest retained event) on a no-cursor bootstrap with retained history, and from persisted state on a value-cursor read.
   - **Empty-bootstrap rule:** `LiveStateStore` starts at revision 0 (`store.ts:51`). With no events, `readAfter(undefined, limit)` returns a normal empty page whose `resumeCursor` is at revision 0 (`hub.ts:329-348`). In this fresh revision-zero case, initialize `lastFeedRevision = 0` and persist it with the returned cursor, so a later value-cursor read expects revision 1.
   - **Atomic checkpoint:** the opaque `resumeCursor` cannot be decoded by the client (it is a runtime-scoped token), so `lastFeedRevision` **MUST be persisted atomically with it as one checkpoint pair**. If either part is missing or inconsistent, discard the pair and re-bootstrap with `after=first` — do not guess a revision from the opaque token.
4. **On `notifications/subscriptions/acknowledged`, begin a serialized catch-up loop** — one `resources/read` at a time, never concurrent reads:
   1. Read `markethub://events/live?after=<cursor>&limit=100`, where `<cursor>` is the persisted `resumeCursor`; on the very first bootstrap use the sentinel `after=first` (no cursor).
   2. If the response has `snapshotRequired`: re-read the snapshot to refresh `R`, reset `lastFeedRevision` to none, then restart the catch-up with `after=first`. **Do not claim a fresh cursor can be established from the snapshot** — the API returns no cursor on this outcome, so the only valid bootstrap is the `after=first` read. If that read also returns `snapshotRequired`, surface an explicit recovery error rather than silently reporting an empty page.
   3. If the response is a page: validate **feed continuity** before doing anything else, using `lastFeedRevision` (not `R`):
      - **No-cursor bootstrap (`after=first`):** the first returned event is the oldest retained event; record its revision as `lastFeedRevision` (no predecessor to compare). The **snapshot boundary** is checked separately: the first event with `revision > R` must be `R + 1`. If the oldest retained event is already `> R + 1`, that is a gap — the snapshot cannot be reconciled with the feed.
      - **Value-cursor read (`after=<cursor>`):** the first returned event must be `lastFeedRevision + 1` (the cursor's opaque token is not decoded; the persisted `lastFeedRevision` supplies the expectation). This is the reconnect, post-ack and buffer-drain case.
      - Every subsequent event (including across pages) must be exactly `previous consumed feed revision + 1`.
      **If any gap is found, do NOT persist the page's `resumeCursor` or `lastFeedRevision`, and do NOT mark synchronization ready** — re-read the snapshot, establish a new `R`, reset `lastFeedRevision` to none, and retry the `after=first` bootstrap with continuity validation. If continuity still cannot be established after the retry, return an explicit recovery failure.
   4. On a continuous page: for each consumed event, advance `lastFeedRevision`; **apply** only events with `revision > snapshotRevision` (the currently adopted value — events `<= snapshotRevision` are skipped for application but still advance `lastFeedRevision`). **Only after all events in the page are consumed, persist the returned `resumeCursor` together with the updated `lastFeedRevision` as one atomic checkpoint pair.** Persisting before consuming is the exact bug that loses an event: the cursor is the checkpoint *after* the last returned event, so an event returned in the page but not yet consumed would be skipped by the next read.
   5. If `nextCursor !== null`, continue the loop with `after=<nextCursor>`; page until exhausted. Do not treat a single page as complete. Persisting only after each page is consumed also makes a mid-catch-up failure resume correctly.
5. **Handle notifications arriving during synchronization without out-of-order state advancement:** buffer them; a notification is a change signal with no cursor and must never advance the persisted cursor or `lastFeedRevision`. After the serialized catch-up reaches the end, drain the buffer by re-running the catch-up from the persisted `resumeCursor` and `lastFeedRevision` (steps 4a–4e) — a value-cursor read whose first event must be `lastFeedRevision + 1`. Repeat until a catch-up pass returns no new events. Only then is the stream considered ready.
6. Subsequent notifications use the same read-after-notify path: re-read the snapshot and **adopt it by updating `snapshotRevision` to its revision** (leaving `lastFeedRevision` and the cursor unchanged), then catch up from the persisted checkpoint pair, validating feed continuity against `lastFeedRevision` (never against the snapshot revision) and applying only events with `revision > snapshotRevision` (the newly adopted value). This prevents re-applying an event that the freshly adopted snapshot already includes. `snapshotRevision` is updated on every snapshot adoption; `lastFeedRevision` and the cursor are re-baselined only on `snapshotRequired` or a genuine gap.

This ordering closes both races: (a) if event 11 occurs after the snapshot at revision 10 but before the first feed read, the first `after=first` read returns event 11 with a `resumeCursor` at 11; the client consumes event 11 (`11 > R=10`) **before** persisting the cursor, so the post-ack catch-up starting after 11 cannot lose it; (b) if event 11 was evicted but event 12 remains, the first returned post-`R` event is 12, the snapshot-boundary check detects `12 != R+1`, and the client re-bootstraps from a fresh snapshot instead of silently advancing past the gap. Pagination through retained events at or below `R` advances `lastFeedRevision` without applying them, so `cursor+1` and `lastFeedRevision+1` stay consistent.

### 5.3 Capability advertisement (normative)

**Critical SDK behavior:** `registerTool`/`registerResource`/`registerPrompt` default their `listChanged` capability to `true` when it is absent (`getCapabilities().<domain>?.listChanged ?? true`, verified in installed SDK v2.4.0 `mcp-*.mjs:1588,1707,1763`). Leaving flags unset is **not** equivalent to disabling them. Capabilities must be initialized explicitly in the `McpServer` constructor options **before** `register*` runs.

**Exact constructor option shape** (verified against installed SDK v2.4.0 `mcp-*.mjs:1520-1526` and `mcp-BCJHyo7l.d.mts:2822-2833,3226-3267`):

```ts
const subscribe = ctx.era === "modern" && ctx.requestInfo !== undefined; // modern HTTP only
const server = new McpServer(
  { name: "markethubts", version: "0.1.0" },
  {
    capabilities: {
      tools:     { listChanged: false },
      resources: { listChanged: false, subscribe },
      prompts:   { listChanged: false }
    },
    cacheHints: { /* existing six entries unchanged */ }
  }
);
```

- `tools.listChanged: false`, `resources.listChanged: false`, `prompts.listChanged: false` — explicit, because the inventories are static in M6 and the SDK would otherwise advertise `true`.
- `resources.subscribe: true` **only** when `ctx.era === "modern" && ctx.requestInfo !== undefined` (modern HTTP with the active bridge). `requestInfo` is set only for HTTP by the installed SDK; `serveStdio` never sets it.
- `resources.subscribe` stays **false** for legacy HTTP (`ctx.era === "legacy"`) and **all** STDIO contexts (modern and legacy). The SDK still handles `subscriptions/listen` on STDIO; the ack must omit unsupported filters rather than falsely claim them (§5.6).
- The listen router honors a filter bit only when the matching capability bit is `true`; with the above, a `resourceSubscriptions` request is honored only on modern HTTP, and all three `listChanged` bits are refused everywhere.

**Protocol-era boundary (normative):** `server/discover` and `subscriptions/listen` are **2026-07-28 (modern) mechanisms**. Do **not** require discovery responses or listen acknowledgements for legacy HTTP or legacy STDIO — those eras use the `initialize` handshake and unsolicited notifications / `resources/subscribe`, and have no `server/discover` or `subscriptions/listen` contract to assert. Assert modern mechanisms only on modern connections; assert legacy mechanisms on legacy connections.

**Required assertions by transport/era combination:**

| Combination | Era mechanism to test | Capability / behavior assertions |
|---|---|---|
| Modern HTTP (`era=modern`, `requestInfo` set) | `server/discover` + `subscriptions/listen` | Discover: `tools.listChanged=false`, `resources.listChanged=false`, `prompts.listChanged=false`, `resources.subscribe=true`. Ack `honoredFilter`: `resourceSubscriptions` honored for the exact snapshot URI; all `listChanged` bits absent. |
| Modern STDIO (`serveStdio`, no `requestInfo`) | `server/discover` + `subscriptions/listen` | Discover: `resources.subscribe` absent/false, all `listChanged=false`. Ack `honoredFilter`: `resourceSubscriptions` **not** honored; no `listChanged` bits. (Control-plane only — §5.6.) |
| Legacy HTTP (`era=legacy`, stateless fallback) | `initialize` + legacy compatibility | Assert the 2025 `initialize` handshake succeeds, legacy capabilities are returned, and the applicable legacy compatibility behavior holds (§6.3). **No `server/discover` or listen-ack assertion.** |
| Legacy STDIO (`serveStdio`, 2025 opening) | `initialize` + legacy compatibility | Assert the 2025 `initialize` opening succeeds, legacy capabilities are returned, and legacy compatibility behavior holds (§6.3). **No `server/discover` or listen-ack assertion.** |

Assert the discover response body and the ack's `honoredFilter` for the two **modern** combinations in `tests/mcp/subscriptions.test.ts` and `tests/mcp/http-integration.test.ts`; do not infer one from the other. Assert `initialize`/legacy behavior for the two **legacy** combinations in `tests/mcp/legacy-compat.test.ts` (§6.3).

### 5.4 Bridge lifecycle, bounds and errors

Implement a small independently testable helper, preferably `apps/api/src/mcp-notification-bridge.ts`:

- Input: canonical `MarketDataService`, the handler's typed `resourceUpdated(uri)` notifier, and a best-effort error callback/logger.
- `start()` calls `service.subscribe()` **exactly once**; `stop()` returns an idempotent unsubscribe that does not mutate canonical state or hub history.
- On any valid live change: call `notify.resourceUpdated(MARKET_SNAPSHOT_URI)`.
- On publisher/diagnostic failure: catch, emit a bounded diagnostic (`mcp_notification_publish_failed`) and return normally. No bridge error may escape into `LiveStateStore` or affect canonical mutation.
- Never subscribe from each `createMcpServer()` factory invocation or per HTTP request/subscription stream.

Configure existing handler options deliberately: `maxSubscriptions`, `keepAliveMs`, `maxRequestBodySize`, `onerror`. Reuse existing config conventions; do not add a settings framework. The SDK owns the actual bounds and protocol errors.

**Explicit `maxSubscriptions` (do not inherit the SDK default of 1024):** select a conservative value from a measured synthetic-load run before wiring production startup. Starting budget for measurement: **64 concurrent listen streams** — a single local owner with a handful of MCP clients, not a public service. Justification: the deployment is one local application instance on a LAN with no application-level login; 64 is well above any realistic client count while bounding the number of open streams and total fan-out cost. The value is a **starting hypothesis, not a final target**: confirm it with the §7.1 synthetic-load test and record the selected value plus its evidence in the implementation report. If measurements show the budget is unsafe, lower it; do not raise it without evidence. The SDK rejects a new listen beyond the bound in-band before the ack (`-32603` 'Subscription limit reached'), so the bound is observable in tests.

**Actual limitation of `maxSubscriptions` (verified in installed SDK v2.4.0 `listenRouter-*.mjs:164-170,182-189,223-246`):** it limits the **number of concurrent listen streams only**. It does **not** impose a per-stream queued-frame or byte limit. Each stream's `writeFrame` calls `controller.enqueue(...)` directly on the SSE `ReadableStream` with no explicit queue bound, byte cap, or backpressure policy; a subscription that stays open but stops reading can accumulate frames in the stream's internal queue. Do **not** claim that 64 (or any `maxSubscriptions` value) bounds per-stream SSE buffers or bytes. Document this limitation and the measured evidence; do not introduce a custom queue, byte cap, or event system speculatively. If a slow consumer proves harmful in the §7.1 slow-consumer test, record it as a risk for a separate, explicitly authorized decision rather than silently adding infrastructure. **Current state (2026-11-24):** that separately authorized decision was made and a bounded SSE wrapper (`apps/api/src/mcp-sse-bound.ts`, `wrapMcpHandlerFetch`, production caps 16 KiB / 96 frames) is implemented and published (`9728397`/`d19d721`) with evidence in `M6_D_FANOUT_EVIDENCE.md` §7. The SDK itself still has no per-stream bound; the mitigation is application-owned and introduces no second event system.

**Acceptance decision "D slow-consumer residual risk" (owner: product owner; status: CLOSED — MITIGATED as of 2026-11-25):** the SDK imposes no per-stream memory or queued-message limit, and the original slow-consumer evidence measured only 20 updates; it did **not** establish a safe upper bound under sustained load. `maxSubscriptions=64` and the 50 ms latency budget bound stream count and publish latency only, not per-stream buffers. **Product-owner disposition (2026-11-25, authoritative):** *"Mitigated by the bounded SSE wrapper, with the documented 16 KiB / 96-frame per-subscription overflow policy."* The bounded SSE wrapper (`apps/api/src/mcp-sse-bound.ts`, published `9728397`/`d19d721`, Design A replacement `9513e6e`, enqueue-failure fix `8291738`; evidence in `M6_D_FANOUT_EVIDENCE.md` §7–§8) supplies the application-owned per-subscription cap. **Closing this one named decision is NOT by itself phase acceptance:** *(historical boundary statement — M6-D and M6-E were not yet accepted and §8.3 had not yet passed at the time of this decision; both are now accepted and §8.3 is PASSED per §14/§8.3.1).* Phase 3 stays locked. Do not change `maxSubscriptions=64` or the 50 ms budget on account of this decision. See the dated reconciliation note (§13, historical) and §14 for the independent KEEP verdict, reviewed commit range, evidence labeling and resource-accounting caveat.

**Bounded fan-out / performance test (§7.1):** a measurable synthetic-load test opens N concurrent subscriptions (sweep up to the selected bound) and emits M canonical updates through the bridge. Record: subscriber count N, event count M, publish latency (min/mean/**p95**/max), error count, and resource usage (memory and event-loop/CPU if available). Assert no dropped notifications for subscribed clients, no notifications to unsubscribed clients, and that the p95 stays within a budget **derived from the measurement** — do not invent a latency target before measuring representative workloads. Document the selected budget and the evidence used to set it — recorded in [`M6_D_FANOUT_EVIDENCE.md`](M6_D_FANOUT_EVIDENCE.md) (individual runs, min/mean/p95/max, heap, errors, selected `maxSubscriptions=64` and 50 ms budget). This test also verifies that one bridge listener fans out to all streams without per-request subscriptions.

**Slow-consumer test (§7.1, required):** hold one subscription open but stop reading its SSE stream while emitting a sustained series of canonical updates; measure queue growth (buffered frames/bytes if observable), memory, and the effect on other subscribers and on the publisher. Record the behavior as evidence for the limitation above (queued frames/bytes after graceful close, publish time, healthy-subscriber delivery, heap) in [`M6_D_FANOUT_EVIDENCE.md`](M6_D_FANOUT_EVIDENCE.md). Do not assert a per-stream bound the SDK does not provide, and do not add a custom queue as a side effect of this test. **Current state:** the separately authorized bounded SSE wrapper (`apps/api/src/mcp-sse-bound.ts`) supplies the application-owned per-stream cap; `tests/mcp/slow-consumer.test.ts` and `M6_D_FANOUT_EVIDENCE.md` §7 record its evidence.

**Notification storms:** one notification per canonical event initially; measure with the load test before introducing coalescing. Do not add a timer/debounce subsystem speculatively.

**Shutdown lifecycle (reconciled with `apps/api/src/index.ts:163-181`):** the current code stops `coordinator` → `hub` → `handler.close()` → `server.stop(true)` → `db.close()`. M6-D **moves `handler.close()` ahead of `hub.stop()`** (so listen streams are gracefully completed before the event source is quiesced) and **inserts bridge teardown between `handler.close()` and `hub.stop()`**, giving:

1. stop accepting new app work / stop the desired-subscription coordinator (DB still open);
2. `await mcpHandler.close()` — **keep the handler alive until this call**;
3. unsubscribe the bridge (no more `handler.notify` calls);
4. stop `LiveEventHub` and its clients;
5. stop the Bun HTTP listener;
6. close/checkpoint SQLite.

**SDK close semantics (verified in installed v2.4.0 `createMcpHandler` source):** `handler.close()` first calls `listenRouter.closeAll()`, which sends the successful `subscriptions/listen` completion result to active listen streams (client observes `McpSubscription.closed === 'graceful'`), **then** closes in-flight exchanges. These are distinct outcomes: **graceful completion is promised for listen streams; in-flight requests are aborted and are NOT promised to finish successfully.** Do not write tests or docs claiming in-flight requests complete successfully on shutdown.

Essential invariant: **close the handler before detaching the bridge source or closing the HTTP server/DB, and never let the handler outlive SQLite.** Test both an active listen stream (assert graceful completion) and an in-flight request (assert it is closed/aborted, not completed successfully).

### 5.5 Activity and notification outcome separation

- A failed notification publish is not a failed market-data update and must never roll back or relabel canonical state.
- No per-tick/per-notification rows in `mcp_activity`; M6-C uses one row per MCP operation.
- Keep bridge diagnostics separate from MCP operation status using the existing logger and a distinct event name. Where an activity summary already has a relevant notification result, do not overwrite a successful data result with a notification failure.
- No migration or activity schema change in M6-D.

### 5.6 STDIO decision and parity boundary

The governing scope puts the M6-D bridge on Streamable HTTP. The SDK also supports `subscriptions/listen` on STDIO and exposes `sendResourceUpdated({ uri })` on a connected server, but the STDIO process is only a local-API client with no canonical live-event source/relay. Adding active STDIO delivery would require a new API SSE relay and connection-lifecycle ownership — not in scope.

Therefore: M6-E tests modern `subscriptions/listen` **control-plane** behavior on a real STDIO process (ack ordering, actually honored — possibly empty — filter, cancellation, correlation, clean shutdown). STDIO must not advertise `resources.subscribe` or claim live updates until a relay exists. Active MarketDataService → MCP delivery acceptance is **HTTP only**. If the product requires active STDIO notifications in M6, that is an explicit scope decision requiring a bounded relay, lifecycle/cleanup, reconnection semantics and tests before implementation — do not smuggle it into the HTTP bridge.

### 5.7 M6-D implementation sequence

1. Add the bridge helper and unit tests for mapping, idempotent unsubscribe, failure isolation and one-listener ownership.
2. Wire it once in `apps/api/src/index.ts` after handler and source are available; retain the unsubscribe for shutdown.
3. Configure bounded handler options and `onerror`.
4. Set `tools.listChanged: false`, `resources.listChanged: false` and `prompts.listChanged: false` explicitly, and set `resources.subscribe: true` only for modern HTTP-created servers (`ctx.era === "modern" && ctx.requestInfo`), per §5.3. Do not leave list-changed bits unset — the SDK defaults them to `true`.
5. Preserve existing resources and cursor/feed contracts; do not redesign `LiveEventHub`.
6. Add focused subscription tests (§7.1).
7. Review startup/shutdown ordering and Stage G constraints before marking D complete.

## 6. M6-E — End-to-end conformance and transport acceptance

M6-E proves the composed system, not merely a handler object. It consumes M6-D and M6-B4 evidence; it must not substitute mocked transports for actual listeners.

### 6.1 Real HTTP integration

Add `tests/mcp/http-integration.test.ts`, extending the `http-smoke.test.ts` pattern:

- Start the actual Hono app with `Bun.serve()` on a real local port, temporary SQLite DB, synthetic canonical `MarketDataService` events, no live providers.
- Connect ≥2 official `Client` instances via `StreamableHTTPClientTransport` pinned to `2026-07-28`.
- Verify `server/discover` returns the modern revision and advertises `resources.subscribe` for HTTP.
- Open `client.listen({ resourceSubscriptions: ["markethub://market/snapshot"] })`; confirm ack is first, `honoredFilter` includes only supported/advertised requests, and notifications correlate to the correct subscription ID.
- Cause a synthetic canonical change; verify subscribed clients receive `notifications/resources/updated` and unsubscribed clients receive nothing.
- Verify read-after-notify: read the snapshot and assert its revision/state reflects the event; use `events/live` with a saved `resumeCursor` and assert the incremental event.
- Verify multiple concurrent subscriptions are isolated (distinct filters/IDs); closing one must not suppress another.
- Verify reconnect: close a listen stream, make another change, open a new stream, reuse the saved feed cursor. Do not expect MCP SSE `Last-Event-ID` replay; the feed cursor is the recovery mechanism.
- **Wire-interface requirement:** all catch-up, bootstrap, pagination and recovery assertions in this section MUST use `resources/read` on `markethub://events/live?after=<cursor>&limit=100` (bootstrap `after=first`). The MCP result is a `ReadResourceResult`, **not** a top-level JSON object: assert `contents[0].mimeType === "application/json"`, then `JSON.parse(contents[0].text)` and check the parsed body — `{ events, nextCursor, resumeCursor }` for a page and `{ events: [], nextCursor: null, snapshotRequired: { reason } }` for recovery (§5.2). Do not assert against the internal `readAfter()` return shape or an `outcome` property; those are not exposed to the MCP client. The same `contents[].text` parsing applies to `markethub://market/snapshot` reads when asserting `revision`.
- **Explicit missed-event catch-up test (required):** use a **fixed** generated event count (e.g. exactly 150) and configure **both** replay limits to retain the entire workload — `replayMaxEvents >= 150` **and** `replayMaxBytes` large enough for those events (`evictHistory()` evicts on either limit, `hub.ts:235-239`). Assert the hub's retained history actually contains the expected count before exercising the test; otherwise the persisted cursor becomes `expired-cursor` (`hub.ts:321-325`) and the test silently becomes an expiry/recovery test. Then disconnect the listen stream; create the >100 canonical events while disconnected (the feed's per-read bound — §5.2); reconnect and receive `notifications/subscriptions/acknowledged`; produce **no later mutation**; assert that the immediate post-ack catch-up **pages through `nextCursor` until the feed is exhausted** and recovers **every** missed event without any further notification. This test fails if the client reads only one page or waits passively for the next notification, so it proves the §5.2 catch-up requirement. A separate variant with either limit set below the workload may assert the `snapshotRequired`/`after=first` path, but must not be used as evidence for clean pagination.
- **Snapshot-to-checkpoint race test (required):** using a controlled hook that pauses between the initial snapshot read and the first feed checkpoint capture, create an event **after the snapshot is read but before the initial feed read returns its `resumeCursor`** (the §5.2 counterexample: snapshot at revision 10, event 11 before the first feed read). Assert the event is processed **or recovered after acknowledgement with no later market update needed** — i.e. the client processes the returned event before persisting the cursor, so the post-ack catch-up does not skip it. This test fails if the cursor is persisted before the event is processed. Also assert that events with `revision <= R` are not re-applied on top of the fresh snapshot, and that `snapshotRequired` recovery uses the `after=first` bootstrap (the API returns no cursor on that outcome).
- **Retained-event pagination / separate-state test (required):** with a snapshot at `R = 150` and retained feed history containing revisions 1–150 (all already reflected in the snapshot), bootstrap with `after=first&limit=100`. The first page returns revisions 1–100, all `<= R` and therefore skipped for application; the second page (via `nextCursor`) starts at 101. Assert the client advances `lastFeedRevision` through 1–100 without applying them, validates the second page against `lastFeedRevision + 1 = 101` (not `R + 1 = 151`), applies only revisions 151+, and persists `resumeCursor` together with `lastFeedRevision` after each page. This test fails if snapshot dedup and feed continuity share one counter — the §5.2 bug where `cursor+1` and `R+1` diverge.
- **Snapshot re-adoption test (required):** adopt snapshot `R = 10`; create event revision 11; on the notification, re-read and **adopt** snapshot revision 11; then consume event 11 from the feed using the persisted checkpoint. Assert `snapshotRevision` is updated to 11, `lastFeedRevision` and the cursor are unchanged by snapshot adoption, feed continuity advances to 11, and event 11 is **not applied a second time** (it is already reflected in the adopted snapshot). This test fails if the client keeps applying events against the original `R = 10`.
- **Empty-bootstrap checkpoint test (required):** with a fresh store at revision 0 and no events, bootstrap with `after=first&limit=100`; assert a normal empty page with `resumeCursor` at revision 0 and that the client initializes `lastFeedRevision = 0`, persisting it atomically with the cursor. Then create event revision 1 and read with the saved cursor; assert continuity expects revision 1 (`lastFeedRevision + 1`) and the event is applied. Also assert that a checkpoint pair with either part missing or inconsistent is discarded and re-bootstrapped with `after=first`.
- **Replay-history gap test (required):** with a bounded replay history, (1) **first** read `markethub://market/snapshot` and record its `revision` as `R` — `LiveStateStore.getSnapshot()` returns the *current* revision (`store.ts:229-236`), so the snapshot must be captured before any mutations; (2) create event `R+1`; (3) generate enough later events to **evict `R+1` while later events remain** in replay history (`hub.ts:235-239`); (4) perform the actual MCP `resources/read` bootstrap on `markethub://events/live?after=first&limit=100`, asserting `contents[0].mimeType === "application/json"` and parsing `contents[0].text`; (5) the parsed body is a normal page (no `snapshotRequired`) whose first post-`R` event is later than `R+1` — assert the client detects the continuity gap, **does not persist the page's `resumeCursor`**, and does not mark synchronization ready; (6) verify the client re-reads the snapshot for a new baseline and retries the `after=first` bootstrap with continuity validation, and that it returns an explicit recovery failure if continuity still fails. This test fails if the client silently advances its cursor past the gap.
- Verify expired/invalid/previous-runtime cursor returns the wire shape `{ events: [], nextCursor: null, snapshotRequired: { reason } }`, never a successful empty page.
- Verify malformed modern envelopes/headers, unsupported methods, invalid and allowed Host/Origin, and CORS preflight including modern required headers. Retain the smoke test's negative Host check.
- Verify client abort/cancellation and server-initiated shutdown. On deliberate `handler.close()`, an active listen stream closes with the graceful completion result (`closed === 'graceful'`), while an in-flight request is closed/aborted — assert both and do **not** expect the in-flight request to finish successfully (§5.4, §7.1).
- Verify bridge/publisher errors are diagnostics only and do not turn successful mutations/reads into failures.
- Use bounded timeouts and deterministic `finally` cleanup of clients, handler, server and DB. No external providers, market sessions or credentials.

### 6.2 Modern STDIO process

Extend `tests/mcp/stdio-modern.test.ts` rather than building another harness:

- Spawn the actual `apps/mcp-server/src/index.ts` with `StdioClientTransport` and a test local API server; pin to `2026-07-28`.
- Verify `server/discover` response body (`supportedVersions`, `capabilities`, `_meta['io.modelcontextprotocol/serverInfo']`), tool listing/call, resource reads and prompt retrieval.
- Verify `subscriptions/listen` is handled by the SDK; because there is no event relay, confirm the ack does **not** claim `resourceSubscriptions` are honored. Verify cancellation and clean process shutdown with no leaked child.
- Assert stdout carries only protocol messages; diagnostics on stderr. Preserve the thin local-API architecture (no SQLite, no `MarketDataService` in the STDIO app).

### 6.3 Legacy compatibility

The current composition uses the default dual-era posture (`createMcpHandler` legacy stateless fallback; `serveStdio` legacy serving by default). Unless a separate decision changes it, add `tests/mcp/legacy-compat.test.ts` to prove: a 2025-era HTTP client uses the stateless path; a 2025-era STDIO client uses the legacy opening path; modern pinned clients use `server/discover`/`_meta` and the 2026 listen mechanism; and legacy compatibility causes no unsolicited notifications or deprecated `resources/subscribe` on the modern path. If dual-era support is intentionally removed, document it, set `legacy: 'reject'` deliberately and test the rejection — do not let posture change accidentally.

### 6.4 LAN simulation (user-approved scope change)

The original M6-E definition required a repeatable second-device LAN procedure with a test-only harness. **The user has explicitly removed that requirement.** Physical LAN reachability is **not verified** and is **outside the revised M6 scope**. This is a scope change, not a successful LAN test; see [`M6_E_LAN_ACCEPTANCE.md`](M6_E_LAN_ACCEPTANCE.md) for the stable decision record.

The replacement is **one standalone in-process simulation test**, `tests/mcp/lan-simulation.test.ts`. It uses the official MCP SDK with a mocked in-process `fetch`, in-memory services and the real notification bridge — no second device, no listener, no socket, no temporary database, no CLI and no external dependency. It covers: modern discovery/version, `resources.subscribe`, tool/resource/template access, snapshot reads, `subscriptions/listen` ack ordering and filter, a simulated canonical update through the bridge, notification delivery, revision advancement, live-feed cursor reads, and valid/invalid Host/Origin through the production validation helper.

The former test-only harness (`apps/api/src/lan-test-entry.ts`), LAN client (`scripts/m6e-lan-client.ts`) and their package scripts have been deleted. The simulation must **not** be described as proof of real LAN connectivity, and it does **not** replace the real-listener gate in `http-integration.test.ts` (§7.2).

### 6.5 Matrix traceability

Use the governing `docs/M6_PLAN.md` §3.1 C1–C21 matrix. Maintain a test-to-requirement table giving each applicable MUST one explicit named assertion. Ownership is **separate and must stay that way**:

- **M6-D owns C17** and its subscription tests.
- **M6-A/B own** their transport/capability rows; **M6-B4 owns** its conformance/parity rows and their closeout.
- **M6-E assembles evidence** across all owners and adds actual-listener/real-client assertions unit tests cannot prove. **M6-E must not claim M6-B4 acceptance** — B4 rows remain owned by B4 until that phase's own closeout is accepted. Assembling a B4 row's evidence into the matrix is not the same as accepting B4.

No row is accepted because an in-process `handler.fetch` test passed when the master plan requires an actual listener. Document any SHOULD deviation with reason and owner. Do not reimplement the protocol manually to satisfy a row.

## 7. Test plan

### 7.1 M6-D focused tests

| Test | Scope |
|---|---|
| New `tests/mcp/subscriptions.test.ts` | SDK handler + real client in-process: ack-first, honored filter, subscription ID, exact URI filtering, no unrequested notification, two clients/two subscriptions isolated, cancellation, graceful handler close, max subscriptions, no false list-changed capability. **Assert `server/discover` capabilities and listen-ack `honoredFilter` for the two modern combinations only (§5.3 table); legacy combinations are covered by `legacy-compat.test.ts` via `initialize`.** |
| New `tests/mcp/notification-bridge.test.ts` (or focused API bridge test) | one `MarketDataService.subscribe()` listener; all `LiveChangeEvent` variants map to the stable URI; repeated start/stop safe; notifier failure contained and reported; canonical mutation still succeeds |
| New bounded fan-out / load test (in `subscriptions.test.ts` or a dedicated file) | N concurrent subscriptions × M canonical updates; record N, M, publish latency (min/mean/**p95**/max), errors, memory/CPU; assert no dropped or misrouted notifications; derive and document the latency budget from measurements; verify the selected `maxSubscriptions` bound and its in-band rejection |
| Slow-consumer test (§5.4, required) | hold one subscription open but stop reading its SSE stream while emitting a sustained series of updates; measure queue growth (buffered frames/bytes if observable), memory, and impact on other subscribers and the publisher; document the SDK's lack of a per-stream bound as evidence — do not assert a bound it does not provide or add a custom queue |
| Shutdown lifecycle test | active listen stream receives graceful completion (`closed === 'graceful'`) on `handler.close()`; **in-flight request is closed/aborted, not completed successfully**; bridge unsubscribed only after `handler.close()`; no publish after teardown begins |
| Existing `tests/market/notifications.test.ts`, `tests/mcp/event-feed.test.ts` | retain as source-level guarantees; extend only for missing cases |

These prove logic but do **not** replace M6-E's real HTTP listener test.

### 7.2 M6-E integration and acceptance tests

| Test/artifact | Required evidence |
|---|---|
| `tests/mcp/http-smoke.test.ts` | Keep as M6-A smoke; do not relabel as full M6-E acceptance |
| New `tests/mcp/http-integration.test.ts` | Real listener, pinned real client, subscription/update/read-after-notify, concurrent clients, cancellation/reconnect, Host/Origin, shutdown |
| Extended `tests/mcp/stdio-modern.test.ts` | Spawned process, modern discovery/capability/resource/tool access, listen ack/filter behavior, cancellation, clean teardown |
| New `tests/mcp/legacy-compat.test.ts` (unless legacy explicitly rejected) | 2025 HTTP + STDIO `initialize` handshake, legacy capabilities and compatibility behavior, no modern/legacy leakage; no `server/discover` or listen-ack assertions (§5.3) |
| `tests/mcp/conformance.test.ts` or explicit evidence map | Named assertion per C1–C21; reuse existing passing locations where mapping is unambiguous; do not duplicate merely to match a filename |
| `tests/mcp/lan-simulation.test.ts` | Standalone in-process simulation of the composed LAN-facing behavior (user-approved replacement for the removed second-device procedure) |

### 7.3 Commands and quality gates

```bash
bun test tests/mcp/subscriptions.test.ts tests/mcp/notification-bridge.test.ts
bun test tests/mcp/http-smoke.test.ts tests/mcp/http-integration.test.ts tests/mcp/stdio-modern.test.ts
bun test tests/mcp/legacy-compat.test.ts
bun run typecheck
bun run build
bun test
git diff --check
```

Adjust focused names to actual files. Report local results separately from CI evidence. Run the full suite only after focused D/E tests are deterministic and no child process or SSE stream is leaked.

## 8. Phase gates and acceptance criteria

> **Execution reference (historical):** the canonical completion plan [`M6_B4_D_E_COMPLETION_PLAN.md`](M6_B4_D_E_COMPLETION_PLAN.md) (**Corrections published in `9f99b9a`; awaiting independent review; not implementation-authorized.**; planning only, not approved/implementation-ready) governed the B4 → D → E **scheduling** order and these gates; B4 and D were independently owned, E required both, and the combined §8.3 gate was mandatory. It granted no implementation authorization and did not itself mark any phase accepted; the phases were accepted on 2026-11-25 per §14.

### 8.1 M6-D definition of done

- [x] One process-wide bridge subscribes to `MarketDataService`, not `LiveEventHub` or the per-request factory.
- [x] A modern HTTP client subscribes to the stable snapshot URI and receives the correct `resources/updated` notification after canonical changes.
- [x] Ack-first, exact filter semantics, subscription ID, concurrent subscriptions, cancellation, graceful close and bounded subscription behavior are proven.
- [x] Capabilities are explicitly initialized before registration (`tools/resources/prompts.listChanged: false`; `resources.subscribe` only modern HTTP); `server/discover` and listen-ack assertions pass for the two modern combinations, and `initialize`/legacy assertions for the two legacy combinations (§5.3).
- [x] The client reads the updated snapshot and uses the existing live feed cursor for incremental replay/recovery via `resources/read` on `markethub://events/live?after=<cursor>&limit=100` (bootstrap `after=first`), asserting the wire-visible `{ events, nextCursor, resumeCursor }` / `{ events: [], nextCursor: null, snapshotRequired: { reason } }` shapes with no `outcome` property. An immediate post-ack catch-up **pages through `nextCursor` until exhausted** and recovers every event missed while disconnected (including >100 events). Initial synchronization is race-safe: events newer than the snapshot revision are processed **before** their cursor is persisted, notifications during sync are buffered without out-of-order cursor advancement, and `snapshotRequired` recovery uses the `after=first` bootstrap (the API returns no cursor on that outcome). Snapshot deduplication and feed continuity use **separate state**: `snapshotRevision` (`R`) is updated on every snapshot adoption and decides which events are already reflected in the snapshot and are skipped for application; `lastFeedRevision` tracks the last consumed feed event (including skipped ones) and is persisted **atomically with the opaque `resumeCursor` as one checkpoint pair** (a missing/inconsistent part discards the pair and re-bootstraps). On a fresh revision-zero empty bootstrap, `lastFeedRevision = 0` is persisted with the cursor. Feed continuity is validated on every read: first event `= R+1` on a no-cursor bootstrap (snapshot-boundary check), first event `= lastFeedRevision+1` on a value-cursor read, contiguous thereafter across pages and buffer drains; a gap blocks persistence of both cursor and `lastFeedRevision` and readiness, triggers snapshot re-baseline + retry, then an explicit recovery failure if still broken. The snapshot-to-checkpoint race, retained-event pagination, snapshot re-adoption, empty-bootstrap checkpoint and replay-history gap tests pass (§5.2, §6.1).
- [x] Bounded fan-out is measured (N, M, p95 latency, errors, resource usage); an explicit `maxSubscriptions` value and its evidence-based latency budget are documented. The slow-consumer test records the SDK's lack of a per-stream frame/byte bound; the separately authorized bounded SSE wrapper (`apps/api/src/mcp-sse-bound.ts`, evidence in `M6_D_FANOUT_EVIDENCE.md` §7–§8) supplies the application-owned cap without a second event system (§5.4, §7.1). **The acceptance decision "D slow-consumer residual risk" (§5.4) is CLOSED — MITIGATED by the product owner (2026-11-25): "Mitigated by the bounded SSE wrapper, with the documented 16 KiB / 96-frame per-subscription overflow policy." Closing this one named decision alone did not accept M6-D; acceptance required the full independent review gate, which passed on 2026-11-25 (§14).**
- [x] Shutdown test distinguishes graceful listen-stream completion from in-flight exchange closure; no promise that in-flight requests finish successfully (§5.4, §7.1).
- [x] Notification delivery failures cannot change data-operation outcomes or corrupt canonical state.
- [x] No custom protocol/SSE implementation, migration, dependency, provider activation or unsupported capability advertisement.
- [x] Focused tests, `bun run typecheck`, `bun run build`, `git diff --check` pass; full suite shows no new failures vs the accepted M6-C baseline; independent diff review completed.

### 8.2 M6-E definition of done

- [x] C1–C21 evidence matrix complete across M6-A/B/B4/D/E owners, with B4 rows still owned by B4 and M6-E not claiming B4 acceptance before B4 closeout (§6.5).
- [x] A real pinned client passes the full HTTP integration suite against the running Hono/Bun listener, not just in-process `handler.fetch`.
- [x] Modern STDIO process tests pass, including honest listen-filter/capability behavior; legacy paths tested if retained.
- [x] Host/Origin, CORS, error/cancellation, reconnect/read-after-notify, multi-client isolation, graceful shutdown and bounded-resource behavior pass.
- [x] Standalone in-process LAN simulation test passes (`tests/mcp/lan-simulation.test.ts`); physical LAN reachability is explicitly out of revised scope (user-approved change, §6.4).
- [x] Full tests, typecheck, build and diff checks pass; independent review finds no scope creep or regression.
- [x] M6-C closure and M6-B4 closeout reconciled; M6 remains separate from Stage G and M7.

### 8.3 Combined M6-D + M6-E integration gate — **PASSED (2026-11-25)**

Individually passing phases must not leave incompatible interfaces. Before either phase is declared complete:

- A real pinned client over an actual listener opens `subscriptions/listen`, receives a supported notification after a canonical change, re-reads `markethub://market/snapshot` and `markethub://events/live` by cursor, and observes graceful close on shutdown — using the **same** bridge and handler M6-D wired.
- The same client set verifies discovery, tools, resources and prompts over both transports with no duplicate market logic and no deprecated methods.
- STDIO and HTTP expose the same notification control-plane semantics; STDIO re-listen after reconnect is verified; no false capability advertisement on STDIO.
- No interface introduced by M6-D is left untested by M6-E, and no M6-E assertion depends on behavior M6-D did not implement.
- Evidence is assembled in one report referencing both phase gates; a gap in either blocks the combined gate and any M6-complete claim.

Implementation or passing tests alone do **not** mark a phase complete — the independent review gate is required. **M6 may be declared complete only when M6-B4, M6-D and M6-E are all accepted.** That condition is now satisfied: B4, D and E are all accepted on 2026-11-25 and this combined gate is **PASSED** (acceptance records in §14 and in [`M6_B_PLAN.md`](M6_B_PLAN.md) §12).

### 8.3.1 Combined-gate acceptance evidence (2026-11-25)

- **Verdict:** **PASSED**. Reviewer `opencode/iceman-free` (fresh-context, verdict **KEEP**, no blockers/majors across the B4/D/E reviews).
- **Combined real-listener scenario:** `tests/mcp/http-integration.test.ts` › "combined D+E gate: listen, notify, read snapshot + feed by cursor, graceful close on one handler" proves **one continuous scenario on a single handler/bridge/listener/client**: a pinned modern client connects to a real `Bun.serve` listener, opens `subscriptions/listen`, a synthetic canonical change is published via `service.track` (no live provider), the correct URI-scoped notification is received, the updated market snapshot is read, the live event feed is read **by cursor** (bootstrap `resumeCursor` then an incremental read), and `handler.close()` (called while the client is still open) completes with `sub.closed === "graceful"`. This is the same bridge and handler M6-D wired — not a substitute in-process handler.
- **Transport parity in the combined gate:** discovery, tools, resources and prompts are verified over both transports with no duplicate market logic and no deprecated methods; STDIO and HTTP expose the same notification **control-plane** semantics. `tests/mcp/stdio-modern.test.ts` › "modern STDIO reconnect: no auto-reopen; explicit re-listen yields a fresh honest ack" proves re-listen after reconnect across **two spawned processes**, with an honest (empty/unsupported) honored filter, `resources.subscribe` disabled on STDIO, and no auto-reopen. Active live delivery remains HTTP-only by design.
- **No untested interface / no orphan assertion:** every interface introduced by M6-D is exercised by M6-E, and no M6-E assertion depends on behavior M6-D did not implement. E1 (real-listener graceful shutdown) and E2 (real-listener bounded-SSE) evidence is retained.
- **Focused results (local, not CI):** `http-integration` + `stdio-modern` → **13 pass / 0 fail**; `conformance` + `legacy-compat` + `lan-simulation` → **18 pass / 0 fail**; `sse-design-a` + `slow-consumer` → **16 pass / 0 fail**.
- **Evidence labeling:** all results are **local agent-reported evidence — NOT CI**; GitHub reported zero status checks / workflow runs. No CI pass is claimed.

## 9. Risks, mitigations and rollback

| Risk/decision | Handling |
|---|---|
| SDK capability mismatch | Advertise `resources.subscribe` only where a working source/publisher exists; assert `server/discover`/listen-ack on modern connections and `initialize`/legacy behavior on legacy connections (§5.3) |
| SDK `listChanged` defaults to `true` | Initialize `tools/resources/prompts.listChanged: false` explicitly in the constructor before `register*`; assert modern combinations via `server/discover`/listen-ack and legacy combinations via `initialize` (§5.3) |
| Missed events while disconnected | Immediate post-ack catch-up via `resources/read` paging through `nextCursor` until exhausted (>100 events); process events before persisting the cursor; buffer notifications during sync; `snapshotRequired` uses `after=first` bootstrap (API returns no cursor); explicit disconnect/mutate/reconnect and snapshot-to-checkpoint race tests (§5.2, §6.1) |
| Replay-history gap on bootstrap | No-cursor bootstrap returns retained history only; eviction can remove `R+1` without `snapshotRequired`. Keep `snapshotRevision` (updated on every snapshot adoption, dedup) separate from `lastFeedRevision` (continuity, persisted atomically with the opaque cursor; `= 0` on fresh empty bootstrap); first event `= R+1` on bootstrap, `= lastFeedRevision+1` on value-cursor reads, contiguous across pages and buffer drains; on gap persist neither part, do not mark ready, re-baseline from snapshot and retry `after=first`, then explicit recovery failure; deterministic eviction-gap test (§5.2, §6.1) |
| Stale snapshot dedup after re-adoption | Re-reading a snapshot on a later notification must update `snapshotRevision` to the new revision while leaving `lastFeedRevision`/cursor unchanged; apply only events newer than the currently adopted snapshot so an event already in the fresh snapshot is not re-applied; snapshot re-adoption test (§5.2, §6.1) |
| Unbounded fan-out / latency | Measured synthetic-load test with p95; explicit evidence-based `maxSubscriptions` and latency budget (§5.4) |
| Slow consumer / per-stream queue | `maxSubscriptions` bounds stream count only, not per-stream frames/bytes; slow-consumer test measures queue growth and impact; document the limitation (§5.4, §7.1). **Current state:** a separately authorized application-owned bounded SSE wrapper (`apps/api/src/mcp-sse-bound.ts`, evidence in `M6_D_FANOUT_EVIDENCE.md` §7–§8) supplies the per-stream cap; the SDK itself still has no bound. Acceptance decision "D slow-consumer residual risk" (§5.4) is **CLOSED — MITIGATED** by the product owner (2026-11-25) with the disposition "Mitigated by the bounded SSE wrapper, with the documented 16 KiB / 96-frame per-subscription overflow policy." This closes only the named decision — M6-D/M6-E acceptance, §8.3 and Phase 3 remain gated. |
| Event source duplication | Bridge from `MarketDataService.subscribe()` exactly once; `LiveEventHub` stays feed/replay consumer |
| Resource URI mismatch | Publish only the exact stable URI `markethub://market/snapshot`; SDK resource filtering is exact |
| Notification storms | One notification per canonical event initially; measure before coalescing; no speculative debounce |
| Feed cursor invalid after restart | Return existing explicit `snapshotRequired` wire shape; no durable event store |
| Shutdown ordering | Gracefully close handler, detach bridge, then stop hub/server and close DB; preserve §5.4 invariant |
| Notification errors | Diagnostic-only; never poison data outcome or create per-tick activity rows |
| STDIO live notification parity | Not in M6-D HTTP scope; re-scope explicitly before adding an API SSE relay |
| Physical LAN reachability | Out of revised M6 scope by user decision; the in-process simulation is not proof of LAN connectivity (§6.4) |
| Protocol/SDK advances | Re-verify official latest stable versions at start; update the conformance map before coding |
| B4/M6-C concurrent work | M6-C is already accepted; keep B4 separately tracked; do not overwrite either |

**Rollback:** the bridge is additive and isolated in one new module plus composition/shutdown edits; disable by not starting it (no schema/data change). M6-E adds tests and documentation only. Revert the added files/edits if a defect appears; no migration to roll back.

## 10. File-level change map (expected, not a rigid checklist)

| Area | Expected change | Guardrail |
|---|---|---|
| `apps/api/src/mcp-notification-bridge.ts` (new, recommended) | Small source-to-notifier adapter with isolated errors and unsubscribe | No DB, timer, queue or new event system |
| `apps/api/src/index.ts` | Instantiate handler with explicit bounded options; attach one bridge; retain unsubscribe; correct shutdown order | No per-request subscription or duplicate handler |
| `packages/mcp-core/src/factory.ts` | Conditionally advertise `resources.subscribe` for modern HTTP only | No list-changed claims; no background work |
| `tests/mcp/subscriptions.test.ts` (new) | Focused listen/notification protocol tests | Official SDK client/router, no hand-written wire server |
| Bridge test under `tests/mcp/` or `tests/api/` | Event mapping/failure isolation | Synthetic in-memory service only |
| `tests/mcp/http-integration.test.ts` (new) | Real listener + real MCP client integration | Temporary DB, fake canonical changes, no provider network |
| `tests/mcp/stdio-modern.test.ts` | Extend current child-process acceptance | STDIO remains HTTP API client, no DB |
| `tests/mcp/legacy-compat.test.ts` (new if dual-era) | Legacy HTTP/STDIO compatibility | Do not change posture by accident |
| `tests/mcp/conformance.test.ts` or evidence map | Trace C1–C21 assertions | M6-B4 remains separately tracked |
| `tests/mcp/lan-simulation.test.ts` (new) | Standalone in-process LAN simulation | Do not describe as proof of real LAN connectivity |

## 11. Implementation order

1. **Baseline/entry review:** confirm current `develop`, M6-C closure, M6-B4 status, dependencies and official versions.
2. **D contract test first:** write tests against official SDK listen behavior with an in-memory `MarketDataService` and real SDK client; lock the stable URI, filter behavior, and the modern capability/ack combinations plus legacy `initialize` behavior (§5.3) before wiring production startup.
3. **D bridge helper:** implement the one-listener mapping, catch/report failures, unsubscribe lifecycle.
4. **D composition/capabilities:** initialize `listChanged: false` and conditional `resources.subscribe` explicitly in the constructor before registration; wire the process-wide bridge; measure bounded fan-out to select `maxSubscriptions` and the latency budget; implement the immediate post-ack catch-up; adjust shutdown ordering per §5.4.
5. **D closeout:** focused suite, review changed files, no activity schema/migration/provider changes; pass §8.1.
6. **E real HTTP integration:** real-listener suite, two clients, reconnect/cancellation/graceful close with synthetic state.
7. **E STDIO/legacy:** extend the real STDIO process test; add legacy compatibility only if dual-era posture remains.
8. **E matrix and LAN simulation:** map every mandatory C1–C21 item to evidence; run the standalone in-process simulation test (physical LAN reachability is out of revised scope).
9. **Final independent review:** focused + full tests, typecheck/build/diff-check; verify no M6-C changes were overwritten and no Stage G/M7 scope pulled in; pass §8.2 and §8.3.
10. **Documentation closeout:** update master plan/status pages only after implementation is merged and verified; this plan itself does not update them.

## 12. Reporting format

Report: exact HEAD/status before and after; files changed; bridge mapping and capability-advertisement evidence; SDK subscription evidence (ack/filter/isolation/close); read-after-notify and cursor recovery evidence; outcome-separation evidence; C1–C21 coverage table with test names; real-HTTP and STDIO evidence; legacy posture; the user-approved LAN scope decision ([`M6_E_LAN_ACCEPTANCE.md`](M6_E_LAN_ACCEPTANCE.md)) and the in-process simulation test (`tests/mcp/lan-simulation.test.ts`) — physical LAN reachability is outside revised scope and is not claimed; commands and actual results; full-suite failures vs the accepted M6-C baseline; acceptance checklists for §8.1, §8.2 and §8.3; remaining issues. Do not claim M6-B4/D/E or M6 complete without the independent review gate. No commit/push without separate authorization.

## 13. Documentation reconciliation and decision close-out (2026-11-25)

> **Historical status note (2026-11-25):** this section records an **earlier same-day state** in which M6-D/E were not yet accepted and the §8.x checklists were unchecked. It is preserved as historical; the **final acceptance is recorded in §14**, which supersedes the "not accepted / unchecked / §8.3 not passed" statements below. The resource-accounting caveat (§13.3) and the CLOSED — MITIGATED residual-risk decision (§13.2) remain in force unchanged.

> **Scope:** documentation-only reconciliation. It records an independent review verdict and a product-owner decision; it does **not** accept any phase, pass any gate, unlock Phase 3, change code or limits, or authorize live provider connection. No application source, tests, manifests, lockfiles, DB or dependencies were changed by this reconciliation. Historical evidence in §5.4, §7 and `M6_D_FANOUT_EVIDENCE.md` is preserved as recorded; the notes below clarify status and accounting without claiming the original experiments proved more than they did.

### 13.1 Independent technical-lead review — verdict KEEP

- **Verdict:** KEEP Design A; no blocking source defect found.
- **Reviewed commit range:** `9513e6e..8291738` — `9513e6e` (Design A implementation: standard Web Streams downstream, application-owned bounded FIFO queue, synchronous `pull()` demand signal, `controller.enqueue()` delivery) and `8291738` (enqueue-failure fix: distinct cancellation reason, idempotent cleanup).
- **Review type:** source and documentation review only. The technical lead did **not** execute the test suite; this review is not a test run.
- **Confirmed by review:** original SSE stall fixed (synchronous pull + direct enqueue); bounded queue preserved (cap checks before insertion); healthy streaming (real listener, pinned client, 200 notifications); slow clients (raw TCP saturation + overflow); disconnection (idle/active/backpressure); SDK cleanup (listener count returns to baseline); enqueue failure fixed (distinct cancellation reason, idempotent cleanup); SSE timeout implemented (per-request override, global unchanged).
- **Evidence labeling:** the full suite (1113 pass / 0 fail), typecheck and build results are **agent-reported local evidence, NOT CI**. GitHub reports **zero status checks / workflow runs** for `8291738`; no CI pass is claimed.

### 13.2 Product-owner decision closed — "D slow-consumer residual risk"

- **Status:** CLOSED — MITIGATED (2026-11-25).
- **Exact disposition:** *"Mitigated by the bounded SSE wrapper, with the documented 16 KiB / 96-frame per-subscription overflow policy."*
- **Boundary:** closing this one named decision is **not** phase acceptance. M6-D and M6-E remain not accepted; the §8.1/§8.2/§8.3 checklists remain unchecked; §8.3 has not passed; Phase 3 stays locked. M6-B4 remains separately owned and not accepted. Stage G, M5 Phase 4B and M7 are untouched; no live provider verification has been performed; production drivers remain locked.

### 13.3 Resource-accounting clarification and caveat

- The **~1 MiB** figure is the **application-owned queue budget** (16 KiB × 64 subscriptions), **not** the complete process-memory ceiling. Transport buffers and other memory regions are additional (see `M6_D_FANOUT_EVIDENCE.md` §8.3).
- **Caveat (resource hardening):** MCP SDK 2.4.0's `resourceSubscriptions` schema is an **unrestricted string array**; `honoredSubset()` copies requested URIs into the acknowledgement. MarketHub permits request bodies up to **4 MiB**. An unusually large subscription request can therefore produce an acknowledgement frame **larger than 16 KiB**; the bounded wrapper rejects it, but only **after** `reader.read()` has already received the frame. This is **not** a bounded-FIFO defect — it means the ~1 MiB figure is the application-owned queue budget, not the absolute maximum transient process memory.
- **Follow-up (recorded, not implemented):** consider restricting subscription-filter size as a resource-hardening item. No code or limits were changed by this reconciliation.

---

## 14. M6-D and M6-E formal acceptance records (2026-11-25)

> **Scope:** documentation-only closeout. These records capture product-owner-authorized acceptance decisions; they do not change application source, tests, manifests, lockfiles, DB or dependencies. Section 13 is preserved as an earlier same-day historical state. **All results below are local agent-reported evidence — NOT CI**; GitHub reported zero status checks / workflow runs. No CI pass is claimed.

### 14.1 M6-D acceptance

- **Verdict:** **ACCEPTED** (2026-11-25). §8.1 is fully checked.
- **Reviewer:** `opencode/iceman-free` — fresh-context independent review, verdict **KEEP**, no blockers/majors.
- **Reviewed range:** `9b47bdd` — the committed M6-D scope only; the E and B4 fixes were explicitly excluded (historical pre-publication snapshot, 2026-11-25: at review time those fixes were uncommitted; they were subsequently published with the closeout at `28a2f34`).
- **Findings and disposition:** 2 nit — fanout test comment (**FIXED**); range-label ambiguity (**no code change**). No minor or major findings.
- **Focused test results (local, not CI):** subscriptions + notification-bridge + fanout → **16 pass / 0 fail**; sse-design-a + slow-consumer → **16 pass / 0 fail**; activity → **26 pass / 0 fail**; d-recovery + feed-sync → **18 pass / 0 fail**.
- **Verified behavior:** one process-wide bridge on `MarketDataService`; explicit capability advertisement; ack-first / exact filter / `subscriptionId`; concurrent-subscription isolation; cancellation and graceful shutdown; read-after-notify with cursor, pagination and snapshot recovery; fan-out measurements with the 16 KiB / 96-frame bound, ~1 MiB application-owned queue budget and the large-ack caveat; SSE overflow / healthy / disconnect behavior; notification-failure isolation; no custom protocol, migration, dependency or provider activation.

### 14.2 M6-E acceptance

- **Verdict:** **ACCEPTED** (2026-11-25). §8.2 is fully checked and the combined §8.3 gate is **PASSED** (§8.3.1).
- **Reviewer:** `opencode/iceman-free` — fresh-context independent review, verdict **KEEP**, no blockers/majors.
- **Reviewed range:** `9b47bdd` **plus the E test changes** (historical pre-publication snapshot, 2026-11-25: at review time those E test changes were uncommitted; they were subsequently published with the closeout at `28a2f34`).
- **Findings and disposition:** 1 minor — evidence traceability for the two new tests (**FIXED** by adding the dated "M6-E combined-gap evidence (2026-11-25)" subsection in [`M6_E_EVIDENCE.md`](M6_E_EVIDENCE.md)); 1 nit — C3 evidence wording (**FIXED**).
- **Focused test results (local, not CI):** http-integration + stdio-modern → **13 pass / 0 fail**; conformance + legacy-compat + lan-simulation → **18 pass / 0 fail**; sse-design-a + slow-consumer → **16 pass / 0 fail**.
- **Both combined gaps verified as meaningful:** (1) **STDIO reconnect** — two spawned processes, explicit re-listen, honest (empty/unsupported) honored filter, `resources.subscribe` disabled, no auto-reopen; (2) **combined real HTTP D+E gate** — one continuous scenario on the same handler/bridge/listener, synthetic canonical change via `service.track`, notification, snapshot read, feed-by-cursor, `handler.close()` → `closed === "graceful"`. E1/E2 real-listener evidence is retained.

### 14.3 Final full verification (final state, 2026-11-25)

| Check | Result |
|---|---|
| `bun run typecheck` | exit 0 |
| `bun run build` | exit 0 (pre-existing web chunk >500 kB warning, not introduced by this closeout) |
| `bun test` | **1115 pass / 0 fail**, 9164 `expect()` calls, 96 files, exit 0 |
| `git diff --check` | clean |

- Baseline comparison: **1113 pass / 0 fail** at `8291738`; **+2** = the two new E tests. Historical baseline **1076 pass / 0 fail** at `2ed4c1e` is retained for comparison.
- All figures are **local, not CI**. No GitHub CI status checks or workflow runs were found or relied upon.

### 14.4 Working-tree honesty and unchanged gates

- **Publication state (updated 2026-11-25):** the closeout is **PUBLISHED at `28a2f3416f9ddcfdf5fab72abc4f3e26671d04b6`** on `develop` (commit `docs(m6): close B4, D, E and combined acceptance gates`, 12 files: 8 docs + 4 tests). `develop` and `origin/develop` are both at `28a2f34`; `main` remains untouched at `865d86f393a29bc1ec8d455a51d9efa82d722c48`. Historical pre-publication snapshot (2026-11-25): at that time the closeout documentation and the two new E tests were uncommitted at HEAD `9b47bdd8d8fafaab138bbff83ebc2cf716617041`; that state was superseded by the publication at `28a2f34`.
- **Stage G, M5 Phase 4B and M7 remain locked.** No live provider connection, no live REST verification, no production activation and no provider activation occurred; production drivers remain locked.
- The 16 KiB / 96-frame caps, the plain-EOF overflow contract, the SSE wrapper, SDK version 2.4.0, dependencies, manifests, lockfiles, DB and all application source/tests were **not changed** by this closeout. The resource-accounting caveat (§13.3) and the CLOSED — MITIGATED residual-risk decision (§13.2 / §5.4) remain intact.

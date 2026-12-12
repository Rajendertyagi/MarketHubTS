# MCP SDK 2.5.0 Upgrade and Pending Optimization Study — 2026-12-12

> **Status:** READ-ONLY study. No code, dependency, lockfile, or database changes were made.
> **Repository:** `D:\Temp\MarketHubTS`, branch `develop` @ `4498620` ("docs: record Stage G Upstox standing activation").
> **Access date for all web sources:** 2026-12-12.
> **Method:** source inventory (grep/read at HEAD), npm registry metadata, GitHub release notes,
> read-only queries (`bun:sqlite` `{ readonly: true }`) and `EXPLAIN QUERY PLAN` against the live
> local DB `data/markethub.sqlite`, plus a spot baseline test run (`tests/mcp/transport.test.ts`,
> `resources.test.ts`, `tools.test.ts`: 21 pass / 0 fail on SDK 2.4.0).
> **Unverified markers:** every claim that could not be verified from fetched sources or local
> evidence is marked **[UNVERIFIED]**. Release-notes-level compatibility is not a substitute for a
> dist-level diff or an install-and-test cycle (see Part A §A.4).

---

## Executive summary

### Part A — `@modelcontextprotocol/*` 2.4.0 → 2.5.0: **GO (conditional)**

- 2.5.0 is the current `latest` for both `@modelcontextprotocol/server` and
  `@modelcontextprotocol/client` (published 2026-12-08; 2.4.0 was 2026-10-23). **There are no
  2.4.x patch releases between them** — the version sequence is `…2.3.1, 2.4.0, 2.5.0` — so the
  upgrade is a direct bump with no intermediate step.
- The 2.5.0 release notes announce **no breaking changes to the surfaces MarketHubTS uses**:
  `createMcpHandler`, `serveStdio`, `McpServer` registration (`registerTool`/`registerResource`/
  `registerPrompt`), `ResourceTemplate` matching, `subscriptions/listen`, Host/Origin validators,
  or protocol-version negotiation. The four announced behavior changes (synthesized text block for
  `structuredContent`-only results, stricter `x-mcp-header` checks, stricter Ajv/`fast-uri`
  `$id`/`$ref` handling, new `@opentelemetry/api` dependency) each miss MarketHubTS's actual usage
  (details in §A.3).
- Conditions: (1) treat the release-notes assessment as provisional until a dist-level diff and a
  full `tests/mcp/*` run on 2.5.0 pass in an authorized implementation task; (2) accept the new
  transitive `@opentelemetry/api ~1.9.0` dependency (telemetry off by default); (3) re-run the
  real-listener and STDIO smoke tests, because the SSE wrapper in `apps/api/src/mcp-sse-bound.ts`
  depends on the exact `McpHttpHandler` shape.

### Part B — Pending optimizations: recommended order

Measured on the live DB (99,641 canonicals, 99,263 derivative contracts, 147,619 mappings,
134 sync runs of which 123 FAILED, 818 evidence rows, 200 taxonomy aliases):

| Order | Item | Verdict |
|---|---|---|
| 1 | #1 Search N+1 → `LEFT JOIN` | Do first. Small/low risk; removes up to ~101 PK lookups per search page (measured 3 ms → <1 ms for 101 rows; the real win is query count, not raw ms). |
| 2 | #2b Composite index for latest eligible run | Do with #1 (same migration). Currently 0.9 ms at 134 runs but uses `TEMP B-TREE FOR ORDER BY`; preventive as FAILED runs accumulate. Note: the pending-doc index omits `scope_json`, which the query filters on — use the corrected tuple in §B.2. |
| 3 | #4 Seed alias full-tuple lookup | Do with #1/#2b. `SCAN` → `SEARCH` on the existing unique index; trivial at 200 rows but free. |
| 4 | MCP SDK 2.5.0 upgrade (Part A) | Independent of the DB items; schedule after the quick wins so later work sits on the current SDK. |
| 5 | #5 Startup stale-embed cache | Optional. Measured cost ~207 ms/startup (29 ms dangling-root + 178 ms contract join). A fingerprint-keyed cache is safe only if conservative; benefit is small for a local app. Defer unless startup latency matters. |
| 6 | #7 Reuse canonical map in 0012 pass | Bundle with any future 0012 touch. One-time pass, marker-gated thereafter; standalone value is negligible. |
| 7 | #6 Measure Upstox retirement-evidence build | Instrument first (pending doc already says this). No local master file exists to measure against **[UNVERIFIED cost]**. |
| 8 | #3 Retention for evidence/diagnostics | Own reviewed plan. **Discrepancy found:** the pending doc's "23,965 warnings / multi-MB JSON" run is not in the current live DB (max `conflicts_json` = 177,512 bytes; total 194,976 bytes). Retention must not silently rewrite historical `conflicts_json` (verbatim-preservation decision, §B.4). |
| 9 | #2 Fast text search (FTS5) | Own reviewed plan. Worst-case measured search is 234 ms (full scan, no match); typical early-exit search is 44–71 ms. FTS5 with the **trigram** tokenizer preserves substring semantics; plain FTS5 token search would change semantics. Trigram availability in the Bun SQLite build is **[UNVERIFIED]** (basic FTS5 verified present). |

---

# Part A — MCP SDK 2.4.0 → 2.5.0 upgrade study

## A.1 Usage inventory

All imports from `@modelcontextprotocol/*` in application source (tests grouped at the end).
Line numbers are at HEAD `4498620`.

### Production source

| Surface | File:line | How it is used |
|---|---|---|
| `McpServer` (value), `McpRequestContext` (type) | `packages/mcp-core/src/factory.ts:1,13,23-40` | `createMcpServer(ctx, services)` builds a fresh `McpServer` per HTTP request / STDIO connection. Constructor options: explicit `capabilities` (`tools/resources/prompts.listChanged: false`, `resources.subscribe` only for modern HTTP) and `cacheHints` for six operations. Reads `ctx.requestInfo` (HTTP vs STDIO) and `ctx.era` (`"modern"`). |
| `registerTool` ×10, `McpServer`/`ServerContext` (types) | `packages/mcp-core/src/tools.ts:1,54-235` | Ten tools registered in normative order with Zod `inputSchema`s from `schemas.ts`, `annotations` (`readOnlyHint`/`destructiveHint`/`openWorldHint`/`idempotentHint`), callbacks returning `{ content: [{type:"text",…}], structuredContent }` on success and `{ content: […], isError: true }` on failure (`tools.ts:19-32`). **No `outputSchema` is used anywhere.** |
| `registerResource` ×7, `ResourceTemplate` ×5, `ProtocolError`, `ResourceNotFoundError`, `INTERNAL_ERROR`, `INVALID_PARAMS`, `ReadResourceResult`, `Variables`, `ServerContext` | `packages/mcp-core/src/resources.ts:1-5,84-237` | Two static resources + five templates. Templates: `markethub://catalog/instruments{?query,limit,cursor,includeUnmapped}` (`:92`, F2 made `includeUnmapped` a required variable enforced by `decodeVar` at `:103-107`), `historical/{canonicalId}/{interval}{?from,to}` (`:138`), `snapshots/config/{configId}{?cursor}` (`:166`), `snapshots/null-config{?cursor}` (`:190`), `events/live{?after,limit}` (`:210`). All templates pass `{ list: undefined }`. Errors are thrown as `ProtocolError(INVALID_PARAMS/INTERNAL_ERROR, …)` / `ResourceNotFoundError`. |
| `registerPrompt` ×3, `McpServer`/`ServerContext` (types) | `packages/mcp-core/src/prompts.ts:1,26-86` | Three static text-only prompts with `zod/v4` `argsSchema`s (`prompts.ts:2,30,49-54,72`). |
| `CLIENT_INFO_META_KEY`, `ServerContext` | `packages/mcp-core/src/activity.ts:1,16,40-52,201` | Client identity extracted from `context.mcpReq.envelope[CLIENT_INFO_META_KEY]`; cancellation read from `context.mcpReq.signal.aborted`. This is the deepest SDK-internal coupling in the codebase. |
| Zod tool inputs (`zod/v4`) | `packages/mcp-core/src/schemas.ts:1-87` | Plain `z.object`/`z.discriminatedUnion` inputs. **No `.meta({ "x-mcp-header": … })`, no `outputSchema`, no custom `$id`/`$ref`.** |
| `createMcpHandler` | `apps/api/src/index.ts:8,500-518` | One process-lifetime handler; factory `(ctx) => createMcpServer(ctx, createHttpMcpServices(…))`; options `{ maxSubscriptions: 64, keepAliveMs: 15_000, maxRequestBodySize: 4 MiB, onerror }`. No `legacy`, `supportedProtocolVersions`, or `extensions` option is passed (SDK defaults apply). |
| `McpHttpHandler` (type), `handler.fetch/close/notify/bus` | `apps/api/src/app.ts:29,66,306-308`; `apps/api/src/mcp-routes.ts:48-64`; `apps/api/src/mcp-sse-bound.ts:1,281-292`; `apps/api/src/index.ts:525-546,674` | Handler mounted at `/mcp` before the SPA catch-all; `fetch` wrapped by the application-owned bounded-SSE wrapper (`wrapMcpHandlerFetch` delegates `close`/`notify`/`bus` unchanged); `handler.notify` passed to the notification bridge; `handler.close()` awaited during shutdown before bridge/hub/server/DB teardown. |
| `hostHeaderValidationResponse`, `originValidationResponse` | `apps/api/src/mcp-routes.ts:4-8,38-46` | Applied in front of `handler.fetch` with a config-derived exact-hostname allowlist (loopback + configured host + private LAN IPv4s when LAN enabled). |
| `ServerNotifier` (type), `resourceUpdated(uri)` | `apps/api/src/mcp-notification-bridge.ts:1,26,40` | One process-lifetime bridge: canonical `MarketDataService` changes → `notifier.resourceUpdated("markethub://market/snapshot")`. Notifications carry no payload (read-after-notify). |
| `serveStdio` | `apps/mcp-server/src/index.ts:1,9,15` | `serveStdio((ctx) => createMcpServer(ctx, stdioServices))`; retained handle closed on SIGINT/SIGTERM/stdin end. No hand-built `StdioServerTransport`. |
| Pins | `package.json:32-33` (root devDeps: client + server 2.4.0); `apps/api/package.json:22`; `apps/mcp-server/package.json:16`; `packages/mcp-core/package.json:15` (server 2.4.0) | `@modelcontextprotocol/core` is transitive only (exact-pinned by server/client). `zod` is pinned at `4.6.7` in `apps/api`, `apps/mcp-server`, `packages/mcp-core`. |

### Tests (dev-only client + in-process handler)

17 test files import `@modelcontextprotocol/client` (`Client`, `StreamableHTTPClientTransport`,
`StdioClientTransport` from `@modelcontextprotocol/client/stdio`) and/or
`@modelcontextprotocol/server` (`createMcpHandler`, plus `UriTemplate` in
`tests/mcp/resources.test.ts:3,65-93`, `CLIENT_INFO_META_KEY`/`ServerContext` in
`tests/mcp/activity.test.ts:3`, Host/Origin validators in `tests/mcp/transport.test.ts:3,76-91`):
`tests/mcp/{transport,tools,subscriptions,stdio-modern,sse-design-a,slow-consumer,resources,prompts,parity,legacy-compat,lan-simulation,http-smoke,http-integration,feed-sync,fanout,d-recovery,conformance,cache-hints,activity}.test.ts`
and `tests/market/bse-stock-option-cleanup-f2.test.ts:24-25`. The client is a root
**devDependency only** — never a runtime dependency of `apps/api` or `apps/mcp-server`.

### Explicitly not used (verified by grep over `apps/`, `packages/`, `tests/` source)

- No elicitation, sampling, or roots APIs; no server-initiated requests (MRTR `input_required`
  not used). Conformance tests assert their absence.
- No `@modelcontextprotocol/node`, `@modelcontextprotocol/hono`, `express`, or `fastify` adapter.
- No direct `@modelcontextprotocol/core` imports in source.
- No `outputSchema`, no `x-mcp-header` annotations, no `extensions`, no OpenTelemetry, no custom
  `logger` option, no `createRequestStateCodec`.
- Protocol-version handling is entirely SDK-default: modern `2026-07-28` per-request over HTTP
  (default `legacy: 'stateless'` also serves 2025-era), connection-pinned over STDIO. The only
  app-level era read is `ctx.era === "modern"` in `factory.ts:22`.

## A.2 Official 2.5.0 facts (fetched 2026-12-12)

Sources:

- npm registry: `https://registry.npmjs.org/@modelcontextprotocol/server/2.5.0`,
  `https://registry.npmjs.org/@modelcontextprotocol/server/2.4.0`,
  `https://registry.npmjs.org/@modelcontextprotocol/client/2.5.0`,
  `https://registry.npmjs.org/@modelcontextprotocol/core/2.5.0`, and the full packuments
  `https://registry.npmjs.org/@modelcontextprotocol/server` /
  `…/client` (dist-tags + publish times + version lists, queried programmatically).
- GitHub releases: `https://github.com/modelcontextprotocol/typescript-sdk/releases` and
  `https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.5.0`
  (release `2.5.0`, 08 Dec, commit `afbf9de`), including the per-package notes for
  `@modelcontextprotocol/server@2.5.0` and `@modelcontextprotocol/client@2.5.0`.

Facts:

1. **Versions and dates.** `dist-tags.latest = "2.5.0"` for both server and client.
   Server 2.4.0 published `2026-10-23T18:20:13Z`; 2.5.0 published `2026-12-08T15:41:51Z`.
   Client 2.4.0 `2026-10-23T18:21:05Z`; 2.5.0 `2026-12-08T15:40:50Z`. Full 2.x version list for
   both packages: `2.0.0` (+ alphas/betas), `2.1.0`, `2.2.0`, `2.3.0`, `2.3.1`, `2.4.0`, `2.5.0`.
   **No 2.4.x patches exist.** `@modelcontextprotocol/node`, `express`, `hono`, `fastify` are
   unchanged in 2.5.0 (not used here in any case).
2. **Dependency changes (server 2.5.0 vs 2.4.0, from registry metadata).**
   2.4.0: `{ zod: ^4.2.0, @modelcontextprotocol/core: 2.4.0 }`.
   2.5.0: `{ zod: ^4.2.0, @opentelemetry/api: ~1.9.0, @modelcontextprotocol/core: 2.5.0 }`.
   Client 2.5.0 likewise adds `@opentelemetry/api ~1.9.0` and bumps `core` to exact `2.5.0`;
   its other deps (`jose`, `cross-spawn`, `eventsource`, `eventsource-parser ^3.0.8`,
   `pkce-challenge`) are unchanged in range. Core 2.5.0 depends only on `zod ^4.2.0`.
   **No peerDependencies are declared by server/client/core 2.5.0** in the registry metadata
   fetched. Project `zod 4.6.7` satisfies `^4.2.0`.
3. **Runtime requirement unchanged:** `engines: { node: ">=20" }` in both 2.4.0 and 2.5.0
   metadata. MarketHubTS runs on Bun 1.4.5 (already the production runtime on 2.4.0); the
   requirement text does not change, but Bun-specific behavior of 2.5.0 is **[UNVERIFIED]**
   without an install test (see §A.4).
4. **Package shape:** 2.5.0 adds a `sideEffects` field (`["./dist/shimsWorkerd.*"]` for
   server/client, `false` for core) and keeps the same `exports` subpaths
   (`.`, `./stdio`, `./_shims`, `./ext/skills`, `./validators/ajv`, `./validators/cf-worker`).
   Unpacked size grows modestly (server 7,023,377 → 7,306,438 bytes).
5. **Announced behavior changes in 2.5.0** (release "Upgrade notes" + per-package notes):
   - **#3153:** a tool result with `structuredContent` and **no `content`** now gets a synthesized
     text block containing the serialized JSON. Returning `content: []` preserves the old result.
   - **#3167:** `x-mcp-header` arguments are checked more strictly — `400` / `-32020` when such an
     argument is an object/array, or an out-of-safe-range integer sent with its header.
   - **#3108:** bundled Ajv validator moves to `fast-uri 3.1.9` (was 3.1.8): schemas with `$id`/`$ref`
     containing `{`/`}` in a URL host or a percent-encoded char before the first colon no longer
     compile; a `$ref` of only dot segments no longer resolves to the root schema.
   - **#3115/#3290:** opt-in OpenTelemetry (`openTelemetry: true`); off by default — "upgrading
     changes no traces and no messages". New `@opentelemetry/api ~1.9.0` dependency.
   - **#2820:** experimental server/client **extensions** (`extensions: [{ id, setup(ctx) }]`,
     `Protocol.use`, `acceptResultType`). Opt-in; API explicitly may change in a minor release.
   - **#2370:** opt-in `logger` option on `Client`/`McpServer`/`createMcpHandler`/OAuth providers;
     default remains `console`.
   - **#2449:** opt-in compile-time `ToolCallback<typeof inputSchema, typeof outputSchema>` result
     checking. Runtime validation unchanged; `registerTool` accepts everything it accepted before.
   - **#2877 (client):** `OAuthClientProvider.skipOfflineAccessConsentPrompt`. Default unchanged.
   - **#3254/#3256/#3257:** bundler tree-shaking (`sideEffects`, droppable lookup tables/`Client`).
     "No runtime change" per the notes.
6. **Not announced in 2.5.0:** any change to protocol versions supported, transport/session
   handling, `createMcpHandler` options or handler shape, `serveStdio`, resource-template
   matching, `subscriptions/listen` semantics, error codes/shapes, cache hints, or Host/Origin
   validation. Absence from release notes is evidence, not proof — **[UNVERIFIED at dist level]**.

## A.3 Per-API compatibility assessment

| Used surface | 2.5.0 verdict | Evidence / reasoning |
|---|---|---|
| `createMcpHandler(factory, { maxSubscriptions, keepAliveMs, maxRequestBodySize, onerror })` (`apps/api/src/index.ts:500-518`) | **Unchanged (announced)** | No handler-option or handler-shape change in release notes. The app passes only long-standing options. Residual risk: `wrapMcpHandlerFetch` (`mcp-sse-bound.ts:281-292`) constructs a literal `{ fetch, close, notify, bus }` object typed as `McpHttpHandler` — if 2.5.0 adds a required member, typecheck fails loudly (safe failure). **[UNVERIFIED until typecheck on 2.5.0]** |
| Streamable HTTP mounting + Host/Origin validators (`mcp-routes.ts:38-64`) | **Unchanged (announced)** | Validators not mentioned in 2.5.0 notes; signatures are the app's own composition. Covered by `transport.test.ts` + `http-smoke.test.ts` (real listener). |
| `serveStdio(factory)` + retained `close()` (`apps/mcp-server/src/index.ts:1,9,15`) | **Unchanged (announced)** | `./stdio` export present and unchanged in 2.5.0 metadata. Covered by `stdio-modern.test.ts` (real spawned process) and `parity.test.ts`. |
| `new McpServer(info, { capabilities, cacheHints })` (`factory.ts:23-40`) | **Unchanged (announced)** | Extensions are additive/opt-in; with no `extensions` option, advertised capabilities are unchanged per #2820 notes. `cacheHints` shape not mentioned as changed. Covered by `conformance.test.ts` (C18: no extensions advertised) and `cache-hints.test.ts`. **[UNVERIFIED at dist level]** |
| `registerTool` + Zod inputs, `structuredContent` results (`tools.ts`, `schemas.ts`) | **Unchanged for this codebase** | #3153 only affects results with `structuredContent` and **no** `content`; every MarketHubTS success result includes a text `content` block (`tools.ts:27-32`) and failures return `content` only (`:19-24`). #2449 is opt-in typing. No `outputSchema` is used, so no output-validation path changes. |
| `x-mcp-header` / `Mcp-Param-*` | **Not used → no impact** | No schema declares `x-mcp-header` (grep-verified). #3167 strictness cannot trigger. (2.4.0 already rejected `x-mcp-header` on `number` params; also unused here.) |
| Ajv/`fast-uri` schema compilation | **Low risk** | #3108 rejects exotic `$id`/`$ref` forms. MarketHubTS tool inputs are plain Zod objects converted by the SDK; no custom `$id`/`$ref` with braces, percent-encoding, or dot-segment refs exist in source. Residual: SDK-generated schemas for `z.discriminatedUnion` (`optionChainSnapshotInput`) — covered by `tools.test.ts`. **[UNVERIFIED until tests run on 2.5.0]** |
| `registerResource` / `ResourceTemplate` matching, incl. F2 `includeUnmapped` required variable (`resources.ts:92,103-107`) | **Unchanged (announced)** | No template-matching change in 2.5.0 notes; `ResourceTemplate`/`UriTemplate` exports unchanged in 2.5.0 metadata. The F2 requirement is application-level (`decodeVar` throws `INVALID_PARAMS` when the variable is absent), not SDK matching behavior, so SDK matching changes would not silently alter it — worst case is a loud test failure in `resources.test.ts` / `bse-stock-option-cleanup-f2.test.ts`. **[UNVERIFIED at dist level]** |
| `registerPrompt` + Zod `argsSchema` (`prompts.ts`) | **Unchanged (announced)** | No prompt-API change announced. Covered by `prompts.test.ts`. |
| `subscriptions/listen` via `handler.notify.resourceUpdated` + SSE wrapper (`mcp-notification-bridge.ts`, `mcp-sse-bound.ts`, `apps/api/src/index.ts:525-546`) | **Unchanged (announced)** | No listen-router, `ServerEvent`, or notifier change in 2.5.0 notes (the `ServerEvent` optional-`params` change was 2.4.0, already absorbed). The wrapper depends only on web-standard `Response`/`ReadableStream` behavior plus the `McpHttpHandler` shape (see handler row). Covered by `subscriptions.test.ts`, `slow-consumer.test.ts`, `sse-design-a.test.ts`, `fanout.test.ts`, `http-integration.test.ts`. Bun stream behavior under 2.5.0 is **[UNVERIFIED]** until those run. |
| `CLIENT_INFO_META_KEY`, `ServerContext.mcpReq.envelope/signal` (`activity.ts:40-52,201`) | **Unchanged (announced), highest coupling** | Not mentioned in 2.5.0 notes. This is internal-envelope access; a silent rename would degrade activity client-identity to empty (best-effort path) rather than crash — `activity.test.ts` asserts identity extraction and would catch it. **[UNVERIFIED at dist level]** |
| `ProtocolError`/`ResourceNotFoundError`/`INVALID_PARAMS`/`INTERNAL_ERROR` (`resources.ts:16-24`) | **Unchanged (announced)** | Error-shape changes would surface in `resources.test.ts`/`conformance.test.ts` (error-code assertions C3/C5). |
| Client (`Client`, `StreamableHTTPClientTransport`, `StdioClientTransport`) — tests only | **Unchanged (announced)** | #3256 explicitly restores Bun bundler tree-shaking of `Client` (a 2.4.0 regression for bundlers; runtime unaffected). Test clients pin `2026-07-28`; no negotiation change announced. |
| New `@opentelemetry/api ~1.9.0` dependency | **New transitive dep; telemetry off by default** | Installed by every package manager per release notes. No code change needed; lockfile grows by one package (+ core bump). Supply-chain note only. |
| `zod` peer/range | **Satisfied** | Server/client/core 2.5.0 require `zod ^4.2.0`; project pins `4.6.7`. No peerDependencies declared. |

**Breaking-change list for MarketHubTS: none identified.** The only announced behavior changes
(#3153, #3167, #3108) do not reach this codebase's usage patterns, for the reasons above. This
verdict is release-notes + metadata level; §A.4 makes the dist/test verification an explicit gate.

## A.4 Upgrade plan (for a future authorized implementation task — not executed here)

**Version bumps (exact, no intermediates):**

- `package.json` (root devDependencies): `@modelcontextprotocol/client` 2.4.0 → **2.5.0**,
  `@modelcontextprotocol/server` 2.4.0 → **2.5.0**.
- `apps/api/package.json`: `@modelcontextprotocol/server` → **2.5.0**.
- `apps/mcp-server/package.json`: `@modelcontextprotocol/server` → **2.5.0**.
- `packages/mcp-core/package.json`: `@modelcontextprotocol/server` → **2.5.0**.
- Transitive: `@modelcontextprotocol/core` 2.4.0 → 2.5.0 (exact-pinned by server/client);
  new transitive `@opentelemetry/api ~1.9.0`. `zod 4.6.7` unchanged (satisfies `^4.2.0`).
- Lockfile: `bun install` regenerates `bun.lock` (5 manifest edits + core bump + 1 new package).
  No other dependency ranges change.

**Code changes expected:** none. If typecheck surfaces an `McpHttpHandler` shape change, the fix
is confined to `apps/api/src/mcp-sse-bound.ts:281-292` (delegate any new member). Do **not**
adopt the new opt-in surfaces (`extensions`, `openTelemetry`, `logger`, `ToolCallback` typing) in
the upgrade task — separate decisions, separate tasks.

**Test plan (existing suites that would catch breaks):**

1. `bun run typecheck` (all workspaces) — catches `McpHttpHandler`/`ServerContext` type drift.
2. `bun test tests/mcp/` — in particular:
   - `parity.test.ts` (STDIO↔HTTP descriptor/result parity),
   - `conformance.test.ts` (C1–C21 wire assertions incl. C18 no-extensions),
   - `resources.test.ts` (template matching incl. `includeUnmapped`, `UriTemplate` variables),
   - `tools.test.ts` + `tools-adapters.test.ts` (structuredContent, discriminated-union input),
   - `activity.test.ts` (`CLIENT_INFO_META_KEY` identity, cancellation),
   - `subscriptions.test.ts`, `slow-consumer.test.ts`, `sse-design-a.test.ts`, `fanout.test.ts`,
     `d-recovery.test.ts`, `feed-sync.test.ts` (listen/SSE wrapper under Bun),
   - `transport.test.ts`, `cache-hints.test.ts`, `prompts.test.ts`, `legacy-compat.test.ts`,
     `lan-simulation.test.ts`, `notification-bridge.test.ts`, `seams.test.ts`, `event-feed.test.ts`.
3. `bun test tests/mcp/http-smoke.test.ts tests/mcp/http-integration.test.ts tests/mcp/stdio-modern.test.ts`
   — real listener + real spawned STDIO process (the only tests that exercise Bun socket/stream
   behavior end-to-end).
4. `bun test tests/market/bse-stock-option-cleanup-f2.test.ts` — F2 resource visibility over MCP.
5. Full `bun test` + `bun run typecheck:tests` before publish, per repo protocol.

**Recommended execution sequence:**

1. Baseline: record green `bun test` + typecheck on 2.4.0 at the implementation commit
   (spot baseline already verified for 3 MCP files in this study; full baseline is the task's job).
2. Optional but recommended: fetch the 2.5.0 server/client tarballs in the task workspace and diff
   `dist/index.d.mts` exports + `createMcpHandler`/`listenRouter` surfaces against installed 2.4.0
   (closes the **[UNVERIFIED]** dist-level gaps in §A.3 without touching this repo's lockfile).
3. Bump the 5 manifest pins; `bun install`; inspect `bun.lock` diff (expect core 2.5.0 +
   `@opentelemetry/api` only).
4. Typecheck → targeted MCP suites (step 2 above) → full suite.
5. Independent audit of the diff (manifests + lockfile only, unless step 4 forces a code fix).
6. Publish on `develop`; update `docs/REFERENCES.md` / `docs/DEPENDENCIES.md` version facts in the
   same task.

**Rollback:** revert the 5 pins to `2.4.0`, `bun install`, re-run typecheck + MCP suites. No DB
migration, config, or wire-protocol change is involved; mixed 2.4.0/2.5.0 client↔server operation
during a rollback window is expected to be safe because no protocol-version change was announced
**[UNVERIFIED]** — the safe procedure is still to roll back server and test client together.

**Risks:**

- **Bun compatibility [UNVERIFIED]:** 2.5.0's `sideEffects` metadata and bundle changes are
  bundler-oriented; Bun runtime behavior (streams, STDIO) is only provable by running the
  real-listener/STDIO suites on 2.5.0. The `sse-design-a`/`slow-consumer` suites exist precisely
  because Bun stream semantics bit this project before (M6-E stall diagnosis).
- **Transport session regressions:** none announced; modern `2026-07-28` is stateless per-request,
  so there is no session store to regress. Legacy-era (`2025-*`) handling is SDK-default and
  covered by `legacy-compat.test.ts`.
- **Silent envelope drift:** `CLIENT_INFO_META_KEY` access is best-effort by design; a rename
  would silently empty client identity in activity rows. `activity.test.ts` is the guard.
- **Supply chain:** one new transitive dependency (`@opentelemetry/api`), inert unless opted in.

---

# Part B — Pending optimization items (deep study)

Source: `docs/PENDING_OPTIMIZATION_ITEMS.md` (items in the order 1, 2b, 4, 3, 2, 5, 7, 6).
All measurements below are read-only against the live local DB on 2026-12-12
(`data/markethub.sqlite`, SQLite 3.54.1 via Bun): 99,641 canonicals, 99,263 derivative contracts,
147,619 mappings, 134 sync runs (11 COMPLETED / 123 FAILED), 818 evidence rows across 4 runs,
200 taxonomy aliases, 161 taxonomy entries. Line numbers are at HEAD `4498620` (the pending doc's
line refs predate later edits; current refs are given).

## B.1 Item 1 — Replace catalog-search N+1 with one `LEFT JOIN`

**Current code.** `packages/database/src/repositories/catalog.ts:894-953`
(`SqliteCatalogRepository.searchInstruments`). The page query itself is already a single
`LEFT JOIN index_taxonomy` with the F2 `EXISTS` visibility condition composed in `WHERE`
(`:932-934`), `limit + 1` lookahead (`:944`). The N+1 is the per-row derivative lookup:

```ts
// catalog.ts:946-952
return rows.map((r) => {
  const d = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, r.instrument.canonicalId)).get();
  const instrument = rowToInstrument(r.instrument, d ?? null);
  return { ...instrument, indexFamily: (r.indexFamily ?? "UNKNOWN") as CanonicalInstrument["indexFamily"] };
});
```

**Why it is wasteful.** One `derivative_contracts` PK lookup per returned row (up to
`limit + 1` = 101 queries per page at the API max). Each lookup is an indexed `SEARCH`
(`EXPLAIN QUERY PLAN`: `SEARCH derivative_contracts USING INDEX sqlite_autoindex_derivative_contracts_1`),
so this is query-count overhead (Drizzle query construction + round-trip per row), not a scan.
Measured read-only: 101 sequential PK lookups ≈ 3 ms vs one `LEFT JOIN` ≈ <1 ms. The same
pattern exists in `listInstruments` (`catalog.ts:887-893`, unbounded row count — worse than
search) though the pending doc only names search.

**Proposed change.** Add `derivative: derivativeContracts` to the existing select with
`.leftJoin(derivativeContracts, eq(derivativeContracts.canonicalId, canonicalInstruments.canonicalId))`
and pass `r.derivative` to `rowToInstrument`. No migration. Apply the same shape to
`listInstruments` in the same task (identical one-line pattern; flag it in the task scope).

**Interaction with F2.** None adverse: the `EXISTS` condition (`:933`) stays in `WHERE` before
pagination; the derivative join is a pure enrichment join on the already-paginated rows and
cannot change row multiplicity (`derivative_contracts.canonical_id` is the PK, so at most one
match per canonical). `includeUnmapped` semantics untouched.

**Risks/regressions.** Low. Main risk is Drizzle select-shape typing (`rowToInstrument` expects
`DerivativeContractRow | null` — the join yields exactly that). **Test plan:** existing
`tests/mcp/catalog-search.test.ts` + catalog-search API tests (result-shape equality incl.
derivative fields present/absent, `indexFamily` UNKNOWN fallback, cursor pagination with
`limit+1` lookahead), plus a derivative-vs-cash row case. **Effort/risk: Small / Low.**

## B.2 Item 2b — Composite index for the latest eligible taxonomy run

**Current code.** `catalog.ts:721-741` (`getLatestEligibleTaxonomyRun`):

```ts
.where(and(
  eq(catalogSyncRuns.provider, query.provider),
  eq(catalogSyncRuns.source, query.source),
  eq(catalogSyncRuns.scopeJson, query.scopeJson),
  eq(catalogSyncRuns.status, "COMPLETED"),
  eq(catalogSyncRuns.completeness, "COMPLETE"),
  eq(catalogSyncRuns.taxonomyEvidenceEligible, 1)
))
.orderBy(desc(catalogSyncRuns.finishedAt), desc(catalogSyncRuns.startedAt), desc(catalogSyncRuns.runId))
.limit(1)
```

**Why it is slow (as runs grow).** Existing indexes on `catalog_sync_runs` are single-column
(`source`, `status`, `started_at` — `schema.ts:287-295`). `EXPLAIN QUERY PLAN` (live DB):
`SEARCH catalog_sync_runs USING INDEX catalog_sync_runs_status_idx (status=?)` +
`USE TEMP B-TREE FOR ORDER BY`. Measured 0.9 ms at 134 runs — trivial today, but 123 of those
runs are FAILED and the table grows without bound (see §B.4); every refresh adds rows and the
eligible-run lookup runs on the taxonomy-evidence path.

**Proposed change.** One index-only Drizzle migration adding:

```sql
CREATE INDEX catalog_sync_runs_latest_eligible_idx
ON catalog_sync_runs (provider, source, scope_json, status, completeness,
                      taxonomy_evidence_eligible, finished_at DESC, started_at DESC, run_id DESC);
```

Note the pending doc's tuple omits `scope_json`; the query filters on it with equality
(`catalog.ts:728`), so it belongs in the index (after `source`, before `status`) for a full
index-ordered `LIMIT 1` with no temp B-tree. `scope_json` is JSON text compared by equality —
indexable as-is. No backfill needed (index build over 134 rows is instant; even at 100k runs it
is a one-time seconds-scale build on a local DB — **[UNVERIFIED at that scale]**, but the table
cannot reach that scale quickly at ~2 runs/day/provider).

**Risks/regressions.** Minimal: one more index to maintain on insert (negligible at this write
rate). **Test plan:** migration applies on a fresh DB and on a copy of the live DB; existing
taxonomy stage-3/4 tests (`getLatestEligibleTaxonomyRun` selection semantics incl. ineligible-newest
rejection) unchanged. **Effort/risk: Small / Low.** Bundle with B.1 in one migration/task.

## B.3 Item 4 — Full unique tuple for seed alias lookups

**Current code.** `packages/database/src/taxonomy-seed.ts:473-480`:

```ts
const existing = db.select().from(indexTaxonomyAlias).where(eq(indexTaxonomyAlias.normalizedAlias, alias.normalizedAlias)).all()
  .find((r) =>
    r.provider === alias.provider &&
    r.sourceField === alias.sourceField &&
    r.exchange === alias.exchange &&
    r.providerSegment === alias.providerSegment
  );
```

**Why it is wasteful.** `normalized_alias` is the **last** column of the 5-column unique index
`index_taxonomy_alias_tuple_uq (provider, source_field, exchange, provider_segment, normalized_alias)`
(`schema.ts:317`), so the predicate cannot use it. `EXPLAIN QUERY PLAN`: `SCAN index_taxonomy_alias`.
Measured read-only: 200 iterations of normalized-only ≈ 3.0 ms vs full-tuple ≈ 0.33 ms (200-row
table). Trivial today; the fix is free and removes a full scan per seed alias on every import.

**Proposed change.** Filter on all five columns in SQL and use `.get()`:

```ts
const existing = db.select().from(indexTaxonomyAlias).where(and(
  eq(indexTaxonomyAlias.provider, alias.provider),
  eq(indexTaxonomyAlias.sourceField, alias.sourceField),
  eq(indexTaxonomyAlias.exchange, alias.exchange),
  eq(indexTaxonomyAlias.providerSegment, alias.providerSegment),
  eq(indexTaxonomyAlias.normalizedAlias, alias.normalizedAlias),
)).get();
```

Semantics identical (the JS `.find` already required the same five equalities; the unique index
guarantees at most one row). No migration. (The neighboring entry lookups at
`taxonomy-seed.ts:422,429` already use indexed columns: `official_name` has a unique index and
`taxonomy_id` is the PK — `schema.ts:21,30`.)

**Risks/regressions.** Negligible. **Test plan:** existing taxonomy-seed import tests (collision,
update, prune paths). **Effort/risk: Small / Low.** Bundle with B.1/B.2.

## B.4 Item 3 — Retention for evidence and sync-run diagnostics (plan-level)

**Current code / growth.**

- Evidence: one row per `(run, provider, native id, source field)`, written in the apply
  transaction (`packages/market-core/src/sync/apply.ts:838-845` →
  `catalog.ts:706-709` `insertTaxonomyEvidence`). Live DB: **818 rows across 4 runs**
  (278 + 278 + 131 + 131; outcomes 177 MATCHED / 641 UNMATCHED). The pending doc's "~400 rows
  per refresh forever" is the right order of magnitude per eligible run.
- Diagnostics: `catalog_sync_runs.conflicts_json` is written verbatim at run completion
  (`apply.ts:252,940,1111,1152`; `refresh.ts:526` for refresh failures) and starts as `"[]"`
  (`apply.ts:276`). Live DB: **total 194,976 bytes across 134 runs; max single run 177,512
  bytes; only 1 run > 10 KB.** FAILED runs are tiny (334 bytes each; 123 runs = 16,369 bytes).
- **Discrepancy (explicit):** the pending doc states "one run stored 23,965 warnings as
  multi-MB JSON". No such run exists in the current live DB (max 177.5 KB). Possibilities:
  the audit measured a different DB copy, or that run was later pruned/restored over.
  **[UNVERIFIED which]** — the retention plan must re-measure on the target DB before sizing
  any cap. Do not design the cap around the 23,965 figure without re-verification.

**The preservation constraint (load-bearing).** `conflicts_json` is a *historical diagnostic
snapshot preserved verbatim forever*: schema comment `schema.ts:273-278`, operations doc
`docs/OPERATIONS_BACKUP_AND_RECOVERY.md:49-51` ("preserved verbatim forever: repair and
correction passes … never rewrite `conflicts_json`"), and regression tests
(`tests/market/owner-remediation.test.ts:310-350` assert repair passes never rewrite it).
Retention therefore **must not** be implemented as a silent in-place rewrite of old rows by a
repair/startup pass. Any truncation/deletion is a new, explicitly authorized maintenance
decision, ideally with export-before-purge (the live-refresh plan already exports run reports
verbatim — `docs/LIVE_REFRESH_PLAN_POST_F1F2_2026-12-12.md:115`).

**Structural constraints.**

- `index_taxonomy_match_evidence.run_id` FK is `ON DELETE RESTRICT`
  (`schema.ts:338-340`): a run with evidence cannot be deleted until its evidence is deleted.
- `canonical_instruments.index_taxonomy_updated_by_run_id` is plain text (no FK,
  `schema.ts:53-59`): deleting runs orphans provenance labels (visible to the reconciliation
  report, which flags NULLs — orphaned ids would need the same treatment decision).
- The latest *eligible* run per provider must always retain its evidence (it is the taxonomy
  evidence source of truth; `getLatestEligibleTaxonomyRun`, §B.2).

**Options (trade-offs).**

| Option | Shape | Trade-off |
|---|---|---|
| A. Evidence-only retention (recommended first step) | Delete evidence rows for runs older than the latest eligible run per provider (keep last eligible run's evidence always; optionally keep last N eligible runs). Runs + `conflicts_json` untouched. | Bounds the unbounded table; zero conflict with the verbatim decision. Evidence history beyond the latest eligible run is lost — acceptable only if diagnostics needs are met by `conflicts_json` + counts. FK order: delete evidence, then (optionally) runs. |
| B. Write-time capping for new runs | At `apply.ts` write sites, store counts + ERROR-severity details + capped warnings (e.g. first 100 + total count) in `conflicts_json` for *new* runs. | Prevents future multi-MB rows; changes diagnostic fidelity prospectively — needs an explicit product decision and a schema-version note in the JSON. Does not shrink existing rows. |
| C. Authorized purge of old runs | Explicit maintenance command (export JSON first, then delete evidence + run rows older than N, in FK order). | Full control; operational burden; provenance orphans (above) must be accepted or nulled deliberately. |
| D. Truncate existing `conflicts_json` in place | Rewrite old rows to counts+ERROR. | **Not recommended**: directly contradicts the verbatim-preservation decision and its regression tests; would need that decision formally reversed. |

**Recommendation:** A now (with the B.2 index, since retention interacts with run-table growth),
B as a separate decision if a future run actually produces an oversized `conflicts_json`
(re-measure first per the discrepancy above), C only as an operator-invoked maintenance action.
**Migration:** none for A/B (delete + write-shape change); C needs no schema change either.
**Test plan:** retention keeps latest-eligible evidence; FK-restrict ordering; reconciliation
report behavior with purged runs; `owner-remediation` verbatim tests still pass (A/B do not
rewrite history). **Effort/risk: Medium / Medium** (policy decision, not code difficulty).

## B.5 Item 2 — Fast text search (FTS5 or lowercase indexed column) (plan-level)

**Current code.** `catalog.ts:906-911`: substring match over three columns,

```sql
(lower(canonical_symbol) LIKE lower(?) ESCAPE '\'
 OR lower(display_name)   LIKE lower(?) ESCAPE '\'
 OR lower(identity_key)   LIKE lower(?) ESCAPE '\')
```

composed with category/family/cursor/F2-`EXISTS` in `WHERE` before `ORDER BY canonical_id LIMIT limit+1`.

**Why it is slow.** A leading-`%` `LIKE` cannot use a B-tree; `lower(col)` defeats it further.
`EXPLAIN QUERY PLAN`: `SCAN ci USING INDEX sqlite_autoindex_canonical_instruments_1` (PK-ordered
scan, early exit on `LIMIT` when matches occur early). Measured read-only on 99,641 rows:
`RELIANCE` search ≈ 44–71 ms; **no-match worst case ≈ 234 ms** (178 ms without the F2 `EXISTS`).
So the cost is bounded (~0.25 s worst case) and typical searches early-exit — this is a
latency nicety, not a correctness or scalability blocker at current scale.

**Options.**

| Option | Shape | Trade-offs |
|---|---|---|
| A. FTS5 external-content table, **trigram tokenizer** | `CREATE VIRTUAL TABLE canonical_instruments_fts USING fts5(canonical_symbol, display_name, identity_key, content='canonical_instruments', content_rowid='rowid', tokenize='trigram')` + insert/update/delete triggers; search becomes `rowid IN (SELECT rowid FROM … WHERE … MATCH ?)` joined back to the existing query (all other predicates unchanged). | Trigram preserves **substring** semantics (queries ≥3 chars) — the current contract. Backfill = one `INSERT INTO … SELECT` (or `rebuild`); triggers keep it current. Risks: trigram tokenization of `identity_key` (contains `\|`, `:`) and symbols with punctuation; MATCH-string escaping (quote phrases, escape `"`); <3-char queries must fall back to `LIKE`. |
| B. FTS5 default (unicode61) tokenizer | As A but token search. | **Changes semantics**: partial substrings (`RELIA`) stop matching; symbol punctuation splits tokens. Would need a product decision + WebUI/MCP contract change. Not recommended. |
| C. Lowercase generated columns + index | `lower(canonical_symbol)` etc. as indexed generated columns. | Does **not** fix leading-`%` scans (still a scan, just over a narrower index). Only helps prefix searches, which the UI does not do. Not recommended as the primary fix. |
| D. Keep `LIKE`, accept ~0.25 s worst case | No change. | Honest baseline: at 99k rows this is tolerable for a local single-owner app; revisit if the catalogue grows 10× or search latency is user-reported. |

**Verified locally:** the Bun SQLite build reports `ENABLE_FTS5` and SQLite 3.54.1; a basic
in-memory FTS5 table works. **Trigram tokenizer availability in this build is [UNVERIFIED]**
(must be tested on a DB copy before committing to option A — if absent, option A is unavailable
without a custom build, leaving D).

**Migration/backfill sketch (option A, if trigram verifies):** migration `0014` creates the
virtual table + triggers and backfills in the same migration; dual-run comparison (FTS vs LIKE
result sets) in tests over representative queries (substring, punctuation-bearing symbols,
<3-char fallback, `includeUnmapped` on/off, category/family filters, cursor pagination);
rollback = drop virtual table/triggers (source table untouched). **Effort/risk: Medium / Medium**
(schema + backfill + semantics risk), and the measured benefit (~200 ms worst-case) is modest —
sequence it last among the search items, after B.1.

## B.6 Item 5 — Cache the startup stale-embed check

**Current code.** `hasStaleDerivativeEmbed` (`packages/database/src/index.ts:803-819`) runs two
queries: a dangling-root check (`underlying_canonical_id` NOT EXISTS in canonicals) and a
contract-join check (`instr(upper(ci.canonical_id), upper(dc.underlying_canonical_id)) = 0 OR …`).
It is called on **every startup** when preflight is enabled (default,
`index.ts:3799,3866`: `if (preflight && hasStaleDerivativeEmbed(...)) rewriteDerivativeIds0009(...)`)
— unlike `repair0012` and the other passes, it has **no `app_meta` marker gate**.

**Measured cost (live DB, read-only):** dangling-root ≈ 29 ms (`SEARCH … USING COVERING INDEX
canonical_instruments_underlying_idx` + correlated subquery); contract join ≈ **178 ms**
(`SCAN dc` over 99,263 contracts with per-row `instr(upper(...))` — inherently unindexable).
Total ≈ **207 ms per startup**.

**Proposed change (pending doc):** key a marker on `MAX(canonical_instruments.updated_at)` or
short-circuit on the dangling-root query. Assessment:

- Short-circuiting on the dangling query alone is **unsafe**: the contract-join condition
  catches stale embeds the dangling check misses (that is why the hardened gate exists,
  `index.ts:797-802`).
- A fingerprint marker (`COUNT(*)`, `MAX(updated_at)` for both tables, stored in `app_meta`
  after a clean full check; skip the contract join only when the fingerprint matches) is safe
  **iff** every write path that could introduce a stale embed also changes the fingerprint.
  Refresh upserts bump `updated_at`, so post-refresh startups re-check (correct, no saving);
  repeated startups without writes (the common case) skip the 178 ms scan. The fingerprint
  queries themselves are scans (`MAX(updated_at)` is unindexed) — cheaper than the join
  (covering, no per-row string work) but not free **[UNVERIFIED saving until measured]**.
- Simpler alternative: accept ~0.2 s startup cost. For a local single-owner app started
  manually, this is likely immaterial.

**Risks/regressions.** A stale-cache hit that misses a real stale embed leaves derivative IDs
stranded until the next fingerprint change — the failure mode the 0009 rewrite exists to
prevent. **Test plan:** marker written only after a clean check; fingerprint mismatch forces
re-check; stale-embed fixture DB still repaired. **Effort/risk: Small / Low-Medium**
(code small; correctness argument is the work). Recommend only if startup latency becomes a
reported issue; otherwise defer.

## B.7 Item 7 — Reuse the loaded canonical map in the 0012 pass

**Current code.** Inside `repair0012`'s in-transaction invariant checks
(`packages/database/src/index.ts:1536-1539`):

```ts
for (const code of oldCodes) {
  const embeds = (sqlite.query("SELECT COUNT(*) AS n FROM canonical_instruments WHERE canonical_id LIKE ?").get(`%CODE:${code}%`) …)?.n ?? 0;
  if (embeds !== 0) invariantFailures.push(`old_code_embeds:${code}=${embeds}`);
}
```

`oldCodes` is the distinct stale-code set from the repair plans (`index.ts:1300`). Each
`LIKE '%CODE:…%'` is a full scan of `canonical_instruments` (leading `%`). The pass already
loads the full canonical map into memory earlier (`index.ts:948-953`,
`SELECT * FROM canonical_instruments` → `canonicals` Map) — but that snapshot is pre-repair,
while this check is post-repair in-transaction, so the map cannot be reused verbatim without
applying the planned mutations to it.

**Proposed change.** One scan instead of N: `SELECT canonical_id FROM canonical_instruments
WHERE canonical_id LIKE '%CODE:%'` once, then count per code in JS (or maintain the in-memory
map through the apply phase and count from it). No migration.

**Value assessment.** This runs **once per database** (only when stale rows exist and the
`migration_0012_fyers_index_repair` marker is absent; thereafter `repair0012` early-exits at
`index.ts:906-911`). On the live DB the marker exists, so the cost today is zero. The saving
matters only for a future pre-0012 restore. **Effort/risk: Small / Low**, but bundle it with
any future touch of `repair0012` rather than as a standalone task. Note the pending doc's
"one-time per-code `LIKE` scans; acceptable, but avoidable" is accurate.

## B.8 Item 6 — Measure the Upstox retirement-evidence build

**Current code.** `packages/market-core/src/sync/upstox-master.ts:865-929` (`finish()`):
builds `allUnderlyingIdByInstrumentKey` by running `computeIdentityKey` over **every** cash
candidate (`:871-889`), then iterates **every** raw derivative candidate
(`rawDerivativeCandidates`, retained for all FO rows at `:437-450`) doing expiry parsing,
strike normalization, and map/set inserts to produce `masterContractIdentityKeys`,
`masterRawContractIdentityKey`s, and `pinnedMasterRowsByNativeIdentifier` (`:890-929`).
The pending doc cites ~137k raw rows per refresh.

**Why it may be wasteful.** The evidence is consumed only when a mapping collision actually
needs expiry-retirement evaluation (`packages/market-core/src/sync/apply.ts:977-1039`,
`evaluateExpiryRetirementRule`; wired at `refresh.ts:606`). On a refresh with no collisions —
the common case — the entire build is discarded. It is linear in master size and small next to
the ~90 s apply the pending doc cites, but it is pure overhead in the no-collision case.

**Why skipping is not trivial.** The evidence must prove *absence* (the old contract is not in
the complete master), so it needs the full master scan — a partial build cannot substitute.
Options:

| Option | Shape | Trade-off |
|---|---|---|
| A. Measure first (recommended) | Add timing/count logging around `:865-929` in the refresh pipeline; collect real numbers over several refreshes. | Zero behavior change; decides whether B/C are worth it. |
| B. Skip when no current UPSTOX mappings exist | Pipeline checks DB state before `finish()` evidence build. | The importer is currently pure (no DB access); the gate must live in the refresh pipeline and be threaded through `ProviderReconciliationDescriptor` (`types.ts:206-229`). Saves the build only on fresh/empty DBs — rare in steady state. |
| C. Lazy build on first collision | Pass raw candidates (or a builder closure) to apply; build evidence only if `evaluateExpiryRetirementRule` is reached. | Largest saving (common case → zero), largest refactor: changes the reconciliation descriptor contract and the pure-importer boundary; must preserve the complete-master absence proof. |

**[UNVERIFIED cost]:** no Upstox master file exists in this repo/workspace to measure against,
and running a live refresh is out of scope for a read-only study. **Test plan (for A):**
log-only change, existing expiry-retirement suites (`tests/market/expiry-retirements.test.ts`,
sync-reconciliation tests) must pass unchanged. **Effort/risk: Needs measurement** (A: Small/Low;
C: Medium/Medium).

---

## Combined recommended execution order

1. **Quick DB wins (one task, one migration):** B.1 (#1 JOIN, incl. `listInstruments` same-pattern
   fix) + B.2 (#2b index with corrected tuple incl. `scope_json`) + B.3 (#4 seed tuple).
   All Small/Low, no semantic changes, existing suites cover them.
2. **MCP SDK 2.5.0 upgrade (Part A):** independent; do next so subsequent work sits on the
   current SDK. Gate: typecheck + full `tests/mcp/` + real-listener/STDIO suites on 2.5.0.
3. **#5 startup cache (B.6)** — only if startup latency is a reported concern; conservative
   fingerprint design + fixture tests. Otherwise defer indefinitely (207 ms).
4. **#7 (B.7)** — bundle with any future `repair0012` touch; not standalone.
5. **#6 measure (B.8 option A)** — instrumentation-only task; revisit B/C with real numbers.
6. **#3 retention plan (B.4)** — own reviewed plan: evidence-only retention (option A) first;
   write-time capping (option B) only after re-measuring `conflicts_json` sizes (the pending
   doc's multi-MB figure does not match the current live DB); never silent in-place rewrites.
7. **#2 FTS plan (B.5)** — own reviewed plan: first verify trigram tokenizer availability on a
   DB copy **[UNVERIFIED]**; if available, trigram FTS5 (option A) with dual-run tests;
   otherwise accept current `LIKE` performance (option D) until catalogue scale changes.

Items 1–3 (steps 1–2) are mutually independent and can be audited/published separately;
steps 6–7 each need their own plan + audit gate per repo protocol. No step requires the
live-refresh window except the B.2 index build on the live DB (instant at current scale)
and any future B.4 purge (operator-invoked, export-first).

---

## Sources and evidence index

**Web (accessed 2026-12-12):**

- `https://registry.npmjs.org/@modelcontextprotocol/server/2.5.0` — 2.5.0 metadata (deps, engines, exports).
- `https://registry.npmjs.org/@modelcontextprotocol/server/2.4.0` — 2.4.0 metadata (deps comparison).
- `https://registry.npmjs.org/@modelcontextprotocol/client/2.5.0` — client 2.5.0 metadata.
- `https://registry.npmjs.org/@modelcontextprotocol/core/2.5.0` — core 2.5.0 metadata.
- `https://registry.npmjs.org/@modelcontextprotocol/server` and `…/client` packuments — dist-tags (`latest: 2.5.0`), publish times (2.4.0: 2026-10-23; 2.5.0: 2026-12-08), full version lists (no 2.4.x patches).
- `https://github.com/modelcontextprotocol/typescript-sdk/releases` and `…/releases/tag/v2.5.0` — 2.5.0 release notes incl. per-package notes for server/client/core (PRs #2370, #2449, #2820, #2877, #3108, #3115, #3153, #3167, #3254, #3256, #3257, #3290) and the 2.4.0 notes for contrast.

**Local evidence (HEAD `4498620`):**

- Source inventory: `packages/mcp-core/src/{factory,tools,resources,prompts,activity,schemas}.ts`,
  `apps/api/src/{index,app,mcp-routes,mcp-notification-bridge,mcp-sse-bound}.ts`,
  `apps/mcp-server/src/index.ts`, manifests (`package.json`, `apps/api/package.json`,
  `apps/mcp-server/package.json`, `packages/mcp-core/package.json`), `tests/mcp/*` (30 files).
- Installed SDK 2.4.0 dist exports (`node_modules/@modelcontextprotocol/server/dist/index.d.mts`).
- Optimization code: `packages/database/src/repositories/catalog.ts:721-741,894-953`,
  `packages/database/src/taxonomy-seed.ts:473-480`, `packages/database/src/index.ts:803-819,1536-1539,3799,3866`,
  `packages/database/src/schema.ts:259-296,300-329,334-377`,
  `packages/market-core/src/sync/upstox-master.ts:437-450,865-929`,
  `packages/market-core/src/sync/apply.ts:252,276,838-845,940,977-1039,1111,1152`.
- Preservation decision: `packages/database/src/schema.ts:273-278`,
  `docs/OPERATIONS_BACKUP_AND_RECOVERY.md:49-51`, `tests/market/owner-remediation.test.ts:310-350`.
- Read-only DB measurements (live `data/markethub.sqlite`, 2026-12-12): row counts, sync-run
  status distribution, `conflicts_json` sizes (total 194,976 B, max 177,512 B), evidence counts
  (818 rows / 4 runs), `EXPLAIN QUERY PLAN` for search / latest-eligible / alias / stale-embed /
  derivative-PK queries, timings (search 44–234 ms; stale-embed ≈207 ms; alias 200× 3.0 ms vs
  0.33 ms; 101 PK lookups ≈3 ms vs JOIN <1 ms), `ENABLE_FTS5` present, SQLite 3.54.1.
- Baseline spot test: `bun test tests/mcp/transport.test.ts tests/mcp/resources.test.ts tests/mcp/tools.test.ts`
  → 21 pass / 0 fail on SDK 2.4.0.

**Blockers / unverified items (explicit):**

- No 2.5.0 dist-level diff was performed (release-notes + registry-metadata level only);
  `McpHttpHandler` shape, `CLIENT_INFO_META_KEY`, template matching, and Bun stream behavior
  under 2.5.0 are **[UNVERIFIED]** until the §A.4 gates run.
- FTS5 **trigram** tokenizer availability in the Bun SQLite build is **[UNVERIFIED]**
  (basic FTS5 verified; trigram not tested).
- Upstox retirement-evidence build cost is **[UNVERIFIED]** (no local master file; live refresh
  out of scope).
- The pending doc's multi-MB `conflicts_json` run (23,965 warnings) does not exist in the
  current live DB — cause **[UNVERIFIED]**; re-measure before sizing retention caps.
- Item 5 fingerprint saving is **[UNVERIFIED]** until implemented and measured.

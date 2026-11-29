# Design: Single-port 7070 for the whole application

**Status:** Draft for human review — not yet approved, not committed.
**Date:** 2026-11-29
**Branch:** `develop` (HEAD `0ad2364`)
**Chosen approach:** Option 2 — build-then-serve on 7070 (no Vite dev server, no HMR).

---

## 1. Intent and success criteria

Make `7070` the single application port for **both development and production**, and make it
the repository-wide documented default. One Bun + Hono listener serves the built React
frontend, all REST/SSE routes, and the MCP HTTP endpoint from the same origin.

Success looks like:

1. `http://localhost:7070` opens the WebUI in development and production.
2. API endpoints work on that same origin; the separate Vite API proxy is gone.
3. `MARKETHUB_PORT` is the canonical port setting, default `7070`, with an env override retained.
4. Obsolete settings are reconciled after checking every usage.
5. Existing API, MCP, SSE, startup and graceful-shutdown behavior is preserved.
6. Independent verification shows exactly one listening application port: `7070`.

Explicit constraints from the human partner: development must serve the built frontend
**without pretending the environment is production**; the build/rebuild workflow must be
documented; no HMR is expected; no test may be weakened or functionality removed to achieve
the port change; unrelated changes, the uncommitted futures fix and held-back revision 6 must
not be touched; no commit or push.

## 2. Current state (verified)

- Production is **already** single-port: `scripts/start.ts:14` runs one API process;
  `apps/api/src/index.ts:504` binds `Bun.serve({ hostname: config.host, port: config.port })`.
- Development runs **two** processes: `scripts/dev.ts:63-64` spawns the API and a Vite dev
  server. `apps/web/vite.config.ts:15-19` proxies `/health`, `/ready`, `/api` to
  `MARKETHUB_API_URL` (default `http://localhost:3001`, `:5`).
- Static serving exists but is gated on production: `apps/api/src/app.ts:312-329` computes
  `serveWeb = deps.config.env === "production" && existsSync(indexPath)`; `index.ts:491-499`
  does not pass `webDistDir`, so the default `apps/web/dist` is used.
- The WebUI already calls relative `/api/...` paths (`apps/web/src/lib/*.ts`), so same-origin
  serving needs **no frontend fetch changes**.
- Defaults: `packages/config/src/index.ts:139-148` — port `3001`, webPort `5173`,
  `apiUrl = http://localhost:${port}`. `vite.config.ts:5-7` duplicates web host/port/API URL.
- `MARKETHUB_API_URL` is genuinely used by MCP STDIO (`apps/mcp-server/src/index.ts:5`) and by
  tests; it is **not** obsolete, only its default changes.
- `webPort` is used by CORS (`apps/api/src/app.ts:122-129`) and asserted in tests
  (`tests/config.test.ts:15,27`, `tests/api.test.ts:102,113,122`,
  `tests/api/catalog-write-coordinator.test.ts:461`). `webHost` is used only by Vite and config.

## 3. Architecture

One process, one listener:

```
bun run dev  ──> build web (vite build) ──> Bun/Hono on 7070
                                              ├── /            -> built index.html
                                              ├── /assets/*    -> built static files
                                              ├── /api/*       -> REST/SSE routes
                                              ├── /mcp         -> MCP HTTP (registered before SPA)
                                              └── /health,/ready
bun run start ─> Bun/Hono on 7070 (same app, production env)
```

No Vite dev server, no proxy, no second port. `bun run dev:mcp` remains a separate STDIO
process that talks to the API over `MARKETHUB_API_URL` (it is not an HTTP listener).

### 3.1 Static-serving gate (explicit, not production-only)

Change `apps/api/src/app.ts:314` from
`deps.config.env === "production" && existsSync(indexPath)` to `existsSync(indexPath)`.
Development therefore serves the built frontend because the build artifacts exist, not by
relabelling `env`. Keep the existing SPA fallback exclusions for `/api`, `/health`, `/ready`,
`/mcp` (`:319-326`) and the JSON root response when `dist` is absent (`:328`).

Risk to check during implementation: tests that call `createApp` with `env: "test"` and no
`webDistDir` will now serve web assets if `apps/web/dist/index.html` exists. Verify no test
depends on the old JSON root response; if one does, adapt it explicitly (pass a temp empty
`webDistDir` or assert the new behavior) rather than weakening it.

### 3.2 Dev workflow

- Add `"build:web": "bun --cwd apps/web build"` to root `package.json`.
- Keep `"dev": "bun scripts/dev.ts"` in `package.json`; implement the new flow inside
  `scripts/dev.ts`: register signal handlers **before** the build (a SIGINT during the build
  would otherwise be unhandled), run `bun run build:web` to completion (fail fast on error),
  then spawn only the API (`bun --watch apps/api/src/index.ts`) with
  `MARKETHUB_ENV` set to `process.env.MARKETHUB_ENV ?? "development"` (explicit override wins).
  Remove only the `web` spawn call at `:64`; keep `prefix()` (shared by API stdout/stderr at
  `:35-36`) and the existing shutdown sequence shape (`:46-60`), adapted for the single API
  process.
- Keep `dev:api` and `dev:web` as explicit escape hatches for troubleshooting, but document
  that `dev:web` is no longer part of the normal workflow and has no proxy.
- Document: frontend edits require `bun run build:web` (or a `bun run dev` restart); there is
  no HMR. API edits still hot-reload via `--watch`.

## 4. Configuration reconciliation

| Setting | Decision | Evidence / reason |
|---|---|---|
| `MARKETHUB_PORT` | Canonical, default **7070**; `PORT` alias retained | `config/index.ts:139` |
| `MARKETHUB_WEB_PORT` | **Remove** from schema, `AppConfig`, `PublicConfig`, redaction, `.env.example`, Vite config | No dev server remains; only CORS fixtures use it |
| `MARKETHUB_WEB_HOST` | **Remove** from the same places | No dev server remains; API host is `MARKETHUB_HOST` |
| `MARKETHUB_API_URL` | **Keep**, default `http://localhost:7070` | Used by MCP STDIO (`apps/mcp-server/src/index.ts:5`) and tests; no longer used by WebUI |

**FYERS `apiPort` fallbacks (explicit decision):** `packages/broker-fyers/src/index.ts:119,142,155,156`
use `this.options.config.apiPort ?? 3001` as defensive fallbacks. **RECOMMENDED: leave them
unchanged.** Production always supplies `apiPort` via `providerConfigFromAppConfig`
(`packages/config/src/index.ts:236` sets `apiPort: config.port`), so these fallbacks are
test-only/defensive. Changing them to `?? 7070` would also require updating
`tests/providers/fyers.test.ts:30,62`, `tests/providers/registry.test.ts:25`, and
`tests/providers/reliability.test.ts:26,120`. Those files are **not** added to §9 unless that
change is explicitly chosen; if chosen, document it as a deliberate follow-up edit, not a silent
default bump.

Concrete edits:

- `packages/config/src/index.ts`: remove `webHost`/`webPort` from `configSchema` (`:41-42`),
  `PublicConfig` (`:61-62`), the candidate object (`:169`), and `toPublicConfig`
  (`:212-213`); `redactConfigForLog` (`:221-224`) merely spreads `toPublicConfig(config)` and
  needs no separate edit. `AppConfig` is inferred from the schema, so it needs no separate edit.
  Change port default at `:139` to `7070`; keep `defaultApiUrl` at `:147` (it already derives
  from `port`, so it becomes 7070 automatically).
- `apps/api/src/app.ts:122-129`: `isAllowedCorsOrigin` signature becomes
  `Pick<AppConfig, "lan" | "port">`; drop the two `webPort` entries. Loopback and private-LAN
  rules (`:131-139`) are unchanged. Same-origin requests need no CORS, but LAN clients still do.
- `apps/web/vite.config.ts`: reduce to build-only config (the two plugins). Remove `apiTarget`,
  `webHost`, `webPort`, `server.proxy`, `server.host/port` and `preview`.
- `apps/mcp-server/src/index.ts:5`: default `http://localhost:7070`.
- `.env.example`: rewrite as an override template (no `.env` required). The current file
  (`:1-26`) contains none of the live-policy overrides or FYERS app ID / redirect URI entries;
  adding them is an **expansion**, not a trim — mark them as additions below. **`MARKETHUB_ENV`
  fate:** keep it as an optional override (present but commented out / clearly optional) because
  `loadConfig()` already defaults it (`config/index.ts:133`); do not present it as required.

  **Exact final file contents (target):**

  ```dotenv
  # MarketHubTS runtime configuration
  # Copy to .env for local overrides (do not commit .env).
  # No .env is required: loadConfig() supplies defaults for every setting.
  # MARKETHUB_PORT defaults to 7070; MARKETHUB_API_URL derives from it.
  # Credentials stay in the encrypted store, never in .env.

  # Optional environment override: development | production | test
  # MARKETHUB_ENV=development

  # LAN mode (local network access; no app-level login - review exposure before enabling)
  # MARKETHUB_LAN=false
  # MARKETHUB_HOST=127.0.0.1

  # Optional overrides (defaults shown)
  # MARKETHUB_DB_PATH=./data/markethub.sqlite
  # MARKETHUB_LOG_LEVEL=info

  # Optional port override (default 7070; PORT alias also supported)
  # MARKETHUB_PORT=7070

  # MCP STDIO / external clients only (defaults to http://localhost:7070, derived from MARKETHUB_PORT)
  # MARKETHUB_API_URL=http://localhost:7070

  # FYERS provider config (ADDITION - not in current .env.example; optional)
  # MARKETHUB_FYERS_APP_ID=
  # MARKETHUB_FYERS_REDIRECT_URI=

  # Live-policy overrides (ADDITION - not in current .env.example; optional, operator-relevant only)
  # MARKETHUB_LIVE_MAX_INSTRUMENTS=200
  # MARKETHUB_LIVE_OPEN_MAX_AGE_MS=15000
  # MARKETHUB_LIVE_UNKNOWN_MAX_AGE_MS=5000
  # MARKETHUB_LIVE_MAX_RETAINED_AGE_MS=60000
  # MARKETHUB_LIVE_REFRESH_INTERVAL_MS=15000
  # MARKETHUB_LIVE_RECONNECT_MAX_ATTEMPTS=5
  # MARKETHUB_LIVE_RECONNECT_BASE_DELAY_MS=1000
  ```

  Do not present `MARKETHUB_PORT`, `MARKETHUB_WEB_PORT` or `MARKETHUB_WEB_HOST` as required
  entries; `MARKETHUB_WEB_PORT` and `MARKETHUB_WEB_HOST` are removed from config/schema. The
  port override remains available via `MARKETHUB_PORT`/`PORT` but is documented as optional.
  Rationale: `loadConfig()` supplies a default for every setting (`config/index.ts:129-148`);
  Bun loads `.env` into `process.env` automatically, so the file is an override template, not
  a startup requirement.
- `apps/web/src/components/ProviderStatus.tsx:180`: update the FYERS redirect-URI placeholder
  from `127.0.0.1:3001` to `127.0.0.1:7070` (display-only consistency).

## 5. Tests

Adapt, never weaken:

- `tests/config.test.ts:11` → `7070`; remove `webPort`/`webHost` assertions (`:15,27`) and
  replace with assertions that the removed keys are ignored or that `apiUrl` defaults to
  `http://localhost:7070`. Keep the `PORT`/`MARKETHUB_PORT` precedence test (`:18-21`) and the
  API-URL redaction test (`:60-68`).
- `tests/api.test.ts:102,113,122` → CORS fixtures use `port: 7070` only; keep every allowed
  and rejected origin assertion intact.
- `tests/api/catalog-write-coordinator.test.ts:461` → drop `webPort` from the config fixture.
- `tests/production.test.ts` → keep as-is; it already proves built-asset serving with an
  explicit `webDistDir`.
- Add a focused test (e.g. `tests/single-port.test.ts`) using a temp fixture like
  `tests/production.test.ts:11-23` (not a real built `dist`, which fails on a fresh clone).
  Cases: `createApp` with `env: "development"` and the temp `dist` serves `/` HTML and
  `/assets/*` while `/health` and `/api/status` still work on the same app; `env: "test"` with
  the same temp `dist` also serves the frontend (the gate is `existsSync(indexPath)`, not env);
  `/mcp` is not intercepted by the SPA fallback (it remains the MCP route / handler response,
  not `index.html`); and when `dist` is absent, the JSON root fallback still applies. This
  proves development serves the frontend without setting `env: "production"` and covers the
  env-gate regression risk.
- Add a config assertion that `loadConfig({ env: {} }).port === 7070` and
  `apiUrl === "http://localhost:7070"`.
- **`tests/providers/corrections.test.ts` (BLOCKER):** this file derives
  `providerConfig.apiPort` from `loadConfig` with no explicit port (`:28-29`);
  `packages/config/src/index.ts:236` sets `apiPort: config.port`; and
  `packages/broker-fyers/src/index.ts:64` requires `port === apiPort`. After the default
  changes to `7070`, the hardcoded `http://127.0.0.1:3001/...` URIs at
  `:48,65,108,148,226,286,308` will throw. **Preferred fix:** pin `MARKETHUB_PORT: "3001"` in
  the six `loadConfig` calls (`:28,54,76,234,294,316`) so the tests stay independent of the
  default. Do not leave this to discovery during implementation.
- **CORS/MCP test literals (intentional):** `tests/api.test.ts:103-126` keep `5173` origin
  literals but still pass because the removed `webPort` CORS entries were redundant with the
  loopback/LAN rules; the same applies to `tests/mcp/http-integration.test.ts:652,657`,
  `tests/mcp/http-smoke.test.ts:97,103`, and `tests/mcp/transport.test.ts:89`. **Decision:**
  update these literals to `7070` for consistency with the single-port model, while preserving
  the same allowed/rejected origin assertions and coverage. Do not "fix" them by weakening or
  removing assertions.

## 6. Documentation to update

Normative/current docs: `AGENTS.md:88-94`, `README.md:44-59`, `docs/M6_PLAN.md:31,173,231,554`,
`docs/M6_C_PLAN.md:232`, `docs/G0_CHILD_PROCESS_ARCHITECTURE_PLAN.md:58-59`,
`docs/PROJECT_STATUS.md:49` (and any other port/topology references in that file), and
`docs/CATALOG_REFRESH_RELIABILITY_REMEDIATION_PLAN.md:395`. State one port `7070`, no Vite dev
server, build-before-dev, and the `MARKETHUB_PORT` override.

**M6_PLAN.md boundary (explicit):** scope the `docs/M6_PLAN.md` edit to lines `31,173,231,554`
only. The uncommitted publication-state hunk at `~599-603` (currently a local working-tree
modification) must be preserved verbatim; do not rewrite, restage, or discard it.

Historical incident record `docs/CATALOG_REFRESH_STARTUP_DEFECT.md` describes a past symptom on
the old 3001/5173 topology. **Do not rewrite its evidence**; add a short note that the ports
named there were the pre-7070 defaults.

## 7. Verification plan (run once, properly)

1. `bun test tests/config.test.ts tests/api.test.ts tests/production.test.ts tests/single-port.test.ts tests/providers/corrections.test.ts`
2. `bun test` — full suite, expect 0 fail. **Baseline:** re-measure at implementation time; do
   not assert a stale number (no documented source for "1573 pass / 0 fail"; docs cite 1253).
3. `bun run typecheck` — all workspaces exit 0.
4. `bun run build` — all packages/apps exit 0.
5. `bun run build:web` — standalone web build exits 0 (escape hatch still works).
6. `git diff --check` — exit 0.
7. Post-edit stale-reference sweep: `git grep -n -E '3001|5173|webPort|webHost'` and confirm
   every remaining hit is intentional (historical incident evidence, unrelated user work, or an
   explicitly documented literal/test decision). The three intentional 3001 hits are explicit-port fixtures: `tests/api/catalog-write-coordinator.test.ts:461` (`as any` fixture), `tests/config.test.ts:60` (redaction test URL), and `tests/providers/security.test.ts:38,39` (local-owner check uses requestIP, harmless).
8. Runtime single-port check: start `bun run dev`, confirm one listener on `7070` (e.g.
   `netstat -ano | findstr :7070`), `curl http://localhost:7070/` returns the WebUI HTML,
   `curl http://localhost:7070/health` and `/api/status` return JSON, MCP HTTP `/mcp` is
   reachable on `7070` (protocol response, not SPA HTML), and no Vite process or second
   application port is listening. Stop the process cleanly and confirm shutdown.
9. Production path: `bun run start` serves the same single-port behavior on `7070` (root HTML,
   `/health`, `/api/status`, `/mcp` not intercepted by SPA fallback).
10. MCP STDIO: `bun run dev:mcp` still works after the default change (it uses
    `MARKETHUB_API_URL`, default now `http://localhost:7070`).
11. LAN mode: with `MARKETHUB_LAN=true`, confirm CORS/Host validation behavior is preserved for
    allowed loopback/private-LAN origins and rejected public/invalid origins; do not weaken the
    existing origin checks.
12. Confirm `git status` still shows the pre-existing uncommitted work and that no commit/push
    occurred.

## 8. Non-goals / boundaries

- No HMR, no Vite dev server in the normal workflow, no new dependency.
- No change to API, MCP, SSE, startup or graceful-shutdown semantics beyond the serving gate.
- No provider activation, no live calls, no production driver changes.
- No weakening of tests or removal of functionality to make the port change fit.
- No touching the uncommitted futures fix, held-back revision 6, or unrelated user work.
- No commit or push.

## 9. Files expected to change

`package.json`, `scripts/dev.ts`, `packages/config/src/index.ts`, `apps/api/src/app.ts`,
`apps/web/vite.config.ts`, `apps/mcp-server/src/index.ts`, `.env.example`,
`apps/web/src/components/ProviderStatus.tsx`, `tests/config.test.ts`, `tests/api.test.ts`,
`tests/api/catalog-write-coordinator.test.ts`, `tests/providers/corrections.test.ts`,
`tests/mcp/http-integration.test.ts`, `tests/mcp/http-smoke.test.ts`,
`tests/mcp/transport.test.ts`, new `tests/single-port.test.ts`, plus the docs listed in §6 and
this spec file. No lockfile, schema/migration, or shared contract change.

**Conditional (only if the §4 FYERS `?? 7070` fallback change is explicitly chosen):**
`packages/broker-fyers/src/index.ts`, `tests/providers/fyers.test.ts`,
`tests/providers/registry.test.ts`, `tests/providers/reliability.test.ts`. The recommended
decision is to leave those fallbacks unchanged.

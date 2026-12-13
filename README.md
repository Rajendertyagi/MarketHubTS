# MarketHubTS

**AI-first, local-first Indian stock-market data platform** focused on comprehensive NSE and BSE F&O market information.

> **Status:** Application foundation (M1), canonical catalog (M2), provider auth framework (M3), M4 Stages A/B/C/D/E/F, **M5 offline historical/snapshot persistence (Phases 1–4A)**, M6-A/B1/B2/B3/C, and the M4 Stage G + M5 Phase 4B data-completion 12 work packages are implemented on `develop` (G1/G2/G3 driver bridges + explicit-mode factory; WP5A–D historical/option-chain providers; WP5F on-demand quote/depth; WP5I futures import; WP5G futures chain; WP5H SENSEX coverage; WP5E integration; audit/hardening closed). MCP exposes **10 tools** with 20 descriptors and STDIO/HTTP parity. Dev/prod use a **single-port 7070** topology (API serves built WebUI + REST/SSE + MCP; no Vite dev server in the normal workflow); API and MCP STDIO share `loadConfig()` from `@markethub/config`. **Backend-Driven Metadata and Capability Discovery Phases 1–6 are implemented and published** (Phase 4 complete; Phase 7 separately gated). M6 is ACCEPTED / CLOSED (2026-11-25): M6-B4, M6-D and M6-E are all accepted and the combined §8.3 gate passed (see [`docs/M6_D_E_PLAN.md`](docs/M6_D_E_PLAN.md) §8.3 / acceptance records). **Providers are live standing for the tested scope**: Upstox streaming + on-demand REST live (Stage G owner-approved 2026-12-12); FYERS streaming verified live and REST on-demand live for tested cases (daily re-login required); Stage G and M5 Phase 4B verification complete for the tested scope, while M7 and Phase 3 remain locked and scheduled sync/capture, bulk backfill and unverified entitlement cases remain gated. **Not** a functioning live market-data platform. See [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md).

## What MarketHubTS is (confirmed)

- **Only intended future MarketHub application:** a clean, independent TypeScript solution. The original Python MarketHub is a reference for domain knowledge and useful requirements only (no migration/copy/reproduction of its code, architecture, or accumulated complexity).
- Collects, normalizes, organizes, maintains, and exposes market data for humans and AI agents/applications.
- One **canonical data and application-services foundation** serves all consumers (MCP, REST/SSE, WebUI) — no duplicate market-data interpretation or business logic.
- Planned coverage: NSE (major cash indices via a discoverable catalogue of official NSE index definitions, organized by official categories and individually configurable for streaming/historical sync — distinct from the six approved index F&O underlyings; NSE F&O stocks; cash for supported F&O stocks; futures/options for supported stock and currently eligible index-derivative underlyings [approved six]; current/expired contracts; relevant expiries/strikes) and BSE (SENSEX, SENSEX futures/options), plus market-wide information (India VIX, breadth, sectors, FII/DII, participant-wise derivatives OI, reports/bhavcopies, calendars/status) subject to source availability. See [docs/MARKET_DATA_AND_CATALOG.md](docs/MARKET_DATA_AND_CATALOG.md).
- Initial providers: **Upstox** and **FYERS** (independent, simultaneous when configured; one provider failing must not break the other; app continues with available local/non-broker data when disconnected).

## What it is not

Not an automated trading platform, not an AI trading recommendation/prediction/signal engine, not sentiment analysis, not chat, not broker account management (orders/positions/holdings/funds/margin/personal trade history), and not general CSV/Excel market-data export.

## Current implementation

- Bun workspace monorepo (`apps/*`, `packages/*`), strict TypeScript baseline.
- **Runtime/configuration:** centralized validated config (`packages/config`, Zod), `.env.example`, compatibility with `PORT`/`MARKETHUB_DB_PATH`, LAN/local modes, no secret exposure in public diagnostics.
- **Database:** `packages/database` (`bun:sqlite` + Drizzle) with reliable initialization, WAL/foreign_keys/NORMAL/busy_timeout, versioned migrations, and initial `app_meta` migration.
- **API (`apps/api`):** Hono + Bun with startup/shutdown lifecycle, `/health` (compatible), `/ready`, `/api/status`, structured errors/logging, deliberate CORS policy, and production static serving of the built WebUI.
- **WebUI (`apps/web`):** React + Vite application shell (TanStack Router/Query, Tailwind) showing real backend/runtime status with loading/error/recovery states (no fabricated market data), plus the Stage E live-data tab (streaming selections and canonical-field-only live views with a deterministic SSE client).
- **MCP (`apps/api` HTTP `/mcp`, `apps/mcp-server` STDIO, `packages/mcp-core`):** Streamable HTTP at `/mcp` + retained STDIO share one factory; 10 tools, 20 descriptors, STDIO/HTTP parity. API and MCP STDIO share `loadConfig()` from `@markethub/config`.
- **Workflows:** Windows-compatible `bun run dev`, `bun run build`, `bun run start` (single local instance serving API + built WebUI in production).
- **Market domain (`packages/contracts`, `packages/market-core`):** canonical instrument identity/catalog with transactional sync; canonical live contracts, observation normalization, session-aware freshness, deterministic source selection, and bounded in-memory live state with change notifications.
- **Providers (`packages/broker-upstox`, `packages/broker-fyers`):** portable encrypted credential store, independent Upstox/FYERS auth adapters, an Upstox V3 SDK streaming adapter, and a FYERS Data Socket streaming adapter (M4 Stage C, official `fyers-api-v3@2.4.1`) — both market-data streaming only. Production drivers are live standing for the tested scope (Stage G; FYERS daily re-login cadence applies).
- **Live backend (`packages/realtime`, `apps/api`):** bounded realtime hub, subscription persistence with durable generation, supervisor, and REST/SSE market endpoints (`/api/market/snapshot`, `/api/market/stream`, `/api/market/subscriptions`). Production uses live drivers via the explicit-mode factory (Stage G standing activation): real SDK construction and provider connections occur when credentials are configured.
- **Historical & snapshots (M5, `packages/contracts`, `packages/database`, `packages/market-core`, `packages/broker-upstox`, `packages/broker-fyers`, `apps/api`, `apps/web`):** five-table persistence with additive migration `0005`, derived coverage and interval-aware unconfirmed gaps, first-write-wins conflicts, fail-closed retention; canonical historical/snapshot services; Upstox/FYERS REST adapters (offline/mock-tested; live on-demand for the tested scope since Phase 4B); local API (`/api/historical/*`, `/api/snapshots/*`, `/api/retention*`) and WebUI panels. India-local (Asia/Kolkata) calendar helpers with strict date validation. **On-demand provider retrieval is live for the tested scope** (Phase 4B allowlist); requests honestly report unavailable/entitlement states where unverified.
- **Tests:** `bun test` — **2031 pass, 0 fail** (CI run 49111639692 at `1ba9fb6`; local full suite 2030 at Phase 3 + Phase 4 test); `bun run typecheck` clean. No live provider connection in tests (mocked fetch/fake drivers). See [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) §14. Earlier snapshots (551/1115/1253/1578 tests) are historical.
- Placeholder package remains: `analytics`. The FYERS streaming adapter (Stage C) is implemented and final-reviewed at `e8ce409`; live verification (Stage G) is complete for the tested scope and standing live; WebUI live views (Stage E) and reconnect/recovery hardening (Stage F) are implemented.

## Prerequisites

- [Bun](https://bun.sh/) 1.4.5+

## Quick start (Windows)

```powershell
bun install

# Development (single port 7070, Windows-compatible)
# Builds the WebUI, then serves API + built WebUI on one listener (no Vite dev server, no HMR).
# Frontend edits require `bun run build:web` or restarting `bun run dev`; API edits hot-reload via --watch.
bun run dev
# App: http://127.0.0.1:7070 (default; override with MARKETHUB_PORT)

# Individual processes (optional / troubleshooting)
bun run dev:api
bun run dev:web   # Vite dev server escape hatch (not part of normal workflow; no API proxy)
bun run dev:mcp   # MCP stdio server (MARKETHUB_API_URL=http://localhost:7070)

# Production (single local instance serving built WebUI + API)
bun run build
bun run start
```

**LAN mode (documented):** set `MARKETHUB_LAN=true` (and/or explicit `MARKETHUB_HOST`/`MARKETHUB_WEB_HOST`) in `.env` to bind for local-network access. LAN access is required by product design but has no app-level login; review exposure boundaries and Windows Firewall implications before enabling on shared networks. Do not expose publicly.

## Checks and database helpers

```bash
bun run typecheck
bun test
bun run build
bun run db:generate
bun run db:migrate
```

## Documentation

Start here: [`AGENTS.md`](AGENTS.md) and [`docs/PROJECT_OVERVIEW.md`](docs/PROJECT_OVERVIEW.md).

| Area | Document |
|---|---|
| Product scope & requirements | [`docs/PRODUCT_REQUIREMENTS.md`](docs/PRODUCT_REQUIREMENTS.md) |
| Engineering standards (canonical) | [`docs/ENGINEERING_STANDARDS.md`](docs/ENGINEERING_STANDARDS.md) |
| Architecture & decisions | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/ARCHITECTURE_DECISIONS.md`](docs/ARCHITECTURE_DECISIONS.md) |
| Metadata & capability discovery (authoritative) | [`docs/METADATA_AND_CAPABILITY_DISCOVERY.md`](docs/METADATA_AND_CAPABILITY_DISCOVERY.md) |
| First implementation slice plan | [`docs/METADATA_DISCOVERY_FIRST_SLICE_PLAN.md`](docs/METADATA_DISCOVERY_FIRST_SLICE_PLAN.md) |
| Detailed phase-wise implementation plan | [`docs/METADATA_DISCOVERY_IMPLEMENTATION_PLAN.md`](docs/METADATA_DISCOVERY_IMPLEMENTATION_PLAN.md) |
| Phase 1 implementation assignment | [`docs/METADATA_DISCOVERY_PHASE_1_PLAN.md`](docs/METADATA_DISCOVERY_PHASE_1_PLAN.md) |
| Phase 3 instrument picker plan | [`docs/METADATA_DISCOVERY_PHASE_3_PLAN.md`](docs/METADATA_DISCOVERY_PHASE_3_PLAN.md) |
| Catalog & market data | [`docs/MARKET_DATA_AND_CATALOG.md`](docs/MARKET_DATA_AND_CATALOG.md) |
| Providers (Upstox/FYERS) | [`docs/PROVIDER_INTEGRATION.md`](docs/PROVIDER_INTEGRATION.md) |
| MCP interface | [`docs/MCP_INTERFACE.md`](docs/MCP_INTERFACE.md) |
| WebUI & configuration | [`docs/WEBUI_AND_CONFIGURATION.md`](docs/WEBUI_AND_CONFIGURATION.md) |
| Data lifecycle & storage | [`docs/DATA_LIFECYCLE_AND_STORAGE.md`](docs/DATA_LIFECYCLE_AND_STORAGE.md) |
| Roadmap | [`docs/IMPLEMENTATION_ROADMAP.md`](docs/IMPLEMENTATION_ROADMAP.md) |
| M5 plan (offline implementation complete) | [`docs/STAGE_5_PLAN.md`](docs/STAGE_5_PLAN.md) |
| M6 plan (MCP, planned) | [`docs/M6_PLAN.md`](docs/M6_PLAN.md) |
| Testing & acceptance | [`docs/TESTING_AND_ACCEPTANCE.md`](docs/TESTING_AND_ACCEPTANCE.md) |
| Operations & backup/restore | [`docs/OPERATIONS_BACKUP_AND_RECOVERY.md`](docs/OPERATIONS_BACKUP_AND_RECOVERY.md) |
| Project status | [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) |
| Open questions & risks | [`docs/OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md`](docs/OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md) |
| References | [`docs/REFERENCES.md`](docs/REFERENCES.md) |
| Development protocol | [`docs/PROJECT_MANAGER_PROTOCOL.md`](docs/PROJECT_MANAGER_PROTOCOL.md) |

## Notes

- **Operating model:** single local owner/application instance on the user’s PC (Windows-first, local-first). **Single-user means one local application owner, not one connected client.** **LAN access is required** so other applications/devices/multiple MCP clients can connect to the same running application (WebUI and MCP HTTP implemented; physical second-device LAN verification is outside the revised M6 scope by user decision). Local browser-based WebUI is acceptable; a native desktop wrapper is optional. No cloud hosting, no public internet exposure, no app-level user login (broker credentials/tokens handled responsibly).
- **Phased priorities preserved:** News integration, X/Twitter integration, and market-wide information are required later-phase priorities (not unwanted features).
- Technical details pending official verification are explicitly marked in docs (provider APIs/limits/entitlements, MCP 2026-07-28 transport semantics, Vela compatibility, secure Windows credential storage, etc.).
- **Git workflow:** two permanent branches — `main` (stable) and `develop` (active development). Repository `Rajendertyagi/MarketHubTS` (`origin`). Branch/HEAD/working-tree state is task-specific; follow the project protocol for any future changes (no commit/push without explicit authorization).

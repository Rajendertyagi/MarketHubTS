# AGENTS.md — MarketHubTS

> **Scope:** Documentation and repository navigation for MarketHubTS. This file is the entry point for humans and coding agents working in this repository.
> **Last updated:** 2026-12-13 (catalog completeness WP4 taxonomy + F1a/F1b/F2 applied live; post-apply refresh executed PASS 2026-12-13; Stage G + Phase 4B complete for tested scope; deep-audit remediation applied with per-phase audits; latest full audit findings fixed through closure commit `1d05415` — CI green, 2035 pass)

## 1. Project identity (confirmed)

MarketHubTS is the **only intended future MarketHub application**: a clean, independent TypeScript solution and an **AI-first, local-first Indian stock-market data platform** focused on comprehensive NSE and BSE F&O market information. The original Python MarketHub is a **reference for domain knowledge and useful requirements only** — do not migrate, copy, or automatically reproduce its code, architecture, or accumulated complexity.

**Primary purpose:** collect, normalize, organize, maintain, and expose market data.

**Operating model:** single local owner/application instance running on the user’s PC. **LAN access is required** so other applications, devices, and multiple MCP clients can connect to the same running application. Local browser-based WebUI is acceptable; a native desktop wrapper is optional (do not prematurely force either). No cloud hosting or public internet exposure. No application-level login/authentication system. **Single-user means one local application owner, not one connected client.**

**Not the product:** automated trading/order placement, AI trading recommendations/predictions/signals, sentiment analysis, chat, broker account management (positions/holdings/funds/margin/personal trade history), or general CSV/Excel market-data export. (Watchlist import/export, if retained, is separate.)

**Required phased priorities (not unwanted):** News integration, X/Twitter integration, and market-wide information must be preserved in architecture/roadmap.

**Fundamental architecture requirement:** one canonical data and application-services foundation must serve all consumers (MCP, REST/SSE, WebUI). No independent market-data interpretation or duplicate business logic in MCP and WebUI. Upstox and FYERS must work independently (one provider failing must not break the other).

## 2. Repository status (verified)

- **State:** application foundation (M1), canonical catalog (M2), provider auth framework (M3), M4 Stages A/B/C/D/E/F, and **M5 offline historical/snapshot persistence (Phases 1–4A)** are implemented on `develop`. The M4 Stage G + M5 Phase 4B data-completion plan's 12 work packages are implemented **offline** (G1/G2/G3 driver bridges + locked factory; WP5A–D historical/option-chain providers; WP5F on-demand quote/depth; WP5I futures import; WP5G futures chain; WP5H SENSEX coverage; WP5E integration), with audit/hardening rounds closed; full suite **2056 pass / 0 fail** (CI run 49142844009; 2026-12-13 remediation + closure fixes; CI green on `develop`). **Stage G streaming verification and M5 Phase 4B provider-backed activation are COMPLETE for the tested scope (2026-12-13)** — Upstox standing live, FYERS verified with daily re-login cadence, historical/option-chain on-demand live via allowlist for tested cases; scheduled sync/capture, bulk backfill, and unverified entitlement cases remain gated; **M6-A (Streamable HTTP at `/mcp` + retained STDIO, shared factory), M6-B1 (catalog-search and event-feed read seams) and M6-B2 (nine tools over both transports, later extended) are implemented and published on `develop`; M6-B3 (resources/prompts/cache hints and snapshot pagination) is implemented and published on `develop` at `0d58bbb`; M6-C (durable activity history and WebUI inspection) is **accepted and closed** at final reviewed commit `32b034a` (acceptance record in [`docs/M6_C_PLAN.md`](docs/M6_C_PLAN.md) §0). MCP now exposes **10 tools** with 20 descriptors and STDIO/HTTP parity. **M6 is ACCEPTED / CLOSED (2026-11-25): M6-B4, M6-D and M6-E are all accepted and the combined §8.3 gate passed** (acceptance records in [`docs/M6_PLAN.md`](docs/M6_PLAN.md), [`docs/M6_D_E_PLAN.md`](docs/M6_D_E_PLAN.md) §8.3, [`docs/M6_B_PLAN.md`](docs/M6_B_PLAN.md) §12). Physical LAN reachability is outside the revised M6 scope by user decision. **Backend-Driven Metadata and Capability Discovery Phases 1–6 are implemented and published on `develop`** (Phase 4 complete; Phase 7 separately gated). Dev/prod use a **single-port 7070** topology (API serves built WebUI + REST/SSE + MCP; no Vite dev server in the normal workflow); API and MCP STDIO share `loadConfig()` from `@markethub/config`. Production composition: Upstox streaming + M5 on-demand/futures-chain reads are **live standing** (Stage G verified 2026-12-12, owner-approved activation `8d4e968`; Upstox analytics token validated to 2027-10-12); FYERS streaming is live-composed but its saved access token is stale (daily expiry — re-login gated on user browser action); REST historical/option-chain on-demand registration is live via allowlist for the tested scope (M5 Phase 4B complete 2026-12-13; scheduled sync/capture and bulk backfill remain unimplemented). **Workstreams A and B (mapping history/temporal semantics; child-process lifecycle) are implemented, independently audited and published on `develop` through `7f24572`; migration `0008` is deployed to the local database (2026-12-08).** **Catalog completeness WP4 taxonomy, Upstox tick normalization, FYERS `0012` repair, journal hardening and `0013` provenance are implemented/audited/published; post-refresh findings F1b (seed v2), F1a (identity variants + merge) and F2 (BSE cleanup + search visibility) are implemented, independently audited READY per step, published (`1dff461`, `dcf3ce6`, `05c597a`, fix `1e52bd8`) and applied to the local DB on 2026-12-12 (seed v2 imported; F1a/F2 marker-guarded passes applied via `db:migrate`); full suite **2056 pass / 0 fail** (CI run 49142844009) with **CI green** on `develop`. The post-apply live refresh was **executed 2026-12-13 IST — PASS** per [`docs/LIVE_REFRESH_PLAN_POST_F1F2_2026-12-12.md`](docs/LIVE_REFRESH_PLAN_POST_F1F2_2026-12-12.md) (both providers COMPLETED, reconciliation 0 issues; evidence in `docs/evidence/`). **Not** a functioning live market-data platform. See [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) §14 for the detailed, current status authority.
- **Git workflow:** two permanent branches — `main` (stable) and `develop` (active development). Repository `Rajendertyagi/MarketHubTS`, remote `origin` (`https://github.com/Rajendertyagi/MarketHubTS.git`). Branch/HEAD/working-tree state is task-specific; check `git status --short --branch` and report exact SHAs in task reports.
- **Workspace:** Bun workspaces (`apps/*`, `packages/*`), Bun 1.4.5, TypeScript 7.0.2.
- **Implemented:** centralized validated runtime config (`@markethub/config`, `.env.example`) shared by API and MCP STDIO via `loadConfig()`; SQLite + Drizzle with versioned migrations (`0000`–`0014`, including the M6-C `mcp_activity` migration, the Workstream A `0008_provider_mapping_history` migration, the catalog-completeness `0009_index_symbol_identity` migration, `0010` taxonomy schema, `0011` taxonomy-link INDEX guard, `0012` FYERS identity repair, `0013` taxonomy-link provenance and `0014` latest-eligible-run composite index; all deployed to the local DB, latest applied 2026-12-12 with marker-guarded F1a/F2 startup repair passes); Hono API with `/health`, `/ready`, `/api/status`, structured errors/logging and deliberate CORS; React+Vite WebUI shell with live-data views; single-port 7070 dev/prod topology (API serves built WebUI + REST/SSE + MCP; `bun run dev` builds WebUI then runs API watch mode; no Vite dev server/proxy in normal workflow); MCP Streamable HTTP `/mcp` + retained STDIO sharing one factory, 10 tools, 20 descriptors, STDIO/HTTP parity. Canonical catalog/identity/transactional sync (`@markethub/contracts`, `@markethub/market-core`); portable encrypted credential store and independent Upstox/FYERS auth adapters; Upstox V3 SDK streaming adapter and FYERS Data Socket streaming adapter (M4 Stage C, official `fyers-api-v3@2.4.1`) — market-data streaming only. M4 Stages D/E/F: canonical live service notifications, bounded realtime hub, subscription persistence with durable generation, supervisor, REST/SSE market endpoints, WebUI live-data experience, reconnect/recovery hardening, and the Stage G standing live driver activation. M5 offline implementation (Phases 1–4A) plus offline data-completion work packages: five-table historical/snapshot persistence with validated `app_meta` retention, canonical historical/snapshot services with derived coverage and first-write-wins conflicts, Upstox/FYERS REST adapters (offline/mock-tested; live on-demand for the tested scope since Phase 4B), on-demand quote/depth, futures import/chain, SENSEX coverage, and local API/WebUI panels — production composition registers historical/option-chain on-demand via allowlist for the tested scope (scheduled sync/capture and bulk backfill remain unimplemented).
- **Not implemented / gated:** **M5 Phase 4B provider-backed activation is COMPLETE for the tested scope (2026-12-13)** — historical on-demand (both providers; Upstox expired entitlement-denied without Plus; FYERS expired intraday unverified and gated OFF by default pending reset-boundary verification) and option-chain on-demand (NIFTY both providers; SENSEX Upstox empty-chain recorded) are live via allowlist registration; scheduled sync/capture and bulk backfill remain unimplemented (no production scheduler established). FYERS streaming + REST require a fresh login every IST day (token expires 06:30 IST) — daily re-login is the standing operational prerequisite for FYERS paths. Owner decision (2026-12-13): free tier only (FYERS Standard, no Prime, no Upstox Plus) — expired-intraday stays gated OFF; never set Prime attestation or raise its budget above 10. Still gated: alerts/scanners/watchlists, charts, operational WebUI config, backup/restore, News/X/Twitter, etc. Placeholder package remains: `analytics`. **M6 is ACCEPTED / CLOSED (2026-11-25):** M6-A/B1/B2/B3 implemented and published on `develop`; M6-C accepted/closed at `32b034a`; M6-B4, M6-D and M6-E accepted and the combined §8.3 gate passed (see [`docs/M6_PLAN.md`](docs/M6_PLAN.md), [`docs/M6_C_PLAN.md`](docs/M6_C_PLAN.md), [`docs/M6_B3_PLAN.md`](docs/M6_B3_PLAN.md), [`docs/M6_D_E_PLAN.md`](docs/M6_D_E_PLAN.md) §8.3, [`docs/M6_B_PLAN.md`](docs/M6_B_PLAN.md) §12).

See [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) for details.

## 3. Documentation map (authoritative)

| Document | Purpose |
|---|---|
| [`README.md`](README.md) | Concise project intro, how to run/check the current scaffold, links to docs |
| [`docs/PROJECT_OVERVIEW.md`](docs/PROJECT_OVERVIEW.md) | Vision, identity, boundaries, consumers, high-level principles |
| [`docs/PRODUCT_REQUIREMENTS.md`](docs/PRODUCT_REQUIREMENTS.md) | Confirmed product requirements, scope, exclusions, later phases |
| [`docs/PROJECT_MANAGER_PROTOCOL.md`](docs/PROJECT_MANAGER_PROTOCOL.md) | Roles, mandatory development lifecycle, strict rules, task format |
| [`docs/ENGINEERING_STANDARDS.md`](docs/ENGINEERING_STANDARDS.md) | **Canonical** practical engineering standards (architecture/isolation, reliability, code quality, config/data, UI, testing, dependencies) |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | System/subsystem architecture, diagrams, invariants, boundaries |
| [`docs/ARCHITECTURE_DECISIONS.md`](docs/ARCHITECTURE_DECISIONS.md) | Established decisions, rationale, constraints, provisional items |
| [`docs/METADATA_AND_CAPABILITY_DISCOVERY.md`](docs/METADATA_AND_CAPABILITY_DISCOVERY.md) | **Authoritative:** backend/contract-owned options, capabilities and domain metadata; WebUI discovery instead of duplicated frontend lists (AD-025) |
| [`docs/METADATA_DISCOVERY_FIRST_SLICE_PLAN.md`](docs/METADATA_DISCOVERY_FIRST_SLICE_PLAN.md) | Bounded, source-verified implementation plan for the first WebUI options slice (operation selector, instrument picker, interval selector) |
| [`docs/METADATA_DISCOVERY_IMPLEMENTATION_PLAN.md`](docs/METADATA_DISCOVERY_IMPLEMENTATION_PLAN.md) | Detailed phase-wise implementation plan (Phases 0–7) with work packages, dependencies, tests and a self-audit |
| [`docs/METADATA_DISCOVERY_PHASE_1_PLAN.md`](docs/METADATA_DISCOVERY_PHASE_1_PLAN.md) | Bounded Phase 1 implementation assignment: shared-contract centralization + historical interval selector |
| [`docs/METADATA_DISCOVERY_PHASE_3_PLAN.md`](docs/METADATA_DISCOVERY_PHASE_3_PLAN.md) | Bounded Phase 3 WP 3b–3c plan: reusable instrument search selector adopted by three WebUI panels |
| [`docs/METADATA_DISCOVERY_PHASE_2_PLAN.md`](docs/METADATA_DISCOVERY_PHASE_2_PLAN.md) | Bounded Phase 2 WP 2a–2c plan: registration-derived MCP operation descriptors and Activity Operation selector |
| [`docs/METADATA_DISCOVERY_PHASE_5_PLAN.md`](docs/METADATA_DISCOVERY_PHASE_5_PLAN.md) | Bounded Phase 5 WP 5A/5B/5C.1/5C.2 plan: enumerable provider status, capability rendering and safe bounded refresh |
| [`docs/MAPPING_HISTORY_AND_CHILD_LIFECYCLE_V11_PLAN.md`](docs/MAPPING_HISTORY_AND_CHILD_LIFECYCLE_V11_PLAN.md) | Frozen v11 plan: mapping history/temporal semantics (Workstream A, implemented; migration 0008 deployed) and child-process lifecycle (Workstream B, implemented) |
| [`docs/CATALOG_COMPLETENESS_PLAN.md`](docs/CATALOG_COMPLETENESS_PLAN.md) | Proposed plan: full NSE cash-index catalogue import, bounded discovery API, honest category handling (authorizes nothing yet) |
| [`docs/MARKET_DATA_AND_CATALOG.md`](docs/MARKET_DATA_AND_CATALOG.md) | Supported universe, canonical catalog/identity, normalization, provenance |
| [`docs/PROVIDER_INTEGRATION.md`](docs/PROVIDER_INTEGRATION.md) | Upstox/FYERS adapter design, independence, source selection, verification needs |
| [`docs/MCP_INTERFACE.md`](docs/MCP_INTERFACE.md) | MCP capability design, transports, permissions, events, parity with services |
| [`docs/WEBUI_AND_CONFIGURATION.md`](docs/WEBUI_AND_CONFIGURATION.md) | WebUI modules, operational configuration ownership, customization, charts |
| [`docs/DATA_LIFECYCLE_AND_STORAGE.md`](docs/DATA_LIFECYCLE_AND_STORAGE.md) | Live/historical/snapshot lifecycles, retention, persistence, backup/restore |
| [`docs/IMPLEMENTATION_ROADMAP.md`](docs/IMPLEMENTATION_ROADMAP.md) | Dependency-based workstreams, milestones, acceptance criteria, risks |
| [`docs/TESTING_AND_ACCEPTANCE.md`](docs/TESTING_AND_ACCEPTANCE.md) | Validation strategy, provider-state matrix, scenarios, parity checks |
| [`docs/OPERATIONS_BACKUP_AND_RECOVERY.md`](docs/OPERATIONS_BACKUP_AND_RECOVERY.md) | Local/LAN operation, diagnostics, startup/shutdown, backup/restore/recovery |
| [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md) | Verified current repository/scaffold condition |
| [`docs/OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md`](docs/OPEN_QUESTIONS_AND_TECHNICAL_RISKS.md) | Confirmed vs established vs pending verification, risks, approvals needed |
| [`docs/REFERENCES.md`](docs/REFERENCES.md) | Official sources reviewed, access dates, verified facts, limitations |

## 4. Working rules for agents (summary)

- **Inspect before acting:** read relevant files, manifests, docs, and `git status` (if repo exists) before/after tasks.
- **Preserve existing work:** do not delete or overwrite unrelated user changes; update/extend docs instead of blind replacement.
- **No guessing:** mark unverified technical details explicitly; never invent APIs, provider capabilities, limits, or data.
- **Scope discipline:** a request to investigate/document is not permission to implement; implementation is not permission to commit/push.
- **No destructive actions:** no force-push, history rewrite, branch/file deletion, or production/user DB changes without explicit authorization.
- **Protected boundaries:** do not modify application source/tests/manifests/lockfiles/DB unless explicitly assigned; do not duplicate market-data/business logic across MCP/WebUI.
- **Evidence-based reporting:** distinguish implemented vs planned/proposed; report tests only if actually executed.
- **Engineering standards:** follow [`docs/ENGINEERING_STANDARDS.md`](docs/ENGINEERING_STANDARDS.md) (canonical) for architecture/isolation, reliability, code quality, configuration/data, UI, testing, and dependencies.

Full protocol: [`docs/PROJECT_MANAGER_PROTOCOL.md`](docs/PROJECT_MANAGER_PROTOCOL.md). Canonical engineering standards: [`docs/ENGINEERING_STANDARDS.md`](docs/ENGINEERING_STANDARDS.md).

## 5. Key invariants (must not be violated)

- One canonical data and application-services foundation serves MCP, REST/SSE, and WebUI.
- Provider-specific logic stays inside adapters; canonical identity/normalization is shared.
- Raw provider-supplied market fields (OI, IV, Greeks, prices, depth, volume) are never fabricated; unavailable means unavailable.
- Live ticks/depth are in-memory (not permanently stored per tick/change); historical candles and option-chain snapshots follow configured persistence rules.
- AI/MCP must not modify operational configuration (credentials, connections, streaming/sync/capture/retention/provider prefs, startup/network). WebUI owns operational config.
- Alerts requiring non-streamed instruments are saved as waiting (not auto-subscribed).
- No order placement/trading/account-management features.

## 6. Quick commands

```bash
bun install

# Development (Windows-compatible, single port 7070)
# Builds the WebUI, then serves API + built WebUI on one listener (no Vite dev server, no HMR).
# Frontend edits require `bun run build:web` or restarting `bun run dev`; API edits hot-reload via --watch.
bun run dev

# Individual processes (troubleshooting)
bun run dev:api   # API only (default http://127.0.0.1:7070; override with MARKETHUB_PORT)
bun run dev:web   # Vite dev server escape hatch (not part of normal workflow; no API proxy)
bun run dev:mcp   # MCP stdio server (MARKETHUB_API_URL=http://localhost:7070)

# Production
bun run build
bun run start     # serves built WebUI + API from one local instance (requires build)

# Checks and database helpers
bun run typecheck
bun test
bun run db:generate
bun run db:migrate
```

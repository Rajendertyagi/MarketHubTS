# Testing

> **Status:** Aligned summary. Authoritative details: [TESTING_AND_ACCEPTANCE.md](TESTING_AND_ACCEPTANCE.md), [PROJECT_STATUS.md](PROJECT_STATUS.md).
> **Last updated:** 2026-11-29

## Current checks (verified 2026-11-29, local — not CI)

> Historical figures below are preserved as recorded on their dates. For the authoritative current snapshot, see [PROJECT_STATUS.md](PROJECT_STATUS.md) §11.

- `bun test`: **PASS** — **1578 pass, 0 fail** (local verification; not GitHub CI evidence).
- `bun run typecheck`: **PASS** — all 12 workspace packages/apps.
- `bun run build`: **PASS** — package/app checks and web Vite production build.
- `git diff --check`: **PASS** (exit 0).
- Single-port runtime check (local): `bun run dev` builds WebUI then serves API + built WebUI + MCP on one listener (default 7070); no Vite dev server/proxy in the normal workflow.

### Historical snapshot (2026-11-17, preserved)

- `bun test`: **PASS** — 301 tests, 0 fail, 1162 expect() calls, 26 files (local verification; not GitHub CI evidence).
- Focused web tests: **PASS** — 45 tests, 0 fail, 159 expect() calls, 3 files (local verification; not CI evidence).
- Focused Stage D tests: **PASS** — 69 tests, 0 fail, 270 expect() calls, 6 files.

## Target validation strategy
- Layered: unit, integration, end-to-end, and non-functional (performance/soak/resilience).
- Provider-state matrix (both/Upstox-only/FYERS-only/neither) and multi-client isolation.
- Scenarios: disconnect/reconnect, limits/capacity, stale/unavailable data, provider-specific fields, missing historical periods, expired contracts, failed catalog sync safety, snapshot capture/recovery, alerts waiting for streaming, scanner limitation reporting, MCP on-demand without config mutation, full backup/restore on clean install, MCP/REST/SSE/WebUI parity, LAN access.
- Use sanitized fixtures/recorded captures (verified no secrets); do not place orders.
- No feature considered complete from a single passing test; report executed commands and evidence.

See [TESTING_AND_ACCEPTANCE.md](TESTING_AND_ACCEPTANCE.md) for full matrix, scenarios, and milestone acceptance criteria.

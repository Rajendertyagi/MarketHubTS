# Pending Requirement — Prebuilt, Auto-Populated Select Options Across the Whole App

> **Status:** PENDING REQUIREMENT. Recorded for future implementation. **Not implemented.** No source, test, manifest, lockfile or migration changes are made by this document.
> **Last updated:** 2026-11-21
> **Related:** [PRODUCT_REQUIREMENTS.md](PRODUCT_REQUIREMENTS.md), [WEBUI_AND_CONFIGURATION.md](WEBUI_AND_CONFIGURATION.md), [ENGINEERING_STANDARDS.md](ENGINEERING_STANDARDS.md), [ARCHITECTURE.md](ARCHITECTURE.md)

## 1. Requirement (app-wide, not limited to one field)

Every user-facing **selection / filter control in the WebUI** must be a **prebuilt option list** (dropdown/select or equivalent picker) rather than a free-text field the operator has to type into.

- Each control starts with an **"Any" / "All"** option meaning "no filter".
- The remaining options are the **valid values for that field**, populated automatically.
- When a new valid value is added anywhere in the system (e.g. a new MCP tool is registered), the corresponding option must appear **automatically, without a WebUI code change**.
- This applies to the **whole application**, not just the MCP Activity tool-name filter that prompted this requirement.

## 2. Why

- Removes repetitive manual typing for the local owner.
- Prevents invalid values (typos, stale names) from being entered.
- Keeps the UI in sync with the canonical source of truth as the app grows.
- Consistent interaction model across all panels.

## 3. Scope — controls covered (non-exhaustive, whole app)

| Area | Example controls | Canonical source for options |
|---|---|---|
| MCP / Activity | tool name, transport, status, time range presets | registered tool registry; `mcpActivityTransportSchema` / `mcpActivityStatusSchema` enum options; preset definitions |
| Live data / streaming | provider, instrument, stream mode | provider registry; canonical catalog; streaming contract |
| Historical data | canonical ID, interval, sync config, date presets | canonical catalog; `candleIntervalSchema`; sync-config repository |
| Option-chain snapshots | underlying, expiry, strike range, capture config | canonical catalog; snapshot config repository |
| Provider / credentials | provider ID, connection state | provider registry; provider status contract |
| Retention / settings | retention class, age presets | retention settings schema |
| Any future filter/picker | — | its owning canonical source |

## 4. Design constraints (must hold when implemented)

1. **No hardcoded duplicate lists in the WebUI.** Options come from the canonical source that owns the values — never a second constant in a component.
2. **One canonical foundation.** Derive from existing contracts/registries/repositories; expose through the existing API layer. Do not create a parallel source of truth.
3. **Auto-update.** Adding a value (e.g. a new tool in the registration registry) must flow to the option list without editing WebUI code.
4. **"Any"/"All" default** on every filter so the control is optional and shows all results when untouched.
5. **Fixed enums** (transport, status, interval, retention class) derive their options from the Zod schema `.options` at runtime rather than literal strings, so a contract change updates the UI.
6. **Dynamic sets** (tool names, providers, instruments, configs) come from a registry or a small read-only API endpoint (e.g. `GET /api/mcp/tools` for tool names), fetched on panel mount.
7. **Preserve existing behavior.** Filtering, pagination, detail lookup and navigation must keep working; this changes how options are supplied, not what the controls do.
8. **No new dependency, migration, auth/RBAC, or provider activation.** Reuse existing packages and patterns.

## 5. Acceptance criteria (for the future implementation)

- [ ] Every user-facing selection/filter control in the WebUI is a prebuilt option picker, not a free-text field.
- [ ] Each control has an "Any"/"All" default option.
- [ ] Options for fixed enums are derived from their canonical Zod schemas.
- [ ] Options for dynamic sets are fetched from their canonical registry/API; no hardcoded WebUI list.
- [ ] Adding a new tool (or provider/instrument/config) makes its option appear without a WebUI code change — verified by a test that adds a value to the canonical source and asserts the option list updates.
- [ ] Existing filtering, pagination, detail lookup and navigation tests remain green.
- [ ] `bun run typecheck`, `bun run build`, `bun test`, `git diff --check` pass; independent diff review before merge.

## 6. Status and next step

- **Not implemented.** This file only records the requirement.
- **Next step (separate authorization):** plan the cross-cutting change (contracts → mcp-core registry → API read-only endpoints → WebUI controls), then implement and test it as its own bounded task. Do not fold it into an unrelated milestone.

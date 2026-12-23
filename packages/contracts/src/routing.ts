import { z } from "zod";
import { providerIdSchema } from "./provider-identity";

/**
 * Historical provider routing modes (DATA_LAYER_UPGRADE_PLAN §5, P1).
 *
 * - AUTO: capability-aware automatic selection. The existing deterministic
 *   ProviderId order is the base; providers are filtered by eligibility
 *   (capability, mapping, auth, cooldown, quota) with a stable provider-ID
 *   tie-break and gap-driven failover.
 * - MANUAL: strict explicit provider selection. No silent fallback: only the
 *   requested provider is tried, across REST, MCP and jobs.
 * - PREFER: the pre-P1 prefer-then-fallback behaviour, kept as an explicitly
 *   named mode only (never the default).
 */
export const routingModeSchema = z.enum(["AUTO", "MANUAL", "PREFER"]);
export type RoutingMode = z.infer<typeof routingModeSchema>;

/** Effective mode for a request: explicit mode wins; a provider hint keeps legacy PREFER; otherwise AUTO. */
export function effectiveRoutingMode(request: { routingMode?: RoutingMode; provider?: string }): RoutingMode {
  if (request.routingMode) return request.routingMode;
  return request.provider ? "PREFER" : "AUTO";
}

/** WebUI-owned app_meta key for the persisted routing mode. */
export const HISTORICAL_ROUTING_SETTINGS_KEY = "historical_routing_mode";

export const historicalRoutingSettingsSchema = z
  .object({
    mode: routingModeSchema,
    /** Required for MANUAL; a hint for PREFER; ignored by AUTO. */
    provider: providerIdSchema.nullable()
  })
  .strict()
  .refine((s) => s.mode !== "MANUAL" || s.provider !== null, {
    message: "MANUAL routing requires an explicit provider"
  });
export type HistoricalRoutingSettings = z.infer<typeof historicalRoutingSettingsSchema>;

export const DEFAULT_HISTORICAL_ROUTING_SETTINGS: HistoricalRoutingSettings = { mode: "AUTO", provider: null };

/** Strictly parse persisted routing settings; malformed state falls back to safe defaults. */
export function parseHistoricalRoutingSettings(raw: string | null): HistoricalRoutingSettings {
  if (raw === null) return DEFAULT_HISTORICAL_ROUTING_SETTINGS;
  try {
    const parsed = historicalRoutingSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : DEFAULT_HISTORICAL_ROUTING_SETTINGS;
  } catch {
    return DEFAULT_HISTORICAL_ROUTING_SETTINGS;
  }
}

/**
 * WebUI-owned app_meta key for the session-calendar scheduler. OFF by default:
 * the existing interval scheduler keeps running until the owner cuts over.
 */
export const HISTORICAL_SESSION_SCHEDULER_ENABLED_KEY = "historical_session_scheduler_enabled";

/**
 * 2026 SEBI F&O expiry framework: weekly expiries exist ONLY for NIFTY 50
 * (Tuesday) and SENSEX (Thursday). BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50
 * and all NSE F&O stocks are monthly-only. This is a regulatory fact, not a
 * runtime-discoverable market datum, so it is encoded here once (the plan
 * explicitly approves it) and never inferred from a provider master.
 */
export const WEEKLY_EXPIRY_UNDERLYINGS: Readonly<Record<string, { weekday: number }>> = Object.freeze({
  NIFTY: { weekday: 2 }, // Tuesday
  SENSEX: { weekday: 4 } // Thursday
});

/** Compact uppercase alphanumeric form, mapping the NIFTY 50 index aliases to NIFTY. */
export function normalizeUnderlyingCode(value: string): string {
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (compact === "NIFTY" || compact === "NIFTY50") return "NIFTY";
  if (compact === "SENSEX" || compact === "BSESENSEX") return "SENSEX";
  return compact;
}

/** True when the underlying has a weekly expiry under the 2026 SEBI framework. */
export function hasWeeklyExpiry(underlying: string): boolean {
  return normalizeUnderlyingCode(underlying) in WEEKLY_EXPIRY_UNDERLYINGS;
}

/** Weekly expiry weekday (0=Sunday..6=Saturday) for a weekly-eligible underlying, else null. */
export function weeklyExpiryWeekday(underlying: string): number | null {
  return WEEKLY_EXPIRY_UNDERLYINGS[normalizeUnderlyingCode(underlying)]?.weekday ?? null;
}

export type RelativeExpirySlot = "current" | "next" | "far";

/**
 * Upstox relative-expiry keyword for one expiry slot. Weekly keywords are used
 * ONLY for weekly-eligible benchmarks; every other underlying (including
 * BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50 and stocks) uses monthly
 * keywords so one call still auto-rolls after expiry.
 */
export function relativeExpiryKeyword(underlying: string, slot: RelativeExpirySlot): string {
  const weekly = hasWeeklyExpiry(underlying);
  if (slot === "current") return weekly ? "current_week" : "current_month";
  if (slot === "next") return weekly ? "next_week" : "next_month";
  return weekly ? "far_week" : "far_month";
}

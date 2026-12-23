import { FYERS_EMERGENCY_RATE_GATE_LIMITS, type RateGateLimits } from "@markethub/market-core";
import type { QuotaDomain } from "./rate-gate-store";

/**
 * Operation-level Upstox availability for the FYERS emergency failover
 * (P1-04). Authentication alone is NOT availability: an authenticated
 * provider whose historical operation is in cooldown (429/503 Retry-After)
 * or just failed cannot serve, so FYERS must use its emergency limit set.
 *
 * Both signals come from the real operation (provider registry auth state +
 * the Upstox historical wrapper's adapter cooldown/recent failure), never
 * from inference inside the rate gate itself.
 */
export interface UpstoxOperationState {
  available: boolean;
  reason: "COOLDOWN" | "RECENT_FAILURE" | null;
}

export interface UpstoxAvailabilitySignals {
  /** Provider-registry auth state; "AUTHENTICATED" is required. */
  authState: () => string;
  /** Historical operation state from the Upstox provider wrapper. */
  historical?: () => UpstoxOperationState | null | undefined;
}

export function isUpstoxOperationallyAvailable(signals: UpstoxAvailabilitySignals): boolean {
  try {
    if (signals.authState() !== "AUTHENTICATED") return false;
    const operation = signals.historical?.();
    if (operation && !operation.available) return false;
    return true;
  } catch {
    return false; // unknown availability fails toward the emergency set
  }
}

/**
 * Per-domain rate-gate limit selection. FYERS switches to the explicit
 * emergency set only while the primary Upstox operation is unavailable;
 * every other domain uses its normal limits (undefined).
 */
export function selectRateGateLimits(
  domain: QuotaDomain,
  upstoxAvailable: boolean
): RateGateLimits | undefined {
  return domain.provider === "FYERS" && !upstoxAvailable
    ? FYERS_EMERGENCY_RATE_GATE_LIMITS
    : undefined;
}

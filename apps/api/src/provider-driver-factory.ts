import { LockedProviderDriver, type StreamingDriver } from "./stream-supervisor";
import { UpstoxStreamDriver, type UpstoxDriverOptions } from "./upstox-stream-driver";
import { FyersStreamDriver, type FyersDriverOptions } from "./fyers-stream-driver";

/**
 * Explicit activation mode for a provider streaming driver (plan §7 G3).
 *
 * Production composition passes `"live"` (Stage G standing activation,
 * owner-approved 2026-12-12): real SDK drivers are constructed with the
 * credential store. `"locked"` remains available for tests and no-provider
 * compositions — no SDK, socket, credential read or live connection is
 * constructed in that mode. This module keeps both modes present and
 * offline-testable with injected seams.
 */
export type DriverActivationMode = "locked" | "live";

/**
 * A locked request carries NO credentials and NO streamer seams at all, so a
 * locked driver cannot construct a live driver even by accident. A live request
 * requires the same options the real driver needs (credential store plus
 * optional deterministic seams for offline tests).
 */
export type UpstoxDriverFactoryRequest =
  | { readonly mode: "locked" }
  | ({ readonly mode: "live" } & UpstoxDriverOptions);

export type FyersDriverFactoryRequest =
  | { readonly mode: "locked" }
  | ({ readonly mode: "live" } & FyersDriverOptions);

/**
 * Build the UPSTOX driver for the requested activation mode.
 *
 * Locked mode returns the existing `LockedProviderDriver` boundary unchanged;
 * its `start()`/`updateSubscriptions()` throw `DriverLockedError` and it owns
 * no SDK, socket or timer. Live mode constructs the verified
 * `UpstoxStreamDriver` with the supplied credential store and seams.
 */
export function createUpstoxDriver(request: UpstoxDriverFactoryRequest): StreamingDriver {
  if (request.mode === "locked") {
    return new LockedProviderDriver("UPSTOX");
  }
  const { mode: _mode, ...options } = request;
  void _mode; // intentionally discarded: only the driver options are forwarded
  return new UpstoxStreamDriver(options);
}

/**
 * Build the FYERS driver for the requested activation mode.
 *
 * Locked mode returns the existing `LockedProviderDriver` boundary unchanged.
 * Live mode constructs the verified `FyersStreamDriver`. FYERS token rotation
 * still requires a full API-process restart (plan §7.2.1 revision 6): this
 * factory does not perform in-process re-authentication and introduces no
 * separate FYERS worker.
 */
export function createFyersDriver(request: FyersDriverFactoryRequest): StreamingDriver {
  if (request.mode === "locked") {
    return new LockedProviderDriver("FYERS");
  }
  const { mode: _mode, ...options } = request;
  void _mode; // intentionally discarded: only the driver options are forwarded
  return new FyersStreamDriver(options);
}

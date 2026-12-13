import type {
  CredentialStore,
  ProviderConnectionState
} from "@markethub/contracts";
import {
  FyersMarketDataStream,
  isFyersProcessRestartRequiredReason,
  type FyersDriverCallbacks,
  type FyersDriverSubscription,
  type FyersStreamerFactory
} from "@markethub/broker-fyers";
import { sanitizeError, type NormalizeObservationInput } from "@markethub/market-core";
import type {
  DriverCallbacks,
  DriverSubscription,
  StreamingDriver
} from "./stream-supervisor";

/**
 * Instrument classes relevant to the fixed default streaming data bundle
 * (plan §6.2). This is an internal classification, not a selectable option.
 */
export type FyersInstrumentClass = "INDEX" | "MARKET" | "DERIVATIVE";

/**
 * Default instrument-class resolver. FYERS native symbols (catalogue
 * `symTicker`) are `<EXCHANGE>:<ticker>-<SUFFIX>`:
 * - `-INDEX` -> index feed (`if`): reduced quote, no depth, no derivatives
 * - `-CE` / `-PE` -> option feed (`sf` + `dp`): quote + five-level depth;
 *   OI/IV/Greeks are NOT in the Data Socket (REST-only, M5)
 * - everything else (equity/future) -> market feed (`sf` + `dp`)
 *
 * The supervisor has already resolved the canonical id to the active FYERS
 * `symTicker` before handing it to the driver (`stream-supervisor.ts:369-375`),
 * so the native identifier is the authoritative input here. A resolver seam is
 * injected for deterministic tests and for any future catalogue-backed
 * classification; it must return the exact FYERS wire symbol because the
 * adapter maps incoming `msg.symbol` back to canonical identity by that value.
 */
export function fyersInstrumentClass(nativeIdentifier: string): FyersInstrumentClass {
  const symbol = nativeIdentifier.trim().toUpperCase();
  if (symbol.includes("-INDEX")) return "INDEX";
  if (symbol.endsWith("-CE") || symbol.endsWith("-PE")) return "DERIVATIVE";
  return "MARKET";
}

/**
 * The single default-bundle -> FYERS subscription translation (plan §6.2):
 * quote always (every symbol is submitted to `sf`/`if`); depth where the
 * instrument/provider supports it (five-level `dp` for market and derivative
 * instruments, never for indices); derivatives (OI/IV/Greeks) are NOT
 * requested from the socket because the FYERS Data Socket reports them
 * UNSUPPORTED (REST-only, M5). The adapter-local `depth?: boolean` flag is the
 * only bundle-derived setting; no UI selector is involved. Requesting depth
 * never converts an unsupported component into a supported one — capability
 * honesty stays with the adapter's `getCapabilities()`.
 */
export function fyersDepthForBundle(instrumentClass: FyersInstrumentClass): boolean {
  return instrumentClass !== "INDEX";
}

export interface FyersDriverOptions {
  credentials: CredentialStore;
  /**
   * FYERS app ID used to compose the SDK token as `appId:accessToken`.
   * The stored credential remains the raw OAuth access token.
   */
  appId?: string;
  logPath?: string;
  now?: () => Date;
  streamerFactory?: FyersStreamerFactory;
  connectTimeoutMs?: number;
  /** Override canonical->FYERS symbol resolution (defaults to nativeIdentifier). */
  symbolResolver?: (subscription: DriverSubscription) => string;
  /** Override instrument classification (defaults to parsing the native symbol). */
  instrumentClassResolver?: (subscription: DriverSubscription) => FyersInstrumentClass;
}

function abortedError(): Error {
  const error = new Error("FYERS driver operation aborted");
  error.name = "AbortError";
  return error;
}

/**
 * Production-compatible FYERS `StreamingDriver` bridge. It reuses the existing
 * `FyersMarketDataStream` adapter (all SDK/socket/event-schema work stays in
 * broker-fyers) and adds only the application lifecycle concerns the adapter
 * deliberately does not own at the bridge boundary: the mandatory AbortSignal
 * in BOTH start and update, the default-bundle depth translation, typed
 * terminal-failure forwarding and idempotent stop.
 *
 * Wired into production composition via `createFyersDriver({ mode: "live" })`
 * in `apps/api/src/index.ts` (Stage G standing activation; the saved access
 * token expires daily at 06:30 IST and requires periodic re-login + API
 * process restart). The Stage F `StreamSupervisor` remains the single
 * reconnect/lifecycle owner; SDK-side `autoreconnect()` is never exposed
 * and no retry loop is added here.
 *
 * FYERS PROCESS-RESTART DECISION (plan §7.2.1 revision 6; PROVIDER_INTEGRATION
 * §7A): the FYERS SDK `fyersDataSocket.getInstance()` is a process-wide
 * singleton with single-slot listeners; `close()` does not detach them and
 * there is no reset method. A fresh adapter wrapper is NOT a fresh SDK object
 * and cannot re-apply credentials. Therefore FYERS token rotation/expiry
 * (daily 06:30 IST, error codes -8/-15/-16/-17) requires a FULL MarketHubTS
 * API process restart - the process that hosts BOTH supervisors, Hono REST/SSE
 * and MCP. This driver does NOT promise in-process re-authentication, does NOT
 * swap listeners or re-apply a token, and does NOT introduce a separate FYERS
 * worker. During that restart both providers disconnect and reconnect on
 * startup; Upstox does NOT stream uninterrupted. That is an accepted
 * availability trade-off for a single-local-owner application, not a defect.
 */
export class FyersStreamDriver implements StreamingDriver {
  private readonly stream: FyersMarketDataStream;
  private readonly resolveSymbol: (subscription: DriverSubscription) => string;
  private readonly resolveClass: (subscription: DriverSubscription) => FyersInstrumentClass;
  private stopped = false;

  constructor(private readonly options: FyersDriverOptions) {
    this.resolveSymbol = options.symbolResolver
      ?? ((subscription) => subscription.nativeIdentifier);
    this.resolveClass = options.instrumentClassResolver
      ?? ((subscription) => fyersInstrumentClass(subscription.nativeIdentifier));
    this.stream = new FyersMarketDataStream({
      credentials: options.credentials,
      ...(options.appId ? { appId: options.appId } : {}),
      ...(options.logPath ? { logPath: options.logPath } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.streamerFactory ? { streamerFactory: options.streamerFactory } : {}),
      ...(options.connectTimeoutMs !== undefined
        ? { connectTimeoutMs: options.connectTimeoutMs } : {})
    });
  }

  getConnectionState(): ProviderConnectionState {
    return this.stream.getConnectionState();
  }

  private toFyersSubscriptions(subscriptions: DriverSubscription[]): FyersDriverSubscription[] {
    return subscriptions.map((subscription) => ({
      canonicalId: subscription.canonicalId,
      nativeIdentifier: this.resolveSymbol(subscription),
      depth: fyersDepthForBundle(this.resolveClass(subscription))
    }));
  }

  private toFyersCallbacks(callbacks: DriverCallbacks): FyersDriverCallbacks {
    return {
      onObservation: (input: NormalizeObservationInput) => callbacks.onObservation(input),
      // Defensive re-sanitization at the bridge boundary: the adapter already
      // sanitizes, but no token-bearing text may reach a supervisor callback.
      onConnectionState: (state, error) =>
        callbacks.onConnectionState(state, error == null ? null : sanitizeError(error)),
      ...(callbacks.onComponentUpdate
        ? { onComponentUpdate: (update) => callbacks.onComponentUpdate!(update) }
        : {}),
      ...(callbacks.onTerminalFailure
        ? {
            onTerminalFailure: (failure) => callbacks.onTerminalFailure!({
              ...failure,
              // Process-restart reasons are composed of a known-safe constant prefix
              // plus an already-sanitized message; re-sanitizing mangles the prefix.
              reason: isFyersProcessRestartRequiredReason(failure.reason)
                ? failure.reason
                : sanitizeError(failure.reason)
            })
          }
        : {})
    };
  }

  async start(
    subscriptions: DriverSubscription[], callbacks: DriverCallbacks, signal: AbortSignal
  ): Promise<void> {
    if (this.stopped) throw new Error("FYERS driver is stopped");
    if (signal.aborted) throw abortedError();

    const fyersSubscriptions = this.toFyersSubscriptions(subscriptions);

    // The adapter has no bridge-level signal seam. Abort during connect must
    // close any partially created SDK/socket resource. The supervisor disables
    // callbacks synchronously before aborting, so the resulting DISCONNECTED
    // is inert and supervisor retirement stays the single lifecycle owner.
    const onAbort = (): void => { this.stream.stop(); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.stream.start(fyersSubscriptions, this.toFyersCallbacks(callbacks), signal);
      if (signal.aborted) throw abortedError();
    } catch (error) {
      this.stream.stop(); // idempotent; cleans up partial start failures
      if (signal.aborted) throw abortedError();
      // Never let a token-bearing SDK/auth error escape the bridge, even
      // though the adapter already sanitizes the paired connection state.
      throw new Error(sanitizeError(error));
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async updateSubscriptions(subscriptions: DriverSubscription[], signal: AbortSignal): Promise<void> {
    if (this.stopped) return;
    if (signal.aborted) throw abortedError();
    const fyersSubscriptions = this.toFyersSubscriptions(subscriptions);

    // Abort around update must close the stream so no stale SDK callbacks
    // remain active. The adapter also checks the signal at entry; both paths
    // converge on the supervisor's single retirement path (no nested retry).
    const onAbort = (): void => { this.stream.stop(); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.stream.updateSubscriptions(fyersSubscriptions, signal);
      if (signal.aborted) throw abortedError();
    } catch (error) {
      this.stream.stop();
      if (signal.aborted) throw abortedError();
      throw new Error(sanitizeError(error));
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stream.stop();
  }
}

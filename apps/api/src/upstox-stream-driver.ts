import type {
  CapabilityResult,
  CredentialStore,
  DriverTerminalFailure,
  ProviderConnectionState
} from "@markethub/contracts";
import {
  UpstoxMarketDataStream,
  groupByMode,
  modeLimit,
  type SdkStreamer,
  type StreamerFactory,
  type UpstoxFeedMode,
  type UpstoxStreamCallbacks,
  type UpstoxSubscription
} from "@markethub/broker-upstox";
import type { NormalizeObservationInput } from "@markethub/market-core";
import type {
  DriverCallbacks,
  DriverSubscription,
  StreamingDriver
} from "./stream-supervisor";

/**
 * Instrument classes relevant to the fixed default streaming data bundle
 * (plan §6.2). This is an internal classification, not a selectable option.
 */
export type UpstoxInstrumentClass = "INDEX" | "MARKET" | "DERIVATIVE";

/**
 * Default instrument-class resolver. Upstox instrument keys are
 * `<SEGMENT>|<native id>`; the segment prefix identifies the feed shape:
 * - `*_INDEX` -> IndexFullFeed (LTPC + market OHLC; no depth, no derivatives)
 * - `*_FO` -> derivative feed (OI/IV/Greeks where the feed supplies them)
 * - everything else (equity/cash) -> market feed (depth, no derivatives)
 *
 * Upstox V3 documented segments are NSE_EQ/NSE_INDEX/NSE_FO/NCD_FO/BSE_EQ/
 * BSE_INDEX/BSE_FO/BCD_FO/MCX_FO/NSE_COM; real derivative segments end in
 * `_FO` (NCD_FO/BCD_FO included). There is no documented `_CD` segment.
 *
 * The supervisor has already resolved the canonical id to the active Upstox
 * `instrument_key` before handing it to the driver, so the native identifier is
 * the authoritative input here. A resolver seam is injected for deterministic
 * tests and for any future catalogue-backed classification.
 */
export function upstoxInstrumentClass(nativeIdentifier: string): UpstoxInstrumentClass {
  const segment = nativeIdentifier.split("|")[0]?.trim().toUpperCase() ?? "";
  if (segment.endsWith("_INDEX")) return "INDEX";
  if (segment.endsWith("_FO")) return "DERIVATIVE";
  return "MARKET";
}

/**
 * The single default-bundle -> Upstox mode translation (plan §6.2):
 * quote always; depth where the instrument/provider supports it; derivatives
 * only for derivative instruments where the feed supplies OI/IV/Greeks.
 *
 * `full` (Upstox V3 request mode `full_d5`) supplies quote + depth + OI/IV/
 * Greeks for market/derivative instruments, and for indices delivers
 * `IndexFullFeed { ltpc, marketOHLC }` so session OHLC/change is available.
 * `ltpc` mode would carry only LTPC and drop index marketOHLC. Requesting a
 * mode never converts an unsupported component into a supported one —
 * capability honesty stays with the adapter's `upstoxCapabilities`.
 */
export function upstoxModeForBundle(_instrumentClass: UpstoxInstrumentClass): UpstoxFeedMode {
  return "full";
}

export interface UpstoxDriverOptions {
  credentials: CredentialStore;
  now?: () => Date;
  streamerFactory?: StreamerFactory;
  protobufReadyTimeoutMs?: number;
  isProtobufReady?: (streamer: SdkStreamer) => boolean;
  /** Override instrument classification (defaults to parsing the native key). */
  instrumentClassResolver?: (subscription: DriverSubscription) => UpstoxInstrumentClass;
}

function abortedError(): Error {
  const error = new Error("Upstox driver operation aborted");
  error.name = "AbortError";
  return error;
}

/**
 * Production-compatible Upstox `StreamingDriver` bridge. It reuses the existing
 * `UpstoxMarketDataStream` adapter (all SDK/protobuf/mode work stays in
 * broker-upstox) and adds only the application lifecycle concerns the adapter
 * deliberately does not own: the mandatory AbortSignal, the default-bundle mode
 * translation, typed terminal-failure reporting and idempotent stop.
 *
 * Wired into production composition via `createUpstoxDriver({ mode: "live" })`
 * in `apps/api/src/index.ts` (Stage G standing activation, owner-approved
 * 2026-12-12). The Stage F `StreamSupervisor` remains the single
 * reconnect/lifecycle owner; SDK autoReconnect is disabled by the adapter
 * and no retry loop is added here.
 */
export class UpstoxStreamDriver implements StreamingDriver {
  private readonly stream: UpstoxMarketDataStream;
  private readonly resolveClass: (subscription: DriverSubscription) => UpstoxInstrumentClass;
  private callbacks: DriverCallbacks | null = null;
  private stopped = false;
  private terminalFailureReported = false;

  constructor(private readonly options: UpstoxDriverOptions) {
    this.resolveClass = options.instrumentClassResolver
      ?? ((subscription) => upstoxInstrumentClass(subscription.nativeIdentifier));
    this.stream = new UpstoxMarketDataStream({
      credentials: options.credentials,
      ...(options.now ? { now: options.now } : {}),
      ...(options.streamerFactory ? { streamerFactory: options.streamerFactory } : {}),
      ...(options.protobufReadyTimeoutMs !== undefined
        ? { protobufReadyTimeoutMs: options.protobufReadyTimeoutMs } : {}),
      ...(options.isProtobufReady ? { isProtobufReady: options.isProtobufReady } : {})
    });
  }

  getConnectionState(): ProviderConnectionState {
    return this.stream.getConnectionState();
  }

  private toUpstoxSubscriptions(subscriptions: DriverSubscription[]): UpstoxSubscription[] {
    return subscriptions.map((subscription) => ({
      instrumentKey: subscription.nativeIdentifier,
      canonicalId: subscription.canonicalId,
      mode: upstoxModeForBundle(this.resolveClass(subscription))
    }));
  }

  private toUpstoxCallbacks(callbacks: DriverCallbacks): UpstoxStreamCallbacks {
    return {
      onObservation: (input: NormalizeObservationInput) => callbacks.onObservation(input),
      onConnectionState: (state, error) => callbacks.onConnectionState(state, error),
      ...(callbacks.onComponentUpdate
        ? { onComponentUpdate: (update) => callbacks.onComponentUpdate!(update) }
        : {})
    };
  }

  /**
   * Enforce the adapter's published mode limits BEFORE sending anything to the
   * SDK. A limit overflow is a typed, non-retryable terminal failure: the
   * supervisor records the reason/capabilities and does not retry. The desired
   * list is never silently shrunk. Limit values come from the adapter's own
   * exported `groupByMode`/`modeLimit`, so there is one source of truth.
   */
  private enforceLimits(subscriptions: UpstoxSubscription[]): void {
    const groups = groupByMode(subscriptions);
    const combined = groups.size > 1;
    for (const [mode, subs] of groups) {
      const limit = modeLimit(mode, combined);
      if (subs.length <= limit) continue;
      const reason = `Upstox ${mode} subscription count ${subs.length} exceeds published limit ${limit}`;
      if (!this.terminalFailureReported) {
        this.terminalFailureReported = true;
        const capabilities: CapabilityResult[] = [
          { component: "quote", provider: "UPSTOX", status: "LIMITED", reason, entitlementUnverified: true },
          { component: "depth", provider: "UPSTOX", status: "LIMITED", reason, entitlementUnverified: true },
          { component: "derivatives", provider: "UPSTOX", status: "LIMITED", reason, entitlementUnverified: true }
        ];
        const failure: DriverTerminalFailure = { kind: "LIMITED", reason, capabilities };
        this.callbacks?.onTerminalFailure?.(failure);
      }
      // The supervisor's recordError preserves the terminal reason; throwing
      // still drives its single retirement path (no second retry owner here).
      throw new Error(reason);
    }
  }

  async start(
    subscriptions: DriverSubscription[], callbacks: DriverCallbacks, signal: AbortSignal
  ): Promise<void> {
    if (this.stopped) throw new Error("Upstox driver is stopped");
    if (signal.aborted) throw abortedError();

    this.callbacks = callbacks;
    const upstoxSubscriptions = this.toUpstoxSubscriptions(subscriptions);
    this.enforceLimits(upstoxSubscriptions);

    // The adapter has no signal seam: abort during connect must close any
    // partially created SDK/socket resource. The supervisor disables callbacks
    // synchronously before aborting, so the resulting DISCONNECTED is inert.
    const onAbort = (): void => { this.stream.stop(); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.stream.start(upstoxSubscriptions, this.toUpstoxCallbacks(callbacks));
      if (signal.aborted) throw abortedError();
    } catch (error) {
      this.stream.stop(); // idempotent; cleans up partial start failures
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async updateSubscriptions(subscriptions: DriverSubscription[], signal: AbortSignal): Promise<void> {
    if (this.stopped) return;
    if (signal.aborted) throw abortedError();
    const upstoxSubscriptions = this.toUpstoxSubscriptions(subscriptions);
    this.enforceLimits(upstoxSubscriptions);

    // The adapter has no signal seam. Abort around update must close the stream
    // so no stale SDK callbacks remain active. The supervisor disables callbacks
    // synchronously before aborting, so the resulting DISCONNECTED is inert and
    // supervisor retirement stays the single authoritative lifecycle owner.
    const onAbort = (): void => { this.stream.stop(); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.stream.updateSubscriptions(upstoxSubscriptions);
      if (signal.aborted) throw abortedError();
    } catch (error) {
      this.stream.stop(); // idempotent; cleans up partial update failures
      throw error;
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

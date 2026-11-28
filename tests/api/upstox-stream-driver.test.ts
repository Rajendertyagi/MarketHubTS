import { describe, expect, test } from "bun:test";
import type {
  ComponentUpdate,
  CredentialStore,
  CredentialStoreStatus,
  DriverTerminalFailure,
  ProviderConnectionState,
  ProviderId
} from "../../packages/contracts/src/index";
import type { NormalizeObservationInput } from "../../packages/market-core/src/index";
import {
  UPSTOX_V3_LIMITS,
  type SdkStreamer
} from "../../packages/broker-upstox/src/index";
import {
  UpstoxStreamDriver,
  upstoxInstrumentClass,
  upstoxModeForBundle
} from "../../apps/api/src/upstox-stream-driver";
import type {
  DriverCallbacks,
  DriverSubscription
} from "../../apps/api/src/stream-supervisor";

const NOW = 1_700_000_000_000;
const INDEX_KEY = "NSE_INDEX|Nifty 50";
const EQUITY_KEY = "NSE_EQ|INE002A01018";
const FO_KEY = "NSE_FO|NIFTY-CE-1";

type Listener = (payload?: unknown) => void;

/** Deterministic fake SDK streamer — no socket, no SDK singleton, no network. */
class FakeStreamer implements SdkStreamer {
  streamer = { protobufRoot: {} as unknown }; // protobuf-ready by default
  autoReconnectCalls: boolean[] = [];
  subscribeCalls: Array<{ keys: string[]; mode: string }> = [];
  unsubscribeCalls: string[][] = [];
  connectCalls = 0;
  disconnectCalls = 0;
  connectMode: "resolve" | "deferred" = "resolve";
  private listeners = new Map<string, Listener[]>();
  private connectResolvers: Array<() => void> = [];

  autoReconnect(enable: boolean): void { this.autoReconnectCalls.push(enable); }
  on(event: string, listener: Listener): void {
    const arr = this.listeners.get(event) ?? [];
    arr.push(listener);
    this.listeners.set(event, arr);
  }
  async connect(): Promise<void> {
    this.connectCalls++;
    if (this.connectMode === "deferred") {
      return new Promise<void>((resolve) => { this.connectResolvers.push(resolve); });
    }
  }
  resolveConnect(): void { this.connectResolvers.shift()?.(); }
  disconnect(): void {
    this.disconnectCalls++;
    // SDK-faithful: a disconnect settles a pending connect so an abort during
    // connect cannot leave the driver's start() promise pending forever.
    while (this.connectResolvers.length) this.connectResolvers.shift()?.();
  }
  subscribe(keys: string[], mode: string): void { this.subscribeCalls.push({ keys, mode }); }
  unsubscribe(keys: string[]): void { this.unsubscribeCalls.push(keys); }
  emit(event: string, payload?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }
}

class FakeCredentials implements CredentialStore {
  constructor(private readonly token: string | null = "test-token") {}
  async get(_provider: ProviderId, _name: string): Promise<string | null> { return this.token; }
  async set(_provider: ProviderId, _name: string, _value: string): Promise<void> {}
  async delete(_provider: ProviderId, _name: string): Promise<void> {}
  status(): CredentialStoreStatus { return { state: "AVAILABLE" }; }
  async reset(): Promise<void> {}
}

function harness(opts: {
  streamer?: FakeStreamer;
  token?: string | null;
  protobufReadyTimeoutMs?: number;
  isProtobufReady?: (streamer: SdkStreamer) => boolean;
} = {}) {
  const streamer = opts.streamer ?? new FakeStreamer();
  const credentials = new FakeCredentials(opts.token);
  const observations: NormalizeObservationInput[] = [];
  const components: ComponentUpdate[] = [];
  const states: Array<{ state: ProviderConnectionState; error?: string | null }> = [];
  const terminals: DriverTerminalFailure[] = [];
  const callbacks: DriverCallbacks = {
    onObservation: (input) => observations.push(input),
    onConnectionState: (state, error) => states.push({ state, error }),
    onComponentUpdate: (update) => components.push(update),
    onTerminalFailure: (failure) => terminals.push(failure)
  };
  const driver = new UpstoxStreamDriver({
    credentials,
    now: () => new Date(NOW),
    protobufReadyTimeoutMs: opts.protobufReadyTimeoutMs ?? 50,
    isProtobufReady: opts.isProtobufReady ?? (() => true),
    streamerFactory: () => streamer
  });
  return { driver, streamer, credentials, observations, components, states, terminals, callbacks };
}

/** Let the adapter's async protobuf-readiness .then() chain settle. */
async function flush(): Promise<void> {
  await Bun.sleep(0);
}

function feedMessage(key: string, ltp: number, full = false): string {
  const ltpc = { ltp, ltq: "5", cp: 100, ltt: String(NOW) };
  const feed: Record<string, unknown> = { ltpc };
  if (full) {
    feed.fullFeed = {
      marketFF: {
        ltpc,
        oi: 1000,
        iv: 20,
        optionGreeks: { delta: 0.5, gamma: 0.1, theta: -0.2, vega: 0.3, rho: 0.4 },
        marketLevel: { bidAskQuote: [{ bidP: 99, askP: 101, bidQ: "100", askQ: "200" }] }
      }
    };
  }
  return JSON.stringify({ type: "live_feed", feeds: { [key]: feed } });
}

function indexFeedMessage(key: string, ltp: number): string {
  const ltpc = { ltp, ltq: "5", cp: 100, ltt: String(NOW) };
  return JSON.stringify({
    type: "live_feed",
    feeds: {
      [key]: {
        ltpc,
        fullFeed: {
          indexFF: {
            ltpc,
            marketOHLC: {
              ohlc: [
                { interval: "1d", open: 90, high: 110, low: 85, close: 100, vol: 1000, ts: String(NOW) }
              ]
            }
          }
        }
      }
    }
  });
}

const sub = (canonicalId: string, nativeIdentifier: string): DriverSubscription => ({ canonicalId, nativeIdentifier });

describe("UpstoxStreamDriver — default bundle translation", () => {
  test("instrument class is derived from the native key segment", () => {
    expect(upstoxInstrumentClass(INDEX_KEY)).toBe("INDEX");
    expect(upstoxInstrumentClass("BSE_INDEX|SENSEX")).toBe("INDEX");
    expect(upstoxInstrumentClass(EQUITY_KEY)).toBe("MARKET");
    expect(upstoxInstrumentClass(FO_KEY)).toBe("DERIVATIVE");
    expect(upstoxInstrumentClass("NCD_FO|USDINR-CE-1")).toBe("DERIVATIVE");
  });

  test("default bundle maps all instrument classes to full (index needs marketOHLC)", () => {
    expect(upstoxModeForBundle("INDEX")).toBe("full");
    expect(upstoxModeForBundle("MARKET")).toBe("full");
    expect(upstoxModeForBundle("DERIVATIVE")).toBe("full");
  });

  test("start subscribes the default bundle in full mode for index, market and derivative", async () => {
    const h = harness();
    await h.driver.start(
      [sub("idx", INDEX_KEY), sub("eq", EQUITY_KEY), sub("fo", FO_KEY)],
      h.callbacks, new AbortController().signal
    );
    h.streamer.emit("open");
    await flush();
    expect(h.streamer.subscribeCalls).toEqual([
      { keys: [INDEX_KEY, EQUITY_KEY, FO_KEY], mode: "full" }
    ]);
    // SDK-side reconnect is disabled: the supervisor is the sole retry owner.
    expect(h.streamer.autoReconnectCalls).toEqual([false]);
    h.driver.stop();
  });
});

describe("UpstoxStreamDriver — lifecycle contract", () => {
  test("connection state transitions NOT_STARTED -> CONNECTING -> STREAMING -> DISCONNECTED", async () => {
    const h = harness();
    expect(h.driver.getConnectionState()).toBe("NOT_STARTED");
    const pending = h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    expect(h.driver.getConnectionState()).toBe("CONNECTING");
    await pending;
    h.streamer.emit("open");
    await flush();
    expect(h.driver.getConnectionState()).toBe("STREAMING");
    expect(h.states.map((s) => s.state)).toEqual(["CONNECTING", "STREAMING"]);
    h.streamer.emit("close");
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    h.driver.stop();
  });

  test("update unsubscribes removed instruments and subscribes added ones by mode", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY), sub("fo", FO_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    h.streamer.subscribeCalls.length = 0;

    await h.driver.updateSubscriptions(
      [sub("eq", EQUITY_KEY), sub("idx", INDEX_KEY)], new AbortController().signal
    );
    expect(h.streamer.unsubscribeCalls).toEqual([[FO_KEY]]);
    expect(h.streamer.subscribeCalls).toEqual([{ keys: [INDEX_KEY], mode: "full" }]);
    h.driver.stop();
  });

  test("stop is idempotent and closes the streamer exactly once", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    expect(h.driver.getConnectionState()).toBe("STREAMING");
    h.driver.stop();
    expect(h.streamer.disconnectCalls).toBe(1);
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    h.driver.stop();
    h.driver.stop();
    expect(h.streamer.disconnectCalls).toBe(1);
  });

  test("abort during connect closes the partial streamer and rejects with AbortError", async () => {
    const streamer = new FakeStreamer();
    streamer.connectMode = "deferred";
    const h = harness({ streamer });
    const controller = new AbortController();
    const pending = h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, controller.signal);
    await flush(); // let the async credential lookup reach the deferred connect()
    expect(streamer.connectCalls).toBe(1);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
    expect(streamer.disconnectCalls).toBe(1);
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
  });

  test("abort around update closes the streamer and leaves no active callbacks", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    const controller = new AbortController();
    const pending = h.driver.updateSubscriptions(
      [sub("eq", EQUITY_KEY), sub("idx", INDEX_KEY)], controller.signal
    );
    controller.abort(); // abort around the update await
    await expect(pending).rejects.toThrow(/aborted/i);
    expect(h.streamer.disconnectCalls).toBe(1);
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    // A late feed message must not reach the supervisor through stale callbacks.
    h.streamer.emit("message", feedMessage(EQUITY_KEY, 999, true));
    expect(h.observations).toHaveLength(0);
    expect(h.components).toHaveLength(0);
  });

  test("abort after a completed update does not tear down the active stream", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    const controller = new AbortController();
    await h.driver.updateSubscriptions([sub("eq", EQUITY_KEY)], controller.signal);
    controller.abort(); // the listener must have been removed in finally
    expect(h.streamer.disconnectCalls).toBe(0);
    expect(h.driver.getConnectionState()).toBe("STREAMING");
    h.driver.stop();
  });

  test("an already-aborted signal rejects before any SDK work", async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(
      h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, controller.signal)
    ).rejects.toThrow(/aborted/i);
    expect(h.streamer.connectCalls).toBe(0);
  });

  test("missing credential fails closed without contacting the SDK", async () => {
    const h = harness({ token: null });
    await expect(
      h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal)
    ).rejects.toThrow(/not configured/i);
    expect(h.streamer.connectCalls).toBe(0);
    h.driver.stop();
  });
});

describe("UpstoxStreamDriver — callback forwarding", () => {
  test("forwards observations and canonical component updates with provider identity", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    h.streamer.emit("message", feedMessage(EQUITY_KEY, 105, true));

    expect(h.observations).toHaveLength(1);
    expect(h.observations[0]!.provider).toBe("UPSTOX");
    expect(h.observations[0]!.canonicalId).toBe("eq");
    expect(h.observations[0]!.value.ltp).toBe(105);
    expect(h.observations[0]!.receivedAtMs).toBe(NOW);

    const kinds = h.components.map((u) => u.component);
    expect(kinds).toContain("quote");
    expect(kinds).toContain("depth");
    expect(kinds).toContain("derivatives");
    for (const update of h.components) {
      expect(update.provider).toBe("UPSTOX");
      expect(update.canonicalId).toBe("eq");
      expect(update.provenance.source).toBe("provider-feed");
    }
    h.driver.stop();
  });

  test("forwards index full-feed observations with OHLC and close/change fields", async () => {
    const h = harness();
    await h.driver.start([sub("idx", INDEX_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    expect(h.streamer.subscribeCalls).toEqual([{ keys: [INDEX_KEY], mode: "full" }]);

    h.streamer.emit("message", indexFeedMessage(INDEX_KEY, 105));

    expect(h.observations).toHaveLength(1);
    expect(h.observations[0]!.provider).toBe("UPSTOX");
    expect(h.observations[0]!.canonicalId).toBe("idx");
    expect(h.observations[0]!.value.ltp).toBe(105);
    expect(h.observations[0]!.value.close).toBe(100);
    const native = h.observations[0]!.value.native as Record<string, unknown>;
    expect(Array.isArray(native.ohlc)).toBe(true);
    expect((native.ohlc as Array<Record<string, unknown>>)[0]).toMatchObject({
      interval: "1d",
      open: 90,
      high: 110,
      low: 85,
      close: 100
    });
    h.driver.stop();
  });

  test("ignores messages for instruments that were never subscribed", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    h.streamer.emit("message", feedMessage(FO_KEY, 105));
    expect(h.observations).toHaveLength(0);
    expect(h.components).toHaveLength(0);
    h.driver.stop();
  });
});

describe("UpstoxStreamDriver — terminal failure", () => {
  test("mode-limit overflow reports typed LIMITED before throwing and never contacts the SDK", async () => {
    const h = harness();
    const order: string[] = [];
    h.callbacks.onTerminalFailure = (failure) => { order.push("terminal"); h.terminals.push(failure); };
    h.callbacks.onConnectionState = (state, error) => { order.push("connection"); h.states.push({ state, error }); };
    const subs = Array.from(
      { length: UPSTOX_V3_LIMITS.full.individual + 1 },
      (_, i) => sub(`c${i}`, `NSE_INDEX|IDX${i}`)
    );

    await expect(
      h.driver.start(subs, h.callbacks, new AbortController().signal)
    ).rejects.toThrow(/exceeds published limit/);

    expect(order).toEqual(["terminal"]);
    expect(h.streamer.connectCalls).toBe(0);
    expect(h.terminals).toHaveLength(1);
    expect(h.terminals[0]!.kind).toBe("LIMITED");
    expect(h.terminals[0]!.reason).toContain("exceeds published limit");
    expect(h.terminals[0]!.capabilities.every((c) => c.status === "LIMITED")).toBe(true);
    expect(h.terminals[0]!.capabilities.every((c) => c.provider === "UPSTOX")).toBe(true);
  });

  test("terminal failure is reported at most once per driver instance", async () => {
    const h = harness();
    const subs = Array.from(
      { length: UPSTOX_V3_LIMITS.full.individual + 1 },
      (_, i) => sub(`c${i}`, `NSE_EQ|EQ${i}`)
    );
    await expect(
      h.driver.start(subs, h.callbacks, new AbortController().signal)
    ).rejects.toThrow(/exceeds published limit/);
    await expect(
      h.driver.updateSubscriptions(subs, new AbortController().signal)
    ).rejects.toThrow(/exceeds published limit/);
    expect(h.terminals).toHaveLength(1);
  });
});

/**
 * Thin driver-level exercises of the plan G1 delegated cases. The heavy
 * protocol decoding lives in `tests/providers/stream-upstox.test.ts` and the
 * epoch/generation guards in `tests/market/supervisor.test.ts`; these tests
 * prove the bridge forwards those outcomes through the fake SDK seam without
 * duplicating the adapter's or supervisor's own suites.
 */
describe("UpstoxStreamDriver — delegated adapter cases (plan G1 checklist)", () => {
  test("partial feed payloads are ignored without fabricating observations", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    // Feed present but no ltpc, and ltpc without a usable ltp: both are partial.
    h.streamer.emit("message", JSON.stringify({ type: "live_feed", feeds: { [EQUITY_KEY]: {} } }));
    h.streamer.emit("message", JSON.stringify({
      type: "live_feed", feeds: { [EQUITY_KEY]: { ltpc: { ltp: "n/a" } } }
    }));
    expect(h.observations).toHaveLength(0);
    expect(h.components).toHaveLength(0);
    expect(h.states.some((s) => s.state === "ERROR")).toBe(false);
    h.driver.stop();
  });

  test("protobuf-not-ready enters ERROR and never subscribes", async () => {
    const h = harness({ protobufReadyTimeoutMs: 20, isProtobufReady: () => false });
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await Bun.sleep(60); // exceeds the bounded readiness timeout
    expect(h.states.some((s) => s.state === "ERROR")).toBe(true);
    expect(h.streamer.subscribeCalls).toHaveLength(0);
    expect(h.driver.getConnectionState()).toBe("ERROR");
    h.driver.stop();
  });

  test("malformed frame produces a controlled ERROR with no observation", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    h.streamer.emit("message", "not-json");
    expect(h.observations).toHaveLength(0);
    expect(h.states.at(-1)?.state).toBe("ERROR");
    expect(h.states.at(-1)?.error).toContain("malformed");
    h.driver.stop();
  });

  test("close/error transitions are forwarded and the driver adds no reconnect loop", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    h.streamer.emit("error", new Error("sdk error"));
    expect(h.driver.getConnectionState()).toBe("ERROR");
    h.streamer.emit("close");
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    // connect() is called exactly once: the supervisor is the sole retry owner.
    expect(h.streamer.connectCalls).toBe(1);
    h.driver.stop();
  });

  test("events after stop produce no stale callbacks", async () => {
    const h = harness();
    await h.driver.start([sub("eq", EQUITY_KEY)], h.callbacks, new AbortController().signal);
    h.streamer.emit("open");
    await flush();
    h.driver.stop();
    const stateCount = h.states.length;
    h.streamer.emit("message", feedMessage(EQUITY_KEY, 999, true));
    h.streamer.emit("close");
    h.streamer.emit("error", new Error("late"));
    expect(h.observations).toHaveLength(0);
    expect(h.components).toHaveLength(0);
    expect(h.states).toHaveLength(stateCount);
  });
});

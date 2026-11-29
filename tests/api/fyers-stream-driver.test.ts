import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type {
  ComponentUpdate,
  CredentialStore,
  CredentialStoreStatus,
  DriverTerminalFailure,
  ProviderConnectionState,
  ProviderId
} from "../../packages/contracts/src/index";
import type { NormalizeObservationInput } from "../../packages/market-core/src/index";
import type {
  FyersDriverCallbacks,
  FyersStreamer,
  FyersStreamerFactory
} from "../../packages/broker-fyers/src/index";
import {
  FyersStreamDriver,
  fyersDepthForBundle,
  fyersInstrumentClass
} from "../../apps/api/src/fyers-stream-driver";
import type {
  DriverCallbacks,
  DriverSubscription
} from "../../apps/api/src/stream-supervisor";

const NOW = 1_700_000_000_000;
const INDEX = "NSE:NIFTY50-INDEX";
const EQUITY = "NSE:SBIN-EQ";
const OPTION = "NSE:NIFTY24NOV25000-CE";

type Listener = (payload?: unknown) => void;

/** SDK-faithful fake: single-slot on(), close() does not detach, no SDK singleton. */
class FakeStreamer implements FyersStreamer {
  connectCalls = 0;
  closeCalls = 0;
  subscribeCalls: Array<{ symbols: string[]; depth?: boolean }> = [];
  unsubscribeCalls: string[][] = [];
  registeredEvents: string[] = [];
  connectError: Error | null = null;
  subscribeError: Error | null = null;
  private listeners = new Map<string, Listener>();

  on(event: string, listener: Listener): void {
    this.registeredEvents.push(event);
    this.listeners.set(event, listener); // single slot: overwrite, never accumulate
  }
  connect(): void {
    this.connectCalls++;
    if (this.connectError) throw this.connectError;
  }
  close(): void { this.closeCalls++; }
  subscribe(symbols: string[], depth?: boolean): void {
    if (this.subscribeError) throw this.subscribeError;
    this.subscribeCalls.push(depth === undefined ? { symbols } : { symbols, depth });
  }
  unsubscribe(symbols: string[]): void { this.unsubscribeCalls.push(symbols); }
  emit(event: string, payload?: unknown): void { this.listeners.get(event)?.(payload); }
  listenerCount(): number { return this.listeners.size; }
}

class FakeCredentials implements CredentialStore {
  constructor(private readonly token: string | null = "raw-access-token") {}
  async get(_provider: ProviderId, _name: string): Promise<string | null> { return this.token; }
  async set(_provider: ProviderId, _name: string, _value: string): Promise<void> {}
  async delete(_provider: ProviderId, _name: string): Promise<void> {}
  status(): CredentialStoreStatus { return { state: "AVAILABLE" }; }
  async reset(): Promise<void> {}
}

function harness(opts: {
  streamer?: FakeStreamer;
  token?: string | null;
  appId?: string | null;
  connectTimeoutMs?: number;
  symbolResolver?: (subscription: DriverSubscription) => string;
  instrumentClassResolver?: (subscription: DriverSubscription) => "INDEX" | "MARKET" | "DERIVATIVE";
} = {}) {
  const streamer = opts.streamer ?? new FakeStreamer();
  const credentials = new FakeCredentials(opts.token);
  const factoryCalls: Array<{ token: string; logPath: string; logging: boolean }> = [];
  const factory: FyersStreamerFactory = (token, logPath, logging) => {
    factoryCalls.push({ token, logPath, logging });
    return streamer;
  };
  const observations: NormalizeObservationInput[] = [];
  const components: ComponentUpdate[] = [];
  const states: Array<{ state: ProviderConnectionState; error?: string | null }> = [];
  const terminals: DriverTerminalFailure[] = [];
  const callOrder: string[] = [];
  const callbacks: DriverCallbacks = {
    onObservation: (input) => observations.push(input),
    onConnectionState: (state, error) => {
      callOrder.push(`connection:${state}`);
      states.push({ state, error: error ?? null });
    },
    onComponentUpdate: (update) => components.push(update),
    onTerminalFailure: (failure) => { callOrder.push("terminal"); terminals.push(failure); }
  };
  const driver = new FyersStreamDriver({
    credentials,
    ...(opts.appId === null ? {} : { appId: opts.appId ?? "appid" }),
    now: () => new Date(NOW),
    connectTimeoutMs: opts.connectTimeoutMs ?? 1000,
    streamerFactory: factory,
    ...(opts.symbolResolver ? { symbolResolver: opts.symbolResolver } : {}),
    ...(opts.instrumentClassResolver ? { instrumentClassResolver: opts.instrumentClassResolver } : {})
  });
  return {
    driver, streamer, credentials, factoryCalls, observations, components,
    states, terminals, callOrder, callbacks
  };
}

/** Let the adapter's async credential lookup / microtasks settle. */
async function flush(): Promise<void> { await Bun.sleep(0); }

async function connected(
  subs: DriverSubscription[] = [sub("eq", EQUITY)],
  opts: Parameters<typeof harness>[0] = {}
) {
  const h = harness(opts);
  const pending = h.driver.start(subs, h.callbacks, new AbortController().signal);
  await flush();
  h.streamer.emit("connect");
  await pending;
  return h;
}

const sub = (canonicalId: string, nativeIdentifier: string): DriverSubscription => ({ canonicalId, nativeIdentifier });

function sf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "sf", symbol: EQUITY, ltp: 100.5, last_traded_time: 1690953622,
    last_traded_qty: 10, open_price: 99, high_price: 102, low_price: 98,
    prev_close_price: 97, ch: 3.5, chp: 3.6, vol_traded_today: 1000,
    avg_trade_price: 100.2, bid_price: 100.4, ask_price: 100.6,
    bid_size: 5, ask_size: 7, ...overrides
  };
}

function ifFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // Real `if` frames carry a reduced quote: no volume, no bid/ask, no LTT.
  return {
    type: "if", symbol: INDEX, ltp: 22000.5, prev_close_price: 21900,
    open_price: 21950, high_price: 22100, low_price: 21900, ch: 100.5, chp: 0.46,
    ...overrides
  };
}

function dp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const msg: Record<string, unknown> = { type: "dp", symbol: EQUITY };
  for (let i = 1; i <= 5; i++) {
    msg[`bid_price${i}`] = 100 - i;
    msg[`ask_price${i}`] = 100 + i;
    msg[`bid_size${i}`] = i * 10;
    msg[`ask_size${i}`] = i * 20;
    msg[`bid_order${i}`] = i;
    msg[`ask_order${i}`] = i + 1;
  }
  return { ...msg, ...overrides };
}

const depthUpdates = (u: ComponentUpdate[]): ComponentUpdate[] => u.filter((x) => x.component === "depth");
const quoteUpdates = (u: ComponentUpdate[]): ComponentUpdate[] => u.filter((x) => x.component === "quote");

describe("FyersStreamDriver - Bun import / offline construction smoke", () => {
  test("module loads under Bun and constructs without touching the SDK singleton", () => {
    const h = harness();
    expect(h.driver.getConnectionState()).toBe("NOT_STARTED");
    expect(h.factoryCalls).toHaveLength(0);
    expect(h.streamer.connectCalls).toBe(0);
  });

  test("resolves and imports fyers-api-v3 from broker-fyers context with expected offline surface", () => {
    // Real SDK import smoke (plan §G2 requires Bun runtime proof, not mocked tests).
    // Resolve from the broker-fyers package context, the same boundary the adapter uses.
    const brokerRequire = createRequire(resolve(import.meta.dir, "../../packages/broker-fyers/src/index.ts"));
    const sdkPath = brokerRequire.resolve("fyers-api-v3");
    expect(typeof sdkPath).toBe("string");
    expect(sdkPath.length).toBeGreaterThan(0);

    const sdk = brokerRequire(sdkPath) as {
      fyersDataSocket?: {
        getInstance?: (token: string, logPath: string, logging: boolean) => Record<string, unknown>;
      };
    };
    expect(typeof sdk.fyersDataSocket?.getInstance).toBe("function");

    // Offline surface check only: getInstance decodes the JWT but does not open a socket.
    // connect() is intentionally never called. The token is a dummy offline JWT carrying
    // only the hsm_key field the SDK constructor requires; it is not a credential.
    const b64 = (obj: Record<string, unknown>): string => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const dummyToken = `${b64({ alg: "none" })}.${b64({ hsm_key: "offline-smoke" })}.sig`;
    const instance = sdk.fyersDataSocket!.getInstance!(dummyToken, "/tmp", false);
    for (const method of ["on", "connect", "close", "subscribe", "unsubscribe"] as const) {
      expect(typeof instance[method]).toBe("function");
    }
  });
});

describe("FyersStreamDriver - default bundle translation", () => {
  test("instrument class is derived from the FYERS native symbol", () => {
    expect(fyersInstrumentClass(INDEX)).toBe("INDEX");
    expect(fyersInstrumentClass("BSE:SENSEX-INDEX")).toBe("INDEX");
    expect(fyersInstrumentClass(EQUITY)).toBe("MARKET");
    expect(fyersInstrumentClass(OPTION)).toBe("DERIVATIVE");
    expect(fyersInstrumentClass("NSE:NIFTY24NOV-FUT")).toBe("MARKET");
  });

  test("default bundle maps index to quote-only and market/derivative to quote+depth", () => {
    expect(fyersDepthForBundle("INDEX")).toBe(false);
    expect(fyersDepthForBundle("MARKET")).toBe(true);
    expect(fyersDepthForBundle("DERIVATIVE")).toBe(true);
  });

  test("start submits every symbol for quote and depth only where supported", async () => {
    const h = harness();
    const pending = h.driver.start(
      [sub("idx", INDEX), sub("eq", EQUITY), sub("opt", OPTION)],
      h.callbacks, new AbortController().signal
    );
    await flush();
    h.streamer.emit("connect");
    await pending;
    expect(h.streamer.subscribeCalls).toEqual([
      { symbols: [INDEX, EQUITY, OPTION] },
      { symbols: [EQUITY, OPTION], depth: true }
    ]);
    // SDK-side reconnect is never enabled: the supervisor is the sole retry owner.
    expect(h.streamer.registeredEvents).toEqual(["connect", "message", "error", "close"]);
    h.driver.stop();
  });

  test("injected symbol resolver supplies the exact FYERS wire symbol", async () => {
    const h = harness({
      symbolResolver: (s) => `RESOLVED:${s.canonicalId}`
    });
    const pending = h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal);
    await flush();
    h.streamer.emit("connect");
    await pending;
    expect(h.streamer.subscribeCalls[0]!.symbols).toEqual(["RESOLVED:eq"]);
    h.driver.stop();
  });

  test("injected instrument-class resolver overrides depth selection", async () => {
    const h = harness({ instrumentClassResolver: () => "INDEX" });
    const pending = h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal);
    await flush();
    h.streamer.emit("connect");
    await pending;
    expect(h.streamer.subscribeCalls).toEqual([{ symbols: [EQUITY] }]);
    h.driver.stop();
  });
});

describe("FyersStreamDriver - lifecycle contract", () => {
  test("connection state transitions NOT_STARTED -> CONNECTING -> STREAMING -> DISCONNECTED", async () => {
    const h = harness();
    expect(h.driver.getConnectionState()).toBe("NOT_STARTED");
    const pending = h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal);
    expect(h.driver.getConnectionState()).toBe("CONNECTING");
    await flush();
    h.streamer.emit("connect");
    await pending;
    expect(h.driver.getConnectionState()).toBe("STREAMING");
    expect(h.states.map((s) => s.state)).toEqual(["CONNECTING", "STREAMING"]);
    h.streamer.emit("close");
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    h.driver.stop();
  });

  test("update unsubscribes removed symbols and subscribes added ones in order", async () => {
    const h = await connected([sub("eq", EQUITY), sub("opt", OPTION)]);
    h.streamer.subscribeCalls.length = 0;
    h.streamer.unsubscribeCalls.length = 0;

    await h.driver.updateSubscriptions(
      [sub("idx", INDEX), sub("opt", OPTION)], new AbortController().signal
    );
    // Removed symbol detached first; added symbol subscribed for quote; the
    // retained derivative keeps its depth without being churned.
    expect(h.streamer.unsubscribeCalls).toEqual([[EQUITY]]);
    expect(h.streamer.subscribeCalls).toEqual([{ symbols: [INDEX] }]);
    h.driver.stop();
  });

  test("update reconfigures depth when a retained symbol's class changes", async () => {
    const h = await connected([sub("eq", EQUITY)]);
    h.streamer.subscribeCalls.length = 0;
    h.streamer.unsubscribeCalls.length = 0;
    await h.driver.updateSubscriptions(
      [sub("eq", INDEX)], new AbortController().signal
    );
    // EQUITY removed, INDEX added: unsubscribe then quote-only subscribe.
    expect(h.streamer.unsubscribeCalls).toEqual([[EQUITY]]);
    expect(h.streamer.subscribeCalls).toEqual([{ symbols: [INDEX] }]);
    h.driver.stop();
  });

  test("stop is idempotent and closes the streamer exactly once", async () => {
    const h = await connected();
    expect(h.driver.getConnectionState()).toBe("STREAMING");
    h.driver.stop();
    expect(h.streamer.closeCalls).toBe(1);
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    h.driver.stop();
    h.driver.stop();
    expect(h.streamer.closeCalls).toBe(1);
  });

  test("abort during connect closes the partial streamer and rejects with AbortError", async () => {
    const h = harness(); // never emits "connect"
    const controller = new AbortController();
    const pending = h.driver.start([sub("eq", EQUITY)], h.callbacks, controller.signal);
    await flush();
    expect(h.streamer.connectCalls).toBe(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(h.streamer.closeCalls).toBe(1);
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
  });

  test("abort around update closes the streamer and leaves no active callbacks", async () => {
    const h = await connected();
    const controller = new AbortController();
    const pending = h.driver.updateSubscriptions(
      [sub("eq", EQUITY), sub("idx", INDEX)], controller.signal
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(h.streamer.closeCalls).toBe(1);
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    h.streamer.emit("message", sf({ ltp: 999 }));
    expect(h.observations).toHaveLength(0);
    expect(h.components).toHaveLength(0);
  });

  test("abort after a completed update does not tear down the active stream", async () => {
    const h = await connected();
    const controller = new AbortController();
    await h.driver.updateSubscriptions([sub("eq", EQUITY)], controller.signal);
    controller.abort(); // listener removed in finally
    expect(h.streamer.closeCalls).toBe(0);
    expect(h.driver.getConnectionState()).toBe("STREAMING");
    h.driver.stop();
  });

  test("an already-aborted signal rejects before any SDK work", async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(
      h.driver.start([sub("eq", EQUITY)], h.callbacks, controller.signal)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(h.streamer.connectCalls).toBe(0);
  });

  test("missing credential fails closed without contacting the SDK", async () => {
    const h = harness({ token: null });
    await expect(
      h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal)
    ).rejects.toThrow(/not configured/i);
    expect(h.streamer.connectCalls).toBe(0);
    h.driver.stop();
  });

  test("reconnect resubscribes and re-registers all four events on the shared singleton", async () => {
    const streamer = new FakeStreamer();
    const first = await connected([sub("eq", EQUITY)], { streamer });
    first.driver.stop();
    const second = await connected([sub("eq", EQUITY)], { streamer });
    expect(streamer.registeredEvents).toEqual([
      "connect", "message", "error", "close",
      "connect", "message", "error", "close"
    ]);
    expect(streamer.listenerCount()).toBe(4); // single slot per event, no accumulation
    expect(streamer.subscribeCalls).toHaveLength(4); // quote+depth on each start
    second.driver.stop();
  });
});

describe("FyersStreamDriver - callback forwarding (FYERS-specific mapping)", () => {
  test("sf yields an observation plus quote and L1 depth components", async () => {
    const h = await connected();
    h.streamer.emit("message", sf());
    expect(h.observations).toHaveLength(1);
    expect(h.observations[0]!.provider).toBe("FYERS");
    expect(h.observations[0]!.canonicalId).toBe("eq");
    expect(h.observations[0]!.value.ltp).toBe(100.5);
    expect(h.observations[0]!.receivedAtMs).toBe(NOW);

    const quotes = quoteUpdates(h.components);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.set.ltp?.value).toBe(100.5);
    expect(quotes[0]!.set.previousClose?.value).toBe(97);
    expect(quotes[0]!.set.volume?.value).toBe(1000);
    expect(quotes[0]!.set.averageTradePrice?.value).toBe(100.2);
    expect(quotes[0]!.provenance.source).toBe("provider-feed");
    expect(quotes[0]!.provenance.provider).toBe("FYERS");

    const depths = depthUpdates(h.components);
    expect(depths).toHaveLength(1);
    expect(depths[0]!.set.levelCount?.value).toBe(1);
    expect((depths[0]!.set.levels?.value as Array<Record<string, number>>)[0]!.bidPrice).toBe(100.4);
    h.driver.stop();
  });

  test("if yields a reduced index quote with no volume, LTT or depth", async () => {
    const h = await connected([sub("idx", INDEX)]);
    h.streamer.emit("message", ifFrame());
    const quotes = quoteUpdates(h.components);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.set.ltp?.value).toBe(22000.5);
    expect(quotes[0]!.set.previousClose?.value).toBe(21900);
    expect(quotes[0]!.set.open?.value).toBe(21950);
    expect(quotes[0]!.set.change?.value).toBe(100.5);
    expect(quotes[0]!.set.volume).toBeUndefined();
    expect(quotes[0]!.set.lastTradedTime).toBeUndefined();
    expect(depthUpdates(h.components)).toHaveLength(0);
    expect(h.observations[0]!.value.volume).toBeUndefined();
    h.driver.stop();
  });

  test("dp yields five-level depth marked complete", async () => {
    const h = await connected();
    h.streamer.emit("message", dp());
    const depths = depthUpdates(h.components);
    expect(depths).toHaveLength(1);
    expect(depths[0]!.set.levelCount?.value).toBe(5);
    expect(depths[0]!.complete).toBe(true);
    const levels = depths[0]!.set.levels?.value as Array<Record<string, number>>;
    expect(levels).toHaveLength(5);
    expect(levels[0]).toMatchObject({ index: 1, bidPrice: 99, askPrice: 101, bidSize: 10, askSize: 20, bidOrders: 1, askOrders: 2 });
    expect(levels[4]).toMatchObject({ index: 5, bidPrice: 95, askPrice: 105 });
    // dp carries no price fields, so it never produces an observation.
    expect(h.observations).toHaveLength(0);
    h.driver.stop();
  });

  test("complete dp suppresses later sf L1 depth but quote fields continue", async () => {
    const h = await connected();
    h.streamer.emit("message", sf({ bid_price: 100.4, ask_price: 100.6 }));
    expect(depthUpdates(h.components)).toHaveLength(1); // L1
    h.streamer.emit("message", dp());
    expect(depthUpdates(h.components)).toHaveLength(2); // five-level
    h.streamer.emit("message", sf({ bid_price: 100.4, ask_price: 100.6 }));
    expect(depthUpdates(h.components)).toHaveLength(2); // L1 suppressed
    expect(quoteUpdates(h.components)).toHaveLength(2); // quotes still flow
    h.driver.stop();
  });

  test("partial dp frames do not establish depth protection", async () => {
    const h = await connected();
    h.streamer.emit("message", dp({ bid_price5: undefined, ask_price5: undefined, bid_size5: undefined, ask_size5: undefined, bid_order5: undefined, ask_order5: undefined }));
    expect(depthUpdates(h.components)[0]!.complete).toBeUndefined();
    h.streamer.emit("message", sf({ bid_price: 100.4, ask_price: 100.6 }));
    expect(depthUpdates(h.components)).toHaveLength(2); // L1 still emitted
    h.driver.stop();
  });

  test("absent fields are never fabricated as zeros", async () => {
    const h = await connected();
    h.streamer.emit("message", { type: "sf", symbol: EQUITY, ltp: 100 });
    expect(h.observations[0]!.value.ltp).toBe(100);
    expect(h.observations[0]!.value.volume).toBeUndefined();
    expect(h.observations[0]!.value.open).toBeUndefined();
    expect(depthUpdates(h.components)).toHaveLength(0);
    h.driver.stop();
  });

  test("LTT epoch seconds are evidenced verbatim but not promoted to canonical ms", async () => {
    const h = await connected();
    h.streamer.emit("message", sf({ last_traded_time: 1690953622 }));
    expect(h.observations[0]!.rawProviderTimestamp).toBe(1690953622);
    expect(h.observations[0]!.providerTimestampUnit).toBe("SECONDS");
    const ltt = quoteUpdates(h.components)[0]!.set.lastTradedTime?.value as {
      raw: number; unit: string; normalizedMs: number | null; trusted: boolean
    };
    expect(ltt.raw).toBe(1690953622);
    expect(ltt.unit).toBe("SECONDS");
    expect(ltt.normalizedMs).toBeNull();
    expect(ltt.trusted).toBe(false);
    h.driver.stop();
  });

  test("control messages and unsubscribed symbols are ignored", async () => {
    const h = await connected();
    h.streamer.emit("message", { type: "cn", s: "ok" });
    h.streamer.emit("message", { type: "sub", s: "ok" });
    h.streamer.emit("message", sf({ symbol: "NSE:UNKNOWN-EQ" }));
    expect(h.observations).toHaveLength(0);
    expect(h.components).toHaveLength(0);
    h.driver.stop();
  });
});

describe("FyersStreamDriver - terminal failure, redaction and delegated cases", () => {
  test("limit failure reports typed LIMITED before the connection ERROR", async () => {
    const streamer = new FakeStreamer();
    streamer.subscribeError = new Error("FYERS subscription limit exceeded");
    const h = harness({ streamer });
    const pending = h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal);
    await flush();
    h.streamer.emit("connect"); // subscribe() throws the limit error here
    await expect(pending).rejects.toThrow(/limit exceeded/i);
    expect(h.callOrder.indexOf("terminal")).toBeGreaterThanOrEqual(0);
    expect(h.callOrder.indexOf("terminal")).toBeLessThan(h.callOrder.indexOf("connection:ERROR"));
    expect(h.terminals).toHaveLength(1);
    expect(h.terminals[0]!.kind).toBe("LIMITED");
    expect(h.terminals[0]!.capabilities.every((c) => c.provider === "FYERS")).toBe(true);
    expect(h.terminals[0]!.capabilities.some((c) => c.component === "derivatives" && c.status === "UNSUPPORTED")).toBe(true);
  });

  test("token-bearing errors are redacted in forwarded state and thrown errors", async () => {
    const streamer = new FakeStreamer();
    streamer.connectError = new Error("auth failed token=appid:secret-token-123");
    const h = harness({ streamer });
    let thrown = "";
    try {
      await h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal);
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    expect(thrown).not.toContain("secret-token-123");
    expect(thrown).toContain("[redacted]");
    for (const s of h.states) expect(JSON.stringify(s)).not.toContain("secret-token-123");
    for (const t of h.terminals) expect(JSON.stringify(t)).not.toContain("secret-token-123");
  });

  test("malformed frame produces a controlled ERROR with no observation", async () => {
    const h = await connected();
    h.streamer.emit("message", "not-json");
    expect(h.observations).toHaveLength(0);
    expect(h.states.at(-1)?.state).toBe("ERROR");
    expect(h.states.at(-1)?.error).toContain("malformed");
    h.driver.stop();
  });

  test("close/error transitions are forwarded and the driver adds no reconnect loop", async () => {
    const h = await connected();
    h.streamer.emit("error", new Error("sdk error"));
    expect(h.driver.getConnectionState()).toBe("ERROR");
    h.streamer.emit("close");
    expect(h.driver.getConnectionState()).toBe("DISCONNECTED");
    expect(h.streamer.connectCalls).toBe(1); // supervisor is the sole retry owner
    h.driver.stop();
  });

  test("events after stop produce no stale callbacks", async () => {
    const h = await connected();
    h.driver.stop();
    const stateCount = h.states.length;
    h.streamer.emit("message", sf({ ltp: 999 }));
    h.streamer.emit("close");
    h.streamer.emit("error", new Error("late"));
    expect(h.observations).toHaveLength(0);
    expect(h.components).toHaveLength(0);
    expect(h.states).toHaveLength(stateCount);
  });
});

describe("FyersStreamDriver — G2 auth format and token-expiry terminal failure", () => {
  test("raw OAuth access token is composed to appId:accessToken exactly once at SDK factory", async () => {
    // Faithful to FyersAdapter.completeAuth(): it stores payload.access_token (raw).
    const rawAccessToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.raw.payload";
    const appId = "XCXXXXXXM-100";
    const streamer = new FakeStreamer();
    const factoryCalls: Array<{ token: string; logPath: string; logging: boolean }> = [];
    const factory: FyersStreamerFactory = (token, logPath, logging) => {
      factoryCalls.push({ token, logPath, logging });
      return streamer;
    };
    const credentials = new FakeCredentials(rawAccessToken);
    const driver = new FyersStreamDriver({
      credentials,
      appId,
      now: () => new Date(NOW),
      connectTimeoutMs: 1000,
      streamerFactory: factory
    });
    const callbacks: DriverCallbacks = {
      onObservation: () => {},
      onConnectionState: () => {}
    };
    const pending = driver.start([sub("eq", EQUITY)], callbacks, new AbortController().signal);
    await flush();
    streamer.emit("connect");
    await pending;
    expect(factoryCalls).toHaveLength(1);
    expect(factoryCalls[0]!.token).toBe(`${appId}:${rawAccessToken}`);
    expect(factoryCalls[0]!.token).not.toContain(`${appId}:${appId}:`);
    driver.stop();
  });

  test("fails closed when appId is missing", async () => {
    const h = harness({ appId: null });
    await expect(
      h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal)
    ).rejects.toThrow(/app ID is not configured/i);
    expect(h.factoryCalls).toHaveLength(0);
  });

  test("fails closed when stored token is already combined appId:token", async () => {
    const h = harness({ token: "XCXXXXXXM-100:already-combined" });
    await expect(
      h.driver.start([sub("eq", EQUITY)], h.callbacks, new AbortController().signal)
    ).rejects.toThrow(/raw token/i);
    expect(h.factoryCalls).toHaveLength(0);
  });

  test("token expiry reports typed terminal failure and does not trigger repeated same-process createDriver/getInstance", async () => {
    // This test proves the driver emits a non-retryable terminal failure on token
    // expiry and, when wired through the real StreamSupervisor, the supervisor does
    // not create new driver instances / call getInstance repeatedly in the same process.
    const { StreamSupervisor } = await import("../../apps/api/src/stream-supervisor");
    const { MarketDataService } = await import("../../packages/market-core/src/index");

    const streamer = new FakeStreamer();
    let createDriverCalls = 0;
    let factoryCalls = 0;
    const factory: FyersStreamerFactory = (_token, _logPath, _logging) => {
      factoryCalls++;
      return streamer;
    };

    const service = new MarketDataService({
      now: () => new Date(NOW),
      policy: { openMaxAgeMs: 15_000, unknownMaxAgeMs: 5_000, maxRetainedObservationAgeMs: 60_000 },
      maxInstruments: 10,
      session: () => "OPEN"
    });
    service.track("eq");

    const subscriptions = {
      load: async () => ({ generation: 1, selections: [{ canonicalId: "eq", enabled: true }] }),
      replace: async () => 1
    };
    const catalog = {
      getInstrumentByCanonicalId: async () => ({ canonicalId: "eq" }),
      listMappingsByCanonicalId: async () => [{ provider: "FYERS", status: "ACTIVE", nativeIdentifier: EQUITY }]
    };

    const supervisor = new StreamSupervisor({
      service: service as any,
      subscriptions: subscriptions as any,
      catalog: catalog as any,
      provider: "FYERS",
      reconnect: { maxAttempts: 5, baseDelayMs: 1 },
      random: () => 0,
      createDriver: () => {
        createDriverCalls++;
        return new FyersStreamDriver({
          credentials: new FakeCredentials("raw-access-token"),
          appId: "appid",
          now: () => new Date(NOW),
          connectTimeoutMs: 1000,
          streamerFactory: factory
        });
      }
    });

    const startPromise = supervisor.start();
    await flush();
    await flush();
    // Driver connected
    streamer.emit("connect");
    await startPromise;
    await flush();

    expect(createDriverCalls).toBe(1);
    expect(factoryCalls).toBe(1);

    // Token expiry signal from SDK (error code -16 / expired token)
    streamer.emit("error", { code: -16, message: "access token expired" });
    await flush();
    await Bun.sleep(20);
    await flush();

    const view = supervisor.getView();
    expect(view.runtime.lastError).toContain("process restart required");
    expect(view.runtime.connectionState).toBe("ERROR");
    // Terminal failure: no repeated same-process driver creation / getInstance.
    expect(createDriverCalls).toBe(1);
    expect(factoryCalls).toBe(1);
    expect(supervisor.getLimitedGeneration()).toBe(1);

    supervisor.stop();
  });

  test("token expiry latches at process level: subscription change (new generation) must not createDriver/getInstance again", async () => {
    const { StreamSupervisor } = await import("../../apps/api/src/stream-supervisor");
    const { MarketDataService } = await import("../../packages/market-core/src/index");

    const streamer = new FakeStreamer();
    let createDriverCalls = 0;
    let factoryCalls = 0;
    const factory: FyersStreamerFactory = (_token, _logPath, _logging) => {
      factoryCalls++;
      return streamer;
    };

    const service = new MarketDataService({
      now: () => new Date(NOW),
      policy: { openMaxAgeMs: 15_000, unknownMaxAgeMs: 5_000, maxRetainedObservationAgeMs: 60_000 },
      maxInstruments: 10,
      session: () => "OPEN"
    });
    service.track("eq");

    let generation = 1;
    let selections: Array<{ canonicalId: string; enabled: boolean }> = [{ canonicalId: "eq", enabled: true }];
    const subscriptions = {
      load: async () => ({ generation, selections: selections.map((s) => ({ ...s })) }),
      replace: async (next: Array<{ canonicalId: string; enabled: boolean }>) => {
        generation += 1;
        selections = next.map((s) => ({ ...s }));
        return generation;
      }
    };
    const catalog = {
      getInstrumentByCanonicalId: async (id: string) => ({ canonicalId: id }),
      listMappingsByCanonicalId: async (id: string) => [{ provider: "FYERS", status: "ACTIVE", nativeIdentifier: id === "eq" ? EQUITY : "NSE:RELIANCE-EQ" }]
    };

    const supervisor = new StreamSupervisor({
      service: service as any,
      subscriptions: subscriptions as any,
      catalog: catalog as any,
      provider: "FYERS",
      reconnect: { maxAttempts: 5, baseDelayMs: 1 },
      random: () => 0,
      createDriver: () => {
        createDriverCalls++;
        return new FyersStreamDriver({
          credentials: new FakeCredentials("raw-access-token"),
          appId: "appid",
          now: () => new Date(NOW),
          connectTimeoutMs: 1000,
          streamerFactory: factory
        });
      }
    });

    const startPromise = supervisor.start();
    await flush();
    await flush();
    streamer.emit("connect");
    await startPromise;
    await flush();

    expect(createDriverCalls).toBe(1);
    expect(factoryCalls).toBe(1);

    // Token expiry/rotation: process-restart-required terminal failure.
    streamer.emit("error", { code: -16, message: "access token expired" });
    await flush();
    await Bun.sleep(20);
    await flush();

    expect(supervisor.getView().runtime.lastError).toContain("process restart required");
    expect(createDriverCalls).toBe(1);
    expect(factoryCalls).toBe(1);

    // Change subscriptions (new generation) after token expiry. This must NOT
    // clear the process-level latch, must NOT create a new driver, and must NOT
    // call the SDK factory/getInstance again in the same process.
    await supervisor.replaceSubscriptions([
      { canonicalId: "eq", enabled: true },
      { canonicalId: "eq2", enabled: true }
    ]);
    await flush();
    await Bun.sleep(20);
    await flush();

    const after = supervisor.getView();
    expect(after.generation).toBe(2); // desired state committed
    expect(after.runtime.lastError).toContain("process restart required");
    expect(after.runtime.connectionState).toBe("ERROR");
    expect(createDriverCalls).toBe(1);
    expect(factoryCalls).toBe(1);

    // A second generation change also must not bypass the latch.
    await supervisor.replaceSubscriptions([{ canonicalId: "eq2", enabled: true }]);
    await flush();
    await Bun.sleep(20);
    await flush();

    expect(supervisor.getView().generation).toBe(3);
    expect(createDriverCalls).toBe(1);
    expect(factoryCalls).toBe(1);

    supervisor.stop();
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CredentialStore,
  CredentialStoreStatus,
  ProviderId,
  ProviderInstrumentMapping,
  ProviderSettings
} from "../../packages/contracts/src/index";
import { MarketDataService, type CatalogRepository, type FetchLike } from "../../packages/market-core/src/index";
import {
  FYERS_DEPTH_BATCH_LIMIT,
  FYERS_QUOTE_GET_LIMIT,
  FYERS_QUOTE_POST_PRIME_LIMIT,
  FYERS_QUOTE_POST_STANDARD_LIMIT,
  ON_DEMAND_PROVENANCE_NOTES,
  ON_DEMAND_PROVENANCE_SOURCE,
  UPSTOX_QUOTE_BATCH_LIMIT,
  OnDemandQuoteService,
  type OnDemandInstrument,
  type OnDemandResult
} from "../../apps/api/src/on-demand-quote-service";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const UPSTOX_KEY = "NSE_EQ|INE848E01016";
const FYERS_SYMBOL = "NSE:SBIN-EQ";

// --- Fakes ---

class FakeCredentials implements CredentialStore {
  reads: Array<{ provider: ProviderId; name: string }> = [];
  constructor(private token: string | null) {}
  async get(provider: ProviderId, name: string): Promise<string | null> {
    this.reads.push({ provider, name });
    return this.token;
  }
  setToken(token: string | null): void { this.token = token; }
  async set(_provider: ProviderId, _name: string, value: string): Promise<void> { this.token = value; }
  async delete(): Promise<void> { this.token = null; }
  status(): CredentialStoreStatus { return { state: "AVAILABLE" }; }
  async reset(): Promise<void> { this.token = null; }
}

class FakeSettings implements ProviderSettings {
  reads: string[] = [];
  constructor(private readonly values: Record<string, string> = {}) {}
  async get(key: string): Promise<string | null> {
    this.reads.push(key);
    return this.values[key] ?? null;
  }
  async set(key: string, value: string): Promise<void> { this.values[key] = value; }
  async delete(key: string): Promise<void> { delete this.values[key]; }
  async all(): Promise<Record<string, string>> { return { ...this.values }; }
}

function mapping(
  provider: ProviderId,
  nativeIdentifier: string,
  canonicalId: string,
  status: ProviderInstrumentMapping["status"] = "ACTIVE"
): ProviderInstrumentMapping {
  return { provider, nativeIdentifier, canonicalId, status };
}

class FakeCatalog {
  readonly reads: Array<{ provider: string; nativeIdentifier: string }> = [];
  constructor(
    private readonly mappings: ProviderInstrumentMapping[] = [],
    private readonly options: { permissive?: boolean } = {}
  ) {}
  async getMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    this.reads.push({ provider, nativeIdentifier });
    const found = this.mappings.find((m) => m.provider === provider && m.nativeIdentifier === nativeIdentifier) ?? null;
    if (found) return found;
    if (this.options.permissive) {
      return mapping(provider as ProviderId, nativeIdentifier, `canon|${nativeIdentifier}`, "ACTIVE");
    }
    return null;
  }
  async getCurrentMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    return this.getMapping(provider, nativeIdentifier);
  }
  async getLatestMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    return this.getMapping(provider, nativeIdentifier);
  }
  asRepository(): CatalogRepository {
    return this as unknown as CatalogRepository;
  }
}

function permissiveCatalog(): FakeCatalog {
  return new FakeCatalog([], { permissive: true });
}

interface FetchCall {
  url: string;
  method: string;
  authorization: string | null;
  body: string | null;
}

class FakeFetch {
  calls: FetchCall[] = [];
  constructor(private readonly responder: (call: FetchCall, index: number) => Response) {}
  readonly handler: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: FetchCall = {
      url: String(url),
      method: init?.method ?? "GET",
      authorization: headers.Authorization ?? null,
      body: typeof init?.body === "string" ? init.body : null
    };
    this.calls.push(call);
    return this.responder(call, this.calls.length - 1);
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" }
  });
}

function instrument(nativeIdentifier: string, canonicalId = `canon|${nativeIdentifier}`): OnDemandInstrument {
  return { canonicalId, nativeIdentifier };
}

function upstoxQuoteValue(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    last_price: 100.5,
    prev_close_price: 99,
    ohlc: { open: 98, high: 102, low: 97, close: 99, volume: 1000, ts: 1768000000000 },
    average_price: 100.1,
    net_change: 1.5,
    last_trade_time: "1768000000000",
    depth: {
      buy: [
        { quantity: 10, price: 100.4, orders: 2 },
        { quantity: 20, price: 100.3, orders: 3 },
        { quantity: 30, price: 100.2, orders: 4 },
        { quantity: 40, price: 100.1, orders: 5 },
        { quantity: 50, price: 100.0, orders: 6 }
      ],
      sell: [
        { quantity: 11, price: 100.6, orders: 7 },
        { quantity: 21, price: 100.7, orders: 8 },
        { quantity: 31, price: 100.8, orders: 9 },
        { quantity: 41, price: 100.9, orders: 10 },
        { quantity: 51, price: 101.0, orders: 11 }
      ]
    },
    ...overrides
  };
}

function fyersQuoteValue(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    lp: 590.5, ch: -7.95, chp: -1.33, bid: 590, ask: 590.6,
    open_price: 598.7, high_price: 600.85, low_price: 585,
    prev_close_price: 598.45, atp: 428.07, volume: 27774877, tt: "1691020800",
    fyToken: "10100000003045",
    ...overrides
  };
}

function fyersDepthValue(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    totalbuyqty: 2396063, totalsellqty: 4990001,
    bids: [
      { price: 427.25, volume: 4738, ord: 5 },
      { price: 427.2, volume: 2631, ord: 9 },
      { price: 427.15, volume: 6366, ord: 19 },
      { price: 427.1, volume: 6344, ord: 18 },
      { price: 427.05, volume: 8136, ord: 16 }
    ],
    ask: [
      { price: 427.4, volume: 2193, ord: 4 },
      { price: 427.45, volume: 5406, ord: 19 },
      { price: 427.5, volume: 15311, ord: 57 },
      { price: 427.55, volume: 11170, ord: 17 },
      { price: 427.6, volume: 7272, ord: 25 }
    ],
    o: 430.5, h: 433.65, l: 423.6, c: 425.2, chp: 0.48, ch: 2.05,
    ltq: 20, ltt: 1622184920, ltp: 427.25, v: 39163870, atp: 428.07,
    lower_ckt: 382.7, upper_ckt: 467.7, tick_Size: 0.05, expiry: "",
    oi: 12345, oiflag: true, pdoi: 11000, oipercent: 12.27,
    ...overrides
  };
}

function upstoxHarness(
  responder: (call: FetchCall, index: number) => Response,
  token: string | null = "upstox-token",
  catalog: FakeCatalog = permissiveCatalog()
) {
  const credentials = new FakeCredentials(token);
  const fetch = new FakeFetch(responder);
  const service = new OnDemandQuoteService({
    credentials,
    catalog: catalog.asRepository(),
    fetchImpl: fetch.handler,
    now: () => NOW
  });
  return { credentials, fetch, service, catalog };
}

function fyersHarness(
  responder: (call: FetchCall, index: number) => Response,
  opts: {
    token?: string | null;
    appId?: string | null;
    expiry?: string | null;
    method?: "GET" | "POST";
    postLimit?: 50 | 1000;
    catalog?: FakeCatalog;
  } = {}
) {
  const credentials = new FakeCredentials(opts.token === undefined ? "fyers-token" : opts.token);
  const settings = new FakeSettings({
    ...(opts.appId === undefined ? { "fyers.appId": "XC4XXXXM-100" } : opts.appId !== null ? { "fyers.appId": opts.appId } : {}),
    ...(opts.expiry ? { "fyers.tokenExpiresAt": opts.expiry } : {})
  });
  const fetch = new FakeFetch(responder);
  const catalog = opts.catalog ?? permissiveCatalog();
  const service = new OnDemandQuoteService({
    credentials,
    settings,
    catalog: catalog.asRepository(),
    fetchImpl: fetch.handler,
    now: () => NOW,
    ...(opts.method ? { fyersQuoteMethod: opts.method } : {}),
    ...(opts.postLimit ? { fyersQuotePostLimit: opts.postLimit } : {})
  });
  return { credentials, settings, fetch, service, catalog };
}

function upstoxResponder(call: FetchCall): Response {
  const keys = new URL(call.url).searchParams.get("instrument_key")!.split(",");
  return json({ status: "success", data: Object.fromEntries(keys.map((k) => [k, upstoxQuoteValue()])) });
}

function fyersQuotesResponder(call: FetchCall): Response {
  const symbols = call.method === "POST"
    ? (JSON.parse(call.body!) as { symbols: string[] }).symbols
    : new URL(call.url).searchParams.get("symbols")!.split(",");
  return json({ s: "ok", code: 200, d: symbols.map((n) => ({ n, s: "ok", v: fyersQuoteValue() })) });
}

function assertNonLiveProvenance(result: OnDemandResult, provider: ProviderId): void {
  expect(result.snapshots.length).toBeGreaterThan(0);
  for (const snapshot of result.snapshots) {
    expect(snapshot.update.provenance.source).toBe(ON_DEMAND_PROVENANCE_SOURCE);
    expect(snapshot.update.provenance.provider).toBe(provider);
    expect(snapshot.update.provenance.notes).toBe(ON_DEMAND_PROVENANCE_NOTES);
    expect(snapshot.update.provenance.receivedAt).toBe(new Date(NOW).toISOString());
    expect(snapshot.update.receivedAtMs).toBe(NOW);
    expect(snapshot.update.complete).toBe(true);
  }
}

describe("OnDemandQuoteService — WP5F dedicated non-live read path", () => {
  test("documented batch limits are exported as constants", () => {
    expect(UPSTOX_QUOTE_BATCH_LIMIT).toBe(500);
    expect(FYERS_QUOTE_GET_LIMIT).toBe(50);
    expect(FYERS_QUOTE_POST_STANDARD_LIMIT).toBe(50);
    expect(FYERS_QUOTE_POST_PRIME_LIMIT).toBe(1000);
    expect(FYERS_DEPTH_BATCH_LIMIT).toBe(1);
  });

  test("Upstox quote maps canonical fields with provider-rest non-live provenance", async () => {
    const { fetch, service } = upstoxHarness(upstoxResponder);
    const result = await service.read({ provider: "UPSTOX", component: "quote", instruments: [instrument(UPSTOX_KEY)] });
    expect(result.failures).toEqual([]);
    assertNonLiveProvenance(result, "UPSTOX");
    const set = result.snapshots[0]!.update.set;
    expect(set.ltp?.value).toBe(100.5);
    expect(set.previousClose?.value).toBe(99);
    expect(set.open?.value).toBe(98);
    expect(set.high?.value).toBe(102);
    expect(set.low?.value).toBe(97);
    expect(set.volume?.value).toBe(1000);
    expect(set.averageTradePrice?.value).toBe(100.1);
    expect(set.change?.value).toBe(1.5);
    expect(set.lastTradedTime?.value).toMatchObject({ unit: "MS", raw: 1768000000000, normalizedMs: 1768000000000 });
    expect(fetch.calls[0]!.authorization).toBe("Bearer upstox-token");
    expect(fetch.calls[0]!.url).toContain("/v3/market-quote/quotes");
  });

  test("Upstox batches at 500 keys per request", async () => {
    const instruments = Array.from({ length: 501 }, (_, i) => instrument(`NSE_EQ|KEY${i}`));
    const { fetch, service } = upstoxHarness(upstoxResponder);
    const result = await service.read({ provider: "UPSTOX", component: "quote", instruments });
    expect(fetch.calls.length).toBe(2);
    const firstKeys = new URL(fetch.calls[0]!.url).searchParams.get("instrument_key")!.split(",");
    const secondKeys = new URL(fetch.calls[1]!.url).searchParams.get("instrument_key")!.split(",");
    expect(firstKeys.length).toBe(500);
    expect(secondKeys.length).toBe(1);
    expect(result.snapshots.length).toBe(501);
    expect(result.failures).toEqual([]);
  });

  test("Upstox depth maps top 5 levels with explicit level count and field presence", async () => {
    const { service } = upstoxHarness(upstoxResponder);
    const result = await service.read({ provider: "UPSTOX", component: "depth", instruments: [instrument(UPSTOX_KEY)] });
    assertNonLiveProvenance(result, "UPSTOX");
    const set = result.snapshots[0]!.update.set;
    expect(set.levelCount?.value).toBe(5);
    const levels = set.levels?.value as Array<Record<string, number>>;
    expect(levels.length).toBe(5);
    expect(levels[0]).toMatchObject({ index: 1, bidPrice: 100.4, bidSize: 10, bidOrders: 2, askPrice: 100.6, askSize: 11, askOrders: 7 });
    expect(levels[4]!.index).toBe(5);
  });

  test("Upstox missing instrument key is surfaced honestly as NO_DATA", async () => {
    const { service } = upstoxHarness(() => json({ status: "success", data: {} }));
    const result = await service.read({ provider: "UPSTOX", component: "quote", instruments: [instrument(UPSTOX_KEY)] });
    expect(result.snapshots).toEqual([]);
    expect(result.failures).toEqual([{ canonicalId: `canon|${UPSTOX_KEY}`, nativeIdentifier: UPSTOX_KEY, reason: "NO_DATA" }]);
  });

  test("FYERS quote GET batches at 50 symbols and uses app_id:access_token", async () => {
    const instruments = Array.from({ length: 51 }, (_, i) => instrument(`NSE:SYM${i}-EQ`));
    const { fetch, service } = fyersHarness(fyersQuotesResponder);
    const result = await service.read({ provider: "FYERS", component: "quote", instruments });
    expect(fetch.calls.length).toBe(2);
    expect(fetch.calls[0]!.method).toBe("GET");
    expect(new URL(fetch.calls[0]!.url).searchParams.get("symbols")!.split(",").length).toBe(50);
    expect(new URL(fetch.calls[1]!.url).searchParams.get("symbols")!.split(",").length).toBe(1);
    expect(fetch.calls[0]!.authorization).toBe("XC4XXXXM-100:fyers-token");
    expect(result.snapshots.length).toBe(51);
    assertNonLiveProvenance(result, "FYERS");
    expect(result.snapshots[0]!.update.set.ltp?.value).toBe(590.5);
    const lastTradedTime = result.snapshots[0]!.update.set.lastTradedTime?.value;
    expect(lastTradedTime).toMatchObject({ unit: "SECONDS", raw: 1691020800, normalizedMs: null, trusted: false });
    // F1: no canonical ms promotion for FYERS tt before live confirmation.
    expect(lastTradedTime).not.toMatchObject({ normalizedMs: 1691020800000 });
    expect((lastTradedTime as { trusted: boolean }).trusted).toBe(false);
  });

  test("FYERS quote POST batches at 50 (Standard) and 1,000 (Prime)", async () => {
    const standard = Array.from({ length: 51 }, (_, i) => instrument(`NSE:S${i}-EQ`));
    const standardHarness = fyersHarness(fyersQuotesResponder, { method: "POST" });
    const standardResult = await standardHarness.service.read({ provider: "FYERS", component: "quote", instruments: standard });
    expect(standardHarness.fetch.calls.length).toBe(2);
    expect((JSON.parse(standardHarness.fetch.calls[0]!.body!) as { symbols: string[] }).symbols.length).toBe(50);
    expect(standardResult.snapshots.length).toBe(51);

    const prime = Array.from({ length: 1001 }, (_, i) => instrument(`NSE:P${i}-EQ`));
    const primeHarness = fyersHarness(fyersQuotesResponder, { method: "POST", postLimit: 1000 });
    const primeResult = await primeHarness.service.read({ provider: "FYERS", component: "quote", instruments: prime });
    expect(primeHarness.fetch.calls.length).toBe(2);
    expect((JSON.parse(primeHarness.fetch.calls[0]!.body!) as { symbols: string[] }).symbols.length).toBe(1000);
    expect((JSON.parse(primeHarness.fetch.calls[1]!.body!) as { symbols: string[] }).symbols.length).toBe(1);
    expect(primeResult.snapshots.length).toBe(1001);
  });

  test("FYERS per-symbol s=error and no_data are surfaced honestly", async () => {
    const responder = (call: FetchCall): Response => {
      const symbols = new URL(call.url).searchParams.get("symbols")!.split(",");
      return json({
        s: "ok", code: 200,
        d: [
          { n: symbols[0], s: "ok", v: fyersQuoteValue() },
          { n: symbols[1], s: "error", v: {} },
          { n: symbols[2], s: "no_data", v: {} }
          // symbols[3] intentionally absent -> NO_DATA
        ]
      });
    };
    const instruments = [0, 1, 2, 3].map((i) => instrument(`NSE:E${i}-EQ`));
    const { service } = fyersHarness(responder);
    const result = await service.read({ provider: "FYERS", component: "quote", instruments });
    expect(result.snapshots.length).toBe(1);
    expect(result.failures.map((f) => f.reason)).toEqual(["SYMBOL_ERROR", "NO_DATA", "NO_DATA"]);
    expect(result.failures[0]!.status).toBe("error");
  });

  test("FYERS depth is one symbol per request with five levels and provider-specific OI", async () => {
    const instruments = [FYERS_SYMBOL, "NSE:TCS-EQ", "NSE:IDEA-EQ"].map((s) => instrument(s));
    const { fetch, service } = fyersHarness((call) => {
      const symbol = new URL(call.url).searchParams.get("symbol")!;
      return json({ s: "ok", d: { [symbol]: fyersDepthValue() } });
    });
    const result = await service.read({ provider: "FYERS", component: "depth", instruments });
    expect(fetch.calls.length).toBe(3);
    for (const call of fetch.calls) {
      expect(new URL(call.url).searchParams.get("ohlcv_flag")).toBe("1");
      expect(new URL(call.url).searchParams.getAll("symbol").length).toBe(1);
    }
    expect(result.snapshots.length).toBe(3);
    assertNonLiveProvenance(result, "FYERS");
    const snapshot = result.snapshots[0]!;
    expect(snapshot.update.set.levelCount?.value).toBe(5);
    expect((snapshot.update.set.levels?.value as unknown[]).length).toBe(5);
    expect(snapshot.providerExtensions).toMatchObject({ oi: 12345, previousOi: 11000, oiPercent: 12.27, totalBuyQuantity: 2396063, totalSellQuantity: 4990001 });
    // OI stays provider-specific; it is never a canonical depth field.
    expect(snapshot.update.set.oi).toBeUndefined();
    expect(snapshot.update.set.previousOi).toBeUndefined();
  });

  test("index reduced fields are preserved: no fabricated volume or depth", async () => {
    const { service } = upstoxHarness(() => json({
      status: "success",
      data: { "NSE_INDEX|NIFTY 50": { last_price: 24000, prev_close_price: 23900, ohlc: { open: 23950, high: 24050, low: 23900, close: 23900 } } }
    }));
    const quote = await service.read({ provider: "UPSTOX", component: "quote", instruments: [instrument("NSE_INDEX|NIFTY 50")] });
    expect(quote.snapshots.length).toBe(1);
    const set = quote.snapshots[0]!.update.set;
    expect(set.ltp?.value).toBe(24000);
    expect(set.volume).toBeUndefined();
    expect(set.averageTradePrice).toBeUndefined();
    expect(set.lastTradedTime).toBeUndefined();
    expect(quote.snapshots[0]!.providerExtensions.oi).toBeUndefined();

    const depth = await service.read({ provider: "UPSTOX", component: "depth", instruments: [instrument("NSE_INDEX|NIFTY 50")] });
    expect(depth.snapshots.length).toBe(1);
    expect(depth.snapshots[0]!.update.set.levelCount?.value).toBe(0);
    expect(depth.snapshots[0]!.update.set.levels?.value).toEqual([]);
  });

  test("FYERS quote OI is absent and never fabricated", async () => {
    const { service } = fyersHarness(fyersQuotesResponder);
    const result = await service.read({ provider: "FYERS", component: "quote", instruments: [instrument(FYERS_SYMBOL)] });
    expect(result.snapshots[0]!.update.set.oi).toBeUndefined();
    expect(result.snapshots[0]!.providerExtensions.oi).toBeUndefined();
  });

  test("credentials are read at request time and rotation is observed without reconstruction", async () => {
    const credentials = new FakeCredentials("token-a");
    const fetch = new FakeFetch(upstoxResponder);
    const service = new OnDemandQuoteService({
      credentials,
      catalog: permissiveCatalog().asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const request = { provider: "UPSTOX" as const, component: "quote" as const, instruments: [instrument(UPSTOX_KEY)] };
    await service.read(request);
    credentials.setToken("token-b");
    await service.read(request);
    expect(credentials.reads).toEqual([
      { provider: "UPSTOX", name: "analytics_token" },
      { provider: "UPSTOX", name: "analytics_token" }
    ]);
    expect(fetch.calls.map((c) => c.authorization)).toEqual(["Bearer token-a", "Bearer token-b"]);
  });

  test("FYERS app id and access token are read at request time and rotate together", async () => {
    const credentials = new FakeCredentials("token-a");
    const settings = new FakeSettings({ "fyers.appId": "APP-A" });
    const fetch = new FakeFetch(fyersQuotesResponder);
    const service = new OnDemandQuoteService({
      credentials,
      settings,
      catalog: permissiveCatalog().asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const request = { provider: "FYERS" as const, component: "quote" as const, instruments: [instrument(FYERS_SYMBOL)] };
    await service.read(request);
    credentials.setToken("token-b");
    await settings.set("fyers.appId", "APP-B");
    await service.read(request);
    expect(fetch.calls.map((c) => c.authorization)).toEqual(["APP-A:token-a", "APP-B:token-b"]);
  });

  test("missing credentials fail closed with a value-free AUTH_REQUIRED reason", async () => {
    const { service } = upstoxHarness(() => json({}), null);
    const result = await service.read({ provider: "UPSTOX", component: "quote", instruments: [instrument(UPSTOX_KEY)] });
    expect(result.snapshots).toEqual([]);
    expect(result.failures[0]!.reason).toBe("AUTH_REQUIRED");
    expect(JSON.stringify(result)).not.toContain("upstox-token");
  });

  test("known expired FYERS token fails closed with TOKEN_EXPIRED", async () => {
    const { service, fetch } = fyersHarness(() => json({}), { expiry: "2026-01-01T00:00:00.000Z" });
    const result = await service.read({ provider: "FYERS", component: "quote", instruments: [instrument(FYERS_SYMBOL)] });
    expect(result.failures[0]!.reason).toBe("TOKEN_EXPIRED");
    expect(fetch.calls.length).toBe(0);
  });

  test("no live-store mutation: revision, tracked set, observations and SSE events unchanged", async () => {
    const live = new MarketDataService({
      now: () => new Date(NOW),
      policy: { openMaxAgeMs: 60000, unknownMaxAgeMs: 60000, maxRetainedObservationAgeMs: 600000 },
      maxInstruments: 10,
      session: () => "OPEN"
    });
    live.track("existing");
    live.applyComponentUpdate({
      provider: "UPSTOX", canonicalId: "existing", component: "quote",
      set: { ltp: { value: 100, receivedAtMs: NOW } },
      provenance: { source: "provider-feed", provider: "UPSTOX" },
      receivedAtMs: NOW
    });
    const revisionBefore = live.revision;
    let events = 0;
    const unsubscribe = live.subscribe(() => { events += 1; });

    const { service } = upstoxHarness(upstoxResponder);
    const result = await service.read({ provider: "UPSTOX", component: "quote", instruments: [instrument("brand-new-instrument")] });
    expect(result.snapshots.length).toBe(1);

    expect(live.revision).toBe(revisionBefore);
    expect(live.getItem("brand-new-instrument")).toBeUndefined();
    expect(live.getComponent("brand-new-instrument", "UPSTOX", "quote")).toBeUndefined();
    expect(live.getComponent("existing", "UPSTOX", "quote")?.value.ltp).toBe(100);
    expect(events).toBe(0);
    unsubscribe();
  });

  test("no operational-config mutation: credential and settings stores receive no writes", async () => {
    class SpyCredentials extends FakeCredentials {
      writes = 0;
      deletes = 0;
      resets = 0;
      override async set(provider: ProviderId, name: string, value: string): Promise<void> {
        this.writes += 1;
        await super.set(provider, name, value);
      }
      override async delete(): Promise<void> { this.deletes += 1; await super.delete(); }
      override async reset(): Promise<void> { this.resets += 1; await super.reset(); }
    }
    class SpySettings extends FakeSettings {
      writes = 0;
      deletes = 0;
      override async set(key: string, value: string): Promise<void> { this.writes += 1; await super.set(key, value); }
      override async delete(key: string): Promise<void> { this.deletes += 1; await super.delete(key); }
    }

    const upstoxCreds = new SpyCredentials("upstox-token");
    const upstoxFetch = new FakeFetch(upstoxResponder);
    const upstoxService = new OnDemandQuoteService({
      credentials: upstoxCreds,
      catalog: permissiveCatalog().asRepository(),
      fetchImpl: upstoxFetch.handler,
      now: () => NOW
    });
    await upstoxService.read({ provider: "UPSTOX", component: "quote", instruments: [instrument(UPSTOX_KEY)] });
    expect(upstoxCreds.reads.length).toBeGreaterThan(0);
    expect(upstoxCreds.writes).toBe(0);
    expect(upstoxCreds.deletes).toBe(0);
    expect(upstoxCreds.resets).toBe(0);

    const fyersCreds = new SpyCredentials("fyers-token");
    const fyersSettings = new SpySettings({ "fyers.appId": "XC4XXXXM-100" });
    const fyersFetch = new FakeFetch(fyersQuotesResponder);
    const fyersService = new OnDemandQuoteService({
      credentials: fyersCreds,
      settings: fyersSettings,
      catalog: permissiveCatalog().asRepository(),
      fetchImpl: fyersFetch.handler,
      now: () => NOW
    });
    await fyersService.read({ provider: "FYERS", component: "quote", instruments: [instrument(FYERS_SYMBOL)] });
    expect(fyersCreds.reads.length).toBeGreaterThan(0);
    expect(fyersSettings.reads.length).toBeGreaterThan(0);
    expect(fyersCreds.writes).toBe(0);
    expect(fyersCreds.deletes).toBe(0);
    expect(fyersCreds.resets).toBe(0);
    expect(fyersSettings.writes).toBe(0);
    expect(fyersSettings.deletes).toBe(0);
  });

  test("no per-tick persistence: service has no database/repository dependency", () => {
    const raw = readFileSync(join(process.cwd(), "apps/api/src/on-demand-quote-service.ts"), "utf8");
    // Strip comments so documentation about the forbidden calls does not
    // trigger the guard — only executable code is inspected.
    const source = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(source).not.toMatch(/@markethub\/database/);
    // CatalogRepository is a read-only identity-validation seam (no persistence).
    expect(source).not.toMatch(/(?<!Catalog)Repository/);
    expect(source).not.toMatch(/\.applyComponentUpdate\(|\.applyProviderUpdate\(|\.track\(/);
    expect(source).not.toMatch(/LiveEventHub/);
  });

  test("token redaction: no credential value appears in any failure or snapshot", async () => {
    const secret = "super-secret-token-value";
    const { fetch, service } = upstoxHarness(() => json({ status: "error" }, 400), secret);
    const result = await service.read({ provider: "UPSTOX", component: "quote", instruments: [instrument(UPSTOX_KEY)] });
    // The credential is used on the wire, but never echoed into a result.
    expect(fetch.calls[0]!.authorization).toBe(`Bearer ${secret}`);
    expect(result.snapshots).toEqual([]);
    expect(result.failures[0]!.reason).toBe("HTTP_ERROR");
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test("malformed provider response is surfaced honestly, not fabricated", async () => {
    const { service } = upstoxHarness(() => json({ status: "success" }));
    const result = await service.read({ provider: "UPSTOX", component: "quote", instruments: [instrument(UPSTOX_KEY)] });
    expect(result.snapshots).toEqual([]);
    expect(result.failures[0]!.reason).toBe("PROVIDER_ERROR");
  });

  test("B4: wholly empty quote payload is surfaced as NO_DATA, not AVAILABLE", async () => {
    const upstox = upstoxHarness(() => json({ status: "success", data: { [UPSTOX_KEY]: {} } }));
    const upstoxResult = await upstox.service.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [instrument(UPSTOX_KEY)]
    });
    expect(upstoxResult.snapshots).toEqual([]);
    expect(upstoxResult.failures).toEqual([
      { canonicalId: `canon|${UPSTOX_KEY}`, nativeIdentifier: UPSTOX_KEY, reason: "NO_DATA" }
    ]);

    const fyers = fyersHarness(() =>
      json({ s: "ok", code: 200, d: [{ n: FYERS_SYMBOL, s: "ok", v: {} }] })
    );
    const fyersResult = await fyers.service.read({
      provider: "FYERS",
      component: "quote",
      instruments: [instrument(FYERS_SYMBOL)]
    });
    expect(fyersResult.snapshots).toEqual([]);
    expect(fyersResult.failures).toEqual([
      { canonicalId: `canon|${FYERS_SYMBOL}`, nativeIdentifier: FYERS_SYMBOL, reason: "NO_DATA" }
    ]);
  });

  test("B4: empty canonicalId/nativeIdentifier are surfaced as MALFORMED_RESPONSE, not silently dropped", async () => {
    const { fetch, service } = upstoxHarness(upstoxResponder);
    const result = await service.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [
        { canonicalId: "", nativeIdentifier: UPSTOX_KEY },
        { canonicalId: "canon|ok", nativeIdentifier: "" },
        instrument(UPSTOX_KEY)
      ]
    });

    expect(fetch.calls.length).toBe(1);
    expect(result.snapshots.length).toBe(1);
    expect(result.snapshots[0]!.update.canonicalId).toBe(`canon|${UPSTOX_KEY}`);
    expect(result.failures).toEqual([
      { canonicalId: "", nativeIdentifier: UPSTOX_KEY, reason: "MALFORMED_RESPONSE" },
      { canonicalId: "canon|ok", nativeIdentifier: "", reason: "MALFORMED_RESPONSE" }
    ]);
  });

  test("WP5F: empty-string numeric provider fields are preserved as absent, not zero-filled", async () => {
    const { service } = upstoxHarness(() =>
      json({
        status: "success",
        data: {
          [UPSTOX_KEY]: {
            last_price: "",
            prev_close_price: "  ",
            ohlc: { open: "", high: " ", low: null, close: "", volume: "" },
            average_price: "",
            net_change: "",
            last_trade_time: "",
            oi: "",
            previous_oi: " "
          }
        }
      })
    );
    const result = await service.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [instrument(UPSTOX_KEY)]
    });
    expect(result.snapshots).toEqual([]);
    expect(result.failures).toEqual([
      { canonicalId: `canon|${UPSTOX_KEY}`, nativeIdentifier: UPSTOX_KEY, reason: "NO_DATA" }
    ]);
  });

  test("WP5F: constructor fails closed when catalog is missing", () => {
    expect(
      () =>
        new OnDemandQuoteService({
          credentials: new FakeCredentials("upstox-token"),
          fetchImpl: new FakeFetch(upstoxResponder).handler,
          now: () => NOW
        } as any)
    ).toThrow("ON_DEMAND_CATALOG_REQUIRED");
  });

  test("WP5F: mismatched mapping is rejected with no fetch", async () => {
    const catalog = new FakeCatalog([
      mapping("UPSTOX", UPSTOX_KEY, "canon|DIFFERENT")
    ]);
    const { fetch, service } = upstoxHarness(upstoxResponder);
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [instrument(UPSTOX_KEY, "canon|REQUESTED")]
    });
    expect(result.snapshots).toEqual([]);
    expect(result.failures).toEqual([
      { canonicalId: "canon|REQUESTED", nativeIdentifier: UPSTOX_KEY, reason: "MAPPING_MISMATCH" }
    ]);
    expect(fetch.calls.length).toBe(0);
    expect(catalog.reads).toEqual([{ provider: "UPSTOX", nativeIdentifier: UPSTOX_KEY }]);
  });

  test("WP5F: inactive mapping is rejected with no fetch", async () => {
    const catalog = new FakeCatalog([
      mapping("UPSTOX", UPSTOX_KEY, `canon|${UPSTOX_KEY}`, "INACTIVE")
    ]);
    const { fetch } = upstoxHarness(upstoxResponder);
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [instrument(UPSTOX_KEY)]
    });
    expect(result.snapshots).toEqual([]);
    expect(result.failures).toEqual([
      { canonicalId: `canon|${UPSTOX_KEY}`, nativeIdentifier: UPSTOX_KEY, reason: "MAPPING_INACTIVE" }
    ]);
    expect(fetch.calls.length).toBe(0);
  });

  test("WP5F: missing mapping is rejected with no fetch", async () => {
    const catalog = new FakeCatalog([]);
    const { fetch } = upstoxHarness(upstoxResponder);
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [instrument(UPSTOX_KEY)]
    });
    expect(result.snapshots).toEqual([]);
    expect(result.failures).toEqual([
      { canonicalId: `canon|${UPSTOX_KEY}`, nativeIdentifier: UPSTOX_KEY, reason: "MAPPING_NOT_FOUND" }
    ]);
    expect(fetch.calls.length).toBe(0);
  });

  test("WP5F: valid mapping allows fetch and snapshot is labelled with validated canonical ID", async () => {
    const canonicalId = "v1|NSE|EQ|EQ|CODE:SBIN";
    const catalog = new FakeCatalog([
      mapping("UPSTOX", UPSTOX_KEY, canonicalId, "ACTIVE")
    ]);
    const { fetch } = upstoxHarness(upstoxResponder);
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [{ canonicalId, nativeIdentifier: UPSTOX_KEY }]
    });
    expect(result.failures).toEqual([]);
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]!.update.canonicalId).toBe(canonicalId);
    expect(result.snapshots[0]!.update.provenance.source).toBe(ON_DEMAND_PROVENANCE_SOURCE);
    expect(fetch.calls.length).toBe(1);
  });

  test("WP5F: Upstox ISIN-key response keyed by SEGMENT:NATIVE_SYMBOL resolves via validated mapping hint", async () => {
    const canonicalId = "canon|NSE_EQ|INE585B01010";
    const nativeIdentifier = "NSE_EQ|INE585B01010";
    const catalog = new FakeCatalog([
      {
        provider: "UPSTOX",
        nativeIdentifier,
        canonicalId,
        status: "ACTIVE",
        segment: "NSE_EQ",
        nativeSymbol: "MARUTI"
      }
    ]);
    const { fetch } = upstoxHarness(() =>
      json({
        status: "success",
        data: {
          "NSE_EQ:MARUTI": { last_price: 13765 }
        }
      })
    );
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [{ canonicalId, nativeIdentifier }]
    });
    expect(result.failures).toEqual([]);
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]!.update.canonicalId).toBe(canonicalId);
    expect(result.snapshots[0]!.update.set.ltp?.value).toBe(13765);
    expect(fetch.calls.length).toBe(1);
  });

  test("WP5F: Upstox ISIN-key response without nativeSymbol mapping hint remains NO_DATA", async () => {
    const canonicalId = "canon|NSE_EQ|INE585B01010";
    const nativeIdentifier = "NSE_EQ|INE585B01010";
    const catalog = new FakeCatalog([
      {
        provider: "UPSTOX",
        nativeIdentifier,
        canonicalId,
        status: "ACTIVE",
        segment: "NSE_EQ"
        // nativeSymbol intentionally absent
      }
    ]);
    const { fetch } = upstoxHarness(() =>
      json({
        status: "success",
        data: {
          "NSE_EQ:MARUTI": { last_price: 13765 }
        }
      })
    );
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [{ canonicalId, nativeIdentifier }]
    });
    expect(result.snapshots).toEqual([]);
    expect(result.failures).toEqual([{ canonicalId, nativeIdentifier, reason: "NO_DATA" }]);
    expect(fetch.calls.length).toBe(1);
  });

  test("WP5F: caller-supplied responseKeyHint is ignored; validated mapping hint wins", async () => {
    const canonicalId = "canon|NSE_EQ|INE585B01010";
    const nativeIdentifier = "NSE_EQ|INE585B01010";
    const catalog = new FakeCatalog([
      {
        provider: "UPSTOX",
        nativeIdentifier,
        canonicalId,
        status: "ACTIVE",
        segment: "NSE_EQ",
        nativeSymbol: "MARUTI"
      }
    ]);
    const { fetch } = upstoxHarness(() =>
      json({
        status: "success",
        data: {
          "NSE_EQ:MARUTI": { last_price: 13765 },
          "NSE_EQ:OTHERSYMBOL": { last_price: 1 }
        }
      })
    );
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [{ canonicalId, nativeIdentifier, responseKeyHint: "NSE_EQ:OTHERSYMBOL" } as any]
    });
    expect(result.failures).toEqual([]);
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]!.update.canonicalId).toBe(canonicalId);
    expect(result.snapshots[0]!.update.set.ltp?.value).toBe(13765);
    expect(fetch.calls.length).toBe(1);
  });

  test("WP5F: failure responses never contain responseKeyHint even when caller supplies one", async () => {
    const canonicalId = "canon|NSE_EQ|INE585B01010";
    const nativeIdentifier = "NSE_EQ|INE585B01010";
    const catalog = new FakeCatalog([
      {
        provider: "UPSTOX",
        nativeIdentifier,
        canonicalId,
        status: "ACTIVE",
        segment: "NSE_EQ"
        // nativeSymbol intentionally absent -> NO_DATA
      }
    ]);
    const { fetch } = upstoxHarness(() =>
      json({
        status: "success",
        data: {
          "NSE_EQ:OTHERSYMBOL": { last_price: 1 }
        }
      })
    );
    const svc = new OnDemandQuoteService({
      credentials: new FakeCredentials("upstox-token"),
      catalog: catalog.asRepository(),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    const result = await svc.read({
      provider: "UPSTOX",
      component: "quote",
      instruments: [{ canonicalId, nativeIdentifier, responseKeyHint: "NSE_EQ:OTHERSYMBOL" } as any]
    });
    expect(result.snapshots).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toEqual({ canonicalId, nativeIdentifier, reason: "NO_DATA" });
    expect(Object.keys(result.failures[0]!)).toEqual(["canonicalId", "nativeIdentifier", "reason"]);
    expect("responseKeyHint" in result.failures[0]!).toBe(false);
    expect(fetch.calls.length).toBe(1);
  });
});

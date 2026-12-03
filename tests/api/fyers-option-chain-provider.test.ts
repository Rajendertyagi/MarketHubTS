import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CredentialStore,
  CredentialStoreStatus,
  OptionChainRequest,
  ProviderId,
  ProviderSettings
} from "../../packages/contracts/src/index";
import { AppSettings, openDatabase, SnapshotRepository } from "../../packages/database/src/index";
import {
  OptionChainSnapshotService,
  type OptionChainSnapshotEnvelope
} from "../../packages/market-core/src/index";
import {
  createFyersRestCooldown,
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING,
  FyersHistoricalAdapter,
  FyersOptionChainAdapter,
  type FyersRestCooldown
} from "../../packages/broker-fyers/src/index";
import { FyersOptionChainProvider } from "../../apps/api/src/fyers-option-chain-provider";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY50";
const NATIVE = "NSE:NIFTY50-INDEX";
const EXPIRY = "2026-01-29";
const APP_ID = "A1B2C3";
const TOKEN_A = "token-a";
const TOKEN_B = "token-b";
const CE_TOKEN = "1011270223158568";
const PE_TOKEN = "1011270223158569";
const EXPIRY_EPOCH = "1769644200";
const LATER_EPOCH = "1772073300";

/** Mutable fake credential store — the access token can be rotated between calls. */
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

/** Mutable fake settings store — app id and expiry can change between calls. */
class FakeSettings implements ProviderSettings {
  reads: string[] = [];
  readonly values = new Map<string, string>();
  constructor(seed: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(seed)) this.values.set(k, v);
  }
  async get(key: string): Promise<string | null> {
    this.reads.push(key);
    return this.values.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> { this.values.set(key, value); }
  async delete(key: string): Promise<void> { this.values.delete(key); }
  async all(): Promise<Record<string, string>> { return Object.fromEntries(this.values); }
}

interface FetchCall { url: string; authorization: string | null; }

/** Deterministic fake fetch — captures URL + Authorization, no network. */
class FakeFetch {
  calls: FetchCall[] = [];
  constructor(private readonly responder: (url: string, index: number) => Response) {}
  readonly handler = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = init?.headers as Record<string, string> | undefined;
    this.calls.push({ url: String(url), authorization: headers?.Authorization ?? null });
    return this.responder(String(url), this.calls.length - 1);
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", ...headers }
  });
}

function expiryData(entries: Array<{ date: string; expiry: string }>) {
  return entries.map((e) => ({ date: e.date, expiry: e.expiry }));
}

const EXPIRIES = [
  { date: "29-01-2026", expiry: EXPIRY_EPOCH },
  { date: "26-02-2026", expiry: LATER_EPOCH }
];

/** Full documented response: every provider-specific field is present. */
function fullChain(): unknown {
  return {
    s: "ok", code: 200, message: "",
    data: {
      callOi: 100, putOi: 200,
      expiryData: expiryData(EXPIRIES),
      indiavixData: { ltp: 10.5 },
      optionsChain: [
        {
          strike_price: -1, option_type: "", ltp: 25000, symbol: NATIVE,
          fp: 24990, fpch: 10, fpchp: 0.04
        },
        {
          strike_price: 25000, option_type: "CE", fyToken: CE_TOKEN,
          ltp: 100, oi: 500, volume: 10, bid: 99, ask: 101,
          oich: 25, oichp: 5.25, prev_oi: 475, ltpch: 2, ltpchp: 2.04,
          greeks: { delta: 0.5, gamma: 0.001, theta: -2, vega: 1, iv: 18 }
        },
        {
          strike_price: 25000, option_type: "PE", fyToken: PE_TOKEN,
          ltp: 0, oi: 0, volume: 0, bid: 0, ask: 0,
          oich: 0, oichp: 0, prev_oi: 0, ltpch: 0, ltpchp: 0,
          greeks: { delta: null, gamma: null, theta: null, vega: null, iv: null }
        }
      ]
    }
  };
}

function request(overrides: Partial<OptionChainRequest> = {}): OptionChainRequest {
  return {
    underlyingCanonicalId: CANON, expiryDate: EXPIRY,
    provider: "FYERS", nativeIdentifier: NATIVE, ...overrides
  };
}

function fakeCatalog() {
  return {
    async getMapping(provider: string, nativeIdentifier: string) {
      return provider === "FYERS" && nativeIdentifier === NATIVE
        ? { provider: "FYERS", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }
        : null;
    },
    async getCurrentMapping(provider: string, nativeIdentifier: string) {
      return provider === "FYERS" && nativeIdentifier === NATIVE
        ? { provider: "FYERS", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }
        : null;
    },
    async listMappingsByCanonicalId(canonicalId: string) {
      return canonicalId === CANON
        ? [{ provider: "FYERS", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }]
        : [];
    },
    async getInstrumentByCanonicalId(canonicalId: string) {
      return canonicalId === CANON
        ? {
            canonicalId: CANON, identityKey: CANON, identityVersion: 1,
            exchange: "NSE", segment: "INDEX", marketType: "INDEX",
            instrumentCategory: "INDEX", canonicalSymbol: "NIFTY50",
            displayName: "NIFTY 50", tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
          }
        : null;
    }
  } as any;
}

function paramsOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

function harness(opts: {
  appId?: string | null;
  token?: string | null;
  expiry?: string | null;
  responder?: (url: string, index: number) => Response;
  now?: number;
  cooldown?: FyersRestCooldown;
} = {}) {
  const clock = { now: opts.now ?? NOW };
  const credentials = new FakeCredentials(opts.token === undefined ? TOKEN_A : opts.token);
  const settings = new FakeSettings();
  const appId = opts.appId === undefined ? APP_ID : opts.appId;
  if (appId !== null) settings.values.set(FYERS_APP_ID_SETTING, appId);
  if (opts.expiry !== undefined && opts.expiry !== null) settings.values.set(FYERS_EXPIRY_SETTING, opts.expiry);
  const fetch = new FakeFetch(opts.responder ?? (() => json(fullChain())));
  const provider = new FyersOptionChainProvider({
    credentials, settings, fetchImpl: fetch.handler, now: () => clock.now,
    ...(opts.cooldown ? { cooldown: opts.cooldown } : {})
  });
  return { credentials, settings, fetch, provider, clock };
}

type Extensions = {
  callOi: unknown; putOi: unknown; expiryData: unknown; indiavixData: unknown;
  contracts: Record<string, Record<string, unknown>>;
  chain: Record<string, unknown>;
};

describe("FyersOptionChainProvider (WP5D request-time credential + field preservation)", () => {
  test("implements OptionChainProvider with fixed id FYERS", () => {
    const { provider } = harness();
    expect(provider.id).toBe("FYERS");
  });

  test("reads app_id from settings and access_token from credentials at request time on every call", async () => {
    const { credentials, settings, provider } = harness();
    await provider.fetchOptionChain(request());
    await provider.fetchOptionChain(request());
    expect(credentials.reads).toEqual([
      { provider: "FYERS", name: FYERS_ACCESS_TOKEN_CREDENTIAL },
      { provider: "FYERS", name: FYERS_ACCESS_TOKEN_CREDENTIAL }
    ]);
    expect(settings.reads.filter((k) => k === FYERS_APP_ID_SETTING)).toHaveLength(2);
    expect(settings.reads.filter((k) => k === FYERS_EXPIRY_SETTING)).toHaveLength(2);
  });

  test("missing/empty app_id or access_token fails closed with a value-free error and no fetch", async () => {
    for (const appId of [null, "", "   "]) {
      const { fetch, provider } = harness({ appId });
      let message = "";
      try { await provider.fetchOptionChain(request()); } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("FYERS_AUTH_REQUIRED");
      expect(message).not.toContain(TOKEN_A);
      expect(message).not.toContain(APP_ID);
      expect(fetch.calls.length).toBe(0);
    }
    for (const token of [null, "", "   "]) {
      const { fetch, provider } = harness({ token });
      let message = "";
      try { await provider.fetchOptionChain(request()); } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("FYERS_AUTH_REQUIRED");
      expect(message).not.toContain(TOKEN_A);
      expect(fetch.calls.length).toBe(0);
    }
  });

  test("token rotation between calls is honored (new app_id:access_token used on next call)", async () => {
    const { credentials, settings, fetch, provider } = harness({ token: TOKEN_A });
    await provider.fetchOptionChain(request());
    expect(fetch.calls[0]!.authorization).toBe(`${APP_ID}:${TOKEN_A}`);

    credentials.setToken(TOKEN_B);
    await provider.fetchOptionChain(request());
    expect(fetch.calls[2]!.authorization).toBe(`${APP_ID}:${TOKEN_B}`);

    settings.values.set(FYERS_APP_ID_SETTING, "NEWAPP");
    await provider.fetchOptionChain(request());
    expect(fetch.calls[4]!.authorization).toBe(`NEWAPP:${TOKEN_B}`);
    expect(credentials.reads.length).toBe(3); // re-read on every call
    expect(settings.reads.filter((k) => k === FYERS_APP_ID_SETTING).length).toBe(3);
  });

  test("exact-expiry selection: discovery then exact epoch timestamp, strikecount=50, greeks=1", async () => {
    const { fetch, provider } = harness();
    const envelope = await provider.fetchOptionChain(request());

    expect(fetch.calls.length).toBe(2); // discovery + selection
    const discovery = paramsOf(fetch.calls[0]!.url);
    expect(discovery.get("timestamp")).toBe("");
    expect(discovery.get("symbol")).toBe(NATIVE);
    const selection = paramsOf(fetch.calls[1]!.url);
    expect(selection.get("timestamp")).toBe(EXPIRY_EPOCH);
    expect(selection.get("strikecount")).toBe("50");
    expect(selection.get("greeks")).toBe("1");
    expect(selection.get("symbol")).toBe(NATIVE);
    expect(fetch.calls[1]!.authorization).toBe(`${APP_ID}:${TOKEN_A}`);
    expect(envelope.expiryDate).toBe(EXPIRY);
  });

  test("a later exact expiry is selected by its epoch, never by array position or expiry_flag", async () => {
    const { fetch, provider } = harness();
    await provider.fetchOptionChain(request({ expiryDate: "2026-02-26" }));
    expect(fetch.calls.length).toBe(2);
    expect(paramsOf(fetch.calls[1]!.url).get("timestamp")).toBe(LATER_EPOCH);
  });

  test("canonical field mapping is unchanged vs the direct adapter", async () => {
    const { provider } = harness();
    const wrapped = await provider.fetchOptionChain(request());

    const directFetch = new FakeFetch(() => json(fullChain()));
    const direct = new FyersOptionChainAdapter({
      token: `${APP_ID}:${TOKEN_A}`, fetchImpl: directFetch.handler, now: () => NOW
    });
    const baseline = await direct.fetchOptionChain(request());

    expect(wrapped.strikes).toEqual(baseline.strikes);
    expect(wrapped.underlyingLtp).toBe(baseline.underlyingLtp);
    expect(wrapped.observationTimestamp).toBe(baseline.observationTimestamp);
    expect(wrapped.capturedAt).toBe(baseline.capturedAt);
    expect(wrapped.underlyingCanonicalId).toBe(CANON);
    expect(wrapped.expiryDate).toBe(EXPIRY);

    const ce = wrapped.strikes.find((s) => s.optionType === "CE")!;
    expect(ce.ltp).toBe(100);
    expect(ce.oi).toBe(500);
    expect(ce.volume).toBe(10);
    expect(ce.bid).toBe(99);
    expect(ce.ask).toBe(101);
    expect(ce.iv).toBe(18);
    expect(ce.greeks).toEqual({ delta: 0.5, gamma: 0.001, theta: -2, vega: 1 });
    const pe = wrapped.strikes.find((s) => s.optionType === "PE")!;
    expect(pe.ltp).toBe(0); // valid zero preserved, not treated as missing
    expect(pe.oi).toBe(0);
    expect(pe.greeks!.delta).toBeNull(); // explicit provider null preserved
  });

  test("per-contract providerExtensions preserve every documented dropped field", async () => {
    const { provider } = harness();
    const envelope = await provider.fetchOptionChain(request());
    const ext = envelope.providerExtensions as Extensions;

    // Existing chain-level bucket from the adapter is kept verbatim.
    expect(ext.callOi).toBe(100);
    expect(ext.putOi).toBe(200);
    expect(ext.expiryData).toEqual(expiryData(EXPIRIES));
    expect(ext.indiavixData).toEqual({ ltp: 10.5 });

    expect(ext.contracts[CE_TOKEN]).toEqual({
      provider: "FYERS", oiChange: 25, oiChangePct: 5.25,
      prevOi: 475, ltpChange: 2, ltpChangePct: 2.04
    });
    expect(ext.contracts[PE_TOKEN]).toEqual({
      provider: "FYERS", oiChange: 0, oiChangePct: 0,
      prevOi: 0, ltpChange: 0, ltpChangePct: 0
    });
    expect(ext.chain).toEqual({
      provider: "FYERS", futuresPrice: 24990, futuresChange: 10, futuresChangePct: 0.04
    });
  });

  test("null/missing field semantics: absent stays absent, explicit null stays null, no zero-fill", async () => {
    const payload = {
      s: "ok", code: 200,
      data: {
        callOi: null, putOi: 0, expiryData: expiryData(EXPIRIES), indiavixData: null,
        optionsChain: [
          { strike_price: -1, option_type: "", ltp: 25000, fp: null }, // fpch/fpchp absent
          {
            strike_price: 25000, option_type: "CE", fyToken: CE_TOKEN,
            ltp: 100, oi: 500,
            oich: null, prev_oi: null, ltpch: null,
            // oichp and ltpchp absent
            greeks: { delta: null, gamma: 0.001, theta: -2, vega: 1, iv: 18 }
          }
        ]
      }
    };
    const { provider } = harness({ responder: () => json(payload) });
    const envelope = await provider.fetchOptionChain(request());
    const ext = envelope.providerExtensions as Extensions;
    const ce = ext.contracts[CE_TOKEN]!;

    expect("oiChange" in ce).toBe(true);
    expect(ce.oiChange).toBeNull(); // explicit provider null preserved
    expect("prevOi" in ce).toBe(true);
    expect(ce.prevOi).toBeNull();
    expect("ltpChange" in ce).toBe(true);
    expect(ce.ltpChange).toBeNull();
    expect("oiChangePct" in ce).toBe(false); // absent key stays absent
    expect("ltpChangePct" in ce).toBe(false);
    expect("futuresPrice" in ext.chain).toBe(true);
    expect(ext.chain.futuresPrice).toBeNull();
    expect("futuresChange" in ext.chain).toBe(false);
    expect(ext.callOi).toBeNull(); // adapter's chain-level null preserved

    // Canonical Greek semantics from the adapter are untouched.
    const strike = envelope.strikes.find((s) => s.optionType === "CE")!;
    expect(strike.greeks!.delta).toBeNull();
    expect(strike.greeks!.gamma).toBe(0.001);
  });

  test("deterministic fallback key retains fields when fyToken is absent", async () => {
    const payload = {
      s: "ok", code: 200,
      data: {
        expiryData: expiryData(EXPIRIES),
        optionsChain: [
          { strike_price: -1, option_type: "", ltp: 25000 },
          { strike_price: 25000, option_type: "CE", ltp: 100, oich: 7, prev_oi: 6 }
        ]
      }
    };
    const { provider } = harness({ responder: () => json(payload) });
    const envelope = await provider.fetchOptionChain(request());
    const ext = envelope.providerExtensions as Extensions;
    expect(ext.contracts["strike:25000:CE"]).toEqual({
      provider: "FYERS", oiChange: 7, prevOi: 6
    });
  });

  test("malformed or ambiguous expiry metadata is rejected before an envelope is returned", async () => {
    const malformed = [
      { s: "ok", data: { optionsChain: [] } }, // no expiryData
      { s: "ok", data: { expiryData: [{ date: "bad" }], optionsChain: [] } }, // missing epoch
      { s: "ok", data: { expiryData: "not-an-array", optionsChain: [] } }
    ];
    for (const payload of malformed) {
      const { provider } = harness({ responder: () => json(payload) });
      await expect(provider.fetchOptionChain(request())).rejects.toThrow(/EXPIRY|MALFORMED/);
    }

    // Ambiguous: two entries for the exact requested date.
    const ambiguous = {
      s: "ok", code: 200,
      data: {
        expiryData: [
          { date: "29-01-2026", expiry: EXPIRY_EPOCH },
          { date: "29-01-2026", expiry: "1769644300" }
        ],
        optionsChain: []
      }
    };
    const { provider } = harness({ responder: () => json(ambiguous) });
    await expect(provider.fetchOptionChain(request())).rejects.toThrow("EXPIRY_AMBIGUOUS");
  });

  test("shared cooldown is preserved with an injected instance across calls and token rotation", async () => {
    const cooldown = createFyersRestCooldown();
    const { credentials, fetch, provider, clock } = harness({
      cooldown, responder: () => json({}, 429, { "retry-after": "5" })
    });
    await expect(provider.fetchOptionChain(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(fetch.calls.length).toBe(1);
    expect(cooldown.dataApi.notBeforeMs).toBe(clock.now + 5000);
    expect(provider.getCooldown().dataApi.notBeforeMs).toBe(clock.now + 5000);

    // A rotated token constructs a fresh adapter but reuses the SAME cooldown,
    // so the account/category block is not bypassed.
    credentials.setToken(TOKEN_B);
    await expect(provider.fetchOptionChain(request())).rejects.toThrow("FYERS_DATA_API_COOLDOWN");
    expect(fetch.calls.length).toBe(1); // no second network call while blocked

    clock.now = NOW + 6000;
    fetch.calls.length = 0;
    (fetch as unknown as { responder: (u: string, i: number) => Response }).responder = () => json(fullChain());
    const envelope = await provider.fetchOptionChain(request());
    expect(envelope.strikes.length).toBe(2);
  });

  test("shared cooldown blocks the history adapter too (cross-adapter account/category state)", async () => {
    const cooldown = createFyersRestCooldown();
    const { fetch, provider } = harness({
      cooldown, responder: () => json({}, 429, { "retry-after": "5" })
    });
    await expect(provider.fetchOptionChain(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");

    const history = new FyersHistoricalAdapter({
      token: `${APP_ID}:${TOKEN_A}`, cooldown, fetchImpl: fetch.handler, now: () => NOW
    });
    await expect(history.fetchCandles({
      canonicalId: CANON, interval: "1D",
      fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-05T00:00:00Z"),
      nativeIdentifier: NATIVE
    })).rejects.toThrow("FYERS_DATA_API_COOLDOWN");
    // The history adapter was blocked before making any network call.
    expect(fetch.calls.length).toBe(1);
  });

  test("daily 06:30 IST expiry is handled honestly: known past expiry fails closed, future/unknown proceed", async () => {
    const past = harness({ expiry: new Date(NOW - 1000).toISOString() });
    let message = "";
    try { await past.provider.fetchOptionChain(request()); } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("FYERS_TOKEN_EXPIRED");
    expect(message).not.toContain(TOKEN_A);
    expect(past.fetch.calls.length).toBe(0); // no network call, no silent retry

    const future = harness({ expiry: new Date(NOW + 60 * 60 * 1000).toISOString() });
    const futureEnvelope = await future.provider.fetchOptionChain(request());
    expect(futureEnvelope.strikes.length).toBe(2);
    expect(future.fetch.calls.length).toBe(2);

    // Unknown expiry is not invented — proceed honestly and let the adapter
    // surface any provider-level auth error.
    const unknown = harness();
    const unknownEnvelope = await unknown.provider.fetchOptionChain(request());
    expect(unknownEnvelope.strikes.length).toBe(2);
  });

  test("no fabricated chain on malformed 200, 403, 429 or missing-credential error paths", async () => {
    const scenarios: Array<{
      appId?: string | null; token?: string | null; responder: () => Response;
    }> = [
      { responder: () => json({ unexpected: true }) },
      { responder: () => json({}, 403) },
      { responder: () => json({}, 429, { "retry-after": "5" }) },
      { token: null, responder: () => json(fullChain()) },
      { appId: null, responder: () => json(fullChain()) }
    ];
    for (const scenario of scenarios) {
      const { provider } = harness(scenario);
      let envelope: OptionChainSnapshotEnvelope | null = null;
      try { envelope = await provider.fetchOptionChain(request()); } catch {
        // Thrown errors are the expected fail-closed path; no envelope is produced.
      }
      expect(envelope).toBeNull();
    }
  });

  test("two concurrent requests with different expiries get their own extensions (no cross-attribution, no spurious capture-missing)", async () => {
    const expiryA = EXPIRY;
    const expiryB = "2026-02-26";
    const bodyFor = (expiryEpoch: string, oiChange: number, prevOi: number, futuresPrice: number) => ({
      s: "ok", code: 200, message: "",
      data: {
        callOi: 100, putOi: 200,
        expiryData: expiryData(EXPIRIES),
        indiavixData: { ltp: 10.5 },
        optionsChain: [
          { strike_price: -1, option_type: "", ltp: 25000, symbol: NATIVE, fp: futuresPrice, fpch: 1, fpchp: 0.01 },
          {
            strike_price: 25000, option_type: "CE", fyToken: CE_TOKEN,
            ltp: 100, oi: 500, volume: 10, bid: 99, ask: 101,
            oich: oiChange, oichp: 5.25, prev_oi: prevOi, ltpch: 2, ltpchp: 2.04,
            greeks: { delta: 0.5, gamma: 0.001, theta: -2, vega: 1, iv: 18 }
          }
        ]
      }
    });

    // Gate A at response.json() — after capturingFetch has written A's capture
    // (clone().json()) but before the adapter returns and the wrapper reads it.
    // This creates the interleaving window the original buggy shared-capturedBody
    // implementation was vulnerable to: A writes capture, B overwrites/completes,
    // A resumes and reads B's capture (or sees capture missing). With the
    // mutex+per-call-slot fix, B cannot run while A holds the lock, so both get
    // their own extensions.
    let releaseAJson!: () => void;
    const aJsonGate = new Promise<void>((resolve) => { releaseAJson = resolve; });
    let aJsonCalledResolve!: () => void;
    const aJsonCalled = new Promise<void>((resolve) => { aJsonCalledResolve = resolve; });
    let bFetchCalledResolve!: () => void;
    const bFetchCalled = new Promise<void>((resolve) => { bFetchCalledResolve = resolve; });

    const fetch = new FakeFetch(async (url) => {
      const u = new URL(url);
      const timestamp = u.searchParams.get("timestamp") ?? "";
      // Discovery: return both expiries so either request can resolve.
      if (timestamp === "") {
        return json(bodyFor(EXPIRY_EPOCH, 25, 475, 24990));
      }
      const isA = timestamp === EXPIRY_EPOCH;
      const resp = json(bodyFor(timestamp, isA ? 25 : 999, isA ? 475 : 888, isA ? 24990 : 11111));
      if (isA) {
        const originalJson = resp.json.bind(resp);
        let parsed: unknown;
        Object.defineProperty(resp, "json", {
          configurable: true,
          value: async () => {
            parsed ??= await originalJson();
            aJsonCalledResolve();
            await aJsonGate;
            return parsed;
          }
        });
      } else {
        bFetchCalledResolve();
      }
      return resp;
    });
    const credentials = new FakeCredentials(TOKEN_A);
    const settings = new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID });
    const provider = new FyersOptionChainProvider({
      credentials, settings, fetchImpl: fetch.handler, now: () => NOW
    });

    const pA = provider.fetchOptionChain(request({ expiryDate: expiryA }));
    const pB = provider.fetchOptionChain(request({ expiryDate: expiryB }));

    await aJsonCalled;
    // In the buggy no-mutex/shared-capture case, B can run while A is stalled at
    // json() and overwrite the shared capture before A reads it. Give B a bounded
    // chance to complete; in the correct mutex case B is blocked on the lock and
    // this timeout simply elapses before we release A.
    const bRanWhileAStalled = await Promise.race([
      bFetchCalled.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))
    ]);
    if (bRanWhileAStalled) {
      // Let B finish writing/reading in the buggy interleaving before A resumes.
      await Promise.race([pB, new Promise<void>((resolve) => setTimeout(resolve, 50))]);
    }
    releaseAJson();

    const [a, b] = await Promise.all([pA, pB]);
    const extA = a.providerExtensions as Extensions;
    const extB = b.providerExtensions as Extensions;

    expect(a.expiryDate).toBe(expiryA);
    expect(b.expiryDate).toBe(expiryB);
    expect(extA.contracts[CE_TOKEN]!.oiChange).toBe(25);
    expect(extA.contracts[CE_TOKEN]!.prevOi).toBe(475);
    expect(extA.chain.futuresPrice).toBe(24990);
    expect(extB.contracts[CE_TOKEN]!.oiChange).toBe(999);
    expect(extB.contracts[CE_TOKEN]!.prevOi).toBe(888);
    expect(extB.chain.futuresPrice).toBe(11111);
    // No cross-attribution: A must not have B's values and vice versa.
    expect(extA.contracts[CE_TOKEN]!.oiChange).not.toBe(999);
    expect(extB.contracts[CE_TOKEN]!.oiChange).not.toBe(25);
  });

  test("persists via SnapshotRepository through OptionChainSnapshotService with full extensions in envelope_json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5d-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const snapshots = new SnapshotRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const fetch = new FakeFetch(() => json(fullChain()));
      const provider = new FyersOptionChainProvider({
        credentials: new FakeCredentials(TOKEN_A),
        settings: new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID }),
        fetchImpl: fetch.handler, now: () => NOW
      });
      const service = new OptionChainSnapshotService({
        snapshots, settings, providers: [provider], catalog: fakeCatalog(), now: () => NOW
      });

      const result = await service.captureOnDemand(request());
      expect(result.error).toBeNull();
      expect(result.snapshot).not.toBeNull();
      expect(result.snapshot!.provider).toBe("FYERS");
      expect(result.snapshot!.configId).toBeNull(); // on-demand never touches capture config
      expect(result.snapshot!.provenance).toEqual({
        source: "provider-rest", provider: "FYERS", receivedAt: new Date(NOW).toISOString(),
        notes: "REST retrieval; not a streaming observation"
      });

      const reloaded = service.getSnapshot(result.snapshot!.id)!;
      expect(reloaded.envelope.strikes).toEqual(result.snapshot!.envelope.strikes);
      expect(reloaded.envelope.providerExtensions).toEqual(result.snapshot!.envelope.providerExtensions);
      const ext = reloaded.envelope.providerExtensions as Extensions;
      expect(ext.contracts[CE_TOKEN]!.oiChange).toBe(25);
      expect(ext.contracts[CE_TOKEN]!.oiChangePct).toBe(5.25);
      expect(ext.contracts[CE_TOKEN]!.prevOi).toBe(475);
      expect(ext.contracts[CE_TOKEN]!.ltpChange).toBe(2);
      expect(ext.contracts[CE_TOKEN]!.ltpChangePct).toBe(2.04);
      expect(ext.chain.futuresPrice).toBe(24990);
      expect(ext.chain.futuresChange).toBe(10);
      expect(ext.chain.futuresChangePct).toBe(0.04);
      expect(ext.callOi).toBe(100);

      // Raw persisted column retains the full map — no new DB structure needed.
      const row = handle.sqlite.query("SELECT envelope_json FROM option_chain_snapshots WHERE id = ?")
        .get(result.snapshot!.id) as { envelope_json: string } | null;
      expect(row).not.toBeNull();
      const raw = JSON.parse(row!.envelope_json) as OptionChainSnapshotEnvelope;
      expect(raw.providerExtensions).toEqual(reloaded.envelope.providerExtensions);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });

  test("service reports missing app_id/token auth failure honestly and stores no snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5d-auth-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const snapshots = new SnapshotRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const fetch = new FakeFetch(() => json(fullChain()));
      const provider = new FyersOptionChainProvider({
        credentials: new FakeCredentials(null),
        settings: new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID }),
        fetchImpl: fetch.handler, now: () => NOW
      });
      const service = new OptionChainSnapshotService({
        snapshots, settings, providers: [provider], catalog: fakeCatalog(), now: () => NOW
      });
      const result = await service.captureOnDemand(request());
      expect(result.snapshot).toBeNull();
      expect(result.error).toContain("FYERS_AUTH_REQUIRED");
      expect(fetch.calls.length).toBe(0);
      expect(service.listSnapshots().length).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });
});

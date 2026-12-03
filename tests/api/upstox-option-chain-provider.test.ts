import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CredentialStore,
  CredentialStoreStatus,
  OptionChainRequest,
  ProviderId
} from "../../packages/contracts/src/index";
import { AppSettings, openDatabase, SnapshotRepository } from "../../packages/database/src/index";
import {
  OptionChainSnapshotService,
  type OptionChainSnapshotEnvelope
} from "../../packages/market-core/src/index";
import { UpstoxOptionChainAdapter } from "../../packages/broker-upstox/src/index";
import { UpstoxOptionChainProvider } from "../../apps/api/src/upstox-option-chain-provider";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY50";
const NATIVE = "NSE_INDEX|Nifty 50";
const EXPIRY = "2026-01-29";
const CE_KEY = "NSE_FO|1";
const PE_KEY = "NSE_FO|2";

/** Mutable fake credential store — the value can be rotated between calls. */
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

interface FetchCall { url: string; authorization: string | null; }

/** Deterministic fake fetch — captures URL + Authorization, no network. */
class FakeFetch {
  calls: FetchCall[] = [];
  constructor(private readonly responder: (url: string, index: number) => Response | Promise<Response>) {}
  readonly handler = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = init?.headers as Record<string, string> | undefined;
    this.calls.push({ url: String(url), authorization: headers?.Authorization ?? null });
    return await this.responder(String(url), this.calls.length - 1);
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", ...headers }
  });
}

/** Full documented response: every provider-specific field is present. */
function fullChain(): unknown {
  return {
    status: "success",
    data: [{
      expiry: EXPIRY, pcr: 1.1, strike_price: 25000,
      underlying_key: NATIVE, underlying_spot_price: 25010,
      call_options: {
        instrument_key: CE_KEY,
        market_data: {
          ltp: 100, volume: 10, oi: 500, close_price: 99,
          bid_price: 99, bid_qty: 1, ask_price: 101, ask_qty: 2, prev_oi: 400
        },
        option_greeks: { vega: 1, theta: -2, gamma: 0.001, delta: 0.5, iv: 18, pop: 40 }
      },
      put_options: {
        instrument_key: PE_KEY,
        market_data: {
          ltp: 0, volume: 0, oi: 0, close_price: 0,
          bid_price: 0, bid_qty: 0, ask_price: 0, ask_qty: 0, prev_oi: 0
        },
        option_greeks: { vega: 0, theta: 0, gamma: 0, delta: 0, iv: 0, pop: 0 }
      }
    }]
  };
}

function request(overrides: Partial<OptionChainRequest> = {}): OptionChainRequest {
  return {
    underlyingCanonicalId: CANON, expiryDate: EXPIRY,
    provider: "UPSTOX", nativeIdentifier: NATIVE, ...overrides
  };
}

function fakeCatalog() {
  return {
    async getMapping(provider: string, nativeIdentifier: string) {
      return provider === "UPSTOX" && nativeIdentifier === NATIVE
        ? { provider: "UPSTOX", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }
        : null;
    },
    async getCurrentMapping(provider: string, nativeIdentifier: string) {
      return provider === "UPSTOX" && nativeIdentifier === NATIVE
        ? { provider: "UPSTOX", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }
        : null;
    },
    async listMappingsByCanonicalId(canonicalId: string) {
      return canonicalId === CANON
        ? [{ provider: "UPSTOX", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }]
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

function harness(opts: {
  token?: string | null;
  responder?: (url: string, index: number) => Response;
  now?: number;
} = {}) {
  const clock = { now: opts.now ?? NOW };
  const credentials = new FakeCredentials(opts.token === undefined ? "token-a" : opts.token);
  const fetch = new FakeFetch(opts.responder ?? (() => json(fullChain())));
  const provider = new UpstoxOptionChainProvider({
    credentials, fetchImpl: fetch.handler, now: () => clock.now
  });
  return { credentials, fetch, provider, clock };
}

describe("UpstoxOptionChainProvider (WP5C request-time credential + field preservation)", () => {
  test("implements OptionChainProvider with fixed id UPSTOX", () => {
    const { provider } = harness();
    expect(provider.id).toBe("UPSTOX");
  });

  test("reads the credential store at request time on every call (provider + credential name)", async () => {
    const { credentials, provider } = harness();
    await provider.fetchOptionChain(request());
    await provider.fetchOptionChain(request());
    expect(credentials.reads).toEqual([
      { provider: "UPSTOX", name: "analytics_token" },
      { provider: "UPSTOX", name: "analytics_token" }
    ]);
  });

  test("missing/empty token fails closed with a value-free auth-needed error and no fetch", async () => {
    for (const token of [null, "", "   "]) {
      const { fetch, provider } = harness({ token });
      let message = "";
      try {
        await provider.fetchOptionChain(request());
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("UPSTOX_AUTH_REQUIRED");
      expect(message).not.toContain("token-a"); // never leak a credential value
      expect(fetch.calls.length).toBe(0);
    }
  });

  test("token rotation between calls is honored (new token used on next call)", async () => {
    const { credentials, fetch, provider } = harness({ token: "token-a" });
    await provider.fetchOptionChain(request());
    expect(fetch.calls[0]!.authorization).toBe("Bearer token-a");

    credentials.setToken("token-b");
    await provider.fetchOptionChain(request());
    expect(fetch.calls[1]!.authorization).toBe("Bearer token-b");
    expect(fetch.calls[1]!.authorization).not.toBe(fetch.calls[0]!.authorization);
    expect(credentials.reads.length).toBe(2); // re-read on every call
  });

  test("canonical field mapping is unchanged vs the direct adapter (ltp/oi/volume/bid/ask/iv/Greeks)", async () => {
    const { fetch, provider } = harness();
    const wrapped = await provider.fetchOptionChain(request());

    const direct = new UpstoxOptionChainAdapter({
      token: "token-a", fetchImpl: fetch.handler, now: () => NOW
    });
    const baseline = await direct.fetchOptionChain(request());

    expect(wrapped.strikes).toEqual(baseline.strikes);
    expect(wrapped.underlyingLtp).toBe(baseline.underlyingLtp);
    expect(wrapped.observationTimestamp).toBe(baseline.observationTimestamp);
    expect(wrapped.capturedAt).toBe(baseline.capturedAt);
    expect(wrapped.underlyingCanonicalId).toBe(CANON);
    expect(wrapped.expiryDate).toBe(EXPIRY);

    // Spot-check the canonical values the adapter is responsible for.
    const ce = wrapped.strikes.find((s) => s.optionType === "CE")!;
    expect(ce.ltp).toBe(100);
    expect(ce.oi).toBe(500);
    expect(ce.volume).toBe(10);
    expect(ce.bid).toBe(99);
    expect(ce.ask).toBe(101);
    expect(ce.iv).toBe(18);
    expect(ce.greeks).toEqual({ vega: 1, theta: -2, gamma: 0.001, delta: 0.5 });
    const pe = wrapped.strikes.find((s) => s.optionType === "PE")!;
    expect(pe.ltp).toBe(0); // valid zero preserved, not treated as missing
    expect(pe.oi).toBe(0);
  });

  test("per-contract providerExtensions preserve every documented dropped field", async () => {
    const { provider } = harness();
    const envelope = await provider.fetchOptionChain(request());
    const ext = envelope.providerExtensions as {
      contracts: Record<string, Record<string, unknown>>;
      chain: Record<string, unknown>;
    };

    expect(ext.contracts[CE_KEY]).toEqual({
      provider: "UPSTOX", prevOi: 400, closePrice: 99, bidQty: 1, askQty: 2, pop: 40
    });
    expect(ext.contracts[PE_KEY]).toEqual({
      provider: "UPSTOX", prevOi: 0, closePrice: 0, bidQty: 0, askQty: 0, pop: 0
    });
    expect(ext.chain).toEqual({ provider: "UPSTOX", pcr: 1.1 });
  });

  test("null/missing field semantics: absent stays absent, explicit null stays null, no zero-fill", async () => {
    const payload = {
      status: "success",
      data: [{
        expiry: EXPIRY, pcr: null, strike_price: 25000, underlying_key: NATIVE,
        call_options: {
          instrument_key: CE_KEY,
          market_data: { ltp: 100, prev_oi: null, bid_qty: null },
          // close_price and ask_qty absent; pop explicitly null; delta absent, gamma null
          option_greeks: { gamma: null, theta: -2, vega: 1, pop: null }
        }
      }]
    };
    const { provider } = harness({ responder: () => json(payload) });
    const envelope = await provider.fetchOptionChain(request());
    const ext = envelope.providerExtensions as {
      contracts: Record<string, Record<string, unknown>>;
      chain: Record<string, unknown>;
    };
    const ce = ext.contracts[CE_KEY]!;

    expect("prevOi" in ce).toBe(true);
    expect(ce.prevOi).toBeNull(); // explicit provider null preserved
    expect("bidQty" in ce).toBe(true);
    expect(ce.bidQty).toBeNull();
    expect("closePrice" in ce).toBe(false); // absent key stays absent
    expect("askQty" in ce).toBe(false);
    expect("pop" in ce).toBe(true);
    expect(ce.pop).toBeNull();
    expect(ext.chain.pcr).toBeNull(); // explicit chain-level null preserved

    // Canonical Greek semantics from the adapter are untouched.
    const strike = envelope.strikes.find((s) => s.optionType === "CE")!;
    expect("delta" in strike.greeks!).toBe(false);
    expect(strike.greeks!.gamma).toBeNull();
    expect(strike.greeks!.theta).toBe(-2);
  });

  test("expiry and underlying mismatch are rejected before an envelope is returned", async () => {
    const badExpiry = {
      status: "success",
      data: [{ expiry: "2026-02-05", pcr: 1, strike_price: 25000, underlying_key: NATIVE, call_options: { instrument_key: CE_KEY, market_data: { ltp: 1 } } }]
    };
    const badUnderlying = {
      status: "success",
      data: [{ expiry: EXPIRY, pcr: 1, strike_price: 25000, underlying_key: "NSE_INDEX|BANKNIFTY", call_options: { instrument_key: CE_KEY, market_data: { ltp: 1 } } }]
    };
    for (const [payload, expected] of [
      [badExpiry, "UPSTOX_EXPIRY_MISMATCH"],
      [badUnderlying, "UPSTOX_UNDERLYING_MISMATCH"]
    ] as const) {
      const { provider } = harness({ responder: () => json(payload) });
      await expect(provider.fetchOptionChain(request())).rejects.toThrow(expected);
    }
  });

  test("no fabricated chain on malformed 200, 403, 429 or missing-token error paths", async () => {
    const scenarios: Array<{ token: string | null; responder: () => Response }> = [
      { token: "token-a", responder: () => json({ unexpected: true }) },
      { token: "token-a", responder: () => json({}, 403) },
      { token: "token-a", responder: () => json({}, 429, { "retry-after": "5" }) },
      { token: null, responder: () => json(fullChain()) }
    ];
    for (const scenario of scenarios) {
      const { provider } = harness({ token: scenario.token, responder: scenario.responder });
      let envelope: OptionChainSnapshotEnvelope | null = null;
      try {
        envelope = await provider.fetchOptionChain(request());
      } catch {
        // Thrown errors are the expected fail-closed path; no envelope is produced.
      }
      expect(envelope).toBeNull();
    }
  });

  test("scoped cooldown is preserved across same-token calls", async () => {
    const { fetch, provider, clock } = harness({
      responder: () => json({}, 429, { "retry-after": "5" })
    });
    await expect(provider.fetchOptionChain(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(fetch.calls.length).toBe(1);

    // Same token -> cached adapter -> its scoped cooldown blocks the next call.
    await expect(provider.fetchOptionChain(request())).rejects.toThrow("COOLDOWN");
    expect(fetch.calls.length).toBe(1); // no second network call while blocked

    clock.now = NOW + 6000;
    fetch.calls.length = 0;
    (fetch as unknown as { responder: (u: string, i: number) => Response }).responder = () => json(fullChain());
    const envelope = await provider.fetchOptionChain(request());
    expect(envelope.strikes.length).toBe(2);
  });

  test("two concurrent requests with different expiries get their own extensions (no cross-attribution, no spurious capture-missing)", async () => {
    const expiryA = "2026-01-29";
    const expiryB = "2026-02-26";
    const bodyFor = (expiry: string, prevOi: number, pcr: number) => ({
      status: "success",
      data: [{
        expiry, pcr, strike_price: 25000, underlying_key: NATIVE, underlying_spot_price: 25010,
        call_options: {
          instrument_key: CE_KEY,
          market_data: { ltp: 100, volume: 10, oi: 500, close_price: 99, bid_price: 99, bid_qty: 1, ask_price: 101, ask_qty: 2, prev_oi: prevOi },
          option_greeks: { vega: 1, theta: -2, gamma: 0.001, delta: 0.5, iv: 18, pop: 40 }
        }
      }]
    });

    // Gate A at response.json() — after capturingFetch has written A's capture
    // (clone().json()) but before the adapter returns and the wrapper reads it.
    // This creates the interleaving window the original buggy shared-capturedBody
    // implementation was vulnerable to: A writes capture, B overwrites/completes,
    // A resumes and reads B's capture. With the mutex+per-call-slot fix, B cannot
    // run while A holds the lock, so both get their own extensions.
    let releaseAJson!: () => void;
    const aJsonGate = new Promise<void>((resolve) => { releaseAJson = resolve; });
    let aJsonCalledResolve!: () => void;
    const aJsonCalled = new Promise<void>((resolve) => { aJsonCalledResolve = resolve; });
    let bFetchCalledResolve!: () => void;
    const bFetchCalled = new Promise<void>((resolve) => { bFetchCalledResolve = resolve; });

    const fetch = new FakeFetch(async (url) => {
      const u = new URL(url);
      const expiry = u.searchParams.get("expiry_date") ?? "";
      const isA = expiry === expiryA;
      const resp = json(bodyFor(expiry, isA ? 400 : 999, isA ? 1.1 : 2.2));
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
    const credentials = new FakeCredentials("token-a");
    const provider = new UpstoxOptionChainProvider({ credentials, fetchImpl: fetch.handler, now: () => NOW });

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
    const extA = a.providerExtensions as { contracts: Record<string, Record<string, unknown>>; chain: Record<string, unknown> };
    const extB = b.providerExtensions as { contracts: Record<string, Record<string, unknown>>; chain: Record<string, unknown> };

    expect(a.expiryDate).toBe(expiryA);
    expect(b.expiryDate).toBe(expiryB);
    expect(extA.contracts[CE_KEY]!.prevOi).toBe(400);
    expect(extA.chain.pcr).toBe(1.1);
    expect(extB.contracts[CE_KEY]!.prevOi).toBe(999);
    expect(extB.chain.pcr).toBe(2.2);
    // No cross-attribution: A must not have B's values and vice versa.
    expect(extA.contracts[CE_KEY]!.prevOi).not.toBe(999);
    expect(extB.contracts[CE_KEY]!.prevOi).not.toBe(400);
  });

  test("persists via SnapshotRepository through OptionChainSnapshotService with full extensions in envelope_json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5c-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const snapshots = new SnapshotRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const fetch = new FakeFetch(() => json(fullChain()));
      const provider = new UpstoxOptionChainProvider({
        credentials: new FakeCredentials("token-a"), fetchImpl: fetch.handler, now: () => NOW
      });
      const service = new OptionChainSnapshotService({
        snapshots, settings, providers: [provider], catalog: fakeCatalog(), now: () => NOW
      });

      const result = await service.captureOnDemand(request());
      expect(result.error).toBeNull();
      expect(result.snapshot).not.toBeNull();
      expect(result.snapshot!.provider).toBe("UPSTOX");
      expect(result.snapshot!.configId).toBeNull(); // on-demand never touches capture config
      expect(result.snapshot!.provenance).toEqual({
        source: "provider-rest", provider: "UPSTOX", receivedAt: new Date(NOW).toISOString(),
        notes: "REST retrieval; not a streaming observation"
      });

      const reloaded = service.getSnapshot(result.snapshot!.id)!;
      expect(reloaded.envelope.strikes).toEqual(result.snapshot!.envelope.strikes);
      expect(reloaded.envelope.providerExtensions).toEqual(result.snapshot!.envelope.providerExtensions);
      const ext = reloaded.envelope.providerExtensions as {
        contracts: Record<string, Record<string, unknown>>;
        chain: Record<string, unknown>;
      };
      expect(ext.contracts[CE_KEY]!.prevOi).toBe(400);
      expect(ext.contracts[CE_KEY]!.closePrice).toBe(99);
      expect(ext.contracts[CE_KEY]!.bidQty).toBe(1);
      expect(ext.contracts[CE_KEY]!.askQty).toBe(2);
      expect(ext.contracts[CE_KEY]!.pop).toBe(40);
      expect(ext.chain.pcr).toBe(1.1);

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

  test("service reports missing-token auth failure honestly and stores no snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5c-auth-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const snapshots = new SnapshotRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const fetch = new FakeFetch(() => json(fullChain()));
      const provider = new UpstoxOptionChainProvider({
        credentials: new FakeCredentials(null), fetchImpl: fetch.handler, now: () => NOW
      });
      const service = new OptionChainSnapshotService({
        snapshots, settings, providers: [provider], catalog: fakeCatalog(), now: () => NOW
      });
      const result = await service.captureOnDemand(request());
      expect(result.snapshot).toBeNull();
      expect(result.error).toContain("UPSTOX_AUTH_REQUIRED");
      expect(fetch.calls.length).toBe(0);
      expect(service.listSnapshots().length).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });
});

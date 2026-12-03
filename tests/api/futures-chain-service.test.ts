/**
 * WP5G — futures-chain read service (plan §4.8 / §7.10, row 10).
 *
 * Deterministic, offline-only tests: fake fetch, fake catalogue, fake
 * credential/settings stores. No credentials, no live provider calls, no
 * production composition changes, no shared-contract changes.
 *
 * Covers: FYERS native endpoint parsing (underlying + contracts, epoch
 * conversion), Upstox derivation from WP5I-imported futures rows (live `FUT`,
 * legacy `FUTIDX`/`FUTSTK` accepted by importer),
 * missing/invalid symbol, ≤500-key batching, no fabricated OI/Greeks, token
 * redaction, request-time credential read + rotation, expired-contract honest
 * handling, provider attribution and the explicit no-native-Upstox-chain label.
 */
import { describe, expect, test } from "bun:test";
import type {
  CanonicalInstrument,
  CredentialStore,
  CredentialStoreStatus,
  ProviderId,
  ProviderInstrumentMapping,
  ProviderSettings
} from "../../packages/contracts/src/index";
import type { CatalogRepository, FetchLike } from "../../packages/market-core/src/index";
import {
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING
} from "../../packages/broker-fyers/src/index";
import { UPSTOX_TOKEN_CREDENTIAL } from "../../packages/broker-upstox/src/index";
import {
  epochSecondsToIsoDate,
  FuturesChainService,
  FYERS_FUTURES_CHAIN_NOTE,
  UPSTOX_FUTURES_DERIVATION_NOTE,
  type FuturesChainRequest
} from "../../apps/api/src/futures-chain-service";
import { UPSTOX_QUOTE_BATCH_LIMIT } from "../../apps/api/src/on-demand-quote-service";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const APP_ID = "A1B2C3";
const FY_TOKEN_A = "fyers-token-a";
const FY_TOKEN_B = "fyers-token-b";
const UP_TOKEN_A = "upstox-token-a";
const UP_TOKEN_B = "upstox-token-b";

const INDEX_CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY50";
const STOCK_CANON = "v1|NSE|CASH|EQUITY|CODE:RELIANCE";
const INDEX_NATIVE = "NSE_INDEX|Nifty 50";
const STOCK_NATIVE = "NSE_EQ|INE002A01018";
const IDX_FUT_CANON = "v1|NSE|FO|INDEX_FUTURE|CODE:NIFTY50|2026-12-31";
const STK_FUT_CANON = "v1|NSE|FO|STOCK_FUTURE|CODE:RELIANCE|2026-12-31";
const EXPIRED_FUT_CANON = "v1|NSE|FO|INDEX_FUTURE|CODE:NIFTY50|2025-12-31";
const IDX_FUT_NATIVE = "NSE_FO|NIFTY-FUT-DEC";
const STK_FUT_NATIVE = "NSE_FO|REL-FUT-DEC";
const EXPIRED_FUT_NATIVE = "NSE_FO|NIFTY-FUT-EXPIRED";
const IDX_OPT_NATIVE = "NSE_FO|NIFTY-OPTION";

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
  readonly values = new Map<string, string>();
  constructor(seed: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(seed)) this.values.set(key, value);
  }
  async get(key: string): Promise<string | null> {
    this.reads.push(key);
    return this.values.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> { this.values.set(key, value); }
  async delete(key: string): Promise<void> { this.values.delete(key); }
  async all(): Promise<Record<string, string>> { return Object.fromEntries(this.values); }
}

interface FetchCall {
  url: string;
  method: string;
  authorization: string | null;
}

class FakeFetch {
  calls: FetchCall[] = [];
  constructor(private readonly responder: (call: FetchCall, index: number) => Response) {}
  readonly handler: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: FetchCall = {
      url: String(url),
      method: init?.method ?? "GET",
      authorization: headers.Authorization ?? null
    };
    this.calls.push(call);
    return this.responder(call, this.calls.length - 1);
  };
}

/** Minimal fake catalogue: only the four seams this service actually uses. */
class FakeCatalog {
  readonly reads: string[] = [];
  constructor(
    readonly instruments: CanonicalInstrument[] = [],
    readonly mappings: ProviderInstrumentMapping[] = []
  ) {}
  async getInstrumentByCanonicalId(canonicalId: string): Promise<CanonicalInstrument | null> {
    this.reads.push(`getInstrumentByCanonicalId:${canonicalId}`);
    return this.instruments.find((i) => i.canonicalId === canonicalId) ?? null;
  }
  async getMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    this.reads.push(`getMapping:${provider}:${nativeIdentifier}`);
    return this.mappings.find((m) => m.provider === provider && m.nativeIdentifier === nativeIdentifier && !m.validTo) ?? null;
  }
  async getCurrentMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    this.reads.push(`getCurrentMapping:${provider}:${nativeIdentifier}`);
    return this.mappings.find((m) => m.provider === provider && m.nativeIdentifier === nativeIdentifier && !m.validTo) ?? null;
  }
  async getLatestMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    const rows = this.mappings.filter((m) => m.provider === provider && m.nativeIdentifier === nativeIdentifier);
    return rows[rows.length - 1] ?? null;
  }
  async listInstruments(): Promise<CanonicalInstrument[]> {
    this.reads.push("listInstruments");
    return [...this.instruments];
  }
  async listMappingsByCanonicalId(canonicalId: string): Promise<ProviderInstrumentMapping[]> {
    this.reads.push(`listMappingsByCanonicalId:${canonicalId}`);
    return this.mappings.filter((m) => m.canonicalId === canonicalId && !m.validTo);
  }
  asRepository(): CatalogRepository { return this as unknown as CatalogRepository; }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" }
  });
}

// --- Fixtures ---

function indexUnderlying(): CanonicalInstrument {
  return {
    canonicalId: INDEX_CANON,
    identityKey: INDEX_CANON,
    identityVersion: 1,
    exchange: "NSE",
    segment: "INDEX",
    marketType: "INDEX",
    instrumentCategory: "INDEX",
    canonicalSymbol: "NIFTY50",
    displayName: "NIFTY 50",
    stableIdentifier: INDEX_NATIVE,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE"
  };
}

function stockUnderlying(): CanonicalInstrument {
  return {
    canonicalId: STOCK_CANON,
    identityKey: STOCK_CANON,
    identityVersion: 1,
    exchange: "NSE",
    segment: "CASH",
    marketType: "CASH",
    instrumentCategory: "EQUITY",
    canonicalSymbol: "RELIANCE",
    displayName: "RELIANCE INDUSTRIES LTD",
    stableIdentifier: STOCK_NATIVE,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE"
  };
}

function future(
  canonicalId: string,
  category: "INDEX_FUTURE" | "STOCK_FUTURE",
  underlyingCanonicalId: string,
  expiryDate: string,
  nativeIdentifier: string
): CanonicalInstrument {
  return {
    canonicalId,
    identityKey: canonicalId,
    identityVersion: 1,
    exchange: "NSE",
    segment: "FO",
    marketType: "DERIVATIVE",
    instrumentCategory: category,
    canonicalSymbol: "FUT",
    displayName: `${canonicalId} FUT`,
    underlyingCanonicalId,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE",
    derivative: {
      underlyingCanonicalId,
      expiryDate,
      lotSize: 75,
      tickSize: 0.05,
      contractSource: "wp5i-fixture"
    },
    sourceMeta: { instrument_key: nativeIdentifier, instrument_type: "FUT" }
  };
}

function option(underlyingCanonicalId: string, nativeIdentifier: string): CanonicalInstrument {
  return {
    canonicalId: "v1|NSE|FO|INDEX_OPTION|CODE:NIFTY50|2026-12-31|25000|CE",
    identityKey: "v1|NSE|FO|INDEX_OPTION|CODE:NIFTY50|2026-12-31|25000|CE",
    identityVersion: 1,
    exchange: "NSE",
    segment: "FO",
    marketType: "DERIVATIVE",
    instrumentCategory: "INDEX_OPTION",
    canonicalSymbol: "NIFTY50",
    displayName: "NIFTY OPTION",
    underlyingCanonicalId,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE",
    derivative: {
      underlyingCanonicalId,
      expiryDate: "2026-12-31",
      strike: 25000,
      optionType: "CE",
      lotSize: 75,
      tickSize: 0.05,
      contractSource: "wp5i-fixture"
    },
    sourceMeta: { instrument_key: nativeIdentifier }
  };
}

function mapping(
  provider: ProviderId,
  nativeIdentifier: string,
  canonicalId: string,
  sourceMeta: Record<string, unknown> = {}
): ProviderInstrumentMapping {
  return { provider, nativeIdentifier, canonicalId, status: "ACTIVE", sourceMeta };
}

/** Catalogue with index + stock underlyings, active futures, an expired future and an option. */
function upstoxCatalog(): FakeCatalog {
  return new FakeCatalog(
    [
      indexUnderlying(),
      stockUnderlying(),
      future(IDX_FUT_CANON, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", IDX_FUT_NATIVE),
      future(STK_FUT_CANON, "STOCK_FUTURE", STOCK_CANON, "2026-12-31", STK_FUT_NATIVE),
      future(EXPIRED_FUT_CANON, "INDEX_FUTURE", INDEX_CANON, "2025-12-31", EXPIRED_FUT_NATIVE),
      option(INDEX_CANON, IDX_OPT_NATIVE)
    ],
    [
      mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON),
      mapping("UPSTOX", STOCK_NATIVE, STOCK_CANON),
      mapping("UPSTOX", IDX_FUT_NATIVE, IDX_FUT_CANON, { instrument_key: IDX_FUT_NATIVE, instrument_type: "FUT" }),
      mapping("UPSTOX", STK_FUT_NATIVE, STK_FUT_CANON, { instrument_key: STK_FUT_NATIVE, instrument_type: "FUT" }),
      mapping("UPSTOX", EXPIRED_FUT_NATIVE, EXPIRED_FUT_CANON, { instrument_key: EXPIRED_FUT_NATIVE }),
      mapping("UPSTOX", IDX_OPT_NATIVE, "v1|NSE|FO|INDEX_OPTION|CODE:NIFTY50|2026-12-31|25000|CE")
    ]
  );
}

/** Official FYERS futures-chain response shape (underlying entry + two contracts). */
function fyersChain(): any {
  return {
    code: 200,
    data: [
      { ch: 24.25, chp: 0.1, expiry: "", fyToken: "101000000026000", lp: 23897.7, symbol: "NSE:NIFTY50-INDEX", volume: 0 },
      { ch: 47.9, chp: 0.2, expiry: "1790676600", fyToken: "101126092968407", lp: 24048, symbol: "NSE:NIFTY26SEPFUT", volume: 1836380 },
      { ch: 46.4, chp: 0.19, expiry: "1793095800", fyToken: "101126102748704", lp: 24150, symbol: "NSE:NIFTY26OCTFUT", volume: 154440 }
    ],
    message: "",
    s: "ok"
  };
}

function upstoxQuotesResponse(url: string): unknown {
  const keys = (new URL(url).searchParams.get("instrument_key") ?? "").split(",");
  const data: Record<string, unknown> = {};
  for (const key of keys) {
    data[key] = { last_price: 24000, net_change: 12.5, ohlc: { volume: 1000 } };
  }
  return { status: "success", data };
}

function fyersRequest(overrides: Partial<FuturesChainRequest> = {}): FuturesChainRequest {
  return { provider: "FYERS", underlying: "NSE:NIFTY50-INDEX", ...overrides };
}

function upstoxRequest(overrides: Partial<FuturesChainRequest> = {}): FuturesChainRequest {
  return { provider: "UPSTOX", underlying: INDEX_NATIVE, ...overrides };
}

function fyersDefaultCatalog(): FakeCatalog {
  return new FakeCatalog(
    [indexUnderlying()],
    [mapping("FYERS", "NSE:NIFTY50-INDEX", INDEX_CANON)]
  );
}

function fyersService(
  fetchImpl: FetchLike,
  credentials: FakeCredentials = new FakeCredentials(FY_TOKEN_A),
  settings: FakeSettings = new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID }),
  catalog: FakeCatalog = fyersDefaultCatalog()
): FuturesChainService {
  return new FuturesChainService({
    credentials,
    settings,
    catalog: catalog.asRepository(),
    fetchImpl,
    now: () => NOW
  });
}

function upstoxService(
  fetchImpl: FetchLike,
  credentials: FakeCredentials = new FakeCredentials(UP_TOKEN_A),
  catalog: FakeCatalog = upstoxCatalog()
): FuturesChainService {
  return new FuturesChainService({
    credentials,
    catalog: catalog.asRepository(),
    fetchImpl,
    now: () => NOW
  });
}

// --- Tests ---

describe("WP5G futures-chain service", () => {
  test("FYERS: parses underlying entry and contracts from the native endpoint with epoch conversion and attribution", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const result = await fyersService(fetch.handler).read(fyersRequest());

    expect(result.provider).toBe("FYERS");
    expect(result.derivation).toBe("NATIVE_ENDPOINT");
    expect(result.notes).toBe(FYERS_FUTURES_CHAIN_NOTE);
    expect(result.receivedAtMs).toBe(NOW);

    expect(result.underlying).not.toBeNull();
    expect(result.underlying!.provider).toBe("FYERS");
    expect(result.underlying!.derivation).toBe("NATIVE_ENDPOINT");
    expect(result.underlying!.nativeIdentifier).toBe("NSE:NIFTY50-INDEX");
    expect(result.underlying!.fyToken).toBe("101000000026000");
    expect(result.underlying!.expiryDate).toBeNull(); // empty expiry, honest
    expect(result.underlying!.ltp).toBe(23897.7);
    expect(result.underlying!.change).toBe(24.25);
    expect(result.underlying!.changePercent).toBe(0.1);
    expect(result.underlying!.volume).toBe(0);

    expect(result.contracts).toHaveLength(2);
    expect(result.contracts[0]).toMatchObject({
      provider: "FYERS",
      derivation: "NATIVE_ENDPOINT",
      nativeIdentifier: "NSE:NIFTY26SEPFUT",
      fyToken: "101126092968407",
      expiryDate: "2026-09-29",
      expiryEpoch: 1790676600,
      ltp: 24048,
      change: 47.9,
      changePercent: 0.2,
      volume: 1836380
    });
    expect(result.contracts[1].expiryDate).toBe("2026-10-27");
    expect(result.contracts[1].expiryEpoch).toBe(1793095800);

    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0].url).toBe("https://api-t1.fyers.in/data/futures-chain?symbol=NSE%3ANIFTY50-INDEX");
    expect(fetch.calls[0].authorization).toBe(`${APP_ID}:${FY_TOKEN_A}`);
  });

  test("epoch conversion: 10-digit seconds -> Indian calendar date; empty/invalid -> null", () => {
    expect(epochSecondsToIsoDate("1790676600")).toBe("2026-09-29");
    expect(epochSecondsToIsoDate(1793095800)).toBe("2026-10-27");
    expect(epochSecondsToIsoDate("")).toBeNull();
    expect(epochSecondsToIsoDate(null)).toBeNull();
    expect(epochSecondsToIsoDate(undefined)).toBeNull();
    expect(epochSecondsToIsoDate("not-a-number")).toBeNull();
    expect(epochSecondsToIsoDate("1790676600000")).toBeNull(); // 13-digit ms is not seconds
  });

  test("Upstox: derives an index-future chain from WP5I-imported FUT rows, not options", async () => {
    const catalog = upstoxCatalog();
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler, new FakeCredentials(UP_TOKEN_A), catalog).read(upstoxRequest());

    expect(result.provider).toBe("UPSTOX");
    expect(result.derivation).toBe("DERIVED_FROM_CATALOGUE");
    expect(result.notes).toBe(UPSTOX_FUTURES_DERIVATION_NOTE);
    expect(result.contracts).toHaveLength(1); // only the active index future; option row ignored
    expect(result.contracts[0]).toMatchObject({
      provider: "UPSTOX",
      derivation: "DERIVED_FROM_CATALOGUE",
      canonicalId: IDX_FUT_CANON,
      nativeIdentifier: IDX_FUT_NATIVE,
      fyToken: null,
      expiryDate: "2026-12-31",
      expiryEpoch: null,
      ltp: 24000,
      change: 12.5,
      volume: 1000
    });
    expect(result.contracts[0].changePercent).toBeNull(); // never computed
    expect(result.contracts.some((c) => c.nativeIdentifier === IDX_OPT_NATIVE)).toBe(false);
    expect(result.expired).toHaveLength(1);
    expect(result.expired[0]).toMatchObject({
      provider: "UPSTOX",
      nativeIdentifier: EXPIRED_FUT_NATIVE,
      expiryDate: "2025-12-31",
      reason: "EXPIRED_ROUTED_TO_EXPIRY_DATE_FLOW"
    });
    expect(catalog.reads).toContain("listInstruments");
    expect(catalog.reads).toContain(`listMappingsByCanonicalId:${IDX_FUT_CANON}`);
    expect(fetch.calls[0].authorization).toBe(`Bearer ${UP_TOKEN_A}`);
  });

  test("Upstox: derives a stock-future chain from imported FUT rows", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler).read(
      upstoxRequest({ underlying: STOCK_NATIVE })
    );
    expect(result.contracts).toHaveLength(1);
    expect(result.contracts[0]).toMatchObject({
      provider: "UPSTOX",
      derivation: "DERIVED_FROM_CATALOGUE",
      canonicalId: STK_FUT_CANON,
      nativeIdentifier: STK_FUT_NATIVE,
      expiryDate: "2026-12-31"
    });
    expect(result.expired).toHaveLength(0); // stock underlying has no expired future
  });

  test("Upstox: unmapped futures are not emitted as quotable contracts with a canonical-id nativeIdentifier", async () => {
    const mappedCanon = "v1|NSE|FO|INDEX_FUTURE|CODE:NIFTY50|2026-12-31|MAPPED";
    const noMapCanon = "v1|NSE|FO|INDEX_FUTURE|CODE:NIFTY50|2026-12-31|NO-MAP";
    const inactiveCanon = "v1|NSE|FO|INDEX_FUTURE|CODE:NIFTY50|2026-12-31|INACTIVE";
    const mappedNative = "NSE_FO|MAPPED-FUT";
    const catalog = new FakeCatalog(
      [
        indexUnderlying(),
        future(mappedCanon, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", mappedNative),
        future(noMapCanon, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", "NSE_FO|NO-MAP"),
        future(inactiveCanon, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", "NSE_FO|INACTIVE")
      ],
      [
        mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON),
        mapping("UPSTOX", mappedNative, mappedCanon, { instrument_key: mappedNative }),
        // No mapping at all for `noMapCanon`; an INACTIVE one for `inactiveCanon`.
        { ...mapping("UPSTOX", "NSE_FO|INACTIVE", inactiveCanon), status: "INACTIVE" }
      ]
    );
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler, credentials, catalog).read(upstoxRequest());

    // The mapped future is still quoted normally; the two unmapped rows are not.
    expect(result.contracts).toHaveLength(1);
    expect(result.contracts[0]).toMatchObject({
      canonicalId: mappedCanon,
      nativeIdentifier: mappedNative
    });
    for (const contract of result.contracts) {
      expect(contract.nativeIdentifier).not.toBe(noMapCanon);
      expect(contract.nativeIdentifier).not.toBe(inactiveCanon);
    }

    // Both unmapped rows surface an honest notice, never a canonical-id nativeIdentifier.
    expect(result.unmapped).toHaveLength(2);
    expect(result.unmapped.map((n) => n.canonicalId)).toEqual([noMapCanon, inactiveCanon]);
    for (const notice of result.unmapped) {
      expect(notice.provider).toBe("UPSTOX");
      expect(notice.reason).toBe("UPSTOX_FUTURE_UNMAPPED");
      expect(notice.note).toContain("no active UPSTOX mapping");
      expect(Object.keys(notice)).not.toContain("nativeIdentifier");
    }
    expect(fetch.calls).toHaveLength(1);
    expect(credentials.reads).toHaveLength(1);
  });

  test("Upstox: ACTIVE mapping with empty instrument_key is treated as unmapped, not a quotable contract", async () => {
    const emptyKeyCanon = "v1|NSE|FO|INDEX_FUTURE|CODE:NIFTY50|2026-12-31|EMPTY-KEY";
    const emptyKeyNative = "NSE_FO|EMPTY-KEY";
    const catalog = new FakeCatalog(
      [
        indexUnderlying(),
        future(emptyKeyCanon, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", emptyKeyNative)
      ],
      [
        mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON),
        // ACTIVE mapping but sourceMeta.instrument_key is empty string — must fail closed.
        mapping("UPSTOX", emptyKeyNative, emptyKeyCanon, { instrument_key: "", instrument_type: "FUT" })
      ]
    );
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler, credentials, catalog).read(upstoxRequest());

    expect(result.contracts).toHaveLength(0);
    for (const contract of result.contracts) {
      expect(contract.nativeIdentifier).not.toBe("");
      expect(contract.nativeIdentifier).not.toBe(emptyKeyCanon);
    }
    expect(result.unmapped).toHaveLength(1);
    expect(result.unmapped[0]).toMatchObject({
      provider: "UPSTOX",
      canonicalId: emptyKeyCanon,
      expiryDate: "2026-12-31",
      reason: "UPSTOX_FUTURE_UNMAPPED"
    });
    expect(result.unmapped[0].note).toContain("no active UPSTOX mapping");
    expect(Object.keys(result.unmapped[0])).not.toContain("nativeIdentifier");
    // No quotable contract means no quote fetch and no credential read.
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox: ACTIVE mapping with exchange mismatch is surfaced as unmapped with mismatch reason before any credential read or network call", async () => {
    const mismatchCanon = "v1|NSE|FO|INDEX_FUTURE|CODE:NIFTY50|2026-12-31|MISMATCH";
    const mismatchNative = "NSE_FO|MISMATCH-FUT";
    const catalog = new FakeCatalog(
      [
        indexUnderlying(),
        future(mismatchCanon, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", mismatchNative)
      ],
      [
        mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON),
        {
          ...mapping("UPSTOX", mismatchNative, mismatchCanon, {
            instrument_key: mismatchNative,
            instrument_type: "FUT"
          }),
          exchange: "BSE"
        }
      ]
    );
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler, credentials, catalog).read(upstoxRequest());

    expect(result.contracts).toHaveLength(0);
    expect(result.contracts.some((contract) => contract.canonicalId === mismatchCanon)).toBe(false);
    expect(result.unmapped).toHaveLength(1);
    expect(result.unmapped[0]).toMatchObject({
      provider: "UPSTOX",
      canonicalId: mismatchCanon,
      expiryDate: "2026-12-31",
      reason: "UPSTOX_FUTURE_UNMAPPED"
    });
    expect(result.unmapped[0].note).toMatch(/exchange does not match/i);
    expect(Object.keys(result.unmapped[0])).not.toContain("nativeIdentifier");
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox: resolves a canonical-id request and reports NOT AVAILABLE without futures rows", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const byCanonical = await upstoxService(fetch.handler).read(
      upstoxRequest({ underlying: INDEX_CANON, underlyingIsCanonicalId: true })
    );
    expect(byCanonical.contracts).toHaveLength(1);

    const emptyCatalog = new FakeCatalog([indexUnderlying()], [mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON)]);
    const service = upstoxService(fetch.handler, new FakeCredentials(UP_TOKEN_A), emptyCatalog);
    await expect(service.read(upstoxRequest())).rejects.toThrow(/UPSTOX_FUTURES_NOT_AVAILABLE/);
    await expect(service.read(upstoxRequest({ underlying: "UNKNOWN" }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_FOUND/);
  });

  test("missing/invalid symbol fails closed before any credential read or network call", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials);

    await expect(service.read(fyersRequest({ underlying: "" }))).rejects.toThrow(/FUTURES_INVALID_SYMBOL/);
    await expect(service.read(fyersRequest({ underlying: "   " }))).rejects.toThrow(/FUTURES_INVALID_SYMBOL/);
    await expect(service.read(fyersRequest({ underlying: "BAD-SYMBOL" }))).rejects.toThrow(/FYERS_INVALID_SYMBOL/);
    await expect(upstoxService(fetch.handler).read(upstoxRequest({ underlying: "  " }))).rejects.toThrow(/FUTURES_INVALID_SYMBOL/);

    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox: batches Full Market Quotes V3 at ≤500 keys", async () => {
    const instruments: CanonicalInstrument[] = [indexUnderlying()];
    const mappings: ProviderInstrumentMapping[] = [mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON)];
    for (let i = 0; i < 501; i++) {
      const canonicalId = `canon|future-${i}`;
      const nativeIdentifier = `NSE_FO|FUT-${i}`;
      instruments.push(future(canonicalId, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", nativeIdentifier));
      mappings.push(mapping("UPSTOX", nativeIdentifier, canonicalId, { instrument_key: nativeIdentifier }));
    }
    const catalog = new FakeCatalog(instruments, mappings);
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler, new FakeCredentials(UP_TOKEN_A), catalog).read(upstoxRequest());

    expect(result.contracts).toHaveLength(501);
    expect(fetch.calls).toHaveLength(2);
    const counts = fetch.calls.map((call) => new URL(call.url).searchParams.get("instrument_key")!.split(",").length);
    expect(counts).toEqual([500, 1]);
    expect(Math.max(...counts)).toBeLessThanOrEqual(UPSTOX_QUOTE_BATCH_LIMIT);
  });

  test("no fabricated OI/Greeks: provider-supplied extras are never promoted", async () => {
    const fyersBody = fyersChain();
    Object.assign(fyersBody.data[1], { oi: 999, greeks: { delta: 0.5 }, iv: 22, pop: 44 });
    const fyersFetch = new FakeFetch(() => json(fyersBody));
    const fyersResult = await fyersService(fyersFetch.handler).read(fyersRequest());
    for (const contract of [...fyersResult.contracts, fyersResult.underlying!]) {
      const keys = Object.keys(contract);
      for (const forbidden of ["oi", "greeks", "iv", "delta", "gamma", "theta", "vega", "pop"]) {
        expect(keys).not.toContain(forbidden);
      }
    }

    const upFetch = new FakeFetch((call) => {
      const keys = (new URL(call.url).searchParams.get("instrument_key") ?? "").split(",");
      const data: Record<string, unknown> = {};
      for (const key of keys) {
        data[key] = { last_price: 100, net_change: 1, oi: 777, greeks: { delta: 0.9 }, iv: 30 };
      }
      return json({ status: "success", data });
    });
    const upResult = await upstoxService(upFetch.handler).read(upstoxRequest());
    for (const contract of upResult.contracts) {
      const keys = Object.keys(contract);
      for (const forbidden of ["oi", "greeks", "iv", "delta", "gamma", "theta", "vega", "pop"]) {
        expect(keys).not.toContain(forbidden);
      }
    }
  });

  test("token redaction: errors and URLs never contain credential values", async () => {
    const secretToken = "SUPER_SECRET_FYERS_TOKEN";
    const secretAppId = "SECRET_APP_ID";
    const fyFetch = new FakeFetch(() => json({ s: "error", code: 403, message: "bad token" }));
    const fyService = fyersService(
      fyFetch.handler,
      new FakeCredentials(secretToken),
      new FakeSettings({ [FYERS_APP_ID_SETTING]: secretAppId })
    );
    let fyMessage = "";
    try {
      await fyService.read(fyersRequest());
    } catch (error) {
      fyMessage = String(error);
    }
    expect(fyMessage).toMatch(/FYERS_FUTURES_PROVIDER_ERROR/);
    expect(fyMessage).not.toContain(secretToken);
    expect(fyMessage).not.toContain(secretAppId);
    expect(fyFetch.calls[0].url).not.toContain(secretToken);
    expect(fyFetch.calls[0].url).not.toContain(secretAppId);

    const upSecret = "SUPER_SECRET_UPSTOX_TOKEN";
    const upFetch = new FakeFetch(() => {
      throw new Error(`network failed for Bearer ${upSecret}`);
    });
    let upMessage = "";
    try {
      await upstoxService(upFetch.handler, new FakeCredentials(upSecret)).read(upstoxRequest());
    } catch (error) {
      upMessage = String(error);
    }
    expect(upMessage).toMatch(/UPSTOX_FUTURES_FETCH_FAILED/);
    expect(upMessage).not.toContain(upSecret);
    expect(upFetch.calls[0].url).not.toContain(upSecret);
  });

  test("request-time credentials: rotation is observed on the next call without reconstructing the service", async () => {
    const fyCredentials = new FakeCredentials(FY_TOKEN_A);
    const fyFetch = new FakeFetch(() => json(fyersChain()));
    const fyService = fyersService(fyFetch.handler, fyCredentials);
    await fyService.read(fyersRequest());
    expect(fyFetch.calls[0].authorization).toBe(`${APP_ID}:${FY_TOKEN_A}`);
    fyCredentials.setToken(FY_TOKEN_B);
    await fyService.read(fyersRequest());
    expect(fyFetch.calls[1].authorization).toBe(`${APP_ID}:${FY_TOKEN_B}`);
    expect(fyCredentials.reads.filter((r) => r.name === FYERS_ACCESS_TOKEN_CREDENTIAL)).toHaveLength(2);

    const upCredentials = new FakeCredentials(UP_TOKEN_A);
    const upFetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const upService = upstoxService(upFetch.handler, upCredentials);
    await upService.read(upstoxRequest());
    expect(upFetch.calls[0].authorization).toBe(`Bearer ${UP_TOKEN_A}`);
    upCredentials.setToken(UP_TOKEN_B);
    await upService.read(upstoxRequest());
    expect(upFetch.calls[1].authorization).toBe(`Bearer ${UP_TOKEN_B}`);
    expect(upCredentials.reads.filter((r) => r.name === UPSTOX_TOKEN_CREDENTIAL)).toHaveLength(2);
  });

  test("missing credential fails closed with a value-free auth-needed error", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    await expect(
      fyersService(fetch.handler, new FakeCredentials(null)).read(fyersRequest())
    ).rejects.toThrow(/FYERS_AUTH_REQUIRED/);
    await expect(
      upstoxService(fetch.handler, new FakeCredentials(null)).read(upstoxRequest())
    ).rejects.toThrow(/UPSTOX_AUTH_REQUIRED/);
    expect(fetch.calls).toHaveLength(0);
  });

  test("known expired FYERS token fails closed before any network call", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const settings = new FakeSettings({
      [FYERS_APP_ID_SETTING]: APP_ID,
      [FYERS_EXPIRY_SETTING]: new Date(NOW - 1000).toISOString()
    });
    await expect(fyersService(fetch.handler, new FakeCredentials(FY_TOKEN_A), settings).read(fyersRequest()))
      .rejects.toThrow(/FYERS_TOKEN_EXPIRED/);
    expect(fetch.calls).toHaveLength(0);
  });

  test("expired contracts are routed to the expiry-date flow, not returned as current", async () => {
    const body = fyersChain();
    body.data.push({
      ch: 0, chp: 0, expiry: "1767175200", fyToken: "expired-token",
      lp: 100, symbol: "NSE:NIFTY25DECFUT", volume: 0
    });
    const fetch = new FakeFetch(() => json(body));
    const result = await fyersService(fetch.handler).read(fyersRequest());
    expect(result.contracts).toHaveLength(2);
    expect(result.expired).toHaveLength(1);
    expect(result.expired[0]).toMatchObject({
      provider: "FYERS",
      nativeIdentifier: "NSE:NIFTY25DECFUT",
      expiryDate: "2025-12-31",
      reason: "EXPIRED_ROUTED_TO_EXPIRY_DATE_FLOW"
    });

    const upFetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const filtered = await upstoxService(upFetch.handler).read(
      upstoxRequest({ expiryDate: "2025-12-31" })
    );
    expect(filtered.contracts).toHaveLength(0);
    expect(filtered.expired).toHaveLength(1);
    expect(filtered.expired[0].expiryDate).toBe("2025-12-31");
  });

  test("FYERS: malformed/invalid expiry is excluded from contracts and surfaced as an honest invalid-data notice", async () => {
    const body = fyersChain();
    body.data.push({
      ch: 1.5,
      chp: 0.01,
      expiry: "not-a-valid-epoch",
      fyToken: "bad-expiry-token",
      lp: 24100,
      symbol: "NSE:NIFTY26NOVFUT",
      volume: 500
    });
    const fetch = new FakeFetch(() => json(body));
    const result = await fyersService(fetch.handler).read(fyersRequest());

    // The malformed-expiry contract must never appear as a current contract.
    expect(result.contracts).toHaveLength(2);
    expect(result.contracts.some((c) => c.nativeIdentifier === "NSE:NIFTY26NOVFUT")).toBe(false);
    for (const contract of result.contracts) {
      expect(contract.expiryDate).not.toBeNull();
    }

    // Honest invalid-data notice, no fabricated expiry.
    expect(result.invalid).toHaveLength(1);
    expect(result.invalid[0]).toMatchObject({
      provider: "FYERS",
      nativeIdentifier: "NSE:NIFTY26NOVFUT",
      rawExpiry: "not-a-valid-epoch",
      reason: "INVALID_EXPIRY"
    });
    expect(result.invalid[0].note).toMatch(/invalid\/malformed/i);
    expect(result.invalid[0].note).toMatch(/not fabricated/i);
  });

  test("Upstox result never claims a native chain endpoint", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler).read(upstoxRequest());
    expect(result.derivation).toBe("DERIVED_FROM_CATALOGUE");
    expect(result.derivation).not.toBe("NATIVE_ENDPOINT");
    expect(result.notes).toContain("no dedicated futures-chain REST endpoint");
    expect(result.notes).toContain("not a native chain");
    expect(JSON.stringify(result)).not.toMatch(/native futures-chain endpoint/i);
  });

  test("FYERS canonical-id enrichment uses the catalogue mapping when available", async () => {
    const catalog = new FakeCatalog(
      [indexUnderlying()],
      [
        mapping("FYERS", "NSE:NIFTY50-INDEX", INDEX_CANON),
        mapping("FYERS", "NSE:NIFTY26SEPFUT", IDX_FUT_CANON)
      ]
    );
    const fetch = new FakeFetch(() => json(fyersChain()));
    const result = await fyersService(fetch.handler, new FakeCredentials(FY_TOKEN_A), undefined, catalog).read(fyersRequest());
    expect(result.contracts[0].canonicalId).toBe(IDX_FUT_CANON);
    expect(result.contracts[1].canonicalId).toBeNull(); // no invented canonical id
  });

  test("FYERS: WebUI canonical-id request resolves active FYERS mapping to native symbol", async () => {
    const canonicalId = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const nativeSymbol = "BSE:SENSEX-INDEX";
    const sensex: CanonicalInstrument = {
      canonicalId,
      identityKey: canonicalId,
      identityVersion: 1,
      exchange: "BSE",
      segment: "INDEX",
      marketType: "INDEX",
      instrumentCategory: "INDEX",
      canonicalSymbol: "SENSEX",
      displayName: "S&P BSE SENSEX",
      stableIdentifier: nativeSymbol,
      tradingStatus: "ACTIVE",
      lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([sensex], [mapping("FYERS", nativeSymbol, canonicalId)]);
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);

    const result = await service.read({
      provider: "FYERS",
      underlying: canonicalId,
      underlyingIsCanonicalId: true
    });

    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0].url).toBe(
      `https://api-t1.fyers.in/data/futures-chain?symbol=${encodeURIComponent(nativeSymbol)}`
    );
    expect(fetch.calls[0].authorization).toBe(`${APP_ID}:${FY_TOKEN_A}`);
    expect(result.provider).toBe("FYERS");
    expect(result.derivation).toBe("NATIVE_ENDPOINT");
    expect(result.underlyingSymbol).toBe(nativeSymbol);
    expect(result.contracts).toHaveLength(2);
  });

  test("FYERS: canonical-id request with missing FYERS mapping fails closed before any request", async () => {
    const canonicalId = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const catalog = new FakeCatalog([], []);
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);

    await expect(
      service.read({ provider: "FYERS", underlying: canonicalId, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FYERS_UNDERLYING_NOT_FOUND/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS: canonical-id request with inactive FYERS mapping fails closed before any request", async () => {
    const canonicalId = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const catalog = new FakeCatalog([], [
      { ...mapping("FYERS", "BSE:SENSEX-INDEX", canonicalId), status: "INACTIVE" }
    ]);
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);

    await expect(
      service.read({ provider: "FYERS", underlying: canonicalId, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FYERS_UNDERLYING_NOT_FOUND/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("A8: FYERS closed mapping (validTo set) not selected", async () => {
    const canonicalId = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const catalog = new FakeCatalog([], [
      { ...mapping("FYERS", "BSE:SENSEX-INDEX", canonicalId), status: "ACTIVE", validTo: "2026-01-02T00:00:00.000Z" } as any
    ]);
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);

    await expect(
      service.read({ provider: "FYERS", underlying: canonicalId, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FYERS_UNDERLYING_NOT_FOUND/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("provider attribution is explicit and per-contract", async () => {
    const fyFetch = new FakeFetch(() => json(fyersChain()));
    const fyResult = await fyersService(fyFetch.handler).read(fyersRequest());
    expect(fyResult.underlying!.provider).toBe("FYERS");
    for (const contract of fyResult.contracts) expect(contract.provider).toBe("FYERS");

    const upFetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const upResult = await upstoxService(upFetch.handler).read(upstoxRequest());
    for (const contract of upResult.contracts) expect(contract.provider).toBe("UPSTOX");
    for (const notice of upResult.expired) expect(notice.provider).toBe("UPSTOX");
  });

  test("FYERS canonical-id: derivative contract as underlying is rejected before credential read or network", async () => {
    const derivativeCanon = IDX_FUT_CANON;
    const catalog = new FakeCatalog(
      [indexUnderlying(), future(derivativeCanon, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", IDX_FUT_NATIVE)],
      [mapping("FYERS", "NSE:NIFTY26DECFUT", derivativeCanon)]
    );
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);

    await expect(
      service.read({ provider: "FYERS", underlying: derivativeCanon, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox canonical-id: derivative contract as underlying is rejected before credential read or network", async () => {
    const catalog = upstoxCatalog();
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const service = upstoxService(fetch.handler, credentials, catalog);

    await expect(
      service.read({ provider: "UPSTOX", underlying: IDX_FUT_CANON, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS canonical-id: out-of-scope index (BANKEX, SENSEX50) is rejected before credential read or network", async () => {
    for (const symbol of ["BANKEX", "SENSEX50"]) {
      const canonicalId = `v1|BSE|INDEX|INDEX|CODE:${symbol}`;
      const nativeSymbol = `BSE:${symbol}-INDEX`;
      const instrument: CanonicalInstrument = {
        canonicalId,
        identityKey: canonicalId,
        identityVersion: 1,
        exchange: "BSE",
        segment: "INDEX",
        marketType: "INDEX",
        instrumentCategory: "INDEX",
        canonicalSymbol: symbol,
        displayName: symbol,
        stableIdentifier: nativeSymbol,
        tradingStatus: "ACTIVE",
        lifecycleStatus: "ACTIVE"
      };
      const catalog = new FakeCatalog([instrument], [mapping("FYERS", nativeSymbol, canonicalId)]);
      const fetch = new FakeFetch(() => json(fyersChain()));
      const credentials = new FakeCredentials(FY_TOKEN_A);
      const service = fyersService(fetch.handler, credentials, undefined, catalog);

      await expect(
        service.read({ provider: "FYERS", underlying: canonicalId, underlyingIsCanonicalId: true })
      ).rejects.toThrow(/FUTURES_UNDERLYING_OUT_OF_SCOPE/);
      expect(fetch.calls).toHaveLength(0);
      expect(credentials.reads).toHaveLength(0);
    }
  });

  test("Upstox canonical-id: out-of-scope index (BANKEX, SENSEX50) is rejected before credential read or network", async () => {
    for (const symbol of ["BANKEX", "SENSEX50"]) {
      const canonicalId = `v1|BSE|INDEX|INDEX|CODE:${symbol}`;
      const nativeSymbol = `BSE_INDEX|${symbol}`;
      const instrument: CanonicalInstrument = {
        canonicalId,
        identityKey: canonicalId,
        identityVersion: 1,
        exchange: "BSE",
        segment: "INDEX",
        marketType: "INDEX",
        instrumentCategory: "INDEX",
        canonicalSymbol: symbol,
        displayName: symbol,
        stableIdentifier: nativeSymbol,
        tradingStatus: "ACTIVE",
        lifecycleStatus: "ACTIVE"
      };
      const catalog = new FakeCatalog([instrument], [mapping("UPSTOX", nativeSymbol, canonicalId)]);
      const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
      const credentials = new FakeCredentials(UP_TOKEN_A);
      const service = upstoxService(fetch.handler, credentials, catalog);

      await expect(
        service.read({ provider: "UPSTOX", underlying: canonicalId, underlyingIsCanonicalId: true })
      ).rejects.toThrow(/FUTURES_UNDERLYING_OUT_OF_SCOPE/);
      expect(fetch.calls).toHaveLength(0);
      expect(credentials.reads).toHaveLength(0);
    }
  });

  test("FYERS canonical-id: BSE stock as underlying is rejected before credential read or network", async () => {
    const canonicalId = "v1|BSE|CASH|EQUITY|CODE:RELIANCE";
    const nativeSymbol = "BSE:RELIANCE-A";
    const instrument: CanonicalInstrument = {
      canonicalId,
      identityKey: canonicalId,
      identityVersion: 1,
      exchange: "BSE",
      segment: "CASH",
      marketType: "CASH",
      instrumentCategory: "EQUITY",
      canonicalSymbol: "RELIANCE",
      displayName: "RELIANCE",
      stableIdentifier: nativeSymbol,
      tradingStatus: "ACTIVE",
      lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([instrument], [mapping("FYERS", nativeSymbol, canonicalId)]);
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);

    await expect(
      service.read({ provider: "FYERS", underlying: canonicalId, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FUTURES_UNDERLYING_OUT_OF_SCOPE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox canonical-id: BSE stock as underlying is rejected before credential read or network", async () => {
    const canonicalId = "v1|BSE|CASH|EQUITY|CODE:RELIANCE";
    const nativeSymbol = "BSE_EQ|RELIANCE";
    const instrument: CanonicalInstrument = {
      canonicalId,
      identityKey: canonicalId,
      identityVersion: 1,
      exchange: "BSE",
      segment: "CASH",
      marketType: "CASH",
      instrumentCategory: "EQUITY",
      canonicalSymbol: "RELIANCE",
      displayName: "RELIANCE",
      stableIdentifier: nativeSymbol,
      tradingStatus: "ACTIVE",
      lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([instrument], [mapping("UPSTOX", nativeSymbol, canonicalId)]);
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const service = upstoxService(fetch.handler, credentials, catalog);

    await expect(
      service.read({ provider: "UPSTOX", underlying: canonicalId, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FUTURES_UNDERLYING_OUT_OF_SCOPE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS canonical-id: inactive underlying is rejected before credential read or network", async () => {
    const canonicalId = INDEX_CANON;
    const nativeSymbol = "NSE:NIFTY50-INDEX";
    const inactive = { ...indexUnderlying(), tradingStatus: "INACTIVE" as const };
    const catalog = new FakeCatalog([inactive], [mapping("FYERS", nativeSymbol, canonicalId)]);
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);

    await expect(
      service.read({ provider: "FYERS", underlying: canonicalId, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox canonical-id: inactive underlying is rejected before credential read or network", async () => {
    const inactive = { ...indexUnderlying(), tradingStatus: "SUSPENDED" as const };
    const catalog = new FakeCatalog(
      [inactive, future(IDX_FUT_CANON, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", IDX_FUT_NATIVE)],
      [mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON), mapping("UPSTOX", IDX_FUT_NATIVE, IDX_FUT_CANON, { instrument_key: IDX_FUT_NATIVE })]
    );
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const service = upstoxService(fetch.handler, credentials, catalog);

    await expect(
      service.read({ provider: "UPSTOX", underlying: INDEX_CANON, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("valid NIFTY index and SENSEX index are accepted as underlyings", async () => {
    // NIFTY via FYERS native symbol (existing flow)
    const fyFetch = new FakeFetch(() => json(fyersChain()));
    const fyResult = await fyersService(fyFetch.handler).read(fyersRequest({ underlying: "NSE:NIFTY50-INDEX" }));
    expect(fyResult.contracts.length).toBeGreaterThan(0);

    // SENSEX via FYERS canonical-id
    const sensexCanon = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const sensexNative = "BSE:SENSEX-INDEX";
    const sensex: CanonicalInstrument = {
      canonicalId: sensexCanon,
      identityKey: sensexCanon,
      identityVersion: 1,
      exchange: "BSE",
      segment: "INDEX",
      marketType: "INDEX",
      instrumentCategory: "INDEX",
      canonicalSymbol: "SENSEX",
      displayName: "S&P BSE SENSEX",
      stableIdentifier: sensexNative,
      tradingStatus: "ACTIVE",
      lifecycleStatus: "ACTIVE"
    };
    const sensexCatalog = new FakeCatalog([sensex], [mapping("FYERS", sensexNative, sensexCanon)]);
    const sensexFetch = new FakeFetch(() => json(fyersChain()));
    const sensexResult = await fyersService(sensexFetch.handler, new FakeCredentials(FY_TOKEN_A), undefined, sensexCatalog).read({
      provider: "FYERS",
      underlying: sensexCanon,
      underlyingIsCanonicalId: true
    });
    expect(sensexResult.underlyingSymbol).toBe(sensexNative);
    expect(sensexResult.contracts.length).toBeGreaterThan(0);
  });

  test("valid NSE stock is accepted as an underlying (in scope)", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const result = await upstoxService(fetch.handler).read(upstoxRequest({ underlying: STOCK_NATIVE }));
    expect(result.contracts).toHaveLength(1);
    expect(result.contracts[0].canonicalId).toBe(STK_FUT_CANON);
  });

  // --- P0-2: native-symbol futures-chain validation must fail closed ---

  test("FYERS native: missing mapping fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const catalog = new FakeCatalog([indexUnderlying()], []); // no mapping
    const service = fyersService(fetch.handler, credentials, undefined, catalog);
    await expect(service.read(fyersRequest({ underlying: "NSE:NIFTY50-INDEX" }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_FOUND/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS native: inactive mapping fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const catalog = new FakeCatalog([indexUnderlying()], [
      { ...mapping("FYERS", "NSE:NIFTY50-INDEX", INDEX_CANON), status: "INACTIVE" }
    ]);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);
    await expect(service.read(fyersRequest({ underlying: "NSE:NIFTY50-INDEX" }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS native: unresolvable instrument fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const catalog = new FakeCatalog([], [mapping("FYERS", "NSE:NIFTY50-INDEX", INDEX_CANON)]); // mapping but no instrument
    const service = fyersService(fetch.handler, credentials, undefined, catalog);
    await expect(service.read(fyersRequest({ underlying: "NSE:NIFTY50-INDEX" }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS native: derivative contract as underlying fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const derivative = future(IDX_FUT_CANON, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", IDX_FUT_NATIVE);
    const catalog = new FakeCatalog([derivative], [mapping("FYERS", "NSE:NIFTY26DECFUT", IDX_FUT_CANON)]);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);
    await expect(service.read(fyersRequest({ underlying: "NSE:NIFTY26DECFUT" }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS native: out-of-scope underlying fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const bankexCanon = "v1|BSE|INDEX|INDEX|CODE:BANKEX";
    const bankex: CanonicalInstrument = {
      canonicalId: bankexCanon, identityKey: bankexCanon, identityVersion: 1,
      exchange: "BSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "BANKEX", displayName: "BANKEX", stableIdentifier: "BSE:BANKEX-INDEX",
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([bankex], [mapping("FYERS", "BSE:BANKEX-INDEX", bankexCanon)]);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);
    await expect(service.read(fyersRequest({ underlying: "BSE:BANKEX-INDEX" }))).rejects.toThrow(/FUTURES_UNDERLYING_OUT_OF_SCOPE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS native: no catalogue configured fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const service = new FuturesChainService({
      credentials,
      settings: new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID }),
      fetchImpl: fetch.handler,
      now: () => NOW
    });
    await expect(service.read(fyersRequest({ underlying: "NSE:NIFTY50-INDEX" }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_FOUND/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox native: missing mapping fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const catalog = new FakeCatalog([indexUnderlying()], []); // no mapping
    const service = upstoxService(fetch.handler, credentials, catalog);
    await expect(service.read(upstoxRequest({ underlying: INDEX_NATIVE }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_FOUND/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox native: inactive mapping fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const catalog = new FakeCatalog([indexUnderlying()], [
      { ...mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON), status: "INACTIVE" }
    ]);
    const service = upstoxService(fetch.handler, credentials, catalog);
    await expect(service.read(upstoxRequest({ underlying: INDEX_NATIVE }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox native: unresolvable instrument fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const catalog = new FakeCatalog([], [mapping("UPSTOX", INDEX_NATIVE, INDEX_CANON)]); // mapping but no instrument
    const service = upstoxService(fetch.handler, credentials, catalog);
    await expect(service.read(upstoxRequest({ underlying: INDEX_NATIVE }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox native: derivative contract as underlying fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const derivative = future(IDX_FUT_CANON, "INDEX_FUTURE", INDEX_CANON, "2026-12-31", IDX_FUT_NATIVE);
    const catalog = new FakeCatalog([derivative], [mapping("UPSTOX", IDX_FUT_NATIVE, IDX_FUT_CANON, { instrument_key: IDX_FUT_NATIVE })]);
    const service = upstoxService(fetch.handler, credentials, catalog);
    await expect(service.read(upstoxRequest({ underlying: IDX_FUT_NATIVE }))).rejects.toThrow(/FUTURES_UNDERLYING_NOT_ELIGIBLE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox native: out-of-scope underlying fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const bankexCanon = "v1|BSE|INDEX|INDEX|CODE:BANKEX";
    const bankexNative = "BSE_INDEX|BANKEX";
    const bankex: CanonicalInstrument = {
      canonicalId: bankexCanon, identityKey: bankexCanon, identityVersion: 1,
      exchange: "BSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "BANKEX", displayName: "BANKEX", stableIdentifier: bankexNative,
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([bankex], [mapping("UPSTOX", bankexNative, bankexCanon)]);
    const service = upstoxService(fetch.handler, credentials, catalog);
    await expect(service.read(upstoxRequest({ underlying: bankexNative }))).rejects.toThrow(/FUTURES_UNDERLYING_OUT_OF_SCOPE/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS native: mismatched mapping exchange fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const bseSensexCanon = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const nativeSymbol = "NSE:SENSEX-BAD";
    const sensex: CanonicalInstrument = {
      canonicalId: bseSensexCanon, identityKey: bseSensexCanon, identityVersion: 1,
      exchange: "BSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "SENSEX", displayName: "S&P BSE SENSEX", stableIdentifier: nativeSymbol,
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([sensex], [{ ...mapping("FYERS", nativeSymbol, bseSensexCanon), exchange: "NSE" }]);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);
    await expect(service.read(fyersRequest({ underlying: nativeSymbol }))).rejects.toThrow(/FUTURES_MAPPING_EXCHANGE_MISMATCH/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("FYERS canonical-id: mismatched mapping exchange fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch(() => json(fyersChain()));
    const credentials = new FakeCredentials(FY_TOKEN_A);
    const bseSensexCanon = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const nativeSymbol = "BSE:SENSEX-INDEX";
    const sensex: CanonicalInstrument = {
      canonicalId: bseSensexCanon, identityKey: bseSensexCanon, identityVersion: 1,
      exchange: "BSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "SENSEX", displayName: "S&P BSE SENSEX", stableIdentifier: nativeSymbol,
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([sensex], [{ ...mapping("FYERS", nativeSymbol, bseSensexCanon), exchange: "NSE" }]);
    const service = fyersService(fetch.handler, credentials, undefined, catalog);
    await expect(
      service.read({ provider: "FYERS", underlying: bseSensexCanon, underlyingIsCanonicalId: true })
    ).rejects.toThrow(/FUTURES_MAPPING_EXCHANGE_MISMATCH/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });

  test("Upstox native: mismatched mapping exchange fails closed with zero provider calls and zero credential reads", async () => {
    const fetch = new FakeFetch((call) => json(upstoxQuotesResponse(call.url)));
    const credentials = new FakeCredentials(UP_TOKEN_A);
    const bseSensexCanon = "v1|BSE|INDEX|INDEX|CODE:SENSEX";
    const nativeSymbol = "NSE_INDEX|SENSEX-BAD";
    const sensex: CanonicalInstrument = {
      canonicalId: bseSensexCanon, identityKey: bseSensexCanon, identityVersion: 1,
      exchange: "BSE", segment: "INDEX", marketType: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "SENSEX", displayName: "S&P BSE SENSEX", stableIdentifier: nativeSymbol,
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    };
    const catalog = new FakeCatalog([sensex], [{ ...mapping("UPSTOX", nativeSymbol, bseSensexCanon), exchange: "NSE" }]);
    const service = upstoxService(fetch.handler, credentials, catalog);
    await expect(service.read(upstoxRequest({ underlying: nativeSymbol }))).rejects.toThrow(/FUTURES_MAPPING_EXCHANGE_MISMATCH/);
    expect(fetch.calls).toHaveLength(0);
    expect(credentials.reads).toHaveLength(0);
  });
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CandleInterval,
  CandleRangeRequest,
  CredentialStore,
  CredentialStoreStatus,
  HistoricalCandle,
  ProviderId,
  ProviderSettings
} from "../../packages/contracts/src/index";
import { AppSettings, CandleRepository, openDatabase } from "../../packages/database/src/index";
import { HistoricalCandleService, type HistoricalFetchOutcome, type HistoricalProvider } from "../../packages/market-core/src/index";
import {
  createFyersRestCooldown,
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING,
  FyersOptionChainAdapter,
  markFyersAccountBlock,
  type FyersRestCooldown
} from "../../packages/broker-fyers/src/index";
import {
  FyersHistoricalProvider,
  FYERS_EXPIRED_INTRADAY_BUDGET_SETTING,
  FYERS_EXPIRED_INTRADAY_ENABLED_SETTING,
  FYERS_EXPIRED_INTRADAY_PRIME_VERIFIED_SETTING,
  fyersExpiredIntradayCounterKey
} from "../../apps/api/src/fyers-historical-provider";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const CANON = "v1|NSE|EQ|EQ|CODE:SBIN";
const NATIVE_EQ = "NSE_EQ|INE848E01016";
const NATIVE_FO = "NSE_FO|73507|24-04-2025";
const APP_ID = "A1B2C3";
const TOKEN_A = "token-a";
const TOKEN_B = "token-b";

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
  private readonly values = new Map<string, string>();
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

/** Regular history: OI is appended positionally after index 5 (oi_flag=1). */
function regularResponse(): Response {
  return json({ s: "ok", candles: [[1767225600, 10, 12, 9, 11, 1000, 50]] });
}

/** Expired F&O: OI is columns-driven, placed at a NON-positional index. */
function expiredResponse(): Response {
  return json({
    s: "ok",
    columns: ["timestamp", "open", "high", "low", "close", "volume", "ignored", "open_interest", "greeks"],
    candles: [[1767225600, 10, 12, 9, 11, 1000, 999, 77, null]]
  });
}

function request(overrides: Partial<CandleRangeRequest> = {}): CandleRangeRequest {
  return {
    canonicalId: CANON, interval: "1D",
    fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-05T00:00:00Z"),
    nativeIdentifier: NATIVE_EQ, ...overrides
  };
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
  /** Seed the expired-intraday gate ON (default) so budget tests exercise the guard; false leaves it unset (production default: disabled). */
  expiredIntradayEnabled?: boolean;
} = {}) {
  const clock = { now: opts.now ?? NOW };
  const credentials = new FakeCredentials(opts.token === undefined ? TOKEN_A : opts.token);
  const settings = new FakeSettings();
  const appId = opts.appId === undefined ? APP_ID : opts.appId;
  if (appId !== null) settings.values.set(FYERS_APP_ID_SETTING, appId);
  if (opts.expiry !== undefined && opts.expiry !== null) settings.values.set(FYERS_EXPIRY_SETTING, opts.expiry);
  if (opts.expiredIntradayEnabled !== false) settings.values.set(FYERS_EXPIRED_INTRADAY_ENABLED_SETTING, "true");
  const fetch = new FakeFetch(opts.responder ?? (() => regularResponse()));
  const provider = new FyersHistoricalProvider({
    credentials, settings, fetchImpl: fetch.handler, now: () => clock.now,
    ...(opts.cooldown ? { cooldown: opts.cooldown } : {})
  });
  return { credentials, settings, fetch, provider, clock };
}

class FakeProvider implements HistoricalProvider {
  constructor(readonly id: ProviderId, private readonly candles: HistoricalCandle[]) {}
  async fetchCandles(req: CandleRangeRequest): Promise<HistoricalFetchOutcome> {
    return { candles: this.candles.filter((c) => c.tsMs >= req.fromMs && c.tsMs <= req.toMs) };
  }
}

describe("FyersHistoricalProvider (WP5B request-time credential wrapper)", () => {
  test("implements HistoricalProvider with fixed id FYERS", () => {
    const { provider } = harness();
    expect(provider.id).toBe("FYERS");
  });

  test("reads app_id from settings and access_token from credentials at request time on every call", async () => {
    const { credentials, settings, provider } = harness();
    await provider.fetchCandles(request());
    await provider.fetchCandles(request());
    expect(credentials.reads).toEqual([
      { provider: "FYERS", name: FYERS_ACCESS_TOKEN_CREDENTIAL },
      { provider: "FYERS", name: FYERS_ACCESS_TOKEN_CREDENTIAL }
    ]);
    expect(settings.reads.filter((k) => k === FYERS_APP_ID_SETTING)).toHaveLength(2);
    expect(settings.reads.filter((k) => k === FYERS_EXPIRY_SETTING)).toHaveLength(2);
  });

  test("regular history: interval mapping, date_format/range params, oi_flag/cont_flag, parsing and provenance", async () => {
    const cases: Array<[CandleInterval, string]> = [
      ["1m", "1"], ["2m", "2"], ["3m", "3"], ["5m", "5"], ["10m", "10"], ["15m", "15"],
      ["20m", "20"], ["30m", "30"], ["45m", "45"], ["60m", "60"], ["120m", "120"],
      ["240m", "240"], ["1D", "1D"], ["1W", "1W"], ["1M", "1M"]
    ];
    for (const [interval, resolution] of cases) {
      const { fetch, provider } = harness();
      // Completed Dec 2025 range for every interval: the default Jan 2026
      // range_to falls in the current 1W/1M candle at harness NOW (Jan 10),
      // so the completed-candle clamp would move it before range_from and
      // throw RANGE_ENDS_IN_INCOMPLETE_CANDLE before any fetch.
      const fromMs = Date.parse("2025-12-01T00:00:00Z");
      const toMs = Date.parse("2025-12-05T00:00:00Z");
      const outcome = await provider.fetchCandles(request({ interval, fromMs, toMs }));
      const call = fetch.calls[0]!;
      const p = paramsOf(call.url);
      expect(call.url).toContain("/data/history?");
      expect(call.url).not.toContain("/history/fno/expired");
      expect(p.get("symbol")).toBe(NATIVE_EQ);
      expect(p.get("resolution")).toBe(resolution);
      expect(p.get("date_format")).toBe("0");
      expect(p.get("range_from")).toBe(String(Math.floor(fromMs / 1000)));
      expect(p.get("range_to")).toBe(String(Math.floor(toMs / 1000)));
      expect(p.get("cont_flag")).toBe("1");
      expect(p.get("oi_flag")).toBe("1");
      expect(call.authorization).toBe(`${APP_ID}:${TOKEN_A}`);
      expect(outcome.candles.length).toBe(1);
      const candle = outcome.candles[0]!;
      expect(candle.interval).toBe(interval);
      expect(candle.open).toBe(10);
      expect(candle.high).toBe(12);
      expect(candle.low).toBe(9);
      expect(candle.close).toBe(11);
      expect(candle.volume).toBe(1000);
      expect(candle.oi).toBe(50);
      expect(candle.provider).toBe("FYERS");
      expect(candle.provenance.source).toBe("provider-rest");
      expect(candle.provenance.provider).toBe("FYERS");
      expect(candle.receivedAtMs).toBe(NOW);
    }
  });

  test("regular history allows active 180m (official docs list 180) and rejects expired 1M pre-network", async () => {
    // WP 4B-1a: 180 is a supported active resolution; expired monthly is not
    // available ("coming soon") and must be rejected before any network call.
    const active180 = harness();
    await active180.provider.fetchCandles(request({ interval: "180m" }));
    expect(paramsOf(active180.fetch.calls[0]!.url).get("resolution")).toBe("180");
    expect(active180.fetch.calls.length).toBe(1);

    const expiredMonthly = harness();
    await expect(
      expiredMonthly.provider.fetchCandles(request({ expired: true, interval: "1M", nativeIdentifier: NATIVE_FO }))
    ).rejects.toThrow("UNSUPPORTED_RESOLUTION");
    expect(expiredMonthly.fetch.calls.length).toBe(0);
  });

  test("expired F&O history uses the distinct endpoint and columns-driven OI (not positional)", async () => {
    const { fetch, provider } = harness({ responder: () => expiredResponse() });
    const outcome = await provider.fetchCandles(request({
      expired: true, interval: "5m", nativeIdentifier: NATIVE_FO
    }));
    const call = fetch.calls[0]!;
    const p = paramsOf(call.url);
    expect(call.url).toContain("/data/history/fno/expired/historical-data?");
    expect(call.url).not.toContain("/data/history?");
    expect(p.get("symbol")).toBe(NATIVE_FO);
    expect(p.get("resolution")).toBe("5");
    expect(p.get("date_format")).toBe("0");
    expect(p.get("include_oi")).toBe("1");
    expect(p.get("include_greeks")).toBe("0");
    expect(p.get("cont_flag")).toBeNull();
    expect(p.get("oi_flag")).toBeNull();
    expect(call.authorization).toBe(`${APP_ID}:${TOKEN_A}`);
    expect(outcome.candles.length).toBe(1);
    // OI comes from the "open_interest" column (index 7), NOT the positional
    // index 6 value (999). This proves columns-driven mapping.
    expect(outcome.candles[0]!.oi).toBe(77);
    expect(outcome.candles[0]!.close).toBe(11);
    expect(outcome.candles[0]!.provider).toBe("FYERS");
  });

  test("expired F&O supports the 180-minute resolution and s=no_data is an honest empty result", async () => {
    const { fetch, provider } = harness({ responder: () => expiredResponse() });
    await provider.fetchCandles(request({ expired: true, interval: "180m", nativeIdentifier: NATIVE_FO }));
    expect(paramsOf(fetch.calls[0]!.url).get("resolution")).toBe("180");

    const empty = harness({ responder: () => json({ s: "no_data", candles: [] }) });
    const outcome = await empty.provider.fetchCandles(request({ expired: true, interval: "1D", nativeIdentifier: NATIVE_FO }));
    expect(outcome.candles.length).toBe(0);
    expect(outcome.noData).toBe(true);
  });

  test("missing/empty app_id or access_token fails closed with a value-free error and no fetch", async () => {
    for (const appId of [null, "", "   "]) {
      const { fetch, provider } = harness({ appId });
      let message = "";
      try { await provider.fetchCandles(request()); } catch (error) {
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
      try { await provider.fetchCandles(request()); } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("FYERS_AUTH_REQUIRED");
      expect(message).not.toContain(TOKEN_A);
      expect(fetch.calls.length).toBe(0);
    }
  });

  test("token rotation between calls is honored (new app_id:access_token used on next call)", async () => {
    const { credentials, settings, fetch, provider } = harness({ token: TOKEN_A });
    await provider.fetchCandles(request());
    expect(fetch.calls[0]!.authorization).toBe(`${APP_ID}:${TOKEN_A}`);

    credentials.setToken(TOKEN_B);
    await provider.fetchCandles(request());
    expect(fetch.calls[1]!.authorization).toBe(`${APP_ID}:${TOKEN_B}`);

    settings.values.set(FYERS_APP_ID_SETTING, "NEWAPP");
    await provider.fetchCandles(request());
    expect(fetch.calls[2]!.authorization).toBe(`NEWAPP:${TOKEN_B}`);
    expect(credentials.reads.length).toBe(3); // re-read on every call
    expect(settings.reads.filter((k) => k === FYERS_APP_ID_SETTING).length).toBe(3);
  });

  test("shared cooldown is preserved with an injected instance across calls and token rotation", async () => {
    const cooldown = createFyersRestCooldown();
    const { credentials, fetch, provider, clock } = harness({
      cooldown, responder: () => json({}, 429, { "retry-after": "5" })
    });
    await expect(provider.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(fetch.calls.length).toBe(1);
    // The injected instance was mutated by the history adapter's throttle.
    expect(cooldown.dataApi.notBeforeMs).toBe(clock.now + 5000);
    expect(provider.getCooldown().dataApi.notBeforeMs).toBe(clock.now + 5000);

    // A rotated token constructs a fresh adapter but reuses the SAME cooldown,
    // so the account/category block is not bypassed.
    credentials.setToken(TOKEN_B);
    await expect(provider.fetchCandles(request())).rejects.toThrow("FYERS_DATA_API_COOLDOWN");
    expect(fetch.calls.length).toBe(1); // no second network call while blocked

    // After the reset time a fresh attempt is allowed and parses normally.
    clock.now = NOW + 6000;
    fetch.calls.length = 0;
    (fetch as unknown as { responder: (u: string, i: number) => Response }).responder = () => regularResponse();
    const outcome = await provider.fetchCandles(request());
    expect(outcome.candles.length).toBe(1);
  });

  test("shared cooldown blocks the option-chain adapter too (cross-adapter account/category state)", async () => {
    const cooldown = createFyersRestCooldown();
    const { fetch, provider } = harness({
      cooldown, responder: () => json({}, 429, { "retry-after": "5" })
    });
    await expect(provider.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");

    const optionChain = new FyersOptionChainAdapter({
      token: `${APP_ID}:${TOKEN_A}`, cooldown, fetchImpl: fetch.handler, now: () => NOW
    });
    await expect(optionChain.fetchOptionChain({
      underlyingCanonicalId: CANON, expiryDate: "2026-01-15", nativeIdentifier: NATIVE_FO
    })).rejects.toThrow("FYERS_DATA_API_COOLDOWN");
    // The option-chain adapter was blocked before making any network call.
    expect(fetch.calls.length).toBe(1);
  });

  test("cooldown and account-block errors are classified honestly by the service (no fabricated candles)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5b-block-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const candles = new CandleRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const cooldown = createFyersRestCooldown();
      markFyersAccountBlock(cooldown, NOW + 60_000, "daily account block");
      const provider = new FyersHistoricalProvider({
        credentials: new FakeCredentials(TOKEN_A),
        settings: new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID }),
        fetchImpl: new FakeFetch(() => regularResponse()).handler,
        now: () => NOW, cooldown
      });
      const service = new HistoricalCandleService({ candles, settings, providers: [provider], now: () => NOW });
      // AUTO: a blocked provider is ineligible, so it is skipped instead of
      // being attempted and blocking the operation (P1-03 selection policy).
      const auto = await service.fetchOnDemand(request());
      expect(auto.providersTried).toEqual([]);
      // MANUAL: the explicit provider is still tried and classified honestly.
      const result = await service.fetchOnDemand(request({ routingMode: "MANUAL", provider: "FYERS" }));
      expect(result.candles.length).toBe(0);
      expect(result.providersTried).toEqual(["FYERS"]);
      expect(result.unavailable.length).toBe(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.unavailable[0]!.detail).toContain("FYERS_ACCOUNT_BLOCK");
      expect(candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(0);
      // Transient/account blocks are reported, never negatively cached.
      expect(candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });

  test("no fabricated candles on malformed 200, 403, 429, missing credential or expired-token paths", async () => {
    const scenarios: Array<{
      appId?: string | null; token?: string | null; expiry?: string | null; responder: () => Response;
    }> = [
      { responder: () => json({ unexpected: true }) },
      { responder: () => json({}, 403) },
      { responder: () => json({}, 429, { "retry-after": "5" }) },
      { token: null, responder: () => regularResponse() },
      { appId: null, responder: () => regularResponse() },
      { expiry: new Date(NOW - 1000).toISOString(), responder: () => regularResponse() }
    ];
    for (const scenario of scenarios) {
      const { provider } = harness(scenario);
      let outcome: HistoricalFetchOutcome | null = null;
      try { outcome = await provider.fetchCandles(request()); } catch {
        // Thrown errors are the expected fail-closed path; no outcome is produced.
      }
      expect(outcome === null || outcome.candles.length === 0).toBe(true);
    }
  });

  test("daily 06:30 IST expiry is handled honestly: known past expiry fails closed, future/unknown proceed", async () => {
    const past = harness({ expiry: new Date(NOW - 1000).toISOString() });
    let message = "";
    try { await past.provider.fetchCandles(request()); } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("FYERS_TOKEN_EXPIRED");
    expect(message).not.toContain(TOKEN_A);
    expect(past.fetch.calls.length).toBe(0); // no network call, no silent retry

    const future = harness({ expiry: new Date(NOW + 60 * 60 * 1000).toISOString() });
    const futureOutcome = await future.provider.fetchCandles(request());
    expect(futureOutcome.candles.length).toBe(1);
    expect(future.fetch.calls.length).toBe(1);

    // Unknown expiry is not invented — proceed honestly and let the adapter
    // surface any provider-level auth error.
    const unknown = harness();
    const unknownOutcome = await unknown.provider.fetchCandles(request());
    expect(unknownOutcome.candles.length).toBe(1);
  });

  test("candles persist via CandleRepository through HistoricalCandleService; first-write-wins and conflict notes intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5b-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const candles = new CandleRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const fetch = new FakeFetch(() => regularResponse());
      const provider = new FyersHistoricalProvider({
        credentials: new FakeCredentials(TOKEN_A),
        settings: new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID }),
        fetchImpl: fetch.handler, now: () => NOW
      });
      const service = new HistoricalCandleService({ candles, settings, providers: [provider], now: () => NOW });

      const req = request({ fromMs: Date.parse("2025-12-31T18:30:00Z") }); // IST Jan 1 day start
      const first = await service.fetchOnDemand(req);
      expect(first.providersTried).toEqual(["FYERS"]);
      expect(first.conflicts).toBe(0);
      expect(first.candles.length).toBe(1);
      const stored = candles.getCandles(CANON, "1D", 0, 9999999999999);
      expect(stored.length).toBe(1);
      expect(stored[0]!.close).toBe(11);
      expect(stored[0]!.oi).toBe(50);
      expect(stored[0]!.provider).toBe("FYERS");
      expect(stored[0]!.provenance.source).toBe("provider-rest");

      // Repeated fetch is idempotent — no duplicate, no overwrite.
      const second = await service.fetchOnDemand(req);
      expect(second.conflicts).toBe(0);
      expect(candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(1);

      // A conflicting value from another provider is recorded, never applied.
      const conflicting: HistoricalCandle = { ...stored[0]!, close: 99, provider: "UPSTOX" };
      const conflictService = new HistoricalCandleService({
        candles, settings, providers: [new FakeProvider("UPSTOX", [conflicting])], now: () => NOW
      });
      const conflictResult = await conflictService.fetchOnDemand(req);
      expect(conflictResult.conflicts).toBe(1);
      expect(candles.getCandles(CANON, "1D", 0, 9999999999999)[0]!.close).toBe(11);
      const notes = candles.getRangeNotes(CANON, "1D", 0, 9999999999999);
      expect(notes.some((n) => n.kind === "CONFLICT" && n.provider === "UPSTOX")).toBe(true);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });

  test("service reports missing app_id/token auth failure honestly and stores no candles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5b-auth-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const candles = new CandleRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const provider = new FyersHistoricalProvider({
        credentials: new FakeCredentials(null),
        settings: new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID }),
        fetchImpl: new FakeFetch(() => regularResponse()).handler, now: () => NOW
      });
      const service = new HistoricalCandleService({ candles, settings, providers: [provider], now: () => NOW });
      const result = await service.fetchOnDemand(request());
      expect(result.candles.length).toBe(0);
      expect(result.providersTried).toEqual(["FYERS"]);
      expect(result.unavailable.length).toBe(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.unavailable[0]!.detail).toContain("FYERS_AUTH_REQUIRED");
      expect(candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(0);
      // Auth-required is report-only, never negatively cached as a permanent note.
      expect(candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });
});

// --- WP 4B-1b: FYERS expired-intraday persistent daily budget guard ---
describe("FyersHistoricalProvider expired-intraday budget guard (WP 4B-1b)", () => {
  const EXPIRED_NATIVE = "NSE:NIFTY26D0822400CE";
  function expiredIntraday(overrides: Partial<CandleRangeRequest> = {}): CandleRangeRequest {
    return request({
      expired: true, interval: "5m", nativeIdentifier: EXPIRED_NATIVE,
      fromMs: Date.parse("2025-12-01T00:00:00Z"), toMs: Date.parse("2025-12-05T00:00:00Z"),
      ...overrides
    });
  }

  test("default budget 10/day: 10 physical requests succeed, 11th is refused pre-fetch", async () => {
    const { fetch, provider, settings } = harness({ responder: () => expiredResponse() });
    for (let i = 0; i < 10; i++) await provider.fetchCandles(expiredIntraday());
    expect(fetch.calls.length).toBe(10);
    await expect(provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(fetch.calls.length).toBe(10); // refused before any physical request
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBe("10");
  });

  test("budget override setting is respected and the error is value-free", async () => {
    const { fetch, provider, settings } = harness({ responder: () => expiredResponse() });
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "2");
    await provider.fetchCandles(expiredIntraday());
    await provider.fetchCandles(expiredIntraday());
    let message = "";
    try { await provider.fetchCandles(expiredIntraday()); } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(message).not.toContain(TOKEN_A);
    expect(message).not.toContain(APP_ID);
    expect(fetch.calls.length).toBe(2);
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBe("2");
  });

  test("invalid/non-positive override falls back fail-safe to 10", async () => {
    for (const invalid of ["abc", "0", "-5", "2.5", ""]) {
      const { fetch, provider, settings } = harness({ responder: () => expiredResponse() });
      await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, invalid);
      // Three successes prove the value was not parsed as 0/2; full 10-limit
      // behaviour for an invalid value is proven by the next test.
      for (let i = 0; i < 3; i++) await provider.fetchCandles(expiredIntraday());
      expect(fetch.calls.length).toBe(3);
    }
    const full = harness({ responder: () => expiredResponse() });
    await full.settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "not-a-number");
    for (let i = 0; i < 10; i++) await full.provider.fetchCandles(expiredIntraday());
    await expect(full.provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(full.fetch.calls.length).toBe(10);
  });

  test("expired daily/weekly are NOT counted against the intraday budget", async () => {
    const { fetch, provider, settings } = harness({ responder: () => expiredResponse() });
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "1");
    for (let i = 0; i < 3; i++) await provider.fetchCandles(expiredIntraday({ interval: "1D" }));
    for (let i = 0; i < 2; i++) await provider.fetchCandles(expiredIntraday({ interval: "1W" }));
    expect(fetch.calls.length).toBe(5);
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBeNull();
    // Expired monthly is rejected by the adapter pre-fetch and also not counted.
    await expect(provider.fetchCandles(expiredIntraday({ interval: "1M" }))).rejects.toThrow("UNSUPPORTED_RESOLUTION");
    expect(fetch.calls.length).toBe(5);
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBeNull();
  });

  test("active (non-expired) intraday is NOT counted", async () => {
    const { fetch, provider, settings } = harness();
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "1");
    for (let i = 0; i < 3; i++) await provider.fetchCandles(request({ interval: "5m" }));
    expect(fetch.calls.length).toBe(3);
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBeNull();
  });

  test("counter persists across wrapper instances (restart simulation)", async () => {
    const settings = new FakeSettings({ [FYERS_APP_ID_SETTING]: APP_ID, [FYERS_EXPIRED_INTRADAY_ENABLED_SETTING]: "true" });
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "2");
    const credentials = new FakeCredentials(TOKEN_A);
    const fetch = new FakeFetch(() => expiredResponse());
    const first = new FyersHistoricalProvider({ credentials, settings, fetchImpl: fetch.handler, now: () => NOW });
    await first.fetchCandles(expiredIntraday());
    // New wrapper instance (fresh cooldown/cache) over the same durable settings.
    const second = new FyersHistoricalProvider({ credentials, settings, fetchImpl: fetch.handler, now: () => NOW });
    await second.fetchCandles(expiredIntraday());
    await expect(second.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(fetch.calls.length).toBe(2);
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBe("2");
  });

  test("IST date rollover resets the budget naturally by counter key date", async () => {
    const { fetch, provider, settings, clock } = harness({ responder: () => expiredResponse() });
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "1");
    await provider.fetchCandles(expiredIntraday());
    await expect(provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(fetch.calls.length).toBe(1);
    // 2026-01-10T18:30:00Z is 2026-01-11 00:00 IST — the next IST calendar day.
    clock.now = Date.parse("2026-01-10T18:30:00.000Z");
    await provider.fetchCandles(expiredIntraday());
    expect(fetch.calls.length).toBe(2);
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBe("1");
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-11"))).toBe("1");
  });

  test("multi-chunk expired intraday counts each physical chunk request", async () => {
    const day = 24 * 60 * 60 * 1000;
    const fromMs = Date.parse("2025-01-01T00:00:00.000Z");
    const toMs = fromMs + 250 * day; // 3 chunks of <=100 days in the adapter
    const { fetch, provider, settings } = harness({
      responder: () => expiredResponse(), now: toMs + day
    });
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "2");
    await expect(provider.fetchCandles(expiredIntraday({ fromMs, toMs }))).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(fetch.calls.length).toBe(2); // third chunk refused pre-fetch
    const counters = Object.entries(await settings.all()).filter(([k]) => k.startsWith("fyers.expiredIntraday."));
    expect(counters).toHaveLength(1);
    expect(counters[0]![1]).toBe("2");
  });

  test("adapter retries count as physical requests against the budget", async () => {
    let attempts = 0;
    const { fetch, provider, settings } = harness({
      responder: () => {
        attempts++;
        if (attempts === 1) throw new Error("network down");
        return expiredResponse();
      }
    });
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "2");
    const outcome = await provider.fetchCandles(expiredIntraday());
    expect(outcome.candles.length).toBe(1);
    expect(fetch.calls.length).toBe(2); // failed attempt + retry both counted
    expect(await settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBe("2");
    await expect(provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(fetch.calls.length).toBe(2);
  });

  test("gate default off: unset or false enabled flag refuses expired intraday pre-fetch", async () => {
    const unset = harness({ responder: () => expiredResponse(), expiredIntradayEnabled: false });
    await expect(unset.provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_DISABLED");
    expect(unset.fetch.calls.length).toBe(0);
    expect(await unset.settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBeNull();

    const off = harness({ responder: () => expiredResponse() });
    await off.settings.set(FYERS_EXPIRED_INTRADAY_ENABLED_SETTING, "false");
    await expect(off.provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_DISABLED");
    expect(off.fetch.calls.length).toBe(0);

    // Non-expired-intraday paths are unaffected by the gate.
    const active = harness({ expiredIntradayEnabled: false });
    const outcome = await active.provider.fetchCandles(request({ interval: "5m" }));
    expect(outcome.candles.length).toBe(1);
    expect(active.fetch.calls.length).toBe(1);
  });

  test("malformed stored counter fails closed instead of resetting the budget to zero", async () => {
    for (const bad of ["abc", "-1", "2.5", "1e3", "9999999999999999999999"]) {
      const { fetch, provider, settings } = harness({ responder: () => expiredResponse() });
      await settings.set(fyersExpiredIntradayCounterKey("2026-01-10"), bad);
      await expect(provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_COUNTER_INVALID");
      expect(fetch.calls.length).toBe(0);
    }
  });

  test("budget override above 10 requires Prime-verified attestation; otherwise capped at 10", async () => {
    const capped = harness({ responder: () => expiredResponse() });
    await capped.settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "50");
    for (let i = 0; i < 10; i++) await capped.provider.fetchCandles(expiredIntraday());
    await expect(capped.provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(capped.fetch.calls.length).toBe(10);

    const prime = harness({ responder: () => expiredResponse() });
    await prime.settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "50");
    await prime.settings.set(FYERS_EXPIRED_INTRADAY_PRIME_VERIFIED_SETTING, "true");
    for (let i = 0; i < 11; i++) await prime.provider.fetchCandles(expiredIntraday());
    expect(prime.fetch.calls.length).toBe(11);
    expect(await prime.settings.get(fyersExpiredIntradayCounterKey("2026-01-10"))).toBe("11");
  });

  test("unsafe-integer budget override falls back to 10 even when Prime-attested", async () => {
    const { fetch, provider, settings } = harness({ responder: () => expiredResponse() });
    await settings.set(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING, "9999999999999999999999");
    await settings.set(FYERS_EXPIRED_INTRADAY_PRIME_VERIFIED_SETTING, "true");
    for (let i = 0; i < 10; i++) await provider.fetchCandles(expiredIntraday());
    await expect(provider.fetchCandles(expiredIntraday())).rejects.toThrow("FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED");
    expect(fetch.calls.length).toBe(10);
  });
});

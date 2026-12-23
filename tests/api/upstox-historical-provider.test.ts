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
  ProviderId
} from "../../packages/contracts/src/index";
import { AppSettings, CandleRepository, openDatabase } from "../../packages/database/src/index";
import { HistoricalCandleService, FYERS_EMERGENCY_RATE_GATE_LIMITS, type HistoricalFetchOutcome, type HistoricalProvider } from "../../packages/market-core/src/index";
import { UpstoxHistoricalProvider } from "../../apps/api/src/upstox-historical-provider";
import { isUpstoxOperationallyAvailable, selectRateGateLimits } from "../../apps/api/src/provider-availability";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const CANON = "v1|NSE|EQ|EQ|CODE:SBIN";
const NATIVE_EQ = "NSE_EQ|INE848E01016";
const NATIVE_FO = "NSE_FO|73507|24-04-2025";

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

function successResponse(): Response {
  return json({ status: "success", data: { candles: [["2026-01-02T00:00:00+05:30", 10, 12, 9, 11, 1000, 50]] } });
}

function request(overrides: Partial<CandleRangeRequest> = {}): CandleRangeRequest {
  return {
    canonicalId: CANON, interval: "1D",
    fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-05T00:00:00Z"),
    nativeIdentifier: NATIVE_EQ, ...overrides
  };
}

function harness(opts: {
  token?: string | null;
  responder?: (url: string, index: number) => Response;
  now?: number;
} = {}) {
  const clock = { now: opts.now ?? NOW };
  const credentials = new FakeCredentials(opts.token === undefined ? "token-a" : opts.token);
  const fetch = new FakeFetch(opts.responder ?? (() => successResponse()));
  const provider = new UpstoxHistoricalProvider({
    credentials, fetchImpl: fetch.handler, now: () => clock.now
  });
  return { credentials, fetch, provider, clock };
}

class FakeProvider implements HistoricalProvider {
  constructor(readonly id: ProviderId, private readonly candles: HistoricalCandle[]) {}
  async fetchCandles(req: CandleRangeRequest): Promise<HistoricalFetchOutcome> {
    return { candles: this.candles.filter((c) => c.tsMs >= req.fromMs && c.tsMs <= req.toMs) };
  }
}

describe("UpstoxHistoricalProvider (WP5A request-time credential wrapper)", () => {
  test("implements HistoricalProvider with fixed id UPSTOX", () => {
    const { provider } = harness();
    expect(provider.id).toBe("UPSTOX");
  });

  test("reads the credential store at request time on every call (provider + credential name)", async () => {
    const { credentials, provider } = harness();
    await provider.fetchCandles(request());
    await provider.fetchCandles(request());
    expect(credentials.reads).toEqual([
      { provider: "UPSTOX", name: "analytics_token" },
      { provider: "UPSTOX", name: "analytics_token" }
    ]);
  });

  test("active-history V3 response shapes for every supported canonical interval class", async () => {
    const cases: Array<[CandleInterval, string]> = [
      ["1m", "minutes/1"], ["2m", "minutes/2"], ["3m", "minutes/3"], ["5m", "minutes/5"],
      ["10m", "minutes/10"], ["15m", "minutes/15"], ["20m", "minutes/20"], ["30m", "minutes/30"],
      ["45m", "minutes/45"], ["60m", "minutes/60"], ["120m", "minutes/120"], ["180m", "minutes/180"],
      ["240m", "minutes/240"], ["1D", "days/1"], ["1W", "weeks/1"], ["1M", "months/1"]
    ];
    for (const [interval, mapping] of cases) {
      const { fetch, provider } = harness();
      // Wide IST-aligned range: the fixed fixture candle (Jan 2 IST) must stay
      // in window after canonical 1W/1M period anchoring.
      const outcome = await provider.fetchCandles(request({ interval, fromMs: Date.parse("2025-12-01T00:00:00+05:30") }));
      const call = fetch.calls[0]!;
      expect(call.url).toContain(`/v3/historical-candle/${encodeURIComponent(NATIVE_EQ)}/${mapping}/`);
      expect(call.url).not.toContain("/v2/expired-instruments");
      expect(call.authorization).toBe("Bearer token-a");
      expect(outcome.candles.length).toBe(1);
      const candle = outcome.candles[0]!;
      expect(candle.interval).toBe(interval);
      expect(candle.open).toBe(10);
      expect(candle.high).toBe(12);
      expect(candle.low).toBe(9);
      expect(candle.close).toBe(11);
      expect(candle.volume).toBe(1000);
      expect(candle.oi).toBe(50);
      expect(candle.provider).toBe("UPSTOX");
      expect(candle.provenance.source).toBe("provider-rest");
      expect(candle.provenance.provider).toBe("UPSTOX");
      expect(candle.receivedAtMs).toBe(NOW);
    }
  });

  test("expired history uses the restricted V2 interval tokens and a distinct endpoint", async () => {
    const cases: Array<[CandleInterval, string]> = [
      ["1m", "1minute"], ["3m", "3minute"], ["5m", "5minute"],
      ["15m", "15minute"], ["30m", "30minute"], ["1D", "day"]
    ];
    for (const [interval, token] of cases) {
      const { fetch, provider } = harness();
      await provider.fetchCandles(request({ expired: true, interval, nativeIdentifier: NATIVE_FO }));
      const call = fetch.calls[0]!;
      expect(call.url).toContain(`/v2/expired-instruments/historical-candle/${encodeURIComponent(NATIVE_FO)}/${token}/`);
      expect(call.url).not.toContain("/v3/historical-candle");
    }
  });

  test("expired history rejects intervals outside the documented restricted set", async () => {
    // Plan §7.3 / official Upstox expired-history docs: only 1m,3m,5m,15m,30m,1D.
    // 1W/1M are excluded even though the protected adapter maps them to
    // undocumented week/month tokens; the wrapper enforces the gate.
    for (const interval of [
      "2m", "10m", "20m", "45m", "60m", "120m", "180m", "240m", "1W", "1M"
    ] as CandleInterval[]) {
      const { fetch, provider } = harness();
      await expect(
        provider.fetchCandles(request({ expired: true, interval, nativeIdentifier: NATIVE_FO }))
      ).rejects.toThrow("UNSUPPORTED_EXPIRED_INTERVAL");
      expect(fetch.calls.length).toBe(0); // rejected before any network call
    }
  });

  test("expired-history Plus entitlement failure is honest (403 -> ENTITLEMENT_REQUIRED)", async () => {
    const { provider } = harness({ responder: () => json({}, 403) });
    await expect(
      provider.fetchCandles(request({ expired: true, interval: "5m", nativeIdentifier: NATIVE_FO }))
    ).rejects.toThrow("ENTITLEMENT_REQUIRED");
  });

  test("missing/empty token fails closed with a value-free auth-needed error and no fetch", async () => {
    for (const token of [null, "", "   "]) {
      const { fetch, provider } = harness({ token });
      let message = "";
      try {
        await provider.fetchCandles(request());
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
    await provider.fetchCandles(request());
    expect(fetch.calls[0]!.authorization).toBe("Bearer token-a");

    credentials.setToken("token-b");
    await provider.fetchCandles(request());
    expect(fetch.calls[1]!.authorization).toBe("Bearer token-b");
    expect(fetch.calls[1]!.authorization).not.toBe(fetch.calls[0]!.authorization);
    expect(credentials.reads.length).toBe(2); // re-read on every call
  });

  test("retry/throttle and scoped cooldown are preserved across same-token calls", async () => {
    const { fetch, provider, clock } = harness({
      responder: () => json({}, 429, { "retry-after": "5" })
    });
    await expect(provider.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(fetch.calls.length).toBe(1);

    // Same token -> cached adapter -> its scoped cooldown blocks the next call.
    await expect(provider.fetchCandles(request())).rejects.toThrow("COOLDOWN");
    expect(fetch.calls.length).toBe(1); // no second network call while blocked

    // After the reset time a fresh attempt is allowed and parses normally.
    clock.now = NOW + 6000;
    fetch.calls.length = 0;
    (fetch as unknown as { responder: (u: string, i: number) => Response }).responder = () => successResponse();
    const outcome = await provider.fetchCandles(request());
    expect(outcome.candles.length).toBe(1);
  });

  test("no fabricated candles on malformed 200, 403, 429 or missing-token error paths", async () => {
    const scenarios: Array<{ token: string | null; responder: () => Response }> = [
      { token: "token-a", responder: () => json({ unexpected: true }) },
      { token: "token-a", responder: () => json({}, 403) },
      { token: "token-a", responder: () => json({}, 429, { "retry-after": "5" }) },
      { token: null, responder: () => successResponse() }
    ];
    for (const scenario of scenarios) {
      const { provider } = harness({ token: scenario.token, responder: scenario.responder });
      let outcome: HistoricalFetchOutcome | null = null;
      try {
        outcome = await provider.fetchCandles(request());
      } catch {
        // Thrown errors are the expected fail-closed path; no outcome is produced.
      }
      expect(outcome === null || outcome.candles.length === 0).toBe(true);
    }
  });

  test("candles persist via CandleRepository through HistoricalCandleService; first-write-wins and conflict notes intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5a-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const candles = new CandleRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const credentials = new FakeCredentials("token-a");
      const fetch = new FakeFetch(() => successResponse());
      const provider = new UpstoxHistoricalProvider({
        credentials, fetchImpl: fetch.handler, now: () => NOW
      });
      const service = new HistoricalCandleService({
        candles, settings, providers: [provider], now: () => NOW
      });

      const req = request();
      const first = await service.fetchOnDemand(req);
      expect(first.providersTried).toEqual(["UPSTOX"]);
      expect(first.conflicts).toBe(0);
      expect(first.candles.length).toBe(1);
      const stored = candles.getCandles(CANON, "1D", 0, 9999999999999);
      expect(stored.length).toBe(1);
      expect(stored[0]!.close).toBe(11);
      expect(stored[0]!.provider).toBe("UPSTOX");
      expect(stored[0]!.provenance.source).toBe("provider-rest");

      // Repeated fetch is idempotent — no duplicate, no overwrite.
      const second = await service.fetchOnDemand(req);
      expect(second.conflicts).toBe(0);
      expect(candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(1);

      // A conflicting value from another provider is recorded, never applied.
      const conflicting: HistoricalCandle = { ...stored[0]!, close: 99, provider: "FYERS" };
      const conflictService = new HistoricalCandleService({
        candles, settings, providers: [new FakeProvider("FYERS", [conflicting])], now: () => NOW
      });
      const conflictResult = await conflictService.fetchOnDemand(req);
      expect(conflictResult.conflicts).toBe(1);
      expect(candles.getCandles(CANON, "1D", 0, 9999999999999)[0]!.close).toBe(11);
      const notes = candles.getRangeNotes(CANON, "1D", 0, 9999999999999);
      expect(notes.some((n) => n.kind === "CONFLICT" && n.provider === "FYERS")).toBe(true);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });

  test("service reports missing-token auth failure honestly and stores no candles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-wp5a-auth-"));
    const handle = openDatabase({ dbPath: join(dir, "h.sqlite"), migrate: true });
    try {
      const candles = new CandleRepository(handle.db, handle.sqlite);
      const settings = new AppSettings(handle.db);
      const provider = new UpstoxHistoricalProvider({
        credentials: new FakeCredentials(null), fetchImpl: new FakeFetch(() => successResponse()).handler, now: () => NOW
      });
      const service = new HistoricalCandleService({
        candles, settings, providers: [provider], now: () => NOW
      });
      const result = await service.fetchOnDemand(request());
      expect(result.candles.length).toBe(0);
      expect(result.providersTried).toEqual(["UPSTOX"]);
      expect(result.unavailable.length).toBe(1);
      expect(result.unavailable[0]!.reasonCode).toBe("REQUEST_ERROR");
      expect(result.unavailable[0]!.detail).toContain("UPSTOX_AUTH_REQUIRED");
      expect(candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(0);
      // Auth-required is report-only, never negatively cached as a permanent note.
      expect(candles.getRangeNotes(CANON, "1D", 0, 9999999999999).length).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });
});

describe("operation-level emergency availability (P1-04)", () => {
  test("authenticated but in cooldown selects the FYERS emergency limits", async () => {
    const { provider } = harness({ responder: () => json({}, 429, { "retry-after": "5" }) });
    await expect(provider.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    const operation = provider.getOperationalAvailability();
    expect(operation).toEqual({ available: false, reason: "COOLDOWN" });
    expect(provider.getEligibility()).toEqual({ eligible: false, reason: "COOLDOWN" });
    // Auth alone is not availability: the emergency limit set is selected.
    const available = isUpstoxOperationallyAvailable({ authState: () => "AUTHENTICATED", historical: () => operation });
    expect(available).toBe(false);
    expect(selectRateGateLimits({ provider: "FYERS", bucket: "data" }, available)).toBe(FYERS_EMERGENCY_RATE_GATE_LIMITS);
    // Other domains and an available Upstox keep normal limits.
    expect(selectRateGateLimits({ provider: "UPSTOX", bucket: "historical" }, available)).toBeUndefined();
    expect(selectRateGateLimits({ provider: "FYERS", bucket: "data" }, true)).toBeUndefined();
  });

  test("a recent failure without cooldown also marks the operation unavailable; auth state still gates", async () => {
    const { provider } = harness({ responder: () => json({}, 403) });
    await expect(provider.fetchCandles(request())).rejects.toThrow("ENTITLEMENT_REQUIRED");
    expect(provider.getOperationalAvailability()).toEqual({ available: false, reason: "RECENT_FAILURE" });
    expect(isUpstoxOperationallyAvailable({ authState: () => "AUTHENTICATED", historical: () => provider.getOperationalAvailability() })).toBe(false);
    // A clean provider is available, and a logged-out registry state is never available.
    const clean = harness();
    expect(clean.provider.getOperationalAvailability()).toEqual({ available: true, reason: null });
    expect(isUpstoxOperationallyAvailable({ authState: () => "AUTHENTICATED", historical: () => clean.provider.getOperationalAvailability() })).toBe(true);
    expect(isUpstoxOperationallyAvailable({ authState: () => "NOT_CONFIGURED", historical: () => clean.provider.getOperationalAvailability() })).toBe(false);
  });
});

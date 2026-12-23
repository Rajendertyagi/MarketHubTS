import { describe, expect, test } from "bun:test";
import {
  hasWeeklyExpiry,
  normalizeUnderlyingCode,
  relativeExpiryKeyword,
  weeklyExpiryWeekday,
  type CandleRangeRequest,
  type HistoricalCandle,
  type ProviderId
} from "../../packages/contracts/src/index";
import {
  HistoricalCandleService,
  type CandleStore,
  type HistoricalFetchOutcome,
  type HistoricalProvider,
  type ProviderRoutingSignal,
  type RetentionReader
} from "../../packages/market-core/src/index";

const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY";
// IST-aligned day starts: 1D candle timestamps canonicalize to IST day starts.
const FROM = Date.parse("2026-01-01T00:00:00+05:30");
const TO = Date.parse("2026-01-05T00:00:00+05:30");

class FakeProvider implements HistoricalProvider {
  calls: CandleRangeRequest[] = [];
  constructor(
    readonly id: ProviderId,
    private readonly handler: (request: CandleRangeRequest) => HistoricalFetchOutcome | Promise<HistoricalFetchOutcome>,
    readonly capabilities?: { expired?: boolean },
    private readonly eligibility?: { eligible: boolean; reason?: string },
    private readonly signal?: ProviderRoutingSignal
  ) {}
  getEligibility() {
    return this.eligibility ?? { eligible: true };
  }
  getRoutingSignal() {
    return this.signal ?? {};
  }
  async fetchCandles(request: CandleRangeRequest): Promise<HistoricalFetchOutcome> {
    this.calls.push(request);
    return this.handler(request);
  }
}

function candle(tsMs: number, provider: ProviderId): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1D", tsMs, open: 1, high: 2, low: 0.5, close: 1.5,
    volume: null, oi: null, provider,
    provenance: { source: "provider-rest", provider, receivedAt: new Date(tsMs).toISOString() },
    receivedAtMs: tsMs
  };
}

function harness(providers: HistoricalProvider[], options: { defaultRouting?: () => { mode: "AUTO" | "MANUAL" | "PREFER"; provider: ProviderId | null } } = {}) {
  const rows: HistoricalCandle[] = [];
  const store: CandleStore = {
    getCandles: (_id, _interval, fromMs, toMs) => rows.filter((c) => c.tsMs >= fromMs && c.tsMs <= toMs),
    getCoveredTimestamps: (_id, _interval, fromMs, toMs) => rows.filter((c) => c.tsMs >= fromMs && c.tsMs <= toMs).map((c) => c.tsMs),
    getRangeNotes: () => [],
    upsertCandles: (candles) => {
      rows.push(...candles);
      return { conflicts: 0, inserted: candles.length, unchanged: 0, refreshed: 0 };
    },
    addRangeNote: () => {}
  };
  const settings: RetentionReader = { getRetention: () => ({ valid: false, settings: null, error: null }) };
  const service = new HistoricalCandleService({
    candles: store, settings, providers,
    now: () => Date.parse("2026-06-01T00:00:00.000Z"),
    ...(options.defaultRouting ? { defaultRouting: options.defaultRouting } : {})
  });
  return { service, rows };
}

const request = (over: Partial<CandleRangeRequest> = {}): CandleRangeRequest => ({
  canonicalId: CANON, interval: "1D", fromMs: FROM, toMs: TO, ...over
});

describe("routing modes (P1)", () => {
  test("AUTO stops after a successful provider and persists the requested mode", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }));
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }));
    const h = harness([upstox, fyers]); // registration order must not matter
    const result = await h.service.fetchOnDemand(request());
    expect(result.providersTried).toEqual(["FYERS"]); // stable provider-ID tie-break
    expect(result.requestedMode).toBe("AUTO");
    expect(upstox.calls.length).toBe(0); // resolved range is never re-fetched
    expect(h.rows.length).toBe(1);
  });

  test("AUTO fails over to the next eligible provider only for the unresolved range", async () => {
    const fyers = new FakeProvider("FYERS", () => { throw new Error("HTTP 500 upstream"); });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }));
    const h = harness([fyers, upstox]);
    const result = await h.service.fetchOnDemand(request());
    expect(result.providersTried).toEqual(["FYERS", "UPSTOX"]);
    expect(fyers.calls[0]).toMatchObject({ fromMs: FROM, toMs: TO });
    expect(upstox.calls[0]).toMatchObject({ fromMs: FROM, toMs: TO });
    expect(result.candles[0]!.provider).toBe("UPSTOX");
  });

  test("AUTO filters by eligibility probe (auth/cooldown/quota) with stable tie-break", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }), undefined, { eligible: false, reason: "AUTH" });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }));
    const h = harness([upstox, fyers]);
    const result = await h.service.fetchOnDemand(request());
    expect(fyers.calls.length).toBe(0);
    expect(result.providersTried).toEqual(["UPSTOX"]);
  });

  test("AUTO prefers a provider with a fresher success signal over the stable ID order", async () => {
    // FYERS sorts first by ID, but Upstox reports the more recent success.
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }), undefined, undefined, { lastSuccessAtMs: 1_000 });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }), undefined, undefined, { lastSuccessAtMs: 2_000 });
    const h = harness([fyers, upstox]);
    const result = await h.service.fetchOnDemand(request());
    expect(result.providersTried).toEqual(["UPSTOX"]);
    expect(fyers.calls.length).toBe(0);
  });

  test("AUTO tie on every signal falls back to the stable provider ID", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }), undefined, undefined, { lastSuccessAtMs: 2_000 });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }), undefined, undefined, { lastSuccessAtMs: 2_000 });
    const h = harness([upstox, fyers]); // registration order must not matter
    const result = await h.service.fetchOnDemand(request());
    expect(result.providersTried).toEqual(["FYERS"]);
  });

  test("AUTO orders by remaining quota when freshness ties", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }), undefined, undefined, { lastSuccessAtMs: 2_000, remainingQuota: 9 });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }), undefined, undefined, { lastSuccessAtMs: 2_000, remainingQuota: 1 });
    const h = harness([upstox, fyers]);
    const result = await h.service.fetchOnDemand(request());
    expect(result.providersTried).toEqual(["FYERS"]);
  });

  test("AUTO prefers fewer requests for the operation over quota and ID", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }), undefined, undefined, { requestsForOperation: 3, remainingQuota: 100 });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }), undefined, undefined, { requestsForOperation: 1, remainingQuota: 1 });
    const h = harness([fyers, upstox]);
    const result = await h.service.fetchOnDemand(request());
    expect(result.providersTried).toEqual(["UPSTOX"]);
  });

  test("FYERS logged out never blocks Upstox; Upstox unavailable never blocks FYERS", async () => {
    // FYERS logged out (auth ineligible): AUTO uses Upstox.
    const fyersOut = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }), undefined, { eligible: false, reason: "AUTH" });
    const upstoxUp = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }));
    const h1 = harness([fyersOut, upstoxUp]);
    expect((await h1.service.fetchOnDemand(request())).providersTried).toEqual(["UPSTOX"]);
    // Upstox unavailable: AUTO uses FYERS.
    const fyersUp = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }));
    const upstoxOut = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }), undefined, { eligible: false, reason: "COOLDOWN" });
    const h2 = harness([fyersUp, upstoxOut]);
    expect((await h2.service.fetchOnDemand(request())).providersTried).toEqual(["FYERS"]);
  });

  test("AUTO filters by capability (expired unsupported)", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }), { expired: false });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }), { expired: true });
    const h = harness([fyers, upstox]);
    await h.service.fetchOnDemand(request({ expired: true }));
    expect(fyers.calls.length).toBe(0);
    expect(upstox.calls.length).toBe(1);
  });

  test("MANUAL is strict: only the explicit provider, no silent fallback", async () => {
    const fyers = new FakeProvider("FYERS", () => { throw new Error("HTTP 500"); });
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }));
    const h = harness([fyers, upstox]);
    const result = await h.service.fetchOnDemand(request({ routingMode: "MANUAL", provider: "FYERS" }));
    expect(result.providersTried).toEqual(["FYERS"]);
    expect(upstox.calls.length).toBe(0);
    expect(result.requestedMode).toBe("MANUAL");
  });

  test("MANUAL without an explicit provider tries nothing (fail closed)", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }));
    const h = harness([fyers]);
    const result = await h.service.fetchOnDemand(request({ routingMode: "MANUAL" }));
    expect(fyers.calls.length).toBe(0);
    expect(result.providersTried).toEqual([]);
    expect(result.requestedMode).toBe("MANUAL");
  });

  test("PREFER keeps the legacy prefer-then-fallback order", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }));
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }));
    const h = harness([fyers, upstox]);
    const result = await h.service.fetchOnDemand(request({ routingMode: "PREFER", provider: "UPSTOX" }));
    expect(result.providersTried).toEqual(["UPSTOX", "FYERS"]);
  });

  test("WebUI default routing applies when the request is silent", async () => {
    const fyers = new FakeProvider("FYERS", () => ({ candles: [candle(FROM, "FYERS")] }));
    const upstox = new FakeProvider("UPSTOX", () => ({ candles: [candle(FROM, "UPSTOX")] }));
    const h = harness([fyers, upstox], { defaultRouting: () => ({ mode: "MANUAL", provider: "UPSTOX" }) });
    const result = await h.service.fetchOnDemand(request());
    expect(result.providersTried).toEqual(["UPSTOX"]);
    expect(fyers.calls.length).toBe(0);
  });
});

describe("2026 SEBI expiry routing", () => {
  test("weekly eligibility is only NIFTY 50 (Tue) and SENSEX (Thu)", () => {
    expect(normalizeUnderlyingCode("NIFTY 50")).toBe("NIFTY");
    expect(normalizeUnderlyingCode("NIFTY")).toBe("NIFTY");
    expect(normalizeUnderlyingCode("NIFTYNXT50")).toBe("NIFTYNXT50");
    expect(normalizeUnderlyingCode("sensex")).toBe("SENSEX");
    expect(hasWeeklyExpiry("NIFTY")).toBe(true);
    expect(hasWeeklyExpiry("SENSEX")).toBe(true);
    expect(hasWeeklyExpiry("BANKNIFTY")).toBe(false);
    expect(hasWeeklyExpiry("FINNIFTY")).toBe(false);
    expect(hasWeeklyExpiry("MIDCPNIFTY")).toBe(false);
    expect(hasWeeklyExpiry("NIFTYNXT50")).toBe(false);
    expect(hasWeeklyExpiry("RELIANCE")).toBe(false); // F&O stock
    expect(weeklyExpiryWeekday("NIFTY")).toBe(2); // Tuesday
    expect(weeklyExpiryWeekday("SENSEX")).toBe(4); // Thursday
    expect(weeklyExpiryWeekday("BANKNIFTY")).toBeNull();
  });

  test("weekly keywords only for weekly-eligible benchmarks; everything else is monthly", () => {
    expect(relativeExpiryKeyword("NIFTY", "current")).toBe("current_week");
    expect(relativeExpiryKeyword("NIFTY", "next")).toBe("next_week");
    expect(relativeExpiryKeyword("NIFTY", "far")).toBe("far_week");
    expect(relativeExpiryKeyword("SENSEX", "current")).toBe("current_week");
    for (const monthly of ["BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50", "RELIANCE"]) {
      expect(relativeExpiryKeyword(monthly, "current")).toBe("current_month");
      expect(relativeExpiryKeyword(monthly, "next")).toBe("next_month");
      expect(relativeExpiryKeyword(monthly, "far")).toBe("far_month");
    }
  });
});

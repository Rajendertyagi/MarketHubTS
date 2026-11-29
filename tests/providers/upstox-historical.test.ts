import { describe, expect, test } from "bun:test";
import type { CandleRangeRequest } from "../../packages/contracts/src/index";
import { UpstoxHistoricalAdapter } from "../../packages/broker-upstox/src/index";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const request = (overrides: Partial<CandleRangeRequest> = {}): CandleRangeRequest => ({
  canonicalId: "v1|NSE|EQ|EQ|CODE:SBIN", interval: "1D",
  fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-05T00:00:00Z"),
  nativeIdentifier: "NSE_EQ|INE848E01016", ...overrides
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

describe("UpstoxHistoricalAdapter", () => {
  test("V3 active endpoint: URL, auth, 7-element candle mapping", async () => {
    let url = "";
    const adapter = new UpstoxHistoricalAdapter({
      token: "appid:token", now: () => NOW,
      fetchImpl: async (u) => { url = String(u); return json({ status: "success", data: { candles: [["2026-01-02T00:00:00+05:30", 10, 12, 9, 11, 1000, 50]] } }); }
    });
    const candles = (await adapter.fetchCandles(request())).candles;
    expect(url).toContain("/v3/historical-candle/NSE_EQ%7CINE848E01016/days/1/");
    expect(candles.length).toBe(1);
    expect(candles[0]!.close).toBe(11);
    expect(candles[0]!.volume).toBe(1000);
    expect(candles[0]!.oi).toBe(50);
    expect(candles[0]!.provider).toBe("UPSTOX");
  });

  test("expired V2 endpoint uses documented interval tokens and is distinct from V3", async () => {
    let url = "";
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => { url = String(u); return json({ status: "success", data: { candles: [] } }); }
    });
    await adapter.fetchCandles(request({ expired: true, nativeIdentifier: "NSE_FO|73507|24-04-2025", interval: "30m" }));
    expect(url).toContain("/v2/expired-instruments/historical-candle/NSE_FO%7C73507%7C24-04-2025/30minute/");
    expect(url).not.toContain("/v3/historical-candle");

    await adapter.fetchCandles(request({ expired: true, nativeIdentifier: "NSE_FO|73507|24-04-2025", interval: "1D" }));
    expect(url).toContain("/day/");
  });

  test("date-only path params use India-local calendar dates, not UTC", async () => {
    let url = "";
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => { url = String(u); return json({ status: "success", data: { candles: [] } }); }
    });
    // 2026-01-04T18:30:00Z is 2026-01-05 00:00 IST (Monday) but 2026-01-04 in UTC.
    await adapter.fetchCandles(request({
      fromMs: Date.parse("2026-01-04T18:30:00.000Z"),
      toMs: Date.parse("2026-01-05T18:30:00.000Z")
    }));
    expect(url).toContain("/2026-01-06/2026-01-05"); // to_date/from_date in IST
    expect(url).not.toContain("/2026-01-05/2026-01-04");
  });

  test("unsupported expired interval is rejected rather than silently mis-mapped", async () => {
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", fetchImpl: async () => json({ status: "success", data: { candles: [] } })
    });
    await expect(adapter.fetchCandles(request({ expired: true, interval: "120m" }))).rejects.toThrow("UNSUPPORTED_EXPIRED_INTERVAL");
  });

  test("malformed HTTP 200 is rejected", async () => {
    const adapter = new UpstoxHistoricalAdapter({ token: "t", fetchImpl: async () => json({ unexpected: true }) });
    await expect(adapter.fetchCandles(request())).rejects.toThrow("MALFORMED_200");
  });

  test("403 is classified as entitlement; 429 sets a scoped cooldown", async () => {
    const forbidden = new UpstoxHistoricalAdapter({ token: "t", fetchImpl: async () => json({}, 403) });
    await expect(forbidden.fetchCandles(request())).rejects.toThrow("ENTITLEMENT_REQUIRED");

    const throttled = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({}, 429, { "retry-after": "5" })
    });
    await expect(throttled.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(throttled.getCooldown().notBeforeMs).toBe(NOW + 5000);
  });

  test("cooldown blocks only this API family and expires by time", async () => {
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({}, 429, { "retry-after": "5" })
    });
    await expect(adapter.fetchCandles(request())).rejects.toThrow();
    await expect(adapter.fetchCandles(request())).rejects.toThrow("COOLDOWN");
    // After the reset time, a fresh attempt is allowed (mocked fetch now succeeds).
    (adapter as any).now = () => NOW + 6000;
    (adapter as any).fetchImpl = async () => json({ status: "success", data: { candles: [] } });
    expect((await adapter.fetchCandles(request())).candles.length).toBe(0);
  });

  test("multi-chunk 1m range splits into provider-compliant requests, merges, dedups, and preserves boundaries", async () => {
    const calls: string[] = [];
    const candle = (iso: string, close: number) => [iso, 10, 12, 9, close, 100, 5];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => {
        const url = String(u);
        calls.push(url);
        // Return a boundary candle that will appear in adjacent chunks to prove dedup.
        if (calls.length === 1) {
          return json({ status: "success", data: { candles: [candle("2026-01-10T09:15:00+05:30", 101), candle("2026-01-31T09:15:00+05:30", 199)] } });
        }
        if (calls.length === 2) {
          return json({ status: "success", data: { candles: [candle("2026-01-31T09:15:00+05:30", 299), candle("2026-02-10T09:15:00+05:30", 102)] } });
        }
        return json({ status: "success", data: { candles: [candle("2026-03-01T09:15:00+05:30", 103)] } });
      }
    });
    const outcome = await adapter.fetchCandles(request({
      interval: "1m",
      fromMs: Date.parse("2026-01-01T00:00:00.000Z"),
      toMs: Date.parse("2026-03-15T00:00:00.000Z")
    }));
    expect(calls.length).toBe(3);
    // All requests are V3 1-minute endpoint.
    for (const url of calls) expect(url).toContain("/v3/historical-candle/NSE_EQ%7CINE848E01016/minutes/1/");
    // Boundaries: chunks cover the full requested range without gaps.
    // Date params are IST YYYY-MM-DD path segments: .../{unit}/{interval}/{to}/{from}
    const dateParams = calls.map((u) => {
      const parts = u.split("/");
      return { to: parts[parts.length - 2]!, from: parts[parts.length - 1]! };
    });
    expect(dateParams[0]!.from).toBe("2026-01-01");
    expect(dateParams[2]!.to).toBe("2026-03-15");
    // Contiguous coverage: no gap larger than 1 day between chunks
    // (ms-level chunking can map to same/adjacent IST boundary date; dedup handles overlap).
    for (let i = 1; i < dateParams.length; i++) {
      const prevTo = Date.parse(`${dateParams[i - 1]!.to}T00:00:00Z`);
      const nextFrom = Date.parse(`${dateParams[i]!.from}T00:00:00Z`);
      expect(nextFrom).toBeLessThanOrEqual(prevTo + 2 * 24 * 60 * 60 * 1000);
      expect(nextFrom).toBeGreaterThanOrEqual(prevTo); // no backward jump
    }

    // Dedup by tsMs: the 2026-01-31 candle appears in chunk 1 and 2, first wins.
    const jan31 = outcome.candles.filter((c) => c.tsMs === Date.parse("2026-01-31T09:15:00+05:30"));
    expect(jan31.length).toBe(1);
    expect(jan31[0]!.close).toBe(199); // first-write-wins
    // No fabricated candles: only the 4 unique timestamps we returned.
    expect(outcome.candles.map((c) => c.close).sort((a, b) => a - b)).toEqual([101, 102, 103, 199]);
    expect(outcome.candles.every((c) => c.provider === "UPSTOX")).toBe(true);
  });

  test("multi-chunk respects cooldown/throttle between chunks and does not issue further requests", async () => {
    const calls: string[] = [];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => {
        calls.push(String(u));
        if (calls.length === 1) {
          return json({ status: "success", data: { candles: [["2026-01-10T09:15:00+05:30", 10, 12, 9, 11, 100, 0]] } });
        }
        return json({}, 429, { "retry-after": "5" });
      }
    });
    await expect(adapter.fetchCandles(request({
      interval: "1m",
      fromMs: Date.parse("2026-01-01T00:00:00.000Z"),
      toMs: Date.parse("2026-03-15T00:00:00.000Z")
    }))).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(calls.length).toBe(2); // first succeeded, second throttled, third not attempted
    expect(adapter.getCooldown().notBeforeMs).toBe(NOW + 5000);
  });

  test("active futures historical candles (non-expired FO) use V3 endpoint and parse normally", async () => {
    let url = "";
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => {
        url = String(u);
        return json({ status: "success", data: { candles: [["2026-01-02T09:15:00+05:30", 24000, 24100, 23900, 24050, 150000, 2500000]] } });
      }
    });
    const outcome = await adapter.fetchCandles(request({
      canonicalId: "v1|NSE|FO|FUT|CODE:NIFTY|EXP:2026-01-27",
      nativeIdentifier: "NSE_FO|49231",
      interval: "5m",
      expired: false,
      fromMs: Date.parse("2026-01-01T00:00:00.000Z"),
      toMs: Date.parse("2026-01-05T00:00:00.000Z")
    }));
    expect(url).toContain("/v3/historical-candle/NSE_FO%7C49231/minutes/5/");
    expect(url).not.toContain("/v2/expired-instruments");
    expect(outcome.candles.length).toBe(1);
    expect(outcome.candles[0]!.close).toBe(24050);
    expect(outcome.candles[0]!.oi).toBe(2500000);
    expect(outcome.candles[0]!.provider).toBe("UPSTOX");
  });
});

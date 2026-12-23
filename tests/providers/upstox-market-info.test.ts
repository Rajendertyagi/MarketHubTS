import { describe, expect, test } from "bun:test";
import { UpstoxMarketInformationAdapter } from "../../packages/broker-upstox/src/index";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("UpstoxMarketInformationAdapter", () => {
  test("uses the documented market-information paths with bearer auth", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const adapter = new UpstoxMarketInformationAdapter({
      token: "analytics-token", now: () => NOW,
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
        return json({ status: "success", data: {} });
      }
    });
    await adapter.fetchHolidays();
    await adapter.fetchTimings({ date: "2026-01-05" });
    await adapter.fetchStatus({ exchange: "NSE" });
    expect(seen.map((s) => s.url)).toEqual([
      "https://api.upstox.com/v2/market/holidays",
      "https://api.upstox.com/v2/market/timings/2026-01-05",
      "https://api.upstox.com/v2/market/status/NSE"
    ]);
    expect(seen.every((s) => s.auth === "Bearer analytics-token")).toBe(true);
  });

  test("classifies auth, entitlement, throttle and malformed responses", async () => {
    const withStatus = (status: number, body: unknown = {}) => new UpstoxMarketInformationAdapter({
      token: "t", now: () => NOW, fetchImpl: async () => json(body, status)
    });
    await expect(withStatus(401).fetchStatus({ exchange: "NSE" })).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(withStatus(403).fetchStatus({ exchange: "NSE" })).rejects.toThrow(/ENTITLEMENT_REQUIRED/);
    await expect(withStatus(429).fetchTimings({ date: "2026-01-05" })).rejects.toThrow(/TRANSIENT_THROTTLE_429/);
    await expect(withStatus(500).fetchHolidays()).rejects.toThrow(/UPSTOX_HTTP_500/);
    const malformed = new UpstoxMarketInformationAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => new Response("not-json", { status: 200 })
    });
    await expect(malformed.fetchHolidays()).rejects.toThrow(/MALFORMED_200/);
  });
});

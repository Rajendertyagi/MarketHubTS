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

  test("current-session intraday requests use the intraday V3 endpoint; completed dates use historical V3", async () => {
    const nowInside = Date.parse("2026-01-09T10:00:00+05:30");
    const from = Date.parse("2026-01-09T09:15:00+05:30");
    let url = "";
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => nowInside,
      fetchImpl: async (u) => {
        url = String(u);
        return json({ status: "success", data: { candles: [["2026-01-09T09:15:00+05:30", 10, 12, 9, 11, 100, 50]] } });
      }
    });
    const out = await adapter.fetchCandles(request({
      canonicalId: "v1|NSE|FO|INDEX_OPTION|CODE:NIFTY|EXP:2026-01-15", nativeIdentifier: "NSE_FO|1",
      interval: "1m", fromMs: from, toMs: nowInside, sessionEndMinutes: 945
    }));
    expect(url).toContain("/v3/historical-candle/intraday/NSE_FO%7C1/minutes/1");
    expect(url).not.toContain("/days/");
    expect(out.candles.length).toBe(1);

    // After the session close the date is completed: historical V3.
    url = "";
    const afterClose = new UpstoxHistoricalAdapter({
      token: "t", now: () => Date.parse("2026-01-09T16:00:00+05:30"),
      fetchImpl: async (u) => { url = String(u); return json({ status: "success", data: { candles: [] } }); }
    });
    await afterClose.fetchCandles(request({
      interval: "1m", fromMs: from, toMs: Date.parse("2026-01-09T15:29:00+05:30"), sessionEndMinutes: 945
    }));
    expect(url).toContain("/v3/historical-candle/NSE_EQ%7CINE848E01016/minutes/1/");
    expect(url).not.toContain("/intraday/");
  });

  test("intraday endpoint is never used for a historical range or a daily request", async () => {
    const nowInside = Date.parse("2026-01-09T10:00:00+05:30");
    const urls: string[] = [];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => nowInside,
      fetchImpl: async (u) => { urls.push(String(u)); return json({ status: "success", data: { candles: [] } }); }
    });
    // Starts yesterday even though it extends into today.
    await adapter.fetchCandles(request({
      interval: "1m", fromMs: Date.parse("2026-01-08T09:15:00+05:30"), toMs: nowInside, sessionEndMinutes: 945
    }));
    expect(urls.every((u) => !u.includes("/intraday/"))).toBe(true);

    // Daily always uses historical V3 (native daily is never derived from a partial intraday session).
    urls.length = 0;
    await adapter.fetchCandles(request({
      interval: "1D", fromMs: Date.parse("2026-01-09T00:00:00+05:30"), toMs: nowInside
    }));
    expect(urls.length).toBe(1);
    expect(urls[0]).toContain("/v3/historical-candle/");
    expect(urls[0]).not.toContain("/intraday/");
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

  test("expired intervals outside 1m,3m,5m,15m,30m,1D are rejected pre-fetch at the adapter", async () => {
    // WP 4B-1a: the adapter itself (not only the apps/api wrapper) must reject
    // 1W/1M/2m etc. for expired requests before any network call.
    for (const interval of ["1W", "1M", "2m", "10m", "60m", "180m"] as const) {
      let calls = 0;
      const adapter = new UpstoxHistoricalAdapter({
        token: "t", now: () => NOW,
        fetchImpl: async () => { calls++; return json({ status: "success", data: { candles: [] } }); }
      });
      await expect(
        adapter.fetchCandles(request({ expired: true, interval, nativeIdentifier: "NSE_FO|73507|24-04-2025" }))
      ).rejects.toThrow("UNSUPPORTED_EXPIRED_INTERVAL");
      expect(calls).toBe(0);
    }
  });

  test("allowed expired interval set passes mapping at the adapter", async () => {
    const cases: Array<[string, string]> = [
      ["1m", "1minute"], ["3m", "3minute"], ["5m", "5minute"],
      ["15m", "15minute"], ["30m", "30minute"], ["1D", "day"]
    ];
    for (const [interval, token] of cases) {
      let url = "";
      const adapter = new UpstoxHistoricalAdapter({
        token: "t", now: () => NOW,
        fetchImpl: async (u) => { url = String(u); return json({ status: "success", data: { candles: [] } }); }
      });
      await adapter.fetchCandles(request({ expired: true, interval: interval as never, nativeIdentifier: "NSE_FO|73507|24-04-2025" }));
      expect(url).toContain(`/v2/expired-instruments/historical-candle/NSE_FO%7C73507%7C24-04-2025/${token}/`);
    }
  });

  test("malformed HTTP 200 is rejected", async () => {
    const adapter = new UpstoxHistoricalAdapter({ token: "t", fetchImpl: async () => json({ unexpected: true }) });
    await expect(adapter.fetchCandles(request())).rejects.toThrow("MALFORMED_200");
  });

  test("401 is classified as an auth failure, not a generic HTTP error", async () => {
    const adapter = new UpstoxHistoricalAdapter({ token: "t", fetchImpl: async () => json({}, 401) });
    await expect(adapter.fetchCandles(request())).rejects.toThrow("UPSTOX_AUTH_REQUIRED");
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

  test("month-end 1m chunks clamp to target month end (Jan 29/30/31 2026), stay contiguous, and never cross into March incorrectly", async () => {
    for (const startDay of [29, 30, 31]) {
      const calls: string[] = [];
      const adapter = new UpstoxHistoricalAdapter({
        token: "t", now: () => NOW,
        fetchImpl: async (u) => { calls.push(String(u)); return json({ status: "success", data: { candles: [] } }); }
      });
      const fromMs = Date.parse(`2026-01-${String(startDay).padStart(2, "0")}T00:00:00.000Z`);
      const toMs = Date.parse("2026-04-05T00:00:00.000Z");
      await adapter.fetchCandles(request({ interval: "1m", fromMs, toMs }));
      expect(calls.length).toBeGreaterThan(1);

      const chunks = calls.map((u) => {
        const parts = u.split("/");
        return { to: parts[parts.length - 2]!, from: parts[parts.length - 1]! };
      });

      // Full range covered.
      expect(chunks[0]!.from).toBe(`2026-01-${String(startDay).padStart(2, "0")}`);
      expect(chunks[chunks.length - 1]!.to).toBe("2026-04-05");

      // Contiguous, non-overlapping, no gaps (IST date params may be same/adjacent at ms boundaries).
      for (let i = 1; i < chunks.length; i++) {
        const prevTo = Date.parse(`${chunks[i - 1]!.to}T00:00:00Z`);
        const nextFrom = Date.parse(`${chunks[i]!.from}T00:00:00Z`);
        expect(nextFrom).toBeGreaterThanOrEqual(prevTo);
        expect(nextFrom).toBeLessThanOrEqual(prevTo + 2 * 24 * 60 * 60 * 1000);
      }

      // Each chunk span <= 1 calendar month: to-date must not exceed the clamped
      // end-of-target-month for a 1-month advance from the chunk's from-date.
      for (const chunk of chunks) {
        const fromDate = new Date(`${chunk.from}T00:00:00Z`);
        const y = fromDate.getUTCFullYear();
        const m = fromDate.getUTCMonth();
        const lastDayOfTargetMonth = new Date(Date.UTC(y, m + 2, 0)).getUTCDate();
        const clampedLimitDay = Math.min(fromDate.getUTCDate(), lastDayOfTargetMonth);
        const limitEnd = Date.UTC(y, m + 1, clampedLimitDay);
        const toDate = Date.parse(`${chunk.to}T00:00:00Z`);
        expect(toDate).toBeLessThanOrEqual(limitEnd);
      }

      // Jan 31 start must not produce a first chunk that crosses into March.
      if (startDay === 31) {
        const firstTo = new Date(`${chunks[0]!.to}T00:00:00Z`);
        expect(firstTo.getUTCMonth()).toBeLessThan(2); // before March (month index 2)
        expect(chunks[0]!.to).toBe("2026-02-28");
      }
    }
  });

  test("quarter boundary clamps Nov 30 + 3 months to Feb 28 (30m interval, 3-month limit)", async () => {
    const calls: string[] = [];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => { calls.push(String(u)); return json({ status: "success", data: { candles: [] } }); }
    });
    const fromMs = Date.parse("2025-11-30T00:00:00.000Z");
    const toMs = Date.parse("2026-04-15T00:00:00.000Z");
    await adapter.fetchCandles(request({ interval: "30m", fromMs, toMs }));

    expect(calls.length).toBeGreaterThan(1);
    for (const url of calls) expect(url).toContain("/v3/historical-candle/NSE_EQ%7CINE848E01016/minutes/30/");

    const chunks = calls.map((u) => {
      const parts = u.split("/");
      return { to: parts[parts.length - 2]!, from: parts[parts.length - 1]! };
    });

    expect(chunks[0]!.from).toBe("2025-11-30");
    expect(chunks[chunks.length - 1]!.to).toBe("2026-04-15");

    // Contiguous, non-overlapping, no gaps.
    for (let i = 1; i < chunks.length; i++) {
      const prevTo = Date.parse(`${chunks[i - 1]!.to}T00:00:00Z`);
      const nextFrom = Date.parse(`${chunks[i]!.from}T00:00:00Z`);
      expect(nextFrom).toBeGreaterThanOrEqual(prevTo);
      expect(nextFrom).toBeLessThanOrEqual(prevTo + 2 * 24 * 60 * 60 * 1000);
    }

    // Each 30m chunk must stay within 3 calendar months.
    for (const chunk of chunks) {
      const fromDate = new Date(`${chunk.from}T00:00:00Z`);
      const y = fromDate.getUTCFullYear();
      const m = fromDate.getUTCMonth();
      const lastDayOfTargetMonth = new Date(Date.UTC(y, m + 4, 0)).getUTCDate();
      const clampedLimitDay = Math.min(fromDate.getUTCDate(), lastDayOfTargetMonth);
      const limitEnd = Date.UTC(y, m + 3, clampedLimitDay);
      const toDate = Date.parse(`${chunk.to}T00:00:00Z`);
      expect(toDate).toBeLessThanOrEqual(limitEnd);
    }

    // Nov 30 + 3 months must clamp to Feb 28, not roll into March.
    expect(chunks[0]!.to).toBe("2026-02-28");
  });

  test("leap-year 1D chunks clamp Feb 29 + 10 years to Feb 28 (not Mar 1)", async () => {
    const calls: string[] = [];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => { calls.push(String(u)); return json({ status: "success", data: { candles: [] } }); }
    });
    // 1D interval has a 10-year chunk limit; a range > 10 years forces chunking.
    // Feb 29 2024 + 10 years must clamp to Feb 28 2034 (2034 is not a leap year), not Mar 1 2034.
    const fromMs = Date.parse("2024-02-29T00:00:00.000Z");
    const toMs = Date.parse("2035-03-15T00:00:00.000Z");
    await adapter.fetchCandles(request({ interval: "1D", fromMs, toMs }));

    expect(calls.length).toBeGreaterThan(1);
    for (const url of calls) expect(url).toContain("/v3/historical-candle/NSE_EQ%7CINE848E01016/days/1/");

    const chunks = calls.map((u) => {
      const parts = u.split("/");
      return { to: parts[parts.length - 2]!, from: parts[parts.length - 1]! };
    });

    expect(chunks[0]!.from).toBe("2024-02-29");
    expect(chunks[chunks.length - 1]!.to).toBe("2035-03-15");

    // Contiguous, non-overlapping, no gaps.
    for (let i = 1; i < chunks.length; i++) {
      const prevTo = Date.parse(`${chunks[i - 1]!.to}T00:00:00Z`);
      const nextFrom = Date.parse(`${chunks[i]!.from}T00:00:00Z`);
      expect(nextFrom).toBeGreaterThanOrEqual(prevTo);
      expect(nextFrom).toBeLessThanOrEqual(prevTo + 2 * 24 * 60 * 60 * 1000);
    }

    // First chunk must end on Feb 28 2034 (clamped), not Mar 1 2034.
    expect(chunks[0]!.to).toBe("2034-02-28");

    // Each 1D chunk must stay within 10 calendar years.
    for (const chunk of chunks) {
      const fromDate = new Date(`${chunk.from}T00:00:00Z`);
      const y = fromDate.getUTCFullYear();
      const m = fromDate.getUTCMonth();
      const lastDayOfTargetMonth = new Date(Date.UTC(y + 10, m + 1, 0)).getUTCDate();
      const clampedLimitDay = Math.min(fromDate.getUTCDate(), lastDayOfTargetMonth);
      const limitEnd = Date.UTC(y + 10, m, clampedLimitDay);
      const toDate = Date.parse(`${chunk.to}T00:00:00Z`);
      expect(toDate).toBeLessThanOrEqual(limitEnd);
    }
  });

  test("P1-A: empty-string/null OHLC values cause row to be skipped (never zero)", async () => {
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [
        ["2026-01-02T00:00:00+05:30", "", 12, 9, 11, 1000, 50],
        ["2026-01-03T00:00:00+05:30", 10, null, 9, 11, 1000, 50],
        ["2026-01-04T00:00:00+05:30", 10, 12, "  ", 11, 1000, 50],
        ["2026-01-05T00:00:00+05:30", 10, 12, 9, "", 1000, 50],
        ["2026-01-06T00:00:00+05:30", 10, 12, 9, 11, 1000, 50]
      ] } })
    });
    const candles = (await adapter.fetchCandles(request({ toMs: Date.parse("2026-01-10T00:00:00Z") }))).candles;
    expect(candles.length).toBe(1);
    expect(candles[0]!.open).toBe(10);
    expect(candles[0]!.close).toBe(11);
  });

  test("P1-A: empty-string volume/OI become null; negative/fractional become null; valid preserved", async () => {
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [
        ["2026-01-02T00:00:00+05:30", 10, 12, 9, 11, "", ""],
        ["2026-01-03T00:00:00+05:30", 10, 12, 9, 11, null, null],
        ["2026-01-04T00:00:00+05:30", 10, 12, 9, 11, -1, -5],
        ["2026-01-05T00:00:00+05:30", 10, 12, 9, 11, 1.5, 2.7],
        ["2026-01-06T00:00:00+05:30", 10, 12, 9, 11, 1000, 50]
      ] } })
    });
    const candles = (await adapter.fetchCandles(request({ toMs: Date.parse("2026-01-10T00:00:00Z") }))).candles;
    expect(candles.length).toBe(5);
    expect(candles[0]!.volume).toBeNull();
    expect(candles[0]!.oi).toBeNull();
    expect(candles[1]!.volume).toBeNull();
    expect(candles[1]!.oi).toBeNull();
    expect(candles[2]!.volume).toBeNull();
    expect(candles[2]!.oi).toBeNull();
    expect(candles[3]!.volume).toBeNull();
    expect(candles[3]!.oi).toBeNull();
    expect(candles[4]!.volume).toBe(1000);
    expect(candles[4]!.oi).toBe(50);
  });

  test("P1-B: REST candles carry provider-rest provenance, not streaming feed", async () => {
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [["2026-01-02T00:00:00+05:30", 10, 12, 9, 11, 1000, 50]] } })
    });
    const candles = (await adapter.fetchCandles(request())).candles;
    expect(candles[0]!.provenance.source).toBe("provider-rest");
    expect(candles[0]!.provenance.provider).toBe("UPSTOX");
    expect(candles[0]!.provenance.notes).toContain("REST retrieval");
    expect(candles[0]!.provenance.notes).toContain("not a streaming observation");
    expect(candles[0]!.provenance.source).not.toBe("provider-feed");
  });

  test("numeric helpers reject booleans/objects/arrays and accept numeric strings and valid numbers", async () => {
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [
        // booleans/objects/arrays in OHLC -> row skipped (never coerced to 0/1)
        ["2026-01-02T00:00:00+05:30", false, 12, 9, 11, 1000, 50],
        ["2026-01-03T00:00:00+05:30", 10, true, 9, 11, 1000, 50],
        ["2026-01-04T00:00:00+05:30", 10, 12, [], 11, 1000, 50],
        ["2026-01-05T00:00:00+05:30", 10, 12, 9, {}, 1000, 50],
        // booleans/objects/arrays in volume/OI -> null (never 0)
        ["2026-01-06T00:00:00+05:30", 10, 12, 9, 11, false, true],
        ["2026-01-07T00:00:00+05:30", 10, 12, 9, 11, [], {}],
        // numeric strings and valid numbers accepted
        ["2026-01-08T00:00:00+05:30", "10.5", "12", "9", "11.25", "1000", "50"],
        ["2026-01-09T00:00:00+05:30", 10, 12, 9, 11, 1000, 50]
      ] } })
    });
    const candles = (await adapter.fetchCandles(request({ toMs: Date.parse("2026-01-10T00:00:00Z") }))).candles;
    expect(candles.length).toBe(4);
    // rows with boolean/object/array OHLC skipped
    expect(candles.some((c) => c.open === 0 || c.open === 1)).toBe(false);
    expect(candles.some((c) => c.high === 1)).toBe(false);
    expect(candles.some((c) => c.low === 0)).toBe(false);
    // boolean/object/array volume/OI become null
    expect(candles[0]!.volume).toBeNull();
    expect(candles[0]!.oi).toBeNull();
    expect(candles[1]!.volume).toBeNull();
    expect(candles[1]!.oi).toBeNull();
    // numeric strings accepted
    expect(candles[2]!.open).toBe(10.5);
    expect(candles[2]!.high).toBe(12);
    expect(candles[2]!.low).toBe(9);
    expect(candles[2]!.close).toBe(11.25);
    expect(candles[2]!.volume).toBe(1000);
    expect(candles[2]!.oi).toBe(50);
    // valid numbers accepted
    expect(candles[3]!.open).toBe(10);
    expect(candles[3]!.volume).toBe(1000);
    expect(candles[3]!.oi).toBe(50);
  });

  test("single-day daily request whose toMs is the IST candle start keeps a UTC-midnight candle", async () => {
    // Boundary bug class: the adapter filters raw timestamps before the
    // canonical IST normalization. A daily candle stamped UTC midnight of D
    // is canonically IST start of D; a request [IST start D, IST start D]
    // must keep it rather than dropping it as "after toMs".
    const day = Date.parse("2026-01-05T00:00:00+05:30"); // IST start of Jan 5
    const row = ["2026-01-05T00:00:00Z", 10, 12, 9, 11, 100, 5];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [row] } })
    });
    const candles = (await adapter.fetchCandles(request({ interval: "1D", fromMs: day, toMs: day }))).candles;
    expect(candles.length).toBe(1);
    expect(candles[0]!.tsMs).toBe(day); // exchange-local canonical start
  });

  test("expired V2 daily boundary: single-day request at the IST candle start keeps the candle", async () => {
    const day = Date.parse("2026-01-05T00:00:00+05:30");
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      // UTC-midnight stamp: dropped by the pre-fix raw-window filter.
      fetchImpl: async () => json({ status: "success", data: { candles: [["2026-01-05T00:00:00Z", 10, 12, 9, 11, 100, 5]] } })
    });
    const candles = (await adapter.fetchCandles(request({
      expired: true, interval: "1D", nativeIdentifier: "NSE_FO|73507|24-04-2025", fromMs: day, toMs: day
    }))).candles;
    expect(candles.length).toBe(1);
    expect(candles[0]!.tsMs).toBe(day);
  });

  test("caller AbortSignal reaches the physical request and is not retried", async () => {
    const controller = new AbortController();
    let calls = 0;
    let sawSignal = false;
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (_u, init) => {
        calls++;
        sawSignal = init?.signal !== undefined && init.signal !== null;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
        });
      }
    });
    const pending = adapter.fetchCandles(request(), { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow(/abort/i);
    expect(sawSignal).toBe(true);
    expect(calls).toBe(1);
  });

  test("filters returned candles to the exact requested intraday window (inclusive boundaries)", async () => {
    // Upstox V3 accepts only calendar dates, so a 1-hour intraday request
    // returns the full day. The adapter must restore the exact requested
    // [fromMs, toMs] window (inclusive on candle-start tsMs) itself.
    const fromMs = Date.parse("2026-01-02T09:15:00+05:30");
    const toMs = Date.parse("2026-01-02T10:15:00+05:30");
    const row = (iso: string, close: number) => [iso, 10, 12, 9, close, 100, 5];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [
        row("2026-01-02T09:10:00+05:30", 90), // before window
        row("2026-01-02T09:15:00+05:30", 91), // at fromMs (inclusive)
        row("2026-01-02T09:20:00+05:30", 92), // inside
        row("2026-01-02T10:15:00+05:30", 93), // at toMs (inclusive)
        row("2026-01-02T10:20:00+05:30", 94) // after window
      ] } })
    });
    const candles = (await adapter.fetchCandles(request({ interval: "5m", fromMs, toMs }))).candles;
    expect(candles.map((c) => c.tsMs)).toEqual([
      Date.parse("2026-01-02T09:15:00+05:30"),
      Date.parse("2026-01-02T09:20:00+05:30"),
      Date.parse("2026-01-02T10:15:00+05:30")
    ]);
    expect(candles.map((c) => c.close)).toEqual([91, 92, 93]);
  });

  test("filters daily candles to the exact requested range", async () => {
    const row = (iso: string, close: number) => [iso, 10, 12, 9, close, 100, 5];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [
        row("2026-01-01T00:00:00Z", 90),
        row("2026-01-02T00:00:00Z", 91),
        row("2026-01-03T00:00:00Z", 92),
        row("2026-01-04T00:00:00Z", 93),
        row("2026-01-05T00:00:00Z", 94)
      ] } })
    });
    // IST-aligned bounds: canonical daily starts are exchange-local.
    const fromMs = Date.parse("2026-01-02T00:00:00+05:30");
    const toMs = Date.parse("2026-01-04T00:00:00+05:30");
    const candles = (await adapter.fetchCandles(request({ interval: "1D", fromMs, toMs }))).candles;
    expect(candles.map((c) => c.tsMs)).toEqual([
      Date.parse("2026-01-02T00:00:00+05:30"),
      Date.parse("2026-01-03T00:00:00+05:30"),
      Date.parse("2026-01-04T00:00:00+05:30")
    ]);
  });

  test("expired V2 path also filters to the exact requested window", async () => {
    const fromMs = Date.parse("2026-01-02T09:15:00+05:30");
    const toMs = Date.parse("2026-01-02T09:25:00+05:30");
    const row = (iso: string, close: number) => [iso, 10, 12, 9, close, 100, 5];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ status: "success", data: { candles: [
        row("2026-01-02T09:10:00+05:30", 90),
        row("2026-01-02T09:15:00+05:30", 91),
        row("2026-01-02T09:20:00+05:30", 92),
        row("2026-01-02T09:30:00+05:30", 93)
      ] } })
    });
    const candles = (await adapter.fetchCandles(request({
      expired: true, interval: "5m", nativeIdentifier: "NSE_FO|73507|24-04-2025", fromMs, toMs
    }))).candles;
    expect(candles.map((c) => c.close)).toEqual([91, 92]);
  });

  test("multi-chunk: a candle outside its chunk window is dropped from that chunk, not merged early", async () => {
    const calls: string[] = [];
    const row = (iso: string, close: number) => [iso, 10, 12, 9, close, 100, 5];
    const adapter = new UpstoxHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => {
        calls.push(String(u));
        if (calls.length === 1) {
          // Feb 10 candle inside a January chunk response must not win dedup.
          return json({ status: "success", data: { candles: [
            row("2026-01-10T09:15:00+05:30", 101),
            row("2026-02-10T09:15:00+05:30", 999)
          ] } });
        }
        return json({ status: "success", data: { candles: [row("2026-02-10T09:15:00+05:30", 102)] } });
      }
    });
    const outcome = await adapter.fetchCandles(request({
      interval: "1m",
      fromMs: Date.parse("2026-01-01T00:00:00.000Z"),
      toMs: Date.parse("2026-03-15T00:00:00.000Z")
    }));
    const feb10 = outcome.candles.filter((c) => c.tsMs === Date.parse("2026-02-10T09:15:00+05:30"));
    expect(feb10.length).toBe(1);
    expect(feb10[0]!.close).toBe(102);
    expect(outcome.candles.some((c) => c.close === 999)).toBe(false);
  });
});

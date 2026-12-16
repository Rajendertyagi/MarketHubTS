import { describe, expect, test } from "bun:test";
import type { CandleRangeRequest } from "../../packages/contracts/src/index";
import { createFyersRestAdapters, createFyersRestCooldown, FyersHistoricalAdapter, FyersOptionChainAdapter } from "../../packages/broker-fyers/src/index";
import {
  CASH_SESSION, EXPIRING_INDEX_DERIVATIVE_SESSION, FNO_SESSION, lastCompletedCandleStart
} from "../../packages/market-core/src/index";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const request = (overrides: Partial<CandleRangeRequest> = {}): CandleRangeRequest => ({
  canonicalId: "v1|NSE|EQ|EQ|CODE:SBIN", interval: "1D",
  fromMs: Date.parse("2026-01-01T00:00:00Z"), toMs: Date.parse("2026-01-05T00:00:00Z"),
  nativeIdentifier: "NSE:SBIN-EQ", ...overrides
});

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

describe("FyersHistoricalAdapter", () => {
  test("regular history: GET /data/history with query params and mapped resolution", async () => {
    let url = "";
    let method = "";
    let body: string | undefined;
    const adapter = new FyersHistoricalAdapter({
      token: "appid:token", now: () => NOW,
      fetchImpl: async (u, init) => {
        url = String(u); method = String(init?.method ?? "GET"); body = init?.body as string | undefined;
        return json({ s: "ok", code: 200, candles: [[1767225600, 100, 102, 99, 101, 1000]] });
      }
    });
    const candles = (await adapter.fetchCandles(request())).candles;
    const parsed = new URL(url);
    expect(method).toBe("GET"); // official SDK uses GET with query parameters
    expect(body).toBeUndefined(); // no JSON body
    expect(`${parsed.origin}${parsed.pathname}`).toBe("https://api-t1.fyers.in/data/history");
    expect(parsed.searchParams.get("date_format")).toBe("0");
    expect(parsed.searchParams.get("oi_flag")).toBe("1");
    expect(parsed.searchParams.get("cont_flag")).toBe("1");
    expect(parsed.searchParams.get("resolution")).toBe("1D");
    expect(parsed.searchParams.get("symbol")).toBe("NSE:SBIN-EQ");
    expect(parsed.searchParams.get("range_from")).toBe(String(Math.floor(Date.parse("2026-01-01T00:00:00Z") / 1000)));
    expect(parsed.searchParams.get("range_to")).toBe(String(Math.floor(Date.parse("2026-01-05T00:00:00Z") / 1000)));
    expect(candles.length).toBe(1);
    expect(candles[0]!.tsMs).toBe(1767225600000);
    expect(candles[0]!.close).toBe(101);
    expect(candles[0]!.provider).toBe("FYERS");
  });

  test("sessionEndMinutes shifts the completed boundary (F&O 15:45)", async () => {
    const now = Date.parse("2026-12-14T15:40:00+05:30");
    const toMs = Date.parse("2026-12-14T15:05:00+05:30");
    const rangeToFor = async (sessionEndMinutes?: number): Promise<number> => {
      let rangeTo = "";
      const adapter = new FyersHistoricalAdapter({
        token: "t", now: () => now,
        fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
      });
      await adapter.fetchCandles(request({
        interval: "20m",
        fromMs: Date.parse("2026-12-14T09:16:00+05:30"),
        toMs,
        ...(sessionEndMinutes ? { sessionEndMinutes } : {})
      }));
      return Number(rangeTo) * 1000;
    };
    expect(await rangeToFor(945)).toBe(toMs); // F&O grid: 15:05 is in a completed candle
    // Cash session closed at 15:30, before `now` (15:40): 15:05 lies inside the
    // completed 14:55 candle, so range_to is unchanged. (Pre-fix this clamped
    // to 14:45, wrongly omitting the completed 14:55 candle.)
    expect(await rangeToFor()).toBe(toMs);
  });

  test("sessionEndMinutes discriminates during the session (1m at 15:35)", async () => {
    const now = Date.parse("2026-12-14T15:35:00+05:30"); // cash closed, F&O open until 15:45
    const toMs = Date.parse("2026-12-14T15:35:00+05:30"); // inside the forming F&O 1m candle
    const rangeToFor = async (sessionEndMinutes?: number): Promise<number> => {
      let rangeTo = "";
      const adapter = new FyersHistoricalAdapter({
        token: "t", now: () => now,
        fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
      });
      await adapter.fetchCandles(request({
        interval: "1m",
        fromMs: Date.parse("2026-12-14T09:16:00+05:30"),
        toMs,
        ...(sessionEndMinutes ? { sessionEndMinutes } : {})
      }));
      return Number(rangeTo) * 1000;
    };
    // F&O: 15:35 candle is still forming -> clamp into the completed 15:34 candle.
    expect(await rangeToFor(945)).toBe(Date.parse("2026-12-14T15:34:00+05:30"));
    // Cash: session already closed, no candle is forming -> unchanged.
    expect(await rangeToFor()).toBe(toMs);
  });

  test("at/after session close the last completed candle is not clamped away (cash, F&O, expiring index)", async () => {
    // Regression: containingCandleStart caps nowStart at the last full candle
    // after close, so equality with toStart must NOT be treated as in-progress
    // (pre-fix: F&O 1m at 15:50 with toMs 15:44 was reduced to 15:43, omitting
    // the final completed candle). Bounds are the exact
    // lastCompletedCandleStart values the scheduler requests with.
    const rangeToFor = async (nowMs: number, interval: "1m" | "20m", toMs: number, sessionEndMinutes?: number): Promise<number> => {
      let rangeTo = "";
      const adapter = new FyersHistoricalAdapter({
        token: "t", now: () => nowMs,
        fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
      });
      await adapter.fetchCandles(request({
        interval,
        fromMs: Date.parse("2026-12-14T09:16:00+05:30"),
        toMs,
        ...(sessionEndMinutes ? { sessionEndMinutes } : {})
      }));
      return Number(rangeTo) * 1000;
    };

    // Cash (15:30 close), after close: last completed 1m candle starts 15:29.
    const cashNow = Date.parse("2026-12-14T15:35:00+05:30");
    const cashTo = lastCompletedCandleStart(cashNow, "1m", CASH_SESSION);
    expect(cashTo).toBe(Date.parse("2026-12-14T15:29:00+05:30"));
    expect(await rangeToFor(cashNow, "1m", cashTo)).toBe(cashTo);

    // Regular F&O (15:45 close), after close: last completed 1m candle 15:44.
    const fnoNow = Date.parse("2026-12-14T15:50:00+05:30");
    const fnoTo = lastCompletedCandleStart(fnoNow, "1m", FNO_SESSION);
    expect(fnoTo).toBe(Date.parse("2026-12-14T15:44:00+05:30"));
    expect(await rangeToFor(fnoNow, "1m", fnoTo, 945)).toBe(fnoTo);

    // Expiring index derivatives (15:30 close), after close: last completed 15:29.
    const expNow = Date.parse("2026-12-14T15:35:00+05:30");
    const expTo = lastCompletedCandleStart(expNow, "1m", EXPIRING_INDEX_DERIVATIVE_SESSION);
    expect(expTo).toBe(Date.parse("2026-12-14T15:29:00+05:30"));
    expect(await rangeToFor(expNow, "1m", expTo, 930)).toBe(expTo);

    // Exactly at the F&O close instant the 15:44 candle is complete.
    const atClose = Date.parse("2026-12-14T15:45:00+05:30");
    const atCloseTo = lastCompletedCandleStart(atClose, "1m", FNO_SESSION);
    expect(atCloseTo).toBe(Date.parse("2026-12-14T15:44:00+05:30"));
    expect(await rangeToFor(atClose, "1m", atCloseTo, 945)).toBe(atCloseTo);

    // Non-dividing interval after cash close: last full 20m candle starts 14:55.
    const cash20To = lastCompletedCandleStart(cashNow, "20m", CASH_SESSION);
    expect(cash20To).toBe(Date.parse("2026-12-14T14:55:00+05:30"));
    expect(await rangeToFor(cashNow, "20m", cash20To)).toBe(cash20To);
  });

  test("future range_to aligned to a candle start after close keeps the final completed candle", async () => {
    // Pre-fix: anchored on nowStart-step (15:43) instead of lastCompleted
    // (15:44), omitting the final completed F&O candle.
    const now = Date.parse("2026-12-14T15:50:00+05:30");
    let rangeTo = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
    });
    await adapter.fetchCandles(request({
      interval: "1m",
      fromMs: Date.parse("2026-12-14T09:16:00+05:30"),
      toMs: Date.parse("2026-12-15T09:15:00+05:30"), // tomorrow's open, aligned to a candle start
      sessionEndMinutes: 945
    }));
    expect(rangeTo).toBe(String(Math.floor(Date.parse("2026-12-14T15:44:00+05:30") / 1000)));
  });

  test("session-grid boundary is discriminating for a non-dividing interval (20m)", async () => {
    const now = Date.parse("2026-01-05T10:05:00+05:30");
    let rangeTo = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
    });
    const toMs = Date.parse("2026-01-05T09:58:00+05:30"); // inside the forming 09:55 candle
    await adapter.fetchCandles(request({
      interval: "20m", fromMs: Date.parse("2026-01-05T09:16:00+05:30"), toMs
    }));
    // Clamped into the last completed 09:35 candle, preserving the offset:
    // a midnight-anchored grid would have left 09:58 unchanged.
    const expected = Date.parse("2026-01-05T09:35:00+05:30") + (toMs - Date.parse("2026-01-05T09:55:00+05:30"));
    expect(rangeTo).toBe(String(Math.floor(expected / 1000)));
  });

  test("X-Retry-After-Ms sets the cooldown when Retry-After is absent", async () => {
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({}, 429, { "x-retry-after-ms": "3000" })
    });
    await expect(adapter.fetchCandles(request({
      fromMs: Date.parse("2025-12-01T00:00:00Z"), toMs: Date.parse("2025-12-05T00:00:00Z")
    }))).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(adapter.getCooldown().dataApi.notBeforeMs).toBe(NOW + 3000);
  });

  test("HTTP 401 and documented token codes -8/-15/-16/-17 are auth failures", async () => {
    for (const [status, body] of [
      [401, {}],
      [200, { s: "error", code: -8, message: "token expired" }],
      [200, { s: "error", code: -15, message: "invalid token" }],
      [200, { s: "error", code: -16, message: "cannot authenticate" }],
      [200, { s: "error", code: -17, message: "token invalid or expired" }]
    ] as Array<[number, unknown]>) {
      const adapter = new FyersHistoricalAdapter({
        token: "t", now: () => NOW,
        fetchImpl: async () => json(body, status)
      });
      await expect(adapter.fetchCandles(request({ fromMs: Date.parse("2025-12-01T00:00:00Z"), toMs: Date.parse("2025-12-05T00:00:00Z") })))
        .rejects.toThrow("FYERS_AUTH_REQUIRED");
    }
    // Unknown codes stay transient (no invented auth classification).
    const unknown = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "error", code: -999, message: "?" })
    });
    await expect(unknown.fetchCandles(request({ fromMs: Date.parse("2025-12-01T00:00:00Z"), toMs: Date.parse("2025-12-05T00:00:00Z") })))
      .rejects.toThrow("FYERS_ERROR_-999");
    // Official -360 = Standard-plan rate limit exceeded -> transient throttle.
    const rateLimited = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "error", code: -360, message: "rate limit" })
    });
    await expect(rateLimited.fetchCandles(request({ fromMs: Date.parse("2025-12-01T00:00:00Z"), toMs: Date.parse("2025-12-05T00:00:00Z") })))
      .rejects.toThrow("TRANSIENT_THROTTLE_429");
  });

  test("single-day daily request whose toMs is the IST candle start passes the UTC-midnight candle through", async () => {
    // FYERS has no adapter-side window filter (epoch params only), so the
    // UTC-midnight daily candle reaches the service, which normalizes it to
    // the IST start and keeps it at the inclusive boundary.
    const day = Date.parse("2026-01-05T00:00:00+05:30");
    const candleEpoch = Math.floor(Date.parse("2026-01-05T00:00:00Z") / 1000);
    let rangeFrom = "";
    let rangeTo = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => {
        const p = new URL(String(u)).searchParams;
        rangeFrom = p.get("range_from") ?? "";
        rangeTo = p.get("range_to") ?? "";
        return json({ s: "ok", candles: [[candleEpoch, 10, 12, 9, 11, 100]] });
      }
    });
    const candles = (await adapter.fetchCandles(request({ interval: "1D", fromMs: day, toMs: day }))).candles;
    expect(rangeFrom).toBe(String(Math.floor(day / 1000)));
    expect(rangeTo).toBe(String(Math.floor(day / 1000)));
    expect(candles.length).toBe(1);
    expect(candles[0]!.tsMs).toBe(candleEpoch * 1000); // raw preserved; service normalizes
  });

  test("canonical intraday intervals map to FYERS bare-number resolutions", async () => {
    const seen: string[] = [];
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => {
        seen.push(new URL(String(u)).searchParams.get("resolution") ?? "");
        return json({ s: "ok", candles: [] });
      }
    });
    for (const interval of ["1m", "5m", "15m", "60m", "120m", "240m", "1D", "1W", "1M"] as const) {
      // Completed Dec 2025 range: the Jan 2026 default range_to falls in the
      // current 1W/1M candle at NOW and would now throw
      // RANGE_ENDS_IN_INCOMPLETE_CANDLE instead of reaching the mapping.
      await adapter.fetchCandles(request({
        interval,
        fromMs: Date.parse("2025-12-01T00:00:00Z"),
        toMs: Date.parse("2025-12-05T00:00:00Z")
      }));
    }
    expect(seen).toEqual(["1", "5", "15", "60", "120", "240", "1D", "1W", "1M"]);
  });

  test("active 180m maps to the 180 resolution (official regular-history docs list 180)", async () => {
    let url = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => { url = String(u); return json({ s: "ok", candles: [] }); }
    });
    await adapter.fetchCandles(request({ interval: "180m" }));
    expect(new URL(url).searchParams.get("resolution")).toBe("180");
  });

  test("expired 1M is rejected before any network call; active 1M still allowed", async () => {
    let calls = 0;
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => { calls++; return json({ s: "ok", candles: [] }); }
    });
    await expect(adapter.fetchCandles(request({ expired: true, interval: "1M" }))).rejects.toThrow("UNSUPPORTED_RESOLUTION");
    expect(calls).toBe(0); // rejected pre-fetch
    // Active 1M over a completed month (Dec 2025) reaches the network; the
    // default Jan range ends in the current monthly candle at NOW.
    await adapter.fetchCandles(request({
      interval: "1M",
      fromMs: Date.parse("2025-12-01T00:00:00Z"),
      toMs: Date.parse("2025-12-05T00:00:00Z")
    }));
    expect(calls).toBe(1);
  });

  test("completed-candle boundary: range_to inside current 5m candle is clamped by one resolution", async () => {
    const now = Date.parse("2026-01-05T10:30:45+05:30"); // Monday, session open
    let rangeTo = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
    });
    await adapter.fetchCandles(request({
      interval: "5m",
      fromMs: Date.parse("2026-01-05T09:00:00+05:30"),
      toMs: Date.parse("2026-01-05T10:32:00+05:30") // inside the forming 10:30-10:35 candle containing now
    }));
    expect(rangeTo).toBe(String(Math.floor(Date.parse("2026-01-05T10:27:00+05:30") / 1000)));
  });

  test("completed-candle boundary: range_to already in a completed candle is unchanged", async () => {
    const now = Date.parse("2026-01-05T10:30:00+05:30"); // Monday, session open
    let rangeTo = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
    });
    const toMs = Date.parse("2026-01-05T10:22:00+05:30"); // inside the earlier 10:20 candle
    await adapter.fetchCandles(request({
      interval: "5m",
      fromMs: Date.parse("2026-01-05T09:00:00+05:30"),
      toMs
    }));
    expect(rangeTo).toBe(String(Math.floor(toMs / 1000)));
  });

  test("completed-candle boundary: daily range_to inside today's IST candle is clamped by one day", async () => {
    const now = Date.parse("2026-01-10T10:00:00.000Z"); // 15:30 IST on Jan 10
    let rangeTo = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async (u) => { rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
    });
    await adapter.fetchCandles(request({
      interval: "1D",
      fromMs: Date.parse("2026-01-01T00:00:00.000Z"),
      toMs: Date.parse("2026-01-10T05:00:00.000Z") // 10:30 IST Jan 10 — inside today's daily candle
    }));
    expect(rangeTo).toBe(String(Math.floor(Date.parse("2026-01-09T05:00:00.000Z") / 1000)));
  });

  test("completed-candle boundary: 5m range wholly inside current candle throws RANGE_ENDS_IN_INCOMPLETE_CANDLE without fetching", async () => {
    const now = Date.parse("2026-01-05T10:33:00+05:30"); // Monday, session open
    let calls = 0;
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async () => { calls++; return json({ s: "ok", candles: [] }); }
    });
    await expect(adapter.fetchCandles(request({
      interval: "5m",
      fromMs: Date.parse("2026-01-05T10:30:00+05:30"),
      toMs: Date.parse("2026-01-05T10:32:00+05:30") // inside the forming 10:30-10:35 candle
    }))).rejects.toThrow("RANGE_ENDS_IN_INCOMPLETE_CANDLE");
    expect(calls).toBe(0);
  });

  test("completed-candle boundary: 1D same-day range throws RANGE_ENDS_IN_INCOMPLETE_CANDLE without fetching", async () => {
    const now = Date.parse("2026-01-10T10:00:00.000Z"); // 15:30 IST on Jan 10
    let calls = 0;
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async () => { calls++; return json({ s: "ok", candles: [] }); }
    });
    const sameDay = Date.parse("2026-01-10T05:00:00.000Z"); // 10:30 IST Jan 10 — inside today's daily candle
    await expect(adapter.fetchCandles(request({
      interval: "1D",
      fromMs: sameDay,
      toMs: sameDay
    }))).rejects.toThrow("RANGE_ENDS_IN_INCOMPLETE_CANDLE");
    expect(calls).toBe(0);
  });

  test("completed-candle boundary: future range_to is clamped into the last completed candle preserving intra-candle offset", async () => {
    const now = Date.parse("2026-01-10T10:00:00.000Z"); // 15:30 IST on Jan 10
    let calls = 0;
    let rangeTo = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => now,
      fetchImpl: async (u) => { calls++; rangeTo = new URL(String(u)).searchParams.get("range_to") ?? ""; return json({ s: "ok", candles: [] }); }
    });
    await adapter.fetchCandles(request({
      interval: "1D",
      fromMs: Date.parse("2026-01-01T00:00:00.000Z"),
      toMs: Date.parse("2026-01-11T05:00:00.000Z") // tomorrow 10:30 IST — a future daily candle
    }));
    expect(calls).toBe(1);
    // prevCandleStart (Jan 9 IST) + intra-candle offset (10:30 IST) = Jan 9 10:30 IST.
    expect(rangeTo).toBe(String(Math.floor(Date.parse("2026-01-09T05:00:00.000Z") / 1000)));
  });

  test("expired F&O uses GET with query params, distinct endpoint and columns by name", async () => {
    let url = "";
    let method = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u, init) => {
        url = String(u); method = String(init?.method ?? "GET");
        return json({
          s: "ok", code: 200,
          columns: ["timestamp", "open", "high", "low", "close", "volume", "open_interest", "iv", "delta", "gamma", "theta", "vega"],
          candles: [[1767225600, 100, 102, 99, 101, 1000, 500, 18, 0.5, null, null, null]]
        });
      }
    });
    const candles = (await adapter.fetchCandles(request({ expired: true, nativeIdentifier: "NSE:NIFTY25MAR23000CE", interval: "60m" }))).candles;
    const parsed = new URL(url);
    expect(method).toBe("GET");
    expect(`${parsed.origin}${parsed.pathname}`).toBe("https://api-t1.fyers.in/data/history/fno/expired/historical-data");
    expect(parsed.searchParams.get("resolution")).toBe("60");
    expect(parsed.searchParams.get("include_oi")).toBe("1");
    expect(parsed.searchParams.get("include_greeks")).toBe("0");
    expect(candles[0]!.oi).toBe(500);
  });

  test("no_data yields empty candles plus an explicit authoritative no-data signal", async () => {
    const adapter = new FyersHistoricalAdapter({ token: "t", fetchImpl: async () => json({ s: "no_data", candles: [] }) });
    const outcome = await adapter.fetchCandles(request());
    expect(outcome.candles.length).toBe(0);
    expect(outcome.noData).toBe(true);
  });

  test("Phase C: 422 with -50 invalid-params body is not a permanent date limit", async () => {
    const invalidParams = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "error", code: -50, message: "invalid symbol parameter" }, 422)
    });
    await expect(invalidParams.fetchCandles(request())).rejects.toThrow("FYERS_HTTP_422");
    await expect(invalidParams.fetchCandles(request())).rejects.not.toThrow("RANGE_EXCEEDS_PROVIDER_LIMIT");
  });

  test("WP-C1 regression: 422 'invalid date parameter' is not permanent", async () => {
    const invalidDate = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "error", code: -50, message: "invalid date parameter" }, 422)
    });
    await expect(invalidDate.fetchCandles(request())).rejects.toThrow("FYERS_HTTP_422");
    await expect(invalidDate.fetchCandles(request())).rejects.not.toThrow("RANGE_EXCEEDS_PROVIDER_LIMIT");
  });

  test("WP2: generic 422 throws bare FYERS_HTTP_422 with sanitized detail retained and no RANGE/INTERVAL in the message", async () => {
    for (const message of ["invalid range parameter", "invalid interval value"]) {
      const adapter = new FyersHistoricalAdapter({
        token: "t", now: () => NOW,
        fetchImpl: async () => json({ s: "error", code: -50, message }, 422)
      });
      let caught: unknown;
      try { await adapter.fetchCandles(request()); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      expect(msg).toBe("FYERS_HTTP_422");
      expect(msg).not.toContain("RANGE");
      expect(msg).not.toContain("INTERVAL");
      expect((caught as { detail?: unknown }).detail).toBe(message);
    }
  });

  test("WP2: bare 'limit exceeded' 422 is generic (tightened regex requires range/date/day context)", async () => {
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "error", code: -50, message: "limit exceeded" }, 422)
    });
    let caught: unknown;
    try { await adapter.fetchCandles(request()); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("FYERS_HTTP_422");
    expect((caught as { detail?: unknown }).detail).toBe("limit exceeded");
  });

  test("WP2: adversarial invalid-parameter messages pairing a date word with maximum stay generic", async () => {
    for (const message of [
      "date exceeds maximum allowed length",
      "invalid date format, maximum length 10",
      "maximum parameter count reached"
    ]) {
      const adapter = new FyersHistoricalAdapter({
        token: "t", now: () => NOW,
        fetchImpl: async () => json({ s: "error", code: -50, message }, 422)
      });
      let caught: unknown;
      try { await adapter.fetchCandles(request()); } catch (e) { caught = e; }
      expect((caught as Error).message, message).toBe("FYERS_HTTP_422");
    }
  });

  test("WP3: adversarial 422 messages are bare FYERS_HTTP_422 with detail retained and no permanent marker in classification", async () => {
    for (const message of [
      "invalid range parameter; maximum length is 100 characters",
      "unsupported range parameter with max length 10",
      "date range exceeds limit",
      "maximum range exceeded"
    ]) {
      const adapter = new FyersHistoricalAdapter({
        token: "t", now: () => NOW,
        fetchImpl: async () => json({ s: "error", code: -50, message }, 422)
      });
      let caught: unknown;
      try { await adapter.fetchCandles(request()); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      const classification = (caught as Error).message;
      expect(classification, message).toBe("FYERS_HTTP_422");
      expect(classification).not.toContain("DATE_LIMIT");
      expect(classification).not.toContain("RANGE_EXCEEDS_PROVIDER_LIMIT");
      expect((caught as { detail?: unknown }).detail).toBe(message);
    }
  });

  test("WP3: non-numeric provider code in error body never enters classification (FYERS_ERROR_unknown)", async () => {
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "error", code: "DATE_LIMIT" })
    });
    let caught: unknown;
    try { await adapter.fetchCandles(request()); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(Error);
    const classification = (caught as Error).message;
    expect(classification).toBe("FYERS_ERROR_unknown");
    expect(classification).not.toContain("DATE_LIMIT");
    expect(classification).not.toContain("RANGE_EXCEEDS_PROVIDER_LIMIT");
    expect((caught as { detail?: unknown }).detail).toBe("DATE_LIMIT");
  });

  test("422 is generic FYERS_HTTP_422; 403 is entitlement; 429 sets Data API cooldown", async () => {
    const bad = new FyersHistoricalAdapter({ token: "t", fetchImpl: async () => json({ code: -50, message: "date range exceeds the allowed limit" }, 422) });
    await expect(bad.fetchCandles(request())).rejects.toThrow("FYERS_HTTP_422");
    const forbidden = new FyersHistoricalAdapter({ token: "t", fetchImpl: async () => json({}, 403) });
    await expect(forbidden.fetchCandles(request())).rejects.toThrow("ENTITLEMENT_REQUIRED");
    const throttled = new FyersHistoricalAdapter({ token: "t", now: () => NOW, fetchImpl: async () => json({}, 429, { "retry-after": "5" }) });
    await expect(throttled.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(throttled.getCooldown().dataApi.notBeforeMs).toBe(NOW + 5000);
  });

  test("account-level block is separate from Data API cooldown", async () => {
    const adapter = new FyersHistoricalAdapter({ token: "t", now: () => NOW, fetchImpl: async () => json({ s: "ok", candles: [] }) });
    adapter.markAccountBlock(null, "user blocked for rest of day");
    const c = adapter.getCooldown();
    expect(c.accountBlock.unknownReset).toBe(true);
    expect(c.accountBlock.notBeforeMs).toBeNull();
    expect(c.dataApi.notBeforeMs).toBeNull(); // unaffected
  });

  test("FYERS Data API unknown reset clears a stale timed block (advisory never blocks)", async () => {
    const { applyFyersDataThrottle, fyersBlockReason, createFyersRestCooldown } = await import("../../packages/broker-fyers/src/cooldown");
    const state = createFyersRestCooldown();

    // Trustworthy reset sets a timed block.
    applyFyersDataThrottle(state, "5", 429, NOW, "throttle");
    expect(state.dataApi.notBeforeMs).toBe(NOW + 5000);
    expect(fyersBlockReason(state, NOW)).toBe("DATA_API_COOLDOWN");

    // Later unknown/unusable reset clears the stale block — advisory only.
    applyFyersDataThrottle(state, "0", 429, NOW, "throttle");
    expect(state.dataApi.notBeforeMs).toBeNull();
    expect(state.dataApi.unknownReset).toBe(true);
    expect(fyersBlockReason(state, NOW)).toBeNull(); // never blocks
  });

  test("shared cooldown: a Data API throttle on history suppresses option chain, and account block suppresses both", async () => {
    const shared = createFyersRestCooldown();
    const history = new FyersHistoricalAdapter({
      token: "t", now: () => NOW, cooldown: shared,
      fetchImpl: async () => json({}, 429, { "retry-after": "5" })
    });
    const chain = new FyersOptionChainAdapter({
      token: "t", now: () => NOW, cooldown: shared,
      fetchImpl: async () => new Response("{}", { status: 200 })
    });
    const chainRequest = {
      underlyingCanonicalId: "v1|NSE|INDEX|INDEX|CODE:NIFTY50", expiryDate: "2026-01-29",
      nativeIdentifier: "NSE:NIFTY50-INDEX"
    };

    // Throttle observed on the history Data API must suppress option chain (same category).
    await expect(history.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    await expect(chain.fetchOptionChain(chainRequest)).rejects.toThrow("FYERS_DATA_API_COOLDOWN");

    // Account-level block suppresses all REST categories regardless of trigger.
    history.markAccountBlock(NOW + 60000, "daily REST block");
    await expect(chain.fetchOptionChain(chainRequest)).rejects.toThrow("FYERS_ACCOUNT_BLOCK");
    await expect(history.fetchCandles(request())).rejects.toThrow("FYERS_ACCOUNT_BLOCK");
  });

  test("supported composition shares one cooldown; independent runtimes do not", async () => {
    const chainRequest = {
      underlyingCanonicalId: "v1|NSE|INDEX|INDEX|CODE:NIFTY50", expiryDate: "2026-01-29",
      nativeIdentifier: "NSE:NIFTY50-INDEX"
    };
    const runtime = createFyersRestAdapters({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({}, 429, { "retry-after": "5" })
    });
    // Data API throttle on history suppresses option chain in the same runtime.
    await expect(runtime.history.fetchCandles(request())).rejects.toThrow("TRANSIENT_THROTTLE_429");
    await expect(runtime.optionChain.fetchOptionChain(chainRequest)).rejects.toThrow("FYERS_DATA_API_COOLDOWN");
    // Account block set on the runtime suppresses both adapters.
    runtime.markAccountBlock(NOW + 60000, "daily REST block");
    await expect(runtime.history.fetchCandles(request())).rejects.toThrow("FYERS_ACCOUNT_BLOCK");
    await expect(runtime.optionChain.fetchOptionChain(chainRequest)).rejects.toThrow("FYERS_ACCOUNT_BLOCK");

    // A second, independent runtime has fresh state — no accidental sharing.
    const other = createFyersRestAdapters({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "ok", candles: [] })
    });
    expect(other.cooldown.dataApi.notBeforeMs).toBeNull();
    expect(other.cooldown.accountBlock.notBeforeMs).toBeNull();
    expect((await other.history.fetchCandles(request())).candles.length).toBe(0);
  });

  test("multi-chunk intraday range splits into 100-day requests, merges, dedups, and preserves boundaries", async () => {
    const calls: URL[] = [];
    const day = 24 * 60 * 60 * 1000;
    const fromMs = Date.parse("2026-01-01T00:00:00.000Z");
    const toMs = fromMs + 250 * day; // 250 days => 3 chunks (100,100,50)
    const adapter = new FyersHistoricalAdapter({
      // Clock after toMs so the whole range is in completed candles (a future
      // range_to would now be clamped into the last completed candle).
      token: "t", now: () => toMs + day,
      fetchImpl: async (u) => {
        const url = new URL(String(u));
        calls.push(url);
        const rf = Number(url.searchParams.get("range_from"));
        // Return a boundary candle duplicated across chunk 1 and 2 to prove dedup.
        if (calls.length === 1) {
          // Second candle sits at the chunk boundary (same ts as chunk 2's first) to prove dedup.
          return json({ s: "ok", candles: [[rf + 60, 10, 11, 9, 10.5, 100, 0], [rf + 86400 * 100 - 60, 20, 21, 19, 20.5, 200, 0]] });
        }
        if (calls.length === 2) {
          return json({ s: "ok", candles: [[rf - 60, 20, 21, 19, 999, 200, 0], [rf + 3600, 30, 31, 29, 30.5, 300, 0]] });
        }
        return json({ s: "ok", candles: [[rf + 60, 40, 41, 39, 40.5, 400, 0]] });
      }
    });
    const outcome = await adapter.fetchCandles(request({ interval: "5m", fromMs, toMs }));
    expect(calls.length).toBe(3);
    for (const url of calls) {
      expect(`${url.origin}${url.pathname}`).toBe("https://api-t1.fyers.in/data/history");
      expect(url.searchParams.get("resolution")).toBe("5");
      expect(url.searchParams.get("date_format")).toBe("0");
    }
    // Boundaries: contiguous, no gap, full coverage.
    const ranges = calls.map((u) => ({
      from: Number(u.searchParams.get("range_from")),
      to: Number(u.searchParams.get("range_to"))
    }));
    expect(ranges[0]!.from).toBe(Math.floor(fromMs / 1000));
    expect(ranges[2]!.to).toBe(Math.floor(toMs / 1000));
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]!.from).toBe(ranges[i - 1]!.to + 1); // contiguous seconds, no overlap
    }
    // Each chunk span <= 100 days.
    for (const r of ranges) expect(r.to - r.from).toBeLessThanOrEqual(100 * 24 * 60 * 60);

    // Dedup by tsMs: boundary candle from chunk 2 has close 999 but first-write-wins keeps 20.5.
    const boundaryTs = (ranges[1]!.from - 60) * 1000;
    const dupes = outcome.candles.filter((c) => c.tsMs === boundaryTs);
    expect(dupes.length).toBe(1);
    expect(dupes[0]!.close).toBe(20.5);
    // No fabricated candles: only 4 unique timestamps.
    expect(outcome.candles.length).toBe(4);
    expect(outcome.candles.every((c) => c.provider === "FYERS")).toBe(true);
  });

  test("WP3: multi-chunk 1D range splits into 366-day requests with contiguous boundaries", async () => {
    const calls: URL[] = [];
    const day = 24 * 60 * 60 * 1000;
    const fromMs = Date.parse("2024-01-01T00:00:00.000Z");
    const toMs = fromMs + 800 * day; // 800 days => 3 chunks (366,366,68)
    const adapter = new FyersHistoricalAdapter({
      // Clock well after toMs so the whole range is in completed candles.
      token: "t", now: () => toMs + 7 * day,
      fetchImpl: async (u) => {
        const url = new URL(String(u));
        calls.push(url);
        const rf = Number(url.searchParams.get("range_from"));
        return json({ s: "ok", candles: [[rf + 60, 10, 11, 9, 10.5, 100, 0]] });
      }
    });
    const outcome = await adapter.fetchCandles(request({ interval: "1D", fromMs, toMs }));
    expect(calls.length).toBe(3);
    for (const url of calls) {
      expect(`${url.origin}${url.pathname}`).toBe("https://api-t1.fyers.in/data/history");
      expect(url.searchParams.get("resolution")).toBe("1D");
      expect(url.searchParams.get("date_format")).toBe("0");
    }
    const ranges = calls.map((u) => ({
      from: Number(u.searchParams.get("range_from")),
      to: Number(u.searchParams.get("range_to"))
    }));
    expect(ranges[0]!.from).toBe(Math.floor(fromMs / 1000));
    expect(ranges[2]!.to).toBe(Math.floor(toMs / 1000));
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]!.from).toBe(ranges[i - 1]!.to + 1); // contiguous seconds, no overlap
    }
    // Each chunk span <= 366 days (1D/1W/1M limit), unlike intraday 100 days.
    for (const r of ranges) expect(r.to - r.from).toBeLessThanOrEqual(366 * 24 * 60 * 60);
    expect(ranges[0]!.to - ranges[0]!.from).toBeGreaterThan(100 * 24 * 60 * 60);
    expect(outcome.candles.length).toBe(3);
  });

  test("multi-chunk respects cooldown/throttle between chunks and does not issue further requests", async () => {
    const calls: string[] = [];
    const day = 24 * 60 * 60 * 1000;
    const fromMs = Date.parse("2026-01-01T00:00:00.000Z");
    const toMs = fromMs + 250 * day;
    const adapter = new FyersHistoricalAdapter({
      // Clock after toMs so the whole range is in completed candles.
      token: "t", now: () => toMs + day,
      fetchImpl: async (u) => {
        calls.push(String(u));
        if (calls.length === 1) {
          return json({ s: "ok", candles: [[Math.floor(fromMs / 1000) + 60, 10, 11, 9, 10.5, 100, 0]] });
        }
        return json({}, 429, { "retry-after": "5" });
      }
    });
    await expect(adapter.fetchCandles(request({ interval: "5m", fromMs, toMs }))).rejects.toThrow("TRANSIENT_THROTTLE_429");
    expect(calls.length).toBe(2); // first succeeded, second throttled, third not attempted
    expect(adapter.getCooldown().dataApi.notBeforeMs).toBe(toMs + day + 5000);
  });

  test("active futures historical candles (non-expired FO) use regular endpoint with cont_flag/oi_flag", async () => {
    let url = "";
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async (u) => {
        url = String(u);
        return json({ s: "ok", candles: [[1767225600, 24000, 24100, 23900, 24050, 150000, 2500000]] });
      }
    });
    const outcome = await adapter.fetchCandles(request({
      canonicalId: "v1|NSE|FO|FUT|CODE:NIFTY|EXP:2026-05-26",
      nativeIdentifier: "NSE:NIFTY26MAYFUT",
      interval: "15m",
      expired: false
    }));
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe("https://api-t1.fyers.in/data/history");
    expect(parsed.searchParams.get("symbol")).toBe("NSE:NIFTY26MAYFUT");
    expect(parsed.searchParams.get("resolution")).toBe("15");
    expect(parsed.searchParams.get("cont_flag")).toBe("1");
    expect(parsed.searchParams.get("oi_flag")).toBe("1");
    expect(parsed.searchParams.get("include_oi")).toBeNull();
    expect(outcome.candles.length).toBe(1);
    expect(outcome.candles[0]!.close).toBe(24050);
    expect(outcome.candles[0]!.oi).toBe(2500000);
    expect(outcome.candles[0]!.provider).toBe("FYERS");
  });

  test("P1-A: empty-string/null OHLC values cause row to be skipped (never zero)", async () => {
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "ok", candles: [
        [1767225600, "", 102, 99, 101, 1000, 0],
        [1767312000, 100, null, 99, 101, 1000, 0],
        [1767398400, 100, 102, "  ", 101, 1000, 0],
        [1767484800, 100, 102, 99, "", 1000, 0],
        [1767571200, 100, 102, 99, 101, 1000, 0]
      ] })
    });
    const candles = (await adapter.fetchCandles(request())).candles;
    expect(candles.length).toBe(1);
    expect(candles[0]!.open).toBe(100);
    expect(candles[0]!.close).toBe(101);
  });

  test("P1-A: empty-string volume/OI become null; negative/fractional become null; valid preserved", async () => {
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "ok", candles: [
        [1767225600, 100, 102, 99, 101, "", ""],
        [1767312000, 100, 102, 99, 101, null, null],
        [1767398400, 100, 102, 99, 101, -1, -5],
        [1767484800, 100, 102, 99, 101, 1.5, 2.7],
        [1767571200, 100, 102, 99, 101, 1000, 50]
      ] })
    });
    const candles = (await adapter.fetchCandles(request())).candles;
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
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "ok", candles: [[1767225600, 100, 102, 99, 101, 1000, 50]] })
    });
    const candles = (await adapter.fetchCandles(request())).candles;
    expect(candles[0]!.provenance.source).toBe("provider-rest");
    expect(candles[0]!.provenance.provider).toBe("FYERS");
    expect(candles[0]!.provenance.notes).toContain("REST retrieval");
    expect(candles[0]!.provenance.notes).toContain("not a streaming observation");
    expect(candles[0]!.provenance.source).not.toBe("provider-feed");
  });

  test("numeric helpers reject booleans/objects/arrays and accept numeric strings and valid numbers", async () => {
    const adapter = new FyersHistoricalAdapter({
      token: "t", now: () => NOW,
      fetchImpl: async () => json({ s: "ok", candles: [
        // booleans/objects/arrays in OHLC -> row skipped (never coerced to 0/1)
        [1767225600, false, 102, 99, 101, 1000, 50],
        [1767312000, 100, true, 99, 101, 1000, 50],
        [1767398400, 100, 102, [], 101, 1000, 50],
        [1767484800, 100, 102, 99, {}, 1000, 50],
        // booleans/objects/arrays in volume/OI -> null (never 0)
        [1767571200, 100, 102, 99, 101, false, true],
        [1767657600, 100, 102, 99, 101, [], {}],
        // numeric strings and valid numbers accepted
        [1767744000, "100.5", "102", "99", "101.25", "1000", "50"],
        [1767830400, 100, 102, 99, 101, 1000, 50]
      ] })
    });
    const candles = (await adapter.fetchCandles(request())).candles;
    expect(candles.length).toBe(4);
    expect(candles.some((c) => c.open === 0 || c.open === 1)).toBe(false);
    expect(candles.some((c) => c.high === 1)).toBe(false);
    expect(candles.some((c) => c.low === 0)).toBe(false);
    expect(candles[0]!.volume).toBeNull();
    expect(candles[0]!.oi).toBeNull();
    expect(candles[1]!.volume).toBeNull();
    expect(candles[1]!.oi).toBeNull();
    expect(candles[2]!.open).toBe(100.5);
    expect(candles[2]!.high).toBe(102);
    expect(candles[2]!.low).toBe(99);
    expect(candles[2]!.close).toBe(101.25);
    expect(candles[2]!.volume).toBe(1000);
    expect(candles[2]!.oi).toBe(50);
    expect(candles[3]!.open).toBe(100);
    expect(candles[3]!.volume).toBe(1000);
    expect(candles[3]!.oi).toBe(50);
  });
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MarketSessionCalendar,
  normalizeMarketHolidaysPayload,
  normalizeMarketStatusPayload,
  normalizeMarketTimingsPayload,
  type MarketInformationProvider,
  type MarketSessionStore,
  type ProviderCacheStore
} from "../../packages/market-core/src/index";
import type { MarketSession } from "../../packages/contracts/src/index";
import {
  MarketSessionRepository, ProviderDataCacheRepository, openDatabase
} from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const DAY = 24 * 60 * 60 * 1000;
// Monday 2026-01-05, 09:00 IST.
const NOW = Date.parse("2026-01-05T09:00:00+05:30");

function memorySessions(): MarketSessionStore & { rows: Map<string, MarketSession> } {
  const rows = new Map<string, MarketSession>();
  const key = (exchange: string, segment: string, date: string) => `${exchange}|${segment}|${date}`;
  return {
    rows,
    get: (exchange, segment, date) => rows.get(key(exchange, segment, date)) ?? null,
    upsert: (session) => { rows.set(key(session.exchange, session.segment, session.sessionDate), session); },
    listForDate: (date) => [...rows.values()].filter((r) => r.sessionDate === date)
  };
}

function memoryCache(): ProviderCacheStore & { rows: Map<string, Parameters<ProviderCacheStore["put"]>[0]> } {
  const rows = new Map<string, Parameters<ProviderCacheStore["put"]>[0]>();
  const key = (i: { provider: string; kind: string; subjectKey: string; paramsKey: string }) => `${i.provider}|${i.kind}|${i.subjectKey}|${i.paramsKey}`;
  return {
    rows,
    get: (input) => rows.get(key(input)) ?? null,
    put: (entry) => { rows.set(key(entry), entry); }
  };
}

const timingsPayload = {
  status: "success",
  data: {
    segments: [
      { segment: "CASH", start_time: "09:15:00", end_time: "15:30:00", status: "open" },
      { segment: "FO", start_time: "09:15:00", end_time: "15:45:00", status: "open" }
    ]
  }
};

function provider(overrides: Partial<MarketInformationProvider> = {}): MarketInformationProvider {
  return {
    id: "UPSTOX",
    fetchHolidays: async () => ({ status: "success", data: [{ date: "2026-01-26", description: "Republic Day" }] }),
    fetchTimings: async () => timingsPayload,
    fetchStatus: async () => ({ status: "success", data: { exchange: "NSE", status: "open" } }),
    ...overrides
  };
}

describe("market-information normalization (defensive, fail closed)", () => {
  test("timings normalize per segment with official windows", () => {
    const cash = normalizeMarketTimingsPayload(timingsPayload, "CASH");
    expect(cash?.state).toBe("OPEN");
    expect(cash?.windows).toEqual([{ openMinutes: 555, endMinutes: 930, label: "CASH" }]);
    const fo = normalizeMarketTimingsPayload(timingsPayload, "FO");
    expect(fo?.windows).toEqual([{ openMinutes: 555, endMinutes: 945, label: "FO" }]);
  });

  test("unparseable timings fail closed (null, never OPEN)", () => {
    expect(normalizeMarketTimingsPayload({ status: "success", data: "not-a-schedule" }, "CASH")).toBeNull();
    expect(normalizeMarketTimingsPayload(null, "CASH")).toBeNull();
    expect(normalizeMarketTimingsPayload({ data: { start_time: "bogus", end_time: "nope" } }, "CASH")).toBeNull();
  });

  test("status maps known values and preserves unknown ones as UNKNOWN", () => {
    expect(normalizeMarketStatusPayload({ data: { exchange: "NSE", status: "closed" } }, "NSE")?.state).toBe("CLOSED");
    expect(normalizeMarketStatusPayload({ data: { exchange: "NSE", status: "open" } }, "NSE")?.state).toBe("OPEN");
    const unknown = normalizeMarketStatusPayload({ data: { exchange: "NSE", status: "mystery-mode" } }, "NSE");
    expect(unknown?.state).toBe("UNKNOWN");
    expect(unknown?.rawState).toBe("mystery-mode"); // preserved, not coerced
    expect(normalizeMarketStatusPayload({ data: { exchange: "BSE", status: "open" } }, "NSE")).toBeNull();
  });

  test("holidays normalize to sorted ISO dates; junk yields null", () => {
    expect(normalizeMarketHolidaysPayload({ data: [
      { date: "2026-08-15" }, { holiday_date: "2026-01-26" }, "2026-03-04", { date: "not-a-date" }
    ] })).toEqual(["2026-01-26", "2026-03-04", "2026-08-15"]);
    expect(normalizeMarketHolidaysPayload({ data: { nope: true } })).toBeNull();
  });
});

describe("MarketSessionCalendar (fake clock)", () => {
  test("weekend is CLOSED by calendar arithmetic with no provider I/O", () => {
    let calls = 0;
    const calendar = new MarketSessionCalendar({
      sessions: memorySessions(),
      provider: provider({ fetchTimings: async () => { calls++; return timingsPayload; } }),
      now: () => NOW
    });
    const saturday = "2026-01-10";
    const decision = calendar.getSession({ exchange: "NSE", segment: "CASH", sessionDate: saturday });
    expect(decision.state).toBe("CLOSED");
    expect(decision.source).toBe("weekend");
    expect(calls).toBe(0);
  });

  test("unverified weekday fails closed as UNKNOWN", () => {
    const calendar = new MarketSessionCalendar({ sessions: memorySessions(), now: () => NOW });
    const decision = calendar.getSession({ exchange: "NSE", segment: "CASH", sessionDate: "2026-01-05" });
    expect(decision.state).toBe("UNKNOWN");
    expect(calendar.isTradingDay({ exchange: "NSE", segment: "CASH", sessionDate: "2026-01-05" })).toBe(false);
  });

  test("refresh stores the verified schedule and later reads are cache-backed", async () => {
    const sessions = memorySessions();
    let calls = 0;
    const calendar = new MarketSessionCalendar({
      sessions,
      provider: provider({ fetchTimings: async () => { calls++; return timingsPayload; } }),
      now: () => NOW
    });
    const result = await calendar.refreshForDate({ sessionDate: "2026-01-05" });
    expect(result.refreshed).toBe(true);
    expect(sessions.rows.size).toBe(4); // NSE/BSE x CASH/FO
    calls = 0;
    const decision = calendar.getSession({ exchange: "NSE", segment: "FO", sessionDate: "2026-01-05" });
    expect(decision.state).toBe("OPEN");
    expect(decision.windows).toEqual([{ openMinutes: 555, endMinutes: 945, label: "FO" }]);
    expect(decision.openMinutes).toBe(555);
    expect(decision.endMinutes).toBe(945);
    expect(calls).toBe(0);
  });

  test("holiday (official CLOSED timings) is CLOSED for the date", async () => {
    const sessions = memorySessions();
    const calendar = new MarketSessionCalendar({
      sessions,
      provider: provider({
        fetchTimings: async () => ({ status: "success", data: { status: "closed" } })
      }),
      now: () => NOW
    });
    await calendar.refreshForDate({ sessionDate: "2026-01-26" });
    expect(calendar.getSession({ exchange: "NSE", segment: "CASH", sessionDate: "2026-01-26" }).state).toBe("CLOSED");
  });

  test("special session on a Saturday uses official windows and is flagged special", async () => {
    const sessions = memorySessions();
    const calendar = new MarketSessionCalendar({
      sessions,
      provider: provider({
        fetchTimings: async () => ({ status: "success", data: { start_time: "10:00", end_time: "12:00", status: "open" } })
      }),
      now: () => NOW
    });
    await calendar.refreshForDate({ sessionDate: "2026-01-10" });
    const decision = calendar.getSession({ exchange: "NSE", segment: "CASH", sessionDate: "2026-01-10" });
    expect(decision.state).toBe("OPEN");
    expect(decision.special).toBe(true);
    expect(decision.windows).toEqual([{ openMinutes: 600, endMinutes: 720 }]);
  });

  test("a failed refresh never overwrites a verified schedule", async () => {
    const sessions = memorySessions();
    let failing = false;
    const calendar = new MarketSessionCalendar({
      sessions,
      provider: provider({
        fetchTimings: async () => {
          if (failing) throw new Error("UPSTOX_HTTP_500");
          return timingsPayload;
        }
      }),
      now: () => NOW
    });
    await calendar.refreshForDate({ sessionDate: "2026-01-05" });
    failing = true;
    const result = await calendar.refreshForDate({ sessionDate: "2026-01-05" });
    expect(result.refreshed).toBe(false);
    expect(result.reason).toContain("UPSTOX_HTTP_500");
    expect(calendar.getSession({ exchange: "NSE", segment: "CASH", sessionDate: "2026-01-05" }).state).toBe("OPEN");
  });

  test("holiday list is cached and drives special-session detection without hardcoding", async () => {
    const sessions = memorySessions();
    const cache = memoryCache();
    const calendar = new MarketSessionCalendar({
      sessions,
      cache,
      provider: provider({
        fetchTimings: async () => ({ status: "success", data: { start_time: "10:00", end_time: "12:00", status: "open" } })
      }),
      now: () => NOW
    });
    await calendar.refreshForDate({ sessionDate: "2026-01-26" }); // official holiday date
    expect(calendar.holidayDates()).toEqual(["2026-01-26"]);
    const decision = calendar.getSession({ exchange: "NSE", segment: "CASH", sessionDate: "2026-01-26" });
    expect(decision.special).toBe(true); // open on a listed holiday = special session
  });

  test("ensureVerified refreshes only when missing/expired", async () => {
    const sessions = memorySessions();
    let calls = 0;
    const calendar = new MarketSessionCalendar({
      sessions,
      provider: provider({ fetchTimings: async () => { calls++; return timingsPayload; } }),
      now: () => NOW
    });
    const first = await calendar.ensureVerified({ sessionDate: "2026-01-05" });
    expect(first.refreshed).toBe(true);
    const second = await calendar.ensureVerified({ sessionDate: "2026-01-05" });
    expect(second.refreshed).toBe(false);
    expect(calls).toBe(1);
  });
});

describe("market_sessions and provider_data_cache repositories (temp DB)", () => {
  test("round-trip, indexed date list and expiry pruning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markethub-sessions-"));
    const handle = openDatabase({ dbPath: join(dir, "sessions.sqlite"), migrate: true });
    try {
      const repo = new MarketSessionRepository(handle.db, handle.sqlite);
      const row: MarketSession = {
        exchange: "NSE", segment: "CASH", sessionDate: "2026-01-05", state: "OPEN",
        windowsJson: JSON.stringify([{ openMinutes: 555, endMinutes: 930 }]),
        source: "upstox:timings", fetchedAtMs: NOW, expiresAtMs: NOW + 6 * 60 * 60 * 1000
      };
      repo.upsert(row);
      repo.upsert({ ...row, exchange: "BSE", segment: "FO", state: "CLOSED" });
      expect(repo.get("NSE", "CASH", "2026-01-05")).toEqual(row);
      expect(repo.listForDate("2026-01-05").map((r) => `${r.exchange}:${r.segment}`)).toEqual(["BSE:FO", "NSE:CASH"]);
      // Upsert replaces the PK row, never duplicates it.
      repo.upsert({ ...row, state: "CLOSED", source: "upstox:timings+status" });
      expect(repo.listForDate("2026-01-05").length).toBe(2);
      expect(repo.get("NSE", "CASH", "2026-01-05")?.state).toBe("CLOSED");
      expect(repo.pruneOlderThan(NOW + DAY)).toBe(2);
      expect(repo.listForDate("2026-01-05")).toEqual([]);

      const cache = new ProviderDataCacheRepository(handle.db, handle.sqlite);
      const entry = {
        provider: "UPSTOX" as const, kind: "market-holidays" as const, subjectKey: "NSE", paramsKey: "all",
        schemaVersion: 1, payloadJson: JSON.stringify(["2026-01-26"]),
        observedAtMs: NOW, fetchedAtMs: NOW, expiresAtMs: NOW + DAY
      };
      cache.put(entry);
      expect(cache.get({ provider: "UPSTOX", kind: "market-holidays", subjectKey: "NSE", paramsKey: "all" })).toEqual(entry);
      expect(cache.deleteExpired(NOW + DAY + 1)).toBe(1);
      expect(cache.get({ provider: "UPSTOX", kind: "market-holidays", subjectKey: "NSE", paramsKey: "all" })).toBeNull();
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  });
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FYERS_RATE_GATE_LIMITS,
  emptyRateGateState,
  recordRateGateRequest,
  runWithRequestContext,
  type FetchLike
} from "../../packages/market-core/src/index";
import { AppSettings, openDatabase } from "../../packages/database/src/index";
import {
  createAppMetaRateGateStore,
  createQuotaAwareGatedFetch,
  quotaDomainForUrl,
  rateGateStateKey
} from "../../apps/api/src/rate-gate-store";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = Date.parse("2026-12-14T10:00:00+05:30");

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "mh-rate-wiring-"));
  const handle = openDatabase({ dbPath: join(dir, "w.sqlite"), migrate: true });
  const settings = new AppSettings(handle.db);
  return { dir, handle, settings };
}

describe("quota domain routing", () => {
  test("maps each documented provider API family and leaves auth ungated", () => {
    expect(quotaDomainForUrl("https://api.upstox.com/v3/historical-candle/NSE_EQ%7Cx/minutes/1/2026-01-05/2026-01-01"))
      .toEqual({ provider: "UPSTOX", bucket: "historical" });
    expect(quotaDomainForUrl("https://api.upstox.com/v2/expired-instruments/historical-candle/NSE_FO%7C1%7C01-01-2026/day/2026-01-05/2026-01-01"))
      .toEqual({ provider: "UPSTOX", bucket: "historical" });
    expect(quotaDomainForUrl("https://api.upstox.com/v2/option/chain?instrument_key=x"))
      .toEqual({ provider: "UPSTOX", bucket: "option-chain" });
    expect(quotaDomainForUrl("https://api.upstox.com/v3/market-quote/quotes?instrument_key=x"))
      .toEqual({ provider: "UPSTOX", bucket: "quotes" });
    expect(quotaDomainForUrl("https://api-t1.fyers.in/data/history?symbol=x"))
      .toEqual({ provider: "FYERS", bucket: "data" });
    expect(quotaDomainForUrl("https://api-t1.fyers.in/data/options-chain-v3?symbol=x"))
      .toEqual({ provider: "FYERS", bucket: "data" }); // one FYERS Data API category
    // Auth/profile endpoints are not market-data quota domains.
    expect(quotaDomainForUrl("https://api-t1.fyers.in/api/v3/token")).toBeNull();
    expect(quotaDomainForUrl("https://api.upstox.com/v2/market/status/NSE")).toBeNull();
  });
});

describe("app_meta rate-gate store", () => {
  test("round-trips state per provider and fails closed on corrupt state", () => {
    const { dir, handle, settings } = fresh();
    try {
      const store = createAppMetaRateGateStore(settings, "FYERS");
      const state = recordRateGateRequest(emptyRateGateState("2026-12-14"), { context: "SCHEDULED", bucket: "data", nowMs: NOW });
      expect(store.save(state)).toBe(true);
      expect(store.load().day.requests).toBe(1);
      expect(settings.getMeta(rateGateStateKey("FYERS"))).not.toBeNull();
      expect(settings.getMeta(rateGateStateKey("UPSTOX"))).toBeNull(); // per-provider isolation
      settings.setMeta(rateGateStateKey("FYERS"), "{not-json");
      expect(() => store.load()).toThrow("RATE_GATE_STATE_CORRUPT");
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });

  test("a busy write permit makes the save defer (returns false, nothing written)", () => {
    const { dir, handle, settings } = fresh();
    try {
      const guard = { assertWritable: () => "SKIP" as const, acquireWriteScope: () => ({ priority: "B" as const, id: "x" }), releaseWriteScope: () => {} };
      const busySettings = new AppSettings(handle.db, guard as never);
      const store = createAppMetaRateGateStore(busySettings, "FYERS");
      expect(store.save(emptyRateGateState("2026-12-14"))).toBe(false);
      expect(settings.getMeta(rateGateStateKey("FYERS"))).toBeNull();
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });
});

describe("quota-aware gated fetch", () => {
  test("routes per domain: FYERS cap defers, Upstox history has its own bucket, interactive proceeds", async () => {
    const { dir, handle, settings } = fresh();
    const calls: string[] = [];
    const baseFetch: FetchLike = async (url) => { calls.push(String(url)); return new Response("{}", { status: 200 }); };
    const gated = createQuotaAwareGatedFetch({ baseFetch, settings, now: () => NOW, istDate: () => "2026-12-14", sleep: async () => {} });
    try {
      // Exhaust the FYERS scheduled ceiling in persisted state.
      let state = emptyRateGateState("2026-12-14");
      for (let i = 0; i < FYERS_RATE_GATE_LIMITS.maxDayRequests!; i++) {
        state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW - 60_000 });
      }
      expect(createAppMetaRateGateStore(settings, "FYERS").save(state)).toBe(true);

      const fyersUrl = "https://api-t1.fyers.in/data/history?symbol=x";
      await expect(runWithRequestContext("SCHEDULED", () => gated(fyersUrl))).rejects.toMatchObject({ code: "RATE_GATE_DEFERRED" });
      expect(calls.length).toBe(0);

      // A different provider/bucket is unaffected.
      await runWithRequestContext("SCHEDULED", () => gated("https://api.upstox.com/v3/historical-candle/x/minutes/1/2026-01-05/2026-01-01"));
      expect(calls.length).toBe(1);

      // Interactive keeps its reserved share: the history ceiling does not govern it.
      await runWithRequestContext("INTERACTIVE", () => gated(fyersUrl));
      expect(calls.length).toBe(2);

      // Ungated endpoints pass through.
      await gated("https://api-t1.fyers.in/api/v3/token");
      expect(calls.length).toBe(3);
    } finally { closeDatabaseHandle(handle); removeTempDir(dir); }
  });
});

import { describe, expect, test } from "bun:test";
import {
  FYERS_RATE_GATE_LIMITS,
  RateGateDeferredError,
  createRateGatedFetch,
  currentRequestContext,
  emptyRateGateState,
  recordRateGateRequest,
  runWithRequestContext,
  type RateGateState,
  type RateGateStore
} from "../../packages/market-core/src/index";

const NOW = Date.parse("2026-12-14T10:00:00+05:30");
const IST_DATE = "2026-12-14";

function memoryStore(initial: RateGateState) {
  let state = initial;
  let busy = false;
  let saves = 0;
  const store: RateGateStore & { busy: boolean; readonly state: RateGateState; readonly saves: number } = {
    load: () => state,
    save: (next) => {
      if (busy) return false;
      state = next;
      saves++;
      return true;
    },
    get busy() { return busy; },
    set busy(v: boolean) { busy = v; },
    get state() { return state; },
    get saves() { return saves; }
  };
  return store;
}

function atCapState(): RateGateState {
  let state = emptyRateGateState(IST_DATE);
  for (let i = 0; i < FYERS_RATE_GATE_LIMITS.maxDayRequests!; i++) {
    state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW - 60_000 });
  }
  return state;
}

function gated(store: RateGateStore, calls: string[], sleep?: (ms: number) => Promise<void>) {
  return createRateGatedFetch({
    baseFetch: async (url) => {
      calls.push(String(url));
      return new Response("{}", { status: 200 });
    },
    provider: "FYERS",
    bucket: "data",
    store,
    now: () => NOW,
    istDate: () => IST_DATE,
    ...(sleep ? { sleep } : {})
  });
}

describe("request context", () => {
  test("propagates through async work and defaults to no context outside a scope", async () => {
    expect(currentRequestContext()).toBeUndefined();
    const seen = await runWithRequestContext("BACKFILL", async () => {
      await Bun.sleep(1);
      return currentRequestContext();
    });
    expect(seen).toBe("BACKFILL");
    expect(currentRequestContext()).toBeUndefined();
  });
});

describe("gated fetch", () => {
  test("records every physical request in the shared windows", async () => {
    const store = memoryStore(emptyRateGateState(IST_DATE));
    const calls: string[] = [];
    const fetch = gated(store, calls);
    await runWithRequestContext("SCHEDULED", () => fetch("http://x"));
    expect(calls.length).toBe(1);
    expect(store.state.day.requests).toBe(1);
    expect(store.state.buckets.data!.timestamps).toEqual([NOW]);
  });

  test("waits out the minimum spacing before dispatching", async () => {
    let state = emptyRateGateState(IST_DATE);
    state = recordRateGateRequest(state, { context: "SCHEDULED", bucket: "data", nowMs: NOW - 300 });
    const store = memoryStore(state);
    const slept: number[] = [];
    const calls: string[] = [];
    const fetch = gated(store, calls, async (ms) => { slept.push(ms); });
    await runWithRequestContext("SCHEDULED", () => fetch("http://x"));
    expect(slept).toEqual([1000]); // 1300 - 300
    expect(calls.length).toBe(1);
  });

  test("scheduled request at the daily cap is deferred with a typed sentinel before HTTP", async () => {
    const store = memoryStore(atCapState());
    const calls: string[] = [];
    const fetch = gated(store, calls);
    let caught: unknown = null;
    await runWithRequestContext("SCHEDULED", async () => {
      try { await fetch("http://x"); } catch (error) { caught = error; }
    });
    expect(caught).toBeInstanceOf(RateGateDeferredError);
    expect((caught as RateGateDeferredError).code).toBe("RATE_GATE_DEFERRED");
    expect(calls.length).toBe(0);
  });

  test("unclassified callers default to the capped lane (never bypass the ceiling)", async () => {
    const store = memoryStore(atCapState());
    const calls: string[] = [];
    const fetch = gated(store, calls);
    await expect(fetch("http://x")).rejects.toMatchObject({ code: "RATE_GATE_DEFERRED" });
    expect(calls.length).toBe(0);
  });

  test("interactive request is never refused; busy-permit counts flush on a later call", async () => {
    const store = memoryStore(atCapState());
    store.busy = true;
    const calls: string[] = [];
    const fetch = gated(store, calls);
    await runWithRequestContext("INTERACTIVE", () => fetch("http://x")); // proceeds despite cap + busy store
    expect(calls.length).toBe(1);
    const beforeFlush = store.state.day.requests;
    store.busy = false;
    await runWithRequestContext("INTERACTIVE", () => fetch("http://y"));
    expect(calls.length).toBe(2);
    // Pending count from the first call was flushed together with the second.
    expect(store.state.day.requests).toBe(beforeFlush + 2);
  });

  test("scheduled request abandons before HTTP when the state cannot be persisted", async () => {
    const store = memoryStore(emptyRateGateState(IST_DATE));
    store.busy = true;
    const calls: string[] = [];
    const fetch = gated(store, calls);
    await expect(runWithRequestContext("SCHEDULED", () => fetch("http://x")))
      .rejects.toMatchObject({ code: "RATE_GATE_DEFERRED" });
    expect(calls.length).toBe(0);
  });
});

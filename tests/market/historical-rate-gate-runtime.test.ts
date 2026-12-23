import { describe, expect, test } from "bun:test";
import {
  FYERS_RATE_GATE_LIMITS,
  UPSTOX_RATE_GATE_LIMITS,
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
const MIN = 60_000;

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

describe("interactive priority with bounded aging (R6g)", () => {
  function mutableGate(agingMs?: number) {
    const clock = { now: NOW };
    const store = memoryStore(emptyRateGateState(IST_DATE));
    const order: string[] = [];
    const fetch = createRateGatedFetch({
      baseFetch: async (url) => { order.push(String(url)); return new Response("{}", { status: 200 }); },
      provider: "FYERS", bucket: "data", store,
      now: () => clock.now, istDate: () => IST_DATE, sleep: async () => {},
      ...(agingMs !== undefined ? { agingMs } : {})
    });
    return { fetch, order, clock };
  }

  test("an interactive waiter is served before an earlier background waiter", async () => {
    const g = mutableGate();
    const first = g.fetch("http://first");
    const background = runWithRequestContext("SCHEDULED", () => g.fetch("http://bg"));
    const interactive = runWithRequestContext("INTERACTIVE", () => g.fetch("http://ui"));
    await Promise.all([first, background, interactive]);
    expect(g.order).toEqual(["http://first", "http://ui", "http://bg"]);
  });

  test("a background waiter is promoted after the aging bound", async () => {
    const g = mutableGate(100);
    const first = g.fetch("http://first");
    const background = runWithRequestContext("SCHEDULED", () => g.fetch("http://bg"));
    g.clock.now = NOW + 100; // aged before the first request releases
    const interactive = runWithRequestContext("INTERACTIVE", () => g.fetch("http://ui"));
    await Promise.all([first, background, interactive]);
    expect(g.order).toEqual(["http://first", "http://bg", "http://ui"]);
  });

  test("FIFO within the same class", async () => {
    const g = mutableGate();
    const first = g.fetch("http://first");
    const a = runWithRequestContext("SCHEDULED", () => g.fetch("http://a"));
    const b = runWithRequestContext("SCHEDULED", () => g.fetch("http://b"));
    await Promise.all([first, a, b]);
    expect(g.order).toEqual(["http://first", "http://a", "http://b"]);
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

  test("concurrent callers cannot dispatch within the spacing window", async () => {
    const store = memoryStore(emptyRateGateState(IST_DATE));
    const slept: number[] = [];
    const calls: string[] = [];
    const fetch = gated(store, calls, async (ms) => { slept.push(ms); });
    await Promise.all([fetch("http://a"), fetch("http://b")]);
    // The second caller sees the first request's timestamp thanks to the
    // per-bucket lock and waits the full spacing; without serialization both
    // would assess before either records and sleep nothing.
    expect(slept).toEqual([FYERS_RATE_GATE_LIMITS.minSpacingMs]);
    expect(calls.length).toBe(2);
    expect(store.state.buckets.data!.timestamps.length).toBe(2);
  });

  test("interactive spacing holds while persistence keeps failing", async () => {
    const store = memoryStore(emptyRateGateState(IST_DATE));
    let saves = 0;
    store.save = () => { saves++; return false; }; // permit stays busy
    const slept: number[] = [];
    const calls: string[] = [];
    const fetch = gated(store, calls, async (ms) => { slept.push(ms); });
    await runWithRequestContext("INTERACTIVE", () => fetch("http://a"));
    await runWithRequestContext("INTERACTIVE", () => fetch("http://b"));
    await runWithRequestContext("INTERACTIVE", () => fetch("http://c"));
    expect(calls.length).toBe(3); // never refused
    // In-memory shadow keeps the spacing real even though nothing persisted.
    expect(slept).toEqual([FYERS_RATE_GATE_LIMITS.minSpacingMs, FYERS_RATE_GATE_LIMITS.minSpacingMs]);
    expect(saves).toBe(5); // 3 dispatch saves + 2 flush attempts (all refused)
  });

  test("a queued request aborts instead of dispatching or consuming budget", async () => {
    const controller = new AbortController();
    const store = memoryStore(emptyRateGateState(IST_DATE));
    const calls: string[] = [];
    const fetch = gated(store, calls);
    const first = fetch("http://first"); // occupies the bucket
    const queued = runWithRequestContext("SCHEDULED", () =>
      fetch("http://queued", { signal: controller.signal }));
    controller.abort();
    await expect(queued).rejects.toThrow(/abort/i);
    await first;
    expect(calls).toEqual(["http://first"]); // queued never dispatched
    expect(store.state.buckets.data!.timestamps.length).toBe(1); // never recorded
  });

  test("a previous IST day's shadow counters do not survive the rollover", async () => {
    const clock = { now: NOW, ist: IST_DATE };
    const store = memoryStore(emptyRateGateState(IST_DATE));
    const originalSave = store.save.bind(store);
    let failSaves = true;
    store.save = (state) => (failSaves ? false : originalSave(state));
    const fetch = createRateGatedFetch({
      baseFetch: async () => new Response("{}", { status: 200 }),
      provider: "FYERS", bucket: "data", store,
      now: () => clock.now, istDate: () => clock.ist, sleep: async () => {}
    });
    for (let i = 0; i < 3; i++) {
      clock.now = NOW + i * 2000; // distinct stamps (merge dedupes identical ms)
      await runWithRequestContext("INTERACTIVE", () => fetch("http://x"));
    }
    // Next IST day: persistence works again and the shadow flushes.
    clock.ist = "2026-12-15";
    clock.now = NOW + 24 * 60 * MIN;
    failSaves = false;
    await runWithRequestContext("INTERACTIVE", () => fetch("http://y"));
    expect(store.state.day.istDate).toBe("2026-12-15");
    expect(store.state.day.requests).toBe(1); // yesterday's 3 were discarded, not max-merged
    // Rolling-window timestamps are absolute, but the explicit FYERS 40/min
    // window prunes yesterday's stamps on load: only today's request remains.
    expect(store.state.buckets.data!.timestamps).toEqual([NOW + 24 * 60 * MIN]);
  });

  test("saved state is pruned by the window and bounded by the ceiling", async () => {
    const old = NOW - 31 * MIN;
    let state = emptyRateGateState(IST_DATE);
    state.buckets.historical = { timestamps: [old], lastRequestAtMs: old };
    const many = Array.from({ length: 260 }, (_, i) => NOW - 1000 + i);
    state.buckets.other = { timestamps: many, lastRequestAtMs: NOW };
    const store = memoryStore(state);
    const calls: string[] = [];
    const fetch = createRateGatedFetch({
      baseFetch: async (url) => { calls.push(String(url)); return new Response("{}", { status: 200 }); },
      provider: "UPSTOX", bucket: "historical", store, now: () => NOW, istDate: () => IST_DATE, sleep: async () => {}
    });
    await fetch("http://x");
    expect(store.state.buckets.historical!.timestamps).not.toContain(old); // expired pruned
    expect(store.state.buckets.historical!.timestamps.length).toBe(1);
    expect(store.state.buckets.other!.timestamps.length).toBeLessThanOrEqual(UPSTOX_RATE_GATE_LIMITS.maxRequestsPerWindow! + 1); // ceiling+1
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

  test("interactive request keeps its reserved share; busy-permit counts flush on a later call", async () => {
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

  test("a stalled HTTP call releases the bucket lock before its round-trip", async () => {
    const store = memoryStore(emptyRateGateState(IST_DATE));
    const clock = { now: NOW };
    const calls: string[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const fetch = createRateGatedFetch({
      baseFetch: async (url) => {
        calls.push(String(url));
        if (String(url) === "http://slow") await slowGate;
        return new Response("{}", { status: 200 });
      },
      provider: "FYERS", bucket: "data", store,
      now: () => clock.now, istDate: () => IST_DATE, sleep: async () => {}
    });
    const slow = fetch("http://slow");
    await Promise.resolve(); // let the slow call pass admission and dispatch
    clock.now = NOW + FYERS_RATE_GATE_LIMITS.minSpacingMs; // spacing already served by the slow call
    const fast = fetch("http://fast");
    try {
      await Promise.resolve(); // the second call is assessed and dispatched
      // Pre-fix the bucket stayed locked for the whole slow round-trip, so the
      // second call could not even be assessed until the first settled.
      expect(calls).toContain("http://fast");
    } finally {
      releaseSlow();
      await Promise.all([slow, fast]);
    }
  });
});

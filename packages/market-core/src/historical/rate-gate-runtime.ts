import { istDateString, type ProviderId } from "@markethub/contracts";
import type { FetchLike } from "../provider";
import {
  assessRateGate,
  pruneRateGateWindows,
  rateGateLimitsFor,
  recordRateGateRequest,
  rollRateGateDay,
  type RateGateLimits,
  type RateGateState,
  type RequestContext
} from "./rate-gate";
import { currentRequestContext } from "./request-context";

/**
 * Runtime half of the shared rate gate (plan §5.2, owner Q3): durable state
 * seam, request-context dispatch and the wrapped `FetchLike` every REST
 * adapter receives. The pure accounting lives in `rate-gate.ts`.
 */

/**
 * Typed deferral sentinel. It must be rethrown (never retried or converted to
 * a provider error): `fetchWithRetry` and the historical services recognize
 * the `RATE_GATE_DEFERRED` code explicitly.
 */
export class RateGateDeferredError extends Error {
  readonly code = "RATE_GATE_DEFERRED";
  constructor(readonly reason: string) {
    super(`RATE_GATE_DEFERRED: ${reason}`);
    this.name = "RateGateDeferredError";
  }
}

export function isRateGateDeferred(error: unknown): error is RateGateDeferredError {
  return (error as { code?: string } | null)?.code === "RATE_GATE_DEFERRED";
}

export interface RateGateStore {
  /** Durable state (e.g. app_meta JSON), already rolled to the current day by the gate. */
  load(): RateGateState;
  /**
   * Persist at background priority. Returns false when the write permit is busy
   * and nothing was written; the gate then defers or keeps counting in memory.
   */
  save(state: RateGateState): boolean;
}

export interface RateGatedFetchOptions {
  baseFetch: FetchLike;
  provider: ProviderId;
  /** Documented quota family (e.g. "data" for FYERS, "historical" for Upstox). */
  bucket: string;
  /** Fixed limits or a provider-availability-dependent selector (emergency failover). */
  limits?: RateGateLimits | (() => RateGateLimits);
  store: RateGateStore;
  now?: () => number;
  istDate?: () => string;
  sleep?: (ms: number) => Promise<void>;
  /** Bounded aging before a background waiter is promoted (default 60 s). */
  agingMs?: number;
}

export type RateGatedFetch = FetchLike & {
  /** Flush interactive counts held back by a busy permit (call on runner ticks). */
  flushPending(): void;
};

/**
 * Wrap a physical fetch with gate accounting. Every call counts once
 * (adapter chunks and retries each call it). Callers with no context are
 * treated as SCHEDULED: a forgotten context must never bypass the ceilings.
 */
export function createRateGatedFetch(options: RateGatedFetchOptions): RateGatedFetch {
  const resolveLimits = (): RateGateLimits =>
    typeof options.limits === "function" ? options.limits() : options.limits ?? rateGateLimitsFor(options.provider);
  const now = options.now ?? (() => Date.now());
  const istDate = options.istDate ?? (() => istDateString(now()));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Interactive counts that could not be persisted while the permit was busy.
  let pendingInteractive = 0;
  // Per-bucket admission queue: interactive requests are served first, but a
  // background waiter is promoted after bounded aging so it cannot starve
  // (R6g, mandatory Phase 4 gate).
  interface Waiter { context: RequestContext; enqueuedAtMs: number; resolve: () => void; reject: (error: Error) => void; signal?: AbortSignal }
  const queues = new Map<string, Waiter[]>();
  const active = new Set<string>();
  const agingMs = options.agingMs ?? 60_000;
  const abortErr = (): Error => Object.assign(new Error("Rate gate wait aborted"), { name: "AbortError" });
  const acquire = (key: string, context: RequestContext, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(abortErr());
    const queue = queues.get(key) ?? [];
    queues.set(key, queue);
    if (!active.has(key) && queue.length === 0) {
      active.add(key);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { context, enqueuedAtMs: now(), resolve, reject, ...(signal ? { signal } : {}) };
      const onAbort = (): void => {
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        reject(abortErr());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiter.resolve = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
      queue.push(waiter);
    });
  };
  const release = (key: string): void => {
    active.delete(key);
    const queue = queues.get(key);
    if (!queue || queue.length === 0) return;
    const at = now();
    // Aged background waiter first; otherwise the earliest interactive one.
    let index = queue.findIndex((w) => w.context !== "INTERACTIVE" && at - w.enqueuedAtMs >= agingMs);
    if (index < 0) index = queue.findIndex((w) => w.context === "INTERACTIVE");
    if (index < 0) index = 0; // FIFO among same class
    const [next] = queue.splice(index, 1);
    active.add(key);
    next!.resolve();
  };
  const sleepWithAbort = async (ms: number, signal?: AbortSignal): Promise<void> => {
    if (!signal) return sleep(ms);
    if (signal.aborted) throw abortErr();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(abortErr());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([sleep(ms), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
  const maxEntries = (): number => (resolveLimits().maxRequestsPerWindow ?? 500) + 1;

  const loadState = (): RateGateState => {
    const limits = resolveLimits();
    const loaded = rollRateGateDay(options.store.load(), istDate());
    const pruned = limits.windowMs !== undefined ? pruneRateGateWindows(loaded, now(), limits.windowMs) : loaded;
    return boundState(pruned);
  };
  // Bound stored history: at most ceiling+1 timestamps per bucket.
  const boundState = (state: RateGateState): RateGateState => {
    const cap = maxEntries();
    const buckets: RateGateState["buckets"] = {};
    for (const [bucket, b] of Object.entries(state.buckets)) {
      buckets[bucket] = { ...b, timestamps: b.timestamps.slice(-cap) };
    }
    return { ...state, buckets };
  };
  // In-memory shadow of counts that could not be persisted (busy permit):
  // interactive pacing must still see them, or a burst bypasses spacing.
  let shadow: RateGateState | null = null;
  const currentState = (): RateGateState => {
    const persisted = loadState();
    if (!shadow) return persisted;
    const buckets: RateGateState["buckets"] = { ...persisted.buckets };
    for (const [bucket, b] of Object.entries(shadow.buckets)) {
      const prior = buckets[bucket];
      buckets[bucket] = {
        timestamps: [...new Set([...(prior?.timestamps ?? []), ...b.timestamps])].sort((x, y) => x - y).slice(-maxEntries()),
        lastRequestAtMs: Math.max(prior?.lastRequestAtMs ?? 0, b.lastRequestAtMs ?? 0) || null
      };
    }
    // Day counters are only merged within the SAME IST day: a previous day's
    // shadow must never restore an exhausted budget after rollover (rolling
    // window timestamps are absolute and still merge).
    const shadowIsOlder = shadow.day.istDate < persisted.day.istDate;
    return {
      version: 2,
      day: {
        istDate: shadow.day.istDate > persisted.day.istDate ? shadow.day.istDate : persisted.day.istDate,
        requests: shadowIsOlder ? persisted.day.requests : Math.max(persisted.day.requests, shadow.day.requests),
        backfillAttempts: shadowIsOlder ? persisted.day.backfillAttempts : Math.max(persisted.day.backfillAttempts, shadow.day.backfillAttempts),
        historyRequests: shadowIsOlder ? persisted.day.historyRequests : Math.max(persisted.day.historyRequests, shadow.day.historyRequests),
        interactiveRequests: shadowIsOlder ? persisted.day.interactiveRequests : Math.max(persisted.day.interactiveRequests, shadow.day.interactiveRequests)
      },
      buckets
    };
  };

  const flushPending = (): void => {
    // The shadow already contains the unpersisted interactive requests; merge
    // it into FRESH persisted state before saving (other buckets of the same
    // provider may have been written by another fetcher instance).
    if (pendingInteractive === 0 || !shadow) return;
    if (options.store.save(boundState(currentState()))) {
      pendingInteractive = 0;
      shadow = null;
    }
  };

  const gated: FetchLike = async (url, init, timeoutMs) => {
    const context: RequestContext = currentRequestContext() ?? "SCHEDULED";
    const key = options.bucket;
    const signal = init?.signal ?? undefined;
    await acquire(key, context, signal);
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      release(key);
    };
    try {
      flushPending();
      const decision = assessRateGate(currentState(), {
        context, bucket: key, nowMs: now(), istDate: istDate(), limits: resolveLimits()
      });
      if (!decision.admit) throw new RateGateDeferredError(decision.reason);
      if (decision.waitMs > 0) await sleepWithAbort(decision.waitMs, signal);
      // Admission is exclusive for this bucket, so no other caller of this
      // instance recorded during the wait; admission stands without re-assessment.
      const next = recordRateGateRequest(currentState(), { context, bucket: key, nowMs: now() });
      if (!options.store.save(boundState(next))) {
        if (context === "INTERACTIVE") {
          // Keep pacing real: the shadow state carries this request even
          // though it could not be persisted yet.
          shadow = next;
          pendingInteractive++;
        } else {
          throw new RateGateDeferredError("STATE_WRITE_BUSY");
        }
      } else {
        shadow = null;
      }
      // Release the admission lock BEFORE the HTTP round-trip: accounting is
      // already recorded and spacing is enforced by lastRequestAtMs, so one
      // stalled call must not freeze the bucket for every other caller.
      releaseOnce();
      return await options.baseFetch(url, init, timeoutMs);
    } finally {
      releaseOnce(); // no-op when the pre-fetch release already happened
    }
  };
  return Object.assign(gated, { flushPending });
}

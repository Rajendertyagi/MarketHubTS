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
  limits?: RateGateLimits;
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
  const limits = options.limits ?? rateGateLimitsFor(options.provider);
  const now = options.now ?? (() => Date.now());
  const istDate = options.istDate ?? (() => istDateString(now()));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Interactive counts that could not be persisted while the permit was busy.
  let pendingInteractive = 0;
  // Per-bucket admission queue: interactive requests are served first, but a
  // background waiter is promoted after bounded aging so it cannot starve
  // (R6g, mandatory Phase 4 gate).
  interface Waiter { context: RequestContext; enqueuedAtMs: number; resolve: () => void }
  const queues = new Map<string, Waiter[]>();
  const active = new Set<string>();
  const agingMs = options.agingMs ?? 60_000;
  const acquire = (key: string, context: RequestContext): Promise<void> => {
    const queue = queues.get(key) ?? [];
    queues.set(key, queue);
    if (!active.has(key) && queue.length === 0) {
      active.add(key);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push({ context, enqueuedAtMs: now(), resolve });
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
  const maxEntries = (limits.maxRequestsPerWindow ?? 500) + 1;

  const loadState = (): RateGateState => {
    const loaded = rollRateGateDay(options.store.load(), istDate());
    const pruned = limits.windowMs !== undefined ? pruneRateGateWindows(loaded, now(), limits.windowMs) : loaded;
    return boundState(pruned);
  };
  // Bound stored history: at most ceiling+1 timestamps per bucket.
  const boundState = (state: RateGateState): RateGateState => {
    const buckets: RateGateState["buckets"] = {};
    for (const [bucket, b] of Object.entries(state.buckets)) {
      buckets[bucket] = { ...b, timestamps: b.timestamps.slice(-maxEntries) };
    }
    return { ...state, buckets };
  };

  const flushPending = (): void => {
    if (pendingInteractive === 0) return;
    let next = loadState();
    for (let i = 0; i < pendingInteractive; i++) {
      next = recordRateGateRequest(next, { context: "INTERACTIVE", bucket: options.bucket, nowMs: now() });
    }
    if (options.store.save(next)) pendingInteractive = 0;
  };

  const gated: FetchLike = async (url, init, timeoutMs) => {
    const context: RequestContext = currentRequestContext() ?? "SCHEDULED";
    const key = options.bucket;
    await acquire(key, context);
    try {
      flushPending();
      const decision = assessRateGate(loadState(), {
        context, bucket: key, nowMs: now(), istDate: istDate(), limits
      });
      if (!decision.admit) throw new RateGateDeferredError(decision.reason);
      if (decision.waitMs > 0) await sleep(decision.waitMs);
      // Admission is exclusive for this bucket, so no other caller of this
      // instance recorded during the wait; admission stands without re-assessment.
      const next = recordRateGateRequest(loadState(), { context, bucket: key, nowMs: now() });
      if (!options.store.save(boundState(next))) {
        if (context === "INTERACTIVE") pendingInteractive++;
        else throw new RateGateDeferredError("STATE_WRITE_BUSY");
      }
      return await options.baseFetch(url, init, timeoutMs);
    } finally {
      release(key);
    }
  };
  return Object.assign(gated, { flushPending });
}

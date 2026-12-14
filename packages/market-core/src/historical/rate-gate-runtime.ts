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

  const flushPending = (): void => {
    if (pendingInteractive === 0) return;
    let next = rollRateGateDay(options.store.load(), istDate());
    for (let i = 0; i < pendingInteractive; i++) {
      next = recordRateGateRequest(next, { context: "INTERACTIVE", bucket: options.bucket, nowMs: now() });
    }
    if (options.store.save(next)) pendingInteractive = 0;
  };

  const gated: FetchLike = async (url, init, timeoutMs) => {
    flushPending();
    const context: RequestContext = currentRequestContext() ?? "SCHEDULED";
    const currentIstDate = istDate();
    const loaded = rollRateGateDay(options.store.load(), currentIstDate);
    // Timestamp-only pruning keeps persisted windows bounded.
    const state = limits.windowMs !== undefined ? pruneRateGateWindows(loaded, now(), limits.windowMs) : loaded;
    const decision = assessRateGate(state, {
      context, bucket: options.bucket, nowMs: now(), istDate: currentIstDate, limits
    });
    if (!decision.admit) throw new RateGateDeferredError(decision.reason);
    if (decision.waitMs > 0) await sleep(decision.waitMs);
    const next = recordRateGateRequest(rollRateGateDay(options.store.load(), currentIstDate), {
      context, bucket: options.bucket, nowMs: now()
    });
    if (!options.store.save(next)) {
      if (context === "INTERACTIVE") pendingInteractive++;
      else throw new RateGateDeferredError("STATE_WRITE_BUSY");
    }
    return options.baseFetch(url, init, timeoutMs);
  };
  return Object.assign(gated, { flushPending });
}

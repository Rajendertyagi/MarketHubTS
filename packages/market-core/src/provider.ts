import { sanitizeSensitiveText } from "@markethub/contracts";
import type {
  ProviderAdapter,
  ProviderId,
  ProviderStatus,
  ProviderStatusMap
} from "@markethub/contracts";

/** Remove anything that looks like a credential from an error message. */
export function sanitizeError(error: unknown): string {
  return sanitizeSensitiveText(error, 300);
}

export interface ProviderRegistryOptions {
  now?: () => Date;
}

/**
 * Holds independent provider adapters. Every operation is isolated per provider so a
 * failure in one never changes another provider's state or throws to the caller.
 */
export class ProviderRegistry {
  private readonly adapters = new Map<ProviderId, ProviderAdapter>();
  private readonly now: () => Date;

  constructor(options: ProviderRegistryOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: ProviderId): ProviderAdapter | undefined {
    return this.adapters.get(id);
  }

  getStatuses(): ProviderStatusMap {
    const upstox = this.adapters.get("UPSTOX")?.getStatus();
    const fyers = this.adapters.get("FYERS")?.getStatus();
    return {
      UPSTOX: upstox ?? {
        id: "UPSTOX",
        enabled: false,
        authState: "DISABLED",
        streamingState: "NOT_STARTED",
        validatedAt: null,
        expiresAt: null,
        expiryKnown: false,
        capabilities: [],
        limits: [],
        restrictions: [],
        error: null,
        lastErrorAt: null
      },
      FYERS: fyers ?? {
        id: "FYERS",
        enabled: false,
        authState: "DISABLED",
        streamingState: "NOT_STARTED",
        validatedAt: null,
        expiresAt: null,
        expiryKnown: false,
        capabilities: [],
        limits: [],
        restrictions: [],
        error: null,
        lastErrorAt: null
      }
    };
  }

  async validate(id: ProviderId): Promise<ProviderStatus> {
    const adapter = this.adapters.get(id);
    if (!adapter) return this.getStatuses()[id];
    try {
      return await adapter.validate();
    } catch (error) {
      const current = adapter.getStatus();
      const failed: ProviderStatus = {
        ...current,
        authState: "ERROR",
        error: sanitizeError(error),
        lastErrorAt: this.now().toISOString()
      };
      return failed;
    }
  }

  async validateAll(): Promise<ProviderStatusMap> {
    const [UPSTOX, FYERS] = await Promise.all([this.validate("UPSTOX"), this.validate("FYERS")]);
    return { UPSTOX, FYERS };
  }

  async remove(id: ProviderId): Promise<void> {
    const adapter = this.adapters.get(id);
    if (!adapter) return;
    await adapter.remove();
  }

  /**
   * R5: after a global credential reset, clear every adapter's local auth
   * state (pending auth states, expiry metadata, in-memory status) so no
   * provider reports stale authenticated state. Best-effort per adapter:
   * one adapter's failure never blocks the other's cleanup.
   */
  async resetAllLocalState(): Promise<void> {
    const failures: string[] = [];
    for (const adapter of this.adapters.values()) {
      try {
        await adapter.resetLocalState?.();
      } catch (error) {
        failures.push(`${adapter.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`Provider local-state cleanup failed (${failures.join("; ")})`);
    }
  }

  /**
   * P3-1: run `fn` with every adapter's lifecycle gate held (adapters that
   * implement `withLocalReset`), so a global credential reset's cleanup +
   * wipe is atomic w.r.t. login admission. Adapters without the seam are
   * skipped (`fn` still runs). Reopen is guaranteed by each adapter's
   * try/finally even when `fn` throws.
   */
  async withLocalReset<T>(fn: () => Promise<T>): Promise<T> {
    const holders = [...this.adapters.values()].filter(
      (adapter) => typeof adapter.withLocalReset === "function"
    );
    const run = async (index: number): Promise<T> => {
      if (index >= holders.length) return fn();
      return holders[index]!.withLocalReset!(() => run(index + 1));
    };
    return run(0);
  }
}

export type FetchLike = (url: string, init?: RequestInit, timeoutMs?: number) => Promise<Response>;

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Cooperative cancellation: stops in-flight retries and retry waits. */
  signal?: AbortSignal;
}

/** Parse Retry-After as delta-seconds or HTTP-date. Returns delay in ms, or null when unusable. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  const delay = timestamp - nowMs;
  return delay >= 0 ? delay : null;
}

/** Retry only transient failures (network errors, 429, 5xx). Bounded, jittered, no tight loops.
 * When `options.signal` is provided, an abort stops the attempt/retry sequence immediately. */
export async function fetchWithRetry(
  fetcher: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  options: RetryOptions = {}
): Promise<Response> {
  const attempts = Math.max(1, Math.min(options.attempts ?? 3, 5));
  const base = Math.max(50, options.baseDelayMs ?? 250);
  const max = Math.max(base, options.maxDelayMs ?? 2000);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const signal = options.signal;
  const abortError = (): Error => Object.assign(new Error("Request aborted"), { name: "AbortError" });
  const throwIfAborted = (): void => { if (signal?.aborted) throw abortError(); };
  const abortableSleep = async (ms: number): Promise<void> => {
    if (!signal) return sleep(ms);
    throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => { clearTimeout(timer); reject(abortError()); };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    throwIfAborted();
    try {
      const response = await fetcher(url, init, timeoutMs);
      if (response.status === 429 || response.status === 503) {
        // Both 429 and 503 require a usable positive Retry-After. Missing,
        // malformed, expired, zero or over-max delays stop the sequence — no
        // backoff fallback for either status, no sleep(0) burst, no clamping
        // of a trustworthy delay. Other 5xx keep bounded backoff below.
        const retryAfterHeader = response.headers.get("retry-after");
        const msHeaderRaw = response.headers.get("x-retry-after-ms");
        const msHeader = msHeaderRaw !== null && /^\d+$/.test(msHeaderRaw.trim()) ? Number(msHeaderRaw.trim()) : null;
        // Official FYERS guidance: Retry-After (seconds) first, then X-Retry-After-Ms.
        const delay = retryAfterHeader !== null
          ? parseRetryAfter(retryAfterHeader, (options.now ?? Date.now)())
          : msHeader;
        if (delay === null || delay === 0 || delay > max || i === attempts - 1) return response;
        lastError = new Error(`transient_http_${response.status}`);
        await abortableSleep(delay);
        continue;
      }
      if (response.status >= 500) {
        lastError = new Error(`transient_http_${response.status}`);
        if (i === attempts - 1) return response;
      } else {
        return response;
      }
    } catch (error) {
      lastError = error;
      // A rate-gate deferral is not a transient provider failure: never retry it.
      if ((error as { code?: string } | null)?.code === "RATE_GATE_DEFERRED") throw error;
      throwIfAborted(); // an abort is never retried
      if (i === attempts - 1) throw error;
    }
    const backoff = Math.min(max, base * 2 ** i);
    const jitter = Math.floor(backoff * 0.25 * Math.random());
    await abortableSleep(backoff + jitter);
  }
  throw lastError instanceof Error ? lastError : new Error("Provider request failed");
}

/** Fetch with a timeout. Provider adapters use this for REST calls.
 * A caller-supplied `init.signal` is composed with the timeout signal, never
 * overwritten, so cancellation propagates to the physical request. */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const caller = init.signal;
  let signal: AbortSignal = controller.signal;
  let onCallerAbort: (() => void) | null = null;
  if (caller) {
    if (typeof AbortSignal.any === "function") {
      signal = AbortSignal.any([caller, controller.signal]);
    } else if (caller.aborted) {
      controller.abort();
    } else {
      onCallerAbort = () => controller.abort();
      caller.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  try {
    return await fetch(url, { ...init, signal });
  } finally {
    clearTimeout(timer);
    if (caller && onCallerAbort) caller.removeEventListener("abort", onCallerAbort);
  }
}

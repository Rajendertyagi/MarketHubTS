import { istDateString, type ProviderId } from "@markethub/contracts";
import type { AppSettings } from "@markethub/database";
import {
  createRateGatedFetch,
  parseRateGateState,
  rateGateLimitsFor,
  type FetchLike,
  type RateGateStore,
  type RateGatedFetch
} from "@markethub/market-core";

/**
 * Composition wiring for the shared rate gate (plan §5.2, audit B2).
 * One `app_meta` key per provider; the write goes through `AppSettings.setMeta`
 * at `B` priority so a busy catalog-refresh permit defers the request instead
 * of blocking it.
 */
export const RATE_GATE_STATE_KEY = "historical_scheduler_state";

export function rateGateStateKey(provider: ProviderId): string {
  return `${RATE_GATE_STATE_KEY}.${provider}`;
}

export function createAppMetaRateGateStore(settings: AppSettings, provider: ProviderId): RateGateStore {
  const key = rateGateStateKey(provider);
  return {
    load: () => parseRateGateState(settings.getMeta(key), istDateString(Date.now())),
    save: (state) => settings.setMeta(key, JSON.stringify(state), "B")
  };
}

export interface QuotaDomain {
  provider: ProviderId;
  /** Documented quota family (Upstox per API; FYERS one Data API category). */
  bucket: string;
}

/**
 * Map a provider REST URL to its documented quota domain. Returns null for
 * non-market-data endpoints (auth/profile), which are not gated here.
 * Upstox limits are per API and per user; all FYERS market-data endpoints
 * share the Data API category.
 */
export function quotaDomainForUrl(rawUrl: string): QuotaDomain | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = url.hostname;
  const path = url.pathname;
  if (host.endsWith("fyers.in")) {
    // Only market-data endpoints live under /data; token/profile/logout do not.
    return path.startsWith("/data") ? { provider: "FYERS", bucket: "data" } : null;
  }
  if (host.endsWith("upstox.com")) {
    if (path.startsWith("/v3/historical-candle") || path.startsWith("/v2/expired-instruments/historical-candle")) {
      return { provider: "UPSTOX", bucket: "historical" };
    }
    if (path.startsWith("/v2/option/")) return { provider: "UPSTOX", bucket: "option-chain" };
    if (path.startsWith("/v3/market-quote") || path.startsWith("/v2/market-quote")) {
      return { provider: "UPSTOX", bucket: "quotes" };
    }
    if (path.startsWith("/v2/futures/")) return { provider: "UPSTOX", bucket: "futures" };
    // Market status / validation and other non-data APIs are not gated here.
    return null;
  }
  return null;
}

export interface QuotaAwareGatedFetchOptions {
  baseFetch: FetchLike;
  settings: AppSettings;
  now?: () => number;
  istDate?: () => string;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Optional per-domain limit selector, re-evaluated per request. Used for the
   * explicit FYERS emergency failover set while Upstox is unavailable; absent
   * means the provider's normal limits.
   */
  limitsFor?: (domain: QuotaDomain) => import("@markethub/market-core").RateGateLimits | undefined;
}

/**
 * One `FetchLike` for every REST adapter: routes each physical request to its
 * provider/quota-family gate instance. Ungated URLs (auth etc.) pass through.
 */
export function createQuotaAwareGatedFetch(options: QuotaAwareGatedFetchOptions): FetchLike & { flushPending(): void } {
  const now = options.now ?? (() => Date.now());
  const istDate = options.istDate ?? (() => istDateString(now()));
  const stores = new Map<ProviderId, RateGateStore>();
  const fetchers = new Map<string, FetchLike>();

  const storeFor = (provider: ProviderId): RateGateStore => {
    let store = stores.get(provider);
    if (!store) {
      store = createAppMetaRateGateStore(options.settings, provider);
      stores.set(provider, store);
    }
    return store;
  };

  const dispatch: FetchLike = async (url, init, timeoutMs) => {
    const domain = quotaDomainForUrl(String(url));
    if (!domain) return options.baseFetch(url, init, timeoutMs);
    const key = `${domain.provider}:${domain.bucket}`;
    let gated = fetchers.get(key);
    if (!gated) {
      const limitsFor = options.limitsFor;
      gated = createRateGatedFetch({
        baseFetch: options.baseFetch,
        provider: domain.provider,
        bucket: domain.bucket,
        store: storeFor(domain.provider),
        now,
        istDate,
        ...(options.sleep ? { sleep: options.sleep } : {}),
        ...(limitsFor
          ? {
              limits: () => {
                const selected = limitsFor(domain);
                return selected ?? rateGateLimitsFor(domain.provider);
              }
            }
          : {})
      });
      fetchers.set(key, gated);
    }
    return gated(url, init, timeoutMs);
  };
  // Flush interactive counts held back by a busy permit across every domain
  // (the runner's tick is the natural caller).
  const flushPending = (): void => {
    for (const fetcher of fetchers.values()) (fetcher as RateGatedFetch).flushPending();
  };
  return Object.assign(dispatch, { flushPending });
}

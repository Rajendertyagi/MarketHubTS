import type { MarketInformationProvider } from "@markethub/market-core";
import { fetchWithRetry, fetchWithTimeout, parseRetryAfter, type FetchLike } from "@markethub/market-core";

const API_BASE = "https://api.upstox.com";

export interface UpstoxMarketInformationOptions {
  /** Bearer token (Analytics Token). */
  token: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Official Upstox market-information source: GET /v2/market/holidays,
 * /v2/market/timings/{date} and /v2/market/status/{exchange}. This adapter
 * performs the transport and error classification only; payload
 * normalization (fail closed on unknown shapes) lives in the shared
 * market-core calendar service so every consumer uses one parser.
 *
 * Request-time credentials are handled by the application wrapper
 * (`apps/api/src/upstox-market-info-provider.ts`), mirroring the historical
 * adapter/wrapper split.
 */
export class UpstoxMarketInformationAdapter implements MarketInformationProvider {
  readonly id = "UPSTOX" as const;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly options: UpstoxMarketInformationOptions) {
    this.fetchImpl = options.fetchImpl ?? fetchWithTimeout;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.now = options.now ?? (() => Date.now());
  }

  fetchHolidays(): Promise<unknown> {
    return this.getJson("/v2/market/holidays");
  }

  fetchTimings(input: { date: string }): Promise<unknown> {
    return this.getJson(`/v2/market/timings/${encodeURIComponent(input.date)}`);
  }

  fetchStatus(input: { exchange: string }): Promise<unknown> {
    return this.getJson(`/v2/market/status/${encodeURIComponent(input.exchange)}`);
  }

  private async getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const response = await fetchWithRetry(
      (url, init, timeoutMs) => this.fetchImpl(url, init, timeoutMs),
      `${API_BASE}${path}`,
      {
        headers: { Accept: "application/json", Authorization: `Bearer ${this.options.token}` },
        ...(signal ? { signal } : {})
      },
      this.timeoutMs,
      { now: this.now, ...(signal ? { signal } : {}) }
    );
    if (response.status === 429 || response.status === 503) {
      const delay = parseRetryAfter(response.headers.get("retry-after"), this.now());
      throw Object.assign(
        new Error(`TRANSIENT_THROTTLE_${response.status}${delay !== null ? `: retry after ${delay}ms` : ""}`),
        { code: "TRANSIENT" }
      );
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error("UPSTOX_AUTH_REQUIRED: HTTP 401 (token invalid or expired)");
      if (response.status === 403) throw new Error("ENTITLEMENT_REQUIRED");
      throw new Error(`UPSTOX_HTTP_${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new Error("MALFORMED_200");
    }
  }
}

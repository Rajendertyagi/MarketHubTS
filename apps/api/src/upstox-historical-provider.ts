import type {
  CandleRangeRequest,
  CredentialStore,
  ProviderId
} from "@markethub/contracts";
import { UPSTOX_TOKEN_CREDENTIAL, UpstoxHistoricalAdapter } from "@markethub/broker-upstox";
import type { FetchLike, HistoricalFetchOutcome, HistoricalProvider } from "@markethub/market-core";

/**
 * Options for the request-time-credential Upstox historical provider wrapper.
 *
 * `fetchImpl`, `timeoutMs` and `now` are deterministic seams forwarded to every
 * constructed `UpstoxHistoricalAdapter`. They exist for offline tests and for
 * future composition; they never carry or log a credential value.
 */
export interface UpstoxHistoricalProviderOptions {
  credentials: CredentialStore;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Application-layer `HistoricalProvider` wrapper that closes the fixed-token
 * gap in `UpstoxHistoricalAdapter` (plan §7.2.1 / WP5A §7.3).
 *
 * The broker adapter deliberately takes a fixed `token` string at construction.
 * A long-lived adapter would keep sending a token that has since been rotated
 * or expired. This wrapper instead reads the current Analytics Token from the
 * encrypted credential store on **every** `fetchCandles` call and delegates to
 * the real adapter with that current value. No second ingest/parse path is
 * introduced: interval mapping, retrieval-window validation, retry/throttle,
 * parsing, provenance and expired-history restrictions all stay inside
 * `UpstoxHistoricalAdapter`.
 *
 * The adapter is cached **per token value** so its scoped cooldown state
 * survives repeated calls with the same credential, while a rotated token
 * forces a fresh adapter on the next call. A missing/empty token fails closed
 * with an explicit auth-needed error before any adapter is constructed or any
 * network call is made — no candles are fabricated and the token value is
 * never placed in an error, log, URL or fixture.
 *
 * Wired into production composition via the M5 Phase 4B allowlist
 * (`createRestProviderRegistration` in `apps/api/src/index.ts` /
 * `m5-composition.ts`, tested scope).
 */
export class UpstoxHistoricalProvider implements HistoricalProvider {
  readonly id: ProviderId = "UPSTOX";

  private cachedToken: string | null = null;
  private cachedAdapter: UpstoxHistoricalAdapter | null = null;

  constructor(private readonly options: UpstoxHistoricalProviderOptions) {}

  async fetchCandles(request: CandleRangeRequest, options: { signal?: AbortSignal } = {}): Promise<HistoricalFetchOutcome> {
    // Request-time credential retrieval (§7.2.1): never freeze a token in a
    // constructor. The store is the single source of truth for the current value.
    const token = await this.options.credentials.get("UPSTOX", UPSTOX_TOKEN_CREDENTIAL);
    const trimmedToken = typeof token === "string" ? token.trim() : "";
    if (trimmedToken === "") {
      // Fail closed with an explicit, value-free auth-needed state. The service
      // classifies this as a report-only REQUEST_ERROR (never a permanent
      // no-data note), so a later re-authentication can be picked up honestly.
      throw new Error("UPSTOX_AUTH_REQUIRED: no current Analytics Token available");
    }

    // Plan §7.3: expired history is restricted to the documented V2 interval
    // set. Reject before any adapter construction or network call so the wrapper
    // enforces the gate even though the protected adapter maps 1W/1M to
    // undocumented week/month tokens. Value-free, no network call.
    if (
      request.expired === true &&
      !["1m", "3m", "5m", "15m", "30m", "1D"].includes(request.interval)
    ) {
      throw new Error("UNSUPPORTED_EXPIRED_INTERVAL:" + request.interval);
    }

    if (this.cachedAdapter === null || this.cachedToken !== trimmedToken) {
      this.cachedAdapter = new UpstoxHistoricalAdapter({
        token: trimmedToken,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
        ...(this.options.now ? { now: this.options.now } : {})
      });
      this.cachedToken = trimmedToken;
    }

    // Remaining protocol work (interval mapping, active-history restrictions,
    // retry/throttle, parsing, provenance) stays the adapter's single
    // responsibility. The wrapper only enforces the WP5A expired-interval gate.
    return this.cachedAdapter.fetchCandles(request, options);
  }
}

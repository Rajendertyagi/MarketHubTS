import type { CredentialStore } from "@markethub/contracts";
import { UPSTOX_TOKEN_CREDENTIAL, UpstoxMarketInformationAdapter } from "@markethub/broker-upstox";
import type { FetchLike, MarketInformationProvider } from "@markethub/market-core";

export interface UpstoxMarketInformationProviderOptions {
  credentials: CredentialStore;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Request-time-credential wrapper for the Upstox market-information adapter
 * (same pattern as the historical provider wrapper): the current Analytics
 * Token is read from the encrypted credential store on every call and the
 * adapter is cached per token value. A missing token fails closed with a
 * value-free auth-needed error before any network call.
 */
export class UpstoxMarketInformationProvider implements MarketInformationProvider {
  readonly id = "UPSTOX" as const;
  private cachedToken: string | null = null;
  private cachedAdapter: UpstoxMarketInformationAdapter | null = null;

  constructor(private readonly options: UpstoxMarketInformationProviderOptions) {}

  fetchHolidays(input?: { year?: number }): Promise<unknown> {
    void input; // the documented endpoint takes no year parameter
    return this.adapter().then((adapter) => adapter.fetchHolidays());
  }

  fetchTimings(input: { date: string }): Promise<unknown> {
    return this.adapter().then((adapter) => adapter.fetchTimings(input));
  }

  fetchStatus(input: { exchange: string }): Promise<unknown> {
    return this.adapter().then((adapter) => adapter.fetchStatus(input));
  }

  private async adapter(): Promise<UpstoxMarketInformationAdapter> {
    const token = await this.options.credentials.get("UPSTOX", UPSTOX_TOKEN_CREDENTIAL);
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (trimmed === "") throw new Error("UPSTOX_AUTH_REQUIRED: no current Analytics Token available");
    if (!this.cachedAdapter || this.cachedToken !== trimmed) {
      this.cachedAdapter = new UpstoxMarketInformationAdapter({
        token: trimmed,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
        ...(this.options.now ? { now: this.options.now } : {})
      });
      this.cachedToken = trimmed;
    }
    return this.cachedAdapter;
  }
}

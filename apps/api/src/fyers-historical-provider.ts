import type {
  CandleRangeRequest,
  CredentialStore,
  ProviderId,
  ProviderSettings
} from "@markethub/contracts";
import {
  createFyersRestCooldown,
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING,
  FyersHistoricalAdapter,
  snapshotFyersRestCooldown,
  type FyersRestCooldown
} from "@markethub/broker-fyers";
import type { FetchLike, HistoricalFetchOutcome, HistoricalProvider } from "@markethub/market-core";

/**
 * Options for the request-time-credential FYERS historical provider wrapper.
 *
 * `fetchImpl`, `timeoutMs` and `now` are deterministic seams forwarded to every
 * constructed `FyersHistoricalAdapter`. They exist for offline tests and for
 * future composition; they never carry or log a credential value.
 *
 * `cooldown` is the FYERS REST cooldown/account-block state. When injected, the
 * **same instance** is handed to every adapter this wrapper constructs and can
 * also be handed to the option-chain adapter (WP5D), so a Data API throttle or
 * account-level block is never bypassed by an independent state instance. When
 * omitted, the wrapper owns one instance and reuses it across token rotations.
 */
export interface FyersHistoricalProviderOptions {
  credentials: CredentialStore;
  /** Non-secret durable settings: FYERS app id and persisted token expiry. */
  settings: ProviderSettings;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  cooldown?: FyersRestCooldown;
}

/**
 * Application-layer `HistoricalProvider` wrapper that closes the fixed-token
 * gap in `FyersHistoricalAdapter` (plan §7.2.1 / WP5B §7.4).
 *
 * The broker adapter deliberately takes a fixed `app_id:access_token` string at
 * construction. A long-lived adapter would keep sending a token that has since
 * been rotated or expired. This wrapper instead reads the current app id from
 * the durable settings boundary and the current access token from the encrypted
 * credential boundary on **every** `fetchCandles` call, composes
 * `app_id:access_token`, and delegates to the real adapter with that current
 * value. No second ingest/parse path is introduced: interval mapping,
 * `date_format`, `range_from`/`range_to`, `oi_flag`/`cont_flag`,
 * cooldown/error classification, the expired F&O flow and provenance all stay
 * inside `FyersHistoricalAdapter`. Per-request window limits are not enforced
 * locally by the adapter; chunking/window enforcement is caller/G4 responsibility.
 *
 * The adapter is cached **per composed token value** so repeated calls with the
 * same credential reuse one adapter, while a rotated token forces a fresh
 * adapter on the next call. Crucially, the cooldown state is owned by the
 * wrapper (or injected) and is passed unchanged to every adapter, so it
 * survives token rotation and remains shared with the option-chain adapter.
 *
 * Fail-closed behavior: a missing/empty app id or access token, or a known
 * expiry that has already passed (daily 06:30 IST), throws an explicit,
 * value-free error before any adapter is constructed or any network call is
 * made. No candles are fabricated and no credential value is placed in an
 * error, log, URL or fixture. There is no in-process re-authentication and no
 * silent retry with a stale token: re-authentication follows the existing
 * approved WebUI-owned flow, and FYERS SDK token rotation requires a full API
 * process restart (plan §7.2.1 / PROVIDER_INTEGRATION.md §7A) — a concern of
 * the streaming runtime, not of this REST wrapper.
 *
 * This class is NOT wired into production composition. `apps/api/src/index.ts`
 * keeps `providers: []` until the separately authorized activation gate.
 */
export class FyersHistoricalProvider implements HistoricalProvider {
  readonly id: ProviderId = "FYERS";

  private cachedToken: string | null = null;
  private cachedAdapter: FyersHistoricalAdapter | null = null;
  private readonly cooldown: FyersRestCooldown;
  private readonly now: () => number;

  constructor(private readonly options: FyersHistoricalProviderOptions) {
    // One cooldown scope for the wrapper's lifetime. Injected state is used
    // verbatim (shared with the option-chain adapter); otherwise a fresh scope
    // is created once and reused across every adapter/token.
    this.cooldown = options.cooldown ?? createFyersRestCooldown();
    this.now = options.now ?? (() => Date.now());
  }

  async fetchCandles(request: CandleRangeRequest): Promise<HistoricalFetchOutcome> {
    // Request-time credential retrieval (§7.2.1): never freeze a token in a
    // constructor. The settings/credential stores are the single source of
    // truth for the current values. Read all three for this request so the
    // wrapper uses the current app id, token and expiry values together.
    const [appId, accessToken, expiryRaw] = await Promise.all([
      this.options.settings.get(FYERS_APP_ID_SETTING),
      this.options.credentials.get("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL),
      this.options.settings.get(FYERS_EXPIRY_SETTING)
    ]);

    if (typeof appId !== "string" || appId.trim() === "") {
      // Value-free auth-needed error. The service classifies this as a
      // report-only REQUEST_ERROR (never a permanent no-data note), so a later
      // re-authentication can be picked up honestly.
      throw new Error("FYERS_AUTH_REQUIRED: no current app_id available");
    }
    if (typeof accessToken !== "string" || accessToken.trim() === "") {
      throw new Error("FYERS_AUTH_REQUIRED: no current access_token available");
    }

    // Daily 06:30 IST expiry (PROVIDER_INTEGRATION.md §7A). Only a KNOWN,
    // persisted expiry is authoritative — never invent one. When it has
    // passed, fail closed and require the approved re-authentication flow; do
    // not silently retry with a stale token. When expiry is unknown, proceed
    // honestly and let the adapter surface any provider-level auth error.
    if (typeof expiryRaw === "string" && expiryRaw.trim() !== "") {
      const expiryMs = Date.parse(expiryRaw);
      if (Number.isFinite(expiryMs) && this.now() >= expiryMs) {
        throw new Error(
          "FYERS_TOKEN_EXPIRED: FYERS access token expired (daily 06:30 IST); re-authentication required"
        );
      }
    }

    const token = `${appId.trim()}:${accessToken.trim()}`;

    if (this.cachedAdapter === null || this.cachedToken !== token) {
      this.cachedAdapter = new FyersHistoricalAdapter({
        token,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
        now: this.now,
        // Shared, not per-adapter: the same instance is used across token
        // rotations and can be shared with the option-chain adapter (WP5D).
        cooldown: this.cooldown
      });
      this.cachedToken = token;
    }

    // All protocol work (interval mapping, expired restrictions,
    // cooldown/error classification, parsing, provenance) remains the
    // adapter's single responsibility. Per-request window limits are not
    // enforced locally; chunking/window enforcement is caller/G4 responsibility.
    return this.cachedAdapter.fetchCandles(request);
  }

  /** Read-only snapshot of the shared cooldown state (diagnostics/tests). */
  getCooldown(): FyersRestCooldown {
    return snapshotFyersRestCooldown(this.cooldown);
  }
}

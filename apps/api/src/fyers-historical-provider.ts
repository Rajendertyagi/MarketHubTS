import {
  istDateString,
  type CandleRangeRequest,
  type CredentialStore,
  type ProviderId,
  type ProviderSettings
} from "@markethub/contracts";
import {
  createFyersRestCooldown,
  fyersBlockReason,
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING,
  FyersHistoricalAdapter,
  snapshotFyersRestCooldown,
  type FyersRestCooldown
} from "@markethub/broker-fyers";
import { fetchWithTimeout, type FetchLike, type HistoricalFetchOutcome, type HistoricalProvider, type ProviderRoutingSignal } from "@markethub/market-core";

/**
 * WP 4B-1b FYERS expired-intraday daily budget guard (plan §3.4/§8.3),
 * hardened after the 2026-12-13 deep audit:
 *
 * Official FYERS documentation: Standard plan expired F&O intraday is limited
 * to 10 API requests per day; Prime accounts have higher general limits. The
 * budget is therefore a persistent, per-IST-day count of **physical** HTTP
 * requests (every range chunk and every adapter retry counts), stored in the
 * durable ProviderSettings (`app_meta`) store so it survives restart — a
 * process-local cooldown must never be treated as the daily quota counter.
 *
 * Known limitations (why the path is gated OFF by default):
 * - The counter only sees requests made through this MarketHub instance;
 *   calls made outside the application are invisible, so the counter is a
 *   lower bound on account usage, never the account's true daily total.
 * - The IST-midnight reset is ASSUMED (counter keyed by IST calendar date);
 *   official pages state the daily limit but do not establish the reset
 *   boundary. Until that boundary is verified from an official source, the
 *   path stays disabled (see the enabled gate below).
 *
 * Keys (non-secret counters/flags only; no credential/account values):
 * - gate: `fyers.expiredIntradayEnabled` — expired-intraday requests are
 *   refused pre-fetch unless this is exactly "true" (request-time read).
 *   Default (unset) is OFF.
 * - override: `fyers.expiredIntradayDailyBudget` — positive integer string;
 *   read at request time (per physical request). Invalid/non-positive values
 *   fall back fail-safe to the default 10. Values above 10 are honored ONLY
 *   when the Prime attestation below is also "true"; otherwise capped at 10.
 * - prime attestation: `fyers.expiredIntradayPrimeVerified` — operator
 *   attestation (WebUI-owned operational config) that the account's Prime
 *   entitlement was verified outside the application. The application cannot
 *   verify subscription tier itself; without this flag the budget never
 *   exceeds the Standard 10.
 * - counter: `fyers.expiredIntraday.<YYYY-MM-DD IST>` — integer string count
 *   for that IST calendar day. IST rollover resets naturally by key date
 *   (assumed boundary, see above). A malformed stored counter fails CLOSED
 *   (`FYERS_EXPIRED_INTRADAY_COUNTER_INVALID`, no request made) — it is
 *   never silently treated as zero.
 */
export const FYERS_EXPIRED_INTRADAY_ENABLED_SETTING = "fyers.expiredIntradayEnabled";
export const FYERS_EXPIRED_INTRADAY_PRIME_VERIFIED_SETTING = "fyers.expiredIntradayPrimeVerified";
export const FYERS_EXPIRED_INTRADAY_BUDGET_SETTING = "fyers.expiredIntradayDailyBudget";
export const FYERS_EXPIRED_INTRADAY_DEFAULT_BUDGET = 10;
export const FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED = "FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED";
export const FYERS_EXPIRED_INTRADAY_DISABLED = "FYERS_EXPIRED_INTRADAY_DISABLED";
export const FYERS_EXPIRED_INTRADAY_COUNTER_INVALID = "FYERS_EXPIRED_INTRADAY_COUNTER_INVALID";

/** Counter key for one IST calendar day (`YYYY-MM-DD`). */
export function fyersExpiredIntradayCounterKey(istDate: string): string {
  return `fyers.expiredIntraday.${istDate}`;
}

/** Expired intraday = expired flag with a minute/seconds-class interval (not 1D/1W/1M). */
export function isFyersExpiredIntraday(request: CandleRangeRequest): boolean {
  return request.expired === true && request.interval !== "1D" && request.interval !== "1W" && request.interval !== "1M";
}

/**
 * Positive-integer budget override; anything else falls back to the Standard
 * default 10. Values above 10 require Prime-verified attestation — without
 * it they are capped at 10 (the application cannot verify subscription tier).
 */
export function parseFyersExpiredIntradayBudget(raw: string | null, primeVerified = false): number {
  if (typeof raw !== "string") return FYERS_EXPIRED_INTRADAY_DEFAULT_BUDGET;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return FYERS_EXPIRED_INTRADAY_DEFAULT_BUDGET;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) return FYERS_EXPIRED_INTRADAY_DEFAULT_BUDGET;
  if (value > FYERS_EXPIRED_INTRADAY_DEFAULT_BUDGET && !primeVerified) {
    return FYERS_EXPIRED_INTRADAY_DEFAULT_BUDGET;
  }
  return value;
}

/**
 * Stored counter: unset/empty means no requests yet today (0). Any other
 * malformed value fails CLOSED by throwing — a corrupt counter must never
 * silently reset the budget to zero and re-open the daily allowance.
 */
function parseExpiredIntradayCounter(raw: string | null): number {
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  if (!/^\d+$/.test(trimmed)) throw new Error(FYERS_EXPIRED_INTRADAY_COUNTER_INVALID);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(FYERS_EXPIRED_INTRADAY_COUNTER_INVALID);
  return value;
}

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
  /** Optional read-only remaining daily quota probe (AUTO ordering only). */
  remainingQuota?: () => number | null;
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
 * Wired into production composition via the M5 Phase 4B allowlist
 * (`apps/api/src/index.ts` / `m5-composition.ts`); expired-intraday requests
 * additionally require the default-off enabled gate above.
 */
export class FyersHistoricalProvider implements HistoricalProvider {
  readonly id: ProviderId = "FYERS";

  private cachedToken: string | null = null;
  private cachedAdapter: FyersHistoricalAdapter | null = null;
  private readonly cooldown: FyersRestCooldown;
  private readonly now: () => number;
  /** Last successful fetch; the AUTO freshness signal (never a fabricated value). */
  private lastSuccessAtMs: number | null = null;
  /**
   * Serializes expired-intraday counter read-modify-write sequences within
   * this wrapper instance. ProviderSettings exposes no CAS/transaction, so
   * this promise chain is the strongest atomicity the store allows; the
   * single-owner local app has one wrapper instance in production.
   */
  private budgetQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: FyersHistoricalProviderOptions) {
    // One cooldown scope for the wrapper's lifetime. Injected state is used
    // verbatim (shared with the option-chain adapter); otherwise a fresh scope
    // is created once and reused across every adapter/token.
    this.cooldown = options.cooldown ?? createFyersRestCooldown();
    this.now = options.now ?? (() => Date.now());
  }

  async fetchCandles(request: CandleRangeRequest, options: { signal?: AbortSignal } = {}): Promise<HistoricalFetchOutcome> {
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

    // WP 4B-1b: expired-intraday requests go through a fresh adapter whose
    // fetchImpl reserves one unit of the persistent daily budget BEFORE each
    // physical HTTP request. Wrapping fetchImpl (rather than counting
    // fetchCandles calls or chunks at this layer) counts every physical
    // request reliably: each 100-day chunk and each fetchWithRetry attempt
    // inside the adapter invokes fetchImpl separately. A fresh adapter per
    // expired-intraday call keeps the cached non-expired adapter untouched;
    // the shared cooldown instance is still passed unchanged. When the
    // budget would be exceeded, reserve throws the value-free budget error
    // before the underlying fetch is invoked — no request is made, no
    // candles are fabricated, and the service reports it as REQUEST_ERROR.
    if (isFyersExpiredIntraday(request)) {
      // Gate (default OFF): the daily-reset boundary is unverified and the
      // counter cannot see out-of-application calls, so expired intraday
      // stays disabled until an operator explicitly enables it after
      // verifying those conditions. Refused before any adapter/network use.
      const enabledRaw = await this.options.settings.get(FYERS_EXPIRED_INTRADAY_ENABLED_SETTING);
      if (typeof enabledRaw !== "string" || enabledRaw.trim().toLowerCase() !== "true") {
        throw new Error(FYERS_EXPIRED_INTRADAY_DISABLED);
      }
      const underlying: FetchLike = this.options.fetchImpl ?? fetchWithTimeout;
      const countingFetch: FetchLike = async (url, init, timeoutMs) => {
        await this.reserveExpiredIntradayRequest();
        return underlying(url, init, timeoutMs);
      };
      const adapter = new FyersHistoricalAdapter({
        token,
        fetchImpl: countingFetch,
        ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
        now: this.now,
        cooldown: this.cooldown
      });
      const outcome = await adapter.fetchCandles(request, options);
      this.lastSuccessAtMs = this.now();
      return outcome;
    }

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
    const outcome = await this.cachedAdapter.fetchCandles(request, options);
    this.lastSuccessAtMs = this.now();
    return outcome;
  }

  /**
   * Atomically (within this instance) check-and-increment today's persistent
   * expired-intraday counter. Reads the budget override at request time;
   * invalid/non-positive overrides fall back to 10. Throws the value-free
   * budget-exhausted error BEFORE any physical request when the next request
   * would exceed the budget. Counter values are counts only — never logged
   * with credential/account data.
   */
  private reserveExpiredIntradayRequest(): Promise<void> {
    const run = async (): Promise<void> => {
      const counterKey = fyersExpiredIntradayCounterKey(istDateString(this.now()));
      const [budgetRaw, counterRaw, primeRaw] = await Promise.all([
        this.options.settings.get(FYERS_EXPIRED_INTRADAY_BUDGET_SETTING),
        this.options.settings.get(counterKey),
        this.options.settings.get(FYERS_EXPIRED_INTRADAY_PRIME_VERIFIED_SETTING)
      ]);
      const primeVerified = typeof primeRaw === "string" && primeRaw.trim().toLowerCase() === "true";
      const budget = parseFyersExpiredIntradayBudget(budgetRaw, primeVerified);
      const current = parseExpiredIntradayCounter(counterRaw);
      if (current >= budget) {
        throw new Error(FYERS_EXPIRED_INTRADAY_BUDGET_EXHAUSTED);
      }
      await this.options.settings.set(counterKey, String(current + 1));
    };
    const queued = this.budgetQueue.then(run, run);
    this.budgetQueue = queued.then(
      () => undefined,
      () => undefined
    );
    return queued;
  }

  /** Read-only snapshot of the shared cooldown state (diagnostics/tests). */
  getCooldown(): FyersRestCooldown {
    return snapshotFyersRestCooldown(this.cooldown);
  }

  /**
   * AUTO eligibility probe: the shared Data API cooldown or account-level
   * block makes the provider ineligible right now (never blocks alternatives).
   */
  getEligibility(): { eligible: boolean; reason?: string } {
    const blocked = fyersBlockReason(this.cooldown, this.now());
    return blocked ? { eligible: false, reason: blocked } : { eligible: true };
  }

  /**
   * AUTO ordering signals (P1-03): last successful fetch and remaining daily
   * quota. Request cost is not reported by the adapter, so the comparator
   * falls through to quota then provider ID.
   */
  getRoutingSignal(): ProviderRoutingSignal {
    return {
      lastSuccessAtMs: this.lastSuccessAtMs,
      remainingQuota: this.options.remainingQuota?.() ?? null
    };
  }
}

import type {
  CredentialStore,
  OptionChainSnapshotEnvelope,
  ProviderId
} from "@markethub/contracts";
import { UPSTOX_TOKEN_CREDENTIAL, UpstoxOptionChainAdapter } from "@markethub/broker-upstox";
import {
  fetchWithTimeout,
  type FetchLike,
  type OptionChainProvider,
  type OptionChainRequest
} from "@markethub/market-core";

/**
 * Options for the request-time-credential Upstox option-chain provider wrapper.
 *
 * `fetchImpl`, `timeoutMs` and `now` are deterministic seams forwarded to every
 * constructed `UpstoxOptionChainAdapter`. They exist for offline tests and for
 * future composition; they never carry or log a credential value.
 */
export interface UpstoxOptionChainProviderOptions {
  credentials: CredentialStore;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Raw `market_data` fields documented for the Upstox option-chain response that
 * the broker adapter does not promote to canonical `OptionChainStrike` fields
 * (plan §4.10). The adapter maps only ltp/oi/volume/bid/ask/iv and the four
 * Greeks; these are retained verbatim in `providerExtensions` instead.
 *
 * `from` is the exact provider-native key; `to` is the documented extension key.
 */
const MARKET_DATA_EXTENSIONS = [
  ["prev_oi", "prevOi"],
  ["close_price", "closePrice"],
  ["bid_qty", "bidQty"],
  ["ask_qty", "askQty"]
] as const;

/**
 * Copy a documented field only when the provider actually supplied the key.
 * An absent key stays absent; an explicit provider `null` stays `null`. No
 * value is computed from another field and nothing is zero-filled.
 */
function retain(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  from: string,
  to: string
): void {
  if (from in source) target[to] = source[from];
}

/**
 * Application-layer `OptionChainProvider` wrapper that closes the fixed-token
 * gap in `UpstoxOptionChainAdapter` (plan §7.2.1 / WP5C §7.5) and preserves the
 * documented provider-specific fields the adapter drops (§4.10).
 *
 * The broker adapter deliberately takes a fixed `token` string at construction
 * and returns `providerExtensions: {}`. This wrapper reads the current
 * Analytics Token from the encrypted credential store on **every**
 * `fetchOptionChain` call and delegates to the real adapter with that current
 * value. No second parse path is introduced: URL construction, retry/throttle,
 * cooldown, canonical field mapping, null/missing semantics and provenance all
 * stay inside `UpstoxOptionChainAdapter`.
 *
 * Field preservation uses a capturing `fetchImpl`: it clones each successful
 * (HTTP 200) response and records the raw JSON body the adapter is about to
 * parse. After the adapter returns the canonical envelope, the wrapper augments
 * only `providerExtensions` from that captured body — keyed per contract by the
 * provider-native `instrument_key` under `contracts[<instrument_key>]`, with a
 * top-level `chain` bucket for the aggregate `pcr`. Canonical fields are never
 * touched and no documented field is silently discarded.
 *
 * The adapter is cached **per token value** so its scoped cooldown state
 * survives repeated calls with the same credential, while a rotated token
 * forces a fresh adapter on the next call. A missing/empty token fails closed
 * with an explicit, value-free auth-needed error before any adapter is
 * constructed or any network call is made — no chain is fabricated and the
 * token value is never placed in an error, log, URL or fixture.
 *
 * Wired into production composition via the M5 Phase 4B allowlist
 * (`createRestProviderRegistration` in `apps/api/src/index.ts` /
 * `m5-composition.ts`, tested scope).
 */
export class UpstoxOptionChainProvider implements OptionChainProvider {
  readonly id: ProviderId = "UPSTOX";

  private cachedToken: string | null = null;
  private cachedAdapter: UpstoxOptionChainAdapter | null = null;
  private readonly baseFetch: FetchLike;

  constructor(private readonly options: UpstoxOptionChainProviderOptions) {
    this.baseFetch = options.fetchImpl ?? fetchWithTimeout;
  }

  /**
   * Per-call capture slot. The adapter is cached per token for cooldown
   * preservation, but its fetchImpl is fixed at construction — so the capturing
   * fetch writes into whichever slot is current. A promise-chain mutex
   * serializes fetchOptionChain invocations, guaranteeing that exactly one call
   * owns this slot at a time. This prevents concurrent calls from interleaving
   * captured bodies (which would produce cross-attributed providerExtensions).
   */
  private currentCapture: { body: unknown } | null = null;
  private tail: Promise<void> = Promise.resolve();

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Capturing fetch seam. The adapter calls this through `fetchWithRetry`; the
   * clone is read here so the original response body remains unconsumed for
   * the adapter's own `response.json()`. Only successful responses are captured
   * because only those are parsed into an envelope. Writes go to the current
   * per-call slot (set under the mutex) — never to a shared mutable field.
   */
  private readonly capturingFetch: FetchLike = async (url, init, timeoutMs) => {
    const response = await this.baseFetch(url, init, timeoutMs);
    const slot = this.currentCapture;
    if (response.ok && slot) {
      try {
        slot.body = await response.clone().json();
      } catch {
        // A body the adapter cannot parse will fail closed on its own; leave
        // the capture slot empty so this wrapper never augments from garbage.
        slot.body = undefined;
      }
    }
    return response;
  };

  async fetchOptionChain(request: OptionChainRequest): Promise<OptionChainSnapshotEnvelope> {
    // Serialize invocations so the per-call capture slot cannot be interleaved
    // by concurrent callers. The service calls providers sequentially, but the
    // provider itself must be safe as a standalone singleton.
    return this.withLock(async () => {
      // Request-time credential retrieval (§7.2.1): never freeze a token in a
      // constructor. The store is the single source of truth for the current value.
      const rawToken = await this.options.credentials.get("UPSTOX", UPSTOX_TOKEN_CREDENTIAL);
      if (typeof rawToken !== "string" || rawToken.trim() === "") {
        // Fail closed with an explicit, value-free auth-needed state. The service
        // reports this honestly and a later re-authentication is picked up on the
        // next request — no chain is fabricated and no token value is leaked.
        throw new Error("UPSTOX_AUTH_REQUIRED: no current Analytics Token available");
      }
      const token = rawToken.trim();

      if (this.cachedAdapter === null || this.cachedToken !== token) {
        this.cachedAdapter = new UpstoxOptionChainAdapter({
          token,
          fetchImpl: this.capturingFetch,
          ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
          ...(this.options.now ? { now: this.options.now } : {})
        });
        this.cachedToken = token;
      }

      // One capture slot per call. The slot is local to this serialized
      // invocation; capturingFetch writes into currentCapture, which only this
      // call owns while holding the mutex.
      const slot: { body: unknown } = { body: undefined };
      this.currentCapture = slot;
      try {
        const envelope = await this.cachedAdapter.fetchOptionChain(request);

        // Fail closed if the raw body was not captured: field preservation cannot
        // be proven, so no envelope is returned rather than one with dropped fields.
        if (slot.body === undefined) {
          throw new Error("UPSTOX_OPTION_CHAIN_CAPTURE_MISSING");
        }

        const extensions = this.buildExtensions(slot.body, request);
        return {
          ...envelope,
          providerExtensions: { ...envelope.providerExtensions, ...extensions }
        };
      } finally {
        // Clear the active slot so a stale reference is never observed.
        if (this.currentCapture === slot) this.currentCapture = null;
      }
    });
  }

  /**
   * Build the provider-specific extension map from the captured raw body.
   * This is augmentation only — the adapter remains the single canonical
   * parser. Expiry/underlying attribution is checked against the exact
   * owner-selected request before the envelope is allowed to be stored (§7.5).
   */
  private buildExtensions(body: unknown, request: OptionChainRequest): Record<string, unknown> {
    if (!body || typeof body !== "object") throw new Error("MALFORMED_200");
    const obj = body as { data?: unknown };
    if (!Array.isArray(obj.data)) throw new Error("MALFORMED_200");

    const contracts: Record<string, unknown> = {};
    const chain: Record<string, unknown> = {};

    for (const row of obj.data) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;

      // Attribution check (§7.5): reject a response that contradicts the exact
      // request. Only fields the provider actually supplies are checked; an
      // absent field stays unverified rather than being invented or assumed.
      if (typeof r.expiry === "string" && r.expiry !== request.expiryDate) {
        throw new Error("UPSTOX_EXPIRY_MISMATCH");
      }
      if (typeof r.underlying_key === "string" && r.underlying_key !== request.nativeIdentifier) {
        throw new Error("UPSTOX_UNDERLYING_MISMATCH");
      }

      if ("pcr" in r) {
        chain.provider = "UPSTOX";
        chain.pcr = r.pcr;
      }

      for (const side of ["call_options", "put_options"] as const) {
        const sideObj = r[side] as Record<string, unknown> | undefined;
        if (!sideObj || typeof sideObj !== "object") continue;

        // Exact provider-native identifier is the primary key. When the
        // response omits it, use a deterministic strike/side fallback so the
        // documented fields are still retained rather than silently dropped.
        const native = typeof sideObj.instrument_key === "string" && sideObj.instrument_key !== ""
          ? sideObj.instrument_key
          : `strike:${String(r.strike_price)}:${side === "call_options" ? "CE" : "PE"}`;

        const bucket: Record<string, unknown> = { provider: "UPSTOX" };
        const md = sideObj.market_data as Record<string, unknown> | undefined;
        if (md && typeof md === "object") {
          for (const [from, to] of MARKET_DATA_EXTENSIONS) retain(bucket, md, from, to);
        }
        const greeks = sideObj.option_greeks as Record<string, unknown> | undefined;
        if (greeks && typeof greeks === "object") retain(bucket, greeks, "pop", "pop");
        contracts[native] = bucket;
      }
    }

    const result: Record<string, unknown> = { contracts };
    if (Object.keys(chain).length > 0) result.chain = chain;
    return result;
  }
}

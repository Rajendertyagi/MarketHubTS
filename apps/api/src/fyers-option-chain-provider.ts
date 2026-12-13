import type {
  CredentialStore,
  OptionChainSnapshotEnvelope,
  ProviderId,
  ProviderSettings
} from "@markethub/contracts";
import {
  createFyersRestCooldown,
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING,
  FyersOptionChainAdapter,
  snapshotFyersRestCooldown,
  type FyersRestCooldown
} from "@markethub/broker-fyers";
import {
  fetchWithTimeout,
  type FetchLike,
  type OptionChainProvider,
  type OptionChainRequest
} from "@markethub/market-core";

/**
 * Options for the request-time-credential FYERS option-chain provider wrapper.
 *
 * `fetchImpl`, `timeoutMs` and `now` are deterministic seams forwarded to every
 * constructed `FyersOptionChainAdapter`. They exist for offline tests and for
 * future composition; they never carry or log a credential value.
 *
 * `cooldown` is the FYERS REST cooldown/account-block state. When injected, the
 * **same instance** is handed to every adapter this wrapper constructs and is
 * the same instance that can be handed to the WP5B history wrapper, so a Data
 * API throttle or account-level block is never bypassed by an independent
 * state instance. When omitted, the wrapper owns one instance and reuses it
 * across token rotations.
 */
export interface FyersOptionChainProviderOptions {
  credentials: CredentialStore;
  /** Non-secret durable settings: FYERS app id and persisted token expiry. */
  settings: ProviderSettings;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  cooldown?: FyersRestCooldown;
}

/**
 * Documented per-strike fields the broker adapter drops (plan §4.10 / §7.6).
 * `from` is the exact provider-native key; `to` is the documented extension key.
 * OI change is NEVER computed from previous OI — only copied when supplied.
 */
const CONTRACT_EXTENSIONS = [
  ["oich", "oiChange"],
  ["oichp", "oiChangePct"],
  ["prev_oi", "prevOi"],
  ["ltpch", "ltpChange"],
  ["ltpchp", "ltpChangePct"]
] as const;

/** Documented underlying-entry futures metrics (plan §4.10 / §7.6). */
const UNDERLYING_EXTENSIONS = [
  ["fp", "futuresPrice"],
  ["fpch", "futuresChange"],
  ["fpchp", "futuresChangePct"]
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
 * gap in `FyersOptionChainAdapter` (plan §7.2.1 / WP5D §7.6) and preserves the
 * documented provider-specific fields the adapter drops (§4.10).
 *
 * The broker adapter deliberately takes a fixed `app_id:access_token` string at
 * construction. A long-lived adapter would keep sending a token that has since
 * been rotated or expired. This wrapper reads the current app id from the
 * durable settings boundary and the current access token from the encrypted
 * credential boundary on **every** `fetchOptionChain` call, composes
 * `app_id:access_token`, and delegates to the real adapter with that current
 * value. No second parse path is introduced: the two-step discovery/selection
 * flow, exact-expiry selection, `strikecount`/`greeks` parameters, underlying
 * entry, India VIX, aggregate OI, cooldown/error classification, canonical
 * field mapping and provenance all stay inside `FyersOptionChainAdapter`.
 *
 * Field preservation uses a capturing `fetchImpl`: it clones the successful
 * **selection** response (the one with a non-empty `timestamp`, which is the
 * body the adapter parses into the envelope) and records its raw JSON. After
 * the adapter returns the canonical envelope, the wrapper augments only
 * `providerExtensions` from that captured body — keyed per contract by the
 * provider-native `fyToken` under `contracts[<fyToken>]`, with a top-level
 * `chain` bucket for the underlying futures metrics. The adapter's existing
 * chain-level `callOi`/`putOi`/`expiryData`/`indiavixData` are kept verbatim.
 * Canonical fields are never touched and no documented field is silently
 * discarded. A deterministic fallback key is used when a row omits `fyToken`
 * so a documented field is still retained rather than dropped.
 *
 * The adapter is cached **per composed token value** so its shared cooldown
 * state survives repeated calls with the same credential, while a rotated
 * token forces a fresh adapter on the next call. Crucially, the cooldown state
 * is owned by the wrapper (or injected) and is passed unchanged to every
 * adapter, so it survives token rotation and remains shared with the WP5B
 * history wrapper.
 *
 * Fail-closed behavior: a missing/empty app id or access token, or a known
 * expiry that has already passed (daily 06:30 IST), throws an explicit,
 * value-free error before any adapter is constructed or any network call is
 * made. No chain is fabricated and no credential value is placed in an error,
 * log, URL or fixture. There is no in-process re-authentication and no silent
 * retry with a stale token: re-authentication follows the existing approved
 * WebUI-owned flow, and FYERS SDK token rotation requires a full API process
 * restart (plan §7.2.1 / PROVIDER_INTEGRATION.md §7A) — a concern of the
 * streaming runtime, not of this REST wrapper.
 *
 * Wired into production composition via the M5 Phase 4B allowlist
 * (`createRestProviderRegistration` in `apps/api/src/index.ts` /
 * `m5-composition.ts`, tested scope).
 */
export class FyersOptionChainProvider implements OptionChainProvider {
  readonly id: ProviderId = "FYERS";

  private cachedToken: string | null = null;
  private cachedAdapter: FyersOptionChainAdapter | null = null;
  private readonly baseFetch: FetchLike;
  private readonly cooldown: FyersRestCooldown;
  private readonly now: () => number;

  /**
   * Per-call capture slot. The adapter is cached per token for cooldown
   * preservation, but its fetchImpl is fixed at construction — so the capturing
   * fetch writes into whichever slot is current. A promise-chain mutex
   * serializes fetchOptionChain invocations, guaranteeing that exactly one call
   * owns this slot at a time. This prevents concurrent calls from interleaving
   * captured bodies (which would produce cross-attributed providerExtensions or
   * spurious FYERS_OPTION_CHAIN_CAPTURE_MISSING errors).
   */
  private currentCapture: { body: unknown } | null = null;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: FyersOptionChainProviderOptions) {
    this.baseFetch = options.fetchImpl ?? fetchWithTimeout;
    this.cooldown = options.cooldown ?? createFyersRestCooldown();
    this.now = options.now ?? (() => Date.now());
  }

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
   * Capturing fetch seam. The adapter calls this through `fetchWithRetry` for
   * both the discovery (`timestamp=`) and selection (`timestamp=<epoch>`)
   * requests. Only the selection response is parsed into the envelope, so only
   * that body is captured. The clone is read here so the original response body
   * remains unconsumed for the adapter's own `response.json()`. Writes go to
   * the current per-call slot (set under the mutex) — never to a shared mutable
   * field.
   */
  private readonly capturingFetch: FetchLike = async (url, init, timeoutMs) => {
    const response = await this.baseFetch(url, init, timeoutMs);
    const slot = this.currentCapture;
    if (response.ok && slot) {
      let isSelection = false;
      try {
        const timestamp = new URL(url).searchParams.get("timestamp");
        isSelection = timestamp !== null && timestamp !== "";
      } catch {
        isSelection = false;
      }
      if (isSelection) {
        try {
          slot.body = await response.clone().json();
        } catch {
          // A body the adapter cannot parse will fail closed on its own; leave
          // the capture slot empty so this wrapper never augments from garbage.
          slot.body = undefined;
        }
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
      // constructor. The settings/credential stores are the single source of
      // truth for the current values. Read all three together so a rotation is
      // observed atomically for this request.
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
        this.cachedAdapter = new FyersOptionChainAdapter({
          token,
          fetchImpl: this.capturingFetch,
          ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
          now: this.now,
          // Shared, not per-adapter: the same instance is used across token
          // rotations and can be shared with the WP5B history wrapper.
          cooldown: this.cooldown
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

        // Fail closed if the raw selection body was not captured: field
        // preservation cannot be proven, so no envelope is returned rather than
        // one with dropped fields.
        if (slot.body === undefined) {
          throw new Error("FYERS_OPTION_CHAIN_CAPTURE_MISSING");
        }

        const extensions = this.buildExtensions(slot.body);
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

  /** Read-only snapshot of the shared cooldown state (diagnostics/tests). */
  getCooldown(): FyersRestCooldown {
    return snapshotFyersRestCooldown(this.cooldown);
  }

  /**
   * Build the provider-specific extension map from the captured selection body.
   * This is augmentation only — the adapter remains the single canonical
   * parser and has already proven exact-expiry selection before this runs.
   */
  private buildExtensions(body: unknown): Record<string, unknown> {
    if (!body || typeof body !== "object") throw new Error("MALFORMED_200");
    const obj = body as { data?: unknown };
    if (!obj.data || typeof obj.data !== "object") throw new Error("MALFORMED_200");
    const data = obj.data as { optionsChain?: unknown };
    if (!Array.isArray(data.optionsChain)) throw new Error("MALFORMED_200");

    const contracts: Record<string, unknown> = {};
    const chain: Record<string, unknown> = {};

    for (const row of data.optionsChain) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      const strike = r.strike_price;
      const optionType = r.option_type;
      const isUnderlying = strike === -1;

      if (isUnderlying) {
        // Underlying entry carries the documented futures metrics.
        chain.provider = "FYERS";
        for (const [from, to] of UNDERLYING_EXTENSIONS) retain(chain, r, from, to);
        continue;
      }

      // Exact provider-native identifier is the primary key. The adapter does
      // not resolve per-contract canonical ids, so no canonical alias is
      // invented. When fyToken is absent, use a deterministic strike/side
      // fallback so the documented fields are still retained rather than
      // silently dropped.
      const native = typeof r.fyToken === "string" && r.fyToken !== ""
        ? r.fyToken
        : `strike:${String(strike)}:${optionType === "CE" ? "CE" : "PE"}`;
      const bucket: Record<string, unknown> = { provider: "FYERS" };
      for (const [from, to] of CONTRACT_EXTENSIONS) retain(bucket, r, from, to);
      contracts[native] = bucket;
    }

    const result: Record<string, unknown> = { contracts };
    if (Object.keys(chain).length > 0) result.chain = chain;
    return result;
  }
}

import type {
  CredentialStore,
  ProviderAdapter,
  ProviderAuthStateStore,
  ProviderConfig,
  ProviderId,
  ProviderSettings,
  ProviderStatus
} from "@markethub/contracts";
import { emptyProviderStatus, VALIDATION_REQUIRED_ADVISORY, withoutValidationAdvisory } from "@markethub/contracts";
import { fetchWithTimeout, fetchWithRetry, sanitizeError, type FetchLike } from "@markethub/market-core";
import { UPSTOX_EXPIRY_SETTING, UPSTOX_TOKEN_CREDENTIAL, UPSTOX_VALIDATION_URL } from "./constants";

export { UPSTOX_VALIDATION_URL, UPSTOX_TOKEN_CREDENTIAL, UPSTOX_EXPIRY_SETTING } from "./constants";
export { UpstoxHistoricalAdapter } from "./historical";
export type { UpstoxHistoricalOptions, UpstoxCooldown } from "./historical";
export { UpstoxOptionChainAdapter } from "./option-chain";
export type { UpstoxOptionChainOptions } from "./option-chain";
export { UpstoxMarketInformationAdapter } from "./market-info";
export type { UpstoxMarketInformationOptions } from "./market-info";
export {
  UPSTOX_V3_LIMITS,
  UpstoxMarketDataStream,
  modeLimit,
  groupByMode
} from "./stream";
export type {
  UpstoxFeedMode,
  UpstoxSubscription,
  UpstoxStreamCallbacks,
  UpstoxStreamOptions,
  SdkStreamer,
  StreamerFactory
} from "./stream";
export { upstoxComponentUpdates, upstoxCapabilities } from "./components";

export interface UpstoxAdapterOptions {
  credentials: CredentialStore;
  config: ProviderConfig;
  settings?: ProviderSettings;
  authStates?: ProviderAuthStateStore;
  now?: () => Date;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  retry?: boolean;
  retrySleep?: (ms: number) => Promise<void>;
}

interface TokenValidation {
  ok: boolean;
  error?: string;
  rateLimited?: boolean;
  expired?: boolean;
  forbidden?: boolean;
}

export class UpstoxAdapter implements ProviderAdapter {
  readonly id: ProviderId = "UPSTOX";
  private status: ProviderStatus;
  private readonly now: () => Date;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly authStates: ProviderAuthStateStore | undefined;
  /** R3 lifecycle gate: refcounted closure during remove() (mirrors FYERS). */
  private lifecycleCloseCount = 0;
  /** Bumped by remove() so a validation finishing afterward cannot resurrect the token. */
  private lifecycleGeneration = 0;
  /** In-flight setToken operations (validation + commit); remove() awaits them. */
  private readonly inFlightSaves = new Set<Promise<void>>();
  /** In-flight validate() calls; remove() awaits them and stale results are dropped. */
  private readonly inFlightValidations = new Set<Promise<void>>();

  private trackValidation<T>(operation: Promise<T>): Promise<T> {
    const tracked: Promise<void> = operation.then(() => {}, () => {});
    this.inFlightValidations.add(tracked);
    void tracked.finally(() => { this.inFlightValidations.delete(tracked); });
    return operation;
  }

  constructor(private readonly options: UpstoxAdapterOptions) {
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetchImpl ?? fetchWithTimeout;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.authStates = options.authStates;
    this.status = emptyProviderStatus("UPSTOX", options.config.enabled);
    if (options.credentials.status().state === "UNAVAILABLE") {
      this.status = {
        ...this.status,
        authState: "CREDENTIALS_UNAVAILABLE",
        error: options.credentials.status().reason ?? "Credential store unavailable",
        restrictions: ["Credential store unavailable — re-authentication required"]
      };
    }
  }

  /** Load persisted expiry metadata on startup. Never contacts the provider. */
  async initialize(): Promise<void> {
    const saved = this.options.settings ? await this.options.settings.get(UPSTOX_EXPIRY_SETTING) : null;
    if (saved) {
      this.options.config.upstoxTokenExpiresAt = saved;
      this.status = { ...this.status, expiresAt: saved, expiryKnown: true, restrictions: [] };
    }
    if (this.options.config.enabled && await this.isConfigured()) {
      // Credentials exist from a previous session; validation is required but startup stays offline-safe.
      this.status = {
        ...this.status,
        authState: "AUTH_REQUIRED",
        restrictions: [...this.status.restrictions, VALIDATION_REQUIRED_ADVISORY]
      };
    }
  }

  getStatus(): ProviderStatus {
    return { ...this.status, capabilities: [...this.status.capabilities], limits: [...this.status.limits], restrictions: [...this.status.restrictions] };
  }

  async isConfigured(): Promise<boolean> {
    if (!this.options.config.enabled) return false;
    if (this.options.credentials.status().state !== "AVAILABLE") return false;
    return (await this.options.credentials.get("UPSTOX", UPSTOX_TOKEN_CREDENTIAL)) !== null;
  }

  /** Validate a candidate token without touching stored credentials or status. */
  private async validateToken(token: string): Promise<TokenValidation> {
    try {
      const init: RequestInit = {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` }
      };
      const response = this.options.retry === false
        ? await this.fetchImpl(UPSTOX_VALIDATION_URL, init, this.timeoutMs)
        : await fetchWithRetry(this.fetchImpl, UPSTOX_VALIDATION_URL, init, this.timeoutMs, {
            sleep: this.options.retrySleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
          });

      // Official mapping: 401 = invalid/missing token (re-login helps);
      // 403 = forbidden resource/permission (re-login does not help).
      if (response.status === 401) {
        return { ok: false, expired: true, error: "Analytics Token was rejected (invalid, revoked or expired)" };
      }
      if (response.status === 403) {
        return { ok: false, forbidden: true, error: "Upstox validation forbidden (403): the token lacks permission for this resource" };
      }
      if (response.status === 429) {
        return { ok: false, rateLimited: true, error: "Upstox rate limit reached" };
      }
      if (response.status !== 200) {
        return { ok: false, error: `Upstox validation failed with HTTP ${response.status}` };
      }
      // HTTP 200 alone is insufficient: validate the Market Status response shape.
      let payload: any;
      try {
        payload = await response.json();
      } catch {
        return { ok: false, error: "Upstox validation returned a malformed response" };
      }
      if (!payload || payload.status !== "success" || typeof payload.data?.exchange !== "string" || typeof payload.data?.status !== "string") {
        return { ok: false, error: "Upstox validation returned an unexpected response shape" };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: `Upstox validation failed: ${sanitizeError(error)}` };
    }
  }

  /** Validate a candidate before replacing a working token. Old token is preserved on any failure. */
  async setToken(token: string, expiresAt?: string): Promise<ProviderStatus> {
    let releaseSave!: () => void;
    const saveDone = new Promise<void>((resolve) => { releaseSave = resolve; });
    this.inFlightSaves.add(saveDone);
    try {
      return await this.setTokenInternal(token, expiresAt);
    } finally {
      releaseSave();
      this.inFlightSaves.delete(saveDone);
    }
  }

  private async setTokenInternal(token: string, expiresAt?: string): Promise<ProviderStatus> {
    if (this.lifecycleCloseCount > 0) throw new Error("Upstox credentials are being removed; try again shortly");
    if (!this.options.config.enabled) throw new Error("Upstox provider is disabled");
    if (this.options.credentials.status().state !== "AVAILABLE") {
      throw new Error(this.options.credentials.status().reason ?? "Credential store unavailable");
    }
    const trimmed = token.trim();
    if (!trimmed) throw new Error("Analytics Token must not be empty");
    if (expiresAt !== undefined) {
      const expiryMs = Date.parse(expiresAt);
      if (!Number.isFinite(expiryMs)) throw new Error("Upstox token expiry must be a valid date");
      if (expiryMs <= this.now().getTime()) throw new Error("Upstox token expiry is in the past");
    }

    // R3: network validation runs OUTSIDE any database write scope (the
    // route no longer wraps setToken); the commit below is short and the
    // stores scope it internally. Generation re-check before committing so
    // a remove() during validation cannot be undone by this save.
    const generationAtStart = this.lifecycleGeneration;
    const validation = await this.validateToken(trimmed);
    if (!validation.ok) {
      this.status = {
        ...this.status,
        authState: validation.rateLimited ? "DEGRADED" : "ERROR",
        error: validation.error ?? "Token validation failed",
        lastErrorAt: this.now().toISOString(),
        restrictions: validation.rateLimited ? ["Rate limited — no automatic retry"] : this.status.restrictions
      };
      throw new Error(validation.error ?? "Token validation failed; existing token preserved");
    }
    if (generationAtStart !== this.lifecycleGeneration || this.lifecycleCloseCount > 0) {
      throw new Error("Upstox credentials changed while validating; token not saved");
    }

    await this.options.credentials.set("UPSTOX", UPSTOX_TOKEN_CREDENTIAL, trimmed);
    // Re-check after the token write: remove() may have run during the
    // scoped commit's awaits. If stale, undo our own write before returning.
    if (generationAtStart !== this.lifecycleGeneration) {
      await this.options.credentials.delete("UPSTOX", UPSTOX_TOKEN_CREDENTIAL).catch(() => {});
      throw new Error("Upstox credentials changed while saving; token not saved");
    }
    if (expiresAt) {
      this.options.config.upstoxTokenExpiresAt = expiresAt;
      await this.options.settings?.set(UPSTOX_EXPIRY_SETTING, expiresAt);
    } else {
      // A replacement token with no expiry must not inherit the previous token's metadata.
      delete this.options.config.upstoxTokenExpiresAt;
      await this.options.settings?.delete(UPSTOX_EXPIRY_SETTING);
    }
    this.status = {
      ...this.status,
      authState: "AUTHENTICATED",
      expiresAt: expiresAt ?? null,
      expiryKnown: Boolean(expiresAt),
      validatedAt: this.now().toISOString(),
      error: null,
      lastErrorAt: null,
      restrictions: expiresAt ? [] : ["Token expiry unknown — supply the expiry date shown in the Upstox dashboard"]
    };
    return this.getStatus();
  }

  async validate(): Promise<ProviderStatus> {
    return this.trackValidation(this.validateInternal());
  }

  private async validateInternal(): Promise<ProviderStatus> {
    const generationAtStart = this.lifecycleGeneration;
    if (!this.options.config.enabled) {
      this.status = { ...this.status, authState: "DISABLED", error: null };
      return this.getStatus();
    }
    if (this.options.credentials.status().state === "UNAVAILABLE") {
      this.status = { ...this.status, authState: "CREDENTIALS_UNAVAILABLE", error: this.options.credentials.status().reason ?? "Credential store unavailable" };
      return this.getStatus();
    }
    const token = await this.options.credentials.get("UPSTOX", UPSTOX_TOKEN_CREDENTIAL);
    // Stale validation (remove/reset ran during the credential read): never
    // overwrite current status with a pre-removal verdict (any branch).
    if (generationAtStart !== this.lifecycleGeneration) return this.getStatus();
    if (!token) {
      this.status = { ...this.status, authState: "AUTH_REQUIRED", error: null, validatedAt: null };
      return this.getStatus();
    }
    const validation = await this.validateToken(token);
    if (generationAtStart !== this.lifecycleGeneration) return this.getStatus();
    if (!validation.ok) {
      this.status = {
        ...this.status,
        authState: validation.rateLimited ? "DEGRADED" : validation.expired ? "EXPIRED" : "ERROR",
        error: validation.error ?? "Validation failed",
        lastErrorAt: this.now().toISOString(),
        restrictions: validation.rateLimited ? ["Rate limited — no automatic retry"] : this.status.restrictions
      };
      return this.getStatus();
    }
    this.status = {
      ...this.status,
      authState: "AUTHENTICATED",
      validatedAt: this.now().toISOString(),
      error: null,
      lastErrorAt: null,
      restrictions: withoutValidationAdvisory(this.status.restrictions),
      capabilities: [
        { name: "market_quote", state: "UNKNOWN", source: "DOCUMENTATION" },
        { name: "historical_data", state: "UNKNOWN", source: "DOCUMENTATION" },
        { name: "option_chain", state: "UNKNOWN", source: "DOCUMENTATION" },
        { name: "market_information", state: "AVAILABLE", source: "API" }
      ],
      limits: [
        { name: "other_standard_apis_per_second", value: 50, state: "UNKNOWN", source: "DOCUMENTATION", publishedAt: "2026-11-16", note: "Documentation figure, not verified account limit" }
      ]
    };
    return this.getStatus();
  }

  /**
   * P3-1: hold the lifecycle gate across the caller's reset unit (cleanup +
   * credential wipe). Refcounted try/finally — admission reopens even when
   * the unit throws; never assigns 0, so overlapping remove/reset holders
   * keep the gate closed until the last one releases.
   */
  async withLocalReset<T>(fn: () => Promise<T>): Promise<T> {
    this.lifecycleCloseCount++;
    try {
      return await fn();
    } finally {
      this.lifecycleCloseCount = Math.max(0, this.lifecycleCloseCount - 1);
    }
  }

  /** R5: clear local auth state after a global credential reset (gate held). */
  async resetLocalState(): Promise<void> {
    this.lifecycleCloseCount++;
    this.lifecycleGeneration++;
    try {
      for (;;) {
        const saves = [...this.inFlightSaves];
        const validations = [...this.inFlightValidations];
        if (saves.length === 0 && validations.length === 0) break;
        for (const save of saves) {
          try { await save; } catch {}
        }
        for (const validation of validations) {
          try { await validation; } catch {}
        }
      }
      await this.options.settings?.delete(UPSTOX_EXPIRY_SETTING);
      await this.authStates?.deleteAll("UPSTOX");
      delete this.options.config.upstoxTokenExpiresAt;
    } finally {
      // P3-2: status reset lives in finally so a cleanup failure still
      // clears stale authenticated state (the error still propagates).
      this.status = {
        ...emptyProviderStatus("UPSTOX", this.options.config.enabled),
        authState: this.options.config.enabled ? "AUTH_REQUIRED" : "DISABLED"
      };
      this.lifecycleCloseCount = Math.max(0, this.lifecycleCloseCount - 1);
    }
  }

  async remove(): Promise<void> {
    // R3: close admission + bump generation first, then await every
    // in-flight save (validation or commit) so none can write afterward.
    this.lifecycleCloseCount++;
    this.lifecycleGeneration++;
    try {
      for (;;) {
        const saves = [...this.inFlightSaves];
        const validations = [...this.inFlightValidations];
        if (saves.length === 0 && validations.length === 0) break;
        for (const save of saves) {
          try { await save; } catch {}
        }
        for (const validation of validations) {
          try { await validation; } catch {}
        }
      }
      await this.options.credentials.delete("UPSTOX", UPSTOX_TOKEN_CREDENTIAL);
      await this.options.settings?.delete(UPSTOX_EXPIRY_SETTING);
      await this.authStates?.deleteAll("UPSTOX");
    } finally {
      this.lifecycleCloseCount = Math.max(0, this.lifecycleCloseCount - 1);
    }
    this.status = {
      ...emptyProviderStatus("UPSTOX", this.options.config.enabled),
      authState: this.options.config.enabled ? "AUTH_REQUIRED" : "DISABLED"
    };
  }
}

import type {
  AuthCompleteInput,
  AuthStartResult,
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

export * from "./stream";
export * from "./cooldown";
export * from "./runtime";
export { FyersHistoricalAdapter } from "./historical";
export type { FyersHistoricalOptions, FyersCooldown } from "./historical";
export { FyersOptionChainAdapter } from "./option-chain";
export type { FyersOptionChainOptions } from "./option-chain";

export const FYERS_AUTH_URL = "https://api-t1.fyers.in/api/v3/generate-authcode";
export const FYERS_TOKEN_URL = "https://api-t1.fyers.in/api/v3/validate-authcode";
export const FYERS_PROFILE_URL = "https://api-t1.fyers.in/api/v3/profile";
export const FYERS_LOGOUT_URL = "https://api-t1.fyers.in/api/v3/logout";
export const FYERS_CALLBACK_PATH = "/api/provider/fyers/callback";
export const FYERS_APP_SECRET_CREDENTIAL = "app_secret";
export const FYERS_CANDIDATE_SECRET_CREDENTIAL = "app_secret_candidate";
export const FYERS_ACCESS_TOKEN_CREDENTIAL = "access_token";
export const FYERS_APP_ID_SETTING = "fyers.appId";
export const FYERS_REDIRECT_URI_SETTING = "fyers.redirectUri";
export const FYERS_EXPIRY_SETTING = "fyers.tokenExpiresAt";
const STATE_TTL_MS = 5 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** Deferred login persistence retry (catalog-refresh write permit may be busy). */
const AUTH_PERSIST_RETRY_MS = 500;
const AUTH_PERSIST_MAX_ATTEMPTS = 1200; // ~10 minutes at 500 ms intervals

/** Duck-typed busy detection: coordinator `CATALOG_WRITE_BUSY` or raw SQLite contention. */
function isCatalogBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "CATALOG_WRITE_BUSY" || code === "SQLITE_BUSY") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /owns the database write lock|database is locked|database table is locked/i.test(message);
}

export interface FyersAdapterOptions {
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

/** Next 6:30 AM IST expiry as a real UTC instant. Testable via injected clock. */
export function nextIstExpiry(now: Date): Date {
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  const candidate = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 6, 30, 0, 0));
  if (candidate.getTime() <= shifted.getTime()) candidate.setUTCDate(candidate.getUTCDate() + 1);
  return new Date(candidate.getTime() - IST_OFFSET_MS);
}

/** Redirect must be loopback, use the application's actual scheme/port, and point at the callback route. */
export function isValidFyersRedirectUri(uri: string, apiPort: number, apiSecure = false): boolean {
  try {
    const u = new URL(uri);
    const expectedProtocol = apiSecure ? "https:" : "http:";
    if (u.protocol !== expectedProtocol) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const loopback = host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
    const port = u.port ? Number(u.port) : (expectedProtocol === "https:" ? 443 : 80);
    return loopback && port === apiPort && u.pathname === FYERS_CALLBACK_PATH && !u.username && !u.password;
  } catch {
    return false;
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class FyersAdapter implements ProviderAdapter {
  readonly id: ProviderId = "FYERS";
  private status: ProviderStatus;
  private readonly now: () => Date;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly authStates: ProviderAuthStateStore | undefined;
  private tokenExpiresAt: string | null = null;
  /** State hashes kept in memory when the durable create is write-busy (hash -> expiry ms). */
  private readonly memoryStates = new Map<string, number>();
  /** Single-use tombstones for states already presented to completeAuth (hash -> expiry ms). */
  private readonly consumedStates = new Map<string, number>();
  private pendingAuthPersist: { unit: () => Promise<void>; generation: number } | null = null;
  private authPersistPromise: Promise<void> | null = null;
  /**
   * R2 lifecycle gate: while `lifecycleCloseCount > 0` (remove/reset in
   * progress), new callbacks and credential mutations are refused. All
   * in-flight exchanges are tracked in a SET (never a single promise slot).
   */
  private lifecycleCloseCount = 0;
  private readonly inFlightExchanges = new Set<Promise<void>>();
  /** Every in-flight credential/auth-state mutation (setConfig/startAuth/setAppSecret/validate); remove/reset await all. */
  private readonly inFlightMutations = new Set<Promise<void>>();

  private trackMutation<T>(operation: Promise<T>): Promise<T> {
    const tracked: Promise<void> = operation.then(() => {}, () => {});
    this.inFlightMutations.add(tracked);
    void tracked.finally(() => { this.inFlightMutations.delete(tracked); });
    return operation;
  }
  /** Synchronous single-use claims: hash -> expiry ms, added before any await after hashing. */
  private readonly claimedStates = new Map<string, number>();
  /** Bumped by remove()/credential reset so deferred persistence can never resurrect removed credentials. */
  private authGeneration = 0;

  constructor(private readonly options: FyersAdapterOptions) {
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetchImpl ?? fetchWithTimeout;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.authStates = options.authStates;
    this.status = emptyProviderStatus("FYERS", options.config.enabled);
    if (options.credentials.status().state === "UNAVAILABLE") {
      this.status = { ...this.status, authState: "CREDENTIALS_UNAVAILABLE", error: options.credentials.status().reason ?? "Credential store unavailable" };
    }
  }

  /** Load persisted config and expiry metadata on startup. Never contacts the provider. */
  async initialize(): Promise<void> {
    if (this.options.settings) {
      const [appId, redirectUri, expiry] = await Promise.all([
        this.options.settings.get(FYERS_APP_ID_SETTING),
        this.options.settings.get(FYERS_REDIRECT_URI_SETTING),
        this.options.settings.get(FYERS_EXPIRY_SETTING)
      ]);
      if (appId) this.options.config.fyersAppId = appId;
      if (redirectUri) this.options.config.fyersRedirectUri = redirectUri;
      if (expiry) {
        this.tokenExpiresAt = expiry;
        this.status = { ...this.status, expiresAt: expiry, expiryKnown: true };
      }
    }
    // Recognize saved config and secrets even before OAuth completes (no access token yet).
    if (this.options.config.enabled && this.options.credentials.status().state === "AVAILABLE") {
      const [token, appSecret, candidateSecret] = await Promise.all([
        this.options.credentials.get("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL),
        this.options.credentials.get("FYERS", FYERS_APP_SECRET_CREDENTIAL),
        this.options.credentials.get("FYERS", FYERS_CANDIDATE_SECRET_CREDENTIAL)
      ]);
      const hasConfig = Boolean(
        this.options.config.fyersAppId &&
        this.options.config.fyersRedirectUri &&
        isValidFyersRedirectUri(this.options.config.fyersRedirectUri, this.options.config.apiPort ?? 3001, this.options.config.apiSecure ?? false)
      );
      if (hasConfig && (appSecret || candidateSecret)) {
        this.status = {
          ...this.status,
          authState: "AUTH_REQUIRED",
          restrictions: [...this.status.restrictions, VALIDATION_REQUIRED_ADVISORY]
        };
      } else if (!token && !appSecret && !candidateSecret) {
        this.status = { ...this.status, authState: "NOT_CONFIGURED" };
      }
    }
  }

  getStatus(): ProviderStatus {
    return { ...this.status, capabilities: [...this.status.capabilities], limits: [...this.status.limits], restrictions: [...this.status.restrictions] };
  }

  private configured(): boolean {
    return Boolean(
      this.options.config.enabled &&
      this.options.config.fyersAppId &&
      this.options.config.fyersRedirectUri &&
      isValidFyersRedirectUri(this.options.config.fyersRedirectUri, this.options.config.apiPort ?? 3001, this.options.config.apiSecure ?? false)
    );
  }

  async isConfigured(): Promise<boolean> {
    if (!this.configured()) return false;
    if (this.options.credentials.status().state !== "AVAILABLE") return false;
    return (await this.options.credentials.get("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL)) !== null;
  }

  /** Persist non-secret config after validating the loopback callback URI. */
  async setConfig(appId: string, redirectUri: string): Promise<void> {
    return this.trackMutation(this.setConfigInternal(appId, redirectUri));
  }

  private async setConfigInternal(appId: string, redirectUri: string): Promise<void> {
    if (this.lifecycleCloseCount > 0) throw new Error("FYERS credentials are being removed; try again shortly");
    if (!appId.trim()) throw new Error("FYERS App ID must not be empty");
    if (!isValidFyersRedirectUri(redirectUri.trim(), this.options.config.apiPort ?? 3001, this.options.config.apiSecure ?? false)) {
      throw new Error(`FYERS redirect URI must be loopback, use the application's port ${this.options.config.apiPort ?? 3001}, and point to ${FYERS_CALLBACK_PATH}`);
    }
    this.options.config.fyersAppId = appId.trim();
    this.options.config.fyersRedirectUri = redirectUri.trim();
    await this.options.settings?.set(FYERS_APP_ID_SETTING, appId.trim());
    await this.options.settings?.set(FYERS_REDIRECT_URI_SETTING, redirectUri.trim());
  }

  async startAuth(): Promise<AuthStartResult> {
    return this.trackMutation(this.startAuthInternal());
  }

  private async startAuthInternal(): Promise<AuthStartResult> {
    if (this.lifecycleCloseCount > 0) throw new Error("FYERS credentials are being removed; try again shortly");
    if (!this.configured()) throw new Error("FYERS app ID and a valid loopback redirect URI are required");
    if (this.options.credentials.status().state !== "AVAILABLE") {
      throw new Error(this.options.credentials.status().reason ?? "Credential store unavailable");
    }
    if (!this.authStates) {
      throw new Error("FYERS auth state store is unavailable; cannot start OAuth flow safely");
    }
    const state = globalThis.crypto.randomUUID().replace(/-/g, "");
    const expiresAtMs = this.now().getTime() + STATE_TTL_MS;
    const stateHash = await sha256Hex(state);
    try {
      await this.authStates.create("FYERS", stateHash, expiresAtMs);
    } catch (error) {
      if (!isCatalogBusyError(error)) throw error;
      // Catalog refresh owns the write permit: keep the state in memory so
      // the login redirect can proceed instead of failing with 503. Peek
      // checks memory before the durable store; expiry is identical.
      this.pruneMemoryStates();
      this.memoryStates.set(stateHash, expiresAtMs);
    }
    const url = new URL(FYERS_AUTH_URL);
    url.searchParams.set("client_id", this.options.config.fyersAppId!);
    url.searchParams.set("redirect_uri", this.options.config.fyersRedirectUri!);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    return { authorizationUrl: url.toString(), state, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private pruneMemoryStates(): void {
    const nowMs = this.now().getTime();
    for (const [hash, expiresAtMs] of this.memoryStates) {
      if (expiresAtMs <= nowMs) this.memoryStates.delete(hash);
    }
    for (const [hash, expiresAtMs] of this.consumedStates) {
      if (expiresAtMs <= nowMs) this.consumedStates.delete(hash);
    }
    for (const [hash, expiresAtMs] of this.claimedStates) {
      if (expiresAtMs <= nowMs) this.claimedStates.delete(hash);
    }
  }

  /**
   * Non-consuming state check (mismatch, replay tombstone, or expiry -> false).
   * Reads only, so it works while a catalog refresh owns the write permit;
   * single-use is enforced by the tombstone plus the deferred durable consume.
   */
  async peekState(state: string | undefined): Promise<boolean> {
    if (!state) return false;
    if (!this.authStates) return false;
    const hash = await sha256Hex(state);
    this.pruneMemoryStates();
    if (this.consumedStates.has(hash)) return false;
    const memoryExpiry = this.memoryStates.get(hash);
    if (memoryExpiry !== undefined) return memoryExpiry > this.now().getTime();
    return this.authStates.peek("FYERS", hash);
  }

  private sleep(ms: number): Promise<void> {
    if (this.options.retrySleep) return this.options.retrySleep(ms);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      // Never keep the process alive solely for a deferred login retry.
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }

  private queueAuthPersist(unit: () => Promise<void>, generation: number = this.authGeneration): void {
    this.pendingAuthPersist = { unit, generation };
    // R4: deferred persistence is visible as PENDING until the flush lands.
    this.status = { ...this.status, persistenceState: "PENDING" };
    void this.flushAuthPersist();
  }

  /**
   * Cancel any deferred login persistence and wait for the in-flight flush
   * to settle. Called by remove() and the global credential-reset route
   * BEFORE credentials are deleted, so a retrying unit can never resurrect
   * removed credentials after the delete.
   */
  async cancelPendingAuthPersist(): Promise<void> {
    this.lifecycleCloseCount++;
    try {
      await this.cancelPendingAuthPersistLocked();
    } finally {
      this.lifecycleCloseCount = Math.max(0, this.lifecycleCloseCount - 1);
    }
  }

  private async cancelPendingAuthPersistLocked(): Promise<void> {
    // R2 lifecycle gate: admission already closed by the caller-visible
    // wrapper above; invalidate and await quiescence.
    this.authGeneration++;
    this.pendingAuthPersist = null;
    // Await until both flush and all exchanges are quiescent: an exchange
    // finishing during the await may queue a (stale-generation) unit and
    // start a flush, so re-read until neither is active. Stale units abort
    // on the generation check without writing.
    for (;;) {
      const inFlight = this.authPersistPromise;
      const exchanges = [...this.inFlightExchanges];
      const mutations = [...this.inFlightMutations];
      if (!inFlight && exchanges.length === 0 && mutations.length === 0) break;
      if (inFlight) {
        try { await inFlight; } catch {}
      }
      for (const exchange of exchanges) {
        try { await exchange; } catch {}
      }
      for (const mutation of mutations) {
        try { await mutation; } catch {}
      }
    }
  }

  /**
   * Run the pending login persistence unit, retrying catalog-busy failures
   * until the write permit frees (bounded). Idempotent units only: state
   * consume, credential/settings sets. Awaitable by tests via this method.
   */
  async flushAuthPersist(): Promise<void> {
    if (this.authPersistPromise) return this.authPersistPromise;
    const run = async (): Promise<void> => {
      while (this.pendingAuthPersist) {
        const pending = this.pendingAuthPersist;
        // Cancelled by remove()/reset: abort silently without touching
        // status (the canceller owns status and credential deletion).
        if (pending.generation !== this.authGeneration) {
          if (this.pendingAuthPersist === pending) this.pendingAuthPersist = null;
          return;
        }
        const unit = pending.unit;
        let persisted = false;
        for (let attempt = 0; attempt < AUTH_PERSIST_MAX_ATTEMPTS && !persisted; attempt++) {
          if (pending.generation !== this.authGeneration) return;
          try {
            await unit();
            persisted = true;
          } catch (error) {
            if (!isCatalogBusyError(error)) {
              if (this.pendingAuthPersist === pending) this.pendingAuthPersist = null;
              this.status = {
                ...this.status, authState: "ERROR", persistenceState: "FAILED",
                error: `FYERS login persistence failed: ${sanitizeError(error)}`,
                lastErrorAt: this.now().toISOString()
              };
              return;
            }
            await this.sleep(AUTH_PERSIST_RETRY_MS);
          }
        }
        if (!persisted) {
          if (this.pendingAuthPersist === pending) this.pendingAuthPersist = null;
          this.status = {
            ...this.status, authState: "ERROR", persistenceState: "FAILED",
            error: "FYERS login persistence timed out; please log in again",
            lastErrorAt: this.now().toISOString()
          };
          return;
        }
        if (this.pendingAuthPersist === pending) this.pendingAuthPersist = null;
        // R4: durable save landed — resolve PENDING to SAVED (only when no
        // newer unit is queued behind this one).
        if (!this.pendingAuthPersist && this.status.persistenceState === "PENDING") {
          this.status = { ...this.status, persistenceState: "SAVED" };
        }
      }
    };
    this.authPersistPromise = run().finally(() => { this.authPersistPromise = null; });
    return this.authPersistPromise;
  }

  async completeAuth(input: AuthCompleteInput): Promise<ProviderStatus> {
    // R2 lifecycle gate: refuse new callbacks while remove/reset runs.
    if (this.lifecycleCloseCount > 0) {
      this.status = { ...this.status, authState: "ERROR", error: "FYERS authentication is unavailable while credentials are being removed", lastErrorAt: this.now().toISOString() };
      return this.getStatus();
    }
    // Capture the lifecycle generation at callback start and register the
    // in-flight exchange in the operation SET so remove()/reset can
    // invalidate + await every exchange. A callback that finishes after
    // invalidation must never persist.
    const generationAtStart = this.authGeneration;
    let releaseExchange!: () => void;
    const exchangeDone = new Promise<void>((resolve) => { releaseExchange = resolve; });
    this.inFlightExchanges.add(exchangeDone);
    try {
      return await this.completeAuthInternal(input, generationAtStart);
    } finally {
      releaseExchange();
      this.inFlightExchanges.delete(exchangeDone);
    }
  }

  private async completeAuthInternal(input: AuthCompleteInput, generationAtStart: number): Promise<ProviderStatus> {
    const stateHash = input.state ? await sha256Hex(input.state) : null;
    if (!stateHash) {
      this.status = { ...this.status, authState: "ERROR", error: "FYERS state mismatch, replay or expiry", lastErrorAt: this.now().toISOString() };
      return this.getStatus();
    }
    // R2 atomic claim: checked-and-added synchronously right after hashing,
    // BEFORE the peek await, so two concurrent callbacks with the same
    // state cannot both proceed. The loser is rejected as a replay.
    this.pruneMemoryStates();
    if (this.claimedStates.has(stateHash) || this.consumedStates.has(stateHash)) {
      this.status = { ...this.status, authState: "ERROR", error: "FYERS state mismatch, replay or expiry", lastErrorAt: this.now().toISOString() };
      return this.getStatus();
    }
    this.claimedStates.set(stateHash, this.now().getTime() + STATE_TTL_MS);
    if (!(await this.peekState(input.state))) {
      this.status = { ...this.status, authState: "ERROR", error: "FYERS state mismatch, replay or expiry", lastErrorAt: this.now().toISOString() };
      return this.getStatus();
    }
    // Single-use from here: tombstone immediately so replays are rejected
    // in-process even before the durable consume persists. The consume
    // itself is part of the (possibly deferred) persistence unit below.
    this.consumedStates.set(stateHash, this.now().getTime() + STATE_TTL_MS);
    const consumeState = async (): Promise<void> => {
      if (this.memoryStates.has(stateHash)) {
        this.memoryStates.delete(stateHash);
        return;
      }
      const consumed = await this.authStates?.consume("FYERS", stateHash);
      // Idempotent consume (R2): false is success when THIS operation already
      // consumed the row on an earlier attempt (retry after partial persist);
      // it is a failure only when another caller claimed the state. The
      // synchronous claim above guarantees this operation is the sole
      // claimant in-process, so a false here means our own earlier attempt
      // (or expiry cleanup) already removed it — never a foreign claim.
      void consumed;
    };
    if (input.error) {
      if (generationAtStart === this.authGeneration) this.queueAuthPersist(consumeState, generationAtStart);
      this.status = { ...this.status, authState: "ERROR", error: `FYERS authorization failed: ${sanitizeError(input.error)}`, lastErrorAt: this.now().toISOString() };
      return this.getStatus();
    }
    if (!input.code) {
      if (generationAtStart === this.authGeneration) this.queueAuthPersist(consumeState, generationAtStart);
      this.status = { ...this.status, authState: "ERROR", error: "FYERS authorization code missing", lastErrorAt: this.now().toISOString() };
      return this.getStatus();
    }
    let exchangeSucceeded = false;
    try {
      // Prefer a candidate secret; fall back to the current one. The current secret is not replaced until success.
      const candidate = await this.options.credentials.get("FYERS", FYERS_CANDIDATE_SECRET_CREDENTIAL);
      const appSecret = candidate ?? await this.options.credentials.get("FYERS", FYERS_APP_SECRET_CREDENTIAL);
      if (!appSecret) throw new Error("FYERS app secret is not configured");
      const appIdHash = await sha256Hex(`${this.options.config.fyersAppId}:${appSecret}`);
      const init: RequestInit = {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ grant_type: "authorization_code", appIdHash, code: input.code })
      };
      // Single-use authorization code: never retry this exchange.
      const response = await this.fetchImpl(FYERS_TOKEN_URL, init, this.timeoutMs);
      let payload: any;
      try {
        payload = await response.json();
      } catch {
        if (generationAtStart === this.authGeneration) this.queueAuthPersist(consumeState, generationAtStart);
        this.status = { ...this.status, authState: "ERROR", error: "FYERS token exchange returned a malformed response", lastErrorAt: this.now().toISOString() };
        return this.getStatus();
      }
      if (!response.ok || payload?.s !== "ok" || payload?.code !== 200 || typeof payload?.access_token !== "string" || !payload.access_token.trim()) {
        if (generationAtStart === this.authGeneration) this.queueAuthPersist(consumeState, generationAtStart);
        const code = payload?.code;
        const safeCode = typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
        const detail = sanitizeError(payload?.message ?? `HTTP ${response.status}`);
        this.status = {
          ...this.status,
          authState: code === -429 || response.status === 429 ? "DEGRADED" : "ERROR",
          error: safeCode !== undefined
            ? `FYERS token exchange failed (code ${safeCode}: ${detail})`
            : `FYERS token exchange failed (${detail})`,
          lastErrorAt: this.now().toISOString()
        };
        return this.getStatus();
      }
      // Success: persist consume + candidate promotion + token + expiry as
      // one idempotent unit. Tried synchronously; on catalog-busy (refresh
      // owns the write permit) it retries in the background instead of
      // failing the already-completed login. The exchange above is never
      // retried: the authorization code is single-use.
      exchangeSucceeded = true;
      if (generationAtStart !== this.authGeneration) {
        // remove()/reset invalidated this login while the exchange was in
        // flight: never persist or queue credentials for a stale callback.
        return this.getStatus();
      }
      this.tokenExpiresAt = nextIstExpiry(this.now()).toISOString();
      const persist = async (): Promise<void> => {
        await consumeState();
        if (candidate) {
          await this.options.credentials.set("FYERS", FYERS_APP_SECRET_CREDENTIAL, candidate);
          await this.options.credentials.delete("FYERS", FYERS_CANDIDATE_SECRET_CREDENTIAL);
        }
        await this.options.credentials.set("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL, payload.access_token);
        await this.options.settings?.set(FYERS_EXPIRY_SETTING, this.tokenExpiresAt!);
      };
      let persistedNow = false;
      try {
        await persist();
        persistedNow = true;
      } catch (error) {
        if (!isCatalogBusyError(error)) throw error;
        this.queueAuthPersist(persist, generationAtStart);
      }
      this.status = {
        ...this.status,
        authState: "AUTHENTICATED",
        // R4: SAVED only when the synchronous persist landed; PENDING while deferred.
        persistenceState: persistedNow ? "SAVED" : "PENDING",
        validatedAt: this.now().toISOString(),
        expiresAt: this.tokenExpiresAt,
        expiryKnown: true,
        error: null,
        lastErrorAt: null,
        restrictions: withoutValidationAdvisory(this.status.restrictions)
      };
      return this.getStatus();
    } catch (error) {
      if (generationAtStart === this.authGeneration) this.queueAuthPersist(consumeState, generationAtStart);
      this.status = {
        ...this.status, authState: "ERROR",
        // R4 P3: a failed synchronous persist is FAILED, not left PENDING.
        ...(exchangeSucceeded ? { persistenceState: "FAILED" as const } : {}),
        error: exchangeSucceeded
          ? `FYERS login persistence failed: ${sanitizeError(error)}`
          : `FYERS token exchange failed: ${sanitizeError(error)}`,
        lastErrorAt: this.now().toISOString()
      };
      return this.getStatus();
    }
  }

  /** Store a candidate secret; it replaces the working secret only after successful authentication. */
  async setAppSecret(secret: string): Promise<void> {
    return this.trackMutation(this.setAppSecretInternal(secret));
  }

  private async setAppSecretInternal(secret: string): Promise<void> {
    if (this.lifecycleCloseCount > 0) throw new Error("FYERS credentials are being removed; try again shortly");
    if (!this.configured()) throw new Error("FYERS app ID and a valid loopback redirect URI are required");
    if (this.options.credentials.status().state !== "AVAILABLE") throw new Error("Credential store unavailable");
    if (!secret.trim()) throw new Error("FYERS app secret must not be empty");
    await this.options.credentials.set("FYERS", FYERS_CANDIDATE_SECRET_CREDENTIAL, secret.trim());
    this.status = { ...this.status, authState: "AUTH_REQUIRED", error: null, lastErrorAt: null };
  }

  async validate(): Promise<ProviderStatus> {
    return this.trackMutation(this.validateInternal());
  }

  private async validateInternal(): Promise<ProviderStatus> {
    const generationAtStart = this.authGeneration;
    if (!this.options.config.enabled) {
      this.status = { ...this.status, authState: "DISABLED", error: null };
      return this.getStatus();
    }
    if (this.options.credentials.status().state === "UNAVAILABLE") {
      this.status = { ...this.status, authState: "CREDENTIALS_UNAVAILABLE", error: this.options.credentials.status().reason ?? "Credential store unavailable" };
      return this.getStatus();
    }
    if (!this.configured()) {
      this.status = { ...this.status, authState: "NOT_CONFIGURED", error: null };
      return this.getStatus();
    }
    const token = await this.options.credentials.get("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL);
    // Stale validation (remove/reset ran during the credential read): never
    // overwrite current status with a pre-removal verdict (any branch).
    if (generationAtStart !== this.authGeneration) return this.getStatus();
    if (!token) {
      this.status = { ...this.status, authState: "AUTH_REQUIRED", error: null, validatedAt: null };
      return this.getStatus();
    }
    // Use the persisted expiry when known; never recalculate a next-day expiry over it.
    const expiry = new Date(this.tokenExpiresAt ?? nextIstExpiry(this.now()).toISOString());
    if (this.now().getTime() >= expiry.getTime()) {
      this.status = { ...this.status, authState: "EXPIRED", expiresAt: expiry.toISOString(), expiryKnown: true, validatedAt: null, error: "FYERS access token expired (daily 06:30 IST)" };
      return this.getStatus();
    }
    try {
      const init: RequestInit = {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `${this.options.config.fyersAppId}:${token}` }
      };
      const response = this.options.retry === false
        ? await this.fetchImpl(FYERS_PROFILE_URL, init, this.timeoutMs)
        : await fetchWithRetry(this.fetchImpl, FYERS_PROFILE_URL, init, this.timeoutMs, {
            sleep: this.options.retrySleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
          });
      // Stale validation (remove/reset ran during the network call): never
      // overwrite the removal's status with a pre-removal verdict.
      if (generationAtStart !== this.authGeneration) return this.getStatus();
      if (response.ok) {
        let payload: any;
        try {
          payload = await response.json();
        } catch {
          this.status = { ...this.status, authState: "ERROR", error: "FYERS validation returned a malformed response", lastErrorAt: this.now().toISOString() };
          return this.getStatus();
        }
        if (payload?.s !== "ok" || payload?.code !== 200 || typeof payload?.data !== "object" || payload.data === null) {
          this.status = { ...this.status, authState: "ERROR", error: "FYERS validation returned an unexpected response shape", lastErrorAt: this.now().toISOString() };
          return this.getStatus();
        }
        // Discard the profile payload entirely; store only validation metadata.
        this.status = {
          ...this.status,
          authState: "AUTHENTICATED",
          validatedAt: this.now().toISOString(),
          expiresAt: expiry.toISOString(),
          expiryKnown: true,
          error: null,
          lastErrorAt: null,
          restrictions: withoutValidationAdvisory(this.status.restrictions),
          capabilities: [
            { name: "market_data", state: "UNKNOWN", source: "DOCUMENTATION" },
            { name: "historical_data", state: "UNKNOWN", source: "DOCUMENTATION" }
          ],
          limits: [
            { name: "data_api_per_second", value: 5, state: "UNKNOWN", source: "DOCUMENTATION", publishedAt: "2026-10-16", note: "Standard-plan documentation figure, not verified account limit" }
          ]
        };
        return this.getStatus();
      }
      const payload = (await response.json().catch(() => ({}))) as any;
      const code = payload?.code;
      // Official mapping: -8/-15/-16/-17 (and 401) = expired/invalid token;
      // HTTP 403 = permission error (valid token, missing permission) —
      // never report a permission problem as EXPIRED.
      const authFailure = [-8, -15, -16, -17].includes(code) || response.status === 401;
      const permissionFailure = response.status === 403;
      this.status = {
        ...this.status,
        authState: authFailure ? "EXPIRED" : code === -429 || response.status === 429 ? "DEGRADED" : "ERROR",
        error: permissionFailure
          ? "FYERS validation failed: permission denied (403) — the app may lack the required permission template (Basic for profile; Market Data for historical/quotes/depth)"
          : `FYERS validation failed (${sanitizeError(payload?.message ?? `HTTP ${response.status}`)})`,
        lastErrorAt: this.now().toISOString()
      };
      return this.getStatus();
    } catch (error) {
      if (generationAtStart !== this.authGeneration) return this.getStatus();
      this.status = { ...this.status, authState: "ERROR", error: `FYERS validation failed: ${sanitizeError(error)}`, lastErrorAt: this.now().toISOString() };
      return this.getStatus();
    }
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

  /**
   * R5: clear local auth state after a global credential reset. Holds the
   * lifecycle gate across cancel + clears so no login can slip in between.
   */
  async resetLocalState(): Promise<void> {
    this.lifecycleCloseCount++;
    try {
      await this.cancelPendingAuthPersistLocked();
      await this.authStates?.deleteAll("FYERS");
      await this.options.settings?.delete(FYERS_EXPIRY_SETTING);
      this.memoryStates.clear();
      this.consumedStates.clear();
      this.claimedStates.clear();
      this.tokenExpiresAt = null;
      this.status = {
        ...emptyProviderStatus("FYERS", this.options.config.enabled),
        authState: this.options.config.enabled ? "AUTH_REQUIRED" : "DISABLED"
      };
    } finally {
      this.lifecycleCloseCount = Math.max(0, this.lifecycleCloseCount - 1);
    }
  }

  async remove(): Promise<void> {
    // R3 order, gate held across the WHOLE removal: (1) close admission,
    // bump generation, await quiescence; (2) remote logout OUTSIDE any DB
    // scope, reading the token only after cancellation (a just-exchanged
    // token is now visible); (3) local deletes (internally scoped);
    // (4) reopen admission only at the end.
    this.lifecycleCloseCount++;
    try {
      await this.removeLocked();
    } finally {
      this.lifecycleCloseCount = Math.max(0, this.lifecycleCloseCount - 1);
    }
  }

  private async removeLocked(): Promise<void> {
    await this.cancelPendingAuthPersistLocked();
    const token = await this.options.credentials.get("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL).catch(() => null);
    let remoteRevoked: boolean | null = null;
    if (token && this.options.config.fyersAppId) {
      try {
        const response = await this.fetchImpl(FYERS_LOGOUT_URL, {
          method: "POST",
          headers: { Accept: "application/json", Authorization: `${this.options.config.fyersAppId}:${token}` }
        }, this.timeoutMs);
        // Official logout returns {s, code, message}: require s==="ok" too.
        const logoutPayload = await response.json().catch(() => null) as { s?: unknown } | null;
        remoteRevoked = response.ok && logoutPayload?.s === "ok";
      } catch {
        remoteRevoked = false;
      }
    }
    await this.options.credentials.delete("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL);
    await this.options.credentials.delete("FYERS", FYERS_APP_SECRET_CREDENTIAL);
    await this.options.credentials.delete("FYERS", FYERS_CANDIDATE_SECRET_CREDENTIAL);
    await this.options.settings?.delete(FYERS_EXPIRY_SETTING);
    await this.authStates?.deleteAll("FYERS");
    this.memoryStates.clear();
    this.consumedStates.clear();
    this.claimedStates.clear();
    this.tokenExpiresAt = null;
    this.status = {
      ...emptyProviderStatus("FYERS", this.options.config.enabled),
      authState: this.options.config.enabled ? "AUTH_REQUIRED" : "DISABLED",
      // Applied after the reset so the revocation outcome survives in status.
      ...(remoteRevoked === false
        ? { restrictions: ["FYERS remote logout was not confirmed; local credentials removed"] }
        : {})
    };
  }
}

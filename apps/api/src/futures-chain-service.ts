import type {
  CanonicalInstrument,
  CredentialStore,
  ProviderId,
  ProviderSettings
} from "@markethub/contracts";
import { UPSTOX_TOKEN_CREDENTIAL } from "@markethub/broker-upstox";
import {
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING
} from "@markethub/broker-fyers";
import {
  fetchWithRetry,
  hasMappingExchangeMismatch,
  sanitizeError,
  type CatalogRepository,
  type FetchLike,
  isDerivativeUnderlyingInProductScope
} from "@markethub/market-core";
import { UPSTOX_QUOTE_BATCH_LIMIT } from "./on-demand-quote-service";

/**
 * WP5G — futures-chain read service (plan §4.8 / §7.10, row 10).
 *
 * Two deliberately asymmetric provider paths produce ONE minimal canonical
 * futures-contract shape with honest attribution:
 *
 * - FYERS uses its documented native `GET /data/futures-chain?symbol=...`
 *   endpoint. The response contains an underlying entry (empty `expiry`)
 *   followed by currently available contracts (`symbol`, `fyToken`, `lp`,
 *   `ch`, `chp`, `expiry` epoch seconds, `volume`). Each contract is attributed
 *   `derivation: "NATIVE_ENDPOINT"`.
 *
 * - Upstox has NO dedicated futures-chain REST endpoint in the documented API
 *   families. Its chain is DERIVED from futures rows imported into the canonical
 *   catalogue by WP5I (§7.9) — live JSON `FUT` rows (legacy `FUTIDX`/`FUTSTK`
 *   aliases also accepted by the importer) — with live fields obtained from Full
 *   Market Quotes V3 (≤500 instrument keys per request). Every contract is
 *   attributed `derivation: "DERIVED_FROM_CATALOGUE"` and the result carries an
 *   explicit note. No native-Upstox-chain endpoint is claimed anywhere.
 *
 * Invariants (plan §4.8 / §7.10 / §15 / §16):
 * - No OI, Greeks, IV or any other computed field exists in the output shape.
 *   A field absent from the provider is `null`, never zero-filled or derived.
 * - Expired contracts are NOT returned as current chain contracts. They are
 *   routed to an honest `expired` notice that points at the expiry-date flow.
 * - Credentials are read at request time (§7.2.1) from the encrypted store and
 *   non-secret settings; a rotated token is observed on the next call. No
 *   credential value is placed in an error, log, URL or fixture.
 * - Wired into production composition via `createM5ReadServices({ mode: "live" })`
 *   in `apps/api/src/index.ts` (Stage G standing activation) and called by the
 *   futures-chain routes and MCP tools.
 */

// --- Documented provider endpoints / limits ---

const FYERS_FUTURES_CHAIN_URL = "https://api-t1.fyers.in/data/futures-chain";
const UPSTOX_QUOTES_URL = "https://api.upstox.com/v3/market-quote/quotes";

/** India Standard Time offset used for epoch -> Indian calendar-date conversion. */
const IST_OFFSET_SECONDS = 5 * 3600 + 30 * 60; // 19800

export const FYERS_FUTURES_CHAIN_NOTE =
  "FYERS native futures-chain endpoint; only currently available contracts are returned; expired contracts use the expiry-date flow.";
export const UPSTOX_FUTURES_DERIVATION_NOTE =
  "Derived from the Upstox instrument master (FUT rows, legacy FUTIDX/FUTSTK also accepted, imported by WP5I) plus Full Market Quotes V3. Upstox has no dedicated futures-chain REST endpoint; this is not a native chain.";

// --- Public request / result shapes ---

export type FuturesDerivation = "NATIVE_ENDPOINT" | "DERIVED_FROM_CATALOGUE";

export interface FuturesChainRequest {
  provider: ProviderId;
  /**
   * Provider-native underlying symbol (FYERS `NSE:NIFTY50-INDEX` /
   * `BSE:SENSEX-INDEX`; Upstox underlying `instrument_key`) or, when
   * `underlyingIsCanonicalId` is true, a canonical instrument id.
   */
  underlying: string;
  /** Set true when `underlying` is a canonical id. Default false (native identifier). */
  underlyingIsCanonicalId?: boolean;
  /** Optional exact expiry filter (`YYYY-MM-DD`). Non-matching rows are omitted. */
  expiryDate?: string;
}

/**
 * Minimal canonical futures contract. Deliberately contains NO open interest,
 * Greeks, IV or any other computed field — those are never fabricated here.
 */
export interface FuturesChainContract {
  provider: ProviderId;
  derivation: FuturesDerivation;
  /** Canonical catalogue id when resolved, otherwise `null` (never invented). */
  canonicalId: string | null;
  /** Provider-native contract identifier (Upstox `instrument_key` / FYERS `symbol`). */
  nativeIdentifier: string;
  /** FYERS `fyToken`; `null` for Upstox or when the provider omitted it. */
  fyToken: string | null;
  /** Source-driven `YYYY-MM-DD` (catalogue expiry or converted provider epoch). */
  expiryDate: string | null;
  /** Raw provider expiry epoch in seconds when supplied, otherwise `null`. */
  expiryEpoch: number | null;
  ltp: number | null;
  change: number | null;
  changePercent: number | null;
  volume: number | null;
}

/** The underlying entry returned by the FYERS chain (empty expiry). */
export interface FuturesChainUnderlying {
  provider: ProviderId;
  derivation: FuturesDerivation;
  canonicalId: string | null;
  nativeIdentifier: string;
  fyToken: string | null;
  /** Always `null`: the provider returns the underlying with an empty expiry. */
  expiryDate: null;
  ltp: number | null;
  change: number | null;
  changePercent: number | null;
  volume: number | null;
}

/** Honest handling of a contract that is no longer currently available. */
export interface ExpiredFuturesNotice {
  provider: ProviderId;
  canonicalId: string | null;
  nativeIdentifier: string;
  expiryDate: string | null;
  reason: "EXPIRED_ROUTED_TO_EXPIRY_DATE_FLOW";
  note: string;
}

/**
 * Honest handling of an imported futures row that cannot be quoted because it
 * has no active UPSTOX mapping of its own, or because its active UPSTOX mapping
 * declares an exchange that does not match the canonical instrument exchange.
 * The canonical id is surfaced for diagnosis only — it is NOT a provider-native
 * identifier and is never emitted as one (no canonical id may masquerade as
 * `nativeIdentifier`).
 */
export interface UnmappedFuturesNotice {
  provider: ProviderId;
  /** Canonical catalogue id (diagnostic only; NOT a provider-native identifier). */
  canonicalId: string;
  expiryDate: string | null;
  reason: "UPSTOX_FUTURE_UNMAPPED";
  note: string;
}

/**
 * Honest handling of a contract whose expiry is present but invalid/malformed
 * and cannot be converted to a source-driven calendar date. The contract is
 * excluded from the current chain rather than returned with a fabricated or
 * null-as-current expiry.
 */
export interface InvalidFuturesNotice {
  provider: ProviderId;
  canonicalId: string | null;
  nativeIdentifier: string;
  /** Raw provider expiry value as received (epoch seconds/string), when safe to echo. */
  rawExpiry: unknown;
  reason: "INVALID_EXPIRY";
  note: string;
}

export interface FuturesChainResult {
  provider: ProviderId;
  underlyingSymbol: string;
  derivation: FuturesDerivation;
  /** Explicit, human-readable derivation/attribution note. */
  notes: string;
  underlying: FuturesChainUnderlying | null;
  contracts: FuturesChainContract[];
  expired: ExpiredFuturesNotice[];
  /** Imported futures rows that could not be quoted (no active UPSTOX mapping). */
  unmapped: UnmappedFuturesNotice[];
  /** Contracts excluded because their expiry was present but invalid/malformed. */
  invalid: InvalidFuturesNotice[];
  receivedAtMs: number;
}

export interface FuturesChainServiceOptions {
  credentials: CredentialStore;
  /** Non-secret FYERS settings (app id, persisted token expiry). */
  settings?: ProviderSettings;
  /** Required for Upstox derivation; optional canonical-id enrichment for FYERS. */
  catalog?: CatalogRepository;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

// --- Small pure helpers ---

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copy a finite number only. Empty string / null / absent stays `null` (no zero-fill). */
function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Only echo a short, safe provider status token. */
function safeStatus(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z_]{1,32}$/.test(value) ? value : undefined;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Convert a documented 10-digit epoch-SECONDS value to the Indian calendar date
 * (`YYYY-MM-DD`). The +05:30 offset is applied so an expiry stamped at the
 * start of the Indian trading day is not shifted to the previous UTC date.
 * Empty / malformed / implausible values return `null` — never a guessed date.
 */
export function epochSecondsToIsoDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const seconds =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 9999999999) return null;
  return new Date((seconds + IST_OFFSET_SECONDS) * 1000).toISOString().slice(0, 10);
}

/** Raw epoch seconds when the provider supplied a valid value, else `null`. */
function epochSeconds(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const seconds =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 9999999999 ? seconds : null;
}

/** Upstox response keys may use `:` where the request used `|` (or vice versa). */
function lookupUpstox(data: Record<string, any>, key: string): Record<string, any> | null {
  const candidates = [key, key.replace("|", ":"), key.replace(":", "|")];
  for (const candidate of candidates) {
    if (isRecord(data[candidate])) return data[candidate];
  }
  return null;
}

function expiredNotice(
  provider: ProviderId,
  canonicalId: string | null,
  nativeIdentifier: string,
  expiryDate: string | null
): ExpiredFuturesNotice {
  return {
    provider,
    canonicalId,
    nativeIdentifier,
    expiryDate,
    reason: "EXPIRED_ROUTED_TO_EXPIRY_DATE_FLOW",
    note: "Expired contracts are not part of the current chain; use the provider expiry-date historical flow."
  };
}

function unmappedNotice(
  provider: ProviderId,
  canonicalId: string,
  expiryDate: string | null,
  note?: string
): UnmappedFuturesNotice {
  return {
    provider,
    canonicalId,
    expiryDate,
    reason: "UPSTOX_FUTURE_UNMAPPED",
    note:
      note ??
      "This imported futures row has no active UPSTOX mapping and cannot be quoted; it is excluded from the current chain."
  };
}

function invalidExpiryNotice(
  provider: ProviderId,
  canonicalId: string | null,
  nativeIdentifier: string,
  rawExpiry: unknown
): InvalidFuturesNotice {
  return {
    provider,
    canonicalId,
    nativeIdentifier,
    rawExpiry,
    reason: "INVALID_EXPIRY",
    note: "Contract excluded from the current chain because its expiry is present but invalid/malformed; expiry was not fabricated."
  };
}

/**
 * Validate that a canonical instrument is an eligible futures-chain underlying.
 * Rejects derivative contracts, inactive instruments, and out-of-scope
 * underlyings before any credential read or network call. Errors are value-free.
 */
function validateEligibleUnderlying(instrument: CanonicalInstrument): void {
  if (instrument.instrumentCategory !== "INDEX" && instrument.instrumentCategory !== "EQUITY") {
    throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: underlying must be an INDEX or EQUITY instrument");
  }
  if (instrument.tradingStatus !== "ACTIVE") {
    throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: underlying instrument is not active");
  }
  const scopeCategory = instrument.instrumentCategory === "INDEX" ? "INDEX_FUTURE" : "STOCK_FUTURE";
  if (!isDerivativeUnderlyingInProductScope(scopeCategory, instrument.exchange, instrument.canonicalSymbol)) {
    throw new Error("FUTURES_UNDERLYING_OUT_OF_SCOPE: underlying is outside approved product scope");
  }
}

// --- The service ---

export class FuturesChainService {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly options: FuturesChainServiceOptions) {
    this.fetchImpl = options.fetchImpl ?? defaultFetchWithTimeout;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.now = options.now ?? (() => Date.now());
  }

  /** Read a futures chain for one provider and underlying. Never mutates state. */
  async read(request: FuturesChainRequest): Promise<FuturesChainResult> {
    if (!request || (request.provider !== "UPSTOX" && request.provider !== "FYERS")) {
      throw new Error("FUTURES_UNSUPPORTED_PROVIDER: provider must be UPSTOX or FYERS");
    }
    const receivedAtMs = this.now();
    return request.provider === "FYERS"
      ? this.readFyers(request, receivedAtMs)
      : this.readUpstox(request, receivedAtMs);
  }

  // --- FYERS: native endpoint ---

  private async readFyers(request: FuturesChainRequest, receivedAtMs: number): Promise<FuturesChainResult> {
    let trimmed: string;
    if (request.underlyingIsCanonicalId === true) {
      const raw = request.underlying;
      if (typeof raw !== "string" || raw.trim() === "") {
        throw new Error("FUTURES_INVALID_SYMBOL: missing underlying symbol");
      }
      const canonicalId = raw.trim();
      const catalog = this.options.catalog;
      if (!catalog) {
        throw new Error("FYERS_UNDERLYING_NOT_FOUND: no catalogue available to resolve canonical id");
      }
      const mappings = await catalog.listMappingsByCanonicalId(canonicalId);
      const fyersMapping = mappings.find((m) => m.provider === "FYERS" && m.status === "ACTIVE");
      if (!fyersMapping) {
        throw new Error("FYERS_UNDERLYING_NOT_FOUND: no active FYERS mapping for canonical id");
      }
      const native = fyersMapping.nativeIdentifier;
      if (typeof native !== "string" || native.trim() === "") {
        throw new Error("FYERS_UNDERLYING_NOT_FOUND: no active FYERS mapping for canonical id");
      }
      trimmed = native.trim();
      const instrument = await catalog.getInstrumentByCanonicalId(canonicalId);
      if (!instrument) {
        throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: underlying instrument not found in catalogue");
      }
      if (hasMappingExchangeMismatch(fyersMapping.exchange, instrument.exchange)) {
        throw new Error("FUTURES_MAPPING_EXCHANGE_MISMATCH: mapping exchange does not match instrument exchange");
      }
      validateEligibleUnderlying(instrument);
      // Resolved native symbol must still be an in-scope NSE/BSE underlying.
      if (!/^(NSE|BSE):.+$/.test(trimmed)) {
        throw new Error("FYERS_INVALID_SYMBOL: symbol must be an NSE/BSE underlying symbol");
      }
    } else {
      const symbol = request.underlying;
      if (typeof symbol !== "string" || symbol.trim() === "") {
        throw new Error("FUTURES_INVALID_SYMBOL: missing underlying symbol");
      }
      trimmed = symbol.trim();
      // Documented examples are NSE:*-INDEX / NSE:*-EQ / BSE:*-INDEX. MCX futures
      // symbols are also documented by FYERS, but MCX is out of MarketHubTS product
      // scope, so they are rejected here along with other non-NSE/BSE symbols.
      // Reject a clearly invalid symbol locally before any credential read or network call.
      if (!/^(NSE|BSE):.+$/.test(trimmed)) {
        throw new Error("FYERS_INVALID_SYMBOL: symbol must be an NSE/BSE underlying symbol");
      }
      const catalog = this.options.catalog;
      if (!catalog) {
        throw new Error("FUTURES_UNDERLYING_NOT_FOUND: no catalogue available to resolve native symbol");
      }
      const mapping = await catalog.getCurrentMapping("FYERS", trimmed);
      if (!mapping) {
        throw new Error("FUTURES_UNDERLYING_NOT_FOUND: no active mapping for native symbol");
      }
      if (mapping.status !== "ACTIVE") {
        throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: mapping is not active");
      }
      const instrument = await catalog.getInstrumentByCanonicalId(mapping.canonicalId);
      if (!instrument) {
        throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: underlying instrument not found in catalogue");
      }
      if (hasMappingExchangeMismatch(mapping.exchange, instrument.exchange)) {
        throw new Error("FUTURES_MAPPING_EXCHANGE_MISMATCH: mapping exchange does not match instrument exchange");
      }
      validateEligibleUnderlying(instrument);
    }

    // Request-time credential retrieval (§7.2.1): never freeze a token in a
    // constructor. Read app id, access token and known expiry together so a
    // rotation is observed atomically for this request.
    const [appId, accessToken, expiryRaw] = await Promise.all([
      this.options.settings?.get(FYERS_APP_ID_SETTING) ?? Promise.resolve(null),
      this.options.credentials.get("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL),
      this.options.settings?.get(FYERS_EXPIRY_SETTING) ?? Promise.resolve(null)
    ]);
    if (typeof appId !== "string" || appId.trim() === "") {
      throw new Error("FYERS_AUTH_REQUIRED: no current app_id available");
    }
    if (typeof accessToken !== "string" || accessToken.trim() === "") {
      throw new Error("FYERS_AUTH_REQUIRED: no current access_token available");
    }
    // Daily 06:30 IST expiry: only a KNOWN persisted expiry is authoritative.
    if (typeof expiryRaw === "string" && expiryRaw.trim() !== "") {
      const expiryMs = Date.parse(expiryRaw);
      if (Number.isFinite(expiryMs) && this.now() >= expiryMs) {
        throw new Error("FYERS_TOKEN_EXPIRED: access token expired; re-authentication required");
      }
    }
    const authorization = `${appId.trim()}:${accessToken.trim()}`;

    const url = `${FYERS_FUTURES_CHAIN_URL}?symbol=${encodeURIComponent(trimmed)}`;
    const response = await this.fetch(url, authorization, "FYERS_FUTURES");
    if (!response.ok) throw new Error(`FYERS_FUTURES_HTTP_ERROR: status ${response.status}`);

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error("FYERS_FUTURES_MALFORMED_RESPONSE: response body is not JSON");
    }
    if (!isRecord(body)) throw new Error("FYERS_FUTURES_MALFORMED_RESPONSE");
    const status = typeof body.s === "string" ? body.s : "";
    if (status !== "ok") {
      throw new Error(`FYERS_FUTURES_PROVIDER_ERROR: status ${safeStatus(status) ?? "error"}`);
    }
    // The documented futures-chain envelope uses `data` (unlike the quotes
    // endpoint's `d`). Never accept a second shape silently.
    if (!Array.isArray(body.data)) throw new Error("FYERS_FUTURES_MALFORMED_RESPONSE: missing data array");

    const today = this.todayIso();
    const underlyingEntry = body.data.find(
      (entry) => isRecord(entry) && (entry.expiry === "" || entry.expiry === undefined || entry.expiry === null)
    );

    const underlying: FuturesChainUnderlying | null = underlyingEntry
      ? {
          provider: "FYERS",
          derivation: "NATIVE_ENDPOINT",
          canonicalId: await this.resolveCanonicalId("FYERS", trimmed),
          nativeIdentifier: trimmed,
          fyToken: typeof underlyingEntry.fyToken === "string" ? underlyingEntry.fyToken : null,
          expiryDate: null,
          ltp: num(underlyingEntry.lp),
          change: num(underlyingEntry.ch),
          changePercent: num(underlyingEntry.chp),
          volume: num(underlyingEntry.volume)
        }
      : null;

    const contracts: FuturesChainContract[] = [];
    const expired: ExpiredFuturesNotice[] = [];
    const invalid: InvalidFuturesNotice[] = [];
    for (const entry of body.data) {
      if (!isRecord(entry)) continue;
      const nativeIdentifier = typeof entry.symbol === "string" ? entry.symbol : "";
      if (nativeIdentifier === "") continue;
      // The underlying entry (empty expiry) is not a contract.
      if (entry.expiry === "" || entry.expiry === undefined || entry.expiry === null) continue;

      const expiryDate = epochSecondsToIsoDate(entry.expiry);
      const canonicalId = await this.resolveCanonicalId("FYERS", nativeIdentifier);
      if (expiryDate === null) {
        invalid.push(invalidExpiryNotice("FYERS", canonicalId, nativeIdentifier, entry.expiry));
        continue;
      }
      if (request.expiryDate !== undefined && expiryDate !== request.expiryDate) continue;
      if (expiryDate < today) {
        expired.push(expiredNotice("FYERS", canonicalId, nativeIdentifier, expiryDate));
        continue;
      }
      contracts.push({
        provider: "FYERS",
        derivation: "NATIVE_ENDPOINT",
        canonicalId,
        nativeIdentifier,
        fyToken: typeof entry.fyToken === "string" ? entry.fyToken : null,
        expiryDate,
        expiryEpoch: epochSeconds(entry.expiry),
        ltp: num(entry.lp),
        change: num(entry.ch),
        changePercent: num(entry.chp),
        volume: num(entry.volume)
      });
    }

    return {
      provider: "FYERS",
      underlyingSymbol: trimmed,
      derivation: "NATIVE_ENDPOINT",
      notes: FYERS_FUTURES_CHAIN_NOTE,
      underlying,
      contracts,
      expired,
      unmapped: [],
      invalid,
      receivedAtMs
    };
  }

  // --- Upstox: derivation from WP5I-imported catalogue rows + V3 quotes ---

  private async readUpstox(request: FuturesChainRequest, receivedAtMs: number): Promise<FuturesChainResult> {
    const underlying = request.underlying;
    if (typeof underlying !== "string" || underlying.trim() === "") {
      throw new Error("FUTURES_INVALID_SYMBOL: missing underlying symbol");
    }
    const trimmed = underlying.trim();
    const catalog = this.options.catalog;
    if (!catalog) {
      throw new Error("UPSTOX_FUTURES_NOT_AVAILABLE: no catalogue available for derivation");
    }

    // Resolve the underlying canonical id strictly through the catalogue. Never
    // guess an underlying from a display name or a symbol substring.
    let underlyingCanonicalId: string | null = null;
    if (request.underlyingIsCanonicalId) {
      const instrument = await catalog.getInstrumentByCanonicalId(trimmed);
      if (!instrument) {
        throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: underlying instrument not found in catalogue");
      }
      validateEligibleUnderlying(instrument);
      underlyingCanonicalId = instrument.canonicalId;
    } else {
      const mapping = await catalog.getCurrentMapping("UPSTOX", trimmed);
      if (!mapping) {
        throw new Error("FUTURES_UNDERLYING_NOT_FOUND: no active mapping for native symbol");
      }
      if (mapping.status !== "ACTIVE") {
        throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: mapping is not active");
      }
      underlyingCanonicalId = mapping.canonicalId;
      const instrument = await catalog.getInstrumentByCanonicalId(underlyingCanonicalId);
      if (!instrument) {
        throw new Error("FUTURES_UNDERLYING_NOT_ELIGIBLE: underlying instrument not found in catalogue");
      }
      if (hasMappingExchangeMismatch(mapping.exchange, instrument.exchange)) {
        throw new Error("FUTURES_MAPPING_EXCHANGE_MISMATCH: mapping exchange does not match instrument exchange");
      }
      validateEligibleUnderlying(instrument);
    }

    // Derive the chain from imported futures rows ONLY (WP5I §7.9): live JSON
    // `FUT` rows (legacy `FUTIDX`/`FUTSTK` also accepted by the importer). If no
    // futures rows exist, report NOT AVAILABLE rather than deriving from options.
    const instruments = await catalog.listInstruments();
    const futures = instruments.filter(
      (instrument) =>
        (instrument.instrumentCategory === "INDEX_FUTURE" ||
          instrument.instrumentCategory === "STOCK_FUTURE") &&
        instrument.underlyingCanonicalId === underlyingCanonicalId
    );
    if (futures.length === 0) {
      throw new Error("UPSTOX_FUTURES_NOT_AVAILABLE: no imported futures rows for this underlying");
    }

    // Exact provider-native identifiers come from each FUTURE'S OWN catalogue
    // mapping, never from a reconstructed symbol string or from the underlying's
    // mapping. An unmapped future cannot be quoted: it is skipped from the
    // quotable/expired sets and surfaced in `unmapped` with an honest reason.
    // A canonical id is never used as a stand-in native identifier.
    const nativeByCanonical = new Map<string, string>();
    const exchangeMismatchCanonicals = new Set<string>();
    for (const instrument of futures) {
      const mappings = await catalog.listMappingsByCanonicalId(instrument.canonicalId);
      const mapping = mappings.find((m) => m.provider === "UPSTOX" && m.status === "ACTIVE");
      if (!mapping) continue;
      if (hasMappingExchangeMismatch(mapping.exchange, instrument.exchange)) {
        exchangeMismatchCanonicals.add(instrument.canonicalId);
        continue;
      }
      const native =
        typeof mapping.sourceMeta?.instrument_key === "string"
          ? mapping.sourceMeta.instrument_key
          : mapping.nativeIdentifier;
      // Fail closed: an empty native identifier cannot be quoted and must not be
      // emitted as a contract. Leave it out of nativeByCanonical so the row
      // surfaces as UPSTOX_FUTURE_UNMAPPED below (never a canonical-id stand-in).
      if (native.trim() === "") continue;
      nativeByCanonical.set(instrument.canonicalId, native);
    }

    const today = this.todayIso();
    const active: Array<{ instrument: CanonicalInstrument; native: string }> = [];
    const expired: ExpiredFuturesNotice[] = [];
    const unmapped: UnmappedFuturesNotice[] = [];
    for (const instrument of futures) {
      const expiryDate = instrument.derivative?.expiryDate ?? null;
      if (request.expiryDate !== undefined && expiryDate !== request.expiryDate) continue;
      const native = nativeByCanonical.get(instrument.canonicalId);
      if (native === undefined) {
        // No active UPSTOX mapping of its own, or an exchange-mismatched mapping:
        // cannot be quoted. Surface an honest notice instead of emitting a
        // canonical id as nativeIdentifier.
        unmapped.push(
          unmappedNotice(
            "UPSTOX",
            instrument.canonicalId,
            expiryDate,
            exchangeMismatchCanonicals.has(instrument.canonicalId)
              ? "This imported futures row has an active UPSTOX mapping whose exchange does not match the instrument exchange and cannot be quoted; it is excluded from the current chain."
              : undefined
          )
        );
        continue;
      }
      if (expiryDate !== null && expiryDate < today) {
        expired.push(expiredNotice("UPSTOX", instrument.canonicalId, native, expiryDate));
        continue;
      }
      active.push({ instrument, native });
    }

    // Request-time credential retrieval (§7.2.1). Read only when there is a
    // current contract to quote; a rotated token is picked up on the next call.
    const keys = active
      .map(({ native }) => native)
      .filter((key) => key !== "");
    const quotes = new Map<string, Record<string, any>>();
    if (keys.length > 0) {
      const token = await this.options.credentials.get("UPSTOX", UPSTOX_TOKEN_CREDENTIAL);
      if (typeof token !== "string" || token.trim() === "") {
        throw new Error("UPSTOX_AUTH_REQUIRED: no current Analytics Token available");
      }
      const authorization = `Bearer ${token.trim()}`;

      // Documented Full Market Quotes V3 limit: ≤500 instrument keys per call.
      for (const batch of chunk(keys, UPSTOX_QUOTE_BATCH_LIMIT)) {
        const url = `${UPSTOX_QUOTES_URL}?instrument_key=${encodeURIComponent(batch.join(","))}`;
        const response = await this.fetch(url, authorization, "UPSTOX_FUTURES");
        if (!response.ok) throw new Error(`UPSTOX_FUTURES_HTTP_ERROR: status ${response.status}`);

        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new Error("UPSTOX_FUTURES_MALFORMED_RESPONSE: response body is not JSON");
        }
        if (!isRecord(body) || body.status !== "success" || !isRecord(body.data)) {
          throw new Error(
            `UPSTOX_FUTURES_PROVIDER_ERROR: status ${safeStatus(isRecord(body) ? body.status : undefined) ?? "error"}`
          );
        }
        for (const key of batch) {
          const raw = lookupUpstox(body.data, key);
          if (raw) quotes.set(key, raw);
        }
      }
    }

    const contracts: FuturesChainContract[] = active.map(({ instrument, native: nativeIdentifier }) => {
      // `native` comes only from an active UPSTOX mapping resolved above; there
      // is deliberately no canonical-id fallback here.
      const raw = quotes.get(nativeIdentifier) ?? null;
      const ohlc = raw && isRecord(raw.ohlc) ? raw.ohlc : null;
      return {
        provider: "UPSTOX",
        derivation: "DERIVED_FROM_CATALOGUE",
        canonicalId: instrument.canonicalId,
        nativeIdentifier,
        fyToken: null,
        expiryDate: instrument.derivative?.expiryDate ?? null,
        expiryEpoch: null,
        ltp: raw ? num(raw.last_price) : null,
        change: raw ? num(raw.net_change) : null,
        // Upstox V3 quotes do not supply a change-percent field in this shape;
        // it is never computed from change and previous close.
        changePercent: null,
        volume: ohlc ? num(ohlc.volume) : null
      };
    });

    return {
      provider: "UPSTOX",
      underlyingSymbol: trimmed,
      derivation: "DERIVED_FROM_CATALOGUE",
      notes: UPSTOX_FUTURES_DERIVATION_NOTE,
      // A derived chain has no separate underlying entry from a native chain
      // endpoint; the underlying is the catalogue instrument resolved above.
      underlying: null,
      contracts,
      expired,
      unmapped,
      invalid: [],
      receivedAtMs
    };
  }

  // --- Shared seams ---

  private async fetch(url: string, authorization: string, label: string): Promise<Response> {
    try {
      return await fetchWithRetry(
        this.fetchImpl,
        url,
        { method: "GET", headers: { Accept: "application/json", Authorization: authorization } },
        this.timeoutMs,
        { now: this.now }
      );
    } catch (error) {
      // sanitizeError strips credential-shaped text; the token is never echoed.
      throw new Error(`${label}_FETCH_FAILED: ${sanitizeError(error)}`);
    }
  }

  /** Best-effort canonical-id enrichment; never fails a chain for a missing mapping. */
  private async resolveCanonicalId(provider: ProviderId, nativeIdentifier: string): Promise<string | null> {
    const catalog = this.options.catalog;
    if (!catalog) return null;
    try {
      const mapping = await catalog.getCurrentMapping(provider, nativeIdentifier);
      return mapping?.canonicalId ?? null;
    } catch {
      return null;
    }
  }

  /** Indian calendar date for "today", consistent with epoch conversion. */
  private todayIso(): string {
    return new Date(this.now() + IST_OFFSET_SECONDS * 1000).toISOString().slice(0, 10);
  }
}

/**
 * Default fetch seam: a plain, timeout-bounded `fetch`. Retry is supplied by
 * the `fetchWithRetry` wrapper in `fetch()` above, not by this function.
 */
async function defaultFetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs?: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs ?? 8000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

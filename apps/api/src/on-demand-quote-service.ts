import type {
  ComponentKind,
  ComponentUpdate,
  CredentialStore,
  DepthLevel,
  FieldUpdate,
  ProviderId,
  ProviderSettings,
  Provenance,
  SourceTimestamp,
  TimestampUnit
} from "@markethub/contracts";
import {
  availabilityStateSchema,
  componentKindSchema,
  provenanceSchema,
  quoteFieldSchema
} from "@markethub/contracts";
import { UPSTOX_TOKEN_CREDENTIAL } from "@markethub/broker-upstox";
import {
  FYERS_ACCESS_TOKEN_CREDENTIAL,
  FYERS_APP_ID_SETTING,
  FYERS_EXPIRY_SETTING
} from "@markethub/broker-fyers";
import {
  fetchWithRetry,
  fetchWithTimeout,
  sanitizeError,
  type CatalogRepository,
  type FetchLike
} from "@markethub/market-core";

/**
 * WP5F — dedicated, read-only on-demand quote / market-depth service.
 *
 * This is the non-live read path required by plan §4.7 / §7.8. It fetches a
 * REST snapshot from Upstox or FYERS, validates it against the shared canonical
 * component contracts and returns the result **directly to the caller**. It
 * deliberately does NOT use `MarketDataService.track()`,
 * `applyComponentUpdate()`, `applyProviderUpdate()`, `LiveEventHub`/SSE or any
 * repository: an on-demand instrument must never enter the owner's streaming
 * selection, be labelled `LIVE`, or be persisted per tick.
 *
 * Every returned snapshot carries `provider-rest` provenance, a receipt time
 * and the explicit non-live notes marker. Provider-specific fields (Upstox OI,
 * FYERS depth OI/pdoi/oipercent, totals, circuit limits) are kept in a separate
 * `providerExtensions` map and are never promoted to canonical fields.
 *
 * Credentials are read at request time (§7.2.1) so a rotated token is picked up
 * without reconstructing this service. No credential value is ever placed in a
 * failure, log, URL or fixture.
 *
 * Wired into production composition via `createM5ReadServices({ mode: "live" })`
 * in `apps/api/src/index.ts` (Stage G standing activation) and called by the
 * on-demand quote/depth routes and MCP tools.
 */

// --- Documented provider batch limits (plan §4.7, official docs accessed 2026-11-27) ---
export const UPSTOX_QUOTE_BATCH_LIMIT = 500;
export const FYERS_QUOTE_GET_LIMIT = 50;
export const FYERS_QUOTE_POST_STANDARD_LIMIT = 50;
export const FYERS_QUOTE_POST_PRIME_LIMIT = 1000;
export const FYERS_DEPTH_BATCH_LIMIT = 1;

export const ON_DEMAND_PROVENANCE_SOURCE = "provider-rest";
export const ON_DEMAND_PROVENANCE_NOTES = "on-demand REST snapshot; not a streaming observation";

const UPSTOX_QUOTES_URL = "https://api.upstox.com/v3/market-quote/quotes";
const FYERS_QUOTES_URL = "https://api-t1.fyers.in/data/quotes";
const FYERS_DEPTH_URL = "https://api-t1.fyers.in/data/depth";

// --- Public request/result shapes ---

export type OnDemandComponent = Extract<ComponentKind, "quote" | "depth">;

export interface OnDemandInstrument {
  /** Stable canonical instrument id from the shared catalogue. */
  canonicalId: string;
  /** Provider-native key: Upstox `instrument_key` or FYERS `symbol`. */
  nativeIdentifier: string;
}

/**
 * Internal validated instrument. `responseKeyHint` is derived exclusively from a
 * matching ACTIVE catalog mapping and must never be accepted from callers or
 * echoed in failure responses.
 */
interface ValidatedOnDemandInstrument extends OnDemandInstrument {
  responseKeyHint?: string;
}

export interface OnDemandRequest {
  provider: ProviderId;
  component: OnDemandComponent;
  instruments: OnDemandInstrument[];
}

export type OnDemandFailureReason =
  | "AUTH_REQUIRED"
  | "TOKEN_EXPIRED"
  | "PROVIDER_ERROR"
  | "NO_DATA"
  | "SYMBOL_ERROR"
  | "MALFORMED_RESPONSE"
  | "HTTP_ERROR"
  | "MAPPING_MISMATCH"
  | "MAPPING_NOT_FOUND"
  | "MAPPING_INACTIVE";

export interface OnDemandFailure {
  canonicalId: string;
  nativeIdentifier: string;
  reason: OnDemandFailureReason;
  /** Sanitized provider status code (e.g. FYERS `s`); never a credential or raw message. */
  status?: string;
}

export interface OnDemandSnapshot {
  /** Canonical component update, validated against the shared contracts. */
  update: ComponentUpdate;
  /** Provider-specific fields, attributed and never promoted to canonical implicitly. */
  providerExtensions: Record<string, unknown>;
}

export interface OnDemandResult {
  snapshots: OnDemandSnapshot[];
  failures: OnDemandFailure[];
}

export interface OnDemandQuoteServiceOptions {
  credentials: CredentialStore;
  /** Non-secret FYERS settings (app id, persisted token expiry). */
  settings?: ProviderSettings;
  /**
   * Canonical catalogue used to validate that each requested
   * (provider, nativeIdentifier) maps to the supplied canonicalId before any
   * provider fetch. Mismatched, inactive or missing mappings are rejected with
   * a value-free failure and no fetch occurs. Required: production composition
   * and all callers must pass a catalogue so the invariant is always enforced.
   */
  catalog: CatalogRepository;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  /** FYERS quotes transport. GET is capped at 50; POST is 50 (Standard) or 1,000 (Prime). */
  fyersQuoteMethod?: "GET" | "POST";
  /** Effective POST cap. Default 50 (Standard); set 1,000 only for a verified Prime account. */
  fyersQuotePostLimit?: 50 | 1000;
}

// --- Small pure helpers ---

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Only echo a provider status code when it is a short, safe token. */
function safeStatus(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z_]{1,32}$/.test(value) ? value : undefined;
}

function sourceTimestamp(
  raw: number | null,
  unit: TimestampUnit,
  meaning: string,
  normalizedMs: number | null,
  trusted: boolean
): SourceTimestamp {
  return { raw, unit, meaning, normalizedMs, trusted };
}

function field(value: unknown, receivedAtMs: number, stamp?: SourceTimestamp): FieldUpdate {
  return stamp ? { value, receivedAtMs, sourceTimestamp: stamp } : { value, receivedAtMs };
}

function provenance(provider: ProviderId, receivedAtMs: number): Provenance {
  return {
    source: ON_DEMAND_PROVENANCE_SOURCE,
    provider,
    receivedAt: new Date(receivedAtMs).toISOString(),
    notes: ON_DEMAND_PROVENANCE_NOTES
  };
}

/** Validate the produced snapshot against the shared canonical contracts. */
function validateUpdate(update: ComponentUpdate): void {
  componentKindSchema.parse(update.component);
  provenanceSchema.parse(update.provenance);
  availabilityStateSchema.parse(update.availability);
  if (update.component === "quote") {
    for (const key of Object.keys(update.set)) quoteFieldSchema.parse(key);
  } else if (update.component === "depth") {
    const levels = update.set.levels?.value;
    const levelCount = update.set.levelCount?.value;
    if (!Array.isArray(levels) || !Number.isInteger(levelCount)) {
      throw new Error("ON_DEMAND_INVALID_DEPTH");
    }
    for (const level of levels as DepthLevel[]) {
      if (!isRecord(level) || !Number.isInteger(level.index)) throw new Error("ON_DEMAND_INVALID_DEPTH");
    }
  }
}

function snapshot(
  provider: ProviderId,
  canonicalId: string,
  component: OnDemandComponent,
  set: Record<string, FieldUpdate>,
  receivedAtMs: number,
  providerExtensions: Record<string, unknown>
): OnDemandSnapshot {
  const update: ComponentUpdate = {
    provider,
    canonicalId,
    component,
    set,
    // A REST response is a complete snapshot of what the provider supplied at
    // request time; it is never merged into the live component store.
    complete: true,
    provenance: provenance(provider, receivedAtMs),
    availability: "AVAILABLE",
    receivedAtMs
  };
  validateUpdate(update);
  return { update, providerExtensions };
}

function allFailures(
  batch: OnDemandInstrument[],
  reason: OnDemandFailureReason,
  status?: string
): OnDemandResult {
  return {
    snapshots: [],
    failures: batch.map((instrument) => ({
      canonicalId: instrument.canonicalId,
      nativeIdentifier: instrument.nativeIdentifier,
      reason,
      ...(status ? { status } : {})
    }))
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function copyNumber(raw: Record<string, any>, source: string, target: string, out: Record<string, unknown>): void {
  const value = num(raw[source]);
  if (value !== null) out[target] = value;
}

// --- Provider response -> canonical component mappers ---

function mapUpstoxQuote(canonicalId: string, raw: Record<string, any>, receivedAtMs: number): OnDemandSnapshot {
  const set: Record<string, FieldUpdate> = {};

  const ltp = num(raw.last_price);
  if (ltp !== null) set.ltp = field(ltp, receivedAtMs);

  const previousClose = num(raw.prev_close_price);
  if (previousClose !== null) set.previousClose = field(previousClose, receivedAtMs);

  const ohlc = isRecord(raw.ohlc) ? raw.ohlc : null;
  if (ohlc) {
    const open = num(ohlc.open);
    if (open !== null) set.open = field(open, receivedAtMs);
    const high = num(ohlc.high);
    if (high !== null) set.high = field(high, receivedAtMs);
    const low = num(ohlc.low);
    if (low !== null) set.low = field(low, receivedAtMs);
    const close = num(ohlc.close);
    // `close` is the deprecated alias for previousClose; only use it as a
    // fallback when the explicit prev_close_price was not supplied.
    if (close !== null && set.previousClose === undefined) set.previousClose = field(close, receivedAtMs);
    const volume = num(ohlc.volume);
    if (volume !== null) set.volume = field(volume, receivedAtMs);
    const candleTs = num(ohlc.ts);
    if (candleTs !== null) {
      const stamp = sourceTimestamp(candleTs, "MS", "OHLC candle start", candleTs, true);
      for (const key of ["open", "high", "low", "volume"]) {
        if (set[key]) set[key]!.sourceTimestamp = stamp;
      }
    }
  }

  const averageTradePrice = num(raw.average_price);
  if (averageTradePrice !== null) set.averageTradePrice = field(averageTradePrice, receivedAtMs);
  const change = num(raw.net_change);
  if (change !== null) set.change = field(change, receivedAtMs);

  // Upstox V3 supplies last_trade_time as an epoch-milliseconds string.
  const lastTradeTime = num(raw.last_trade_time);
  if (lastTradeTime !== null) {
    set.lastTradedTime = field(
      sourceTimestamp(lastTradeTime, "MS", "last traded time", lastTradeTime, true),
      receivedAtMs
    );
  }

  // OI is a derivatives/provider-specific field, never a canonical quote field.
  const providerExtensions: Record<string, unknown> = {};
  copyNumber(raw, "oi", "oi", providerExtensions);
  copyNumber(raw, "previous_oi", "previousOi", providerExtensions);
  if (typeof raw.timestamp === "string") providerExtensions.responseTimestamp = raw.timestamp;

  return snapshot("UPSTOX", canonicalId, "quote", set, receivedAtMs, providerExtensions);
}

function mapUpstoxDepth(canonicalId: string, raw: Record<string, any>, receivedAtMs: number): OnDemandSnapshot {
  const depth = isRecord(raw.depth) ? raw.depth : null;
  const buy = Array.isArray(depth?.buy) ? depth.buy : [];
  const sell = Array.isArray(depth?.sell) ? depth.sell : [];
  const levelCount = Math.max(buy.length, sell.length);
  const levels: DepthLevel[] = [];

  for (let i = 0; i < levelCount; i++) {
    const bid = isRecord(buy[i]) ? buy[i] : null;
    const ask = isRecord(sell[i]) ? sell[i] : null;
    const level: DepthLevel = { index: i + 1 };
    if (bid) {
      const price = num(bid.price);
      if (price !== null) level.bidPrice = price;
      const quantity = num(bid.quantity);
      if (quantity !== null) level.bidSize = quantity;
      const orders = num(bid.orders);
      if (orders !== null) level.bidOrders = orders;
    }
    if (ask) {
      const price = num(ask.price);
      if (price !== null) level.askPrice = price;
      const quantity = num(ask.quantity);
      if (quantity !== null) level.askSize = quantity;
      const orders = num(ask.orders);
      if (orders !== null) level.askOrders = orders;
    }
    levels.push(level);
  }

  const set: Record<string, FieldUpdate> = {
    levels: field(levels, receivedAtMs),
    levelCount: field(levelCount, receivedAtMs)
  };
  const providerExtensions: Record<string, unknown> = {};
  copyNumber(raw, "oi", "oi", providerExtensions);
  copyNumber(raw, "previous_oi", "previousOi", providerExtensions);

  return snapshot("UPSTOX", canonicalId, "depth", set, receivedAtMs, providerExtensions);
}

function mapFyersQuote(canonicalId: string, entry: Record<string, any>, receivedAtMs: number): OnDemandSnapshot {
  // Official FYERS quotes nest the values under `v`; `n` is the symbol and
  // `s` is the per-symbol status (checked by the caller before mapping).
  const raw = isRecord(entry.v) ? entry.v : {};
  const set: Record<string, FieldUpdate> = {};

  const ltp = num(raw.lp);
  if (ltp !== null) set.ltp = field(ltp, receivedAtMs);
  const change = num(raw.ch);
  if (change !== null) set.change = field(change, receivedAtMs);
  const changePercent = num(raw.chp);
  if (changePercent !== null) set.changePercent = field(changePercent, receivedAtMs);
  const open = num(raw.open_price);
  if (open !== null) set.open = field(open, receivedAtMs);
  const high = num(raw.high_price);
  if (high !== null) set.high = field(high, receivedAtMs);
  const low = num(raw.low_price);
  if (low !== null) set.low = field(low, receivedAtMs);
  const previousClose = num(raw.prev_close_price);
  if (previousClose !== null) set.previousClose = field(previousClose, receivedAtMs);
  const averageTradePrice = num(raw.atp);
  if (averageTradePrice !== null) set.averageTradePrice = field(averageTradePrice, receivedAtMs);
  const volume = num(raw.volume);
  if (volume !== null) set.volume = field(volume, receivedAtMs);

  // Official FYERS samples evidence epoch seconds for `tt`.
  const lastTradeTime = num(raw.tt);
  if (lastTradeTime !== null) {
    set.lastTradedTime = field(
      sourceTimestamp(lastTradeTime, "SECONDS", "last traded time (tt)", null, false),
      receivedAtMs
    );
  }

  // `bid`/`ask` are depth fields, not canonical quote fields; FYERS quotes
  // carry no OI. Both absences are preserved, never synthesized.
  return snapshot("FYERS", canonicalId, "quote", set, receivedAtMs, {});
}

function mapFyersDepth(canonicalId: string, raw: Record<string, any>, receivedAtMs: number): OnDemandSnapshot {
  const bids = Array.isArray(raw.bids) ? raw.bids : [];
  const ask = Array.isArray(raw.ask) ? raw.ask : [];
  const levelCount = Math.max(bids.length, ask.length);
  const levels: DepthLevel[] = [];

  for (let i = 0; i < levelCount; i++) {
    const bid = isRecord(bids[i]) ? bids[i] : null;
    const offer = isRecord(ask[i]) ? ask[i] : null;
    const level: DepthLevel = { index: i + 1 };
    if (bid) {
      const price = num(bid.price);
      if (price !== null) level.bidPrice = price;
      const volume = num(bid.volume);
      if (volume !== null) level.bidSize = volume;
      const orders = num(bid.ord);
      if (orders !== null) level.bidOrders = orders;
    }
    if (offer) {
      const price = num(offer.price);
      if (price !== null) level.askPrice = price;
      const volume = num(offer.volume);
      if (volume !== null) level.askSize = volume;
      const orders = num(offer.ord);
      if (orders !== null) level.askOrders = orders;
    }
    levels.push(level);
  }

  const set: Record<string, FieldUpdate> = {
    levels: field(levels, receivedAtMs),
    levelCount: field(levelCount, receivedAtMs)
  };

  // OI / previous OI / OI-% and the other non-level fields stay provider-specific.
  const providerExtensions: Record<string, unknown> = {};
  copyNumber(raw, "oi", "oi", providerExtensions);
  copyNumber(raw, "pdoi", "previousOi", providerExtensions);
  copyNumber(raw, "oipercent", "oiPercent", providerExtensions);
  copyNumber(raw, "totalbuyqty", "totalBuyQuantity", providerExtensions);
  copyNumber(raw, "totalsellqty", "totalSellQuantity", providerExtensions);
  copyNumber(raw, "ltp", "ltp", providerExtensions);
  copyNumber(raw, "ltq", "ltq", providerExtensions);
  copyNumber(raw, "ltt", "ltt", providerExtensions);
  copyNumber(raw, "lower_ckt", "lowerCircuit", providerExtensions);
  copyNumber(raw, "upper_ckt", "upperCircuit", providerExtensions);
  copyNumber(raw, "tick_Size", "tickSize", providerExtensions);
  if (typeof raw.expiry === "string" && raw.expiry !== "") providerExtensions.expiry = raw.expiry;
  if (typeof raw.oiflag === "boolean") providerExtensions.oiFlag = raw.oiflag;

  return snapshot("FYERS", canonicalId, "depth", set, receivedAtMs, providerExtensions);
}

// --- Credential acquisition at request time (plan §7.2.1) ---

type CredentialResult =
  | { ok: true; authorization: string }
  | { ok: false; reason: "AUTH_REQUIRED" | "TOKEN_EXPIRED" };

// --- The service ---

export class OnDemandQuoteService {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly fyersQuoteMethod: "GET" | "POST";
  private readonly fyersQuotePostLimit: 50 | 1000;

  constructor(private readonly options: OnDemandQuoteServiceOptions) {
    if (!options.catalog) {
      throw new Error("ON_DEMAND_CATALOG_REQUIRED");
    }
    this.fetchImpl = options.fetchImpl ?? fetchWithTimeout;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.now = options.now ?? (() => Date.now());
    this.fyersQuoteMethod = options.fyersQuoteMethod ?? "GET";
    this.fyersQuotePostLimit = options.fyersQuotePostLimit ?? FYERS_QUOTE_POST_STANDARD_LIMIT;
  }

  /**
   * Fetch on-demand quote/depth snapshots directly. Never mutates live state,
   * selections, capture config or persistent storage.
   */
  async read(request: OnDemandRequest): Promise<OnDemandResult> {
    if (request.provider !== "UPSTOX" && request.provider !== "FYERS") {
      throw new Error("ON_DEMAND_UNSUPPORTED_PROVIDER");
    }
    if (request.component !== "quote" && request.component !== "depth") {
      throw new Error("ON_DEMAND_UNSUPPORTED_COMPONENT");
    }

    const instruments: OnDemandInstrument[] = [];
    const invalidInstrumentFailures: OnDemandFailure[] = [];
    for (const instrument of request.instruments) {
      const canonicalId = typeof instrument.canonicalId === "string" ? instrument.canonicalId : "";
      const nativeIdentifier = typeof instrument.nativeIdentifier === "string" ? instrument.nativeIdentifier : "";
      if (canonicalId.trim() === "" || nativeIdentifier.trim() === "") {
        invalidInstrumentFailures.push({ canonicalId, nativeIdentifier, reason: "MALFORMED_RESPONSE" });
      } else {
        instruments.push({ canonicalId, nativeIdentifier });
      }
    }
    if (instruments.length === 0) return { snapshots: [], failures: invalidInstrumentFailures };

    // Identity validation: prove each (provider, nativeIdentifier) is an ACTIVE
    // mapping for the supplied canonicalId before any credential read or provider
    // fetch. This prevents a mismatched pair from returning one instrument's data
    // under another instrument's identity.
    const validatedInstruments: ValidatedOnDemandInstrument[] = [];
    const identityFailures: OnDemandFailure[] = [];
    const checks = await Promise.all(
      instruments.map(async (instrument) => {
        const mapping = await this.options.catalog.getCurrentMapping(request.provider, instrument.nativeIdentifier);
        return { instrument, mapping };
      })
    );
    for (const { instrument, mapping } of checks) {
      if (!mapping) {
        identityFailures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: "MAPPING_NOT_FOUND"
        });
      } else if (mapping.canonicalId !== instrument.canonicalId) {
        identityFailures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: "MAPPING_MISMATCH"
        });
      } else if (mapping.status !== "ACTIVE") {
        identityFailures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: "MAPPING_INACTIVE"
        });
      } else {
        const responseKeyHint =
          typeof mapping.segment === "string" &&
          mapping.segment !== "" &&
          typeof mapping.nativeSymbol === "string" &&
          mapping.nativeSymbol !== ""
            ? `${mapping.segment}:${mapping.nativeSymbol}`
            : undefined;
        validatedInstruments.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          ...(responseKeyHint !== undefined ? { responseKeyHint } : {})
        });
      }
    }

    if (validatedInstruments.length === 0) {
      return { snapshots: [], failures: [...invalidInstrumentFailures, ...identityFailures] };
    }

    // Request-time credential retrieval: a rotated token is observed on the
    // next call without reconstructing this service or any other component.
    const credential = await this.readCredential(request.provider);
    if (!credential.ok) {
      const result = allFailures(validatedInstruments, credential.reason);
      result.failures.unshift(...invalidInstrumentFailures, ...identityFailures);
      return result;
    }

    const snapshots: OnDemandSnapshot[] = [];
    const failures: OnDemandFailure[] = [...invalidInstrumentFailures, ...identityFailures];
    for (const batch of chunk(validatedInstruments, this.batchLimit(request))) {
      try {
        const outcome = await this.fetchBatch(request.provider, request.component, batch, credential.authorization);
        snapshots.push(...outcome.snapshots);
        failures.push(...outcome.failures);
      } catch (error) {
        // A whole-batch transport failure is surfaced honestly per instrument.
        const reason = classifyFetchError(error);
        failures.push(...allFailures(batch, reason).failures);
      }
    }
    return { snapshots, failures };
  }

  private batchLimit(request: OnDemandRequest): number {
    if (request.provider === "UPSTOX") return UPSTOX_QUOTE_BATCH_LIMIT;
    if (request.component === "depth") return FYERS_DEPTH_BATCH_LIMIT;
    return this.fyersQuoteMethod === "POST" ? this.fyersQuotePostLimit : FYERS_QUOTE_GET_LIMIT;
  }

  private async readCredential(provider: ProviderId): Promise<CredentialResult> {
    if (provider === "UPSTOX") {
      const token = await this.options.credentials.get("UPSTOX", UPSTOX_TOKEN_CREDENTIAL);
      if (typeof token !== "string" || token.trim() === "") return { ok: false, reason: "AUTH_REQUIRED" };
      return { ok: true, authorization: `Bearer ${token.trim()}` };
    }

    const [appId, accessToken, expiryRaw] = await Promise.all([
      this.options.settings?.get(FYERS_APP_ID_SETTING) ?? Promise.resolve(null),
      this.options.credentials.get("FYERS", FYERS_ACCESS_TOKEN_CREDENTIAL),
      this.options.settings?.get(FYERS_EXPIRY_SETTING) ?? Promise.resolve(null)
    ]);
    if (typeof appId !== "string" || appId.trim() === "") return { ok: false, reason: "AUTH_REQUIRED" };
    if (typeof accessToken !== "string" || accessToken.trim() === "") return { ok: false, reason: "AUTH_REQUIRED" };

    // Daily 06:30 IST expiry: only a KNOWN persisted expiry is authoritative.
    if (typeof expiryRaw === "string" && expiryRaw.trim() !== "") {
      const expiryMs = Date.parse(expiryRaw);
      if (Number.isFinite(expiryMs) && this.now() >= expiryMs) return { ok: false, reason: "TOKEN_EXPIRED" };
    }
    return { ok: true, authorization: `${appId.trim()}:${accessToken.trim()}` };
  }

  private async fetchBatch(
    provider: ProviderId,
    component: OnDemandComponent,
    batch: ValidatedOnDemandInstrument[],
    authorization: string
  ): Promise<OnDemandResult> {
    const receivedAtMs = this.now();
    if (provider === "UPSTOX") return this.fetchUpstox(component, batch, authorization, receivedAtMs);
    return component === "depth"
      ? this.fetchFyersDepth(batch, authorization, receivedAtMs)
      : this.fetchFyersQuotes(batch, authorization, receivedAtMs);
  }

  private async fetchUpstox(
    component: OnDemandComponent,
    batch: ValidatedOnDemandInstrument[],
    authorization: string,
    receivedAtMs: number
  ): Promise<OnDemandResult> {
    const keys = batch.map((instrument) => instrument.nativeIdentifier);
    const url = `${UPSTOX_QUOTES_URL}?instrument_key=${encodeURIComponent(keys.join(","))}`;
    const response = await fetchWithRetry(
      this.fetchImpl,
      url,
      { method: "GET", headers: { Accept: "application/json", Authorization: authorization } },
      this.timeoutMs,
      { now: this.now }
    );
    if (!response.ok) return allFailures(batch, "HTTP_ERROR", String(response.status));

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return allFailures(batch, "MALFORMED_RESPONSE");
    }
    const providerStatus = isRecord(body) ? body.status : undefined;
    if (!isRecord(body) || body.status !== "success" || !isRecord(body.data)) {
      return allFailures(batch, "PROVIDER_ERROR", safeStatus(providerStatus));
    }

    const snapshots: OnDemandSnapshot[] = [];
    const failures: OnDemandFailure[] = [];
    for (const instrument of batch) {
      const raw = lookupUpstox(body.data, instrument.nativeIdentifier, instrument.responseKeyHint);
      if (raw === null) {
        failures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: "NO_DATA"
        });
        continue;
      }
      try {
        const mapped =
          component === "quote"
            ? mapUpstoxQuote(instrument.canonicalId, raw, receivedAtMs)
            : mapUpstoxDepth(instrument.canonicalId, raw, receivedAtMs);
        if (component === "quote" && Object.keys(mapped.update.set).length === 0) {
          failures.push({
            canonicalId: instrument.canonicalId,
            nativeIdentifier: instrument.nativeIdentifier,
            reason: "NO_DATA"
          });
        } else {
          snapshots.push(mapped);
        }
      } catch {
        failures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: "MALFORMED_RESPONSE"
        });
      }
    }
    return { snapshots, failures };
  }

  private async fetchFyersQuotes(
    batch: ValidatedOnDemandInstrument[],
    authorization: string,
    receivedAtMs: number
  ): Promise<OnDemandResult> {
    const symbols = batch.map((instrument) => instrument.nativeIdentifier);
    const post = this.fyersQuoteMethod === "POST";
    const url = post
      ? FYERS_QUOTES_URL
      : `${FYERS_QUOTES_URL}?symbols=${encodeURIComponent(symbols.join(","))}`;
    const init: RequestInit = post
      ? {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: authorization
          },
          body: JSON.stringify({ symbols })
        }
      : { method: "GET", headers: { Accept: "application/json", Authorization: authorization } };

    const response = await fetchWithRetry(this.fetchImpl, url, init, this.timeoutMs, { now: this.now });
    if (!response.ok) return allFailures(batch, "HTTP_ERROR", String(response.status));

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return allFailures(batch, "MALFORMED_RESPONSE");
    }
    const providerStatus = isRecord(body) ? body.s : undefined;
    if (!isRecord(body) || body.s !== "ok" || !Array.isArray(body.d)) {
      return allFailures(batch, "PROVIDER_ERROR", safeStatus(providerStatus));
    }

    const bySymbol = new Map<string, Record<string, any>>();
    for (const entry of body.d) {
      if (isRecord(entry) && typeof entry.n === "string") bySymbol.set(entry.n, entry);
    }

    const snapshots: OnDemandSnapshot[] = [];
    const failures: OnDemandFailure[] = [];
    for (const instrument of batch) {
      const entry = bySymbol.get(instrument.nativeIdentifier);
      if (!entry) {
        failures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: "NO_DATA"
        });
        continue;
      }
      const status = typeof entry.s === "string" ? entry.s : "";
      if (status !== "ok") {
        const safe = safeStatus(status);
        failures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: status === "no_data" ? "NO_DATA" : "SYMBOL_ERROR",
          ...(safe !== undefined ? { status: safe } : {})
        });
        continue;
      }
      try {
        const mapped = mapFyersQuote(instrument.canonicalId, entry, receivedAtMs);
        if (Object.keys(mapped.update.set).length === 0) {
          failures.push({
            canonicalId: instrument.canonicalId,
            nativeIdentifier: instrument.nativeIdentifier,
            reason: "NO_DATA"
          });
        } else {
          snapshots.push(mapped);
        }
      } catch {
        failures.push({
          canonicalId: instrument.canonicalId,
          nativeIdentifier: instrument.nativeIdentifier,
          reason: "MALFORMED_RESPONSE"
        });
      }
    }
    return { snapshots, failures };
  }

  private async fetchFyersDepth(
    batch: ValidatedOnDemandInstrument[],
    authorization: string,
    receivedAtMs: number
  ): Promise<OnDemandResult> {
    // Documented maximum is one symbol per request; batchLimit enforces this.
    const instrument = batch[0]!;
    const url = `${FYERS_DEPTH_URL}?symbol=${encodeURIComponent(instrument.nativeIdentifier)}&ohlcv_flag=1`;
    const response = await fetchWithRetry(
      this.fetchImpl,
      url,
      { method: "GET", headers: { Accept: "application/json", Authorization: authorization } },
      this.timeoutMs,
      { now: this.now }
    );
    if (!response.ok) return allFailures(batch, "HTTP_ERROR", String(response.status));

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return allFailures(batch, "MALFORMED_RESPONSE");
    }
    const providerStatus = isRecord(body) ? body.s : undefined;
    if (!isRecord(body) || body.s !== "ok" || !isRecord(body.d)) {
      return allFailures(batch, "PROVIDER_ERROR", safeStatus(providerStatus));
    }
    const raw = isRecord(body.d[instrument.nativeIdentifier]) ? body.d[instrument.nativeIdentifier] : null;
    if (raw === null) return allFailures(batch, "NO_DATA");

    try {
      return { snapshots: [mapFyersDepth(instrument.canonicalId, raw, receivedAtMs)], failures: [] };
    } catch {
      return allFailures(batch, "MALFORMED_RESPONSE");
    }
  }
}

/** Upstox response keys may use `:` where the request used `|` (or vice versa). */
function lookupUpstox(data: Record<string, any>, key: string, hint?: string): Record<string, any> | null {
  const candidates = [key, key.replace("|", ":"), key.replace(":", "|")];
  if (typeof hint === "string" && hint !== "") candidates.push(hint);
  for (const candidate of candidates) {
    if (isRecord(data[candidate])) return data[candidate];
  }
  return null;
}

function classifyFetchError(error: unknown): OnDemandFailureReason {
  const message = sanitizeError(error);
  return /http|transient|abort|network|fetch|timeout/i.test(message) ? "HTTP_ERROR" : "PROVIDER_ERROR";
}

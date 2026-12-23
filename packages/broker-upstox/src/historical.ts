import type {
  CandleRangeRequest, HistoricalCandle, ProviderId
} from "@markethub/contracts";
import { istDateString, istDayStartMs } from "@markethub/contracts";
import {
  fetchWithTimeout, fetchWithRetry, normalizeCandleStartMs, parseRetryAfter, sanitizeError,
  type FetchLike, type HistoricalProvider, type HistoricalFetchOutcome
} from "@markethub/market-core";

const API_BASE = "https://api.upstox.com";

export interface UpstoxHistoricalOptions {
  /** Bearer token (Analytics Token for V3; Plus entitlement for expired V2). */
  token: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

/** Upstox enforces limits per API, per user — cooldowns are scoped to this adapter's API family. */
export interface UpstoxCooldown {
  notBeforeMs: number | null;
  unknownReset: boolean;
  reason: string | null;
}

function mapInterval(interval: string): { unit: string; value: string } | null {
  if (interval === "1D") return { unit: "days", value: "1" };
  if (interval === "1W") return { unit: "weeks", value: "1" };
  if (interval === "1M") return { unit: "months", value: "1" };
  const m = /^(\d+)m$/.exec(interval);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 300) return { unit: "minutes", value: String(n) };
  }
  const h = /^(\d+)h$/.exec(interval);
  if (h) {
    const n = Number(h[1]);
    if (n >= 1 && n <= 5) return { unit: "hours", value: String(n) };
  }
  return null;
}

/**
 * The expired-contract V2 endpoint uses single interval tokens, distinct from
 * the V3 active endpoint's {unit}/{value} form. Official documented values
 * are exactly 1minute, 3minute, 5minute, 15minute, 30minute, day. Every
 * other interval (including 1W/1M and undocumented minute values such as 2m)
 * is rejected here — before any network call — rather than silently mapped
 * to a wrong/undocumented token. The apps/api wrapper enforces the same
 * gate; this adapter-level rejection closes the direct-adapter path.
 */
function mapExpiredInterval(interval: string): string | null {
  switch (interval) {
    case "1m": return "1minute";
    case "3m": return "3minute";
    case "5m": return "5minute";
    case "15m": return "15minute";
    case "30m": return "30minute";
    case "1D": return "day";
    default: return null;
  }
}

/** Date-only path params use the India-local exchange calendar date, not UTC. */
function datePart(ms: number): string {
  return istDateString(ms);
}

/**
 * Upstox V3 historical-candle retrieval limits (official docs, accessed 2026-11-29):
 * https://upstox.com/developer/api-documentation/v3/get-historical-candle-data/
 * - minutes 1-15: 1 month
 * - minutes >15 up to 300, and hours 1-5: 1 quarter
 * - days 1: 1 decade
 * - weeks 1, months 1: no documented limit
 * Exceeding the limit causes an API error; we chunk proactively.
 */
type UpstoxChunkLimit =
  | { kind: "months"; count: number }
  | { kind: "years"; count: number }
  | { kind: "none" };

function upstoxChunkLimit(interval: string): UpstoxChunkLimit {
  if (interval === "1W" || interval === "1M") return { kind: "none" };
  if (interval === "1D") return { kind: "years", count: 10 };
  const m = /^(\d+)m$/.exec(interval);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 15) return { kind: "months", count: 1 };
    if (n > 15 && n <= 300) return { kind: "months", count: 3 };
  }
  const h = /^(\d+)h$/.exec(interval);
  if (h) {
    const n = Number(h[1]);
    if (n >= 1 && n <= 5) return { kind: "months", count: 3 };
  }
  // Unknown/unsupported intervals are rejected elsewhere; treat as no chunking.
  return { kind: "none" };
}

function addCalendarMonthsUtc(utcMs: number, months: number): number {
  const d = new Date(utcMs);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const y = target.getUTCFullYear();
  const m = target.getUTCMonth();
  const maxDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), maxDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

function addCalendarYearsUtc(utcMs: number, years: number): number {
  const d = new Date(utcMs);
  const y = d.getUTCFullYear() + years;
  const m = d.getUTCMonth();
  const maxDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), maxDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

function advanceChunkEnd(fromMs: number, limit: UpstoxChunkLimit): number {
  // Subtract 1ms so the inclusive [fromMs, endMs] span stays within the
  // provider's calendar limit (e.g. 1 month from Jan 1 ends before Feb 1).
  if (limit.kind === "months") return addCalendarMonthsUtc(fromMs, limit.count) - 1;
  if (limit.kind === "years") return addCalendarYearsUtc(fromMs, limit.count) - 1;
  return Number.POSITIVE_INFINITY;
}

/** Split [fromMs, toMs] into contiguous chunks whose span fits the provider limit. */
function splitRangeByLimit(fromMs: number, toMs: number, limit: UpstoxChunkLimit): Array<{ fromMs: number; toMs: number }> {
  if (limit.kind === "none" || fromMs > toMs) return [{ fromMs, toMs }];
  const chunks: Array<{ fromMs: number; toMs: number }> = [];
  let cursor = fromMs;
  while (cursor <= toMs) {
    const rawEnd = advanceChunkEnd(cursor, limit);
    // Chunk end is inclusive in request semantics; cap at toMs.
    const chunkEnd = Math.min(rawEnd, toMs);
    if (chunkEnd < cursor) {
      // Defensive: ensure progress even with pathological dates.
      chunks.push({ fromMs: cursor, toMs: cursor });
      cursor = cursor + 1;
      continue;
    }
    chunks.push({ fromMs: cursor, toMs: chunkEnd });
    if (chunkEnd >= toMs) break;
    // Next chunk starts at the next millisecond - contiguous, no overlap.
    // Candle dedup by tsMs provides safety for any provider boundary behavior.
    const next = chunkEnd + 1;
    if (next <= cursor) break;
    cursor = next;
  }
  return chunks.length > 0 ? chunks : [{ fromMs, toMs }];
}

function mergeDedupCandles(chunks: HistoricalCandle[][]): HistoricalCandle[] {
  const byTs = new Map<number, HistoricalCandle>();
  for (const chunk of chunks) {
    for (const candle of chunk) {
      if (!byTs.has(candle.tsMs)) byTs.set(candle.tsMs, candle);
    }
  }
  return [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs);
}

/** Parse a numeric field strictly: only finite numbers and non-empty numeric strings; booleans/objects/arrays/other types -> null. */
function strictFinite(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    if (value.trim() === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Volume/OI: finite integer >= 0, else null (never fabricated). */
function strictNonNegativeInt(value: unknown): number | null {
  const n = strictFinite(value);
  if (n === null) return null;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export class UpstoxHistoricalAdapter implements HistoricalProvider {
  readonly id: ProviderId = "UPSTOX";
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cooldown: UpstoxCooldown = { notBeforeMs: null, unknownReset: false, reason: null };

  constructor(private readonly options: UpstoxHistoricalOptions) {
    this.fetchImpl = options.fetchImpl ?? fetchWithTimeout;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.now = options.now ?? (() => Date.now());
  }

  getCooldown(): UpstoxCooldown { return { ...this.cooldown }; }

  async fetchCandles(request: CandleRangeRequest, options: { signal?: AbortSignal } = {}): Promise<HistoricalFetchOutcome> {
    const throwIfAborted = (): void => {
      if (options.signal?.aborted) throw Object.assign(new Error("Historical request aborted"), { name: "AbortError" });
    };
    throwIfAborted();
    const blocked = this.cooldown.notBeforeMs !== null && this.now() < this.cooldown.notBeforeMs;
    if (blocked) throw new Error("UPSTOX_HISTORICAL_COOLDOWN");

    const expiredToken = request.expired ? mapExpiredInterval(request.interval) : null;
    const mapped = request.expired ? null : mapInterval(request.interval);
    if (request.expired && !expiredToken) throw new Error(`UNSUPPORTED_EXPIRED_INTERVAL:${request.interval}`);
    if (!request.expired && !mapped) throw new Error(`UNSUPPORTED_INTERVAL:${request.interval}`);
    const native = request.nativeIdentifier;
    if (!native) throw new Error("MISSING_NATIVE_IDENTIFIER");

    // V3 active-history limits are verified from official docs; expired V2 limits
    // are not verified here, so expired requests keep the single-request path.
    const limit = request.expired ? { kind: "none" } as UpstoxChunkLimit : upstoxChunkLimit(request.interval);
    const chunks = splitRangeByLimit(request.fromMs, request.toMs, limit);
    const chunkCandles: HistoricalCandle[][] = [];

    for (const chunk of chunks) {
      throwIfAborted();
      const chunkBlocked = this.cooldown.notBeforeMs !== null && this.now() < this.cooldown.notBeforeMs;
      if (chunkBlocked) throw new Error("UPSTOX_HISTORICAL_COOLDOWN");
      // Current-session requests (the chunk starts inside today's IST session
      // and the session is still running) use the documented intraday V3
      // endpoint; completed dates always use historical V3.
      if (this.useIntradayEndpoint(request, chunk)) {
        chunkCandles.push(await this.fetchIntradayChunk(request, chunk.fromMs, chunk.toMs, native, mapped!, options.signal));
        continue;
      }
      const candles = await this.fetchSingleChunk(request, chunk.fromMs, chunk.toMs, native, expiredToken, mapped, options.signal);
      chunkCandles.push(candles);
    }

    return { candles: mergeDedupCandles(chunkCandles) };
  }

  /**
   * Intraday V3 is for the CURRENT session only (official docs): the chunk must
   * start on today's IST date, within the session, and the session must still be
   * running. Daily and expired requests never use it, and a historical range
   * that merely extends into today keeps historical V3.
   */
  private useIntradayEndpoint(request: CandleRangeRequest, chunk: { fromMs: number; toMs: number }): boolean {
    if (request.expired) return false;
    if (request.interval === "1D" || request.interval === "1W" || request.interval === "1M") return false;
    const nowMs = this.now();
    const todayStart = istDayStartMs(nowMs);
    if (chunk.fromMs < todayStart || chunk.fromMs > nowMs) return false;
    const sessionEndMs = todayStart + (request.sessionEndMinutes ?? 930) * 60_000;
    return nowMs < sessionEndMs;
  }

  private async fetchIntradayChunk(
    request: CandleRangeRequest,
    fromMs: number,
    toMs: number,
    native: string,
    mapped: { unit: string; value: string },
    signal?: AbortSignal
  ): Promise<HistoricalCandle[]> {
    const url = `${API_BASE}/v3/historical-candle/intraday/${encodeURIComponent(native)}/${mapped.unit}/${mapped.value}`;
    return this.requestCandles(url, request, fromMs, toMs, signal);
  }

  private async fetchSingleChunk(
    request: CandleRangeRequest,
    fromMs: number,
    toMs: number,
    native: string,
    expiredToken: string | null,
    mapped: { unit: string; value: string } | null,
    signal?: AbortSignal
  ): Promise<HistoricalCandle[]> {
    const to = datePart(toMs);
    const from = datePart(fromMs);
    const url = request.expired
      ? `${API_BASE}/v2/expired-instruments/historical-candle/${encodeURIComponent(native)}/${expiredToken}/${to}/${from}`
      : `${API_BASE}/v3/historical-candle/${encodeURIComponent(native)}/${mapped!.unit}/${mapped!.value}/${to}/${from}`;
    return this.requestCandles(url, request, fromMs, toMs, signal);
  }

  /** Shared request/response handling for every historical endpoint family. */
  private async requestCandles(
    url: string,
    request: CandleRangeRequest,
    fromMs: number,
    toMs: number,
    signal?: AbortSignal
  ): Promise<HistoricalCandle[]> {
    const response = await fetchWithRetry(
      (u, init, t) => this.fetchImpl(u, init, t),
      url,
      { headers: { Accept: "application/json", Authorization: `Bearer ${this.options.token}` }, ...(signal ? { signal } : {}) },
      this.timeoutMs,
      { now: this.now, ...(signal ? { signal } : {}) }
    );

    if (response.status === 429 || response.status === 503) {
      this.applyThrottle(response.headers.get("retry-after"), response.status);
      throw new Error(`TRANSIENT_THROTTLE_${response.status}`);
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error("UPSTOX_AUTH_REQUIRED: HTTP 401 (token invalid or expired)");
      if (response.status === 403) throw new Error("ENTITLEMENT_REQUIRED");
      throw new Error(`UPSTOX_HTTP_${response.status}`);
    }

    let body: unknown;
    try { body = await response.json(); } catch { throw new Error("MALFORMED_200"); }
    const candles = this.parseBody(body, request, fromMs, toMs);
    this.cooldown.notBeforeMs = null;
    this.cooldown.unknownReset = false;
    this.cooldown.reason = null;
    return candles;
  }

  private applyThrottle(retryAfter: string | null, status: number): void {
    const delay = parseRetryAfter(retryAfter, this.now());
    if (delay !== null && delay > 0) {
      this.cooldown.notBeforeMs = this.now() + delay;
      this.cooldown.unknownReset = false;
    } else {
      this.cooldown.notBeforeMs = null;
      this.cooldown.unknownReset = true; // advisory only, never blocks
    }
    this.cooldown.reason = sanitizeError(`Upstox ${status} throttle`);
  }

  private parseBody(body: unknown, request: CandleRangeRequest, fromMs: number, toMs: number): HistoricalCandle[] {
    if (!body || typeof body !== "object") throw new Error("MALFORMED_200");
    const obj = body as { status?: unknown; data?: { candles?: unknown } };
    if (obj.status !== "success" || !obj.data || !Array.isArray(obj.data.candles)) throw new Error("MALFORMED_200");
    const out: HistoricalCandle[] = [];
    for (const row of obj.data.candles) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const ts = Date.parse(String(row[0]));
      if (!Number.isFinite(ts)) continue;
      // Upstox accepts only calendar dates, so the provider returns a wider
      // set than an intraday [fromMs, toMs] window. Compare and return the
      // canonical exchange-local candle start (never the raw stamp): a daily
      // candle stamped UTC midnight belongs to the IST start of that date and
      // must not be dropped at the inclusive boundary. Out-of-window candles
      // are dropped — never returned, merged, or persisted.
      const canonicalTs = normalizeCandleStartMs(ts, request.interval);
      if (canonicalTs < fromMs || canonicalTs > toMs) continue;
      const open = strictFinite(row[1]);
      const high = strictFinite(row[2]);
      const low = strictFinite(row[3]);
      const close = strictFinite(row[4]);
      if (open === null || high === null || low === null || close === null) continue;
      out.push({
        canonicalId: request.canonicalId, interval: request.interval, tsMs: canonicalTs,
        open, high, low, close,
        volume: strictNonNegativeInt(row[5]),
        oi: strictNonNegativeInt(row[6]),
        provider: "UPSTOX",
        provenance: {
          source: "provider-rest",
          provider: "UPSTOX",
          receivedAt: new Date(this.now()).toISOString(),
          notes: "REST retrieval; not a streaming observation"
        },
        receivedAtMs: this.now()
      });
    }
    return out;
  }
}

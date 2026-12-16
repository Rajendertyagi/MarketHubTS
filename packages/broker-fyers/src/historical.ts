import type {
  CandleRangeRequest, HistoricalCandle, ProviderId
} from "@markethub/contracts";
import {
  CASH_SESSION, IST_SESSION_OPEN_MINUTES, containingCandleStart, lastCompletedCandleStart,
  fetchWithTimeout, fetchWithRetry, sanitizeError,
  type FetchLike, type HistoricalProvider, type HistoricalFetchOutcome, type SessionProfile
} from "@markethub/market-core";
import {
  applyFyersDataThrottle, clearFyersDataThrottle, createFyersRestCooldown, fyersBlockReason,
  markFyersAccountBlock, snapshotFyersRestCooldown,
  type FyersRestCooldown
} from "./cooldown";

const DATA_BASE = "https://api-t1.fyers.in/data";

export interface FyersHistoricalOptions {
  /** app_id:access_token */
  token: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  /** Shared runtime cooldown state; defaults to a fresh instance-owned scope. */
  cooldown?: FyersRestCooldown;
}

/** Parse a numeric field strictly: only finite numbers and non-empty numeric strings; booleans/objects/arrays/other types -> null. */
function num(value: unknown): number | null {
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
  const n = num(value);
  if (n === null) return null;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Canonical interval -> FYERS resolution token. Official FYERS uses bare
 * minute numbers (1, 5, 60, 120, 240 …) and 1D/1W/1M, not canonical `1m`/`5m`
 * tokens. 180 minutes is a supported active resolution (official regular
 * history docs list 180 among the minute resolutions) as well as an expired
 * F&O resolution, so it is allowed for both. Expired monthly (`1M`) is NOT
 * available — official expired F&O docs say monthly is "coming soon" — so
 * `expired && interval === "1M"` is rejected here (null -> the caller's
 * unsupported-resolution error) before any network call.
 */
function mapFyersResolution(interval: string, expired: boolean): string | null {
  if (expired && interval === "1M") return null;
  const minute = /^(\d+)m$/.exec(interval);
  if (minute) {
    const n = Number(minute[1]);
    const allowed = [1, 2, 3, 5, 10, 15, 20, 30, 45, 60, 120, 180, 240];
    return allowed.includes(n) ? String(n) : null;
  }
  if (interval === "1D" || interval === "1W" || interval === "1M") return interval;
  return null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function resolutionDurationMs(interval: string): number | null {
  const minute = /^(\d+)m$/.exec(interval);
  if (minute) return Number(minute[1]) * 60 * 1000;
  if (interval === "1D") return DAY_MS;
  if (interval === "1W") return 7 * DAY_MS;
  return null; // 1M is a calendar month, handled separately
}

/** Session profile for the IST grid; the trusted hint is still clamped to the known closes (cash/expiring 15:30, F&O 15:45). */
function sessionFor(sessionEndMinutes?: number): SessionProfile {
  return {
    openMinutes: IST_SESSION_OPEN_MINUTES,
    endMinutes: Math.min(Math.max(sessionEndMinutes ?? CASH_SESSION.endMinutes, 930), 945)
  };
}

/**
 * Start (epoch ms) of the candle containing `ms` for `interval`, on the SAME
 * IST session grid as the scheduler (09:15 open; day/week/month start for
 * period intervals). Returns null for intervals with no defined candle
 * boundary here.
 */
function candleStartMs(ms: number, interval: string, sessionEndMinutes?: number): number | null {
  const duration = interval === "1M" || interval === "1W" || interval === "1D" ? null : resolutionDurationMs(interval);
  if (duration === null && interval !== "1M" && interval !== "1W" && interval !== "1D") return null;
  return containingCandleStart(ms, interval as import("@markethub/contracts").CandleInterval, sessionFor(sessionEndMinutes));
}

/**
 * Completed-candle boundary (WP 4B-1a, official FYERS guidance): `range_to`
 * must end before the current incomplete candle — for 1-minute requests use
 * the previous minute, for other resolutions subtract the resolution. When
 * `rangeToMs` falls inside the candle that contains `nowMs` or in any future
 * candle, clamp into the last completed candle preserving the intra-candle
 * offset: `effectiveTo = lastCompleted + (rangeToMs - toStart)`. For the
 * same-candle case this reduces to subtracting one resolution from
 * `rangeToMs`. A `rangeToMs` already in a completed candle is unchanged.
 * Anchoring on `lastCompleted` (not `nowStart − step`) also keeps a future
 * `range_to` aligned to a candle start from omitting the final completed
 * candle after close.
 *
 * Completion is judged against `lastCompletedCandleStart`, NOT the containing
 * candle of `nowMs`: at/after session close (and before the next open)
 * `containingCandleStart` caps `nowStart` at the session's last full candle,
 * which IS completed — treating equality as "in progress" would subtract one
 * interval and omit the final completed candle (e.g. F&O 1m at 15:50 with
 * `toMs` 15:44 clamped to 15:43).
 */
function clampToCompletedCandle(rangeToMs: number, interval: string, nowMs: number, sessionEndMinutes?: number): number {
  const nowStart = candleStartMs(nowMs, interval, sessionEndMinutes);
  const toStart = candleStartMs(rangeToMs, interval, sessionEndMinutes);
  if (nowStart === null || toStart === null) return rangeToMs;
  const lastCompleted = lastCompletedCandleStart(
    nowMs, interval as import("@markethub/contracts").CandleInterval, sessionFor(sessionEndMinutes)
  );
  if (toStart <= lastCompleted) return rangeToMs;
  return lastCompleted + (rangeToMs - toStart);
}

/**
 * FYERS historical-data per-request limits (official docs, accessed 2026-11-29):
 * https://fyers.in/api-docs/v3/api/market-data/historical-data/
 * - Intraday 1-240 min resolutions: up to 100 days per request
 * - 1D/1W/1M resolutions: up to 366 days per request
 * Seconds resolutions (30 trading days) are not part of canonical intervals.
 */
function fyersMaxChunkMs(interval: string): number {
  if (interval === "1D" || interval === "1W" || interval === "1M") {
    return 366 * 24 * 60 * 60 * 1000;
  }
  // Canonical intraday minute intervals (1m..240m).
  return 100 * 24 * 60 * 60 * 1000;
}

function splitFyersRange(fromMs: number, toMs: number, maxChunkMs: number): Array<{ fromMs: number; toMs: number }> {
  if (fromMs > toMs) return [{ fromMs, toMs }];
  if (!Number.isFinite(maxChunkMs) || maxChunkMs <= 0) return [{ fromMs, toMs }];
  const chunks: Array<{ fromMs: number; toMs: number }> = [];
  let cursor = fromMs;
  while (cursor <= toMs) {
    const chunkEnd = Math.min(cursor + maxChunkMs - 1, toMs);
    if (chunkEnd < cursor) {
      chunks.push({ fromMs: cursor, toMs: cursor });
      cursor = cursor + 1;
      continue;
    }
    chunks.push({ fromMs: cursor, toMs: chunkEnd });
    if (chunkEnd >= toMs) break;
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

/** FYERS category-scoped cooldown (Data APIs) plus a separate account-level REST block. */
export type FyersCooldown = FyersRestCooldown;

export class FyersHistoricalAdapter implements HistoricalProvider {
  readonly id: ProviderId = "FYERS";
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cooldown: FyersRestCooldown;

  constructor(private readonly options: FyersHistoricalOptions) {
    this.fetchImpl = options.fetchImpl ?? fetchWithTimeout;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.now = options.now ?? (() => Date.now());
    this.cooldown = options.cooldown ?? createFyersRestCooldown();
  }

  getCooldown(): FyersCooldown {
    return snapshotFyersRestCooldown(this.cooldown);
  }

  async fetchCandles(request: CandleRangeRequest, options: { signal?: AbortSignal } = {}): Promise<HistoricalFetchOutcome> {
    const throwIfAborted = (): void => {
      if (options.signal?.aborted) throw Object.assign(new Error("Historical request aborted"), { name: "AbortError" });
    };
    throwIfAborted();
    const blocked = fyersBlockReason(this.cooldown, this.now());
    if (blocked === "ACCOUNT_BLOCK") throw new Error("FYERS_ACCOUNT_BLOCK");
    if (blocked === "DATA_API_COOLDOWN") throw new Error("FYERS_DATA_API_COOLDOWN");
    const native = request.nativeIdentifier;
    if (!native) throw new Error("MISSING_NATIVE_IDENTIFIER");

    const resolution = mapFyersResolution(request.interval, Boolean(request.expired));
    if (!resolution) throw new Error(`UNSUPPORTED_RESOLUTION:${request.interval}`);

    // Completed-candle boundary: clamp the final range_to (see
    // clampToCompletedCandle) before chunking so no chunk can end inside
    // the current incomplete candle.
    const effectiveToMs = clampToCompletedCandle(request.toMs, request.interval, this.now(), request.sessionEndMinutes);
    if (effectiveToMs < request.fromMs) throw new Error("RANGE_ENDS_IN_INCOMPLETE_CANDLE");
    const chunks = splitFyersRange(request.fromMs, effectiveToMs, fyersMaxChunkMs(request.interval));
    const chunkCandles: HistoricalCandle[][] = [];
    let allNoData = true;

    for (const chunk of chunks) {
      throwIfAborted();
      const chunkBlocked = fyersBlockReason(this.cooldown, this.now());
      if (chunkBlocked === "ACCOUNT_BLOCK") throw new Error("FYERS_ACCOUNT_BLOCK");
      if (chunkBlocked === "DATA_API_COOLDOWN") throw new Error("FYERS_DATA_API_COOLDOWN");

      const outcome = await this.fetchSingleChunk(request, chunk.fromMs, chunk.toMs, native, resolution, options.signal);
      chunkCandles.push(outcome.candles);
      if (outcome.noData !== true) allNoData = false;
    }

    const candles = mergeDedupCandles(chunkCandles);
    return allNoData ? { candles, noData: true } : { candles };
  }

  private async fetchSingleChunk(
    request: CandleRangeRequest,
    fromMs: number,
    toMs: number,
    native: string,
    resolution: string,
    signal?: AbortSignal
  ): Promise<HistoricalFetchOutcome> {
    const path = request.expired ? "/history/fno/expired/historical-data" : "/history";
    const params = new URLSearchParams({
      symbol: native,
      resolution,
      date_format: "0", // epoch seconds
      range_from: String(Math.floor(fromMs / 1000)),
      range_to: String(Math.floor(toMs / 1000))
    });
    if (request.expired) {
      params.set("include_oi", "1");
      params.set("include_greeks", "0");
    } else {
      params.set("cont_flag", "1");
      params.set("oi_flag", "1");
    }

    // Official FYERS data endpoints are GET with query parameters (confirmed
    // in the official SDK: session.get(generateUrl(url, req))).
    const response = await fetchWithRetry(
      (u, init, t) => this.fetchImpl(u, init, t),
      `${DATA_BASE}${path}?${params.toString()}`,
      {
        method: "GET",
        headers: { Accept: "application/json", Authorization: this.options.token },
        ...(signal ? { signal } : {})
      },
      this.timeoutMs,
      { now: this.now, ...(signal ? { signal } : {}) }
    );

    if (response.status === 429 || response.status === 503) {
      const retryAfterHeader = response.headers.get("retry-after");
      const msHeader = response.headers.get("x-retry-after-ms");
      // Official guidance: Retry-After (seconds) first, then X-Retry-After-Ms.
      const cooldownHeader = retryAfterHeader ?? (msHeader !== null && /^\d+$/.test(msHeader.trim())
        ? String(Math.ceil(Number(msHeader.trim()) / 1000))
        : null);
      applyFyersDataThrottle(
        this.cooldown, cooldownHeader, response.status, this.now(),
        `FYERS Data API ${response.status} throttle`
      );
      throw new Error(`TRANSIENT_THROTTLE_${response.status}`);
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error("FYERS_AUTH_REQUIRED: HTTP 401 (token invalid or expired)");
      if (response.status === 403) throw new Error("ENTITLEMENT_REQUIRED");
      if (response.status === 422) {
        // Official: -50 = invalid request parameters (general), not
        // necessarily a range limit. Default every 422 to a non-permanent
        // request error (FYERS_HTTP_422, never negatively cached as
        // DATE_LIMIT); classify DATE_LIMIT only via the explicit bare
        // marker RANGE_EXCEEDS_PROVIDER_LIMIT for genuine range-limit
        // semantics. The tightened regex requires range/date/day context
        // near limit/exceed wording (bare "limit exceeded" and bare
        // "date"/"limit" substrings such as "invalid date parameter" are
        // NOT sufficient). The sanitized provider message never enters
        // the classification string; it travels on the structured
        // `detail` field for operator diagnostics (consumed by the
        // historical service's unavailable report detail).
        const body = await response.json().catch(() => null) as { code?: unknown; message?: unknown } | null;
        const message = typeof body?.message === "string" ? body.message : "";
        // Sanitized + bounded: diagnostics only, never part of classification.
        const detail = sanitizeError(message).slice(0, 120);
        // A range limit needs RANGE or DAYS context near limit/exceed wording.
        // A bare "date" word is not enough (e.g. "date exceeds maximum allowed
        // length" is a format/length error, not a history-range limit).
        if (/(?:\b(?:date\s+)?range\b[^.]{0,40}\b(?:exceed\w*|limit|maximum|max)\b|\bexceed\w*\b[^.]{0,40}\b(?:range|days?)\b|\bmax(?:imum)?\s+(?:range|days?)\b|\bdays?\s+limit\b)/i.test(message)) {
          throw Object.assign(new Error("RANGE_EXCEEDS_PROVIDER_LIMIT"), { detail });
        }
        throw Object.assign(new Error("FYERS_HTTP_422"), { detail });
      }
      throw new Error(`FYERS_HTTP_${response.status}`);
    }
    let payload: unknown;
    try { payload = await response.json(); } catch { throw new Error("MALFORMED_200"); }
    const result = this.parseBody(payload, request, Boolean(request.expired));
    clearFyersDataThrottle(this.cooldown);
    return result;
  }

  /** Documented account block: >3 per-minute breaches in a day blocks REST for the rest of the day. */
  markAccountBlock(resetAtMs: number | null, detail: string): void {
    markFyersAccountBlock(this.cooldown, resetAtMs, detail);
  }

  private parseBody(payload: unknown, request: CandleRangeRequest, expired: boolean): HistoricalFetchOutcome {
    if (!payload || typeof payload !== "object") throw new Error("MALFORMED_200");
    const obj = payload as { s?: unknown; code?: unknown; candles?: unknown; columns?: unknown; message?: unknown };
    if (obj.s === "no_data" && Array.isArray(obj.candles) && obj.candles.length === 0) {
      // Valid empty result AND an explicit, authoritative no_data signal for
      // the requested range — the service records a NO_DATA UNAVAILABLE note.
      return { candles: [], noData: true };
    }
    if (obj.s !== "ok" || !Array.isArray(obj.candles)) {
      // Documented FYERS auth/token error codes (Troubleshooting): -8 (token
      // expired), -15/-16/-17 (invalid token variants). 403-style permission
      // errors stay entitlement/permanent; unknown codes stay transient.
      const code = String(obj.code ?? "unknown");
      if (["-8", "-15", "-16", "-17"].includes(code)) {
        throw new Error(`FYERS_AUTH_REQUIRED: code ${code}`);
      }
      // Official: -360 = Standard-plan API rate limit exceeded (transient).
      if (code === "-360") {
        throw new Error("TRANSIENT_THROTTLE_429");
      }
      throw new Error(`FYERS_ERROR_${code}`);
    }
    const columns = expired && Array.isArray(obj.columns) ? obj.columns.map(String) : [];
    const candles: HistoricalCandle[] = [];
    for (const row of obj.candles) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const ts = num(row[0]);
      const open = num(row[1]), high = num(row[2]), low = num(row[3]), close = num(row[4]);
      if (ts === null || open === null || high === null || low === null || close === null) continue;
      const volume = strictNonNegativeInt(row[5]);
      let oi: number | null = null;
      if (expired) {
        const idx = columns.indexOf("open_interest");
        if (idx >= 0) oi = strictNonNegativeInt(row[idx]);
      } else {
        oi = row.length > 6 ? strictNonNegativeInt(row[6]) : null; // oi_flag=1 appends OI
      }
      candles.push({
        canonicalId: request.canonicalId, interval: request.interval, tsMs: ts * 1000,
        open, high, low, close,
        volume,
        oi,
        provider: "FYERS",
        provenance: {
          source: "provider-rest",
          provider: "FYERS",
          receivedAt: new Date(this.now()).toISOString(),
          notes: "REST retrieval; not a streaming observation"
        },
        receivedAtMs: this.now()
      });
    }
    return { candles };
  }
}

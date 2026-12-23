import {
  DAY_MS,
  istCalendarParts,
  istDateString,
  parseMarketSessionWindows,
  type MarketSegment,
  type MarketSession,
  type MarketSessionRefreshResult,
  type MarketSessionState,
  type MarketSessionWindow,
  type ProviderId
} from "@markethub/contracts";

/**
 * Market session calendar (DATA_LAYER_UPGRADE_PLAN §6 P1, §7).
 *
 * Official provider market-information payloads are normalized into
 * `market_sessions` rows. Nothing about holidays, session timings or special
 * sessions is hardcoded: weekends are calendar arithmetic, everything else
 * comes from the provider. Unparseable/unknown payloads fail closed (UNKNOWN,
 * never OPEN), and a cached verified schedule for the matching date remains
 * usable when a refresh fails.
 *
 * This module is pure/structural: no database, HTTP or broker imports. The
 * repository and the Upstox REST adapter are injected in the compositions.
 */

/** Official market-information source (Upstox GET /v2/market/{holidays,timings,status}). */
export interface MarketInformationProvider {
  readonly id: ProviderId;
  fetchHolidays(input?: { year?: number }): Promise<unknown>;
  fetchTimings(input: { date: string }): Promise<unknown>;
  fetchStatus(input: { exchange: string }): Promise<unknown>;
}

/** Structural seam implemented by the market_sessions repository. */
export interface MarketSessionStore {
  get(exchange: string, segment: string, sessionDate: string): MarketSession | null;
  upsert(session: MarketSession): void;
  listForDate(sessionDate: string): MarketSession[];
}

/** Structural seam implemented by provider_data_cache (holiday list retention). */
export interface ProviderCacheStore {
  get(input: { provider: string; kind: string; subjectKey: string; paramsKey: string }): {
    payloadJson: string; schemaVersion: number; fetchedAtMs: number; expiresAtMs: number;
  } | null;
  put(entry: {
    provider: string; kind: string; subjectKey: string; paramsKey: string; schemaVersion: number;
    payloadJson: string; observedAtMs: number | null; fetchedAtMs: number; expiresAtMs: number;
  }): void;
}

export const MARKET_INFO_CACHE_SCHEMA_VERSION = 1;
export const MARKET_HOLIDAYS_CACHE_KIND = "market-holidays";
export const MARKET_TIMINGS_CACHE_KIND = "market-timings";
export const MARKET_STATUS_CACHE_KIND = "market-status";
/** Verified schedules stay usable for the rest of the IST day plus a margin. */
export const DEFAULT_SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const HOLIDAYS_TTL_MS = 7 * DAY_MS;

export interface SessionCalendarOptions {
  sessions: MarketSessionStore;
  provider?: MarketInformationProvider | null;
  cache?: ProviderCacheStore | null;
  now?: () => number;
  ttlMs?: number;
}

export interface MarketSessionDecision {
  exchange: string;
  segment: MarketSegment;
  sessionDate: string;
  state: MarketSessionState;
  windows: MarketSessionWindow[];
  source: string;
  /** True when the decision comes from a provider-normalized row (not weekend arithmetic). */
  verified: boolean;
  /** Row exists for the exact date but is past its expiry (usable, re-verify soon). */
  stale: boolean;
  /** Official session on a weekend/holiday date (special session). */
  special: boolean;
  openMinutes: number | null;
  endMinutes: number | null;
  fetchedAtMs: number;
  expiresAtMs: number;
}

// --- Defensive normalizers (payload shapes are provider-owned and unverified locally) ---

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Unwrap the documented `{ status, data }` envelope, or return the value itself. */
function unwrapData(payload: unknown): unknown {
  const obj = asRecord(payload);
  if (obj && "data" in obj) return obj.data;
  return payload;
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

/** "HH:MM" / "HH:MM:SS" / "HHMM" -> minutes after IST midnight; null when invalid. */
export function parseIstClockMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):?(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function windowFromRecord(obj: Record<string, unknown>): MarketSessionWindow | null {
  const open = firstString(obj, ["start_time", "startTime", "open_time", "openTime", "open", "market_open", "marketOpen"]);
  const close = firstString(obj, ["end_time", "endTime", "close_time", "closeTime", "close", "market_close", "marketClose"]);
  const openMinutes = parseIstClockMinutes(open);
  const endMinutes = parseIstClockMinutes(close);
  if (openMinutes === null || endMinutes === null || endMinutes <= openMinutes) return null;
  const label = firstString(obj, ["segment", "exchange", "label", "session"]);
  return { openMinutes, endMinutes, ...(label ? { label } : {}) };
}

/** Map the provider's free-text state, preserving unknown values as UNKNOWN (never OPEN). */
export function classifyMarketState(raw: string | null): MarketSessionState {
  if (raw === null) return "UNKNOWN";
  const text = raw.trim().toLowerCase();
  if (text === "") return "UNKNOWN";
  if (text.includes("pre")) return "UNKNOWN"; // pre-open is not a trading session
  if (text.includes("close") || text.includes("holiday")) return "CLOSED";
  if (text.includes("open")) return "OPEN";
  return "UNKNOWN";
}

function recordMatchesSegment(obj: Record<string, unknown>, segment: MarketSegment): boolean {
  const raw = firstString(obj, ["segment", "market_segment", "marketSegment"]);
  if (raw === null) return true; // exchange-wide entry applies to every segment
  const text = raw.toUpperCase();
  if (segment === "FO") return text.includes("FO") || text.includes("DERIVATIV");
  return text.includes("CASH") || text.includes("EQ") || text.includes("CM");
}

export interface NormalizedTimings {
  state: MarketSessionState;
  windows: MarketSessionWindow[];
  rawState: string | null;
}

/**
 * Normalize a market-timings payload. Accepts an object or an array of
 * exchange/segment entries; only windows matching the requested segment are
 * kept. Returns null when nothing usable is present (fail closed).
 */
export function normalizeMarketTimingsPayload(payload: unknown, segment: MarketSegment): NormalizedTimings | null {
  const data = unwrapData(payload);
  const entries: Array<Record<string, unknown>> = [];
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    const obj = asRecord(value);
    if (!obj) return;
    entries.push(obj);
    for (const key of ["segments", "exchanges", "market", "timings"]) {
      if (key in obj) collect(obj[key]);
    }
  };
  collect(data);
  if (entries.length === 0) return null;

  const windows: MarketSessionWindow[] = [];
  let rawState: string | null = null;
  for (const entry of entries) {
    if (!recordMatchesSegment(entry, segment)) continue;
    rawState ??= firstString(entry, ["status", "market_status", "marketStatus", "state", "session"]);
    const window = windowFromRecord(entry);
    if (window) windows.push(window);
  }
  const state = classifyMarketState(rawState);
  if (windows.length === 0 && state === "UNKNOWN") return null;
  const deduped = [...new Map(windows.map((w) => [`${w.openMinutes}-${w.endMinutes}`, w])).values()]
    .sort((a, b) => a.openMinutes - b.openMinutes);
  return { state: windows.length > 0 ? "OPEN" : state, windows: deduped, rawState };
}

/** Normalize a market-holidays payload into sorted ISO dates; null when unusable. */
export function normalizeMarketHolidaysPayload(payload: unknown): string[] | null {
  const data = unwrapData(payload);
  const array = Array.isArray(data) ? data : null;
  if (!array) return null;
  const dates = new Set<string>();
  for (const item of array) {
    if (typeof item === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item)) {
      dates.add(item);
      continue;
    }
    const obj = asRecord(item);
    if (!obj) continue;
    const raw = firstString(obj, ["date", "trading_date", "tradingDate", "holiday_date", "holidayDate"]);
    if (raw && /^\d{4}-\d{2}-\d{2}/.test(raw)) dates.add(raw.slice(0, 10));
  }
  return [...dates].sort();
}

export interface NormalizedStatus {
  state: MarketSessionState;
  rawState: string | null;
}

/** Normalize a market-status payload for one exchange; unknown values stay UNKNOWN. */
export function normalizeMarketStatusPayload(payload: unknown, exchange: string): NormalizedStatus | null {
  const data = unwrapData(payload);
  const entries: Array<Record<string, unknown>> = [];
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    const obj = asRecord(value);
    if (!obj) return;
    entries.push(obj);
    for (const key of ["exchanges", "market", "statuses"]) {
      if (key in obj) collect(obj[key]);
    }
  };
  collect(data);
  if (entries.length === 0) return null;
  for (const entry of entries) {
    const rawExchange = firstString(entry, ["exchange", "exchange_code", "exchangeCode"]);
    if (rawExchange !== null && rawExchange.toUpperCase() !== exchange.toUpperCase()) continue;
    const rawState = firstString(entry, ["status", "market_status", "marketStatus", "state"]);
    if (rawState === null) continue;
    return { state: classifyMarketState(rawState), rawState };
  }
  return null;
}

// --- Service -----------------------------------------------------------------

export class MarketSessionCalendar {
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(private readonly options: SessionCalendarOptions) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  /**
   * Read the decision for one exchange/segment/date. Never performs provider
   * I/O: callers refresh explicitly (startup, 08:30 IST premarket, operator).
   * A missing row on a weekend is CLOSED by calendar arithmetic; anything else
   * without a verified row is UNKNOWN (fail closed).
   */
  getSession(input: { exchange: string; segment: MarketSegment; sessionDate: string }): MarketSessionDecision {
    const row = this.options.sessions.get(input.exchange, input.segment, input.sessionDate);
    if (row) return this.decisionFromRow(row, input.segment, false);
    if (isWeekendDate(input.sessionDate)) {
      return {
        exchange: input.exchange, segment: input.segment, sessionDate: input.sessionDate,
        state: "CLOSED", windows: [], source: "weekend", verified: true, stale: false, special: false,
        openMinutes: null, endMinutes: null, fetchedAtMs: 0, expiresAtMs: Number.MAX_SAFE_INTEGER
      };
    }
    return {
      exchange: input.exchange, segment: input.segment, sessionDate: input.sessionDate,
      state: "UNKNOWN", windows: [], source: "unverified", verified: false, stale: false, special: false,
      openMinutes: null, endMinutes: null, fetchedAtMs: 0, expiresAtMs: 0
    };
  }

  /** Session profile for completed-candle boundaries, or null when the calendar cannot prove a session. */
  sessionProfile(input: { exchange: string; segment: MarketSegment; sessionDate: string }): { openMinutes: number; endMinutes: number } | null {
    const decision = this.getSession(input);
    if (decision.state !== "OPEN" || decision.windows.length === 0 || decision.openMinutes === null || decision.endMinutes === null) return null;
    return { openMinutes: decision.openMinutes, endMinutes: decision.endMinutes };
  }

  /** Stored calendar rows for one date (query surface / WebUI display). */
  listForDate(sessionDate: string): MarketSession[] {
    return this.options.sessions.listForDate(sessionDate);
  }

  /** True when the date is a verified trading day (OPEN with windows). */
  isTradingDay(input: { exchange: string; segment: MarketSegment; sessionDate: string }): boolean {
    return this.getSession(input).state === "OPEN";
  }

  /**
   * Refresh one date from the official provider. Failures never overwrite a
   * verified row; UNKNOWN is persisted only when nothing verified exists.
   * Returns the resulting sessions touched by the refresh.
   */
  async refreshForDate(input: {
    sessionDate: string;
    exchanges?: string[];
    segments?: MarketSegment[];
    force?: boolean;
  }): Promise<MarketSessionRefreshResult> {
    const provider = this.options.provider;
    const exchanges = input.exchanges ?? ["NSE", "BSE"];
    const segments = input.segments ?? (["CASH", "FO"] as MarketSegment[]);
    const nowMs = this.now();
    if (!provider) {
      return { refreshed: false, reason: "no-provider", sessions: this.options.sessions.listForDate(input.sessionDate) };
    }
    let timingsPayload: unknown;
    try {
      timingsPayload = await provider.fetchTimings({ date: input.sessionDate });
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 200) : "timings-fetch-failed";
      return { refreshed: false, reason, sessions: this.options.sessions.listForDate(input.sessionDate) };
    }

    // Holidays power special-session detection only; a failure keeps the last good list.
    await this.refreshHolidays(nowMs).catch(() => null);

    const sessions: MarketSession[] = [];
    for (const exchange of exchanges) {
      // Status is authoritative for "now"; for a future date it may be absent.
      let statusState: MarketSessionState | null = null;
      try {
        const statusPayload = await provider.fetchStatus({ exchange });
        statusState = normalizeMarketStatusPayload(statusPayload, exchange)?.state ?? null;
      } catch {
        statusState = null;
      }
      const isToday = input.sessionDate === istDateString(nowMs);
      for (const segment of segments) {
        const normalized = normalizeMarketTimingsPayload(timingsPayload, segment);
        const existing = this.options.sessions.get(exchange, segment, input.sessionDate);
        if (!normalized) {
          // Fail closed: never downgrade a verified existing row with an unknown payload.
          if (!existing || existing.state === "UNKNOWN") {
            const unknown = this.makeRow(exchange, segment, input.sessionDate, "UNKNOWN", [], "timings-unparsed", nowMs);
            this.options.sessions.upsert(unknown);
            sessions.push(unknown);
          } else {
            sessions.push(existing);
          }
          continue;
        }
        let state = normalized.state;
        // Status is authoritative for "now" only when the timings payload gave
        // no windows: official special-session windows always win.
        if (isToday && statusState === "CLOSED" && normalized.windows.length === 0) state = "CLOSED";
        if (state === "UNKNOWN" && existing && existing.state !== "UNKNOWN") {
          sessions.push(existing); // never downgrade the last verified schedule for this date
          continue;
        }
        const source = state === "OPEN"
          ? `upstox:timings${statusState === "CLOSED" && isToday ? "+status-closed" : ""}`
          : state === "CLOSED" ? "upstox:timings+status" : "upstox:timings-unknown";
        const row = this.makeRow(exchange, segment, input.sessionDate, state, normalized.windows, source, nowMs);
        this.options.sessions.upsert(row);
        sessions.push(row);
      }
    }
    await this.refreshHolidays(nowMs).catch(() => null);
    return { refreshed: true, reason: null, sessions };
  }

  /** Startup/daily refresh hook: refresh only when the date has no verified row or is expired. */
  async ensureVerified(input: { sessionDate: string; exchanges?: string[]; segments?: MarketSegment[]; force?: boolean }): Promise<MarketSessionRefreshResult> {
    const exchanges = input.exchanges ?? ["NSE", "BSE"];
    const segments = input.segments ?? (["CASH", "FO"] as MarketSegment[]);
    const nowMs = this.now();
    if (!input.force) {
      const allVerified = exchanges.every((exchange) => segments.every((segment) => {
        const row = this.options.sessions.get(exchange, segment, input.sessionDate);
        return row !== null && row.state !== "UNKNOWN" && row.expiresAtMs > nowMs;
      }));
      if (allVerified) {
        return { refreshed: false, reason: null, sessions: this.options.sessions.listForDate(input.sessionDate) };
      }
    }
    return this.refreshForDate({ ...input, force: input.force ?? true });
  }

  /** Cached holiday dates (never a hardcoded list). Empty when unverified. */
  holidayDates(): string[] {
    const cached = this.options.cache?.get({
      provider: this.options.provider?.id ?? "UPSTOX", kind: MARKET_HOLIDAYS_CACHE_KIND,
      subjectKey: "NSE", paramsKey: "all"
    });
    if (!cached || cached.schemaVersion !== MARKET_INFO_CACHE_SCHEMA_VERSION) return [];
    try {
      const parsed = JSON.parse(cached.payloadJson) as unknown;
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
    } catch {
      return [];
    }
  }

  private async refreshHolidays(nowMs: number): Promise<string[] | null> {
    const provider = this.options.provider;
    if (!provider) return null;
    const payload = await provider.fetchHolidays();
    const dates = normalizeMarketHolidaysPayload(payload);
    if (!dates) return null;
    this.options.cache?.put({
      provider: provider.id, kind: MARKET_HOLIDAYS_CACHE_KIND, subjectKey: "NSE", paramsKey: "all",
      schemaVersion: MARKET_INFO_CACHE_SCHEMA_VERSION, payloadJson: JSON.stringify(dates),
      observedAtMs: nowMs, fetchedAtMs: nowMs, expiresAtMs: nowMs + HOLIDAYS_TTL_MS
    });
    return dates;
  }

  private decisionFromRow(row: MarketSession, segment: MarketSegment, stale: boolean): MarketSessionDecision {
    const windows = parseMarketSessionWindows(row.windowsJson) ?? [];
    const holiday = row.state === "OPEN" && this.holidayDates().includes(row.sessionDate);
    const special = row.state === "OPEN" && (isWeekendDate(row.sessionDate) || holiday);
    return {
      exchange: row.exchange, segment, sessionDate: row.sessionDate, state: row.state,
      windows, source: row.source, verified: row.state !== "UNKNOWN",
      stale: stale || row.expiresAtMs <= this.now(), special,
      openMinutes: windows.length > 0 ? Math.min(...windows.map((w) => w.openMinutes)) : null,
      endMinutes: windows.length > 0 ? Math.max(...windows.map((w) => w.endMinutes)) : null,
      fetchedAtMs: row.fetchedAtMs, expiresAtMs: row.expiresAtMs
    };
  }

  private makeRow(
    exchange: string, segment: MarketSegment, sessionDate: string,
    state: MarketSessionState, windows: MarketSessionWindow[], source: string, nowMs: number
  ): MarketSession {
    return {
      exchange, segment, sessionDate, state,
      windowsJson: JSON.stringify(windows),
      source,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + this.ttlMs
    };
  }
}

/** Weekends are calendar arithmetic (not a holiday list) and never require provider I/O. */
export function isWeekendDate(sessionDate: string): boolean {
  const ms = Date.parse(`${sessionDate}T00:00:00+05:30`);
  if (!Number.isFinite(ms)) return false;
  const weekday = istCalendarParts(ms).weekday;
  return weekday === 0 || weekday === 6;
}

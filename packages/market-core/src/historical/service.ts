import {
  effectiveRoutingMode,
  providerPolicySchema,
  DAY_MS,
  derivationSourceInterval,
  gapFillResultSchema,
  isBaseCandleInterval,
  istDateString,
  istDayStartMs,
  type CandleAggregationResult,
  type CandleCoverageReport,
  type AggregatedCandle,
  type CandleGap, type CandleRangeNote, type CandleRangeRequest, type CatalogWriteGuard,
  type DataUnavailableReport, type GapFillChunkResult, type GapFillResult, type HistoricalCandle,
  type HistoricalSyncConfig, type MarketSegment, type MarketSessionWindow, type ProviderId,
  type ProviderInstrumentMapping, type ProvisionalPreview, type RetentionSettings, type RoutingMode,
  type UnavailableReasonCode
} from "@markethub/contracts";
import type { CatalogRepository } from "../types";
import { aggregateCandles, type SessionWindowDay } from "./aggregation";
import { assessGaps } from "./gaps";
import { assessCandleCoverage, buildCoverageDays, COVERAGE_MAX_DAYS, mergeMissingRanges } from "./coverage";
import { buildProvisionalPreview, type PreviewQuoteSource } from "./preview";
import { normalizeCandleStartMs } from "./candle-time";
import { availabilityStartMs } from "./backfill";
import { planHistoricalChunks } from "./schedule";

/** Structural seams — market-core never imports the database package. */
export interface CandleStore {
  getCandles(canonicalId: string, interval: HistoricalCandle["interval"], fromMs: number, toMs: number): HistoricalCandle[];
  getCoveredTimestamps(canonicalId: string, interval: HistoricalCandle["interval"], fromMs: number, toMs: number): number[];
  /** P2 streaming page (indexed keyset scan). Optional for legacy test doubles. */
  getCandleTimestampsPage?(
    canonicalId: string,
    interval: HistoricalCandle["interval"],
    fromMs: number,
    toMs: number,
    afterTsMs: number | null,
    limit?: number
  ): number[];
  getRangeNotes(canonicalId: string, interval: HistoricalCandle["interval"], fromMs: number, toMs: number): CandleRangeNote[];
  /** Counters are optional so simple test doubles still satisfy the seam; the
   * SQLite repository reports inserted/unchanged/conflicts/refreshed plus the
   * P2 finalization counters. */
  upsertCandles(
    candles: HistoricalCandle[],
    options?: { refresh?: boolean; finalize?: boolean; baseOnly?: boolean }
  ): {
    conflicts: number; inserted?: number; unchanged?: number; refreshed?: number;
    finalized?: number; rejectedProvisional?: number; rejectedDerived?: number; rejectedInvalid?: number;
  };
  addRangeNote(note: CandleRangeNote): void;
  /** One caller-owned transaction (no provider I/O inside). Optional for doubles. */
  withWriteTransaction?<T>(fn: () => T): { committed: true; value: T } | { committed: false; reason: "WRITE_BUSY" };
}

/**
 * Calendar seam for session-aligned reads and coverage. Structurally satisfied
 * by MarketSessionCalendar's getSession decision.
 */
export interface HistoricalCalendarSource {
  getSession(input: { exchange: string; segment: MarketSegment; sessionDate: string }): {
    state: "OPEN" | "CLOSED" | "UNKNOWN";
    windows: MarketSessionWindow[];
  };
}

/** In-memory live quote seam for provisional previews (never persisted). */
export interface LivePreviewSource {
  getSelectedQuote(canonicalId: string): PreviewQuoteSource | null;
}

export interface RetentionReader {
  getRetention(): { valid: boolean; settings: RetentionSettings | null; error: string | null };
}

/** Outcome of a provider fetch: candles plus an explicit no-data signal. */
export interface HistoricalFetchOutcome {
  candles: HistoricalCandle[];
  /** Explicit provider `no_data` for the requested range — authoritative, permanent. */
  noData?: boolean;
}

/**
 * Deterministic AUTO-routing signals a provider seam may report (P1-03).
 * Every field is optional: an absent signal means "not reported" and the
 * comparator falls through to the next criterion instead of inventing a value.
 */
export interface ProviderRoutingSignal {
  /**
   * Epoch ms of the last successful fetch through this provider instance
   * (freshness/completeness evidence). A measured success outranks no
   * measurement; between two measured providers the more recent wins.
   */
  lastSuccessAtMs?: number | null;
  /**
   * Physical requests this provider needs for the operation, when it can be
   * derived from documented server-side chunk limits. Compared only when both
   * providers report it.
   */
  requestsForOperation?: number | null;
  /**
   * Remaining requests for today from the durable rate-gate state. Compared
   * only when both providers report it.
   */
  remainingQuota?: number | null;
}

/** Provider seam implemented by broker adapters; no apps/api imports. */
export interface HistoricalProvider {
  readonly id: ProviderId;
  fetchCandles(request: CandleRangeRequest, options?: { signal?: AbortSignal }): Promise<HistoricalFetchOutcome>;
  /**
   * Optional capability declaration used by AUTO routing. Absent means
   * "historical candles supported" (every registered provider is capable).
   */
  readonly capabilities?: { expired?: boolean };
  /**
   * Optional eligibility probe for AUTO routing (auth, cooldown, quota).
   * Absent means eligible; a failing fetch is still classified per provider
   * and never blocks an alternate provider.
   */
  getEligibility?(): { eligible: boolean; reason?: string };
  /**
   * Optional AUTO ordering signals (freshness, request cost, remaining
   * quota). Absent fields fall through to the next ordering criterion.
   */
  getRoutingSignal?(): ProviderRoutingSignal;
}

export interface HistoricalServiceOptions {
  candles: CandleStore;
  settings: RetentionReader;
  providers: HistoricalProvider[];
  now?: () => number;
  /** G0-C: optional injected write guard for background skip/retry (§7 #22). */
  writeGuard?: CatalogWriteGuard;
  /**
   * Canonical catalog seam used to resolve provider-native identifiers for
   * on-demand fetches. Optional for legacy/test construction; production
   * composition MUST pass it so canonical-ID-only requests can be fulfilled
   * without callers supplying broker-native symbols.
   */
  catalog?: CatalogRepository;
  /**
   * WebUI-owned default routing applied when a request carries no explicit
   * routingMode (the persisted AUTO/MANUAL/PREFER setting). Per-request
   * values always win.
   */
  defaultRouting?: () => { mode: RoutingMode; provider: ProviderId | null };
  /** P2 session calendar for session-aligned aggregation and coverage verification. */
  calendar?: HistoricalCalendarSource;
  /** P2 in-memory live quote source for provisional previews. */
  live?: LivePreviewSource;
}

export interface CoverageStatus {
  gaps: CandleGap[];
  /** Authoritative permanent restrictions for the requested window. */
  unavailableNotes: CandleRangeNote[];
}

export interface HistoricalFetchResult {
  /** Canonical persisted candles for the requested [fromMs, toMs] window
   * (inclusive on candle-start tsMs), read back from the store after this
   * call. Conflicting provider observations are never duplicated here:
   * cross-provider rejects are counted in `conflicts` and recorded as
   * CONFLICT range notes by the store; same-response collapses are counted
   * in `conflicts` only. */
  candles: HistoricalCandle[];
  gaps: CandleGap[];
  unavailable: DataUnavailableReport[];
  conflicts: number;
  providersTried: ProviderId[];
  /** Replay-safe persistence totals for this call (repository counters). */
  persisted: {
    inserted: number; unchanged: number; conflicts: number; refreshed: number;
    finalized?: number; rejectedProvisional?: number; rejectedDerived?: number; rejectedInvalid?: number;
  };
  /** Per-provider classification used by the scheduler to decide whether a
   * chunk may be checkpointed: PERSISTED rows, authoritative NO_DATA or
   * PERMANENT restriction, plain EMPTY, or unresolved TRANSIENT/AUTH. */
  providerOutcomes?: Array<{
    provider: ProviderId;
    outcome: "PERSISTED" | "NO_DATA" | "PERMANENT" | "EMPTY" | "TRANSIENT" | "AUTH" | "DEFERRED";
  }>;
  /** G0-C #22: true when the background cycle was skipped because refresh owns
   * the write permit. No DB mutation, no success status, retry on next tick. */
  skipped?: boolean;
  reason?: "CATALOG_WRITE_BUSY" | "INITIAL_BACKFILL_REQUIRED";
  retryable?: boolean;
  /** True when at least one provider attempt failed for a missing/expired credential. */
  authRequired?: boolean;
  /** Requested routing mode (AUTO | MANUAL | PREFER) for this operation. */
  requestedMode?: RoutingMode;
}

export interface ChunkFetchOutcome {
  /** Canonical, window-filtered, deduplicated candles from every provider. */
  candles: HistoricalCandle[];
  /** Range notes the caller must persist together with the chunk. */
  notes: CandleRangeNote[];
  unavailable: DataUnavailableReport[];
  providerOutcomes: NonNullable<HistoricalFetchResult["providerOutcomes"]>;
  providersTried: ProviderId[];
  authRequired: boolean;
  collapsedConflicts: number;
  /** Requested routing mode persisted with the job/operation. */
  requestedMode?: RoutingMode;
}

export interface RetentionCleanupResult {

  ran: boolean;
  reason: string | null;
  candlesDeleted: number;
  snapshotsDeleted: number;
}

/** Strip aggregation-only metadata so derived reads stay plain candles for legacy consumers. */
function toHistoricalCandle(candle: AggregatedCandle): HistoricalCandle {
  const { constituentCount: _c, expectedConstituents: _e, coverage: _v, oiObservedAtMs: _o, ...rest } = candle;
  return {
    canonicalId: rest.canonicalId, interval: rest.interval, tsMs: rest.tsMs,
    open: rest.open, high: rest.high, low: rest.low, close: rest.close,
    volume: rest.volume, oi: rest.oi, provider: rest.provider,
    provenance: rest.provenance, receivedAtMs: rest.receivedAtMs,
    ...(rest.provisional !== undefined ? { provisional: rest.provisional } : {})
  };
}

export class HistoricalCandleService {
  private readonly now: () => number;
  constructor(private readonly options: HistoricalServiceOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  getCached(request: CandleRangeRequest): HistoricalCandle[] {
    // P2 derived-interval retirement: canonical derived reads are computed
    // from base intervals and NEVER served from legacy stored 5m+ rows.
    if (!isBaseCandleInterval(request.interval)) {
      return this.getDerivedCandles(request).candles.map(toHistoricalCandle);
    }
    return this.options.candles.getCandles(request.canonicalId, request.interval, request.fromMs, request.toMs);
  }

  getCoverage(request: CandleRangeRequest): CandleGap[] {
    const covered = this.options.candles.getCoveredTimestamps(request.canonicalId, request.interval, request.fromMs, request.toMs);
    const notes = this.options.candles.getRangeNotes(request.canonicalId, request.interval, request.fromMs, request.toMs);
    return assessGaps(request, covered, notes);
  }

  /**
   * Gap-aware coverage report (P2): expected starts come from the verified
   * session calendar, stored rows are streamed in bounded pages and
   * authoritative UNAVAILABLE notes suppress their ranges. Without a calendar
   * the basis is SESSION_UNKNOWN and `complete` is never true.
   */
  getCoverageReport(request: CandleRangeRequest, options: { maxDays?: number } = {}): CandleCoverageReport {
    const { days, truncated } = buildCoverageDays({
      fromMs: request.fromMs,
      toMs: request.toMs,
      maxDays: options.maxDays ?? COVERAGE_MAX_DAYS,
      decideDay: (dayStartMs) => this.calendarDay(request.canonicalId, dayStartMs)
    });
    const notes = this.options.candles.getRangeNotes(request.canonicalId, request.interval, request.fromMs, request.toMs);
    return assessCandleCoverage({
      canonicalId: request.canonicalId,
      interval: request.interval,
      fromMs: request.fromMs,
      toMs: request.toMs,
      days,
      daysTruncated: truncated,
      readStoredPage: this.storedTimestampPage(request),
      notes
    });
  }

  /**
   * Full coverage status: candidate gaps PLUS authoritative unavailable
   * periods. With a calendar the gaps come from the gap-aware report (a
   * session is complete only when no gaps remain); without one the legacy
   * approximation is kept, explicitly unconfirmed.
   */
  getCoverageStatus(request: CandleRangeRequest): CoverageStatus {
    const notes = this.options.candles.getRangeNotes(request.canonicalId, request.interval, request.fromMs, request.toMs);
    const unavailableNotes = notes.filter((n) => n.kind === "UNAVAILABLE");
    if (!this.options.calendar) {
      this.lastCoverageReport = null;
      return { gaps: this.getCoverage(request), unavailableNotes };
    }
    const report = this.getCoverageReport(request);
    const gaps: CandleGap[] = report.missing.map((range) => ({
      canonicalId: request.canonicalId,
      interval: request.interval,
      fromMs: range.fromMs,
      toMs: range.toMs,
      basis: "CALENDAR_BACKED",
      confirmed: false,
      reason: report.basis === "CALENDAR_BACKED"
        ? "missing candle in a verified session window"
        : "missing candle; older session status unverified"
    }));
    this.lastCoverageReport = report;
    return { gaps, unavailableNotes };
  }

  /** Latest report produced by getCoverageStatus (route/MCP metadata; bounded). */
  private lastCoverageReport: CandleCoverageReport | null = null;

  getLastCoverageReport(): CandleCoverageReport | null {
    return this.lastCoverageReport;
  }

  // --- P2: local derivation, preview and gap-fill ---------------------------------

  /** In-flight fills keyed by the full request identity (see gapFillIdentity). */
  private readonly gapFillsInFlight = new Map<string, Promise<GapFillResult>>();

  /** Exchange/segment scope from the canonical ID (same convention as the runner). */
  private instrumentScope(canonicalId: string): { exchange: string; segment: MarketSegment } {
    const parts = canonicalId.split("|");
    return {
      exchange: parts[1] ?? "NSE",
      segment: (parts[2] ?? "").toUpperCase() === "FO" ? "FO" : "CASH"
    };
  }

  /** Verified calendar decision for one IST day, or null when unverified/unavailable. */
  private calendarDay(canonicalId: string, dayStartMs: number): { state: "OPEN" | "CLOSED" | "UNKNOWN"; windows: MarketSessionWindow[] } | null {
    const calendar = this.options.calendar;
    if (!calendar) return null;
    try {
      const decision = calendar.getSession({ ...this.instrumentScope(canonicalId), sessionDate: istDateString(dayStartMs) });
      return { state: decision.state, windows: decision.windows };
    } catch {
      return null;
    }
  }

  /**
   * Documented default session used only when no verified calendar decision
   * exists. It is explicitly labelled DEFAULT by consumers; it is never
   * presented as an official schedule. Cash 09:15-15:30, F&O 09:15-15:45.
   */
  private defaultWindows(canonicalId: string): MarketSessionWindow[] {
    const { segment } = this.instrumentScope(canonicalId);
    return [{ openMinutes: 9 * 60 + 15, endMinutes: segment === "FO" ? 15 * 60 + 45 : 15 * 60 + 30 }];
  }

  /** Streaming source pages: one bounded page alive at a time (no full-array load). */
  private *readCandlePages(canonicalId: string, interval: HistoricalCandle["interval"], fromMs: number, toMs: number): Generator<HistoricalCandle> {
    let cursor = fromMs;
    for (;;) {
      const page = this.options.candles.getCandles(canonicalId, interval, cursor, toMs);
      if (page.length === 0) return;
      yield* page;
      const last = page[page.length - 1]!.tsMs;
      if (last >= toMs) return;
      cursor = last + 1;
    }
  }

  /**
   * Bounded stored-timestamp pager. Production implements the indexed keyset
   * page; a legacy test double without it is read once and sliced (compat only,
   * never the production path).
   */
  private storedTimestampPage(request: CandleRangeRequest): (afterTsMs: number | null, limit: number) => number[] {
    const store = this.options.candles;
    if (store.getCandleTimestampsPage) {
      return (after, limit) =>
        store.getCandleTimestampsPage!(request.canonicalId, request.interval, request.fromMs, request.toMs, after, limit);
    }
    let loaded: number[] | null = null;
    return (after, limit) => {
      loaded ??= [...store.getCoveredTimestamps(request.canonicalId, request.interval, request.fromMs, request.toMs)].sort((a, b) => a - b);
      let index = 0;
      if (after !== null) while (index < loaded.length && loaded[index]! <= after) index++;
      return loaded.slice(index, index + limit);
    };
  }

  /**
   * Canonical derived read (P2): aggregate 5m/15m/30m/60m from stored 1m and
   * W/M from stored 1D. Legacy stored derived rows are never consulted. The
   * source is streamed page by page; only aggregated buckets are retained.
   * Bounded: 31 days for a 1m source, 400 days for a 1D source.
   */
  getDerivedCandles(request: CandleRangeRequest): CandleAggregationResult {
    const sourceInterval = derivationSourceInterval(request.interval);
    const empty = (reason: string): CandleAggregationResult => ({
      canonicalId: request.canonicalId,
      sourceInterval: sourceInterval ?? "1D",
      targetInterval: request.interval,
      fromMs: request.fromMs,
      toMs: request.toMs,
      sessionSource: "NONE",
      candles: [],
      partialBuckets: [],
      expectedBuckets: 0,
      unverifiedDays: 0,
      complete: false,
      reason
    });
    if (sourceInterval === null) return empty("base interval: read stored candles");
    if (request.fromMs > request.toMs) return empty("invalid range");
    const maxDays = sourceInterval === "1m" ? 31 : 400;
    const spanDays = Math.ceil((request.toMs - request.fromMs + 1) / DAY_MS);
    if (spanDays > maxDays) return empty(`range exceeds ${maxDays} days for a ${sourceInterval} source`);
    const target = request.interval;
    // One calendar lookup per IST day, reused by every candle and the
    // expected-bucket walk (a 30-day 1m read otherwise asks per minute).
    const dayCache = new Map<number, SessionWindowDay | null>();
    const windowsForDay = (dayStartMs: number): SessionWindowDay | null => {
      if (dayCache.has(dayStartMs)) return dayCache.get(dayStartMs)!;
      const decision = this.calendarDay(request.canonicalId, dayStartMs);
      const value: SessionWindowDay | null = decision
        ? decision.state === "UNKNOWN"
          ? null // fail closed: counted unverified, never assumed
          : { dayStartMs, windows: decision.windows, source: "CALENDAR" as const }
        : { dayStartMs, windows: this.defaultWindows(request.canonicalId), source: "DEFAULT" as const };
      dayCache.set(dayStartMs, value);
      return value;
    };
    const tradingDayCache = new Map<number, boolean | null>();
    const isTradingDay = (dayStartMs: number): boolean | null => {
      if (tradingDayCache.has(dayStartMs)) return tradingDayCache.get(dayStartMs)!;
      const decision = this.calendarDay(request.canonicalId, dayStartMs);
      const value: boolean | null = decision && decision.state !== "UNKNOWN"
        ? decision.state === "OPEN"
        : null; // fail closed: UNKNOWN (and no calendar) is unverified, never "not a trading day"
      tradingDayCache.set(dayStartMs, value);
      return value;
    };
    return aggregateCandles({
      canonicalId: request.canonicalId,
      source: this.readCandlePages(request.canonicalId, sourceInterval, request.fromMs, request.toMs),
      sourceInterval,
      targetInterval: target,
      fromMs: request.fromMs,
      toMs: request.toMs,
      maxDays,
      windowsForDay,
      isTradingDay
    });
  }

  /**
   * Provisional forming bucket from in-memory live values (never persisted).
   * The quote source is the live component store; only a verified session
   * window produces a candle and the result is always flagged provisional.
   */
  getProvisionalPreview(request: CandleRangeRequest): ProvisionalPreview {
    const nowMs = this.now();
    const dayStartMs = istDayStartMs(nowMs);
    const decision = this.calendarDay(request.canonicalId, dayStartMs);
    const windows = decision
      ? decision.windows
      : this.defaultWindows(request.canonicalId);
    const sessionSource = decision ? "CALENDAR" : this.options.calendar ? "NONE" : "DEFAULT";
    return buildProvisionalPreview({
      canonicalId: request.canonicalId,
      interval: request.interval,
      nowMs,
      dayStartMs,
      windows,
      sessionSource,
      quote: this.options.live?.getSelectedQuote(request.canonicalId) ?? null
    });
  }

  /**
   * On-demand gap-fill (P2): detect missing base-interval ranges from actual
   * rows + notes + calendar, fetch them in provider-safe chunks, commit each
   * chunk durably (one transaction per instrument commit, no network inside),
   * and report the remaining gaps honestly.
   *
   * Identical concurrent calls share ONE in-flight fill: a waiter awaits the
   * same promise and receives the same outcome (marked `deduplicated: true`)
   * or the same error, instead of re-executing. Calls that differ in range,
   * provider, routing, listing bounds or chunk budget have different
   * identities and run concurrently.
   */
  async fillGaps(
    request: CandleRangeRequest,
    options: {
      maxChunks?: number;
      signal?: AbortSignal;
      onChunkCommitted?: (chunk: GapFillChunkResult) => void;
      listingFromMs?: number;
      listingToMs?: number;
    } = {}
  ): Promise<GapFillResult> {
    const key = this.gapFillIdentity(request, options);
    const inFlight = this.gapFillsInFlight.get(key);
    if (inFlight) {
      // True dedupe: join the identical fill. A rejection propagates to every
      // waiter unchanged; a success is the shared outcome, only marked as joined.
      const result = await inFlight;
      return { ...result, deduplicated: true };
    }
    const run = this.fillGapsUnlocked(request, options);
    this.gapFillsInFlight.set(key, run);
    try {
      return await run;
    } finally {
      if (this.gapFillsInFlight.get(key) === run) this.gapFillsInFlight.delete(key);
    }
  }

  /**
   * Stable identity of an in-flight fill: every input that can change what is
   * fetched or returned. Per-caller callbacks and abort signals are excluded.
   */
  private gapFillIdentity(
    request: CandleRangeRequest,
    options: { maxChunks?: number; listingFromMs?: number; listingToMs?: number }
  ): string {
    return JSON.stringify([
      request.canonicalId,
      request.interval,
      request.fromMs,
      request.toMs,
      request.provider ?? null,
      request.nativeIdentifier ?? null,
      request.expired ?? null,
      request.sessionEndMinutes ?? null,
      request.routingMode ?? null,
      options.listingFromMs ?? null,
      options.listingToMs ?? null,
      options.maxChunks ?? null
    ]);
  }

  private async fillGapsUnlocked(
    request: CandleRangeRequest,
    options: {
      maxChunks?: number;
      signal?: AbortSignal;
      onChunkCommitted?: (chunk: GapFillChunkResult) => void;
      listingFromMs?: number;
      listingToMs?: number;
    }
  ): Promise<GapFillResult> {
    const fromMs = Math.max(request.fromMs, options.listingFromMs ?? request.fromMs);
    const toMs = Math.min(request.toMs, options.listingToMs ?? request.toMs);
    const bounded: CandleRangeRequest = { ...request, fromMs, toMs };
    const base = {
      canonicalId: request.canonicalId, interval: request.interval, fromMs, toMs,
      missingBefore: [] as GapFillResult["missingBefore"], chunks: [] as GapFillChunkResult[],
      remaining: [] as GapFillResult["remaining"], unavailable: [] as GapFillResult["unavailable"],
      providersTried: [] as ProviderId[], deduplicated: false
    };
    if (fromMs > toMs) {
      return gapFillResultSchema.parse({ ...base, status: "PARTIAL", remaining: [{ fromMs: request.fromMs, toMs: request.toMs }], reason: "listing bounds exclude the requested range" });
    }
    const before = this.getCoverageReport(bounded);
    base.missingBefore = before.missing;
    if (before.basis !== "CALENDAR_BACKED") {
      return gapFillResultSchema.parse({ ...base, status: "UNAVAILABLE", remaining: [{ fromMs, toMs }], reason: "session calendar unavailable: missing ranges cannot be verified, nothing fetched" });
    }
    if (before.missing.length === 0 && before.complete) {
      return gapFillResultSchema.parse({ ...base, status: "NO_GAPS", reason: null });
    }
    if (before.missing.length === 0 && !before.complete) {
      return gapFillResultSchema.parse({ ...base, status: "PARTIAL", remaining: [{ fromMs, toMs }], reason: before.truncated ? "coverage assessment truncated" : "coverage unverified" });
    }
    const planned: Array<{ fromMs: number; toMs: number }> = [];
    // Coverage keeps exact runs; planning merges adjacent runs so one multi-day
    // backfill is split by provider limits, not by IST day boundaries.
    const mergeGapMs = request.interval === "1D" ? 7 * DAY_MS : 3 * DAY_MS;
    for (const range of mergeMissingRanges(before.missing, mergeGapMs)) {
      for (const chunk of planHistoricalChunks(range.fromMs, range.toMs, request.interval)) planned.push(chunk);
    }
    const maxChunks = Math.max(1, Math.min(options.maxChunks ?? 8, 200));
    const selected = planned.slice(0, maxChunks);
    const providers = new Set<ProviderId>();
    let stopped: string | null = null;
    for (const chunk of selected) {
      if (options.signal?.aborted) { stopped = "cancelled"; break; }
      let outcome;
      let persisted;
      try {
        outcome = await this.fetchChunk(
          { ...bounded, fromMs: chunk.fromMs, toMs: chunk.toMs },
          options.signal ? { signal: options.signal } : {}
        );
        persisted = await this.persistChunk({ ...bounded, fromMs: chunk.fromMs, toMs: chunk.toMs }, outcome);
      } catch (error) {
        if ((error as { code?: string } | null)?.code === "CATALOG_WRITE_BUSY") {
          stopped = "write coordinator busy";
          break;
        }
        throw error;
      }
      for (const p of outcome.providersTried) providers.add(p);
      base.unavailable.push(...persisted.unavailable);
      const chunkResult: GapFillChunkResult = {
        fromMs: chunk.fromMs, toMs: chunk.toMs,
        inserted: persisted.persisted.inserted,
        unchanged: persisted.persisted.unchanged,
        conflicts: persisted.persisted.conflicts,
        refreshed: persisted.persisted.refreshed,
        providersTried: outcome.providersTried
      };
      base.chunks.push(chunkResult);
      options.onChunkCommitted?.(chunkResult);
      if (persisted.skipped) { stopped = "write coordinator busy"; break; }
      const hasAuth = outcome.authRequired || outcome.providerOutcomes.some((o) => o.outcome === "AUTH");
      const onlyDeferred = outcome.providerOutcomes.length > 0 && outcome.providerOutcomes.every((o) => o.outcome === "DEFERRED");
      if (hasAuth) { stopped = "auth required"; break; }
      if (onlyDeferred) { stopped = "rate limited"; break; }
    }
    base.providersTried = [...providers];
    const after = this.getCoverageReport(bounded);
    base.remaining = after.missing;
    const exhaustedPlan = planned.length > selected.length;
    if (stopped !== null) {
      return gapFillResultSchema.parse({
        ...base,
        status: stopped === "cancelled" ? "PARTIAL" : "UNAVAILABLE",
        reason: stopped
      });
    }
    if (after.missing.length === 0 && after.complete) {
      return gapFillResultSchema.parse({ ...base, status: "COMPLETE", reason: null });
    }
    return gapFillResultSchema.parse({
      ...base,
      status: exhaustedPlan ? "LIMIT_REACHED" : "PARTIAL",
      reason: exhaustedPlan ? "chunk budget reached" : "remaining gaps could not be resolved"
    });
  }

  /**
   * Provider fetch phase (NO writes): resolves mappings, calls providers in
   * order, canonicalizes/filters candles and collects the notes the caller
   * must persist. The scheduler commits this outcome atomically with its job
   * checkpoint; `fetchOnDemand` persists it immediately (same code path).
   */
  async fetchChunk(
    baseRequest: CandleRangeRequest,
    options: { signal?: AbortSignal; enforceAvailability?: boolean } = {}
  ): Promise<ChunkFetchOutcome> {
    const throwIfAborted = (): void => {
      if (options.signal?.aborted) throw Object.assign(new Error("Historical request aborted"), { name: "AbortError" });
    };
    throwIfAborted();
    const routing = this.resolveRouting(baseRequest);
    const requestedMode = routing.mode;
    const mappings = this.options.catalog
      ? await this.options.catalog.listMappingsByCanonicalId(baseRequest.canonicalId)
      : null;
    const providers = this.selectProviders(routing, mappings, baseRequest.expired === true);
    const providersTried: ProviderId[] = [];
    const unavailable: DataUnavailableReport[] = [];
    const notes: CandleRangeNote[] = [];
    const allCandles: HistoricalCandle[] = [];
    let collapsedConflictsTotal = 0;
    let authRequired = false;
    const providerOutcomes: NonNullable<HistoricalFetchResult["providerOutcomes"]> = [];
    // WP 4B-1b expired-resolution seam: expired requests resolve from the
    // most recent mapping (including closed/REMOVED rows) via mapping
    // history, not from current-only mappings. Fall back to the current
    // list only for test doubles that lack the history method; production
    // SqliteCatalogRepository implements listMappingHistoryByCanonicalId
    // (ordered validFrom DESC, createdAt DESC, id DESC).
    let expiredMappings: ProviderInstrumentMapping[] | null = null;
    if (baseRequest.expired === true && this.options.catalog) {
      expiredMappings = typeof this.options.catalog.listMappingHistoryByCanonicalId === "function"
        ? await this.options.catalog.listMappingHistoryByCanonicalId(baseRequest.canonicalId)
        : mappings;
    }

    // Gap-driven failover (P1): each provider is asked only for ranges not
    // yet resolved by an earlier provider. A range resolves when a provider
    // returns candles for it; failed/empty/no-data attempts leave it pending
    // (no_data stays provider-specific, matching alternate-fill semantics).
    const pending: Array<{ fromMs: number; toMs: number }> = [{ fromMs: baseRequest.fromMs, toMs: baseRequest.toMs }];
    const maxSegmentsPerProvider = 8;

    for (const provider of providers) {
      throwIfAborted(); // cancellation is checked between providers
      if (pending.length === 0) break;
      for (const segment of pending.slice(0, maxSegmentsPerProvider)) {
      const request: CandleRangeRequest = { ...baseRequest, fromMs: segment.fromMs, toMs: segment.toMs };
      throwIfAborted(); // cancellation is checked between segments too
      // Authoritative UNAVAILABLE notes are permanent: do not retry the same
      // provider for a range it already reported as permanently unavailable
      // (no config/entitlement-change signal exists in M5). Skip only when a
      // note FULLY covers the request — a partial overlap must not suppress
      // the fetchable remainder. Alternate providers are still tried, and an
      // existing note is retained.
      const existingNotes = this.options.candles.getRangeNotes(
        request.canonicalId, request.interval, request.fromMs, request.toMs
      );
      if (existingNotes.some((n) =>
        n.kind === "UNAVAILABLE" && n.provider === provider.id &&
        n.rangeStartMs <= request.fromMs && n.rangeEndMs >= request.toMs
      )) {
        // The note is the persisted evidence: classify as authoritative for
        // this range so a fully-noted chunk can still checkpoint.
        providerOutcomes.push({ provider: provider.id, outcome: "PERMANENT" });
        continue;
      }

      // WP5P-2 option B (owner decision 2026-12-14): scheduled/backfill job
      // fetches enforce documented provider availability at runtime. A range
      // entirely before availability is authoritative DATE_LIMIT/PERMANENT
      // without consuming a provider attempt (never DEFERRED: a fixed
      // historical range can never become available later). Interactive
      // on-demand fetches do not set the flag and stay warn-only.
      let availabilityClampFromMs: number | null = null;
      // Expired-contract requests keep warn-only behavior: their availability
      // windows differ from active history and need a separate decision
      // before expired backfills are scheduled through the runner.
      if (options.enforceAvailability && request.expired !== true) {
        const start = availabilityStartMs(provider.id, request.interval, this.now());
        if (start !== null && request.toMs < start) {
          const detail = `Requested range ends before the documented ${provider.id} availability for ${request.interval} (from ${new Date(start).toISOString()}); not attempted`;
          unavailable.push({
            canonicalId: request.canonicalId, interval: request.interval,
            fromMs: request.fromMs, toMs: request.toMs, provider: provider.id,
            reasonCode: "DATE_LIMIT", detail
          });
          notes.push(this.toNote(request, provider.id, "DATE_LIMIT", detail));
          providerOutcomes.push({ provider: provider.id, outcome: "PERMANENT" });
          continue;
        }
        if (start !== null && request.fromMs < start) availabilityClampFromMs = start;
      }

      let providerRequest = request;
      if (mappings !== null) {
        if (request.expired === true) {
          // Expired path (WP 4B-1b): resolve from the most recent mapping
          // including closed rows. Caller-supplied nativeIdentifier is never
          // trusted when a catalog is present — it is replaced by the
          // catalog-resolved expired identifier, exactly as the active path
          // replaces it with the ACTIVE mapping's identifier. No mapping /
          // invalid shape / missing expiry fails closed as REQUEST_ERROR
          // without calling the provider; preference/fallback and
          // providersTried semantics are otherwise unchanged.
          const resolved = await this.resolveExpiredNativeIdentifier(
            request, provider.id, expiredMappings ?? mappings
          );
          if (!resolved.ok) {
            unavailable.push({
              canonicalId: request.canonicalId, interval: request.interval,
              fromMs: request.fromMs, toMs: request.toMs, provider: provider.id,
              reasonCode: "REQUEST_ERROR",
              detail: resolved.detail
            });
            continue;
          }
          providerRequest = { ...request, nativeIdentifier: resolved.nativeIdentifier };
        } else {
          const active = mappings.find((m) => m.provider === provider.id && m.status === "ACTIVE");
          if (!active) {
            unavailable.push({
              canonicalId: request.canonicalId, interval: request.interval,
              fromMs: request.fromMs, toMs: request.toMs, provider: provider.id,
              reasonCode: "REQUEST_ERROR",
              detail: "No active catalog mapping for provider"
            });
            continue;
          }
          providerRequest = { ...request, nativeIdentifier: active.nativeIdentifier };
        }
      }

      if (availabilityClampFromMs !== null) {
        // Partial overlap: fetch only the available remainder from this
        // provider and record the unavailable head as evidence. Alternate
        // providers are still tried for the head under their own windows.
        const detail = `Requested range starts before the documented ${provider.id} availability for ${request.interval} (from ${new Date(availabilityClampFromMs).toISOString()}); earlier part not attempted`;
        unavailable.push({
          canonicalId: request.canonicalId, interval: request.interval,
          fromMs: request.fromMs, toMs: availabilityClampFromMs - 1, provider: provider.id,
          reasonCode: "DATE_LIMIT", detail
        });
        notes.push(this.toNote(
          { ...request, toMs: availabilityClampFromMs - 1 }, provider.id, "DATE_LIMIT", detail
        ));
        providerRequest = { ...providerRequest, fromMs: availabilityClampFromMs };
      }

      providersTried.push(provider.id);
      try {
        const outcome = await provider.fetchCandles(providerRequest, options);
        throwIfAborted();
        // Canonicalize period-class candle starts (exchange-local) before any
        // filtering/persistence: providers disagree on daily/weekly/monthly
        // timestamp conventions for the same IST trading date. Dedupe by
        // canonical tsMs within this outcome (first wins) so two raw
        // timestamps collapsing to one period cannot double-write.
        const byTs = new Map<number, HistoricalCandle>();
        let collapsedConflicts = 0;
        for (const raw of outcome.candles) {
          const tsMs = normalizeCandleStartMs(raw.tsMs, raw.interval);
          const canonical = tsMs === raw.tsMs ? raw : { ...raw, tsMs };
          const prior = byTs.get(tsMs);
          if (!prior) { byTs.set(tsMs, canonical); continue; }
          // Same period twice in one response: keep the first, but count a
          // genuine value disagreement as a conflict (never drop it silently).
          if (
            prior.open !== canonical.open || prior.high !== canonical.high ||
            prior.low !== canonical.low || prior.close !== canonical.close ||
            prior.volume !== canonical.volume || prior.oi !== canonical.oi
          ) collapsedConflicts++;
        }
        // Defense in depth: never return or persist candles outside the
        // exact requested [fromMs, toMs] window (inclusive on candle-start
        // tsMs), whatever a provider adapter returned. Upstox date-only
        // params are the known case; the adapter also filters per chunk.
        const inRange = [...byTs.values()].filter(
          (c) => c.tsMs >= request.fromMs && c.tsMs <= request.toMs
        );
        allCandles.push(...inRange);
        collapsedConflictsTotal += collapsedConflicts;
        if (outcome.noData) {
          // Explicit provider no_data is authoritative and permanent: record an
          // attributed UNAVAILABLE note, never fabricate candles, and allow an
          // alternate provider to fill the range.
          const report: DataUnavailableReport = {
            canonicalId: request.canonicalId, interval: request.interval,
            fromMs: request.fromMs, toMs: request.toMs, provider: provider.id,
            reasonCode: "NO_DATA", detail: "provider returned no_data for the requested range"
          };
          unavailable.push(report);
          notes.push(this.toNote(request, provider.id, "NO_DATA", report.detail));
          providerOutcomes.push({ provider: provider.id, outcome: "NO_DATA" });
        } else if (inRange.length > 0) {
          // AUTO resolves this range: later providers are never asked to
          // re-fetch a successfully fetched range. PREFER keeps the legacy
          // merge-all comparison semantics; MANUAL has one provider anyway.
          if (requestedMode === "AUTO") {
            const at = pending.indexOf(segment);
            if (at >= 0) pending.splice(at, 1);
          }
          providerOutcomes.push({ provider: provider.id, outcome: "PERSISTED" });
        } else {
          providerOutcomes.push({ provider: provider.id, outcome: "EMPTY" });
        }
      } catch (error) {
        // Only a caller abort is cancellation. A provider timeout also surfaces
        // as AbortError, but the caller signal is untouched: classify that as a
        // transient provider error and let fallback proceed (plan §5.14).
        if (options.signal?.aborted) throw error;
        const code = (error as { code?: string } | null)?.code;
        // A rate-gate deferral for THIS provider must not discard another
        // provider's successful fetch: record it and continue. The runner
        // advances only when rows persisted, and never on a zero-data chunk
        // while any provider is deferred.
        if (code === "RATE_GATE_DEFERRED") {
          providerOutcomes.push({ provider: provider.id, outcome: "DEFERRED" });
          continue;
        }
        // A busy write permit is not a provider failure: never swallow it into
        // a report the runner could mistake for a completed chunk.
        if (code === "CATALOG_WRITE_BUSY") throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("AUTH_REQUIRED") || message.includes("TOKEN_EXPIRED")) {
          authRequired = true;
          providerOutcomes.push({ provider: provider.id, outcome: "AUTH" });
        } else {
          providerOutcomes.push({ provider: provider.id, outcome: "TRANSIENT" });
        }
        const report = this.toUnavailable(request, provider.id, error);
        if (report) {
          unavailable.push(report);
          // Only permanent/request-specific reasons become authoritative notes.
          // REQUEST_ERROR (e.g. generic 422 invalid input) and transient
          // throttles are reported but never negatively cached.
          if (report.reasonCode !== "REQUEST_ERROR") {
            notes.push(this.toNote(request, provider.id, report.reasonCode, report.detail));
            const last = providerOutcomes[providerOutcomes.length - 1]!;
            last.outcome = "PERMANENT";
          }
        }
        // Try the next configured provider for this range (alternate fill).
      }
      }
    }

    return {
      candles: allCandles, notes, unavailable, providerOutcomes,
      // One entry per provider even when several segments were attempted.
      providersTried: [...new Set(providersTried)],
      authRequired, collapsedConflicts: collapsedConflictsTotal, requestedMode
    };
  }

  /**
   * Write phase for a fetched chunk: persist candles and notes, then read back
   * the canonical window. Used by on-demand paths; the scheduler instead runs
   * this work inside its atomic job transaction together with a checkpoint.
   */
  async persistChunk(request: CandleRangeRequest, chunk: ChunkFetchOutcome): Promise<HistoricalFetchResult> {
    type PersistedCounters = HistoricalFetchResult["persisted"];
    const zero = (): PersistedCounters => ({
      inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0,
      finalized: 0, rejectedProvisional: 0, rejectedDerived: 0, rejectedInvalid: 0
    });
    // One transaction per instrument commit: candle writes and their range
    // notes commit together. No provider I/O happens inside (the fetch above
    // is already complete).
    const write = (): PersistedCounters => {
      const counters = zero();
      if (chunk.candles.length > 0) {
        const result = this.options.candles.upsertCandles(chunk.candles, { finalize: true });
        counters.inserted += result.inserted ?? 0;
        counters.unchanged += result.unchanged ?? 0;
        counters.conflicts += result.conflicts;
        counters.refreshed += result.refreshed ?? 0;
        counters.finalized = (counters.finalized ?? 0) + (result.finalized ?? 0);
        counters.rejectedProvisional = (counters.rejectedProvisional ?? 0) + (result.rejectedProvisional ?? 0);
        counters.rejectedDerived = (counters.rejectedDerived ?? 0) + (result.rejectedDerived ?? 0);
        counters.rejectedInvalid = (counters.rejectedInvalid ?? 0) + (result.rejectedInvalid ?? 0);
      }
      for (const note of chunk.notes) this.options.candles.addRangeNote(note);
      return counters;
    };
    let persisted = zero();
    let writeSkipped = false;
    if (this.options.candles.withWriteTransaction) {
      const tx = this.options.candles.withWriteTransaction(write);
      if (tx.committed) persisted = tx.value;
      else writeSkipped = true;
    } else {
      persisted = write();
    }
    const gaps = this.getCoverage(request);
    // One canonical persisted candle per timestamp: the store is the single
    // source of truth (first-write-wins), so return what was actually kept
    // instead of concatenating provider responses that may contain
    // conflicting duplicates. Rejected observations live in CONFLICT notes.
    // Paged by ts keyset: CandleStore.getCandles is bounded per call, and a
    // single read would silently truncate large ranges.
    const candles: HistoricalCandle[] = [];
    let cursor = request.fromMs;
    for (;;) {
      const page = this.options.candles.getCandles(
        request.canonicalId, request.interval, cursor, request.toMs
      );
      if (page.length === 0) break;
      candles.push(...page);
      const last = page[page.length - 1]!.tsMs;
      if (last >= request.toMs) break;
      cursor = last + 1;
    }
    return {
      candles, gaps, unavailable: chunk.unavailable,
      conflicts: persisted.conflicts + chunk.collapsedConflicts,
      providersTried: chunk.providersTried, persisted,
      providerOutcomes: chunk.providerOutcomes,
      ...(chunk.requestedMode ? { requestedMode: chunk.requestedMode } : {}),
      ...(chunk.authRequired ? { authRequired: true } : {}),
      ...(writeSkipped ? { skipped: true, reason: "CATALOG_WRITE_BUSY" as const, retryable: true } : {})
    };
  }

  /**
   * On-demand retrieval. Takes an explicit request and NEVER reads or writes
   * historical_sync_configs. Successful candles may be cached; provider
   * restrictions are reported, never fabricated into candles.
   */
  async fetchOnDemand(request: CandleRangeRequest, options: { signal?: AbortSignal } = {}): Promise<HistoricalFetchResult> {
    const chunk = await this.fetchChunk(request, options);
    return this.persistChunk(request, chunk);
  }

  /** User-configured synchronization reads the saved config; on-demand does not. */
  async runSync(config: HistoricalSyncConfig, options: { signal?: AbortSignal } = {}): Promise<HistoricalFetchResult> {
    // G0-C #22: background work skips (never queues, never claims success) when
    // the refresh owns the write permit. The scheduler retries on its next tick.
    if (this.options.writeGuard?.assertWritable("B") === "SKIP") {
      return {
        candles: [], gaps: [], unavailable: [], conflicts: 0, providersTried: [],
        persisted: { inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0 },
        skipped: true, reason: "CATALOG_WRITE_BUSY", retryable: true
      };
    }
    const emptyResult = () => ({
      candles: [], gaps: [], unavailable: [], conflicts: 0, providersTried: [],
      persisted: { inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0 }
    });
    if (!config.enabled) return emptyResult();
    // No implicit 30-day fallback: a missing/invalid range is an explicit
    // refusal that requires an initial backfill (plan §5.5, §9).
    let fromMs: number | null = null;
    let toMs: number | null = null;
    if (config.dateRangeJson) {
      try {
        const parsed = JSON.parse(config.dateRangeJson) as { from?: string; to?: string };
        const parsedFrom = typeof parsed.from === "string" ? Date.parse(parsed.from) : NaN;
        const parsedTo = typeof parsed.to === "string" ? Date.parse(parsed.to) : NaN;
        // Only accept finite, non-negative, ordered bounds. NaN/invalid values
        // must never propagate into provider requests or DB range queries.
        if (Number.isFinite(parsedFrom) && parsedFrom >= 0) fromMs = parsedFrom;
        if (Number.isFinite(parsedTo) && parsedTo >= 0) toMs = parsedTo;
        if (fromMs !== null && toMs !== null && fromMs > toMs) { fromMs = null; toMs = null; }
      } catch {
        fromMs = null;
        toMs = null;
      }
    }
    if (fromMs === null || toMs === null) {
      return {
        ...emptyResult(),
        skipped: true, reason: "INITIAL_BACKFILL_REQUIRED", retryable: false
      };
    }
    // Apply the saved provider preference defensively. Invalid/missing policy
    // means no preference — fallback order is the interim deterministic
    // ProviderId order documented on selectProviders (NOT §5.3 automatic
    // selection), never registration order.
    // Alternate providers are still tried by fetchOnDemand (prefer-then-fallback).
    let preferredProvider: ProviderId | undefined;
    let requestedMode: RoutingMode | undefined;
    if (config.providerPolicyJson) {
      try {
        const parsed = providerPolicySchema.safeParse(JSON.parse(config.providerPolicyJson));
        if (parsed.success) {
          preferredProvider = parsed.data.preferredProvider;
          requestedMode = parsed.data.mode;
        }
      } catch {
        // Malformed policy: ignore, no preference.
      }
    }
    const request: CandleRangeRequest = {
      canonicalId: config.canonicalId, interval: config.interval, fromMs, toMs,
      ...(preferredProvider ? { provider: preferredProvider } : {}),
      ...(requestedMode ? { routingMode: requestedMode } : {})
    };
    return this.fetchOnDemand(request, options);
  }

  /**
   * WP 4B-1b expired-identifier resolution. FYERS: the latest mapping's
   * nativeIdentifier already carries the expired symbol form (e.g.
   * `NSE:NIFTY26D0822400CE` on closed rows) — validate non-empty/no
   * whitespace and pass through; the adapter routes expired requests to
   * the expired endpoint. Upstox: the expired V2 key is the standard key
   * plus `|<expiry DD-MM-YYYY>` from the canonical derivative contract;
   * an already-suffixed key is accepted only when its suffix exactly
   * matches that expiry (never double-suffixed, never mismatched).
   * All failures are value-free REQUEST_ERROR details (native identifiers
   * and expiries are never placed in the detail).
   */
  private async resolveExpiredNativeIdentifier(
    request: CandleRangeRequest,
    providerId: ProviderId,
    history: ProviderInstrumentMapping[]
  ): Promise<{ ok: true; nativeIdentifier: string } | { ok: false; detail: string }> {
    const latest = mostRecentMappingForProvider(history, providerId, request.canonicalId);
    if (!latest) {
      return { ok: false, detail: "No catalog mapping for expired provider resolution" };
    }
    const base = latest.nativeIdentifier.trim();
    if (providerId === "FYERS") {
      if (base === "" || /\s/.test(base)) {
        return { ok: false, detail: "Invalid expired catalog mapping for provider" };
      }
      return { ok: true, nativeIdentifier: base };
    }
    if (providerId === "UPSTOX") {
      const expiryDate = await this.resolveDerivativeExpiryDate(request.canonicalId);
      if (!expiryDate || !isValidCalendarDateYmd(expiryDate)) {
        return { ok: false, detail: "No derivative expiry for expired provider resolution" };
      }
      const constructed = buildUpstoxExpiredKey(base, expiryDate);
      if (!constructed) {
        return { ok: false, detail: "Invalid expired catalog mapping for provider" };
      }
      return { ok: true, nativeIdentifier: constructed };
    }
    return { ok: false, detail: "Invalid expired catalog mapping for provider" };
  }

  /** Derivative expiry (`YYYY-MM-DD`) from the catalog contract record, else the instrument's derivative spec. */
  private async resolveDerivativeExpiryDate(canonicalId: string): Promise<string | null> {
    const catalog = this.options.catalog;
    if (!catalog) return null;
    if (typeof catalog.getDerivativeContract === "function") {
      try {
        const contract = await catalog.getDerivativeContract(canonicalId);
        if (contract && typeof contract.expiryDate === "string" && contract.expiryDate.trim() !== "") {
          return contract.expiryDate.trim();
        }
      } catch {
        // Fall through to the instrument record, then fail closed.
      }
    }
    if (typeof catalog.getInstrumentByCanonicalId === "function") {
      try {
        const instrument = await catalog.getInstrumentByCanonicalId(canonicalId);
        const expiry = instrument?.derivative?.expiryDate;
        if (typeof expiry === "string" && expiry.trim() !== "") return expiry.trim();
      } catch {
        // Fail closed below.
      }
    }
    return null;
  }

  /**
   * Deterministic provider selection with explicit routing modes (P1).
   *
   * The base order is always ProviderId order (sorted by id, never registration
   * order); the sort is stable, so duplicate-id providers keep their relative
   * registration order among themselves.
   *
   * - MANUAL: only the explicitly requested provider. No fallback, ever.
   * - PREFER: the pre-P1 prefer-then-fallback behaviour (explicit provider
   *   first, then the remaining providers), kept as an explicitly named mode.
   * - AUTO: eligibility filter then deterministic capability-aware ordering.
   *
   * AUTO eligibility: capability (expired), optional auth/cooldown/quota probe
   * (`getEligibility`). Catalog-mapping validity is enforced in the fetch loop
   * instead, so an ineligible provider is still reported honestly with its
   * unavailable evidence (never silently dropped).
   *
   * AUTO ordering (DATA_LAYER_UPGRADE_PLAN §5 P1), each criterion compared
   * only when both providers report the signal, otherwise falling through:
   * (a) fresher/complete result signal (`lastSuccessAtMs`),
   * (b) fewer requests for the operation (`requestsForOperation`),
   * (c) more remaining quota (`remainingQuota`),
   * (d) stable provider ID.
   */
  private selectProviders(
    routing: { mode: RoutingMode; provider?: ProviderId },
    mappings: ProviderInstrumentMapping[] | null,
    expired = false
  ): HistoricalProvider[] {
    const sorted = [...this.options.providers].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    );
    if (routing.mode === "MANUAL") {
      if (!routing.provider) return []; // strict: no provider means nothing is eligible
      return sorted.filter((p) => p.id === routing.provider);
    }
    if (routing.mode === "PREFER") {
      if (!routing.provider) return sorted;
      const preferred = sorted.filter((p) => p.id === routing.provider);
      return preferred.length ? preferred.concat(sorted.filter((p) => p.id !== routing.provider)) : sorted;
    }
    const eligible = sorted.filter((provider) => this.isEligible(provider, mappings, expired));
    if (eligible.length < 2) return eligible;
    const signals = new Map<HistoricalProvider, ProviderRoutingSignal>();
    for (const provider of eligible) {
      try {
        signals.set(provider, provider.getRoutingSignal?.() ?? {});
      } catch {
        signals.set(provider, {}); // a broken signal probe never blocks routing
      }
    }
    return eligible.sort((a, b) => compareAutoRouting(a, b, signals.get(a)!, signals.get(b)!));
  }

  /** Resolve the requested routing mode: explicit request > WebUI default > legacy hint. */
  private resolveRouting(request: CandleRangeRequest): { mode: RoutingMode; provider?: ProviderId } {
    const fallback = this.options.defaultRouting?.();
    const mode = request.routingMode ?? fallback?.mode ?? effectiveRoutingMode(request);
    const provider = request.provider ?? fallback?.provider ?? undefined;
    return { mode, ...(provider ? { provider } : {}) };
  }

  /** AUTO eligibility: capability and optional auth/cooldown/quota probe.
   * Catalog-mapping eligibility stays enforced in the fetch loop so an
   * ineligible provider is still reported honestly (never silently dropped). */
  private isEligible(
    provider: HistoricalProvider,
    _mappings: ProviderInstrumentMapping[] | null,
    expired: boolean
  ): boolean {
    if (expired && provider.capabilities?.expired === false) return false;
    if (provider.getEligibility && !provider.getEligibility().eligible) return false;
    return true;
  }

  private toUnavailable(request: CandleRangeRequest, provider: ProviderId, error: unknown): DataUnavailableReport {
    const raw = error instanceof Error ? error.message : String(error);
    const code = raw.toUpperCase();
    let reasonCode: DataUnavailableReport["reasonCode"];
    if (code.includes("ENTITLEMENT_REQUIRED")) reasonCode = "ENTITLEMENT";
    // No permanent DATE_LIMIT from provider text: availability-window
    // DATE_LIMIT notes are created directly at their call sites (from the
    // documented PROVIDER_HISTORY_AVAILABILITY table), never via
    // toUnavailable. ENTITLEMENT is classified only on the explicit
    // marker thrown by adapter code on HTTP 403 (never on provider-
    // controlled text such as numeric `403`/`-403` codes, a bare
    // `ENTITLEMENT` substring or `PLUS`); the structured detail below is
    // diagnostics only and is never consulted for classification.
    // NO_DATA remains a legacy substring classification with no adapter
    // producer (tracked; not claimed as marker-only).
    else if (code.includes("NO_DATA")) reasonCode = "NO_DATA";
    else reasonCode = "REQUEST_ERROR"; // reported, never persisted as a permanent note
    // Structured provider detail (e.g. FYERS 422 sanitized message) is
    // diagnostics only: it is appended to the report detail but never
    // consulted for classification above.
    const detailField = (error as { detail?: unknown } | null)?.detail;
    const detailText = typeof detailField === "string" && detailField.trim() !== "" ? detailField : null;
    return {
      canonicalId: request.canonicalId, interval: request.interval,
      fromMs: request.fromMs, toMs: request.toMs, provider, reasonCode,
      detail: (detailText ? `${raw}: ${detailText}` : raw).slice(0, 300)
    };
  }

  private toNote(
    request: CandleRangeRequest, provider: ProviderId, reasonCode: UnavailableReasonCode, detail: string
  ): CandleRangeNote {
    const now = new Date(this.now()).toISOString();
    return {
      canonicalId: request.canonicalId, interval: request.interval, provider,
      rangeStartMs: request.fromMs, kind: "UNAVAILABLE", rangeEndMs: request.toMs,
      reasonCode, reasonJson: JSON.stringify({ detail }),
      requestedAtMs: this.now(), updatedAtMs: this.now()
    };
  }
}

/**
 * Deterministic AUTO ordering (DATA_LAYER_UPGRADE_PLAN §5 P1):
 * (a) fresher/complete result signal, (b) fewer requests for the operation,
 * (c) more remaining quota, (d) stable provider ID. A criterion is compared
 * only when both providers report the signal; otherwise it falls through to
 * the next one (no invented values). The final ID comparison makes the order
 * independent of registration order even when every signal ties.
 */
function compareAutoRouting(
  a: HistoricalProvider,
  b: HistoricalProvider,
  sa: ProviderRoutingSignal,
  sb: ProviderRoutingSignal
): number {
  const fa = sa.lastSuccessAtMs ?? null;
  const fb = sb.lastSuccessAtMs ?? null;
  if (fa !== fb) {
    if (fa === null) return 1; // measured success outranks no evidence
    if (fb === null) return -1;
    return fb - fa; // more recent success first
  }
  const ra = sa.requestsForOperation ?? null;
  const rb = sb.requestsForOperation ?? null;
  if (ra !== null && rb !== null && ra !== rb) return ra - rb; // fewer requests first
  const qa = sa.remainingQuota ?? null;
  const qb = sb.remainingQuota ?? null;
  if (qa !== null && qb !== null && qa !== qb) return qb - qa; // more remaining quota first
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // stable provider ID tie-break
}

/** Most recent mapping for provider+canonical (any status, including closed), deterministic order. */
function mostRecentMappingForProvider(
  mappings: ProviderInstrumentMapping[],
  providerId: ProviderId,
  canonicalId: string
): ProviderInstrumentMapping | null {
  const candidates = mappings.filter((m) =>
    m.provider === providerId &&
    typeof m.nativeIdentifier === "string" && m.nativeIdentifier.trim() !== "" &&
    (!m.canonicalId || m.canonicalId === canonicalId)
  );
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const av = a.validFrom ?? "", bv = b.validFrom ?? "";
    if (av !== bv) return av < bv ? 1 : -1;
    const ac = a.createdAt ?? "", bc = b.createdAt ?? "";
    if (ac !== bc) return ac < bc ? 1 : -1;
    const at = a.validTo ?? "", bt = b.validTo ?? "";
    if (at !== bt) return at < bt ? 1 : -1;
    return a.nativeIdentifier < b.nativeIdentifier ? -1 : a.nativeIdentifier > b.nativeIdentifier ? 1 : 0;
  });
  return sorted[0]!;
}

function daysInMonth(year: number, month1Based: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month1Based - 1] ?? 0;
}

function isValidCalendarDateYmd(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function isValidDdMmYyyy(value: string): boolean {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value);
  if (!m) return false;
  const day = Number(m[1]), month = Number(m[2]), year = Number(m[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/**
 * Upstox expired V2 key: standard key + `|` + expiry `DD-MM-YYYY`.
 * Returns null (fail closed) on any shape violation: whitespace, empty
 * segments, fewer than segment|segment|date parts, an already-present
 * suffix that does not exactly match the contract expiry, or an invalid
 * calendar date. Never synthesizes a key from an exchange token.
 */
function buildUpstoxExpiredKey(baseRaw: string, expiryYmd: string): string | null {
  const base = baseRaw.trim();
  if (base === "" || /\s/.test(base)) return null;
  if (!isValidCalendarDateYmd(expiryYmd)) return null;
  const suffix = `${expiryYmd.slice(8, 10)}-${expiryYmd.slice(5, 7)}-${expiryYmd.slice(0, 4)}`;
  const existing = /\|(\d{2}-\d{2}-\d{4})$/.exec(base);
  let constructed: string;
  if (existing) {
    if (existing[1] !== suffix) return null;
    constructed = base;
  } else {
    if (base.endsWith("|")) return null;
    constructed = `${base}|${suffix}`;
  }
  const parts = constructed.split("|");
  if (parts.length < 3) return null;
  if (parts.some((p) => p === "")) return null;
  const last = parts[parts.length - 1]!;
  if (!isValidDdMmYyyy(last) || last !== suffix) return null;
  return constructed;
}

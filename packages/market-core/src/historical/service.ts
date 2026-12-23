import {
  effectiveRoutingMode,
  providerPolicySchema,
  type CandleGap, type CandleRangeNote, type CandleRangeRequest, type CatalogWriteGuard,
  type DataUnavailableReport, type HistoricalCandle, type HistoricalSyncConfig, type ProviderId,
  type ProviderInstrumentMapping, type RetentionSettings, type RoutingMode, type UnavailableReasonCode
} from "@markethub/contracts";
import type { CatalogRepository } from "../types";
import { assessGaps } from "./gaps";
import { normalizeCandleStartMs } from "./candle-time";
import { availabilityStartMs } from "./backfill";

/** Structural seams — market-core never imports the database package. */
export interface CandleStore {
  getCandles(canonicalId: string, interval: HistoricalCandle["interval"], fromMs: number, toMs: number): HistoricalCandle[];
  getCoveredTimestamps(canonicalId: string, interval: HistoricalCandle["interval"], fromMs: number, toMs: number): number[];
  getRangeNotes(canonicalId: string, interval: HistoricalCandle["interval"], fromMs: number, toMs: number): CandleRangeNote[];
  /** Counters are optional so simple test doubles still satisfy the seam; the
   * SQLite repository reports inserted/unchanged/conflicts/refreshed. */
  upsertCandles(
    candles: HistoricalCandle[],
    options?: { refresh?: boolean }
  ): { conflicts: number; inserted?: number; unchanged?: number; refreshed?: number };
  addRangeNote(note: CandleRangeNote): void;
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
  persisted: { inserted: number; unchanged: number; conflicts: number; refreshed: number };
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

export class HistoricalCandleService {
  private readonly now: () => number;
  constructor(private readonly options: HistoricalServiceOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  getCached(request: CandleRangeRequest): HistoricalCandle[] {
    return this.options.candles.getCandles(request.canonicalId, request.interval, request.fromMs, request.toMs);
  }

  getCoverage(request: CandleRangeRequest): CandleGap[] {
    const covered = this.options.candles.getCoveredTimestamps(request.canonicalId, request.interval, request.fromMs, request.toMs);
    const notes = this.options.candles.getRangeNotes(request.canonicalId, request.interval, request.fromMs, request.toMs);
    return assessGaps(request, covered, notes);
  }

  /**
   * Full coverage status: candidate gaps PLUS authoritative unavailable
   * periods. Without the latter, "no candles and no gaps" would be ambiguous
   * between an unconfirmed gap and a known permanent restriction. Derived
   * entirely from stored notes — never fabricated.
   */
  getCoverageStatus(request: CandleRangeRequest): CoverageStatus {
    const notes = this.options.candles.getRangeNotes(request.canonicalId, request.interval, request.fromMs, request.toMs);
    return {
      gaps: this.getCoverage(request),
      unavailableNotes: notes.filter((n) => n.kind === "UNAVAILABLE")
    };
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
    const persisted = { inserted: 0, unchanged: 0, conflicts: 0, refreshed: 0 };
    if (chunk.candles.length > 0) {
      const result = this.options.candles.upsertCandles(chunk.candles);
      persisted.inserted += result.inserted ?? 0;
      persisted.unchanged += result.unchanged ?? 0;
      persisted.conflicts += result.conflicts;
      persisted.refreshed += result.refreshed ?? 0;
    }
    for (const note of chunk.notes) this.options.candles.addRangeNote(note);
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
      ...(chunk.authRequired ? { authRequired: true } : {})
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

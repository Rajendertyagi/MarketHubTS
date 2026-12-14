import type {
  CatalogWriteGuard, OptionChainCaptureConfig, OptionChainSnapshot,
  OptionChainSnapshotEnvelope, ProviderId
} from "@markethub/contracts";
import type { CatalogRepository } from "../types";
import type { RetentionReader } from "../historical/service";
import { isDerivativeUnderlyingInProductScope } from "../sync/product-scope";
import {
  decodeSnapshotCursor, encodeSnapshotCursor,
  type SnapshotPageResult, type SnapshotPageSelector
} from "./page";

/**
 * True when a mapping declares an exchange that disagrees with the resolved
 * canonical instrument's exchange. A present-but-mismatched exchange is a
 * fail-closed validation error (wrong-instrument attribution risk). An absent
 * mapping.exchange is tolerated for legacy mappings.
 */
export function hasMappingExchangeMismatch(
  mappingExchange: string | undefined,
  instrumentExchange: string
): boolean {
  return mappingExchange !== undefined && mappingExchange !== instrumentExchange;
}

/** Structural seam — market-core never imports the database package. */
export interface SnapshotStore {
  putCaptureConfig(config: OptionChainCaptureConfig): void;
  getCaptureConfig(id: string): OptionChainCaptureConfig | null;
  listCaptureConfigs(): OptionChainCaptureConfig[];
  deleteCaptureConfig(id: string): void;
  putSnapshot(snapshot: OptionChainSnapshot): boolean;
  getSnapshot(id: string): OptionChainSnapshot | null;
  listSnapshots(configId?: string, fromMs?: number, toMs?: number): OptionChainSnapshot[];
  /** Newest-first bounded page; returns limit + 1 rows for lookahead. */
  listSnapshotsPage(filter: {
    selector: SnapshotPageSelector;
    limit: number;
    afterCapturedAt?: string;
    afterId?: string;
  }): OptionChainSnapshot[];
}

export interface OptionChainRequest {
  underlyingCanonicalId: string;
  expiryDate: string;
  provider?: ProviderId;
  strikeRangeJson?: string | null;
  /** Provider-native identifier/hint resolved from catalog mappings by the caller. */
  nativeIdentifier?: string;
}

/** Provider seam implemented by broker adapters; no apps/api imports. */
export interface OptionChainProvider {
  readonly id: ProviderId;
  fetchOptionChain(request: OptionChainRequest): Promise<OptionChainSnapshotEnvelope>;
}

export interface SnapshotServiceOptions {
  snapshots: SnapshotStore;
  settings: RetentionReader;
  providers: OptionChainProvider[];
  now?: () => number;
  /** G0-C: optional injected write guard for background skip/retry (§7 #26). */
  writeGuard?: CatalogWriteGuard;
  /**
   * Catalog seam for resolving/validating provider-native identifiers.
   * When present, capture() resolves a missing nativeIdentifier from ACTIVE
   * mappings for the underlying canonical ID + provider, and validates an
   * explicitly supplied nativeIdentifier against the same catalog. Required
   * when providers are configured; absent is only allowed for no-provider
   * constructions (locked/empty composition). Production composition must
   * always pass a catalog.
   */
  catalog?: CatalogRepository;
}

export interface CaptureResult {
  snapshot: OptionChainSnapshot | null;
  error: string | null;
  /** G0-C #26: true when the scheduled cycle was skipped because refresh owns
   * the write permit. No DB mutation, no success status, retry on next tick. */
  skipped?: boolean;
  reason?: "CATALOG_WRITE_BUSY";
  retryable?: boolean;
}

export class OptionChainSnapshotService {
  private readonly now: () => number;
  constructor(private readonly options: SnapshotServiceOptions) {
    if (options.providers.length > 0 && !options.catalog) {
      throw new Error(
        "OPTION_CHAIN_CATALOG_REQUIRED: catalog is required when option-chain providers are configured"
      );
    }
    this.now = options.now ?? (() => Date.now());
  }

  putCaptureConfig(config: OptionChainCaptureConfig): void {
    this.options.snapshots.putCaptureConfig(config);
  }

  getCaptureConfig(id: string): OptionChainCaptureConfig | null {
    return this.options.snapshots.getCaptureConfig(id);
  }

  listCaptureConfigs(): OptionChainCaptureConfig[] {
    return this.options.snapshots.listCaptureConfigs();
  }

  deleteCaptureConfig(id: string): void {
    this.options.snapshots.deleteCaptureConfig(id); // snapshots retained (config_id nulled)
  }

  listSnapshots(configId?: string, fromMs?: number, toMs?: number): OptionChainSnapshot[] {
    return this.options.snapshots.listSnapshots(configId, fromMs, toMs);
  }

  /**
   * B3: newest-first bounded page over an explicit selector. The cursor is
   * opaque end-to-end; only this method decodes/encodes it. Config existence is
   * checked through the existing getCaptureConfig lookup so an unknown config
   * is a genuine not-found, distinct from a valid config with an empty page.
   */
  listSnapshotsPage(req: { selector: SnapshotPageSelector; limit: number; cursor?: string }): SnapshotPageResult {
    const limit = Math.max(1, Math.min(Math.trunc(req.limit), 100));
    if (req.selector.kind === "config" && this.getCaptureConfig(req.selector.configId) === null) {
      return { ok: false, reason: "unknown_config", message: "Unknown capture configuration" };
    }

    let after: { capturedAt: string; id: string } | undefined;
    if (req.cursor !== undefined && req.cursor !== "first") {
      const decoded = decodeSnapshotCursor(req.cursor, req.selector);
      if (decoded === null) {
        return { ok: false, reason: "invalid_cursor", message: "Invalid snapshot page cursor" };
      }
      after = decoded;
    }

    const rows = this.options.snapshots.listSnapshotsPage({
      selector: req.selector,
      limit,
      ...(after !== undefined ? { afterCapturedAt: after.capturedAt, afterId: after.id } : {})
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > limit && last !== undefined
      ? encodeSnapshotCursor({ c: last.capturedAt, i: last.id, s: req.selector })
      : null;
    return { ok: true, snapshots: page, nextCursor };
  }

  getSnapshot(id: string): OptionChainSnapshot | null {
    return this.options.snapshots.getSnapshot(id);
  }

  /**
   * On-demand capture. Takes an explicit request and NEVER reads or writes
   * option_chain_capture_configs. The result is stored with configId = null.
   */
  async captureOnDemand(request: OptionChainRequest): Promise<CaptureResult> {
    return this.capture(request, null);
  }

  /** Scheduled/manual capture through a saved config reads that config. */
  async captureScheduled(config: OptionChainCaptureConfig): Promise<CaptureResult> {
    // G0-C #26: background capture skips (never queues, never claims success)
    // when the refresh owns the write permit; the scheduler retries next tick.
    if (this.options.writeGuard?.assertWritable("B") === "SKIP") {
      return {
        snapshot: null, error: "CATALOG_WRITE_BUSY",
        skipped: true, reason: "CATALOG_WRITE_BUSY", retryable: true
      };
    }
    if (!config.captureEnabled) return { snapshot: null, error: "capture disabled" };
    return this.capture({
      underlyingCanonicalId: config.underlyingCanonicalId,
      expiryDate: config.expiryDate,
      provider: config.provider,
      strikeRangeJson: config.strikeRangeJson
    }, config.id);
  }

  /**
   * Resolve and/or validate the provider-native identifier for a capture request.
   * When no catalog is configured, the request is passed through unchanged; the
   * constructor only allows this for no-provider constructions. Production
   * composition always supplies a catalog.
   *
   * Returns the request to send to the adapter, or an error string that must be
   * surfaced without calling any adapter.
   */
  private async resolveRequestForProvider(
    request: OptionChainRequest,
    providerId: ProviderId
  ): Promise<{ request: OptionChainRequest } | { error: string }> {
    const catalog = this.options.catalog;
    if (!catalog) return { request };

    if (request.nativeIdentifier) {
      const mapping = await catalog.getCurrentMapping(providerId, request.nativeIdentifier);
      if (!mapping) {
        return { error: "OPTION_CHAIN_MAPPING_NOT_FOUND" };
      }
      if (mapping.canonicalId !== request.underlyingCanonicalId) {
        return { error: "OPTION_CHAIN_MAPPING_MISMATCH" };
      }
      if (mapping.status !== "ACTIVE") {
        return { error: "OPTION_CHAIN_MAPPING_INACTIVE" };
      }
      const eligibilityError = await this.validateOptionChainUnderlying(
        request.underlyingCanonicalId,
        mapping.exchange
      );
      if (eligibilityError) return { error: eligibilityError };
      return { request };
    }

    const mappings = await catalog.listMappingsByCanonicalId(request.underlyingCanonicalId);
    const active = mappings.filter((m) => m.provider === providerId && m.status === "ACTIVE");
    if (active.length === 1) {
      const eligibilityError = await this.validateOptionChainUnderlying(
        request.underlyingCanonicalId,
        active[0]!.exchange
      );
      if (eligibilityError) return { error: eligibilityError };
      return { request: { ...request, nativeIdentifier: active[0]!.nativeIdentifier } };
    }
    if (active.length > 1) {
      return { error: "OPTION_CHAIN_MAPPING_AMBIGUOUS" };
    }
    const providerMappings = mappings.filter((m) => m.provider === providerId);
    if (providerMappings.length > 0) {
      return { error: "OPTION_CHAIN_MAPPING_INACTIVE" };
    }
    return { error: "OPTION_CHAIN_MAPPING_NOT_FOUND" };
  }

  /**
   * Validate that the canonical instrument is an eligible option-chain underlying.
   * Only active NSE equities, approved NSE indices, and BSE SENSEX are allowed.
   * When a mapping exchange is present, it must match the canonical instrument's
   * exchange; an absent mapping exchange is tolerated for legacy mappings.
   * Returns a value-free error code, or null when eligible. Must be called before
   * any adapter/network/credential work.
   */
  private async validateOptionChainUnderlying(
    underlyingCanonicalId: string,
    mappingExchange?: string
  ): Promise<string | null> {
    const catalog = this.options.catalog;
    if (!catalog) return null;
    if (typeof catalog.getInstrumentByCanonicalId !== "function") {
      return "OPTION_CHAIN_UNDERLYING_NOT_ELIGIBLE";
    }
    const instrument = await catalog.getInstrumentByCanonicalId(underlyingCanonicalId);
    if (!instrument) return "OPTION_CHAIN_UNDERLYING_NOT_ELIGIBLE";
    if (hasMappingExchangeMismatch(mappingExchange, instrument.exchange)) {
      return "OPTION_CHAIN_MAPPING_EXCHANGE_MISMATCH";
    }
    if (instrument.instrumentCategory !== "INDEX" && instrument.instrumentCategory !== "EQUITY") {
      return "OPTION_CHAIN_UNDERLYING_NOT_ELIGIBLE";
    }
    if (instrument.tradingStatus !== "ACTIVE") {
      return "OPTION_CHAIN_UNDERLYING_NOT_ELIGIBLE";
    }
    const scopeCategory = instrument.instrumentCategory === "INDEX" ? "INDEX_OPTION" : "STOCK_OPTION";
    if (!isDerivativeUnderlyingInProductScope(scopeCategory, instrument.exchange, instrument.canonicalSymbol)) {
      return "OPTION_CHAIN_UNDERLYING_OUT_OF_SCOPE";
    }
    return null;
  }

  private async capture(request: OptionChainRequest, configId: string | null): Promise<CaptureResult> {
    const prepared = await this.prepareCapture(request, configId);
    if (!prepared.snapshot) return prepared;
    return this.storeCapture(prepared.snapshot);
  }

  /**
   * Provider fetch phase for a capture (no writes): resolves the request per
   * provider, calls the adapter and builds the canonical snapshot. Callers that
   * own a write scope must acquire it only around `storeCapture`.
   */
  async prepareCapture(request: OptionChainRequest, configId: string | null): Promise<CaptureResult> {
    // WP 4B-1a / plan §8.4: a non-null strike range is never silently ignored
    // (neither adapter implements provider-specific range semantics in v1).
    // Reject BEFORE any catalog resolution, credential read or provider call.
    // Null/undefined proceeds exactly as before (provider-default range).
    // Only null/undefined means default range; empty string is an invalid range, rejected deliberately.
    if (request.strikeRangeJson !== null && request.strikeRangeJson !== undefined) {
      return { snapshot: null, error: "OPTION_CHAIN_STRIKE_RANGE_UNSUPPORTED" };
    }
    // WP 4B-1a interim deterministic fallback order — NOT §5.3 automatic
    // selection (capability/freshness/reliability/quota-aware selection is
    // not implemented; see PRODUCT_REQUIREMENTS §5.3 status). An explicit
    // provider remains exclusive (unchanged); with no explicit provider,
    // eligible providers are tried in deterministic ProviderId order (sorted
    // by id), never registration array order. First success wins; on error
    // the next provider in that deterministic order is tried (existing
    // semantics).
    // Eligibility (ACTIVE mapping / product scope) is still enforced
    // per-provider by resolveRequestForProvider below.
    const providers = request.provider
      ? this.options.providers.filter((p) => p.id === request.provider)
      : [...this.options.providers].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let lastError: string | null = null;
    for (const provider of providers) {
      const resolved = await this.resolveRequestForProvider(request, provider.id);
      if ("error" in resolved) {
        lastError = resolved.error;
        continue;
      }
      try {
        const envelope = await provider.fetchOptionChain(resolved.request);
        const capturedAt = new Date(this.now()).toISOString();
        const snapshot: OptionChainSnapshot = {
          id: crypto.randomUUID(),
          configId,
          capturedAt,
          provider: provider.id,
          envelope: { ...envelope, capturedAt }, // local capture time is authoritative
          provenance: { source: "provider-rest", provider: provider.id, receivedAt: capturedAt, notes: "REST retrieval; not a streaming observation" }
        };
        return { snapshot, error: null };
      } catch (error) {
        // Try next configured provider; report sanitized error if none succeed.
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    return { snapshot: null, error: (lastError ?? "no provider available").slice(0, 300) };
  }

  /** Persist a prepared snapshot (the only write phase; callers guard it). */
  storeCapture(snapshot: OptionChainSnapshot): CaptureResult {
    if (!this.options.snapshots.putSnapshot(snapshot)) {
      // Collision on the unique id — regenerate once rather than surface a 500.
      snapshot.id = crypto.randomUUID();
      if (!this.options.snapshots.putSnapshot(snapshot)) {
        return { snapshot: null, error: "snapshot_id_collision" };
      }
    }
    return { snapshot, error: null };
  }
}

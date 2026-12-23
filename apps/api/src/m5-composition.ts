import type {
  CatalogWriteGuard,
  CredentialStore,
  ProviderId,
  ProviderSettings
} from "@markethub/contracts";
import {
  HistoricalCandleService, OptionChainSnapshotService,
  type CandleStore, type CatalogRepository, type FetchLike, type HistoricalProvider,
  type OptionChainProvider, type RetentionReader, type SnapshotStore
} from "@markethub/market-core";
import { createFyersRestCooldown } from "@markethub/broker-fyers";
import { UpstoxHistoricalProvider } from "./upstox-historical-provider";
import { FyersHistoricalProvider } from "./fyers-historical-provider";
import { UpstoxOptionChainProvider } from "./upstox-option-chain-provider";
import { FyersOptionChainProvider } from "./fyers-option-chain-provider";
import { OnDemandQuoteService } from "./on-demand-quote-service";
import { FuturesChainService } from "./futures-chain-service";

/**
 * WP5E — the single application-owned composition seam for the offline M5 data
 * paths (plan §7.7 row 12).
 *
 * This module deliberately mirrors `provider-driver-factory.ts`: an explicit
 * activation mode. In locked mode NO REST provider wrapper and NO
 * provider-capable read service is constructed, so no credential read, no
 * network call and no live activation can occur (used by tests and
 * no-provider compositions). `"live"` makes the already-reviewed WP5A–D/F/G
 * wrappers constructible with injected seams for deterministic offline tests.
 *
 * WP 4B-1a adds an `"allowlist"` mode: only the explicitly enabled
 * provider/capability wrappers are constructed (unselected providers are
 * never constructed, so they cannot read credentials or expose a callable
 * instance). Production composition in `index.ts` passes `"allowlist"` for
 * REST registration (M5 Phase 4B WP 4B-3/4B-4, tested scope) and `"live"`
 * for the dedicated read services (Stage G standing activation). `"live"`
 * remains exactly equivalent to an all-enabled allowlist for existing
 * callers/tests.
 *
 * The canonical services themselves are always built here so REST, MCP and
 * WebUI share ONE instance per process and the G0 write guard is threaded
 * identically in both composition roots (`app.ts` and `index.ts`).
 */

// --- Provider registration -------------------------------------------------

export type RestProviderActivationMode = "locked" | "live";

export interface RestProviderRegistration {
  historical: HistoricalProvider[];
  optionChain: OptionChainProvider[];
}

/**
 * Per-provider/capability allowlist (WP 4B-1a). Each flag independently
 * controls one wrapper; omitted/false means that wrapper is NOT constructed.
 * This is the backend-owned rollout control — there is no frontend/MCP
 * duplicate of this state and no new settings store.
 */
export interface RestProviderAllowlist {
  upstoxHistorical?: boolean;
  fyersHistorical?: boolean;
  upstoxOptionChain?: boolean;
  fyersOptionChain?: boolean;
}

/** Locked requests carry no credentials and no seams at all. */
export type RestProviderRegistrationRequest =
  | { readonly mode: "locked" }
  | ({ readonly mode: "live" } & LiveRestProviderOptions)
  | ({ readonly mode: "allowlist"; readonly enabled: RestProviderAllowlist } & LiveRestProviderOptions);

export interface LiveRestProviderOptions {
  credentials: CredentialStore;
  settings: ProviderSettings;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  /**
   * Optional read-only remaining daily quota probe (durable rate gate) wired
   * into the providers' AUTO ordering signals. Never used to admit/refuse.
   */
  remainingQuotaFor?: (provider: ProviderId) => number | null;
}

/**
 * Register the request-time-credential REST wrappers into the shared M5
 * services. Locked mode returns two empty arrays (tests/no-provider
 * compositions); production passes `"allowlist"`/`"live"` since the Stage G
 * standing activation + M5 Phase 4B (tested scope).
 *
 * Live mode constructs all four wrappers but makes NO call at construction
 * time; every wrapper still reads the current credential at request time and
 * fails closed when none is configured. Allowlist mode constructs ONLY the
 * enabled wrappers — unselected providers are not constructed at all (no
 * credential reads, no callable instance). One FYERS REST cooldown instance
 * is shared by the FYERS history and option-chain wrappers whenever any
 * FYERS wrapper is enabled, so a throttle/account block cannot be bypassed
 * by an independent state instance (plan §7.4/§7.6).
 */
export function createRestProviderRegistration(
  request: RestProviderRegistrationRequest
): RestProviderRegistration {
  if (request.mode === "locked") {
    return { historical: [], optionChain: [] };
  }
  const { mode: _mode, credentials, settings, fetchImpl, timeoutMs, now, remainingQuotaFor } = request;
  void _mode; // intentionally discarded: only the wrapper options are forwarded
  const enabled: RestProviderAllowlist = request.mode === "live"
    ? {
        upstoxHistorical: true,
        fyersHistorical: true,
        upstoxOptionChain: true,
        fyersOptionChain: true
      }
    : request.enabled;
  const common = {
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(now ? { now } : {})
  };
  // Shared single FYERS cooldown whenever any FYERS wrapper is enabled;
  // not created at all when no FYERS capability is selected.
  const cooldown = (enabled.fyersHistorical || enabled.fyersOptionChain)
    ? createFyersRestCooldown()
    : undefined;
  const quotaFor = (provider: ProviderId): { remainingQuota?: () => number | null } =>
    remainingQuotaFor ? { remainingQuota: () => remainingQuotaFor(provider) } : {};
  const historical: HistoricalProvider[] = [];
  if (enabled.upstoxHistorical) {
    historical.push(new UpstoxHistoricalProvider({ credentials, ...common, ...quotaFor("UPSTOX") }));
  }
  if (enabled.fyersHistorical) {
    historical.push(new FyersHistoricalProvider({ credentials, settings, cooldown: cooldown!, ...common, ...quotaFor("FYERS") }));
  }
  const optionChain: OptionChainProvider[] = [];
  if (enabled.upstoxOptionChain) {
    optionChain.push(new UpstoxOptionChainProvider({ credentials, ...common }));
  }
  if (enabled.fyersOptionChain) {
    optionChain.push(new FyersOptionChainProvider({ credentials, settings, cooldown: cooldown!, ...common }));
  }
  return { historical, optionChain };
}

// --- Canonical service construction ----------------------------------------

export interface M5ServiceConstructionOptions {
  candles: CandleStore;
  snapshots: SnapshotStore;
  settings: RetentionReader;
  historicalProviders: HistoricalProvider[];
  optionChainProviders: OptionChainProvider[];
  writeGuard?: CatalogWriteGuard | undefined;
  now?: () => number;
  /** Canonical catalog seam; production composition must pass it so snapshot capture can resolve native identifiers. */
  catalog?: CatalogRepository;
  /** WebUI-owned default routing for historical requests without an explicit mode. */
  defaultRouting?: () => { mode: import("@markethub/contracts").RoutingMode; provider: import("@markethub/contracts").ProviderId | null };
  /** P2 session calendar for session-aligned aggregation and coverage verification. */
  calendar?: import("@markethub/market-core").HistoricalCalendarSource;
  /** P2 in-memory live quote source for provisional previews. */
  live?: import("@markethub/market-core").LivePreviewSource;
}

/**
 * Build the one historical and one option-chain service shared by every
 * consumer. The G0 write guard is passed to BOTH services (background
 * `skipped: true` cycles) and to their repositories by the composition roots.
 */
export function createM5Services(options: M5ServiceConstructionOptions): {
  historicalService: HistoricalCandleService;
  snapshotService: OptionChainSnapshotService;
} {
  return {
    historicalService: new HistoricalCandleService({
      candles: options.candles,
      settings: options.settings,
      providers: options.historicalProviders,
      ...(options.catalog ? { catalog: options.catalog } : {}),
      ...(options.writeGuard ? { writeGuard: options.writeGuard } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.defaultRouting ? { defaultRouting: options.defaultRouting } : {}),
      ...(options.calendar ? { calendar: options.calendar } : {}),
      ...(options.live ? { live: options.live } : {})
    }),
    snapshotService: new OptionChainSnapshotService({
      snapshots: options.snapshots,
      settings: options.settings,
      providers: options.optionChainProviders,
      ...(options.catalog ? { catalog: options.catalog } : {}),
      ...(options.writeGuard ? { writeGuard: options.writeGuard } : {}),
      ...(options.now ? { now: options.now } : {})
    })
  };
}

// --- Dedicated non-live read services --------------------------------------

export interface M5ReadServices {
  /** Null only in locked mode (tests/no-provider compositions); live in production. */
  onDemand: OnDemandQuoteService | null;
  /** Null only in locked mode (tests/no-provider compositions); live in production. */
  futuresChain: FuturesChainService | null;
}

export type M5ReadServicesRequest =
  | { readonly mode: "locked"; catalog?: import("@markethub/market-core").CatalogRepository }
  | ({ readonly mode: "live" } & LiveRestProviderOptions & {
    /**
     * Canonical catalogue. Required in live mode for Upstox futures-chain
     * derivation from WP5I rows and for on-demand identity validation (WP5F)
     * so a mismatched canonical/native pair cannot be fetched or mislabelled.
     * The live-mode type contract enforces presence; production composition
     * must always pass it.
     */
    catalog: import("@markethub/market-core").CatalogRepository;
  });

/**
 * Construct the dedicated on-demand quote/depth and futures-chain read paths.
 * Both are null in locked mode (tests/no-provider compositions) so a caller
 * receives an explicit "unavailable" state rather than a service that could
 * make a live call; production passes `"live"` (Stage G standing activation).
 *
 * Live mode requires a canonical catalogue (type-enforced) so identity
 * validation cannot be silently skipped in a live composition.
 */
export function createM5ReadServices(request: M5ReadServicesRequest): M5ReadServices {
  if (request.mode === "locked") return { onDemand: null, futuresChain: null };
  const { mode: _mode, credentials, settings, catalog, fetchImpl, timeoutMs, now } = request;
  void _mode;
  if (!catalog) {
    throw new Error("M5_LIVE_CATALOG_REQUIRED: live read services require a canonical catalogue");
  }
  const common = {
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(now ? { now } : {})
  };
  return {
    onDemand: new OnDemandQuoteService({
      credentials, settings, catalog, ...common
    }),
    futuresChain: new FuturesChainService({
      credentials, settings, catalog, ...common
    })
  };
}

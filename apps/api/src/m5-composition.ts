import type {
  CatalogWriteGuard,
  CredentialStore,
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
 * activation mode where production always passes `"locked"`. In locked mode
 * NO REST provider wrapper and NO provider-capable read service is constructed,
 * so no credential read, no network call and no live activation can occur.
 * `"live"` makes the already-reviewed WP5A–D/F/G wrappers constructible with
 * injected seams for deterministic offline tests; it is never used by the
 * production composition root and is not an activation grant.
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

/** Locked requests carry no credentials and no seams at all. */
export type RestProviderRegistrationRequest =
  | { readonly mode: "locked" }
  | ({ readonly mode: "live" } & LiveRestProviderOptions);

export interface LiveRestProviderOptions {
  credentials: CredentialStore;
  settings: ProviderSettings;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Register the four request-time-credential REST wrappers into the shared M5
 * services. Locked mode returns two empty arrays — the honest production
 * state while Stage G activation remains separately authorized.
 *
 * Live mode constructs the wrappers but makes NO call at construction time;
 * every wrapper still reads the current credential at request time and fails
 * closed when none is configured. One FYERS REST cooldown instance is shared
 * by the history and option-chain wrappers so a throttle/account block cannot
 * be bypassed by an independent state instance (plan §7.4/§7.6).
 */
export function createRestProviderRegistration(
  request: RestProviderRegistrationRequest
): RestProviderRegistration {
  if (request.mode === "locked") {
    return { historical: [], optionChain: [] };
  }
  const { mode: _mode, credentials, settings, fetchImpl, timeoutMs, now } = request;
  void _mode; // intentionally discarded: only the wrapper options are forwarded
  const cooldown = createFyersRestCooldown();
  const common = {
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(now ? { now } : {})
  };
  return {
    historical: [
      new UpstoxHistoricalProvider({ credentials, ...common }),
      new FyersHistoricalProvider({ credentials, settings, cooldown, ...common })
    ],
    optionChain: [
      new UpstoxOptionChainProvider({ credentials, ...common }),
      new FyersOptionChainProvider({ credentials, settings, cooldown, ...common })
    ]
  };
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
      ...(options.now ? { now: options.now } : {})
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
  /** Null in locked mode: no provider-capable read path exists in production. */
  onDemand: OnDemandQuoteService | null;
  /** Null in locked mode: no provider-capable read path exists in production. */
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
 * Both are null in locked mode so a production caller receives an explicit
 * "unavailable" state rather than a service that could make a live call.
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

import { resolve } from "node:path";
import {
  HISTORICAL_ROUTING_SETTINGS_KEY,
  HISTORICAL_SCHEDULER_ENABLED_KEY,
  HISTORICAL_SESSION_SCHEDULER_ENABLED_KEY,
  istDateString,
  parseHistoricalRoutingSettings,
  type OhlcIntervalRecord,
  type ProviderId
} from "@markethub/contracts";
import { loadConfig, providerConfigFromAppConfig, redactConfigForLog } from "@markethub/config";
import {
  openDatabase, runMigrations, defaultMigrationsFolder, SqliteCredentialStore, SqliteProviderSettings,
  SqliteProviderAuthStateStore, SqliteSubscriptionRepository, SqliteCatalogRepository, AppSettings, CandleRepository, SnapshotRepository,
  McpActivityRepository, HistoricalSyncJobRepository, MarketSessionRepository, ProviderDataCacheRepository, type DatabaseHandle
} from "@markethub/database";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMcpServer } from "@markethub/mcp-core";
import {
  MarketDataService, ProviderRegistry, CatalogSyncService, CatalogMasterRefresh, fetchWithTimeout,
  HistoricalScheduleRunner, MarketSessionCalendar, parseRateGateState, rateGateLimitsFor,
  type RunnerCalendarSource
} from "@markethub/market-core";
import { LiveEventHub } from "@markethub/realtime";
import { UpstoxAdapter } from "@markethub/broker-upstox";
import { FyersAdapter } from "@markethub/broker-fyers";
import { createApp } from "./app";
import { createHttpMcpServices } from "./mcp-services";
import { createMcpNotificationBridge, type McpNotificationBridge } from "./mcp-notification-bridge";
import { wrapMcpHandlerFetch, MCP_SSE_MAX_BUFFERED_BYTES, MCP_SSE_MAX_BUFFERED_FRAMES } from "./mcp-sse-bound";
import { createLogger } from "./lib/logger";
import { StreamSupervisor } from "./stream-supervisor";
import { createUpstoxDriver, createFyersDriver } from "./provider-driver-factory";
import { UpstoxMarketInformationProvider } from "./upstox-market-info-provider";
import { SubscriptionCoordinator } from "./subscription-coordinator";
import { composeHistoricalSchedulerStatus } from "./historical-routes";
import {
  CatalogRefreshChildManager, type ManagerEvent, type ManagerOwnershipHooks
} from "./catalog-refresh-child-manager";
import { CatalogWriteOwnership, type OwnerPhase, type RecoveryDecision } from "./catalog-write-ownership";
import { CatalogWriteCoordinator } from "./catalog-write-coordinator";
import {
  createM5Services, createM5ReadServices, createRestProviderRegistration
} from "./m5-composition";
import { createQuotaAwareGatedFetch, rateGateStateKey } from "./rate-gate-store";
import { isUpstoxOperationallyAvailable, selectRateGateLimits } from "./provider-availability";
import { UpstoxHistoricalProvider } from "./upstox-historical-provider";

type RunningServer = ReturnType<typeof Bun.serve>;

/**
 * Disable Bun's per-request idle timeout for SSE responses only.
 *
 * Bun's default `idleTimeout` (10 s) applies while a response is being
 * streamed, which would close a quiet `subscriptions/listen` stream before the
 * 15 s MCP keepalive fires. `server.timeout(req, 0)` disables the idle timeout
 * for that one request; the global server timeout is left unchanged. The
 * content-type check is applied to the RESPONSE returned by the handler, so
 * JSON responses keep the normal timeout. Wrapping at the `Bun.serve` seam is
 * correct because Hono's `app.fetch` does not forward the Bun server to routes.
 *
 * Exported for a focused unit test (spy server) and a real-listener test; the
 * module only starts the application when it is the entry point.
 */
export function withSseIdleTimeout(
  fetchHandler: (request: Request, server: RunningServer) => Response | Promise<Response>
): (request: Request, server: RunningServer) => Promise<Response> {
  return async (request, bunServer) => {
    const response = await fetchHandler(request, bunServer);
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("text/event-stream")) {
      bunServer.timeout(request, 0);
    }
    return response;
  };
}

let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;
let server: RunningServer | null = null;
let db: DatabaseHandle | null = null;
let hub: LiveEventHub | null = null;
let coordinator: SubscriptionCoordinator | null = null;
let mcpHandler: ReturnType<typeof createMcpHandler> | null = null;
let notificationBridge: McpNotificationBridge | null = null;
let catalogRefresh: CatalogMasterRefresh | null = null;
// G0-A: constructed after the database is ready; no child is spawned until a
// refresh request is made. Drained before the parent DB is closed on shutdown.
let childManager: CatalogRefreshChildManager | null = null;
// G0-D: single parent-owned write permit + durable generation token. Constructed
// after migrations so startup recovery can read the existing token.
let ownership: CatalogWriteOwnership | null = null;
// G0-C: API-owned write coordinator. Reads the authoritative permit state from
// G0-D ownership and owns active write scopes + the stop-admit drain.
let writeCoordinator: CatalogWriteCoordinator | null = null;
// M5 Phase 3: app-owned historical worker. Executes manual/backfill jobs always;
// scheduled incremental enqueue is OFF unless the owner enables it (Phase 4 gate).
let historicalRunner: HistoricalScheduleRunner | null = null;

/**
 * WP3 listener-first seam. The HTTP listener is already bound when this runs;
 * scheduling refresh here (never during `createApp`) keeps startup independent
 * of remote downloads. Exported so a real-listener G0 test exercises the exact
 * production ordering. Synchronous errors are surfaced through `onError`; the
 * refresh tasks themselves are fire-and-forget with internal error handling.
 */
export function startRefreshAfterListening(
  refresh: CatalogMasterRefresh | undefined,
  onError: (error: unknown) => void
): void {
  if (!refresh) return;
  try {
    refresh.startIfNeeded();
  } catch (error) {
    onError(error);
  }
}

/**
 * Production composition-root wiring between the child manager and the durable
 * write permit. Extracted so focused tests exercise the EXACT callbacks used
 * in production (not a re-implementation in the test harness).
 *
 *  - `onManagerEvent` mirrors validated child phases into the durable token.
 *    `CatalogWriteOwnership.updatePhase` suppresses the SQLite write once the
 *    permit is OWNED, so a `TXN` progress message arriving while the child holds
 *    `BEGIN IMMEDIATE` cannot block the parent event loop (G0 fix #2).
 *  - `onSettled` respects an UNKNOWN permit left by unexpected-exit recovery:
 *    a RETRY decision retains the token and refuses new reservations until a
 *    later recovery succeeds (G0 fix #3).
 *  - An UNOBSERVED exit (`exitObserved === false`) is fail-closed in both hooks:
 *    the permit stays UNKNOWN and the durable token is retained, so no second
 *    writer can be reserved/granted while the old child may still be alive.
 */
export interface CatalogOwnershipWiring {
  onManagerEvent: (event: ManagerEvent) => void;
  ownershipHooks: ManagerOwnershipHooks;
}

export function createCatalogOwnershipWiring(
  ownership: CatalogWriteOwnership,
  onRecovery?: (info: {
    runId: string;
    exit: { code: number | null; signal: string | number | null };
    decision: RecoveryDecision;
  }) => void
): CatalogOwnershipWiring {
  return {
    onManagerEvent: (event) => {
      if (event.type === "phase") ownership.updatePhase(event.phase as OwnerPhase);
    },
    ownershipHooks: {
      requestGrant: async () => {
        const decision = await ownership.grant();
        return decision.granted
          ? { granted: true, generation: decision.generation }
          : { granted: false, reason: decision.reason };
      },
      onSettled: ({ ok, terminal, exitObserved, txnSettlementUnobserved }) => {
        // B7: unobserved transaction settlement is fail-closed even when the
        // child's exit was observed (and even if ordinary non-zero-exit
        // recovery would otherwise release). The old child may still have an
        // uncommitted/unknown write; keep the permit UNKNOWN and the token.
        if (txnSettlementUnobserved) {
          ownership.markUnknown();
          return;
        }
        // Unobserved exit (kill could not be confirmed): the child may still be
        // alive. Keep the permit UNKNOWN and retain the durable token. Never
        // release here — a successful writer probe is NOT authorization while
        // the old process may still hold the write lock. This guard is
        // authoritative even if onUnexpectedExit was not wired.
        if (exitObserved === false) {
          ownership.markUnknown();
          return;
        }
        if (terminal?.type === "result" && terminal.status === "FENCED") {
          ownership.updatePhase("FENCED");
        } else if (ok && terminal?.type === "result" && terminal.status === "COMPLETED") {
          ownership.updatePhase("SETTLED");
        }
        // G0 fix #3: an unexpected exit may have left the permit UNKNOWN with a
        // retained token (e.g. recover() returned RETRY because a writer may
        // still be active). Settlement must NOT discard that token — doing so
        // erases the evidence needed for the next recovery and would admit a
        // second writer. Only release when the permit is not UNKNOWN.
        if (ownership.currentState !== "UNKNOWN") ownership.release();
      },
      onUnexpectedExit: ({ runId, exit, exitObserved, txnSettlementUnobserved }) => {
        ownership.markUnknown();
        // B7: never run recover() when the exit or the transaction settlement
        // was unobserved - recover()'s RESUME path transitions to IDLE and
        // would admit a second writer while the old child may still be alive
        // with an unresolved transaction. Exit-unobserved keeps its existing
        // diagnostic below; settlement-unobserved gets its own reason.
        if (txnSettlementUnobserved && exitObserved !== false) {
          onRecovery?.({
            runId,
            exit,
            decision: {
              decision: "REFUSED",
              generation: ownership.currentGeneration,
              reason: "transaction settlement unobserved; durable token retained"
            }
          });
          return;
        }
        if (exitObserved === false) {
          // Do NOT run recover(): its RESUME path transitions to IDLE on a
          // successful writer probe, which would admit a second child while
          // the old one may still be alive. Surface a non-authorizing
          // diagnostic instead; the permit stays UNKNOWN with its token.
          onRecovery?.({
            runId,
            exit,
            decision: {
              decision: "REFUSED",
              generation: ownership.currentGeneration,
              reason: "child exit unobserved after kill escalation"
            }
          });
          return;
        }
        const decision = ownership.recover();
        onRecovery?.({ runId, exit, decision });
      }
    }
  };
}

/**
 * Ownership-release step shared by BOTH shutdown cleanup paths
 * (`drainStartupFailure` and `shutdown`). Exported so the regression test can
 * exercise the exact production step rather than a re-implementation.
 *
 * An UNKNOWN permit (unobserved child exit or unresolved recovery) is NOT safe
 * to release: the durable token must survive shutdown so the next process can
 * verify the prior run before admitting a writer. `releaseIfSafe()` enforces
 * that; ordinary clean shutdown is unchanged.
 */
export function releaseOwnershipForShutdown(
  ownership: CatalogWriteOwnership | undefined | null
): { released: boolean; skippedUnknown: boolean } {
  if (!ownership) return { released: false, skippedUnknown: false };
  const result = ownership.releaseIfSafe();
  return { released: result.released, skippedUnknown: !result.released && result.reason === "UNKNOWN" };
}

/**
 * WP3-A item 10: partial-initialization failure runs the same drain sequence
 * as graceful shutdown before any resource is closed. Every step is best
 * effort and idempotent so repeated calls cannot double-close or throw.
 */
async function drainStartupFailure(): Promise<void> {
  try { if (historicalRunner) await historicalRunner.stop(); } catch {}
  try { if (catalogRefresh) await catalogRefresh.stopAndWait(); } catch {}
  try { if (childManager) await childManager.shutdown(); } catch {}
  // G0-D: release the write permit and clear the durable token only after the
  // child has settled and exited, never before (plan §6.4 steps 4–6). An UNKNOWN
  // permit is deliberately retained: its durable token is the evidence the next
  // process needs to verify the prior run (unobserved exit / unresolved recovery).
  try { releaseOwnershipForShutdown(ownership); } catch {}
  try { coordinator?.stop(); } catch {}
  try { if (mcpHandler) await mcpHandler.close(); } catch {}
  try { notificationBridge?.stop(); } catch {}
  try { hub?.stop(); } catch {}
  try { if (server) await server.stop(true); } catch {}
  try { db?.close(); } catch {}
}

// M6-D: deliberate handler bounds. maxSubscriptions is a conservative 64 (a
// single local owner with a handful of MCP clients, not a public service);
// tests/mcp/fanout.test.ts sweeps 8/32/64 subscribers and records p95 latency
// and heap delta; measurements and the 50 ms latency budget are preserved in
// docs/M6_D_FANOUT_EVIDENCE.md. These bound stream count and request size; the
// SDK does not impose a per-stream frame/byte cap (documented in the M6-D/E
// plan). No new settings framework is introduced.
const MCP_MAX_SUBSCRIPTIONS = 64;
const MCP_KEEP_ALIVE_MS = 15_000;
const MCP_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;


async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  logger.info("starting", { config: redactConfigForLog(config) });

  try {
    db = openDatabase({ dbPath: config.dbPath });
    runMigrations(db.db, { migrationsFolder: defaultMigrationsFolder, sqlite: db.sqlite, logger });
    logger.info("database_ready", { path: db.path });
    // G0-D: the durable ownership token and monotonic generation are read from
    // app_meta here (after migrations). Startup recovery runs before any child
    // is dispatched; see the conditional startRefreshAfterListening below.
    ownership = new CatalogWriteOwnership(db.sqlite, db.path, (event) => {
      logger.info("catalog_write_ownership", {
        from: event.from, to: event.to, generation: event.generation
      });
    });
    // G0-C: the coordinator reads the authoritative permit state from G0-D and
    // installs the real write-scope drain into the grant handshake. No new
    // state machine is introduced; `busy_timeout` stays at 5000 ms.
    writeCoordinator = new CatalogWriteCoordinator({
      getPermitState: () => ownership!.currentState,
      onEvent: (event) => logger.info("catalog_write_coordinator", { ...event })
    });
    ownership.setDrainHook(() => writeCoordinator!.drain());
    // G0-A/G0-B: the child manager is constructed here (after migrations) but
    // does not spawn anything until CatalogMasterRefresh schedules a provider
    // run. Pipeline mode runs the full refresh in the child; the parent keeps
    // scheduling, freshness and diagnostic recording. G0-D wires the ownership
    // hooks so the grant is drained and generation-fenced, never unconditional.
    const ownershipWiring = createCatalogOwnershipWiring(ownership!, ({ runId, exit, decision }) => {
      logger.warn("catalog_ownership_recovery", {
        runId, decision: decision.decision,
        code: exit.code, signal: exit.signal,
        ...("reason" in decision ? { reason: decision.reason } : {})
      });
    });
    childManager = new CatalogRefreshChildManager({
      dbPath: db.path,
      mode: "pipeline",
      childEntryPath: resolve(import.meta.dir, "catalog-refresh-child-pipeline.ts"),
      onEvent: ownershipWiring.onManagerEvent,
      ownershipHooks: ownershipWiring.ownershipHooks
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("startup_failed", { stage: "database", message });
    try { db?.close(); } catch {}
    process.exitCode = 1;
    return;
  }

  // WP3-A item 10: any failure after partial initialization must drain the
  // refresh owner and all other resources before closing the database.
  try {
  const credentials = new SqliteCredentialStore(db, writeCoordinator ?? undefined);
  const settings = new SqliteProviderSettings(db, writeCoordinator ?? undefined);
  const authStates = new SqliteProviderAuthStateStore(db, writeCoordinator ?? undefined);
  await authStates.purgeExpired();
  const providerConfig = providerConfigFromAppConfig(config);
  const registry = new ProviderRegistry();
  const upstox = new UpstoxAdapter({ credentials, settings, authStates, config: providerConfig });
  const fyers = new FyersAdapter({ credentials, settings, authStates, config: providerConfig });
  await Promise.all([upstox.initialize(), fyers.initialize()]);
  registry.register(upstox);
  registry.register(fyers);
  if (credentials.status().state === "UNAVAILABLE") {
    logger.warn("credentials_unavailable", { reason: credentials.status().reason ?? "unknown" });
  }

  // One canonical live-data service shared by REST, SSE and the supervisor.
  // No real market-session source exists yet; UNKNOWN is the conservative choice.
  const policy = config.livePolicy;
  const service = new MarketDataService({
    now: () => new Date(),
    policy: {
      openMaxAgeMs: policy.openMaxAgeMs,
      unknownMaxAgeMs: policy.unknownMaxAgeMs,
      maxRetainedObservationAgeMs: policy.maxRetainedObservationAgeMs
    },
    maxInstruments: policy.maxInstruments,
    session: () => "UNKNOWN" as const
  });

  hub = new LiveEventHub(service, {
    replayMaxEvents: policy.replayMaxEvents,
    replayMaxBytes: policy.replayMaxBytes,
    clientMaxEvents: policy.clientMaxEvents,
    clientMaxBytes: policy.clientMaxBytes,
    refreshIntervalMs: policy.refreshIntervalMs
  });
  hub.start();

  const catalog = new SqliteCatalogRepository(db.db, db.sqlite, writeCoordinator ?? undefined);
  // WP4A: one app-owned refresh owner for the public provider master files.
  // No credentials, no live market-data calls, no generic scheduler.
  catalogRefresh = new CatalogMasterRefresh({
    catalog,
    sync: new CatalogSyncService(catalog),
    now: () => new Date(),
    // G0-B: the parent generates the run ID and delegates the pipeline to the
    // serialized child. Cancellation is forwarded as a cooperative IPC message;
    // the child owns its AbortController. The structured terminal result is
    // mapped back to the shared pipeline outcome for parent-owned diagnostics.
    executor: async ({ provider, runId, nowIso, signal }) => {
      // G0-D: reserve the single write permit and bump the durable generation
      // BEFORE dispatch. A stale/unknown permit is a retryable failure, never a
      // second writer. The child validates this generation inside its txn.
      const reservation = ownership!.reserve({
        runId, provider, pid: process.pid, startedAt: nowIso
      });
      if (!reservation.ok) {
        return {
          status: "FAILED", counts: {}, cancelled: false, applyAttempted: false, committed: false, txnSettledOutcome: "NOT_ATTEMPTED", pipelineSettledOutcome: "FAILED_PRE_APPLY",
          error: `catalog write ownership unavailable: ${reservation.reason}`
        };
      }
      const onAbort = () => { void childManager?.cancel(runId, "shutdown"); };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      try {
        const result = await childManager!.requestRefresh({
          runId, provider, nowIso, intentKey: "catalog-master-refresh", generation: reservation.generation
        });
        const terminal = result.terminal;
        // B7/B2.3: unobserved transaction settlement is pinned to
        // applyAttempted true, committed false, UNOBSERVED/UNOBSERVED_TXN_SETTLEMENT.
        // Checked FIRST: a result terminal must not bypass the pinned mapping.
        if (result.txnSettlementUnobserved) {
          return {
            status: "FAILED", counts: {}, cancelled: false,
            applyAttempted: true, committed: false,
            txnSettledOutcome: "UNOBSERVED", pipelineSettledOutcome: "UNOBSERVED_TXN_SETTLEMENT",
            error: terminal?.type === "error"
              ? terminal.message
              : (result.error ?? "transaction settlement unobserved")
          };
        }
        if (terminal?.type === "result") {
          return {
            status: terminal.status,
            counts: terminal.counts,
            ...(terminal.sourceVersion ? { sourceVersion: terminal.sourceVersion } : {}),
            ...(terminal.conflicts ? { conflicts: terminal.conflicts } : {}),
            ...(terminal.error ? { error: terminal.error } : {}),
            cancelled: terminal.pipelineSettledOutcome === "CANCELLED_BEFORE_APPLY",
            applyAttempted: terminal.applyAttempted,
            committed: terminal.committed,
            txnSettledOutcome: terminal.txnSettledOutcome,
            pipelineSettledOutcome: terminal.pipelineSettledOutcome
          };
        }
        if (terminal?.type === "cancelled") {
          return { status: "CANCELLED", counts: {}, cancelled: true, applyAttempted: false, committed: false, txnSettledOutcome: "NOT_ATTEMPTED", pipelineSettledOutcome: "CANCELLED_BEFORE_APPLY" };
        }
        if (terminal?.type === "error") {
          return {
            status: "FAILED", counts: {}, cancelled: false, applyAttempted: false, committed: false, txnSettledOutcome: "NOT_ATTEMPTED", pipelineSettledOutcome: "FAILED_PRE_APPLY",
            error: terminal.message ?? result.error ?? "child reported error"
          };
        }
        return {
          status: "FAILED", counts: {}, cancelled: false, applyAttempted: false, committed: false, txnSettledOutcome: "NOT_ATTEMPTED", pipelineSettledOutcome: "FAILED_PRE_APPLY",
          error: result.error ?? "child produced no terminal result"
        };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    onEvent: (event) => {
      // Counts (incl. item #6 retirement-evidence build metrics when present)
      // ride the existing refresh event; surface them on the existing log
      // lines only — no new log line.
      if (event.outcome === "FAILED") logger.warn("catalog_master_refresh_failed", { provider: event.provider, reason: event.reason ?? event.status ?? "unknown", ...(event.counts ? { counts: event.counts } : {}) });
      else logger.info("catalog_master_refresh", { provider: event.provider, outcome: event.outcome, status: event.status, ...(event.counts ? { counts: event.counts } : {}) });
    }
  });
  const subscriptions = new SqliteSubscriptionRepository(db.db, db.sqlite, writeCoordinator ?? undefined);
  // AD-024 production boundary: one shared coordinator owns desired state; each
  // configured provider has an independent runtime with its own live driver
  // (Stage G standing activation — see the G3 note below).
  const runtimeOptions = {
    service, subscriptions, catalog,
    coordinated: true,
    reconnect: { maxAttempts: policy.reconnectMaxAttempts, baseDelayMs: policy.reconnectBaseDelayMs }
  };
  // G3: both runtimes obtain their driver from the explicit-mode factory.
  // Stage G standing activation (owner-approved 2026-12-12 after reversible
  // verification): Upstox runs live with the credential store; FYERS runs
  // live with the existing credential store and persisted App ID (its saved
  // access token expires daily and requires periodic re-login). REST
  // provider registration (historical/option-chain) is live via the M5
  // Phase 4B allowlist below (tested scope). The single coordinator and the
  // shutdown/G0 drain ordering are unchanged.
  const upstoxRuntime = new StreamSupervisor({
    ...runtimeOptions, provider: "UPSTOX", createDriver: () => createUpstoxDriver({ mode: "live", credentials })
  });
  const fyersRuntime = new StreamSupervisor({
    ...runtimeOptions, provider: "FYERS", createDriver: () => createFyersDriver({
      mode: "live", credentials,
      ...(providerConfig.fyersAppId ? { appId: providerConfig.fyersAppId } : {})
    })
  });
  coordinator = new SubscriptionCoordinator({
    service, subscriptions, catalog,
    runtimes: [
      { provider: "UPSTOX", supervisor: upstoxRuntime },
      { provider: "FYERS", supervisor: fyersRuntime }
    ]
  });
  await upstoxRuntime.start();
  await fyersRuntime.start();
  await coordinator.start();

  // M6-B2 / WP5E: construct the M5 services once and share the same instances
  // with REST routes and the MCP adapter. No second app/DB/provider/service.
  // The REST provider registration is LIVE via the per-capability allowlist
  // (M5 Phase 4B WP 4B-3/4B-4: historical + option-chain on-demand for the
  // tested scope; scheduled sync/capture and bulk backfill remain
  // unimplemented — no production scheduler); the dedicated M5 read
  // services (on-demand quote/depth + futures chain) run LIVE under the
  // Stage G standing activation with the shared credential store.
  const appSettings = new AppSettings(db.db, writeCoordinator ?? undefined);
  // P1 routing/emergency signals: Upstox is available only when it is
  // authenticated AND its historical operation is not in cooldown or recent
  // failure (the provider wrapper is assigned below). Auth alone would never
  // select the FYERS emergency set for an authenticated-but-throttled Upstox.
  let upstoxHistoricalProvider: UpstoxHistoricalProvider | null = null;
  const upstoxAvailable = (): boolean => isUpstoxOperationallyAvailable({
    authState: () => registry.getStatuses().UPSTOX.authState,
    historical: () => upstoxHistoricalProvider?.getOperationalAvailability()
  });
  // Read-only remaining daily quota per provider (history lane) from the
  // durable rate gate. Used ONLY as an AUTO ordering signal, never admission.
  // Corrupt state returns null here (the scheduler status surfaces it).
  const remainingHistoricalQuota = (provider: ProviderId): number | null => {
    try {
      const cap = rateGateLimitsFor(provider).maxDayRequests;
      if (cap === undefined) return null;
      const state = parseRateGateState(appSettings.getMeta(rateGateStateKey(provider)), istDateString(Date.now()));
      return Math.max(0, cap - state.day.historyRequests);
    } catch {
      return null;
    }
  };
  // Shared rate gate: one wrapped FetchLike for every REST adapter, routed per
  // documented provider quota family; state in app_meta written at B priority.
  // FYERS switches to its explicit emergency limit set only while the Upstox
  // operation is unavailable (owner decision 2026-12-23, revised 2026-12-24).
  const gatedFetch = createQuotaAwareGatedFetch({
    baseFetch: fetchWithTimeout,
    settings: appSettings,
    limitsFor: (domain) => selectRateGateLimits(domain, upstoxAvailable())
  });
  const candleRepo = new CandleRepository(db.db, db.sqlite, writeCoordinator ?? undefined);
  const snapshotRepo = new SnapshotRepository(db.db, db.sqlite, writeCoordinator ?? undefined);
  const activityRepo = new McpActivityRepository(db.db, db.sqlite, writeCoordinator ?? undefined);
  // P1 data-layer foundation: durable session calendar + validated provider cache.
  const sessionRepo = new MarketSessionRepository(db.db, db.sqlite, writeCoordinator ?? undefined);
  const providerCacheRepo = new ProviderDataCacheRepository(db.db, db.sqlite, writeCoordinator ?? undefined);
  const marketInfoProvider = new UpstoxMarketInformationProvider({ credentials, fetchImpl: gatedFetch });
  const marketCalendar = new MarketSessionCalendar({
    sessions: sessionRepo,
    provider: marketInfoProvider,
    cache: providerCacheRepo
  });
  const runnerCalendar: RunnerCalendarSource = {
    getSession: ({ exchange, segment, sessionDate }) => {
      const decision = marketCalendar.getSession({ exchange, segment, sessionDate });
      return {
        state: decision.state,
        openMinutes: decision.openMinutes,
        endMinutes: decision.endMinutes,
        special: decision.special,
        source: decision.source,
        windows: decision.windows
      };
    },
    refreshForDate: ({ sessionDate }) => marketCalendar.refreshForDate({ sessionDate })
  };
  const restProviders = createRestProviderRegistration({
    mode: "allowlist",
    enabled: { upstoxHistorical: true, fyersHistorical: true, upstoxOptionChain: true, fyersOptionChain: true },
    credentials, settings, fetchImpl: gatedFetch,
    remainingQuotaFor: remainingHistoricalQuota
  });
  upstoxHistoricalProvider =
    restProviders.historical.find((provider): provider is UpstoxHistoricalProvider => provider instanceof UpstoxHistoricalProvider) ?? null;
  const m5ReadServices = createM5ReadServices({ mode: "live", credentials, settings, catalog, fetchImpl: gatedFetch });
  const { historicalService, snapshotService } = createM5Services({
    candles: candleRepo,
    snapshots: snapshotRepo,
    settings: appSettings,
    historicalProviders: restProviders.historical,
    optionChainProviders: restProviders.optionChain,
    catalog,
    writeGuard: writeCoordinator ?? undefined,
    calendar: marketCalendar,
    live: {
      getSelectedQuote: (canonicalId: string) => {
        const selected = service.getSelectedComponent(canonicalId, "quote");
        if (!selected || selected.provider === null) return null;
        const value = selected.value as { ohlc?: OhlcIntervalRecord[] } | null;
        const derivatives = service.getSelectedComponent(canonicalId, "derivatives")?.value as { oi?: number } | null;
        return {
          provider: selected.provider,
          receivedAtMs: selected.observation?.receivedAtMs ?? Date.now(),
          ohlc: value?.ohlc ?? [],
          ...(derivatives?.oi !== undefined ? { oi: derivatives.oi } : {})
        };
      }
    },
    defaultRouting: () => {
      const routing = parseHistoricalRoutingSettings(appSettings.getMeta(HISTORICAL_ROUTING_SETTINGS_KEY));
      return { mode: routing.mode, provider: routing.provider };
    }
  });
  // Phase 3 worker: one app-owned loop over the durable job records. Scheduled
  // enqueue stays disabled until the owner enables the setting (Phase 4).
  const historicalJobRepo = new HistoricalSyncJobRepository(db.db, db.sqlite);
  // Minimal structural view of the catalog for instrument-aware session profiles.
  const catalogSessionSource = {
    getInstrumentByCanonicalId: async (canonicalId: string) => {
      const instrument = await catalog.getInstrumentByCanonicalId(canonicalId);
      return instrument
        ? {
            segment: instrument.segment,
            instrumentCategory: instrument.instrumentCategory,
            ...(instrument.derivative ? { derivative: { expiryDate: instrument.derivative.expiryDate } } : {})
          }
        : null;
    }
  };
  historicalRunner = new HistoricalScheduleRunner({
    jobs: historicalJobRepo,
    configs: candleRepo,
    candles: candleRepo,
    catalog: catalogSessionSource,
    service: historicalService,
    ownerId: `scheduler-${process.pid}`,
    scheduledEnqueueEnabled: () => appSettings.getMeta(HISTORICAL_SCHEDULER_ENABLED_KEY) === "true",
    calendar: runnerCalendar,
    sessionSchedulerEnabled: () => appSettings.getMeta(HISTORICAL_SESSION_SCHEDULER_ENABLED_KEY) === "true",
    requestedRouting: () => {
      const routing = parseHistoricalRoutingSettings(appSettings.getMeta(HISTORICAL_ROUTING_SETTINGS_KEY));
      return { mode: routing.mode, provider: routing.provider };
    },
    maxChunksPerTick: 100,
    maxCatchUpSessions: 5,
    onTick: (now) => {
      gatedFetch.flushPending();
      historicalJobRepo.prune(now);
    }
  });

  // M6-A: one handler for the process lifetime; its factory builds a fresh
  // McpServer per request over the existing services. No second app/DB/provider.
  const runtimeDb = db;
  const runtimeHub = hub;
  const runtimeCatalog = catalog;
  const rawMcpHandler = createMcpHandler((ctx) =>
    createMcpServer(ctx, createHttpMcpServices(
      config, runtimeDb, runtimeCatalog, runtimeHub, registry, service, historicalService, snapshotService, activityRepo,
      (error) => logger.warn("mcp_activity_write_failed", {
        message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
      }),
      writeCoordinator ?? undefined,
      m5ReadServices.onDemand,
      m5ReadServices.futuresChain,
      () => composeHistoricalSchedulerStatus({ settings: appSettings, jobs: historicalJobRepo, now: () => Date.now() })
    )),
    {
      maxSubscriptions: MCP_MAX_SUBSCRIPTIONS,
      keepAliveMs: MCP_KEEP_ALIVE_MS,
      maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
      onerror: (error) => logger.warn("mcp_handler_error", {
        message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
      })
    }
  );

  // M6-D slow-consumer mitigation: wrap the handler's fetch so SSE listen
  // streams are bounded by an application-owned actively-drained buffer. The
  // wrapper preserves the full handler shape (close/notify/bus delegated), and
  // is applied BEFORE the bridge/app/shutdown capture the handler identity.
  // Bounds are measurement-derived (docs/M6_D_FANOUT_EVIDENCE.md §7).
  mcpHandler = wrapMcpHandlerFetch(rawMcpHandler, {
    maxBufferedBytes: MCP_SSE_MAX_BUFFERED_BYTES,
    maxBufferedFrames: MCP_SSE_MAX_BUFFERED_FRAMES,
    onOverflow: (info) => logger.warn("mcp_sse_slow_consumer_overflow", {
      reason: info.reason,
      bufferedBytes: info.bufferedBytes,
      bufferedFrames: info.bufferedFrames,
      maxBufferedBytes: info.maxBufferedBytes,
      maxBufferedFrames: info.maxBufferedFrames
    })
  });

  // M6-D: one process-lifetime bridge from the canonical live-change source to
  // the handler's notifier. Never created per request or per subscription.
  notificationBridge = createMcpNotificationBridge(
    service,
    mcpHandler.notify,
    (error) => logger.warn("mcp_notification_publish_failed", {
      message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
    })
  );
  notificationBridge.start();

  const app = createApp({
    config, db, logger, startedAt: Date.now(),
    providerRegistry: registry, credentials, settings, providerConfig, upstox, fyers,
    service, hub, coordinator, mcpHandler, catalogRepo: catalog, catalogRefresh,
    appSettings, candleRepo, snapshotRepo, historicalService, snapshotService, activityRepo,
    writeGuard: writeCoordinator ?? undefined,
    marketCalendar,
    onDemandQuoteService: m5ReadServices.onDemand,
    futuresChainService: m5ReadServices.futuresChain
  });

  try {
    // Per-request idle-timeout override for SSE only (global idleTimeout is
    // unchanged). See withSseIdleTimeout above.
    server = Bun.serve({ hostname: config.host, port: config.port, fetch: withSseIdleTimeout(app.fetch) });
    logger.info("listening", { host: config.host, port: server.port, lan: config.lan, env: config.env });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("startup_failed", { stage: "server", message });
    await drainStartupFailure();
    process.exitCode = 1;
    return;
  }

  // WP3 listener-first: the listener is bound, so remote refresh work can no
  // longer delay readiness. Errors are observable; no unhandled rejection.
  const startRefresh = () => startRefreshAfterListening(catalogRefresh ?? undefined, (error) => {
    logger.error("catalog_refresh_start_failed", {
      message: error instanceof Error ? error.message : String(error)
    });
  });

  // G0-D: verify any durable token left by a previous process BEFORE any child
  // is dispatched. A committed COMPLETED row is the sole positive proof of a
  // prior commit (do not re-apply); a live writer makes recovery retryable; a
  // successful probe only permits a fresh reserve with a bumped generation.
  //
  // The ambiguous RESUME case additionally performs a FAIL-CLOSED post-bump
  // verification with the EXACT parent-generated runId: if that lookup fails,
  // ownership stays UNKNOWN, the token is retained and NO refresh is scheduled.
  // This is deliberately distinct from the ordinary startup freshness check at
  // packages/market-core/src/sync/refresh.ts:333-350, which fails OPEN on a
  // lookup error and is NOT changed by this correction.
  const recovery = ownership!.recoverForStartup();
  logger.info("catalog_ownership_startup_recovery", {
    decision: recovery.decision,
    generation: "generation" in recovery ? recovery.generation : 0,
    ...("runId" in recovery ? { runId: recovery.runId } : {}),
    ...("reason" in recovery ? { reason: recovery.reason } : {})
  });
  if (recovery.decision === "REFUSED") {
    // Fail closed: the post-bump run-state lookup failed, so a prior commit
    // cannot be ruled out. Keep the token and UNKNOWN permit; do NOT dispatch.
    logger.warn("catalog_refresh_refused", {
      runId: recovery.runId, generation: recovery.generation, reason: recovery.reason,
      note: "post-bump run-state lookup failed; refusing refresh (fail-closed)"
    });
  } else if (recovery.decision === "RETRY") {
    // Refuse to start a writer while one may still be active. Retry on a
    // bounded, unref'd cadence; reads and the HTTP listener stay available.
    logger.warn("catalog_refresh_deferred", { reason: recovery.reason });
    const retry = setInterval(() => {
      if (shuttingDown) { clearInterval(retry); return; }
      const next = ownership!.recoverForStartup();
      logger.info("catalog_ownership_retry", { decision: next.decision });
      if (next.decision === "REFUSED") {
        clearInterval(retry);
        logger.warn("catalog_refresh_refused", {
          ...("runId" in next ? { runId: next.runId } : {}),
          ...("generation" in next ? { generation: next.generation } : {}),
          ...("reason" in next ? { reason: next.reason } : {}),
          note: "post-bump run-state lookup failed; refusing refresh (fail-closed)"
        });
      } else if (next.decision !== "RETRY") {
        clearInterval(retry);
        startRefresh();
      }
    }, 2_000);
    (retry as { unref?: () => void } | null)?.unref?.();
  } else {
    startRefresh();
  }
  // The worker runs after the listener is bound; it only claims existing jobs
  // until scheduled enqueue is explicitly enabled.
  historicalRunner.start();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("startup_failed", { stage: "composition", message });
    await drainStartupFailure();
    process.exitCode = 1;
    return;
  }

  const shutdown = async (signal: string, exitAfter: boolean) => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      logger.info("shutdown_start", { signal });
      // Stop the historical worker first: abort its active request and await
      // settlement before any database closure.
      try { if (historicalRunner) await historicalRunner.stop(); } catch (error) {
        logger.warn("historical_runner_stop_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // WP3-A: enter STOPPING, abort active I/O and AWAIT every refresh task and
      // its atomic transaction before any database closure (items 1–9).
      try { if (catalogRefresh) await catalogRefresh.stopAndWait(); } catch (error) {
        logger.warn("catalog_refresh_drain_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // G0-A: drain any active/queued child before the parent DB is closed.
      try { if (childManager) await childManager.shutdown(); } catch (error) {
        logger.warn("child_manager_drain_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // G0-D §6.4 step 4: release the permit and clear the durable token only
      // after the child has settled and exited, before the parent DB closes.
      // An UNKNOWN permit is NOT released: the durable token must survive this
      // shutdown so a restart can verify the prior run before admitting a writer.
      try {
        const released = releaseOwnershipForShutdown(ownership);
        if (released.skippedUnknown) {
          logger.info("ownership_release_skipped", {
            reason: "permit UNKNOWN; durable token retained for next recovery"
          });
        }
      } catch (error) {
        logger.warn("ownership_release_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // 1) stop accepting subscription/config work; 2) stop/cancel the shared
      // coordinator and its provider runtimes (provider runtimes stop their drivers).
      try { coordinator?.stop(); } catch (error) {
        logger.warn("coordinator_stop_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // M6-D shutdown order: keep the handler alive until close() so active
      // listen streams receive graceful completion, then detach the bridge so
      // no publish races teardown, then stop the hub/server/DB.
      // 2) close the MCP handler (graceful listen completion, then abort in-flight).
      try { if (mcpHandler) await mcpHandler.close(); } catch (error) {
        logger.warn("mcp_handler_close_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // 3) unsubscribe the bridge after the handler is closed.
      try { notificationBridge?.stop(); } catch (error) {
        logger.warn("mcp_notification_bridge_stop_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // 4) stop hub timers and clients before the HTTP server and DB close.
      try { hub?.stop(); } catch (error) {
        logger.warn("hub_stop_error", { message: error instanceof Error ? error.message : String(error) });
      }
      // 5) close HTTP server; 6) close/checkpoint DB.
      try { if (server) await server.stop(true); } catch (error) {
        logger.warn("server_stop_error", { message: error instanceof Error ? error.message : String(error) });
      }
      try { db?.close(); } catch (error) {
        logger.warn("db_close_error", { message: error instanceof Error ? error.message : String(error) });
      }
      logger.info("shutdown_complete", { signal });
      if (process.exitCode === undefined) process.exitCode = 0;
      if (exitAfter) process.exit(process.exitCode ?? 0);
    })();
    return shutdownPromise;
  };

  process.on("SIGINT", () => { void shutdown("SIGINT", true); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM", true); });
  if (process.env.MARKETHUB_TEST_SHUTDOWN_ON_STDIN_END === "1" && process.stdin && typeof process.stdin.on === "function") {
    const onStdinEnd = () => { void shutdown("STDIN_END", true); };
    process.stdin.on("end", onStdinEnd);
    process.stdin.on("close", onStdinEnd);
    try { process.stdin.resume(); } catch {}
  }
}

// Only start the application when this module is the entry point. Importing it
// from a test must not open the database or bind a port; the exported
// withSseIdleTimeout helper is exercised directly in that case.
if (import.meta.main) void main();

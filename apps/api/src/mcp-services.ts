import type { AppConfig } from "@markethub/config";
import { checkDatabase, type DatabaseHandle, type McpActivityRepository } from "@markethub/database";
import { candleCoverageReportSchema, healthStatusSchema, providerStatusMapSchema, type HistoricalSchedulerStatus } from "@markethub/contracts";
import { nowIso } from "@markethub/shared";
import type { McpResult, McpServices } from "@markethub/mcp-core";
import type {
  CatalogRepository, MarketDataService, HistoricalCandleService, OptionChainSnapshotService
} from "@markethub/market-core";
import { runWithRequestContext } from "@markethub/market-core";
import type { LiveEventHub } from "@markethub/realtime";
import { composeProviderStatuses } from "./provider-routes";
import {
  CATALOG_WRITE_BUSY, CatalogWriteBusyError, writeBusyResponse, type ApiWriteGuard
} from "./catalog-write-coordinator";
import type { OnDemandQuoteService, OnDemandRequest, OnDemandResult } from "./on-demand-quote-service";
import type { FuturesChainService } from "./futures-chain-service";

/**
 * App-owned MCP service seam. WP5E wires the dedicated non-live quote/depth and
 * futures-chain read paths into the same shared MCP composition used by REST and
 * WebUI. Both tools return honest `unavailable` only in locked
 * (no-provider) compositions; production passes live services.
 */
export interface HttpMcpServices extends McpServices {}

/**
 * Build the HTTP-backed MCP services from the existing injected state.
 * Extracted from the application entry point so it can be tested without
 * importing a module that executes main(). All dependencies are injected —
 * no new state, database, provider or application instance is created here.
 */
export function createHttpMcpServices(
  config: AppConfig,
  db: DatabaseHandle,
  catalog: CatalogRepository,
  hub: LiveEventHub,
  registry: import("@markethub/market-core").ProviderRegistry,
  service: MarketDataService,
  historicalService: HistoricalCandleService,
  snapshotService: OptionChainSnapshotService,
  activityRepo: McpActivityRepository,
  onActivityError?: (error: unknown) => void,
  writeGuard?: ApiWriteGuard,
  onDemand?: OnDemandQuoteService | null,
  futuresChain?: FuturesChainService | null,
  schedulerStatus?: () => HistoricalSchedulerStatus
): HttpMcpServices {
  /** G0-C §8.2: MCP tools report a retryable unavailable error, never success. */
  const busy = () => ({ ok: false as const, error: { category: "unavailable" as const, message: CATALOG_WRITE_BUSY } });
  return {
    ...(onActivityError ? { onActivityError } : {}),
    getHealth: async () => {
      const parsed = healthStatusSchema.safeParse({
        status: "ok",
        service: "markethub-api",
        timestamp: nowIso(),
        version: config.version,
        checks: { api: "ok", database: checkDatabase(db.sqlite) === "ok" ? "ok" : "error" }
      });
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: { category: "internal", message: "Failed to build health status" } };
    },
    searchCatalog: async (req) => {
      const text = req.text.trim();
      if (!text) {
        return { ok: false, error: { category: "validation", message: "text must be non-empty" } };
      }
      const limit = Math.max(1, Math.min(Math.trunc(req.limit), 100));
      const rows = await catalog.searchInstruments({
        text,
        limit,
        ...(req.afterCanonicalId !== undefined ? { afterCanonicalId: req.afterCanonicalId } : {}),
        ...(req.includeUnmapped !== undefined ? { includeUnmapped: req.includeUnmapped } : {})
      });
      const page = rows.slice(0, limit);
      const nextCursor = rows.length > limit && page.length > 0 ? page[page.length - 1]!.canonicalId : null;
      return { ok: true, value: { instruments: page, nextCursor } };
    },
    readEventFeed: async (req) => {
      const result = hub.readAfter(req.after, req.limit);
      if (result.outcome === "snapshot-required") {
        return {
          ok: true,
          value: { events: [], nextCursor: null, snapshotRequired: { reason: result.reason } }
        };
      }
      return { ok: true, value: { events: result.events, nextCursor: result.nextCursor, resumeCursor: result.resumeCursor } };
    },
    getProviderStatus: async () => {
      const composed = composeProviderStatuses({ providerRegistry: registry, service });
      if (!composed) return { ok: false, error: { category: "unavailable", message: "Provider registry unavailable" } };
      const parsed = providerStatusMapSchema.safeParse(composed);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, error: { category: "internal", message: "Invalid provider status" } };
    },
    getLiveSnapshot: async () => ({ ok: true, value: service.getSnapshot() }),
    getCachedCandles: async (req) => ({ ok: true, value: { candles: historicalService.getCached(req) } }),
    getCoverage: async (req) => {
      const status = historicalService.getCoverageStatus(req);
      // Latest report from the same request; null when none was produced. Validated
      // against the shared contract so MCP cannot drift from the REST payload shape.
      const coverage = candleCoverageReportSchema.nullable().safeParse(historicalService.getLastCoverageReport());
      if (!coverage.success) {
        return { ok: false, error: { category: "internal", message: "Invalid coverage report" } };
      }
      return { ok: true, value: { gaps: status.gaps, unavailableNotes: status.unavailableNotes, coverage: coverage.data } };
    },
    getDerivedCandles: async (req) => ({ ok: true, value: historicalService.getDerivedCandles(req) }),
    getProvisionalPreview: async (req) => ({ ok: true, value: historicalService.getProvisionalPreview(req) }),
    fillHistoricalGaps: async (req) => {
      const { maxChunks, ...request } = req;
      try {
        const value = await historicalService.fillGaps(
          request,
          maxChunks !== undefined ? { maxChunks } : {}
        );
        return { ok: true, value };
      } catch (error) {
        if ((error as { code?: string } | null)?.code === "CATALOG_WRITE_BUSY") return busy();
        return {
          ok: false,
          error: {
            category: "provider",
            message: error instanceof Error ? error.message.slice(0, 300) : "Gap fill failed"
          }
        };
      }
    },
    fetchHistorical: async (req) => {
      // G0 integration fix #5: hold ONE active write scope for the whole
      // operation. A preflight-only check let a refresh acquire OWNED while the
      // provider call was awaited, splitting the operation and turning its
      // writes into a provider-unavailable result. `withScope` admits the scope
      // only while the permit is IDLE/RESERVED and the grant drain waits for it.
      // The provider fetch runs outside any write scope; the scope covers only
      // canonical persistence (upsert + notes). A busy permit at persist time
      // returns the same 503 as before, but the fetch is no longer inside it.
      if (writeBusyResponse(writeGuard) !== null) return busy(); // preflight: no provider call when already busy
      if (!writeGuard) {
        const chunk = await runWithRequestContext("INTERACTIVE", () => historicalService.fetchChunk(req));
        return { ok: true, value: await historicalService.persistChunk(req, chunk) };
      }
      try {
        const chunk = await runWithRequestContext("INTERACTIVE", () => historicalService.fetchChunk(req));
        return {
          ok: true,
          value: await writeGuard.withScope("I", () => historicalService.persistChunk(req, chunk))
        };
      } catch (error) {
        if (error instanceof CatalogWriteBusyError) return busy();
        throw error;
      }
    },
    listSnapshots: async (filter) => ({ ok: true, value: { snapshots: snapshotService.listSnapshots(filter.configId, filter.fromMs, filter.toMs) } }),
    listSnapshotsPage: async (req) => {
      const result = snapshotService.listSnapshotsPage(req);
      if (!result.ok) {
        return {
          ok: false,
          error: {
            category: result.reason === "unknown_config" ? "unavailable" : "validation",
            message: result.message,
            ...(result.reason === "unknown_config" ? { reason: "unknown_config" as const } : {})
          }
        };
      }
      return { ok: true, value: { snapshots: result.snapshots, nextCursor: result.nextCursor } };
    },
    getSnapshot: async (id) => {
      const snapshot = snapshotService.getSnapshot(id);
      return snapshot
        ? { ok: true, value: snapshot }
        : { ok: false, error: { category: "unavailable", message: "Snapshot not found" } };
    },
    captureSnapshot: async (req) => {
      if (writeBusyResponse(writeGuard) !== null) return busy(); // preflight
      // Provider fetch outside the write scope (and explicitly INTERACTIVE:
      // the gate treats unclassified callers as scheduled); the scope covers
      // only the snapshot store write.
      if (!writeGuard) {
        const prepared = await runWithRequestContext("INTERACTIVE", () => snapshotService.prepareCapture(req, null));
        if (!prepared.snapshot) return { ok: true, value: prepared };
        return { ok: true, value: snapshotService.storeCapture(prepared.snapshot) };
      }
      try {
        const prepared = await runWithRequestContext("INTERACTIVE", () => snapshotService.prepareCapture(req, null));
        if (!prepared.snapshot) return { ok: true, value: prepared };
        const snapshot = prepared.snapshot;
        return { ok: true, value: await writeGuard.withScope("I", () => snapshotService.storeCapture(snapshot)) };
      } catch (error) {
        if (error instanceof CatalogWriteBusyError) return busy();
        throw error;
      }
    },
    startActivity: async (req) => {
      if (writeBusyResponse(writeGuard) !== null) return busy(); // G0-C #27
      const result = activityRepo.start(req);
      return result.ok
        ? { ok: true, value: result.value }
        : { ok: false, error: { category: "internal", message: result.message } };
    },
    completeActivity: async (req) => {
      if (writeBusyResponse(writeGuard) !== null) return busy(); // G0-C #28
      const result = activityRepo.complete(req);
      if (result.ok) return { ok: true, value: result.value };
      return {
        ok: false,
        error: {
          category: result.reason === "not_found" ? "unavailable" : "validation",
          message: result.message
        }
      };
    },
    readOnDemandQuotes: async (req: OnDemandRequest): Promise<McpResult<OnDemandResult>> => {
      if (!onDemand) {
        return { ok: false, error: { category: "unavailable", message: "On-demand provider reads are locked in this composition" } };
      }
      try {
        return { ok: true, value: await runWithRequestContext("INTERACTIVE", () => onDemand.read(req)) };
      } catch (error) {
        return {
          ok: false,
          error: {
            category: "provider",
            message: error instanceof Error ? error.message.slice(0, 300) : "On-demand read failed"
          }
        };
      }
    },
    readFuturesChain: async (req) => {
      if (!futuresChain) {
        return { ok: false, error: { category: "unavailable", message: "Futures-chain provider reads are locked in this composition" } };
      }
      try {
        return { ok: true, value: await runWithRequestContext("INTERACTIVE", () => futuresChain.read(req)) };
      } catch (error) {
        return {
          ok: false,
          error: {
            category: "provider",
            message: error instanceof Error ? error.message.slice(0, 300) : "Futures-chain read failed"
          }
        };
      }
    },
    ...(schedulerStatus
      ? {
          getSchedulerStatus: async () => {
            try {
              return { ok: true as const, value: schedulerStatus() };
            } catch (error) {
              return { ok: false as const, error: { category: "internal" as const, message: error instanceof Error ? error.message.slice(0, 300) : "Scheduler status failed" } };
            }
          }
        }
      : {})
  };
}

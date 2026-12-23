import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { loadConfig, resetConfigCache } from "../../packages/config/src/index";
import {
  AppSettings, CandleRepository, SnapshotRepository, defaultMigrationsFolder,
  openDatabase, runMigrations
} from "../../packages/database/src/index";
import { optionChainSnapshots } from "../../packages/database/src/schema";
import type {
  CandleRangeRequest, CredentialStore, HistoricalCandle, OptionChainSnapshotEnvelope,
  ProviderSettings
} from "../../packages/contracts/src/index";
import {
  MarketDataService, type HistoricalProvider, type OptionChainProvider
} from "../../packages/market-core/src/index";
import { UPSTOX_TOKEN_CREDENTIAL } from "../../packages/broker-upstox/src/index";
import { CatalogWriteBusyError } from "../../apps/api/src/catalog-write-coordinator";
import { createApp } from "../../apps/api/src/app";
import { createLogger } from "../../apps/api/src/lib/logger";
import {
  createM5Services, createM5ReadServices, createRestProviderRegistration
} from "../../apps/api/src/m5-composition";
import { OnDemandQuoteService } from "../../apps/api/src/on-demand-quote-service";
import { createHttpMcpServices } from "../../apps/api/src/mcp-services";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const CANON = "v1|NSE|EQ|EQ|CODE:SBIN";
const NATIVE = "NSE_EQ|INE002A01018";
const ON_DEMAND_CANON = "v1|NSE|EQ|EQ|CODE:ONDEMAND";
const ON_DEMAND_NATIVE = "NSE_EQ|ONDEMAND";

const localEnv = { requestIP: () => ({ address: "127.0.0.1" }) };

function fakeCredentials(values: Record<string, string> = {}): CredentialStore {
  const reads: string[] = [];
  return {
    async get(provider, name) { reads.push(`${provider}:${name}`); return values[name] ?? null; },
    async set() {}, async delete() {},
    status() { return { state: "AVAILABLE" }; },
    async reset() {},
    reads
  } as CredentialStore & { reads: string[] };
}

function fakeSettings(values: Record<string, string> = {}): ProviderSettings {
  return {
    async get(_key) { return values[_key] ?? null; },
    async set() {}, async delete() {}, async all() { return { ...values }; }
  };
}

function fakeCatalog(
  mappings: Array<{ provider: string; nativeIdentifier: string; canonicalId: string; status: string }>,
  instruments: Array<Record<string, unknown>> = []
): { getMapping(provider: string, nativeIdentifier: string): Promise<any>; listMappingsByCanonicalId(canonicalId: string): Promise<any[]>; getInstrumentByCanonicalId(canonicalId: string): Promise<any> } {
  return {
    async getMapping(provider: string, nativeIdentifier: string) {
      return mappings.find((m) => m.provider === provider && m.nativeIdentifier === nativeIdentifier) ?? null;
    },
    async getCurrentMapping(provider: string, nativeIdentifier: string) {
      return mappings.find((m) => m.provider === provider && m.nativeIdentifier === nativeIdentifier) ?? null;
    },
    async listMappingsByCanonicalId(canonicalId: string) {
      return mappings.filter((m) => m.canonicalId === canonicalId);
    },
    async getInstrumentByCanonicalId(canonicalId: string) {
      const found = instruments.find((i) => i.canonicalId === canonicalId);
      if (found) return found;
      // Default eligible NSE equity for tests that only care about mapping resolution.
      return {
        canonicalId,
        identityKey: canonicalId,
        identityVersion: 1,
        exchange: "NSE",
        segment: "CASH",
        marketType: "CASH",
        instrumentCategory: "EQUITY",
        canonicalSymbol: "SBIN",
        displayName: "SBIN",
        tradingStatus: "ACTIVE",
        lifecycleStatus: "ACTIVE"
      };
    }
  };
}

function fakeFetch(body: unknown, calls: string[] = []) {
  return (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
  }) as any;
}

function harness() {
  resetConfigCache();
  const dir = mkdtempSync(join(tmpdir(), "mh-wp5e-"));
  const dbPath = join(dir, "test.sqlite");
  const config = loadConfig({ env: { MARKETHUB_ENV: "test", MARKETHUB_DB_PATH: dbPath, MARKETHUB_PORT: "3999" } });
  const db = openDatabase({ dbPath });
  runMigrations(db.db, { migrationsFolder: defaultMigrationsFolder, sqlite: db.sqlite });
  const appSettings = new AppSettings(db.db, db.sqlite);
  const candles = new CandleRepository(db.db, db.sqlite);
  const snapshots = new SnapshotRepository(db.db, db.sqlite);
  const cleanup = () => { closeDatabaseHandle(db); removeTempDir(dir); };
  return { dir, db, config, appSettings, candles, snapshots, cleanup };
}

function candle(provider: "UPSTOX" | "FYERS" = "UPSTOX"): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1D", tsMs: NOW, open: 100, high: 110, low: 95, close: 105,
    volume: 1000, oi: null, provider,
    provenance: { source: "provider-rest", provider, receivedAt: new Date(NOW).toISOString() },
    receivedAtMs: NOW
  };
}

function envelope(providerExtensions: Record<string, unknown>): OptionChainSnapshotEnvelope {
  return {
    underlyingCanonicalId: CANON, expiryDate: "2026-06-25", capturedAt: new Date(NOW).toISOString(),
    observationTimestamp: null, underlyingLtp: 100,
    strikes: [{ strike: 100, optionType: "CE", ltp: 2, oi: 10, volume: 5 }],
    providerExtensions
  };
}

function fakeHistoricalProvider(id: "UPSTOX" | "FYERS", calls: string[]): HistoricalProvider {
  return {
    id,
    async fetchCandles(_req: CandleRangeRequest) { calls.push(`history:${id}`); return { candles: [candle(id)] }; }
  };
}

function fakeOptionChainProvider(id: "UPSTOX" | "FYERS", calls: string[]): OptionChainProvider {
  return {
    id,
    async fetchOptionChain(_req) {
      calls.push(`chain:${id}`);
      return envelope({
        contracts: { [`native-${id}`]: { provider: id, oiChange: 7, prevOi: 3 } },
        chain: { provider: id, pcr: 1.2 }
      });
    }
  };
}

function liveService(): MarketDataService {
  return new MarketDataService({
    now: () => new Date(NOW),
    policy: { openMaxAgeMs: 15000, unknownMaxAgeMs: 5000, maxRetainedObservationAgeMs: 60000 },
    maxInstruments: 10,
    session: () => "OPEN"
  });
}

describe("WP5E — locked-by-default composition seam", () => {
  test("locked registration returns no providers and no provider-capable read services", () => {
    const providers = createRestProviderRegistration({ mode: "locked" });
    expect(providers.historical).toEqual([]);
    expect(providers.optionChain).toEqual([]);
    const reads = createM5ReadServices({ mode: "locked" });
    expect(reads.onDemand).toBeNull();
    expect(reads.futuresChain).toBeNull();
  });

  test("live-mode construction makes no credential read and no network call", () => {
    const credentials = fakeCredentials();
    const fetchCalls: string[] = [];
    const registration = createRestProviderRegistration({
      mode: "live", credentials, settings: fakeSettings(), fetchImpl: fakeFetch({}, fetchCalls)
    });
    expect(registration.historical.map((p) => p.id)).toEqual(["UPSTOX", "FYERS"]);
    expect(registration.optionChain.map((p) => p.id)).toEqual(["UPSTOX", "FYERS"]);
    expect((credentials as any).reads).toEqual([]);
    expect(fetchCalls).toEqual([]);
  });

  // --- WP 4B-1a: per-provider/capability allowlist matrix ---
  test("allowlist matrix: locked/none, each single capability, both FYERS, all four, live equivalence", () => {
    const mk = (enabled: Record<string, boolean>) => {
      const credentials = fakeCredentials();
      const fetchCalls: string[] = [];
      const registration = createRestProviderRegistration({
        mode: "allowlist", enabled, credentials, settings: fakeSettings(),
        fetchImpl: fakeFetch({}, fetchCalls)
      });
      // Construction alone must never read credentials or call the network,
      // regardless of which subset is enabled.
      expect((credentials as any).reads).toEqual([]);
      expect(fetchCalls).toEqual([]);
      return registration;
    };

    // None enabled == locked shape.
    const none = mk({});
    expect(none.historical).toEqual([]);
    expect(none.optionChain).toEqual([]);

    // Each single capability alone: only that wrapper exists.
    const upHist = mk({ upstoxHistorical: true });
    expect(upHist.historical.map((p) => p.id)).toEqual(["UPSTOX"]);
    expect(upHist.optionChain).toEqual([]);

    const fyHist = mk({ fyersHistorical: true });
    expect(fyHist.historical.map((p) => p.id)).toEqual(["FYERS"]);
    expect(fyHist.optionChain).toEqual([]);

    const upChain = mk({ upstoxOptionChain: true });
    expect(upChain.historical).toEqual([]);
    expect(upChain.optionChain.map((p) => p.id)).toEqual(["UPSTOX"]);

    const fyChain = mk({ fyersOptionChain: true });
    expect(fyChain.historical).toEqual([]);
    expect(fyChain.optionChain.map((p) => p.id)).toEqual(["FYERS"]);

    // Both FYERS capabilities: one shared cooldown instance.
    const bothFyers = mk({ fyersHistorical: true, fyersOptionChain: true });
    expect(bothFyers.historical.map((p) => p.id)).toEqual(["FYERS"]);
    expect(bothFyers.optionChain.map((p) => p.id)).toEqual(["FYERS"]);
    expect((bothFyers.historical[0] as any).cooldown).toBe((bothFyers.optionChain[0] as any).cooldown);

    // All four via allowlist.
    const all = mk({
      upstoxHistorical: true, fyersHistorical: true,
      upstoxOptionChain: true, fyersOptionChain: true
    });
    expect(all.historical.map((p) => p.id)).toEqual(["UPSTOX", "FYERS"]);
    expect(all.optionChain.map((p) => p.id)).toEqual(["UPSTOX", "FYERS"]);
    expect((all.historical[1] as any).cooldown).toBe((all.optionChain[1] as any).cooldown);

    // Live mode is exactly equivalent to the all-enabled allowlist.
    const live = createRestProviderRegistration({
      mode: "live", credentials: fakeCredentials(), settings: fakeSettings(),
      fetchImpl: fakeFetch({})
    });
    expect(live.historical.map((p) => p.id)).toEqual(all.historical.map((p) => p.id));
    expect(live.optionChain.map((p) => p.id)).toEqual(all.optionChain.map((p) => p.id));
    expect(live.historical.map((p) => p.constructor.name)).toEqual(all.historical.map((p) => p.constructor.name));
    expect(live.optionChain.map((p) => p.constructor.name)).toEqual(all.optionChain.map((p) => p.constructor.name));
    expect((live.historical[1] as any).cooldown).toBe((live.optionChain[1] as any).cooldown);
  });

  test("live read services require a catalogue (type contract + runtime guard)", () => {
    const credentials = fakeCredentials();
    const settings = fakeSettings();
    expect(() =>
      // @ts-expect-error — live mode requires catalog; omitting it must be a type error
      createM5ReadServices({ mode: "live", credentials, settings })
    ).toThrow("M5_LIVE_CATALOG_REQUIRED");

    // Defensive guard also rejects when the type contract is bypassed.
    expect(() =>
      createM5ReadServices({ mode: "live", credentials, settings } as any)
    ).toThrow("M5_LIVE_CATALOG_REQUIRED");

    const reads = createM5ReadServices({
      mode: "live", credentials, settings, catalog: {} as any
    });
    expect(reads.onDemand).not.toBeNull();
    expect(reads.futuresChain).not.toBeNull();
  });

  test("production composition: Upstox live (Stage G standing activation), FYERS live, REST allowlist historical+option-chain (WP 4B-3/4B-4), M5 reads live", () => {
    const source = readFileSync(join(process.cwd(), "apps/api/src/index.ts"), "utf8");
    // Upstox streaming is live under the Stage G standing activation
    // (owner-approved 2026-12-12 after reversible verification).
    expect(source).toContain('createUpstoxDriver({ mode: "live", credentials })');
    expect(source).not.toContain('createUpstoxDriver({ mode: "locked" })');
    // FYERS streaming is live with the existing credentials and persisted App ID.
    expect(source).toMatch(/createFyersDriver\(\{\s*mode: "live", credentials,/);
    expect(source).toContain('providerConfig.fyersAppId ? { appId: providerConfig.fyersAppId } : {}');
    expect(source).not.toContain('createFyersDriver({ mode: "locked" })');
    // REST registration: WP 4B-3 historical allowlist + WP 4B-4 option-chain
    // allowlist (all four capabilities enabled); M5 read services
    // (on-demand + futures chain) are live under the same standing activation.
    expect(source).toMatch(/createRestProviderRegistration\(\{\s*mode: "allowlist",\s*enabled: \{ upstoxHistorical: true, fyersHistorical: true, upstoxOptionChain: true, fyersOptionChain: true \},\s*credentials, settings, fetchImpl: gatedFetch,\s*remainingQuotaFor: remainingHistoricalQuota\s*\}\)/);
    expect(source).not.toContain('createRestProviderRegistration({ mode: "locked" })');
    expect(source).toContain('createM5ReadServices({ mode: "live", credentials, settings, catalog, fetchImpl: gatedFetch })');
    expect(source).not.toContain('createM5ReadServices({ mode: "locked", catalog })');
  });
});

describe("WP5E — writeGuard threading", () => {
  test("both canonical services receive the guard and skip background cycles", async () => {
    const h = harness();
    try {
      const guard = {
        assertWritable: () => "SKIP" as const,
        acquireWriteScope: () => ({} as any),
        releaseWriteScope: () => {}
      };
      const { historicalService, snapshotService } = createM5Services({
        candles: h.candles, snapshots: h.snapshots, settings: h.appSettings,
        historicalProviders: [], optionChainProviders: [], writeGuard: guard
      });
      const history = await historicalService.runSync({
        id: "sync-1", canonicalId: CANON, interval: "1d", enabled: true,
        dateRangeJson: null, providerPolicyJson: null
      } as any);
      expect(history.skipped).toBe(true);
      expect(history.reason).toBe("CATALOG_WRITE_BUSY");
      const capture = await snapshotService.captureScheduled({
        id: "cfg-1", underlyingCanonicalId: CANON, expiryDate: "2026-06-25",
        captureEnabled: true, interval: "1d", provider: undefined, strikeRangeJson: null
      } as any);
      expect(capture.skipped).toBe(true);
      expect(capture.reason).toBe("CATALOG_WRITE_BUSY");
    } finally {
      h.cleanup();
    }
  });

  test("createApp default services are built through the same guarded helper", async () => {
    const h = harness();
    try {
      const guard = {
        assertWritable: (priority: string) => {
          if (priority === "I") throw new CatalogWriteBusyError("catalog refresh owns the write permit");
          return "SKIP" as const;
        },
        acquireWriteScope: () => ({} as any),
        releaseWriteScope: () => {}
      };
      const app = createApp({
        config: h.config, db: h.db, logger: createLogger("error"), startedAt: NOW,
        writeGuard: guard as any
      });
      // A guarded interactive write is rejected before any repository work.
      const res = await app.request("/api/retention", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ classes: {} })
      }, localEnv as any);
      expect(res.status).toBe(503);
    } finally {
      h.cleanup();
    }
  });
});

describe("WP5E — dedicated non-live on-demand read path", () => {
  test("REST and MCP return the same provider-rest snapshot with no live-store mutation", async () => {
    const h = harness();
    try {
      const credentials = fakeCredentials({ [UPSTOX_TOKEN_CREDENTIAL]: "token-value" });
      const fetchCalls: string[] = [];
      const body = {
        status: "success",
        data: {
          [ON_DEMAND_NATIVE]: {
            last_price: 123.45, prev_close_price: 120,
            ohlc: { open: 121, high: 125, low: 119, close: 120, volume: 1000, ts: NOW },
            average_price: 122, net_change: 3.45, last_trade_time: String(NOW),
            oi: 50, previous_oi: 40, timestamp: "2026-06-01T00:00:00Z"
          }
        }
      };
      const onDemand = new OnDemandQuoteService({
        credentials,
        catalog: fakeCatalog([
          { provider: "UPSTOX", nativeIdentifier: ON_DEMAND_NATIVE, canonicalId: ON_DEMAND_CANON, status: "ACTIVE" }
        ]) as any,
        fetchImpl: fakeFetch(body, fetchCalls),
        now: () => NOW
      });
      const service = liveService();
      service.track(CANON);
      const events: unknown[] = [];
      service.subscribe((event) => events.push(event));
      const revisionBefore = service.revision;
      const snapshotBefore = service.getSnapshot();

      const app = createApp({
        config: h.config, db: h.db, logger: createLogger("error"), startedAt: NOW,
        onDemandQuoteService: onDemand
      });
      const requestBody = {
        provider: "UPSTOX", component: "quote",
        instruments: [{ canonicalId: ON_DEMAND_CANON, nativeIdentifier: ON_DEMAND_NATIVE }]
      };
      const res = await app.request("/api/on-demand/quotes", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody)
      }, localEnv as any);
      expect(res.status).toBe(200);
      const rest = await res.json() as any;
      expect(rest.failures).toEqual([]);
      expect(rest.snapshots).toHaveLength(1);
      const restUpdate = rest.snapshots[0].update;
      expect(restUpdate.provenance.source).toBe("provider-rest");
      expect(restUpdate.provenance.provider).toBe("UPSTOX");
      expect(restUpdate.provenance.notes).toContain("not a streaming observation");
      expect(restUpdate.canonicalId).toBe(ON_DEMAND_CANON);

      const mcp = createHttpMcpServices(
        h.config, h.db, null as any, null as any, null as any, service,
        null as any, null as any, null as any, undefined, undefined, onDemand
      );
      const mcpResult = await mcp.readOnDemandQuotes!(requestBody as any);
      expect(mcpResult.ok).toBe(true);
      if (!mcpResult.ok) throw new Error("unreachable");
      expect(mcpResult.value).toEqual(rest);

      // No live-store mutation: revision, tracked set, items and events unchanged.
      expect(service.revision).toBe(revisionBefore);
      expect(service.getSnapshot()).toEqual(snapshotBefore);
      expect(service.getItem(ON_DEMAND_CANON)).toBeUndefined();
      expect(events).toEqual([]);
      // One REST call and one MCP call, both through the same dedicated path.
      expect(fetchCalls).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });

  test("locked composition reports on-demand reads as unavailable without any fetch", async () => {
    const h = harness();
    try {
      const app = createApp({
        config: h.config, db: h.db, logger: createLogger("error"), startedAt: NOW
      });
      const res = await app.request("/api/on-demand/quotes", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "UPSTOX", component: "quote",
          instruments: [{ canonicalId: CANON, nativeIdentifier: NATIVE }]
        })
      }, localEnv as any);
      expect(res.status).toBe(503);
      const body = await res.json() as any;
      expect(body.error).toBe("unavailable");
    } finally {
      h.cleanup();
    }
  });
});

describe("WP5E — API / MCP / WebUI parity and providerExtensions persistence", () => {
  test("all consumers see the same canonical records and attribution", async () => {
    const h = harness();
    try {
      const historyCalls: string[] = [];
      const chainCalls: string[] = [];
      const { historicalService, snapshotService } = createM5Services({
        candles: h.candles, snapshots: h.snapshots, settings: h.appSettings,
        historicalProviders: [fakeHistoricalProvider("UPSTOX", historyCalls)],
        optionChainProviders: [fakeOptionChainProvider("UPSTOX", chainCalls)],
        catalog: fakeCatalog([{ provider: "UPSTOX", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }]),
        now: () => NOW
      });
      const app = createApp({
        config: h.config, db: h.db, logger: createLogger("error"), startedAt: NOW,
        historicalService, snapshotService
      });
      const range = { canonicalId: CANON, interval: "1D", fromMs: NOW - 1000, toMs: NOW + 1000 };

      const restFetch = await app.request("/api/historical/fetch", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(range)
      }, localEnv as any);
      expect(restFetch.status).toBe(200);
      const restCandles = (await restFetch.json() as any).candles;

      const mcp = createHttpMcpServices(
        h.config, h.db, null as any, null as any, null as any, null as any,
        historicalService, snapshotService, null as any
      );
      const mcpFetch = await mcp.fetchHistorical(range as any);
      expect(mcpFetch.ok).toBe(true);
      if (!mcpFetch.ok) throw new Error("unreachable");
      expect(mcpFetch.value.candles).toEqual(restCandles);
      expect(mcpFetch.value.providersTried).toEqual(["UPSTOX"]);

      // WebUI reads the same stored records through the read-only route.
      const webCandles = await app.request(
        `/api/historical/candles?canonicalId=${CANON}&interval=1D&from=${NOW - 1000}&to=${NOW + 1000}`,
        {}, localEnv as any
      );
      expect((await webCandles.json() as any).candles).toEqual(restCandles);

      const captureRequest = { underlyingCanonicalId: CANON, expiryDate: "2026-06-25", provider: "UPSTOX" };
      const restCapture = await app.request("/api/snapshots/capture", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(captureRequest)
      }, localEnv as any);
      expect(restCapture.status).toBe(200);
      const restSnapshot = (await restCapture.json() as any).snapshot;
      const mcpCapture = await mcp.captureSnapshot(captureRequest as any);
      expect(mcpCapture.ok).toBe(true);
      if (!mcpCapture.ok) throw new Error("unreachable");
      expect(mcpCapture.value.snapshot?.envelope).toEqual(restSnapshot.envelope);
      expect(restSnapshot.provider).toBe("UPSTOX");
      expect(restSnapshot.envelope.providerExtensions.contracts["native-UPSTOX"]).toEqual({
        provider: "UPSTOX", oiChange: 7, prevOi: 3
      });
      expect(restSnapshot.envelope.providerExtensions.chain).toEqual({ provider: "UPSTOX", pcr: 1.2 });

      const webSnapshots = await app.request("/api/snapshots", {}, localEnv as any);
      const listed = (await webSnapshots.json() as any).snapshots;
      expect(listed.some((s: any) => s.id === restSnapshot.id)).toBe(true);
      expect(historyCalls).toEqual(["history:UPSTOX", "history:UPSTOX"]);
      expect(chainCalls).toEqual(["chain:UPSTOX", "chain:UPSTOX"]);
    } finally {
      h.cleanup();
    }
  });

  test("full providerExtensions map persists in envelope_json with no new DB structure", async () => {
    const h = harness();
    try {
      const calls: string[] = [];
      const { snapshotService } = createM5Services({
        candles: h.candles, snapshots: h.snapshots, settings: h.appSettings,
        historicalProviders: [], optionChainProviders: [fakeOptionChainProvider("FYERS", calls)],
        catalog: fakeCatalog([{ provider: "FYERS", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }])
      });
      const result = await snapshotService.captureOnDemand({
        underlyingCanonicalId: CANON, expiryDate: "2026-06-25", provider: "FYERS"
      });
      expect(result.snapshot).not.toBeNull();
      const reloaded = h.snapshots.getSnapshot(result.snapshot!.id)!;
      expect(reloaded.envelope.providerExtensions).toEqual(result.snapshot!.envelope.providerExtensions);

      const rows = h.db.db.select().from(optionChainSnapshots).all();
      const raw = rows.find((r) => r.id === result.snapshot!.id)!;
      const parsed = JSON.parse(raw.envelopeJson);
      expect(parsed.providerExtensions.contracts["native-FYERS"]).toEqual({
        provider: "FYERS", oiChange: 7, prevOi: 3
      });
      expect(parsed.providerExtensions.chain).toEqual({ provider: "FYERS", pcr: 1.2 });
      // The column already existed; no new table/column was introduced by WP5E.
      expect(Object.keys(raw)).toContain("envelopeJson");
    } finally {
      h.cleanup();
    }
  });

  test("WebUI-shaped capture resolves native identifier through catalog and fails closed when missing", async () => {
    const h = harness();
    try {
      const chainCalls: string[] = [];
      const catalog = fakeCatalog([
        { provider: "UPSTOX", nativeIdentifier: NATIVE, canonicalId: CANON, status: "ACTIVE" }
      ]);
      const { snapshotService } = createM5Services({
        candles: h.candles, snapshots: h.snapshots, settings: h.appSettings,
        historicalProviders: [], optionChainProviders: [fakeOptionChainProvider("UPSTOX", chainCalls)],
        catalog: catalog as any,
        now: () => NOW
      });
      const app = createApp({
        config: h.config, db: h.db, logger: createLogger("error"), startedAt: NOW,
        snapshotService
      });

      // WebUI-shaped request: canonical ID + expiry + provider, no nativeIdentifier.
      const ok = await app.request("/api/snapshots/capture", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ underlyingCanonicalId: CANON, expiryDate: "2026-06-25", provider: "UPSTOX" })
      }, localEnv as any);
      expect(ok.status).toBe(200);
      const body = await ok.json() as any;
      expect(body.snapshot.provider).toBe("UPSTOX");
      expect(chainCalls).toEqual(["chain:UPSTOX"]);

      // Missing mapping fails closed with no adapter call.
      const missingCatalog = fakeCatalog([]);
      const { snapshotService: missingService } = createM5Services({
        candles: h.candles, snapshots: h.snapshots, settings: h.appSettings,
        historicalProviders: [], optionChainProviders: [fakeOptionChainProvider("UPSTOX", chainCalls)],
        catalog: missingCatalog as any,
        now: () => NOW
      });
      const missingApp = createApp({
        config: h.config, db: h.db, logger: createLogger("error"), startedAt: NOW,
        snapshotService: missingService
      });
      const missing = await missingApp.request("/api/snapshots/capture", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ underlyingCanonicalId: CANON, expiryDate: "2026-06-25", provider: "UPSTOX" })
      }, localEnv as any);
      expect(missing.status).toBe(422);
      const missingBody = await missing.json() as any;
      expect(missingBody.error).toBe("capture_unavailable");
      expect(missingBody.message).toBe("OPTION_CHAIN_MAPPING_NOT_FOUND");
      expect(chainCalls).toEqual(["chain:UPSTOX"]); // no additional adapter call
    } finally {
      h.cleanup();
    }
  });
});

describe("WP5E — WebUI honest status (no UI-local provider parsing)", () => {
  test("existing status component renders contract-owned states without invention", async () => {
    const { createElement } = await import("../../apps/web/node_modules/react");
    const { renderToStaticMarkup } = await import("../../apps/web/node_modules/react-dom/server");
    const { emptyProviderStatus } = await import("../../packages/contracts/src/index");
    const { ProviderList } = await import("../../apps/web/src/components/ProviderStatus");
    const providers = {
      UPSTOX: { ...emptyProviderStatus("UPSTOX", true), authState: "NOT_CONFIGURED" },
      FYERS: {
        ...emptyProviderStatus("FYERS", true), authState: "EXPIRED",
        capabilities: [{ name: "option_chain", state: "UNKNOWN", source: "DOCUMENTATION" }]
      }
    } as any;
    const html = renderToStaticMarkup(createElement(ProviderList, { providers }) as never);
    expect(html).toContain("NOT CONFIGURED");
    expect(html).toContain("EXPIRED");
    expect(html).toContain("UNKNOWN");
  });
});

afterEach(() => { resetConfigCache(); });

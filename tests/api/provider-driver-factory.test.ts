import { describe, expect, test } from "bun:test";
import { mkdtempSync as mkdtemp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type {
  CredentialStore,
  CredentialStoreStatus,
  FreshnessPolicy,
  NormalizeObservationInput,
  ProviderId,
  ProviderInstrumentMapping
} from "../../packages/contracts/src/index";
import { canonicalInstrumentSchema, providerInstrumentMappingSchema } from "../../packages/contracts/src/index";
import type { SdkStreamer } from "../../packages/broker-upstox/src/index";
import type { FyersStreamer } from "../../packages/broker-fyers/src/index";
import {
  openDatabase, runMigrations, defaultMigrationsFolder,
  SqliteCatalogRepository, SqliteSubscriptionRepository
} from "../../packages/database/src/index";
import { MarketDataService } from "../../packages/market-core/src/index";
import {
  createUpstoxDriver, createFyersDriver
} from "../../apps/api/src/provider-driver-factory";
import {
  LockedProviderDriver, DriverLockedError,
  type DriverCallbacks, type DriverSubscription
} from "../../apps/api/src/stream-supervisor";
import { UpstoxStreamDriver } from "../../apps/api/src/upstox-stream-driver";
import { FyersStreamDriver } from "../../apps/api/src/fyers-stream-driver";
import { StreamSupervisor } from "../../apps/api/src/stream-supervisor";
import { SubscriptionCoordinator } from "../../apps/api/src/subscription-coordinator";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = 1_700_000_000_000;
const EQUITY_KEY = "NSE_EQ|INE002A01018";
const EQUITY_FYERS = "NSE:SBIN-EQ";
const A = "v1|NSE|EQ|EQ|CODE:SBIN";
const B = "v1|NSE|EQ|EQ|CODE:RELIANCE";
const policy: FreshnessPolicy = {
  openMaxAgeMs: 15_000, unknownMaxAgeMs: 5_000, maxRetainedObservationAgeMs: 60_000
};

type Listener = (payload?: unknown) => void;

/** Deterministic fake Upstox SDK streamer — no socket, no SDK singleton. */
class FakeUpstoxStreamer implements SdkStreamer {
  streamer = { protobufRoot: {} as unknown };
  autoReconnectCalls: boolean[] = [];
  subscribeCalls: Array<{ keys: string[]; mode: string }> = [];
  unsubscribeCalls: string[][] = [];
  connectCalls = 0;
  disconnectCalls = 0;
  autoEmit = false;
  private listeners = new Map<string, Listener[]>();

  autoReconnect(enable: boolean): void { this.autoReconnectCalls.push(enable); }
  on(event: string, listener: Listener): void {
    const arr = this.listeners.get(event) ?? [];
    arr.push(listener);
    this.listeners.set(event, arr);
  }
  async connect(): Promise<void> {
    this.connectCalls++;
    if (this.autoEmit) queueMicrotask(() => this.emit("open"));
  }
  disconnect(): void { this.disconnectCalls++; }
  subscribe(keys: string[], mode: string): void { this.subscribeCalls.push({ keys, mode }); }
  unsubscribe(keys: string[]): void { this.unsubscribeCalls.push(keys); }
  emit(event: string, payload?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }
}

/** SDK-faithful fake FYERS streamer: single-slot on(), close() keeps listeners. */
class FakeFyersStreamer implements FyersStreamer {
  connectCalls = 0;
  closeCalls = 0;
  subscribeCalls: Array<{ symbols: string[]; depth?: boolean }> = [];
  unsubscribeCalls: string[][] = [];
  subscribeError: Error | null = null;
  autoEmit = false;
  private listeners = new Map<string, Listener>();

  on(event: string, listener: Listener): void { this.listeners.set(event, listener); }
  connect(): void {
    this.connectCalls++;
    if (this.autoEmit) queueMicrotask(() => this.emit("connect"));
  }
  close(): void { this.closeCalls++; }
  subscribe(symbols: string[], depth?: boolean): void {
    if (this.subscribeError) throw this.subscribeError;
    this.subscribeCalls.push(depth === undefined ? { symbols } : { symbols, depth });
  }
  unsubscribe(symbols: string[]): void { this.unsubscribeCalls.push(symbols); }
  emit(event: string, payload?: unknown): void { this.listeners.get(event)?.(payload); }
}

class FakeCredentials implements CredentialStore {
  constructor(private readonly token: string | null = "test-token") {}
  async get(_provider: ProviderId, _name: string): Promise<string | null> { return this.token; }
  async set(_provider: ProviderId, _name: string, _value: string): Promise<void> {}
  async delete(_provider: ProviderId, _name: string): Promise<void> {}
  status(): CredentialStoreStatus { return { state: "AVAILABLE" }; }
  async reset(): Promise<void> {}
}

const sub = (canonicalId: string, nativeIdentifier: string): DriverSubscription => ({ canonicalId, nativeIdentifier });

function noopCallbacks(): DriverCallbacks {
  return {
    onObservation: (_input: NormalizeObservationInput) => {},
    onConnectionState: (_state, _error) => {}
  };
}

async function flush(): Promise<void> { await Bun.sleep(0); }

describe("provider driver factory — activation mode selection", () => {
  test("locked mode returns a locked UPSTOX driver that cannot connect", async () => {
    const driver = createUpstoxDriver({ mode: "locked" });
    expect(driver).toBeInstanceOf(LockedProviderDriver);
    expect(driver.locked).toBe(true);
    expect(driver.getConnectionState()).toBe("NOT_STARTED");
    await expect(driver.start([], noopCallbacks(), new AbortController().signal))
      .rejects.toBeInstanceOf(DriverLockedError);
    await expect(driver.updateSubscriptions([], new AbortController().signal))
      .rejects.toBeInstanceOf(DriverLockedError);
    expect(() => driver.stop()).not.toThrow();
  });

  test("locked mode returns a locked FYERS driver that cannot connect", async () => {
    const driver = createFyersDriver({ mode: "locked" });
    expect(driver).toBeInstanceOf(LockedProviderDriver);
    expect(driver.locked).toBe(true);
    expect(driver.getConnectionState()).toBe("NOT_STARTED");
    await expect(driver.start([], noopCallbacks(), new AbortController().signal))
      .rejects.toBeInstanceOf(DriverLockedError);
    await expect(driver.updateSubscriptions([], new AbortController().signal))
      .rejects.toBeInstanceOf(DriverLockedError);
    expect(() => driver.stop()).not.toThrow();
  });

  test("locked mode constructs no real driver and reads no credential", () => {
    // The locked request type carries no credentials and no streamer seams, so
    // no live driver can be constructed even by accident.
    const upstox = createUpstoxDriver({ mode: "locked" });
    const fyers = createFyersDriver({ mode: "locked" });
    expect(upstox).not.toBeInstanceOf(UpstoxStreamDriver);
    expect(fyers).not.toBeInstanceOf(FyersStreamDriver);
    expect(upstox.getConnectionState()).toBe("NOT_STARTED");
    expect(fyers.getConnectionState()).toBe("NOT_STARTED");
  });

  test("locked mode returns a fresh driver per call (supervisor acquires per restart)", () => {
    const a = createUpstoxDriver({ mode: "locked" });
    const b = createUpstoxDriver({ mode: "locked" });
    expect(a).not.toBe(b);
    const c = createFyersDriver({ mode: "locked" });
    const d = createFyersDriver({ mode: "locked" });
    expect(c).not.toBe(d);
  });
});

describe("provider driver factory — live mode construction with injected seams", () => {
  test("live mode constructs UpstoxStreamDriver and uses the injected streamer", async () => {
    const streamer = new FakeUpstoxStreamer();
    const driver = createUpstoxDriver({
      mode: "live",
      credentials: new FakeCredentials(),
      now: () => new Date(NOW),
      protobufReadyTimeoutMs: 50,
      isProtobufReady: () => true,
      streamerFactory: () => streamer
    });
    expect(driver).toBeInstanceOf(UpstoxStreamDriver);
    expect(driver.getConnectionState()).toBe("NOT_STARTED");
    await driver.start([sub("eq", EQUITY_KEY)], noopCallbacks(), new AbortController().signal);
    streamer.emit("open");
    await flush();
    expect(streamer.subscribeCalls).toEqual([{ keys: [EQUITY_KEY], mode: "full" }]);
    expect(streamer.autoReconnectCalls).toEqual([false]);
    driver.stop();
  });

  test("live mode constructs FyersStreamDriver and uses the injected streamer", async () => {
    const streamer = new FakeFyersStreamer();
    const driver = createFyersDriver({
      mode: "live",
      credentials: new FakeCredentials("raw-access-token"),
      appId: "appid",
      now: () => new Date(NOW),
      streamerFactory: () => streamer
    });
    expect(driver).toBeInstanceOf(FyersStreamDriver);
    expect(driver.getConnectionState()).toBe("NOT_STARTED");
    const pending = driver.start([sub("eq", EQUITY_FYERS)], noopCallbacks(), new AbortController().signal);
    await flush();
    streamer.emit("connect");
    await pending;
    // FYERS submits quote (`sf`/`if`) and five-level depth (`dp`) separately.
    expect(streamer.subscribeCalls).toEqual([
      { symbols: [EQUITY_FYERS] },
      { symbols: [EQUITY_FYERS], depth: true }
    ]);
    driver.stop();
  });
});

const INDEX_FILE = join(import.meta.dir, "../../apps/api/src/index.ts");
const indexSource = readFileSync(INDEX_FILE, "utf8");

describe("production composition invariants (source-level, exact index.ts)", () => {
  test("exactly one supervisor per provider and one coordinator; Upstox live (Stage G standing activation), FYERS live", () => {
    expect(indexSource.match(/new StreamSupervisor\(/g) ?? []).toHaveLength(2);
    expect(indexSource.match(/new SubscriptionCoordinator\(/g) ?? []).toHaveLength(1);
    // Upstox is live under the Stage G standing activation (owner-approved
    // 2026-12-12 after reversible verification): real driver construction
    // with the shared credential store.
    expect(indexSource).toContain('createDriver: () => createUpstoxDriver({ mode: "live", credentials })');
    expect(indexSource).not.toContain('createUpstoxDriver({ mode: "locked" })');
    // FYERS is live with the existing credential store and persisted App ID.
    expect(indexSource).toMatch(/createDriver: \(\) => createFyersDriver\(\{\s*mode: "live", credentials,/);
    expect(indexSource).toMatch(/createFyersDriver\(\{\s*mode: "live", credentials,\s*\.\.\.\(providerConfig\.fyersAppId \? \{ appId: providerConfig\.fyersAppId \} : \{\}\)/);
    expect(indexSource).not.toContain("new LockedProviderDriver(");
    // REST registration: WP 4B-3 historical allowlist + WP 4B-4 option-chain
    // allowlist (all four capabilities enabled); M5 read services are live
    // under the standing activation.
    expect(indexSource).toMatch(/createRestProviderRegistration\(\{\s*mode: "allowlist",\s*enabled: \{ upstoxHistorical: true, fyersHistorical: true, upstoxOptionChain: true, fyersOptionChain: true \},\s*credentials, settings, fetchImpl: gatedFetch,\s*remainingQuotaFor: remainingHistoricalQuota\s*\}\)/);
    expect(indexSource).not.toContain('createRestProviderRegistration({ mode: "locked" })');
    expect(indexSource).toContain('createM5ReadServices({ mode: "live", credentials, settings, catalog, fetchImpl: gatedFetch })');
    // Phase 3 worker composed at the root: started after the listener, drained on shutdown,
    // and scheduled enqueue gated OFF by default.
    expect(indexSource).toContain("new HistoricalScheduleRunner({");
    expect(indexSource).toContain("historicalRunner.start();");
    expect(indexSource).toContain("await historicalRunner.stop();");
    expect(indexSource).toContain("scheduledEnqueueEnabled: () => appSettings.getMeta(HISTORICAL_SCHEDULER_ENABLED_KEY) === \"true\"");
    // The instrument-aware session profile requires the catalog at the production root.
    expect(indexSource).toMatch(/candles: candleRepo,\r?\n\s+catalog: catalogSessionSource,\r?\n\s+service: historicalService,/);
    expect(indexSource).not.toContain('createM5ReadServices({ mode: "locked", catalog })');
  });

  test("shutdown order and G0 drain are unchanged", () => {
    const start = indexSource.indexOf("const shutdown = async");
    const end = indexSource.indexOf("process.on(\"SIGINT\"", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = indexSource.slice(start, end);
    const order = [
      "catalogRefresh.stopAndWait()",
      "childManager.shutdown()",
      "releaseOwnershipForShutdown(ownership)",
      "coordinator?.stop()",
      "mcpHandler.close()",
      "notificationBridge?.stop()",
      "hub?.stop()",
      "server.stop(true)",
      "db?.close()"
    ];
    let previous = -1;
    for (const token of order) {
      const at = block.indexOf(token);
      expect(at, `missing shutdown step: ${token}`).toBeGreaterThan(-1);
      expect(at, `shutdown step out of order: ${token}`).toBeGreaterThan(previous);
      previous = at;
    }
    // G0: an UNKNOWN permit is explicitly not released.
    expect(block).toContain("skippedUnknown");
    expect(block).toContain("permit UNKNOWN; durable token retained for next recovery");
  });
});

function instrument(canonicalId: string) {
  return canonicalInstrumentSchema.parse({
    canonicalId,
    identityKey: canonicalId,
    exchange: "NSE",
    segment: "EQ",
    marketType: "CASH",
    instrumentCategory: "EQUITY",
    canonicalSymbol: canonicalId,
    displayName: canonicalId
  });
}

function mapping(provider: ProviderId, canonicalId: string, native: string): ProviderInstrumentMapping {
  return providerInstrumentMappingSchema.parse({
    provider, nativeIdentifier: native, canonicalId, status: "ACTIVE"
  , validFrom: "2026-01-01T00:00:00.000Z" });
}

/**
 * Two factory-produced drivers (fake streamers) under ONE coordinator.
 * `modes` lets a scenario mark one/both providers locked-equivalent (unavailable)
 * without changing the shared ownership model or touching production code.
 */
function compositionHarness(modes: { upstox?: "live" | "locked"; fyers?: "live" | "locked" } = {}) {
  const upstoxMode = modes.upstox ?? "live";
  const fyersMode = modes.fyers ?? "live";
  const dir = mkdtemp(join(tmpdir(), "mh-g3-factory-"));
  const db = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(db.db, { migrationsFolder: defaultMigrationsFolder, sqlite: db.sqlite });
  const subscriptions = new SqliteSubscriptionRepository(db.db, db.sqlite);
  const catalog = new SqliteCatalogRepository(db.db, db.sqlite);
  const service = new MarketDataService({
    now: () => new Date(NOW), policy, maxInstruments: 10, session: () => "OPEN"
  });

  const upstoxStreamer = new FakeUpstoxStreamer();
  const fyersStreamer = new FakeFyersStreamer();
  // Auto-emit the SDK "open"/"connect" events so driver.start() can settle
  // inside replaceSubscriptions without a manual, deadlocking event emission.
  upstoxStreamer.autoEmit = true;
  fyersStreamer.autoEmit = true;
  const upstoxDriver = upstoxMode === "locked"
    ? createUpstoxDriver({ mode: "locked" })
    : createUpstoxDriver({
      mode: "live", credentials: new FakeCredentials(), now: () => new Date(NOW),
      protobufReadyTimeoutMs: 50, isProtobufReady: () => true, streamerFactory: () => upstoxStreamer
    });
  const fyersDriver = fyersMode === "locked"
    ? createFyersDriver({ mode: "locked" })
    : createFyersDriver({
      mode: "live", credentials: new FakeCredentials("raw-access-token"), appId: "appid", now: () => new Date(NOW),
      streamerFactory: () => fyersStreamer
    });
  const reconnect = { maxAttempts: 0, baseDelayMs: 1 };
  const upstox = new StreamSupervisor({
    service, subscriptions, catalog, provider: "UPSTOX", coordinated: true, reconnect,
    createDriver: () => upstoxDriver
  });
  const fyers = new StreamSupervisor({
    service, subscriptions, catalog, provider: "FYERS", coordinated: true, reconnect,
    createDriver: () => fyersDriver
  });
  const coordinator = new SubscriptionCoordinator({
    service, subscriptions, catalog,
    runtimes: [{ provider: "UPSTOX", supervisor: upstox }, { provider: "FYERS", supervisor: fyers }]
  });

  const seed = async (items: Array<{ instrument: ReturnType<typeof instrument>; mappings: ProviderInstrumentMapping[] }>) => {
    await catalog.transaction(async (tx) => {
      for (const item of items) {
        await tx.upsertInstrument(item.instrument);
        for (const mapping of item.mappings) await tx.upsertMapping(mapping, { now: new Date().toISOString(), importTimestamp: new Date().toISOString() });
      }
    });
  };

  const start = async () => {
    await upstox.start();
    await fyers.start();
    await coordinator.start();
  };

  return {
    dir, db, service, subscriptions, catalog, coordinator, upstox, fyers,
    upstoxDriver, fyersDriver, upstoxStreamer, fyersStreamer, seed, start,
    cleanup: async () => {
      coordinator.stop();
      closeDatabaseHandle(db);
      await removeTempDirAsync(dir);
    }
  };
}

describe("factory-produced drivers in the shared ownership model (offline scenarios)", () => {
  test("both providers connected: one coordinator fans out to two factory drivers", async () => {
    const h = compositionHarness();
    try {
      await h.seed([{
        instrument: instrument(A),
        mappings: [mapping("UPSTOX", A, "U-A"), mapping("FYERS", A, "F-A")]
      }]);
      await h.start();
      await h.coordinator.replaceSubscriptions([{ canonicalId: A, enabled: true }]);
      await flush();

      expect(h.upstoxStreamer.subscribeCalls).toEqual([{ keys: ["U-A"], mode: "full" }]);
      expect(h.fyersStreamer.subscribeCalls).toEqual([
        { symbols: ["F-A"] }, { symbols: ["F-A"], depth: true }
      ]);
      expect(h.upstox.getView().runtime.generation).toBe(1);
      expect(h.fyers.getView().runtime.generation).toBe(1);
      expect(h.service.getItem(A)).toBeDefined();
    } finally {
      await h.cleanup();
    }
  });

  test("unsupported mapping for one provider while the other succeeds", async () => {
    const h = compositionHarness();
    try {
      await h.seed([{ instrument: instrument(A), mappings: [mapping("UPSTOX", A, "U-A")] }]);
      await h.start();
      await h.coordinator.replaceSubscriptions([{ canonicalId: A, enabled: true }]);
      await flush();

      expect(h.upstoxStreamer.subscribeCalls).toEqual([{ keys: ["U-A"], mode: "full" }]);
      expect(h.fyersStreamer.subscribeCalls).toHaveLength(0);
      const fyResolution = h.fyers.getView().runtime.resolutions.find((r) => r.canonicalId === A);
      expect(fyResolution?.available).toBe(false);
      expect(fyResolution?.reason).toContain("FYERS");
      expect(h.service.getItem(A)).toBeDefined();
    } finally {
      await h.cleanup();
    }
  });

  test("one provider fails during subscription update while the other keeps streaming", async () => {
    const h = compositionHarness();
    try {
      await h.seed([
        { instrument: instrument(A), mappings: [mapping("UPSTOX", A, "U-A"), mapping("FYERS", A, "F-A")] },
        { instrument: instrument(B), mappings: [mapping("UPSTOX", B, "U-B"), mapping("FYERS", B, "F-B")] }
      ]);
      await h.start();
      await h.coordinator.replaceSubscriptions([{ canonicalId: A, enabled: true }]);
      await flush();

      // FYERS fails on the next subscribe; UPSTOX must be unaffected.
      h.fyersStreamer.subscribeError = new Error("FYERS subscription limit exceeded");
      await h.coordinator.replaceSubscriptions([
        { canonicalId: A, enabled: true }, { canonicalId: B, enabled: true }
      ]);
      await flush();

      // Upstox applies a surgical update: only the newly added symbol is sent.
      expect(h.upstoxStreamer.subscribeCalls.at(-1)).toEqual({ keys: ["U-B"], mode: "full" });
      expect(h.upstox.getView().runtime.generation).toBe(2);
      expect(h.upstox.getView().runtime.connectionState).not.toBe("ERROR");
      expect(h.fyers.getView().runtime.connectionState).toBe("ERROR");
    } finally {
      await h.cleanup();
    }
  });

  test("Upstox only: FYERS locked-equivalent unavailable while UPSTOX streams", async () => {
    const h = compositionHarness({ fyers: "locked" });
    try {
      await h.seed([{
        instrument: instrument(A),
        mappings: [mapping("UPSTOX", A, "U-A"), mapping("FYERS", A, "F-A")]
      }]);
      await h.start();
      await h.coordinator.replaceSubscriptions([{ canonicalId: A, enabled: true }]);
      await flush();

      // UPSTOX streams through its factory-produced live driver.
      expect(h.upstoxStreamer.subscribeCalls).toEqual([{ keys: ["U-A"], mode: "full" }]);
      expect(h.upstox.getView().runtime.connectionState).not.toBe("ERROR");
      expect(h.upstox.getView().runtime.generation).toBe(1);
      // FYERS is locked-equivalent: fails safely, no SDK/socket, no subscribe, no retry.
      expect(h.fyersDriver.locked).toBe(true);
      expect(h.fyersStreamer.subscribeCalls).toHaveLength(0);
      expect(h.fyers.getView().runtime.connectionState).toBe("ERROR");
      expect(h.fyers.getView().runtime.lastError).toContain("locked");
      // Shared canonical item exists but carries no fabricated FYERS observation.
      expect(h.service.getItem(A)?.observations).toEqual({});
    } finally {
      await h.cleanup();
    }
  });

  test("FYERS only: UPSTOX locked-equivalent unavailable while FYERS streams", async () => {
    const h = compositionHarness({ upstox: "locked" });
    try {
      await h.seed([{
        instrument: instrument(A),
        mappings: [mapping("UPSTOX", A, "U-A"), mapping("FYERS", A, "F-A")]
      }]);
      await h.start();
      await h.coordinator.replaceSubscriptions([{ canonicalId: A, enabled: true }]);
      await flush();

      // FYERS streams through its factory-produced live driver (quote + depth).
      expect(h.fyersStreamer.subscribeCalls).toEqual([
        { symbols: ["F-A"] }, { symbols: ["F-A"], depth: true }
      ]);
      expect(h.fyers.getView().runtime.connectionState).not.toBe("ERROR");
      expect(h.fyers.getView().runtime.generation).toBe(1);
      // UPSTOX is locked-equivalent: fails safely, no SDK/socket, no subscribe, no retry.
      expect(h.upstoxDriver.locked).toBe(true);
      expect(h.upstoxStreamer.subscribeCalls).toHaveLength(0);
      expect(h.upstox.getView().runtime.connectionState).toBe("ERROR");
      expect(h.upstox.getView().runtime.lastError).toContain("locked");
      expect(h.service.getItem(A)?.observations).toEqual({});
    } finally {
      await h.cleanup();
    }
  });

  test("neither connected: both locked-equivalent drivers fail safely with no fabricated data", async () => {
    const h = compositionHarness({ upstox: "locked", fyers: "locked" });
    try {
      await h.seed([{
        instrument: instrument(A),
        mappings: [mapping("UPSTOX", A, "U-A"), mapping("FYERS", A, "F-A")]
      }]);
      await h.start();
      const view = await h.coordinator.replaceSubscriptions([{ canonicalId: A, enabled: true }]);
      await flush();

      // Neither factory-produced driver can connect: no SDK/socket, no subscribe.
      expect(h.upstoxDriver.locked).toBe(true);
      expect(h.fyersDriver.locked).toBe(true);
      expect(h.upstoxStreamer.subscribeCalls).toHaveLength(0);
      expect(h.fyersStreamer.subscribeCalls).toHaveLength(0);
      expect(h.upstox.getView().runtime.connectionState).toBe("ERROR");
      expect(h.fyers.getView().runtime.connectionState).toBe("ERROR");
      expect(h.upstox.getView().runtime.lastError).toContain("locked");
      expect(h.fyers.getView().runtime.lastError).toContain("locked");
      // Desired state is still honestly persisted/exposed; no observation is invented.
      expect(view.generation).toBe(1);
      expect(view.runtimes.UPSTOX.connectionState).toBe("ERROR");
      expect(view.runtimes.FYERS.connectionState).toBe("ERROR");
      expect(h.service.getItem(A)?.observations).toEqual({});
    } finally {
      await h.cleanup();
    }
  });
});

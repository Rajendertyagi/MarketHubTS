import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resetConfigCache } from "../../packages/config/src/index";
import { defaultMigrationsFolder, openDatabase, runMigrations } from "../../packages/database/src/index";
import {
  emptyProviderStatus, providerStatusMapSchema, providerStatusesResponseSchema,
  type CredentialStore, type ProviderAdapter, type ProviderConfig, type ProviderId, type ProviderStatus
} from "../../packages/contracts/src/index";
import { MarketDataService, ProviderRegistry } from "../../packages/market-core/src/index";
import type { UpstoxAdapter } from "../../packages/broker-upstox/src/index";
import { createApp } from "../../apps/api/src/app";
import { createLogger } from "../../apps/api/src/lib/logger";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

class FakeAdapter implements ProviderAdapter {
  constructor(readonly id: ProviderId, private status: ProviderStatus) {}
  getStatus(): ProviderStatus { return { ...this.status }; }
  async isConfigured(): Promise<boolean> { return true; }
  async validate(): Promise<ProviderStatus> { return this.getStatus(); }
  async remove(): Promise<void> {}
}

function makeDeps(opts: { withManagement?: boolean } = {}) {
  resetConfigCache();
  const dir = mkdtempSync(join(tmpdir(), "markethub-pstatus-"));
  const dbPath = join(dir, "test.sqlite");
  const config = loadConfig({ env: { MARKETHUB_ENV: "test", MARKETHUB_DB_PATH: dbPath, MARKETHUB_PORT: "3999" } });
  const db = openDatabase({ dbPath });
  runMigrations(db.db, { migrationsFolder: defaultMigrationsFolder, sqlite: db.sqlite });
  const logger = createLogger("error");

  const registry = new ProviderRegistry();
  const upstoxStatus = { ...emptyProviderStatus("UPSTOX", true), authState: "AUTHENTICATED" as const };
  registry.register(new FakeAdapter("UPSTOX", upstoxStatus));
  registry.register(new FakeAdapter("FYERS", emptyProviderStatus("FYERS", true)));

  const service = new MarketDataService({
    now: () => new Date(1_700_000_000_000),
    policy: { openMaxAgeMs: 15_000, unknownMaxAgeMs: 5_000, maxRetainedObservationAgeMs: 60_000 },
    maxInstruments: 10,
    session: () => "OPEN"
  });

  // Fake Upstox adapter returns a deliberately stale streamingState; the route
  // must override it with the canonical service state. No network is contacted.
  const upstox = opts.withManagement ? {
    setToken: async (): Promise<ProviderStatus> => ({
      ...emptyProviderStatus("UPSTOX", true),
      authState: "AUTHENTICATED",
      streamingState: "NOT_STARTED"
    })
  } as unknown as UpstoxAdapter : undefined;
  const credentials = opts.withManagement ? {} as CredentialStore : undefined;
  const providerConfig = opts.withManagement ? { enabled: true } as ProviderConfig : undefined;

  const app = createApp({
    config, db, logger, startedAt: Date.now(), providerRegistry: registry, service,
    upstox, credentials, providerConfig
  });
  const localEnv = { requestIP: () => ({ address: "127.0.0.1" }) };
  const cleanup = () => { closeDatabaseHandle(db); removeTempDir(dir); };
  return { app, service, cleanup, localEnv };
}

describe("GET /api/providers/status composition", () => {
  test("preserves response structure and validates with providerStatusMapSchema", async () => {
    const h = makeDeps();
    try {
      const res = await h.app.request("/api/providers/status");
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(Object.keys(json).sort()).toEqual(["localManagement", "note", "providers"]);
      expect(json.localManagement).toBe(false);
      expect(providerStatusMapSchema.safeParse(json.providers).success).toBe(true);
    } finally { h.cleanup(); }
  });

  test("streaming state begins NOT_STARTED and reflects runtime changes", async () => {
    const h = makeDeps();
    try {
      let json = await (await h.app.request("/api/providers/status")).json();
      expect(json.providers.UPSTOX.streamingState).toBe("NOT_STARTED");

      h.service.setProviderConnection("UPSTOX", "STREAMING");
      json = await (await h.app.request("/api/providers/status")).json();
      expect(json.providers.UPSTOX.streamingState).toBe("STREAMING");
      expect(providerStatusMapSchema.safeParse(json.providers).success).toBe(true);
    } finally { h.cleanup(); }
  });

  test("auth state is retained while streaming state changes", async () => {
    const h = makeDeps();
    try {
      h.service.setProviderConnection("UPSTOX", "DISCONNECTED", "socket closed");
      const json = await (await h.app.request("/api/providers/status")).json();
      expect(json.providers.UPSTOX.authState).toBe("AUTHENTICATED");
      expect(json.providers.UPSTOX.streamingState).toBe("DISCONNECTED");
      expect(json.providers.FYERS.streamingState).toBe("NOT_STARTED");
    } finally { h.cleanup(); }
  });

  test("POST /api/provider/:id/validate reports canonical streaming state", async () => {
    const h = makeDeps();
    try {
      h.service.setProviderConnection("UPSTOX", "STREAMING");
      const res = await h.app.request("/api/provider/UPSTOX/validate", { method: "POST" }, h.localEnv);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.streamingState).toBe("STREAMING");
      expect(json.authState).toBe("AUTHENTICATED"); // auth ownership preserved
    } finally { h.cleanup(); }
  });

  test("POST /api/provider/upstox/token reports canonical streaming state", async () => {
    const h = makeDeps({ withManagement: true });
    try {
      h.service.setProviderConnection("UPSTOX", "STREAMING");
      const res = await h.app.request("/api/provider/upstox/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "fake-token" })
      }, h.localEnv);
      expect(res.status).toBe(200);
      const json = await res.json();
      // Fake adapter returned NOT_STARTED; the route must report the canonical STREAMING.
      expect(json.streamingState).toBe("STREAMING");
      expect(json.authState).toBe("AUTHENTICATED");
    } finally { h.cleanup(); }
  });
});

describe("provider status response envelope", () => {
  const note = "Credential management and authentication must be performed locally on the application host.";

  test("accepts the current valid response with a populated provider map", () => {
    const providers = providerStatusMapSchema.parse({
      UPSTOX: emptyProviderStatus("UPSTOX", true),
      FYERS: emptyProviderStatus("FYERS", true)
    });
    expect(providerStatusesResponseSchema.safeParse({ providers, localManagement: true, note }).success).toBe(true);
  });

  test("accepts providers: null", () => {
    expect(providerStatusesResponseSchema.safeParse({ providers: null, localManagement: true, note }).success).toBe(true);
  });

  test("rejects malformed, missing and wrong-typed fields", () => {
    const valid = { providers: null, localManagement: true, note };
    expect(providerStatusesResponseSchema.safeParse({ ...valid, localManagement: "yes" }).success).toBe(false);
    expect(providerStatusesResponseSchema.safeParse({ ...valid, note: 42 }).success).toBe(false);
    expect(providerStatusesResponseSchema.safeParse({ providers: null, note }).success).toBe(false); // missing localManagement
    expect(providerStatusesResponseSchema.safeParse({ providers: null, localManagement: true }).success).toBe(false); // missing note
    expect(providerStatusesResponseSchema.safeParse({ ...valid, providers: {} }).success).toBe(false); // empty map
    expect(providerStatusesResponseSchema.safeParse({ ...valid, providers: { UPSTOX: {} } }).success).toBe(false); // malformed status
    expect(providerStatusesResponseSchema.safeParse({ ...valid, providers: "none" }).success).toBe(false); // wrong type
  });

  test("route response validates with the shared envelope and exposes only non-secret fields", async () => {
    const h = makeDeps();
    try {
      const res = await h.app.request("/api/providers/status");
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(providerStatusesResponseSchema.safeParse(json).success).toBe(true);
      expect(Object.keys(json).sort()).toEqual(["localManagement", "note", "providers"]);
      const statusKeys = [
        "authState", "capabilities", "enabled", "error", "expiryKnown", "expiresAt",
        "id", "lastErrorAt", "limits", "restrictions", "streamingState", "validatedAt"
      ].sort();
      expect(Object.keys(json.providers.UPSTOX).sort()).toEqual(statusKeys);
      expect(Object.keys(json.providers.FYERS).sort()).toEqual(statusKeys);
    } finally { h.cleanup(); }
  });

  test("composition still reports both fixed providers", async () => {
    const h = makeDeps();
    try {
      const json = await (await h.app.request("/api/providers/status")).json();
      expect(Object.keys(json.providers).sort()).toEqual(["FYERS", "UPSTOX"]);
      expect(json.providers.UPSTOX.id).toBe("UPSTOX");
      expect(json.providers.FYERS.id).toBe("FYERS");
      expect(json.providers.FYERS.authState).toBe("NOT_CONFIGURED");
    } finally { h.cleanup(); }
  });
});

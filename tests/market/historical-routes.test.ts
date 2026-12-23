import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resetConfigCache } from "../../packages/config/src/index";
import {
  AppSettings, CandleRepository, SnapshotRepository, defaultMigrationsFolder, openDatabase, runMigrations,
  RETENTION_SETTINGS_KEY
} from "../../packages/database/src/index";
import type { McpActivityRepository } from "../../packages/database/src/index";
import { appMeta } from "../../packages/database/src/schema";
import {
  istDateString,
  retentionCleanupResultSchema, retentionSettingsViewSchema,
  type HistoricalCandle, type HistoricalSyncConfig, type OptionChainCaptureConfig,
  type OptionChainSnapshot, type RetentionSettings
} from "../../packages/contracts/src/index";
import { createApp } from "../../apps/api/src/app";
import { applyRetentionCleanup } from "../../apps/api/src/historical-routes";
import { createHttpMcpServices } from "../../apps/api/src/mcp-services";
import { createLogger } from "../../apps/api/src/lib/logger";
import { HistoricalCandleService, type HistoricalCalendarSource } from "../../packages/market-core/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const CANON = "v1|NSE|EQ|EQ|CODE:SBIN";
const FROM = Date.parse("2025-12-31T18:30:00Z"); // IST 2026-01-01 00:00 — canonical daily start
const TO = Date.parse("2026-01-31T00:00:00Z");

function harness(options: { calendar?: HistoricalCalendarSource } = {}) {
  resetConfigCache();
  const dir = mkdtempSync(join(tmpdir(), "mh-hist-routes-"));
  const dbPath = join(dir, "test.sqlite");
  const config = loadConfig({ env: { MARKETHUB_ENV: "test", MARKETHUB_DB_PATH: dbPath, MARKETHUB_PORT: "3999" } });
  const db = openDatabase({ dbPath });
  runMigrations(db.db, { migrationsFolder: defaultMigrationsFolder, sqlite: db.sqlite });
  const localEnv = { requestIP: () => ({ address: "127.0.0.1" }) };
  const remoteEnv = { requestIP: () => ({ address: "8.8.8.8" }) };
  const candles = new CandleRepository(db.db, db.sqlite);
  const snapshots = new SnapshotRepository(db.db, db.sqlite);
  const settings = new AppSettings(db.db);
  // One service instance shared by the REST routes and the MCP adapter, exactly
  // as the application composition shares it, so parity tests compare the same source.
  const historicalService = new HistoricalCandleService({
    candles, settings, providers: [],
    ...(options.calendar ? { calendar: options.calendar } : {})
  });
  const app = createApp({ config, db, logger: createLogger("error"), startedAt: Date.now(), historicalService });
  const cleanup = () => { closeDatabaseHandle(db); removeTempDir(dir); };
  return { app, localEnv, remoteEnv, db, candles, snapshots, settings, historicalService, cleanup };
}

type Harness = ReturnType<typeof harness>;

function writeRawRetention(h: Harness, value: string): void {
  const now = new Date();
  h.db.db.insert(appMeta).values({ key: RETENTION_SETTINGS_KEY, value, updatedAt: now })
    .onConflictDoUpdate({ target: appMeta.key, set: { value, updatedAt: now } })
    .run();
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.parse("2026-06-01T00:00:00Z");

function fakeRepositories() {
  const calls: string[] = [];
  const candles = {
    cleanupCandles(cutoffMs: number) { calls.push(`candles:${cutoffMs}`); return 1; }
  } as unknown as CandleRepository;
  const snapshots = {
    cleanupSnapshots(cutoffMs: number) { calls.push(`snapshots:${cutoffMs}`); return 2; }
  } as unknown as SnapshotRepository;
  const activities = {
    cleanupActivities(cutoffMs: number) { calls.push(`activities:${cutoffMs}`); return 3; }
  } as unknown as McpActivityRepository;
  return { candles, snapshots, activities, calls };
}

function seedCandle(tsMs: number): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1D", tsMs, open: 10, high: 12, low: 9, close: 11,
    volume: 100, oi: null, provider: "UPSTOX",
    provenance: { source: "provider-rest", provider: "UPSTOX", receivedAt: "2026-01-01T00:00:00.000Z" },
    receivedAtMs: tsMs
  };
}

function syncConfig(): HistoricalSyncConfig {
  return {
    id: "sync-1", canonicalId: CANON, interval: "1D", enabled: true,
    dateRangeJson: null, scheduleJson: null, providerPolicyJson: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function captureConfig(): OptionChainCaptureConfig {
  return {
    id: "cap-1", underlyingCanonicalId: CANON, expiryDate: "2026-01-29", strikeRangeJson: null,
    captureEnabled: true, captureMode: "MANUAL", scheduleJson: null, streamingEnabled: false,
    provider: "FYERS", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function snapshot(): OptionChainSnapshot {
  return {
    id: "snap-1", configId: "cap-1", capturedAt: "2026-01-01T00:00:00.000Z", provider: "FYERS",
    envelope: {
      underlyingCanonicalId: CANON, expiryDate: "2026-01-29", capturedAt: "2026-01-01T00:00:00.000Z",
      observationTimestamp: null, underlyingLtp: 25000,
      strikes: [{ strike: 25000, optionType: "CE", ltp: 100, greeks: { delta: 0.5, gamma: null } }],
      providerExtensions: {}
    },
    provenance: { source: "provider-feed", provider: "FYERS", receivedAt: "2026-01-01T00:00:00.000Z" }
  };
}

async function json(res: Response): Promise<any> {
  return res.json();
}

describe("M5 historical/snapshot API routes", () => {
  test("cached candles and coverage are read from stored data", async () => {
    const h = harness();
    try {
      h.candles.upsertCandles([seedCandle(Date.parse("2026-01-05T00:00:00Z"))]);
      const candlesRes = await h.app.request(
        `/api/historical/candles?canonicalId=${encodeURIComponent(CANON)}&interval=1D&from=${FROM}&to=${TO}`, {}, h.localEnv
      );
      expect(candlesRes.status).toBe(200);
      expect((await json(candlesRes)).candles.length).toBe(1);

      const coverageRes = await h.app.request(
        `/api/historical/coverage?canonicalId=${encodeURIComponent(CANON)}&interval=1D&from=${FROM}&to=${TO}`, {}, h.localEnv
      );
      expect(coverageRes.status).toBe(200);
      const coverage = await json(coverageRes);
      expect(coverage.confirmed).toBe(false);
      expect(coverage.gaps.every((g: any) => g.confirmed === false)).toBe(true);
    } finally { h.cleanup(); }
  });

  test("P2 derived, preview and gap-fill surfaces", async () => {
    const h = harness();
    try {
      const day = Date.parse("2026-01-05T09:15:00+05:30");
      // Legacy stored 5m row that canonical derived reads must never serve.
      h.candles.upsertCandles([{
        ...seedCandle(day), interval: "5m", open: 998, high: 1000, low: 997, close: 999
      }]);
      for (let i = 0; i < 5; i++) {
        h.candles.upsertCandles([{
          ...seedCandle(day + i * 60_000), interval: "1m",
          open: 100, high: 101 + i, low: 99, close: 100 + i
        }]);
      }
      const range = `canonicalId=${encodeURIComponent(CANON)}&interval=5m&from=${day}&to=${day + 4 * 60_000}`;
      const candles = await json(await h.app.request(`/api/historical/candles?${range}`, {}, h.localEnv));
      expect(candles.candles.length).toBe(1);
      expect(candles.candles[0].close).toBe(104);
      expect(candles.candles.some((c: any) => c.close === 999)).toBe(false);

      const derived = await json(await h.app.request(`/api/historical/derived?${range}`, {}, h.localEnv));
      expect(derived.targetInterval).toBe("5m");
      expect(derived.sourceInterval).toBe("1m");
      expect(derived.candles.length).toBe(1);

      const preview = await json(await h.app.request(
        `/api/historical/preview?canonicalId=${encodeURIComponent(CANON)}&interval=1m`, {}, h.localEnv
      ));
      expect(preview.candle).toBeNull(); // no live observation in this composition
      expect(typeof preview.reason).toBe("string");

      const remote = await h.app.request("/api/historical/gap-fill", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ canonicalId: CANON, interval: "1m", fromMs: day, toMs: day + 60_000 })
      }, h.remoteEnv);
      expect(remote.status).toBe(403);

      const local = await json(await h.app.request("/api/historical/gap-fill", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ canonicalId: CANON, interval: "1m", fromMs: day, toMs: day + 60_000 })
      }, h.localEnv));
      // No session calendar in this composition: fail closed, fetch nothing.
      expect(local.status).toBe("UNAVAILABLE");
      expect(local.reason).toContain("calendar unavailable");
    } finally { h.cleanup(); }
  });

  test("coverage reports authoritative unavailable periods alongside gaps", async () => {
    const h = harness();
    try {
      h.candles.addRangeNote({
        canonicalId: CANON, interval: "1D", provider: "FYERS",
        rangeStartMs: Date.parse("2026-01-10T00:00:00Z"), kind: "UNAVAILABLE",
        rangeEndMs: Date.parse("2026-01-12T00:00:00Z"), reasonCode: "NO_DATA",
        reasonJson: "{}", requestedAtMs: 1, updatedAtMs: 1
      });
      const res = await h.app.request(
        `/api/historical/coverage?canonicalId=${encodeURIComponent(CANON)}&interval=1D&from=${FROM}&to=${TO}`, {}, h.localEnv
      );
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.unavailableNotes.length).toBe(1);
      expect(body.unavailableNotes[0].reasonCode).toBe("NO_DATA");
      expect(body.unavailableNotes[0].provider).toBe("FYERS");
    } finally { h.cleanup(); }
  });

  test("MCP coverage exposes the same payload fields as the REST coverage route", async () => {
    // Weekday sessions are OPEN so the request produces a calendar-backed report.
    const calendar: HistoricalCalendarSource = {
      getSession: ({ sessionDate }) => {
        const weekday = new Date(`${sessionDate}T00:00:00Z`).getUTCDay();
        return weekday === 0 || weekday === 6
          ? { state: "CLOSED", windows: [] }
          : { state: "OPEN", windows: [{ openMinutes: 9 * 60 + 15, endMinutes: 15 * 60 + 30 }] };
      }
    };
    const h = harness({ calendar });
    try {
      const request = { canonicalId: CANON, interval: "1D" as const, fromMs: FROM, toMs: TO };
      const rest = await json(await h.app.request(
        `/api/historical/coverage?canonicalId=${encodeURIComponent(CANON)}&interval=1D&from=${FROM}&to=${TO}`, {}, h.localEnv
      ));
      const mcpServices = createHttpMcpServices(
        { version: "0.1.0" } as never, {} as never, {} as never, {} as never, {} as never, {} as never,
        h.historicalService, {} as never, {} as never
      );
      const mcp = await mcpServices.getCoverage(request);
      expect(mcp.ok).toBe(true);
      if (!mcp.ok) return;

      // The MCP result carries the same bounded metadata as REST, not a parallel interpretation.
      expect(Object.keys(mcp.value).sort()).toEqual(["coverage", "gaps", "unavailableNotes"]);
      expect(mcp.value.gaps).toEqual(rest.gaps);
      expect(mcp.value.unavailableNotes).toEqual(rest.unavailableNotes);
      expect(rest.coverage).not.toBeNull();
      expect(mcp.value.coverage).toEqual(rest.coverage);
    } finally { h.cleanup(); }
  });

  test("invalid range returns 400", async () => {
    const h = harness();
    try {
      const res = await h.app.request("/api/historical/candles?canonicalId=x", {}, h.localEnv);
      expect(res.status).toBe(400);
    } finally { h.cleanup(); }
  });

  test("sync config CRUD is local-owner only", async () => {
    const h = harness();
    try {
      const remote = await h.app.request("/api/historical/sync-configs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(syncConfig())
      }, h.remoteEnv);
      expect(remote.status).toBe(403);

      const created = await h.app.request("/api/historical/sync-configs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(syncConfig())
      }, h.localEnv);
      expect(created.status).toBe(200);
      expect((await json(created)).config.id).toBe("sync-1");

      const listed = await json(await h.app.request("/api/historical/sync-configs", {}, h.localEnv));
      expect(listed.configs.length).toBe(1);

      const deleted = await h.app.request("/api/historical/sync-configs/sync-1", { method: "DELETE" }, h.localEnv);
      expect(deleted.status).toBe(200);
      expect((await json(await h.app.request("/api/historical/sync-configs", {}, h.localEnv))).configs.length).toBe(0);
    } finally { h.cleanup(); }
  });

  test("saving a second config for the same instrument/interval merges instead of 500", async () => {
    const h = harness();
    try {
      const first = await h.app.request("/api/historical/sync-configs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(syncConfig())
      }, h.localEnv);
      expect(first.status).toBe(200);

      const duplicate = { ...syncConfig(), id: "sync-2", enabled: false };
      const second = await h.app.request("/api/historical/sync-configs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(duplicate)
      }, h.localEnv);
      expect(second.status).toBe(200);
      const body = await json(second);
      expect(body.config.id).toBe("sync-1"); // existing identity preserved
      expect(body.config.enabled).toBe(false); // values merged
      expect((await json(await h.app.request("/api/historical/sync-configs", {}, h.localEnv))).configs.length).toBe(1);
    } finally { h.cleanup(); }
  });

  test("retention is validated and local-owner only; cleanup fails closed", async () => {
    const h = harness();
    try {
      const remote = await h.app.request("/api/retention", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: 1, classes: { CANDLE: { maxAgeDays: 30 } } })
      }, h.remoteEnv);
      expect(remote.status).toBe(403);

      const invalid = await h.app.request("/api/retention", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: 99 })
      }, h.localEnv);
      expect(invalid.status).toBe(400);

      const before = await json(await h.app.request("/api/retention", {}, h.localEnv));
      expect(before.valid).toBe(false);

      h.candles.upsertCandles([seedCandle(Date.parse("2026-01-05T00:00:00Z"))]);
      const blocked = await json(await h.app.request("/api/retention/cleanup", { method: "POST" }, h.localEnv));
      expect(blocked.ran).toBe(false);
      expect(blocked.candlesDeleted).toBe(0);
      expect(h.candles.getCandles(CANON, "1D", 0, 9999999999999).length).toBe(1); // nothing deleted

      const saved = await h.app.request("/api/retention", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: 1, classes: { CANDLE: { maxAgeDays: 30 } } })
      }, h.localEnv);
      expect(saved.status).toBe(200);
      const after = await json(await h.app.request("/api/retention", {}, h.localEnv));
      expect(after.valid).toBe(true);
      expect(after.settings.classes.CANDLE.maxAgeDays).toBe(30);
    } finally { h.cleanup(); }
  });

  test("GET /api/snapshots/configs is not shadowed by the :id route", async () => {
    const h = harness();
    try {
      await h.app.request("/api/snapshots/configs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(captureConfig())
      }, h.localEnv);
      const res = await h.app.request("/api/snapshots/configs", {}, h.localEnv);
      expect(res.status).toBe(200);
      expect((await json(res)).configs.length).toBe(1);
    } finally { h.cleanup(); }
  });

  test("capture config CRUD is local-owner only; snapshots survive config deletion", async () => {
    const h = harness();
    try {
      const remote = await h.app.request("/api/snapshots/configs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(captureConfig())
      }, h.remoteEnv);
      expect(remote.status).toBe(403);

      const created = await h.app.request("/api/snapshots/configs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(captureConfig())
      }, h.localEnv);
      expect(created.status).toBe(200);

      h.snapshots.putSnapshot(snapshot());
      const listed = await json(await h.app.request("/api/snapshots", {}, h.localEnv));
      expect(listed.snapshots.length).toBe(1);
      expect(listed.snapshots[0].envelope.observationTimestamp).toBeNull();
      expect(listed.snapshots[0].envelope.strikes[0].greeks.gamma).toBeNull();

      await h.app.request("/api/snapshots/configs/cap-1", { method: "DELETE" }, h.localEnv);
      const after = await json(await h.app.request("/api/snapshots", {}, h.localEnv));
      expect(after.snapshots.length).toBe(1);
      expect(after.snapshots[0].configId).toBeNull();
    } finally { h.cleanup(); }
  });

  test("manual capture rejects an invalid provider enum with 400", async () => {
    const h = harness();
    try {
      const res = await h.app.request("/api/snapshots/capture", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ underlyingCanonicalId: CANON, expiryDate: "2026-01-29", provider: "NOPE" })
      }, h.localEnv);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("invalid_request");
    } finally { h.cleanup(); }
  });

  test("manual capture with no wired provider reports unavailable, never fabricates", async () => {
    const h = harness();
    try {
      const res = await h.app.request("/api/snapshots/capture", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ underlyingCanonicalId: CANON, expiryDate: "2026-01-29" })
      }, h.localEnv);
      expect(res.status).toBe(422);
      expect((await json(res)).error).toBe("capture_unavailable");
      expect((await json(await h.app.request("/api/snapshots", {}, h.localEnv))).snapshots.length).toBe(0);
    } finally { h.cleanup(); }
  });

  test("on-demand fetch with no wired provider returns no candles", async () => {
    const h = harness();
    try {
      const res = await h.app.request("/api/historical/fetch", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ canonicalId: CANON, interval: "1D", fromMs: FROM, toMs: TO })
      }, h.localEnv);
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.candles.length).toBe(0);
      expect(body.providersTried.length).toBe(0);
    } finally { h.cleanup(); }
  });

  test("on-demand fetch resolves canonical ID through catalog and calls provider with native identifier", async () => {
    resetConfigCache();
    const dir = mkdtempSync(join(tmpdir(), "mh-hist-routes-catalog-"));
    const dbPath = join(dir, "test.sqlite");
    const config = loadConfig({ env: { MARKETHUB_ENV: "test", MARKETHUB_DB_PATH: dbPath, MARKETHUB_PORT: "3998" } });
    const db = openDatabase({ dbPath });
    runMigrations(db.db, { migrationsFolder: defaultMigrationsFolder, sqlite: db.sqlite });
    const calls: any[] = [];
    const provider = {
      id: "UPSTOX" as const,
      fetchCandles: async (req: any) => {
        calls.push(req);
        return {
          candles: [{
            canonicalId: req.canonicalId, interval: req.interval, tsMs: FROM, open: 1, high: 2, low: 0.5, close: 1.5,
            volume: 10, oi: null, provider: "UPSTOX",
            provenance: { source: "provider-rest", provider: "UPSTOX", receivedAt: "2026-01-01T00:00:00.000Z" },
            receivedAtMs: FROM
          }]
        };
      }
    };
    const catalogRepo = {
      listMappingsByCanonicalId: async (canonicalId: string) => canonicalId === CANON
        ? [{ provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: "NSE_EQ|INE002A01018", status: "ACTIVE" }]
        : []
    } as any;
    const app = createApp({
      config, db, logger: createLogger("error"), startedAt: Date.now(),
      historicalProviders: [provider as any],
      catalogRepo
    });
    const localEnv = { requestIP: () => ({ address: "127.0.0.1" }) };
    try {
      const res = await app.request("/api/historical/fetch", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ canonicalId: CANON, interval: "1D", fromMs: FROM, toMs: TO })
      }, localEnv);
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(calls).toHaveLength(1);
      expect(calls[0].nativeIdentifier).toBe("NSE_EQ|INE002A01018");
      expect(calls[0].canonicalId).toBe(CANON);
      expect(body.providersTried).toEqual(["UPSTOX"]);
      expect(body.candles).toHaveLength(1);
    } finally {
      closeDatabaseHandle(db);
      removeTempDir(dir);
    }
  });
});

describe("WP6A — shared retention contracts and persistence", () => {
  const allClasses = {
    version: 1,
    classes: { CANDLE: { maxAgeDays: 30 }, SNAPSHOT: { maxAgeDays: 7 }, ACTIVITY: { maxAgeDays: 9 } }
  };

  test("retentionSettingsViewSchema parses a valid all-classes view", () => {
    const parsed = retentionSettingsViewSchema.safeParse({ settings: allClasses, valid: true, error: null });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.valid).toBe(true);
      expect(parsed.data.settings?.classes.ACTIVITY?.maxAgeDays).toBe(9);
    }
  });

  test("retentionSettingsViewSchema treats valid empty settings as valid", () => {
    const parsed = retentionSettingsViewSchema.safeParse({ settings: { version: 1, classes: {} }, valid: true, error: null });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.settings?.classes).toEqual({});
  });

  test("retentionSettingsViewSchema parses an invalid view with a non-empty error", () => {
    const parsed = retentionSettingsViewSchema.safeParse({ settings: null, valid: false, error: "retention settings not configured" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.error).toBe("retention settings not configured");
  });

  test("retentionSettingsViewSchema rejects invalid branches and combinations", () => {
    expect(retentionSettingsViewSchema.safeParse({ settings: null, valid: false, error: "" }).success).toBe(false);
    expect(retentionSettingsViewSchema.safeParse({ settings: allClasses, valid: true, error: "oops" }).success).toBe(false);
    expect(retentionSettingsViewSchema.safeParse({ settings: null, valid: true, error: null }).success).toBe(false);
    expect(retentionSettingsViewSchema.safeParse({ settings: allClasses, valid: false, error: "bad" }).success).toBe(false);
    expect(retentionSettingsViewSchema.safeParse({ settings: null, valid: false, error: null }).success).toBe(false);
    expect(retentionSettingsViewSchema.safeParse({ valid: true, error: null }).success).toBe(false);
  });

  test("retentionCleanupResultSchema requires all fields and validates every count", () => {
    const ok = { ran: true, reason: null, candlesDeleted: 1, snapshotsDeleted: 2, activitiesDeleted: 3 };
    expect(retentionCleanupResultSchema.safeParse(ok).success).toBe(true);
    expect(retentionCleanupResultSchema.safeParse({ ...ok, candlesDeleted: undefined }).success).toBe(false);
    expect(retentionCleanupResultSchema.safeParse({ ...ok, candlesDeleted: 1.5 }).success).toBe(false);
    expect(retentionCleanupResultSchema.safeParse({ ...ok, candlesDeleted: -1 }).success).toBe(false);
    expect(retentionCleanupResultSchema.safeParse({ ...ok, candlesDeleted: "1" }).success).toBe(false);
    expect(retentionCleanupResultSchema.safeParse({ ...ok, reason: 5 }).success).toBe(false);
    expect(retentionCleanupResultSchema.safeParse({ ...ok, ran: "true" }).success).toBe(false);
    expect(retentionCleanupResultSchema.safeParse({ ran: false, reason: "invalid", candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 0 }).success).toBe(true);
  });

  test("AppSettings.getRetention distinguishes missing, malformed, invalid, valid-empty and valid-configured", () => {
    const h = harness();
    try {
      expect(h.settings.getRetention()).toEqual({ settings: null, valid: false, error: "retention settings not configured" });

      writeRawRetention(h, "{not json");
      expect(h.settings.getRetention()).toEqual({ settings: null, valid: false, error: "retention settings malformed" });

      writeRawRetention(h, JSON.stringify({ version: 99 }));
      expect(h.settings.getRetention()).toEqual({ settings: null, valid: false, error: "retention settings invalid" });

      h.settings.setRetention({ version: 1, classes: {} });
      expect(h.settings.getRetention()).toEqual({ settings: { version: 1, classes: {} }, valid: true, error: null });

      h.settings.setRetention({ version: 1, classes: { CANDLE: { maxAgeDays: 30 } } });
      const configured = h.settings.getRetention();
      expect(configured.valid).toBe(true);
      expect(configured.settings?.classes.CANDLE?.maxAgeDays).toBe(30);
      expect(configured.error).toBeNull();
    } finally { h.cleanup(); }
  });
});

describe("WP6A — retention cleanup behavior", () => {
  test("missing settings fail closed without calling any repository", () => {
    const h = harness();
    try {
      const repos = fakeRepositories();
      const result = applyRetentionCleanup(h.settings, repos.candles, repos.snapshots, repos.activities, () => FIXED_NOW);
      expect(result).toEqual({ ran: false, reason: "retention settings not configured", candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 0 });
      expect(repos.calls).toEqual([]);
    } finally { h.cleanup(); }
  });

  test("malformed and schema-invalid persisted settings fail closed", () => {
    for (const raw of ["{not json", JSON.stringify({ version: 99 })]) {
      const h = harness();
      try {
        writeRawRetention(h, raw);
        const repos = fakeRepositories();
        const result = applyRetentionCleanup(h.settings, repos.candles, repos.snapshots, repos.activities, () => FIXED_NOW);
        expect(result.ran).toBe(false);
        expect(result.candlesDeleted).toBe(0);
        expect(result.snapshotsDeleted).toBe(0);
        expect(result.activitiesDeleted).toBe(0);
        expect(repos.calls).toEqual([]);
      } finally { h.cleanup(); }
    }
  });

  test("valid empty settings run with zero deletes and no repository calls", () => {
    const h = harness();
    try {
      h.settings.setRetention({ version: 1, classes: {} });
      const repos = fakeRepositories();
      const result = applyRetentionCleanup(h.settings, repos.candles, repos.snapshots, repos.activities, () => FIXED_NOW);
      expect(result).toEqual({ ran: true, reason: null, candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 0 });
      expect(repos.calls).toEqual([]);
    } finally { h.cleanup(); }
  });

  test("each configured class is cleaned independently", () => {
    const cases: Array<{
      settings: RetentionSettings;
      expectedCall: string;
      expected: { candlesDeleted: number; snapshotsDeleted: number; activitiesDeleted: number };
    }> = [
      {
        settings: { version: 1, classes: { CANDLE: { maxAgeDays: 30 } } },
        expectedCall: `candles:${FIXED_NOW - 30 * DAY_MS}`,
        expected: { candlesDeleted: 1, snapshotsDeleted: 0, activitiesDeleted: 0 }
      },
      {
        settings: { version: 1, classes: { SNAPSHOT: { maxAgeDays: 7 } } },
        expectedCall: `snapshots:${FIXED_NOW - 7 * DAY_MS}`,
        expected: { candlesDeleted: 0, snapshotsDeleted: 2, activitiesDeleted: 0 }
      },
      {
        settings: { version: 1, classes: { ACTIVITY: { maxAgeDays: 9 } } },
        expectedCall: `activities:${FIXED_NOW - 9 * DAY_MS}`,
        expected: { candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 3 }
      }
    ];
    for (const c of cases) {
      const h = harness();
      try {
        h.settings.setRetention(c.settings);
        const repos = fakeRepositories();
        const result = applyRetentionCleanup(h.settings, repos.candles, repos.snapshots, repos.activities, () => FIXED_NOW);
        expect(result.ran).toBe(true);
        expect(result.candlesDeleted).toBe(c.expected.candlesDeleted);
        expect(result.snapshotsDeleted).toBe(c.expected.snapshotsDeleted);
        expect(result.activitiesDeleted).toBe(c.expected.activitiesDeleted);
        expect(repos.calls).toEqual([c.expectedCall]);
      } finally { h.cleanup(); }
    }
  });

  test("mixed configuration applies each class independently", () => {
    const h = harness();
    try {
      h.settings.setRetention({
        version: 1,
        classes: { CANDLE: { maxAgeDays: 30 }, SNAPSHOT: { maxAgeDays: 7 }, ACTIVITY: { maxAgeDays: 9 } }
      });
      const repos = fakeRepositories();
      const result = applyRetentionCleanup(h.settings, repos.candles, repos.snapshots, repos.activities, () => FIXED_NOW);
      expect(result).toEqual({ ran: true, reason: null, candlesDeleted: 1, snapshotsDeleted: 2, activitiesDeleted: 3 });
      expect(repos.calls).toEqual([
        `candles:${FIXED_NOW - 30 * DAY_MS}`,
        `snapshots:${FIXED_NOW - 7 * DAY_MS}`,
        `activities:${FIXED_NOW - 9 * DAY_MS}`
      ]);
    } finally { h.cleanup(); }
  });

  test("an omitted class does not trigger cleanup for that class", () => {
    const h = harness();
    try {
      h.settings.setRetention({ version: 1, classes: { CANDLE: { maxAgeDays: 30 }, ACTIVITY: { maxAgeDays: 9 } } });
      const repos = fakeRepositories();
      const result = applyRetentionCleanup(h.settings, repos.candles, repos.snapshots, repos.activities, () => FIXED_NOW);
      expect(result.snapshotsDeleted).toBe(0);
      expect(repos.calls).toEqual([
        `candles:${FIXED_NOW - 30 * DAY_MS}`,
        `activities:${FIXED_NOW - 9 * DAY_MS}`
      ]);
    } finally { h.cleanup(); }
  });

  test("ACTIVITY limit with no activity repository deletes nothing for that class", () => {
    const h = harness();
    try {
      h.settings.setRetention({ version: 1, classes: { ACTIVITY: { maxAgeDays: 9 } } });
      const repos = fakeRepositories();
      const result = applyRetentionCleanup(h.settings, repos.candles, repos.snapshots, undefined, () => FIXED_NOW);
      expect(result).toEqual({ ran: true, reason: null, candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 0 });
      expect(repos.calls).toEqual([]);
    } finally { h.cleanup(); }
  });

  test("remote cleanup is rejected (local-owner only)", async () => {
    const h = harness();
    try {
      const res = await h.app.request("/api/retention/cleanup", { method: "POST" }, h.remoteEnv);
      expect(res.status).toBe(403);
      expect((await json(res)).error).toBe("forbidden");
    } finally { h.cleanup(); }
  });

  test("API retention and cleanup responses parse with the shared schemas", async () => {
    const h = harness();
    try {
      const before = await json(await h.app.request("/api/retention", {}, h.localEnv));
      expect(retentionSettingsViewSchema.safeParse(before).success).toBe(true);
      expect(before.valid).toBe(false);

      const saved = await json(await h.app.request("/api/retention", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: 1, classes: {} })
      }, h.localEnv));
      expect(retentionSettingsViewSchema.safeParse(saved).success).toBe(true);
      expect(saved.valid).toBe(true);
      expect(saved.settings.classes).toEqual({});

      const cleanup = await json(await h.app.request("/api/retention/cleanup", { method: "POST" }, h.localEnv));
      expect(retentionCleanupResultSchema.safeParse(cleanup).success).toBe(true);
      expect(cleanup).toEqual({ ran: true, reason: null, candlesDeleted: 0, snapshotsDeleted: 0, activitiesDeleted: 0 });
    } finally { h.cleanup(); }
  });
});

describe("Phase 3 backfill job routes", () => {
  function makeApp(marketCalendar?: import("../../packages/market-core/src/index").MarketSessionCalendar) {
    const dir = mkdtempSync(join(tmpdir(), "mh-backfill-routes-"));
    const db = openDatabase({ dbPath: join(dir, "jobs.sqlite"), migrate: true });
    resetConfigCache();
    const config = loadConfig({ env: { MARKETHUB_ENV: "test", MARKETHUB_DB_PATH: db.path } });
    const catalogRepo = {
      listMappingsByCanonicalId: async (canonicalId: string) => canonicalId === CANON
        ? [{ provider: "UPSTOX", canonicalId: CANON, nativeIdentifier: "NSE_EQ|INE002A01018", status: "ACTIVE" }]
        : []
    } as any;
    const app = createApp({
      config, db, logger: createLogger("error"), startedAt: Date.now(), catalogRepo,
      ...(marketCalendar ? { marketCalendar } : {})
    });
    return { app, db, dir };
  }
  const localEnv = { requestIP: () => ({ address: "127.0.0.1" }) };
  const remoteEnv = { requestIP: () => ({ address: "10.0.0.9" }) };
  const jsonPost = (app: ReturnType<typeof createApp>, path: string, body: unknown, env = localEnv) => app.request(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  }, env);
  const range = {
    canonicalId: CANON, interval: "5m",
    fromMs: Date.parse("2026-10-01T00:00:00Z"), toMs: Date.parse("2026-12-01T00:00:00Z")
  };

  test("backfill preview estimates chunks and eligible providers without creating a job", async () => {
    const h = makeApp();
    try {
      const res = await jsonPost(h.app, "/api/historical/jobs/backfill/preview", range);
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.ok).toBe(true);
      expect(body.providers).toEqual(["UPSTOX"]);
      expect(body.chunkCount).toBeGreaterThan(1);
      const jobs = await json(await h.app.request("/api/historical/jobs", {}, localEnv));
      expect(jobs.jobs).toEqual([]); // preview creates nothing
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("start enqueues a BACKFILL job that can be read, cancelled and not resumed", async () => {
    const h = makeApp();
    try {
      const res = await jsonPost(h.app, "/api/historical/jobs/backfill", range);
      expect(res.status).toBe(202);
      const { job } = await json(res);
      expect(job.kind).toBe("BACKFILL");
      expect(job.status).toBe("QUEUED");
      expect(job.requestedFromMs).toBe(range.fromMs);
      const read = await json(await h.app.request(`/api/historical/jobs/${job.runId}`, {}, localEnv));
      expect(read.job.runId).toBe(job.runId);
      const status = await json(await h.app.request("/api/historical/scheduler", {}, localEnv));
      expect(status.jobsByStatus).toEqual({ QUEUED: 1 }); // real grouping
      const cancel = await json(await jsonPost(h.app, `/api/historical/jobs/${job.runId}/cancel`, {}));
      expect(cancel.ok).toBe(true);
      expect(cancel.job.status).toBe("CANCELLED");
      const resumeRes = await jsonPost(h.app, `/api/historical/jobs/${job.runId}/resume`, {});
      expect(resumeRes.status).toBe(404); // terminal
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("start refuses with 409 when no provider can serve the instrument", async () => {
    const h = makeApp();
    try {
      const res = await jsonPost(h.app, "/api/historical/jobs/backfill", { ...range, canonicalId: "v1|NSE|EQ|EQ|CODE:NOPE" });
      expect(res.status).toBe(409);
      const body = await json(res);
      expect(body.ok).toBe(false);
      expect(body.reason).toBe("NO_ELIGIBLE_PROVIDER");
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("backfill start is local-owner only", async () => {
    const h = makeApp();
    try {
      const res = await jsonPost(h.app, "/api/historical/jobs/backfill", range, remoteEnv);
      expect(res.status).toBe(403);
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("scheduler status is readable and the enable switch is local-owner only", async () => {
    const h = makeApp();
    try {
      const initial = await json(await h.app.request("/api/historical/scheduler", {}, localEnv));
      expect(initial.enabled).toBe(false); // OFF by default
      const enable = (env = localEnv) => h.app.request("/api/historical/scheduler", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true })
      }, env);
      const remote = await enable(remoteEnv);
      expect(remote.status).toBe(403);
      expect((await json(await enable())).enabled).toBe(true);
      const after = await json(await h.app.request("/api/historical/scheduler", {}, localEnv));
      expect(after.enabled).toBe(true);
      expect(after.sessionSchedulerEnabled).toBe(false); // P1 cutover OFF by default
      expect(after.routing).toEqual({ mode: "AUTO", provider: null });
      expect(after.jobsByStatus).toEqual({});
      expect(after.stateValid).toBe(true);
      expect(after.backfillCap.remainingByProvider.FYERS).toBe(100);

      // Strict schema: extra fields and non-boolean values are rejected.
      for (const body of [{ enabled: true, extra: 1 }, { enabled: "yes" }]) {
        const res = await h.app.request("/api/historical/scheduler", {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
        }, localEnv);
        expect(res.status).toBe(400);
      }

      // Corrupt gate state is surfaced, then recoverable through the reset route -
      // and ONLY the corrupt provider is reset (valid counters are untouched).
      const today = istDateString(Date.now());
      const validUpstox = JSON.stringify({ version: 1, day: { istDate: today, requests: 3, backfillAttempts: 7 }, buckets: {} });
      h.db.sqlite.query("INSERT INTO app_meta(key, value, updated_at) VALUES ('historical_scheduler_state.FYERS', '{not-json', 1) ON CONFLICT(key) DO UPDATE SET value = '{not-json'").run();
      h.db.sqlite.query("INSERT INTO app_meta(key, value, updated_at) VALUES ('historical_scheduler_state.UPSTOX', ?, 1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(validUpstox);
      expect((await json(await h.app.request("/api/historical/scheduler", {}, localEnv))).stateValid).toBe(false);
      const reset = await json(await h.app.request("/api/historical/scheduler/reset-budget", { method: "POST" }, localEnv));
      expect(reset.providers).toEqual(["FYERS"]); // only the corrupt provider
      const upstoxMeta = h.db.sqlite.query("SELECT value FROM app_meta WHERE key='historical_scheduler_state.UPSTOX'").get() as { value: string };
      expect(upstoxMeta.value).toBe(validUpstox); // a valid provider's counters survive
      const recovered = await json(await h.app.request("/api/historical/scheduler", {}, localEnv));
      expect(recovered.stateValid).toBe(true);
      expect(recovered.backfillCap.remainingByProvider.FYERS).toBe(100);
      expect(recovered.backfillCap.remainingByProvider.UPSTOX).toBe(93); // 100 - 7
      // Nothing corrupt left: a second reset is refused.
      expect((await h.app.request("/api/historical/scheduler/reset-budget", { method: "POST" }, localEnv)).status).toBe(409);
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("session scheduler cannot be enabled before Phase 2 acceptance; disabling is allowed", async () => {
    const h = makeApp();
    try {
      const put = (body: unknown) => h.app.request("/api/historical/scheduler", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      }, localEnv);
      const refused = await put({ enabled: true, sessionSchedulerEnabled: true });
      expect(refused.status).toBe(409);
      expect((await json(refused)).message).toContain("Phase 2 acceptance");
      // Rejected atomically: neither the enqueue gate nor the session flag changed.
      const after = await json(await h.app.request("/api/historical/scheduler", {}, localEnv));
      expect(after.enabled).toBe(false);
      expect(after.sessionSchedulerEnabled).toBe(false);
      // Disabling (the default) is always allowed.
      expect((await put({ enabled: false, sessionSchedulerEnabled: false })).status).toBe(200);
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("routing mode round-trips through the strict contract and is local-owner only", async () => {
    const h = makeApp();
    try {
      expect(await json(await h.app.request("/api/historical/routing", {}, localEnv))).toEqual({ mode: "AUTO", provider: null });
      const put = (body: unknown, env = localEnv) => h.app.request("/api/historical/routing", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      }, env);
      expect((await put({ mode: "MANUAL", provider: null })).status).toBe(400); // MANUAL needs a provider
      expect((await put({ mode: "AUTO", provider: null, extra: 1 })).status).toBe(400);
      expect((await put({ mode: "AUTO", provider: null }, remoteEnv)).status).toBe(403);
      expect(await json(await put({ mode: "MANUAL", provider: "FYERS" }))).toEqual({ mode: "MANUAL", provider: "FYERS" });
      expect(await json(await h.app.request("/api/historical/routing", {}, localEnv))).toEqual({ mode: "MANUAL", provider: "FYERS" });
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("session calendar query and explicit refresh share the calendar service", async () => {
    const NOW = Date.parse("2026-01-05T09:00:00+05:30");
    const rows = new Map<string, import("../../packages/contracts/src/index").MarketSession>();
    const key = (e: string, s: string, d: string) => `${e}|${s}|${d}`;
    const calendar = new (await import("../../packages/market-core/src/index")).MarketSessionCalendar({
      sessions: {
        get: (e, s, d) => rows.get(key(e, s, d)) ?? null,
        upsert: (row) => { rows.set(key(row.exchange, row.segment, row.sessionDate), row); },
        listForDate: (d) => [...rows.values()].filter((r) => r.sessionDate === d)
      },
      provider: {
        id: "UPSTOX",
        fetchHolidays: async () => ({ status: "success", data: [] }),
        fetchTimings: async () => ({ status: "success", data: { start_time: "09:15:00", end_time: "15:30:00", status: "open" } }),
        fetchStatus: async () => ({ status: "success", data: { exchange: "NSE", status: "open" } })
      },
      now: () => NOW
    });
    const h = makeApp(calendar);
    try {
      expect((await h.app.request("/api/market/sessions?date=2026-01-05", {}, localEnv)).status).toBe(200);
      expect((await json(await h.app.request("/api/market/sessions?date=2026-01-05", {}, localEnv))).sessions).toEqual([]);
      const refresh = await json(await jsonPost(h.app, "/api/market/sessions/refresh", { date: "2026-01-05" }));
      expect(refresh.refreshed).toBe(true);
      expect(refresh.sessions).toHaveLength(4); // NSE/BSE x CASH/FO
      const listed = await json(await h.app.request("/api/market/sessions?date=2026-01-05", {}, localEnv));
      expect(listed.sessions).toHaveLength(4);
      expect(listed.sessions.every((s: { state: string }) => s.state === "OPEN")).toBe(true);
      expect((await h.app.request("/api/market/sessions/refresh", { method: "POST" }, remoteEnv)).status).toBe(403);
      expect((await h.app.request("/api/market/sessions?date=not-a-date", {}, localEnv)).status).toBe(400);
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });

  test("schedule editor validates {everyMinutes} and stores null as unscheduled", async () => {    const h = makeApp();
    try {
      const created = await jsonPost(h.app, "/api/historical/sync-configs", {
        id: "cfg-s", canonicalId: CANON, interval: "5m", enabled: true,
        dateRangeJson: null, scheduleJson: null, providerPolicyJson: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      });
      expect(created.status).toBe(200);
      const config = (await json(created)).config;
      const put = (scheduleJson: string | null) => h.app.request(`/api/historical/sync-configs/cfg-s`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...config, scheduleJson })
      }, localEnv);
      expect((await put('{"everyMinutes":15}')).status).toBe(200);
      const invalid = await put('{"everyMinutes":2}');
      expect(invalid.status).toBe(400);
      expect((await json(invalid)).message).toContain("everyMinutes");
      expect((await json(await put(null))).config.scheduleJson).toBeNull();
    } finally { closeDatabaseHandle(h.db); removeTempDir(h.dir); }
  });
});

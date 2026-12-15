import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, providerConfigFromAppConfig } from "../../packages/config/src/index";
import { openDatabase, SqliteCredentialStore, SqliteProviderAuthStateStore, SqliteProviderSettings } from "../../packages/database/src/index";
import { ProviderRegistry } from "../../packages/market-core/src/index";
import { FyersAdapter } from "../../packages/broker-fyers/src/index";
import { createApp } from "../../apps/api/src/app";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const dirs: string[] = [];
const handles: Array<{ close: () => void }> = [];

afterEach(() => {
  while (handles.length) { try { handles.pop()?.close(); } catch {} }
  while (dirs.length) { try { removeTempDir(dirs.pop()!); } catch {} }
});

/** Minimal HTTP setup with a capturing FYERS token-exchange fetch. */
function setup() {
  const now = new Date("2026-11-16T10:00:00.000Z");
  const dir = join(tmpdir(), `mh-fyers-cb-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  const dbPath = join(dir, "data", "markethub.sqlite");
  const handle = openDatabase({ dbPath, migrate: true });
  handles.push(handle);
  const credentials = new SqliteCredentialStore(handle);
  const settings = new SqliteProviderSettings(handle);
  const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => now.getTime());
  const config = loadConfig({ env: { MARKETHUB_DB_PATH: dbPath, MARKETHUB_PORT: "3001" } });
  const providerConfig = providerConfigFromAppConfig(config);
  const registry = new ProviderRegistry({ now: () => now });

  const exchanges: Array<Record<string, unknown>> = [];
  const fyers = new FyersAdapter({
    credentials, settings, authStates, config: providerConfig, now: () => now,
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (String(url).includes("validate-authcode")) {
        exchanges.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "f-token" }), { status: 200 });
      }
      return new Response(JSON.stringify({ s: "ok", code: 200, data: {} }), { status: 200 });
    }
  });
  registry.register(fyers);
  const app = createApp({
    config, db: handle, logger: { info() {}, warn() {}, error() {}, debug() {} } as any,
    startedAt: Date.now(), providerRegistry: registry, credentials, settings, providerConfig, fyers
  });
  const server = { requestIP: () => ({ address: "127.0.0.1" }) } as any;
  return { app, server, fyers, exchanges, settings };
}

async function startValidState(fyers: FyersAdapter): Promise<string> {
  await fyers.setConfig("APP-100", "http://127.0.0.1:3001/api/provider/fyers/callback");
  await fyers.setAppSecret("f-secret");
  const started = await fyers.startAuth();
  return started.state;
}

function callbackUrl(params: Record<string, string>): string {
  const q = new URLSearchParams(params).toString();
  return `http://127.0.0.1:3001/api/provider/fyers/callback?${q}`;
}

describe("FYERS callback route", () => {
  test("success uses auth_code, never the numeric code status", async () => {
    const { app, server, fyers, exchanges } = setup();
    const state = await startValidState(fyers);
    const res = await app.fetch(new Request(callbackUrl({
      s: "ok", code: "200", auth_code: "fake-auth-code", state
    })), server);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("fyers_auth=success");
    expect(exchanges.length).toBe(1);
    expect(exchanges[0]!.code).toBe("fake-auth-code");
    expect(exchanges[0]!.code).not.toBe("200");
    expect(fyers.getStatus().authState).toBe("AUTHENTICATED");
  });

  test("s=error does not trigger token exchange", async () => {
    const { app, server, fyers, exchanges } = setup();
    const state = await startValidState(fyers);
    const res = await app.fetch(new Request(callbackUrl({
      s: "error", code: "200", message: "user denied", state
    })), server);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("fyers_auth=failed");
    expect(exchanges.length).toBe(0);
    expect(fyers.getStatus().authState).toBe("ERROR");
  });

  test("missing s does not trigger token exchange", async () => {
    const { app, server, fyers, exchanges } = setup();
    const state = await startValidState(fyers);
    const res = await app.fetch(new Request(callbackUrl({
      code: "200", auth_code: "fake-auth-code", state
    })), server);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("fyers_auth=failed");
    expect(exchanges.length).toBe(0);
  });

  test("unknown s does not trigger token exchange", async () => {
    const { app, server, fyers, exchanges } = setup();
    const state = await startValidState(fyers);
    const res = await app.fetch(new Request(callbackUrl({
      s: "weird", code: "200", auth_code: "fake-auth-code", state
    })), server);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("fyers_auth=failed");
    expect(exchanges.length).toBe(0);
  });

  test("s=ok without auth_code does not trigger token exchange", async () => {
    const { app, server, fyers, exchanges } = setup();
    const state = await startValidState(fyers);
    const res = await app.fetch(new Request(callbackUrl({
      s: "ok", code: "200", state
    })), server);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("fyers_auth=failed");
    expect(exchanges.length).toBe(0);
  });

  test("credential reset cancels deferred login persistence only inside admitted write scope", () => {
    const source = readFileSync(new URL("../../apps/api/src/provider-routes.ts", import.meta.url), "utf8");
    const resetStart = source.indexOf("/api/credentials/reset");
    expect(resetStart).toBeGreaterThan(-1);
    const handler = source.slice(resetStart, source.indexOf("registerProviderRoutes", resetStart) === -1 ? undefined : source.indexOf("registerProviderRoutes", resetStart));
    const scopeAt = handler.indexOf("runInteractiveWrite");
    // R5: cancellation/cleanup runs via the registry seam inside the scope.
    const cancelAt = handler.indexOf("resetAllLocalState");
    const resetAt = handler.indexOf("credentials!.reset()");
    expect(scopeAt).toBeGreaterThan(-1);
    expect(cancelAt).toBeGreaterThan(scopeAt); // behind successful admission
    expect(resetAt).toBeGreaterThan(cancelAt); // cancel before delete
  });
});

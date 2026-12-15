import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, providerConfigFromAppConfig } from "../../packages/config/src/index";
import { openDatabase, SqliteCredentialStore, SqliteProviderAuthStateStore } from "../../packages/database/src/index";
import { ProviderRegistry } from "../../packages/market-core/src/index";
import { UpstoxAdapter } from "../../packages/broker-upstox/src/index";
import { FyersAdapter } from "../../packages/broker-fyers/src/index";
import { createApp } from "../../apps/api/src/app";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const dirs: string[] = [];
const handles: Array<{ close: () => void }> = [];

function setup() {
  const dir = join(tmpdir(), `mh-sec-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  const handle = openDatabase({ dbPath: join(dir, "data", "markethub.sqlite"), migrate: true });
  handles.push(handle);
  const credentials = new SqliteCredentialStore(handle);
  const authStates = new SqliteProviderAuthStateStore(handle);
  const config = loadConfig({ env: { MARKETHUB_DB_PATH: join(dir, "data", "markethub.sqlite") } });
  const providerConfig = providerConfigFromAppConfig(config);
  const registry = new ProviderRegistry();
  const upstox = new UpstoxAdapter({ credentials, authStates, config: providerConfig, fetchImpl: async () => new Response(JSON.stringify({ status: "success", data: { exchange: "NSE", status: "NORMAL_OPEN" } }), { status: 200 }) });
  const fyers = new FyersAdapter({ credentials, authStates, config: providerConfig, fetchImpl: async () => new Response(JSON.stringify({ status: "success", data: { exchange: "NSE", status: "NORMAL_OPEN" } }), { status: 200 }) });
  registry.register(upstox);
  registry.register(fyers);
  const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
  const app = createApp({ config, db: handle, logger, startedAt: Date.now(), providerRegistry: registry, credentials, providerConfig, upstox, fyers });
  return { app, credentials, upstox, config };
}

function request(app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}, ip = "127.0.0.1") {
  const server = { requestIP: () => ({ address: ip }) } as any;
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", "127.0.0.1:3001");
  return app.fetch(new Request(`http://127.0.0.1:3001${path}`, { ...init, headers }), server);
}

afterEach(() => {
  while (handles.length) { try { handles.pop()?.close(); } catch {} }
  while (dirs.length) { try { removeTempDir(dirs.pop()!); } catch {} }
});

describe("provider routes (R6: credential management is local-owner only)", () => {
  test("LAN peer cannot change credentials (403)", async () => {
    const { app } = setup();
    const res = await request(app, "/api/provider/upstox/token", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "x" })
    }, "192.168.1.25");
    expect(res.status).toBe(403);
  });

  test("loopback peer can change credentials", async () => {
    const { app } = setup();
    const res = await request(app, "/api/provider/upstox/token", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "local-token" })
    });
    expect(res.status).toBe(200);
  });

  test("IPv6 loopback accepted; LAN and spoofed forwarded headers rejected", async () => {
    const { app } = setup();
    expect((await request(app, "/api/provider/UPSTOX/validate", { method: "POST" }, "::1")).status).toBe(200);
    const lan = await request(app, "/api/provider/upstox/token", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "x" })
    }, "10.0.0.5");
    expect(lan.status).toBe(403);
    const spoofed = await request(app, "/api/provider/upstox/token", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "127.0.0.1" }, body: JSON.stringify({ token: "x" })
    }, "10.0.0.5");
    expect(spoofed.status).toBe(403); // forwarded headers never trusted
  });

  test("every credential-management route rejects non-loopback peers", async () => {
    const { app } = setup();
    const json = { "Content-Type": "application/json" };
    const cases: Array<[string, RequestInit]> = [
      ["/api/provider/upstox/token", { method: "POST", headers: json, body: JSON.stringify({ token: "x" }) }],
      ["/api/provider/fyers/config", { method: "POST", headers: json, body: JSON.stringify({ appId: "A", redirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback" }) }],
      ["/api/provider/fyers/app-secret", { method: "POST", headers: json, body: JSON.stringify({ appSecret: "s" }) }],
      ["/api/provider/fyers/auth/start", { method: "POST" }],
      ["/api/provider/fyers/callback?s=ok&auth_code=x&state=y", {}],
      ["/api/provider/UPSTOX/validate", { method: "POST" }],
      ["/api/provider/UPSTOX/remove", { method: "POST", headers: json, body: JSON.stringify({ confirm: true }) }],
      ["/api/credentials/reset", { method: "POST", headers: json, body: JSON.stringify({ confirm: true }) }]
    ];
    for (const [path, init] of cases) {
      const res = await request(app, path, init, "192.168.1.25");
      expect(res.status).toBe(403);
    }
  });

  test("read-only provider status is LAN accessible and contains no secrets", async () => {
    const { app, upstox } = setup();
    await upstox.setToken("super-secret-token");
    const res = await request(app, "/api/providers/status", {}, "192.168.1.25");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("super-secret-token");
    expect(text).not.toContain("app_secret");
  });

  test("R5: credential reset clears both providers' local auth state", async () => {
    const { app, credentials, upstox } = setup();
    await upstox.setToken("super-secret-token", "2027-06-01T00:00:00.000Z");
    expect(upstox.getStatus().authState).toBe("AUTHENTICATED");
    const res = await request(app, "/api/credentials/reset", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true })
    });
    expect(res.status).toBe(200);
    expect(await credentials.get("UPSTOX", "analytics_token")).toBeNull();
    expect(upstox.getStatus().authState).toBe("AUTH_REQUIRED");
    expect(upstox.getStatus().expiresAt).toBeNull();
  });

  test("removal and reset require explicit confirmation", async () => {
    const { app } = setup();
    const headers = { "Content-Type": "application/json" };
    expect((await request(app, "/api/provider/UPSTOX/remove", { method: "POST", headers, body: "{}" })).status).toBe(400);
    expect((await request(app, "/api/credentials/reset", { method: "POST", headers, body: "{}" })).status).toBe(400);
  });

  test("FYERS callback from a non-loopback peer is forbidden (loopback redirect URI only)", async () => {
    const { app } = setup();
    const res = await request(app, "/api/provider/fyers/callback?code=x&state=y", {}, "192.168.1.25");
    expect(res.status).toBe(403);
  });
});

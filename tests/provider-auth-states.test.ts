import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConfig } from "../packages/contracts/src/index";
import {
  openDatabase,
  SqliteCredentialStore,
  SqliteProviderAuthStateStore,
  SqliteProviderSettings
} from "../packages/database/src/index";
import { FyersAdapter } from "../packages/broker-fyers/src/index";
import { UpstoxAdapter } from "../packages/broker-upstox/src/index";
import { removeTempDir } from "./helpers/fs-cleanup";

const dirs: string[] = [];
const handles: Array<{ close: () => void }> = [];

function tempDb() {
  const dir = join(tmpdir(), `mh-auth-state-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  const dbPath = join(dir, "data", "markethub.sqlite");
  const handle = openDatabase({ dbPath, migrate: true });
  handles.push(handle);
  return { dir, dbPath, handle };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const validUpstox = () =>
  new Response(JSON.stringify({ status: "success", data: { exchange: "NSE", status: "NORMAL_OPEN" } }), { status: 200 });

afterEach(() => {
  while (handles.length) {
    try { handles.pop()?.close(); } catch {}
  }
  while (dirs.length) {
    try { removeTempDir(dirs.pop()!); } catch {}
  }
});

describe("shared provider auth-state persistence", () => {
  test("(a) Upstox token persists after close/reopen SQLite", async () => {
    const { dbPath, handle } = tempDb();
    const credentials = new SqliteCredentialStore(handle);
    const settings = new SqliteProviderSettings(handle);
    const authStates = new SqliteProviderAuthStateStore(handle);
    const config: ProviderConfig = { enabled: true };
    const upstox = new UpstoxAdapter({
      credentials,
      settings,
      authStates,
      config,
      fetchImpl: async () => validUpstox()
    });

    await upstox.setToken("upstox-analytics-token", "2027-06-01T00:00:00.000Z");
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("upstox-analytics-token");
    handle.close();

    const handle2 = openDatabase({ dbPath, migrate: true });
    handles.push(handle2);
    const credentials2 = new SqliteCredentialStore(handle2);
    const settings2 = new SqliteProviderSettings(handle2);
    const upstox2 = new UpstoxAdapter({
      credentials: credentials2,
      settings: settings2,
      authStates: new SqliteProviderAuthStateStore(handle2),
      config: { enabled: true },
      fetchImpl: async () => validUpstox()
    });
    await upstox2.initialize();

    expect(await credentials2.get("UPSTOX", "analytics_token")).toBe("upstox-analytics-token");
    expect(upstox2.getStatus().expiresAt).toBe("2027-06-01T00:00:00.000Z");
  });

  test("(b) FYERS auth state persists across restart and callback succeeds with original state", async () => {
    const { dbPath, handle } = tempDb();
    let now = new Date("2026-11-16T10:00:00.000Z");
    const credentials = new SqliteCredentialStore(handle);
    const settings = new SqliteProviderSettings(handle);
    const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => now.getTime());
    const config: ProviderConfig = {
      enabled: true,
      fyersAppId: "TESTAPP-100",
      fyersRedirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback"
    };
    const fyers = new FyersAdapter({
      credentials,
      settings,
      authStates,
      config,
      now: () => now,
      fetchImpl: async (url) => {
        if (String(url).includes("validate-authcode")) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200, data: {} }), { status: 200 });
      }
    });

    await fyers.setAppSecret("top-secret");
    const started = await fyers.startAuth();
    expect(started.state).toMatch(/^[a-f0-9]{32}$/);

    // Simulate API/DB restart: close handle, reopen same DB, new store/adapter instances.
    handle.close();
    const handle2 = openDatabase({ dbPath, migrate: true });
    handles.push(handle2);
    now = new Date("2026-11-16T10:01:00.000Z");
    const credentials2 = new SqliteCredentialStore(handle2);
    const settings2 = new SqliteProviderSettings(handle2);
    const authStates2 = new SqliteProviderAuthStateStore(handle2, undefined, () => now.getTime());
    const config2: ProviderConfig = {
      enabled: true,
      fyersAppId: "TESTAPP-100",
      fyersRedirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback"
    };
    const fyers2 = new FyersAdapter({
      credentials: credentials2,
      settings: settings2,
      authStates: authStates2,
      config: config2,
      now: () => now,
      fetchImpl: async (url) => {
        if (String(url).includes("validate-authcode")) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200, data: {} }), { status: 200 });
      }
    });
    await fyers2.initialize();

    const status = await fyers2.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(await credentials2.get("FYERS", "access_token")).toBe("fyers-access-token");
  });

  test("(c) expired, incorrect, and replayed states are rejected", async () => {
    const { handle } = tempDb();
    let nowMs = Date.parse("2026-11-16T10:00:00.000Z");
    const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => nowMs);

    await authStates.create("FYERS", await sha256Hex("good-state"), nowMs + 5 * 60 * 1000);
    expect(await authStates.consume("FYERS", await sha256Hex("wrong-state"))).toBe(false);
    expect(await authStates.consume("FYERS", await sha256Hex("good-state"))).toBe(true);
    expect(await authStates.consume("FYERS", await sha256Hex("good-state"))).toBe(false); // replay

    await authStates.create("FYERS", await sha256Hex("expired-state"), nowMs + 1000);
    nowMs += 2000;
    expect(await authStates.consume("FYERS", await sha256Hex("expired-state"))).toBe(false);
  });

  test("(d) two concurrent consume() calls on the same hash — exactly one returns true", async () => {
    const { handle } = tempDb();
    const nowMs = Date.parse("2026-11-16T10:00:00.000Z");
    const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => nowMs);
    const hash = await sha256Hex("concurrent-state");
    await authStates.create("FYERS", hash, nowMs + 5 * 60 * 1000);

    const [a, b] = await Promise.all([
      authStates.consume("FYERS", hash),
      authStates.consume("FYERS", hash)
    ]);
    const wins = [a, b].filter(Boolean).length;
    expect(wins).toBe(1);
    expect(await authStates.consume("FYERS", hash)).toBe(false);
  });

  test("(e) deleteAll clears provider states on removal", async () => {
    const { handle } = tempDb();
    let now = new Date("2026-11-16T10:00:00.000Z");
    const credentials = new SqliteCredentialStore(handle);
    const settings = new SqliteProviderSettings(handle);
    const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => now.getTime());
    const config: ProviderConfig = {
      enabled: true,
      fyersAppId: "TESTAPP-100",
      fyersRedirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback"
    };
    const fyers = new FyersAdapter({
      credentials,
      settings,
      authStates,
      config,
      now: () => now,
      fetchImpl: async (url) => {
        if (String(url).includes("validate-authcode")) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "tok" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200, data: {} }), { status: 200 });
      }
    });

    await fyers.setAppSecret("secret");
    const started = await fyers.startAuth();
    const hash = await sha256Hex(started.state);
    const before = handle.sqlite.query(
      "SELECT COUNT(*) as c FROM provider_auth_states WHERE provider = 'FYERS' AND state_hash = ?"
    ).get(hash) as { c: number };
    expect(before.c).toBe(1);

    await fyers.remove();
    const after = handle.sqlite.query(
      "SELECT COUNT(*) as c FROM provider_auth_states WHERE provider = 'FYERS'"
    ).get() as { c: number };
    expect(after.c).toBe(0);

    // Upstox remove also clears its own states (no OAuth flow, but shared store).
    const upstox = new UpstoxAdapter({
      credentials,
      settings,
      authStates,
      config: { enabled: true },
      fetchImpl: async () => validUpstox()
    });
    await authStates.create("UPSTOX", await sha256Hex("u-state"), now.getTime() + 60_000);
    await upstox.remove();
    const upstoxRows = handle.sqlite.query(
      "SELECT COUNT(*) as c FROM provider_auth_states WHERE provider = 'UPSTOX'"
    ).get() as { c: number };
    expect(upstoxRows.c).toBe(0);
  });

  test("(f) purgeExpired removes only expired rows", async () => {
    const { handle } = tempDb();
    const nowMs = Date.parse("2026-11-16T10:00:00.000Z");
    const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => nowMs);
    await authStates.create("FYERS", await sha256Hex("expired-1"), nowMs - 1);
    await authStates.create("FYERS", await sha256Hex("expired-2"), nowMs);
    await authStates.create("UPSTOX", await sha256Hex("live-1"), nowMs + 1);

    const removed = await authStates.purgeExpired(nowMs);
    expect(removed).toBe(2);
    const remaining = handle.sqlite.query(
      "SELECT provider, state_hash as stateHash FROM provider_auth_states ORDER BY provider"
    ).all() as Array<{ provider: string; stateHash: string }>;
    expect(remaining).toEqual([{ provider: "UPSTOX", stateHash: await sha256Hex("live-1") }]);
  });

  test("(g) only SHA-256 hashes are stored; original state never persisted", async () => {
    const { handle } = tempDb();
    const nowMs = Date.parse("2026-11-16T10:00:00.000Z");
    const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => nowMs);
    const rawState = "raw-secret-state-value-1234567890abcdef";
    const hash = await sha256Hex(rawState);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);

    await authStates.create("FYERS", hash, nowMs + 5 * 60 * 1000);
    const rows = handle.sqlite.query(
      "SELECT provider, state_hash as stateHash, created_at_ms as createdAtMs, expires_at_ms as expiresAtMs FROM provider_auth_states"
    ).all() as Array<{ provider: string; stateHash: string; createdAtMs: number; expiresAtMs: number }>;

    expect(rows).toHaveLength(1);
    expect(rows[0]!.provider).toBe("FYERS");
    expect(rows[0]!.stateHash).toBe(hash);
    expect(rows[0]!.stateHash).not.toBe(rawState);
    expect(rows[0]!.stateHash).toMatch(/^[a-f0-9]{64}$/);

    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(rawState);
    const allText = handle.sqlite.query("SELECT * FROM provider_auth_states").all();
    expect(JSON.stringify(allText)).not.toContain(rawState);
  });

  test("startAuth fails closed when no auth state store is injected", async () => {
    const { handle } = tempDb();
    const credentials = new SqliteCredentialStore(handle);
    const config: ProviderConfig = {
      enabled: true,
      fyersAppId: "TESTAPP-100",
      fyersRedirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback"
    };
    const fyers = new FyersAdapter({ credentials, config });
    await expect(fyers.startAuth()).rejects.toThrow(/auth state store is unavailable/i);
  });
});

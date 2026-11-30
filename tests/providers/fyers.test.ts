import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConfig } from "../../packages/contracts/src/index";
import { openDatabase, SqliteCredentialStore, SqliteProviderAuthStateStore } from "../../packages/database/src/index";
import {
  FYERS_AUTH_URL,
  FYERS_LOGOUT_URL,
  FYERS_PROFILE_URL,
  FYERS_TOKEN_URL,
  FyersAdapter,
  nextIstExpiry
} from "../../packages/broker-fyers/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const dirs: string[] = [];
const handles: Array<{ close: () => void }> = [];

function setup(initialNow = new Date("2026-11-16T10:00:00.000Z")) {
  let now = initialNow;
  const dir = join(tmpdir(), `mh-fyers-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  const handle = openDatabase({ dbPath: join(dir, "data", "markethub.sqlite"), migrate: true });
  handles.push(handle);
  const credentials = new SqliteCredentialStore(handle);
  const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => now.getTime());
  const config: ProviderConfig = {
    enabled: true,
    fyersAppId: "TESTAPP-100",
    fyersRedirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback"
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const adapter = new FyersAdapter({
    credentials,
    authStates,
    config,
    now: () => now,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url === FYERS_TOKEN_URL) {
        return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
      }
      if (url === FYERS_PROFILE_URL) {
        return new Response(JSON.stringify({ s: "ok", code: 200, data: { fy_id: "X", name: "Sensitive" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
    }
  });
  return { adapter, credentials, authStates, calls, dir, config, handle, setNow: (next: Date) => { now = next; } };
}

afterEach(() => {
  while (handles.length) { try { handles.pop()?.close(); } catch {} }
  while (dirs.length) { try { removeTempDir(dirs.pop()!); } catch {} }
});

describe("FYERS V3 non-trading adapter", () => {
  test("authorization URL uses registered redirect URI and random state", async () => {
    const { adapter } = setup();
    const started = await adapter.startAuth();
    expect(started.authorizationUrl).toContain(FYERS_AUTH_URL);
    expect(started.authorizationUrl).toContain("client_id=TESTAPP-100");
    expect(started.authorizationUrl).toContain(encodeURIComponent("http://127.0.0.1:3001/api/provider/fyers/callback"));
    expect(started.state).toMatch(/^[a-f0-9]{32}$/);
    expect(started.expiresAt).toBe("2026-11-16T10:05:00.000Z");
  });

  test("state mismatch, replay and expiry are rejected", async () => {
    const { adapter } = setup();
    const started = await adapter.startAuth();
    expect(await adapter.verifyState("wrong-state")).toBe(false);
    expect(await adapter.verifyState(started.state)).toBe(true);
    expect(await adapter.verifyState(started.state)).toBe(false); // replay

    const expired = setup(new Date("2026-11-16T10:00:00.000Z"));
    const s = await expired.adapter.startAuth();
    expired.setNow(new Date("2026-11-16T10:06:00.000Z"));
    expect(await expired.adapter.verifyState(s.state)).toBe(false);
  });

  test("successful code exchange stores encrypted token and computes appIdHash", async () => {
    const { adapter, credentials, calls } = setup();
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(await credentials.get("FYERS", "access_token")).toBe("fyers-access-token");
    const tokenCall = calls.find((c) => c.url === FYERS_TOKEN_URL)!;
    const body = JSON.parse(tokenCall.init!.body as string);
    expect(body.grant_type).toBe("authorization_code");
    expect(body.code).toBe("single-use-code");
    expect(body.appIdHash).toMatch(/^[a-f0-9]{64}$/);
    expect(body.appIdHash).not.toContain("top-secret-app-secret");
  });

  test("failed/single-use code exchange maps to ERROR", async () => {
    const { adapter } = setup();
    await adapter.setAppSecret("secret");
    const started = await adapter.startAuth();
    (adapter as any).fetchImpl = async () => new Response(JSON.stringify({ s: "error", code: -501, message: "invalid code" }), { status: 400 });
    const status = await adapter.completeAuth({ code: "bad", state: started.state });
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("invalid code");
  });

  test("token exchange error includes numeric FYERS code without leaking secrets", async () => {
    const { adapter } = setup();
    const appSecret = "top-secret-app-secret";
    const authCode = "single-use-auth-code";
    await adapter.setAppSecret(appSecret);
    const started = await adapter.startAuth();
    (adapter as any).fetchImpl = async () => new Response(
      JSON.stringify({ s: "error", code: -16, message: "invalid auth code" }),
      { status: 400 }
    );
    const status = await adapter.completeAuth({ code: authCode, state: started.state });
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("code -16");
    expect(status.error).toContain("invalid auth code");
    expect(status.error).not.toContain(appSecret);
    expect(status.error).not.toContain(authCode);
    expect(status.error).not.toContain("fyers-access-token");
    expect(status.error).not.toContain("appIdHash");
  });

  test("token validation discards profile PII and reports expiry", async () => {
    const { adapter, credentials } = setup();
    await credentials.set("FYERS", "access_token", "fyers-access-token");
    const status = await adapter.validate();
    expect(status.authState).toBe("AUTHENTICATED");
    expect(status.expiryKnown).toBe(true);
    expect(status.expiresAt).toBe(nextIstExpiry(new Date("2026-11-16T10:00:00.000Z")).toISOString());
    expect(JSON.stringify(status)).not.toContain("Sensitive");
    expect(JSON.stringify(status)).not.toContain("fy_id");
  });

  test("6:30 AM IST expiry is testable and maps to EXPIRED", async () => {
    expect(nextIstExpiry(new Date("2026-11-16T01:00:00.000Z")).toISOString()).toBe("2026-11-17T01:00:00.000Z");
    const { adapter, credentials, setNow } = setup(new Date("2026-11-16T01:00:00.000Z"));
    await credentials.set("FYERS", "access_token", "token");
    (adapter as any).tokenExpiresAt = "2026-11-16T01:00:00.000Z";
    setNow(new Date("2026-11-16T01:01:00.000Z"));
    const status = await adapter.validate();
    expect(status.authState).toBe("EXPIRED");
    expect(status.error).toContain("06:30");
  });

  test("rate-limit and entitlement errors map with bounded retries (no storm)", async () => {
    const { adapter, credentials, calls } = setup();
    await credentials.set("FYERS", "access_token", "token");
    (adapter as any).retrySleep = async () => {};
    (adapter as any).fetchImpl = async (url: string) => {
      calls.push({ url });
      return new Response(JSON.stringify({ s: "error", code: -429, message: "rate limit" }), { status: 429 });
    };
    const status = await adapter.validate();
    expect(status.authState).toBe("DEGRADED");
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeLessThanOrEqual(3);
  });

  test("logout/removal revokes remotely and deletes local credentials", async () => {
    const { adapter, credentials, calls } = setup();
    await adapter.setAppSecret("secret");
    await credentials.set("FYERS", "access_token", "token");
    await adapter.remove();
    expect(calls.some((c) => c.url === FYERS_LOGOUT_URL)).toBe(true);
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(await credentials.get("FYERS", "app_secret")).toBeNull();
  });

  test("no trading endpoints are used", async () => {
    const { adapter, credentials, calls } = setup();
    await credentials.set("FYERS", "access_token", "token");
    await adapter.validate();
    expect(calls.every((c) => !c.url.includes("/orders") && !c.url.includes("/positions"))).toBe(true);
  });

  test("valid state + provider error returns sanitized FYERS error and consumes state", async () => {
    const { adapter, calls } = setup();
    const started = await adapter.startAuth();
    const status = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("FYERS authorization failed");
    expect(status.error).toContain("access_denied");
    expect(status.error).not.toContain(started.state);
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(0);
    // state consumed - replay must be rejected
    const replay = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(replay.authState).toBe("ERROR");
    expect(replay.error).toContain("state mismatch, replay or expiry");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(0);
  });

  test("invalid state + provider error returns state-mismatch and triggers no token exchange", async () => {
    const { adapter, calls } = setup();
    await adapter.startAuth();
    const status = await adapter.completeAuth({ error: "access_denied", state: "wrong-state" });
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("state mismatch, replay or expiry");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(0);
  });

  test("missing state + provider error returns state-mismatch and triggers no token exchange", async () => {
    const { adapter, calls } = setup();
    await adapter.startAuth();
    const status = await adapter.completeAuth({ error: "access_denied" });
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("state mismatch, replay or expiry");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(0);
  });

  test("expired state + provider error returns state-mismatch and triggers no token exchange", async () => {
    const { adapter, calls, setNow } = setup(new Date("2026-11-16T10:00:00.000Z"));
    const started = await adapter.startAuth();
    setNow(new Date("2026-11-16T10:06:00.000Z"));
    const status = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("state mismatch, replay or expiry");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(0);
  });

  test("replayed error callback is rejected as state-mismatch with no token exchange", async () => {
    const { adapter, calls } = setup();
    const started = await adapter.startAuth();
    const first = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(first.authState).toBe("ERROR");
    expect(first.error).toContain("FYERS authorization failed");
    const second = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(second.authState).toBe("ERROR");
    expect(second.error).toContain("state mismatch, replay or expiry");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(0);
  });

  test("successful callback still works after state-first validation", async () => {
    const { adapter, credentials, calls } = setup();
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(await credentials.get("FYERS", "access_token")).toBe("fyers-access-token");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(1);
  });

  test("invalid callbacks never trigger token exchange", async () => {
    const { adapter, calls, setNow } = setup(new Date("2026-11-16T10:00:00.000Z"));
    const started = await adapter.startAuth();

    await adapter.completeAuth({ error: "access_denied", state: "wrong-state" });
    await adapter.completeAuth({ error: "access_denied" });
    setNow(new Date("2026-11-16T10:06:00.000Z"));
    await adapter.completeAuth({ error: "access_denied", state: started.state });

    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(0);
  });
});

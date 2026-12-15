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
    expect(await adapter.peekState("wrong-state")).toBe(false);
    expect(await adapter.peekState(started.state)).toBe(true);
    expect(await adapter.peekState(started.state)).toBe(true); // peek does not consume
    // Consume happens in completeAuth; afterwards replay is rejected.
    const first = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(first.error).toContain("FYERS authorization failed");
    expect(await adapter.peekState(started.state)).toBe(false); // replay

    const expired = setup(new Date("2026-11-16T10:00:00.000Z"));
    const s = await expired.adapter.startAuth();
    expired.setNow(new Date("2026-11-16T10:06:00.000Z"));
    expect(await expired.adapter.peekState(s.state)).toBe(false);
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

  test("login proceeds while catalog write permit is busy: memory state, one exchange, deferred persist", async () => {
    const { credentials, authStates, calls, config } = setup();
    const busy = () => Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
    let busyCreate = false;
    let busySet = false;
    const wrappedAuthStates = {
      create: async (...args: Parameters<typeof authStates.create>) => {
        if (busyCreate) throw busy();
        return authStates.create(...args);
      },
      consume: (...args: Parameters<typeof authStates.consume>) => authStates.consume(...args),
      peek: (...args: Parameters<typeof authStates.peek>) => authStates.peek(...args),
      deleteAll: (...args: Parameters<typeof authStates.deleteAll>) => authStates.deleteAll(...args),
      purgeExpired: (...args: Parameters<typeof authStates.purgeExpired>) => authStates.purgeExpired(...args)
    };
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (busySet) throw busy();
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new FyersAdapter({
      credentials: wrappedCredentials,
      authStates: wrappedAuthStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");

    // Permit busy: durable state create fails, memory fallback keeps login moving.
    busyCreate = true;
    const started = await adapter.startAuth();
    expect(started.state).toMatch(/^[a-f0-9]{32}$/);
    expect(await adapter.peekState(started.state)).toBe(true);

    // Permit still busy at callback: exchange happens once, login succeeds,
    // persistence is deferred instead of failing with 503.
    busySet = true;
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(1);
    expect(await credentials.get("FYERS", "access_token")).toBeNull(); // not yet persisted

    // Permit frees: deferred persistence lands the token without re-exchange.
    busySet = false;
    await adapter.flushAuthPersist();
    expect(await credentials.get("FYERS", "access_token")).toBe("fyers-access-token");
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(1);
  });

  test("deferred persistence cannot resurrect credentials after remove() during busy", async () => {
    const { credentials, authStates, calls, config } = setup();
    const busy = () => Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
    let busySet = false;
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (busySet) throw busy();
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new FyersAdapter({
      credentials: wrappedCredentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => { await new Promise((r) => setTimeout(r, 5)); },
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    busySet = true;
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(await credentials.get("FYERS", "access_token")).toBeNull();

    // Owner removes credentials while persistence is still deferred.
    await adapter.remove();
    busySet = false;
    await adapter.flushAuthPersist();
    // No resurrection: token and secret stay removed.
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(await credentials.get("FYERS", "app_secret")).toBeNull();
  });

  test("cancelPendingAuthPersist (reset path) stops deferred persistence", async () => {
    const { credentials, authStates, calls, config } = setup();
    const busy = () => Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
    let busySet = false;
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (busySet) throw busy();
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new FyersAdapter({
      credentials: wrappedCredentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => { await new Promise((r) => setTimeout(r, 5)); },
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    busySet = true;
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");

    await adapter.cancelPendingAuthPersist();
    busySet = false;
    await adapter.flushAuthPersist();
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
  });

  test("exchange finishing after remove() cannot persist credentials (stale generation)", async () => {
    const { credentials, authStates, calls, config } = setup();
    let releaseExchange!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseExchange = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const adapter = new FyersAdapter({
      credentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          markEntered();
          await gate; // pause the exchange mid-flight
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();

    const completing = adapter.completeAuth({ code: "single-use-code", state: started.state });
    await entered; // exchange is now paused inside the token call
    const removing = adapter.remove(); // bumps generation, awaits the exchange
    releaseExchange();
    const status = await completing;
    await removing;

    expect(status.authState).not.toBe("AUTHENTICATED");
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(await credentials.get("FYERS", "app_secret")).toBeNull();
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(1); // exchanged once, never persisted
  });

  test("persist re-queued after generation bump cannot resurrect credentials after remove()", async () => {
    const { credentials, authStates, calls, config } = setup();
    const busy = () => Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
    let releaseTokenSet!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseTokenSet = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let pauseTokenSet = false;
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (pauseTokenSet && args[1] === "access_token") {
          markEntered();
          await gate; // pause inside persist(), after the stale check
          throw busy(); // permit busy: persist re-queues under its captured generation
        }
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new FyersAdapter({
      credentials: wrappedCredentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();

    pauseTokenSet = true;
    const completing = adapter.completeAuth({ code: "single-use-code", state: started.state });
    await entered; // persist() is paused at the token write, past the stale check
    const removing = adapter.remove(); // bumps generation, awaits exchange+flush
    releaseTokenSet(); // token write now fails busy and re-queues (stale generation)
    await completing;
    await removing;
    pauseTokenSet = false;
    await adapter.flushAuthPersist();

    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(await credentials.get("FYERS", "app_secret")).toBeNull();
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(1);
  });

  test("concurrent callbacks with the same state: exactly one exchange (R2 atomic claim)", async () => {
    const { adapter, credentials, calls } = setup();
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const input = { code: "single-use-code", state: started.state };
    const [first, second] = await Promise.all([adapter.completeAuth(input), adapter.completeAuth(input)]);
    const authenticated = [first, second].filter((s) => s.authState === "AUTHENTICATED");
    expect(authenticated).toHaveLength(1);
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(1);
    expect(await credentials.get("FYERS", "access_token")).toBe("fyers-access-token");
  });

  test("lifecycle gate: callbacks and mutations refused while remove() runs (R2)", async () => {
    const { adapter, credentials, calls, config } = setup();
    let releaseExchange!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseExchange = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const gated = new FyersAdapter({
      credentials,
      authStates: (adapter as unknown as { options: { authStates: never } }).options.authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          markEntered();
          await gate;
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await gated.setAppSecret("top-secret-app-secret");
    const started = await gated.startAuth();
    const completing = gated.completeAuth({ code: "single-use-code", state: started.state });
    await entered;
    const removing = gated.remove(); // closes the lifecycle gate, awaits exchange
    // Wait until the gate is actually closed (remove() first reads the token
    // for logout, then cancels), then probe refusals deterministically.
    for (let i = 0; i < 100 && !((gated as unknown as { lifecycleCloseCount: number }).lifecycleCloseCount > 0); i++) {
      await new Promise((r) => setTimeout(r, 1));
    }
    expect((gated as unknown as { lifecycleCloseCount: number }).lifecycleCloseCount).toBeGreaterThan(0);
    // New work is refused while removal is in progress.
    await expect(gated.startAuth()).rejects.toThrow(/being removed/);
    await expect(gated.setAppSecret("another-secret")).rejects.toThrow(/being removed/);
    const late = await gated.completeAuth({ code: "late-code", state: started.state });
    expect(late.authState).toBe("ERROR");
    releaseExchange();
    await completing;
    await removing;
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(calls.filter((c) => c.url === FYERS_TOKEN_URL)).toHaveLength(1);
  });

  test("R3: remove() cancels first, then logs out remotely, then deletes locally", async () => {
    const { adapter, credentials, calls } = setup();
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(await credentials.get("FYERS", "access_token")).toBe("fyers-access-token");

    await adapter.remove();
    const logout = calls.find((c) => c.url === FYERS_LOGOUT_URL);
    expect(logout).toBeDefined();
    expect((logout!.init?.headers as Record<string, string>).Authorization).toBe("TESTAPP-100:fyers-access-token");
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
  });

  test("R3: failed remote logout is reported in restrictions, local removal still completes", async () => {
    const { adapter, credentials } = setup();
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    await adapter.completeAuth({ code: "single-use-code", state: started.state });
    (adapter as unknown as { fetchImpl: unknown }).fetchImpl = async (url: string) => {
      if (String(url) === FYERS_LOGOUT_URL) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
    };
    await adapter.remove();
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(adapter.getStatus().restrictions.join(" ")).toContain("remote logout was not confirmed");
  });

  test("R4: persistenceState is PENDING while deferred and SAVED after flush", async () => {
    const { credentials, authStates, calls, config } = setup();
    const busy = () => Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
    let busySet = false;
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (busySet) throw busy();
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new FyersAdapter({
      credentials: wrappedCredentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    busySet = true;
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(status.persistenceState).toBe("PENDING");
    busySet = false;
    await adapter.flushAuthPersist();
    expect(adapter.getStatus().persistenceState).toBe("SAVED");
    expect(await credentials.get("FYERS", "access_token")).toBe("fyers-access-token");
  });

  test("R4: synchronous persist reports SAVED immediately", async () => {
    const { adapter } = setup();
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(status.persistenceState).toBe("SAVED");
  });

  test("R5: resetLocalState clears auth states, expiry and status with gate held", async () => {
    const { adapter, credentials, authStates } = setup();
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("AUTHENTICATED");
    await adapter.resetLocalState();
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
    expect(adapter.getStatus().expiresAt).toBeNull();
    expect(adapter.getStatus().persistenceState).toBeUndefined();
    // Pending auth states are gone: a fresh state cannot be peeked after reset.
    const started2 = await adapter.startAuth();
    await adapter.resetLocalState();
    expect(await adapter.peekState(started2.state)).toBe(false);
    void credentials;
    void authStates;
  });

  test("P3-1: reset holds the gate across cleanup+wipe; completeAuth refused mid-reset, fresh login after", async () => {
    const { credentials, authStates, calls, config } = setup();
    let releaseCleanup!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let pauseCleanup = false;
    const wrappedAuthStates = {
      create: (...args: Parameters<typeof authStates.create>) => authStates.create(...args),
      consume: (...args: Parameters<typeof authStates.consume>) => authStates.consume(...args),
      peek: (...args: Parameters<typeof authStates.peek>) => authStates.peek(...args),
      deleteAll: async (...args: Parameters<typeof authStates.deleteAll>) => {
        if (pauseCleanup) {
          markEntered();
          await gate; // pause inside reset cleanup, gate held by withLocalReset + resetLocalState
        }
        return authStates.deleteAll(...args);
      },
      purgeExpired: (...args: Parameters<typeof authStates.purgeExpired>) => authStates.purgeExpired(...args)
    };
    const adapter = new FyersAdapter({
      credentials, authStates: wrappedAuthStates, config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    pauseCleanup = true;
    const resetting = adapter.withLocalReset(async () => {
      await adapter.resetLocalState();
      await credentials.reset();
    });
    await entered; // reset paused inside cleanup; gate count 2 (withLocalReset + resetLocalState)
    // Login admission refused while the reset is in flight.
    const refused = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(refused.authState).toBe("ERROR");
    expect(refused.error).toContain("unavailable while credentials are being removed");
    await expect(adapter.startAuth()).rejects.toThrow(/being removed/);
    releaseCleanup();
    await resetting;
    pauseCleanup = false;
    // No credential written after the wipe by the refused attempt.
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(await credentials.get("FYERS", "app_secret")).toBeNull();
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
    // Re-admission: gate count back to 0, fresh login works end to end.
    await adapter.setAppSecret("top-secret-app-secret");
    const fresh = await adapter.startAuth();
    const status = await adapter.completeAuth({ code: "single-use-code", state: fresh.state });
    expect(status.authState).toBe("AUTHENTICATED");
    expect(await credentials.get("FYERS", "access_token")).toBe("fyers-access-token");
  });

  test("P3-4: reset overlapping a paused logout keeps the gate closed until both finish", async () => {
    const { credentials, authStates, calls, config } = setup();
    let releaseLogout!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseLogout = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let pauseLogout = false;
    const adapter = new FyersAdapter({
      credentials, authStates, config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        if (String(url) === FYERS_LOGOUT_URL && pauseLogout) {
          markEntered();
          await gate; // pause remote logout mid-remove
          return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const loggedIn = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(loggedIn.authState).toBe("AUTHENTICATED");
    pauseLogout = true;
    const removing = adapter.remove();
    await entered; // logout paused mid-flight; gate held by remove
    // Reset runs concurrently and completes while logout is still paused.
    await adapter.withLocalReset(async () => {
      await adapter.resetLocalState();
      await credentials.reset();
    });
    // Gate still closed: remove's holder remains (count 1).
    await expect(adapter.startAuth()).rejects.toThrow(/being removed/);
    const refused = await adapter.completeAuth({ code: "x", state: "y" });
    expect(refused.error).toContain("unavailable while credentials are being removed");
    releaseLogout();
    await removing;
    pauseLogout = false;
    // Final state fully cleared.
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
    expect(await credentials.get("FYERS", "app_secret")).toBeNull();
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
    expect(adapter.getStatus().persistenceState).toBeUndefined();
    expect(adapter.getStatus().expiresAt).toBeNull();
    // startAuth succeeds only now that both holders released.
    const fresh = await adapter.startAuth();
    expect(fresh.authorizationUrl).toContain(FYERS_AUTH_URL);
  });

  test("R3-followup: secret write finishing after remove() cannot resurrect the candidate secret", async () => {
    const { credentials, authStates, calls, config } = setup();
    let releaseWrite!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let pauseWrite = false;
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (pauseWrite) {
          markEntered();
          await gate; // pause inside the candidate-secret write
        }
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new FyersAdapter({
      credentials: wrappedCredentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    pauseWrite = true;
    const saving = adapter.setAppSecret("candidate-secret");
    await entered; // secret write paused mid-flight
    const removing = adapter.remove(); // must await the tracked mutation
    releaseWrite();
    await saving;
    await removing;
    pauseWrite = false;
    expect(await credentials.get("FYERS", "app_secret_candidate")).toBeNull();
    expect(await credentials.get("FYERS", "app_secret")).toBeNull();
  });

  test("R3-followup: validation finishing after remove() cannot restore AUTHENTICATED", async () => {
    const { credentials, authStates, calls, config } = setup();
    await credentials.set("FYERS", "access_token", "fyers-access-token");
    let releaseProfile!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseProfile = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const adapter = new FyersAdapter({
      credentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retry: false,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_PROFILE_URL) {
          markEntered();
          await gate; // pause validation mid-flight
          return new Response(JSON.stringify({ s: "ok", code: 200, data: { fy_id: "X" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    const validating = adapter.validate();
    await entered;
    const removing = adapter.remove();
    releaseProfile();
    await validating;
    await removing;
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
    expect(await credentials.get("FYERS", "access_token")).toBeNull();
  });

  test("P3: stale validation with malformed response cannot overwrite removal status with ERROR", async () => {
    const { credentials, authStates, calls, config } = setup();
    await credentials.set("FYERS", "access_token", "fyers-access-token");
    let releaseProfile!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseProfile = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const adapter = new FyersAdapter({
      credentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retry: false,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_PROFILE_URL) {
          markEntered();
          await gate;
          return new Response("not-json", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    const validating = adapter.validate();
    await entered;
    const removing = adapter.remove();
    releaseProfile();
    await validating;
    await removing;
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED"); // not ERROR
  });

  test("P3: synchronous non-busy persist failure reports persistenceState FAILED", async () => {
    const { credentials, authStates, calls, config } = setup();
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (args[1] === "access_token") throw new Error("disk full");
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new FyersAdapter({
      credentials: wrappedCredentials,
      authStates,
      config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retrySleep: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url) === FYERS_TOKEN_URL) {
          return new Response(JSON.stringify({ s: "ok", code: 200, access_token: "fyers-access-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ s: "ok", code: 200 }), { status: 200 });
      }
    });
    await adapter.setAppSecret("top-secret-app-secret");
    const started = await adapter.startAuth();
    const status = await adapter.completeAuth({ code: "single-use-code", state: started.state });
    expect(status.authState).toBe("ERROR");
    expect(status.persistenceState).toBe("FAILED");
    expect(status.error).toContain("login persistence failed");
  });

  test("Phase A: profile 403 is a permission error, never EXPIRED", async () => {
    const { adapter, credentials } = setup();
    await credentials.set("FYERS", "access_token", "fyers-access-token");
    (adapter as unknown as { fetchImpl: unknown }).fetchImpl = async () =>
      new Response(JSON.stringify({ s: "error", code: -403, message: "permission denied" }), { status: 403 });
    const status = await adapter.validate();
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("permission denied (403)");
    expect(status.error).toContain("Market Data");
  });

  test("replay is rejected while consume persistence is busy (error callback)", async () => {
    const { adapter, authStates } = setup();
    const started = await adapter.startAuth();
    const realConsume = authStates.consume.bind(authStates);
    let busyConsume = true;
    (authStates as { consume: typeof authStates.consume }).consume = async (...args) => {
      if (busyConsume) throw Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
      return realConsume(...args);
    };
    (adapter as unknown as { options: { retrySleep?: (ms: number) => Promise<void> } }).options.retrySleep = async () => {};
    const first = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(first.error).toContain("FYERS authorization failed");
    const replay = await adapter.completeAuth({ error: "access_denied", state: started.state });
    expect(replay.error).toContain("state mismatch, replay or expiry");
    busyConsume = false;
    await adapter.flushAuthPersist();
    expect(await adapter.peekState(started.state)).toBe(false);
  });
});

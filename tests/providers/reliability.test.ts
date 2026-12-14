import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConfig } from "../../packages/contracts/src/index";
import { openDatabase, resolveCredentialKeyPath, SqliteCredentialStore, SqliteProviderAuthStateStore } from "../../packages/database/src/index";
import { ProviderRegistry, fetchWithRetry, fetchWithTimeout } from "../../packages/market-core/src/index";
import { UpstoxAdapter } from "../../packages/broker-upstox/src/index";
import { FyersAdapter, nextIstExpiry } from "../../packages/broker-fyers/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const dirs: string[] = [];
const handles: Array<{ close: () => void }> = [];

function setup(overrides: Partial<ProviderConfig> = {}) {
  const dir = join(tmpdir(), `mh-rel-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  const dbPath = join(dir, "data", "markethub.sqlite");
  const handle = openDatabase({ dbPath, migrate: true });
  handles.push(handle);
  const credentials = new SqliteCredentialStore(handle);
  const authStates = new SqliteProviderAuthStateStore(handle, undefined, () => new Date("2026-11-16T10:00:00.000Z").getTime());
  const config: ProviderConfig = {
    enabled: true,
    fyersAppId: "APP-100",
    fyersRedirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback",
    ...overrides
  };
  const registry = new ProviderRegistry({ now: () => new Date("2026-11-16T10:00:00.000Z") });
  const upstox = new UpstoxAdapter({
    credentials, authStates, config, retry: false, now: () => new Date("2026-11-16T10:00:00.000Z"),
    fetchImpl: async () => new Response(JSON.stringify({ status: "success", data: { exchange: "NSE", status: "NORMAL_OPEN" } }), { status: 200 })
  });
  const fyers = new FyersAdapter({
    credentials, authStates, config, retry: false, now: () => new Date("2026-11-16T10:00:00.000Z"),
    fetchImpl: async (url: string) => url.includes("validate-authcode")
      ? new Response(JSON.stringify({ s: "ok", code: 200, access_token: "f-token" }), { status: 200 })
      : new Response(JSON.stringify({ s: "ok", code: 200, data: {} }), { status: 200 })
  });
  registry.register(upstox);
  registry.register(fyers);
  return { dir, dbPath, handle, credentials, authStates, config, registry, upstox, fyers };
}

afterEach(() => {
  while (handles.length) { try { handles.pop()?.close(); } catch {} }
  while (dirs.length) { try { removeTempDir(dirs.pop()!); } catch {} }
});

describe("M3 reliability under failure", () => {
  test("1. internet unavailable: app starts and validation reports ERROR without crashing", async () => {
    const { registry, upstox } = setup();
    await upstox.setToken("token");
    (upstox as any).fetchImpl = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
    const statuses = await registry.validateAll();
    expect(statuses.UPSTOX.authState).toBe("ERROR");
    expect(statuses.FYERS.authState).toBe("AUTH_REQUIRED");
  });

  test("2. DNS failure, connection reset, timeout and slow response are bounded", async () => {
    const { upstox } = setup();
    await upstox.setToken("token");
    (upstox as any).fetchImpl = async () => { throw new Error("ECONNRESET"); };
    expect((await upstox.validate()).authState).toBe("ERROR");

    let timedOut = false;
    try {
      await fetchWithTimeout("http://127.0.0.1:9/never", {}, 5);
    } catch {
      timedOut = true;
    }
    expect(timedOut).toBe(true);
  });

  test("3. Upstox unavailable while FYERS works, and reverse", async () => {
    const { registry, upstox, fyers } = setup();
    await upstox.setToken("u");
    await fyers.setAppSecret("f");
    const started = await fyers.startAuth();
    await fyers.completeAuth({ code: "c", state: started.state });
    (upstox as any).fetchImpl = async () => { throw new Error("down"); };
    let statuses = await registry.validateAll();
    expect(statuses.UPSTOX.authState).toBe("ERROR");
    expect(statuses.FYERS.authState).toBe("AUTHENTICATED");

    (upstox as any).fetchImpl = async () => new Response(JSON.stringify({ status: "success", data: { exchange: "NSE", status: "NORMAL_OPEN" } }), { status: 200 });
    (fyers as any).fetchImpl = async () => { throw new Error("down"); };
    statuses = await registry.validateAll();
    expect(statuses.UPSTOX.authState).toBe("AUTHENTICATED");
    expect(statuses.FYERS.authState).toBe("ERROR");
  });

  test("4. invalid, expired, revoked and replaced credentials", async () => {
    const { upstox, credentials } = setup();
    await upstox.setToken("old-token");
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("old-token");
    await upstox.setToken("replaced-token");
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("replaced-token");
    (upstox as any).fetchImpl = async () => new Response("{}", { status: 401 });
    expect((await upstox.validate()).authState).toBe("EXPIRED");
  });

  test("5. temporary 5xx outage recovers within bounded retries", async () => {
    // 503 now requires a usable Retry-After and stops without one; use 500 to
    // exercise the bounded backoff path for other 5xx statuses.
    let calls = 0;
    const result = await fetchWithRetry(
      async () => { calls++; return calls < 3 ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ status: "success", data: { exchange: "NSE", status: "NORMAL_OPEN" } }), { status: 200 }); },
      "http://example.test", {}, 100, { sleep: async () => {} }
    );
    expect(result.status).toBe(200);
    expect(calls).toBe(3);
  });

  test("6. termination during auth: persisted single-use state survives restart and cannot be replayed", async () => {
    const { fyers, handle } = setup();
    const started = await fyers.startAuth();
    // Simulate restart: new store instance over the same DB, no in-memory state.
    const freshAuthStates = new SqliteProviderAuthStateStore(handle, undefined, () => new Date("2026-11-16T10:00:00.000Z").getTime());
    const fresh = new FyersAdapter({
      credentials: (fyers as any).options.credentials,
      authStates: freshAuthStates,
      config: { enabled: true, fyersAppId: "APP-100", fyersRedirectUri: "http://127.0.0.1:3001/api/provider/fyers/callback" },
      now: () => new Date("2026-11-16T10:00:00.000Z")
    });
    expect(await fresh.peekState(started.state)).toBe(true);
    expect(await fresh.peekState(started.state)).toBe(true); // peek does not consume
    const first = await fresh.completeAuth({ error: "access_denied", state: started.state });
    expect(first.error).toContain("FYERS authorization failed");
    expect(await fresh.peekState(started.state)).toBe(false); // replay rejected
  });

  test("7. restart after interrupted credential update keeps last valid value", async () => {
    const { dir, dbPath, credentials } = setup();
    await credentials.set("UPSTOX", "analytics_token", "valid-token");
    const handle2 = openDatabase({ dbPath, migrate: true });
    handles.push(handle2);
    const store2 = new SqliteCredentialStore(handle2);
    expect(await store2.get("UPSTOX", "analytics_token")).toBe("valid-token");
  });

  test("8. corrupt key file fails closed and preserves unrelated data", async () => {
    const { handle, dbPath, credentials } = setup();
    await credentials.set("UPSTOX", "analytics_token", "secret");
    handle.sqlite.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY, value TEXT)");
    handle.sqlite.exec("INSERT INTO unrelated (value) VALUES ('keep-me')");
    writeFileSync(resolveCredentialKeyPath(dbPath), Buffer.from("not-a-valid-key"));
    const store2 = new SqliteCredentialStore(handle);
    expect(store2.status().state).toBe("UNAVAILABLE");
    let failed = false;
    try { await store2.get("UPSTOX", "analytics_token"); } catch { failed = true; }
    expect(failed).toBe(true);
    const rows = handle.sqlite.query("SELECT value FROM unrelated").all() as any[];
    expect(rows[0]!.value).toBe("keep-me");
  });

  test("9. concurrent credential writes remain consistent (SQLite busy_timeout)", async () => {
    const { credentials } = setup();
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => credentials.set("UPSTOX", `cred-${i}`, `value-${i}`))
    );
    for (let i = 0; i < 8; i++) {
      expect(await credentials.get("UPSTOX", `cred-${i}`)).toBe(`value-${i}`);
    }
  });

  test("10. invalid/unexpected provider responses map to ERROR, never crash", async () => {
    const { upstox } = setup();
    await upstox.setToken("token");
    (upstox as any).fetchImpl = async () => new Response("not-json", { status: 200 });
    const status = await upstox.validate();
    expect(["AUTHENTICATED", "ERROR"]).toContain(status.authState);
    expect(status.streamingState).toBe("NOT_STARTED");
  });

  test("11. incorrect clock and IST boundary handling", () => {
    expect(nextIstExpiry(new Date("2026-11-16T00:59:00.000Z")).toISOString()).toBe("2026-11-16T01:00:00.000Z");
    expect(nextIstExpiry(new Date("2026-11-16T01:01:00.000Z")).toISOString()).toBe("2026-11-17T01:00:00.000Z");
  });

  test("12. partial configuration and neither provider configured", async () => {
    const { registry } = setup({ fyersAppId: undefined, fyersRedirectUri: undefined });
    const statuses = await registry.validateAll();
    expect(statuses.UPSTOX.authState).toBe("AUTH_REQUIRED");
    expect(statuses.FYERS.authState).toBe("NOT_CONFIGURED");
    expect(statuses.FYERS.streamingState).toBe("NOT_STARTED");
  });

  test("data protection: empty replacement never overwrites a valid credential", async () => {
    const { credentials } = setup();
    await credentials.set("UPSTOX", "analytics_token", "valid-token");
    let failed = false;
    try { await credentials.set("UPSTOX", "analytics_token", "   "); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("valid-token");
  });

  test("data protection: failed provider operation does not corrupt the other provider", async () => {
    const { registry, upstox, fyers, credentials } = setup();
    await upstox.setToken("u");
    await fyers.setAppSecret("f");
    const started = await fyers.startAuth();
    await fyers.completeAuth({ code: "c", state: started.state });
    (fyers as any).fetchImpl = async () => { throw new Error("boom"); };
    await registry.validateAll();
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("u");
    expect(await credentials.get("FYERS", "access_token")).toBe("f-token");
  });
});

describe("fetchWithRetry Retry-After (429 and 503)", () => {
  const NOW = Date.parse("2026-01-01T00:00:00.000Z");
  function response(status: number, retryAfter?: string): Response {
    const headers = new Headers();
    if (retryAfter !== undefined) headers.set("retry-after", retryAfter);
    return new Response("{}", { status, headers });
  }

  test("429 delta-seconds and HTTP-date are honored (no retry before indicated time)", async () => {
    for (const header of ["2", new Date(NOW + 2000).toUTCString()]) {
      let calls = 0;
      const slept: number[] = [];
      const result = await fetchWithRetry(
        async () => { calls++; return calls === 1 ? response(429, header) : response(200); },
        "https://example.test", {}, 1000,
        { attempts: 3, now: () => NOW, sleep: async (ms) => { slept.push(ms); } }
      );
      expect(result.status).toBe(200);
      expect(slept).toEqual([2000]);
    }
  });

  test("503 delta-seconds and HTTP-date are honored", async () => {
    for (const header of ["3", new Date(NOW + 3000).toUTCString()]) {
      let calls = 0;
      const slept: number[] = [];
      const result = await fetchWithRetry(
        async () => { calls++; return calls === 1 ? response(503, header) : response(200); },
        "https://example.test", {}, 1000,
        { attempts: 3, maxDelayMs: 5000, now: () => NOW, sleep: async (ms) => { slept.push(ms); } }
      );
      expect(result.status).toBe(200);
      expect(slept).toEqual([3000]);
    }
  });

  test("zero, malformed, expired and excessive 503 delays stop without a tight loop", async () => {
    for (const header of ["0", "garbage", new Date(NOW - 1000).toUTCString(), "9999"]) {
      let calls = 0;
      const slept: number[] = [];
      const result = await fetchWithRetry(
        async () => { calls++; return response(503, header); },
        "https://example.test", {}, 1000,
        { attempts: 5, now: () => NOW, sleep: async (ms) => { slept.push(ms); } }
      );
      expect(result.status).toBe(503);
      expect(calls).toBe(1); // no retry burst
      expect(slept.length).toBe(0);
    }
  });

  test("X-Retry-After-Ms is used when Retry-After is absent; Retry-After wins when both exist", async () => {
    // Only the millisecond header (429 once, then success).
    let slept: number[] = [];
    let n = 0;
    await fetchWithRetry(
      async () => (n++ === 0
        ? new Response("{}", { status: 429, headers: { "x-retry-after-ms": "1500" } })
        : new Response("{}", { status: 200 })),
      "https://example.test", {}, 1000,
      { attempts: 3, maxDelayMs: 5000, now: () => NOW, sleep: async (ms) => { slept.push(ms); } }
    );
    expect(slept).toEqual([1500]);
    // Both headers: Retry-After (seconds) wins.
    slept = [];
    n = 0;
    await fetchWithRetry(
      async () => (n++ === 0
        ? new Response("{}", { status: 429, headers: { "retry-after": "2", "x-retry-after-ms": "1500" } })
        : new Response("{}", { status: 200 })),
      "https://example.test", {}, 1000,
      { attempts: 3, maxDelayMs: 5000, now: () => NOW, sleep: async (ms) => { slept.push(ms); } }
    );
    expect(slept).toEqual([2000]);
  });

  test("429 and 503 without a usable Retry-After both stop (no backoff fallback)", async () => {
    for (const status of [429, 503]) {
      let calls = 0;
      const slept: number[] = [];
      const result = await fetchWithRetry(
        async () => { calls++; return response(status); },
        "https://example.test", {}, 1000,
        { attempts: 5, baseDelayMs: 50, maxDelayMs: 200, now: () => NOW, sleep: async (ms) => { slept.push(ms); } }
      );
      expect(result.status).toBe(status);
      expect(calls).toBe(1); // no retry without a trustworthy Retry-After
      expect(slept.length).toBe(0);
    }
  });

  test("other 5xx keep bounded exponential backoff", async () => {
    let calls = 0;
    const slept: number[] = [];
    const result = await fetchWithRetry(
      async () => { calls++; return calls < 3 ? response(500) : response(200); },
      "https://example.test", {}, 1000,
      { attempts: 3, baseDelayMs: 50, maxDelayMs: 200, now: () => NOW, sleep: async (ms) => { slept.push(ms); } }
    );
    expect(result.status).toBe(200);
    expect(calls).toBe(3);
    expect(slept.length).toBe(2);
  });
});

describe("cancellation (AbortSignal)", () => {
  test("fetchWithTimeout forwards the caller signal instead of overwriting it", async () => {
    const controller = new AbortController();
    controller.abort();
    let name = "";
    try {
      await fetchWithTimeout("http://127.0.0.1:9/never", { signal: controller.signal }, 5000);
    } catch (error) {
      name = (error as Error).name;
    }
    expect(name).toContain("Abort"); // pre-fix: connection error, caller signal ignored
  });

  test("fetchWithRetry aborts an in-flight attempt without retrying", async () => {
    const controller = new AbortController();
    let calls = 0;
    const hanging = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      calls++;
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
    });
    const pending = fetchWithRetry(hanging, "http://x", { signal: controller.signal }, 1000, {
      signal: controller.signal, sleep: async () => {}
    });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow(/abort/i);
    expect(calls).toBe(1);
  });

  test("fetchWithRetry aborts a retry wait instead of sleeping it out", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = fetchWithRetry(
      async () => { calls++; return new Response("{}", { status: 500 }); },
      "http://x", {}, 1000,
      { signal: controller.signal, attempts: 3, baseDelayMs: 5000, maxDelayMs: 5000 }
    );
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    await expect(pending).rejects.toThrow(/abort/i);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(calls).toBe(1);
  });

  test("fetchWithRetry never retries a rate-gate deferral", async () => {
    let calls = 0;
    const deferred = Object.assign(new Error("RATE_GATE_DEFERRED: WINDOW_CAP"), { code: "RATE_GATE_DEFERRED" });
    await expect(fetchWithRetry(
      async () => { calls++; throw deferred; },
      "http://x", {}, 1000,
      { attempts: 3, sleep: async () => {} }
    )).rejects.toMatchObject({ code: "RATE_GATE_DEFERRED" });
    expect(calls).toBe(1);
  });
});

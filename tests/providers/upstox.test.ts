import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConfig } from "../../packages/contracts/src/index";
import { openDatabase, SqliteCredentialStore, SqliteProviderSettings } from "../../packages/database/src/index";
import { UPSTOX_VALIDATION_URL, UpstoxAdapter } from "../../packages/broker-upstox/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const dirs: string[] = [];
const handles: Array<{ close: () => void }> = [];

const validResponse = () => new Response(JSON.stringify({ status: "success", data: { exchange: "NSE", status: "NORMAL_OPEN" } }), { status: 200 });

function setup(enabled = true) {
  const dir = join(tmpdir(), `mh-upstox-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  const handle = openDatabase({ dbPath: join(dir, "data", "markethub.sqlite"), migrate: true });
  handles.push(handle);
  const credentials = new SqliteCredentialStore(handle);
  const settings = new SqliteProviderSettings(handle);
  const config: ProviderConfig = { enabled };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const adapter = new UpstoxAdapter({
    credentials, settings, config,
    now: () => new Date("2026-11-16T10:00:00.000Z"),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return validResponse(); }
  });
  return { adapter, credentials, settings, calls, dir, handle };
}

afterEach(() => {
  while (handles.length) { try { handles.pop()?.close(); } catch {} }
  while (dirs.length) { try { removeTempDir(dirs.pop()!); } catch {} }
});

describe("Upstox Analytics Token adapter", () => {
  test("valid token validates against the Market Information endpoint only", async () => {
    const { adapter, calls } = setup();
    await adapter.setToken("  analytics-token-123  ", "2027-06-01T00:00:00.000Z");
    const status = await adapter.validate();
    expect(status.authState).toBe("AUTHENTICATED");
    expect(status.validatedAt).toBe("2026-11-16T10:00:00.000Z");
    expect(status.expiresAt).toBe("2027-06-01T00:00:00.000Z");
    expect(status.expiryKnown).toBe(true);
    expect(status.streamingState).toBe("NOT_STARTED");
    expect(calls.length).toBe(2); // candidate validation on set + validation on validate
    expect(calls.every((c) => c.url === UPSTOX_VALIDATION_URL)).toBe(true);
    expect(calls[0]!.url).toContain("/v2/market/status/NSE");
    expect((calls[0]!.init?.headers as any).Authorization).toBe("Bearer analytics-token-123");
    expect(calls.some((c) => c.url.includes("user/profile") || c.url.includes("orders"))).toBe(false);
  });

  test("invalid/revoked token is rejected on replacement and status reflects failure", async () => {
    const { adapter } = setup();
    (adapter as any).fetchImpl = async () => new Response("{}", { status: 401 });
    let threw = false;
    try { await adapter.setToken("bad-token"); } catch { threw = true; }
    expect(threw).toBe(true);
    expect(adapter.getStatus().authState).toBe("ERROR");
  });

  test("network failure during replacement is reported", async () => {
    const { adapter } = setup();
    (adapter as any).fetchImpl = async () => { throw new Error("connect ENOTFOUND api.upstox.com"); };
    let threw = false;
    try { await adapter.setToken("token"); } catch { threw = true; }
    expect(threw).toBe(true);
    expect(adapter.getStatus().error).toContain("connect");
  });

  test("rate limit maps to DEGRADED with restriction", async () => {
    const { adapter } = setup();
    (adapter as any).fetchImpl = async () => new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
    let threw = false;
    try { await adapter.setToken("token"); } catch { threw = true; }
    expect(threw).toBe(true);
    expect(adapter.getStatus().authState).toBe("DEGRADED");
    expect(adapter.getStatus().restrictions.join(" ")).toContain("Rate limited");
  });

  test("missing token is AUTH_REQUIRED; disabled provider is DISABLED", async () => {
    const { adapter } = setup();
    expect((await adapter.validate()).authState).toBe("AUTH_REQUIRED");
    const disabled = setup(false);
    expect((await disabled.adapter.validate()).authState).toBe("DISABLED");
  });

  test("expiry metadata is persisted and survives initialize", async () => {
    const { adapter, settings, dir, handle } = setup();
    await adapter.setToken("token", "2027-06-01T00:00:00.000Z");
    expect(await settings.get("upstox.tokenExpiresAt")).toBe("2027-06-01T00:00:00.000Z");
    handle.close();
    const handle2 = openDatabase({ dbPath: join(dir, "data", "markethub.sqlite"), migrate: true });
    handles.push(handle2);
    const settings2 = new SqliteProviderSettings(handle2);
    const adapter2 = new UpstoxAdapter({ credentials: new SqliteCredentialStore(handle2), settings: settings2, config: { enabled: true }, fetchImpl: async () => validResponse() });
    await adapter2.initialize();
    expect(adapter2.getStatus().expiresAt).toBe("2027-06-01T00:00:00.000Z");
    expect(adapter2.getStatus().expiryKnown).toBe(true);
  });

  test("malformed HTTP 200 is rejected", async () => {
    const { adapter } = setup();
    (adapter as any).fetchImpl = async () => new Response("not-json", { status: 200 });
    let threw = false;
    try { await adapter.setToken("token"); } catch { threw = true; }
    expect(threw).toBe(true);
    expect(adapter.getStatus().authState).toBe("ERROR");
  });

  test("remove deletes the encrypted credential and expiry setting", async () => {
    const { adapter, credentials, settings } = setup();
    await adapter.setToken("token", "2027-06-01T00:00:00.000Z");
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("token");
    await adapter.remove();
    expect(await credentials.get("UPSTOX", "analytics_token")).toBeNull();
    expect(await settings.get("upstox.tokenExpiresAt")).toBeNull();
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
  });

  test("R3: validation finishing after remove() cannot resurrect the token", async () => {
    const { credentials, settings } = setup();
    const config: ProviderConfig = { enabled: true };
    let releaseValidation!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseValidation = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const adapter = new UpstoxAdapter({
      credentials, settings, config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retry: false,
      fetchImpl: async () => {
        markEntered();
        await gate; // pause network validation mid-flight
        return validResponse();
      }
    });
    const saving = adapter.setToken("candidate-token", "2027-06-01T00:00:00.000Z");
    await entered;
    const removing = adapter.remove(); // bumps generation, awaits the in-flight save
    releaseValidation(); // validation finishes after invalidation -> save must refuse
    await removing;
    await expect(saving).rejects.toThrow(/changed while validating/);
    expect(await credentials.get("UPSTOX", "analytics_token")).toBeNull();
    expect(await settings.get("upstox.tokenExpiresAt")).toBeNull();
  });

  test("R3: commit finishing after remove() cannot resurrect the token (in-flight save awaited)", async () => {
    const { credentials, settings } = setup();
    const config: ProviderConfig = { enabled: true };
    let releaseCommit!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let pauseCommit = false;
    const wrappedCredentials = {
      get: (...args: Parameters<typeof credentials.get>) => credentials.get(...args),
      set: async (...args: Parameters<typeof credentials.set>) => {
        if (pauseCommit) {
          markEntered();
          await gate; // pause inside the commit, past the generation check
        }
        return credentials.set(...args);
      },
      delete: (...args: Parameters<typeof credentials.delete>) => credentials.delete(...args),
      status: () => credentials.status(),
      reset: () => credentials.reset()
    };
    const adapter = new UpstoxAdapter({
      credentials: wrappedCredentials, settings, config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retry: false,
      fetchImpl: async () => validResponse()
    });
    pauseCommit = true;
    const saving = adapter.setToken("candidate-token", "2027-06-01T00:00:00.000Z");
    await entered; // commit paused inside credentials.set
    const removing = adapter.remove(); // bumps generation, awaits the in-flight save
    releaseCommit();
    await expect(saving).rejects.toThrow(/changed while saving/);
    await removing;
    pauseCommit = false;
    expect(await credentials.get("UPSTOX", "analytics_token")).toBeNull();
    expect(await settings.get("upstox.tokenExpiresAt")).toBeNull();
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
  });

  test("R3-followup: validation finishing after remove() cannot restore AUTHENTICATED", async () => {
    const { credentials, settings } = setup();
    const config: ProviderConfig = { enabled: true };
    await credentials.set("UPSTOX", "analytics_token", "stored-token");
    let releaseValidation!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseValidation = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const adapter = new UpstoxAdapter({
      credentials, settings, config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retry: false,
      fetchImpl: async () => {
        markEntered();
        await gate;
        return validResponse();
      }
    });
    const validating = adapter.validate();
    await entered;
    const removing = adapter.remove();
    releaseValidation();
    await validating;
    await removing;
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
    expect(await credentials.get("UPSTOX", "analytics_token")).toBeNull();
  });

  test("Phase B: validation 403 is a permission error, never EXPIRED", async () => {
    const { adapter, credentials } = setup();
    await credentials.set("UPSTOX", "analytics_token", "stored-token");
    (adapter as unknown as { fetchImpl: unknown }).fetchImpl = async () =>
      new Response(JSON.stringify({ status: "error", errors: [{ errorCode: "UDAPI100050", message: "forbidden" }] }), { status: 403 });
    const status = await adapter.validate();
    expect(status.authState).toBe("ERROR");
    expect(status.error).toContain("403");
  });

  test("Phase B: past expiry date is rejected before validation", async () => {
    const { adapter } = setup();
    await expect(adapter.setToken("token", "2020-01-01T00:00:00.000Z")).rejects.toThrow(/expiry is in the past/);
  });

  test("R3: setToken refused while remove() is in progress", async () => {
    const { adapter } = setup();
    const removing = adapter.remove();
    await expect(adapter.setToken("token")).rejects.toThrow(/being removed/);
    await removing;
  });

  test("P3-1: reset holds the gate across cleanup+wipe; setToken refused mid-reset, fresh token after", async () => {
    const { credentials, settings } = setup();
    const config: ProviderConfig = { enabled: true };
    let releaseCleanup!: () => void;
    let markEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let pauseCleanup = false;
    const wrappedSettings = {
      get: (...args: Parameters<typeof settings.get>) => settings.get(...args),
      set: (...args: Parameters<typeof settings.set>) => settings.set(...args),
      delete: async (...args: Parameters<typeof settings.delete>) => {
        if (pauseCleanup) {
          markEntered();
          await gate; // pause inside reset cleanup, gate held by withLocalReset + resetLocalState
        }
        return settings.delete(...args);
      },
      all: (...args: Parameters<typeof settings.all>) => settings.all(...args)
    };
    const adapter = new UpstoxAdapter({
      credentials, settings: wrappedSettings, config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retry: false,
      fetchImpl: async () => validResponse()
    });
    await adapter.setToken("old-token", "2027-06-01T00:00:00.000Z");
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("old-token");
    pauseCleanup = true;
    const resetting = adapter.withLocalReset(async () => {
      await adapter.resetLocalState();
      await credentials.reset();
    });
    await entered; // reset paused inside cleanup; gate count 2
    await expect(adapter.setToken("candidate-token")).rejects.toThrow(/being removed/);
    releaseCleanup();
    await resetting;
    pauseCleanup = false;
    // Wipe landed; the refused attempt wrote nothing after it.
    expect(await credentials.get("UPSTOX", "analytics_token")).toBeNull();
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
    expect(adapter.getStatus().expiresAt).toBeNull();
    // Re-admission: gate count back to 0, fresh token accepted.
    await adapter.setToken("fresh-token", "2027-06-01T00:00:00.000Z");
    expect(await credentials.get("UPSTOX", "analytics_token")).toBe("fresh-token");
    expect(adapter.getStatus().authState).toBe("AUTHENTICATED");
  });

  test("P3-2: cleanup failure still resets status and propagates the error", async () => {
    const { credentials, settings } = setup();
    const config: ProviderConfig = { enabled: true };
    let failDelete = false;
    const wrappedSettings = {
      get: (...args: Parameters<typeof settings.get>) => settings.get(...args),
      set: (...args: Parameters<typeof settings.set>) => settings.set(...args),
      delete: async (...args: Parameters<typeof settings.delete>) => {
        if (failDelete) throw new Error("forced cleanup failure");
        return settings.delete(...args);
      },
      all: (...args: Parameters<typeof settings.all>) => settings.all(...args)
    };
    const adapter = new UpstoxAdapter({
      credentials, settings: wrappedSettings, config,
      now: () => new Date("2026-11-16T10:00:00.000Z"),
      retry: false,
      fetchImpl: async () => validResponse()
    });
    await adapter.setToken("token", "2027-06-01T00:00:00.000Z");
    expect(adapter.getStatus().authState).toBe("AUTHENTICATED");
    failDelete = true;
    await expect(adapter.resetLocalState()).rejects.toThrow(/forced cleanup failure/);
    // Status cleared despite the cleanup error; gate reopened (finally).
    expect(adapter.getStatus().authState).toBe("AUTH_REQUIRED");
    expect(adapter.getStatus().expiresAt).toBeNull();
    failDelete = false;
    await adapter.setToken("fresh-token");
    expect(adapter.getStatus().authState).toBe("AUTHENTICATED");
  });
});

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resetConfigCache } from "../packages/config/src/index";
import { defaultMigrationsFolder, openDatabase, runMigrations } from "../packages/database/src/index";
import { createApp } from "../apps/api/src/app";
import { createLogger } from "../apps/api/src/lib/logger";
import { closeDatabaseHandle, removeTempDir } from "./helpers/fs-cleanup";

function createWebDistFixture(baseDir: string): { distDir: string; assetPath: string } {
  const distDir = join(baseDir, "dist");
  const assetsDir = join(distDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const assetPath = "/assets/app-test.js";
  writeFileSync(join(assetsDir, "app-test.js"), "console.log('markethub-test-asset');\n", "utf8");
  writeFileSync(
    join(distDir, "index.html"),
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>MarketHubTS Test</title></head><body><div id=\"root\"></div><script type=\"module\" src=\"/assets/app-test.js\"></script></body></html>",
    "utf8"
  );
  return { distDir, assetPath };
}

function makeDeps(env: "development" | "test", webDistDir?: string) {
  resetConfigCache();
  const dir = mkdtempSync(join(tmpdir(), "markethub-single-port-"));
  const dbPath = join(dir, "test.sqlite");
  const config = loadConfig({ env: { MARKETHUB_ENV: env, MARKETHUB_DB_PATH: dbPath, MARKETHUB_PORT: "3997" } });
  const db = openDatabase({ dbPath });
  runMigrations(db.db, { migrationsFolder: defaultMigrationsFolder, sqlite: db.sqlite });
  const deps = { config, db, logger: createLogger("error"), startedAt: Date.now(), ...(webDistDir ? { webDistDir } : {}) };
  const cleanup = () => {
    closeDatabaseHandle(db);
    removeTempDir(dir);
  };
  return { deps, dir, cleanup };
}

describe("single-port serving", () => {
  test("serves built frontend in development without setting env to production", async () => {
    const { deps, dir, cleanup } = makeDeps("development");
    try {
      const { distDir, assetPath } = createWebDistFixture(dir);
      const app = createApp({ ...deps, webDistDir: distDir });

      const root = await app.request("/");
      expect(root.status).toBe(200);
      const html = await root.text();
      expect(root.headers.get("content-type") ?? "").toContain("text/html");
      expect(html).toContain("<div id=\"root\">");

      const asset = await app.request(assetPath);
      expect(asset.status).toBe(200);
      const assetType = asset.headers.get("content-type") ?? "";
      expect(assetType.includes("javascript") || assetType.includes("text/plain")).toBe(true);

      const health = await app.request("/health");
      expect(health.status).toBe(200);
      const status = await app.request("/api/status");
      expect(status.status).toBe(200);
    } finally {
      cleanup();
    }
  });

  test("serves built frontend in test env when dist exists (gate is existsSync, not env)", async () => {
    const { deps, dir, cleanup } = makeDeps("test");
    try {
      const { distDir } = createWebDistFixture(dir);
      const app = createApp({ ...deps, webDistDir: distDir });

      const root = await app.request("/");
      expect(root.status).toBe(200);
      const html = await root.text();
      expect(root.headers.get("content-type") ?? "").toContain("text/html");
      expect(html).toContain("<div id=\"root\">");
    } finally {
      cleanup();
    }
  });

  test("/mcp is not intercepted by the SPA fallback", async () => {
    const { deps, dir, cleanup } = makeDeps("development");
    try {
      const { distDir } = createWebDistFixture(dir);
      const app = createApp({ ...deps, webDistDir: distDir });

      const res = await app.request("/mcp");
      const body = await res.text();
      expect(body).not.toContain("<div id=\"root\">");
      expect(res.headers.get("content-type") ?? "").not.toContain("text/html");
    } finally {
      cleanup();
    }
  });

  test("returns JSON root fallback when dist is absent", async () => {
    const { deps, dir, cleanup } = makeDeps("development");
    try {
      const missingDist = join(dir, "missing-dist");
      const app = createApp({ ...deps, webDistDir: missingDist });

      const root = await app.request("/");
      expect(root.status).toBe(200);
      const json = await root.json();
      expect(json.name).toBe("MarketHubTS API");
      expect(json.health).toBe("/health");
    } finally {
      cleanup();
    }
  });
});

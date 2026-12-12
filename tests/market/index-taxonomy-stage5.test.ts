/**
 * Stage 5 — SQL catalogue search by index family + WebUI integration
 * (CATALOG_COMPLETENESS_PLAN WP4 "Search API contract" / "Configuration
 * principle").
 *
 * Temp databases only. Covers: family filter applied in SQL before
 * pagination/lookahead, UNKNOWN = NULL taxonomy link, API validation and
 * category normalization, family label returned with no internal taxonomy
 * id in any response, web client query/gate behavior, and subscription
 * selection reuse (existing SubscriptionRepository, no competing system).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "../../apps/web/node_modules/react";
import { renderToStaticMarkup } from "../../apps/web/node_modules/react-dom/server";
import { Hono } from "../../apps/api/node_modules/hono";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCatalogRoutes } from "../../apps/api/src/catalog-routes";
import { SubscriptionPanel, mergeSelectionsWithInstruments } from "../../apps/web/src/components/SubscriptionPanel";
import { useLiveStore } from "../../apps/web/src/store/live-store";
import {
  buildCatalogQuery, hasCatalogSearchGate, searchInstruments as searchCatalog
} from "../../apps/web/src/lib/catalog";
import {
  openDatabase, SqliteCatalogRepository, SqliteSubscriptionRepository
} from "../../packages/database/src/index";
import type { CanonicalInstrument } from "../../packages/contracts/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = "2026-12-10T10:00:00.000Z";
const dirs: string[] = [];
const handles: Array<{ close: () => void } | null> = [];
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  useLiveStore.getState().reset();
  while (handles.length) { try { closeDatabaseHandle(handles.pop() ?? undefined); } catch {} }
  while (dirs.length) { try { removeTempDir(dirs.pop()!); } catch {} }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "markethub-stage5-"));
  dirs.push(dir);
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
  handles.push(handle);
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  return { dir, handle, sql: handle.sqlite, repo };
}

function seedTaxonomy(sql: ReturnType<typeof setup>["sql"]): void {
  const rows: Array<[string, string]> = [
    ["idx-broad", "BROAD_MARKET"],
    ["idx-sector", "SECTORAL"],
    ["idx-theme", "THEMATIC"]
  ];
  for (const [taxonomyId, family] of rows) {
    sql.query(
      "INSERT INTO index_taxonomy (taxonomy_id, official_name, official_aliases_json, family, asset_scope, source_url, verified_at) VALUES (?, ?, NULL, ?, 'EQUITY', 'https://example.test/taxonomy', '2026-12-09')"
    ).run(taxonomyId, `${taxonomyId} official`, family);
  }
}

function instrument(id: string, symbol: string, category: "INDEX" | "EQUITY" = "INDEX"): CanonicalInstrument {
  return {
    canonicalId: id,
    identityKey: `v1|NSE|${category}|${category}|CODE:${symbol}`,
    identityVersion: 1,
    exchange: "NSE",
    segment: category,
    marketType: category === "INDEX" ? "INDEX" : "CASH",
    instrumentCategory: category,
    canonicalSymbol: symbol,
    displayName: `${symbol} Index`,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE",
    createdAt: NOW,
    updatedAt: NOW
  } as CanonicalInstrument;
}

/**
 * Interleaved ids so a post-filtered page would be visibly short:
 * BROAD, SECTORAL, BROAD, UNKNOWN, SECTORAL, BROAD, UNKNOWN, EQUITY(no link).
 */
async function seedCatalog(repo: SqliteCatalogRepository, sql?: ReturnType<typeof setup>["sql"]): Promise<void> {
  const rows: Array<{ inst: CanonicalInstrument; taxonomyId: string | null }> = [
    { inst: instrument("id-01", "BROADONE"), taxonomyId: "idx-broad" },
    { inst: instrument("id-02", "SECTORONE"), taxonomyId: "idx-sector" },
    { inst: instrument("id-03", "BROADTWO"), taxonomyId: "idx-broad" },
    { inst: instrument("id-04", "UNKNOWNONE"), taxonomyId: null },
    { inst: instrument("id-05", "SECTORTWO"), taxonomyId: "idx-sector" },
    { inst: instrument("id-06", "BROADTHREE"), taxonomyId: "idx-broad" },
    { inst: instrument("id-07", "UNKNOWNTWO"), taxonomyId: null },
    { inst: instrument("id-08", "SOMEQUITY", "EQUITY"), taxonomyId: null }
  ];
  await repo.transaction(async (tx) => {
    for (const row of rows) {
      await tx.upsertInstrument(row.inst);
      if (row.taxonomyId) await tx.updateInstrumentTaxonomyLink(row.inst.canonicalId, row.taxonomyId);
    }
  });
  // F2: default search only returns canonicals with a current mapping, so
  // seeded instruments get one current UPSTOX mapping each.
  if (sql) {
    for (const row of rows) {
      sql.query(`INSERT INTO provider_instrument_mappings
        (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, source_meta_json, valid_from, valid_to, created_at, updated_at)
        VALUES ('UPSTOX', ?, ?, 'NSE', ?, ?, 'ACTIVE', '{}', ?, NULL, ?, ?)`).run(
        `NSE_INDEX|${row.inst.canonicalSymbol}`, row.inst.canonicalId,
        row.inst.segment, row.inst.canonicalSymbol, NOW, NOW, NOW);
    }
  }
}

async function seeded() {
  const ctx = setup();
  seedTaxonomy(ctx.sql);
  await seedCatalog(ctx.repo, ctx.sql);
  return ctx;
}

function makeApi(repo: SqliteCatalogRepository) {
  const app = new Hono();
  registerCatalogRoutes(app, { catalog: repo });
  return app;
}

describe("Stage 5 repository: indexFamily filter before pagination", () => {
  test("gate: empty text with no category/family returns []", async () => {
    const { repo } = await seeded();
    expect(await repo.searchInstruments({ text: "", limit: 25 })).toEqual([]);
    expect(await repo.searchInstruments({ text: "   ", limit: 25 })).toEqual([]);
  });

  test("defensive guard: family implies INDEX and rejects a non-INDEX category", async () => {
    const { repo } = await seeded();
    await expect(repo.searchInstruments({ text: "", limit: 25, category: "EQUITY", indexFamily: "BROAD_MARKET" })).rejects.toThrow(
      "indexFamily requires category=INDEX"
    );
    // Family alone is normalized to INDEX, so UNKNOWN can never return equities.
    const rows = await repo.searchInstruments({ text: "", limit: 25, indexFamily: "UNKNOWN" });
    expect(rows.every((i) => i.instrumentCategory === "INDEX")).toBe(true);
  });

  test("family filter with empty text returns complete bounded pages (filter before limit+1)", async () => {
    const { repo } = await seeded();
    const first = await repo.searchInstruments({ text: "", limit: 2, category: "INDEX", indexFamily: "BROAD_MARKET" });
    // limit+1 lookahead over the *filtered* set: all 3 BROAD rows are visible
    // even though non-BROAD rows interleave in canonical_id order.
    expect(first.map((i) => i.canonicalId)).toEqual(["id-01", "id-03", "id-06"]);
    const page1 = first.slice(0, 2);
    expect(page1.map((i) => i.canonicalId)).toEqual(["id-01", "id-03"]);
    const second = await repo.searchInstruments({ text: "", limit: 2, category: "INDEX", indexFamily: "BROAD_MARKET", afterCanonicalId: "id-03" });
    expect(second.map((i) => i.canonicalId)).toEqual(["id-06"]);
    // No duplicates, no missing BROAD rows across pages.
    expect([...page1.map((i) => i.canonicalId), ...second.map((i) => i.canonicalId)]).toEqual(["id-01", "id-03", "id-06"]);
  });

  test("UNKNOWN matches NULL taxonomy link only (within INDEX category)", async () => {
    const { repo } = await seeded();
    const rows = await repo.searchInstruments({ text: "", limit: 25, category: "INDEX", indexFamily: "UNKNOWN" });
    expect(rows.map((i) => i.canonicalId)).toEqual(["id-04", "id-07"]);
    expect(rows.every((i) => i.indexFamily === "UNKNOWN")).toBe(true);
  });

  test("family + text combine; family label returned, taxonomy id never present", async () => {
    const { repo } = await seeded();
    const rows = await repo.searchInstruments({ text: "broad", limit: 25, indexFamily: "BROAD_MARKET" });
    expect(rows.map((i) => i.canonicalId)).toEqual(["id-01", "id-03", "id-06"]);
    for (const row of rows) {
      expect(row.indexFamily).toBe("BROAD_MARKET");
      expect("indexTaxonomyId" in row).toBe(false);
      expect(JSON.stringify(row)).not.toContain("idx-broad");
      expect(JSON.stringify(row)).not.toContain("index_taxonomy_id");
    }
    const sector = await repo.searchInstruments({ text: "SECTORONE", limit: 25 });
    expect(sector).toHaveLength(1);
    expect(sector[0]!.indexFamily).toBe("SECTORAL");
  });

  test("existing category-only and text-only searches still work", async () => {
    const { repo } = await seeded();
    const byCategory = await repo.searchInstruments({ text: "", limit: 25, category: "INDEX" });
    expect(byCategory.map((i) => i.canonicalId)).toEqual(["id-01", "id-02", "id-03", "id-04", "id-05", "id-06", "id-07"]);
    const byText = await repo.searchInstruments({ text: "UNKNOWNONE", limit: 25 });
    expect(byText.map((i) => i.canonicalId)).toEqual(["id-04"]);
    expect(byText[0]!.indexFamily).toBe("UNKNOWN");
  });
});

describe("Stage 5 API route: validation, normalization, no taxonomy id", () => {
  test("indexFamily without category normalizes to INDEX and returns labels only", async () => {
    const { repo } = await seeded();
    const res = await makeApi(repo).request("/api/catalog/search?indexFamily=BROAD_MARKET&limit=25");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("idx-broad");
    expect(body).not.toContain("index_taxonomy_id");
    expect(body).not.toContain("indexTaxonomyId");
    const json = JSON.parse(body) as { instruments: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(json.instruments.map((i) => i.canonicalId)).toEqual(["id-01", "id-03", "id-06"]);
    expect(json.instruments.every((i) => i.indexFamily === "BROAD_MARKET")).toBe(true);
    expect(json.nextCursor).toBeNull();
  });

  test("indexFamily=UNKNOWN returns only unlinked INDEX instruments", async () => {
    const { repo } = await seeded();
    const res = await makeApi(repo).request("/api/catalog/search?indexFamily=UNKNOWN");
    expect(res.status).toBe(200);
    const json = await res.json() as { instruments: Array<{ canonicalId: string; indexFamily?: string }> };
    expect(json.instruments.map((i) => i.canonicalId)).toEqual(["id-04", "id-07"]);
    expect(json.instruments.every((i) => i.indexFamily === "UNKNOWN")).toBe(true);
  });

  test("explicit INDEX category with family is accepted; pagination is complete", async () => {
    const { repo } = await seeded();
    const app = makeApi(repo);
    const page1Res = await app.request("/api/catalog/search?indexFamily=BROAD_MARKET&category=INDEX&limit=1");
    expect(page1Res.status).toBe(200);
    const page1 = await page1Res.json() as { instruments: Array<{ canonicalId: string }>; nextCursor: string | null };
    expect(page1.instruments.map((i) => i.canonicalId)).toEqual(["id-01"]);
    expect(page1.nextCursor).toBe("id-01");
    const page2Res = await app.request(`/api/catalog/search?indexFamily=BROAD_MARKET&category=INDEX&limit=1&cursor=${page1.nextCursor}`);
    const page2 = await page2Res.json() as { instruments: Array<{ canonicalId: string }>; nextCursor: string | null };
    expect(page2.instruments.map((i) => i.canonicalId)).toEqual(["id-03"]);
    expect(page2.nextCursor).toBe("id-03");
    const page3Res = await app.request(`/api/catalog/search?indexFamily=BROAD_MARKET&category=INDEX&limit=1&cursor=${page2.nextCursor}`);
    const page3 = await page3Res.json() as { instruments: Array<{ canonicalId: string }>; nextCursor: string | null };
    expect(page3.instruments.map((i) => i.canonicalId)).toEqual(["id-06"]);
    expect(page3.nextCursor).toBeNull();
  });

  test("400 combinations: non-INDEX category with family, invalid family, empty gate", async () => {
    const { repo } = await seeded();
    const app = makeApi(repo);
    expect((await app.request("/api/catalog/search?indexFamily=BROAD_MARKET&category=EQUITY")).status).toBe(400);
    expect((await app.request("/api/catalog/search?indexFamily=BROAD_MARKET&category=INDEX_FUTURE")).status).toBe(400);
    expect((await app.request("/api/catalog/search?indexFamily=NOPE")).status).toBe(400);
    expect((await app.request("/api/catalog/search?indexFamily=broad_market")).status).toBe(400);
    expect((await app.request("/api/catalog/search?indexFamily=")).status).toBe(400);
    expect((await app.request("/api/catalog/search?text=")).status).toBe(400);
    expect((await app.request("/api/catalog/search")).status).toBe(400);
  });

  test("existing validation still applies with a family present", async () => {
    const { repo } = await seeded();
    const app = makeApi(repo);
    expect((await app.request("/api/catalog/search?indexFamily=BROAD_MARKET&limit=0")).status).toBe(400);
    expect((await app.request("/api/catalog/search?indexFamily=BROAD_MARKET&limit=101")).status).toBe(400);
    expect((await app.request("/api/catalog/search?indexFamily=BROAD_MARKET&limit=abc")).status).toBe(400);
    expect((await app.request("/api/catalog/search?indexFamily=BROAD_MARKET&cursor=%20%20")).status).toBe(400);
    expect((await app.request("/api/catalog/search?category=NOPE")).status).toBe(400);
    // Category alone (existing gate) still succeeds with empty text.
    const ok = await app.request("/api/catalog/search?category=EQUITY");
    expect(ok.status).toBe(200);
    const json = await ok.json() as { instruments: Array<{ canonicalId: string }> };
    expect(json.instruments.map((i) => i.canonicalId)).toEqual(["id-08"]);
  });
});

describe("Stage 5 web client: query builder and gate", () => {
  test("buildCatalogQuery passes indexFamily/category and omits them when absent", () => {
    const withFamily = new URLSearchParams(buildCatalogQuery({ text: "", indexFamily: "SECTORAL" }));
    expect(withFamily.get("indexFamily")).toBe("SECTORAL");
    expect(withFamily.get("text")).toBe("");
    const plain = new URLSearchParams(buildCatalogQuery({ text: "sbin" }));
    expect(plain.get("indexFamily")).toBeNull();
    expect(plain.get("category")).toBeNull();
    const withCategory = new URLSearchParams(buildCatalogQuery({ text: "", category: "INDEX", indexFamily: "UNKNOWN", cursor: "id-1" }));
    expect(withCategory.get("category")).toBe("INDEX");
    expect(withCategory.get("indexFamily")).toBe("UNKNOWN");
    expect(withCategory.get("cursor")).toBe("id-1");
  });

  test("gate: text OR category OR indexFamily", () => {
    expect(hasCatalogSearchGate({ text: "  " })).toBe(false);
    expect(hasCatalogSearchGate({ text: "", indexFamily: "BROAD_MARKET" })).toBe(true);
    expect(hasCatalogSearchGate({ text: "", category: "INDEX" })).toBe(true);
    expect(hasCatalogSearchGate({ text: "x" })).toBe(true);
  });

  test("empty text with a family issues a request; empty text alone does not", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ instruments: [], nextCursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    await searchCatalog({ text: "", indexFamily: "THEMATIC" });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("indexFamily=THEMATIC");
    const none = await searchCatalog({ text: "   " });
    expect(urls).toHaveLength(1); // unchanged: no request issued
    expect(none).toEqual({ instruments: [], nextCursor: null });
  });

  test("family label survives parsing and a leaked taxonomy id is stripped", async () => {
    const row = {
      ...instrument("id-01", "BROADONE"),
      indexFamily: "BROAD_MARKET",
      indexTaxonomyId: "idx-broad",
      index_taxonomy_id: "idx-broad"
    };
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ instruments: [row], nextCursor: null }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;
    const page = await searchCatalog({ text: "", indexFamily: "BROAD_MARKET" });
    expect(page.instruments[0]!.indexFamily).toBe("BROAD_MARKET");
    expect("indexTaxonomyId" in page.instruments[0]!).toBe(false);
    expect(JSON.stringify(page.instruments[0])).not.toContain("idx-broad");
  });
});

describe("Stage 5 subscription selection reuse (no competing system)", () => {
  test("mergeSelectionsWithInstruments dedupes, preserves existing flags, appends enabled", () => {
    const existing = [
      { canonicalId: "id-01", enabled: false },
      { canonicalId: "id-02", enabled: true }
    ];
    const merged = mergeSelectionsWithInstruments(existing, [
      { canonicalId: "id-02" },
      { canonicalId: "id-03" },
      { canonicalId: "id-03" },
      { canonicalId: "  " },
      { canonicalId: "id-04" }
    ]);
    expect(merged).toEqual([
      { canonicalId: "id-01", enabled: false },
      { canonicalId: "id-02", enabled: true },
      { canonicalId: "id-03", enabled: true },
      { canonicalId: "id-04", enabled: true }
    ]);
  });

  test("bulk selection persists through the existing SubscriptionRepository", async () => {
    const { handle } = await seeded();
    const subs = new SqliteSubscriptionRepository(handle.db, handle.sqlite);
    await subs.replace([{ canonicalId: "id-01", enabled: true }]);
    const before = await subs.load();
    const merged = mergeSelectionsWithInstruments(before.selections, [
      { canonicalId: "id-03" }, { canonicalId: "id-06" }, { canonicalId: "id-01" }
    ]);
    const generation = await subs.replace(merged);
    const after = await subs.load();
    expect(after.generation).toBe(generation);
    expect(after.generation).toBeGreaterThan(before.generation);
    expect(after.selections).toEqual([
      { canonicalId: "id-01", enabled: true },
      { canonicalId: "id-03", enabled: true },
      { canonicalId: "id-06", enabled: true }
    ]);
  });

  test("panel renders family-filtered catalogue browsing with distinct concepts", () => {
    const html = renderToStaticMarkup(createElement(SubscriptionPanel, {}) as never);
    expect(html).toContain("browse-family-select");
    expect(html).toContain("BROAD_MARKET");
    expect(html).toContain("SECTORAL");
    expect(html).toContain("UNKNOWN");
    expect(html).toContain("Add all loaded");
    expect(html).toContain("Catalogue availability");
    expect(html).toContain("provider subscription");
    // Existing picker-based single selection is retained.
    expect(html).toContain("picker-value");
  });
});

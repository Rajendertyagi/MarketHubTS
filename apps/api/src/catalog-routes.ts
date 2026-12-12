import type { Hono } from "hono";
import { apiErrorSchema, canonicalInstrumentSchema, indexFamilySchema, instrumentCategorySchema, type IndexFamily } from "@markethub/contracts";
import type { CatalogRepository } from "@markethub/market-core";

export interface CatalogRouteDependencies {
  catalog: CatalogRepository;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) return null;
  return value;
}

/**
 * Read-only bounded catalog search. Safe for LAN clients — no isLocalPeer guard
 * and no authentication, consistent with the existing read-only API routes.
 *
 * Stage 5 family filter: optional validated `indexFamily` (contract enum).
 * Gate is `text OR category OR indexFamily`. When `indexFamily` is present
 * and `category` is omitted, the category normalizes to `INDEX`;
 * `indexFamily` with any non-`INDEX` category is a 400. Responses carry the
 * `indexFamily` label only — the internal `index_taxonomy_id` is never
 * serialized (the repository never selects it into the result shape, and the
 * canonical schema has no such field).
 *
 * F2 search visibility: optional `includeUnmapped` (strictly "true"/"1"
 * for true, "false"/"0" for false, anything else is a 400 — following this
 * file's strict param validation). Absent means false: canonicals with no
 * current provider mapping are excluded by default.
 */
export function registerCatalogRoutes(app: Hono, deps: CatalogRouteDependencies): void {
  app.get("/api/catalog/search", async (c) => {
    const text = (c.req.query("text") ?? "").trim();
    const category = c.req.query("category")?.trim();
    const indexFamily = c.req.query("indexFamily")?.trim();
    const CATEGORIES: readonly string[] = instrumentCategorySchema.options;
    if (category !== undefined && !CATEGORIES.includes(category)) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: `category must be one of ${CATEGORIES.join(", ")}` }), 400);
    }
    const FAMILIES: readonly string[] = indexFamilySchema.options;
    if (indexFamily !== undefined && !FAMILIES.includes(indexFamily)) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: `indexFamily must be one of ${FAMILIES.join(", ")}` }), 400);
    }
    // Family/category combination: omitted category normalizes to INDEX;
    // any other explicit category with a family is rejected.
    let effectiveCategory = category;
    if (indexFamily !== undefined) {
      if (category === undefined) {
        effectiveCategory = "INDEX";
      } else if (category !== "INDEX") {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "indexFamily requires category INDEX (or omit category)" }), 400);
      }
    }
    if (!text && !effectiveCategory && !indexFamily) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "text must be a non-empty query (or provide category or indexFamily)" }), 400);
    }
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: `limit must be an integer between 1 and ${MAX_LIMIT}` }), 400);
    }
    const cursor = c.req.query("cursor");
    if (cursor !== undefined && !/^\S+$/.test(cursor)) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "cursor must be a non-empty token" }), 400);
    }
    const includeUnmappedRaw = c.req.query("includeUnmapped");
    let includeUnmapped = false;
    if (includeUnmappedRaw !== undefined) {
      if (includeUnmappedRaw === "true" || includeUnmappedRaw === "1") {
        includeUnmapped = true;
      } else if (includeUnmappedRaw === "false" || includeUnmappedRaw === "0") {
        includeUnmapped = false;
      } else {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: 'includeUnmapped must be "true", "1", "false" or "0"' }), 400);
      }
    }

    // The repository fetches limit + 1 rows; discard the lookahead row and
    // derive nextCursor from the last returned record only when it exists.
    const rows = await deps.catalog.searchInstruments({
      text,
      limit,
      ...(cursor !== undefined ? { afterCanonicalId: cursor } : {}),
      ...(effectiveCategory ? { category: effectiveCategory } : {}),
      ...(indexFamily !== undefined ? { indexFamily: indexFamily as IndexFamily } : {}),
      ...(includeUnmapped ? { includeUnmapped: true } : {})
    });
    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit && page.length > 0
      ? page[page.length - 1]!.canonicalId
      : null;

    return c.json({
      instruments: page.map((instrument) => canonicalInstrumentSchema.parse(instrument)),
      nextCursor
    });
  });
}

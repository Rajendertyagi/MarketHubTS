import { createTaxonomySnapshot, type TaxonomySnapshot } from "@markethub/market-core";
import type { MarketHubDb } from "./index";
import { indexTaxonomy, indexTaxonomyAlias } from "./schema";

/**
 * Read-only taxonomy snapshot loader (WP4 Stage 3). Loads `index_taxonomy`
 * and every `index_taxonomy_alias` row (including `NSE_FEED` reference rows,
 * which the snapshot hash covers) into the in-memory resolver snapshot.
 * Performs no writes; the caller injects the resulting resolver into the
 * provider pipeline. Snapshot-load failure is the caller's degradation path
 * (no resolver, no evidence, ineligible run) — never an importer error.
 */
export function loadTaxonomySnapshot(db: MarketHubDb): TaxonomySnapshot {
  const taxonomyRows = db.select().from(indexTaxonomy).all();
  const aliasRows = db.select().from(indexTaxonomyAlias).all();
  return createTaxonomySnapshot(
    taxonomyRows.map((r) => ({ taxonomyId: r.taxonomyId, family: r.family, assetScope: r.assetScope })),
    aliasRows.map((r) => ({
      taxonomyId: r.taxonomyId,
      provider: r.provider,
      sourceField: r.sourceField,
      exchange: r.exchange,
      providerSegment: r.providerSegment,
      normalizedAlias: r.normalizedAlias
    }))
  );
}

export { computeTaxonomySnapshotHash } from "@markethub/market-core";

import type { CatalogWriteGuard, ProviderDataCacheEntry, WritePriority } from "@markethub/contracts";
import { providerDataCacheEntrySchema } from "@markethub/contracts";
import { and, eq } from "drizzle-orm";
import type { Database } from "bun:sqlite";
import { providerDataCache } from "../schema";
import type { MarketHubDb } from "../index";

/**
 * Latest validated provider result per normalized request
 * (DATA_LAYER_UPGRADE_PLAN §7, P1). The repository stores raw JSON; the
 * caller validates payloads against its typed schema and checks
 * `schemaVersion`/`expiresAtMs` before trusting a row (a schema-version
 * mismatch invalidates the cache safely).
 */
export class ProviderDataCacheRepository {
  constructor(
    private readonly db: MarketHubDb,
    private readonly sqlite: Database,
    private readonly guard?: CatalogWriteGuard
  ) {}

  get(input: { provider: string; kind: string; subjectKey: string; paramsKey: string }): ProviderDataCacheEntry | null {
    const row = this.db.select().from(providerDataCache).where(and(
      eq(providerDataCache.provider, input.provider),
      eq(providerDataCache.kind, input.kind),
      eq(providerDataCache.subjectKey, input.subjectKey),
      eq(providerDataCache.paramsKey, input.paramsKey)
    )).get();
    return row ? providerDataCacheEntrySchema.parse(row) : null;
  }

  /** Returns false only when a background write was skipped because the permit was busy. */
  put(entry: ProviderDataCacheEntry, priority: WritePriority = "I"): boolean {
    if (this.guard?.assertWritable(priority) === "SKIP") return false;
    const row = providerDataCacheEntrySchema.parse(entry);
    this.db.insert(providerDataCache).values(row).onConflictDoUpdate({
      target: [providerDataCache.provider, providerDataCache.kind, providerDataCache.subjectKey, providerDataCache.paramsKey],
      set: {
        schemaVersion: row.schemaVersion,
        payloadJson: row.payloadJson,
        observedAtMs: row.observedAtMs,
        fetchedAtMs: row.fetchedAtMs,
        expiresAtMs: row.expiresAtMs
      }
    }).run();
    return true;
  }

  deleteExpired(nowMs: number): number {
    const result = this.sqlite.query("DELETE FROM provider_data_cache WHERE expires_at_ms < ?").run(nowMs) as { changes: number };
    return result.changes;
  }
}

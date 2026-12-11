import type { Database } from "bun:sqlite";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { CanonicalInstrument } from "@markethub/contracts";
import {
  buildUpstoxImport,
  generateExpiryRetirementDescriptor,
  type ExpiryRetirementGenerationResult,
  type StoredMappingWithId
} from "@markethub/market-core";
import type { MarketHubDb } from "./index";
import { SqliteCatalogRepository } from "./repositories/catalog";
import { rowToMapping } from "./repositories/catalog-mappers";
import { providerInstrumentMappings } from "./schema";

/**
 * Database-bound half of the reviewed expiry-retirement descriptor flow
 * (EXPIRY_MAPPING_RETIREMENT_PLAN WP2) — retained as a bootstrap/oracle.
 * Generation is read-only: it builds the master import in memory, reads
 * stored current mappings (with database row ids) and old instruments,
 * and derives the reviewed retirement rows. It never writes mappings or
 * canonicals; applying a retirement happens only inside the refresh
 * apply transaction under the deterministic rule (plan §9, see
 * TxRepo.retireMapping), never from a descriptor file.
 */

export class ExpiryRetirementGenerationError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join("; ")}`);
    this.name = "ExpiryRetirementGenerationError";
    this.code = code;
    this.errors = errors;
  }
}

/**
 * Fail-closed schema precondition for the generator command: the tables
 * generation reads must exist. The command never applies migrations.
 */
export function assertExpiryRetirementTablesPresent(sqlite: Database): void {
  const required = ["provider_instrument_mappings", "canonical_instruments", "derivative_contracts"];
  const missing = required.filter(
    (t) => !sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(t)
  );
  if (missing.length > 0) {
    throw new ExpiryRetirementGenerationError("SCHEMA_NOT_READY", [
      `required table(s) missing: ${missing.join(", ")}. Run "bun run db:migrate" first - the expiry-retirement generator never applies migrations.`
    ]);
  }
}

const SQLITE_IN_CHUNK = 900;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size) as T[]);
  return out;
}

/**
 * Read-only descriptor generation against a database handle: builds the
 * master import in memory, reads stored current UPSTOX mappings (with row
 * ids) and old instruments, and derives the reviewed retirement rows.
 * Writes nothing.
 */
export async function generateExpiryRetirementDescriptorFromMaster(
  handle: { db: MarketHubDb; sqlite: Database },
  masterRows: unknown,
  options: {
    generatedAt: string;
    snapshotDate: string;
    masterSha256: string;
    onlyOldMappingIds?: ReadonlySet<number>;
  }
): Promise<ExpiryRetirementGenerationResult> {
  const { db } = handle;
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  const built = buildUpstoxImport(masterRows, {
    now: options.generatedAt,
    sourceObservedAt: options.generatedAt
  });

  const natives = [...new Set(built.batch.mappings.map((m) => m.nativeIdentifier))];
  const storedCurrentByNative = new Map<string, StoredMappingWithId>();
  for (const ids of chunk(natives, SQLITE_IN_CHUNK)) {
    if (ids.length === 0) continue;
    const rows = db
      .select()
      .from(providerInstrumentMappings)
      .where(and(
        eq(providerInstrumentMappings.provider, "UPSTOX"),
        inArray(providerInstrumentMappings.nativeIdentifier, ids as string[]),
        isNull(providerInstrumentMappings.validTo)
      ))
      .all();
    for (const row of rows) {
      storedCurrentByNative.set(row.nativeIdentifier, { id: row.id, mapping: rowToMapping(row) });
    }
  }

  const instrumentsById = new Map<string, CanonicalInstrument>();
  const loadInstrument = async (canonicalId: string): Promise<void> => {
    if (instrumentsById.has(canonicalId)) return;
    const inst = await repo.getInstrumentByCanonicalId(canonicalId);
    if (inst) instrumentsById.set(canonicalId, inst);
  };
  for (const mapping of built.batch.mappings) {
    const stored = storedCurrentByNative.get(mapping.nativeIdentifier);
    if (!stored || stored.mapping.canonicalId === mapping.canonicalId) continue;
    await loadInstrument(stored.mapping.canonicalId);
  }

  return generateExpiryRetirementDescriptor({
    generatedAt: options.generatedAt,
    snapshotDate: options.snapshotDate,
    masterSha256: options.masterSha256,
    masterInstruments: built.batch.instruments,
    masterMappings: built.batch.mappings,
    storedCurrentByNative,
    storedInstrumentsById: instrumentsById,
    ...(options.onlyOldMappingIds ? { onlyOldMappingIds: options.onlyOldMappingIds } : {})
  });
}

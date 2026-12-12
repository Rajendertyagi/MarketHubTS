import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Database } from "bun:sqlite";
import { and, eq, isNull } from "drizzle-orm";
import {
  authorizedMappingTransitionSchema,
  type AuthorizedMappingTransition,
  type CanonicalInstrument,
  type ProviderInstrumentMapping
} from "@markethub/contracts";
import {
  buildUpstoxImport,
  descriptorRowToAuthorizedTransition,
  generateMappingTransitionDescriptor,
  validateMappingTransitionDescriptorRows,
  type MappingTransitionDescriptor,
  type MappingTransitionGenerationResult
} from "@markethub/market-core";
import type { MarketHubDb } from "./index";
import { SqliteCatalogRepository } from "./repositories/catalog";
import { appMeta, providerInstrumentMappings, providerMappingTransitions } from "./schema";

/**
 * Database-bound half of the reviewed mapping-transition descriptor flow
 * (UPSTOX_MAPPING_TRANSITION_PLAN WP2/WP3). Applying a descriptor inserts
 * rows into `provider_mapping_transitions` ONLY — it never edits
 * `provider_instrument_mappings` or `canonical_instruments`; the refresh
 * apply path consumes pending rows and moves mappings inside its own
 * transaction. Provenance (version, checksum, source, applied_at, result)
 * is recorded in `app_meta` in the same transaction.
 */

export const MAPPING_TRANSITION_META_KEYS = {
  version: "mapping_transitions_version",
  checksum: "mapping_transitions_checksum",
  source: "mapping_transitions_source",
  appliedAt: "mapping_transitions_applied_at",
  resultJson: "mapping_transitions_result_json"
} as const;

export class MappingTransitionApplyError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join("; ")}`);
    this.name = "MappingTransitionApplyError";
    this.code = code;
    this.errors = errors;
  }
}

export interface MappingTransitionApplyResult {
  mode: "dry-run" | "apply";
  version: number;
  checksum: string;
  provider: string;
  total: number;
  inserted: number;
  wouldInsert: number;
  alreadyPresent: number;
  alreadyConsumed: number;
  appliedAt?: string;
}

export interface MappingTransitionApplyOptions {
  /** False (default) validates and reports only; true writes in one transaction. */
  apply?: boolean;
  now?: Date;
  /** Optional master-derived canonical by native identifier (strongest target check). */
  masterDerivedByNative?: ReadonlyMap<string, string>;
}

interface ExistingTransitionRow {
  transitionId: string;
  evidenceJson: string;
}

function loadExistingTransitions(db: MarketHubDb, provider: string): Map<string, ExistingTransitionRow> {
  const rows = db
    .select()
    .from(providerMappingTransitions)
    .where(eq(providerMappingTransitions.provider, provider))
    .all();
  const out = new Map<string, ExistingTransitionRow>();
  for (const row of rows) {
    out.set(`${row.nativeIdentifier}\u0000${row.transitionId}`, {
      transitionId: row.transitionId,
      evidenceJson: row.evidenceJson
    });
  }
  return out;
}

/**
 * Loads pending transitions for one provider (WP3 refresh consumption):
 * rows in `provider_mapping_transitions` whose native identifier currently
 * maps (current row, valid_to IS NULL) to the transition's old canonical.
 * Consumed transitions stop matching automatically — no consumed flag.
 * Corrupt evidence or duplicate pending rows for one native identifier fail
 * closed (throw) rather than being silently ignored.
 *
 * F1a invariant: IDENTITY_MERGE rows written by repairIndexIdentityMerge
 * can never be selected here — after that merge commits, the current
 * mapping for the native identifier points at the survivor canonical, not
 * the transition's old (retired) canonical, so the join below excludes
 * them. If that invariant were ever broken, selection would fail loud
 * (CORRUPT_TRANSITION_EVIDENCE on schema validation), never silently.
 */
export function loadPendingMappingTransitions(db: MarketHubDb, provider: string): AuthorizedMappingTransition[] {
  const rows = db
    .select({ transition: providerMappingTransitions, mapping: providerInstrumentMappings })
    .from(providerMappingTransitions)
    .innerJoin(
      providerInstrumentMappings,
      and(
        eq(providerInstrumentMappings.provider, providerMappingTransitions.provider),
        eq(providerInstrumentMappings.nativeIdentifier, providerMappingTransitions.nativeIdentifier),
        isNull(providerInstrumentMappings.validTo),
        eq(providerInstrumentMappings.canonicalId, providerMappingTransitions.oldCanonicalId)
      )
    )
    .where(eq(providerMappingTransitions.provider, provider))
    .all();

  const transitions: AuthorizedMappingTransition[] = [];
  const seenNative = new Set<string>();
  for (const row of rows) {
    const nativeIdentifier = row.transition.nativeIdentifier;
    if (seenNative.has(nativeIdentifier)) {
      throw new MappingTransitionApplyError("AMBIGUOUS_PENDING_TRANSITIONS", [
        `multiple pending transitions for native identifier ${nativeIdentifier}`
      ]);
    }
    seenNative.add(nativeIdentifier);
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.transition.evidenceJson);
    } catch {
      throw new MappingTransitionApplyError("CORRUPT_TRANSITION_EVIDENCE", [
        `transition ${row.transition.transitionId} for ${nativeIdentifier} has invalid evidence JSON`
      ]);
    }
    const result = authorizedMappingTransitionSchema.safeParse(parsed);
    if (!result.success) {
      throw new MappingTransitionApplyError("CORRUPT_TRANSITION_EVIDENCE", [
        `transition ${row.transition.transitionId} for ${nativeIdentifier} failed schema validation: ${result.error.message}`
      ]);
    }
    transitions.push(result.data);
  }
  transitions.sort((a, b) => a.nativeIdentifier.localeCompare(b.nativeIdentifier));
  return transitions;
}

/**
 * Validates a reviewed descriptor against current DB state and, with
 * `apply: true`, records its transitions in one transaction. Default is a
 * dry run: validation only, nothing is written. Re-applying an identical
 * descriptor is idempotent (identical rows are skipped, never duplicated),
 * including after a refresh has consumed them.
 */
export async function applyMappingTransitionDescriptor(
  handle: { db: MarketHubDb; sqlite: Database },
  descriptor: MappingTransitionDescriptor,
  options: MappingTransitionApplyOptions = {}
): Promise<MappingTransitionApplyResult> {
  const { db, sqlite } = handle;
  const apply = options.apply ?? false;
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const repo = new SqliteCatalogRepository(db, sqlite);

  const synthesized = descriptor.transitions.map((row) => descriptorRowToAuthorizedTransition(descriptor, row));
  const existing = loadExistingTransitions(db, descriptor.provider);

  const errors: string[] = [];
  const pendingRows: MappingTransitionDescriptor["transitions"] = [];
  let alreadyPresent = 0;
  let alreadyConsumed = 0;

  const activeByNative = new Map<string, ProviderInstrumentMapping>();
  const instrumentsById = new Map<string, CanonicalInstrument>();
  const loadInstrument = async (canonicalId: string): Promise<CanonicalInstrument | null> => {
    const cached = instrumentsById.get(canonicalId);
    if (cached) return cached;
    const inst = await repo.getInstrumentByCanonicalId(canonicalId);
    if (inst) instrumentsById.set(canonicalId, inst);
    return inst;
  };

  for (const [i, row] of descriptor.transitions.entries()) {
    const ctx = `transitions[${i}] (${row.nativeIdentifier})`;
    const transition = synthesized[i]!;
    const existingRow = existing.get(`${row.nativeIdentifier}\u0000${row.transitionId}`);
    let identicalExisting = false;
    if (existingRow) {
      if (existingRow.evidenceJson === JSON.stringify(transition)) {
        identicalExisting = true;
      } else {
        errors.push(`${ctx}: transition ${row.transitionId} already recorded with different evidence`);
      }
    }
    const active = await repo.getCurrentActiveMapping(descriptor.provider, row.nativeIdentifier);
    if (active) activeByNative.set(row.nativeIdentifier, active);

    if (identicalExisting && active?.canonicalId === row.newCanonicalId) {
      alreadyConsumed++;
      continue;
    }
    if (identicalExisting) alreadyPresent++;
    pendingRows.push(row);
    // Preload old instrument + underlying for the pure validator.
    const oldInstrument = await loadInstrument(row.oldCanonicalId);
    if (oldInstrument?.derivative) {
      await loadInstrument(oldInstrument.derivative.underlyingCanonicalId);
    }
  }

  if (pendingRows.length > 0) {
    const subDescriptor: MappingTransitionDescriptor = { ...descriptor, transitions: pendingRows };
    errors.push(...validateMappingTransitionDescriptorRows(subDescriptor, {
      activeByNative,
      instrumentsById,
      ...(options.masterDerivedByNative ? { masterDerivedByNative: options.masterDerivedByNative } : {})
    }));
  }

  if (errors.length > 0) {
    throw new MappingTransitionApplyError("DESCRIPTOR_VALIDATION_FAILED", errors);
  }

  const toInsert = descriptor.transitions.filter((row, i) => {
    const existingRow = existing.get(`${row.nativeIdentifier}\u0000${row.transitionId}`);
    return !existingRow || existingRow.evidenceJson !== JSON.stringify(synthesized[i]!);
  });

  const baseResult: MappingTransitionApplyResult = {
    mode: apply ? "apply" : "dry-run",
    version: descriptor.version,
    checksum: descriptor.checksum,
    provider: descriptor.provider,
    total: descriptor.transitions.length,
    inserted: 0,
    wouldInsert: toInsert.length,
    alreadyPresent,
    alreadyConsumed
  };
  if (!apply) return baseResult;

  const source = descriptor.sourceVersion ?? descriptor.masterUrl ?? descriptor.generatedAt;
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    // Re-check inside the write transaction so a concurrent insert cannot
    // slip a conflicting row past validation.
    const currentExisting = loadExistingTransitions(db, descriptor.provider);
    for (const [i, row] of descriptor.transitions.entries()) {
      const transition = synthesized[i]!;
      const key = `${row.nativeIdentifier}\u0000${row.transitionId}`;
      const found = currentExisting.get(key);
      if (found) {
        if (found.evidenceJson !== JSON.stringify(transition)) {
          throw new MappingTransitionApplyError("DESCRIPTOR_VALIDATION_FAILED", [
            `transitions[${i}] (${row.nativeIdentifier}): transition ${row.transitionId} already recorded with different evidence`
          ]);
        }
        continue;
      }
      db.insert(providerMappingTransitions).values({
        provider: descriptor.provider,
        nativeIdentifier: row.nativeIdentifier,
        transitionId: row.transitionId,
        oldCanonicalId: row.oldCanonicalId,
        newCanonicalId: row.newCanonicalId,
        effectiveAt: row.effectiveAt,
        evidenceJson: JSON.stringify(transition),
        createdAt: nowIso
      }).run();
    }

    const result: MappingTransitionApplyResult = {
      ...baseResult,
      inserted: toInsert.length,
      appliedAt: nowIso
    };
    const upsertMeta = (key: string, value: string) => {
      db.insert(appMeta)
        .values({ key, value, updatedAt: now })
        .onConflictDoUpdate({ target: appMeta.key, set: { value, updatedAt: now } })
        .run();
    };
    upsertMeta(MAPPING_TRANSITION_META_KEYS.version, String(descriptor.version));
    upsertMeta(MAPPING_TRANSITION_META_KEYS.checksum, descriptor.checksum);
    upsertMeta(MAPPING_TRANSITION_META_KEYS.source, source);
    upsertMeta(MAPPING_TRANSITION_META_KEYS.appliedAt, nowIso);
    upsertMeta(MAPPING_TRANSITION_META_KEYS.resultJson, JSON.stringify(result));
    sqlite.exec("COMMIT");
    return result;
  } catch (error) {
    try { sqlite.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

/**
 * Fail-closed schema precondition for the operator commands: the tables this
 * flow touches must exist. Deliberately NOT an exact migration-hash check
 * (the taxonomy seed command's guard): the live database's applied hashes
 * for early migrations predate line-ending normalization of the SQL files,
 * so exact-hash equality rejects a correctly migrated database. Table
 * presence plus transactional validation is the safety property needed here;
 * running migrations remains the separate `db:migrate` step.
 */
export function assertMappingTransitionTablesPresent(sqlite: Database): void {
  const required = ["provider_mapping_transitions", "provider_instrument_mappings", "canonical_instruments", "app_meta"];
  const missing = required.filter(
    (t) => !sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(t)
  );
  if (missing.length > 0) {
    throw new MappingTransitionApplyError("SCHEMA_NOT_READY", [
      `required table(s) missing: ${missing.join(", ")}. Run "bun run db:migrate" first - the mapping-transition commands never apply migrations.`
    ]);
  }
}

/** Loads Upstox master rows from a plain JSON or gzip file (operator tooling). */
export function loadUpstoxMasterRows(masterPath: string): unknown {
  let raw: Buffer;
  try {
    raw = readFileSync(masterPath);
  } catch (error) {
    throw new MappingTransitionApplyError("INVALID_MASTER", [
      `Cannot read Upstox master file "${masterPath}": ${error instanceof Error ? error.message : String(error)}`
    ]);
  }
  const text = masterPath.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new MappingTransitionApplyError("INVALID_MASTER", [
      `Upstox master file "${masterPath}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    ]);
  }
}

/**
 * Read-only descriptor generation against a database handle (plan §3.1):
 * builds the master import in memory, reads stored ACTIVE mappings and
 * instruments, and derives the reviewed transition rows. Writes nothing.
 */
export async function generateMappingTransitionDescriptorFromMaster(
  handle: { db: MarketHubDb; sqlite: Database },
  masterRows: unknown,
  options: {
    generatedAt: string;
    sourceVersion?: string;
    masterUrl?: string;
    basis?: string;
  }
): Promise<MappingTransitionGenerationResult> {
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  const built = buildUpstoxImport(masterRows, {
    now: options.generatedAt,
    ...(options.sourceVersion !== undefined ? { sourceVersion: options.sourceVersion } : {}),
    sourceObservedAt: options.generatedAt
  });

  const natives = [...new Set(built.batch.mappings.map((m) => m.nativeIdentifier))];
  const current = await repo.getCurrentMappingsBulk("UPSTOX", natives);
  const storedActiveByNative = new Map<string, ProviderInstrumentMapping>();
  for (const [native, mapping] of current) {
    if (mapping.status === "ACTIVE") storedActiveByNative.set(native, mapping);
  }

  const instrumentsById = new Map<string, CanonicalInstrument>();
  const loadInstrument = async (canonicalId: string): Promise<void> => {
    if (instrumentsById.has(canonicalId)) return;
    const inst = await repo.getInstrumentByCanonicalId(canonicalId);
    if (inst) instrumentsById.set(canonicalId, inst);
  };
  for (const mapping of built.batch.mappings) {
    const stored = storedActiveByNative.get(mapping.nativeIdentifier);
    if (!stored || stored.canonicalId === mapping.canonicalId) continue;
    await loadInstrument(stored.canonicalId);
    const old = instrumentsById.get(stored.canonicalId);
    if (old?.derivative) await loadInstrument(old.derivative.underlyingCanonicalId);
  }

  return generateMappingTransitionDescriptor({
    provider: "UPSTOX",
    generatedAt: options.generatedAt,
    ...(options.sourceVersion !== undefined ? { sourceVersion: options.sourceVersion } : {}),
    ...(options.masterUrl !== undefined ? { masterUrl: options.masterUrl } : {}),
    ...(options.basis !== undefined ? { basis: options.basis } : {}),
    masterInstruments: built.batch.instruments,
    masterMappings: built.batch.mappings,
    storedActiveByNative,
    storedInstrumentsById: instrumentsById
  });
}

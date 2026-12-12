import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { Database } from "bun:sqlite";
import type {
  AuthorizedMappingTransition,
  CanonicalInstrument,
  CatalogWriteGuard,
  IndexFamily,
  InstrumentAlias,
  InstrumentCategory,
  InstrumentIdentifier,
  ProviderId,
  ProviderInstrumentMapping,
  SyncCompleteness,
  SyncRunStatus
} from "@markethub/contracts";
import { EXPIRY_RETIREMENT_REASON, computeIdentityKey, normalizeAliasValue, normalizeIndexIdentityCode, normalizeScope } from "@markethub/market-core";
import type {
  CatalogRepository,
  CatalogRepositoryTx,
  CatalogSyncRunRecord,
  DerivativeContractRecord,
  LatestEligibleTaxonomyRunQuery,
  MappingWriteContext,
  ProviderMappingReconciliationInput,
  ProviderMappingReconciliationResult,
  RetireMappingInput,
  RetireMappingResult,
  TaxonomyLinkReconciliationIssue,
  TaxonomyLinkReconciliationReport,
  TaxonomyMatchEvidenceRecord,
  TransitionMappingInput,
  TransitionMappingResult,
  UpsertMappingResult
} from "@markethub/market-core";
import type { MarketHubDb } from "../index";
import {
  canonicalInstruments,
  catalogSyncRuns,
  derivativeContracts,
  indexTaxonomy,
  indexTaxonomyMatchEvidence,
  instrumentAliases,
  instrumentIdentifierHistory,
  providerInstrumentMappings,
  providerMappingTransitions
} from "../schema";
import * as schema from "../schema";
import {
  aliasToRow, evidenceToRow, identifierToRow, instrumentToDerivativeRow, instrumentToRow,
  mappingToRow, rowToAlias, rowToDerivativeContract, rowToEvidence, rowToIdentifier,
  rowToInstrument, rowToMapping, rowToSyncRun, syncRunToRow, toJson
} from "./catalog-mappers";

const SQLITE_IN_CHUNK = 900;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size) as T[]);
  return out;
}

function mappingKey(provider: string, nativeIdentifier: string): string {
  return `${provider}\0${nativeIdentifier}`;
}

function effectiveBoundary(ctx: MappingWriteContext): string {
  // A3-temporal.2 ordinary import precedence: batch.sourceObservedAt trusted by caller -> importTimestamp -> now
  return ctx.importTimestamp || ctx.now;
}

function assertBoundary(validFrom: string, validTo: string | null | undefined): void {
  if (validTo != null && validTo <= validFrom) {
    throw new Error(`MAPPING_INTERVAL_INVALID: valid_to ${validTo} must be > valid_from ${validFrom}`);
  }
}

function mergeSourceMeta(existing: Record<string, unknown> | undefined, incoming: Record<string, unknown> | undefined, patch: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const merged: Record<string, unknown> = { ...(existing ?? {}), ...(incoming ?? {}), ...(patch ?? {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeProvenance(existing: ProviderInstrumentMapping["provenance"], incoming: ProviderInstrumentMapping["provenance"], patch: MappingWriteContext["provenancePatch"]): ProviderInstrumentMapping["provenance"] {
  const merged = { ...(existing ?? {}), ...(incoming ?? {}), ...(patch ?? {}) } as any;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function transitionEvidenceEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isIsoUtcString(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) && !Number.isNaN(Date.parse(value));
}

function validateTransitionEvidence(t: AuthorizedMappingTransition): void {
  if (!t.transitionId || !t.provider || !t.nativeIdentifier) throw new Error("MAPPING_TRANSITION_INVALID: missing identity fields");
  if (!t.expectedPreviousCanonicalId || !t.newCanonicalId) throw new Error("MAPPING_TRANSITION_INVALID: missing canonical ids");
  if (!t.effectiveAt || !isIsoUtcString(t.effectiveAt)) throw new Error("MAPPING_TRANSITION_INVALID: missing/invalid effectiveAt");
  if (!t.corporateActionEvidence?.source || !t.corporateActionEvidence?.reference || !t.corporateActionEvidence?.effectiveAt || !isIsoUtcString(t.corporateActionEvidence.effectiveAt)) {
    throw new Error("MAPPING_TRANSITION_INVALID: corporateActionEvidence incomplete");
  }
  const p = t.providerMasterEvidence;
  if (!p?.previous || !p?.current) throw new Error("MAPPING_TRANSITION_INVALID: providerMasterEvidence incomplete");
  if (p.previous.nativeIdentifier !== t.nativeIdentifier || p.current.nativeIdentifier !== t.nativeIdentifier) {
    throw new Error("MAPPING_TRANSITION_INVALID: providerMasterEvidence nativeIdentifier mismatch");
  }
  if (p.previous.canonicalId !== t.expectedPreviousCanonicalId) throw new Error("MAPPING_TRANSITION_INVALID: previous canonical mismatch");
  if (p.current.canonicalId !== t.newCanonicalId) throw new Error("MAPPING_TRANSITION_INVALID: current canonical mismatch");
  if (p.previous.sourceObservedAt && !isIsoUtcString(p.previous.sourceObservedAt)) throw new Error("MAPPING_TRANSITION_INVALID: previous sourceObservedAt invalid");
  if (p.current.sourceObservedAt && !isIsoUtcString(p.current.sourceObservedAt)) throw new Error("MAPPING_TRANSITION_INVALID: current sourceObservedAt invalid");
}

/**
 * Taxonomy-link provenance reconciliation (0013): every instrument with a
 * taxonomy link (or a recorded link run) must be attributable to a known,
 * taxonomy-eligible sync run, and a SET link must have matching MATCHED
 * evidence in that run. Deterministic order by canonical_id.
 */
function taxonomyLinkReconciliationReport(db: MarketHubDb): TaxonomyLinkReconciliationReport {
  const rows = db
    .select({
      canonicalId: canonicalInstruments.canonicalId,
      taxonomyId: canonicalInstruments.indexTaxonomyId,
      updatedByRunId: canonicalInstruments.indexTaxonomyUpdatedByRunId
    })
    .from(canonicalInstruments)
    .where(or(isNotNull(canonicalInstruments.indexTaxonomyId), isNotNull(canonicalInstruments.indexTaxonomyUpdatedByRunId)))
    .orderBy(asc(canonicalInstruments.canonicalId))
    .all();
  const issues: TaxonomyLinkReconciliationIssue[] = [];
  const flagged = new Set<string>();
  const flag = (row: (typeof rows)[number], issue: TaxonomyLinkReconciliationIssue["issue"]) => {
    issues.push({ canonicalId: row.canonicalId, taxonomyId: row.taxonomyId, updatedByRunId: row.updatedByRunId, issue });
    flagged.add(row.canonicalId);
  };
  for (const row of rows) {
    if (row.taxonomyId !== null && row.updatedByRunId === null) {
      flag(row, "missing_run_id");
      continue;
    }
    if (row.updatedByRunId !== null) {
      const run = db.select().from(catalogSyncRuns).where(eq(catalogSyncRuns.runId, row.updatedByRunId)).get();
      if (!run) {
        flag(row, "unknown_run");
        continue;
      }
      if (run.taxonomyEvidenceEligible !== 1) {
        flag(row, "run_not_eligible");
        continue;
      }
      if (row.taxonomyId !== null) {
        const evidence = db
          .select({ id: indexTaxonomyMatchEvidence.id })
          .from(indexTaxonomyMatchEvidence)
          .where(and(
            eq(indexTaxonomyMatchEvidence.runId, row.updatedByRunId),
            eq(indexTaxonomyMatchEvidence.canonicalId, row.canonicalId),
            eq(indexTaxonomyMatchEvidence.outcome, "MATCHED"),
            eq(indexTaxonomyMatchEvidence.taxonomyId, row.taxonomyId)
          ))
          .get();
        if (!evidence) flag(row, "no_matching_evidence");
      }
    }
  }
  return { totalLinks: rows.length, attributable: rows.length - flagged.size, issues };
}

/** Standalone reconciliation report over a raw sqlite handle (diagnostics/ops). */
export function getTaxonomyLinkReconciliationReport(sqlite: Database): TaxonomyLinkReconciliationReport {
  const db = drizzle({ client: sqlite, schema });
  return taxonomyLinkReconciliationReport(db);
}

class TxRepo implements CatalogRepositoryTx {
  /** G0-C: injected guard (child-mode repo has none → child-only apply unchanged). */
  constructor(private readonly db: MarketHubDb, private readonly guard?: CatalogWriteGuard) {}

  async getInstrumentByCanonicalId(canonicalId: string): Promise<CanonicalInstrument | null> {
    const row = this.db.select().from(canonicalInstruments).where(eq(canonicalInstruments.canonicalId, canonicalId)).get();
    if (!row) return null;
    const deriv = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, canonicalId)).get();
    return rowToInstrument(row, deriv ?? null);
  }
  async getInstrumentByIdentityKey(identityKey: string): Promise<CanonicalInstrument | null> {
    const row = this.db.select().from(canonicalInstruments).where(eq(canonicalInstruments.identityKey, identityKey)).get();
    if (!row) return null;
    const deriv = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, row.canonicalId)).get();
    return rowToInstrument(row, deriv ?? null);
  }
  async upsertInstrument(instrument: CanonicalInstrument): Promise<{ created: boolean }> {
    this.guard?.assertWritable("I"); // G0-C #4/#5
    const existing = this.db.select().from(canonicalInstruments).where(eq(canonicalInstruments.canonicalId, instrument.canonicalId)).get();
    // F1a INDEX flip-guards (defense in depth for direct callers; the primary
    // guard is mergeInstrument in the apply path). INDEX only: preserve the
    // existing stableIdentifier (never adopt an incoming provider token),
    // preserve canonicalSymbol on reviewed-variant flips, never let FYERS
    // symDetails overwrite a non-empty existing INDEX displayName, and
    // recompute identity from the variant-normalized canonicalSymbol.
    // Non-INDEX instruments and new rows are unchanged.
    let effective = instrument;
    if (existing && instrument.instrumentCategory === "INDEX") {
      effective = { ...instrument };
      effective.stableIdentifier = existing.stableIdentifier ?? undefined;
      if (normalizeIndexIdentityCode(instrument.canonicalSymbol) === normalizeIndexIdentityCode(existing.canonicalSymbol)) {
        effective.canonicalSymbol = existing.canonicalSymbol;
      }
      const incomingIsFyers = instrument.provenance?.provider === "FYERS" || instrument.provenance?.source === "FYERS_SYMBOL_MASTER";
      if (incomingIsFyers && existing.displayName?.trim()) {
        effective.displayName = existing.displayName;
      }
      effective.identityKey = computeIdentityKey({
        exchange: effective.exchange,
        segment: effective.segment,
        instrumentCategory: "INDEX",
        canonicalSymbol: effective.canonicalSymbol,
        stableIdentifier: effective.canonicalSymbol
      });
    }
    const row = instrumentToRow(effective);
    if (!existing) {
      this.db.insert(canonicalInstruments).values(row).run();
    } else {
      this.db.update(canonicalInstruments).set(row).where(eq(canonicalInstruments.canonicalId, instrument.canonicalId)).run();
    }
    const drow = instrumentToDerivativeRow(effective);
    if (drow) {
      const dex = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, instrument.canonicalId)).get();
      if (!dex) this.db.insert(derivativeContracts).values(drow).run();
      else this.db.update(derivativeContracts).set(drow).where(eq(derivativeContracts.canonicalId, instrument.canonicalId)).run();
    } else {
      this.db.delete(derivativeContracts).where(eq(derivativeContracts.canonicalId, instrument.canonicalId)).run();
    }
    return { created: !existing };
  }
  async upsertDerivativeContract(contract: DerivativeContractRecord): Promise<{ created: boolean }> {
    this.guard?.assertWritable("I"); // G0-C #5
    const existing = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, contract.canonicalId)).get();
    if (!existing) {
      this.db.insert(derivativeContracts).values(contract as any).run();
      return { created: true };
    }
    this.db.update(derivativeContracts).set(contract as any).where(eq(derivativeContracts.canonicalId, contract.canonicalId)).run();
    return { created: false };
  }

  async getMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    return this.getCurrentMapping(provider, nativeIdentifier);
  }
  async getCurrentMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    const row = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, provider), eq(providerInstrumentMappings.nativeIdentifier, nativeIdentifier), isNull(providerInstrumentMappings.validTo)))
      .get();
    return row ? rowToMapping(row) : null;
  }
  async getCurrentActiveMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    const row = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, provider), eq(providerInstrumentMappings.nativeIdentifier, nativeIdentifier), isNull(providerInstrumentMappings.validTo), eq(providerInstrumentMappings.status, "ACTIVE")))
      .get();
    return row ? rowToMapping(row) : null;
  }
  async getLatestMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    const row = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, provider), eq(providerInstrumentMappings.nativeIdentifier, nativeIdentifier)))
      .orderBy(desc(providerInstrumentMappings.validFrom), desc(providerInstrumentMappings.createdAt), desc(providerInstrumentMappings.id))
      .get();
    return row ? rowToMapping(row) : null;
  }
  async getCurrentMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>> {
    const out = new Map<string, ProviderInstrumentMapping>();
    for (const ids of chunk(nativeIdentifiers, SQLITE_IN_CHUNK)) {
      if (ids.length === 0) continue;
      const rows = this.db
        .select()
        .from(providerInstrumentMappings)
        .where(and(eq(providerInstrumentMappings.provider, provider), inArray(providerInstrumentMappings.nativeIdentifier, ids as string[]), isNull(providerInstrumentMappings.validTo)))
        .all();
      for (const row of rows) out.set(row.nativeIdentifier, rowToMapping(row));
    }
    return out;
  }
  async getLatestMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>> {
    const out = new Map<string, ProviderInstrumentMapping>();
    for (const ids of chunk(nativeIdentifiers, SQLITE_IN_CHUNK)) {
      if (ids.length === 0) continue;
      const rows = this.db
        .select()
        .from(providerInstrumentMappings)
        .where(and(eq(providerInstrumentMappings.provider, provider), inArray(providerInstrumentMappings.nativeIdentifier, ids as string[])))
        .orderBy(desc(providerInstrumentMappings.validFrom), desc(providerInstrumentMappings.createdAt), desc(providerInstrumentMappings.id))
        .all();
      for (const row of rows) {
        if (!out.has(row.nativeIdentifier)) out.set(row.nativeIdentifier, rowToMapping(row));
      }
    }
    return out;
  }

  async upsertMapping(mapping: ProviderInstrumentMapping, ctx: MappingWriteContext): Promise<UpsertMappingResult> {
    this.guard?.assertWritable("I"); // G0-C #6
    const current = ctx.preloadedCurrent !== undefined
      ? ctx.preloadedCurrent
      : await this.getCurrentMapping(mapping.provider, mapping.nativeIdentifier);
    let boundary = effectiveBoundary(ctx);
    if (current) {
      if (current.canonicalId !== mapping.canonicalId) {
        throw new Error(`MAPPING_TRANSITION_REQUIRED: ${mapping.provider}:${mapping.nativeIdentifier} ${current.canonicalId} -> ${mapping.canonicalId}`);
      }
      const merged: ProviderInstrumentMapping = {
        ...current,
        ...mapping,
        canonicalId: current.canonicalId,
        validFrom: current.validFrom ?? current.createdAt ?? ctx.now,
        validTo: undefined,
        createdAt: current.createdAt,
        updatedAt: ctx.now,
        sourceMeta: mergeSourceMeta(current.sourceMeta, mapping.sourceMeta, ctx.sourceMetaPatch),
        provenance: mergeProvenance(current.provenance, mapping.provenance, ctx.provenancePatch)
      };
      assertBoundary(merged.validFrom!, merged.validTo);
      this.db
        .update(providerInstrumentMappings)
        .set(mappingToRow(merged))
        .where(and(eq(providerInstrumentMappings.provider, mapping.provider), eq(providerInstrumentMappings.nativeIdentifier, mapping.nativeIdentifier), isNull(providerInstrumentMappings.validTo)))
        .run();
      return { action: "refreshed", mapping: merged };
    }

    const latest = ctx.preloadedLatest !== undefined
      ? ctx.preloadedLatest
      : await this.getLatestMapping(mapping.provider, mapping.nativeIdentifier);
    if (latest && latest.canonicalId !== mapping.canonicalId) {
      throw new Error(`MAPPING_TRANSITION_REQUIRED: ${mapping.provider}:${mapping.nativeIdentifier} latest ${latest.canonicalId} -> ${mapping.canonicalId}`);
    }

    if (latest && latest.canonicalId === mapping.canonicalId) {
      if (latest.validTo && boundary <= latest.validTo) {
        // A3-temporal.2 precedence: try importTimestamp, then now.
        const candidates = [ctx.importTimestamp, ctx.now].filter((v): v is string => typeof v === "string" && v.length > 0);
        const next = candidates.find((c) => c > latest.validTo!);
        if (!next) {
          throw new Error(`MAPPING_INTERVAL_INVALID: reactivation boundary candidates [${candidates.join(", ")}] must be > latest valid_to ${latest.validTo} for ${mapping.provider}:${mapping.nativeIdentifier}`);
        }
        boundary = next;
      }
      const preservedRecon = (latest.sourceMeta && typeof latest.sourceMeta === "object" && (latest.sourceMeta as any).reconciliation)
        ? { reconciliation: (latest.sourceMeta as any).reconciliation }
        : undefined;
      const reactivated: ProviderInstrumentMapping = {
        ...mapping,
        validFrom: boundary,
        validTo: undefined,
        createdAt: ctx.now,
        updatedAt: ctx.now,
        status: mapping.status ?? "ACTIVE",
        sourceMeta: mergeSourceMeta(preservedRecon, mapping.sourceMeta, ctx.sourceMetaPatch),
        provenance: mergeProvenance(undefined, mapping.provenance, { ...(ctx.provenancePatch ?? {}), notes: [mapping.provenance?.notes, ctx.provenancePatch?.notes, "reactivated"].filter(Boolean).join("; ") || undefined })
      };
      assertBoundary(reactivated.validFrom!, reactivated.validTo);
      this.db.insert(providerInstrumentMappings).values(mappingToRow(reactivated)).run();
      return { action: "reactivated", mapping: reactivated };
    }

    const inserted: ProviderInstrumentMapping = {
      ...mapping,
      validFrom: boundary,
      validTo: undefined,
      createdAt: ctx.now,
      updatedAt: ctx.now,
      sourceMeta: mergeSourceMeta(undefined, mapping.sourceMeta, ctx.sourceMetaPatch),
      provenance: mergeProvenance(undefined, mapping.provenance, ctx.provenancePatch)
    };
    assertBoundary(inserted.validFrom!, inserted.validTo);
    this.db.insert(providerInstrumentMappings).values(mappingToRow(inserted)).run();
    return { action: "inserted", mapping: inserted };
  }

  async transitionMapping(input: TransitionMappingInput): Promise<TransitionMappingResult> {
    this.guard?.assertWritable("I");
    const t = input.transition;
    validateTransitionEvidence(t);
    if (t.provider !== input.incomingMapping.provider || t.nativeIdentifier !== input.incomingMapping.nativeIdentifier) {
      throw new Error("MAPPING_TRANSITION_INVALID: transition/mapping identity mismatch");
    }
    if (input.incomingMapping.canonicalId !== t.newCanonicalId) {
      throw new Error("MAPPING_TRANSITION_INVALID: incoming mapping canonical mismatch");
    }
    if (t.expectedPreviousCanonicalId === t.newCanonicalId) {
      throw new Error("TRANSITION_NOT_REQUIRED: same canonical");
    }

    const existingTransition = this.db
      .select()
      .from(providerMappingTransitions)
      .where(and(eq(providerMappingTransitions.provider, t.provider), eq(providerMappingTransitions.nativeIdentifier, t.nativeIdentifier), eq(providerMappingTransitions.transitionId, t.transitionId)))
      .get();
    const evidenceJson = JSON.stringify(t);
    let transitionRecordExists = false;
    if (existingTransition) {
      if (!transitionEvidenceEqual(JSON.parse(existingTransition.evidenceJson), t)) {
        throw new Error(`TRANSITION_EVIDENCE_CONFLICT: ${t.provider}:${t.nativeIdentifier}:${t.transitionId}`);
      }
      transitionRecordExists = true;
      const current = input.preloadedCurrent !== undefined ? input.preloadedCurrent : await this.getCurrentMapping(t.provider, t.nativeIdentifier);
      if (current && current.canonicalId === t.newCanonicalId) {
        return { action: "already_applied", mapping: current, transitionId: t.transitionId };
      }
      // If latest is same canonical but closed, fall through to insert a new current (no reopen).
    }

    const current = input.preloadedCurrent !== undefined ? input.preloadedCurrent : await this.getCurrentMapping(t.provider, t.nativeIdentifier);
    let closedPrevious: ProviderInstrumentMapping | undefined;
    if (current) {
      if (current.canonicalId === t.newCanonicalId) {
        // P2: already_applied requires matching stored transitionId + evidence.
        // If current is already at target but no matching transition record exists,
        // fail closed - do not fabricate a replay record.
        throw new Error(`TRANSITION_EVIDENCE_CONFLICT: ${t.provider}:${t.nativeIdentifier}:${t.transitionId} current already at target without matching recorded transition`);
      }
      if (current.canonicalId !== t.expectedPreviousCanonicalId) {
        throw new Error(`MAPPING_TRANSITION_REQUIRED: expected ${t.expectedPreviousCanonicalId} but current is ${current.canonicalId}`);
      }
      const currentValidFrom = current.validFrom ?? current.createdAt ?? input.now;
      if (t.effectiveAt <= currentValidFrom) {
        throw new Error(`MAPPING_INTERVAL_INVALID: transition effectiveAt ${t.effectiveAt} must be > current valid_from ${currentValidFrom}`);
      }
      const closed: ProviderInstrumentMapping = { ...current, validTo: t.effectiveAt, updatedAt: input.now };
      this.db
        .update(providerInstrumentMappings)
        .set(mappingToRow(closed))
        .where(and(eq(providerInstrumentMappings.provider, t.provider), eq(providerInstrumentMappings.nativeIdentifier, t.nativeIdentifier), isNull(providerInstrumentMappings.validTo)))
        .run();
      closedPrevious = closed;
    } else {
      const latest = input.preloadedLatest !== undefined ? input.preloadedLatest : await this.getLatestMapping(t.provider, t.nativeIdentifier);
      if (latest) {
        if (latest.canonicalId === t.newCanonicalId) {
          if (!latest.validTo) {
            if (!transitionRecordExists) {
              throw new Error(`TRANSITION_EVIDENCE_CONFLICT: ${t.provider}:${t.nativeIdentifier}:${t.transitionId} latest already at target without matching recorded transition`);
            }
            return { action: "already_applied", mapping: latest, transitionId: t.transitionId };
          }
          // Same canonical but closed: insert new current (no reopen). Interval ordering required.
          if (t.effectiveAt <= latest.validTo) {
            throw new Error(`MAPPING_INTERVAL_INVALID: transition effectiveAt ${t.effectiveAt} must be > latest valid_to ${latest.validTo}`);
          }
          // fall through to insert new current below; transition record may already exist
        } else {
          if (latest.canonicalId !== t.expectedPreviousCanonicalId) {
            throw new Error(`MAPPING_TRANSITION_REQUIRED: expected ${t.expectedPreviousCanonicalId} but latest is ${latest.canonicalId}`);
          }
          if (latest.validTo && t.effectiveAt <= latest.validTo) {
            throw new Error(`MAPPING_INTERVAL_INVALID: transition effectiveAt ${t.effectiveAt} must be > latest valid_to ${latest.validTo}`);
          }
        }
      } else {
        throw new Error(`MAPPING_TRANSITION_REQUIRED: no current/latest mapping for ${t.provider}:${t.nativeIdentifier}`);
      }
    }

    const next: ProviderInstrumentMapping = {
      ...input.incomingMapping,
      canonicalId: t.newCanonicalId,
      validFrom: t.effectiveAt,
      validTo: undefined,
      createdAt: input.now,
      updatedAt: input.now,
      sourceMeta: mergeSourceMeta(undefined, input.incomingMapping.sourceMeta, input.sourceMetaPatch),
      provenance: mergeProvenance(undefined, input.incomingMapping.provenance, {
        notes: [input.incomingMapping.provenance?.notes, `transition:${t.transitionId}`].filter(Boolean).join("; ") || undefined
      })
    };
    assertBoundary(next.validFrom!, next.validTo);
    this.db.insert(providerInstrumentMappings).values(mappingToRow(next)).run();
    if (!transitionRecordExists) {
      this.db.insert(providerMappingTransitions).values({
        provider: t.provider,
        nativeIdentifier: t.nativeIdentifier,
        transitionId: t.transitionId,
        oldCanonicalId: t.expectedPreviousCanonicalId,
        newCanonicalId: t.newCanonicalId,
        effectiveAt: t.effectiveAt,
        evidenceJson,
        createdAt: input.now
      }).run();
    }
    return closedPrevious ? { action: "transitioned", mapping: next, closedPrevious } : { action: "transitioned", mapping: next };
  }

  async getCurrentMappingId(provider: string, nativeIdentifier: string): Promise<number | null> {
    const row = this.db
      .select({ id: providerInstrumentMappings.id })
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, provider), eq(providerInstrumentMappings.nativeIdentifier, nativeIdentifier), isNull(providerInstrumentMappings.validTo)))
      .get();
    return row?.id ?? null;
  }

  /**
   * Deterministic expiry retirement (plan §9): atomically closes the
   * stored current mapping (valid_to = boundary, retirement reason
   * recorded in source_meta_json) and inserts the incoming mapping for
   * the reused identifier. Identity (provider, native identifier,
   * old/new canonicals, allowlisted segment, and the database row id
   * when supplied) is re-verified against the live row inside this
   * transaction; any mismatch throws before any write. Runs inside the
   * caller's transaction, so a later failure rolls back both the close
   * and the insert.
   */
  async retireMapping(input: RetireMappingInput): Promise<RetireMappingResult> {
    this.guard?.assertWritable("I");
    const row = input.retirement;
    if (input.incomingMapping.provider !== row.provider || input.incomingMapping.nativeIdentifier !== row.nativeIdentifier) {
      throw new Error("EXPIRY_RETIREMENT_INVALID: retirement/mapping identity mismatch");
    }
    if (input.incomingMapping.canonicalId !== row.newCanonicalId) {
      throw new Error("EXPIRY_RETIREMENT_INVALID: incoming mapping canonical mismatch");
    }
    if (row.oldCanonicalId === row.newCanonicalId) {
      throw new Error("EXPIRY_RETIREMENT_INVALID: old and new canonical must differ");
    }
    const currentRow = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, row.provider), eq(providerInstrumentMappings.nativeIdentifier, row.nativeIdentifier), isNull(providerInstrumentMappings.validTo)))
      .get();
    if (!currentRow) {
      throw new Error(`EXPIRY_RETIREMENT_CONFLICT: no current mapping for ${row.provider}:${row.nativeIdentifier}`);
    }
    if (row.oldMappingId != null && currentRow.id !== row.oldMappingId) {
      throw new Error(`EXPIRY_RETIREMENT_CONFLICT: current mapping id ${currentRow.id} does not match retirement oldMappingId ${row.oldMappingId} for ${row.provider}:${row.nativeIdentifier}`);
    }
    if (currentRow.canonicalId !== row.oldCanonicalId) {
      throw new Error(`EXPIRY_RETIREMENT_CONFLICT: expected old canonical ${row.oldCanonicalId} but current is ${currentRow.canonicalId}`);
    }
    if (
      row.provider !== "UPSTOX" || currentRow.segment !== "NSE_FO" ||
      input.incomingMapping.segment !== "NSE_FO"
    ) {
      throw new Error(`EXPIRY_RETIREMENT_INVALID: provider/segment not allowlisted for ${row.provider}:${row.nativeIdentifier}`);
    }
    const current = rowToMapping(currentRow);
    const currentValidFrom = current.validFrom ?? current.createdAt ?? input.now;
    if (input.boundary <= currentValidFrom) {
      throw new Error(`MAPPING_INTERVAL_INVALID: retirement boundary ${input.boundary} must be > current valid_from ${currentValidFrom}`);
    }
    const retirementMeta = {
      reason: EXPIRY_RETIREMENT_REASON,
      oldExpiry: row.oldExpiry,
      snapshotDate: input.snapshotDate,
      ...(input.descriptorChecksum ? { descriptorId: input.descriptorChecksum } : {}),
      masterSha256: input.masterSha256,
      oldMappingId: currentRow.id,
      oldCanonicalId: row.oldCanonicalId,
      newCanonicalId: row.newCanonicalId,
      contractIdentityKey: row.contractIdentityKey,
      retiredAt: input.now
    };
    const closed: ProviderInstrumentMapping = {
      ...current,
      validTo: input.boundary,
      updatedAt: input.now,
      sourceMeta: { ...(current.sourceMeta ?? {}), retirement: retirementMeta }
    };
    this.db
      .update(providerInstrumentMappings)
      .set(mappingToRow(closed))
      .where(and(eq(providerInstrumentMappings.id, currentRow.id), isNull(providerInstrumentMappings.validTo)))
      .run();
    const closedRow = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(eq(providerInstrumentMappings.id, currentRow.id))
      .get();
    if (!closedRow || closedRow.validTo !== input.boundary) {
      throw new Error(`EXPIRY_RETIREMENT_CONFLICT: failed to close mapping ${currentRow.id} for ${row.provider}:${row.nativeIdentifier}`);
    }
    const next: ProviderInstrumentMapping = {
      ...input.incomingMapping,
      canonicalId: row.newCanonicalId,
      validFrom: input.boundary,
      validTo: undefined,
      createdAt: input.now,
      updatedAt: input.now,
      sourceMeta: mergeSourceMeta(undefined, input.incomingMapping.sourceMeta, { ...(input.sourceMetaPatch ?? {}), retirement: retirementMeta }),
      provenance: mergeProvenance(undefined, input.incomingMapping.provenance, {
        notes: [input.incomingMapping.provenance?.notes, `expiry-retirement:${EXPIRY_RETIREMENT_REASON}`].filter(Boolean).join("; ") || undefined
      })
    };
    assertBoundary(next.validFrom!, next.validTo);
    this.db.insert(providerInstrumentMappings).values(mappingToRow(next)).run();
    return { action: "retired", mapping: next, closedPrevious: closed };
  }

  async upsertAlias(alias: InstrumentAlias): Promise<{ created: boolean }> {
    this.guard?.assertWritable("I"); // G0-C #7
    const row = aliasToRow(alias);
    const candidates = this.db
      .select()
      .from(instrumentAliases)
      .where(
        and(
          eq(instrumentAliases.canonicalId, row.canonicalId),
          eq(instrumentAliases.aliasNormalized, row.aliasNormalized),
          eq(instrumentAliases.aliasType, row.aliasType),
          eq(instrumentAliases.source, row.source)
        )
      )
      .all();
    const existing = candidates.find((c) => c.exchangeScope === row.exchangeScope && c.segmentScope === row.segmentScope);
    if (!existing) {
      this.db.insert(instrumentAliases).values(row).run();
      return { created: true };
    }
    this.db.update(instrumentAliases).set(row).where(eq(instrumentAliases.id, existing.id)).run();
    return { created: false };
  }
  async upsertIdentifier(identifier: InstrumentIdentifier): Promise<{ created: boolean }> {
    this.guard?.assertWritable("I"); // G0-C #8
    const row = identifierToRow(identifier);
    const authoritative = ["ISIN", "EXCHANGE_SECURITY_ID", "STABLE_ID"].includes(row.identifierType);
    if (authoritative && row.status === "CURRENT") {
      const existingCurrent = this.db
        .select()
        .from(instrumentIdentifierHistory)
        .where(
          and(
            eq(instrumentIdentifierHistory.identifierType, row.identifierType),
            eq(instrumentIdentifierHistory.identifierNamespace, row.identifierNamespace),
            eq(instrumentIdentifierHistory.identifierNormalized, row.identifierNormalized),
            eq(instrumentIdentifierHistory.exchangeScope as any, row.exchangeScope),
            eq(instrumentIdentifierHistory.segmentScope as any, row.segmentScope),
            eq(instrumentIdentifierHistory.status, row.status)
          ) as any
        )
        .get();
      if (existingCurrent) {
        if (existingCurrent.canonicalId !== row.canonicalId) {
          throw new Error(`CURRENT authoritative identifier already owned by different canonical instrument: ${row.identifierType}:${row.identifierNormalized}`);
        }
        this.db.update(instrumentIdentifierHistory).set({ ...row, id: existingCurrent.id, createdAt: existingCurrent.createdAt }).where(eq(instrumentIdentifierHistory.id, existingCurrent.id)).run();
        return { created: false };
      }
      this.db.insert(instrumentIdentifierHistory).values(row).run();
      return { created: true };
    }

    const candidates = this.db
      .select()
      .from(instrumentIdentifierHistory)
      .where(
        and(
          eq(instrumentIdentifierHistory.canonicalId, row.canonicalId),
          eq(instrumentIdentifierHistory.identifierType, row.identifierType),
          eq(instrumentIdentifierHistory.identifierNamespace, row.identifierNamespace),
          eq(instrumentIdentifierHistory.identifierNormalized, row.identifierNormalized),
          eq(instrumentIdentifierHistory.source, row.source)
        )
      )
      .all();
    const sameScope = candidates.filter((c) => c.exchangeScope === row.exchangeScope && c.segmentScope === row.segmentScope);
    const exact = sameScope.find((c) => c.status === row.status);
    const existing = exact ?? sameScope[0];
    if (!existing) {
      this.db.insert(instrumentIdentifierHistory).values(row).run();
      return { created: true };
    }
    this.db.update(instrumentIdentifierHistory).set({ ...row, id: existing.id, createdAt: existing.createdAt }).where(eq(instrumentIdentifierHistory.id, existing.id)).run();
    return { created: false };
  }
  async listIdentifiersByCanonicalId(canonicalId: string): Promise<InstrumentIdentifier[]> {
    return this.db.select().from(instrumentIdentifierHistory).where(eq(instrumentIdentifierHistory.canonicalId, canonicalId)).all().map(rowToIdentifier);
  }
  async findIdentifiers(query: { identifierType?: string; identifierNamespace?: string; identifierNormalized?: string; exchangeScope?: string; segmentScope?: string; status?: string }): Promise<InstrumentIdentifier[]> {
    const conds: SQL[] = [];
    if (query.identifierType) conds.push(eq(instrumentIdentifierHistory.identifierType, query.identifierType));
    if (query.identifierNamespace) conds.push(eq(instrumentIdentifierHistory.identifierNamespace, query.identifierNamespace));
    if (query.identifierNormalized) conds.push(eq(instrumentIdentifierHistory.identifierNormalized, query.identifierNormalized));
    if (query.exchangeScope) conds.push(eq(instrumentIdentifierHistory.exchangeScope, query.exchangeScope));
    if (query.segmentScope) conds.push(eq(instrumentIdentifierHistory.segmentScope, query.segmentScope));
    if (query.status) conds.push(eq(instrumentIdentifierHistory.status, query.status));
    const q = this.db.select().from(instrumentIdentifierHistory);
    const rows = conds.length ? q.where(and(...conds)).all() : q.all();
    return rows.map(rowToIdentifier);
  }
  async createSyncRun(run: CatalogSyncRunRecord): Promise<void> {
    this.guard?.assertWritable("I"); // G0-C #3
    this.db.insert(catalogSyncRuns).values(syncRunToRow(run)).run();
  }
  async updateSyncRun(runId: string, patch: Partial<CatalogSyncRunRecord>): Promise<void> {
    this.guard?.assertWritable("I"); // G0-C #3
    const existing = this.db.select().from(catalogSyncRuns).where(eq(catalogSyncRuns.runId, runId)).get();
    if (!existing) return;
    const merged: CatalogSyncRunRecord = { ...rowToSyncRun(existing), ...patch };
    this.db.update(catalogSyncRuns).set(syncRunToRow(merged)).where(eq(catalogSyncRuns.runId, runId)).run();
  }

  async insertTaxonomyEvidence(evidence: TaxonomyMatchEvidenceRecord): Promise<void> {
    this.guard?.assertWritable("I");
    this.db.insert(indexTaxonomyMatchEvidence).values(evidenceToRow(evidence)).run();
  }

  async listTaxonomyEvidenceByRun(runId: string, canonicalId: string): Promise<TaxonomyMatchEvidenceRecord[]> {
    const rows = this.db
      .select()
      .from(indexTaxonomyMatchEvidence)
      .where(and(eq(indexTaxonomyMatchEvidence.runId, runId), eq(indexTaxonomyMatchEvidence.canonicalId, canonicalId)))
      .orderBy(asc(indexTaxonomyMatchEvidence.provider), asc(indexTaxonomyMatchEvidence.nativeId), asc(indexTaxonomyMatchEvidence.sourceField))
      .all();
    return rows.map(rowToEvidence);
  }

  async getLatestEligibleTaxonomyRun(query: LatestEligibleTaxonomyRunQuery): Promise<CatalogSyncRunRecord | null> {
    const row = this.db
      .select()
      .from(catalogSyncRuns)
      .where(and(
        eq(catalogSyncRuns.provider, query.provider),
        eq(catalogSyncRuns.source, query.source),
        eq(catalogSyncRuns.scopeJson, query.scopeJson),
        eq(catalogSyncRuns.status, "COMPLETED"),
        eq(catalogSyncRuns.completeness, "COMPLETE"),
        eq(catalogSyncRuns.taxonomyEvidenceEligible, 1)
      ))
      .orderBy(
        desc(catalogSyncRuns.finishedAt),
        desc(catalogSyncRuns.startedAt),
        desc(catalogSyncRuns.runId)
      )
      .limit(1)
      .get();
    return row ? rowToSyncRun(row) : null;
  }

  async updateInstrumentTaxonomyLink(canonicalId: string, taxonomyId: string | null, runId?: string): Promise<void> {
    this.guard?.assertWritable("I");
    const existing = this.db.select().from(canonicalInstruments).where(eq(canonicalInstruments.canonicalId, canonicalId)).get();
    if (!existing) {
      throw new Error(`TAXONOMY_LINK_UNKNOWN_CANONICAL: ${canonicalId}`);
    }
    // Taxonomy links belong to index instruments only. Importers already filter,
    // but the persistence boundary must not accept a link on anything else.
    // Clearing (null) is always allowed.
    if (taxonomyId !== null && existing.instrumentCategory !== "INDEX") {
      throw new Error(`TAXONOMY_LINK_REQUIRES_INDEX_CATEGORY: ${canonicalId} is ${existing.instrumentCategory}`);
    }
    // Provenance (0013): record the attributing sync run on every link
    // write. The refresh apply path passes its runId; direct writes
    // without one leave NULL and are flagged by the reconciliation report.
    this.db
      .update(canonicalInstruments)
      .set({ indexTaxonomyId: taxonomyId, indexTaxonomyUpdatedByRunId: runId ?? null })
      .where(eq(canonicalInstruments.canonicalId, canonicalId))
      .run();
  }

  async getTaxonomyLinkReconciliationReport(): Promise<TaxonomyLinkReconciliationReport> {
    return taxonomyLinkReconciliationReport(this.db);
  }

  /**
   * Transaction-scoped complete-snapshot reconciliation. Only current rows
   * (valid_to IS NULL) in an exact declared coverage tuple are examined.
   * Closed historical rows are never mutated. Reappearing mappings must be
   * handled by normal mapping write path, never by reopening closed history.
   */
  async reconcileProviderMappings(input: ProviderMappingReconciliationInput): Promise<ProviderMappingReconciliationResult> {
    this.guard?.assertWritable("I"); // G0-C #9
    const removedNativeIdentifiers: string[] = [];
    let examined = 0;
    const rows = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, input.provider), isNull(providerInstrumentMappings.validTo)))
      .all();

    for (const row of rows) {
      if (input.excludeNativeIdentifiers?.has(row.nativeIdentifier)) continue;
      if (!row.exchange || !row.segment) continue; // ambiguous scope: never infer
      const inst = this.db
        .select()
        .from(canonicalInstruments)
        .where(eq(canonicalInstruments.canonicalId, row.canonicalId))
        .get();
      if (!inst) continue; // ambiguous scope: never infer
      const covered = input.coverage.some((tuple) =>
        tuple.exchange === row.exchange &&
        tuple.segment === row.segment &&
        tuple.instrumentCategories.includes(inst.instrumentCategory as InstrumentCategory)
      );
      if (!covered) continue;
      examined++;
      if (input.activeNativeIdentifiers.has(row.nativeIdentifier)) continue;

      const mapping = rowToMapping(row);
      const mappingValidFrom = mapping.validFrom ?? mapping.createdAt ?? input.now;
      // A3-temporal.3 precedence: sourceObservedAt/effective snapshot time, then reconciliation.now.
      const candidates = [input.sourceObservedAt, input.now].filter((v): v is string => typeof v === "string" && v.length > 0);
      const effectiveCloseAt = candidates.find((c) => c > mappingValidFrom);
      if (!effectiveCloseAt) {
        throw new Error(`MAPPING_INTERVAL_INVALID: reconciliation close candidates [${candidates.join(", ")}] must be > valid_from ${mappingValidFrom} for ${input.provider}:${row.nativeIdentifier}`);
      }

      const provenance: Record<string, unknown> = { ...(mapping.provenance ?? {}) };
      if (input.sourceVersion !== undefined) provenance.sourceVersion = input.sourceVersion;
      if (input.sourceObservedAt !== undefined) provenance.sourceObservedAt = input.sourceObservedAt;
      provenance.syncedAt = input.now;

      const sourceMeta: Record<string, unknown> = { ...(mapping.sourceMeta ?? {}) };
      const reconciliation: Record<string, unknown> = {
        ...((sourceMeta.reconciliation as Record<string, unknown> | undefined) ?? {})
      };
      reconciliation.syncedAt = input.now;
      if (input.sourceVersion !== undefined) reconciliation.sourceVersion = input.sourceVersion;
      if (input.sourceObservedAt !== undefined) reconciliation.sourceObservedAt = input.sourceObservedAt;
      sourceMeta.reconciliation = reconciliation;

      const nextStatus = row.status === "ACTIVE" ? "REMOVED" : row.status;
      this.db
        .update(providerInstrumentMappings)
        .set({
          status: nextStatus,
          validTo: effectiveCloseAt,
          updatedAt: input.now,
          provenanceJson: toJson(provenance),
          sourceMetaJson: toJson(sourceMeta)
        })
        .where(eq(providerInstrumentMappings.id, row.id))
        .run();
      removedNativeIdentifiers.push(row.nativeIdentifier);
    }
    return { examined, removedNativeIdentifiers };
  }
}

export class SqliteCatalogRepository implements CatalogRepository {
  private txQueue: Promise<void> = Promise.resolve();

  /** G0-C: optional injected guard; absent = legacy behaviour (child apply unchanged). */
  constructor(private readonly db: MarketHubDb, private readonly sqlite: Database, private readonly guard?: CatalogWriteGuard) {}

  async transaction<T>(fn: (tx: CatalogRepositoryTx) => Promise<T> | T): Promise<T> {
    this.guard?.assertWritable("I"); // G0-C #1: parent-side apply is gated; child repo has no guard
    const run = async () => {
      const txRepo = new TxRepo(this.db, this.guard);
      this.sqlite.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn(txRepo);
        this.sqlite.exec("COMMIT");
        return result;
      } catch (e) {
        try { this.sqlite.exec("ROLLBACK"); } catch {}
        throw e;
      }
    };

    const queued = this.txQueue.then(run, run);
    this.txQueue = queued.then(() => undefined, () => undefined);
    return queued;
  }

  /** Taxonomy-link provenance reconciliation report (see TxRepo). */
  async getTaxonomyLinkReconciliationReport(): Promise<TaxonomyLinkReconciliationReport> {
    return taxonomyLinkReconciliationReport(this.db);
  }

  async getInstrumentByCanonicalId(canonicalId: string): Promise<CanonicalInstrument | null> {
    const row = this.db.select().from(canonicalInstruments).where(eq(canonicalInstruments.canonicalId, canonicalId)).get();
    if (!row) return null;
    const deriv = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, canonicalId)).get();
    return rowToInstrument(row, deriv ?? null);
  }
  async getInstrumentByIdentityKey(identityKey: string): Promise<CanonicalInstrument | null> {
    const row = this.db.select().from(canonicalInstruments).where(eq(canonicalInstruments.identityKey, identityKey)).get();
    if (!row) return null;
    const deriv = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, row.canonicalId)).get();
    return rowToInstrument(row, deriv ?? null);
  }
  async listInstruments(): Promise<CanonicalInstrument[]> {
    const rows = this.db
      .select({ instrument: canonicalInstruments, derivative: derivativeContracts })
      .from(canonicalInstruments)
      .leftJoin(derivativeContracts, eq(derivativeContracts.canonicalId, canonicalInstruments.canonicalId))
      .all();
    return rows.map((r) => rowToInstrument(r.instrument, r.derivative ?? null));
  }
  async searchInstruments(query: { text: string; limit: number; afterCanonicalId?: string; category?: string; indexFamily?: IndexFamily; includeUnmapped?: boolean }): Promise<CanonicalInstrument[]> {
    const text = query.text.trim();
    // Defensive normalization (the API also enforces it): a family query is
    // an INDEX query, and a family with a non-INDEX category is invalid.
    if (query.indexFamily && query.category && query.category !== "INDEX") {
      throw new Error(`indexFamily requires category=INDEX (got ${query.category})`);
    }
    const category = query.category ?? (query.indexFamily ? "INDEX" : undefined);
    // Gate (Stage 5): text OR category OR indexFamily. Empty text is allowed
    // only when a category or a family is present.
    if (!text && !category && !query.indexFamily) return [];
    const conds: SQL[] = [];
    if (text) {
      // Escape LIKE metacharacters so a literal '%' or '_' cannot broaden the search.
      const escaped = text.replace(/[\\%_]/g, "\\$&");
      const pattern = `%${escaped}%`;
      conds.push(sql`(lower(${canonicalInstruments.canonicalSymbol}) like lower(${pattern}) escape '\\' or lower(${canonicalInstruments.displayName}) like lower(${pattern}) escape '\\' or lower(${canonicalInstruments.identityKey}) like lower(${pattern}) escape '\\')`);
    }
    if (category) {
      conds.push(eq(canonicalInstruments.instrumentCategory, category));
    }
    if (query.indexFamily) {
      // Applied in SQL before pagination/lookahead (never post-filtered).
      // UNKNOWN is search-only: no taxonomy match via the LEFT JOIN.
      if (query.indexFamily === "UNKNOWN") {
        conds.push(isNull(indexTaxonomy.taxonomyId));
      } else {
        conds.push(eq(indexTaxonomy.family, query.indexFamily));
      }
    }
    if (query.afterCanonicalId !== undefined) {
      conds.push(sql`${canonicalInstruments.canonicalId} > ${query.afterCanonicalId}`);
    }
    // F2 search visibility (B6/A2.3): by default only canonicals with at
    // least one current mapping (any provider) are visible. The EXISTS
    // condition is part of the WHERE clause, composed with text/category/
    // family/cursor before pagination — never a post-filter.
    // includeUnmapped=true restores historical browsing.
    if (query.includeUnmapped !== true) {
      conds.push(sql`EXISTS (SELECT 1 FROM ${providerInstrumentMappings} WHERE ${providerInstrumentMappings.canonicalId} = ${canonicalInstruments.canonicalId} AND ${providerInstrumentMappings.validTo} IS NULL)`);
    }
    // limit + 1 lookahead: the caller discards the extra row and derives nextCursor.
    // The LEFT JOIN exposes only the family label; the internal
    // index_taxonomy_id is never selected into the result shape.
    const rows = this.db
      .select({ instrument: canonicalInstruments, derivative: derivativeContracts, indexFamily: indexTaxonomy.family })
      .from(canonicalInstruments)
      .leftJoin(indexTaxonomy, eq(canonicalInstruments.indexTaxonomyId, indexTaxonomy.taxonomyId))
      .leftJoin(derivativeContracts, eq(derivativeContracts.canonicalId, canonicalInstruments.canonicalId))
      .where(and(...conds))
      .orderBy(asc(canonicalInstruments.canonicalId))
      .limit(Math.max(1, query.limit) + 1)
      .all();
    return rows.map((r) => {
      const instrument = rowToInstrument(r.instrument, r.derivative ?? null);
      // Family label for every search result: joined family, or UNKNOWN when
      // there is no taxonomy link. rowToInstrument never carries the id.
      return { ...instrument, indexFamily: (r.indexFamily ?? "UNKNOWN") as CanonicalInstrument["indexFamily"] };
    });
  }

  async getMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    return this.getCurrentMapping(provider, nativeIdentifier);
  }
  async getCurrentMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    const row = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, provider), eq(providerInstrumentMappings.nativeIdentifier, nativeIdentifier), isNull(providerInstrumentMappings.validTo)))
      .get();
    return row ? rowToMapping(row) : null;
  }
  async getCurrentActiveMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    const row = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, provider), eq(providerInstrumentMappings.nativeIdentifier, nativeIdentifier), isNull(providerInstrumentMappings.validTo), eq(providerInstrumentMappings.status, "ACTIVE")))
      .get();
    return row ? rowToMapping(row) : null;
  }
  async getLatestMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null> {
    const row = this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.provider, provider), eq(providerInstrumentMappings.nativeIdentifier, nativeIdentifier)))
      .orderBy(desc(providerInstrumentMappings.validFrom), desc(providerInstrumentMappings.createdAt), desc(providerInstrumentMappings.id))
      .get();
    return row ? rowToMapping(row) : null;
  }
  async getCurrentMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>> {
    const out = new Map<string, ProviderInstrumentMapping>();
    for (const ids of chunk(nativeIdentifiers, SQLITE_IN_CHUNK)) {
      if (ids.length === 0) continue;
      const rows = this.db
        .select()
        .from(providerInstrumentMappings)
        .where(and(eq(providerInstrumentMappings.provider, provider), inArray(providerInstrumentMappings.nativeIdentifier, ids as string[]), isNull(providerInstrumentMappings.validTo)))
        .all();
      for (const row of rows) out.set(row.nativeIdentifier, rowToMapping(row));
    }
    return out;
  }
  async getLatestMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>> {
    const out = new Map<string, ProviderInstrumentMapping>();
    for (const ids of chunk(nativeIdentifiers, SQLITE_IN_CHUNK)) {
      if (ids.length === 0) continue;
      const rows = this.db
        .select()
        .from(providerInstrumentMappings)
        .where(and(eq(providerInstrumentMappings.provider, provider), inArray(providerInstrumentMappings.nativeIdentifier, ids as string[])))
        .orderBy(desc(providerInstrumentMappings.validFrom), desc(providerInstrumentMappings.createdAt), desc(providerInstrumentMappings.id))
        .all();
      for (const row of rows) {
        if (!out.has(row.nativeIdentifier)) out.set(row.nativeIdentifier, rowToMapping(row));
      }
    }
    return out;
  }
  async listMappingsByCanonicalId(canonicalId: string): Promise<ProviderInstrumentMapping[]> {
    return this.db
      .select()
      .from(providerInstrumentMappings)
      .where(and(eq(providerInstrumentMappings.canonicalId, canonicalId), isNull(providerInstrumentMappings.validTo)))
      .all()
      .map(rowToMapping);
  }
  async listMappingHistoryByCanonicalId(canonicalId: string): Promise<ProviderInstrumentMapping[]> {
    return this.db
      .select()
      .from(providerInstrumentMappings)
      .where(eq(providerInstrumentMappings.canonicalId, canonicalId))
      .orderBy(desc(providerInstrumentMappings.validFrom), desc(providerInstrumentMappings.createdAt), desc(providerInstrumentMappings.id))
      .all()
      .map(rowToMapping);
  }

  async listAliasesByCanonicalId(canonicalId: string): Promise<InstrumentAlias[]> {
    return this.db.select().from(instrumentAliases).where(eq(instrumentAliases.canonicalId, canonicalId)).all().map(rowToAlias);
  }
  async findAlias(alias: string, exchange?: string, segment?: string): Promise<InstrumentAlias[]> {
    const aliasNormalized = normalizeAliasValue(alias);
    const conds: SQL[] = [eq(instrumentAliases.aliasNormalized, aliasNormalized), eq(instrumentAliases.status, "ACTIVE")];
    if (exchange !== undefined) {
      const ex = normalizeScope(exchange);
      conds.push(sql`(${instrumentAliases.exchangeScope} = ${ex} OR ${instrumentAliases.exchangeScope} = '*')`);
    }
    if (segment !== undefined) {
      const seg = normalizeScope(segment);
      conds.push(sql`(${instrumentAliases.segmentScope} = ${seg} OR ${instrumentAliases.segmentScope} = '*')`);
    }
    return this.db.select().from(instrumentAliases).where(and(...conds)).all().map(rowToAlias);
  }
  async listIdentifiersByCanonicalId(canonicalId: string): Promise<InstrumentIdentifier[]> {
    return this.db.select().from(instrumentIdentifierHistory).where(eq(instrumentIdentifierHistory.canonicalId, canonicalId)).all().map(rowToIdentifier);
  }
  async findIdentifiers(query: { identifierType?: string; identifierNamespace?: string; identifierNormalized?: string; exchangeScope?: string; segmentScope?: string; status?: string }): Promise<InstrumentIdentifier[]> {
    const conds: SQL[] = [];
    if (query.identifierType) conds.push(eq(instrumentIdentifierHistory.identifierType, query.identifierType));
    if (query.identifierNamespace) conds.push(eq(instrumentIdentifierHistory.identifierNamespace, query.identifierNamespace));
    if (query.identifierNormalized) conds.push(eq(instrumentIdentifierHistory.identifierNormalized, query.identifierNormalized));
    if (query.exchangeScope) conds.push(eq(instrumentIdentifierHistory.exchangeScope, query.exchangeScope));
    if (query.segmentScope) conds.push(eq(instrumentIdentifierHistory.segmentScope, query.segmentScope));
    if (query.status) conds.push(eq(instrumentIdentifierHistory.status, query.status));
    const q = this.db.select().from(instrumentIdentifierHistory);
    const rows = conds.length ? q.where(and(...conds)).all() : q.all();
    return rows.map(rowToIdentifier);
  }
  async getDerivativeContract(canonicalId: string): Promise<DerivativeContractRecord | null> {
    const row = this.db.select().from(derivativeContracts).where(eq(derivativeContracts.canonicalId, canonicalId)).get();
    return row ? rowToDerivativeContract(row) : null;
  }
  async findDerivativeContracts(query: { underlyingCanonicalId?: string; expiryDate?: string; derivativeClass?: string }): Promise<DerivativeContractRecord[]> {
    const conds: SQL[] = [];
    if (query.underlyingCanonicalId) conds.push(eq(derivativeContracts.underlyingCanonicalId, query.underlyingCanonicalId));
    if (query.expiryDate) conds.push(eq(derivativeContracts.expiryDate, query.expiryDate));
    if (query.derivativeClass) conds.push(eq(derivativeContracts.derivativeClass, query.derivativeClass));
    const q = this.db.select().from(derivativeContracts);
    const rows = conds.length ? q.where(and(...conds)).all() : q.all();
    return rows.map(rowToDerivativeContract);
  }

  /**
   * WP4B bounded expiry read model. The provider mapping join, required
   * filters, DISTINCT, ordering and LIMIT all execute in SQLite; no derivative
   * rows are loaded into JavaScript for filtering.
   */
  async listDerivativeExpiries(query: {
    underlyingCanonicalId: string;
    provider: ProviderId;
    today: string;
    limit: number;
  }): Promise<string[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(query.limit)));
    const rows = this.db
      .selectDistinct({ expiryDate: derivativeContracts.expiryDate })
      .from(derivativeContracts)
      .innerJoin(
        providerInstrumentMappings,
        and(
          eq(providerInstrumentMappings.canonicalId, derivativeContracts.canonicalId),
          eq(providerInstrumentMappings.provider, query.provider)
        )
      )
      .where(and(
        inArray(derivativeContracts.derivativeClass, ["STOCK_OPTION", "INDEX_OPTION"]),
        eq(providerInstrumentMappings.status, "ACTIVE"),
        isNull(providerInstrumentMappings.validTo),
        eq(derivativeContracts.underlyingCanonicalId, query.underlyingCanonicalId),
        sql`${derivativeContracts.expiryDate} >= ${query.today}`
      ))
      .orderBy(asc(derivativeContracts.expiryDate))
      .limit(limit)
      .all();
    return rows.map((r) => r.expiryDate);
  }

  /**
   * WP4B latest-successful-sync lookup. Exact scopeJson equality (no SQL JSON
   * parsing), parameterized filters, deterministic ordering and LIMIT 1.
   */
  async getLatestProviderSync(
    provider: ProviderId,
    source: string,
    scopeJson: string,
    statuses: SyncRunStatus[],
    completeness?: SyncCompleteness | SyncCompleteness[]
  ): Promise<CatalogSyncRunRecord | null> {
    if (statuses.length === 0) return null;
    const completenessValues = completeness === undefined
      ? null
      : (Array.isArray(completeness) ? completeness : [completeness]);
    if (completenessValues !== null && completenessValues.length === 0) return null;

    const conds: SQL[] = [
      eq(catalogSyncRuns.provider, provider),
      eq(catalogSyncRuns.source, source),
      eq(catalogSyncRuns.scopeJson, scopeJson),
      inArray(catalogSyncRuns.status, statuses)
    ];
    if (completenessValues !== null) {
      conds.push(inArray(catalogSyncRuns.completeness, completenessValues));
    }
    const row = this.db
      .select()
      .from(catalogSyncRuns)
      .where(and(...conds))
      .orderBy(
        desc(catalogSyncRuns.finishedAt),
        desc(catalogSyncRuns.startedAt),
        desc(catalogSyncRuns.runId)
      )
      .limit(1)
      .get();
    return row ? rowToSyncRun(row) : null;
  }

  async getSyncRun(runId: string): Promise<CatalogSyncRunRecord | null> {
    const row = this.db.select().from(catalogSyncRuns).where(eq(catalogSyncRuns.runId, runId)).get();
    return row ? rowToSyncRun(row) : null;
  }

  async listSyncRuns(query: { provider?: string; status?: string; limit?: number } = {}): Promise<CatalogSyncRunRecord[]> {
    const conds: SQL[] = [];
    if (query.provider) conds.push(eq(catalogSyncRuns.provider, query.provider));
    if (query.status) conds.push(eq(catalogSyncRuns.status, query.status));
    const q = this.db.select().from(catalogSyncRuns).orderBy(desc(catalogSyncRuns.startedAt));
    const rows = (conds.length ? q.where(and(...conds)) : q).limit(Math.max(1, query.limit ?? 100)).all();
    return rows.map(rowToSyncRun);
  }

  async recordSyncRun(run: CatalogSyncRunRecord): Promise<void> {
    this.guard?.assertWritable("I"); // G0-C #2: parent diagnostic record, never during OWNED
    const existing = this.db.select().from(catalogSyncRuns).where(eq(catalogSyncRuns.runId, run.runId)).get();
    if (!existing) this.db.insert(catalogSyncRuns).values(syncRunToRow(run)).run();
    else this.db.update(catalogSyncRuns).set(syncRunToRow(run)).where(eq(catalogSyncRuns.runId, run.runId)).run();
  }
}

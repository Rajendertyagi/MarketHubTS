import {
  catalogSyncBatchSchema,
  providerInstrumentMappingSchema,
  type AuthorizedMappingTransition,
  type CanonicalInstrument,
  type CatalogSyncBatch,
  type CatalogSyncResult,
  type InstrumentAlias,
  type ProviderInstrumentMapping,
  type SyncConflict,
  type SyncRunStatus
} from "@markethub/contracts";
import { computeIdentityKey, normalizeAliasValue, normalizeScope } from "../identity";
import type {
  CatalogRepository,
  CatalogRepositoryTx,
  CatalogSyncRunRecord,
  MappingWriteContext,
  PreparedMappingWrite,
  ProviderReconciliationDescriptor,
  RetireMappingInput,
  SyncRunRetirementDetail
} from "../types";
import { evaluateExpiryRetirementRule, EXPIRY_RETIREMENT_REASON } from "./expiry-retirements";
import {
  deriveIdentifiers, makeRunId, mergeInstrument, normalizeAlias, normalizeIdentifier,
  normalizeInstrument, normalizeMapping, nowIso
} from "./normalize";
import { tryResolveEnrichment } from "./resolve";
import {
  analyzeSharedDerivativeFields, DERIVATIVE_ATTRIBUTES_META_KEY
} from "./shared-fields";
import { serializeProviderCoverageScope } from "./scope";
import { deriveTaxonomyLink, type TaxonomyProviderSignal } from "../taxonomy";
import { FYERS_COVERAGE, FYERS_SOURCE } from "./fyers-master";
import { UPSTOX_COVERAGE, UPSTOX_SOURCE } from "./upstox-master";

export class SyncConflictError extends Error {
  constructor(public readonly conflicts: SyncConflict[]) {
    super("Sync conflicts");
    this.name = "SyncConflictError";
  }
}

/**
 * Additive child-mode injection (G0-B, plan §4.2 decision (a)). In child mode
 * the three failure paths that call `recordRunBestEffort()` become no-ops so
 * the child never performs an autocommit `recordSyncRun` write outside the
 * atomic apply transaction. The parent records terminal diagnostics after the
 * child settles. Transaction, reconciliation and conflict semantics are
 * unchanged; only this diagnostic recorder is suppressed.
 */
export interface CatalogSyncServiceOptions {
  disableDiagnosticRunRecording?: boolean;
}

/**
 * Per-call hooks for `applyCompleteProviderSnapshot`. `onTransactionBegin` fires
 * immediately before the atomic apply transaction starts, so callers can tell a
 * pre-transaction failure (validation/scope) from an attempted-and-rolled-back
 * apply (B2.3: applyAttempted/NOT_ATTEMPTED vs ROLLED_BACK).
 */
export interface ApplySnapshotHooks {
  onTransactionBegin?: () => void;
}

interface AppliedBatch {
  conflicts: SyncConflict[];
  counts: CatalogSyncResult["counts"];
  finishedAt: string;
  transitionedNativeIdentifiers: Set<string>;
  retiredNativeIdentifiers: Set<string>;
  /** Bounded, deterministically sorted per-run retirement audit details. */
  retirementDetails: SyncRunRetirementDetail[];
  retirementsTruncated: boolean;
}

/**
 * Bound for per-run retirement details recorded in `metadata_json`. The
 * reviewed retirement set is 44 rows; 512 keeps the run record bounded
 * while covering any plausible reviewed set. `counts.retirements` always
 * carries the full committed count even when details are truncated.
 */
const MAX_SYNC_RUN_RETIREMENT_DETAILS = 512;

function boundRetirementDetails(details: readonly SyncRunRetirementDetail[]): {
  details: SyncRunRetirementDetail[];
  truncated: boolean;
} {
  const sorted = [...details].sort((a, b) =>
    a.nativeIdentifier.localeCompare(b.nativeIdentifier) ||
    a.oldCanonicalId.localeCompare(b.oldCanonicalId) ||
    a.newCanonicalId.localeCompare(b.newCanonicalId)
  );
  return {
    details: sorted.slice(0, MAX_SYNC_RUN_RETIREMENT_DETAILS),
    truncated: sorted.length > MAX_SYNC_RUN_RETIREMENT_DETAILS
  };
}

/**
 * Run-record metadata carrying the per-run retirement audit details under
 * `retirements` (empty when nothing retired), preserving any batch
 * metadata and any extra keys (e.g. `reconciliation`).
 */
function serializeRunMetadata(
  base: Record<string, unknown> | undefined,
  retirementDetails: readonly SyncRunRetirementDetail[],
  truncated: boolean,
  extra?: Record<string, unknown>
): string {
  return JSON.stringify({
    ...(base ?? {}),
    retirements: retirementDetails,
    ...(truncated ? { retirementsTruncated: true } : {}),
    ...(extra ?? {})
  });
}

interface PreparedRun {
  batch: CatalogSyncBatch;
  runRecord: CatalogSyncRunRecord;
}

/**
 * Only ERROR conflicts fail a run. WARNING/INFO conflicts (for example shared
 * derivative field disagreements) are recorded but do not demote a committed
 * snapshot from COMPLETED to PARTIAL.
 */
function statusFromConflicts(conflicts: SyncConflict[]): SyncRunStatus {
  return conflicts.some((c) => c.severity === "ERROR") ? "FAILED" : "COMPLETED";
}

export class CatalogSyncService {
  constructor(
    private readonly repo: CatalogRepository,
    private readonly options: CatalogSyncServiceOptions = {}
  ) {}

  async applyBatch(rawBatch: CatalogSyncBatch): Promise<CatalogSyncResult> {
    const prepared = await this.prepareRun(rawBatch);
    if ("errorResult" in prepared) return prepared.errorResult;
    const { batch, runRecord } = prepared;
    const conflicts: SyncConflict[] = [];
    try {
      const applied = await this.repo.transaction((tx) => this.applyBatchInTx(tx, batch, runRecord, conflicts));
      return this.successResult(batch, runRecord, applied);
    } catch (e) {
      return this.handleFailure(e, batch, runRecord, conflicts);
    }
  }

  /**
   * The only public path that performs complete-provider-snapshot reconciliation.
   * One transaction covers the batch upserts, the transaction-scoped mapping
   * reconciliation and the same sync-run record update.
   */
  async applyCompleteProviderSnapshot(
    rawBatch: CatalogSyncBatch,
    reconciliation: ProviderReconciliationDescriptor,
    /** Parent-generated run ID (G0-B run-ID threading). Existing callers omit it
     * and keep the generated default; semantics are otherwise unchanged. */
    runId?: string,
    hooks: ApplySnapshotHooks = {}
  ): Promise<CatalogSyncResult> {
    const prepared = await this.prepareRun(rawBatch, runId);
    if ("errorResult" in prepared) return prepared.errorResult;
    const { batch, runRecord } = prepared;
    const conflicts: SyncConflict[] = [];
    // Deterministic scope: exact coverage tuples only, shared with the WP4B read path.
    runRecord.scopeJson = serializeProviderCoverageScope(reconciliation.coverage);
    try {
      hooks.onTransactionBegin?.();
      const applied = await this.repo.transaction(async (tx) => {
        const result = await this.applyBatchInTx(tx, batch, runRecord, conflicts, reconciliation);
        const canReconcile =
          batch.provider === reconciliation.provider &&
          batch.completeness === "COMPLETE" &&
          !result.conflicts.some((c) => c.severity === "ERROR");
        if (canReconcile) {
          await tx.reconcileProviderMappings({
            provider: reconciliation.provider,
            coverage: reconciliation.coverage,
            activeNativeIdentifiers: reconciliation.activeNativeIdentifiers,
            ...(reconciliation.sourceVersion !== undefined ? { sourceVersion: reconciliation.sourceVersion } : {}),
            ...(reconciliation.sourceObservedAt !== undefined ? { sourceObservedAt: reconciliation.sourceObservedAt } : {}),
            now: reconciliation.now,
            ...(result.transitionedNativeIdentifiers.size + result.retiredNativeIdentifiers.size > 0
              ? { excludeNativeIdentifiers: new Set([...result.transitionedNativeIdentifiers, ...result.retiredNativeIdentifiers]) }
              : {}),
            ...(reconciliation.transitions ? { transitions: reconciliation.transitions } : {})
          });
          await tx.updateSyncRun(runRecord.runId, {
            sourceVersion: reconciliation.sourceVersion ?? batch.sourceVersion,
            sourceObservedAt: reconciliation.sourceObservedAt ?? batch.sourceObservedAt,
            metadataJson: serializeRunMetadata(batch.metadata, result.retirementDetails, result.retirementsTruncated, {
              reconciliation: {
                syncedAt: reconciliation.now,
                coverage: reconciliation.coverage
              }
            })
          });
        }
        return result;
      });
      return this.successResult(batch, runRecord, applied);
    } catch (e) {
      return this.handleFailure(e, batch, runRecord, conflicts);
    }
  }

  private async prepareRun(
    rawBatch: CatalogSyncBatch,
    suppliedRunId?: string
  ): Promise<PreparedRun | { errorResult: CatalogSyncResult }> {
    const startedAt = nowIso();
    // G0-B run-ID threading: a supplied parent-generated ID is used verbatim so
    // the committed COMPLETED row carries it; otherwise preserve current behaviour.
    const runId = suppliedRunId ?? makeRunId();
    let batch: CatalogSyncBatch;
    try {
      const raw = rawBatch as any;
      const prefilled = {
        ...raw,
        mappings: Array.isArray(raw?.mappings)
          ? raw.mappings.map((m: any) => ({ ...m, validFrom: m?.validFrom ?? m?.createdAt ?? startedAt }))
          : raw?.mappings
      };
      batch = catalogSyncBatchSchema.parse(prefilled);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const result: CatalogSyncResult = {
        runId,
        status: "FAILED",
        source: rawBatch?.source ?? "unknown",
        completeness: rawBatch?.completeness ?? "PARTIAL",
        startedAt,
        finishedAt: nowIso(),
        counts: { instrumentsReceived: 0, instrumentsUpserted: 0, mappingsReceived: 0, mappingsUpserted: 0, retirements: 0, aliasesReceived: 0, aliasesUpserted: 0, identifiersReceived: 0, identifiersUpserted: 0, conflicts: 1 },
        conflicts: [{ type: "INVALID_BATCH", severity: "ERROR", message: msg }],
        error: msg
      };
      await this.recordRunBestEffort({
        runId,
        source: result.source,
        scopeJson: JSON.stringify(rawBatch?.scope ?? { source: result.source }),
        completeness: result.completeness,
        status: "FAILED",
        startedAt,
        finishedAt: result.finishedAt,
        countsJson: JSON.stringify(result.counts),
        conflictsJson: JSON.stringify(result.conflicts),
        error: result.error,
        metadataJson: serializeRunMetadata(
          rawBatch?.metadata && typeof rawBatch.metadata === "object" && !Array.isArray(rawBatch.metadata)
            ? rawBatch.metadata as Record<string, unknown>
            : undefined,
          [],
          false
        )
      });
      return { errorResult: result };
    }

    const runRecord: CatalogSyncRunRecord = {
      runId,
      source: batch.source,
      provider: batch.provider,
      scopeJson: JSON.stringify(batch.scope),
      completeness: batch.completeness,
      status: "RUNNING",
      startedAt,
      sourceVersion: batch.sourceVersion,
      sourceObservedAt: batch.sourceObservedAt,
      countsJson: JSON.stringify({ instrumentsReceived: batch.instruments.length, instrumentsUpserted: 0, mappingsReceived: batch.mappings.length, mappingsUpserted: 0, retirements: 0, aliasesReceived: batch.aliases.length, aliasesUpserted: 0, identifiersReceived: batch.identifiers.length, identifiersUpserted: 0, conflicts: 0 }),
      conflictsJson: "[]",
      metadataJson: batch.metadata ? JSON.stringify(batch.metadata) : undefined,
      // Eligibility/hash travel in the validated batch field and are persisted
      // here; runs with no resolver (in-process path, parent diagnostics)
      // record eligible = 0 with no hash (database pair CHECK).
      taxonomyEvidenceEligible: batch.taxonomyEvidence?.eligible ?? false,
      taxonomySnapshotHash: batch.taxonomyEvidence?.eligible ? (batch.taxonomyEvidence.snapshotHash ?? null) : null
    };
    return { batch, runRecord };
  }

  /**
   * Single apply implementation shared by `applyBatch` and
   * `applyCompleteProviderSnapshot`. Runs entirely inside the supplied
   * transaction; `applyBatch` is never called unchanged inside another tx.
   */
  private async applyBatchInTx(
    tx: CatalogRepositoryTx,
    batch: CatalogSyncBatch,
    runRecord: CatalogSyncRunRecord,
    conflicts: SyncConflict[],
    reconciliation?: ProviderReconciliationDescriptor
  ): Promise<AppliedBatch> {
    const startedAt = runRecord.startedAt;
    const runId = runRecord.runId;
    const sourceMetaPatches = new Map<string, Record<string, unknown>>();
    let instrumentsUpserted = 0;
    let mappingsUpserted = 0;
    let aliasesUpserted = 0;
    let identifiersUpserted = 0;

    await tx.createSyncRun(runRecord);

    const normalizedInstruments: CanonicalInstrument[] = [];
    const identityToInstrument = new Map<string, CanonicalInstrument>();
    for (const inst of batch.instruments) {
      const n = normalizeInstrument(inst, startedAt);
      const existingInBatch = identityToInstrument.get(n.identityKey);
      if (existingInBatch && existingInBatch.canonicalId !== n.canonicalId) {
        conflicts.push({ type: "DUPLICATE_IDENTITY_IN_BATCH", severity: "ERROR", message: `Duplicate identity key in batch: ${n.identityKey}`, identityKey: n.identityKey, canonicalId: n.canonicalId });
        continue;
      }
      identityToInstrument.set(n.identityKey, n);
      normalizedInstruments.push(n);
    }

    const resolvedIdByIdentity = new Map<string, string>();
    const resolvedIdByIncomingCanonicalId = new Map<string, string>();
    const enrichmentByIdentity = new Map<string, { canonicalId: string; existing: CanonicalInstrument }>();

    // Phase 1: resolve cash underlyings first (existing identity match or symbol-to-ISIN enrichment),
    // independent of input array order. Derivatives are resolved in phase 3 after remapping.
    for (const inst of normalizedInstruments) {
      if (inst.derivative) continue;
      const existing = await tx.getInstrumentByIdentityKey(inst.identityKey);
      if (existing) {
        resolvedIdByIdentity.set(inst.identityKey, existing.canonicalId);
        resolvedIdByIncomingCanonicalId.set(inst.canonicalId, existing.canonicalId);
        continue;
      }
      const enrich = await tryResolveEnrichment(tx, inst);
      if (enrich && "conflict" in enrich) {
        conflicts.push(enrich.conflict);
        continue;
      }
      if (enrich && "canonicalId" in enrich) {
        resolvedIdByIdentity.set(inst.identityKey, enrich.canonicalId);
        resolvedIdByIncomingCanonicalId.set(inst.canonicalId, enrich.canonicalId);
        enrichmentByIdentity.set(inst.identityKey, enrich);
      } else {
        resolvedIdByIdentity.set(inst.identityKey, inst.canonicalId);
        resolvedIdByIncomingCanonicalId.set(inst.canonicalId, inst.canonicalId);
      }
    }

    // Phase 2: remap incoming derivative underlying IDs to resolved canonical IDs and recompute
    // derivative identity keys so identity resolution and persistence use the resolved underlying.
    for (let i = 0; i < normalizedInstruments.length; i++) {
      const inst = normalizedInstruments[i]!;
      if (!inst.derivative) continue;
      const incomingUnderlying = inst.derivative.underlyingCanonicalId;
      const resolvedUnderlying = resolvedIdByIncomingCanonicalId.get(incomingUnderlying) ?? incomingUnderlying;
      if (resolvedUnderlying === incomingUnderlying) continue;
      const oldIdentityKey = inst.identityKey;
      const remapped: CanonicalInstrument = {
        ...inst,
        underlyingCanonicalId: resolvedUnderlying,
        derivative: { ...inst.derivative, underlyingCanonicalId: resolvedUnderlying }
      };
      remapped.identityKey = computeIdentityKey({
        exchange: remapped.exchange,
        segment: remapped.segment,
        instrumentCategory: remapped.instrumentCategory,
        canonicalSymbol: remapped.canonicalSymbol,
        isin: remapped.isin,
        exchangeSecurityId: remapped.exchangeSecurityId,
        stableIdentifier: remapped.stableIdentifier,
        derivative: {
          underlyingCanonicalId: resolvedUnderlying,
          expiryDate: remapped.derivative!.expiryDate,
          strike: remapped.derivative!.strike,
          strikeNormalized: remapped.derivative!.strikeNormalized,
          optionType: remapped.derivative!.optionType
        }
      });
      normalizedInstruments[i] = remapped;
      if (resolvedIdByIdentity.has(oldIdentityKey)) {
        resolvedIdByIdentity.delete(oldIdentityKey);
        resolvedIdByIdentity.set(remapped.identityKey, remapped.canonicalId);
      }
      const enrich = enrichmentByIdentity.get(oldIdentityKey);
      if (enrich) {
        enrichmentByIdentity.delete(oldIdentityKey);
        enrichmentByIdentity.set(remapped.identityKey, enrich);
      }
    }

    // Phase 3: resolve derivatives against their remapped identity keys (no enrichment for derivatives).
    for (const inst of normalizedInstruments) {
      if (!inst.derivative) continue;
      const existing = await tx.getInstrumentByIdentityKey(inst.identityKey);
      if (existing) {
        resolvedIdByIdentity.set(inst.identityKey, existing.canonicalId);
        resolvedIdByIncomingCanonicalId.set(inst.canonicalId, existing.canonicalId);
      } else {
        resolvedIdByIdentity.set(inst.identityKey, inst.canonicalId);
        resolvedIdByIncomingCanonicalId.set(inst.canonicalId, inst.canonicalId);
      }
    }

    // Final duplicate detection after all resolution/remapping. The pre-remap identityToInstrument
    // map cannot catch collisions created by underlying-ID remapping or enrichment convergence.
    const finalIdentityOwners = new Map<string, string>();
    const resolvedIdOwners = new Map<string, string>();
    for (const inst of normalizedInstruments) {
      const resolvedId = resolvedIdByIdentity.get(inst.identityKey) ?? inst.canonicalId;
      const priorIdentityOwner = finalIdentityOwners.get(inst.identityKey);
      if (priorIdentityOwner && priorIdentityOwner !== inst.canonicalId) {
        conflicts.push({
          type: "DUPLICATE_IDENTITY_IN_BATCH",
          severity: "ERROR",
          message: `Distinct incoming instruments resolve to the same final identity: ${inst.identityKey}`,
          identityKey: inst.identityKey,
          canonicalId: inst.canonicalId,
          details: { otherCanonicalId: priorIdentityOwner }
        });
      } else {
        finalIdentityOwners.set(inst.identityKey, inst.canonicalId);
      }
      const priorResolvedOwner = resolvedIdOwners.get(resolvedId);
      if (priorResolvedOwner && priorResolvedOwner !== inst.canonicalId) {
        conflicts.push({
          type: "DUPLICATE_IDENTITY_IN_BATCH",
          severity: "ERROR",
          message: `Distinct incoming instruments resolve to the same canonical instrument: ${resolvedId}`,
          canonicalId: inst.canonicalId,
          details: { resolvedCanonicalId: resolvedId, otherCanonicalId: priorResolvedOwner }
        });
      } else {
        resolvedIdOwners.set(resolvedId, inst.canonicalId);
      }
    }

    const resolveCanonicalId = async (candidateId: string): Promise<string | null> => {
      const byIncoming = resolvedIdByIncomingCanonicalId.get(candidateId);
      if (byIncoming) return byIncoming;
      const byId = await tx.getInstrumentByCanonicalId(candidateId);
      if (byId) return byId.canonicalId;
      const byKey = await tx.getInstrumentByIdentityKey(candidateId);
      if (byKey) return byKey.canonicalId;
      return null;
    };

    // Pre-resolve importing-provider mappings by canonical ID so shared-field
    // analysis can find the mapping(s) for each derivative during the upsert pass.
    const nativeIdsByCanonicalId = new Map<string, string[]>();
    if (batch.provider) {
      for (const m of batch.mappings) {
        if (m.provider !== batch.provider) continue;
        const target = await resolveCanonicalId(m.canonicalId);
        if (!target) continue;
        const list = nativeIdsByCanonicalId.get(target) ?? [];
        list.push(m.nativeIdentifier);
        nativeIdsByCanonicalId.set(target, list);
      }
    }

    // A6: bulk prefetch current and latest mappings for all batch mappings (provider-scoped).
    const mappingCtx: MappingWriteContext = {
      now: reconciliation?.now ?? startedAt,
      importTimestamp: batch.sourceObservedAt ?? reconciliation?.sourceObservedAt ?? reconciliation?.now ?? startedAt
    };
    const currentMappingsByKey = new Map<string, ProviderInstrumentMapping>();
    const latestMappingsByKey = new Map<string, ProviderInstrumentMapping>();
    if (batch.mappings.length > 0) {
      const byProvider = new Map<string, Set<string>>();
      for (const m of batch.mappings) {
        const set = byProvider.get(m.provider) ?? new Set<string>();
        set.add(m.nativeIdentifier);
        byProvider.set(m.provider, set);
      }
      for (const [provider, idsSet] of byProvider) {
        const ids = Array.from(idsSet);
        const [prefetchedCurrent, prefetchedLatest] = await Promise.all([
          tx.getCurrentMappingsBulk(provider, ids),
          tx.getLatestMappingsBulk(provider, ids)
        ]);
        for (const [nativeId, v] of prefetchedCurrent) currentMappingsByKey.set(`${provider}\u0000${nativeId}`, v);
        for (const [nativeId, v] of prefetchedLatest) latestMappingsByKey.set(`${provider}\u0000${nativeId}`, v);
      }
    }
    const transitionedKeys = new Set<string>();
    const retiredKeys = new Set<string>();
    const retirementDetails: SyncRunRetirementDetail[] = [];
    // Deterministic expiry retirement (plan §9): the snapshot date is the
    // actual verified date of the master being applied, taken only from
    // the verified-complete attestation object. There is deliberately no
    // fallback to the flat reconciliation snapshot date, the
    // source-observed date, or the run start time: without a verified
    // attestation snapshot date, prepareRetirement returns null
    // (KEEP_CONFLICT) for every candidate.
    const runSnapshotDate = reconciliation?.verifiedCompleteMaster?.snapshotDate
      ?? reconciliation?.expiryRetirementMaster?.verifiedCompleteMaster?.snapshotDate
      ?? null;

    const mergedInstruments: CanonicalInstrument[] = [];
    // Persist cash underlyings before derivatives so derivative_contracts FK references resolve
    // regardless of input array order. Identity resolution above is order-independent.
    const orderedForUpsert = [...normalizedInstruments].sort((a, b) => (a.derivative ? 1 : 0) - (b.derivative ? 1 : 0));
    for (const inst of orderedForUpsert) {
      const canonicalId = resolvedIdByIdentity.get(inst.identityKey);
      if (!canonicalId) continue; // had conflict
      const existingByKey = await tx.getInstrumentByIdentityKey(inst.identityKey);
      const enrichment = enrichmentByIdentity.get(inst.identityKey);
      const existing = existingByKey ?? enrichment?.existing ?? (await tx.getInstrumentByCanonicalId(canonicalId));
      if (existingByKey && existingByKey.canonicalId !== canonicalId) {
        conflicts.push({ type: "AMBIGUOUS_IDENTITY", severity: "ERROR", message: `Identity key resolves to different canonical id`, identityKey: inst.identityKey, canonicalId: existingByKey.canonicalId });
        continue;
      }
      let merged: CanonicalInstrument;
      if (existing) {
        // if enrichment, allow identity to evolve to stronger basis but keep canonicalId
        const incomingForMerge = { ...inst, canonicalId: existing.canonicalId };
        merged = mergeInstrument(existing, incomingForMerge as CanonicalInstrument, startedAt);
        // if enrichment changed identity key, ensure no collision
        if (merged.identityKey !== existing.identityKey) {
          const colliding = await tx.getInstrumentByIdentityKey(merged.identityKey);
          if (colliding && colliding.canonicalId !== existing.canonicalId) {
            conflicts.push({ type: "AMBIGUOUS_IDENTITY", severity: "ERROR", message: "Enriched identity collides with different canonical instrument", identityKey: merged.identityKey, canonicalId: existing.canonicalId });
            continue;
          }
        }
      } else {
        merged = { ...inst, canonicalId, updatedAt: startedAt, createdAt: inst.createdAt ?? startedAt };
      }

      // Shared derivative field rule (§4.2): compare populated shared attributes
      // against the existing canonical derivative before persisting. Only mappings
      // belonging to the importing provider are annotated.
      if (batch.provider && merged.derivative) {
        const incomingDerivative = merged.derivative;
        const nativeIds = nativeIdsByCanonicalId.get(merged.canonicalId) ?? [];
        for (const nativeIdentifier of nativeIds) {
          const existingMap = currentMappingsByKey.get(`${batch.provider}\u0000${nativeIdentifier}`);
          // P1: only reuse derivativeAttributes from a mapping that belongs to the same
          // canonical identity. During canonical transitions the current mapping belongs
          // to the old canonical and its derivative metadata must not leak to the new one.
          const sameCanonicalMap = existingMap?.canonicalId === merged.canonicalId ? existingMap : undefined;
          const analysis = analyzeSharedDerivativeFields({
            existing: existing?.derivative,
            incoming: incomingDerivative,
            lastRecorded: sameCanonicalMap?.sourceMeta?.[DERIVATIVE_ATTRIBUTES_META_KEY] as Record<string, unknown> | undefined,
            provider: batch.provider,
            nativeIdentifier,
            canonicalId: merged.canonicalId,
            source: batch.source,
            preserveLifecycle: true
          });
          merged.derivative = analysis.canonicalDerivative;
          conflicts.push(...analysis.warnings);
          const key = `${batch.provider}\u0000${nativeIdentifier}`;
          sourceMetaPatches.set(key, {
            ...(sourceMetaPatches.get(key) ?? {}),
            [DERIVATIVE_ATTRIBUTES_META_KEY]: analysis.derivativeAttributes
          });
        }
      }

      await tx.upsertInstrument(merged);
      instrumentsUpserted++;
      mergedInstruments.push(merged);

      // identifier history: derived + explicit
      const derived = deriveIdentifiers(merged, batch.source, startedAt);
      // Supersede previous CURRENT identifiers of the same type/namespace/scope for
      // THIS canonical only. Use the existing canonical-ID-indexed access path so
      // unrelated canonical instruments sharing the same scope are never
      // materialized (WP1-A). `merged.canonicalId` is final here: the merge branch
      // above pins it to the resolved existing canonical ID (or the resolved
      // incoming canonical ID for a new instrument) before this point.
      const canonicalHistory = derived.some((id) => id.status === "CURRENT")
        ? await tx.listIdentifiersByCanonicalId(merged.canonicalId)
        : [];
      for (const id of derived) {
        if (id.status === "CURRENT") {
          for (const cur of canonicalHistory) {
            if (
              cur.identifierType === id.identifierType &&
              cur.identifierNamespace === id.identifierNamespace &&
              cur.exchangeScope === id.exchangeScope &&
              cur.segmentScope === id.segmentScope &&
              cur.status === "CURRENT" &&
              cur.identifierNormalized !== id.identifierNormalized
            ) {
              await tx.upsertIdentifier({ ...cur, status: "SUPERSEDED", validTo: cur.validTo ?? startedAt, updatedAt: startedAt });
              identifiersUpserted++;
            }
          }
        }
        await tx.upsertIdentifier(id);
        identifiersUpserted++;
      }
      // if enrichment happened, mark previous symbol as historical for this canonical (preserve history)
      if (enrichment && existing && !existing.isin && merged.isin) {
        const oldSymNorm = normalizeAliasValue(existing.canonicalSymbol);
        if (oldSymNorm !== normalizeAliasValue(merged.canonicalSymbol)) {
          const oldSym = normalizeIdentifier({
            canonicalId: existing.canonicalId,
            identifierType: "SYMBOL",
            identifierNamespace: existing.exchange,
            identifierValue: existing.canonicalSymbol,
            identifierNormalized: oldSymNorm,
            exchange: existing.exchange,
            segment: existing.segment,
            exchangeScope: normalizeScope(existing.exchange),
            segmentScope: normalizeScope(existing.segment),
            source: batch.source,
            status: "HISTORICAL",
            validTo: startedAt,
            createdAt: startedAt,
            updatedAt: startedAt
          }, startedAt);
          await tx.upsertIdentifier(oldSym);
          identifiersUpserted++;
        }
      }
    }

    // Two-phase: all instruments (including new underlyings) are now persisted, so derivative
    // compatibility can be validated independent of input array order. Any ERROR conflict rolls
    // back the whole transaction below, preserving atomicity.
    for (const merged of mergedInstruments) {
      if (!merged.derivative) continue;
      const underlying = await tx.getInstrumentByCanonicalId(merged.derivative.underlyingCanonicalId);
      if (!underlying) {
        conflicts.push({ type: "DERIVATIVE_UNDERLYING_MISSING", severity: "ERROR", message: "Derivative underlying canonical instrument not found", canonicalId: merged.canonicalId, details: { underlyingCanonicalId: merged.derivative.underlyingCanonicalId } });
        continue;
      }
      if (underlying.exchange !== merged.exchange) {
        conflicts.push({ type: "DERIVATIVE_UNDERLYING_INCOMPATIBLE", severity: "ERROR", message: "Derivative and underlying exchange must match", canonicalId: merged.canonicalId, details: { exchange: merged.exchange, underlyingExchange: underlying.exchange } });
        continue;
      }
      const isStockDeriv = merged.instrumentCategory === "STOCK_FUTURE" || merged.instrumentCategory === "STOCK_OPTION";
      const isIndexDeriv = merged.instrumentCategory === "INDEX_FUTURE" || merged.instrumentCategory === "INDEX_OPTION";
      if (isStockDeriv && underlying.instrumentCategory !== "EQUITY") {
        conflicts.push({ type: "DERIVATIVE_UNDERLYING_INCOMPATIBLE", severity: "ERROR", message: "Stock derivative underlying must be an exchange-specific cash equity", canonicalId: merged.canonicalId, details: { underlyingCategory: underlying.instrumentCategory } });
        continue;
      }
      if (isIndexDeriv && underlying.instrumentCategory !== "INDEX") {
        conflicts.push({ type: "DERIVATIVE_UNDERLYING_INCOMPATIBLE", severity: "ERROR", message: "Index derivative underlying must be an exchange-specific cash index", canonicalId: merged.canonicalId, details: { underlyingCategory: underlying.instrumentCategory } });
        continue;
      }
    }

    const transitionsByKey = new Map<string, AuthorizedMappingTransition>();
    for (const t of reconciliation?.transitions ?? []) {
      transitionsByKey.set(`${t.provider}\u0000${t.nativeIdentifier}`, t);
    }
    const seenMappingKeys = new Set<string>();

    // A1.3: prepare mapping operations, then execute. No transition through upsertMapping.
    const preparedMappingOps: PreparedMappingWrite[] = [];
    for (const m of batch.mappings) {
      const nm = normalizeMapping(m, startedAt);
      const patch = sourceMetaPatches.get(`${nm.provider}\u0000${nm.nativeIdentifier}`);
      if (patch) nm.sourceMeta = { ...(nm.sourceMeta ?? {}), ...patch };
      const targetCanonicalId = await resolveCanonicalId(nm.canonicalId);
      if (!targetCanonicalId) {
        preparedMappingOps.push({ kind: "conflict", conflict: { type: "MAPPING_UNKNOWN_CANONICAL", severity: "ERROR", message: `Mapping refers to unknown canonical instrument`, provider: nm.provider, nativeIdentifier: nm.nativeIdentifier, canonicalId: nm.canonicalId } });
        continue;
      }
      nm.canonicalId = targetCanonicalId;

      const key = `${nm.provider}\u0000${nm.nativeIdentifier}`;
      if (seenMappingKeys.has(key)) {
        preparedMappingOps.push({ kind: "conflict", conflict: { type: "DUPLICATE_BATCH_MAPPING_KEY", severity: "ERROR", message: `Duplicate mapping key in batch: ${nm.provider}:${nm.nativeIdentifier}`, provider: nm.provider, nativeIdentifier: nm.nativeIdentifier, canonicalId: targetCanonicalId } });
        continue;
      }
      seenMappingKeys.add(key);
      const transition = transitionsByKey.get(key);
      const currentMap = currentMappingsByKey.get(key);

      if (transition) {
        if (transition.newCanonicalId !== targetCanonicalId) {
          preparedMappingOps.push({ kind: "conflict", conflict: { type: "MAPPING_TRANSITION_INVALID", severity: "ERROR", message: "Transition target canonical mismatch", provider: nm.provider, nativeIdentifier: nm.nativeIdentifier, canonicalId: targetCanonicalId, details: { expected: transition.newCanonicalId } } });
          continue;
        }
        preparedMappingOps.push({
          kind: "transition",
          input: {
            transition,
            incomingMapping: nm,
            now: startedAt,
            ...(patch ? { sourceMetaPatch: patch } : {})
          }
        });
        continue;
      }

      if (currentMap && currentMap.canonicalId !== targetCanonicalId) {
        // Deterministic expiry retirement (plan §9): evaluated before
        // emitting AMBIGUOUS_MAPPING. Only the single eight-condition
        // rule retires; anything else keeps the ordinary conflict.
        const retireInput = await this.prepareRetirement(tx, reconciliation, runSnapshotDate, startedAt, nm, targetCanonicalId, currentMap, patch);
        if (retireInput) {
          preparedMappingOps.push({ kind: "retire", input: retireInput });
          continue;
        }
        preparedMappingOps.push({ kind: "conflict", conflict: { type: "AMBIGUOUS_MAPPING", severity: "ERROR", message: `Provider native identifier already mapped to different canonical instrument`, provider: nm.provider, nativeIdentifier: nm.nativeIdentifier, canonicalId: targetCanonicalId, details: { existingCanonicalId: currentMap.canonicalId } } });
        continue;
      }

      preparedMappingOps.push({
        kind: "upsert",
        mapping: nm,
        ctx: { ...mappingCtx, ...(patch ? { sourceMetaPatch: patch } : {}) }
      });
    }

    for (const op of preparedMappingOps) {
      if (op.kind === "conflict") {
        conflicts.push(op.conflict);
        continue;
      }
      if (op.kind === "transition") {
        const t = op.input.transition;
        const nm = op.input.incomingMapping;
        const key = `${t.provider}\u0000${t.nativeIdentifier}`;
        try {
          const tRes = await tx.transitionMapping({
            ...op.input,
            preloadedCurrent: currentMappingsByKey.get(key) ?? null,
            preloadedLatest: latestMappingsByKey.get(key) ?? null
          });
          transitionedKeys.add(nm.nativeIdentifier);
          mappingsUpserted++;
          currentMappingsByKey.set(key, tRes.mapping);
          latestMappingsByKey.set(key, tRes.mapping);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const type = msg.includes("TRANSITION_EVIDENCE_CONFLICT") ? "TRANSITION_EVIDENCE_CONFLICT"
            : msg.includes("MAPPING_TRANSITION_REQUIRED") ? "MAPPING_TRANSITION_REQUIRED"
            : msg.includes("MAPPING_TRANSITION_INVALID") ? "MAPPING_TRANSITION_INVALID"
            : msg.includes("MAPPING_INTERVAL_INVALID") ? "MAPPING_INTERVAL_INVALID"
            : msg.includes("TRANSITION_NOT_REQUIRED") ? "TRANSITION_NOT_REQUIRED"
            : "MAPPING_TRANSITION_FAILED";
          conflicts.push({ type, severity: "ERROR", message: msg, provider: nm.provider, nativeIdentifier: nm.nativeIdentifier, canonicalId: nm.canonicalId });
        }
        continue;
      }

      if (op.kind === "retire") {
        const input = op.input;
        const nm = input.incomingMapping;
        const key = `${nm.provider}\u0000${nm.nativeIdentifier}`;
        try {
          const rRes = await tx.retireMapping!(input);
          retiredKeys.add(nm.nativeIdentifier);
          retirementDetails.push({
            nativeIdentifier: input.retirement.nativeIdentifier,
            oldCanonicalId: input.retirement.oldCanonicalId,
            newCanonicalId: input.retirement.newCanonicalId,
            oldExpiry: input.retirement.oldExpiry,
            reason: EXPIRY_RETIREMENT_REASON
          });
          mappingsUpserted++;
          currentMappingsByKey.set(key, rRes.mapping);
          latestMappingsByKey.set(key, rRes.mapping);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          conflicts.push({ type: "AMBIGUOUS_MAPPING", severity: "ERROR", message: `Provider native identifier already mapped to different canonical instrument`, provider: nm.provider, nativeIdentifier: nm.nativeIdentifier, canonicalId: nm.canonicalId, details: { existingCanonicalId: currentMappingsByKey.get(key)?.canonicalId, retirementRejected: msg } });
        }
        continue;
      }

      // kind === "upsert"
      const nm = op.mapping;
      const key = `${nm.provider}\u0000${nm.nativeIdentifier}`;
      const currentMap = currentMappingsByKey.get(key);
      // A3-temporal/A5.2: if reconciliation will close this key (absent from active set)
      // and the latest row is already closed for the same canonical, skip reactivation.
      // Reconciliation has no current row to close; reactivating would create a current row
      // that reconciliation then closes at the same boundary (MAPPING_INTERVAL_INVALID).
      if (reconciliation && !reconciliation.activeNativeIdentifiers.has(nm.nativeIdentifier)) {
        const latest = latestMappingsByKey.get(key);
        if (!currentMap && latest && latest.canonicalId === nm.canonicalId && latest.validTo) {
          continue;
        }
      }
      try {
        const uRes = await tx.upsertMapping(nm, {
          ...op.ctx,
          preloadedCurrent: currentMappingsByKey.get(key) ?? null,
          preloadedLatest: latestMappingsByKey.get(key) ?? null
        });
        mappingsUpserted++;
        currentMappingsByKey.set(key, uRes.mapping);
        latestMappingsByKey.set(key, uRes.mapping);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const type = msg.includes("MAPPING_TRANSITION_REQUIRED") ? "MAPPING_TRANSITION_REQUIRED"
          : msg.includes("MAPPING_INTERVAL_INVALID") ? "MAPPING_INTERVAL_INVALID"
          : "MAPPING_UPSERT_FAILED";
        conflicts.push({ type, severity: "ERROR", message: msg, provider: nm.provider, nativeIdentifier: nm.nativeIdentifier, canonicalId: nm.canonicalId });
      }
    }

    for (const a of batch.aliases) {
      const na = normalizeAlias(a, startedAt);
      const targetCanonicalId = await resolveCanonicalId(na.canonicalId);
      if (!targetCanonicalId) {
        conflicts.push({ type: "ALIAS_UNKNOWN_CANONICAL", severity: "ERROR", message: `Alias refers to unknown canonical instrument`, canonicalId: na.canonicalId, details: { alias: na.alias } });
        continue;
      }
      const merged: InstrumentAlias = { ...na, canonicalId: targetCanonicalId, updatedAt: startedAt, createdAt: na.createdAt ?? startedAt };
      await tx.upsertAlias(merged);
      aliasesUpserted++;
    }

    for (const id of batch.identifiers) {
      const nid = normalizeIdentifier(id, startedAt);
      const targetCanonicalId = await resolveCanonicalId(nid.canonicalId);
      if (!targetCanonicalId) {
        conflicts.push({ type: "IDENTIFIER_UNKNOWN_CANONICAL", severity: "ERROR", message: `Identifier refers to unknown canonical instrument`, canonicalId: nid.canonicalId, details: { identifierType: nid.identifierType, identifierValue: nid.identifierValue } });
        continue;
      }
      await tx.upsertIdentifier({ ...nid, canonicalId: targetCanonicalId, updatedAt: startedAt, createdAt: nid.createdAt ?? startedAt });
      identifiersUpserted++;
    }

    // Taxonomy evidence (Stage 3) + derivation (Stage 4): evidence is
    // written in this same transaction after canonical ID resolution, so
    // evidence follows any incoming->resolved canonical remapping.
    // Derivation then runs inside the transaction: the importing
    // provider's signal comes from the evidence rows written by this run
    // (keyed by runId; the run is still RUNNING here, so it is never
    // selected as a completed run), and the other provider's signal comes
    // from its latest eligible run. SET/CLEAR update the link; UNCHANGED
    // (no signals) preserves any existing link. An ineligible run writes
    // no evidence and derives nothing, so it never replaces the last
    // valid taxonomy snapshot.
    const insertedTaxonomyEvidence: Array<{ canonicalId: string; provider: string; outcome: string; taxonomyId?: string; candidates?: string[] }> = [];
    if (batch.taxonomyEvidence?.eligible) {
      for (const row of batch.taxonomyEvidence.rows) {
        const targetCanonicalId = resolvedIdByIncomingCanonicalId.get(row.canonicalId) ?? await resolveCanonicalId(row.canonicalId);
        if (!targetCanonicalId) {
          conflicts.push({ type: "TAXONOMY_EVIDENCE_UNKNOWN_CANONICAL", severity: "ERROR", message: `Taxonomy evidence refers to unknown canonical instrument`, canonicalId: row.canonicalId, provider: row.provider, nativeIdentifier: row.nativeId, details: { sourceField: row.sourceField } });
          continue;
        }
        await tx.insertTaxonomyEvidence({ ...row, runId, canonicalId: targetCanonicalId });
        insertedTaxonomyEvidence.push({
          canonicalId: targetCanonicalId,
          provider: row.provider,
          outcome: row.outcome,
          ...(row.taxonomyId !== undefined ? { taxonomyId: row.taxonomyId } : {}),
          ...(row.candidates !== undefined ? { candidates: [...row.candidates] } : {})
        });
      }

      if (
        insertedTaxonomyEvidence.length > 0 &&
        typeof tx.updateInstrumentTaxonomyLink === "function"
      ) {
        const currentByCanonical = new Map<string, typeof insertedTaxonomyEvidence>();
        for (const ev of insertedTaxonomyEvidence) {
          const list = currentByCanonical.get(ev.canonicalId) ?? [];
          list.push(ev);
          currentByCanonical.set(ev.canonicalId, list);
        }
        const latestRunByProvider = new Map<string, CatalogSyncRunRecord | null>();
        const latestRunFor = async (provider: string): Promise<CatalogSyncRunRecord | null> => {
          if (latestRunByProvider.has(provider)) return latestRunByProvider.get(provider) ?? null;
          let found: CatalogSyncRunRecord | null = null;
          if (typeof tx.getLatestEligibleTaxonomyRun === "function" && (provider === "UPSTOX" || provider === "FYERS")) {
            const source = provider === "UPSTOX" ? UPSTOX_SOURCE : FYERS_SOURCE;
            const coverage = provider === "UPSTOX" ? UPSTOX_COVERAGE : FYERS_COVERAGE;
            found = await tx.getLatestEligibleTaxonomyRun({
              provider,
              source,
              scopeJson: serializeProviderCoverageScope(coverage)
            });
          }
          latestRunByProvider.set(provider, found);
          return found;
        };

        for (const [canonicalId, currentRows] of currentByCanonical) {
          const signals: TaxonomyProviderSignal[] = [];
          const currentProviders = [...new Set(currentRows.map((r) => r.provider))];
          for (const p of currentProviders) {
            signals.push({ provider: p, evidence: currentRows.filter((r) => r.provider === p), eligible: true });
          }
          for (const other of ["UPSTOX", "FYERS"] as const) {
            if (currentProviders.includes(other)) continue;
            const latest = await latestRunFor(other);
            if (!latest) continue;
            if (typeof tx.listTaxonomyEvidenceByRun !== "function") continue;
            const otherRows = await tx.listTaxonomyEvidenceByRun(latest.runId, canonicalId);
            if (otherRows.length === 0) continue; // absent in latest run: no signal
            signals.push({
              provider: other,
              evidence: otherRows.map((r) => ({
                provider: r.provider,
                outcome: r.outcome,
                taxonomyId: r.taxonomyId ?? null,
                candidates: r.candidates ?? null
              })),
              eligible: true
            });
          }
          const derivation = deriveTaxonomyLink(signals);
          if (derivation.action === "SET") {
            await tx.updateInstrumentTaxonomyLink(canonicalId, derivation.taxonomyId, runId);
          } else if (derivation.action === "CLEAR") {
            await tx.updateInstrumentTaxonomyLink(canonicalId, null, runId);
          }
          // UNCHANGED: preserve the existing link (no signal exists).
        }
      }
    }

    const hasErrors = conflicts.some((c) => c.severity === "ERROR");
    if (hasErrors) {
      throw new SyncConflictError(conflicts);
    }

    const finishedAt = nowIso();
    const boundedRetirements = boundRetirementDetails(retirementDetails);
    const counts = {
      instrumentsReceived: batch.instruments.length,
      instrumentsUpserted,
      mappingsReceived: batch.mappings.length,
      mappingsUpserted,
      retirements: retiredKeys.size,
      aliasesReceived: batch.aliases.length,
      aliasesUpserted,
      identifiersReceived: batch.identifiers.length,
      identifiersUpserted,
      conflicts: conflicts.length
    };
    await tx.updateSyncRun(runId, {
      status: statusFromConflicts(conflicts),
      finishedAt,
      countsJson: JSON.stringify(counts),
      conflictsJson: JSON.stringify(conflicts),
      metadataJson: serializeRunMetadata(batch.metadata, boundedRetirements.details, boundedRetirements.truncated)
    });
    return {
      conflicts,
      counts,
      finishedAt,
      transitionedNativeIdentifiers: transitionedKeys,
      retiredNativeIdentifiers: retiredKeys,
      retirementDetails: boundedRetirements.details,
      retirementsTruncated: boundedRetirements.truncated
    };
  }

  /**
   * Deterministic expiry-retirement evaluation for one mapping collision
   * (plan §9). Gathers the stored mapping id, old/incoming
   * derivative-contract evidence and the run's verified complete-master
   * evidence inside the apply transaction and runs the pure rule matcher.
   * The descriptor is never consulted. Returns null (keep the ordinary
   * AMBIGUOUS_MAPPING conflict) unless all eight conditions hold; never
   * throws for a non-match.
   */
  private async prepareRetirement(
    tx: CatalogRepositoryTx,
    reconciliation: ProviderReconciliationDescriptor | undefined,
    runSnapshotDate: string | null,
    startedAt: string,
    nm: ProviderInstrumentMapping,
    targetCanonicalId: string,
    currentMap: ProviderInstrumentMapping,
    patch: Record<string, unknown> | undefined
  ): Promise<RetireMappingInput | null> {
    if (!reconciliation || typeof tx.retireMapping !== "function") return null;
    const nested = reconciliation.expiryRetirementMaster;
    const verifiedCompleteMaster = reconciliation.verifiedCompleteMaster
      ?? nested?.verifiedCompleteMaster ?? null;
    const masterContractIdentityKeys = reconciliation.masterContractIdentityKeys
      ?? nested?.masterContractIdentityKeys ?? null;
    const masterRawContractIdentityKeys = reconciliation.masterRawContractIdentityKeys
      ?? nested?.masterRawContractIdentityKeys ?? null;
    const pinnedMasterRowsByNativeIdentifier = reconciliation.pinnedMasterRowsByNativeIdentifier
      ?? nested?.pinnedMasterRowsByNativeIdentifier ?? null;
    // Defense-in-depth: retirement requires the verified attestation
    // object itself (complete === true) with a snapshot date. The flat
    // masterComplete/masterSha256/snapshotDate combination is ignored,
    // and the snapshot date never falls back to startedAt/sourceObservedAt.
    if (!verifiedCompleteMaster || verifiedCompleteMaster.complete !== true) return null;
    if (!verifiedCompleteMaster.snapshotDate || !runSnapshotDate) return null;
    if (!masterContractIdentityKeys || !pinnedMasterRowsByNativeIdentifier) return null;
    const oldMappingId = typeof tx.getCurrentMappingId === "function"
      ? await tx.getCurrentMappingId(nm.provider, nm.nativeIdentifier)
      : null;
    const [oldInstrument, newInstrument] = await Promise.all([
      tx.getInstrumentByCanonicalId(currentMap.canonicalId),
      tx.getInstrumentByCanonicalId(targetCanonicalId)
    ]);
    const metaString = (mapping: ProviderInstrumentMapping, key: string): string | null => {
      const value = mapping.sourceMeta?.[key];
      return typeof value === "string" && value.length > 0 ? value : null;
    };
    const oldUnderlyingKey = metaString(currentMap, "underlying_key");
    // Raw-underlying absence check is mandatory when the old contract's
    // underlying key is known: an absent raw identity set keeps the
    // conflict (KEEP_CONFLICT) instead of silently skipping the check.
    // The pure rule rejects the same case (RAW_CONTRACT_IDENTITY_KEYS_MISSING).
    if (oldUnderlyingKey && !masterRawContractIdentityKeys) return null;
    const contractEvidence = (instrument: CanonicalInstrument | null) =>
      instrument?.derivative
        ? {
            expiryDate: instrument.derivative.expiryDate,
            contractSource: instrument.derivative.contractSource ?? null,
            contractObservedAt: instrument.derivative.contractObservedAt ?? null,
            underlyingCanonicalId: instrument.derivative.underlyingCanonicalId,
            strike: instrument.derivative.strike ?? null,
            strikeNormalized: instrument.derivative.strikeNormalized ?? null,
            optionType: instrument.derivative.optionType ?? null
          }
        : null;
    const evaluation = evaluateExpiryRetirementRule({
      candidate: {
        provider: nm.provider,
        nativeIdentifier: nm.nativeIdentifier,
        segment: nm.segment,
        currentSegment: currentMap.segment,
        oldCanonicalId: currentMap.canonicalId,
        newCanonicalId: targetCanonicalId,
        oldMappingId,
        oldValidFrom: currentMap.validFrom ?? currentMap.createdAt,
        incomingValidFrom: nm.validFrom,
        storedNativeExchangeToken: currentMap.nativeExchangeToken ?? null,
        incomingNativeExchangeToken: nm.nativeExchangeToken ?? null,
        storedInstrumentKey: metaString(currentMap, "instrument_key"),
        incomingInstrumentKey: metaString(nm, "instrument_key")
      },
      evidence: {
        verifiedCompleteMaster,
        contractIdentityKeys: masterContractIdentityKeys,
        rawContractIdentityKeys: masterRawContractIdentityKeys,
        pinnedMasterRowsByNativeIdentifier,
        oldContract: contractEvidence(oldInstrument),
        newContract: contractEvidence(newInstrument),
        oldUnderlyingKey
      }
    });
    if (!evaluation.applies) return null;
    return {
      retirement: evaluation.retirement,
      masterSha256: evaluation.retirement.masterSha256,
      snapshotDate: evaluation.retirement.snapshotDate,
      incomingMapping: nm,
      boundary: nm.validFrom,
      now: startedAt,
      ...(patch ? { sourceMetaPatch: patch } : {})
    };
  }

  private successResult(batch: CatalogSyncBatch, runRecord: CatalogSyncRunRecord, applied: AppliedBatch): CatalogSyncResult {
    return {
      runId: runRecord.runId,
      status: statusFromConflicts(applied.conflicts),
      source: batch.source,
      completeness: batch.completeness,
      startedAt: runRecord.startedAt,
      finishedAt: applied.finishedAt,
      counts: applied.counts,
      conflicts: applied.conflicts
    };
  }

  private async handleFailure(
    e: unknown,
    batch: CatalogSyncBatch,
    runRecord: CatalogSyncRunRecord,
    conflicts: SyncConflict[]
  ): Promise<CatalogSyncResult> {
    if (e instanceof SyncConflictError) {
      const result: CatalogSyncResult = {
        runId: runRecord.runId,
        status: "FAILED",
        source: batch.source,
        completeness: batch.completeness,
        startedAt: runRecord.startedAt,
        finishedAt: nowIso(),
        counts: {
          instrumentsReceived: batch.instruments.length,
          instrumentsUpserted: 0,
          mappingsReceived: batch.mappings.length,
          mappingsUpserted: 0,
          retirements: 0,
          aliasesReceived: batch.aliases.length,
          aliasesUpserted: 0,
          identifiersReceived: batch.identifiers.length,
          identifiersUpserted: 0,
          conflicts: e.conflicts.length
        },
        conflicts: e.conflicts,
        error: "Sync failed due to conflicts; transaction rolled back"
      };
      await this.recordRunBestEffort({
        runId: runRecord.runId,
        source: batch.source,
        provider: batch.provider,
        scopeJson: runRecord.scopeJson,
        completeness: batch.completeness,
        status: "FAILED",
        startedAt: runRecord.startedAt,
        finishedAt: result.finishedAt,
        sourceVersion: batch.sourceVersion,
        sourceObservedAt: batch.sourceObservedAt,
        countsJson: JSON.stringify(result.counts),
        conflictsJson: JSON.stringify(result.conflicts),
        error: result.error,
        metadataJson: serializeRunMetadata(batch.metadata, [], false)
      });
      return result;
    }
    const msg = e instanceof Error ? e.message : String(e);
    const result: CatalogSyncResult = {
      runId: runRecord.runId,
      status: "FAILED",
      source: batch.source,
      completeness: batch.completeness,
      startedAt: runRecord.startedAt,
      finishedAt: nowIso(),
      counts: {
        instrumentsReceived: batch.instruments.length,
        instrumentsUpserted: 0,
        mappingsReceived: batch.mappings.length,
        mappingsUpserted: 0,
        retirements: 0,
        aliasesReceived: batch.aliases.length,
        aliasesUpserted: 0,
        identifiersReceived: batch.identifiers.length,
        identifiersUpserted: 0,
        conflicts: conflicts.length
      },
      conflicts,
      error: msg
    };
    await this.recordRunBestEffort({
      runId: runRecord.runId,
      source: batch.source,
      provider: batch.provider,
      scopeJson: runRecord.scopeJson,
      completeness: batch.completeness,
      status: "FAILED",
      startedAt: runRecord.startedAt,
      finishedAt: result.finishedAt,
      sourceVersion: batch.sourceVersion,
      sourceObservedAt: batch.sourceObservedAt,
      countsJson: JSON.stringify(result.counts),
      conflictsJson: JSON.stringify(result.conflicts),
      error: result.error,
      metadataJson: serializeRunMetadata(batch.metadata, [], false)
    });
    return result;
  }

  private async recordRunBestEffort(run: CatalogSyncRunRecord): Promise<void> {
    // Child mode (G0-B decision (a)): the child writes SQLite only inside the
    // atomic apply transaction, so no autocommit diagnostic record is emitted.
    if (this.options.disableDiagnosticRunRecording) return;
    try {
      if (this.repo.recordSyncRun) await this.repo.recordSyncRun(run);
    } catch {
      // best effort: catalog state integrity already preserved
    }
  }
}

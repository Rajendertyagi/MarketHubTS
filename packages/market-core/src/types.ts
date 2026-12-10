import type {
  AuthorizedMappingTransition,
  CanonicalInstrument,
  CatalogSyncBatch,
  CatalogSyncResult,
  Exchange,
  InstrumentAlias,
  IndexFamily,
  InstrumentCategory,
  InstrumentIdentifier,
  ProviderId,
  ProviderInstrumentMapping,
  Provenance,
  SyncCompleteness,
  SyncConflict,
  SyncRunStatus,
  TaxonomyMatchEvidence
} from "@markethub/contracts";

export interface DerivativeContractRecord {
  canonicalId: string;
  exchange: string;
  segment: string;
  derivativeClass: string;
  underlyingCanonicalId: string;
  expiryDate: string;
  strikeNormalized?: string | null;
  optionType?: string | null;
  strikeKey: string;
  optionTypeKey: string;
  lotSize?: number | null;
  tickSize?: string | null;
  quantityFreeze?: number | null;
  contractLifecycleStatus?: string | null;
  contractSource?: string | null;
  contractObservedAt?: string | null;
  supplementalMetaJson?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MappingWriteContext {
  now: string;
  importTimestamp: string;
  sourceMetaPatch?: Record<string, unknown>;
  provenancePatch?: Partial<Provenance>;
  preloadedCurrent?: ProviderInstrumentMapping | null;
  preloadedLatest?: ProviderInstrumentMapping | null;
}

export type UpsertMappingResult =
  | { action: "inserted"; mapping: ProviderInstrumentMapping }
  | { action: "refreshed"; mapping: ProviderInstrumentMapping }
  | { action: "reactivated"; mapping: ProviderInstrumentMapping };

export interface TransitionMappingInput {
  transition: AuthorizedMappingTransition;
  incomingMapping: ProviderInstrumentMapping;
  now: string;
  sourceMetaPatch?: Record<string, unknown>;
  preloadedCurrent?: ProviderInstrumentMapping | null;
  preloadedLatest?: ProviderInstrumentMapping | null;
}

export type TransitionMappingResult =
  | { action: "transitioned"; mapping: ProviderInstrumentMapping; closedPrevious?: ProviderInstrumentMapping }
  | { action: "already_applied"; mapping: ProviderInstrumentMapping; transitionId: string };

export type PreparedMappingWrite =
  | { kind: "upsert"; mapping: ProviderInstrumentMapping; ctx: MappingWriteContext }
  | { kind: "transition"; input: TransitionMappingInput }
  | { kind: "conflict"; conflict: SyncConflict };

export interface CatalogRepository {
  transaction<T>(fn: (tx: CatalogRepositoryTx) => Promise<T> | T): Promise<T>;
  getInstrumentByCanonicalId(canonicalId: string): Promise<CanonicalInstrument | null>;
  getInstrumentByIdentityKey(identityKey: string): Promise<CanonicalInstrument | null>;
  listInstruments(): Promise<CanonicalInstrument[]>;
  /**
   * Bounded, deterministic catalog search. Fetches at most `limit + 1` rows so
   * callers can detect a following page via lookahead; returns up to that many
   * rows in canonical_id ASC order. The extra row is discarded by the caller.
   * Gate: `text OR category OR indexFamily` — empty text is allowed only when
   * a category or family is present. `indexFamily` is applied in SQL (LEFT
   * JOIN to `index_taxonomy`) before pagination/lookahead; `UNKNOWN` matches
   * a NULL taxonomy link. Results carry the joined `indexFamily` label only,
   * never the internal taxonomy id.
   */
  searchInstruments(query: { text: string; limit: number; afterCanonicalId?: string; category?: string; indexFamily?: IndexFamily }): Promise<CanonicalInstrument[]>;
  /** Compatibility alias for getCurrentMapping (current any status). */
  getMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  getCurrentMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  getCurrentActiveMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  getLatestMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  /** Current-only mappings (valid_to IS NULL). Historical rows via listMappingHistoryByCanonicalId. */
  listMappingsByCanonicalId(canonicalId: string): Promise<ProviderInstrumentMapping[]>;
  listMappingHistoryByCanonicalId(canonicalId: string): Promise<ProviderInstrumentMapping[]>;
  getCurrentMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>>;
  getLatestMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>>;
  listAliasesByCanonicalId(canonicalId: string): Promise<InstrumentAlias[]>;
  findAlias(alias: string, exchange?: string, segment?: string): Promise<InstrumentAlias[]>;
  listIdentifiersByCanonicalId(canonicalId: string): Promise<InstrumentIdentifier[]>;
  findIdentifiers(query: { identifierType?: string; identifierNamespace?: string; identifierNormalized?: string; exchangeScope?: string; segmentScope?: string; status?: string }): Promise<InstrumentIdentifier[]>;
  getDerivativeContract(canonicalId: string): Promise<DerivativeContractRecord | null>;
  findDerivativeContracts(query: { underlyingCanonicalId?: string; expiryDate?: string; derivativeClass?: string }): Promise<DerivativeContractRecord[]>;
  getSyncRun(runId: string): Promise<CatalogSyncRunRecord | null>;
  /**
   * Bounded, provider-aware expiry discovery. Returns distinct `YYYY-MM-DD`
   * expiry dates in ascending order for ACTIVE option mappings of the given
   * provider and underlying with `expiryDate >= today`. The hard limit is
   * applied in the database; callers must not use the unbounded
   * `findDerivativeContracts` path for this read model.
   */
  listDerivativeExpiries(query: {
    underlyingCanonicalId: string;
    provider: ProviderId;
    today: string;
    limit: number;
  }): Promise<string[]>;
  /**
   * Latest sync run for one exact provider/source/scope/status(/completeness)
   * tuple. `scopeJson` must be byte-for-byte equal to the value produced by
   * `serializeProviderCoverageScope` on the write path; no JSON parsing in SQL.
   * Ordered `finishedAt DESC, startedAt DESC, runId DESC` with `LIMIT 1`.
   */
  getLatestProviderSync(
    provider: ProviderId,
    source: string,
    scopeJson: string,
    statuses: SyncRunStatus[],
    completeness?: SyncCompleteness | SyncCompleteness[]
  ): Promise<CatalogSyncRunRecord | null>;
  /** Bounded, newest-first sync-run history used by the app-owned refresh owner. */
  listSyncRuns(query?: { provider?: string; status?: string; limit?: number }): Promise<CatalogSyncRunRecord[]>;
  /** Best-effort persistence outside a catalog transaction (e.g. failed run after rollback). Optional. */
  recordSyncRun?(run: CatalogSyncRunRecord): Promise<void>;
}

/** One exact provider scope tuple. `segment` is the provider's own segment value. */
export interface ProviderCoverageTuple {
  exchange: Exchange;
  segment: string;
  instrumentCategories: InstrumentCategory[];
}

/** Input for a complete-provider-snapshot reconciliation. */
export interface ProviderMappingReconciliationInput {
  provider: ProviderId;
  coverage: ProviderCoverageTuple[];
  activeNativeIdentifiers: ReadonlySet<string>;
  sourceVersion?: string;
  sourceObservedAt?: string;
  now: string;
  excludeNativeIdentifiers?: ReadonlySet<string>;
  transitions?: readonly AuthorizedMappingTransition[];
}

export interface ProviderMappingReconciliationResult {
  examined: number;
  removedNativeIdentifiers: string[];
}

/** Public descriptor for `CatalogSyncService.applyCompleteProviderSnapshot`. */
export interface ProviderReconciliationDescriptor extends ProviderMappingReconciliationInput {}

/** One persisted taxonomy evidence row: batch evidence plus its sync run. */
export interface TaxonomyMatchEvidenceRecord extends TaxonomyMatchEvidence {
  runId: string;
}

/** Exact provider/source/scope tuple for the latest-eligible-run lookup. */
export interface LatestEligibleTaxonomyRunQuery {
  provider: ProviderId;
  source: string;
  /** Byte-for-byte serialized coverage scope (`serializeProviderCoverageScope`). */
  scopeJson: string;
}

export interface CatalogRepositoryTx {
  getInstrumentByCanonicalId(canonicalId: string): Promise<CanonicalInstrument | null>;
  getInstrumentByIdentityKey(identityKey: string): Promise<CanonicalInstrument | null>;
  upsertInstrument(instrument: CanonicalInstrument): Promise<{ created: boolean }>;
  upsertDerivativeContract(contract: DerivativeContractRecord): Promise<{ created: boolean }>;
  /** Compatibility alias for getCurrentMapping (current any status). */
  getMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  getCurrentMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  getCurrentActiveMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  getLatestMapping(provider: string, nativeIdentifier: string): Promise<ProviderInstrumentMapping | null>;
  getCurrentMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>>;
  getLatestMappingsBulk(provider: string, nativeIdentifiers: readonly string[]): Promise<Map<string, ProviderInstrumentMapping>>;
  upsertMapping(mapping: ProviderInstrumentMapping, ctx: MappingWriteContext): Promise<UpsertMappingResult>;
  transitionMapping(input: TransitionMappingInput): Promise<TransitionMappingResult>;
  upsertAlias(alias: InstrumentAlias): Promise<{ created: boolean }>;
  upsertIdentifier(identifier: InstrumentIdentifier): Promise<{ created: boolean }>;
  listIdentifiersByCanonicalId(canonicalId: string): Promise<InstrumentIdentifier[]>;
  findIdentifiers(query: { identifierType?: string; identifierNamespace?: string; identifierNormalized?: string; exchangeScope?: string; segmentScope?: string; status?: string }): Promise<InstrumentIdentifier[]>;
  createSyncRun(run: CatalogSyncRunRecord): Promise<void>;
  updateSyncRun(runId: string, patch: Partial<CatalogSyncRunRecord>): Promise<void>;
  /**
   * Inserts one per-field taxonomy evidence row. Unique key is
   * `(runId, provider, nativeId, sourceField)`; outcome-shape, provider,
   * field and scope rules are enforced by database CHECKs.
   */
  insertTaxonomyEvidence(evidence: TaxonomyMatchEvidenceRecord): Promise<void>;
  /** Evidence rows for one run and canonical instrument, deterministically ordered. */
  listTaxonomyEvidenceByRun(runId: string, canonicalId: string): Promise<TaxonomyMatchEvidenceRecord[]>;
  /**
   * Latest eligible taxonomy run for one exact provider/source/scope tuple:
   * status COMPLETED, completeness COMPLETE, `taxonomyEvidenceEligible = 1`,
   * ordered `finishedAt DESC, startedAt DESC, runId DESC`. Ineligible and
   * FAILED diagnostic runs are ignored; null when no eligible run exists.
   */
  getLatestEligibleTaxonomyRun(query: LatestEligibleTaxonomyRunQuery): Promise<CatalogSyncRunRecord | null>;
  /**
   * Sets (or clears, with null) `canonical_instruments.index_taxonomy_id`
   * only. The taxonomy id is a database-internal link in Stage 3: it is not
   * part of the canonical-instrument contract and is never serialized by
   * search (Stage 5 exposes the joined family label only).
   */
  updateInstrumentTaxonomyLink(canonicalId: string, taxonomyId: string | null): Promise<void>;
  /** Transaction-scoped complete-snapshot reconciliation. Never a standalone cleanup action. */
  reconcileProviderMappings(input: ProviderMappingReconciliationInput): Promise<ProviderMappingReconciliationResult>;
}

export interface CatalogSyncRunRecord {
  runId: string;
  source: string;
  provider?: string | undefined;
  scopeJson: string;
  completeness: string;
  status: SyncRunStatus;
  startedAt: string;
  finishedAt?: string | undefined;
  sourceVersion?: string | undefined;
  sourceObservedAt?: string | undefined;
  countsJson: string;
  conflictsJson: string;
  error?: string | undefined;
  metadataJson?: string | undefined;
  /**
   * Taxonomy evidence eligibility pair (database CHECK enforced): eligible
   * runs carry a snapshot hash; ineligible runs carry none. Absent on
   * hand-built records means ineligible (pre-0010 rows default to 0).
   */
  taxonomyEvidenceEligible?: boolean | undefined;
  taxonomySnapshotHash?: string | null | undefined;
}

export interface SyncService {
  applyBatch(batch: CatalogSyncBatch): Promise<CatalogSyncResult>;
  applyCompleteProviderSnapshot(batch: CatalogSyncBatch, reconciliation: ProviderReconciliationDescriptor): Promise<CatalogSyncResult>;
}

export type { SyncConflict };

import { z } from "zod";
import { providerIdSchema, type ProviderId } from "./provider-identity";

// --- Classification / lifecycle ---
export const exchangeSchema = z.enum(["NSE", "BSE"]);
export type Exchange = z.infer<typeof exchangeSchema>;

export const segmentSchema = z.string().min(1).max(32);
export type Segment = z.infer<typeof segmentSchema>;

export const marketTypeSchema = z.enum(["CASH", "DERIVATIVE", "INDEX", "UNKNOWN"]);
export type MarketType = z.infer<typeof marketTypeSchema>;

export const instrumentCategorySchema = z.enum([
  "EQUITY",
  "INDEX",
  "STOCK_FUTURE",
  "STOCK_OPTION",
  "INDEX_FUTURE",
  "INDEX_OPTION"
]);
export type InstrumentCategory = z.infer<typeof instrumentCategorySchema>;

/**
 * Official NSE index family label (WP4 Stage 5). The five stored families
 * mirror the `index_taxonomy.family` CHECK; `UNKNOWN` is search-only and
 * means "no reliable taxonomy match" (`index_taxonomy_id IS NULL`) — it is
 * never a stored taxonomy record. The internal `index_taxonomy_id` is never
 * part of this contract; only this joined label is exposed.
 */
export const indexFamilySchema = z.enum([
  "BROAD_MARKET",
  "SECTORAL",
  "THEMATIC",
  "STRATEGY",
  "FIXED_INCOME",
  "UNKNOWN"
]);
export type IndexFamily = z.infer<typeof indexFamilySchema>;

export const tradingStatusSchema = z.enum(["ACTIVE", "INACTIVE", "SUSPENDED", "EXPIRED", "UNKNOWN"]);
export type TradingStatus = z.infer<typeof tradingStatusSchema>;

export const instrumentLifecycleStatusSchema = z.enum(["ACTIVE", "INACTIVE", "EXPIRED", "DELISTED", "UNKNOWN"]);
export type InstrumentLifecycleStatus = z.infer<typeof instrumentLifecycleStatusSchema>;

export const optionTypeSchema = z.enum(["CE", "PE"]);
export type OptionType = z.infer<typeof optionTypeSchema>;

// Same schema instance as providerIdSchema — a compatibility alias, not a second enum.
export const providerSchema = providerIdSchema;
export type Provider = ProviderId;

// --- Provenance / freshness / availability ---
export const availabilityStateSchema = z.enum(["AVAILABLE", "UNAVAILABLE", "UNSUPPORTED", "UNKNOWN", "LIMITED"]);
export type AvailabilityState = z.infer<typeof availabilityStateSchema>;

export const provenanceSchema = z.object({
  source: z.string().min(1),
  provider: providerSchema.optional(),
  sourceObservedAt: z.string().datetime().optional(),
  receivedAt: z.string().datetime().optional(),
  syncedAt: z.string().datetime().optional(),
  sourceVersion: z.string().optional(),
  effectiveFrom: z.string().datetime().optional(),
  effectiveTo: z.string().datetime().optional(),
  notes: z.string().optional()
});
export type Provenance = z.infer<typeof provenanceSchema>;

export const freshnessSchema = z.object({
  state: z.enum(["FRESH", "STALE", "UNKNOWN"]),
  asOf: z.string().datetime().optional(),
  ageMs: z.number().int().nonnegative().optional()
});
export type Freshness = z.infer<typeof freshnessSchema>;

// --- Eligibility / scope (separate concepts) ---
export const cashIndexMembershipSchema = z.object({
  member: z.boolean(),
  source: z.string().min(1).optional(),
  asOf: z.string().datetime().optional(),
  effectiveFrom: z.string().datetime().optional(),
  effectiveTo: z.string().datetime().optional(),
  notes: z.string().optional()
});
export type CashIndexMembership = z.infer<typeof cashIndexMembershipSchema>;

export const exchangeDerivativeEligibilitySchema = z.object({
  eligible: z.boolean(),
  exchange: exchangeSchema,
  product: z.string().min(1).optional(), // e.g. INDEX_FO, STOCK_FO
  underlyingScope: z.string().min(1).optional(),
  source: z.string().min(1),
  asOf: z.string().datetime(),
  effectiveFrom: z.string().datetime().optional(),
  effectiveTo: z.string().datetime().optional(),
  status: z.string().min(1).optional(),
  notes: z.string().optional()
});
export type ExchangeDerivativeEligibility = z.infer<typeof exchangeDerivativeEligibilitySchema>;

export const marketHubProductScopeSchema = z.object({
  supported: z.boolean(),
  scope: z.string().min(1), // e.g. NSE_INDEX_FO_APPROVED, NSE_STOCK_FO, BSE_SENSEX_FO
  reason: z.string().optional(),
  asOf: z.string().datetime().optional(),
  notes: z.string().optional()
});
export type MarketHubProductScope = z.infer<typeof marketHubProductScopeSchema>;

// --- Canonical instrument ---
export const strikeInputSchema = z.union([z.string().min(1), z.number().positive()]);
export type StrikeInput = z.infer<typeof strikeInputSchema>;

export const derivativeSpecSchema = z.object({
  underlyingCanonicalId: z.string().min(1),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  strike: strikeInputSchema.optional(),
  strikeNormalized: z.string().min(1).optional(),
  optionType: optionTypeSchema.optional(),
  lotSize: z.number().positive().optional(),
  tickSize: z.number().positive().optional(),
  quantityFreeze: z.number().positive().optional(),
  contractLifecycleStatus: instrumentLifecycleStatusSchema.optional(),
  contractSource: z.string().optional(),
  contractObservedAt: z.string().datetime().optional(),
  supplementalMeta: z.record(z.string(), z.unknown()).optional()
});
export type DerivativeSpec = z.infer<typeof derivativeSpecSchema>;

export const canonicalInstrumentSchema = z.object({
  canonicalId: z.string().min(1),
  identityKey: z.string().min(1),
  identityVersion: z.number().int().positive().default(1),
  exchange: exchangeSchema,
  segment: segmentSchema,
  marketType: marketTypeSchema,
  instrumentCategory: instrumentCategorySchema,
  canonicalSymbol: z.string().min(1),
  displayName: z.string().min(1),
  // Joined family label only (Stage 5 search); absent/null on instruments
  // that did not come through catalogue search. Never the taxonomy id.
  indexFamily: indexFamilySchema.nullable().optional(),
  stableIdentifier: z.string().min(1).optional(), // exchange-recognized stable code/id when applicable
  underlyingCanonicalId: z.string().min(1).optional(),
  isin: z.string().min(1).optional(),
  exchangeSecurityId: z.string().min(1).optional(),
  tradingStatus: tradingStatusSchema.default("UNKNOWN"),
  lifecycleStatus: instrumentLifecycleStatusSchema.default("UNKNOWN"),
  derivative: derivativeSpecSchema.optional(),
  cashIndexMembership: cashIndexMembershipSchema.optional(),
  exchangeDerivativeEligibility: z.array(exchangeDerivativeEligibilitySchema).optional(),
  productScope: z.array(marketHubProductScopeSchema).optional(),
  sourceMeta: z.record(z.string(), z.unknown()).optional(),
  provenance: provenanceSchema.optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional()
}).superRefine((val, ctx) => {
  const isFuture = val.instrumentCategory === "STOCK_FUTURE" || val.instrumentCategory === "INDEX_FUTURE";
  const isOption = val.instrumentCategory === "STOCK_OPTION" || val.instrumentCategory === "INDEX_OPTION";
  const isDerivative = isFuture || isOption;
  const isCash = val.instrumentCategory === "EQUITY" || val.instrumentCategory === "INDEX";

  if (isCash && val.derivative) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Cash/index instrument must not have derivative spec", path: ["derivative"] });
  }
  if (isDerivative) {
    if (!val.derivative) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Derivative instrument requires derivative spec", path: ["derivative"] });
    } else {
      if (!val.underlyingCanonicalId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Derivative instrument requires underlyingCanonicalId", path: ["underlyingCanonicalId"] });
      }
      if (val.underlyingCanonicalId && val.derivative.underlyingCanonicalId !== val.underlyingCanonicalId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "underlyingCanonicalId mismatch", path: ["underlyingCanonicalId"] });
      }
      if (isFuture) {
        if (val.derivative.optionType !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Future must not have optionType", path: ["derivative", "optionType"] });
        if (val.derivative.strike !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Future must not have strike", path: ["derivative", "strike"] });
      }
      if (isOption) {
        if (val.derivative.optionType === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Option requires optionType", path: ["derivative", "optionType"] });
        if (val.derivative.strike === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Option requires positive strike", path: ["derivative", "strike"] });
      }
    }
  }
  if (val.instrumentCategory === "EQUITY" && val.marketType !== "CASH" && val.marketType !== "UNKNOWN") {
    // allow UNKNOWN for flexibility, but prefer CASH
  }
  if (val.instrumentCategory === "INDEX" && val.marketType !== "INDEX" && val.marketType !== "UNKNOWN") {
    // prefer INDEX
  }
});
export type CanonicalInstrument = z.infer<typeof canonicalInstrumentSchema>;

// --- Provider mappings ---
export const providerMappingStatusSchema = z.enum(["ACTIVE", "INACTIVE", "REMOVED", "UNKNOWN"]);
export type ProviderMappingStatus = z.infer<typeof providerMappingStatusSchema>;

export const providerInstrumentMappingSchema = z.object({
  provider: providerSchema,
  nativeIdentifier: z.string().min(1),
  canonicalId: z.string().min(1),
  exchange: exchangeSchema.optional(),
  segment: segmentSchema.optional(),
  nativeSymbol: z.string().optional(),
  nativeExchangeToken: z.string().optional(), // e.g. Upstox exchange_token / FYERS exToken (not canonical identity)
  status: providerMappingStatusSchema.default("ACTIVE"),
  sourceMeta: z.record(z.string(), z.unknown()).optional(),
  provenance: provenanceSchema.optional(),
  validFrom: z.string().datetime(),
  validTo: z.string().datetime().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional()
});
export type ProviderInstrumentMapping = z.infer<typeof providerInstrumentMappingSchema>;

export const authorizedMappingTransitionSchema = z.object({
  transitionId: z.string().min(1),
  provider: providerSchema,
  nativeIdentifier: z.string().min(1),
  expectedPreviousCanonicalId: z.string().min(1),
  newCanonicalId: z.string().min(1),
  effectiveAt: z.string().datetime(),
  corporateActionEvidence: z.object({
    source: z.string().min(1),
    reference: z.string().min(1),
    effectiveAt: z.string().datetime(),
    notes: z.string().optional()
  }),
  providerMasterEvidence: z.object({
    previous: z.object({
      sourceVersion: z.string().optional(),
      sourceObservedAt: z.string().datetime().optional(),
      nativeIdentifier: z.string().min(1),
      canonicalId: z.string().min(1)
    }),
    current: z.object({
      sourceVersion: z.string().optional(),
      sourceObservedAt: z.string().datetime().optional(),
      nativeIdentifier: z.string().min(1),
      canonicalId: z.string().min(1)
    })
  })
});
export type AuthorizedMappingTransition = z.infer<typeof authorizedMappingTransitionSchema>;

// --- Aliases ---
export const aliasTypeSchema = z.string().min(1).max(64);
export type AliasType = z.infer<typeof aliasTypeSchema>;

export const instrumentAliasSchema = z.object({
  canonicalId: z.string().min(1),
  alias: z.string().min(1),
  aliasNormalized: z.string().min(1),
  aliasType: aliasTypeSchema,
  source: z.string().min(1),
  exchange: exchangeSchema.optional(),
  segment: segmentSchema.optional(),
  exchangeScope: z.string().min(1).default("*"),
  segmentScope: z.string().min(1).default("*"),
  status: z.enum(["ACTIVE", "INACTIVE", "UNKNOWN"]).default("ACTIVE"),
  provenance: provenanceSchema.optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional()
});
export type InstrumentAlias = z.infer<typeof instrumentAliasSchema>;

// --- Identifier history (identity enrichment / lifecycle) ---
export const identifierStatusSchema = z.enum(["CURRENT", "HISTORICAL", "SUPERSEDED", "DISPUTED"]);
export type IdentifierStatus = z.infer<typeof identifierStatusSchema>;

export const instrumentIdentifierSchema = z.object({
  canonicalId: z.string().min(1),
  identifierType: z.string().min(1).max(64), // e.g. ISIN, EXCHANGE_SECURITY_ID, STABLE_ID, SYMBOL
  identifierNamespace: z.string().min(1).max(64), // e.g. NSE, BSE, CANONICAL, UPSTOX, FYERS
  identifierValue: z.string().min(1),
  identifierNormalized: z.string().min(1),
  exchange: exchangeSchema.optional(),
  segment: segmentSchema.optional(),
  exchangeScope: z.string().min(1).default("*"),
  segmentScope: z.string().min(1).default("*"),
  source: z.string().min(1),
  provenance: provenanceSchema.optional(),
  validFrom: z.string().datetime().optional(),
  validTo: z.string().datetime().optional(),
  status: identifierStatusSchema.default("CURRENT"),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional()
});
export type InstrumentIdentifier = z.infer<typeof instrumentIdentifierSchema>;

// --- Sync ---
export const syncCompletenessSchema = z.enum(["COMPLETE", "PARTIAL", "INCREMENTAL"]);
export type SyncCompleteness = z.infer<typeof syncCompletenessSchema>;

export const syncRunStatusSchema = z.enum(["RUNNING", "COMPLETED", "PARTIAL", "FAILED", "CANCELLED"]);
export type SyncRunStatus = z.infer<typeof syncRunStatusSchema>;

export const catalogSyncScopeSchema = z.object({
  source: z.string().min(1),
  provider: providerSchema.optional(),
  exchange: exchangeSchema.optional(),
  segment: segmentSchema.optional(),
  instrumentCategory: instrumentCategorySchema.optional(),
  universe: z.string().optional(),
  description: z.string().optional()
});
export type CatalogSyncScope = z.infer<typeof catalogSyncScopeSchema>;

// --- Index taxonomy match evidence (WP4 Stage 3) ---
// Per-field evidence emitted by a provider refresh for imported NSE INDEX
// rows. Stored outcomes are only MATCHED / UNMATCHED / AMBIGUOUS;
// FIELD_CONFLICT is derived across fields at apply/derivation time and is
// never stored per field. Evidence scope encodings differ from alias scope
// encodings by design (FYERS evidence is NSE/NSE_CM, its aliases are 10/10);
// resolver code maps between them explicitly.
export const taxonomySourceFieldSchema = z.enum(["trading_symbol", "name", "symTicker", "exSymName"]);
export type TaxonomySourceField = z.infer<typeof taxonomySourceFieldSchema>;

export const taxonomyEvidenceOutcomeSchema = z.enum(["MATCHED", "UNMATCHED", "AMBIGUOUS"]);
export type TaxonomyEvidenceOutcome = z.infer<typeof taxonomyEvidenceOutcomeSchema>;

export const taxonomyMatchEvidenceSchema = z.object({
  // Incoming canonical id as emitted by the importer; apply remaps it to the
  // resolved canonical id inside the transaction before inserting evidence.
  canonicalId: z.string().min(1),
  provider: providerSchema,
  nativeId: z.string().min(1),
  providerInstrumentId: z.string().min(1),
  sourceField: taxonomySourceFieldSchema,
  rawValue: z.string().optional(),
  normalizedValue: z.string().regex(/^[A-Z0-9]*$/).optional(),
  exchange: z.string().min(1),
  segment: z.string().min(1),
  outcome: taxonomyEvidenceOutcomeSchema,
  outcomeReason: z.string().optional(),
  taxonomyId: z.string().min(1).optional(),
  candidates: z.array(z.string().min(1)).optional(),
  providerSourceVersion: z.string().optional(),
  snapshotHash: z.string().min(1),
  observedAt: z.string().datetime()
}).superRefine((val, ctx) => {
  const approvedFields: Record<string, readonly string[]> = {
    UPSTOX: ["trading_symbol", "name"],
    FYERS: ["symTicker", "exSymName"]
  };
  if (!approvedFields[val.provider]?.includes(val.sourceField)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `sourceField ${val.sourceField} is not approved for provider ${val.provider}`, path: ["sourceField"] });
  }
  const approvedScope = val.provider === "UPSTOX"
    ? val.exchange === "NSE" && val.segment === "NSE_INDEX"
    : val.exchange === "NSE" && val.segment === "NSE_CM";
  if (!approvedScope) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `evidence scope (${val.exchange}, ${val.segment}) is not approved for provider ${val.provider}`, path: ["segment"] });
  }
  if (val.outcome === "MATCHED") {
    if (!val.taxonomyId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "MATCHED evidence requires taxonomyId", path: ["taxonomyId"] });
    if (val.candidates !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "MATCHED evidence must not carry candidates", path: ["candidates"] });
  } else if (val.outcome === "AMBIGUOUS") {
    if (val.taxonomyId !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "AMBIGUOUS evidence must not carry taxonomyId", path: ["taxonomyId"] });
    if (!val.candidates || val.candidates.length < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "AMBIGUOUS evidence requires at least two candidates", path: ["candidates"] });
    } else {
      const sorted = [...val.candidates].sort();
      if (sorted.some((c, i) => c !== val.candidates![i]) || new Set(val.candidates).size !== val.candidates.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "AMBIGUOUS candidates must be unique and sorted lexicographically", path: ["candidates"] });
      }
    }
  } else if (val.taxonomyId !== undefined || val.candidates !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "UNMATCHED evidence must carry neither taxonomyId nor candidates", path: ["taxonomyId"] });
  }
});
export type TaxonomyMatchEvidence = z.infer<typeof taxonomyMatchEvidenceSchema>;

/**
 * Batch-level taxonomy evidence envelope. Eligibility and snapshot hash travel
 * in the sync batch and are persisted on the sync run by `prepareRun`:
 * eligible runs carry a hash and may carry rows; ineligible runs (no resolver,
 * snapshot load failure, in-process path) carry neither hash nor rows and
 * never replace the last valid taxonomy evidence snapshot.
 */
export const taxonomyEvidenceBatchSchema = z.object({
  eligible: z.boolean(),
  snapshotHash: z.string().min(1).optional(),
  rows: z.array(taxonomyMatchEvidenceSchema).default([])
}).superRefine((val, ctx) => {
  if (val.eligible) {
    if (!val.snapshotHash) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "eligible taxonomy evidence requires snapshotHash", path: ["snapshotHash"] });
    } else if (val.rows.some((r) => r.snapshotHash !== val.snapshotHash)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "every taxonomy evidence row snapshotHash must equal the batch snapshotHash", path: ["rows"] });
    }
  } else {
    if (val.snapshotHash !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "ineligible taxonomy evidence must not carry snapshotHash", path: ["snapshotHash"] });
    }
    if (val.rows.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "ineligible taxonomy evidence must not carry rows", path: ["rows"] });
    }
  }
  const seen = new Set<string>();
  for (const row of val.rows) {
    const key = `${row.provider}\u0000${row.nativeId}\u0000${row.sourceField}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate taxonomy evidence key (${row.provider}, ${row.nativeId}, ${row.sourceField})`, path: ["rows"] });
      break;
    }
    seen.add(key);
  }
});
export type TaxonomyEvidenceBatch = z.infer<typeof taxonomyEvidenceBatchSchema>;

export const catalogSyncBatchSchema = z.object({
  source: z.string().min(1),
  provider: providerSchema.optional(),
  scope: catalogSyncScopeSchema,
  completeness: syncCompletenessSchema,
  sourceVersion: z.string().optional(),
  sourceObservedAt: z.string().datetime().optional(),
  instruments: z.array(canonicalInstrumentSchema).default([]),
  mappings: z.array(providerInstrumentMappingSchema).default([]),
  aliases: z.array(instrumentAliasSchema).default([]),
  identifiers: z.array(instrumentIdentifierSchema).default([]),
  taxonomyEvidence: taxonomyEvidenceBatchSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});
export type CatalogSyncBatch = z.infer<typeof catalogSyncBatchSchema>;

export const syncConflictSchema = z.object({
  type: z.string().min(1),
  severity: z.enum(["INFO", "WARNING", "ERROR"]).default("ERROR"),
  message: z.string().min(1),
  canonicalId: z.string().optional(),
  identityKey: z.string().optional(),
  provider: providerSchema.optional(),
  nativeIdentifier: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional()
});
export type SyncConflict = z.infer<typeof syncConflictSchema>;

export const catalogSyncResultSchema = z.object({
  runId: z.string().min(1),
  status: syncRunStatusSchema,
  source: z.string().min(1),
  completeness: syncCompletenessSchema,
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  counts: z.object({
    instrumentsReceived: z.number().int().nonnegative(),
    instrumentsUpserted: z.number().int().nonnegative(),
    mappingsReceived: z.number().int().nonnegative(),
    mappingsUpserted: z.number().int().nonnegative(),
    retirements: z.number().int().nonnegative().default(0),
    aliasesReceived: z.number().int().nonnegative(),
    aliasesUpserted: z.number().int().nonnegative(),
    identifiersReceived: z.number().int().nonnegative(),
    identifiersUpserted: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative()
  }),
  conflicts: z.array(syncConflictSchema).default([]),
  error: z.string().optional()
});
export type CatalogSyncResult = z.infer<typeof catalogSyncResultSchema>;

// --- Provider-aware derivative expiry discovery (WP4B) ---
/**
 * Query parameters for the bounded, read-only expiry endpoint. `provider` is
 * the existing fixed provider enum; `underlyingCanonicalId` is a canonical
 * catalogue ID (never a provider-native identifier).
 */
export const derivativeExpiriesQuerySchema = z.object({
  underlyingCanonicalId: z.string().trim().min(1),
  provider: providerSchema
});
export type DerivativeExpiriesQuery = z.infer<typeof derivativeExpiriesQuerySchema>;

/**
 * Freshness of the last successful complete provider master snapshot.
 * `lastSuccessfulSyncAt` is the selected run's `finishedAt`, never a download
 * time or a later failed attempt.
 */
export const derivativeExpiryFreshnessSchema = z.object({
  state: z.enum(["FRESH", "STALE", "UNKNOWN"]),
  lastSuccessfulSyncAt: z.string().datetime().nullable()
});
export type DerivativeExpiryFreshness = z.infer<typeof derivativeExpiryFreshnessSchema>;

/** Bounded, provider-isolated expiry response consumed by the Snapshot Panel. */
export const derivativeExpiriesResponseSchema = z.object({
  underlyingCanonicalId: z.string().min(1),
  provider: providerSchema,
  expiries: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  freshness: derivativeExpiryFreshnessSchema
});
export type DerivativeExpiriesResponse = z.infer<typeof derivativeExpiriesResponseSchema>;

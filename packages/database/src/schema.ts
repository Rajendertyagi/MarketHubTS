import { desc, sql } from "drizzle-orm";
import { check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const appMeta = sqliteTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull()
});

export type AppMeta = typeof appMeta.$inferSelect;
export type NewAppMeta = typeof appMeta.$inferInsert;

// --- Index taxonomy (official NSE index families) ---
// Identity is independent of broker tokens and of catalogue canonical IDs:
// taxonomy_id is a manually assigned immutable slug (never derived from a
// display name, which can change). family is NSE's official grouping;
// asset_scope records what the index measures and is a separate concept.
export const indexTaxonomy = sqliteTable(
  "index_taxonomy",
  {
    taxonomyId: text("taxonomy_id").primaryKey(), // e.g. idx-nifty-50 (immutable once approved)
    officialName: text("official_name").notNull(),
    officialAliasesJson: text("official_aliases_json"), // alternate official display labels; display/search only
    family: text("family").notNull(), // BROAD_MARKET | SECTORAL | THEMATIC | STRATEGY | FIXED_INCOME
    assetScope: text("asset_scope").notNull(), // EQUITY | FIXED_INCOME | HYBRID
    sourceUrl: text("source_url").notNull(),
    verifiedAt: text("verified_at").notNull()
  },
  (t) => [
    uniqueIndex("index_taxonomy_official_name_uq").on(t.officialName),
    index("index_taxonomy_family_idx").on(t.family),
    check("index_taxonomy_id_ck", sql`${t.taxonomyId} LIKE 'idx-%' AND ${t.taxonomyId} NOT GLOB '*[^a-z0-9-]*'`),
    check("index_taxonomy_family_ck", sql`${t.family} IN ('BROAD_MARKET','SECTORAL','THEMATIC','STRATEGY','FIXED_INCOME')`),
    check("index_taxonomy_asset_scope_ck", sql`${t.assetScope} IN ('EQUITY','FIXED_INCOME','HYBRID')`)
  ]
);

export const canonicalInstruments = sqliteTable(
  "canonical_instruments",
  {
    canonicalId: text("canonical_id").primaryKey(),
    identityKey: text("identity_key").notNull(),
    identityVersion: integer("identity_version").notNull().default(1),
    exchange: text("exchange").notNull(),
    segment: text("segment").notNull(),
    marketType: text("market_type").notNull(),
    instrumentCategory: text("instrument_category").notNull(),
    canonicalSymbol: text("canonical_symbol").notNull(),
    displayName: text("display_name").notNull(),
    stableIdentifier: text("stable_identifier"),
    underlyingCanonicalId: text("underlying_canonical_id"),
    indexTaxonomyId: text("index_taxonomy_id").references(() => indexTaxonomy.taxonomyId, { onDelete: "restrict", onUpdate: "restrict" }),
    // Provenance for the taxonomy link above: the catalog sync run that
    // last set/cleared it (0013). NULL means unattributable (legacy rows
    // written before 0013, or direct writes without a run id); the
    // reconciliation report flags those. Plain text (no FK) so a link
    // written in the same transaction as its run row cannot deadlock on
    // FK ordering, and orphan run ids remain visible to reconciliation.
    indexTaxonomyUpdatedByRunId: text("index_taxonomy_updated_by_run_id"),
    isin: text("isin"),
    exchangeSecurityId: text("exchange_security_id"),
    tradingStatus: text("trading_status").notNull(),
    lifecycleStatus: text("lifecycle_status").notNull(),
    derivativeJson: text("derivative_json"), // supplemental source-specific metadata only
    cashIndexMembershipJson: text("cash_index_membership_json"),
    exchangeDerivativeEligibilityJson: text("exchange_derivative_eligibility_json"),
    productScopeJson: text("product_scope_json"),
    sourceMetaJson: text("source_meta_json"),
    provenanceJson: text("provenance_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("canonical_instruments_identity_key_uq").on(t.identityKey),
    index("canonical_instruments_exchange_segment_idx").on(t.exchange, t.segment),
    index("canonical_instruments_category_idx").on(t.instrumentCategory),
    index("canonical_instruments_symbol_idx").on(t.canonicalSymbol),
    index("canonical_instruments_isin_idx").on(t.isin),
    index("canonical_instruments_exchange_security_id_idx").on(t.exchangeSecurityId),
    index("canonical_instruments_underlying_idx").on(t.underlyingCanonicalId),
    index("canonical_instruments_taxonomy_idx").on(t.indexTaxonomyId),
    index("canonical_instruments_taxonomy_run_idx").on(t.indexTaxonomyUpdatedByRunId)
  ]
);

export const derivativeContracts = sqliteTable(
  "derivative_contracts",
  {
    canonicalId: text("canonical_id")
      .primaryKey()
      .references(() => canonicalInstruments.canonicalId, { onDelete: "cascade", onUpdate: "cascade" }),
    exchange: text("exchange").notNull(),
    segment: text("segment").notNull(),
    derivativeClass: text("derivative_class").notNull(), // STOCK_FUTURE|STOCK_OPTION|INDEX_FUTURE|INDEX_OPTION
    underlyingCanonicalId: text("underlying_canonical_id")
      .notNull()
      .references(() => canonicalInstruments.canonicalId, { onDelete: "restrict", onUpdate: "cascade" }),
    expiryDate: text("expiry_date").notNull(), // YYYY-MM-DD
    strikeNormalized: text("strike_normalized"), // null for futures
    optionType: text("option_type"), // CE|PE or null for futures
    strikeKey: text("strike_key").notNull().default(""), // '' for futures, normalized strike for options
    optionTypeKey: text("option_type_key").notNull().default(""), // '' for futures
    lotSize: integer("lot_size"),
    tickSize: text("tick_size"), // stored as decimal text for exactness
    quantityFreeze: integer("quantity_freeze"),
    contractLifecycleStatus: text("contract_lifecycle_status"),
    contractSource: text("contract_source"),
    contractObservedAt: text("contract_observed_at"),
    supplementalMetaJson: text("supplemental_meta_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("derivative_contracts_identity_uq").on(
      t.exchange,
      t.segment,
      t.derivativeClass,
      t.underlyingCanonicalId,
      t.expiryDate,
      t.strikeKey,
      t.optionTypeKey
    ),
    index("derivative_contracts_underlying_idx").on(t.underlyingCanonicalId),
    index("derivative_contracts_expiry_idx").on(t.expiryDate),
    index("derivative_contracts_underlying_expiry_idx").on(t.underlyingCanonicalId, t.expiryDate),
    index("derivative_contracts_class_idx").on(t.derivativeClass),
    check(
      "derivative_contracts_future_shape_ck",
      sql`(
        (${t.derivativeClass} IN ('STOCK_FUTURE','INDEX_FUTURE') AND ${t.strikeNormalized} IS NULL AND ${t.optionType} IS NULL AND ${t.strikeKey} = '' AND ${t.optionTypeKey} = '')
        OR
        (${t.derivativeClass} IN ('STOCK_OPTION','INDEX_OPTION') AND ${t.strikeNormalized} IS NOT NULL AND ${t.optionType} IN ('CE','PE') AND ${t.strikeKey} <> '' AND ${t.optionTypeKey} IN ('CE','PE') AND CAST(${t.strikeNormalized} AS REAL) > 0)
      )`
    ),
    check("derivative_contracts_lot_size_ck", sql`(${t.lotSize} IS NULL OR ${t.lotSize} > 0)`),
    check("derivative_contracts_quantity_freeze_ck", sql`(${t.quantityFreeze} IS NULL OR ${t.quantityFreeze} > 0)`),
    check("derivative_contracts_tick_size_ck", sql`(${t.tickSize} IS NULL OR CAST(${t.tickSize} AS REAL) > 0)`)
  ]
);

export const providerInstrumentMappings = sqliteTable(
  "provider_instrument_mappings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    provider: text("provider").notNull(),
    nativeIdentifier: text("native_identifier").notNull(),
    canonicalId: text("canonical_id")
      .notNull()
      .references(() => canonicalInstruments.canonicalId, { onDelete: "restrict", onUpdate: "cascade" }),
    exchange: text("exchange"),
    segment: text("segment"),
    nativeSymbol: text("native_symbol"),
    nativeExchangeToken: text("native_exchange_token"),
    status: text("status").notNull(),
    sourceMetaJson: text("source_meta_json"),
    provenanceJson: text("provenance_json"),
    validFrom: text("valid_from").notNull(),
    validTo: text("valid_to"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("provider_mappings_provider_native_current_uq")
      .on(t.provider, t.nativeIdentifier)
      .where(sql`${t.validTo} IS NULL`),
    index("provider_mappings_provider_native_valid_from_idx").on(t.provider, t.nativeIdentifier, t.validFrom),
    index("provider_mappings_canonical_idx").on(t.canonicalId),
    index("provider_mappings_provider_idx").on(t.provider)
  ]
);

export const providerMappingTransitions = sqliteTable(
  "provider_mapping_transitions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    provider: text("provider").notNull(),
    nativeIdentifier: text("native_identifier").notNull(),
    transitionId: text("transition_id").notNull(),
    oldCanonicalId: text("old_canonical_id").notNull(),
    newCanonicalId: text("new_canonical_id").notNull(),
    effectiveAt: text("effective_at").notNull(),
    evidenceJson: text("evidence_json").notNull(),
    createdAt: text("created_at").notNull()
  },
  (t) => [
    uniqueIndex("provider_mapping_transitions_key_uq").on(t.provider, t.nativeIdentifier, t.transitionId)
  ]
);

export const instrumentAliases = sqliteTable(
  "instrument_aliases",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    canonicalId: text("canonical_id")
      .notNull()
      .references(() => canonicalInstruments.canonicalId, { onDelete: "cascade", onUpdate: "cascade" }),
    alias: text("alias").notNull(),
    aliasNormalized: text("alias_normalized").notNull(),
    aliasType: text("alias_type").notNull(),
    source: text("source").notNull(),
    exchange: text("exchange"),
    segment: text("segment"),
    exchangeScope: text("exchange_scope").notNull().default("*"),
    segmentScope: text("segment_scope").notNull().default("*"),
    status: text("status").notNull(),
    provenanceJson: text("provenance_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("instrument_aliases_uq").on(
      t.canonicalId,
      t.aliasNormalized,
      t.aliasType,
      t.source,
      t.exchangeScope,
      t.segmentScope
    ),
    index("instrument_aliases_alias_norm_idx").on(t.aliasNormalized),
    index("instrument_aliases_canonical_idx").on(t.canonicalId),
    index("instrument_aliases_scope_idx").on(t.exchangeScope, t.segmentScope)
  ]
);

export const instrumentIdentifierHistory = sqliteTable(
  "instrument_identifier_history",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    canonicalId: text("canonical_id")
      .notNull()
      .references(() => canonicalInstruments.canonicalId, { onDelete: "cascade", onUpdate: "cascade" }),
    identifierType: text("identifier_type").notNull(),
    identifierNamespace: text("identifier_namespace").notNull(),
    identifierValue: text("identifier_value").notNull(),
    identifierNormalized: text("identifier_normalized").notNull(),
    exchange: text("exchange"),
    segment: text("segment"),
    exchangeScope: text("exchange_scope").notNull().default("*"),
    segmentScope: text("segment_scope").notNull().default("*"),
    source: text("source").notNull(),
    provenanceJson: text("provenance_json"),
    validFrom: text("valid_from"),
    validTo: text("valid_to"),
    status: text("status").notNull(), // CURRENT|HISTORICAL|SUPERSEDED|DISPUTED
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    index("instrument_identifier_history_canonical_idx").on(t.canonicalId),
    index("instrument_identifier_history_lookup_idx").on(t.identifierType, t.identifierNamespace, t.identifierNormalized, t.exchangeScope, t.segmentScope),
    index("instrument_identifier_history_status_idx").on(t.status),
    index("instrument_identifier_history_value_idx").on(t.identifierNormalized),
    uniqueIndex("instrument_identifier_history_current_authoritative_uq")
      .on(t.identifierType, t.identifierNamespace, t.identifierNormalized, t.exchangeScope, t.segmentScope)
      .where(sql`${t.status} = 'CURRENT' AND ${t.identifierType} IN ('ISIN','EXCHANGE_SECURITY_ID','STABLE_ID')`)
  ]
);

export const catalogSyncRuns = sqliteTable(
  "catalog_sync_runs",
  {
    runId: text("run_id").primaryKey(),
    source: text("source").notNull(),
    provider: text("provider"),
    scopeJson: text("scope_json").notNull(),
    completeness: text("completeness").notNull(),
    status: text("status").notNull(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
    sourceVersion: text("source_version"),
    sourceObservedAt: text("source_observed_at"),
    countsJson: text("counts_json").notNull(),
    // Historical diagnostic snapshot of the conflicts observed during THIS
    // run, preserved verbatim forever. It may contain canonical IDs that
    // later merges/retirements made stale (e.g. the pre-0012 FYERS runs);
    // those IDs are historical text only — never a runtime reference, never
    // rewritten by repair/correction passes, and never used to resolve
    // instruments. See OPERATIONS_BACKUP_AND_RECOVERY.md §2.2b.
    conflictsJson: text("conflicts_json").notNull(),
    error: text("error"),
    metadataJson: text("metadata_json"),
    // Taxonomy evidence eligibility: a run whose taxonomy snapshot failed to
    // load must never supersede the last valid taxonomy evidence.
    taxonomyEvidenceEligible: integer("taxonomy_evidence_eligible").notNull().default(0),
    taxonomySnapshotHash: text("taxonomy_snapshot_hash")
  },
  (t) => [
    index("catalog_sync_runs_source_idx").on(t.source),
    index("catalog_sync_runs_status_idx").on(t.status),
    index("catalog_sync_runs_started_idx").on(t.startedAt),
    // Latest-eligible taxonomy run lookup (getLatestEligibleTaxonomyRun):
    // equality on provider/source/scope_json/status/completeness/
    // taxonomy_evidence_eligible, then finished_at/started_at/run_id DESC.
    index("catalog_sync_runs_latest_eligible_idx").on(
      t.provider,
      t.source,
      t.scopeJson,
      t.status,
      t.completeness,
      t.taxonomyEvidenceEligible,
      desc(t.finishedAt),
      desc(t.startedAt),
      desc(t.runId)
    ),
    check(
      "catalog_sync_runs_taxonomy_ck",
      sql`(${t.taxonomyEvidenceEligible} = 1 AND ${t.taxonomySnapshotHash} IS NOT NULL) OR (${t.taxonomyEvidenceEligible} = 0 AND ${t.taxonomySnapshotHash} IS NULL)`
    )
  ]
);

// Approved matching rules only: provider-, exchange-, segment- and field-specific.
// Aliases are attributes of an official taxonomy entry, never of a broker token.
export const indexTaxonomyAlias = sqliteTable(
  "index_taxonomy_alias",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taxonomyId: text("taxonomy_id")
      .notNull()
      .references(() => indexTaxonomy.taxonomyId, { onDelete: "restrict", onUpdate: "restrict" }),
    provider: text("provider").notNull(), // UPSTOX | FYERS | NSE_FEED (feed = reference evidence)
    sourceField: text("source_field").notNull(), // trading_symbol | name | symTicker | exSymName | indexSymbol
    exchange: text("exchange").notNull(),
    providerSegment: text("provider_segment").notNull(),
    alias: text("alias").notNull(),
    normalizedAlias: text("normalized_alias").notNull(),
    sourceUrl: text("source_url").notNull(),
    verifiedAt: text("verified_at").notNull()
  },
  (t) => [
    uniqueIndex("index_taxonomy_alias_tuple_uq").on(t.provider, t.sourceField, t.exchange, t.providerSegment, t.normalizedAlias),
    index("index_taxonomy_alias_taxonomy_idx").on(t.taxonomyId),
    check(
      "index_taxonomy_alias_provider_field_ck",
      sql`(${t.provider} = 'UPSTOX' AND ${t.sourceField} IN ('trading_symbol','name')) OR (${t.provider} = 'FYERS' AND ${t.sourceField} IN ('symTicker','exSymName')) OR (${t.provider} = 'NSE_FEED' AND ${t.sourceField} = 'indexSymbol')`
    ),
    check(
      "index_taxonomy_alias_scope_ck",
      sql`(${t.provider} = 'UPSTOX' AND ${t.exchange} = 'NSE' AND ${t.providerSegment} = 'NSE_INDEX') OR (${t.provider} = 'FYERS' AND ${t.exchange} = '10' AND ${t.providerSegment} = '10') OR (${t.provider} = 'NSE_FEED' AND ${t.exchange} = 'NSE' AND ${t.providerSegment} = 'FEED')`
    ),
    check("index_taxonomy_alias_normalized_ck", sql`length(${t.normalizedAlias}) > 0 AND ${t.normalizedAlias} NOT GLOB '*[^A-Z0-9]*'`)
  ]
);

// What actually happened during a provider refresh. One row per
// (run, provider, native id, source field); written in the same transaction as
// instruments and mappings, never as a side channel.
export const indexTaxonomyMatchEvidence = sqliteTable(
  "index_taxonomy_match_evidence",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: text("run_id")
      .notNull()
      .references(() => catalogSyncRuns.runId, { onDelete: "restrict", onUpdate: "restrict" }),
    canonicalId: text("canonical_id")
      .notNull()
      .references(() => canonicalInstruments.canonicalId, { onDelete: "restrict", onUpdate: "cascade" }),
    provider: text("provider").notNull(), // UPSTOX | FYERS only (feed is reference evidence)
    nativeId: text("native_id").notNull(),
    providerInstrumentId: text("provider_instrument_id").notNull(), // instrument_key / fyToken
    sourceField: text("source_field").notNull(),
    rawValue: text("raw_value"),
    normalizedValue: text("normalized_value"),
    exchange: text("exchange").notNull(),
    segment: text("segment").notNull(),
    outcome: text("outcome").notNull(), // MATCHED | UNMATCHED | AMBIGUOUS
    outcomeReason: text("outcome_reason"),
    taxonomyId: text("taxonomy_id").references(() => indexTaxonomy.taxonomyId, { onDelete: "restrict", onUpdate: "restrict" }),
    candidatesJson: text("candidates_json"),
    providerSourceVersion: text("provider_source_version"),
    snapshotHash: text("snapshot_hash").notNull(),
    observedAt: text("observed_at").notNull()
  },
  (t) => [
    uniqueIndex("index_taxonomy_match_evidence_key_uq").on(t.runId, t.provider, t.nativeId, t.sourceField),
    index("index_taxonomy_match_evidence_canonical_idx").on(t.canonicalId, t.provider, t.observedAt),
    index("index_taxonomy_match_evidence_run_idx").on(t.runId),
    index("index_taxonomy_match_evidence_taxonomy_idx").on(t.taxonomyId),
    check("index_taxonomy_match_evidence_provider_ck", sql`${t.provider} IN ('UPSTOX','FYERS')`),
    check(
      "index_taxonomy_match_evidence_provider_field_ck",
      sql`(${t.provider} = 'UPSTOX' AND ${t.sourceField} IN ('trading_symbol','name')) OR (${t.provider} = 'FYERS' AND ${t.sourceField} IN ('symTicker','exSymName'))`
    ),
    check(
      "index_taxonomy_match_evidence_scope_ck",
      sql`(${t.provider} = 'UPSTOX' AND ${t.exchange} = 'NSE' AND ${t.segment} = 'NSE_INDEX') OR (${t.provider} = 'FYERS' AND ${t.exchange} = 'NSE' AND ${t.segment} = 'NSE_CM')`
    ),
    check(
      "index_taxonomy_match_evidence_outcome_ck",
      sql`(
        (${t.outcome} = 'MATCHED' AND ${t.taxonomyId} IS NOT NULL AND ${t.candidatesJson} IS NULL)
        OR (${t.outcome} = 'AMBIGUOUS' AND ${t.taxonomyId} IS NULL AND ${t.candidatesJson} IS NOT NULL AND json_array_length(${t.candidatesJson}) >= 2)
        OR (${t.outcome} = 'UNMATCHED' AND ${t.taxonomyId} IS NULL AND ${t.candidatesJson} IS NULL)
      )`
    )
  ]
);

export const providerSettings = sqliteTable(
  "provider_settings",
  {
    key: text("key").primaryKey(),
    value: text("value").notNull(),
    updatedAt: text("updated_at").notNull()
  }
);

export const providerCredentials = sqliteTable(
  "provider_credentials",
  {
    provider: text("provider").notNull(),
    name: text("name").notNull(),
    formatVersion: integer("format_version").notNull(),
    nonce: text("nonce").notNull(), // base64
    ciphertext: text("ciphertext").notNull(), // base64
    tag: text("tag").notNull(), // base64
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [uniqueIndex("provider_credentials_identity_uq").on(t.provider, t.name)]
);

// Durable, provider-scoped OAuth/auth state hashes (SHA-256 only, never originals).
// Shared by all providers; one row per pending state, single-use via atomic consume.
export const providerAuthStates = sqliteTable(
  "provider_auth_states",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    stateHash: text("state_hash").notNull(),
    createdAtMs: integer("created_at_ms").notNull(),
    expiresAtMs: integer("expires_at_ms").notNull()
  },
  (t) => [
    uniqueIndex("provider_auth_states_provider_hash_uq").on(t.provider, t.stateHash),
    index("provider_auth_states_expires_at_idx").on(t.expiresAtMs)
  ]
);

// Desired live-streaming selections. One row per canonical instrument; the
// durable generation lives in app_meta under STREAMING_GENERATION_KEY.
export const streamingSubscriptions = sqliteTable(
  "streaming_subscriptions",
  {
    canonicalId: text("canonical_id").primaryKey(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [index("streaming_subscriptions_enabled_idx").on(t.enabled)]
);

export type StreamingSubscriptionRow = typeof streamingSubscriptions.$inferSelect;
export type NewStreamingSubscriptionRow = typeof streamingSubscriptions.$inferInsert;

// --- M5 historical candles and option-chain snapshots ---
// No FK to catalog: history survives catalog sync, expiry and provider removal.

export const historicalCandles = sqliteTable(
  "historical_candles",
  {
    canonicalId: text("canonical_id").notNull(),
    interval: text("interval").notNull(),
    tsMs: integer("ts_ms").notNull(),
    open: real("open").notNull(),
    high: real("high").notNull(),
    low: real("low").notNull(),
    close: real("close").notNull(),
    volume: integer("volume"),
    oi: integer("oi"),
    provider: text("provider").notNull(),
    provenanceJson: text("provenance_json").notNull(),
    receivedAt: text("received_at").notNull()
  },
  (t) => [
    primaryKey({ columns: [t.canonicalId, t.interval, t.tsMs] }),
    index("historical_candles_provider_idx").on(t.provider)
  ]
);

export const candleRangeNotes = sqliteTable(
  "candle_range_notes",
  {
    canonicalId: text("canonical_id").notNull(),
    interval: text("interval").notNull(),
    provider: text("provider").notNull(),
    rangeStartMs: integer("range_start_ms").notNull(),
    kind: text("kind").notNull(), // UNAVAILABLE | CONFLICT
    rangeEndMs: integer("range_end_ms").notNull(),
    reasonCode: text("reason_code"), // ENTITLEMENT | DATE_LIMIT | NO_DATA (UNAVAILABLE only)
    reasonJson: text("reason_json").notNull(), // sanitized detail / competing values
    requestedAt: text("requested_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    primaryKey({ columns: [t.canonicalId, t.interval, t.provider, t.rangeStartMs, t.kind] })
  ]
);

export const historicalSyncConfigs = sqliteTable(
  "historical_sync_configs",
  {
    id: text("id").primaryKey(),
    canonicalId: text("canonical_id").notNull(),
    interval: text("interval").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    dateRangeJson: text("date_range_json"),
    scheduleJson: text("schedule_json"),
    providerPolicyJson: text("provider_policy_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("historical_sync_configs_instrument_uq").on(t.canonicalId, t.interval),
    index("historical_sync_configs_enabled_idx").on(t.enabled)
  ]
);

export const optionChainCaptureConfigs = sqliteTable(
  "option_chain_capture_configs",
  {
    id: text("id").primaryKey(),
    underlyingCanonicalId: text("underlying_canonical_id").notNull(),
    expiryDate: text("expiry_date").notNull(),
    strikeRangeJson: text("strike_range_json"), // null = all available strikes
    captureEnabled: integer("capture_enabled", { mode: "boolean" }).notNull().default(true),
    captureMode: text("capture_mode").notNull(), // MANUAL | SCHEDULED | BOTH
    scheduleJson: text("schedule_json"),
    streamingEnabled: integer("streaming_enabled", { mode: "boolean" }).notNull().default(false),
    provider: text("provider").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    index("option_chain_capture_configs_underlying_idx").on(t.underlyingCanonicalId, t.expiryDate)
  ]
);

/**
 * Durable historical sync/backfill job records (SCHEDULER_AND_BACKFILL_PLAN
 * §5.4). One row per run; the config row is never used as run history.
 * `next_from_ms` is retained on terminal jobs as the cursor floor.
 */
export const historicalSyncJobs = sqliteTable(
  "historical_sync_jobs",
  {
    runId: text("run_id").primaryKey(),
    configId: text("config_id"),
    canonicalId: text("canonical_id").notNull(),
    interval: text("interval").notNull(),
    kind: text("kind").notNull(), // SCHEDULED_INCREMENTAL | MANUAL_INCREMENTAL | BACKFILL
    status: text("status").notNull(), // QUEUED | RUNNING | PAUSED | SUCCEEDED | PARTIAL | FAILED | CANCELLED | INTERRUPTED
    requestedFromMs: integer("requested_from_ms").notNull(),
    requestedToMs: integer("requested_to_ms").notNull(),
    nextFromMs: integer("next_from_ms"),
    lastChunkFromMs: integer("last_chunk_from_ms"),
    lastChunkToMs: integer("last_chunk_to_ms"),
    nextAttemptAtMs: integer("next_attempt_at_ms"),
    pauseReason: text("pause_reason"),
    cancelRequestedAtMs: integer("cancel_requested_at_ms"),
    scheduledForMs: integer("scheduled_for_ms"),
    /** P1 session identity: IST session date, session task kind and requested routing mode. */
    sessionDate: text("session_date"),
    taskKind: text("task_kind"),
    requestedMode: text("requested_mode"),
    configSnapshotJson: text("config_snapshot_json").notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAtMs: integer("lease_expires_at_ms"),
    heartbeatAtMs: integer("heartbeat_at_ms"),
    attemptCount: integer("attempt_count").notNull().default(0),
    providerRequests: integer("provider_requests").notNull().default(0),
    providersTriedJson: text("providers_tried_json").notNull().default("[]"),
    consecutiveEmpty: integer("consecutive_empty").notNull().default(0),
    candlesInserted: integer("candles_inserted").notNull().default(0),
    candlesUnchanged: integer("candles_unchanged").notNull().default(0),
    conflicts: integer("conflicts").notNull().default(0),
    candlesRefreshed: integer("candles_refreshed").notNull().default(0),
    unavailableJson: text("unavailable_json").notNull().default("[]"),
    lastErrorCode: text("last_error_code"),
    lastErrorDetail: text("last_error_detail"),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    updatedAt: text("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("historical_sync_jobs_scheduled_occurrence_uq").on(t.configId, t.scheduledForMs),
    // Occurrence identity is split by job class. Legacy interval jobs are one
    // occurrence per cadence boundary, so scheduled_for_ms identifies them.
    // Session-scoped jobs are one occurrence per (instrument, interval, kind,
    // session, task) regardless of scheduled_for_ms: a corrected calendar
    // window changes the derived due time but must never enqueue the same
    // session twice.
    uniqueIndex("historical_sync_jobs_occurrence_uq").on(t.canonicalId, t.interval, t.kind, t.scheduledForMs)
      .where(sql`${t.sessionDate} IS NULL`),
    uniqueIndex("historical_sync_jobs_session_occurrence_uq").on(t.canonicalId, t.interval, t.kind, t.sessionDate, t.taskKind)
      .where(sql`${t.sessionDate} IS NOT NULL`),
    index("historical_sync_jobs_status_due_idx").on(t.status, t.nextAttemptAtMs),
    index("historical_sync_jobs_config_idx").on(t.configId, t.createdAt),
    index("historical_sync_jobs_session_idx").on(t.sessionDate, t.taskKind)
  ]
);

// --- P1 data-layer foundation: market session calendar and validated provider cache ---

/**
 * Normalized official market schedules per exchange/segment/date. `state` is
 * explicitly OPEN/CLOSED/UNKNOWN (fail closed); `windows_json` carries the
 * official open/close (and special-session) windows. Retained as calendar
 * history; `expires_at_ms` marks when a row must be re-verified.
 */
export const marketSessions = sqliteTable(
  "market_sessions",
  {
    exchange: text("exchange").notNull(),
    segment: text("segment").notNull(),
    sessionDate: text("session_date").notNull(),
    state: text("state").notNull(),
    windowsJson: text("windows_json").notNull(),
    source: text("source").notNull(),
    fetchedAtMs: integer("fetched_at_ms").notNull(),
    expiresAtMs: integer("expires_at_ms").notNull()
  },
  (t) => [
    primaryKey({ columns: [t.exchange, t.segment, t.sessionDate] }),
    index("market_sessions_date_idx").on(t.sessionDate),
    check("market_sessions_state_ck", sql`${t.state} IN ('OPEN','CLOSED','UNKNOWN')`),
    check("market_sessions_expiry_ck", sql`${t.expiresAtMs} >= ${t.fetchedAtMs}`)
  ]
);

/**
 * One latest validated provider result per normalized request (fundamentals,
 * analytics, market status/timings, news, screeners). `schema_version`
 * mismatch invalidates a row safely; stale payloads are retained on failure
 * until explicitly replaced or pruned by expiry.
 */
export const providerDataCache = sqliteTable(
  "provider_data_cache",
  {
    provider: text("provider").notNull(),
    kind: text("kind").notNull(),
    subjectKey: text("subject_key").notNull(),
    paramsKey: text("params_key").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    payloadJson: text("payload_json").notNull(),
    observedAtMs: integer("observed_at_ms"),
    fetchedAtMs: integer("fetched_at_ms").notNull(),
    expiresAtMs: integer("expires_at_ms").notNull()
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.kind, t.subjectKey, t.paramsKey] }),
    index("provider_data_cache_expiry_idx").on(t.expiresAtMs),
    check("provider_data_cache_schema_version_ck", sql`${t.schemaVersion} > 0`),
    check("provider_data_cache_expiry_ck", sql`${t.expiresAtMs} >= ${t.fetchedAtMs}`)
  ]
);

export const optionChainSnapshots = sqliteTable(
  "option_chain_snapshots",
  {
    id: text("id").primaryKey(),
    // Nullable FK: deleting a capture config preserves its snapshots (ON DELETE SET NULL).
    configId: text("config_id").references(() => optionChainCaptureConfigs.id, { onDelete: "set null" }),
    capturedAt: text("captured_at").notNull(),
    provider: text("provider").notNull(),
    envelopeJson: text("envelope_json").notNull(),
    provenanceJson: text("provenance_json").notNull()
  },
  (t) => [
    index("option_chain_snapshots_config_captured_idx").on(t.configId, t.capturedAt)
  ]
);

// --- M6-C durable MCP activity history ---
// One row per executed MCP callback. API-generated timestamps are authoritative
// for ordering, retention and monotonicity; client timestamps are diagnostics only.
export const mcpActivity = sqliteTable(
  "mcp_activity",
  {
    id: text("id").primaryKey(),
    operationId: text("operation_id").notNull(),
    toolName: text("tool_name").notNull(),
    transport: text("transport").notNull(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
    durationMs: integer("duration_ms"),
    clientStartedAt: text("client_started_at"),
    clientFinishedAt: text("client_finished_at"),
    clientName: text("client_name"),
    clientVersion: text("client_version"),
    status: text("status").notNull(),
    errorCategory: text("error_category"),
    errorMessage: text("error_message"),
    summaryJson: text("summary_json"),
    dataResultRef: text("data_result_ref")
  },
  (t) => [
    uniqueIndex("mcp_activity_operation_uq").on(t.operationId),
    index("mcp_activity_started_id_idx").on(t.startedAt, t.id),
    index("mcp_activity_status_idx").on(t.status),
    index("mcp_activity_tool_idx").on(t.toolName),
    index("mcp_activity_transport_idx").on(t.transport),
    check("mcp_activity_status_ck", sql`${t.status} IN ('started','succeeded','failed','interrupted')`),
    check("mcp_activity_transport_ck", sql`${t.transport} IN ('HTTP','STDIO')`),
    check("mcp_activity_duration_ck", sql`${t.durationMs} IS NULL OR ${t.durationMs} >= 0`)
  ]
);

export type McpActivityRow = typeof mcpActivity.$inferSelect;
export type NewMcpActivityRow = typeof mcpActivity.$inferInsert;

export type HistoricalCandleRow = typeof historicalCandles.$inferSelect;
export type NewHistoricalCandleRow = typeof historicalCandles.$inferInsert;
export type CandleRangeNoteRow = typeof candleRangeNotes.$inferSelect;
export type NewCandleRangeNoteRow = typeof candleRangeNotes.$inferInsert;
export type HistoricalSyncConfigRow = typeof historicalSyncConfigs.$inferSelect;
export type NewHistoricalSyncConfigRow = typeof historicalSyncConfigs.$inferInsert;
export type OptionChainCaptureConfigRow = typeof optionChainCaptureConfigs.$inferSelect;
export type NewOptionChainCaptureConfigRow = typeof optionChainCaptureConfigs.$inferInsert;
export type OptionChainSnapshotRow = typeof optionChainSnapshots.$inferSelect;
export type NewOptionChainSnapshotRow = typeof optionChainSnapshots.$inferInsert;

export type CanonicalInstrumentRow = typeof canonicalInstruments.$inferSelect;
export type NewCanonicalInstrumentRow = typeof canonicalInstruments.$inferInsert;
export type DerivativeContractRow = typeof derivativeContracts.$inferSelect;
export type NewDerivativeContractRow = typeof derivativeContracts.$inferInsert;
export type ProviderMappingRow = typeof providerInstrumentMappings.$inferSelect;
export type NewProviderMappingRow = typeof providerInstrumentMappings.$inferInsert;
export type ProviderMappingTransitionRow = typeof providerMappingTransitions.$inferSelect;
export type NewProviderMappingTransitionRow = typeof providerMappingTransitions.$inferInsert;
export type InstrumentAliasRow = typeof instrumentAliases.$inferSelect;
export type NewInstrumentAliasRow = typeof instrumentAliases.$inferInsert;
export type InstrumentIdentifierRow = typeof instrumentIdentifierHistory.$inferSelect;
export type NewInstrumentIdentifierRow = typeof instrumentIdentifierHistory.$inferInsert;
export type CatalogSyncRunRow = typeof catalogSyncRuns.$inferSelect;
export type NewCatalogSyncRunRow = typeof catalogSyncRuns.$inferInsert;
export type IndexTaxonomyRow = typeof indexTaxonomy.$inferSelect;
export type NewIndexTaxonomyRow = typeof indexTaxonomy.$inferInsert;
export type IndexTaxonomyAliasRow = typeof indexTaxonomyAlias.$inferSelect;
export type NewIndexTaxonomyAliasRow = typeof indexTaxonomyAlias.$inferInsert;
export type IndexTaxonomyMatchEvidenceRow = typeof indexTaxonomyMatchEvidence.$inferSelect;
export type NewIndexTaxonomyMatchEvidenceRow = typeof indexTaxonomyMatchEvidence.$inferInsert;
export type ProviderAuthStateRow = typeof providerAuthStates.$inferSelect;
export type NewProviderAuthStateRow = typeof providerAuthStates.$inferInsert;

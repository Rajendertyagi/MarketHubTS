import { createHash } from "node:crypto";
import { normIndexCode } from "./identity";

/**
 * Index-taxonomy resolver, snapshot hash and family derivation
 * (CATALOG_COMPLETENESS_PLAN WP4, Stage 3).
 *
 * Pure and in-memory only: the resolver never accesses SQLite. The database
 * layer loads a snapshot (see `@markethub/database` `loadTaxonomySnapshot`)
 * and injects a resolver through `ProviderPipelineOptions`; the importer
 * itself gets no database access. Matching is exact on `normIndexCode`
 * only — no fuzzy matching anywhere.
 *
 * Scope encodings are intentionally different and mapped explicitly here:
 *  - alias scope (as stored in `index_taxonomy_alias`):
 *    UPSTOX (NSE, NSE_INDEX), FYERS (10, 10), NSE_FEED (NSE, FEED)
 *  - evidence scope (as stored in `index_taxonomy_match_evidence` and as
 *    accepted by this resolver's public inputs):
 *    UPSTOX (NSE, NSE_INDEX), FYERS (NSE, NSE_CM)
 * FYERS alias scope (10, 10) is also accepted on input and mapped to the
 * same alias tuple; no other scope encoding matches.
 */

export type TaxonomyProvider = "UPSTOX" | "FYERS";
export type TaxonomyAliasProvider = TaxonomyProvider | "NSE_FEED";
export type TaxonomySourceField = "trading_symbol" | "name" | "symTicker" | "exSymName";
export type TaxonomyAliasSourceField = TaxonomySourceField | "indexSymbol";

/** The single approved FYERS `exSymName` exception (owner decision 2026-12-08). */
export const FYERS_EXSYMNAME_APPROVED_NORMALIZED = "NIFTYOILANDGASINDEX";

const APPROVED_FIELDS: Record<string, readonly string[]> = {
  UPSTOX: ["trading_symbol", "name"],
  FYERS: ["symTicker", "exSymName"]
};

/** Alias-scope tuple for a provider, or null when the scope is not approved. */
export function taxonomyAliasScopeFor(
  provider: string,
  exchange: string,
  segment: string
): { exchange: string; providerSegment: string } | null {
  if (provider === "UPSTOX" && exchange === "NSE" && segment === "NSE_INDEX") {
    return { exchange: "NSE", providerSegment: "NSE_INDEX" };
  }
  if (provider === "FYERS") {
    // Evidence scope (NSE, NSE_CM) and alias scope (10, 10) denote the same
    // approved FYERS capital-market scope; map both explicitly to alias scope.
    if ((exchange === "NSE" && segment === "NSE_CM") || (exchange === "10" && segment === "10")) {
      return { exchange: "10", providerSegment: "10" };
    }
  }
  return null;
}

/** Evidence-scope tuple for an alias-scope tuple, or null when not approved. */
export function taxonomyEvidenceScopeFor(
  provider: string,
  exchange: string,
  providerSegment: string
): { exchange: string; segment: string } | null {
  if (provider === "UPSTOX" && exchange === "NSE" && providerSegment === "NSE_INDEX") {
    return { exchange: "NSE", segment: "NSE_INDEX" };
  }
  if (provider === "FYERS" && exchange === "10" && providerSegment === "10") {
    return { exchange: "NSE", segment: "NSE_CM" };
  }
  return null;
}

export interface TaxonomySnapshotTaxonomyEntry {
  taxonomyId: string;
  family: string;
  assetScope: string;
}

export interface TaxonomySnapshotAliasEntry {
  taxonomyId: string;
  provider: string;
  sourceField: string;
  exchange: string;
  providerSegment: string;
  normalizedAlias: string;
}

export interface TaxonomySnapshot {
  taxonomy: readonly TaxonomySnapshotTaxonomyEntry[];
  aliases: readonly TaxonomySnapshotAliasEntry[];
  snapshotHash: string;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Snapshot hash exactly as defined by the plan: SHA-256 (hex) of the UTF-8
 * JSON array of sorted `[taxonomy_id, family, asset_scope, provider,
 * source_field, exchange, segment, normalized_alias]` tuples, no
 * whitespace. Tuples sort lexicographically by element in the listed order
 * (`segment` is the alias row's `provider_segment`). Every alias row is
 * included, including `NSE_FEED` reference rows, because the hash identifies
 * the loaded snapshot, not runtime usage. `official_aliases_json` is
 * display/search only and is excluded.
 */
export function computeTaxonomySnapshotHash(
  taxonomy: readonly TaxonomySnapshotTaxonomyEntry[],
  aliases: readonly TaxonomySnapshotAliasEntry[]
): string {
  const byId = new Map(taxonomy.map((t) => [t.taxonomyId, t]));
  const tuples: string[][] = aliases.map((a) => {
    const entry = byId.get(a.taxonomyId);
    if (!entry) {
      throw new Error(`Taxonomy snapshot alias references unknown taxonomyId "${a.taxonomyId}"`);
    }
    return [a.taxonomyId, entry.family, entry.assetScope, a.provider, a.sourceField, a.exchange, a.providerSegment, a.normalizedAlias];
  });
  tuples.sort((x, y) => {
    for (let i = 0; i < x.length; i++) {
      const c = cmpStr(x[i]!, y[i]!);
      if (c !== 0) return c;
    }
    return 0;
  });
  return createHash("sha256").update(JSON.stringify(tuples), "utf8").digest("hex");
}

/** Builds an immutable snapshot value with its plan-defined hash. */
export function createTaxonomySnapshot(
  taxonomy: readonly TaxonomySnapshotTaxonomyEntry[],
  aliases: readonly TaxonomySnapshotAliasEntry[]
): TaxonomySnapshot {
  return {
    taxonomy: [...taxonomy],
    aliases: [...aliases],
    snapshotHash: computeTaxonomySnapshotHash(taxonomy, aliases)
  };
}

export interface TaxonomyResolveFieldInput {
  provider: string;
  sourceField: string;
  /** Evidence scope (FYERS alias scope 10/10 is also accepted and mapped). */
  exchange: string;
  segment: string;
  /** Normalized alias (`normIndexCode`); re-normalizing is idempotent. */
  normalizedAlias: string;
}

export type TaxonomyFieldResolution =
  | { outcome: "MATCHED"; taxonomyId: string }
  | { outcome: "UNMATCHED" }
  | { outcome: "AMBIGUOUS"; candidates: string[] };

export interface TaxonomyResolveRowField {
  sourceField: string;
  normalizedAlias: string;
}

export interface TaxonomyResolveRowInput {
  provider: string;
  exchange: string;
  segment: string;
  fields: readonly TaxonomyResolveRowField[];
}

export type TaxonomyRowResolution =
  | { outcome: "MATCHED"; taxonomyId: string; fields: TaxonomyFieldResolution[] }
  | { outcome: "UNMATCHED"; fields: TaxonomyFieldResolution[] }
  | { outcome: "AMBIGUOUS"; candidates: string[]; fields: TaxonomyFieldResolution[] }
  | { outcome: "FIELD_CONFLICT"; candidates: string[]; fields: TaxonomyFieldResolution[] };

export interface TaxonomyResolver {
  readonly snapshotHash: string;
  resolveField(input: TaxonomyResolveFieldInput): TaxonomyFieldResolution;
  resolveRow(input: TaxonomyResolveRowInput): TaxonomyRowResolution;
}

function aliasKey(provider: string, sourceField: string, exchange: string, providerSegment: string, normalizedAlias: string): string {
  return [provider, sourceField, exchange, providerSegment, normalizedAlias].join("\u0000");
}

/**
 * In-memory resolver over a taxonomy snapshot. A single-field lookup can
 * only be MATCHED/UNMATCHED under the alias uniqueness constraint; it
 * returns AMBIGUOUS defensively if a hand-built snapshot contains duplicate
 * tuples for different taxonomy ids. FIELD_CONFLICT is a row-level outcome
 * (different approved fields of one provider row identify different ids).
 */
export class InMemoryTaxonomyResolver implements TaxonomyResolver {
  readonly snapshotHash: string;
  private readonly index = new Map<string, Set<string>>();

  constructor(snapshot: TaxonomySnapshot) {
    this.snapshotHash = snapshot.snapshotHash;
    for (const a of snapshot.aliases) {
      const key = aliasKey(a.provider, a.sourceField, a.exchange, a.providerSegment, a.normalizedAlias);
      const set = this.index.get(key) ?? new Set<string>();
      set.add(a.taxonomyId);
      this.index.set(key, set);
    }
  }

  resolveField(input: TaxonomyResolveFieldInput): TaxonomyFieldResolution {
    const { provider, sourceField } = input;
    if (provider !== "UPSTOX" && provider !== "FYERS") return { outcome: "UNMATCHED" };
    if (!APPROVED_FIELDS[provider]?.includes(sourceField)) return { outcome: "UNMATCHED" };
    const scope = taxonomyAliasScopeFor(provider, input.exchange, input.segment);
    if (!scope) return { outcome: "UNMATCHED" };
    const normalized = normIndexCode(input.normalizedAlias ?? "");
    if (!normalized) return { outcome: "UNMATCHED" };
    // Exception enforcement in code, not only by seed discipline: a rogue
    // FYERS exSymName alias never matches, even if present in a snapshot.
    if (provider === "FYERS" && sourceField === "exSymName" && normalized !== FYERS_EXSYMNAME_APPROVED_NORMALIZED) {
      return { outcome: "UNMATCHED" };
    }
    const hit = this.index.get(aliasKey(provider, sourceField, scope.exchange, scope.providerSegment, normalized));
    if (!hit || hit.size === 0) return { outcome: "UNMATCHED" };
    if (hit.size === 1) return { outcome: "MATCHED", taxonomyId: [...hit][0]! };
    return { outcome: "AMBIGUOUS", candidates: [...hit].sort(cmpStr) };
  }

  resolveRow(input: TaxonomyResolveRowInput): TaxonomyRowResolution {
    const fields = input.fields.map((f) =>
      this.resolveField({ provider: input.provider, sourceField: f.sourceField, exchange: input.exchange, segment: input.segment, normalizedAlias: f.normalizedAlias })
    );
    const matchedIds = new Set<string>();
    const ambiguousCandidates = new Set<string>();
    for (const f of fields) {
      if (f.outcome === "MATCHED") matchedIds.add(f.taxonomyId);
      if (f.outcome === "AMBIGUOUS") for (const c of f.candidates) ambiguousCandidates.add(c);
    }
    if (matchedIds.size > 1) {
      return { outcome: "FIELD_CONFLICT", candidates: [...matchedIds].sort(cmpStr), fields };
    }
    if (ambiguousCandidates.size > 0) {
      const candidates = [...new Set([...matchedIds, ...ambiguousCandidates])].sort(cmpStr);
      return { outcome: "AMBIGUOUS", candidates, fields };
    }
    if (matchedIds.size === 1) {
      return { outcome: "MATCHED", taxonomyId: [...matchedIds][0]!, fields };
    }
    return { outcome: "UNMATCHED", fields };
  }
}

export function createTaxonomyResolver(snapshot: TaxonomySnapshot): TaxonomyResolver {
  return new InMemoryTaxonomyResolver(snapshot);
}

// --- Evidence field resolution (counting / grouping pass) ---

export interface TaxonomyEvidenceObservation {
  provider: TaxonomyProvider;
  nativeId: string;
  sourceField: TaxonomySourceField;
  /** Evidence scope. */
  exchange: string;
  segment: string;
  normalizedValue?: string | null;
  rawValue?: string | null;
}

export interface TaxonomyEvidenceFieldResult {
  provider: TaxonomyProvider;
  nativeId: string;
  sourceField: TaxonomySourceField;
  exchange: string;
  segment: string;
  normalizedValue: string | null;
  rawValue: string | null;
  outcome: "MATCHED" | "UNMATCHED" | "AMBIGUOUS";
  taxonomyId?: string;
  candidates?: string[];
  /** Aggregate outcome for this observation's provider row (native id). */
  rowOutcome: "MATCHED" | "UNMATCHED" | "AMBIGUOUS" | "FIELD_CONFLICT";
}

function rowKey(provider: string, nativeId: string): string {
  return `${provider}\u0000${nativeId}`;
}

/**
 * Resolves retained per-field observations into stored per-field outcomes.
 *
 * 1. Same-key duplicates `(provider, nativeId, sourceField)` are grouped
 *    first and produce exactly one row: different taxonomy ids yield
 *    AMBIGUOUS, the same id yields MATCHED, none yields UNMATCHED — never
 *    a pick. The first observation's raw/normalized values are retained.
 * 2. Row aggregate: distinct MATCHED ids across a row's fields yield
 *    FIELD_CONFLICT for that row (derived, never stored per field).
 * 3. Grouping pass: rows are grouped by `(provider, exchange, segment,
 *    normalizedValue)`; a group resolving to more than one distinct
 *    taxonomy id stores every contributing MATCHED per-field row as
 *    AMBIGUOUS with the sorted candidates. FIELD_CONFLICT takes precedence
 *    for its row: such rows keep their per-field MATCHED outcomes.
 */
export function resolveTaxonomyEvidenceFields(
  resolver: TaxonomyResolver,
  observations: readonly TaxonomyEvidenceObservation[]
): TaxonomyEvidenceFieldResult[] {
  interface Acc {
    base: TaxonomyEvidenceObservation;
    matchedIds: Set<string>;
    ambiguousCandidates: Set<string>;
  }
  const byKey = new Map<string, Acc>();
  const order: string[] = [];
  for (const obs of observations) {
    const key = `${obs.provider}\u0000${obs.nativeId}\u0000${obs.sourceField}`;
    let acc = byKey.get(key);
    if (!acc) {
      acc = { base: obs, matchedIds: new Set(), ambiguousCandidates: new Set() };
      byKey.set(key, acc);
      order.push(key);
    }
    const res = resolver.resolveField({
      provider: obs.provider,
      sourceField: obs.sourceField,
      exchange: obs.exchange,
      segment: obs.segment,
      normalizedAlias: obs.normalizedValue ?? ""
    });
    if (res.outcome === "MATCHED") acc.matchedIds.add(res.taxonomyId);
    if (res.outcome === "AMBIGUOUS") for (const c of res.candidates) acc.ambiguousCandidates.add(c);
  }

  const results: TaxonomyEvidenceFieldResult[] = order.map((key) => {
    const acc = byKey.get(key)!;
    const { base } = acc;
    const out: TaxonomyEvidenceFieldResult = {
      provider: base.provider,
      nativeId: base.nativeId,
      sourceField: base.sourceField,
      exchange: base.exchange,
      segment: base.segment,
      normalizedValue: base.normalizedValue ?? null,
      rawValue: base.rawValue ?? null,
      outcome: "UNMATCHED",
      rowOutcome: "UNMATCHED"
    };
    if (acc.matchedIds.size > 1 || acc.ambiguousCandidates.size > 0) {
      const candidates = [...new Set([...acc.matchedIds, ...acc.ambiguousCandidates])].sort(cmpStr);
      if (candidates.length >= 2) {
        out.outcome = "AMBIGUOUS";
        out.candidates = candidates;
      } else if (candidates.length === 1) {
        out.outcome = "MATCHED";
        out.taxonomyId = candidates[0]!;
      }
    } else if (acc.matchedIds.size === 1) {
      out.outcome = "MATCHED";
      out.taxonomyId = [...acc.matchedIds][0]!;
    }
    return out;
  });

  const applyRowOutcomes = (): void => {
    const rows = new Map<string, TaxonomyEvidenceFieldResult[]>();
    for (const r of results) {
      const k = rowKey(r.provider, r.nativeId);
      const list = rows.get(k) ?? [];
      list.push(r);
      rows.set(k, list);
    }
    for (const list of rows.values()) {
      const matchedIds = new Set(list.filter((r) => r.outcome === "MATCHED").map((r) => r.taxonomyId!));
      const outcome: TaxonomyEvidenceFieldResult["rowOutcome"] =
        matchedIds.size > 1 ? "FIELD_CONFLICT"
        : list.some((r) => r.outcome === "AMBIGUOUS") ? "AMBIGUOUS"
        : matchedIds.size === 1 ? "MATCHED"
        : "UNMATCHED";
      for (const r of list) r.rowOutcome = outcome;
    }
  };
  applyRowOutcomes();

  // Grouping pass over (provider, exchange, segment, normalizedValue).
  const groups = new Map<string, TaxonomyEvidenceFieldResult[]>();
  for (const r of results) {
    if (!r.normalizedValue) continue;
    const gk = [r.provider, r.exchange, r.segment, r.normalizedValue].join("\u0000");
    const list = groups.get(gk) ?? [];
    list.push(r);
    groups.set(gk, list);
  }
  for (const list of groups.values()) {
    const matchedIds = new Set(list.filter((r) => r.outcome === "MATCHED").map((r) => r.taxonomyId!));
    if (matchedIds.size <= 1) continue;
    const candidates = [...matchedIds].sort(cmpStr);
    for (const r of list) {
      if (r.outcome !== "MATCHED") continue;
      if (r.rowOutcome === "FIELD_CONFLICT") continue; // FIELD_CONFLICT takes precedence for its row
      r.outcome = "AMBIGUOUS";
      delete r.taxonomyId;
      r.candidates = candidates;
    }
  }
  applyRowOutcomes();
  return results;
}

// --- Provider aggregation and family derivation (pure) ---

export interface TaxonomyEvidenceLike {
  provider?: string;
  outcome: string;
  taxonomyId?: string | null;
  candidates?: readonly string[] | null;
}

export type TaxonomyProviderAggregate =
  | { provider: string; outcome: "MATCHED"; taxonomyId: string }
  | { provider: string; outcome: "UNMATCHED" }
  | { provider: string; outcome: "AMBIGUOUS"; candidates: string[] }
  | { provider: string; outcome: "FIELD_CONFLICT"; candidates: string[] }
  | { provider: string; outcome: "ABSENT" };

/**
 * Aggregates one provider's per-field evidence for one canonical instrument
 * (one run). Distinct MATCHED ids across fields are a FIELD_CONFLICT;
 * AMBIGUOUS outranks MATCHED, which outranks UNMATCHED. No rows is ABSENT
 * (absence is not disagreement).
 */
export function aggregateTaxonomyProviderEvidence(
  provider: string,
  evidence: readonly TaxonomyEvidenceLike[]
): TaxonomyProviderAggregate {
  const rows = evidence.filter((e) => e.provider === undefined || e.provider === provider);
  if (rows.length === 0) return { provider, outcome: "ABSENT" };
  const matchedIds = new Set<string>();
  const ambiguousCandidates = new Set<string>();
  for (const r of rows) {
    if (r.outcome === "MATCHED" && r.taxonomyId) matchedIds.add(r.taxonomyId);
    if (r.outcome === "AMBIGUOUS" && r.candidates) for (const c of r.candidates) ambiguousCandidates.add(c);
  }
  if (matchedIds.size > 1) {
    return { provider, outcome: "FIELD_CONFLICT", candidates: [...matchedIds].sort(cmpStr) };
  }
  if (ambiguousCandidates.size > 0) {
    return { provider, outcome: "AMBIGUOUS", candidates: [...new Set([...matchedIds, ...ambiguousCandidates])].sort(cmpStr) };
  }
  if (matchedIds.size === 1) {
    return { provider, outcome: "MATCHED", taxonomyId: [...matchedIds][0]! };
  }
  return { provider, outcome: "UNMATCHED" };
}

export interface TaxonomyProviderSignal {
  provider: string;
  evidence: readonly TaxonomyEvidenceLike[];
  /** Ineligible runs contribute no signal (never a snapshot that failed to load). */
  eligible?: boolean;
}

export type TaxonomyDerivation =
  | { action: "SET"; taxonomyId: string }
  | { action: "CLEAR" }
  | { action: "UNCHANGED" };

/**
 * Family-derivation truth table (apply-time, pure; called from the refresh
 * apply path in sync/apply.ts inside the apply transaction, Stage 4):
 *  - all reporting providers MATCHED to the same id -> SET that id
 *  - any provider AMBIGUOUS / FIELD_CONFLICT -> CLEAR (NULL)
 *  - two providers MATCHED to different ids -> CLEAR
 *  - one provider MATCHED, others UNMATCHED or absent -> SET
 *    (absence is not disagreement; a later UNMATCHED never nulls another
 *    provider's MATCHED classification)
 *  - at least one signal and none MATCHED -> CLEAR
 *  - no signals at all -> UNCHANGED (no change)
 */
export function deriveTaxonomyLink(signals: readonly TaxonomyProviderSignal[]): TaxonomyDerivation {
  const aggregates: TaxonomyProviderAggregate[] = [];
  for (const s of signals) {
    if (s.eligible === false) continue;
    const agg = aggregateTaxonomyProviderEvidence(s.provider, s.evidence);
    if (agg.outcome !== "ABSENT") aggregates.push(agg);
  }
  if (aggregates.length === 0) return { action: "UNCHANGED" };
  if (aggregates.some((a) => a.outcome === "AMBIGUOUS" || a.outcome === "FIELD_CONFLICT")) {
    return { action: "CLEAR" };
  }
  const matchedIds = new Set(aggregates.filter((a) => a.outcome === "MATCHED").map((a) => (a as { taxonomyId: string }).taxonomyId));
  if (matchedIds.size > 1) return { action: "CLEAR" };
  if (matchedIds.size === 1) return { action: "SET", taxonomyId: [...matchedIds][0]! };
  return { action: "CLEAR" };
}

export interface TaxonomyRunLike {
  runId: string;
  provider?: string | null;
  source: string;
  scopeJson: string;
  status: string;
  completeness: string;
  taxonomyEvidenceEligible?: boolean | number | null;
  taxonomySnapshotHash?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

function isEligibleRun(run: TaxonomyRunLike): boolean {
  const eligible = run.taxonomyEvidenceEligible === true || run.taxonomyEvidenceEligible === 1;
  return eligible && typeof run.taxonomySnapshotHash === "string" && run.taxonomySnapshotHash.length > 0;
}

/**
 * Latest eligible run for one provider/source/scope: status COMPLETED,
 * completeness COMPLETE, taxonomy-evidence eligible with a snapshot hash,
 * matched by provider, source and the serialized coverage scope, ordered
 * `finishedAt DESC, startedAt DESC, runId DESC`. FAILED diagnostic runs and
 * ineligible runs are ignored. Pure counterpart of the repository lookup.
 */
export function selectLatestEligibleTaxonomyRun<T extends TaxonomyRunLike>(
  runs: readonly T[],
  query: { provider: string; source: string; scopeJson: string }
): T | null {
  const eligible = runs.filter((r) =>
    r.provider === query.provider &&
    r.source === query.source &&
    r.scopeJson === query.scopeJson &&
    r.status === "COMPLETED" &&
    r.completeness === "COMPLETE" &&
    isEligibleRun(r)
  );
  eligible.sort((a, b) =>
    cmpStr(b.finishedAt ?? "", a.finishedAt ?? "") ||
    cmpStr(b.startedAt, a.startedAt) ||
    cmpStr(b.runId, a.runId)
  );
  return eligible[0] ?? null;
}

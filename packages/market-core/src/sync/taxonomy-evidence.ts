import type { TaxonomyEvidenceBatch, TaxonomyMatchEvidence } from "@markethub/contracts";
import { normIndexCode } from "../identity";
import {
  resolveTaxonomyEvidenceFields,
  type TaxonomyEvidenceObservation,
  type TaxonomyProvider,
  type TaxonomyResolver,
  type TaxonomySourceField
} from "../taxonomy";

/**
 * Stage 4 importer-side taxonomy evidence building (WP4).
 *
 * Pure/in-memory: importers collect per-field observations for imported
 * NSE INDEX rows in `finish()` and this helper resolves them through the
 * Stage 3 counting/grouping pass (`resolveTaxonomyEvidenceFields`), applies
 * forced-UNMATCHED dispositions (FYERS `symTicker` shape failure, Upstox
 * `instrument_type != INDEX` gate) and resolver-exception degradation, and
 * produces the validated batch envelope plus counters. The importer never
 * accesses SQLite; the resolver is injected by the caller (child process).
 */

export interface TaxonomyEvidenceCounters {
  matched: number;
  unmatched: number;
  ambiguous: number;
  /** Distinct provider rows (native ids) whose derived row outcome is FIELD_CONFLICT. */
  fieldConflict: number;
  /** 1 when the run is taxonomy-ineligible (no resolver), else 0. */
  ineligible: number;
  /** Resolver exceptions caught and degraded to UNMATCHED. */
  resolverErrors: number;
}

export function emptyTaxonomyCounters(ineligible = false): TaxonomyEvidenceCounters {
  return {
    matched: 0,
    unmatched: 0,
    ambiguous: 0,
    fieldConflict: 0,
    ineligible: ineligible ? 1 : 0,
    resolverErrors: 0
  };
}

export interface TaxonomyObservationWithCanonical extends TaxonomyEvidenceObservation {
  canonicalId: string;
  providerInstrumentId: string;
}

export interface TaxonomyForcedUnmatched {
  provider: TaxonomyProvider;
  nativeId: string;
  canonicalId: string;
  providerInstrumentId: string;
  sourceField: TaxonomySourceField;
  exchange: string;
  segment: string;
  rawValue?: string | null;
  normalizedValue?: string | null;
  reason: string;
}

export interface BuildTaxonomyEvidenceParams {
  provider: TaxonomyProvider;
  resolver?: TaxonomyResolver | undefined;
  observations: readonly TaxonomyObservationWithCanonical[];
  forced?: readonly TaxonomyForcedUnmatched[];
  observedAt: string;
  providerSourceVersion?: string;
}

export interface BuildTaxonomyEvidenceResult {
  batchField: TaxonomyEvidenceBatch;
  counters: TaxonomyEvidenceCounters;
  rows: TaxonomyMatchEvidence[];
}

function obsKey(provider: string, nativeId: string, sourceField: string): string {
  return `${provider}\u0000${nativeId}\u0000${sourceField}`;
}

function resolverErrorKey(provider: string, sourceField: string, normalizedAlias: string): string {
  return `${provider}\u0000${sourceField}\u0000${normIndexCode(normalizedAlias ?? "")}`;
}

/**
 * Validates the observed FYERS index `symTicker` shape `NSE:<CODE>-INDEX`
 * and returns the stripped code (before normalization), or null on any
 * other shape (fail closed). Only the literal `NSE:` prefix and `-INDEX`
 * suffix are stripped — never split on the first `-`, so hyphenated codes
 * such as `BHARATBOND-APR30` survive intact.
 */
export function parseFyersIndexSymTicker(symTicker: string): string | null {
  const PREFIX = "NSE:";
  const SUFFIX = "-INDEX";
  if (!symTicker.startsWith(PREFIX) || !symTicker.endsWith(SUFFIX)) return null;
  if (symTicker.length <= PREFIX.length + SUFFIX.length) return null;
  const code = symTicker.slice(PREFIX.length, symTicker.length - SUFFIX.length);
  if (!code || /[\s:]/.test(code)) return null;
  if (!normIndexCode(code)) return null;
  return code;
}

export function buildTaxonomyEvidence(params: BuildTaxonomyEvidenceParams): BuildTaxonomyEvidenceResult {
  const { resolver, observations, forced = [], observedAt, providerSourceVersion } = params;

  if (!resolver) {
    const counters = emptyTaxonomyCounters(true);
    return { batchField: { eligible: false, rows: [] }, counters, rows: [] };
  }

  let snapshotHash = "";
  try {
    snapshotHash = resolver.snapshotHash;
  } catch {
    snapshotHash = "";
  }
  if (!snapshotHash) {
    // A resolver without a usable snapshot hash cannot produce eligible
    // evidence (batch contract requires a hash). Degrade to ineligible
    // rather than throwing into the refresh.
    const counters = emptyTaxonomyCounters(true);
    counters.resolverErrors = 1;
    return { batchField: { eligible: false, rows: [] }, counters, rows: [] };
  }

  const counters = emptyTaxonomyCounters(false);
  const errorByKey = new Map<string, string>();

  const safeResolver: TaxonomyResolver = {
    snapshotHash,
    resolveField(input) {
      try {
        return resolver.resolveField(input);
      } catch (e) {
        counters.resolverErrors++;
        const msg = e instanceof Error ? e.message : String(e);
        errorByKey.set(resolverErrorKey(input.provider, input.sourceField, input.normalizedAlias), msg);
        return { outcome: "UNMATCHED" };
      }
    },
    resolveRow(input) {
      try {
        return resolver.resolveRow(input);
      } catch (e) {
        counters.resolverErrors++;
        const msg = e instanceof Error ? e.message : String(e);
        for (const f of input.fields) {
          errorByKey.set(resolverErrorKey(input.provider, f.sourceField, f.normalizedAlias), msg);
        }
        return { outcome: "UNMATCHED", fields: input.fields.map(() => ({ outcome: "UNMATCHED" as const })) };
      }
    }
  };

  const canonicalByKey = new Map<string, TaxonomyObservationWithCanonical>();
  for (const o of observations) {
    const k = obsKey(o.provider, o.nativeId, o.sourceField);
    if (!canonicalByKey.has(k)) canonicalByKey.set(k, o);
  }
  const forcedByKey = new Map<string, TaxonomyForcedUnmatched>();
  for (const f of forced) {
    const k = obsKey(f.provider, f.nativeId, f.sourceField);
    if (!forcedByKey.has(k)) forcedByKey.set(k, f);
  }

  let resolved: ReturnType<typeof resolveTaxonomyEvidenceFields> = [];
  try {
    resolved = resolveTaxonomyEvidenceFields(safeResolver, observations);
  } catch (e) {
    // Defensive: safeResolver already converts per-field throws to
    // UNMATCHED, so this only fires for a resolver that throws outside
    // resolveField (e.g. a hostile snapshotHash getter already handled
    // above). Degrade every observation to UNMATCHED, never throw.
    counters.resolverErrors++;
    const msg = e instanceof Error ? e.message : String(e);
    resolved = observations.map((o) => ({
      provider: o.provider,
      nativeId: o.nativeId,
      sourceField: o.sourceField,
      exchange: o.exchange,
      segment: o.segment,
      normalizedValue: o.normalizedValue ?? null,
      rawValue: o.rawValue ?? null,
      outcome: "UNMATCHED" as const,
      rowOutcome: "UNMATCHED" as const,
      ...(msg ? {} : {})
    }));
    // Dedupe same-key observations to one row each (first wins), matching
    // the counting-pass contract.
    const seen = new Set<string>();
    resolved = resolved.filter((r) => {
      const k = obsKey(r.provider, r.nativeId, r.sourceField);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    for (const r of resolved) {
      errorByKey.set(resolverErrorKey(r.provider, r.sourceField, r.normalizedValue ?? ""), msg);
    }
  }

  const rows: TaxonomyMatchEvidence[] = [];
  const fieldConflictRows = new Set<string>();

  for (const r of resolved) {
    const k = obsKey(r.provider, r.nativeId, r.sourceField);
    if (forcedByKey.has(k)) continue; // forced disposition wins for this key
    const meta = canonicalByKey.get(k);
    if (!meta) continue;
    if (r.rowOutcome === "FIELD_CONFLICT") {
      fieldConflictRows.add(`${r.provider}\u0000${r.nativeId}`);
    }
    const errMsg = errorByKey.get(resolverErrorKey(r.provider, r.sourceField, r.normalizedValue ?? ""));
    const normalizedValue = r.normalizedValue ? r.normalizedValue : undefined;
    const rawValue = r.rawValue ?? undefined;
    if (errMsg !== undefined) {
      rows.push({
        canonicalId: meta.canonicalId,
        provider: r.provider,
        nativeId: r.nativeId,
        providerInstrumentId: meta.providerInstrumentId,
        sourceField: r.sourceField,
        ...(rawValue !== undefined ? { rawValue } : {}),
        ...(normalizedValue !== undefined ? { normalizedValue } : {}),
        exchange: r.exchange,
        segment: r.segment,
        outcome: "UNMATCHED",
        outcomeReason: `RESOLVER_ERROR: ${errMsg}`.slice(0, 300),
        ...(providerSourceVersion ? { providerSourceVersion } : {}),
        snapshotHash,
        observedAt
      });
      continue;
    }
    if (r.outcome === "MATCHED") {
      rows.push({
        canonicalId: meta.canonicalId,
        provider: r.provider,
        nativeId: r.nativeId,
        providerInstrumentId: meta.providerInstrumentId,
        sourceField: r.sourceField,
        ...(rawValue !== undefined ? { rawValue } : {}),
        ...(normalizedValue !== undefined ? { normalizedValue } : {}),
        exchange: r.exchange,
        segment: r.segment,
        outcome: "MATCHED",
        taxonomyId: r.taxonomyId!,
        ...(providerSourceVersion ? { providerSourceVersion } : {}),
        snapshotHash,
        observedAt
      });
    } else if (r.outcome === "AMBIGUOUS") {
      rows.push({
        canonicalId: meta.canonicalId,
        provider: r.provider,
        nativeId: r.nativeId,
        providerInstrumentId: meta.providerInstrumentId,
        sourceField: r.sourceField,
        ...(rawValue !== undefined ? { rawValue } : {}),
        ...(normalizedValue !== undefined ? { normalizedValue } : {}),
        exchange: r.exchange,
        segment: r.segment,
        outcome: "AMBIGUOUS",
        candidates: [...(r.candidates ?? [])].sort(),
        ...(providerSourceVersion ? { providerSourceVersion } : {}),
        snapshotHash,
        observedAt
      });
    } else {
      rows.push({
        canonicalId: meta.canonicalId,
        provider: r.provider,
        nativeId: r.nativeId,
        providerInstrumentId: meta.providerInstrumentId,
        sourceField: r.sourceField,
        ...(rawValue !== undefined ? { rawValue } : {}),
        ...(normalizedValue !== undefined ? { normalizedValue } : {}),
        exchange: r.exchange,
        segment: r.segment,
        outcome: "UNMATCHED",
        ...(providerSourceVersion ? { providerSourceVersion } : {}),
        snapshotHash,
        observedAt
      });
    }
  }

  for (const f of forced) {
    const k = obsKey(f.provider, f.nativeId, f.sourceField);
    if (!forcedByKey.has(k)) continue;
    // Only the first forced entry per key (forcedByKey dedupes).
    if (rows.some((r) => obsKey(r.provider, r.nativeId, r.sourceField) === k)) continue;
    rows.push({
      canonicalId: f.canonicalId,
      provider: f.provider,
      nativeId: f.nativeId,
      providerInstrumentId: f.providerInstrumentId,
      sourceField: f.sourceField,
      ...(f.rawValue ? { rawValue: f.rawValue } : {}),
      ...(f.normalizedValue ? { normalizedValue: f.normalizedValue } : {}),
      exchange: f.exchange,
      segment: f.segment,
      outcome: "UNMATCHED",
      outcomeReason: f.reason.slice(0, 300),
      ...(providerSourceVersion ? { providerSourceVersion } : {}),
      snapshotHash,
      observedAt
    });
    forcedByKey.delete(k);
  }

  rows.sort((a, b) => {
    const ka = `${a.provider}\u0000${a.nativeId}\u0000${a.sourceField}`;
    const kb = `${b.provider}\u0000${b.nativeId}\u0000${b.sourceField}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  counters.matched = rows.filter((r) => r.outcome === "MATCHED").length;
  counters.unmatched = rows.filter((r) => r.outcome === "UNMATCHED").length;
  counters.ambiguous = rows.filter((r) => r.outcome === "AMBIGUOUS").length;
  counters.fieldConflict = fieldConflictRows.size;

  return {
    batchField: { eligible: true, snapshotHash, rows },
    counters,
    rows
  };
}

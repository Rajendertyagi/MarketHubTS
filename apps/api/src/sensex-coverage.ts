/**
 * WP5H — BSE SENSEX and supported derivatives coverage (plan §4.9 / §7.11, row 11).
 *
 * This is a READ-ONLY, OFFLINE verification/reporting module. It proves, per
 * provider, that the SENSEX index and SENSEX FUTIDX/OPTIDX contracts exist in
 * the CURRENT canonical catalogue with stable canonical identity and exact
 * provider-native mappings. It reports the supported SENSEX derivative paths
 * honestly from catalogue metadata and never assumes live provider support.
 *
 * Invariants (plan §4.9 / §7.11 / §15 / §16):
 * - ONE canonical catalogue is the only source. No second catalogue, no
 *   provider parsing, no network call, no credential read, no live verification.
 * - Product boundary is SENSEX ONLY. BANKEX, SENSEX50, other BSE stock
 *   derivatives and every other unsupported BSE derivative are detected and
 *   EXCLUDED even when present in the catalogue. No broadening.
 * - SENSEX futures are monthly-only (3 serial monthly, last Thursday; no
 *   weekly index futures). SENSEX options are 7 weekly + 3 monthly + 3
 *   quarterly + 8 semi-annual. Expiry dates are source-driven, never computed.
 * - Expired SENSEX contracts stay addressable for history; they are reported,
 *   not silently dropped.
 * - No full-BSE-coverage claim. The report is explicitly bounded to SENSEX.
 * - BSE expiry/lot facts are fixture-based; real BSE reconfirmation is deferred
 *   to implementation preflight (G4) and is stated in every report.
 *
 * Wiring status (factual): this module is mounted read-only at
 * `GET /api/sensex/coverage` via `apps/api/src/on-demand-routes.ts` and
 * registered in `apps/api/src/app.ts` (pre-existing WP5E wiring, out of scope
 * for this WP; no provider activation, no credential read, no live call). The
 * route previously exposed the defective single-index report that could report
 * zero SENSEX futures when providers produced distinct SENSEX index canonical
 * IDs; that defect is fixed by the multi-index scope logic below.
 */

import type {
  CanonicalInstrument,
  InstrumentCategory,
  ProviderId,
  ProviderInstrumentMapping
} from "@markethub/contracts";
import { computeIdentityKeyFromInstrument } from "@markethub/market-core";
import type { CatalogRepository } from "@markethub/market-core";

// --- Fixed, documented facts (never computed, never broadened) ---

export const SENSEX_CANONICAL_SYMBOL = "SENSEX";
export const SENSEX_EXCHANGE = "BSE" as const;
/** Documented FYERS futures-chain example symbol (plan §4.8 / §7.10). */
export const FYERS_SENSEX_INDEX_SYMBOL = "BSE:SENSEX-INDEX";

export const SENSEX_FUTURES_CYCLE_EXPECTED =
  "3 serial monthly SENSEX futures expiring on the last Thursday; no weekly index futures (BSE notice 20250617-11).";
export const SENSEX_OPTIONS_CYCLE_EXPECTED =
  "7 weekly + 3 monthly + 3 quarterly + 8 semi-annual SENSEX options (BSE contract specs).";
export const SENSEX_COVERAGE_SCOPE_STATEMENT =
  "Bounded SENSEX-only coverage: SENSEX index plus SENSEX FUTIDX/OPTIDX. BANKEX, SENSEX50, other BSE stock derivatives and all other BSE derivatives are out of scope. This is NOT full BSE coverage.";
export const BSE_PREFLIGHT_CAVEAT =
  "BSE preflight caveat: SENSEX expiry-cycle and per-expiry lot/tick facts (lot 20 for Nov-Dec 2026, 25 from Jan 2027 per BSE notice 20260930-58) are fixture-based here. Independent BSE website retrieval was blocked during the source study; re-confirm from an accessible authoritative BSE source (or the provider master with source attribution) at implementation preflight and report UNVERIFIED if not confirmable. Do not treat these facts as live-verified.";

// --- Public shapes ---

export type SensexSegment = "INDEX" | "INDEX_FUTURE" | "INDEX_OPTION";
export type SensexProvider = ProviderId;
export type VerificationState = "VERIFIED_FROM_CATALOGUE" | "UNKNOWN_UNVERIFIED";
export type MappingState =
  | "EXACT"
  | "EXACT_SYMBOL_ONLY"
  | "MISSING"
  | "AMBIGUOUS"
  | "MISMATCH"
  | "UNVERIFIABLE";
export type OutOfScopeReason =
  | "BANKEX_OUT_OF_SCOPE"
  | "SENSEX50_OUT_OF_SCOPE"
  | "BSE_STOCK_DERIVATIVE_OUT_OF_SCOPE"
  | "UNSUPPORTED_BSE_DERIVATIVE_OUT_OF_SCOPE";

export interface ProviderMappingEvidence {
  provider: SensexProvider;
  state: MappingState;
  /** The single ACTIVE native identifier, or null when missing/ambiguous. */
  nativeIdentifier: string | null;
  /** Exact native identifier expected from the instrument's own source metadata. */
  expectedNativeIdentifier: string | null;
  /** FYERS fyToken from the mapping/instrument metadata; null for Upstox or when absent. */
  fyToken: string | null;
  expectedFyToken: string | null;
  /** Distinct ACTIVE native identifiers, sorted; exposes ambiguity without picking a winner. */
  candidates: string[];
  note: string;
}

export interface SensexInstrumentEvidence {
  segment: SensexSegment;
  canonicalId: string;
  identityKey: string;
  /** Recomputed identity key equals the stored one. */
  identityStable: boolean;
  /** canonicalId equals the provider-neutral `cat:<identityKey>` derivation. */
  canonicalIdStable: boolean;
  exchange: "BSE";
  canonicalSymbol: string;
  /** Source-driven expiry; null for the index. Never computed from weekday rules. */
  expiryDate: string | null;
  strike: string | number | null;
  optionType: "CE" | "PE" | null;
  lotSize: number | null;
  tickSize: number | null;
  /** Expiry < asOfDate; still addressable for history. */
  isExpired: boolean;
  source: string | null;
  mappings: ProviderMappingEvidence[];
}

export type SensexDerivativePathId =
  | "FYERS_BSE_SENSEX_FUTURES_CHAIN"
  | "UPSTOX_BSE_KEYS"
  | "FYERS_BSE_OPTION_CHAIN";

export interface DerivativePathEvidence {
  id: SensexDerivativePathId;
  state: VerificationState;
  /** Catalogue evidence that supports (or fails to support) the path. */
  evidence: string;
  /** Explicit statement that live availability is NOT verified offline. */
  note: string;
}

export interface OutOfScopeInstrument {
  canonicalId: string;
  canonicalSymbol: string;
  instrumentCategory: InstrumentCategory;
  underlyingCanonicalId: string | null;
  reason: OutOfScopeReason;
}

export interface CoverageRow {
  provider: SensexProvider;
  segment: SensexSegment;
  instruments: number;
  exactMappings: number;
  gaps: string[];
}

export interface SensexCoverageReport {
  /** Indian calendar date used to classify expired contracts. */
  asOfDate: string;
  scope: {
    claim: "BOUNDED_SENSEX_ONLY";
    fullBseCoverageClaimed: false;
    statement: string;
  };
  bsePreflightCaveat: string;
  /** Primary SENSEX index evidence (first by canonicalId). Kept for backward compat. */
  index: SensexInstrumentEvidence | null;
  /** All SENSEX index instruments found in the catalogue, one per provider identity. */
  indexes: SensexInstrumentEvidence[];
  futures: SensexInstrumentEvidence[];
  options: SensexInstrumentEvidence[];
  expired: Array<{
    canonicalId: string;
    expiryDate: string | null;
    note: string;
  }>;
  futuresCycle: {
    expected: string;
    state: VerificationState;
    discoveredExpiries: string[];
    weeklyViolations: string[];
    note: string;
  };
  optionsCycle: {
    expected: string;
    discoveredExpiryCount: number;
    classificationState: "UNKNOWN_UNVERIFIED";
    note: string;
  };
  paths: DerivativePathEvidence[];
  excluded: OutOfScopeInstrument[];
  coverage: CoverageRow[];
  gaps: string[];
}

export interface SensexCoverageOptions {
  /** Deterministic `YYYY-MM-DD` Indian calendar date for expiry classification. */
  today: string;
}

// --- Small pure helpers ---

function str(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function sourceString(instrument: CanonicalInstrument, key: string): string | null {
  return str(instrument.sourceMeta?.[key]);
}

function mappingSourceString(mapping: ProviderInstrumentMapping, key: string): string | null {
  return str(mapping.sourceMeta?.[key]);
}

/** Symbol comparison only: never used to derive an expiry, strike or lot. */
function normalizeSymbol(value: string): string {
  return value.toUpperCase().replace(/[\s\-_]/g, "");
}

function isSensexSymbol(value: string): boolean {
  return normalizeSymbol(value) === SENSEX_CANONICAL_SYMBOL;
}

function isDerivativeCategory(category: InstrumentCategory): boolean {
  return (
    category === "INDEX_FUTURE" ||
    category === "INDEX_OPTION" ||
    category === "STOCK_FUTURE" ||
    category === "STOCK_OPTION"
  );
}

/**
 * Scope check on a SOURCE expiry, mirroring the WP5I importer's monthly-only
 * SENSEX futures rule. A Thursday that is not the month's last Thursday is a
 * weekly contract and is out of scope. A non-Thursday expiry is allowed (it can
 * be a holiday-adjusted monthly expiry). No date is ever synthesised or moved.
 */
function isWeeklyIndexFutureExpiry(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.getUTCDay() !== 4) return false;
  const last = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, 0));
  while (last.getUTCDay() !== 4) last.setUTCDate(last.getUTCDate() - 1);
  return last.toISOString().slice(0, 10) !== date;
}

function segmentOf(category: InstrumentCategory): SensexSegment | null {
  if (category === "INDEX") return "INDEX";
  if (category === "INDEX_FUTURE") return "INDEX_FUTURE";
  if (category === "INDEX_OPTION") return "INDEX_OPTION";
  return null;
}

// --- Mapping verification ---

async function verifyMapping(
  catalog: CatalogRepository,
  instrument: CanonicalInstrument,
  provider: SensexProvider
): Promise<ProviderMappingEvidence> {
  const expectedNativeIdentifier =
    provider === "UPSTOX"
      ? sourceString(instrument, "instrument_key")
      : sourceString(instrument, "symTicker");
  const expectedFyToken = provider === "FYERS" ? sourceString(instrument, "fyToken") : null;

  const all = await catalog.listMappingsByCanonicalId(instrument.canonicalId);
  const active = all.filter((m) => m.provider === provider && m.status === "ACTIVE");
  const candidates = [...new Set(active.map((m) => m.nativeIdentifier))].sort();

  if (active.length === 0) {
    return {
      provider,
      state: "MISSING",
      nativeIdentifier: null,
      expectedNativeIdentifier,
      fyToken: null,
      expectedFyToken,
      candidates,
      note: `No ACTIVE ${provider} mapping for this SENSEX instrument.`
    };
  }
  if (candidates.length > 1) {
    return {
      provider,
      state: "AMBIGUOUS",
      nativeIdentifier: null,
      expectedNativeIdentifier,
      fyToken: null,
      expectedFyToken,
      candidates,
      note: `Multiple distinct ACTIVE ${provider} native identifiers; no winner is chosen.`
    };
  }

  const nativeIdentifier = candidates[0] ?? null;
  const mapping = active[0] ?? null;
  const fyToken =
    provider === "FYERS"
      ? (mapping ? mappingSourceString(mapping, "fyToken") : null) ?? sourceString(instrument, "fyToken")
      : null;

  if (expectedNativeIdentifier === null) {
    return {
      provider,
      state: "UNVERIFIABLE",
      nativeIdentifier,
      expectedNativeIdentifier,
      fyToken,
      expectedFyToken,
      candidates,
      note: `Source metadata has no expected ${provider} native identifier; exactness cannot be proven.`
    };
  }
  if (nativeIdentifier !== expectedNativeIdentifier) {
    return {
      provider,
      state: "MISMATCH",
      nativeIdentifier,
      expectedNativeIdentifier,
      fyToken,
      expectedFyToken,
      candidates,
      note: `ACTIVE ${provider} native identifier does not match the instrument's own source metadata.`
    };
  }

  if (provider === "FYERS" && expectedFyToken === null) {
    return {
      provider,
      state: "EXACT_SYMBOL_ONLY",
      nativeIdentifier,
      expectedNativeIdentifier,
      fyToken,
      expectedFyToken,
      candidates,
      note: `Exact ${provider} native identifier; fyToken not confirmed from source metadata (expected fyToken absent).`
    };
  }
  const fyTokenExact = provider !== "FYERS" || fyToken === expectedFyToken;
  return {
    provider,
    state: fyTokenExact ? "EXACT" : "EXACT_SYMBOL_ONLY",
    nativeIdentifier,
    expectedNativeIdentifier,
    fyToken,
    expectedFyToken,
    candidates,
    note: fyTokenExact
      ? `Exact ${provider} native identifier${provider === "FYERS" ? " and fyToken" : ""} from catalogue metadata.`
      : `Exact ${provider} native identifier; fyToken does not match expected source metadata.`
  };
}

async function buildEvidence(
  catalog: CatalogRepository,
  instrument: CanonicalInstrument,
  segment: SensexSegment,
  asOfDate: string
): Promise<SensexInstrumentEvidence> {
  const identityKey = computeIdentityKeyFromInstrument(instrument);
  const derivative = instrument.derivative ?? null;
  const expiryDate = derivative?.expiryDate ?? null;
  const [upstox, fyers] = await Promise.all([
    verifyMapping(catalog, instrument, "UPSTOX"),
    verifyMapping(catalog, instrument, "FYERS")
  ]);
  return {
    segment,
    canonicalId: instrument.canonicalId,
    identityKey: instrument.identityKey,
    identityStable: identityKey === instrument.identityKey,
    canonicalIdStable: instrument.canonicalId === `cat:${instrument.identityKey}`,
    exchange: SENSEX_EXCHANGE,
    canonicalSymbol: instrument.canonicalSymbol,
    expiryDate,
    strike: derivative?.strike ?? derivative?.strikeNormalized ?? null,
    optionType: derivative?.optionType ?? null,
    lotSize: derivative?.lotSize ?? null,
    tickSize: derivative?.tickSize ?? null,
    isExpired: expiryDate !== null && expiryDate < asOfDate,
    source: sourceString(instrument, "instrument_key") ?? sourceString(instrument, "symTicker") ?? null,
    mappings: [upstox, fyers]
  };
}

function mappingOf(evidence: SensexInstrumentEvidence, provider: SensexProvider): ProviderMappingEvidence {
  return evidence.mappings.find((m) => m.provider === provider) ?? {
    provider,
    state: "MISSING",
    nativeIdentifier: null,
    expectedNativeIdentifier: null,
    fyToken: null,
    expectedFyToken: null,
    candidates: [],
    note: "No mapping evidence was produced."
  };
}

// --- The verification entry point ---

/**
 * Verify SENSEX coverage from the current catalogue. Pure and offline: the
 * only dependency is `CatalogRepository`; no fetch, credential or settings
 * store is consulted. The returned report is deterministic for a fixed
 * catalogue and `today` value.
 */
export async function verifySensexCoverage(
  catalog: CatalogRepository,
  options: SensexCoverageOptions
): Promise<SensexCoverageReport> {
  if (!catalog) throw new Error("SENSEX_COVERAGE_NO_CATALOGUE: a CatalogRepository is required");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options?.today ?? "")) {
    throw new Error("SENSEX_COVERAGE_INVALID_DATE: today must be YYYY-MM-DD");
  }
  const asOfDate = options.today;
  const instruments = await catalog.listInstruments();
  const byCanonicalId = new Map(instruments.map((i) => [i.canonicalId, i]));

  // In-scope indexes: ALL BSE INDEX instruments with the exact SENSEX canonical
  // symbol. Two providers legitimately produce distinct canonical IDs for the
  // same SENSEX index (identity uses exchangeSecurityId/stableIdentifier which
  // differ by provider), so we must accept every such index and never exclude a
  // provider's derivatives on that basis.
  const indexCandidates = instruments
    .filter(
      (i) =>
        i.exchange === SENSEX_EXCHANGE &&
        i.instrumentCategory === "INDEX" &&
        isSensexSymbol(i.canonicalSymbol)
    )
    .sort((a, b) => a.canonicalId.localeCompare(b.canonicalId));
  const sensexIndexIds = new Set(indexCandidates.map((i) => i.canonicalId));

  // In-scope derivatives: BSE FUTIDX/OPTIDX whose underlying resolves to ANY
  // SENSEX index AND whose own canonical symbol is SENSEX. Both checks are
  // required so a mislabeled BANKEX/SENSEX50 row can never broaden the scope.
  const inScope = (i: CanonicalInstrument): boolean =>
    i.exchange === SENSEX_EXCHANGE &&
    (i.instrumentCategory === "INDEX_FUTURE" || i.instrumentCategory === "INDEX_OPTION") &&
    isSensexSymbol(i.canonicalSymbol) &&
    sensexIndexIds.has(i.underlyingCanonicalId ?? "");

  const futureInstruments = instruments
    .filter(inScope)
    .filter((i) => i.instrumentCategory === "INDEX_FUTURE")
    .sort((a, b) => a.canonicalId.localeCompare(b.canonicalId));
  const optionInstruments = instruments
    .filter(inScope)
    .filter((i) => i.instrumentCategory === "INDEX_OPTION")
    .sort((a, b) => a.canonicalId.localeCompare(b.canonicalId));

  const [indexes, futures, optionEvidence] = await Promise.all([
    Promise.all(indexCandidates.map((i) => buildEvidence(catalog, i, "INDEX", asOfDate))),
    Promise.all(futureInstruments.map((i) => buildEvidence(catalog, i, "INDEX_FUTURE", asOfDate))),
    Promise.all(optionInstruments.map((i) => buildEvidence(catalog, i, "INDEX_OPTION", asOfDate)))
  ]);
  const index = indexes[0] ?? null;

  const allEvidence: SensexInstrumentEvidence[] = [...indexes, ...futures, ...optionEvidence];
  const expired = allEvidence
    .filter((e) => e.isExpired)
    .map((e) => ({
      canonicalId: e.canonicalId,
      expiryDate: e.expiryDate,
      note: "Expired SENSEX contract retained for the expiry-date historical flow; not a current chain contract."
    }))
    .sort((a, b) => a.canonicalId.localeCompare(b.canonicalId));

  // --- Futures/options cycle asymmetry ---

  const discoveredExpiries = [...new Set(futures.map((e) => e.expiryDate).filter((d): d is string => d !== null))].sort();
  const weeklyViolations = discoveredExpiries.filter(isWeeklyIndexFutureExpiry);
  const futuresCycle = {
    expected: SENSEX_FUTURES_CYCLE_EXPECTED,
    state: (futures.length > 0 && weeklyViolations.length === 0
      ? "VERIFIED_FROM_CATALOGUE"
      : "UNKNOWN_UNVERIFIED") as VerificationState,
    discoveredExpiries,
    weeklyViolations,
    note:
      "Monthly-only enforcement is a scope check on source expiries; no expiry is computed from weekday rules. " +
      "Weekly SENSEX futures are out of scope and are never synthesised."
  };
  const optionExpiries = [...new Set(optionEvidence.map((e) => e.expiryDate).filter((d): d is string => d !== null))];
  const optionsCycle = {
    expected: SENSEX_OPTIONS_CYCLE_EXPECTED,
    discoveredExpiryCount: optionExpiries.length,
    classificationState: "UNKNOWN_UNVERIFIED" as const,
    note:
      "The weekly/monthly/quarterly/semi-annual series classification is not present in catalogue metadata; " +
      "only the source-driven expiry count is reported. Option-cycle counts are never applied to futures."
  };

  // --- Supported derivative paths: catalogue evidence only, never live claims ---

  const bestIndexMapping = (provider: SensexProvider): ProviderMappingEvidence | null => {
    let fallback: ProviderMappingEvidence | null = null;
    for (const idx of indexes) {
      const m = mappingOf(idx, provider);
      if (m.state === "EXACT") return m;
      if (!fallback) fallback = m;
    }
    return fallback;
  };
  const indexUpstox = bestIndexMapping("UPSTOX");
  const indexFyers = bestIndexMapping("FYERS");
  const fyersFuturesExact = futures.some((e) => mappingOf(e, "FYERS").state === "EXACT");
  const upstoxBseKeysExact =
    indexUpstox?.state === "EXACT" &&
    (indexUpstox.nativeIdentifier ?? "").startsWith("BSE_") &&
    futures.length > 0 &&
    futures.every((e) => {
      const m = mappingOf(e, "UPSTOX");
      return m.state === "EXACT" && (m.nativeIdentifier ?? "").startsWith("BSE_");
    }) &&
    optionEvidence.length > 0 &&
    optionEvidence.every((e) => {
      const m = mappingOf(e, "UPSTOX");
      return m.state === "EXACT" && (m.nativeIdentifier ?? "").startsWith("BSE_");
    });
  const fyersOptionsExact = optionEvidence.some((e) => {
    const m = mappingOf(e, "FYERS");
    return m.state === "EXACT" && m.fyToken !== null;
  });

  const paths: DerivativePathEvidence[] = [
    {
      id: "FYERS_BSE_SENSEX_FUTURES_CHAIN",
      state:
        indexFyers?.state === "EXACT" &&
        indexFyers.nativeIdentifier === FYERS_SENSEX_INDEX_SYMBOL &&
        fyersFuturesExact
          ? "VERIFIED_FROM_CATALOGUE"
          : "UNKNOWN_UNVERIFIED",
      evidence:
        indexFyers?.state === "EXACT"
          ? `FYERS index mapping ${indexFyers.nativeIdentifier ?? "null"}; exact FYERS SENSEX FUTIDX mappings: ${futures.filter((e) => mappingOf(e, "FYERS").state === "EXACT").length}.`
          : "No exact FYERS mapping for the SENSEX index in the current catalogue.",
      note:
        "The documented BSE:SENSEX-INDEX futures-chain symbol and FYERS FUTIDX rows are present in the catalogue. " +
        "Live endpoint availability is NOT verified offline (G4 deferred); no network call was made."
    },
    {
      id: "UPSTOX_BSE_KEYS",
      state: upstoxBseKeysExact ? "VERIFIED_FROM_CATALOGUE" : "UNKNOWN_UNVERIFIED",
      evidence:
        indexUpstox?.state === "EXACT"
          ? `Upstox index key ${indexUpstox.nativeIdentifier ?? "null"}; exact BSE_ keys across SENSEX index/FUTIDX/OPTIDX: ${[...indexes, ...futures, ...optionEvidence].filter((e) => mappingOf(e, "UPSTOX").state === "EXACT" && (mappingOf(e, "UPSTOX").nativeIdentifier ?? "").startsWith("BSE_")).length}/${allEvidence.length} (across ${indexes.length} index identity/identities).`
          : "No exact Upstox mapping for the SENSEX index in the current catalogue.",
      note:
        "Upstox BSE instrument keys are verified from catalogue mappings only. " +
        "Upstox has no dedicated futures-chain REST endpoint; none is claimed here."
    },
    {
      id: "FYERS_BSE_OPTION_CHAIN",
      state: fyersOptionsExact ? "VERIFIED_FROM_CATALOGUE" : "UNKNOWN_UNVERIFIED",
      evidence: `Exact FYERS SENSEX OPTIDX mappings with fyToken: ${optionEvidence.filter((e) => { const m = mappingOf(e, "FYERS"); return m.state === "EXACT" && m.fyToken !== null; }).length}/${optionEvidence.length}.`,
      note:
        "FYERS SENSEX OPTIDX rows and fyTokens are verified from catalogue metadata only. " +
        "Live BSE option-chain endpoint availability is NOT verified offline (G4 deferred)."
    }
  ];

  // --- Product boundary: detect and EXCLUDE out-of-scope BSE instruments ---

  const excluded: OutOfScopeInstrument[] = [];
  for (const instrument of instruments) {
    if (instrument.exchange !== SENSEX_EXCHANGE) continue;
    const category = instrument.instrumentCategory;
    const isOutOfScopeIndex =
      category === "INDEX" && !isSensexSymbol(instrument.canonicalSymbol) &&
      (normalizeSymbol(instrument.canonicalSymbol) === "BANKEX" || normalizeSymbol(instrument.canonicalSymbol) === "SENSEX50");
    const isOutOfScopeDerivative = isDerivativeCategory(category) && !inScope(instrument);
    if (!isOutOfScopeIndex && !isOutOfScopeDerivative) continue;

    const normalized = normalizeSymbol(instrument.canonicalSymbol);
    const underlying = instrument.underlyingCanonicalId ? byCanonicalId.get(instrument.underlyingCanonicalId) : undefined;
    const underlyingSymbol = underlying ? normalizeSymbol(underlying.canonicalSymbol) : "";
    let reason: OutOfScopeReason;
    if (normalized === "BANKEX" || underlyingSymbol === "BANKEX") {
      reason = "BANKEX_OUT_OF_SCOPE";
    } else if (normalized === "SENSEX50" || underlyingSymbol === "SENSEX50") {
      reason = "SENSEX50_OUT_OF_SCOPE";
    } else if (
      category === "STOCK_FUTURE" ||
      category === "STOCK_OPTION" ||
      underlying?.instrumentCategory === "EQUITY"
    ) {
      reason = "BSE_STOCK_DERIVATIVE_OUT_OF_SCOPE";
    } else {
      reason = "UNSUPPORTED_BSE_DERIVATIVE_OUT_OF_SCOPE";
    }
    excluded.push({
      canonicalId: instrument.canonicalId,
      canonicalSymbol: instrument.canonicalSymbol,
      instrumentCategory: category,
      underlyingCanonicalId: instrument.underlyingCanonicalId ?? null,
      reason
    });
  }
  excluded.sort((a, b) => a.canonicalId.localeCompare(b.canonicalId));

  // --- Per-provider / per-segment coverage with honest gaps ---

  const segments: SensexSegment[] = ["INDEX", "INDEX_FUTURE", "INDEX_OPTION"];
  const providers: SensexProvider[] = ["UPSTOX", "FYERS"];
  const coverage: CoverageRow[] = [];
  const gaps: string[] = [];
  if (indexes.length === 0) gaps.push("NO_SENSEX_INDEX_IN_CATALOGUE");
  if (futures.length === 0) gaps.push("NO_SENSEX_FUTIDX_IN_CATALOGUE");
  if (optionEvidence.length === 0) gaps.push("NO_SENSEX_OPTIDX_IN_CATALOGUE");
  if (weeklyViolations.length > 0) gaps.push("WEEKLY_SENSEX_FUTURE_OUT_OF_SCOPE");

  for (const provider of providers) {
    for (const segment of segments) {
      const rows = allEvidence.filter((e) => e.segment === segment);
      const exact = rows.filter((e) => mappingOf(e, provider).state === "EXACT");
      const rowGaps: string[] = [];
      if (rows.length === 0) rowGaps.push(`NO_SENSEX_${segment}_INSTRUMENT`);
      for (const row of rows) {
        const m = mappingOf(row, provider);
        if (m.state !== "EXACT") rowGaps.push(`${segment}:${row.canonicalId}:${m.state}`);
      }
      coverage.push({
        provider,
        segment,
        instruments: rows.length,
        exactMappings: exact.length,
        gaps: rowGaps
      });
      for (const gap of rowGaps) gaps.push(`${provider}:${gap}`);
    }
  }
  for (const path of paths) {
    if (path.state === "UNKNOWN_UNVERIFIED") gaps.push(`PATH_UNVERIFIED:${path.id}`);
  }
  gaps.sort();

  return {
    asOfDate,
    scope: {
      claim: "BOUNDED_SENSEX_ONLY",
      fullBseCoverageClaimed: false,
      statement: SENSEX_COVERAGE_SCOPE_STATEMENT
    },
    bsePreflightCaveat: BSE_PREFLIGHT_CAVEAT,
    index,
    indexes,
    futures,
    options: optionEvidence,
    expired,
    futuresCycle,
    optionsCycle,
    paths,
    excluded,
    coverage,
    gaps
  };
}

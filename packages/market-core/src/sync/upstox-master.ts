import {
  istDateString,
  type CanonicalInstrument,
  type CatalogSyncBatch,
  type Exchange,
  type InstrumentCategory,
  type ProviderInstrumentMapping
} from "@markethub/contracts";
import { computeIdentityKey, normIndexCode, normalizeStrike } from "../identity";
import type { TaxonomyResolver } from "../taxonomy";
import type { ProviderCoverageTuple, ProviderReconciliationDescriptor } from "../types";
import {
  masterContractIdentityKey,
  normalizeMasterSha256,
  rawMasterContractIdentityKey,
  type PinnedMasterRow,
  type VerifiedCompleteMasterSnapshot
} from "./expiry-retirements";
import { canonicalIdFromIdentity, emptyImportReport, validateCompleteImportReport, type ProviderImportReport, type TickSizeWarning } from "./import-report";
import {
  buildTaxonomyEvidence,
  type TaxonomyEvidenceCounters,
  type TaxonomyForcedUnmatched,
  type TaxonomyObservationWithCanonical
} from "./taxonomy-evidence";
import { parseIndiaExpiry } from "./timestamps";

/** Official Upstox BOD JSON (gzip) — https://upstox.com/developer/api-documentation/instruments/ */
export const UPSTOX_MASTER_URL = "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";
export const UPSTOX_SOURCE = "UPSTOX_BOD_MASTER";

/**
 * Exact scope tuples actually imported: NSE/BSE FO options AND futures, plus
 * the EQ/INDEX underlyings referenced by either. Futures categories are part
 * of the same declaration as the import itself (WP5I §7.9): reconciliation
 * only examines ACTIVE mappings whose (exchange, segment, category) matches a
 * tuple here, so the tuple change and the futures import must land together.
 * BSE stock futures are explicitly out of product scope
 * (PRODUCT_REQUIREMENTS.md §4.2) and are excluded from both import and
 * reconciliation coverage so a previously-active BSE stock-futures mapping is
 * never retired by a snapshot that correctly omits that out-of-scope category.
 * This is a bounded product scope, not a full-exchange claim.
 */
export const UPSTOX_COVERAGE: ProviderCoverageTuple[] = [
  { exchange: "NSE", segment: "NSE_FO", instrumentCategories: ["STOCK_OPTION", "INDEX_OPTION", "STOCK_FUTURE", "INDEX_FUTURE"] },
  { exchange: "BSE", segment: "BSE_FO", instrumentCategories: ["INDEX_OPTION", "INDEX_FUTURE"] },
  { exchange: "NSE", segment: "NSE_EQ", instrumentCategories: ["EQUITY"] },
  { exchange: "NSE", segment: "NSE_INDEX", instrumentCategories: ["INDEX"] },
  { exchange: "BSE", segment: "BSE_EQ", instrumentCategories: ["EQUITY"] },
  { exchange: "BSE", segment: "BSE_INDEX", instrumentCategories: ["INDEX"] }
];

const CASH_SEGMENTS: Record<string, InstrumentCategory> = {
  NSE_EQ: "EQUITY", BSE_EQ: "EQUITY", NSE_INDEX: "INDEX", BSE_INDEX: "INDEX"
};
const FO_SEGMENTS = new Set(["NSE_FO", "BSE_FO"]);

/**
 * Upstox BOD instrument_type -> canonical futures category (WP5I §7.9).
 * Live JSON master (complete.json.gz, verified 2026-11-28) emits `FUT` with
 * `underlying_type: INDEX|EQUITY`; `FUTIDX`/`FUTSTK` are the deprecated CSV
 * forms kept as legacy aliases. Category for `FUT` is derived from
 * `underlying_type` at detection time, never guessed.
 */
const UPSTOX_FUTURE_TYPES: Record<string, InstrumentCategory> = {
  FUTIDX: "INDEX_FUTURE",
  FUTSTK: "STOCK_FUTURE"
};

function upstoxFutureCategory(
  instrumentType: string | undefined,
  underlyingType: string | undefined
): InstrumentCategory | undefined {
  if (!instrumentType) return undefined;
  const legacy = UPSTOX_FUTURE_TYPES[instrumentType];
  if (legacy) return legacy;
  if (instrumentType === "FUT") {
    if (underlyingType === "INDEX") return "INDEX_FUTURE";
    if (underlyingType === "EQUITY" || underlyingType === "EQ") return "STOCK_FUTURE";
  }
  return undefined;
}

/**
 * SENSEX futures are monthly-only (3 serial monthly, last Thursday). A Thursday
 * expiry that is not the month's last Thursday is a weekly contract and is out
 * of scope. A non-Thursday expiry is allowed: it can be a holiday-adjusted
 * monthly expiry, and the importer must never synthesise or rewrite a date.
 * This is a scope check on a source value, never an expiry computation.
 */
function isWeeklyIndexFutureExpiry(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.getUTCDay() !== 4) return false;
  const last = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, 0));
  while (last.getUTCDay() !== 4) last.setUTCDate(last.getUTCDate() - 1);
  return last.toISOString().slice(0, 10) !== date;
}

import {
  canDerivativeRowBeInProductScope,
  isApprovedIndexFutureUnderlying,
  isDerivativeUnderlyingInProductScope,
  isFutureUnderlyingInProductUniverse,
  normalizeProductSymbol
} from "./product-scope";

export {
  isApprovedIndexDerivativeUnderlying,
  isApprovedIndexFutureUnderlying,
  isDerivativeUnderlyingInProductScope,
  isFutureUnderlyingInProductUniverse,
  normalizeProductSymbol
} from "./product-scope";

export interface UpstoxImportOptions {
  now: string;
  sourceVersion?: string;
  sourceObservedAt?: string;
  /**
   * Bounded, non-failing callback for implausible normalized ticks.
   * Invoked at most UPSTOX_TICK_SIZE_WARNING_LIMIT times per import;
   * warnings are also collected (bounded) on the import report.
   */
  onImplausibleTickSize?: (warning: TickSizeWarning) => void;
  /**
   * Raw received-bytes SHA-256 of the master being imported. When supplied
   * together with a derivable snapshot date and a passing complete-import
   * validation, `finish()` attests a verified complete master snapshot
   * for deterministic expiry retirement (plan §9 condition 3).
   */
  masterSha256?: string;
  /** Stage 3 types-only plumbing; Stage 4 emits taxonomy evidence from it. */
  taxonomyResolver?: TaxonomyResolver;
}

export interface UpstoxAccumulatorOptions {
  taxonomyResolver?: TaxonomyResolver;
  onImplausibleTickSize?: (warning: TickSizeWarning) => void;
}

/**
 * Bounded, counts-only instrumentation for the deterministic
 * expiry-retirement evidence build in `finish()` (optimization item #6,
 * Option A: measure first). Timing covers ONLY that evidence section —
 * from the `allUnderlyingIdByInstrumentKey` computation through the
 * `rawDerivativeCandidates` iteration — never parsing, `addRow`, or apply.
 * No row data or identifiers are carried, only counts and elapsed ms.
 * Kept on `ProviderImportResult` (like `taxonomyCounters`), not on
 * `ProviderImportReport`, so report golden fingerprints are unchanged.
 */
export interface RetirementEvidenceBuildMetrics {
  /** Evidence-build elapsed time in ms, rounded to an integer (>= 0). */
  buildMs: number;
  /** Cash candidates retained at `finish()` (`cashCandidates.length`). */
  cashCandidateCount: number;
  /** Raw FO candidates retained for evidence (`rawDerivativeCandidates.length`). */
  rawDerivativeCandidateCount: number;
  /** Size of the `allUnderlyingIdByInstrumentKey` map built for evidence. */
  underlyingIdCount: number;
  /** Size of `masterContractIdentityKeys`. */
  masterContractIdentityKeyCount: number;
  /** Size of `masterRawContractIdentityKeys`. */
  masterRawContractIdentityKeyCount: number;
  /** Size of `pinnedMasterRowsByNativeIdentifier`. */
  pinnedMasterRowCount: number;
}

export interface ProviderImportResult {
  batch: CatalogSyncBatch;
  reconciliation: ProviderReconciliationDescriptor;
  report: ProviderImportReport;
  /** Stage 4 taxonomy counters (always present; ineligible=1 with no resolver). */
  taxonomyCounters?: TaxonomyEvidenceCounters;
  /**
   * Item #6 Option A instrumentation (Upstox only; absent for FYERS).
   * Counts/timing for the retirement-evidence build only; the evidence
   * structures themselves are unchanged.
   */
  retirementEvidenceBuild?: RetirementEvidenceBuildMetrics;
  /**
   * Deterministic expiry-retirement evidence retained from ALL raw rows
   * of the complete parsed master (plan §9 conditions 5–7). Populated by
   * the Upstox importer only; absent for FYERS (retirement is UPSTOX-only).
   */
  masterContractIdentityKeys?: ReadonlySet<string>;
  masterRawContractIdentityKeys?: ReadonlySet<string>;
  pinnedMasterRowsByNativeIdentifier?: ReadonlyMap<string, PinnedMasterRow>;
  verifiedCompleteMaster?: VerifiedCompleteMasterSnapshot;
}

type Row = Record<string, unknown>;

interface CashCandidate {
  row: Row;
  segment: string;
  exchange: Exchange;
  instrumentKey: string;
  /** May be absent: validated only after the referenced-underlying filter (pre-WP2 order). */
  canonicalSymbol: string | undefined;
}

interface OptionCandidate {
  row: Row;
  segment: string;
  exchange: Exchange;
  instrumentKey: string;
  optionType: "CE" | "PE";
  underlyingKey: string | undefined;
}

interface FutureCandidate {
  row: Row;
  segment: string;
  exchange: Exchange;
  instrumentKey: string;
  instrumentType: string;
  category: InstrumentCategory;
}

/**
 * Raw FO row retained for deterministic expiry retirement (plan §9):
 * captured for every FO option/future row with an exchange and instrument
 * key, BEFORE product-scope filtering, so absence can be evaluated
 * against the complete parsed master rather than the filtered batch.
 */
interface RawDerivativeCandidate {
  segment: string;
  exchange: Exchange;
  instrumentKey: string;
  exchangeToken: string | null;
  underlyingKey: string | undefined;
  expiryRaw: unknown;
  strikeRaw: unknown;
  optionType: "CE" | "PE" | null;
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t ? t : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Upstox BOD `tick_size` is reported in paise (e.g. `5` = Rs 0.05), unlike
 * FYERS which reports rupees. Convert paise to rupees for every tradeable
 * segment by shifting the decimal point two places on the decimal-string
 * form, so the resulting number stringifies exactly (5 -> 0.05, 1 -> 0.01,
 * 10 -> 0.1, 50 -> 0.5, 0.25 -> 0.0025) with no binary float artifacts.
 * Null/absent/non-numeric stays absent (`undefined`). The raw provider
 * value is preserved separately in `sourceMeta.tick_size_raw` by callers.
 * `strike_price` is already rupees and must never be converted here.
 */
export function upstoxTickSizeToRupees(value: unknown): number | undefined {
  const raw = num(value);
  if (raw === undefined) return undefined;
  const text = typeof value === "string" && value.trim() ? value.trim() : String(raw);
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match || (!match[2] && !match[3])) return raw / 100;
  const sign = match[1] === "-" ? "-" : "";
  const intPart = match[2] ?? "";
  const fracPart = match[3] ?? "";
  const exponent = match[4] ? Number(match[4]) : 0;
  const digits = (intPart + fracPart).replace(/^0+(?=\d)/, "");
  if (!digits || /^0+$/.test(digits)) return 0;
  const shift = exponent - fracPart.length - 2;
  let plain: string;
  if (shift >= 0) {
    plain = digits + "0".repeat(shift);
  } else {
    const point = digits.length + shift;
    plain = point > 0
      ? `${digits.slice(0, point)}.${digits.slice(point)}`
      : `0.${"0".repeat(-point)}${digits}`;
  }
  return Number(`${sign}${plain}`);
}

/**
 * Plausible normalized (rupee) tick sizes for NSE/BSE derivatives.
 * This is a sanity set, not a validation rule: values outside it warn
 * (bounded, non-failing) because they usually indicate a unit error
 * (e.g. paise stored as rupees, or a fractional-paise artifact), while
 * legitimate exchange tick sizes are drawn from this set. Null/absent
 * ticks are silent (absence is handled by existing validation).
 */
export const PLAUSIBLE_NORMALIZED_TICK_SIZES: ReadonlySet<string> = new Set([
  "0.01", "0.05", "0.1", "0.2", "0.25", "0.5", "1", "2", "5", "10", "20", "25", "50", "100"
]);

/** Maximum tick-size warnings retained/callback-invoked per import. */
export const UPSTOX_TICK_SIZE_WARNING_LIMIT = 20;

export function isPlausibleNormalizedTickSize(value: number | undefined | null): boolean {
  if (value === undefined || value === null) return true; // null/absent is silent
  if (!Number.isFinite(value)) return false;
  return PLAUSIBLE_NORMALIZED_TICK_SIZES.has(String(value));
}

function isoOrUndefined(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

function exchangeOf(row: Row): Exchange | undefined {
  const ex = str(row.exchange);
  return ex === "NSE" || ex === "BSE" ? ex : undefined;
}

/**
 * Bounded, incremental builder for one Upstox BOD snapshot.
 *
 * `addRow` accepts one parsed source row at a time (so a streaming fetch can
 * feed it without ever materialising the full decompressed text or the full
 * parsed array). Only the rows that can actually contribute to the supported
 * catalogue are retained: in-scope EQ/INDEX candidates, in-scope FO CE/PE
 * candidates and (WP5I) in-scope FO futures candidates (`FUT`, legacy
 * `FUTIDX`/`FUTSTK`). Row-local
 * validation counters are accumulated immediately; the cross-row decisions
 * (referenced-underlying filter and underlying resolution) are finalised in
 * `finish`, which replays the passes over the retained candidates in encounter
 * order. This preserves the exact
 * first-write-wins / duplicate / report semantics of the array-based importer
 * while keeping the working set bounded by the in-scope population rather than
 * by the full source size.
 */
export class UpstoxImportAccumulator {
  /** Injected in-memory resolver (Stage 3 plumbing only; unused until Stage 4). */
  private readonly taxonomyResolver: TaxonomyResolver | undefined;
  private readonly report = emptyImportReport("UPSTOX");
  private readonly referencedUnderlyingKeys = new Set<string>();
  private readonly cashCandidates: CashCandidate[] = [];
  private readonly optionCandidates: OptionCandidate[] = [];
  private readonly futureCandidates: FutureCandidate[] = [];
  private readonly rawDerivativeCandidates: RawDerivativeCandidate[] = [];
  /** Honest, bounded coverage diagnostics for the futures slice (WP5I §7.9). */
  private readonly futuresSkippedByReason: Record<string, number> = {};
  /** Honest, bounded coverage diagnostics for the options slice (product-scope gate). */
  private readonly optionsSkippedByReason: Record<string, number> = {};

  private onImplausibleTickSize: ((warning: TickSizeWarning) => void) | undefined;
  private tickSizeWarningCount = 0;

  constructor(options: UpstoxAccumulatorOptions = {}) {
    this.taxonomyResolver = options.taxonomyResolver;
    this.onImplausibleTickSize = options.onImplausibleTickSize;
  }

  /**
   * Bounded, non-failing sanity warning after tick normalization.
   * Null/absent and plausible ticks are silent; implausible ticks are
   * counted always, retained/callback-invoked only up to the limit.
   */
  private noteTickSizeWarning(canonicalId: string, nativeIdentifier: string, tickSize: number | undefined, rawTickSize: unknown): void {
    if (tickSize === undefined || tickSize === null) return;
    if (isPlausibleNormalizedTickSize(tickSize)) return;
    this.tickSizeWarningCount += 1;
    this.report.tickSizeWarningCount = this.tickSizeWarningCount;
    if (this.tickSizeWarningCount > UPSTOX_TICK_SIZE_WARNING_LIMIT) return;
    const warning: TickSizeWarning = { canonicalId, nativeIdentifier, tickSize, rawTickSize };
    this.report.tickSizeWarnings = [...(this.report.tickSizeWarnings ?? []), warning];
    try { this.onImplausibleTickSize?.(warning); } catch { /* warnings never fail the import */ }
  }

  private noteFutureSkip(reason: string): void {
    this.futuresSkippedByReason[reason] = (this.futuresSkippedByReason[reason] ?? 0) + 1;
  }

  private noteOptionSkip(reason: string): void {
    this.optionsSkippedByReason[reason] = (this.optionsSkippedByReason[reason] ?? 0) + 1;
  }

  addRow(raw: unknown): void {
    this.report.rowsSeen++;

    if (!raw || typeof raw !== "object") {
      // The original importer visits non-object rows in both pass 1 and pass 2.
      this.report.invalidRows += 2;
      return;
    }
    const row = raw as Row;
    const segment = str(row.segment);
    const category = segment ? CASH_SEGMENTS[segment] : undefined;
    const isFo = !!segment && FO_SEGMENTS.has(segment);
    const rawOptionType = isFo ? str(row.option_type) : undefined;
    const instrumentType = isFo ? str(row.instrument_type) : undefined;
    const underlyingType = isFo ? str(row.underlying_type) : undefined;
    const futureIntent = isFo && (instrumentType === "FUT" || instrumentType === "FUTIDX" || instrumentType === "FUTSTK");
    const futureCategory = futureIntent ? upstoxFutureCategory(instrumentType, underlyingType) : undefined;
    // A futures row must not also declare an option type: that is an ambiguous
    // product classification and must fail closed rather than be guessed.
    if (futureIntent && rawOptionType) {
      this.report.invalidRows++;
      this.noteFutureSkip("AMBIGUOUS_OPTION_TYPE");
      return;
    }
    if (futureIntent && !futureCategory) {
      this.report.invalidRows++;
      this.noteFutureSkip("UNKNOWN_FUTURE_CATEGORY");
      return;
    }
    const optionType = rawOptionType ?? instrumentType;
    const isFoOption = optionType === "CE" || optionType === "PE";

    // Pass 0 of the original importer: every supported FO option contributes
    // its underlying key to the referenced set, even if the row later fails
    // exchange/key validation. WP5I extends this to accepted futures rows so a
    // futures-only underlying is imported even when no option references it.
    // Product-scope gate: do not add an underlying for a derivative row that
    // can be proven out of scope (BSE stock derivatives, unapproved indices,
    // wrong exchange for an approved index name), so excluded derivatives cannot
    // force-import underlyings. Final scope decision is made after resolution.
    if (isFoOption || futureCategory) {
      const exchange = exchangeOf(row);
      const underlyingKey = str(row.underlying_key);
      if (underlyingKey) {
        let inScope = true;
        if (exchange) {
          const underlyingType = str(row.underlying_type);
          const underlyingSymbolHint = str(row.underlying_symbol) ?? str(row.name);
          if (futureCategory) {
            inScope = canDerivativeRowBeInProductScope({
              exchange,
              category: futureCategory as "INDEX_FUTURE" | "STOCK_FUTURE",
              underlyingSymbolHint
            });
          } else {
            const isIndex = underlyingType === "INDEX" || underlyingKey.includes("_INDEX|");
            inScope = canDerivativeRowBeInProductScope({
              exchange,
              category: isIndex ? "INDEX_OPTION" : "STOCK_OPTION",
              underlyingTypeHint: isIndex ? "INDEX" : "EQUITY",
              underlyingSymbolHint
            });
          }
        }
        if (inScope) this.referencedUnderlyingKeys.add(underlyingKey);
      }
    }

    if (category) {
      const exchange = exchangeOf(row);
      const instrumentKey = str(row.instrument_key);
      if (!exchange || !instrumentKey) { this.report.invalidRows++; return; }
      // Pre-WP2 order: `canonicalSymbol` is validated only AFTER the
      // referenced-underlying filter in `finish()`. An unrelated EQ/INDEX row
      // missing every symbol field is out of scope, not an invalid row, and
      // must not fail the whole refresh. Defer the check to preserve that.
      const canonicalSymbol = str(row.trading_symbol) ?? str(row.short_name) ?? str(row.name);
      this.cashCandidates.push({ row, segment: segment!, exchange, instrumentKey, canonicalSymbol });
      return;
    }

    if (isFo) {
      const exchange = exchangeOf(row);
      const instrumentKey = str(row.instrument_key);
      if (!exchange || !instrumentKey) {
        this.report.invalidRows++;
        if (futureCategory) this.noteFutureSkip("MISSING_EXCHANGE_OR_KEY");
        return;
      }
      // Retain the raw row for deterministic expiry retirement before any
      // scope/underlying filtering (plan §9 conditions 5–7).
      if (isFoOption || futureCategory) {
        this.rawDerivativeCandidates.push({
          segment: segment!,
          exchange,
          instrumentKey,
          exchangeToken: str(row.exchange_token) ?? null,
          underlyingKey: str(row.underlying_key),
          expiryRaw: row.expiry,
          strikeRaw: row.strike_price,
          optionType: isFoOption ? (optionType as "CE" | "PE") : null
        });
      }
      if (futureCategory) {
        this.futureCandidates.push({
          row, segment: segment!, exchange, instrumentKey,
          instrumentType: instrumentType!, category: futureCategory
        });
        return;
      }
      if (!isFoOption) { this.report.skippedOutOfScope++; return; }
      this.optionCandidates.push({
        row, segment: segment!, exchange, instrumentKey,
        optionType: optionType as "CE" | "PE", underlyingKey: str(row.underlying_key)
      });
      return;
    }

    // No segment, or an out-of-scope segment (NSE_CD, MCX_FO, NCD_FO, ...).
    this.report.skippedOutOfScope++;
  }

  finish(options: UpstoxImportOptions): ProviderImportResult {
    if (!this.onImplausibleTickSize && options.onImplausibleTickSize) {
      this.onImplausibleTickSize = options.onImplausibleTickSize;
    }
    const report = this.report;
    const instruments: CanonicalInstrument[] = [];
    const mappings: ProviderInstrumentMapping[] = [];
    const activeNativeIdentifiers = new Set<string>();
    const underlyingIdByInstrumentKey = new Map<string, string>();
    // Canonical-ID-keyed view of the in-scope underlyings, built once in pass 1.
    // First-write-wins deliberately mirrors the previous `instruments.find(...)`
    // scan, which returned the first instrument with a given canonical ID; duplicate
    // underlying rows resolving to the same canonical keep the first row's symbol
    // deterministically (WP1-B).
    const underlyingByCanonicalId = new Map<string, CanonicalInstrument>();
    const identityOwners = new Map<string, string>();
    const nativeOwners = new Map<string, string>();
    const observedAt = isoOrUndefined(options.sourceObservedAt);
    const futuresBySegment: Record<string, number> = {};
    const futuresByCategory: Record<string, number> = {};
    const futuresBySegmentCategory: Record<string, number> = {};
    let futuresImported = 0;

    const addInstrument = (inst: CanonicalInstrument, nativeIdentifier: string): void => {
      const priorIdentity = identityOwners.get(inst.identityKey);
      if (priorIdentity && priorIdentity !== nativeIdentifier) {
        report.duplicateIdentities.push(inst.identityKey);
      } else {
        identityOwners.set(inst.identityKey, nativeIdentifier);
      }
      const priorNative = nativeOwners.get(nativeIdentifier);
      if (priorNative && priorNative !== inst.canonicalId) {
        report.mappingConflicts.push(nativeIdentifier);
      } else {
        nativeOwners.set(nativeIdentifier, inst.canonicalId);
      }
      instruments.push(inst);
    };

    // Stage 4 taxonomy observations (WP4): collected only for imported
    // NSE INDEX rows in pass 1 and resolved once at the end of finish()
    // through the Stage 3 counting/grouping pass. The
    // `instrument_type = INDEX` check gates evidence only, never import:
    // a non-INDEX type on an NSE_INDEX row is evidence-only UNMATCHED.
    const taxonomyObservations: TaxonomyObservationWithCanonical[] = [];
    const taxonomyForced: TaxonomyForcedUnmatched[] = [];

    // Pass 1: cash/index underlyings. EQUITY rows are imported only when
    // referenced by a supported option OR futures row (WP5I: a futures-only
    // underlying is still imported). INDEX rows form the full NSE cash-index
    // catalogue (WP2): every valid NSE_INDEX row is imported; BSE_INDEX stays
    // bounded to SENSEX (product scope).
    for (const c of this.cashCandidates) {
      const { row, segment, exchange, instrumentKey } = c;
      const canonicalSymbol = c.canonicalSymbol;
      const category = CASH_SEGMENTS[segment]!;
      const isCatalogIndex = category === "INDEX" &&
        (exchange === "NSE" || normIndexCode(canonicalSymbol ?? "") === "SENSEX");
      if (!this.referencedUnderlyingKeys.has(c.instrumentKey) && !isCatalogIndex) {
        report.skippedOutOfScope++; // unrelated EQ universe is read but not imported
        continue;
      }
      if (!canonicalSymbol) { report.invalidRows++; continue; }
      // BSE index catalogue stays bounded to SENSEX (product scope).
      if (category === "INDEX" && exchange === "BSE" && normIndexCode(canonicalSymbol) !== "SENSEX") {
        report.skippedOutOfScope++;
        continue;
      }
      if (category === "EQUITY" && exchange === "BSE") {
        report.skippedOutOfScope++;
        continue;
      }
      const isin = str(row.isin);
      const exchangeSecurityId = str(row.exchange_token);
      const identityKey = computeIdentityKey({
        exchange,
        segment: category === "EQUITY" ? "CASH" : "INDEX",
        instrumentCategory: category,
        canonicalSymbol,
        isin,
        exchangeSecurityId,
        // INDEX identity is symbol-based (WP2); tokens are mappings only.
        stableIdentifier: category === "INDEX" ? canonicalSymbol : instrumentKey
      });
      const inst: CanonicalInstrument = {
        canonicalId: canonicalIdFromIdentity(identityKey),
        identityKey,
        identityVersion: 1,
        exchange,
        segment: category === "EQUITY" ? "CASH" : "INDEX",
        marketType: category === "EQUITY" ? "CASH" : "INDEX",
        instrumentCategory: category,
        canonicalSymbol,
        displayName: str(row.name) ?? canonicalSymbol,
        ...(isin ? { isin } : {}),
        ...(exchangeSecurityId ? { exchangeSecurityId } : {}),
        stableIdentifier: instrumentKey,
        tradingStatus: "ACTIVE",
        lifecycleStatus: "ACTIVE",
        sourceMeta: { instrument_key: instrumentKey, provider_segment: segment },
        provenance: { source: UPSTOX_SOURCE, provider: "UPSTOX", ...(observedAt ? { sourceObservedAt: observedAt } : {}) }
      };
      addInstrument(inst, instrumentKey);
      underlyingIdByInstrumentKey.set(instrumentKey, inst.canonicalId);
      if (!underlyingByCanonicalId.has(inst.canonicalId)) underlyingByCanonicalId.set(inst.canonicalId, inst);
      mappings.push({
        provider: "UPSTOX",
        nativeIdentifier: instrumentKey,
        canonicalId: inst.canonicalId,
        exchange,
        segment,
        nativeSymbol: canonicalSymbol,
        ...(exchangeSecurityId ? { nativeExchangeToken: exchangeSecurityId } : {}),
        status: "ACTIVE",
        validFrom: observedAt ?? options.now,
        sourceMeta: { instrument_key: instrumentKey, exchange_token: exchangeSecurityId ?? null, provider_segment: segment }
      });
      activeNativeIdentifiers.add(instrumentKey);
      report.inScopeUnderlyings++;
      report.inScopeBySegment[segment] = (report.inScopeBySegment[segment] ?? 0) + 1;
      // Taxonomy evidence (Stage 4): only imported NSE INDEX rows emit.
      if (segment === "NSE_INDEX" && exchange === "NSE" && category === "INDEX") {
        const instrumentType = str(row.instrument_type);
        const approvedFields = [
          { sourceField: "trading_symbol" as const, raw: str(row.trading_symbol) },
          { sourceField: "name" as const, raw: str(row.name) }
        ];
        if (instrumentType !== "INDEX") {
          for (const f of approvedFields) {
            if (!f.raw) continue;
            taxonomyForced.push({
              provider: "UPSTOX",
              nativeId: instrumentKey,
              canonicalId: inst.canonicalId,
              providerInstrumentId: instrumentKey,
              sourceField: f.sourceField,
              exchange: "NSE",
              segment: "NSE_INDEX",
              rawValue: f.raw,
              normalizedValue: normIndexCode(f.raw) || null,
              reason: "INSTRUMENT_TYPE_NOT_INDEX"
            });
          }
        } else {
          for (const f of approvedFields) {
            if (!f.raw) continue;
            taxonomyObservations.push({
              provider: "UPSTOX",
              nativeId: instrumentKey,
              canonicalId: inst.canonicalId,
              providerInstrumentId: instrumentKey,
              sourceField: f.sourceField,
              exchange: "NSE",
              segment: "NSE_INDEX",
              normalizedValue: normIndexCode(f.raw),
              rawValue: f.raw
            });
          }
        }
      }
    }

    // Pass 2: option contracts, resolved strictly through underlying_key.
    for (const o of this.optionCandidates) {
      const { row, segment, exchange, instrumentKey, optionType, underlyingKey } = o;
      const underlyingType = str(row.underlying_type);
      const isIndex = underlyingType === "INDEX" || (underlyingKey?.includes("_INDEX|") ?? false);
      const category: InstrumentCategory = isIndex ? "INDEX_OPTION" : "STOCK_OPTION";
      const underlyingCanonicalId = underlyingKey ? underlyingIdByInstrumentKey.get(underlyingKey) : undefined;
      const underlying = underlyingCanonicalId ? underlyingByCanonicalId.get(underlyingCanonicalId) : undefined;
      if (!underlyingCanonicalId || !underlying) {
        // If the row is provably out of product scope, report scope skip rather
        // than unresolved-underlying (the underlying may have been intentionally
        // excluded from import by the pass-0 scope gate).
        const symbolHint = str(row.underlying_symbol) ?? str(row.name);
        const scopeOk = canDerivativeRowBeInProductScope({
          exchange,
          category,
          underlyingTypeHint: isIndex ? "INDEX" : "EQUITY",
          underlyingSymbolHint: symbolHint
        });
        if (!scopeOk) {
          report.skippedOutOfScope++;
          this.noteOptionSkip("OPTION_UNDERLYING_OUT_OF_SCOPE");
        } else {
          report.unresolvedUnderlyings.push(underlyingKey ?? instrumentKey);
        }
        continue; // never guess an underlying from a display name
      }
      const canonicalSymbol = underlying.canonicalSymbol;
      if (!isDerivativeUnderlyingInProductScope(category, exchange, canonicalSymbol)) {
        report.skippedOutOfScope++;
        this.noteOptionSkip("OPTION_UNDERLYING_OUT_OF_SCOPE");
        continue;
      }
      const expiry = parseIndiaExpiry(row.expiry);
      if (!expiry.ok) { report.invalidRows++; continue; }
      const strike = num(row.strike_price);
      if (strike === undefined || strike <= 0) { report.invalidRows++; continue; }
      // Upstox tick_size is paise; canonical tickSize is rupees (see helper).
      const tickSize = upstoxTickSizeToRupees(row.tick_size);

      const identityKey = computeIdentityKey({
        exchange,
        segment: "FO",
        instrumentCategory: category,
        canonicalSymbol,
        derivative: { underlyingCanonicalId, expiryDate: expiry.date, strike, optionType }
      });
      const inst: CanonicalInstrument = {
        canonicalId: canonicalIdFromIdentity(identityKey),
        identityKey,
        identityVersion: 1,
        exchange,
        segment: "FO",
        marketType: "DERIVATIVE",
        instrumentCategory: category,
        canonicalSymbol,
        displayName: `${canonicalSymbol} ${strike} ${optionType}`,
        underlyingCanonicalId,
        tradingStatus: "ACTIVE",
        lifecycleStatus: "ACTIVE",
        derivative: {
          underlyingCanonicalId,
          expiryDate: expiry.date,
          strike,
          optionType,
          ...(num(row.lot_size) !== undefined ? { lotSize: num(row.lot_size)! } : {}),
          ...(tickSize !== undefined ? { tickSize } : {}),
          ...(num(row.freeze_quantity) !== undefined ? { quantityFreeze: num(row.freeze_quantity)! } : {}),
          contractSource: UPSTOX_SOURCE,
          ...(observedAt ? { contractObservedAt: observedAt } : {})
        },
        sourceMeta: { instrument_key: instrumentKey, provider_segment: segment, tick_size_raw: row.tick_size ?? null },
        provenance: { source: UPSTOX_SOURCE, provider: "UPSTOX", ...(observedAt ? { sourceObservedAt: observedAt } : {}) }
      };
      this.noteTickSizeWarning(inst.canonicalId, instrumentKey, tickSize, row.tick_size ?? null);
      addInstrument(inst, instrumentKey);
      mappings.push({
        provider: "UPSTOX",
        nativeIdentifier: instrumentKey,
        canonicalId: inst.canonicalId,
        exchange,
        segment,
        nativeSymbol: str(row.trading_symbol) ?? canonicalSymbol,
        ...(str(row.exchange_token) ? { nativeExchangeToken: str(row.exchange_token)! } : {}),
        status: "ACTIVE",
        validFrom: observedAt ?? options.now,
        sourceMeta: {
          instrument_key: instrumentKey,
          underlying_key: underlyingKey ?? null,
          underlying_type: underlyingType ?? null,
          instrument_type: str(row.instrument_type) ?? null,
          option_type: optionType,
          expiry_raw: row.expiry ?? null
        }
      });
      activeNativeIdentifiers.add(instrumentKey);
      report.inScopeOptions++;
      report.inScopeBySegment[segment] = (report.inScopeBySegment[segment] ?? 0) + 1;
    }

    // Pass 3 (WP5I): futures contracts, resolved strictly through underlying_key.
    // Every contract field is taken from the source row; no expiry, strike, lot
    // or tick is computed or defaulted. Fail-closed issues are recorded in the
    // shared report so `validateCompleteImportReport` blocks reconciliation.
    for (const f of this.futureCandidates) {
      const { row, segment, exchange, instrumentKey, instrumentType, category } = f;
      // BSE stock futures are out of product scope regardless of underlying
      // symbol (PRODUCT_REQUIREMENTS.md §4.2). Gate before underlying
      // resolution so an excluded row cannot force-import its underlying or be
      // misreported as unresolved when the underlying was correctly not imported.
      if (category === "STOCK_FUTURE" && !isFutureUnderlyingInProductUniverse(category, exchange, "")) {
        report.skippedOutOfScope++;
        this.noteFutureSkip("FUTURE_UNDERLYING_OUT_OF_UNIVERSE");
        continue;
      }
      const underlyingKey = str(row.underlying_key);
      const underlyingCanonicalId = underlyingKey ? underlyingIdByInstrumentKey.get(underlyingKey) : undefined;
      if (!underlyingCanonicalId) {
        const symbolHint = str(row.underlying_symbol) ?? str(row.name);
        const scopeOk = canDerivativeRowBeInProductScope({
          exchange,
          category: category as "INDEX_FUTURE" | "STOCK_FUTURE",
          underlyingSymbolHint: symbolHint
        });
        if (!scopeOk) {
          report.skippedOutOfScope++;
          this.noteFutureSkip("FUTURE_UNDERLYING_OUT_OF_UNIVERSE");
        } else {
          report.unresolvedUnderlyings.push(underlyingKey ?? instrumentKey);
          this.noteFutureSkip("UNRESOLVED_UNDERLYING");
        }
        continue; // never guess an underlying from a display name
      }
      const underlying = underlyingByCanonicalId.get(underlyingCanonicalId);
      const expectedUnderlyingCategory = category === "INDEX_FUTURE" ? "INDEX" : "EQUITY";
      if (!underlying || underlying.instrumentCategory !== expectedUnderlyingCategory) {
        report.invalidRows++;
        this.noteFutureSkip("UNDERLYING_CATEGORY_MISMATCH");
        continue;
      }
      if (!isFutureUnderlyingInProductUniverse(category, exchange, underlying.canonicalSymbol)) {
        report.skippedOutOfScope++;
        this.noteFutureSkip("FUTURE_UNDERLYING_OUT_OF_UNIVERSE");
        continue;
      }
      const expiry = parseIndiaExpiry(row.expiry);
      if (!expiry.ok) { report.invalidRows++; this.noteFutureSkip("INVALID_EXPIRY"); continue; }
      if (underlying.canonicalSymbol === "SENSEX" && isWeeklyIndexFutureExpiry(expiry.date)) {
        this.noteFutureSkip("SENSEX_WEEKLY_OUT_OF_SCOPE");
        continue; // monthly-only SENSEX futures; no weekly contract is synthesised
      }
      const lotSize = num(row.lot_size);
      // Upstox tick_size is paise; canonical tickSize is rupees (see helper).
      // Raw value remains in sourceMeta.tick_size_raw below.
      const tickSize = upstoxTickSizeToRupees(row.tick_size);
      if (lotSize === undefined || lotSize <= 0 || tickSize === undefined || tickSize <= 0) {
        report.invalidRows++;
        this.noteFutureSkip("INVALID_LOT_OR_TICK");
        continue;
      }
      const strike = num(row.strike_price);
      const canonicalSymbol = underlying.canonicalSymbol;
      const identityKey = computeIdentityKey({
        exchange,
        segment: "FO",
        instrumentCategory: category,
        canonicalSymbol,
        derivative: { underlyingCanonicalId, expiryDate: expiry.date }
      });
      const inst: CanonicalInstrument = {
        canonicalId: canonicalIdFromIdentity(identityKey),
        identityKey,
        identityVersion: 1,
        exchange,
        segment: "FO",
        marketType: "DERIVATIVE",
        instrumentCategory: category,
        canonicalSymbol,
        displayName: `${canonicalSymbol} ${expiry.date} FUT`,
        underlyingCanonicalId,
        tradingStatus: "ACTIVE",
        lifecycleStatus: "ACTIVE",
        derivative: {
          underlyingCanonicalId,
          expiryDate: expiry.date,
          ...(strike !== undefined && strike > 0 ? { strike } : {}),
          lotSize,
          tickSize,
          ...(num(row.freeze_quantity) !== undefined ? { quantityFreeze: num(row.freeze_quantity)! } : {}),
          contractSource: UPSTOX_SOURCE,
          ...(observedAt ? { contractObservedAt: observedAt } : {})
        },
        sourceMeta: {
          instrument_key: instrumentKey,
          provider_segment: segment,
          instrument_type: instrumentType,
          underlying_key: underlyingKey ?? null,
          expiry_raw: row.expiry ?? null,
          lot_size_raw: row.lot_size ?? null,
          tick_size_raw: row.tick_size ?? null
        },
        provenance: { source: UPSTOX_SOURCE, provider: "UPSTOX", ...(observedAt ? { sourceObservedAt: observedAt } : {}) }
      };
      this.noteTickSizeWarning(inst.canonicalId, instrumentKey, tickSize, row.tick_size ?? null);
      addInstrument(inst, instrumentKey);
      mappings.push({
        provider: "UPSTOX",
        nativeIdentifier: instrumentKey,
        canonicalId: inst.canonicalId,
        exchange,
        segment,
        nativeSymbol: str(row.trading_symbol) ?? canonicalSymbol,
        ...(str(row.exchange_token) ? { nativeExchangeToken: str(row.exchange_token)! } : {}),
        status: "ACTIVE",
        validFrom: observedAt ?? options.now,
        sourceMeta: {
          instrument_key: instrumentKey,
          underlying_key: underlyingKey ?? null,
          underlying_type: str(row.underlying_type) ?? null,
          instrument_type: instrumentType,
          expiry_raw: row.expiry ?? null,
          exchange_token: str(row.exchange_token) ?? null
        }
      });
      activeNativeIdentifiers.add(instrumentKey);
      futuresImported++;
      futuresBySegment[segment] = (futuresBySegment[segment] ?? 0) + 1;
      futuresByCategory[category] = (futuresByCategory[category] ?? 0) + 1;
      const pair = `${segment}/${category}`;
      futuresBySegmentCategory[pair] = (futuresBySegmentCategory[pair] ?? 0) + 1;
      report.inScopeBySegment[segment] = (report.inScopeBySegment[segment] ?? 0) + 1;
    }

    // Deterministic expiry-retirement evidence (plan §9 conditions 5–7):
    // exact contract identities and pinned raw rows for ALL raw FO rows,
    // resolved through every cash row in the complete parsed master —
    // including rows the product-scope filter excluded from the batch.
    // Absence is therefore decided on the complete master, never on the
    // filtered in-scope batch and never on canonical ID strings.
    // Item #6 Option A: time ONLY this evidence section (measure-first,
    // log-only; the build and its outputs are unchanged).
    const retirementEvidenceBuildStartedAt = performance.now();
    const allUnderlyingIdByInstrumentKey = new Map<string, string>();
    for (const c of this.cashCandidates) {
      if (allUnderlyingIdByInstrumentKey.has(c.instrumentKey) || !c.canonicalSymbol) continue;
      const category = CASH_SEGMENTS[c.segment]!;
      try {
        const identityKey = computeIdentityKey({
          exchange: c.exchange,
          segment: category === "EQUITY" ? "CASH" : "INDEX",
          instrumentCategory: category,
          canonicalSymbol: c.canonicalSymbol,
          isin: str(c.row.isin),
          exchangeSecurityId: str(c.row.exchange_token),
          stableIdentifier: category === "INDEX" ? c.canonicalSymbol : c.instrumentKey
        });
        allUnderlyingIdByInstrumentKey.set(c.instrumentKey, canonicalIdFromIdentity(identityKey));
      } catch {
        continue;
      }
    }
    const masterContractIdentityKeys = new Set<string>();
    const masterRawContractIdentityKeys = new Set<string>();
    const pinnedMasterRowsByNativeIdentifier = new Map<string, PinnedMasterRow>();
    for (const rc of this.rawDerivativeCandidates) {
      const expiry = parseIndiaExpiry(rc.expiryRaw);
      let strikeNormalized: string | null = null;
      let strikeOk = true;
      if (rc.optionType) {
        const s = num(rc.strikeRaw);
        if (s === undefined || s <= 0) strikeOk = false;
        else {
          try { strikeNormalized = normalizeStrike(s); } catch { strikeOk = false; }
        }
      }
      const underlyingCanonicalId = rc.underlyingKey
        ? allUnderlyingIdByInstrumentKey.get(rc.underlyingKey)
        : undefined;
      const contractIdentity = expiry.ok && strikeOk && underlyingCanonicalId
        ? { underlyingCanonicalId, expiryDate: expiry.date, strikeNormalized, optionType: rc.optionType }
        : null;
      const contractIdentityKey = contractIdentity ? masterContractIdentityKey(contractIdentity) : null;
      if (contractIdentityKey) masterContractIdentityKeys.add(contractIdentityKey);
      const rawContractIdentityKey = expiry.ok && strikeOk && rc.underlyingKey
        ? rawMasterContractIdentityKey(rc.underlyingKey, expiry.date, strikeNormalized, rc.optionType)
        : null;
      if (rawContractIdentityKey) masterRawContractIdentityKeys.add(rawContractIdentityKey);
      if (!pinnedMasterRowsByNativeIdentifier.has(rc.instrumentKey)) {
        pinnedMasterRowsByNativeIdentifier.set(rc.instrumentKey, {
          nativeIdentifier: rc.instrumentKey,
          instrumentKey: rc.instrumentKey,
          exchangeToken: rc.exchangeToken,
          exchange: rc.exchange,
          segment: rc.segment,
          underlyingKey: rc.underlyingKey ?? null,
          contractIdentity,
          contractIdentityKey,
          rawContractIdentityKey
        });
      }
    }
    const retirementEvidenceBuild: RetirementEvidenceBuildMetrics = {
      buildMs: Math.round(performance.now() - retirementEvidenceBuildStartedAt),
      cashCandidateCount: this.cashCandidates.length,
      rawDerivativeCandidateCount: this.rawDerivativeCandidates.length,
      underlyingIdCount: allUnderlyingIdByInstrumentKey.size,
      masterContractIdentityKeyCount: masterContractIdentityKeys.size,
      masterRawContractIdentityKeyCount: masterRawContractIdentityKeys.size,
      pinnedMasterRowCount: pinnedMasterRowsByNativeIdentifier.size
    };

    // Honest gaps: declared FO futures segment/category pairs with no imported
    // future. Driven by declared coverage so out-of-scope pairs (e.g. BSE
    // STOCK_FUTURE, excluded by PRODUCT_REQUIREMENTS.md §4.2) are not reported
    // as gaps. This is a bounded scope report, never a full-exchange claim.
    const futuresGaps: string[] = [];
    for (const tuple of UPSTOX_COVERAGE) {
      if (tuple.segment !== "NSE_FO" && tuple.segment !== "BSE_FO") continue;
      for (const category of tuple.instrumentCategories) {
        if (category !== "INDEX_FUTURE" && category !== "STOCK_FUTURE") continue;
        if ((futuresBySegmentCategory[`${tuple.segment}/${category}`] ?? 0) === 0) {
          futuresGaps.push(`${tuple.segment}/${category}`);
        }
      }
    }

    // Stage 4 taxonomy evidence envelope + counters. Resolver comes from
    // finish() options when supplied directly, else the accumulator
    // constructor (the pipeline/child path). No resolver => ineligible
    // envelope, no rows, ineligible counter — never a refresh failure.
    const taxonomyResolver = options.taxonomyResolver ?? this.taxonomyResolver;
    const taxonomyBuilt = buildTaxonomyEvidence({
      provider: "UPSTOX",
      resolver: taxonomyResolver,
      observations: taxonomyObservations,
      forced: taxonomyForced,
      observedAt: options.now,
      ...(options.sourceVersion ? { providerSourceVersion: options.sourceVersion } : {})
    });
    const taxonomyCounters = taxonomyBuilt.counters;
    if (taxonomyResolver) {
      report.taxonomyMatched = taxonomyCounters.matched;
      report.taxonomyUnmatched = taxonomyCounters.unmatched;
      report.taxonomyAmbiguous = taxonomyCounters.ambiguous;
      report.taxonomyFieldConflict = taxonomyCounters.fieldConflict;
      report.taxonomyIneligible = taxonomyCounters.ineligible;
      report.taxonomyResolverErrors = taxonomyCounters.resolverErrors;
    }

    const batch: CatalogSyncBatch = {
      source: UPSTOX_SOURCE,
      provider: "UPSTOX",
      scope: { source: UPSTOX_SOURCE, provider: "UPSTOX", universe: "NSE_BSE_STOCK_INDEX_FUTURES_AND_OPTIONS" },
      completeness: "COMPLETE",
      ...(options.sourceVersion ? { sourceVersion: options.sourceVersion } : {}),
      ...(observedAt ? { sourceObservedAt: observedAt } : {}),
      instruments,
      mappings,
      aliases: [],
      identifiers: [],
      taxonomyEvidence: taxonomyBuilt.batchField,
      metadata: {
        coverage: UPSTOX_COVERAGE,
        counts: {
          options: report.inScopeOptions,
          futures: futuresImported,
          underlyings: report.inScopeUnderlyings
        },
        optionsCoverage: {
          provider: "UPSTOX",
          imported: report.inScopeOptions,
          skippedByReason: { ...this.optionsSkippedByReason }
        },
        futuresCoverage: {
          provider: "UPSTOX",
          imported: futuresImported,
          bySegment: futuresBySegment,
          byCategory: futuresByCategory,
          bySegmentCategory: futuresBySegmentCategory,
          gaps: futuresGaps,
          skippedByReason: { ...this.futuresSkippedByReason }
        },
        taxonomyEvidenceCounters: { ...taxonomyCounters }
      }
    };
    // Verified-complete attestation (plan §9 condition 3): only when the
    // raw master digest and snapshot date are known AND the importer
    // validation passes. The streaming pipeline additionally asserts the
    // same validation before apply; a downloaded file alone never attests.
    const snapshotDate = observedAt ? istDateString(Date.parse(observedAt)) : undefined;
    const masterSha256 = options.masterSha256
      ? normalizeMasterSha256(options.masterSha256) ?? undefined
      : undefined;
    const verifiedCompleteMaster: VerifiedCompleteMasterSnapshot | undefined =
      masterSha256 && snapshotDate && validateCompleteImportReport(report, "UPSTOX").ok
        ? { masterSha256, snapshotDate, complete: true, rowsSeen: report.rowsSeen }
        : undefined;
    const reconciliation: ProviderReconciliationDescriptor = {
      provider: "UPSTOX",
      coverage: UPSTOX_COVERAGE,
      activeNativeIdentifiers,
      ...(options.sourceVersion ? { sourceVersion: options.sourceVersion } : {}),
      ...(observedAt ? { sourceObservedAt: observedAt } : {}),
      now: options.now,
      masterContractIdentityKeys,
      masterRawContractIdentityKeys,
      pinnedMasterRowsByNativeIdentifier,
      ...(masterSha256 ? { masterSha256 } : {}),
      ...(snapshotDate ? { snapshotDate } : {}),
      ...(verifiedCompleteMaster ? { verifiedCompleteMaster } : {})
    };
    return {
      batch, reconciliation, report, taxonomyCounters, retirementEvidenceBuild,
      masterContractIdentityKeys,
      masterRawContractIdentityKeys,
      pinnedMasterRowsByNativeIdentifier,
      ...(verifiedCompleteMaster ? { verifiedCompleteMaster } : {})
    };
  }
}

/**
 * Convert official Upstox BOD JSON rows into one validated complete provider
 * snapshot. Pure: no DB writes. The returned report is the dry-run/validation
 * output (row counts, skipped rows, unresolved underlyings, duplicates).
 *
 * Retained for array-based callers (tests, dry-run, benchmarks). The streaming
 * refresh path feeds the same `UpstoxImportAccumulator` one row at a time, so
 * both paths share one importer implementation and cannot drift.
 */
export function buildUpstoxImport(rows: unknown, options: UpstoxImportOptions): ProviderImportResult {
  if (!Array.isArray(rows)) throw new Error("Upstox BOD master must be a JSON array");
  const accumulator = new UpstoxImportAccumulator({
    ...(options.taxonomyResolver ? { taxonomyResolver: options.taxonomyResolver } : {}),
    ...(options.onImplausibleTickSize ? { onImplausibleTickSize: options.onImplausibleTickSize } : {})
  });
  for (const row of rows) accumulator.addRow(row);
  return accumulator.finish(options);
}

/** Dry-run/validation only: returns counts and issues without producing a batch or writing anything. */
export function dryRunUpstoxMaster(rows: unknown, options: UpstoxImportOptions): ProviderImportReport {
  return buildUpstoxImport(rows, options).report;
}

import type {
  CanonicalInstrument,
  CatalogSyncBatch,
  Exchange,
  InstrumentCategory,
  ProviderInstrumentMapping
} from "@markethub/contracts";
import { computeIdentityKey, normIndexCode } from "../identity";
import { FYERS_EXSYMNAME_APPROVED_NORMALIZED, type TaxonomyResolver } from "../taxonomy";
import type { ProviderCoverageTuple, ProviderReconciliationDescriptor } from "../types";
import { canonicalIdFromIdentity, emptyImportReport, type ProviderImportReport } from "./import-report";
import {
  buildTaxonomyEvidence,
  parseFyersIndexSymTicker,
  type TaxonomyForcedUnmatched,
  type TaxonomyObservationWithCanonical
} from "./taxonomy-evidence";
import { parseIndiaExpiry } from "./timestamps";
import { canDerivativeRowBeInProductScope, isDerivativeUnderlyingInProductScope } from "./product-scope";
import type { ProviderImportResult } from "./upstox-master";

/** Official FYERS Symbol Master JSON files (public HTTPS, no broker token). */
export const FYERS_MASTER_URLS = {
  NSE_FO: "https://public.fyers.in/sym_details/NSE_FO_sym_master.json",
  BSE_FO: "https://public.fyers.in/sym_details/BSE_FO_sym_master.json",
  NSE_CM: "https://public.fyers.in/sym_details/NSE_CM_sym_master.json",
  BSE_CM: "https://public.fyers.in/sym_details/BSE_CM_sym_master.json"
} as const;

export type FyersMasterSegment = keyof typeof FYERS_MASTER_URLS;
export const FYERS_SOURCE = "FYERS_SYMBOL_MASTER";

/**
 * Exact scope tuples actually imported. `segment` is the source file segment.
 * FO futures (`optType === "XX"`) are declared together with the import itself
 * (WP5I §7.9): reconciliation only examines ACTIVE mappings whose
 * (exchange, segment, category) matches a tuple here. BSE stock futures are
 * explicitly out of product scope (PRODUCT_REQUIREMENTS.md §4.2) and are
 * excluded from both import and reconciliation coverage so a previously-active
 * BSE stock-futures mapping is never retired by a snapshot that correctly omits
 * that out-of-scope category. This is a bounded product scope, not a
 * full-exchange claim.
 */
export const FYERS_COVERAGE: ProviderCoverageTuple[] = [
  { exchange: "NSE", segment: "NSE_FO", instrumentCategories: ["STOCK_OPTION", "INDEX_OPTION", "STOCK_FUTURE", "INDEX_FUTURE"] },
  { exchange: "BSE", segment: "BSE_FO", instrumentCategories: ["INDEX_OPTION", "INDEX_FUTURE"] },
  { exchange: "NSE", segment: "NSE_CM", instrumentCategories: ["EQUITY", "INDEX"] },
  { exchange: "BSE", segment: "BSE_CM", instrumentCategories: ["EQUITY", "INDEX"] }
];

export interface FyersImportOptions {
  now: string;
  sourceVersion?: string;
  /** Stage 3 types-only plumbing; Stage 4 emits taxonomy evidence from it. */
  taxonomyResolver?: TaxonomyResolver;
  /**
   * Ignored. The FYERS source data date is derived from in-scope `lastUpdate`
   * values; a local fetch time must never be substituted for a source date.
   */
  sourceObservedAt?: string;
}

export type FyersMasterFiles = Partial<Record<FyersMasterSegment, unknown>>;

export interface FyersAccumulatorOptions {
  taxonomyResolver?: TaxonomyResolver;
}

type Row = Record<string, unknown>;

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

function isoOrUndefined(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

function exchangeOf(row: Row): Exchange | undefined {
  const name = str(row.exchangeName);
  if (name === "NSE" || name === "BSE") return name;
  return undefined;
}

function rowsOf(file: unknown): Row[] {
  if (Array.isArray(file)) return file.filter((r): r is Row => !!r && typeof r === "object");
  if (file && typeof file === "object") {
    return Object.values(file as Record<string, unknown>).filter((r): r is Row => !!r && typeof r === "object");
  }
  return [];
}

function observedAtFrom(row: Row): string | undefined {
  const lastUpdate = str(row.lastUpdate);
  if (!lastUpdate || !/^\d{4}-\d{2}-\d{2}$/.test(lastUpdate)) return undefined;
  return `${lastUpdate}T00:00:00.000Z`;
}

/**
 * SENSEX futures are monthly-only (3 serial monthly, last Thursday). A Thursday
 * expiry that is not the month's last Thursday is a weekly contract and is out
 * of scope. A non-Thursday expiry is allowed (holiday-adjusted monthly expiry);
 * the importer never synthesises or rewrites a source date.
 */
function isWeeklyIndexFutureExpiry(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.getUTCDay() !== 4) return false;
  const last = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, 0));
  while (last.getUTCDay() !== 4) last.setUTCDate(last.getUTCDate() - 1);
  return last.toISOString().slice(0, 10) !== date;
}

/**
 * Bounded, incremental builder for one FYERS Symbol Master snapshot.
 *
 * `addRow` accepts one parsed source row at a time (so a streaming fetch can
 * feed it without ever materialising the full decompressed text or the full
 * parsed object graph of all four segment files). Only rows that can
 * contribute to the supported catalogue are retained:
 *  - FO CE/PE option candidates (needed for the referenced-underlying set and
 *    for the final option contracts);
 *  - FO `XX` futures candidates (WP5I), which also contribute their underlying
 *    to the referenced set so a futures-only underlying is imported;
 *  - CM rows whose `fyToken` is referenced by an in-scope option or future (the
 *    referenced set is complete once both FO files have been ingested, because
 *    segments are always processed in `FYERS_MASTER_URLS` order: NSE_FO,
 *    BSE_FO, NSE_CM, BSE_CM).
 *
 * Row-local counters are accumulated immediately; the cross-row decisions are
 * finalised in `finish`, which replays the original three passes over the
 * retained candidates in encounter order. This preserves the exact
 * first-write-wins / duplicate / missing-underlying / report semantics of the
 * array-based importer while keeping the working set bounded by the in-scope
 * population rather than by the full source size. No temporary files are used.
 *
 * The retained in-scope candidate objects are the unavoidable import working
 * set: underlyings cannot be resolved until both FO files have been read, so
 * those rows must stay in memory until `finish()`. The `retained*` counters
 * below expose that population deterministically (row counts and a high-water
 * mark only — no allocation accounting, no RSS claim).
 */
export class FyersImportAccumulator {
  /** Injected in-memory resolver (Stage 3 plumbing only; unused until Stage 4). */
  private readonly taxonomyResolver: TaxonomyResolver | undefined;
  private readonly report = emptyImportReport("FYERS");
  private readonly referencedUnderlyings = new Set<string>();
  /**
   * BSE_FO `XX` futures may reference a BSE EQUITY underlying that is out of
   * product scope (BSE stock futures are excluded by PRODUCT_REQUIREMENTS.md
   * §4.2). Unlike NSE futures, the FYERS FO row does not carry the underlying
   * category, so we cannot decide at addRow time whether the future is in scope.
   * Defer these references: a BSE EQUITY CM row referenced ONLY by this set (and
   * not by any option/NSE-future in `referencedUnderlyings`) is not imported;
   * a BSE INDEX CM row (e.g. SENSEX) is imported. Source-driven category only —
   * no symbol guessing.
   */
  private readonly bseFutureCandidateUnderlyings = new Set<string>();
  /** BSE CM underlyings intentionally not imported because they were EQUITY and referenced only by BSE futures. */
  private readonly bseFutureOnlyEquityUnderlyings = new Set<string>();
  /** INDEX underlyings skipped by pass-1 scope safety net (unapproved index on exchange). */
  private readonly outOfScopeIndexUnderlyings = new Set<string>();
  private readonly optionCandidates: Array<{ segment: FyersMasterSegment; row: Row }> = [];
  private readonly futureCandidates: Array<{ segment: FyersMasterSegment; row: Row }> = [];
  private readonly cashCandidates: Array<{ segment: FyersMasterSegment; row: Row }> = [];
  private readonly futuresSkippedByReason: Record<string, number> = {};
  private readonly optionsSkippedByReason: Record<string, number> = {};
  private peakRetainedCandidates = 0;

  constructor(options: FyersAccumulatorOptions = {}) {
    this.taxonomyResolver = options.taxonomyResolver;
  }

  private noteFutureSkip(reason: string): void {
    this.futuresSkippedByReason[reason] = (this.futuresSkippedByReason[reason] ?? 0) + 1;
  }

  private noteOptionSkip(reason: string): void {
    this.optionsSkippedByReason[reason] = (this.optionsSkippedByReason[reason] ?? 0) + 1;
  }

  /** In-scope FO option rows currently retained for `finish()`. */
  get retainedOptionCandidates(): number { return this.optionCandidates.length; }

  /** In-scope FO futures rows currently retained for `finish()` (WP5I). */
  get retainedFutureCandidates(): number { return this.futureCandidates.length; }

  /** Referenced CM rows currently retained for `finish()`. */
  get retainedCashCandidates(): number { return this.cashCandidates.length; }

  /** Peak combined retained candidate rows seen during ingestion. */
  get maxRetainedCandidates(): number { return this.peakRetainedCandidates; }

  private noteRetained(): void {
    const retained = this.optionCandidates.length + this.futureCandidates.length + this.cashCandidates.length;
    if (retained > this.peakRetainedCandidates) this.peakRetainedCandidates = retained;
  }

  /** Feed one parsed source row from the given segment file. */
  addRow(segment: FyersMasterSegment, raw: unknown): void {
    // `rowsOf` in the array-based importer filters non-object values before
    // counting them; mirror that exactly so `rowsSeen` and the report stay
    // byte-for-byte identical between the two paths.
    if (!raw || typeof raw !== "object") return;
    const row = raw as Row;
    this.report.rowsSeen++;

    if (segment === "NSE_FO" || segment === "BSE_FO") {
      const optType = str(row.optType);
      const exchange = exchangeOf(row);
      const symbolHint = str(row.exSymbol) ?? str(row.underSym);
      if (optType === "CE" || optType === "PE") {
        // Pass 0: contribute underlying ref only when the row can be in product
        // scope. Out-of-scope derivatives must not force-import underlyings.
        // Final scope decision is made after underlying resolution in pass 2.
        const underFyTok = str(row.underFyTok);
        if (underFyTok) {
          const inScope = !exchange || canDerivativeRowBeInProductScope({ exchange, underlyingSymbolHint: symbolHint });
          if (inScope) this.referencedUnderlyings.add(underFyTok);
        }
        this.optionCandidates.push({ segment, row });
        this.noteRetained();
      } else if (optType === "XX") {
        // WP5I: in an FO master file, `XX` is treated as a futures contract.
        // FYERS Symbol Master docs (https://fyers.in/api-docs/v3/api/market-information/symbol-master/symbol-master-json/,
        // accessed 2026-11-28) define optType as "CE/PE — For options; XX — For others";
        // they do not explicitly say "futures". This FO-file XX=futures interpretation
        // is plan-level (§7.9) and consistent with FO contents; re-confirm from a live
        // master sample at preflight. CM files also use `XX`, but they are handled by
        // the cash branch below.
        const underFyTok = str(row.underFyTok);
        if (underFyTok) {
          const inScope = !exchange || canDerivativeRowBeInProductScope({ exchange, underlyingSymbolHint: symbolHint });
          if (inScope) {
            // BSE_FO future references are deferred: pass 1 imports the CM
            // underlying only when it is a BSE INDEX (e.g. SENSEX), not a BSE
            // EQUITY referenced only by BSE futures. NSE futures keep the eager
            // reference so a futures-only NSE underlying is still imported.
            if (segment === "BSE_FO") this.bseFutureCandidateUnderlyings.add(underFyTok);
            else this.referencedUnderlyings.add(underFyTok);
          }
        }
        this.futureCandidates.push({ segment, row });
        this.noteRetained();
      } else {
        this.report.skippedOutOfScope++; // other products
      }
      return;
    }

    // Cash/index segment. The referenced set is already complete here (both FO
    // files precede the CM files in FYERS_MASTER_URLS order), so unreferenced
    // CM rows are discarded exactly as the original pass 1 did. This keeps the
    // retained working set bounded by the referenced-underlying population.
    // BSE_FO future references are deferred (see bseFutureCandidateUnderlyings):
    // keep a BSE INDEX underlying (e.g. SENSEX) referenced by a BSE future, but
    // do not keep a BSE EQUITY underlying referenced only by BSE futures — BSE
    // stock futures are out of product scope.
    const fyToken = str(row.fyToken);
    const referencedByOptionOrNseFuture = !!fyToken && this.referencedUnderlyings.has(fyToken);
    const referencedByBseFutureOnly = !!fyToken && !referencedByOptionOrNseFuture && this.bseFutureCandidateUnderlyings.has(fyToken);
    // WP2: the full NSE cash-index catalogue is retained even when unreferenced
    // (official detection: exInstType === 10 means INDEX in the CM segment).
    // BSE index retention stays bounded to SENSEX (product scope).
    const rowExchange = exchangeOf(row);
    const isCatalogIndex = num(row.exInstType) === 10 &&
      (rowExchange === "NSE" ||
        (rowExchange === "BSE" && normIndexCode(str(row.exSymbol) ?? "") === "SENSEX"));
    if (!fyToken || (!referencedByOptionOrNseFuture && !referencedByBseFutureOnly && !isCatalogIndex)) {
      this.report.skippedOutOfScope++; // unrelated CM universe is read but not imported
      return;
    }
    if (referencedByBseFutureOnly) {
      const exchange = exchangeOf(row);
      const symTicker = str(row.symTicker);
      const isIndex = num(row.exInstType) === 10;
      if (exchange !== "BSE" || !isIndex) {
        if (exchange === "BSE" && !isIndex) this.bseFutureOnlyEquityUnderlyings.add(fyToken);
        this.report.skippedOutOfScope++; // BSE stock-future-only underlying is out of scope
        return;
      }
    }
    this.cashCandidates.push({ segment, row });
    this.noteRetained();
  }

  finish(options: FyersImportOptions): ProviderImportResult {
    const report = this.report;
    const instruments: CanonicalInstrument[] = [];
    const mappings: ProviderInstrumentMapping[] = [];
    const activeNativeIdentifiers = new Set<string>();
    const identityOwners = new Map<string, string>();
    const nativeOwners = new Map<string, string>();
    const underlyingIdByFyToken = new Map<string, string>();
    // Canonical-ID-keyed view of the in-scope underlyings, built once in pass 1.
    // First-write-wins deliberately mirrors the previous `instruments.find(...)`
    // scan, which returned the first instrument with a given canonical ID; duplicate
    // underlying rows resolving to the same canonical keep the first row's symbol
    // and category deterministically (WP1-B).
    const underlyingByCanonicalId = new Map<string, CanonicalInstrument>();
    const futuresBySegment: Record<string, number> = {};
    const futuresByCategory: Record<string, number> = {};
    const futuresBySegmentCategory: Record<string, number> = {};
    let futuresImported = 0;
    // Per-file source dates are collected only from rows actually imported.
    const lastUpdateBySegment = new Map<FyersMasterSegment, string[]>();
    const recordSourceDate = (segment: FyersMasterSegment, row: Row): void => {
      const observed = observedAtFrom(row);
      if (!observed) return;
      const dates = lastUpdateBySegment.get(segment) ?? [];
      dates.push(observed);
      lastUpdateBySegment.set(segment, dates);
    };

    const addInstrument = (inst: CanonicalInstrument, nativeIdentifier: string): void => {
      const priorIdentity = identityOwners.get(inst.identityKey);
      if (priorIdentity && priorIdentity !== nativeIdentifier) report.duplicateIdentities.push(inst.identityKey);
      else identityOwners.set(inst.identityKey, nativeIdentifier);
      const priorNative = nativeOwners.get(nativeIdentifier);
      if (priorNative && priorNative !== inst.canonicalId) report.mappingConflicts.push(nativeIdentifier);
      else nativeOwners.set(nativeIdentifier, inst.canonicalId);
      instruments.push(inst);
    };

    const isActive = (row: Row): boolean => num(row.tradeStatus) === 1;

    // Stage 4 taxonomy observations (WP4): only imported NSE INDEX rows
    // (`exInstType === 10`) emit. `symTicker` is validated against the
    // observed `NSE:<CODE>-INDEX` shape (literal prefix/suffix strip only);
    // a shape failure is evidence-only UNMATCHED, never `invalidRows`.
    // `exSymName` evidence is emitted only for the approved OIL tuple
    // (plan WP4); a rogue `exSymName` never matches and emits no row.
    const taxonomyObservations: TaxonomyObservationWithCanonical[] = [];
    const taxonomyForced: TaxonomyForcedUnmatched[] = [];

    // Pass 1: only the CM underlyings actually referenced by in-scope option or
    // futures rows (WP5I: a futures-only underlying is still imported).
    for (const { segment, row } of this.cashCandidates) {
      const fyToken = str(row.fyToken)!; // guaranteed non-empty by addRow
      const exchange = exchangeOf(row);
      const symTicker = str(row.symTicker);
      if (!exchange || !symTicker) { report.invalidRows++; continue; }
      // Official detection (WP2): exInstType 10 means INDEX in the CM segment.
      const isIndex = num(row.exInstType) === 10;
      const category: InstrumentCategory = isIndex ? "INDEX" : "EQUITY";
      const canonicalSymbol = str(row.exSymbol) ?? symTicker.split(":")[1] ?? symTicker;
      // BSE index catalogue stays bounded to SENSEX (product scope); every
      // valid NSE index row is imported (full cash-index catalogue, WP2).
      // A BSE EQUITY underlying cannot be referenced by any in-scope derivative
      // (BSE stock derivatives are out of scope).
      if (category === "INDEX" && exchange === "BSE" && normIndexCode(canonicalSymbol) !== "SENSEX") {
        this.outOfScopeIndexUnderlyings.add(fyToken);
        report.skippedOutOfScope++;
        continue;
      }
      if (category === "EQUITY" && exchange === "BSE") {
        report.skippedOutOfScope++;
        continue;
      }
      const isin = str(row.isin);
      const exchangeSecurityId = str(row.exToken) !== undefined ? String(row.exToken) : undefined;
      const identityKey = computeIdentityKey({
        exchange,
        segment: category === "EQUITY" ? "CASH" : "INDEX",
        instrumentCategory: category,
        canonicalSymbol,
        isin,
        exchangeSecurityId,
        // INDEX identity is symbol-based (WP2); tokens are mappings only.
        stableIdentifier: category === "INDEX" ? canonicalSymbol : fyToken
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
        displayName: str(row.symDetails) ?? canonicalSymbol,
        ...(isin ? { isin } : {}),
        ...(exchangeSecurityId ? { exchangeSecurityId } : {}),
        stableIdentifier: fyToken,
        tradingStatus: isActive(row) ? "ACTIVE" : "INACTIVE",
        lifecycleStatus: "ACTIVE",
        sourceMeta: { fyToken, symTicker, provider_segment: segment },
        provenance: { source: FYERS_SOURCE, provider: "FYERS" }
      };
      addInstrument(inst, symTicker);
      recordSourceDate(segment, row);
      underlyingIdByFyToken.set(fyToken, inst.canonicalId);
      if (!underlyingByCanonicalId.has(inst.canonicalId)) underlyingByCanonicalId.set(inst.canonicalId, inst);
      mappings.push({
        provider: "FYERS",
        nativeIdentifier: symTicker,
        canonicalId: inst.canonicalId,
        exchange,
        segment,
        nativeSymbol: symTicker,
        ...(exchangeSecurityId ? { nativeExchangeToken: exchangeSecurityId } : {}),
        status: isActive(row) ? "ACTIVE" : "INACTIVE",
        validFrom: observedAtFrom(row) ?? options.now,
        sourceMeta: { fyToken, exToken: exchangeSecurityId ?? null, symTicker, provider_segment: segment, tradeStatus: num(row.tradeStatus) ?? null }
      });
      if (isActive(row)) activeNativeIdentifiers.add(symTicker);
      report.inScopeUnderlyings++;
      report.inScopeBySegment[segment] = (report.inScopeBySegment[segment] ?? 0) + 1;
      // Taxonomy evidence (Stage 4): only imported NSE INDEX rows emit.
      if (isIndex && exchange === "NSE") {
        const providerInstrumentId = fyToken;
        const code = parseFyersIndexSymTicker(symTicker);
        if (code === null) {
          taxonomyForced.push({
            provider: "FYERS",
            nativeId: symTicker,
            canonicalId: inst.canonicalId,
            providerInstrumentId,
            sourceField: "symTicker",
            exchange: "NSE",
            segment: "NSE_CM",
            rawValue: symTicker,
            normalizedValue: null,
            reason: "SYMTICKER_SHAPE_INVALID"
          });
        } else {
          taxonomyObservations.push({
            provider: "FYERS",
            nativeId: symTicker,
            canonicalId: inst.canonicalId,
            providerInstrumentId,
            sourceField: "symTicker",
            exchange: "NSE",
            segment: "NSE_CM",
            normalizedValue: normIndexCode(code),
            rawValue: symTicker
          });
        }
        const exSymNameRaw = str(row.exSymName);
        if (exSymNameRaw && normIndexCode(exSymNameRaw) === FYERS_EXSYMNAME_APPROVED_NORMALIZED) {
          taxonomyObservations.push({
            provider: "FYERS",
            nativeId: symTicker,
            canonicalId: inst.canonicalId,
            providerInstrumentId,
            sourceField: "exSymName",
            exchange: "NSE",
            segment: "NSE_CM",
            normalizedValue: normIndexCode(exSymNameRaw),
            rawValue: exSymNameRaw
          });
        }
      }
    }

    // Pass 2: option contracts, resolved strictly through underFyTok.
    for (const { segment, row } of this.optionCandidates) {
      // CE/PE is guaranteed by addRow; re-narrow here for the typed identity key.
      const optType = str(row.optType);
      if (optType !== "CE" && optType !== "PE") { report.invalidRows++; continue; }
      const exchange = exchangeOf(row);
      const symTicker = str(row.symTicker);
      if (!exchange || !symTicker) { report.invalidRows++; continue; }
      const underFyTok = str(row.underFyTok);
      const underlyingCanonicalId = underFyTok ? underlyingIdByFyToken.get(underFyTok) : undefined;
      const underlying = underlyingCanonicalId ? underlyingByCanonicalId.get(underlyingCanonicalId) : undefined;
      if (!underlyingCanonicalId || !underlying) {
        const symbolHint = str(row.exSymbol) ?? str(row.underSym);
        const scopeOk = canDerivativeRowBeInProductScope({ exchange, underlyingSymbolHint: symbolHint });
        if (!scopeOk || (underFyTok && this.outOfScopeIndexUnderlyings.has(underFyTok))) {
          report.skippedOutOfScope++;
          this.noteOptionSkip("OPTION_UNDERLYING_OUT_OF_SCOPE");
        } else {
          report.unresolvedUnderlyings.push(underFyTok ?? symTicker);
        }
        continue; // never guess from underSym
      }
      const canonicalSymbol = underlying.canonicalSymbol;
      const category: InstrumentCategory = underlying.instrumentCategory === "INDEX" ? "INDEX_OPTION" : "STOCK_OPTION";
      if (!isDerivativeUnderlyingInProductScope(category, exchange, canonicalSymbol)) {
        report.skippedOutOfScope++;
        this.noteOptionSkip("OPTION_UNDERLYING_OUT_OF_SCOPE");
        continue;
      }
      const expiry = parseIndiaExpiry(row.expiryDate);
      if (!expiry.ok) { report.invalidRows++; continue; }
      const strike = num(row.strikePrice);
      if (strike === undefined || strike <= 0) { report.invalidRows++; continue; }
      // Per-record source observation only; never fall back to a local fetch time.
      const contractObservedAt = observedAtFrom(row);

      const identityKey = computeIdentityKey({
        exchange,
        segment: "FO",
        instrumentCategory: category,
        canonicalSymbol,
        derivative: { underlyingCanonicalId, expiryDate: expiry.date, strike, optionType: optType }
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
        displayName: str(row.symDetails) ?? `${canonicalSymbol} ${strike} ${optType}`,
        underlyingCanonicalId,
        tradingStatus: isActive(row) ? "ACTIVE" : "INACTIVE",
        lifecycleStatus: "ACTIVE",
        derivative: {
          underlyingCanonicalId,
          expiryDate: expiry.date,
          strike,
          optionType: optType,
          ...(num(row.minLotSize) !== undefined ? { lotSize: num(row.minLotSize)! } : {}),
          ...(num(row.tickSize) !== undefined ? { tickSize: num(row.tickSize)! } : {}),
          ...(num(row.qtyFreeze) !== undefined ? { quantityFreeze: num(row.qtyFreeze)! } : {}),
          contractSource: FYERS_SOURCE,
          ...(contractObservedAt ? { contractObservedAt } : {})
        },
        sourceMeta: { fyToken: str(row.fyToken) ?? null, symTicker, provider_segment: segment },
        provenance: { source: FYERS_SOURCE, provider: "FYERS" }
      };
      addInstrument(inst, symTicker);
      recordSourceDate(segment, row);
      const exchangeSecurityId = str(row.exToken) !== undefined ? String(row.exToken) : undefined;
      mappings.push({
        provider: "FYERS",
        nativeIdentifier: symTicker, // option-chain `symbol` — never fyToken
        canonicalId: inst.canonicalId,
        exchange,
        segment,
        nativeSymbol: symTicker,
        ...(exchangeSecurityId ? { nativeExchangeToken: exchangeSecurityId } : {}),
        status: isActive(row) ? "ACTIVE" : "INACTIVE",
        validFrom: observedAtFrom(row) ?? options.now,
        sourceMeta: {
          fyToken: str(row.fyToken) ?? null,
          exToken: exchangeSecurityId ?? null,
          underFyTok: underFyTok ?? null,
          symTicker,
          optType,
          tradeStatus: num(row.tradeStatus) ?? null,
          expiryDateRaw: row.expiryDate ?? null
        }
      });
      if (isActive(row)) activeNativeIdentifiers.add(symTicker);
      report.inScopeOptions++;
      report.inScopeBySegment[segment] = (report.inScopeBySegment[segment] ?? 0) + 1;
    }

    // Pass 3 (WP5I): FO `XX` futures, resolved strictly through underFyTok.
    // Category comes from the resolved underlying type; every contract field is
    // source-driven. Fail-closed issues are recorded in the shared report so
    // `validateCompleteImportReport` blocks reconciliation.
    for (const { segment, row } of this.futureCandidates) {
      const exchange = exchangeOf(row);
      const symTicker = str(row.symTicker);
      if (!exchange || !symTicker) { report.invalidRows++; this.noteFutureSkip("MISSING_EXCHANGE_OR_SYMBOL"); continue; }
      const underFyTok = str(row.underFyTok);
      const underlyingCanonicalId = underFyTok ? underlyingIdByFyToken.get(underFyTok) : undefined;
      if (!underlyingCanonicalId) {
        // A BSE EQUITY underlying referenced only by BSE futures was intentionally
        // not imported (BSE stock futures are out of product scope). Classify the
        // future as out-of-universe, not unresolved, matching Upstox pass 3.
        if (underFyTok && this.bseFutureOnlyEquityUnderlyings.has(underFyTok)) {
          report.skippedOutOfScope++;
          this.noteFutureSkip("FUTURE_UNDERLYING_OUT_OF_UNIVERSE");
          continue;
        }
        const symbolHint = str(row.exSymbol) ?? str(row.underSym);
        const scopeOk = canDerivativeRowBeInProductScope({ exchange, underlyingSymbolHint: symbolHint });
        if (!scopeOk || (underFyTok && this.outOfScopeIndexUnderlyings.has(underFyTok))) {
          report.skippedOutOfScope++;
          this.noteFutureSkip("FUTURE_UNDERLYING_OUT_OF_UNIVERSE");
        } else {
          report.unresolvedUnderlyings.push(underFyTok ?? symTicker);
          this.noteFutureSkip("UNRESOLVED_UNDERLYING");
        }
        continue; // never guess from underSym
      }
      const underlying = underlyingByCanonicalId.get(underlyingCanonicalId);
      if (!underlying) { report.invalidRows++; this.noteFutureSkip("UNRESOLVED_UNDERLYING"); continue; }
      const category: InstrumentCategory = underlying.instrumentCategory === "INDEX" ? "INDEX_FUTURE" : "STOCK_FUTURE";
      if (underlying.instrumentCategory !== "INDEX" && underlying.instrumentCategory !== "EQUITY") {
        report.invalidRows++;
        this.noteFutureSkip("UNDERLYING_CATEGORY_MISMATCH");
        continue;
      }
      if (!isDerivativeUnderlyingInProductScope(category, exchange, underlying.canonicalSymbol)) {
        report.skippedOutOfScope++;
        this.noteFutureSkip("FUTURE_UNDERLYING_OUT_OF_UNIVERSE");
        continue;
      }
      const expiry = parseIndiaExpiry(row.expiryDate);
      if (!expiry.ok) { report.invalidRows++; this.noteFutureSkip("INVALID_EXPIRY"); continue; }
      if (underlying.canonicalSymbol === "SENSEX" && isWeeklyIndexFutureExpiry(expiry.date)) {
        this.noteFutureSkip("SENSEX_WEEKLY_OUT_OF_SCOPE");
        continue; // monthly-only SENSEX futures; no weekly contract is synthesised
      }
      const lotSize = num(row.minLotSize);
      const tickSize = num(row.tickSize);
      if (lotSize === undefined || lotSize <= 0 || tickSize === undefined || tickSize <= 0) {
        report.invalidRows++;
        this.noteFutureSkip("INVALID_LOT_OR_TICK");
        continue;
      }
      const strike = num(row.strikePrice);
      const canonicalSymbol = underlying.canonicalSymbol;
      const contractObservedAt = observedAtFrom(row); // per-record source date; never a fetch-time fallback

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
        displayName: str(row.symDetails) ?? `${canonicalSymbol} ${expiry.date} FUT`,
        underlyingCanonicalId,
        tradingStatus: isActive(row) ? "ACTIVE" : "INACTIVE",
        lifecycleStatus: "ACTIVE",
        derivative: {
          underlyingCanonicalId,
          expiryDate: expiry.date,
          ...(strike !== undefined && strike > 0 ? { strike } : {}),
          lotSize,
          tickSize,
          ...(num(row.qtyFreeze) !== undefined ? { quantityFreeze: num(row.qtyFreeze)! } : {}),
          contractSource: FYERS_SOURCE,
          ...(contractObservedAt ? { contractObservedAt } : {})
        },
        sourceMeta: {
          fyToken: str(row.fyToken) ?? null,
          symTicker,
          provider_segment: segment,
          optType: "XX",
          underFyTok: underFyTok ?? null,
          expiryDateRaw: row.expiryDate ?? null,
          minLotSizeRaw: row.minLotSize ?? null,
          tickSizeRaw: row.tickSize ?? null
        },
        provenance: { source: FYERS_SOURCE, provider: "FYERS" }
      };
      addInstrument(inst, symTicker);
      recordSourceDate(segment, row);
      const exchangeSecurityId = str(row.exToken) !== undefined ? String(row.exToken) : undefined;
      mappings.push({
        provider: "FYERS",
        nativeIdentifier: symTicker, // futures-chain `symbol` — never fyToken
        canonicalId: inst.canonicalId,
        exchange,
        segment,
        nativeSymbol: symTicker,
        ...(exchangeSecurityId ? { nativeExchangeToken: exchangeSecurityId } : {}),
        status: isActive(row) ? "ACTIVE" : "INACTIVE",
        validFrom: observedAtFrom(row) ?? options.now,
        sourceMeta: {
          fyToken: str(row.fyToken) ?? null,
          exToken: exchangeSecurityId ?? null,
          underFyTok: underFyTok ?? null,
          symTicker,
          optType: "XX",
          tradeStatus: num(row.tradeStatus) ?? null,
          expiryDateRaw: row.expiryDate ?? null
        }
      });
      if (isActive(row)) activeNativeIdentifiers.add(symTicker);
      futuresImported++;
      futuresBySegment[segment] = (futuresBySegment[segment] ?? 0) + 1;
      futuresByCategory[category] = (futuresByCategory[category] ?? 0) + 1;
      const pair = `${segment}/${category}`;
      futuresBySegmentCategory[pair] = (futuresBySegmentCategory[pair] ?? 0) + 1;
      report.inScopeBySegment[segment] = (report.inScopeBySegment[segment] ?? 0) + 1;
    }

    // Honest gaps: declared FO futures segment/category pairs with no imported
    // future. Driven by declared coverage so out-of-scope pairs (e.g. BSE
    // STOCK_FUTURE, excluded by PRODUCT_REQUIREMENTS.md §4.2) are not reported
    // as gaps.
    const futuresGaps: string[] = [];
    for (const tuple of FYERS_COVERAGE) {
      if (tuple.segment !== "NSE_FO" && tuple.segment !== "BSE_FO") continue;
      for (const category of tuple.instrumentCategories) {
        if (category !== "INDEX_FUTURE" && category !== "STOCK_FUTURE") continue;
        if ((futuresBySegmentCategory[`${tuple.segment}/${category}`] ?? 0) === 0) {
          futuresGaps.push(`${tuple.segment}/${category}`);
        }
      }
    }

    // Source data date = oldest of the per-file newest in-scope lastUpdate dates.
    // A required file with no valid in-scope date leaves the snapshot date
    // unverified (undefined) — never substitute the local fetch time.
    const requiredSegments = Object.keys(FYERS_MASTER_URLS) as FyersMasterSegment[];
    const perFileNewest: string[] = [];
    for (const segment of requiredSegments) {
      const dates = lastUpdateBySegment.get(segment) ?? [];
      if (dates.length === 0) {
        perFileNewest.length = 0;
        break;
      }
      perFileNewest.push(dates.reduce((a, b) => (a > b ? a : b)));
    }
    const derivedDate = perFileNewest.length === requiredSegments.length
      ? perFileNewest.reduce((a, b) => (a < b ? a : b))
      : undefined;
    const observedAt = isoOrUndefined(derivedDate);
    if (observedAt) {
      for (const inst of instruments) {
        inst.provenance = {
          source: FYERS_SOURCE,
          provider: "FYERS",
          ...(inst.provenance ?? {}),
          sourceObservedAt: observedAt
        };
      }
    }

    // Stage 4 taxonomy evidence envelope + counters (see Upstox importer).
    const taxonomyResolver = options.taxonomyResolver ?? this.taxonomyResolver;
    const taxonomyBuilt = buildTaxonomyEvidence({
      provider: "FYERS",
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
      source: FYERS_SOURCE,
      provider: "FYERS",
      scope: { source: FYERS_SOURCE, provider: "FYERS", universe: "NSE_BSE_STOCK_INDEX_FUTURES_AND_OPTIONS" },
      completeness: "COMPLETE",
      ...(options.sourceVersion ? { sourceVersion: options.sourceVersion } : {}),
      ...(observedAt ? { sourceObservedAt: observedAt } : {}),
      instruments,
      mappings,
      aliases: [],
      identifiers: [],
      taxonomyEvidence: taxonomyBuilt.batchField,
      metadata: {
        coverage: FYERS_COVERAGE,
        counts: {
          options: report.inScopeOptions,
          futures: futuresImported,
          underlyings: report.inScopeUnderlyings
        },
        optionsCoverage: {
          provider: "FYERS",
          imported: report.inScopeOptions,
          skippedByReason: { ...this.optionsSkippedByReason }
        },
        futuresCoverage: {
          provider: "FYERS",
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
    const reconciliation: ProviderReconciliationDescriptor = {
      provider: "FYERS",
      coverage: FYERS_COVERAGE,
      activeNativeIdentifiers,
      ...(options.sourceVersion ? { sourceVersion: options.sourceVersion } : {}),
      ...(observedAt ? { sourceObservedAt: observedAt } : {}),
      now: options.now
    };
    return { batch, reconciliation, report, taxonomyCounters };
  }
}

/**
 * Convert the official FYERS Symbol Master JSON files into one validated
 * complete provider snapshot. Pure: no DB writes. Underlyings are resolved
 * strictly by `underFyTok` -> `fyToken`; `underSym` is never used as a fallback.
 *
 * Retained for array-based callers (tests, dry-run, benchmarks). The streaming
 * refresh path feeds the same `FyersImportAccumulator` one row at a time, so
 * both paths share one importer implementation and cannot drift.
 */
export function buildFyersImport(files: FyersMasterFiles, options: FyersImportOptions): ProviderImportResult {
  const accumulator = new FyersImportAccumulator(options.taxonomyResolver ? { taxonomyResolver: options.taxonomyResolver } : {});
  for (const segment of Object.keys(FYERS_MASTER_URLS) as FyersMasterSegment[]) {
    const file = files[segment];
    if (file === undefined) continue;
    for (const row of rowsOf(file)) accumulator.addRow(segment, row);
  }
  return accumulator.finish(options);
}

/** Dry-run/validation only: returns counts and issues without DB writes. */
export function dryRunFyersMaster(files: FyersMasterFiles, options: FyersImportOptions): ProviderImportReport {
  return buildFyersImport(files, options).report;
}

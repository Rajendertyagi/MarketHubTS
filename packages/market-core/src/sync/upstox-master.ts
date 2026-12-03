import type {
  CanonicalInstrument,
  CatalogSyncBatch,
  Exchange,
  InstrumentCategory,
  ProviderInstrumentMapping
} from "@markethub/contracts";
import { computeIdentityKey } from "../identity";
import type { ProviderCoverageTuple, ProviderReconciliationDescriptor } from "../types";
import { canonicalIdFromIdentity, emptyImportReport, type ProviderImportReport } from "./import-report";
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
}

export interface ProviderImportResult {
  batch: CatalogSyncBatch;
  reconciliation: ProviderReconciliationDescriptor;
  report: ProviderImportReport;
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
  private readonly report = emptyImportReport("UPSTOX");
  private readonly referencedUnderlyingKeys = new Set<string>();
  private readonly cashCandidates: CashCandidate[] = [];
  private readonly optionCandidates: OptionCandidate[] = [];
  private readonly futureCandidates: FutureCandidate[] = [];
  /** Honest, bounded coverage diagnostics for the futures slice (WP5I §7.9). */
  private readonly futuresSkippedByReason: Record<string, number> = {};
  /** Honest, bounded coverage diagnostics for the options slice (product-scope gate). */
  private readonly optionsSkippedByReason: Record<string, number> = {};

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

    // Pass 1: cash/index underlyings. Only underlyings referenced by a supported
    // option OR futures row are imported; the rest of the EQ/INDEX universe is
    // skipped (WP5I: a futures-only underlying is still imported).
    for (const c of this.cashCandidates) {
      if (!this.referencedUnderlyingKeys.has(c.instrumentKey)) {
        report.skippedOutOfScope++; // unrelated EQ/INDEX universe is read but not imported
        continue;
      }
      const { row, segment, exchange, instrumentKey } = c;
      // Validated here, after the scope filter, exactly as in the pre-WP2
      // array importer: only a referenced underlying with no usable symbol is
      // an invalid row.
      const canonicalSymbol = c.canonicalSymbol;
      if (!canonicalSymbol) { report.invalidRows++; continue; }
      const category = CASH_SEGMENTS[segment]!;
      // Product-scope safety net: an INDEX underlying is only useful for
      // in-scope derivatives if it is an approved index on the correct exchange.
      // A BSE EQUITY underlying cannot be referenced by any in-scope derivative
      // (BSE stock derivatives are out of scope). Skip them so out-of-scope
      // derivatives cannot force-import underlyings.
      if (category === "INDEX" && !isDerivativeUnderlyingInProductScope("INDEX_OPTION", exchange, canonicalSymbol)) {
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
        stableIdentifier: instrumentKey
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
          ...(num(row.tick_size) !== undefined ? { tickSize: num(row.tick_size)! } : {}),
          ...(num(row.freeze_quantity) !== undefined ? { quantityFreeze: num(row.freeze_quantity)! } : {}),
          contractSource: UPSTOX_SOURCE,
          ...(observedAt ? { contractObservedAt: observedAt } : {})
        },
        sourceMeta: { instrument_key: instrumentKey, provider_segment: segment },
        provenance: { source: UPSTOX_SOURCE, provider: "UPSTOX", ...(observedAt ? { sourceObservedAt: observedAt } : {}) }
      };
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
      const tickSize = num(row.tick_size);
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
        }
      }
    };
    const reconciliation: ProviderReconciliationDescriptor = {
      provider: "UPSTOX",
      coverage: UPSTOX_COVERAGE,
      activeNativeIdentifiers,
      ...(options.sourceVersion ? { sourceVersion: options.sourceVersion } : {}),
      ...(observedAt ? { sourceObservedAt: observedAt } : {}),
      now: options.now
    };
    return { batch, reconciliation, report };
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
  const accumulator = new UpstoxImportAccumulator();
  for (const row of rows) accumulator.addRow(row);
  return accumulator.finish(options);
}

/** Dry-run/validation only: returns counts and issues without producing a batch or writing anything. */
export function dryRunUpstoxMaster(rows: unknown, options: UpstoxImportOptions): ProviderImportReport {
  return buildUpstoxImport(rows, options).report;
}

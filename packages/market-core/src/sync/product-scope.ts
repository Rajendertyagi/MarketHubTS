import type { Exchange, InstrumentCategory } from "@markethub/contracts";

/**
 * Approved NSE index F&O underlyings (product-scope decision, fixed) plus BSE
 * SENSEX. This is a product boundary, not changing market data: the six NSE
 * index underlyings are NIFTY 50, NIFTY BANK, FINNIFTY (NIFTY FINANCIAL
 * SERVICES), MIDCPNIFTY (NIFTY MIDCAP SELECT), NIFTY NEXT 50, NIFTY INDIA FPI
 * 150; BSE SENSEX is the only in-scope BSE index derivative underlying.
 * BANKEX, SENSEX50 and other indices are explicitly out of scope.
 *
 * Matching is normalized (uppercase, whitespace/hyphens/underscores removed) so
 * provider symbol variants (e.g. "NIFTY 50"/"NIFTY", "NIFTY BANK"/"BANKNIFTY")
 * resolve consistently. "NIFTY" is included as the FYERS exSymbol form of
 * NIFTY 50; it is scoped by the index-derivative + underlying-resolution context.
 *
 * Sources: PRODUCT_REQUIREMENTS.md §4.1/§4.2, MARKET_DATA_AND_CATALOG.md §1.1.2/§1.2.
 */
const APPROVED_NSE_INDEX_SYMBOLS = new Set([
  "NIFTY",
  "NIFTY50",
  "BANKNIFTY",
  "NIFTYBANK",
  "FINNIFTY",
  "NIFTYFINSERVICE",
  "NIFTYFINANCIALSERVICES",
  "MIDCPNIFTY",
  "NIFTYMIDCAPSELECT",
  "NIFTYMIDSELECT",
  "NIFTYNEXT50",
  "NIFTYNXT50",
  "NIFTYINDIAFPI150",
  "NIFTYFPI150",
  "NIFTYFPI"
]);

const SENSEX_SYMBOLS = new Set(["SENSEX"]);

/** All approved index derivative underlying symbols (NSE six + BSE SENSEX). */
const APPROVED_INDEX_DERIVATIVE_SYMBOLS = new Set([
  ...APPROVED_NSE_INDEX_SYMBOLS,
  ...SENSEX_SYMBOLS
]);

export function normalizeProductSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/[\s_-]+/g, "");
}

export function isApprovedNseIndexUnderlying(canonicalSymbol: string): boolean {
  return APPROVED_NSE_INDEX_SYMBOLS.has(normalizeProductSymbol(canonicalSymbol));
}

export function isSensexIndexUnderlying(canonicalSymbol: string): boolean {
  return SENSEX_SYMBOLS.has(normalizeProductSymbol(canonicalSymbol));
}

/** True when a resolved index-derivative underlying is in the approved product scope. */
export function isApprovedIndexDerivativeUnderlying(canonicalSymbol: string): boolean {
  return APPROVED_INDEX_DERIVATIVE_SYMBOLS.has(normalizeProductSymbol(canonicalSymbol));
}

/**
 * Backward-compatible alias: futures were the first index-derivative scope gate.
 * Prefer `isApprovedIndexDerivativeUnderlying` for new code.
 */
export function isApprovedIndexFutureUnderlying(canonicalSymbol: string): boolean {
  return isApprovedIndexDerivativeUnderlying(canonicalSymbol);
}

export type DerivativeScopeCategory =
  | "INDEX_OPTION"
  | "STOCK_OPTION"
  | "INDEX_FUTURE"
  | "STOCK_FUTURE";

export function isDerivativeScopeCategory(category: InstrumentCategory): category is DerivativeScopeCategory {
  return category === "INDEX_OPTION" || category === "STOCK_OPTION"
    || category === "INDEX_FUTURE" || category === "STOCK_FUTURE";
}

/**
 * Shared product-scope rule for derivative rows with a resolved underlying.
 *
 * Exchange-to-underlying relationship:
 * - Approved NSE index underlyings are valid ONLY on NSE.
 * - SENSEX is valid ONLY on BSE.
 * - An approved index name on the wrong exchange is rejected.
 *
 * Index derivatives (CE/PE options AND index futures):
 * - Underlying must be one of the six approved NSE index underlyings on NSE,
 *   or SENSEX on BSE. BANKEX, SENSEX50, other BSE indices, and unapproved NSE
 *   indices are rejected.
 *
 * Stock derivatives (CE/PE options AND stock futures):
 * - NSE F&O stocks are allowed (dynamic, source-driven membership; no static
 *   stock list).
 * - BSE stock derivatives are explicitly out of scope.
 */
export function isDerivativeUnderlyingInProductScope(
  category: InstrumentCategory,
  exchange: Exchange,
  underlyingCanonicalSymbol: string
): boolean {
  if (category === "INDEX_FUTURE" || category === "INDEX_OPTION") {
    const normalized = normalizeProductSymbol(underlyingCanonicalSymbol);
    if (SENSEX_SYMBOLS.has(normalized)) return exchange === "BSE";
    if (APPROVED_NSE_INDEX_SYMBOLS.has(normalized)) return exchange === "NSE";
    return false;
  }
  if (category === "STOCK_FUTURE" || category === "STOCK_OPTION") {
    // NSE F&O stocks are dynamic/source-driven; BSE stock derivatives are out of scope.
    return exchange === "NSE";
  }
  return false;
}

/**
 * Backward-compatible futures gate. Routes through the shared derivative scope rule.
 */
export function isFutureUnderlyingInProductUniverse(
  category: InstrumentCategory,
  exchange: Exchange,
  underlyingCanonicalSymbol: string
): boolean {
  return isDerivativeUnderlyingInProductScope(category, exchange, underlyingCanonicalSymbol);
}

/**
 * Best-effort pass-0 scope check for a derivative row before underlying
 * resolution. Returns `false` only when the row can be proven out of scope from
 * row-local fields; returns `true` when in scope or when scope cannot be
 * determined yet (the resolved-underlying pass makes the final decision).
 *
 * This prevents known out-of-scope derivatives from force-importing underlyings
 * via the referenced-underlying set, while staying fail-closed at resolution.
 */
export function canDerivativeRowBeInProductScope(args: {
  exchange: Exchange;
  /** Resolved derivative category when known (futures). */
  category?: DerivativeScopeCategory;
  /**
   * Underlying type hint from the source row when category is not yet known.
   * Upstox: `underlying_type` (INDEX/EQUITY). FYERS: inferred where possible.
   */
  underlyingTypeHint?: "INDEX" | "EQUITY";
  /** Best-effort underlying symbol from the row (e.g. underlying_symbol/name/exSymbol). */
  underlyingSymbolHint?: string | undefined;
}): boolean {
  const { exchange, category, underlyingTypeHint, underlyingSymbolHint } = args;
  const symbol = underlyingSymbolHint ? normalizeProductSymbol(underlyingSymbolHint) : undefined;

  if (category === "STOCK_FUTURE" || category === "STOCK_OPTION") {
    return exchange === "NSE";
  }
  if (category === "INDEX_FUTURE" || category === "INDEX_OPTION") {
    if (!symbol) return true; // cannot prove out of scope without symbol; resolve later
    if (SENSEX_SYMBOLS.has(symbol)) return exchange === "BSE";
    if (APPROVED_NSE_INDEX_SYMBOLS.has(symbol)) return exchange === "NSE";
    return false;
  }

  // Category unknown (e.g. FYERS option before underlying resolution).
  if (underlyingTypeHint === "EQUITY") {
    return exchange === "NSE";
  }
  if (underlyingTypeHint === "INDEX") {
    if (!symbol) return true;
    if (SENSEX_SYMBOLS.has(symbol)) return exchange === "BSE";
    if (APPROVED_NSE_INDEX_SYMBOLS.has(symbol)) return exchange === "NSE";
    return false;
  }

  // No type hint. Use symbol when it identifies a known index.
  if (symbol) {
    if (SENSEX_SYMBOLS.has(symbol)) return exchange === "BSE";
    if (APPROVED_NSE_INDEX_SYMBOLS.has(symbol)) return exchange === "NSE";
    // Known non-index symbol on BSE: BSE stock derivatives are out of scope.
    // But we cannot prove it's a stock vs unknown index without type hint.
    // For BSE, only SENSEX index derivatives are in scope - so any BSE derivative
    // whose underlying symbol is NOT SENSEX is out of scope? Wait - BSE stock
    // derivatives are out of scope, and BSE index derivatives other than SENSEX
    // are out of scope. That means on BSE, only SENSEX underlying is in scope.
    if (exchange === "BSE") return false;
    // NSE: could be a stock (in scope) or an unknown index (out of scope). Conservative.
    return true;
  }

  // No category, no type hint, no symbol - cannot prove out of scope.
  return true;
}

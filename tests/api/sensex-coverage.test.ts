/**
 * WP5H — BSE SENSEX and supported derivatives coverage (plan §4.9 / §7.11, row 11).
 *
 * Deterministic, offline-only tests over a fake catalogue. No credentials, no
 * network, no live provider verification, no production composition changes,
 * no shared-contract changes and no importer changes.
 *
 * Covers: exact SENSEX index/FUTIDX/OPTIDX identity and provider-native mapping
 * assertions; scope-filter enforcement (BANKEX, SENSEX50, BSE stock and other
 * unsupported BSE derivatives excluded, no broadening); monthly-only SENSEX
 * futures expiry discovery; missing/ambiguous/mismatched/unverifiable mapping
 * handling; honest UNKNOWN derivative paths and gaps; expired-contract
 * addressability; no full-BSE-coverage claim; BSE preflight caveat.
 */
import { describe, expect, test } from "bun:test";
import type {
  CanonicalInstrument,
  ProviderId,
  ProviderInstrumentMapping
} from "../../packages/contracts/src/index";
import {
  buildFyersImport,
  buildUpstoxImport,
  computeIdentityKey
} from "../../packages/market-core/src/index";
import type { CatalogRepository } from "../../packages/market-core/src/index";
import {
  BSE_PREFLIGHT_CAVEAT,
  FYERS_SENSEX_INDEX_SYMBOL,
  SENSEX_COVERAGE_SCOPE_STATEMENT,
  verifySensexCoverage
} from "../../apps/api/src/sensex-coverage";

const TODAY = "2026-12-01";
const INDEX_KEY = "BSE_INDEX|SENSEX";
const INDEX_FY = "BSE:SENSEX-INDEX";
const INDEX_FY_TOKEN = "101000000020002";

// --- Fixture builders (identity keys are computed, never hand-invented) ---

function canonicalId(identityKey: string): string {
  return `cat:${identityKey}`;
}

function makeIndex(symbol = "SENSEX"): CanonicalInstrument {
  const securityId = symbol === "SENSEX"
    ? "9998"
    : String(9000 + [...symbol].reduce((sum, ch) => sum + ch.charCodeAt(0), 0));
  // F1a: INDEX identity is symbol-based (importers pass canonicalSymbol as
  // the identity basis); the stored stableIdentifier remains the provider
  // token. computeIdentityKeyFromInstrument recomputes from the symbol, so
  // identityStable stays true for this importer-shaped fixture.
  const identityKey = computeIdentityKey({
    exchange: "BSE",
    segment: "INDEX",
    instrumentCategory: "INDEX",
    canonicalSymbol: symbol,
    exchangeSecurityId: securityId,
    stableIdentifier: symbol
  });
  return {
    canonicalId: canonicalId(identityKey),
    identityKey,
    identityVersion: 1,
    exchange: "BSE",
    segment: "INDEX",
    marketType: "INDEX",
    instrumentCategory: "INDEX",
    canonicalSymbol: symbol,
    displayName: symbol,
    exchangeSecurityId: securityId,
    stableIdentifier: `BSE_INDEX|${symbol}`,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE",
    sourceMeta: {
      instrument_key: `BSE_INDEX|${symbol}`,
      symTicker: `BSE:${symbol}-INDEX`,
      fyToken: symbol === "SENSEX" ? INDEX_FY_TOKEN : "101000000099997"
    }
  };
}

function makeFuture(
  underlyingCanonicalId: string,
  expiryDate: string,
  native: { up: string; fy: string; fyToken: string },
  symbol = "SENSEX",
  lotSize = 20
): CanonicalInstrument {
  const identityKey = computeIdentityKey({
    exchange: "BSE",
    segment: "FO",
    instrumentCategory: "INDEX_FUTURE",
    canonicalSymbol: symbol,
    derivative: { underlyingCanonicalId, expiryDate }
  });
  return {
    canonicalId: canonicalId(identityKey),
    identityKey,
    identityVersion: 1,
    exchange: "BSE",
    segment: "FO",
    marketType: "DERIVATIVE",
    instrumentCategory: "INDEX_FUTURE",
    canonicalSymbol: symbol,
    displayName: `${symbol} ${expiryDate} FUT`,
    underlyingCanonicalId,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE",
    derivative: { underlyingCanonicalId, expiryDate, lotSize, tickSize: 0.05, contractSource: "FIXTURE" },
    sourceMeta: {
      instrument_key: native.up,
      symTicker: native.fy,
      fyToken: native.fyToken,
      instrument_type: "FUTIDX"
    }
  };
}

function makeOption(
  underlyingCanonicalId: string,
  expiryDate: string,
  strike: number,
  optionType: "CE" | "PE",
  native: { up: string; fy: string; fyToken: string },
  symbol = "SENSEX"
): CanonicalInstrument {
  const identityKey = computeIdentityKey({
    exchange: "BSE",
    segment: "FO",
    instrumentCategory: "INDEX_OPTION",
    canonicalSymbol: symbol,
    derivative: { underlyingCanonicalId, expiryDate, strike, optionType }
  });
  return {
    canonicalId: canonicalId(identityKey),
    identityKey,
    identityVersion: 1,
    exchange: "BSE",
    segment: "FO",
    marketType: "DERIVATIVE",
    instrumentCategory: "INDEX_OPTION",
    canonicalSymbol: symbol,
    displayName: `${symbol} ${expiryDate} ${strike} ${optionType}`,
    underlyingCanonicalId,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE",
    derivative: { underlyingCanonicalId, expiryDate, strike, optionType, lotSize: 20, tickSize: 0.05, contractSource: "FIXTURE" },
    sourceMeta: {
      instrument_key: native.up,
      symTicker: native.fy,
      fyToken: native.fyToken,
      instrument_type: "OPTIDX"
    }
  };
}

function makeMapping(
  provider: ProviderId,
  nativeIdentifier: string,
  instrument: CanonicalInstrument,
  overrides: { status?: "ACTIVE" | "INACTIVE"; sourceMeta?: Record<string, unknown> } = {}
): ProviderInstrumentMapping {
  const meta = overrides.sourceMeta ?? {
    instrument_key: instrument.sourceMeta?.instrument_key ?? null,
    symTicker: instrument.sourceMeta?.symTicker ?? null,
    fyToken: instrument.sourceMeta?.fyToken ?? null
  };
  return {
    provider,
    nativeIdentifier,
    canonicalId: instrument.canonicalId,
    exchange: "BSE",
    segment: instrument.segment,
    nativeSymbol: instrument.canonicalSymbol,
    status: overrides.status ?? "ACTIVE",
    sourceMeta: meta
  };
}

interface Fixture {
  instruments: CanonicalInstrument[];
  mappings: ProviderInstrumentMapping[];
}

/** Standard SENSEX fixture: index, 3 monthly futures, 1 expired future, 2 options. */
function sensexFixture(): Fixture {
  const index = makeIndex();
  const id = index.canonicalId;
  const instruments: CanonicalInstrument[] = [
    index,
    makeFuture(id, "2026-12-31", { up: "BSE_FO|SENSEX-FUT-DEC", fy: "BSE:SENSEX31DECFUT", fyToken: "101126122958874" }),
    makeFuture(id, "2027-01-28", { up: "BSE_FO|SENSEX-FUT-JAN", fy: "BSE:SENSEX28JAN27FUT", fyToken: "101126122958875" }, "SENSEX", 25),
    makeFuture(id, "2027-02-25", { up: "BSE_FO|SENSEX-FUT-FEB", fy: "BSE:SENSEX25FEB27FUT", fyToken: "101126122958877" }, "SENSEX", 25),
    makeFuture(id, "2026-11-26", { up: "BSE_FO|SENSEX-FUT-NOV", fy: "BSE:SENSEX26NOV26FUT", fyToken: "101126122958873" }),
    makeOption(id, "2026-12-31", 80000, "CE", { up: "BSE_FO|SENSEX-CE-DEC", fy: "BSE:SENSEX31DEC80000CE", fyToken: "1011270223158601" }),
    makeOption(id, "2026-12-24", 79000, "PE", { up: "BSE_FO|SENSEX-PE-DEC-W", fy: "BSE:SENSEX24DEC79000PE", fyToken: "1011270223158602" })
  ];
  const mappings: ProviderInstrumentMapping[] = [];
  for (const instrument of instruments) {
    const up = instrument.sourceMeta?.instrument_key;
    const fy = instrument.sourceMeta?.symTicker;
    if (typeof up === "string") mappings.push(makeMapping("UPSTOX", up, instrument));
    if (typeof fy === "string") mappings.push(makeMapping("FYERS", fy, instrument));
  }
  return { instruments, mappings };
}

class FakeCatalog {
  constructor(
    readonly instruments: CanonicalInstrument[] = [],
    readonly mappings: ProviderInstrumentMapping[] = []
  ) {}
  async listInstruments(): Promise<CanonicalInstrument[]> { return [...this.instruments]; }
  async listMappingsByCanonicalId(canonicalId: string): Promise<ProviderInstrumentMapping[]> {
    return this.mappings.filter((m) => m.canonicalId === canonicalId && !m.validTo);
  }
  asRepository(): CatalogRepository { return this as unknown as CatalogRepository; }
}

function verify(fixture: Fixture, today = TODAY) {
  return verifySensexCoverage(new FakeCatalog(fixture.instruments, fixture.mappings).asRepository(), { today });
}

// --- Tests ---

describe("WP5H SENSEX coverage — exact identity and mappings", () => {
  test("SENSEX index, FUTIDX and OPTIDX have stable identity and exact UPSTOX/FYERS mappings", async () => {
    const report = await verify(sensexFixture());

    expect(report.index).not.toBeNull();
    expect(report.index?.canonicalSymbol).toBe("SENSEX");
    expect(report.index?.exchange).toBe("BSE");
    expect(report.index?.canonicalId).toBe(`cat:${report.index?.identityKey}`);
    expect(report.index?.identityStable).toBe(true);
    expect(report.index?.canonicalIdStable).toBe(true);
    expect(report.futures.length).toBe(4);
    expect(report.options.length).toBe(2);
    for (const evidence of [report.index!, ...report.futures, ...report.options]) {
      expect(evidence.identityStable).toBe(true);
      expect(evidence.canonicalIdStable).toBe(true);
      expect(evidence.exchange).toBe("BSE");
      expect(evidence.canonicalSymbol).toBe("SENSEX");
      expect(evidence.mappings.length).toBe(2);
      for (const mapping of evidence.mappings) expect(mapping.state).toBe("EXACT");
    }

    const indexUp = report.index!.mappings.find((m) => m.provider === "UPSTOX")!;
    const indexFy = report.index!.mappings.find((m) => m.provider === "FYERS")!;
    expect(indexUp.nativeIdentifier).toBe(INDEX_KEY);
    expect(indexUp.expectedNativeIdentifier).toBe(INDEX_KEY);
    expect(indexFy.nativeIdentifier).toBe(FYERS_SENSEX_INDEX_SYMBOL);
    expect(indexFy.fyToken).toBe(INDEX_FY_TOKEN);
    expect(indexFy.expectedFyToken).toBe(INDEX_FY_TOKEN);

    const future = report.futures.find((e) => e.expiryDate === "2026-12-31")!;
    expect(future.mappings.find((m) => m.provider === "UPSTOX")?.nativeIdentifier).toBe("BSE_FO|SENSEX-FUT-DEC");
    expect(future.mappings.find((m) => m.provider === "FYERS")?.nativeIdentifier).toBe("BSE:SENSEX31DECFUT");
    expect(future.mappings.find((m) => m.provider === "FYERS")?.fyToken).toBe("101126122958874");
    expect(future.lotSize).toBe(20);
    expect(future.tickSize).toBe(0.05);

    const option = report.options.find((e) => e.expiryDate === "2026-12-31")!;
    expect(option.optionType).toBe("CE");
    expect(option.strike).toBe(80000);
    expect(option.mappings.find((m) => m.provider === "UPSTOX")?.nativeIdentifier).toBe("BSE_FO|SENSEX-CE-DEC");
    expect(option.mappings.find((m) => m.provider === "FYERS")?.fyToken).toBe("1011270223158601");

    expect(report.paths.every((p) => p.state === "VERIFIED_FROM_CATALOGUE")).toBe(true);
    expect(report.gaps.filter((g) => g.includes("MISSING") || g.includes("AMBIGUOUS") || g.includes("MISMATCH"))).toEqual([]);
  });

  test("expired SENSEX contracts remain addressable for history", async () => {
    const report = await verify(sensexFixture());
    const nov = report.futures.find((e) => e.expiryDate === "2026-11-26");
    expect(nov).toBeDefined();
    expect(nov?.isExpired).toBe(true);
    expect(report.expired.some((e) => e.expiryDate === "2026-11-26")).toBe(true);
    expect(report.expired[0]?.note).toContain("expiry-date historical flow");
  });
});

describe("WP5H SENSEX coverage — product boundary", () => {
  test("BANKEX, SENSEX50, BSE stock and other unsupported BSE derivatives are excluded without broadening", async () => {
    const baseline = await verify(sensexFixture());
    const fixture = sensexFixture();
    const sensexId = fixture.instruments[0]!.canonicalId;

    const bankexIndex = makeIndex("BANKEX");
    const sensex50Index = makeIndex("SENSEX50");
    const equity = makeIndex("TCS"); // stand-in underlying for a BSE stock derivative
    equity.instrumentCategory = "EQUITY";
    equity.marketType = "CASH";
    equity.segment = "CASH";

    const bankexFuture = makeFuture(bankexIndex.canonicalId, "2026-12-31", { up: "BSE_FO|BANKEX-FUT", fy: "BSE:BANKEX31DECFUT", fyToken: "9001" }, "BANKEX");
    const sensex50Option = makeOption(sensex50Index.canonicalId, "2026-12-31", 20000, "CE", { up: "BSE_FO|SENSEX50-CE", fy: "BSE:SENSEX5020000CE", fyToken: "9002" }, "SENSEX50");
    const stockOption = makeOption(equity.canonicalId, "2026-12-31", 4000, "CE", { up: "BSE_FO|TCS-CE", fy: "BSE:TCS31DEC4000CE", fyToken: "9003" }, "TCS");
    stockOption.instrumentCategory = "STOCK_OPTION";
    stockOption.derivative = { ...stockOption.derivative!, optionType: "CE", strike: 4000, underlyingCanonicalId: equity.canonicalId, expiryDate: "2026-12-31" };
    // A mislabeled BANKEX derivative that points at the SENSEX underlying must
    // still be excluded: both the symbol AND the underlying must be SENSEX.
    const mislabeled = makeFuture(sensexId, "2026-10-29", { up: "BSE_FO|BANKEX-MISLABELED", fy: "BSE:BANKEX-MISLABELED", fyToken: "9004" }, "BANKEX");

    fixture.instruments.push(bankexIndex, sensex50Index, equity, bankexFuture, sensex50Option, stockOption, mislabeled);

    const report = await verify(fixture);
    const reasons = new Map(report.excluded.map((e) => [e.canonicalId, e.reason]));
    expect(reasons.get(bankexIndex.canonicalId)).toBe("BANKEX_OUT_OF_SCOPE");
    expect(reasons.get(bankexFuture.canonicalId)).toBe("BANKEX_OUT_OF_SCOPE");
    expect(reasons.get(sensex50Index.canonicalId)).toBe("SENSEX50_OUT_OF_SCOPE");
    expect(reasons.get(sensex50Option.canonicalId)).toBe("SENSEX50_OUT_OF_SCOPE");
    expect(reasons.get(stockOption.canonicalId)).toBe("BSE_STOCK_DERIVATIVE_OUT_OF_SCOPE");
    expect(reasons.get(mislabeled.canonicalId)).toBe("BANKEX_OUT_OF_SCOPE");

    const inScopeIds = new Set([report.index!.canonicalId, ...report.futures.map((e) => e.canonicalId), ...report.options.map((e) => e.canonicalId)]);
    for (const excluded of report.excluded) expect(inScopeIds.has(excluded.canonicalId)).toBe(false);
    expect(report.futures.length).toBe(baseline.futures.length);
    expect(report.options.length).toBe(baseline.options.length);
    expect(report.coverage.reduce((sum, row) => sum + row.instruments, 0)).toBe(
      baseline.coverage.reduce((sum, row) => sum + row.instruments, 0)
    );
    expect(report.scope.fullBseCoverageClaimed).toBe(false);
  });

  test("an unsupported BSE derivative with an unknown underlying is excluded honestly", async () => {
    const fixture = sensexFixture();
    const unknown = makeFuture("cat:unknown-underlying", "2026-12-31", { up: "BSE_FO|UNKNOWN-FUT", fy: "BSE:UNKNOWNFUT", fyToken: "9005" }, "UNKNOWNIDX");
    fixture.instruments.push(unknown);
    const report = await verify(fixture);
    expect(report.excluded.find((e) => e.canonicalId === unknown.canonicalId)?.reason).toBe("UNSUPPORTED_BSE_DERIVATIVE_OUT_OF_SCOPE");
    expect(report.futures.some((e) => e.canonicalId === unknown.canonicalId)).toBe(false);
  });
});

describe("WP5H SENSEX coverage — expiry discovery", () => {
  test("monthly-only SENSEX futures are discovered from source expiries; options cycle is not conflated", async () => {
    const report = await verify(sensexFixture());
    expect(report.futuresCycle.discoveredExpiries).toEqual(["2026-11-26", "2026-12-31", "2027-01-28", "2027-02-25"]);
    expect(report.futuresCycle.weeklyViolations).toEqual([]);
    expect(report.futuresCycle.state).toBe("VERIFIED_FROM_CATALOGUE");
    expect(report.futuresCycle.expected).toContain("no weekly index futures");
    expect(report.optionsCycle.discoveredExpiryCount).toBe(2);
    expect(report.optionsCycle.classificationState).toBe("UNKNOWN_UNVERIFIED");
    expect(report.optionsCycle.expected).toContain("8 semi-annual");
  });

  test("a weekly SENSEX future is flagged out of scope and never treated as a monthly contract", async () => {
    const fixture = sensexFixture();
    const weekly = makeFuture(fixture.instruments[0]!.canonicalId, "2026-12-24", { up: "BSE_FO|SENSEX-FUT-WEEKLY", fy: "BSE:SENSEX24DECFUT", fyToken: "9006" });
    fixture.instruments.push(weekly);
    const report = await verify(fixture);
    expect(report.futuresCycle.weeklyViolations).toContain("2026-12-24");
    expect(report.futuresCycle.state).toBe("UNKNOWN_UNVERIFIED");
    expect(report.gaps).toContain("WEEKLY_SENSEX_FUTURE_OUT_OF_SCOPE");
  });
});

describe("WP5H SENSEX coverage — missing and ambiguous mappings", () => {
  test("a missing ACTIVE mapping is reported as a gap, not silently filled", async () => {
    const fixture = sensexFixture();
    const future = fixture.instruments.find((i) => i.sourceMeta?.instrument_key === "BSE_FO|SENSEX-FUT-DEC")!;
    fixture.mappings = fixture.mappings.filter((m) => !(m.canonicalId === future.canonicalId && m.provider === "UPSTOX"));
    const report = await verify(fixture);
    const evidence = report.futures.find((e) => e.canonicalId === future.canonicalId)!;
    const up = evidence.mappings.find((m) => m.provider === "UPSTOX")!;
    expect(up.state).toBe("MISSING");
    expect(up.nativeIdentifier).toBeNull();
    expect(report.gaps.some((g) => g.includes("MISSING"))).toBe(true);
    expect(report.paths.find((p) => p.id === "UPSTOX_BSE_KEYS")?.state).toBe("UNKNOWN_UNVERIFIED");
  });

  test("two distinct ACTIVE mappings are AMBIGUOUS and no winner is chosen", async () => {
    const fixture = sensexFixture();
    const index = fixture.instruments[0]!;
    fixture.mappings.push(makeMapping("UPSTOX", "BSE_INDEX|SENSEX-DUPLICATE", index));
    const report = await verify(fixture);
    const up = report.index!.mappings.find((m) => m.provider === "UPSTOX")!;
    expect(up.state).toBe("AMBIGUOUS");
    expect(up.nativeIdentifier).toBeNull();
    expect(up.candidates).toEqual(["BSE_INDEX|SENSEX", "BSE_INDEX|SENSEX-DUPLICATE"]);
    expect(report.gaps.some((g) => g.includes("AMBIGUOUS"))).toBe(true);
  });

  test("A8: closed mapping (validTo set) not selected - reported as MISSING", async () => {
    const fixture = sensexFixture();
    const future = fixture.instruments.find((i) => i.sourceMeta?.instrument_key === "BSE_FO|SENSEX-FUT-DEC")!;
    // mark the UPSTOX mapping as closed
    const m = fixture.mappings.find((m) => m.canonicalId === future.canonicalId && m.provider === "UPSTOX")!;
    (m as any).validTo = "2026-01-02T00:00:00.000Z";
    const report = await verify(fixture);
    const evidence = report.futures.find((e) => e.canonicalId === future.canonicalId)!;
    const up = evidence.mappings.find((m) => m.provider === "UPSTOX")!;
    expect(up.state).toBe("MISSING");
    expect(report.gaps.some((g) => g.includes("MISSING"))).toBe(true);
  });

  test("a mismatched native identifier and absent source metadata are not claimed as exact", async () => {
    const fixture = sensexFixture();
    const index = fixture.instruments[0]!;
    fixture.mappings = fixture.mappings.filter((m) => !(m.canonicalId === index.canonicalId && m.provider === "UPSTOX"));
    fixture.mappings.push(makeMapping("UPSTOX", "BSE_INDEX|WRONG", index));
    const mismatch = await verify(fixture);
    expect(mismatch.index!.mappings.find((m) => m.provider === "UPSTOX")?.state).toBe("MISMATCH");

    const noMeta = sensexFixture();
    const future = noMeta.instruments.find((i) => i.sourceMeta?.instrument_key === "BSE_FO|SENSEX-FUT-DEC")!;
    future.sourceMeta = { symTicker: future.sourceMeta?.symTicker ?? null, fyToken: future.sourceMeta?.fyToken ?? null };
    const report = await verify(noMeta);
    expect(report.futures.find((e) => e.canonicalId === future.canonicalId)!.mappings.find((m) => m.provider === "UPSTOX")?.state).toBe("UNVERIFIABLE");
  });

  test("an INACTIVE mapping does not satisfy exactness", async () => {
    const fixture = sensexFixture();
    const index = fixture.instruments[0]!;
    fixture.mappings = fixture.mappings.filter((m) => !(m.canonicalId === index.canonicalId && m.provider === "FYERS"));
    fixture.mappings.push(makeMapping("FYERS", INDEX_FY, index, { status: "INACTIVE" }));
    const report = await verify(fixture);
    expect(report.index!.mappings.find((m) => m.provider === "FYERS")?.state).toBe("MISSING");
    expect(report.paths.find((p) => p.id === "FYERS_BSE_SENSEX_FUTURES_CHAIN")?.state).toBe("UNKNOWN_UNVERIFIED");
  });

  test("a FYERS mapping with valid symbol but no fyToken metadata is EXACT_SYMBOL_ONLY, not counted as exact, and does not verify FYERS_BSE_OPTION_CHAIN", async () => {
    const fixture = sensexFixture();
    const option = fixture.instruments.find(
      (i) => i.instrumentCategory === "INDEX_OPTION" && i.sourceMeta?.instrument_key === "BSE_FO|SENSEX-CE-DEC"
    )!;
    // Keep symTicker/nativeIdentifier valid, but remove fyToken from both the
    // instrument source metadata and the FYERS mapping metadata so exactness
    // cannot be proven beyond the symbol.
    option.sourceMeta = {
      ...option.sourceMeta,
      fyToken: null
    };
    fixture.mappings = fixture.mappings.map((m) => {
      if (m.canonicalId === option.canonicalId && m.provider === "FYERS") {
        return {
          ...m,
          sourceMeta: {
            ...m.sourceMeta,
            fyToken: null
          }
        };
      }
      return m;
    });

    const report = await verify(fixture);
    const evidence = report.options.find((e) => e.canonicalId === option.canonicalId)!;
    const fyers = evidence.mappings.find((m) => m.provider === "FYERS")!;

    expect(fyers.state).toBe("EXACT_SYMBOL_ONLY");
    expect(fyers.nativeIdentifier).toBe("BSE:SENSEX31DEC80000CE");
    expect(fyers.expectedNativeIdentifier).toBe("BSE:SENSEX31DEC80000CE");
    expect(fyers.fyToken).toBeNull();
    expect(fyers.expectedFyToken).toBeNull();

    const fyersOptionRow = report.coverage.find(
      (r) => r.provider === "FYERS" && r.segment === "INDEX_OPTION"
    )!;
    expect(fyersOptionRow.exactMappings).toBe(fyersOptionRow.instruments - 1);
    expect(fyersOptionRow.gaps).toContain(`INDEX_OPTION:${option.canonicalId}:EXACT_SYMBOL_ONLY`);

    // The other option still has exact FYERS fyToken, so the path may remain
    // verified on that basis; this instrument alone must not be counted as exact.
    const exactFyersOptions = report.options.filter((e) => {
      const m = e.mappings.find((mm) => mm.provider === "FYERS");
      return m?.state === "EXACT" && m.fyToken !== null;
    });
    expect(exactFyersOptions.length).toBe(1);
    expect(exactFyersOptions[0]?.canonicalId).not.toBe(option.canonicalId);

    // With no exact FYERS option fyToken evidence at all, the path must not be VERIFIED.
    const noExactFixture = sensexFixture();
    for (const instrument of noExactFixture.instruments) {
      if (instrument.instrumentCategory !== "INDEX_OPTION") continue;
      instrument.sourceMeta = { ...instrument.sourceMeta, fyToken: null };
    }
    noExactFixture.mappings = noExactFixture.mappings.map((m) => {
      const instrument = noExactFixture.instruments.find((i) => i.canonicalId === m.canonicalId);
      if (m.provider === "FYERS" && instrument?.instrumentCategory === "INDEX_OPTION") {
        return { ...m, sourceMeta: { ...m.sourceMeta, fyToken: null } };
      }
      return m;
    });
    const noExactReport = await verify(noExactFixture);
    for (const opt of noExactReport.options) {
      expect(opt.mappings.find((m) => m.provider === "FYERS")?.state).toBe("EXACT_SYMBOL_ONLY");
    }
    expect(noExactReport.paths.find((p) => p.id === "FYERS_BSE_OPTION_CHAIN")?.state).toBe("UNKNOWN_UNVERIFIED");
  });
});

describe("WP5H SENSEX coverage — honest gaps and bounded claim", () => {
  test("unverifiable paths are UNKNOWN with explicit no-live-verification notes", async () => {
    const fixture = sensexFixture();
    fixture.mappings = fixture.mappings.filter((m) => m.provider !== "FYERS");
    const report = await verify(fixture);
    for (const path of report.paths) {
      if (path.id === "UPSTOX_BSE_KEYS") continue;
      expect(path.state).toBe("UNKNOWN_UNVERIFIED");
      expect(path.note).toContain("NOT verified offline");
    }
    expect(report.gaps).toContain("PATH_UNVERIFIED:FYERS_BSE_SENSEX_FUTURES_CHAIN");
    expect(report.gaps).toContain("PATH_UNVERIFIED:FYERS_BSE_OPTION_CHAIN");
  });

  test("an empty catalogue yields honest gaps, no full-BSE claim and the BSE preflight caveat", async () => {
    const report = await verify({ instruments: [], mappings: [] });
    expect(report.index).toBeNull();
    expect(report.futures).toEqual([]);
    expect(report.options).toEqual([]);
    expect(report.gaps).toContain("NO_SENSEX_INDEX_IN_CATALOGUE");
    expect(report.gaps).toContain("NO_SENSEX_FUTIDX_IN_CATALOGUE");
    expect(report.gaps).toContain("NO_SENSEX_OPTIDX_IN_CATALOGUE");
    expect(report.futuresCycle.state).toBe("UNKNOWN_UNVERIFIED");
    expect(report.paths.every((p) => p.state === "UNKNOWN_UNVERIFIED")).toBe(true);
    expect(report.scope.claim).toBe("BOUNDED_SENSEX_ONLY");
    expect(report.scope.fullBseCoverageClaimed).toBe(false);
    expect(report.scope.statement).toBe(SENSEX_COVERAGE_SCOPE_STATEMENT);
    expect(report.scope.statement).toContain("NOT full BSE coverage");
    expect(report.bsePreflightCaveat).toBe(BSE_PREFLIGHT_CAVEAT);
    expect(report.bsePreflightCaveat).toContain("20260930-58");
    expect(report.bsePreflightCaveat).toContain("UNVERIFIED");
  });

  test("per-provider/segment coverage rows are bounded to SENSEX and report gaps", async () => {
    const report = await verify(sensexFixture());
    expect(report.coverage.length).toBe(6);
    for (const row of report.coverage) {
      expect(["UPSTOX", "FYERS"]).toContain(row.provider);
      expect(["INDEX", "INDEX_FUTURE", "INDEX_OPTION"]).toContain(row.segment);
      expect(row.exactMappings).toBe(row.instruments);
      expect(row.gaps).toEqual([]);
    }
    expect(report.coverage.find((r) => r.provider === "UPSTOX" && r.segment === "INDEX")?.instruments).toBe(1);
    expect(report.coverage.find((r) => r.provider === "FYERS" && r.segment === "INDEX_FUTURE")?.instruments).toBe(4);
  });

  test("invalid date input fails closed", async () => {
    await expect(
      verifySensexCoverage(new FakeCatalog().asRepository(), { today: "not-a-date" })
    ).rejects.toThrow("SENSEX_COVERAGE_INVALID_DATE");
  });
});

describe("WP5H SENSEX coverage — two-provider canonical IDs (Blocker 1 regression)", () => {
  // WP2: index identity is symbol-based, so both providers now resolve to ONE
  // shared SENSEX canonical ID (previously distinct token-based IDs).
  test("real importers produce one shared SENSEX index ID; derivatives for both providers stay in scope", async () => {
    const OPTS = { now: "2026-11-24T10:00:00.000Z", sourceVersion: "wp5h-regression" };

    const upstoxRows = [
      {
        segment: "BSE_INDEX",
        name: "SENSEX",
        exchange: "BSE",
        instrument_type: "INDEX",
        instrument_key: "BSE_INDEX|SENSEX",
        exchange_token: "9998",
        tick_size: 5,
        trading_symbol: "SENSEX",
        short_name: "SENSEX"
      },
      {
        segment: "BSE_FO",
        name: "SENSEX",
        exchange: "BSE",
        instrument_type: "FUT",
        instrument_key: "BSE_FO|SENSEX-FUT-DEC",
        underlying_key: "BSE_INDEX|SENSEX",
        underlying_type: "INDEX",
        expiry: "2026-12-31T15:00:00+05:30",
        lot_size: 20,
        tick_size: 5,
        freeze_quantity: 3000,
        trading_symbol: "SENSEX31DECFUT",
        exchange_token: "888"
      },
      {
        segment: "BSE_FO",
        name: "SENSEX",
        exchange: "BSE",
        instrument_type: "OPTIDX",
        option_type: "PE",
        instrument_key: "BSE_FO|SENSEX-PE-DEC",
        underlying_key: "BSE_INDEX|SENSEX",
        underlying_type: "INDEX",
        expiry: "2026-12-31T15:00:00+05:30",
        strike_price: 80000,
        lot_size: 20,
        tick_size: 5,
        freeze_quantity: 3000,
        trading_symbol: "SENSEX31DEC80000PE",
        exchange_token: "444"
      }
    ];

    const fyersFiles = {
      BSE_CM: {
        "BSE:SENSEX-INDEX": {
          fyToken: "101000000020002",
          exToken: 20002,
          exSymbol: "SENSEX",
          exSeries: "XX",
          exInstType: 10,
          symTicker: "BSE:SENSEX-INDEX",
          exchangeName: "BSE",
          optType: "XX",
          isin: "",
          tradeStatus: 1,
          lastUpdate: "2026-11-23",
          symDetails: "SENSEX"
        }
      },
      BSE_FO: {
        "BSE:SENSEX31DECFUT": {
          fyToken: "101126122958874",
          exToken: 58874,
          exSymbol: "SENSEX",
          symTicker: "BSE:SENSEX31DECFUT",
          exchangeName: "BSE",
          optType: "XX",
          underSym: "SENSEX",
          underFyTok: "101000000020002",
          expiryDate: "1798692000",
          strikePrice: -1,
          minLotSize: 20,
          tickSize: 0.05,
          tradeStatus: 1,
          lastUpdate: "2026-11-23",
          symDetails: "31 Dec 26 FUT"
        },
        "BSE:SENSEX31DEC80000PE": {
          fyToken: "1011270223158601",
          exToken: 158601,
          exSymbol: "SENSEX",
          symTicker: "BSE:SENSEX31DEC80000PE",
          exchangeName: "BSE",
          optType: "PE",
          underSym: "SENSEX",
          underFyTok: "101000000020002",
          expiryDate: "1798692000",
          strikePrice: 80000,
          minLotSize: 20,
          tickSize: 0.05,
          tradeStatus: 1,
          lastUpdate: "2026-11-23",
          symDetails: "31 Dec 26 80000 PE"
        }
      }
    } as const;

    const up = buildUpstoxImport(upstoxRows, OPTS);
    const fy = buildFyersImport(fyersFiles as any, OPTS);

    const instruments = [...up.batch.instruments, ...fy.batch.instruments];
    const mappings = [...up.batch.mappings, ...fy.batch.mappings];
    const report = await verifySensexCoverage(
      new FakeCatalog(instruments, mappings).asRepository(),
      { today: "2026-12-01" }
    );

    const indexIds = report.indexes.map((i) => i.canonicalId);
    // WP2: one entry per provider, but a single shared symbol-based identity.
    expect(indexIds.length).toBe(2);
    expect(new Set(indexIds).size).toBe(1);

    // Both providers' derivatives must be in scope, not excluded. The report
    // lists one entry per provider, but identical contracts now share one
    // canonical derivative ID (symbol-based underlying identity).
    expect(report.futures.length).toBe(2);
    expect(new Set(report.futures.map((f) => f.canonicalId)).size).toBe(1);
    expect(report.options.length).toBe(2);
    expect(new Set(report.options.map((o) => o.canonicalId)).size).toBe(1);
    expect(report.excluded).toEqual([]);
    expect(report.gaps).not.toContain("NO_SENSEX_FUTIDX_IN_CATALOGUE");
    expect(report.gaps).not.toContain("NO_SENSEX_OPTIDX_IN_CATALOGUE");
    expect(report.gaps).not.toContain("AMBIGUOUS_SENSEX_INDEX");

    const upstoxFut = report.futures.find((e) =>
      e.mappings.some((m) => m.provider === "UPSTOX" && m.state === "EXACT")
    );
    const fyersFut = report.futures.find((e) =>
      e.mappings.some((m) => m.provider === "FYERS" && m.state === "EXACT")
    );
    expect(upstoxFut).toBeDefined();
    expect(fyersFut).toBeDefined();
    // WP2: same contract from both providers is one canonical derivative.
    expect(upstoxFut?.canonicalId).toBe(fyersFut?.canonicalId);

    const upstoxOpt = report.options.find((e) =>
      e.mappings.some((m) => m.provider === "UPSTOX" && m.state === "EXACT")
    );
    const fyersOpt = report.options.find((e) =>
      e.mappings.some((m) => m.provider === "FYERS" && m.state === "EXACT")
    );
    expect(upstoxOpt).toBeDefined();
    expect(fyersOpt).toBeDefined();
  });
});

/**
 * WP5I — futures catalogue import (plan §7.9, row 9).
 *
 * Deterministic, offline-only tests over sanitized master rows. No credentials,
 * no live provider calls, no production composition changes. Covers:
 *  - Upstox live JSON `FUT` (legacy `FUTIDX`/`FUTSTK` accepted) and FYERS FO `XX` futures import with exact
 *    source-driven expiry/strike/lot/tick and canonical identity/mapping;
 *  - futures-only underlyings imported independently of option references;
 *  - coverage tuples + reconciliation scope extended with futures categories;
 *  - stale futures retirement without false option/cash/futures removals;
 *  - fail-closed invalid/ambiguous/duplicate/partial rows;
 *  - SENSEX monthly-only scope and per-expiry lot series;
 *  - unchanged option/cash behavior and accumulator/array parity.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SqliteCatalogRepository } from "../../packages/database/src/index";
import {
  CatalogSyncService,
  FYERS_COVERAGE,
  UPSTOX_COVERAGE,
  buildFyersImport,
  buildUpstoxImport,
  serializeProviderCoverageScope,
  validateCompleteImportReport
} from "../../packages/market-core/src/index";
import { FyersImportAccumulator } from "../../packages/market-core/src/sync/fyers-master";
import { UpstoxImportAccumulator } from "../../packages/market-core/src/sync/upstox-master";
import type { CatalogSyncBatch } from "../../packages/contracts/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = "2026-11-24T06:00:00.000Z";
const OPTS = { now: NOW, sourceVersion: "wp5i-fixture-v1", sourceObservedAt: NOW };
const FYERS_OPTS = { now: NOW, sourceVersion: "wp5i-fixture-v1" };

type Row = Record<string, unknown>;

/** Upstox BOD-shaped rows: options + futures + a futures-only underlying. */
function upstoxFuturesRows(): Row[] {
  return [
    {
      segment: "NSE_EQ", name: "RELIANCE INDUSTRIES LTD", exchange: "NSE", isin: "INE002A01018",
      instrument_type: "EQ", instrument_key: "NSE_EQ|INE002A01018", exchange_token: "2885",
      tick_size: 0.05, trading_symbol: "RELIANCE", short_name: "RELIANCE"
    },
    {
      segment: "NSE_INDEX", name: "NIFTY 50", exchange: "NSE", instrument_type: "INDEX",
      instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "9999", tick_size: 0.05,
      trading_symbol: "NIFTY 50", short_name: "NIFTY"
    },
    // Futures-only underlying: no option row references it.
    {
      segment: "NSE_EQ", name: "INFOSYS LTD", exchange: "NSE", isin: "INE009A01021",
      instrument_type: "EQ", instrument_key: "NSE_EQ|INE009A01021", exchange_token: "4085",
      tick_size: 0.05, trading_symbol: "INFY", short_name: "INFY"
    },
    {
      segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE",
      instrument_key: "NSE_FO|REL-CE-1", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQ",
      expiry: "2026-12-31T15:00:00+05:30", strike_price: 3000, lot_size: 250, tick_size: 0.05,
      freeze_quantity: 10000, trading_symbol: "RELIANCE31DEC3000CE", exchange_token: "111"
    },
    {
      segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "OPTIDX", option_type: "PE",
      instrument_key: "NSE_FO|NIFTY-PE-1", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX",
      expiry: "2026-12-31T15:00:00+05:30", strike_price: 25000, lot_size: 75, tick_size: 0.05,
      freeze_quantity: 5000, trading_symbol: "NIFTY31DEC25000PE", exchange_token: "222"
    },
    // FUT (underlying_type EQUITY) -> STOCK_FUTURE. Lot/tick are per-row source values, not constants.
    {
      segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "FUT",
      instrument_key: "NSE_FO|REL-FUT-DEC", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQUITY",
      expiry: "2026-12-31T15:00:00+05:30", lot_size: 250, tick_size: 0.05,
      freeze_quantity: 10000, trading_symbol: "RELIANCE31DECFUT", exchange_token: "555"
    },
    // FUT (underlying_type INDEX) -> INDEX_FUTURE.
    {
      segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "FUT",
      instrument_key: "NSE_FO|NIFTY-FUT-DEC", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX",
      expiry: "2026-12-31T15:00:00+05:30", lot_size: 75, tick_size: 0.05,
      freeze_quantity: 5000, trading_symbol: "NIFTY31DECFUT", exchange_token: "666"
    },
    // Futures-only underlying's future: INFY is imported because of this row.
    {
      segment: "NSE_FO", name: "INFOSYS", exchange: "NSE", instrument_type: "FUT",
      instrument_key: "NSE_FO|INFY-FUT-DEC", underlying_key: "NSE_EQ|INE009A01021", underlying_type: "EQUITY",
      expiry: "2026-12-31T15:00:00+05:30", lot_size: 200, tick_size: 0.05,
      freeze_quantity: 8000, trading_symbol: "INFY31DECFUT", exchange_token: "777"
    },
    {
      segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX",
      instrument_key: "BSE_INDEX|SENSEX", exchange_token: "9998", tick_size: 0.05,
      trading_symbol: "SENSEX", short_name: "SENSEX"
    },
    {
      segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE",
      instrument_key: "BSE_FO|SENSEX-PE-1", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX",
      expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 15, tick_size: 0.05,
      freeze_quantity: 3000, trading_symbol: "SENSEX31DEC80000PE", exchange_token: "444"
    },
    // SENSEX monthly futures: lot 20 for Nov-Dec 2026, 25 from Jan 2027.
    {
      segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "FUT",
      instrument_key: "BSE_FO|SENSEX-FUT-DEC", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX",
      expiry: "2026-12-31T15:00:00+05:30", lot_size: 20, tick_size: 0.05,
      freeze_quantity: 3000, trading_symbol: "SENSEX31DECFUT", exchange_token: "888"
    },
    {
      segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "FUT",
      instrument_key: "BSE_FO|SENSEX-FUT-JAN", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX",
      expiry: "2027-01-28T15:00:00+05:30", lot_size: 25, tick_size: 0.05,
      freeze_quantity: 3000, trading_symbol: "SENSEX28JAN27FUT", exchange_token: "889"
    },
    // Weekly SENSEX future (24 Dec 2026 is a Thursday but not the last one): out of scope.
    {
      segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "FUT",
      instrument_key: "BSE_FO|SENSEX-FUT-WEEKLY", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX",
      expiry: "2026-12-24T15:00:00+05:30", lot_size: 20, tick_size: 0.05,
      trading_symbol: "SENSEX24DECFUT", exchange_token: "890"
    }
  ];
}

/** FYERS Symbol Master-shaped files: options + XX futures + futures-only underlying. */
function fyersFuturesFiles(): Record<string, unknown> {
  return {
    NSE_FO: {
      "NSE:RELIANCE31DEC3000CE": {
        fyToken: "1011270223158568", exToken: 158568, exSymbol: "RELIANCE",
        symTicker: "NSE:RELIANCE31DEC3000CE", exchangeName: "NSE", optType: "CE",
        underSym: "RELIANCE", underFyTok: "101000000015982", expiryDate: "1798692000",
        strikePrice: 3000, minLotSize: 250, tickSize: 0.05, qtyFreeze: "10000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 3000 CE"
      },
      "NSE:NIFTY31DEC25000PE": {
        fyToken: "1011270223158569", exToken: 158569, exSymbol: "NIFTY",
        symTicker: "NSE:NIFTY31DEC25000PE", exchangeName: "NSE", optType: "PE",
        underSym: "NIFTY", underFyTok: "101000000026009", expiryDate: "1798692000",
        strikePrice: 25000, minLotSize: 75, tickSize: 0.05, qtyFreeze: "5000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 25000 PE"
      },
      "NSE:RELIANCE31DECFUT": {
        fyToken: "101126122958872", exToken: 58872, exSymbol: "RELIANCE",
        symTicker: "NSE:RELIANCE31DECFUT", exchangeName: "NSE", optType: "XX",
        underSym: "RELIANCE", underFyTok: "101000000015982", expiryDate: "1798692000",
        strikePrice: -1, minLotSize: 250, tickSize: 0.05, qtyFreeze: "10000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT"
      },
      "NSE:INFY31DECFUT": {
        fyToken: "101126122958873", exToken: 58873, exSymbol: "INFY",
        symTicker: "NSE:INFY31DECFUT", exchangeName: "NSE", optType: "XX",
        underSym: "INFY", underFyTok: "101000000015983", expiryDate: "1798692000",
        strikePrice: -1, minLotSize: 200, tickSize: 0.05, qtyFreeze: "8000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT"
      }
    },
    BSE_FO: {
      "BSE:SENSEX31DEC80000PE": {
        fyToken: "1011270223158601", exToken: 158601, exSymbol: "SENSEX",
        symTicker: "BSE:SENSEX31DEC80000PE", exchangeName: "BSE", optType: "PE",
        underSym: "SENSEX", underFyTok: "101000000020002", expiryDate: "1798692000",
        strikePrice: 80000, minLotSize: 15, tickSize: 0.05, qtyFreeze: "3000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 80000 PE"
      },
      "BSE:SENSEX31DECFUT": {
        fyToken: "101126122958874", exToken: 58874, exSymbol: "SENSEX",
        symTicker: "BSE:SENSEX31DECFUT", exchangeName: "BSE", optType: "XX",
        underSym: "SENSEX", underFyTok: "101000000020002", expiryDate: "1798692000",
        strikePrice: -1, minLotSize: 20, tickSize: 0.05, qtyFreeze: "3000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT"
      },
      "BSE:SENSEX28JAN27FUT": {
        fyToken: "101126122958875", exToken: 58875, exSymbol: "SENSEX",
        symTicker: "BSE:SENSEX28JAN27FUT", exchangeName: "BSE", optType: "XX",
        underSym: "SENSEX", underFyTok: "101000000020002", expiryDate: "1801111200",
        strikePrice: -1, minLotSize: 25, tickSize: 0.05, qtyFreeze: "3000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "28 Jan 27 FUT"
      },
      "BSE:SENSEX24DECFUT": {
        fyToken: "101126122958876", exToken: 58876, exSymbol: "SENSEX",
        symTicker: "BSE:SENSEX24DECFUT", exchangeName: "BSE", optType: "XX",
        underSym: "SENSEX", underFyTok: "101000000020002", expiryDate: "1798087200",
        strikePrice: -1, minLotSize: 20, tickSize: 0.05, qtyFreeze: "3000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "24 Dec 26 FUT"
      }
    },
    NSE_CM: {
      "NSE:RELIANCE-EQ": {
        fyToken: "101000000015982", exToken: 15982, exSymbol: "RELIANCE", exSeries: "EQ",
        symTicker: "NSE:RELIANCE-EQ", exchangeName: "NSE", optType: "XX", isin: "INE002A01018",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Reliance Industries Ltd"
      },
      "NSE:NIFTY50-INDEX": { exInstType: 10,
        fyToken: "101000000026009", exToken: 26009, exSymbol: "NIFTY", exSeries: "XX",
        symTicker: "NSE:NIFTY50-INDEX", exchangeName: "NSE", optType: "XX", isin: "",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "NIFTY 50"
      },
      "NSE:INFY-EQ": {
        fyToken: "101000000015983", exToken: 15983, exSymbol: "INFY", exSeries: "EQ",
        symTicker: "NSE:INFY-EQ", exchangeName: "NSE", optType: "XX", isin: "INE009A01021",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Infosys Ltd"
      }
    },
    BSE_CM: {
      "BSE:SENSEX-INDEX": { exInstType: 10,
        fyToken: "101000000020002", exToken: 20002, exSymbol: "SENSEX", exSeries: "XX",
        symTicker: "BSE:SENSEX-INDEX", exchangeName: "BSE", optType: "XX", isin: "",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "SENSEX"
      }
    }
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wp5i-futures-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  return { dir, handle, repo, sync: new CatalogSyncService(repo) };
}

describe("WP5I futures catalogue import", () => {
  test("Upstox FUT -> INDEX_FUTURE/STOCK_FUTURE (live JSON form) with exact source fields", () => {
    const { batch, reconciliation, report } = buildUpstoxImport(upstoxFuturesRows(), OPTS);
    expect(validateCompleteImportReport(report, "UPSTOX").ok).toBe(true);
    expect(report.inScopeOptions).toBe(3); // BSE stock option removed from fixture (out of product scope)
    expect(report.inScopeUnderlyings).toBe(4); // 3 option-referenced + INFY futures-only
    expect(batch.metadata?.counts).toMatchObject({ options: 3, futures: 5, underlyings: 4 });

    const relFut = batch.instruments.find((i) => i.canonicalSymbol === "RELIANCE" && i.instrumentCategory === "STOCK_FUTURE")!;
    expect(relFut).toMatchObject({
      exchange: "NSE", segment: "FO", marketType: "DERIVATIVE",
      instrumentCategory: "STOCK_FUTURE", tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE"
    });
    expect(relFut.derivative).toMatchObject({
      expiryDate: "2026-12-31", lotSize: 250, tickSize: 0.05, quantityFreeze: 10000,
      contractSource: "UPSTOX_BOD_MASTER", contractObservedAt: NOW
    });
    expect(relFut.derivative?.strike).toBeUndefined(); // no strike synthesised for a future
    expect(relFut.derivative?.optionType).toBeUndefined();
    expect(relFut.identityKey).toContain("|STOCK_FUTURE|");
    expect(relFut.identityKey).toContain("2026-12-31");

    const niftyFut = batch.instruments.find((i) => i.canonicalSymbol === "NIFTY 50" && i.instrumentCategory === "INDEX_FUTURE")!;
    expect(niftyFut.instrumentCategory).toBe("INDEX_FUTURE");
    expect(niftyFut.derivative).toMatchObject({ expiryDate: "2026-12-31", lotSize: 75, tickSize: 0.05 });
    expect(niftyFut.derivative?.underlyingCanonicalId).toBe(
      batch.instruments.find((i) => i.instrumentCategory === "INDEX" && i.canonicalSymbol === "NIFTY 50")!.canonicalId
    );

    const futMap = batch.mappings.find((m) => m.nativeIdentifier === "NSE_FO|REL-FUT-DEC")!;
    expect(futMap).toMatchObject({
      provider: "UPSTOX", exchange: "NSE", segment: "NSE_FO", status: "ACTIVE",
      nativeSymbol: "RELIANCE31DECFUT", nativeExchangeToken: "555"
    });
    expect(futMap.sourceMeta).toMatchObject({
      instrument_key: "NSE_FO|REL-FUT-DEC", instrument_type: "FUT",
      underlying_key: "NSE_EQ|INE002A01018", expiry_raw: "2026-12-31T15:00:00+05:30"
    });
    expect(reconciliation.activeNativeIdentifiers.has("NSE_FO|REL-FUT-DEC")).toBe(true);
    expect(reconciliation.activeNativeIdentifiers.has("NSE_FO|NIFTY-FUT-DEC")).toBe(true);
    expect(batch.metadata?.futuresCoverage).toMatchObject({
      provider: "UPSTOX", imported: 5,
      bySegment: { NSE_FO: 3, BSE_FO: 2 },
      byCategory: { STOCK_FUTURE: 2, INDEX_FUTURE: 3 }
    });
    // BSE_FO/STOCK_FUTURE is out of product scope (PRODUCT_REQUIREMENTS.md §4.2)
    // and excluded from declared coverage, so it is not reported as a gap.
    expect((batch.metadata?.futuresCoverage as any).gaps).toEqual([]);
  });

  test("FYERS FO XX futures import with symTicker mapping, fyToken metadata and exact fields", () => {
    const files = fyersFuturesFiles();
    const { batch, reconciliation, report } = buildFyersImport(files, FYERS_OPTS);
    expect(validateCompleteImportReport(report, "FYERS").ok).toBe(true);
    expect(report.inScopeOptions).toBe(3); // BSE stock option removed from fixture (out of product scope)
    expect(report.inScopeUnderlyings).toBe(4); // 3 option-referenced + INFY futures-only
    expect(batch.metadata?.counts).toMatchObject({ options: 3, futures: 4, underlyings: 4 });

    const relFut = batch.instruments.find((i) => i.canonicalSymbol === "RELIANCE" && i.instrumentCategory === "STOCK_FUTURE")!;
    expect(relFut.derivative).toMatchObject({
      expiryDate: "2026-12-31", lotSize: 250, tickSize: 0.05, quantityFreeze: 10000,
      contractSource: "FYERS_SYMBOL_MASTER", contractObservedAt: "2026-11-23T00:00:00.000Z"
    });
    expect(relFut.derivative?.strike).toBeUndefined(); // source strikePrice -1 is not a strike

    const futMap = batch.mappings.find((m) => m.nativeIdentifier === "NSE:RELIANCE31DECFUT")!;
    expect(futMap).toMatchObject({
      provider: "FYERS", exchange: "NSE", segment: "NSE_FO", status: "ACTIVE",
      nativeSymbol: "NSE:RELIANCE31DECFUT"
    });
    expect(futMap.sourceMeta).toMatchObject({
      fyToken: "101126122958872", underFyTok: "101000000015982", optType: "XX",
      expiryDateRaw: "1798692000"
    });
    expect(futMap.nativeIdentifier).not.toContain("101126122958872"); // symTicker, never fyToken
    expect(reconciliation.activeNativeIdentifiers.has("NSE:RELIANCE31DECFUT")).toBe(true);
    expect(batch.metadata?.futuresCoverage).toMatchObject({
      provider: "FYERS", imported: 4,
      bySegment: { NSE_FO: 2, BSE_FO: 2 },
      byCategory: { STOCK_FUTURE: 2, INDEX_FUTURE: 2 }
    });
    // BSE_FO/STOCK_FUTURE is out of product scope (PRODUCT_REQUIREMENTS.md §4.2)
    // and excluded from declared coverage, so it is not reported as a gap.
    expect((batch.metadata?.futuresCoverage as any).gaps).toEqual(["NSE_FO/INDEX_FUTURE"]);
    expect(batch.sourceObservedAt).toBe("2026-11-23T00:00:00.000Z"); // lastUpdate freshness preserved
  });

  test("futures-only underlyings are imported independently of option references", () => {
    const up = buildUpstoxImport(upstoxFuturesRows(), OPTS);
    const infy = up.batch.instruments.find((i) => i.canonicalSymbol === "INFY")!;
    expect(infy.instrumentCategory).toBe("EQUITY");
    expect(infy.stableIdentifier).toBe("NSE_EQ|INE009A01021");
    expect(up.batch.mappings.some((m) => m.nativeIdentifier === "NSE_EQ|INE009A01021")).toBe(true);
    expect(up.reconciliation.activeNativeIdentifiers.has("NSE_EQ|INE009A01021")).toBe(true);

    const fy = buildFyersImport(fyersFuturesFiles(), FYERS_OPTS);
    const fyInfy = fy.batch.instruments.find((i) => i.canonicalSymbol === "INFY")!;
    expect(fyInfy.instrumentCategory).toBe("EQUITY");
    expect(fy.batch.mappings.some((m) => m.nativeIdentifier === "NSE:INFY-EQ")).toBe(true);
    expect(fy.reconciliation.activeNativeIdentifiers.has("NSE:INFY-EQ")).toBe(true);
  });

  test("coverage tuples and reconciliation scope include in-scope futures for both providers", () => {
    for (const coverage of [UPSTOX_COVERAGE, FYERS_COVERAGE]) {
      const nseFo = coverage.find((t) => t.segment === "NSE_FO")!;
      expect(nseFo.instrumentCategories).toContain("STOCK_FUTURE");
      expect(nseFo.instrumentCategories).toContain("INDEX_FUTURE");
      const bseFo = coverage.find((t) => t.segment === "BSE_FO")!;
      expect(bseFo.instrumentCategories).toContain("INDEX_FUTURE");
      // BSE stock futures are out of product scope (PRODUCT_REQUIREMENTS.md §4.2)
      // and must not be in reconciliation coverage, otherwise a valid complete
      // snapshot could retire previously-active BSE stock-futures mappings.
      expect(bseFo.instrumentCategories).not.toContain("STOCK_FUTURE");
    }
    const up = buildUpstoxImport(upstoxFuturesRows(), OPTS);
    const fy = buildFyersImport(fyersFuturesFiles(), FYERS_OPTS);
    expect(up.reconciliation.coverage).toBe(UPSTOX_COVERAGE);
    expect(fy.reconciliation.coverage).toBe(FYERS_COVERAGE);
    expect(serializeProviderCoverageScope(up.reconciliation.coverage)).toContain("STOCK_FUTURE");
    expect(serializeProviderCoverageScope(fy.reconciliation.coverage)).toContain("INDEX_FUTURE");
    expect(up.batch.scope.universe).toBe("NSE_BSE_STOCK_INDEX_FUTURES_AND_OPTIONS");
    expect(fy.batch.scope.universe).toBe("NSE_BSE_STOCK_INDEX_FUTURES_AND_OPTIONS");
  });

  test("SENSEX monthly-only scope: per-expiry lot series preserved, weekly future skipped", () => {
    const up = buildUpstoxImport(upstoxFuturesRows(), OPTS);
    const dec = up.batch.instruments.find((i) => i.canonicalSymbol === "SENSEX" && i.instrumentCategory === "INDEX_FUTURE" && i.derivative?.expiryDate === "2026-12-31")!;
    const jan = up.batch.instruments.find((i) => i.canonicalSymbol === "SENSEX" && i.instrumentCategory === "INDEX_FUTURE" && i.derivative?.expiryDate === "2027-01-28")!;
    expect(dec.derivative?.lotSize).toBe(20);
    expect(jan.derivative?.lotSize).toBe(25);
    expect(dec.derivative?.tickSize).toBe(0.05);
    expect(jan.derivative?.tickSize).toBe(0.05);
    expect(dec.identityKey).not.toBe(jan.identityKey); // expiry-series distinction retained
    expect(up.batch.instruments.some((i) => i.derivative?.expiryDate === "2026-12-24" && i.instrumentCategory === "INDEX_FUTURE")).toBe(false);
    expect((up.batch.metadata?.futuresCoverage as any).skippedByReason.SENSEX_WEEKLY_OUT_OF_SCOPE).toBe(1);

    const fy = buildFyersImport(fyersFuturesFiles(), FYERS_OPTS);
    expect(fy.batch.instruments.some((i) => i.derivative?.expiryDate === "2026-12-24" && i.instrumentCategory === "INDEX_FUTURE")).toBe(false);
    expect((fy.batch.metadata?.futuresCoverage as any).skippedByReason.SENSEX_WEEKLY_OUT_OF_SCOPE).toBe(1);
  });

  test("complete-snapshot reconciliation retires a stale futures mapping without false removals", async () => {
    const { dir, handle, repo, sync } = setup();
    try {
      const up = buildUpstoxImport(upstoxFuturesRows(), OPTS);
      expect((await sync.applyCompleteProviderSnapshot(up.batch, up.reconciliation)).status).toBe("COMPLETED");

      // A validated complete snapshot where one futures native ID disappeared.
      const active = new Set(up.reconciliation.activeNativeIdentifiers);
      active.delete("NSE_FO|REL-FUT-DEC");
      const LATER = "2026-11-24T06:00:01.000Z";
      const result = await sync.applyCompleteProviderSnapshot(up.batch, { ...up.reconciliation, activeNativeIdentifiers: active, now: LATER, sourceObservedAt: LATER });
      expect(result.status).toBe("COMPLETED");

      expect((await repo.getLatestMapping("UPSTOX", "NSE_FO|REL-FUT-DEC"))?.status).toBe("REMOVED");
      // Other futures, all options and all cash/index mappings survive.
      for (const id of [
        "NSE_FO|NIFTY-FUT-DEC", "NSE_FO|INFY-FUT-DEC", "BSE_FO|SENSEX-FUT-DEC", "BSE_FO|SENSEX-FUT-JAN",
        "NSE_FO|REL-CE-1", "NSE_FO|NIFTY-PE-1", "BSE_FO|SENSEX-PE-1",
        "NSE_EQ|INE002A01018", "NSE_EQ|INE009A01021", "NSE_INDEX|Nifty 50", "BSE_INDEX|SENSEX"
      ]) {
        expect((await repo.getMapping("UPSTOX", id))?.status).toBe("ACTIVE");
      }
      expect((await repo.getSyncRun(result.runId))?.scopeJson).toBe(serializeProviderCoverageScope(up.reconciliation.coverage));
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("partial/failed refresh never reaches reconciliation", async () => {
    const { dir, handle, repo, sync } = setup();
    try {
      const up = buildUpstoxImport(upstoxFuturesRows(), OPTS);
      await sync.applyBatch(up.batch);
      const partial = clone(up.batch) as CatalogSyncBatch;
      partial.completeness = "PARTIAL";
      await sync.applyCompleteProviderSnapshot(partial, { ...up.reconciliation, activeNativeIdentifiers: new Set<string>() });
      expect((await repo.getMapping("UPSTOX", "NSE_FO|REL-FUT-DEC"))?.status).toBe("ACTIVE");
      expect((await repo.getMapping("UPSTOX", "NSE_FO|REL-CE-1"))?.status).toBe("ACTIVE");
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("invalid, ambiguous, duplicate and unresolved futures rows fail closed", () => {
    const base = upstoxFuturesRows();
    const cases: Array<{ name: string; mutate: (rows: Row[]) => void; error: string }> = [
      { name: "missing exchange", mutate: (r) => { (r[5] as Row).exchange = "MCX"; }, error: "INVALID_ROWS" },
      { name: "missing native key", mutate: (r) => { delete (r[5] as Row).instrument_key; }, error: "INVALID_ROWS" },
      { name: "ambiguous option type on FUT", mutate: (r) => { (r[6] as Row).option_type = "CE"; }, error: "INVALID_ROWS" },
      { name: "malformed expiry", mutate: (r) => { (r[5] as Row).expiry = "not-a-date"; }, error: "INVALID_ROWS" },
      { name: "malformed lot", mutate: (r) => { (r[5] as Row).lot_size = "abc"; }, error: "INVALID_ROWS" },
      { name: "malformed tick", mutate: (r) => { (r[5] as Row).tick_size = 0; }, error: "INVALID_ROWS" },
      { name: "unresolved underlying", mutate: (r) => { (r[5] as Row).underlying_key = "NSE_EQ|MISSING"; }, error: "UNRESOLVED_UNDERLYINGS" },
      { name: "underlying category mismatch", mutate: (r) => { (r[5] as Row).underlying_key = "NSE_INDEX|Nifty 50"; }, error: "INVALID_ROWS" },
      {
        name: "duplicate canonical identity",
        mutate: (r) => {
          const dup = clone(r[5] as Row);
          dup.instrument_key = "NSE_FO|REL-FUT-DUP";
          r.push(dup);
        },
        error: "DUPLICATE_IDENTITIES"
      }
    ];
    for (const c of cases) {
      const rows = clone(base);
      c.mutate(rows);
      const report = buildUpstoxImport(rows, OPTS).report;
      const validation = validateCompleteImportReport(report, "UPSTOX");
      expect(validation.ok, `${c.name}: ${validation.errors.join(",")}`).toBe(false);
      expect(validation.errors.some((e) => e.startsWith(c.error)), c.name).toBe(true);
    }

    const fyBase = fyersFuturesFiles();
    const fyCases: Array<{ name: string; mutate: (f: any) => void; error: string }> = [
      { name: "missing exchange", mutate: (f) => { f.NSE_FO["NSE:RELIANCE31DECFUT"].exchangeName = "MCX"; }, error: "INVALID_ROWS" },
      { name: "missing symbol", mutate: (f) => { delete f.NSE_FO["NSE:RELIANCE31DECFUT"].symTicker; }, error: "INVALID_ROWS" },
      { name: "malformed expiry", mutate: (f) => { f.NSE_FO["NSE:RELIANCE31DECFUT"].expiryDate = "bad"; }, error: "INVALID_ROWS" },
      { name: "malformed lot", mutate: (f) => { f.NSE_FO["NSE:RELIANCE31DECFUT"].minLotSize = -1; }, error: "INVALID_ROWS" },
      { name: "unresolved underFyTok", mutate: (f) => { f.NSE_FO["NSE:RELIANCE31DECFUT"].underFyTok = "missing"; }, error: "UNRESOLVED_UNDERLYINGS" }
    ];
    for (const c of fyCases) {
      const files = clone(fyBase) as any;
      c.mutate(files);
      const validation = validateCompleteImportReport(buildFyersImport(files, FYERS_OPTS).report, "FYERS");
      expect(validation.ok, `${c.name}: ${validation.errors.join(",")}`).toBe(false);
      expect(validation.errors.some((e) => e.startsWith(c.error)), c.name).toBe(true);
    }
  });

  test("streaming accumulator and array importer agree on futures output", () => {
    const rows = upstoxFuturesRows();
    const acc = new UpstoxImportAccumulator();
    for (const row of rows) acc.addRow(row);
    const streamed = acc.finish(OPTS);
    const array = buildUpstoxImport(rows, OPTS);
    expect(streamed.batch.instruments).toEqual(array.batch.instruments);
    expect(streamed.batch.mappings).toEqual(array.batch.mappings);
    expect([...streamed.reconciliation.activeNativeIdentifiers].sort()).toEqual([...array.reconciliation.activeNativeIdentifiers].sort());
    expect(streamed.report).toEqual(array.report);

    const files = fyersFuturesFiles();
    const fAcc = new FyersImportAccumulator();
    for (const segment of ["NSE_FO", "BSE_FO", "NSE_CM", "BSE_CM"] as const) {
      for (const row of Object.values((files as any)[segment] ?? {})) fAcc.addRow(segment, row);
    }
    const fStreamed = fAcc.finish(FYERS_OPTS);
    const fArray = buildFyersImport(files as any, FYERS_OPTS);
    expect(fStreamed.batch.instruments).toEqual(fArray.batch.instruments);
    expect(fStreamed.batch.mappings).toEqual(fArray.batch.mappings);
    expect(fStreamed.report).toEqual(fArray.report);
  });

  test("option and cash behavior is unchanged by the futures path", () => {
    const up = buildUpstoxImport(upstoxFuturesRows(), OPTS);
    const options = up.batch.instruments.filter((i) => i.instrumentCategory === "STOCK_OPTION" || i.instrumentCategory === "INDEX_OPTION");
    expect(options.length).toBe(3); // BSE stock option removed from fixture (out of product scope)
    expect(options.every((i) => i.derivative?.optionType === "CE" || i.derivative?.optionType === "PE")).toBe(true);
    expect(options.every((i) => i.derivative?.strike !== undefined)).toBe(true);
    expect(up.batch.instruments.filter((i) => i.instrumentCategory === "EQUITY" || i.instrumentCategory === "INDEX").length).toBe(4);

    const fy = buildFyersImport(fyersFuturesFiles(), FYERS_OPTS);
    expect(fy.batch.instruments.filter((i) => i.instrumentCategory === "STOCK_OPTION" || i.instrumentCategory === "INDEX_OPTION").length).toBe(3);
    expect(fy.batch.instruments.filter((i) => i.instrumentCategory === "EQUITY" || i.instrumentCategory === "INDEX").length).toBe(4);
  });

  test("F1: out-of-universe index futures are excluded at import (Upstox)", () => {
    const rows: Row[] = [
      // Approved NSE index underlyings (six) + SENSEX
      { segment: "NSE_INDEX", name: "NIFTY 50", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "1", trading_symbol: "NIFTY 50" },
      { segment: "NSE_INDEX", name: "NIFTY BANK", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty Bank", exchange_token: "2", trading_symbol: "NIFTY BANK" },
      { segment: "NSE_INDEX", name: "NIFTY FIN SERVICE", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty Fin Service", exchange_token: "3", trading_symbol: "FINNIFTY" },
      { segment: "NSE_INDEX", name: "NIFTY MIDCAP SELECT", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty Midcap Select", exchange_token: "4", trading_symbol: "MIDCPNIFTY" },
      { segment: "NSE_INDEX", name: "NIFTY NEXT 50", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty Next 50", exchange_token: "5", trading_symbol: "NIFTY NEXT 50" },
      { segment: "NSE_INDEX", name: "NIFTY INDIA FPI 150", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty India FPI 150", exchange_token: "6", trading_symbol: "NIFTY INDIA FPI 150" },
      { segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX", exchange_token: "7", trading_symbol: "SENSEX" },
      // Out-of-universe indices
      { segment: "BSE_INDEX", name: "BANKEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|BANKEX", exchange_token: "8", trading_symbol: "BANKEX" },
      { segment: "BSE_INDEX", name: "SENSEX50", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX50", exchange_token: "9", trading_symbol: "SENSEX50" },
      { segment: "NSE_INDEX", name: "INDIA VIX", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|India VIX", exchange_token: "10", trading_symbol: "INDIA VIX" },
      // Minimal options to satisfy complete-import validation (required segments/options).
      { segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "NSE_FO|N50-CE", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 25000, lot_size: 75, tick_size: 0.05, trading_symbol: "NIFTY31DEC25000CE", exchange_token: "301" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE", instrument_key: "BSE_FO|SX-PE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000PE", exchange_token: "302" },
      // Approved index futures - must be imported
      { segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|N50-FUT", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 75, tick_size: 0.05, trading_symbol: "NIFTY31DECFUT", exchange_token: "101" },
      { segment: "NSE_FO", name: "NIFTY BANK", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|NB-FUT", underlying_key: "NSE_INDEX|Nifty Bank", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 35, tick_size: 0.05, trading_symbol: "BANKNIFTY31DECFUT", exchange_token: "102" },
      { segment: "NSE_FO", name: "FINNIFTY", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|FN-FUT", underlying_key: "NSE_INDEX|Nifty Fin Service", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 65, tick_size: 0.05, trading_symbol: "FINNIFTY31DECFUT", exchange_token: "103" },
      { segment: "NSE_FO", name: "MIDCPNIFTY", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|MC-FUT", underlying_key: "NSE_INDEX|Nifty Midcap Select", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 140, tick_size: 0.05, trading_symbol: "MIDCPNIFTY31DECFUT", exchange_token: "104" },
      { segment: "NSE_FO", name: "NIFTY NEXT 50", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|NN-FUT", underlying_key: "NSE_INDEX|Nifty Next 50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 25, tick_size: 0.05, trading_symbol: "NIFTYNXT5031DECFUT", exchange_token: "105" },
      { segment: "NSE_FO", name: "NIFTY INDIA FPI 150", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|FPI-FUT", underlying_key: "NSE_INDEX|Nifty India FPI 150", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 50, tick_size: 0.05, trading_symbol: "NIFTYFPI15031DECFUT", exchange_token: "106" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|SX-FUT", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DECFUT", exchange_token: "107" },
      // Out-of-universe index futures - must be excluded at import
      { segment: "BSE_FO", name: "BANKEX", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|BANKEX-FUT", underlying_key: "BSE_INDEX|BANKEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 30, tick_size: 0.05, trading_symbol: "BANKEX31DECFUT", exchange_token: "201" },
      { segment: "BSE_FO", name: "SENSEX50", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|SENSEX50-FUT", underlying_key: "BSE_INDEX|SENSEX50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 60, tick_size: 0.05, trading_symbol: "SENSEX5031DECFUT", exchange_token: "202" },
      { segment: "NSE_FO", name: "INDIA VIX", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|VIX-FUT", underlying_key: "NSE_INDEX|India VIX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 1, tick_size: 0.05, trading_symbol: "INDIAVIX31DECFUT", exchange_token: "203" }
    ];
    const { batch, reconciliation, report } = buildUpstoxImport(rows, OPTS);
    expect(validateCompleteImportReport(report, "UPSTOX").ok).toBe(true);

    const importedFutures = batch.instruments.filter((i) => i.instrumentCategory === "INDEX_FUTURE");
    const importedSymbols = importedFutures.map((i) => i.canonicalSymbol).sort();
    expect(importedSymbols).toEqual([
      "FINNIFTY", "MIDCPNIFTY", "NIFTY 50", "NIFTY BANK", "NIFTY INDIA FPI 150", "NIFTY NEXT 50", "SENSEX"
    ].sort());

    // Out-of-universe futures must not enter the catalogue or reconciliation.
    for (const nativeId of ["BSE_FO|BANKEX-FUT", "BSE_FO|SENSEX50-FUT", "NSE_FO|VIX-FUT"]) {
      expect(batch.mappings.some((m) => m.nativeIdentifier === nativeId)).toBe(false);
      expect(reconciliation.activeNativeIdentifiers.has(nativeId)).toBe(false);
      expect(batch.instruments.some((i) => i.sourceMeta?.instrument_key === nativeId)).toBe(false);
    }
    expect((batch.metadata?.futuresCoverage as any).skippedByReason.FUTURE_UNDERLYING_OUT_OF_UNIVERSE).toBe(3);
    expect(report.skippedOutOfScope).toBeGreaterThanOrEqual(3);
  });

  test("F1: BSE stock futures are excluded at import; NSE stock futures remain allowed (Upstox)", () => {
    const rows: Row[] = [
      { segment: "NSE_EQ", name: "RELIANCE INDUSTRIES LTD", exchange: "NSE", isin: "INE002A01018", instrument_type: "EQ", instrument_key: "NSE_EQ|INE002A01018", exchange_token: "2885", trading_symbol: "RELIANCE" },
      { segment: "BSE_EQ", name: "TATA CONSULTANCY SERVICES LTD", exchange: "BSE", isin: "INE467B01029", instrument_type: "EQ", instrument_key: "BSE_EQ|INE467B01029", exchange_token: "500325", trading_symbol: "TCS" },
      { segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX", exchange_token: "9998", trading_symbol: "SENSEX" },
      // Minimal options to satisfy complete-import validation.
      { segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE", instrument_key: "NSE_FO|REL-CE", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQ", expiry: "2026-12-31T15:00:00+05:30", strike_price: 3000, lot_size: 250, tick_size: 0.05, trading_symbol: "RELIANCE31DEC3000CE", exchange_token: "301" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE", instrument_key: "BSE_FO|SX-PE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000PE", exchange_token: "302" },
      // NSE stock future: in scope (NSE F&O stock, dynamic membership from master).
      { segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|REL-FUT", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQUITY", expiry: "2026-12-31T15:00:00+05:30", lot_size: 250, tick_size: 0.05, trading_symbol: "RELIANCE31DECFUT", exchange_token: "555" },
      // BSE stock future: out of scope (PRODUCT_REQUIREMENTS.md §4.2).
      { segment: "BSE_FO", name: "TCS", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|TCS-FUT", underlying_key: "BSE_EQ|INE467B01029", underlying_type: "EQUITY", expiry: "2026-12-31T15:00:00+05:30", lot_size: 100, tick_size: 0.05, trading_symbol: "TCS31DECFUT", exchange_token: "556" }
    ];
    const { batch, reconciliation, report } = buildUpstoxImport(rows, OPTS);
    expect(validateCompleteImportReport(report, "UPSTOX").ok).toBe(true);
    expect(batch.instruments.some((i) => i.instrumentCategory === "STOCK_FUTURE" && i.canonicalSymbol === "RELIANCE")).toBe(true);
    expect(batch.instruments.some((i) => i.instrumentCategory === "STOCK_FUTURE" && i.canonicalSymbol === "TCS")).toBe(false);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE_FO|TCS-FUT")).toBe(false);
    expect(reconciliation.activeNativeIdentifiers.has("BSE_FO|TCS-FUT")).toBe(false);
    expect((batch.metadata?.futuresCoverage as any).skippedByReason.FUTURE_UNDERLYING_OUT_OF_UNIVERSE).toBe(1);
  });

  test("F1: out-of-universe index futures and BSE stock futures are excluded at import (FYERS)", () => {
    const files: Record<string, unknown> = {
      NSE_FO: {
        // Minimal options to satisfy complete-import validation.
        "NSE:NIFTY31DEC25000CE": { fyToken: "301", exToken: 301, exSymbol: "NIFTY", symTicker: "NSE:NIFTY31DEC25000CE", exchangeName: "NSE", optType: "CE", underSym: "NIFTY", underFyTok: "201", expiryDate: "1798692000", strikePrice: 25000, minLotSize: 75, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 25000 CE" },
        "NSE:NIFTY31DECFUT": { fyToken: "101", exToken: 1, exSymbol: "NIFTY", symTicker: "NSE:NIFTY31DECFUT", exchangeName: "NSE", optType: "XX", underSym: "NIFTY", underFyTok: "201", expiryDate: "1798692000", strikePrice: -1, minLotSize: 75, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "NSE:BANKNIFTY31DECFUT": { fyToken: "102", exToken: 2, exSymbol: "NIFTY BANK", symTicker: "NSE:BANKNIFTY31DECFUT", exchangeName: "NSE", optType: "XX", underSym: "NIFTY BANK", underFyTok: "202", expiryDate: "1798692000", strikePrice: -1, minLotSize: 35, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "NSE:FINNIFTY31DECFUT": { fyToken: "103", exToken: 3, exSymbol: "FINNIFTY", symTicker: "NSE:FINNIFTY31DECFUT", exchangeName: "NSE", optType: "XX", underSym: "FINNIFTY", underFyTok: "203", expiryDate: "1798692000", strikePrice: -1, minLotSize: 65, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "NSE:MIDCPNIFTY31DECFUT": { fyToken: "104", exToken: 4, exSymbol: "MIDCPNIFTY", symTicker: "NSE:MIDCPNIFTY31DECFUT", exchangeName: "NSE", optType: "XX", underSym: "MIDCPNIFTY", underFyTok: "204", expiryDate: "1798692000", strikePrice: -1, minLotSize: 140, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "NSE:NIFTYNXT5031DECFUT": { fyToken: "105", exToken: 5, exSymbol: "NIFTY NEXT 50", symTicker: "NSE:NIFTYNXT5031DECFUT", exchangeName: "NSE", optType: "XX", underSym: "NIFTY NEXT 50", underFyTok: "205", expiryDate: "1798692000", strikePrice: -1, minLotSize: 25, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "NSE:NIFTYFPI15031DECFUT": { fyToken: "106", exToken: 6, exSymbol: "NIFTY INDIA FPI 150", symTicker: "NSE:NIFTYFPI15031DECFUT", exchangeName: "NSE", optType: "XX", underSym: "NIFTY INDIA FPI 150", underFyTok: "206", expiryDate: "1798692000", strikePrice: -1, minLotSize: 50, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "NSE:RELIANCE31DECFUT": { fyToken: "107", exToken: 7, exSymbol: "RELIANCE", symTicker: "NSE:RELIANCE31DECFUT", exchangeName: "NSE", optType: "XX", underSym: "RELIANCE", underFyTok: "207", expiryDate: "1798692000", strikePrice: -1, minLotSize: 250, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "NSE:INDIAVIX31DECFUT": { fyToken: "108", exToken: 8, exSymbol: "INDIA VIX", symTicker: "NSE:INDIAVIX31DECFUT", exchangeName: "NSE", optType: "XX", underSym: "INDIA VIX", underFyTok: "208", expiryDate: "1798692000", strikePrice: -1, minLotSize: 1, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" }
      },
      BSE_FO: {
        // Minimal option to satisfy complete-import validation.
        "BSE:SENSEX31DEC80000PE": { fyToken: "302", exToken: 302, exSymbol: "SENSEX", symTicker: "BSE:SENSEX31DEC80000PE", exchangeName: "BSE", optType: "PE", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: 80000, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 80000 PE" },
        "BSE:SENSEX31DECFUT": { fyToken: "111", exToken: 11, exSymbol: "SENSEX", symTicker: "BSE:SENSEX31DECFUT", exchangeName: "BSE", optType: "XX", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: -1, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "BSE:BANKEX31DECFUT": { fyToken: "112", exToken: 12, exSymbol: "BANKEX", symTicker: "BSE:BANKEX31DECFUT", exchangeName: "BSE", optType: "XX", underSym: "BANKEX", underFyTok: "212", expiryDate: "1798692000", strikePrice: -1, minLotSize: 30, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "BSE:SENSEX5031DECFUT": { fyToken: "113", exToken: 13, exSymbol: "SENSEX50", symTicker: "BSE:SENSEX5031DECFUT", exchangeName: "BSE", optType: "XX", underSym: "SENSEX50", underFyTok: "213", expiryDate: "1798692000", strikePrice: -1, minLotSize: 60, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        "BSE:TCS31DECFUT": { fyToken: "114", exToken: 14, exSymbol: "TCS", symTicker: "BSE:TCS31DECFUT", exchangeName: "BSE", optType: "XX", underSym: "TCS", underFyTok: "214", expiryDate: "1798692000", strikePrice: -1, minLotSize: 100, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" }
      },
      NSE_CM: {
        "NSE:NIFTY50-INDEX": { exInstType: 10, fyToken: "201", exToken: 201, exSymbol: "NIFTY", symTicker: "NSE:NIFTY50-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "NIFTY 50" },
        "NSE:NIFTYBANK-INDEX": { exInstType: 10, fyToken: "202", exToken: 202, exSymbol: "NIFTY BANK", symTicker: "NSE:NIFTYBANK-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "NIFTY BANK" },
        "NSE:FINNIFTY-INDEX": { exInstType: 10, fyToken: "203", exToken: 203, exSymbol: "FINNIFTY", symTicker: "NSE:FINNIFTY-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "FINNIFTY" },
        "NSE:MIDCPNIFTY-INDEX": { exInstType: 10, fyToken: "204", exToken: 204, exSymbol: "MIDCPNIFTY", symTicker: "NSE:MIDCPNIFTY-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "MIDCPNIFTY" },
        "NSE:NIFTYNXT50-INDEX": { exInstType: 10, fyToken: "205", exToken: 205, exSymbol: "NIFTY NEXT 50", symTicker: "NSE:NIFTYNXT50-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "NIFTY NEXT 50" },
        "NSE:NIFTYFPI150-INDEX": { exInstType: 10, fyToken: "206", exToken: 206, exSymbol: "NIFTY INDIA FPI 150", symTicker: "NSE:NIFTYFPI150-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "NIFTY INDIA FPI 150" },
        "NSE:RELIANCE-EQ": { fyToken: "207", exToken: 207, exSymbol: "RELIANCE", exSeries: "EQ", symTicker: "NSE:RELIANCE-EQ", exchangeName: "NSE", optType: "XX", isin: "INE002A01018", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Reliance" },
        "NSE:INDIAVIX-INDEX": { exInstType: 10, fyToken: "208", exToken: 208, exSymbol: "INDIA VIX", symTicker: "NSE:INDIAVIX-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "INDIA VIX" }
      },
      BSE_CM: {
        "BSE:SENSEX-INDEX": { exInstType: 10, fyToken: "211", exToken: 211, exSymbol: "SENSEX", symTicker: "BSE:SENSEX-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "SENSEX" },
        "BSE:BANKEX-INDEX": { exInstType: 10, fyToken: "212", exToken: 212, exSymbol: "BANKEX", symTicker: "BSE:BANKEX-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "BANKEX" },
        "BSE:SENSEX50-INDEX": { exInstType: 10, fyToken: "213", exToken: 213, exSymbol: "SENSEX50", symTicker: "BSE:SENSEX50-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "SENSEX50" },
        "BSE:TCS-EQ": { fyToken: "214", exToken: 214, exSymbol: "TCS", exSeries: "EQ", symTicker: "BSE:TCS-EQ", exchangeName: "BSE", optType: "XX", isin: "INE467B01029", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "TCS" }
      }
    };
    const { batch, reconciliation, report } = buildFyersImport(files as any, FYERS_OPTS);
    expect(validateCompleteImportReport(report, "FYERS").ok).toBe(true);

    const importedFutures = batch.instruments.filter((i) => i.instrumentCategory === "INDEX_FUTURE" || i.instrumentCategory === "STOCK_FUTURE");
    const importedSymbols = importedFutures.map((i) => `${i.instrumentCategory}:${i.canonicalSymbol}`).sort();
    expect(importedSymbols).toEqual([
      "INDEX_FUTURE:FINNIFTY", "INDEX_FUTURE:MIDCPNIFTY", "INDEX_FUTURE:NIFTY", "INDEX_FUTURE:NIFTY BANK",
      "INDEX_FUTURE:NIFTY INDIA FPI 150", "INDEX_FUTURE:NIFTY NEXT 50", "INDEX_FUTURE:SENSEX", "STOCK_FUTURE:RELIANCE"
    ].sort());

    for (const nativeId of ["BSE:BANKEX31DECFUT", "BSE:SENSEX5031DECFUT", "NSE:INDIAVIX31DECFUT", "BSE:TCS31DECFUT"]) {
      expect(batch.mappings.some((m) => m.nativeIdentifier === nativeId)).toBe(false);
      expect(reconciliation.activeNativeIdentifiers.has(nativeId)).toBe(false);
    }
    expect((batch.metadata?.futuresCoverage as any).skippedByReason.FUTURE_UNDERLYING_OUT_OF_UNIVERSE).toBe(4);
  });

  test("F7: real NIFTYFPI form is accepted for Upstox FUT and FYERS XX futures", () => {
    const upRows: Row[] = [
      { segment: "NSE_INDEX", name: "NIFTY INDIA FPI 150", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty India FPI 150", exchange_token: "6", trading_symbol: "NIFTYFPI" },
      { segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX", exchange_token: "7", trading_symbol: "SENSEX" },
      { segment: "NSE_FO", name: "NIFTYFPI", exchange: "NSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "NSE_FO|FPI-CE", underlying_key: "NSE_INDEX|Nifty India FPI 150", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 10000, lot_size: 50, tick_size: 0.05, trading_symbol: "NIFTYFPI31DEC10000CE", exchange_token: "301" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE", instrument_key: "BSE_FO|SX-PE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000PE", exchange_token: "302" },
      // Real live Upstox JSON form: instrument_type FUT + underlying_type INDEX, underlying symbol NIFTYFPI.
      { segment: "NSE_FO", name: "NIFTYFPI", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|FPI-FUT", underlying_key: "NSE_INDEX|Nifty India FPI 150", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 50, tick_size: 0.05, trading_symbol: "NIFTYFPI FUT 31 DEC 26", exchange_token: "106", underlying_symbol: "NIFTYFPI" }
    ];
    const up = buildUpstoxImport(upRows, OPTS);
    expect(validateCompleteImportReport(up.report, "UPSTOX").ok).toBe(true);
    const upFut = up.batch.instruments.find((i) => i.instrumentCategory === "INDEX_FUTURE");
    expect(upFut?.canonicalSymbol).toBe("NIFTYFPI");
    expect(up.reconciliation.activeNativeIdentifiers.has("NSE_FO|FPI-FUT")).toBe(true);

    const fyFiles: Record<string, unknown> = {
      NSE_FO: {
        "NSE:NIFTYFPI31DEC10000CE": { fyToken: "301", exToken: 301, exSymbol: "NIFTYFPI", symTicker: "NSE:NIFTYFPI31DEC10000CE", exchangeName: "NSE", optType: "CE", underSym: "NIFTYFPI", underFyTok: "206", expiryDate: "1798692000", strikePrice: 10000, minLotSize: 50, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 10000 CE" },
        "NSE:NIFTYFPI26DECFUT": { fyToken: "106", exToken: 106, exSymbol: "NIFTYFPI", symTicker: "NSE:NIFTYFPI26DECFUT", exchangeName: "NSE", optType: "XX", underSym: "NIFTYFPI", underFyTok: "206", expiryDate: "1798692000", strikePrice: -1, minLotSize: 50, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" }
      },
      BSE_FO: {
        "BSE:SENSEX31DEC80000PE": { fyToken: "302", exToken: 302, exSymbol: "SENSEX", symTicker: "BSE:SENSEX31DEC80000PE", exchangeName: "BSE", optType: "PE", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: 80000, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 80000 PE" }
      },
      NSE_CM: {
        "NSE:NIFTYFPI-INDEX": { exInstType: 10, fyToken: "206", exToken: 206, exSymbol: "NIFTYFPI", symTicker: "NSE:NIFTYFPI-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "NIFTY INDIA FPI 150" }
      },
      BSE_CM: {
        "BSE:SENSEX-INDEX": { exInstType: 10, fyToken: "211", exToken: 211, exSymbol: "SENSEX", symTicker: "BSE:SENSEX-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "SENSEX" }
      }
    };
    const fy = buildFyersImport(fyFiles as any, FYERS_OPTS);
    expect(validateCompleteImportReport(fy.report, "FYERS").ok).toBe(true);
    const fyFut = fy.batch.instruments.find((i) => i.instrumentCategory === "INDEX_FUTURE");
    expect(fyFut?.canonicalSymbol).toBe("NIFTYFPI");
    expect(fy.reconciliation.activeNativeIdentifiers.has("NSE:NIFTYFPI26DECFUT")).toBe(true);
  });

  test("F9: real NIFTYNXT50 form is accepted for Upstox FUT and FYERS XX futures", () => {
    const upRows: Row[] = [
      { segment: "NSE_INDEX", name: "Nifty Next 50", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty Next 50", exchange_token: "26013", trading_symbol: "NIFTYNXT50" },
      { segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX", exchange_token: "7", trading_symbol: "SENSEX" },
      { segment: "NSE_FO", name: "NIFTYNXT50", exchange: "NSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "NSE_FO|NN-CE", underlying_key: "NSE_INDEX|Nifty Next 50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 70000, lot_size: 25, tick_size: 0.05, trading_symbol: "NIFTYNXT5031DEC70000CE", exchange_token: "401" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE", instrument_key: "BSE_FO|SX-PE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000PE", exchange_token: "402" },
      // Real live Upstox complete.json.gz form (fetched 2026-11-28): instrument_type FUT, underlying_type INDEX, underlying_symbol NIFTYNXT50, trading_symbol "NIFTYNXT50 FUT 29 DEC 26".
      { segment: "NSE_FO", name: "NIFTYNXT50", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|58877", underlying_key: "NSE_INDEX|Nifty Next 50", underlying_type: "INDEX", expiry: "2026-12-29T15:30:00+05:30", lot_size: 25, tick_size: 0.2, trading_symbol: "NIFTYNXT50 FUT 29 DEC 26", exchange_token: "58877", underlying_symbol: "NIFTYNXT50" }
    ];
    const up = buildUpstoxImport(upRows, OPTS);
    expect(validateCompleteImportReport(up.report, "UPSTOX").ok).toBe(true);
    const upFut = up.batch.instruments.find((i) => i.instrumentCategory === "INDEX_FUTURE");
    expect(upFut?.canonicalSymbol).toBe("NIFTYNXT50");
    expect(up.reconciliation.activeNativeIdentifiers.has("NSE_FO|58877")).toBe(true);

    const fyFiles: Record<string, unknown> = {
      NSE_FO: {
        "NSE:NIFTYNXT5031DEC70000CE": { fyToken: "401", exToken: 401, exSymbol: "NIFTYNXT50", symTicker: "NSE:NIFTYNXT5031DEC70000CE", exchangeName: "NSE", optType: "CE", underSym: "NIFTYNXT50", underFyTok: "101000000026013", expiryDate: "1798692000", strikePrice: 70000, minLotSize: 25, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-27", symDetails: "31 Dec 26 70000 CE" },
        // Real live FYERS NSE_FO form (fetched 2026-11-28): exSymbol NIFTYNXT50, optType XX, symTicker NSE:NIFTYNXT5026DECFUT.
        "NSE:NIFTYNXT5026DECFUT": { fyToken: "101126122958877", exToken: 58877, exSymbol: "NIFTYNXT50", symTicker: "NSE:NIFTYNXT5026DECFUT", exchangeName: "NSE", optType: "XX", underSym: "NIFTYNXT50", underFyTok: "101000000026013", expiryDate: "1798539000", strikePrice: -1, minLotSize: 25, tickSize: 0.2, tradeStatus: 1, lastUpdate: "2026-11-27", symDetails: "29 Dec 26 FUT" }
      },
      BSE_FO: {
        "BSE:SENSEX31DEC80000PE": { fyToken: "402", exToken: 402, exSymbol: "SENSEX", symTicker: "BSE:SENSEX31DEC80000PE", exchangeName: "BSE", optType: "PE", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: 80000, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-27", symDetails: "31 Dec 26 80000 PE" }
      },
      NSE_CM: {
        "NSE:NIFTYNXT50-INDEX": { exInstType: 10, fyToken: "101000000026013", exToken: 26013, exSymbol: "NIFTYNXT50", symTicker: "NSE:NIFTYNXT50-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-27", symDetails: "INDEX" }
      },
      BSE_CM: {
        "BSE:SENSEX-INDEX": { exInstType: 10, fyToken: "211", exToken: 211, exSymbol: "SENSEX", symTicker: "BSE:SENSEX-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-27", symDetails: "SENSEX" }
      }
    };
    const fy = buildFyersImport(fyFiles as any, FYERS_OPTS);
    expect(validateCompleteImportReport(fy.report, "FYERS").ok).toBe(true);
    const fyFut = fy.batch.instruments.find((i) => i.instrumentCategory === "INDEX_FUTURE");
    expect(fyFut?.canonicalSymbol).toBe("NIFTYNXT50");
    expect(fy.reconciliation.activeNativeIdentifiers.has("NSE:NIFTYNXT5026DECFUT")).toBe(true);
  });

  test("BSE stock-futures mapping is preserved by reconciliation when BSE STOCK_FUTURE is outside declared coverage", async () => {
    // Regression for WP5I HOLD: BSE stock futures are out of product scope and
    // excluded from import, so BSE_FO/STOCK_FUTURE must not be in declared
    // reconciliation coverage. A previously-active BSE stock-futures mapping must
    // survive a valid complete snapshot that correctly omits that out-of-scope
    // category. This fails on the old tuple that included BSE_FO/STOCK_FUTURE.
    const { dir, handle, repo, sync } = setup();
    try {
      const up = buildUpstoxImport(upstoxFuturesRows(), OPTS);
      expect((await sync.applyCompleteProviderSnapshot(up.batch, up.reconciliation)).status).toBe("COMPLETED");

      // Seed a legacy ACTIVE BSE stock-futures mapping as if it existed before
      // the coverage correction. The mapping is in-scope by the old (buggy)
      // tuple shape but out of scope by the corrected product boundary. Seed via
      // applyBatch (no reconciliation) so we only add this mapping without
      // retiring unrelated BSE_FO mappings.
      const legacyUnderlyingId = "legacy-bse-eq-tcs";
      const legacyBatch: CatalogSyncBatch = {
        ...clone(up.batch),
        completeness: "COMPLETE",
        scope: { source: "UPSTOX_BOD_MASTER", provider: "UPSTOX", universe: "LEGACY_BSE_STOCK_FUTURE_SEED" },
        instruments: [
          {
            canonicalId: legacyUnderlyingId,
            identityKey: "BSE|CASH|EQUITY|TCS|INE467B01029",
            identityVersion: 1,
            exchange: "BSE",
            segment: "CASH",
            marketType: "CASH",
            instrumentCategory: "EQUITY",
            canonicalSymbol: "TCS",
            displayName: "TATA CONSULTANCY SERVICES LTD",
            isin: "INE467B01029",
            exchangeSecurityId: "500325",
            stableIdentifier: "BSE_EQ|INE467B01029",
            tradingStatus: "ACTIVE",
            lifecycleStatus: "ACTIVE",
            sourceMeta: { instrument_key: "BSE_EQ|INE467B01029", provider_segment: "BSE_EQ" },
            provenance: { source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" }
          },
          {
            canonicalId: "legacy-bse-stock-fut",
            identityKey: "BSE|FO|STOCK_FUTURE|TCS|2026-12-31",
            identityVersion: 1,
            exchange: "BSE",
            segment: "FO",
            marketType: "DERIVATIVE",
            instrumentCategory: "STOCK_FUTURE",
            canonicalSymbol: "TCS",
            displayName: "TCS 2026-12-31 FUT",
            underlyingCanonicalId: legacyUnderlyingId,
            tradingStatus: "ACTIVE",
            lifecycleStatus: "ACTIVE",
            derivative: {
              underlyingCanonicalId: legacyUnderlyingId,
              expiryDate: "2026-12-31",
              lotSize: 100,
              tickSize: 0.05,
              contractSource: "UPSTOX_BOD_MASTER"
            },
            sourceMeta: { instrument_key: "BSE_FO|TCS-FUT-LEGACY" },
            provenance: { source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" }
          }
        ],
        mappings: [
          {
            provider: "UPSTOX",
            nativeIdentifier: "BSE_EQ|INE467B01029",
            canonicalId: legacyUnderlyingId,
            exchange: "BSE",
            segment: "BSE_EQ",
            nativeSymbol: "TCS",
            nativeExchangeToken: "500325",
            status: "ACTIVE",
            sourceMeta: { instrument_key: "BSE_EQ|INE467B01029", exchange_token: "500325", provider_segment: "BSE_EQ" }
          },
          {
            provider: "UPSTOX",
            nativeIdentifier: "BSE_FO|TCS-FUT-LEGACY",
            canonicalId: "legacy-bse-stock-fut",
            exchange: "BSE",
            segment: "BSE_FO",
            nativeSymbol: "TCS31DECFUT",
            status: "ACTIVE",
            sourceMeta: { instrument_key: "BSE_FO|TCS-FUT-LEGACY" }
          }
        ]
      };
      expect((await sync.applyBatch(legacyBatch)).status).toBe("COMPLETED");
      expect((await repo.getMapping("UPSTOX", "BSE_FO|TCS-FUT-LEGACY"))?.status).toBe("ACTIVE");

      // A current valid complete snapshot uses corrected coverage (no
      // BSE_FO/STOCK_FUTURE). It must not retire the legacy out-of-scope mapping.
      const current = buildUpstoxImport(upstoxFuturesRows(), OPTS);
      expect(current.reconciliation.coverage.some((t) => t.segment === "BSE_FO" && t.instrumentCategories.includes("STOCK_FUTURE" as any))).toBe(false);
      const LATER = "2026-11-24T06:00:01.000Z";
      const result = await sync.applyCompleteProviderSnapshot(current.batch, { ...current.reconciliation, now: LATER, sourceObservedAt: LATER });
      expect(result.status).toBe("COMPLETED");
      expect((await repo.getMapping("UPSTOX", "BSE_FO|TCS-FUT-LEGACY"))?.status).toBe("ACTIVE");

      // In-scope mappings remain ACTIVE.
      for (const id of ["NSE_FO|REL-FUT-DEC", "NSE_FO|REL-CE-1", "BSE_FO|SENSEX-FUT-DEC"]) {
        expect((await repo.getMapping("UPSTOX", id))?.status).toBe("ACTIVE");
      }
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("excluded BSE stock-future row does not force-import its underlying when no in-scope row references it (Upstox)", () => {
    // Regression for WP5I HOLD underlying-import edge: pass 0 must not add a
    // referenced-underlying key for a known out-of-universe BSE stock future.
    const rows: Row[] = [
      { segment: "NSE_EQ", name: "RELIANCE INDUSTRIES LTD", exchange: "NSE", isin: "INE002A01018", instrument_type: "EQ", instrument_key: "NSE_EQ|INE002A01018", exchange_token: "2885", trading_symbol: "RELIANCE" },
      { segment: "BSE_EQ", name: "TATA CONSULTANCY SERVICES LTD", exchange: "BSE", isin: "INE467B01029", instrument_type: "EQ", instrument_key: "BSE_EQ|INE467B01029", exchange_token: "500325", trading_symbol: "TCS" },
      { segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX", exchange_token: "9998", trading_symbol: "SENSEX" },
      // Minimal in-scope options so the snapshot is complete/valid.
      { segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE", instrument_key: "NSE_FO|REL-CE", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQ", expiry: "2026-12-31T15:00:00+05:30", strike_price: 3000, lot_size: 250, tick_size: 0.05, trading_symbol: "RELIANCE31DEC3000CE", exchange_token: "301" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE", instrument_key: "BSE_FO|SX-PE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000PE", exchange_token: "302" },
      // Out-of-scope BSE stock future. Its underlying (TCS BSE_EQ) is referenced
      // ONLY by this row - no in-scope option/future references it.
      { segment: "BSE_FO", name: "TCS", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|TCS-FUT", underlying_key: "BSE_EQ|INE467B01029", underlying_type: "EQUITY", expiry: "2026-12-31T15:00:00+05:30", lot_size: 100, tick_size: 0.05, trading_symbol: "TCS31DECFUT", exchange_token: "556" }
    ];
    const { batch, reconciliation, report } = buildUpstoxImport(rows, OPTS);
    expect(validateCompleteImportReport(report, "UPSTOX").ok).toBe(true);
    // The excluded future is not imported.
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE_FO|TCS-FUT")).toBe(false);
    expect(reconciliation.activeNativeIdentifiers.has("BSE_FO|TCS-FUT")).toBe(false);
    // Its underlying is not imported solely because the excluded future referenced it.
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE_EQ|INE467B01029")).toBe(false);
    expect(batch.instruments.some((i) => i.canonicalSymbol === "TCS" && i.instrumentCategory === "EQUITY")).toBe(false);
    expect((batch.metadata?.futuresCoverage as any).skippedByReason.FUTURE_UNDERLYING_OUT_OF_UNIVERSE).toBe(1);
  });

  test("excluded BSE stock-future row does not force-import its underlying when no in-scope row references it (FYERS)", () => {
    // Regression for WP5I FYERS underlying-import residual: pass 0 must not add a
    // referenced-underlying fyToken for a BSE_FO XX row whose underlying is a BSE
    // EQUITY (out-of-universe BSE stock future). The underlying must not be
    // imported when referenced only by that excluded future. A BSE SENSEX INDEX
    // future must still import its SENSEX underlying.
    const files: Record<string, unknown> = {
      NSE_FO: {
        "NSE:RELIANCE31DEC3000CE": {
          fyToken: "1011270223158568", exToken: 158568, exSymbol: "RELIANCE",
          symTicker: "NSE:RELIANCE31DEC3000CE", exchangeName: "NSE", optType: "CE",
          underSym: "RELIANCE", underFyTok: "101000000015982", expiryDate: "1798692000",
          strikePrice: 3000, minLotSize: 250, tickSize: 0.05, qtyFreeze: "10000",
          tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 3000 CE"
        }
      },
      BSE_FO: {
        "BSE:SENSEX31DEC80000PE": {
          fyToken: "1011270223158601", exToken: 158601, exSymbol: "SENSEX",
          symTicker: "BSE:SENSEX31DEC80000PE", exchangeName: "BSE", optType: "PE",
          underSym: "SENSEX", underFyTok: "101000000020002", expiryDate: "1798692000",
          strikePrice: 80000, minLotSize: 15, tickSize: 0.05, qtyFreeze: "3000",
          tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 80000 PE"
        },
        // In-scope BSE INDEX future: SENSEX underlying must be imported.
        "BSE:SENSEX31DECFUT": {
          fyToken: "101126122958874", exToken: 58874, exSymbol: "SENSEX",
          symTicker: "BSE:SENSEX31DECFUT", exchangeName: "BSE", optType: "XX",
          underSym: "SENSEX", underFyTok: "101000000020002", expiryDate: "1798692000",
          strikePrice: -1, minLotSize: 20, tickSize: 0.05, qtyFreeze: "3000",
          tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT"
        },
        // Out-of-scope BSE stock future. Its underlying (TCS BSE_EQ) is referenced
        // ONLY by this row - no in-scope option/future references it.
        "BSE:TCS31DECFUT": {
          fyToken: "101126122958899", exToken: 58899, exSymbol: "TCS",
          symTicker: "BSE:TCS31DECFUT", exchangeName: "BSE", optType: "XX",
          underSym: "TCS", underFyTok: "101000000020001", expiryDate: "1798692000",
          strikePrice: -1, minLotSize: 100, tickSize: 0.05, qtyFreeze: "5000",
          tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT"
        }
      },
      NSE_CM: {
        "NSE:RELIANCE-EQ": {
          fyToken: "101000000015982", exToken: 15982, exSymbol: "RELIANCE", exSeries: "EQ",
          symTicker: "NSE:RELIANCE-EQ", exchangeName: "NSE", optType: "XX", isin: "INE002A01018",
          tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Reliance Industries Ltd"
        }
      },
      BSE_CM: {
        "BSE:TCS-EQ": {
          fyToken: "101000000020001", exToken: 20001, exSymbol: "TCS", exSeries: "EQ",
          symTicker: "BSE:TCS-EQ", exchangeName: "BSE", optType: "XX", isin: "INE467B01029",
          tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Tata Consultancy Services Ltd"
        },
        "BSE:SENSEX-INDEX": { exInstType: 10,
          fyToken: "101000000020002", exToken: 20002, exSymbol: "SENSEX", exSeries: "XX",
          symTicker: "BSE:SENSEX-INDEX", exchangeName: "BSE", optType: "XX", isin: "",
          tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "SENSEX"
        }
      }
    };

    const { batch, reconciliation, report } = buildFyersImport(files as any, FYERS_OPTS);
    expect(validateCompleteImportReport(report, "FYERS").ok).toBe(true);

    // The excluded BSE stock future is not imported.
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE:TCS31DECFUT")).toBe(false);
    expect(reconciliation.activeNativeIdentifiers.has("BSE:TCS31DECFUT")).toBe(false);
    expect(batch.instruments.some((i) => i.canonicalSymbol === "TCS" && i.instrumentCategory === "STOCK_FUTURE")).toBe(false);

    // Its BSE EQUITY underlying is not imported solely because the excluded future referenced it.
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE:TCS-EQ")).toBe(false);
    expect(batch.instruments.some((i) => i.canonicalSymbol === "TCS" && i.instrumentCategory === "EQUITY")).toBe(false);

    // The in-scope BSE SENSEX INDEX future and its underlying are imported.
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE:SENSEX31DECFUT")).toBe(true);
    expect(reconciliation.activeNativeIdentifiers.has("BSE:SENSEX31DECFUT")).toBe(true);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE:SENSEX-INDEX")).toBe(true);
    expect(batch.instruments.some((i) => i.canonicalSymbol === "SENSEX" && i.instrumentCategory === "INDEX")).toBe(true);
    expect(batch.instruments.some((i) => i.canonicalSymbol === "SENSEX" && i.instrumentCategory === "INDEX_FUTURE")).toBe(true);

    expect((batch.metadata?.futuresCoverage as any).skippedByReason.FUTURE_UNDERLYING_OUT_OF_UNIVERSE).toBe(1);
  });

  test("P0: product-scope gate rejects out-of-scope derivatives and prevents force-imported underlyings (Upstox)", () => {
    const rows: Row[] = [
      // In-scope underlyings
      { segment: "NSE_INDEX", name: "NIFTY 50", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "1", trading_symbol: "NIFTY 50" },
      { segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX", exchange_token: "2", trading_symbol: "SENSEX" },
      { segment: "NSE_EQ", name: "RELIANCE INDUSTRIES LTD", exchange: "NSE", isin: "INE002A01018", instrument_type: "EQ", instrument_key: "NSE_EQ|INE002A01018", exchange_token: "2885", trading_symbol: "RELIANCE" },
      // Out-of-scope index underlyings (should not be force-imported by excluded derivatives)
      { segment: "BSE_INDEX", name: "BANKEX", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|BANKEX", exchange_token: "10", trading_symbol: "BANKEX" },
      { segment: "BSE_INDEX", name: "SENSEX50", exchange: "BSE", instrument_type: "INDEX", instrument_key: "BSE_INDEX|SENSEX50", exchange_token: "11", trading_symbol: "SENSEX50" },
      { segment: "NSE_INDEX", name: "INDIA VIX", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|India VIX", exchange_token: "12", trading_symbol: "INDIA VIX" },
      // BSE equity underlying (BSE stock derivatives out of scope)
      { segment: "BSE_EQ", name: "TATA CONSULTANCY SERVICES LTD", exchange: "BSE", isin: "INE467B01029", instrument_type: "EQ", instrument_key: "BSE_EQ|INE467B01029", exchange_token: "500325", trading_symbol: "TCS" },

      // Minimal in-scope options so snapshot is complete/valid
      { segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE", instrument_key: "NSE_FO|REL-CE", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQ", expiry: "2026-12-31T15:00:00+05:30", strike_price: 3000, lot_size: 250, tick_size: 0.05, trading_symbol: "RELIANCE31DEC3000CE", exchange_token: "301" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE", instrument_key: "BSE_FO|SX-PE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000PE", exchange_token: "302" },

      // Approved in-scope derivatives
      { segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "NSE_FO|NIFTY-CE", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 25000, lot_size: 75, tick_size: 0.05, trading_symbol: "NIFTY31DEC25000CE", exchange_token: "303" },
      { segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "FUT", instrument_key: "NSE_FO|NIFTY-FUT", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 75, tick_size: 0.05, trading_symbol: "NIFTY31DECFUT", exchange_token: "304" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "BSE_FO|SX-CE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000CE", exchange_token: "305" },
      { segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|SX-FUT", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DECFUT", exchange_token: "306" },

      // Excluded: BSE stock option
      { segment: "BSE_FO", name: "TCS", exchange: "BSE", instrument_type: "OPTSTK", option_type: "CE", instrument_key: "BSE_FO|TCS-CE", underlying_key: "BSE_EQ|INE467B01029", underlying_type: "EQ", expiry: "2026-12-31T15:00:00+05:30", strike_price: 4000, lot_size: 100, tick_size: 0.05, trading_symbol: "TCS31DEC4000CE", exchange_token: "401" },
      // Excluded: BANKEX option/future
      { segment: "BSE_FO", name: "BANKEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "BSE_FO|BANKEX-CE", underlying_key: "BSE_INDEX|BANKEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 60000, lot_size: 30, tick_size: 0.05, trading_symbol: "BANKEX31DEC60000CE", exchange_token: "402" },
      { segment: "BSE_FO", name: "BANKEX", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|BANKEX-FUT", underlying_key: "BSE_INDEX|BANKEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 30, tick_size: 0.05, trading_symbol: "BANKEX31DECFUT", exchange_token: "403" },
      // Excluded: SENSEX50 option/future
      { segment: "BSE_FO", name: "SENSEX50", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE", instrument_key: "BSE_FO|SENSEX50-PE", underlying_key: "BSE_INDEX|SENSEX50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 40000, lot_size: 60, tick_size: 0.05, trading_symbol: "SENSEX5031DEC40000PE", exchange_token: "404" },
      { segment: "BSE_FO", name: "SENSEX50", exchange: "BSE", instrument_type: "FUT", instrument_key: "BSE_FO|SENSEX50-FUT", underlying_key: "BSE_INDEX|SENSEX50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", lot_size: 60, tick_size: 0.05, trading_symbol: "SENSEX5031DECFUT", exchange_token: "405" },
      // Excluded: unapproved NSE index option
      { segment: "NSE_FO", name: "INDIA VIX", exchange: "NSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "NSE_FO|VIX-CE", underlying_key: "NSE_INDEX|India VIX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 15, lot_size: 1, tick_size: 0.05, trading_symbol: "INDIAVIX31DEC15CE", exchange_token: "406" },
      // Excluded: approved NSE index name on WRONG exchange
      { segment: "BSE_FO", name: "NIFTY 50", exchange: "BSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "BSE_FO|NIFTY-WRONG-CE", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 25000, lot_size: 75, tick_size: 0.05, trading_symbol: "NIFTY31DEC25000CE", exchange_token: "407" },
      { segment: "NSE_FO", name: "SENSEX", exchange: "NSE", instrument_type: "OPTIDX", option_type: "CE", instrument_key: "NSE_FO|SENSEX-WRONG-CE", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX", expiry: "2026-12-31T15:00:00+05:30", strike_price: 80000, lot_size: 20, tick_size: 0.05, trading_symbol: "SENSEX31DEC80000CE", exchange_token: "408" }
    ];

    const { batch, reconciliation, report } = buildUpstoxImport(rows, OPTS);
    expect(validateCompleteImportReport(report, "UPSTOX").ok).toBe(true);

    // Approved derivatives are imported
    expect(batch.mappings.some((m) => m.nativeIdentifier === "NSE_FO|NIFTY-CE")).toBe(true);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "NSE_FO|NIFTY-FUT")).toBe(true);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE_FO|SX-CE")).toBe(true);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE_FO|SX-FUT")).toBe(true);

    // Excluded derivatives produce no instrument/mapping/reconciliation entry
    const excluded = [
      "BSE_FO|TCS-CE", "BSE_FO|BANKEX-CE", "BSE_FO|BANKEX-FUT", "BSE_FO|SENSEX50-PE",
      "BSE_FO|SENSEX50-FUT", "NSE_FO|VIX-CE", "BSE_FO|NIFTY-WRONG-CE", "NSE_FO|SENSEX-WRONG-CE"
    ];
    for (const id of excluded) {
      expect(batch.mappings.some((m) => m.nativeIdentifier === id)).toBe(false);
      expect(reconciliation.activeNativeIdentifiers.has(id)).toBe(false);
      expect(batch.instruments.some((i) => i.sourceMeta?.instrument_key === id)).toBe(false);
    }

    // No force-imported underlyings for excluded-only references.
    // (NSE_INDEX|India VIX is now imported as a catalogue index under WP2;
    // its derivatives above remain excluded.)
    for (const id of ["BSE_INDEX|BANKEX", "BSE_INDEX|SENSEX50", "BSE_EQ|INE467B01029"]) {
      expect(batch.mappings.some((m) => m.nativeIdentifier === id)).toBe(false);
      expect(batch.instruments.some((i) => i.stableIdentifier === id)).toBe(false);
    }

    expect((batch.metadata?.optionsCoverage as any).skippedByReason.OPTION_UNDERLYING_OUT_OF_SCOPE).toBeGreaterThanOrEqual(5);
    expect((batch.metadata?.futuresCoverage as any).skippedByReason.FUTURE_UNDERLYING_OUT_OF_UNIVERSE).toBeGreaterThanOrEqual(2);
  });

  test("P0: product-scope gate rejects out-of-scope derivatives and prevents force-imported underlyings (FYERS)", () => {
    const files: Record<string, unknown> = {
      NSE_FO: {
        "NSE:RELIANCE31DEC3000CE": { fyToken: "301", exToken: 301, exSymbol: "RELIANCE", symTicker: "NSE:RELIANCE31DEC3000CE", exchangeName: "NSE", optType: "CE", underSym: "RELIANCE", underFyTok: "201", expiryDate: "1798692000", strikePrice: 3000, minLotSize: 250, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 3000 CE" },
        "NSE:NIFTY31DEC25000CE": { fyToken: "302", exToken: 302, exSymbol: "NIFTY", symTicker: "NSE:NIFTY31DEC25000CE", exchangeName: "NSE", optType: "CE", underSym: "NIFTY", underFyTok: "202", expiryDate: "1798692000", strikePrice: 25000, minLotSize: 75, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 25000 CE" },
        "NSE:NIFTY31DECFUT": { fyToken: "303", exToken: 303, exSymbol: "NIFTY", symTicker: "NSE:NIFTY31DECFUT", exchangeName: "NSE", optType: "XX", underSym: "NIFTY", underFyTok: "202", expiryDate: "1798692000", strikePrice: -1, minLotSize: 75, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        // Excluded: unapproved NSE index option
        "NSE:INDIAVIX31DEC15CE": { fyToken: "401", exToken: 401, exSymbol: "INDIA VIX", symTicker: "NSE:INDIAVIX31DEC15CE", exchangeName: "NSE", optType: "CE", underSym: "INDIA VIX", underFyTok: "203", expiryDate: "1798692000", strikePrice: 15, minLotSize: 1, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 15 CE" },
        // Excluded: SENSEX on wrong exchange (NSE)
        "NSE:SENSEX31DEC80000CE": { fyToken: "402", exToken: 402, exSymbol: "SENSEX", symTicker: "NSE:SENSEX31DEC80000CE", exchangeName: "NSE", optType: "CE", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: 80000, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 80000 CE" }
      },
      BSE_FO: {
        "BSE:SENSEX31DEC80000PE": { fyToken: "304", exToken: 304, exSymbol: "SENSEX", symTicker: "BSE:SENSEX31DEC80000PE", exchangeName: "BSE", optType: "PE", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: 80000, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 80000 PE" },
        "BSE:SENSEX31DEC80000CE": { fyToken: "305", exToken: 305, exSymbol: "SENSEX", symTicker: "BSE:SENSEX31DEC80000CE", exchangeName: "BSE", optType: "CE", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: 80000, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 80000 CE" },
        "BSE:SENSEX31DECFUT": { fyToken: "306", exToken: 306, exSymbol: "SENSEX", symTicker: "BSE:SENSEX31DECFUT", exchangeName: "BSE", optType: "XX", underSym: "SENSEX", underFyTok: "211", expiryDate: "1798692000", strikePrice: -1, minLotSize: 20, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        // Excluded: BSE stock option
        "BSE:TCS31DEC4000CE": { fyToken: "403", exToken: 403, exSymbol: "TCS", symTicker: "BSE:TCS31DEC4000CE", exchangeName: "BSE", optType: "CE", underSym: "TCS", underFyTok: "212", expiryDate: "1798692000", strikePrice: 4000, minLotSize: 100, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 4000 CE" },
        // Excluded: BANKEX option/future
        "BSE:BANKEX31DEC60000CE": { fyToken: "404", exToken: 404, exSymbol: "BANKEX", symTicker: "BSE:BANKEX31DEC60000CE", exchangeName: "BSE", optType: "CE", underSym: "BANKEX", underFyTok: "213", expiryDate: "1798692000", strikePrice: 60000, minLotSize: 30, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 60000 CE" },
        "BSE:BANKEX31DECFUT": { fyToken: "405", exToken: 405, exSymbol: "BANKEX", symTicker: "BSE:BANKEX31DECFUT", exchangeName: "BSE", optType: "XX", underSym: "BANKEX", underFyTok: "213", expiryDate: "1798692000", strikePrice: -1, minLotSize: 30, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        // Excluded: SENSEX50 option/future
        "BSE:SENSEX5031DEC40000PE": { fyToken: "406", exToken: 406, exSymbol: "SENSEX50", symTicker: "BSE:SENSEX5031DEC40000PE", exchangeName: "BSE", optType: "PE", underSym: "SENSEX50", underFyTok: "214", expiryDate: "1798692000", strikePrice: 40000, minLotSize: 60, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 40000 PE" },
        "BSE:SENSEX5031DECFUT": { fyToken: "407", exToken: 407, exSymbol: "SENSEX50", symTicker: "BSE:SENSEX5031DECFUT", exchangeName: "BSE", optType: "XX", underSym: "SENSEX50", underFyTok: "214", expiryDate: "1798692000", strikePrice: -1, minLotSize: 60, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 FUT" },
        // Excluded: NIFTY on wrong exchange (BSE)
        "BSE:NIFTY31DEC25000CE": { fyToken: "408", exToken: 408, exSymbol: "NIFTY", symTicker: "BSE:NIFTY31DEC25000CE", exchangeName: "BSE", optType: "CE", underSym: "NIFTY", underFyTok: "202", expiryDate: "1798692000", strikePrice: 25000, minLotSize: 75, tickSize: 0.05, tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 25000 CE" }
      },
      NSE_CM: {
        "NSE:RELIANCE-EQ": { fyToken: "201", exToken: 201, exSymbol: "RELIANCE", exSeries: "EQ", symTicker: "NSE:RELIANCE-EQ", exchangeName: "NSE", optType: "XX", isin: "INE002A01018", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Reliance Industries Ltd" },
        "NSE:NIFTY50-INDEX": { exInstType: 10, fyToken: "202", exToken: 202, exSymbol: "NIFTY", symTicker: "NSE:NIFTY50-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "NIFTY 50" },
        "NSE:INDIAVIX-INDEX": { exInstType: 10, fyToken: "203", exToken: 203, exSymbol: "INDIA VIX", symTicker: "NSE:INDIAVIX-INDEX", exchangeName: "NSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "INDIA VIX" }
      },
      BSE_CM: {
        "BSE:SENSEX-INDEX": { exInstType: 10, fyToken: "211", exToken: 211, exSymbol: "SENSEX", symTicker: "BSE:SENSEX-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "SENSEX" },
        "BSE:TCS-EQ": { fyToken: "212", exToken: 212, exSymbol: "TCS", exSeries: "EQ", symTicker: "BSE:TCS-EQ", exchangeName: "BSE", optType: "XX", isin: "INE467B01029", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Tata Consultancy Services Ltd" },
        "BSE:BANKEX-INDEX": { exInstType: 10, fyToken: "213", exToken: 213, exSymbol: "BANKEX", symTicker: "BSE:BANKEX-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "BANKEX" },
        "BSE:SENSEX50-INDEX": { exInstType: 10, fyToken: "214", exToken: 214, exSymbol: "SENSEX50", symTicker: "BSE:SENSEX50-INDEX", exchangeName: "BSE", optType: "XX", tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "SENSEX50" }
      }
    };

    const { batch, reconciliation, report } = buildFyersImport(files as any, FYERS_OPTS);
    expect(validateCompleteImportReport(report, "FYERS").ok).toBe(true);

    // Approved derivatives are imported
    expect(batch.mappings.some((m) => m.nativeIdentifier === "NSE:NIFTY31DEC25000CE")).toBe(true);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "NSE:NIFTY31DECFUT")).toBe(true);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE:SENSEX31DEC80000CE")).toBe(true);
    expect(batch.mappings.some((m) => m.nativeIdentifier === "BSE:SENSEX31DECFUT")).toBe(true);

    // Excluded derivatives produce no instrument/mapping/reconciliation entry
    const excluded = [
      "BSE:TCS31DEC4000CE", "BSE:BANKEX31DEC60000CE", "BSE:BANKEX31DECFUT",
      "BSE:SENSEX5031DEC40000PE", "BSE:SENSEX5031DECFUT", "NSE:INDIAVIX31DEC15CE",
      "BSE:NIFTY31DEC25000CE", "NSE:SENSEX31DEC80000CE"
    ];
    for (const id of excluded) {
      expect(batch.mappings.some((m) => m.nativeIdentifier === id)).toBe(false);
      expect(reconciliation.activeNativeIdentifiers.has(id)).toBe(false);
    }

    // No force-imported underlyings for excluded-only references.
    // (NSE:INDIAVIX-INDEX is now imported as a catalogue index under WP2;
    // its derivatives above remain excluded.)
    for (const id of ["BSE:BANKEX-INDEX", "BSE:SENSEX50-INDEX", "BSE:TCS-EQ"]) {
      expect(batch.mappings.some((m) => m.nativeIdentifier === id)).toBe(false);
    }

    expect((batch.metadata?.optionsCoverage as any).skippedByReason.OPTION_UNDERLYING_OUT_OF_SCOPE).toBeGreaterThanOrEqual(5);
    expect((batch.metadata?.futuresCoverage as any).skippedByReason.FUTURE_UNDERLYING_OUT_OF_UNIVERSE).toBeGreaterThanOrEqual(2);
  });
});

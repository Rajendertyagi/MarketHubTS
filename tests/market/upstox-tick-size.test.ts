/**
 * Upstox tick-size normalization: Upstox BOD `tick_size` is in paise
 * (5 = Rs 0.05); canonical `tickSize` is in rupees. FYERS `tickSize` is
 * already rupees and must not be converted. Raw Upstox values are preserved
 * in `sourceMeta.tick_size_raw` for audit. `strike_price` is already rupees
 * and is never divided.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SqliteCatalogRepository } from "../../packages/database/src/index";
import {
  CatalogSyncService, buildFyersImport, buildUpstoxImport, DERIVATIVE_SHARED_FIELD_CONFLICT
} from "../../packages/market-core/src/index";
import { upstoxTickSizeToRupees } from "../../packages/market-core/src/sync/upstox-master";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = "2026-11-24T06:00:00.000Z";
const OPTS = { now: NOW, sourceVersion: "tick-size-fixture-v1", sourceObservedAt: NOW };
const EXPIRY = "2026-12-31T15:00:00+05:30";

const relianceEq = {
  segment: "NSE_EQ", name: "RELIANCE INDUSTRIES LTD", exchange: "NSE", isin: "INE002A01018",
  instrument_type: "EQ", instrument_key: "NSE_EQ|INE002A01018", lot_size: 1,
  freeze_quantity: 100000, exchange_token: "2885", tick_size: 5,
  trading_symbol: "RELIANCE", short_name: "RELIANCE"
};
const niftyIndex = {
  segment: "NSE_INDEX", name: "NIFTY 50", exchange: "NSE", instrument_type: "INDEX",
  instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "9999", tick_size: null,
  trading_symbol: "NIFTY 50", short_name: "NIFTY"
};
const sensexIndex = {
  segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX",
  instrument_key: "BSE_INDEX|SENSEX", exchange_token: "9998", tick_size: null,
  trading_symbol: "SENSEX", short_name: "SENSEX"
};

function stockOptionRow(tickSize: unknown) {
  return {
    segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE",
    instrument_key: "NSE_FO|REL-CE-1", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQ",
    expiry: EXPIRY, strike_price: 3000, lot_size: 250, tick_size: tickSize,
    freeze_quantity: 10000, trading_symbol: "RELIANCE26DEC3000CE", exchange_token: "111"
  };
}
function indexOptionRowNse(tickSize: unknown) {
  return {
    segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "OPTIDX", option_type: "PE",
    instrument_key: "NSE_FO|NIFTY-PE-1", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX",
    expiry: EXPIRY, strike_price: 25000, lot_size: 75, tick_size: tickSize,
    freeze_quantity: 5000, trading_symbol: "NIFTY26DEC25000PE", exchange_token: "222"
  };
}
function indexOptionRowBse(tickSize: unknown) {
  return {
    segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE",
    instrument_key: "BSE_FO|SENSEX-PE-1", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX",
    expiry: EXPIRY, strike_price: 80000, lot_size: 15, tick_size: tickSize,
    freeze_quantity: 3000, trading_symbol: "SENSEX26DEC80000PE", exchange_token: "444"
  };
}
function stockFutureRow(tickSize: unknown) {
  return {
    segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "FUT",
    instrument_key: "NSE_FO|REL-FUT-1", underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQUITY",
    expiry: EXPIRY, lot_size: 250, tick_size: tickSize,
    freeze_quantity: 10000, trading_symbol: "RELIANCE26DECFUT", exchange_token: "555"
  };
}
function indexFutureRowNse(tickSize: unknown) {
  return {
    segment: "NSE_FO", name: "NIFTY 50", exchange: "NSE", instrument_type: "FUT",
    instrument_key: "NSE_FO|NIFTY-FUT-1", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX",
    expiry: EXPIRY, lot_size: 75, tick_size: tickSize,
    freeze_quantity: 5000, trading_symbol: "NIFTY26DECFUT", exchange_token: "101"
  };
}
function indexFutureRowBse(tickSize: unknown) {
  return {
    segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "FUT",
    instrument_key: "BSE_FO|SENSEX-FUT-1", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX",
    expiry: EXPIRY, lot_size: 20, tick_size: tickSize,
    freeze_quantity: 3000, trading_symbol: "SENSEX26DECFUT", exchange_token: "107"
  };
}

function fyersFilesWithTick(tickSize: unknown) {
  return {
    NSE_CM: {
      "NSE:RELIANCE-EQ": {
        fyToken: "101000000015982", exToken: 15982, exSymbol: "RELIANCE", exSeries: "EQ", exInstType: 5,
        symTicker: "NSE:RELIANCE-EQ", exchangeName: "NSE", optType: "XX", isin: "INE002A01018",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "Reliance Industries Ltd"
      }
    },
    NSE_FO: {
      "NSE:RELIANCE26DEC3000CE": {
        fyToken: "1011270223158568", exToken: 158568, exSymbol: "RELIANCE",
        symTicker: "NSE:RELIANCE26DEC3000CE", exchangeName: "NSE", optType: "CE",
        underSym: "RELIANCE", underFyTok: "101000000015982", expiryDate: "1798692000",
        strikePrice: 3000, minLotSize: 250, tickSize, qtyFreeze: "10000",
        tradeStatus: 1, lastUpdate: "2026-11-23", symDetails: "31 Dec 26 3000 CE"
      }
    }
  } as any;
}

describe("upstoxTickSizeToRupees helper", () => {
  const cases: Array<[unknown, number, string]> = [
    [5, 0.05, "0.05"],
    [1, 0.01, "0.01"],
    [10, 0.1, "0.1"],
    [50, 0.5, "0.5"],
    [0.25, 0.0025, "0.0025"],
    [20, 0.2, "0.2"],
    [100, 1, "1"],
    ["5", 0.05, "0.05"],
    ["0.25", 0.0025, "0.0025"],
    [2.5, 0.025, "0.025"]
  ];
  for (const [raw, expected, expectedText] of cases) {
    test(`${String(raw)} paise -> ${expectedText} rupees (exact string)`, () => {
      const converted = upstoxTickSizeToRupees(raw);
      expect(converted).toBe(expected);
      expect(String(converted)).toBe(expectedText);
    });
  }

  test("null/absent/non-numeric stays absent", () => {
    expect(upstoxTickSizeToRupees(null)).toBeUndefined();
    expect(upstoxTickSizeToRupees(undefined)).toBeUndefined();
    expect(upstoxTickSizeToRupees("")).toBeUndefined();
    expect(upstoxTickSizeToRupees("abc")).toBeUndefined();
    expect(upstoxTickSizeToRupees(Number.NaN)).toBeUndefined();
    expect(upstoxTickSizeToRupees({})).toBeUndefined();
  });

  test("zero stays zero (futures validation still rejects it downstream)", () => {
    expect(upstoxTickSizeToRupees(0)).toBe(0);
  });
});

describe("Upstox options: paise -> rupees per segment, raw preserved, strike untouched", () => {
  const matrix: Array<[unknown, number]> = [
    [5, 0.05], [1, 0.01], [10, 0.1], [50, 0.5], [0.25, 0.0025]
  ];

  for (const [raw, expected] of matrix) {
    test(`NSE_FO stock option tick_size ${String(raw)} -> ${expected}`, () => {
      const { batch } = buildUpstoxImport([relianceEq, stockOptionRow(raw)], OPTS);
      const opt = batch.instruments.find((i) => i.derivative?.optionType === "CE")!;
      expect(opt.derivative?.tickSize).toBe(expected);
      expect(String(opt.derivative?.tickSize)).toBe(String(expected));
      expect(opt.sourceMeta?.tick_size_raw).toBe(raw);
      expect(opt.derivative?.strike).toBe(3000); // strike_price is already rupees
    });
  }

  test("NSE_FO index option and BSE_FO index option convert identically (no segment restriction)", () => {
    const { batch } = buildUpstoxImport(
      [niftyIndex, sensexIndex, indexOptionRowNse(5), indexOptionRowBse(5)], OPTS
    );
    const nseOpt = batch.instruments.find((i) => i.exchange === "NSE" && i.derivative?.optionType === "PE")!;
    const bseOpt = batch.instruments.find((i) => i.exchange === "BSE" && i.derivative?.optionType === "PE")!;
    expect(nseOpt.derivative?.tickSize).toBe(0.05);
    expect(bseOpt.derivative?.tickSize).toBe(0.05);
    expect(nseOpt.sourceMeta?.tick_size_raw).toBe(5);
    expect(bseOpt.sourceMeta?.tick_size_raw).toBe(5);
    expect(nseOpt.derivative?.strike).toBe(25000);
    expect(bseOpt.derivative?.strike).toBe(80000);
  });

  test("null tick_size on an option stays absent, raw recorded as null", () => {
    const { batch } = buildUpstoxImport([relianceEq, stockOptionRow(null)], OPTS);
    const opt = batch.instruments.find((i) => i.derivative?.optionType === "CE")!;
    expect(opt.derivative?.tickSize).toBeUndefined();
    expect("tickSize" in (opt.derivative ?? {})).toBe(false);
    expect(opt.sourceMeta?.tick_size_raw).toBeNull();
  });

  test("absent tick_size on an option stays absent, raw recorded as null", () => {
    const row: Record<string, unknown> = { ...stockOptionRow(5) };
    delete row.tick_size;
    const { batch } = buildUpstoxImport([relianceEq, row], OPTS);
    const opt = batch.instruments.find((i) => i.derivative?.optionType === "CE")!;
    expect(opt.derivative?.tickSize).toBeUndefined();
    expect(opt.sourceMeta?.tick_size_raw).toBeNull();
  });

  test("index underlying with null tick_size imports as a plain INDEX (no tickSize invented)", () => {
    const { batch } = buildUpstoxImport([niftyIndex, indexOptionRowNse(5)], OPTS);
    const idx = batch.instruments.find((i) => i.instrumentCategory === "INDEX")!;
    expect(idx.derivative).toBeUndefined();
  });
});

describe("Upstox futures: paise -> rupees per segment, raw preserved", () => {
  const matrix: Array<[unknown, number]> = [
    [5, 0.05], [1, 0.01], [10, 0.1], [50, 0.5], [0.25, 0.0025]
  ];

  for (const [raw, expected] of matrix) {
    test(`NSE_FO stock future tick_size ${String(raw)} -> ${expected}`, () => {
      const { batch } = buildUpstoxImport([relianceEq, stockFutureRow(raw)], OPTS);
      const fut = batch.instruments.find((i) => i.instrumentCategory === "STOCK_FUTURE")!;
      expect(fut.derivative?.tickSize).toBe(expected);
      expect(String(fut.derivative?.tickSize)).toBe(String(expected));
      expect(fut.sourceMeta?.tick_size_raw).toBe(raw);
    });
  }

  test("NSE_FO index future and BSE_FO index future convert identically", () => {
    const { batch } = buildUpstoxImport(
      [niftyIndex, sensexIndex, indexFutureRowNse(5), indexFutureRowBse(5)], OPTS
    );
    const nseFut = batch.instruments.find((i) => i.exchange === "NSE" && i.instrumentCategory === "INDEX_FUTURE")!;
    const bseFut = batch.instruments.find((i) => i.exchange === "BSE" && i.instrumentCategory === "INDEX_FUTURE")!;
    expect(nseFut.derivative?.tickSize).toBe(0.05);
    expect(bseFut.derivative?.tickSize).toBe(0.05);
    expect(nseFut.sourceMeta?.tick_size_raw).toBe(5);
    expect(bseFut.sourceMeta?.tick_size_raw).toBe(5);
  });

  test("futures with null/absent tick_size remain invalid (existing fail-closed validation)", () => {
    for (const raw of [null, undefined]) {
      const row: Record<string, unknown> = { ...stockFutureRow(raw) };
      if (raw === undefined) delete row.tick_size;
      const { batch, report } = buildUpstoxImport([relianceEq, row], OPTS);
      expect(batch.instruments.some((i) => i.instrumentCategory === "STOCK_FUTURE")).toBe(false);
      expect(report.invalidRows).toBeGreaterThan(0);
    }
  });
});

describe("FYERS tickSize is untouched (already rupees)", () => {
  test("FYERS 0.05 stays 0.05 and 0.2 stays 0.2", () => {
    const a = buildFyersImport(fyersFilesWithTick(0.05), OPTS);
    expect(a.batch.instruments.find((i) => i.derivative?.optionType === "CE")?.derivative?.tickSize).toBe(0.05);
    const b = buildFyersImport(fyersFilesWithTick(0.2), OPTS);
    expect(b.batch.instruments.find((i) => i.derivative?.optionType === "CE")?.derivative?.tickSize).toBe(0.2);
  });

  test("FYERS 5 stays 5 (no paise division applied to FYERS)", () => {
    const { batch } = buildFyersImport(fyersFilesWithTick(5), OPTS);
    expect(batch.instruments.find((i) => i.derivative?.optionType === "CE")?.derivative?.tickSize).toBe(5);
  });
});

describe("cross-provider convergence: Upstox raw 5 (paise) == FYERS 0.05 (rupees)", () => {
  function upstoxBatch() {
    // Expiry 2026-12-31 to match the FYERS epoch fixture below (1798692000).
    const rows = [relianceEq, { ...stockOptionRow(5), expiry: "2026-12-31T15:00:00+05:30" }];
    return buildUpstoxImport(rows, OPTS);
  }
  function fyersBatch() {
    return buildFyersImport(fyersFilesWithTick(0.05), OPTS);
  }

  test("batch-level: equal canonical tickSize, no tickSize shared-field conflict either order", async () => {
    const up = upstoxBatch();
    const fy = fyersBatch();
    const upOpt = up.batch.instruments.find((i) => i.derivative?.optionType === "CE")!;
    const fyOpt = fy.batch.instruments.find((i) => i.derivative?.optionType === "CE")!;
    expect(upOpt.canonicalId).toBe(fyOpt.canonicalId);
    expect(upOpt.derivative?.tickSize).toBe(0.05);
    expect(fyOpt.derivative?.tickSize).toBe(0.05);
    expect(upOpt.derivative?.tickSize).toBe(fyOpt.derivative?.tickSize);
    expect(upOpt.sourceMeta?.tick_size_raw).toBe(5);

    for (const order of ["up-first", "fy-first"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "tick-conv-"));
      const handle = openDatabase({ dbPath: join(dir, "test.sqlite"), migrate: true });
      try {
        const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
        const sync = new CatalogSyncService(repo);
        const first = order === "up-first" ? up.batch : fy.batch;
        const second = order === "up-first" ? fy.batch : up.batch;
        expect((await sync.applyBatch(first)).status).toBe("COMPLETED");
        const secondResult = await sync.applyBatch(second);
        expect(secondResult.status).toBe("COMPLETED");
        const tickConflicts = secondResult.conflicts.filter(
          (c) => c.type === DERIVATIVE_SHARED_FIELD_CONFLICT && (c.details as any)?.field === "tickSize"
        );
        expect(tickConflicts).toEqual([]);
        const stored = await repo.getInstrumentByCanonicalId(upOpt.canonicalId);
        expect(stored?.derivative?.tickSize).toBe(0.05);
        expect(String(stored?.derivative?.tickSize)).toBe("0.05");
      } finally {
        closeDatabaseHandle(handle);
        removeTempDir(dir);
      }
    }
  });
});

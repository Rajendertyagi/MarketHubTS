/**
 * Catalog completeness (WP2/WP3): full NSE cash-index catalogue import,
 * official FYERS exInstType detection, symbol-based index identity, and the
 * bounded catalog-search category filter.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultMigrationsFolder, openDatabase, runMigrations, SqliteCatalogRepository
} from "../../packages/database/src/index";
import {
  buildFyersImport, buildUpstoxImport, computeIdentityKey
} from "../../packages/market-core/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = "2026-12-08T06:00:00.000Z";
const OPTS = { now: NOW, sourceVersion: "wp2-test", sourceObservedAt: NOW };

describe("WP2 index identity", () => {
  test("index identity is symbol-based, not token-based", () => {
    const a = computeIdentityKey({
      exchange: "NSE", segment: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "NIFTY 50", exchangeSecurityId: "26000", stableIdentifier: "NIFTY 50"
    });
    const b = computeIdentityKey({
      exchange: "NSE", segment: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "NIFTY", exchangeSecurityId: "999001", stableIdentifier: "NIFTY"
    });
    // Different provider tokens/symbols for the same index still differ here;
    // the shared basis is the normalized symbol each importer passes.
    expect(a).toContain("CODE:NIFTY50");
    expect(b).toContain("CODE:NIFTY");
    const c = computeIdentityKey({
      exchange: "NSE", segment: "INDEX", instrumentCategory: "INDEX",
      canonicalSymbol: "NIFTY", exchangeSecurityId: "26000", stableIdentifier: "NIFTY"
    });
    expect(c).toBe(b);
  });
});

describe("WP2 full NSE index catalogue import", () => {
  test("Upstox: unreferenced NSE index imported; BSE non-SENSEX index excluded", () => {
    const rows = [
      {
        segment: "NSE_INDEX", name: "NIFTY 50", exchange: "NSE", instrument_type: "INDEX",
        instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "26000", tick_size: 5,
        trading_symbol: "NIFTY", short_name: "NIFTY"
      },
      {
        segment: "NSE_INDEX", name: "Nifty Sector Index", exchange: "NSE", instrument_type: "INDEX",
        instrument_key: "NSE_INDEX|Nifty Sector", exchange_token: "26999", tick_size: 5,
        trading_symbol: "NIFTYSECTOR", short_name: "NIFTYSECTOR"
      },
      {
        segment: "BSE_INDEX", name: "BANKEX", exchange: "BSE", instrument_type: "INDEX",
        instrument_key: "BSE_INDEX|BANKEX", exchange_token: "12", tick_size: 5,
        trading_symbol: "BANKEX", short_name: "BANKEX"
      },
      {
        segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX",
        instrument_key: "BSE_INDEX|SENSEX", exchange_token: "1", tick_size: 5,
        trading_symbol: "SENSEX", short_name: "SENSEX"
      }
    ];
    const { batch, reconciliation } = buildUpstoxImport(rows as never, OPTS);
    const symbols = batch.instruments.map((i) => i.canonicalSymbol);
    expect(symbols).toContain("NIFTYSECTOR");
    expect(symbols).toContain("SENSEX");
    expect(symbols).not.toContain("BANKEX");
    expect(reconciliation.activeNativeIdentifiers.has("NSE_INDEX|Nifty Sector")).toBe(true);
    // Symbol-based identity: no token in the identity key.
    const sector = batch.instruments.find((i) => i.canonicalSymbol === "NIFTYSECTOR")!;
    expect(sector.identityKey).toContain("CODE:NIFTYSECTOR");
    expect(sector.identityKey).not.toContain("26999");
  });

  test("FYERS: exInstType=10 is INDEX even without INDEX in ticker; string-only rows are not INDEX", () => {
    const files = {
      NSE_CM: {
        "NSE:NEWIDX-INDEX": {
          fyToken: "101000000026100", exToken: 26100, exSymbol: "NEWIDX", exSeries: "XX", exInstType: 10,
          symTicker: "NSE:NEWIDX-INDEX", exchangeName: "NSE", optType: "XX", isin: "",
          tradeStatus: 1, lastUpdate: "2026-12-07", symDetails: "New Index"
        },
        "NSE:FAKEIDX-EQ": {
          fyToken: "101000000026101", exToken: 26101, exSymbol: "FAKEINDEX", exSeries: "EQ", exInstType: 5,
          symTicker: "NSE:FAKEINDEX-EQ", exchangeName: "NSE", optType: "XX", isin: "INE000A01001",
          tradeStatus: 1, lastUpdate: "2026-12-07", symDetails: "Fake Index Ltd"
        }
      }
    };
    const { batch } = buildFyersImport(files as never, OPTS);
    const bySymbol = new Map(batch.instruments.map((i) => [i.canonicalSymbol, i.instrumentCategory]));
    expect(bySymbol.get("NEWIDX")).toBe("INDEX");
    // FAKEINDEX is an unreferenced EQ row: not imported at all.
    expect(bySymbol.has("FAKEINDEX")).toBe(false);
  });

  test("cross-provider: same index symbol from both providers shares one canonical ID", () => {
    const up = buildUpstoxImport([{
      segment: "NSE_INDEX", name: "NIFTY 50", exchange: "NSE", instrument_type: "INDEX",
      instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "26000", tick_size: 5,
      trading_symbol: "NIFTY", short_name: "NIFTY"
    }] as never, OPTS);
    const fy = buildFyersImport({
      NSE_CM: {
        "NSE:NIFTY50-INDEX": {
          fyToken: "101000000026000", exToken: 999001, exSymbol: "NIFTY", exSeries: "XX", exInstType: 10,
          symTicker: "NSE:NIFTY50-INDEX", exchangeName: "NSE", optType: "XX", isin: "",
          tradeStatus: 1, lastUpdate: "2026-12-07", symDetails: "NIFTY 50"
        }
      }
    } as never, OPTS);
    const upIdx = up.batch.instruments.find((i) => i.instrumentCategory === "INDEX")!;
    const fyIdx = fy.batch.instruments.find((i) => i.instrumentCategory === "INDEX")!;
    expect(upIdx.canonicalId).toBe(fyIdx.canonicalId);
  });
});

describe("WP2 migration 0009 index identity merge", () => {
  /** Copy of the drizzle folder truncated before 0009 (pre-0009 state). */
  function pre0009Folder(dir: string): string {
    const folder = join(dir, "drizzle-pre0009");
    cpSync(defaultMigrationsFolder, folder, { recursive: true });
    rmSync(join(folder, "0009_index_symbol_identity.sql"));
    const journalPath = join(folder, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number }> };
    journal.entries = journal.entries.filter((e) => e.idx < 9);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    return folder;
  }

  function seedTokenPair(sql: ReturnType<typeof openDatabase>["sqlite"]) {
    const seed = (id: string, key: string, secId: string | null, stable: string) => {
      sql.query(`INSERT INTO canonical_instruments
        (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, exchange_security_id, stable_identifier, trading_status, lifecycle_status, created_at, updated_at)
        VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'NIFTY', 'NIFTY', ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(id, key, secId, stable, NOW, NOW);
    };
    seed("cat:v1|NSE|INDEX|INDEX|CODE:26000", "v1|NSE|INDEX|INDEX|CODE:26000", "26000", "NSE_INDEX|Nifty 50");
    seed("cat:v1|NSE|INDEX|INDEX|CODE:101000000026000", "v1|NSE|INDEX|INDEX|CODE:101000000026000", null, "101000000026000");
    sql.query(`INSERT INTO provider_instrument_mappings
      (provider, native_identifier, canonical_id, exchange, segment, status, valid_from, created_at, updated_at)
      VALUES ('UPSTOX', 'NSE_INDEX|Nifty 50', 'cat:v1|NSE|INDEX|INDEX|CODE:26000', 'NSE', 'NSE_INDEX', 'ACTIVE', ?, ?, ?)`).run(NOW, NOW, NOW);
    sql.query(`INSERT INTO provider_instrument_mappings
      (provider, native_identifier, canonical_id, exchange, segment, status, valid_from, created_at, updated_at)
      VALUES ('FYERS', 'NSE:NIFTY50-INDEX', 'cat:v1|NSE|INDEX|INDEX|CODE:101000000026000', 'NSE', 'NSE_CM', 'ACTIVE', ?, ?, ?)`).run(NOW, NOW, NOW);
    // Derivative in importer format: embedded underlying ID is uppercased.
    const derivId = "cat:v1|NSE|FO|INDEX_OPTION|CAT:V1|NSE|INDEX|INDEX|CODE:101000000026000|2026-12-29|25000|CE";
    sql.query(`INSERT INTO canonical_instruments
      (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
      VALUES (?, 'v1|NSE|FO|INDEX_OPTION|CAT:V1|NSE|INDEX|INDEX|CODE:101000000026000|2026-12-29|25000|CE', 1, 'NSE', 'NSE_FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', 'ACTIVE', 'ACTIVE', ?, ?)`).run(derivId, NOW, NOW);
    sql.query(`INSERT INTO derivative_contracts
      (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, created_at, updated_at)
      VALUES (?, 'NSE', 'NSE_FO', 'INDEX_OPTION', 'cat:v1|NSE|INDEX|INDEX|CODE:101000000026000', '2026-12-29', '25000', 'CE', '25000', 'CE', 75, 0.05, ?, ?)`).run(derivId, NOW, NOW);
    sql.query(`INSERT INTO historical_candles
      (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
      VALUES (?, '1day', 1798500000000, 1, 1, 1, 1, 0, 0, 'FYERS', '{}', ?)`).run(derivId, NOW);
    return derivId;
  }

  test("pending-0009 path merges pair, rewrites derivative embeds, and is idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wp2-0009-"));
    const dbPath = join(dir, "test.sqlite");
    const handle = openDatabase({ dbPath });
    try {
      runMigrations(handle.db, { migrationsFolder: pre0009Folder(dir), sqlite: handle.sqlite });
      const derivId = seedTokenPair(handle.sqlite);

      // Real pending path: preflight + SQL merge + derivative repair.
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      const sql = handle.sqlite;
      const rows = sql.query("SELECT canonical_id, identity_key FROM canonical_instruments WHERE instrument_category='INDEX'").all() as Array<{ canonical_id: string; identity_key: string }>;
      expect(rows.length).toBe(1);
      expect(rows[0]!.identity_key).toBe("v1|NSE|INDEX|INDEX|CODE:NIFTY");
      const maps = sql.query("SELECT provider, canonical_id FROM provider_instrument_mappings ORDER BY provider").all() as Array<{ provider: string; canonical_id: string }>;
      expect(maps.length).toBe(2);
      expect(new Set(maps.map((m) => m.canonical_id)).size).toBe(1);
      const deriv = sql.query("SELECT canonical_id, underlying_canonical_id FROM derivative_contracts").get() as { canonical_id: string; underlying_canonical_id: string };
      expect(deriv.underlying_canonical_id).toBe(rows[0]!.canonical_id);
      expect(deriv.canonical_id).toContain("CODE:NIFTY|2026-12-29|25000|CE");
      expect(deriv.canonical_id).not.toContain("101000000026000");
      const candle = sql.query("SELECT canonical_id FROM historical_candles").get() as { canonical_id: string };
      expect(candle.canonical_id).toBe(deriv.canonical_id);
      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);
      expect(derivId).toContain("CODE:101000000026000");

      // Idempotent: a second run changes nothing.
      const before = sql.query("SELECT count(*) n FROM canonical_instruments").get() as { n: number };
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      const after = sql.query("SELECT count(*) n FROM canonical_instruments").get() as { n: number };
      expect(after.n).toBe(before.n);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("preflight fails closed on an unclean index symbol", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wp2-0009-preflight-"));
    const dbPath = join(dir, "test.sqlite");
    const handle = openDatabase({ dbPath });
    try {
      runMigrations(handle.db, { migrationsFolder: pre0009Folder(dir), sqlite: handle.sqlite });
      handle.sqlite.query(`INSERT INTO canonical_instruments
        (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
        VALUES ('cat:v1|NSE|INDEX|INDEX|CODE:999', 'v1|NSE|INDEX|INDEX|CODE:999', 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'NIFTY-50', 'NIFTY-50', 'ACTIVE', 'ACTIVE', ?, ?)`).run(NOW, NOW);
      expect(() => runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite }))
        .toThrow("MIGRATION_0009_VALIDATION_FAILED");
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);
});

describe("WP3 catalog search category filter", () => {
  test("searchInstruments filters by category and allows empty text with category", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wp2-search-"));
    const dbPath = join(dir, "test.sqlite");
    const handle = openDatabase({ dbPath });
    try {
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
      const seed = (id: string, cat: string, sym: string) => {
        handle.sqlite.query(`INSERT INTO canonical_instruments
          (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
          VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', ?, ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(id, id.replace("cat:", ""), cat, sym, sym, NOW, NOW);
      };
      seed("cat:v1|NSE|INDEX|INDEX|CODE:NIFTY", "INDEX", "NIFTY");
      seed("cat:v1|NSE|CASH|EQUITY|ISIN:INE1", "EQUITY", "NIFTYBEES");
      // F2: default search only returns canonicals with a current mapping.
      for (const [id, sym] of [["cat:v1|NSE|INDEX|INDEX|CODE:NIFTY", "NIFTY"], ["cat:v1|NSE|CASH|EQUITY|ISIN:INE1", "NIFTYBEES"]] as const) {
        handle.sqlite.query(`INSERT INTO provider_instrument_mappings
          (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, source_meta_json, valid_from, valid_to, created_at, updated_at)
          VALUES ('UPSTOX', ?, ?, 'NSE', 'INDEX', ?, 'ACTIVE', '{}', ?, NULL, ?, ?)`).run(`NSE_INDEX|${sym}`, id, sym, NOW, NOW, NOW);
      }
      const byCategory = await repo.searchInstruments({ text: "", limit: 10, category: "INDEX" });
      expect(byCategory.map((i) => i.canonicalSymbol)).toEqual(["NIFTY"]);
      const byText = await repo.searchInstruments({ text: "NIFTY", limit: 10 });
      expect(byText.length).toBe(2);
      const byBoth = await repo.searchInstruments({ text: "NIFTY", limit: 10, category: "EQUITY" });
      expect(byBoth.map((i) => i.canonicalSymbol)).toEqual(["NIFTYBEES"]);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);
});

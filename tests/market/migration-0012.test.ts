/**
 * Migration 0012 FYERS index-derivative repair: contract-less stale
 * derivatives (dangling root underlying) are merged into their Upstox
 * survivor (COLLIDE) or renamed + reconstructed from the pinned FYERS
 * master (FREE). All DBs are temp; masters are injected fixtures except
 * the file-hash tests, which write small temp master files.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPROVED_0012_SNAPSHOT, MIGRATION_0012_MARKER_KEY, defaultMigrationsFolder, hasStaleDerivativeEmbed,
  openDatabase, repair0012, runMigrations
} from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = "2026-12-08T06:00:00.000Z";
const EXPIRY = "2026-12-29";
const EXPIRY_EPOCH = String(Math.floor(Date.parse("2026-12-29T00:00:00.000Z") / 1000));
const OLD_CODE = "101000000026000";
const NATIVE = "NSE:NIFTY26DEC25000CE";

type Sql = ReturnType<typeof openDatabase>["sqlite"];

function newUnderlying(exchange = "NSE", symbol = "NIFTY"): string {
  return `cat:v1|${exchange}|INDEX|INDEX|CODE:${symbol.toUpperCase()}`;
}
function derivIds(opts: { oldCode?: string; symbol?: string; exchange?: string; expiry?: string; strike?: string; opt?: string } = {}) {
  const exchange = opts.exchange ?? "NSE";
  const symbol = opts.symbol ?? "NIFTY";
  const expiry = opts.expiry ?? EXPIRY;
  const strike = opts.strike ?? "25000";
  const opt = opts.opt ?? "CE";
  const oldUnderlying = `cat:v1|${exchange}|INDEX|INDEX|CODE:${opts.oldCode ?? OLD_CODE}`;
  const oldId = `cat:v1|${exchange}|FO|INDEX_OPTION|${oldUnderlying.toUpperCase()}|${expiry}|${strike}|${opt}`;
  const oldIk = `v1|${exchange}|FO|INDEX_OPTION|${oldUnderlying.toUpperCase()}|${expiry}|${strike}|${opt}`;
  const newId = `cat:v1|${exchange}|FO|INDEX_OPTION|${newUnderlying(exchange, symbol).toUpperCase()}|${expiry}|${strike}|${opt}`;
  const newIk = `v1|${exchange}|FO|INDEX_OPTION|${newUnderlying(exchange, symbol).toUpperCase()}|${expiry}|${strike}|${opt}`;
  return { oldId, oldIk, newId, newIk, oldUnderlying, newUnderlying: newUnderlying(exchange, symbol) };
}

function seedIndex(sql: Sql, symbol = "NIFTY", exchange = "NSE"): string {
  const id = newUnderlying(exchange, symbol);
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, ?, 'INDEX', 'INDEX', 'INDEX', ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(id, id.replace("cat:", ""), exchange, symbol, symbol, NOW, NOW);
  return id;
}

function seedStale(sql: Sql, opts: Parameters<typeof derivIds>[0] & { native?: string } = {}): string {
  const ids = derivIds(opts);
  const exchange = opts.exchange ?? "NSE";
  const symbol = opts.symbol ?? "NIFTY";
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, ?, 'FO', 'DERIVATIVE', 'INDEX_OPTION', ?, ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(ids.oldId, ids.oldIk, exchange, symbol, symbol, ids.oldUnderlying, NOW, NOW);
  return ids.oldId;
}

function seedSurvivor(sql: Sql, opts: Parameters<typeof derivIds>[0] = {}, contract: Record<string, unknown> = {}): string {
  const ids = derivIds(opts);
  const exchange = opts.exchange ?? "NSE";
  const symbol = opts.symbol ?? "NIFTY";
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, ?, 'FO', 'DERIVATIVE', 'INDEX_OPTION', ?, ?, ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(ids.newId, ids.newIk, exchange, symbol, symbol, ids.newUnderlying, NOW, NOW);
  sql.query(`INSERT INTO derivative_contracts
    (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, quantity_freeze, contract_lifecycle_status, contract_source, contract_observed_at, created_at, updated_at)
    VALUES (?, ?, 'FO', 'INDEX_OPTION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    ids.newId, exchange, ids.newUnderlying, opts.expiry ?? EXPIRY, opts.strike ?? "25000", opts.opt ?? "CE", opts.strike ?? "25000", opts.opt ?? "CE",
    contract.lot_size ?? 75, contract.tick_size ?? "5", contract.quantity_freeze ?? 1800,
    contract.contract_lifecycle_status ?? null, contract.contract_source ?? "UPSTOX_BOD_MASTER",
    contract.contract_observed_at ?? "2026-11-26T23:59:40.000Z", NOW, NOW);
  return ids.newId;
}

function seedMapping(sql: Sql, provider: string, native: string, canonicalId: string, opts: { status?: string; validFrom?: string; validTo?: string | null; provenanceJson?: string | null } = {}) {
  sql.query(`INSERT INTO provider_instrument_mappings
    (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, provenance_json, valid_from, valid_to, created_at, updated_at)
    VALUES (?, ?, ?, 'NSE', 'NSE_FO', ?, ?, ?, ?, ?, ?, ?)`).run(
    provider, native, canonicalId, native, opts.status ?? "ACTIVE", opts.provenanceJson ?? null,
    opts.validFrom ?? NOW, opts.validTo ?? null, NOW, NOW);
}

function seedHistory(sql: Sql, canonicalId: string, opts: Record<string, unknown> = {}) {
  sql.query(`INSERT INTO instrument_identifier_history
    (canonical_id, identifier_type, identifier_namespace, identifier_value, identifier_normalized, exchange, segment, exchange_scope, segment_scope, source, provenance_json, valid_from, valid_to, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    canonicalId,
    opts.identifier_type ?? "SYMBOL", opts.identifier_namespace ?? "NSE",
    opts.identifier_value ?? "NIFTY", opts.identifier_normalized ?? "NIFTY",
    opts.exchange ?? "NSE", opts.segment ?? "FO",
    opts.exchange_scope ?? "NSE", opts.segment_scope ?? "FO",
    opts.source ?? "FYERS_SYMBOL_MASTER", opts.provenance_json ?? null,
    opts.valid_from ?? null, opts.valid_to ?? null, opts.status ?? "CURRENT",
    opts.created_at ?? NOW, opts.updated_at ?? NOW);
}

function seedAlias(sql: Sql, canonicalId: string, opts: Record<string, unknown> = {}) {
  sql.query(`INSERT INTO instrument_aliases
    (canonical_id, alias, alias_normalized, alias_type, source, exchange, segment, exchange_scope, segment_scope, status, provenance_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    canonicalId,
    opts.alias ?? "NIFTY", opts.alias_normalized ?? "NIFTY", opts.alias_type ?? "SYMBOL",
    opts.source ?? "FYERS_SYMBOL_MASTER", opts.exchange ?? "NSE", opts.segment ?? "FO",
    opts.exchange_scope ?? "NSE", opts.segment_scope ?? "FO", opts.status ?? "ACTIVE",
    opts.provenance_json ?? null, opts.created_at ?? NOW, opts.updated_at ?? NOW);
}

function masterRow(native: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fyToken: "101126122935000", exToken: 1, exSymbol: "NIFTY", underFyTok: OLD_CODE, underSym: "NIFTY",
    expiryDate: EXPIRY_EPOCH, optType: "CE", strikePrice: 25000, minLotSize: 75, tickSize: 0.05,
    qtyFreeze: "1800", tradeStatus: 1, lastUpdate: "2026-12-10", symTicker: native, exchange: 10, segment: 11,
    ...overrides
  };
}

function mastersFor(native: string, overrides: Record<string, unknown> = {}) {
  return { NSE_FO: { [native]: masterRow(native, overrides) } };
}

/** SHA-256 over the canonical injected-payload bytes (JSON.stringify), matching production verification. */
function injectedHashes(masters: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(masters)) {
    out[key] = createHash("sha256").update(JSON.stringify(raw)).digest("hex");
  }
  return out;
}

async function migratedDb() {
  const dir = mkdtempSync(join(tmpdir(), "mh0012-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  return { dir, handle, sql: handle.sqlite };
}

async function teardown(dir: string, handle: ReturnType<typeof openDatabase>) {
  closeDatabaseHandle(handle);
  await removeTempDirAsync(dir);
}

function runRepair(handle: ReturnType<typeof openDatabase>, masters: unknown, extra: Record<string, unknown> = {}) {
  const { expectedSnapshot, fyersMasterExpectedHashes, ...rest } = extra as { expectedSnapshot?: unknown; fyersMasterExpectedHashes?: unknown; [k: string]: unknown };
  runMigrations(handle.db, {
    migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
    repair0012: {
      fyersMasters: masters as never,
      // Injected masters require explicit hashes (audit fix 2); supply
      // the correct fixture hash unless a test overrides it verbatim.
      fyersMasterExpectedHashes: (fyersMasterExpectedHashes ?? injectedHashes(masters as Record<string, unknown>)) as never,
      // Tiny test DBs deviate from APPROVED_0012_SNAPSHOT by design, so
      // tests pass an explicit snapshot override (audit fix 1) unless a
      // test overrides it verbatim to exercise mismatch handling.
      expectedSnapshot: (expectedSnapshot ?? snapshotFor(handle.sqlite)) as never,
      now: NOW,
      ...rest
    } as never
  });
}

function getMarker(sql: Sql): Record<string, unknown> | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string } | null;
  return row ? JSON.parse(row.value) as Record<string, unknown> : null;
}

function countWhere(sql: Sql, query: string, ...params: unknown[]): number {
  return (sql.query(query).get(...(params as never[])) as { n: number } | null)?.n ?? 0;
}

/** Full expected snapshot for the current temp DB (base counts + derived stale/collide/free). */
function snapshotFor(sql: Sql) {
  const staleRows = sql.query(`
    SELECT ci.canonical_id, ci.exchange, ci.canonical_symbol
    FROM canonical_instruments ci
    WHERE ci.underlying_canonical_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM canonical_instruments u WHERE u.canonical_id = ci.underlying_canonical_id)
      AND NOT EXISTS (SELECT 1 FROM derivative_contracts dc WHERE dc.canonical_id = ci.canonical_id)
    ORDER BY ci.canonical_id
  `).all() as Array<{ canonical_id: string; exchange: string; canonical_symbol: string }>;
  let collide = 0;
  let free = 0;
  for (const row of staleRows) {
    const newUnderlying = `cat:v1|${row.exchange}|INDEX|INDEX|CODE:${row.canonical_symbol.toUpperCase()}`;
    const parts = row.canonical_id.split("|");
    const idx = parts.findIndex((p, i) => i > 0 && p.toUpperCase() === "CAT:V1");
    const newId = idx >= 0
      ? [...parts.slice(0, idx), ...newUnderlying.toUpperCase().split("|"), ...parts.slice(idx + 5)].join("|")
      : row.canonical_id;
    if (countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", newId) > 0) collide += 1;
    else free += 1;
  }
  return {
    stale: staleRows.length,
    collide,
    free,
    canonicals: countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments"),
    contracts: countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts"),
    mappings: countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings"),
    history: countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history")
  };
}

describe("0012 FREE rename + contract reconstruction", () => {
  test("1: contract-less derivative with no survivor is renamed and gets a master contract", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const ids = derivIds();
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      seedHistory(sql, oldId);
      sql.query(`INSERT INTO historical_candles (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at)
        VALUES (?, '1day', 1000, 1, 1, 1, 1, 0, 0, 'FYERS', '{}', ?)`).run(oldId, NOW);

      runRepair(handle, mastersFor(NATIVE));

      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(0);
      const canon = sql.query("SELECT canonical_id, identity_key, underlying_canonical_id FROM canonical_instruments WHERE canonical_id = ?").get(ids.newId) as { canonical_id: string; identity_key: string; underlying_canonical_id: string };
      expect(canon.identity_key).toBe(ids.newIk);
      expect(canon.underlying_canonical_id).toBe(ids.newUnderlying);
      const contract = sql.query("SELECT * FROM derivative_contracts WHERE canonical_id = ?").get(ids.newId) as Record<string, unknown>;
      expect(contract.exchange).toBe("NSE");
      expect(contract.segment).toBe("FO");
      expect(contract.derivative_class).toBe("INDEX_OPTION");
      expect(contract.underlying_canonical_id).toBe(ids.newUnderlying);
      expect(contract.expiry_date).toBe(EXPIRY);
      expect(contract.strike_normalized).toBe("25000");
      expect(contract.option_type).toBe("CE");
      expect(contract.lot_size).toBe(75);
      expect(contract.tick_size).toBe("0.05");
      expect(contract.quantity_freeze).toBe(1800);
      expect(contract.contract_source).toBe("FYERS_SYMBOL_MASTER");
      expect(contract.contract_observed_at).toBe("2026-12-10T00:00:00.000Z");
      expect(contract.created_at).toBe(NOW);
      expect(contract.updated_at).toBe(NOW);
      const mapping = sql.query("SELECT canonical_id, status, valid_to FROM provider_instrument_mappings WHERE provider='FYERS'").get() as { canonical_id: string; status: string; valid_to: string | null };
      expect(mapping.canonical_id).toBe(ids.newId);
      expect(mapping.status).toBe("ACTIVE");
      expect(mapping.valid_to).toBeNull();
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", ids.newId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM historical_candles WHERE canonical_id = ?", ids.newId)).toBe(1);
      const marker = getMarker(sql)!;
      expect(marker.stale).toBe(1);
      expect(marker.collide).toBe(0);
      expect(marker.free).toBe(1);
      expect(marker.completedAt).toBe(NOW);
      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("8b/positive: file-based master with correct SHA-256 repairs; wrong hash stops", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const masterDir = join(dir, "masters");
      mkdirSync(masterDir, { recursive: true });
      const content = JSON.stringify({ [NATIVE]: masterRow(NATIVE) });
      writeFileSync(join(masterDir, "fyers_NSE_FO.json"), content);
      const goodHash = createHash("sha256").update(content).digest("hex");

      expect(() => runMigrations(handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
        repair0012: { fyersMasterDir: masterDir, fyersMasterExpectedHashes: { NSE_FO: "0".repeat(64) }, expectedSnapshot: snapshotFor(sql), now: NOW }
      })).toThrow("MIGRATION_0012_MASTER_HASH_MISMATCH");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(getMarker(sql)).toBeNull();

      runMigrations(handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
        repair0012: { fyersMasterDir: masterDir, fyersMasterExpectedHashes: { NSE_FO: goodHash }, expectedSnapshot: snapshotFor(sql), now: NOW }
      });
      expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts")).toBe(1);
      const marker = getMarker(sql)!;
      expect((marker.masterHashes as Record<string, string>).NSE_FO).toBe(goodHash);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("0012 COLLIDE merge", () => {
  test("3: multiple mappings and historical intervals are preserved on merge", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const ids = derivIds();
      const survivorId = seedSurvivor(sql);
      seedMapping(sql, "UPSTOX", "NSE_FO|12345", survivorId);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId, { status: "REMOVED", validFrom: "2026-11-01T00:00:00.000Z", validTo: "2026-12-01T00:00:00.000Z", provenanceJson: "{\"hist\":true}" });
      seedMapping(sql, "FYERS", NATIVE, oldId, { status: "ACTIVE", validFrom: NOW, validTo: null });
      seedHistory(sql, oldId, { status: "HISTORICAL", valid_from: "2026-11-01T00:00:00.000Z", valid_to: "2026-12-01T00:00:00.000Z", identifier_normalized: "NIFTYOLD" });
      seedHistory(sql, oldId);

      runRepair(handle, mastersFor(NATIVE));

      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(0);
      const maps = sql.query("SELECT provider, status, valid_from, valid_to, provenance_json FROM provider_instrument_mappings WHERE canonical_id = ? ORDER BY provider, valid_from").all(survivorId) as Array<Record<string, unknown>>;
      expect(maps.length).toBe(3);
      const hist = maps.find((m) => m.valid_to !== null)!;
      expect(hist.provider).toBe("FYERS");
      expect(hist.status).toBe("REMOVED");
      expect(hist.valid_from).toBe("2026-11-01T00:00:00.000Z");
      expect(hist.valid_to).toBe("2026-12-01T00:00:00.000Z");
      expect(hist.provenance_json).toBe("{\"hist\":true}");
      const current = maps.find((m) => m.provider === "FYERS" && m.valid_to === null)!;
      expect(current.status).toBe("ACTIVE");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", survivorId)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ? AND status='HISTORICAL'", survivorId)).toBe(1);
      const marker = getMarker(sql)!;
      expect(marker.collide).toBe(1);
      expect(marker.mappingsMoved).toBe(2);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("4a: duplicate natural identity merges into survivor, survivor contract untouched", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql, {}, { lot_size: 75, tick_size: "5", quantity_freeze: 1800 });
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId, { status: "REMOVED", validTo: "2026-12-01T00:00:00.000Z" });
      const before = sql.query("SELECT * FROM derivative_contracts WHERE canonical_id = ?").get(survivorId) as Record<string, unknown>;

      runRepair(handle, mastersFor(NATIVE));

      const after = sql.query("SELECT * FROM derivative_contracts WHERE canonical_id = ?").get(survivorId) as Record<string, unknown>;
      expect(after).toEqual(before);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments")).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts")).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("5: alias and history preservation with exact-duplicate dedupe", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      seedAlias(sql, survivorId, { alias_normalized: "NIFTY", source: "UPSTOX_BOD_MASTER" });
      seedHistory(sql, survivorId, { source: "FYERS_SYMBOL_MASTER" });
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      // Exact duplicate alias tuple+fields of survivor alias (dedupe), plus a unique alias (move).
      seedAlias(sql, oldId, { alias_normalized: "NIFTY", source: "UPSTOX_BOD_MASTER" });
      seedAlias(sql, oldId, { alias: "NIFTY26DEC25000CE", alias_normalized: "NIFTY26DEC25000CE" });
      // Exact duplicate history row (dedupe), plus a unique history row (move).
      seedHistory(sql, oldId, { source: "FYERS_SYMBOL_MASTER" });
      seedHistory(sql, oldId, { identifier_value: "NIFTY2", identifier_normalized: "NIFTY2" });
      const historyBefore = countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history");

      runRepair(handle, mastersFor(NATIVE));

      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_aliases WHERE canonical_id = ?", survivorId)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", survivorId)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history")).toBe(historyBefore - 1);
      const marker = getMarker(sql)!;
      expect(marker.aliasesDeduped).toBe(1);
      expect(marker.aliasesMoved).toBe(1);
      expect(marker.historyDeduped).toBe(1);
      expect(marker.historyMoved).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("6: candle/note/subscription/config plain-text references remapped with PK dedupe", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const candle = (cid: string, ts: number) => sql.query(`INSERT INTO historical_candles (canonical_id, interval, ts_ms, open, high, low, close, volume, oi, provider, provenance_json, received_at) VALUES (?, '1day', ?, 1,1,1,1,0,0,'FYERS','{}',?)`).run(cid, ts, NOW);
      candle(survivorId, 1000); candle(oldId, 1000); candle(oldId, 2000);
      const note = (cid: string, start: number) => sql.query(`INSERT INTO candle_range_notes (canonical_id, interval, provider, range_start_ms, kind, range_end_ms, reason_json, requested_at, updated_at) VALUES (?, '1day', 'FYERS', ?, 'UNAVAILABLE', ?, '{}', ?, ?)`).run(cid, start, start + 10, NOW, NOW);
      note(survivorId, 1000); note(oldId, 1000); note(oldId, 2000);
      sql.query(`INSERT INTO streaming_subscriptions (canonical_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)`).run(survivorId, NOW, NOW);
      sql.query(`INSERT INTO streaming_subscriptions (canonical_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)`).run(oldId, NOW, NOW);
      const config = (id: string, cid: string, interval: string) => sql.query(`INSERT INTO historical_sync_configs (id, canonical_id, interval, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`).run(id, cid, interval, NOW, NOW);
      config("c-surv", survivorId, "1day"); config("c-old1", oldId, "1day"); config("c-old2", oldId, "15minute");

      runRepair(handle, mastersFor(NATIVE));

      expect(countWhere(sql, "SELECT COUNT(*) n FROM historical_candles WHERE canonical_id = ?", survivorId)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM candle_range_notes WHERE canonical_id = ?", survivorId)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM streaming_subscriptions WHERE canonical_id = ?", survivorId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM historical_sync_configs WHERE canonical_id = ?", survivorId)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM historical_candles WHERE canonical_id = ?", oldId)).toBe(0);
      const marker = getMarker(sql)!;
      const deduped = marker.plainTextDeduped as Record<string, number>;
      expect(deduped.historical_candles).toBe(1);
      expect(deduped.candle_range_notes).toBe(1);
      expect(deduped.streaming_subscriptions).toBe(1);
      expect(deduped.historical_sync_configs).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("6b: taxonomy evidence remap dedupes on the evidence key, then moves unique rows", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      sql.query(`INSERT INTO index_taxonomy (taxonomy_id, official_name, family, asset_scope, source_url, verified_at)
        VALUES ('idx-alpha', 'ALPHA INDEX', 'BROAD_MARKET', 'EQUITY', 'https://example.test/alpha', '2026-12-09')`).run();
      sql.query(`INSERT INTO catalog_sync_runs
        (run_id, source, provider, scope_json, completeness, status, started_at, finished_at, counts_json, conflicts_json, taxonomy_evidence_eligible, taxonomy_snapshot_hash)
        VALUES ('run-1', 'UPSTOX_BOD_MASTER', 'UPSTOX', '{}', 'COMPLETE', 'COMPLETED', ?, ?, '{}', '[]', 1, ?)`).run(NOW, NOW, "a".repeat(64));
      const evidence = (canonicalId: string, nativeId: string) => sql.query(`INSERT INTO index_taxonomy_match_evidence
        (run_id, canonical_id, provider, native_id, provider_instrument_id, source_field, raw_value, normalized_value, exchange, segment, outcome, taxonomy_id, snapshot_hash, observed_at)
        VALUES ('run-1', ?, 'UPSTOX', ?, ?, 'trading_symbol', 'ALPHA', 'ALPHA', 'NSE', 'NSE_INDEX', 'MATCHED', 'idx-alpha', ?, ?)`).run(canonicalId, nativeId, nativeId, "a".repeat(64), NOW);
      // Duplicate evidence key (run, provider, native, source_field): the
      // stale row must be deduped away, not collide on the unique index.
      // The unique index normally prevents this state; drop it in this
      // temp DB to seed the impossible state the dedupe guards against
      // (same technique as the authoritative-history conflict test).
      sql.exec("DROP INDEX index_taxonomy_match_evidence_key_uq");
      evidence(survivorId, "NSE_INDEX|ALPHA");
      evidence(oldId, "NSE_INDEX|ALPHA");
      // Unique key on the stale canonical: must move to the survivor.
      evidence(oldId, "NSE_INDEX|ALPHA2");

      runRepair(handle, mastersFor(NATIVE));

      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", oldId)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence WHERE canonical_id = ?", survivorId)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM index_taxonomy_match_evidence")).toBe(2);
      const natives = (sql.query("SELECT native_id FROM index_taxonomy_match_evidence WHERE canonical_id = ? ORDER BY native_id").all(survivorId) as Array<{ native_id: string }>).map((r) => r.native_id);
      expect(natives).toEqual(["NSE_INDEX|ALPHA", "NSE_INDEX|ALPHA2"]);
      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("7: Upstox isolation — survivor contract/mapping and unrelated Upstox rows unchanged", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql, {}, { tick_size: "5", contract_source: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|12345", survivorId, { provenanceJson: "{\"upstox\":true}" });
      const unrelatedId = seedSurvivor(sql, { strike: "26000", opt: "PE" });
      seedMapping(sql, "UPSTOX", "NSE_FO|99999", unrelatedId);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const contractBefore = sql.query("SELECT * FROM derivative_contracts WHERE canonical_id = ?").get(survivorId) as Record<string, unknown>;
      const upstoxMapBefore = sql.query("SELECT * FROM provider_instrument_mappings WHERE provider='UPSTOX' AND native_identifier='NSE_FO|12345'").get() as Record<string, unknown>;
      const unrelatedBefore = sql.query("SELECT * FROM derivative_contracts WHERE canonical_id = ?").get(unrelatedId) as Record<string, unknown>;

      runRepair(handle, mastersFor(NATIVE));

      expect(sql.query("SELECT * FROM derivative_contracts WHERE canonical_id = ?").get(survivorId)).toEqual(contractBefore);
      expect(sql.query("SELECT * FROM provider_instrument_mappings WHERE provider='UPSTOX' AND native_identifier='NSE_FO|12345'").get()).toEqual(upstoxMapBefore);
      expect(sql.query("SELECT * FROM derivative_contracts WHERE canonical_id = ?").get(unrelatedId)).toEqual(unrelatedBefore);
      const marker = getMarker(sql)!;
      const disagreements = marker.survivorDisagreements as { byField: Record<string, number> };
      expect(disagreements.byField.contract_source).toBe(1);
      expect(disagreements.byField.tick_size).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("10: FK and uniqueness invariants hold after merge", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      seedMapping(sql, "UPSTOX", "NSE_FO|12345", survivorId);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      seedHistory(sql, oldId);
      seedAlias(sql, oldId, {});

      runRepair(handle, mastersFor(NATIVE));

      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM (SELECT identity_key FROM canonical_instruments GROUP BY identity_key HAVING COUNT(*) > 1)")).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM (SELECT exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_key, option_type_key FROM derivative_contracts GROUP BY 1,2,3,4,5,6,7 HAVING COUNT(*) > 1)")).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM (SELECT provider, native_identifier FROM provider_instrument_mappings WHERE valid_to IS NULL GROUP BY 1,2 HAVING COUNT(*) > 1)")).toBe(0);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("0012 fail-closed preflight", () => {
  test("4b: duplicate new IDs fail closed with DB unchanged", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const first = seedStale(sql, { oldCode: OLD_CODE });
      const second = seedStale(sql, { oldCode: "999000000026000" });
      seedMapping(sql, "FYERS", NATIVE, first);
      seedMapping(sql, "FYERS", "NSE:NIFTY26DEC25000CE2", second);
      const masters = {
        NSE_FO: {
          [NATIVE]: masterRow(NATIVE),
          "NSE:NIFTY26DEC25000CE2": masterRow("NSE:NIFTY26DEC25000CE2", { underFyTok: "999000000026000" })
        }
      };
      expect(() => runRepair(handle, masters)).toThrow("MIGRATION_0012_VALIDATION_FAILED");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id IN (?, ?)", first, second)).toBe(2);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts")).toBe(0);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("8a: missing/invalid master fields fail closed with DB unchanged", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      seedHistory(sql, oldId);
      expect(() => runRepair(handle, mastersFor(NATIVE, { tickSize: null }))).toThrow("MIGRATION_0012_VALIDATION_FAILED");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts")).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ?", oldId)).toBe(1);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("13: unexpected structured references STOP the repair", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      sql.exec("CREATE TABLE unexpected_refs (canonical_id TEXT)");
      sql.query("INSERT INTO unexpected_refs (canonical_id) VALUES (?)").run(oldId);
      let caught: unknown = null;
      try { runRepair(handle, mastersFor(NATIVE)); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("MIGRATION_0012_VALIDATION_FAILED");
      const problems = (caught as Error & { problems?: Array<{ check: string }> }).problems ?? [];
      expect(problems.some((p) => p.check === "unexpected_reference")).toBe(true);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("extra: survivor missing contract, third-party current native, snapshot mismatch all STOP", async () => {
    // Survivor missing contract.
    {
      const { dir, handle, sql } = await migratedDb();
      try {
        seedIndex(sql);
        const ids = derivIds();
        sql.query(`INSERT INTO canonical_instruments
          (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
          VALUES (?, ?, 1, 'NSE', 'FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(ids.newId, ids.newIk, ids.newUnderlying, NOW, NOW);
        const oldId = seedStale(sql);
        seedMapping(sql, "FYERS", NATIVE, oldId);
        expect(() => runRepair(handle, mastersFor(NATIVE))).toThrow("MIGRATION_0012_VALIDATION_FAILED");
        expect(getMarker(sql)).toBeNull();
      } finally { await teardown(dir, handle); }
    }
    // Third-party current native.
    {
      const { dir, handle, sql } = await migratedDb();
      try {
        seedIndex(sql);
        const thirdId = "cat:v1|NSE|CASH|EQUITY|ISIN:INE1";
        sql.query(`INSERT INTO canonical_instruments
          (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
          VALUES (?, 'v1|NSE|CASH|EQUITY|ISIN:INE1', 1, 'NSE', 'EQ', 'CASH', 'EQUITY', 'THIRD', 'THIRD', 'ACTIVE', 'ACTIVE', ?, ?)`).run(thirdId, NOW, NOW);
        seedMapping(sql, "FYERS", NATIVE, thirdId);
        const oldId = seedStale(sql);
        seedMapping(sql, "FYERS", NATIVE, oldId, { status: "REMOVED", validTo: "2026-12-01T00:00:00.000Z" });
        expect(() => runRepair(handle, mastersFor(NATIVE))).toThrow("MIGRATION_0012_VALIDATION_FAILED");
        expect(getMarker(sql)).toBeNull();
      } finally { await teardown(dir, handle); }
    }
    // Expected snapshot mismatch.
    {
      const { dir, handle, sql } = await migratedDb();
      try {
        seedIndex(sql);
        const oldId = seedStale(sql);
        seedMapping(sql, "FYERS", NATIVE, oldId);
        expect(() => runRepair(handle, mastersFor(NATIVE), { expectedSnapshot: { stale: 999 } })).toThrow("MIGRATION_0012_VALIDATION_FAILED");
        expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
        expect(getMarker(sql)).toBeNull();
      } finally { await teardown(dir, handle); }
    }
  }, 20_000);

  test("extra: non-exact authoritative history conflict STOPs (index dropped to seed the impossible state)", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const auth = { identifier_type: "EXCHANGE_SECURITY_ID", identifier_namespace: "NSE", identifier_value: "12345", identifier_normalized: "12345", exchange_scope: "NSE", segment_scope: "FO", status: "CURRENT" };
      seedHistory(sql, survivorId, { ...auth, source: "UPSTOX_BOD_MASTER" });
      // The partial unique index normally prevents two CURRENT authoritative
      // rows with the same tuple; drop it in this temp DB to exercise the
      // fail-closed conflict path that the index would otherwise mask.
      sql.exec("DROP INDEX instrument_identifier_history_current_authoritative_uq");
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      seedHistory(sql, oldId, { ...auth, source: "FYERS_SYMBOL_MASTER" });
      expect(() => runRepair(handle, mastersFor(NATIVE))).toThrow("MIGRATION_0012_VALIDATION_FAILED");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("0012 idempotence, fresh DB, and gate hardening", () => {
  test("2: existing contract with stale embed keeps 0009 behavior; 0012 is a no-op", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const ids = derivIds();
      sql.query(`INSERT INTO canonical_instruments
        (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
        VALUES (?, ?, 1, 'NSE', 'FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(ids.oldId, ids.oldIk, ids.newUnderlying, NOW, NOW);
      sql.query(`INSERT INTO derivative_contracts
        (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, quantity_freeze, contract_source, contract_observed_at, created_at, updated_at)
        VALUES (?, 'NSE', 'FO', 'INDEX_OPTION', ?, ?, '25000', 'CE', '25000', 'CE', 75, '5', 1800, 'UPSTOX_BOD_MASTER', '2026-11-26T23:59:40.000Z', ?, ?)`).run(ids.oldId, ids.newUnderlying, EXPIRY, NOW, NOW);
      seedMapping(sql, "UPSTOX", "NSE_FO|12345", ids.oldId);
      seedHistory(sql, ids.oldId, { source: "UPSTOX_BOD_MASTER" });
      const contractBefore = sql.query("SELECT lot_size, tick_size, quantity_freeze, contract_source FROM derivative_contracts").get() as Record<string, unknown>;

      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });

      const contract = sql.query("SELECT canonical_id, lot_size, tick_size, quantity_freeze, contract_source FROM derivative_contracts").get() as Record<string, unknown>;
      expect(contract.canonical_id).toBe(ids.newId);
      expect({ lot_size: contract.lot_size, tick_size: contract.tick_size, quantity_freeze: contract.quantity_freeze, contract_source: contract.contract_source }).toEqual(contractBefore);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings WHERE canonical_id = ?", ids.newId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history WHERE canonical_id = ?", ids.newId)).toBe(1);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("9: second run is idempotent (marker-gated skip)", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      runRepair(handle, mastersFor(NATIVE));
      const markerBefore = sql.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string };
      const countsBefore = countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments");

      runRepair(handle, mastersFor(NATIVE));
      const direct = repair0012(sql, { fyersMasters: mastersFor(NATIVE) as never, fyersMasterExpectedHashes: injectedHashes(mastersFor(NATIVE)) as never, expectedSnapshot: snapshotFor(sql), now: NOW });
      expect(direct.skipped).toBe(true);
      expect(direct.reason).toBe("marker-exists");
      const markerAfter = sql.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string };
      expect(markerAfter.value).toBe(markerBefore.value);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments")).toBe(countsBefore);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("11: fresh DB is a no-op and needs no masters", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments")).toBe(0);
      expect(getMarker(sql)).toBeNull();
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
      expect(getMarker(sql)).toBeNull();
      const direct = repair0012(sql);
      expect(direct.skipped).toBe(true);
      expect(direct.reason).toBe("no-stale-rows");
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("12: gate hardening — contract-less stale is detected by dangling root, missed by the old JOIN", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const oldGate = sql.query(`
        SELECT 1 FROM derivative_contracts dc
        JOIN canonical_instruments ci ON ci.canonical_id = dc.canonical_id
        WHERE instr(upper(ci.canonical_id), upper(dc.underlying_canonical_id)) = 0
           OR ci.underlying_canonical_id <> dc.underlying_canonical_id LIMIT 1
      `).get();
      expect(oldGate).toBeNull();
      expect(hasStaleDerivativeEmbed(sql)).toBe(true);

      runRepair(handle, mastersFor(NATIVE));
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts")).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("0012 audit fixes (fail-closed snapshot, injected-master hashes, capture/transition remap)", () => {
  test("audit-1: no expectedSnapshot fails closed on count mismatch; explicit override is the only deviation path", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const masters = mastersFor(NATIVE);
      let caught: unknown = null;
      try {
        repair0012(sql, { fyersMasters: masters as never, fyersMasterExpectedHashes: injectedHashes(masters) as never, now: NOW });
      } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("MIGRATION_0012_VALIDATION_FAILED");
      const problems = (caught as Error & { problems?: Array<{ check: string; detail: Record<string, unknown> }> }).problems ?? [];
      const countProblems = problems.filter((p) => p.check === "count_mismatch");
      expect(countProblems.length).toBeGreaterThan(0);
      expect(countProblems.some((p) => p.detail.check === "canonicals" && p.detail.expected === APPROVED_0012_SNAPSHOT.canonicals)).toBe(true);
      expect(countProblems.some((p) => p.detail.check === "stale" && p.detail.expected === APPROVED_0012_SNAPSHOT.stale)).toBe(true);
      expect(countProblems.some((p) => p.detail.check === "collide" && p.detail.expected === APPROVED_0012_SNAPSHOT.collide)).toBe(true);
      expect(countProblems.some((p) => p.detail.check === "free" && p.detail.expected === APPROVED_0012_SNAPSHOT.free)).toBe(true);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(getMarker(sql)).toBeNull();

      // Explicit override (acknowledgement of deviation) is the only path through.
      const result = repair0012(sql, { fyersMasters: masters as never, fyersMasterExpectedHashes: injectedHashes(masters) as never, expectedSnapshot: snapshotFor(sql), now: NOW });
      expect(result.skipped).toBe(false);
      expect(result.free).toBe(1);
      expect(getMarker(sql)).not.toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("audit-3b: option_chain_capture_configs and provider_mapping_transitions remap on COLLIDE merge", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const ids = derivIds();
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const cap = (id: string, underlying: string) => sql.query(`INSERT INTO option_chain_capture_configs (id, underlying_canonical_id, expiry_date, capture_mode, provider, created_at, updated_at) VALUES (?, ?, ?, 'MANUAL', 'FYERS', ?, ?)`).run(id, underlying, EXPIRY, NOW, NOW);
      cap("cap-old", oldId);
      cap("cap-surv", survivorId);
      cap("cap-index", ids.newUnderlying);
      const trans = (native: string, tid: string, oldC: string, newC: string) => sql.query(`INSERT INTO provider_mapping_transitions (provider, native_identifier, transition_id, old_canonical_id, new_canonical_id, effective_at, evidence_json, created_at) VALUES ('FYERS', ?, ?, ?, ?, ?, '{}', ?)`).run(native, tid, oldC, newC, NOW, NOW);
      trans(NATIVE, "t-old-as-old", oldId, survivorId);
      trans("NSE:OTHER", "t-old-as-new", survivorId, oldId);
      trans("NSE:UNRELATED", "t-unrelated", survivorId, ids.newUnderlying);

      runRepair(handle, mastersFor(NATIVE));

      expect(countWhere(sql, "SELECT COUNT(*) n FROM option_chain_capture_configs WHERE underlying_canonical_id = ?", oldId)).toBe(0);
      expect(sql.query("SELECT underlying_canonical_id FROM option_chain_capture_configs WHERE id = 'cap-old'").get()).toEqual({ underlying_canonical_id: survivorId });
      expect(sql.query("SELECT underlying_canonical_id FROM option_chain_capture_configs WHERE id = 'cap-surv'").get()).toEqual({ underlying_canonical_id: survivorId });
      expect(sql.query("SELECT underlying_canonical_id FROM option_chain_capture_configs WHERE id = 'cap-index'").get()).toEqual({ underlying_canonical_id: ids.newUnderlying });
      const t1 = sql.query("SELECT old_canonical_id, new_canonical_id FROM provider_mapping_transitions WHERE transition_id = 't-old-as-old'").get() as Record<string, unknown>;
      expect(t1.old_canonical_id).toBe(survivorId);
      expect(t1.new_canonical_id).toBe(survivorId);
      const t2 = sql.query("SELECT old_canonical_id, new_canonical_id FROM provider_mapping_transitions WHERE transition_id = 't-old-as-new'").get() as Record<string, unknown>;
      expect(t2.old_canonical_id).toBe(survivorId);
      expect(t2.new_canonical_id).toBe(survivorId);
      const t3 = sql.query("SELECT old_canonical_id, new_canonical_id FROM provider_mapping_transitions WHERE transition_id = 't-unrelated'").get() as Record<string, unknown>;
      expect(t3.old_canonical_id).toBe(survivorId);
      expect(t3.new_canonical_id).toBe(ids.newUnderlying);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_mapping_transitions WHERE old_canonical_id = ? OR new_canonical_id = ?", oldId, oldId)).toBe(0);
      const marker = getMarker(sql)!;
      const remapped = marker.plainTextRemapped as Record<string, number>;
      expect(remapped.option_chain_capture_configs).toBe(1);
      expect(remapped.provider_mapping_transitions).toBe(2);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("audit-3c: provider_mapping_transitions evidence_json canonical IDs are rewritten on COLLIDE merge", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const transitionIdFor = (oldC: string, newC: string) =>
        "sha256:" + createHash("sha256").update(`FYERS|${NATIVE}|${oldC}|${newC}`, "utf8").digest("hex").slice(0, 32);
      const tid = transitionIdFor(oldId, survivorId);
      const evidence = {
        transitionId: tid,
        provider: "FYERS",
        nativeIdentifier: NATIVE,
        expectedPreviousCanonicalId: oldId,
        newCanonicalId: survivorId,
        effectiveAt: NOW,
        corporateActionEvidence: { source: "test", reference: "ref-1", effectiveAt: NOW },
        providerMasterEvidence: {
          previous: { nativeIdentifier: NATIVE, canonicalId: oldId },
          current: { nativeIdentifier: NATIVE, canonicalId: survivorId }
        }
      };
      sql.query(`INSERT INTO provider_mapping_transitions (provider, native_identifier, transition_id, old_canonical_id, new_canonical_id, effective_at, evidence_json, created_at) VALUES ('FYERS', ?, ?, ?, ?, ?, ?, ?)`).run(
        NATIVE, tid, oldId, survivorId, NOW, JSON.stringify(evidence), NOW
      );

      runRepair(handle, mastersFor(NATIVE));

      const row = sql.query("SELECT old_canonical_id, new_canonical_id, transition_id, evidence_json FROM provider_mapping_transitions WHERE native_identifier = ?").get(NATIVE) as {
        old_canonical_id: string; new_canonical_id: string; transition_id: string; evidence_json: string;
      };
      expect(row.old_canonical_id).toBe(survivorId);
      expect(row.new_canonical_id).toBe(survivorId);
      // No trace of the merged canonical remains anywhere in the evidence.
      expect(row.evidence_json).not.toContain(oldId);
      const parsed = JSON.parse(row.evidence_json) as Record<string, any>;
      expect(parsed.expectedPreviousCanonicalId).toBe(survivorId);
      expect(parsed.newCanonicalId).toBe(survivorId);
      expect(parsed.providerMasterEvidence.previous.canonicalId).toBe(survivorId);
      expect(parsed.providerMasterEvidence.current.canonicalId).toBe(survivorId);
      // Deterministic transition id follows the remapped pair.
      expect(parsed.transitionId).toBe(transitionIdFor(survivorId, survivorId));
      expect(row.transition_id).toBe(transitionIdFor(survivorId, survivorId));
      const marker = getMarker(sql)!;
      expect(marker.transitionEvidenceRewritten).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("audit-2: injected masters require explicit hashes and verify payload bytes", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const masters = mastersFor(NATIVE);
      const snap = snapshotFor(sql);

      // Missing needed master.
      expect(() => repair0012(sql, { fyersMasters: {} as never, fyersMasterExpectedHashes: {}, expectedSnapshot: snap, now: NOW })).toThrow("MIGRATION_0012_MASTER_MISSING");
      // Missing expected hash.
      expect(() => repair0012(sql, { fyersMasters: masters as never, expectedSnapshot: snap, now: NOW })).toThrow("MIGRATION_0012_MASTER_HASH_REQUIRED");
      // Wrong hash.
      expect(() => repair0012(sql, { fyersMasters: masters as never, fyersMasterExpectedHashes: { NSE_FO: "0".repeat(64) }, expectedSnapshot: snap, now: NOW })).toThrow("MIGRATION_0012_MASTER_HASH_MISMATCH");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(getMarker(sql)).toBeNull();

      // Correct hash over injected payload bytes succeeds and is recorded.
      const good = injectedHashes(masters);
      const result = repair0012(sql, { fyersMasters: masters as never, fyersMasterExpectedHashes: good as never, expectedSnapshot: snap, now: NOW });
      expect(result.skipped).toBe(false);
      expect(result.masterHashes.NSE_FO).toBe(good.NSE_FO);
      expect((getMarker(sql)!.masterHashes as Record<string, string>).NSE_FO).toBe(good.NSE_FO);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

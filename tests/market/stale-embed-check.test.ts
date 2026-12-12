/**
 * Startup stale-embed check fingerprint cache (study B.6 / item #5):
 * a clean full check writes an app_meta fingerprint marker; an
 * unchanged fingerprint skips the full scan on the next startup; any
 * fingerprint change (new rows) re-runs the full check and the 0009
 * rewrite. A stale state the rewrite cannot fix never writes a marker.
 * Temp databases only.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STALE_EMBED_CHECK_MARKER_KEY, computeStaleEmbedFingerprint, defaultMigrationsFolder,
  hasStaleDerivativeEmbed, openDatabase, runMigrations, runStaleDerivativeEmbedCheck
} from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = "2026-12-08T06:00:00.000Z";
const EXPIRY = "2026-12-29";
const NEW_UNDERLYING = "cat:v1|NSE|INDEX|INDEX|CODE:NIFTY";
const OLD_UNDERLYING = "cat:v1|NSE|INDEX|INDEX|CODE:101000000026000";

type Sql = ReturnType<typeof openDatabase>["sqlite"];

function derivIds(strike = "25000") {
  const oldId = `cat:v1|NSE|FO|INDEX_OPTION|${OLD_UNDERLYING.toUpperCase()}|${EXPIRY}|${strike}|CE`;
  const oldIk = `v1|NSE|FO|INDEX_OPTION|${OLD_UNDERLYING.toUpperCase()}|${EXPIRY}|${strike}|CE`;
  const newId = `cat:v1|NSE|FO|INDEX_OPTION|${NEW_UNDERLYING.toUpperCase()}|${EXPIRY}|${strike}|CE`;
  const newIk = `v1|NSE|FO|INDEX_OPTION|${NEW_UNDERLYING.toUpperCase()}|${EXPIRY}|${strike}|CE`;
  return { oldId, oldIk, newId, newIk };
}

function seedIndex(sql: Sql): string {
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'NIFTY', 'NIFTY', 'ACTIVE', 'ACTIVE', ?, ?)`).run(NEW_UNDERLYING, NEW_UNDERLYING.replace("cat:", ""), NOW, NOW);
  return NEW_UNDERLYING;
}

function seedDerivative(sql: Sql, opts: { id: string; ik: string; rootUnderlying: string; contractUnderlying: string; strike?: string; withContract?: boolean }) {
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(opts.id, opts.ik, opts.rootUnderlying, NOW, NOW);
  if (opts.withContract !== false) {
    sql.query(`INSERT INTO derivative_contracts
      (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, quantity_freeze, contract_source, contract_observed_at, created_at, updated_at)
      VALUES (?, 'NSE', 'FO', 'INDEX_OPTION', ?, ?, ?, 'CE', ?, 'CE', 75, '5', 1800, 'UPSTOX_BOD_MASTER', '2026-11-26T23:59:40.000Z', ?, ?)`).run(
      opts.id, opts.contractUnderlying, EXPIRY, opts.strike ?? "25000", opts.strike ?? "25000", NOW, NOW);
  }
}

async function migratedDb() {
  const dir = mkdtempSync(join(tmpdir(), "mh-stale-embed-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  return { dir, handle, sql: handle.sqlite };
}

async function teardown(dir: string, handle: ReturnType<typeof openDatabase>) {
  closeDatabaseHandle(handle);
  await removeTempDirAsync(dir);
}

function getStaleMarker(sql: Sql): Record<string, unknown> | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(STALE_EMBED_CHECK_MARKER_KEY) as { value: string } | null;
  return row ? JSON.parse(row.value) as Record<string, unknown> : null;
}

function countWhere(sql: Sql, query: string, ...params: unknown[]): number {
  return (sql.query(query).get(...(params as never[])) as { n: number } | null)?.n ?? 0;
}

describe("stale-embed check fingerprint cache (#5)", () => {
  test("clean check writes marker; unchanged fingerprint skips the full scan", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const clean = derivIds("25000");
      seedDerivative(sql, { id: clean.newId, ik: clean.newIk, rootUnderlying: NEW_UNDERLYING, contractUnderlying: NEW_UNDERLYING });
      expect(hasStaleDerivativeEmbed(sql)).toBe(false);

      const first = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(first.skipped).toBe(false);
      expect(first.reason).toBe("clean");
      expect(first.stale).toBe(false);
      expect(first.canonicalCount).toBe(2);
      expect(first.contractCount).toBe(1);
      const marker = getStaleMarker(sql);
      expect(marker).not.toBeNull();
      expect(marker!.fingerprint).toBe(computeStaleEmbedFingerprint(sql));
      expect(marker!.canonicalCount).toBe(2);

      const second = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("fingerprint-match");
      expect(second.stale).toBe(false);
      expect(second.fingerprint).toBe(first.fingerprint);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("new stale row invalidates fingerprint; check re-runs and 0009 rewrite repairs", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const clean = derivIds("25000");
      seedDerivative(sql, { id: clean.newId, ik: clean.newIk, rootUnderlying: NEW_UNDERLYING, contractUnderlying: NEW_UNDERLYING });
      const first = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(first.reason).toBe("clean");

      // Mutate: contract-backed derivative embedding the old underlying
      // (root/contract underlying already point at the survivor, so the
      // 0009 rewrite can repair the embed — migration-0012 test 2 shape).
      const stale = derivIds("26000");
      seedDerivative(sql, { id: stale.oldId, ik: stale.oldIk, rootUnderlying: NEW_UNDERLYING, contractUnderlying: NEW_UNDERLYING, strike: "26000" });
      expect(hasStaleDerivativeEmbed(sql)).toBe(true);
      expect(computeStaleEmbedFingerprint(sql)).not.toBe(first.fingerprint);

      const repaired = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(repaired.skipped).toBe(false);
      expect(repaired.reason).toBe("stale-repaired");
      expect(repaired.stale).toBe(true);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", stale.oldId)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", stale.newId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts WHERE canonical_id = ?", stale.newId)).toBe(1);
      expect(hasStaleDerivativeEmbed(sql)).toBe(false);
      expect(getStaleMarker(sql)?.fingerprint).toBe(computeStaleEmbedFingerprint(sql));

      const third = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(third.skipped).toBe(true);
      expect(third.reason).toBe("fingerprint-match");
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("stale state the rewrite cannot fix writes no marker and re-checks next time", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      const stale = derivIds("25000");
      // Dangling contract-less row: detected by the hardened gate, but
      // the 0009 rewrite only handles contract rows (0012's job).
      seedDerivative(sql, { id: stale.oldId, ik: stale.oldIk, rootUnderlying: OLD_UNDERLYING, contractUnderlying: OLD_UNDERLYING, withContract: false });
      sql.query("DELETE FROM app_meta WHERE key = ?").run(STALE_EMBED_CHECK_MARKER_KEY);
      expect(hasStaleDerivativeEmbed(sql)).toBe(true);

      const result = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(result.skipped).toBe(false);
      expect(result.reason).toBe("stale-unrepaired");
      expect(result.stale).toBe(true);
      expect(getStaleMarker(sql)).toBeNull();
      expect(hasStaleDerivativeEmbed(sql)).toBe(true);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("characterization: same-length in-place rename preserving aggregates is the accepted collision risk", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      seedIndex(sql);
      // Second INDEX canonical with a same-length id (33 chars, like NIFTY).
      const OTHER_INDEX = "cat:v1|NSE|INDEX|INDEX|CODE:BANKX";
      expect(OTHER_INDEX.length).toBe(NEW_UNDERLYING.length);
      sql.query(`INSERT INTO canonical_instruments
        (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
        VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'BANKX', 'BANKX', 'ACTIVE', 'ACTIVE', ?, ?)`).run(OTHER_INDEX, OTHER_INDEX.replace("cat:", ""), NOW, NOW);
      const clean = derivIds("25000");
      seedDerivative(sql, { id: clean.newId, ik: clean.newIk, rootUnderlying: NEW_UNDERLYING, contractUnderlying: NEW_UNDERLYING });
      const first = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(first.reason).toBe("clean");

      // In-place rename of the root underlying to the same-length other
      // index, WITHOUT bumping updated_at (direct SQL, bypassing repo
      // paths): counts, length sums and MAX(updated_at) all unchanged,
      // so the aggregate fingerprint cannot see it — accepted risk.
      sql.query("UPDATE canonical_instruments SET underlying_canonical_id = ? WHERE canonical_id = ?").run(OTHER_INDEX, clean.newId);
      expect(hasStaleDerivativeEmbed(sql)).toBe(true);
      expect(computeStaleEmbedFingerprint(sql)).toBe(first.fingerprint);

      const second = runStaleDerivativeEmbedCheck(sql, { now: NOW });
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("fingerprint-match");
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("runMigrations emits staleDerivativeEmbedCheck repair_pass event (counts only) and skips on second startup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-stale-embed-log-"));
    const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
    try {
      const events: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const logger = { info: (msg: string, meta?: Record<string, unknown>) => { events.push({ msg, meta }); } };
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite, logger });
      runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite, logger });
      const staleEvents = events.filter((e) => e.msg === "repair_pass" && e.meta?.pass === "staleDerivativeEmbedCheck");
      expect(staleEvents.length).toBe(2);
      expect(staleEvents[0]!.meta).toMatchObject({ skipped: false, reason: "clean", stale: false, canonicalCount: 0, contractCount: 0 });
      expect(staleEvents[1]!.meta).toMatchObject({ skipped: true, reason: "fingerprint-match", stale: false });
      for (const e of staleEvents) {
        expect(e.meta).not.toHaveProperty("marker");
        expect(e.meta).not.toHaveProperty("fingerprint");
      }
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

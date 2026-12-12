/**
 * Owner-requested remediation regressions:
 * 1. 243-row Upstox tick resolution committed in-repo, pinned-checksum
 *    verified, explicitly configured in production (unconfigured /
 *    mismatched fails closed).
 * 2. catalog_sync_runs.conflicts_json stale IDs preserved verbatim,
 *    never rewritten by repair/correction passes, never a runtime ref.
 * 3. 0012 merge semantics: streaming + historical-sync reconciliation,
 *    differing alias/provenance merged (exact duplicates only deduped),
 *    transition-ID collision STOPs.
 * 4. Normalized-tick sanity warning (bounded, non-failing; plausible
 *    silent, implausible warns, null silent).
 * 5. Startup retry: failed pass leaves no marker and is retried next
 *    startup; completed pass is skipped.
 * 6. Rollback on forced failure for every correction pass.
 * All DBs are temp; no live DB, no network, no API.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH,
  MIGRATION_0012_MARKER_KEY,
  PINNED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM,
  UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV,
  UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY,
  UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY,
  defaultMigrationsFolder,
  loadPinnedUpstoxTickAmbiguousResolutionFromFile,
  openDatabase,
  repair0012,
  repairUpstoxMappingDaResidue,
  repairUpstoxTickSizePaise,
  resolveUpstoxTickAmbiguousResolutionPath,
  runMigrations
} from "../../packages/database/src/index";
import { buildUpstoxImport, isPlausibleNormalizedTickSize } from "../../packages/market-core/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = "2026-12-11T06:00:00.000Z";
const EXPIRY = "2026-12-29";
const EXPIRY_EPOCH = String(Math.floor(Date.parse("2026-12-29T00:00:00.000Z") / 1000));
const OLD_CODE = "101000000026000";
const NATIVE = "NSE:NIFTY26DEC25000CE";
const UNDERLYING = "cat:v1|NSE|INDEX|INDEX|CODE:NIFTY";

type Sql = ReturnType<typeof openDatabase>["sqlite"];
type Handle = ReturnType<typeof openDatabase>;

async function teardown(dir: string, handle: Handle) {
  closeDatabaseHandle(handle);
  await removeTempDirAsync(dir);
}
function countWhere(sql: Sql, q: string, ...p: unknown[]): number {
  return (sql.query(q).get(...(p as never[])) as { n: number } | null)?.n ?? 0;
}
function withEnv(patch: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { fn(); } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

// ---------- 0012 seeding helpers (mirrors migration-0012.test.ts) ----------
function derivIds() {
  const oldUnderlying = `cat:v1|NSE|INDEX|INDEX|CODE:${OLD_CODE}`;
  return {
    oldId: `cat:v1|NSE|FO|INDEX_OPTION|${oldUnderlying.toUpperCase()}|${EXPIRY}|25000|CE`,
    oldIk: `v1|NSE|FO|INDEX_OPTION|${oldUnderlying.toUpperCase()}|${EXPIRY}|25000|CE`,
    newId: `cat:v1|NSE|FO|INDEX_OPTION|${UNDERLYING.toUpperCase()}|${EXPIRY}|25000|CE`,
    newIk: `v1|NSE|FO|INDEX_OPTION|${UNDERLYING.toUpperCase()}|${EXPIRY}|25000|CE`,
    oldUnderlying,
    newUnderlying: UNDERLYING
  };
}
function seedIndex(sql: Sql) {
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'NIFTY', 'NIFTY', 'ACTIVE', 'ACTIVE', ?, ?)`).run(UNDERLYING, "v1|NSE|INDEX|INDEX|CODE:NIFTY", NOW, NOW);
}
function seedStale(sql: Sql): string {
  const ids = derivIds();
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(ids.oldId, ids.oldIk, ids.oldUnderlying, NOW, NOW);
  return ids.oldId;
}
function seedSurvivor(sql: Sql): string {
  const ids = derivIds();
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(ids.newId, ids.newIk, ids.newUnderlying, NOW, NOW);
  sql.query(`INSERT INTO derivative_contracts
    (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, quantity_freeze, contract_source, contract_observed_at, created_at, updated_at)
    VALUES (?, 'NSE', 'FO', 'INDEX_OPTION', ?, ?, '25000', 'CE', '25000', 'CE', 75, '0.05', 1800, 'FYERS_SYMBOL_MASTER', '2026-12-10T00:00:00.000Z', ?, ?)`).run(ids.newId, ids.newUnderlying, EXPIRY, NOW, NOW);
  return ids.newId;
}
function seedMapping(sql: Sql, provider: string, native: string, canonicalId: string) {
  sql.query(`INSERT INTO provider_instrument_mappings
    (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, valid_from, valid_to, created_at, updated_at)
    VALUES (?, ?, ?, 'NSE', 'NSE_FO', ?, 'ACTIVE', ?, NULL, ?, ?)`).run(provider, native, canonicalId, native, NOW, NOW, NOW);
}
function masterRow(native: string) {
  return {
    fyToken: "101126122935000", exToken: 1, exSymbol: "NIFTY", underFyTok: OLD_CODE, underSym: "NIFTY",
    expiryDate: EXPIRY_EPOCH, optType: "CE", strikePrice: 25000, minLotSize: 75, tickSize: 0.05,
    qtyFreeze: "1800", tradeStatus: 1, lastUpdate: "2026-12-10", symTicker: native, exchange: 10, segment: 11
  };
}
function mastersFor(native: string) { return { NSE_FO: { [native]: masterRow(native) } }; }
function injectedHashes(masters: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, raw] of Object.entries(masters)) out[k] = createHash("sha256").update(JSON.stringify(raw)).digest("hex");
  return out;
}
function snapshotFor(sql: Sql) {
  const staleRows = sql.query(`
    SELECT ci.canonical_id, ci.exchange, ci.canonical_symbol FROM canonical_instruments ci
    WHERE ci.underlying_canonical_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM canonical_instruments u WHERE u.canonical_id = ci.underlying_canonical_id)
      AND NOT EXISTS (SELECT 1 FROM derivative_contracts dc WHERE dc.canonical_id = ci.canonical_id)`).all() as Array<{ canonical_id: string; exchange: string; canonical_symbol: string }>;
  let collide = 0; let free = 0;
  for (const row of staleRows) {
    const newUnderlying = `cat:v1|${row.exchange}|INDEX|INDEX|CODE:${row.canonical_symbol.toUpperCase()}`;
    const parts = row.canonical_id.split("|");
    const idx = parts.findIndex((p, i) => i > 0 && p.toUpperCase() === "CAT:V1");
    const newId = idx >= 0 ? [...parts.slice(0, idx), ...newUnderlying.toUpperCase().split("|"), ...parts.slice(idx + 5)].join("|") : row.canonical_id;
    if (countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", newId) > 0) collide += 1; else free += 1;
  }
  return {
    stale: staleRows.length, collide, free,
    canonicals: countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments"),
    contracts: countWhere(sql, "SELECT COUNT(*) n FROM derivative_contracts"),
    mappings: countWhere(sql, "SELECT COUNT(*) n FROM provider_instrument_mappings"),
    history: countWhere(sql, "SELECT COUNT(*) n FROM instrument_identifier_history")
  };
}
async function migratedDb0012() {
  const dir = mkdtempSync(join(tmpdir(), "mh-remed0012-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite, repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false });
  return { dir, handle, sql: handle.sqlite };
}
function repair0012Direct(sql: Sql, extra: Record<string, unknown> = {}) {
  const masters = mastersFor(NATIVE);
  return repair0012(sql, {
    fyersMasters: masters as never,
    fyersMasterExpectedHashes: injectedHashes(masters) as never,
    expectedSnapshot: snapshotFor(sql),
    now: NOW,
    ...extra
  } as never);
}
function getMarker0012(sql: Sql): Record<string, unknown> | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string } | null;
  return row ? JSON.parse(row.value) as Record<string, unknown> : null;
}
function seedConflictsRun(sql: Sql, runId: string, conflictsJson: string) {
  sql.query(`INSERT INTO catalog_sync_runs
    (run_id, source, provider, scope_json, completeness, status, started_at, finished_at, counts_json, conflicts_json)
    VALUES (?, 'FYERS_SYMBOL_MASTER', 'FYERS', '{}', 'COMPLETE', 'COMPLETED', ?, ?, '{}', ?)`).run(runId, NOW, NOW, conflictsJson);
}
function conflictsJsonOf(sql: Sql, runId: string): string {
  return (sql.query("SELECT conflicts_json FROM catalog_sync_runs WHERE run_id = ?").get(runId) as { conflicts_json: string }).conflicts_json;
}

// ---------- tick-correction seeding helpers ----------
function tickDerivId(strike: string): string {
  return `cat:v1|NSE|FO|INDEX_OPTION|CAT:V1|NSE|INDEX|INDEX|CODE:NIFTY|${EXPIRY}|${strike}|CE`;
}
function tickDerivIk(strike: string): string {
  return `v1|NSE|FO|INDEX_OPTION|CAT:V1|NSE|INDEX|INDEX|CODE:NIFTY|${EXPIRY}|${strike}|CE`;
}
async function migratedDbTick() {
  const dir = mkdtempSync(join(tmpdir(), "mh-remedtick-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite, repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false });
  handle.sqlite.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'NIFTY', 'NIFTY', 'ACTIVE', 'ACTIVE', ?, ?)`).run(UNDERLYING, "v1|NSE|INDEX|INDEX|CODE:NIFTY", NOW, NOW);
  return { dir, handle, sql: handle.sqlite };
}
function seedTickContract(sql: Sql, strike: string, tickSize: string, source: string): string {
  const id = tickDerivId(strike);
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', ?, 'ACTIVE', 'ACTIVE', ?, ?)`).run(id, tickDerivIk(strike), UNDERLYING, NOW, NOW);
  sql.query(`INSERT INTO derivative_contracts
    (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, quantity_freeze, contract_source, contract_observed_at, created_at, updated_at)
    VALUES (?, 'NSE', 'FO', 'INDEX_OPTION', ?, ?, ?, 'CE', ?, 'CE', 75, ?, 1800, ?, '2026-11-26T23:59:40.000Z', ?, ?)`).run(id, UNDERLYING, EXPIRY, strike, strike, tickSize, source, NOW, NOW);
  return id;
}
function seedTickMapping(sql: Sql, provider: string, native: string, canonicalId: string, meta: Record<string, unknown>) {
  sql.query(`INSERT INTO provider_instrument_mappings
    (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, source_meta_json, valid_from, valid_to, created_at, updated_at)
    VALUES (?, ?, ?, 'NSE', 'NSE_FO', ?, 'ACTIVE', ?, ?, NULL, ?, ?)`).run(provider, native, canonicalId, native, JSON.stringify(meta), NOW, NOW, NOW);
}
function tickOf(sql: Sql, id: string): string | null {
  return (sql.query("SELECT tick_size FROM derivative_contracts WHERE canonical_id = ?").get(id) as { tick_size: string | null } | null)?.tick_size ?? null;
}
function seedAmbiguousTick(sql: Sql): string {
  const id = seedTickContract(sql, "25000", "1", "UPSTOX_BOD_MASTER");
  seedTickMapping(sql, "UPSTOX", "NSE_FO|AMB", id, { derivativeAttributes: { tickSize: 5 } });
  seedTickMapping(sql, "FYERS", "NSE:AMB", id, { derivativeAttributes: { tickSize: 0.05 } });
  return id;
}

// ================= 1. Committed tick resolution =================
describe("1. committed 243-row tick resolution (pinned, explicit in production)", () => {
  test("in-repo artifact loads, is version 1 / 243 rows, and matches the pinned checksum", () => {
    const path = resolveUpstoxTickAmbiguousResolutionPath(DEFAULT_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH);
    expect(path).not.toBeNull();
    const file = loadPinnedUpstoxTickAmbiguousResolutionFromFile(path!);
    expect(file.version).toBe(1);
    expect(file.counts.rows).toBe(243);
    expect(file.rows.length).toBe(243);
    expect(file.checksum).toBe(PINNED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM);
    expect(file.checksum).toBe("sha256:30b2a26bb7a95d98e3ab418e076ad0926999a0e372566d2fa7b07ed27e4c05f0");
    // The committed bytes on disk are exactly the pinned artifact.
    const onDisk = JSON.parse(readFileSync(path!, "utf8")) as { checksum: string };
    expect(onDisk.checksum).toBe(PINNED_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_CHECKSUM);
  });

  test("path resolution: explicit > env > null (no developer/temp default)", () => {
    withEnv({ [UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV]: "./packages/database/resolutions/upstox-tick-ambiguous-resolution-v1.json" }, () => {
      expect(resolveUpstoxTickAmbiguousResolutionPath()).toContain("upstox-tick-ambiguous-resolution-v1.json");
      expect(resolveUpstoxTickAmbiguousResolutionPath("/tmp/explicit.json")).toBe(resolve("/tmp/explicit.json"));
    });
    withEnv({ [UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV]: undefined }, () => {
      expect(resolveUpstoxTickAmbiguousResolutionPath()).toBeNull();
      expect(resolveUpstoxTickAmbiguousResolutionPath("")).toBeNull();
    });
  });

  test("production + ambiguous rows + no env config fails closed (NOT_CONFIGURED, no writes, no marker)", async () => {
    const { dir, handle, sql } = await migratedDbTick();
    try {
      const amb = seedAmbiguousTick(sql);
      let caught: unknown = null;
      withEnv({
        MARKETHUB_ENV: "production",
        NODE_ENV: undefined,
        [UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV]: undefined
      }, () => {
        try { repairUpstoxTickSizePaise(sql, { now: NOW }); } catch (e) { caught = e; }
      });
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("UPSTOX_TICK_RESOLUTION_NOT_CONFIGURED");
      expect((caught as Error & { code?: string }).code).toBe("UPSTOX_TICK_RESOLUTION_NOT_CONFIGURED");
      expect(tickOf(sql, amb)).toBe("1");
      expect(sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("env-configured mismatched artifact fails closed before any writes", async () => {
    const { dir, handle, sql } = await migratedDbTick();
    try {
      const amb = seedAmbiguousTick(sql);
      const good = JSON.parse(readFileSync(resolveUpstoxTickAmbiguousResolutionPath(DEFAULT_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH)!, "utf8")) as Record<string, any>;
      const tampered = { ...good, rows: good.rows.map((r: any, i: number) => i === 0 ? { ...r, targetTickSize: "0.06" } : r) };
      const badPath = join(dir, "tampered-resolution.json");
      writeFileSync(badPath, JSON.stringify(tampered));
      let caught: unknown = null;
      withEnv({ [UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV]: badPath }, () => {
        try { repairUpstoxTickSizePaise(sql, { now: NOW }); } catch (e) { caught = e; }
      });
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error & { code?: string }).code).toBe("CHECKSUM_MISMATCH");
      expect(tickOf(sql, amb)).toBe("1");
      expect(sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY)).toBeNull();

      // A structurally valid file with a different (non-pinned) checksum also fails closed in env mode.
      const otherPath = join(dir, "other-resolution.json");
      writeFileSync(otherPath, JSON.stringify({ ...good, checksum: `sha256:${"0".repeat(64)}` }));
      let caught2: unknown = null;
      withEnv({ [UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV]: otherPath }, () => {
        try { repairUpstoxTickSizePaise(sql, { now: NOW }); } catch (e) { caught2 = e; }
      });
      expect(caught2).toBeInstanceOf(Error);
      expect(["CHECKSUM_MISMATCH", "PINNED_CHECKSUM_MISMATCH"]).toContain((caught2 as Error & { code?: string }).code);
      expect(tickOf(sql, amb)).toBe("1");
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("env-configured committed artifact is loaded (fake ambiguous rows are unlisted -> validation fails, no writes)", async () => {
    const { dir, handle, sql } = await migratedDbTick();
    try {
      const amb = seedAmbiguousTick(sql);
      let caught: unknown = null;
      withEnv({ [UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH_ENV]: DEFAULT_UPSTOX_TICK_AMBIGUOUS_RESOLUTION_PATH }, () => {
        try { repairUpstoxTickSizePaise(sql, { now: NOW }); } catch (e) { caught = e; }
      });
      // The pinned artifact loaded successfully; the seeded fake row is simply not listed in it.
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("UPSTOX_TICK_SIZE_CORRECTION_VALIDATION_FAILED");
      expect(tickOf(sql, amb)).toBe("1");
      expect(sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

// ================= 2. conflicts_json stale-ID treatment =================
describe("2. catalog_sync_runs.conflicts_json preserved verbatim, never a runtime reference", () => {
  test("repair0012 COLLIDE merge never rewrites conflicts_json (stale ID remains as historical text)", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const historical = JSON.stringify([
        { type: "AMBIGUOUS_MAPPING", severity: "ERROR", message: "historical", canonicalId: oldId, details: { existingCanonicalId: oldId } },
        { type: "X", severity: "WARNING", canonicalId: survivorId }
      ]);
      seedConflictsRun(sql, "run-historical-1", historical);

      const result = repair0012Direct(sql);
      expect(result.skipped).toBe(false);
      expect(result.collide).toBe(1);
      // Byte-identical preservation, stale ID still present as text...
      expect(conflictsJsonOf(sql, "run-historical-1")).toBe(historical);
      expect(conflictsJsonOf(sql, "run-historical-1")).toContain(oldId);
      // ...while the live canonical is gone (conflicts_json is not a live reference).
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM catalog_sync_runs WHERE run_id = 'run-historical-1'")).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("tick correction and DA-residue passes never rewrite conflicts_json", async () => {
    const { dir, handle, sql } = await migratedDbTick();
    try {
      const c1 = seedTickContract(sql, "25000", "5", "UPSTOX_BOD_MASTER");
      seedTickMapping(sql, "UPSTOX", "NSE_FO|C1", c1, { derivativeAttributes: { tickSize: 5 } });
      const f1 = seedTickContract(sql, "25100", "0.05", "FYERS_SYMBOL_MASTER");
      seedTickMapping(sql, "UPSTOX", "NSE_FO|R1", f1, { derivativeAttributes: { tickSize: 5 } });
      const historical = JSON.stringify([{ type: "AMBIGUOUS_MAPPING", canonicalId: c1 }]);
      seedConflictsRun(sql, "run-historical-2", historical);

      expect(repairUpstoxTickSizePaise(sql, { now: NOW }).skipped).toBe(false);
      expect(conflictsJsonOf(sql, "run-historical-2")).toBe(historical);
      expect(repairUpstoxMappingDaResidue(sql, { now: NOW }).skipped).toBe(false);
      expect(conflictsJsonOf(sql, "run-historical-2")).toBe(historical);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

// ================= 3. 0012 merge semantics =================
describe("3a. streaming subscription state explicitly reconciled (not dropped by PK dedupe)", () => {
  test("survivor disabled + stale enabled -> merged enabled=1, earliest created, latest updated", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      sql.query("INSERT INTO streaming_subscriptions (canonical_id, enabled, created_at, updated_at) VALUES (?, 0, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z')").run(survivorId);
      sql.query("INSERT INTO streaming_subscriptions (canonical_id, enabled, created_at, updated_at) VALUES (?, 1, '2026-12-01T00:00:00.000Z', '2026-12-05T00:00:00.000Z')").run(oldId);

      const result = repair0012Direct(sql);
      expect(result.skipped).toBe(false);
      const row = sql.query("SELECT enabled, created_at, updated_at FROM streaming_subscriptions WHERE canonical_id = ?").get(survivorId) as { enabled: number; created_at: string; updated_at: string };
      expect(row.enabled).toBe(1);
      expect(row.created_at).toBe("2026-12-01T00:00:00.000Z");
      expect(row.updated_at).toBe("2026-12-05T00:00:00.000Z");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM streaming_subscriptions")).toBe(1);
      expect(result.plainTextReconciled.streaming_subscriptions).toBe(1);
      expect((getMarker0012(sql)!.plainTextReconciled as Record<string, number>).streaming_subscriptions).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("3b. historical sync configuration settings preserved", () => {
  test("same-interval configs merge: enabled OR, JSON settings merged (stale-only keys preserved)", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const cfg = (id: string, cid: string, enabled: number, schedule: string | null, range: string | null) =>
        sql.query("INSERT INTO historical_sync_configs (id, canonical_id, interval, enabled, date_range_json, schedule_json, provider_policy_json, created_at, updated_at) VALUES (?, ?, '1day', ?, ?, ?, NULL, ?, ?)")
          .run(id, cid, enabled, range, schedule, NOW, NOW);
      cfg("c-surv", survivorId, 0, JSON.stringify({ a: 1 }), null);
      cfg("c-old", oldId, 1, JSON.stringify({ b: 2 }), JSON.stringify({ from: "2026-01-01" }));

      const result = repair0012Direct(sql);
      expect(result.skipped).toBe(false);
      const row = sql.query("SELECT enabled, date_range_json, schedule_json FROM historical_sync_configs WHERE canonical_id = ?").get(survivorId) as { enabled: number; date_range_json: string; schedule_json: string };
      expect(row.enabled).toBe(1);
      expect(JSON.parse(row.schedule_json)).toEqual({ b: 2, a: 1 });
      expect(JSON.parse(row.date_range_json)).toEqual({ from: "2026-01-01" });
      expect(countWhere(sql, "SELECT COUNT(*) n FROM historical_sync_configs")).toBe(1);
      expect(result.plainTextReconciled.historical_sync_configs).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("differing non-object JSON settings STOP with rollback (never silently discarded)", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const cfg = (id: string, cid: string, schedule: string) =>
        sql.query("INSERT INTO historical_sync_configs (id, canonical_id, interval, enabled, schedule_json, created_at, updated_at) VALUES (?, ?, '1day', 1, ?, ?, ?)")
          .run(id, cid, schedule, NOW, NOW);
      cfg("c-surv", survivorId, JSON.stringify("survivor-schedule"));
      cfg("c-old", oldId, JSON.stringify("stale-schedule"));

      expect(() => repair0012Direct(sql)).toThrow("MIGRATION_0012_MERGE_CONFLICT");
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM historical_sync_configs WHERE canonical_id = ?", oldId)).toBe(1);
      expect(getMarker0012(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("3c. differing alias/provenance merged; only exact duplicates deduped", () => {
  test("differing provenance/status on colliding alias tuple merges into survivor (aliasesMerged=1)", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const alias = (cid: string, provenance: string, status: string) =>
        sql.query(`INSERT INTO instrument_aliases
          (canonical_id, alias, alias_normalized, alias_type, source, exchange, segment, exchange_scope, segment_scope, status, provenance_json, created_at, updated_at)
          VALUES (?, 'NIFTY', 'NIFTY', 'SYMBOL', 'FYERS_SYMBOL_MASTER', 'NSE', 'FO', 'NSE', 'FO', ?, ?, ?, ?)`).run(cid, status, provenance, NOW, NOW);
      alias(survivorId, JSON.stringify({ surv: 1 }), "INACTIVE");
      alias(oldId, JSON.stringify({ old: 2 }), "ACTIVE");

      const result = repair0012Direct(sql);
      expect(result.skipped).toBe(false);
      expect(result.aliasesMerged).toBe(1);
      const rows = sql.query("SELECT status, provenance_json FROM instrument_aliases WHERE canonical_id = ?").all(survivorId) as Array<{ status: string; provenance_json: string }>;
      expect(rows.length).toBe(1);
      expect(rows[0]!.status).toBe("ACTIVE");
      expect(JSON.parse(rows[0]!.provenance_json)).toEqual({ old: 2, surv: 1 });
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_aliases WHERE canonical_id = ?", oldId)).toBe(0);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("exact-duplicate alias is deduped (aliasesDeduped=1, aliasesMerged=0)", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const alias = (cid: string) =>
        sql.query(`INSERT INTO instrument_aliases
          (canonical_id, alias, alias_normalized, alias_type, source, exchange, segment, exchange_scope, segment_scope, status, provenance_json, created_at, updated_at)
          VALUES (?, 'NIFTY', 'NIFTY', 'SYMBOL', 'FYERS_SYMBOL_MASTER', 'NSE', 'FO', 'NSE', 'FO', 'ACTIVE', ?, ?, ?)`).run(cid, JSON.stringify({ p: 1 }), NOW, NOW);
      alias(survivorId);
      alias(oldId);

      const result = repair0012Direct(sql);
      expect(result.aliasesDeduped).toBe(1);
      expect(result.aliasesMerged).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM instrument_aliases WHERE canonical_id = ?", survivorId)).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("3d. transition-ID collision is a STOP (never silent recompute/overwrite)", () => {
  test("recomputed deterministic transition_id colliding with an existing row fails closed, DB unchanged", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const ids = derivIds();
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      const tidFor = (o: string, n: string) =>
        "sha256:" + createHash("sha256").update(`FYERS|${NATIVE}|${o}|${n}`, "utf8").digest("hex").slice(0, 32);
      const trans = (tid: string, o: string, n: string) =>
        sql.query("INSERT INTO provider_mapping_transitions (provider, native_identifier, transition_id, old_canonical_id, new_canonical_id, effective_at, evidence_json, created_at) VALUES ('FYERS', ?, ?, ?, ?, ?, '{}', ?)")
          .run(NATIVE, tid, o, n, NOW, NOW);
      // Row 1 would recompute oldId->survivorId to survivorId->survivorId.
      trans(tidFor(oldId, survivorId), oldId, survivorId);
      // Row 2 already owns the recomputed id for the same provider/native.
      trans(tidFor(survivorId, survivorId), survivorId, survivorId);

      let caught: unknown = null;
      try { repair0012Direct(sql); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("MIGRATION_0012_VALIDATION_FAILED");
      const problems = (caught as Error & { problems?: Array<{ check: string }> }).problems ?? [];
      expect(problems.some((p) => p.check === "transition_id_collision")).toBe(true);
      // Fail closed: nothing merged, nothing overwritten, no marker.
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM provider_mapping_transitions")).toBe(2);
      expect(sql.query("SELECT transition_id FROM provider_mapping_transitions WHERE old_canonical_id = ?").get(oldId)).toEqual({ transition_id: tidFor(oldId, survivorId) });
      expect(getMarker0012(sql)).toBeNull();
      void ids;
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

// ================= 4. Normalized-tick sanity warning =================
const RELIANCE_EQ = {
  segment: "NSE_EQ", name: "RELIANCE INDUSTRIES LTD", exchange: "NSE", isin: "INE002A01018",
  instrument_type: "EQ", instrument_key: "NSE_EQ|INE002A01018", lot_size: 1,
  freeze_quantity: 100000, exchange_token: "2885", tick_size: 5,
  trading_symbol: "RELIANCE", short_name: "RELIANCE"
};
function stockOptionRow(tickSize: unknown, strike = 3000, key = "NSE_FO|REL-CE-1") {
  return {
    segment: "NSE_FO", name: "RELIANCE", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE",
    instrument_key: key, underlying_key: "NSE_EQ|INE002A01018", underlying_type: "EQ",
    expiry: "2026-12-31T15:00:00+05:30", strike_price: strike, lot_size: 250, tick_size: tickSize,
    freeze_quantity: 10000, trading_symbol: `RELIANCE26DEC${strike}CE`, exchange_token: "111"
  };
}
const TICK_OPTS = { now: NOW, sourceVersion: "remediation-fixture", sourceObservedAt: NOW };

describe("4. normalized-tick sanity warning (bounded, non-failing)", () => {
  test("plausible values are silent (no report warnings, callback not called)", () => {
    expect(isPlausibleNormalizedTickSize(0.05)).toBe(true);
    expect(isPlausibleNormalizedTickSize(0.01)).toBe(true);
    expect(isPlausibleNormalizedTickSize(0.1)).toBe(true);
    expect(isPlausibleNormalizedTickSize(0.5)).toBe(true);
    expect(isPlausibleNormalizedTickSize(1)).toBe(true);
    expect(isPlausibleNormalizedTickSize(undefined)).toBe(true);
    expect(isPlausibleNormalizedTickSize(null)).toBe(true);
    let calls = 0;
    const { batch, report } = buildUpstoxImport([RELIANCE_EQ, stockOptionRow(5)], {
      ...TICK_OPTS, onImplausibleTickSize: () => { calls += 1; }
    });
    expect(calls).toBe(0);
    expect(report.tickSizeWarnings).toBeUndefined();
    expect(report.tickSizeWarningCount).toBeUndefined();
    expect(batch.instruments.find((i) => i.derivative?.optionType === "CE")?.derivative?.tickSize).toBe(0.05);
  });

  test("implausible normalized tick warns once, is reported, and does not fail the import", () => {
    expect(isPlausibleNormalizedTickSize(0.03)).toBe(false);
    expect(isPlausibleNormalizedTickSize(3.33)).toBe(false);
    const seen: Array<{ tickSize: number; nativeIdentifier: string }> = [];
    const { batch, report } = buildUpstoxImport([RELIANCE_EQ, stockOptionRow(3)], {
      ...TICK_OPTS, onImplausibleTickSize: (w) => { seen.push(w); }
    });
    // 3 paise -> 0.03 rupees: implausible, warned, but still imported.
    expect(seen.length).toBe(1);
    expect(seen[0]!.tickSize).toBe(0.03);
    expect(report.tickSizeWarningCount).toBe(1);
    expect(report.tickSizeWarnings?.length).toBe(1);
    expect(report.tickSizeWarnings?.[0]?.rawTickSize).toBe(3);
    expect(batch.instruments.find((i) => i.derivative?.optionType === "CE")?.derivative?.tickSize).toBe(0.03);
  });

  test("null tick is silent", () => {
    let calls = 0;
    const { batch, report } = buildUpstoxImport([RELIANCE_EQ, stockOptionRow(null)], {
      ...TICK_OPTS, onImplausibleTickSize: () => { calls += 1; }
    });
    expect(calls).toBe(0);
    expect(report.tickSizeWarningCount).toBeUndefined();
    expect(batch.instruments.find((i) => i.derivative?.optionType === "CE")?.derivative?.tickSize).toBeUndefined();
  });

  test("warnings are bounded (20 retained/callback, full count preserved)", () => {
    const rows = [RELIANCE_EQ];
    for (let i = 0; i < 25; i++) rows.push(stockOptionRow(3, 3000 + i, `NSE_FO|REL-CE-${i}`));
    let calls = 0;
    const { report } = buildUpstoxImport(rows, { ...TICK_OPTS, onImplausibleTickSize: () => { calls += 1; } });
    expect(report.tickSizeWarningCount).toBe(25);
    expect(report.tickSizeWarnings?.length).toBe(20);
    expect(calls).toBe(20);
  });
});

// ================= 5 + 6. Startup retry and rollback =================
describe("5/6. startup retry after forced failure; completed pass skipped; rollback", () => {
  test("tick correction: forced failure via runMigrations rolls back (no marker), next startup retries and succeeds, third is skipped", async () => {
    const { dir, handle, sql } = await migratedDbTick();
    try {
      const c1 = seedTickContract(sql, "25000", "5", "UPSTOX_BOD_MASTER");
      seedTickMapping(sql, "UPSTOX", "NSE_FO|S1", c1, { derivativeAttributes: { tickSize: 5 } });

      expect(() => runMigrations(handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
        repair0012: false,
        repairUpstoxTickSize: { now: NOW, beforeCommit: () => { throw new Error("forced failure"); } },
        repairUpstoxMappingDaResidue: false
      })).toThrow("forced failure");
      expect(tickOf(sql, c1)).toBe("5");
      expect(sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY)).toBeNull();

      // Next startup retries (no marker) and succeeds.
      runMigrations(handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
        repair0012: false, repairUpstoxTickSize: { now: NOW }, repairUpstoxMappingDaResidue: false
      });
      expect(tickOf(sql, c1)).toBe("0.05");
      const markerBefore = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string }).value;

      // Completed pass is skipped on the following startup.
      runMigrations(handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
        repair0012: false, repairUpstoxTickSize: { now: NOW }, repairUpstoxMappingDaResidue: false
      });
      expect(tickOf(sql, c1)).toBe("0.05");
      expect((sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string }).value).toBe(markerBefore);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("0012: forced failure rolls back merge (no marker), retry succeeds, second run skipped", async () => {
    const { dir, handle, sql } = await migratedDb0012();
    try {
      seedIndex(sql);
      const survivorId = seedSurvivor(sql);
      const oldId = seedStale(sql);
      seedMapping(sql, "FYERS", NATIVE, oldId);
      sql.query("INSERT INTO streaming_subscriptions (canonical_id, enabled, created_at, updated_at) VALUES (?, 1, ?, ?)").run(oldId, NOW, NOW);
      const masters = mastersFor(NATIVE);

      expect(() => repair0012Direct(sql, { beforeCommit: () => { throw new Error("forced failure"); } })).toThrow("forced failure");
      // Rollback: stale canonical, its subscription, and survivor all unchanged; no marker.
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM streaming_subscriptions WHERE canonical_id = ?", oldId)).toBe(1);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM streaming_subscriptions WHERE canonical_id = ?", survivorId)).toBe(0);
      expect(getMarker0012(sql)).toBeNull();
      void masters;

      const retry = repair0012Direct(sql);
      expect(retry.skipped).toBe(false);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM canonical_instruments WHERE canonical_id = ?", oldId)).toBe(0);
      expect(countWhere(sql, "SELECT COUNT(*) n FROM streaming_subscriptions WHERE canonical_id = ?", survivorId)).toBe(1);
      const markerBefore = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string }).value;

      const second = repair0012Direct(sql);
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("marker-exists");
      expect((sql.query("SELECT value FROM app_meta WHERE key = ?").get(MIGRATION_0012_MARKER_KEY) as { value: string }).value).toBe(markerBefore);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("DA-residue cleanup: forced failure rolls back (no marker), retry succeeds and is then skipped", async () => {
    const { dir, handle, sql } = await migratedDbTick();
    try {
      const f1 = seedTickContract(sql, "25000", "0.05", "FYERS_SYMBOL_MASTER");
      seedTickMapping(sql, "UPSTOX", "NSE_FO|RB1", f1, { derivativeAttributes: { tickSize: 5 } });
      const daOf = () => {
        const row = sql.query("SELECT source_meta_json FROM provider_instrument_mappings WHERE provider='UPSTOX' AND native_identifier='NSE_FO|RB1'").get() as { source_meta_json: string };
        return (JSON.parse(row.source_meta_json) as any).derivativeAttributes.tickSize;
      };
      expect(() => repairUpstoxMappingDaResidue(sql, { now: NOW, beforeCommit: () => { throw new Error("forced failure"); } })).toThrow("forced failure");
      expect(daOf()).toBe(5);
      expect(sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY)).toBeNull();

      const retry = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(retry.skipped).toBe(false);
      expect(daOf()).toBe(0.05);
      const second = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("marker-exists");
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

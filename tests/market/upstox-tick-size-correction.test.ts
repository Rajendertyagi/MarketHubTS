/**
 * Upstox tick-size paise->rupees stored-data correction: only rows
 * provably recorded from Upstox in paise (contract_source UPSTOX plus
 * tick_size_raw or Upstox derivativeAttributes.tickSize evidence with
 * stored == raw) are converted, by exact decimal shift. FYERS-sourced,
 * already-rupee and no-evidence rows are reported and untouched;
 * ambiguous candidate rows STOP the real run. All DBs are temp.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY,
  UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY,
  buildUpstoxTickAmbiguousResolution,
  computeUpstoxTickAmbiguousResolutionChecksum,
  defaultMigrationsFolder,
  normalizeTickDecimalString,
  openDatabase,
  paiseToRupeesDecimalString,
  parseUpstoxTickAmbiguousResolution,
  planUpstoxMappingDaResidueCleanup,
  planUpstoxTickSizeCorrection,
  repairUpstoxMappingDaResidue,
  repairUpstoxTickSizePaise,
  runMigrations,
  shiftTickDecimalString
} from "../../packages/database/src/index";
import type { UpstoxTickAmbiguousResolutionRow } from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = "2026-12-11T06:00:00.000Z";
const EXPIRY = "2026-12-29";
const UNDERLYING = "cat:v1|NSE|INDEX|INDEX|CODE:NIFTY";

type Sql = ReturnType<typeof openDatabase>["sqlite"];

function derivId(strike: string): string {
  return `cat:v1|NSE|FO|INDEX_OPTION|CAT:V1|NSE|INDEX|INDEX|CODE:NIFTY|${EXPIRY}|${strike}|CE`;
}
function derivIk(strike: string): string {
  return `v1|NSE|FO|INDEX_OPTION|CAT:V1|NSE|INDEX|INDEX|CODE:NIFTY|${EXPIRY}|${strike}|CE`;
}

async function migratedDb() {
  const dir = mkdtempSync(join(tmpdir(), "mh-tickfix-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, {
    migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
    repair0012: false, repairUpstoxTickSize: false, repairUpstoxMappingDaResidue: false
  });
  handle.sqlite.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, trading_status, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'INDEX', 'INDEX', 'INDEX', 'NIFTY', 'NIFTY', 'ACTIVE', 'ACTIVE', ?, ?)`).run(UNDERLYING, "v1|NSE|INDEX|INDEX|CODE:NIFTY", NOW, NOW);
  return { dir, handle, sql: handle.sqlite };
}

async function teardown(dir: string, handle: ReturnType<typeof openDatabase>) {
  closeDatabaseHandle(handle);
  await removeTempDirAsync(dir);
}

function seedContract(sql: Sql, opts: {
  strike: string;
  tickSize: string;
  contractSource: string | null;
  canonicalSourceMeta?: Record<string, unknown> | null;
  canonicalProvenance?: Record<string, unknown> | null;
  supplementalMeta?: Record<string, unknown> | null;
}): string {
  const id = derivId(opts.strike);
  sql.query(`INSERT INTO canonical_instruments
    (canonical_id, identity_key, identity_version, exchange, segment, market_type, instrument_category, canonical_symbol, display_name, underlying_canonical_id, trading_status, lifecycle_status, source_meta_json, provenance_json, created_at, updated_at)
    VALUES (?, ?, 1, 'NSE', 'FO', 'DERIVATIVE', 'INDEX_OPTION', 'NIFTY', 'NIFTY', ?, 'ACTIVE', 'ACTIVE', ?, ?, ?, ?)`).run(
    id, derivIk(opts.strike), UNDERLYING,
    opts.canonicalSourceMeta ? JSON.stringify(opts.canonicalSourceMeta) : null,
    opts.canonicalProvenance ? JSON.stringify(opts.canonicalProvenance) : null,
    NOW, NOW);
  sql.query(`INSERT INTO derivative_contracts
    (canonical_id, exchange, segment, derivative_class, underlying_canonical_id, expiry_date, strike_normalized, option_type, strike_key, option_type_key, lot_size, tick_size, quantity_freeze, contract_source, contract_observed_at, supplemental_meta_json, created_at, updated_at)
    VALUES (?, 'NSE', 'FO', 'INDEX_OPTION', ?, ?, ?, 'CE', ?, 'CE', 75, ?, 1800, ?, ?, ?, ?, ?)`).run(
    id, UNDERLYING, EXPIRY, opts.strike, opts.strike, opts.tickSize, opts.contractSource,
    "2026-11-26T23:59:40.000Z",
    opts.supplementalMeta ? JSON.stringify(opts.supplementalMeta) : null,
    NOW, NOW);
  return id;
}

function seedMapping(sql: Sql, provider: string, native: string, canonicalId: string, sourceMeta: Record<string, unknown> | null = null) {
  sql.query(`INSERT INTO provider_instrument_mappings
    (provider, native_identifier, canonical_id, exchange, segment, native_symbol, status, source_meta_json, valid_from, valid_to, created_at, updated_at)
    VALUES (?, ?, ?, 'NSE', 'NSE_FO', ?, 'ACTIVE', ?, ?, NULL, ?, ?)`).run(
    provider, native, canonicalId, native, sourceMeta ? JSON.stringify(sourceMeta) : null, NOW, NOW, NOW);
}

function tickOf(sql: Sql, canonicalId: string): string | null {
  const row = sql.query("SELECT tick_size FROM derivative_contracts WHERE canonical_id = ?").get(canonicalId) as { tick_size: string | null } | null;
  return row?.tick_size ?? null;
}
function mappingMeta(sql: Sql, provider: string, native: string): Record<string, any> | null {
  const row = sql.query("SELECT source_meta_json FROM provider_instrument_mappings WHERE provider = ? AND native_identifier = ?").get(provider, native) as { source_meta_json: string | null } | null;
  return row?.source_meta_json ? JSON.parse(row.source_meta_json) as Record<string, any> : null;
}
function getMarker(sql: Sql): Record<string, unknown> | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string } | null;
  return row ? JSON.parse(row.value) as Record<string, unknown> : null;
}
function getResidueMarker(sql: Sql): Record<string, unknown> | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY) as { value: string } | null;
  return row ? JSON.parse(row.value) as Record<string, unknown> : null;
}

describe("decimal shift helpers (exact, no float artifacts)", () => {
  const cases: Array<[unknown, string]> = [
    [5, "0.05"], [1, "0.01"], [10, "0.1"], [50, "0.5"], [0.25, "0.0025"],
    ["5", "0.05"], ["0.25", "0.0025"], [100, "1"], [20, "0.2"], ["2.5", "0.025"]
  ];
  for (const [raw, expected] of cases) {
    test(`${String(raw)} paise -> ${expected}`, () => {
      expect(paiseToRupeesDecimalString(raw)).toBe(expected);
    });
  }
  test("normalize strips redundant zeros/exponents; invalid stays null", () => {
    expect(normalizeTickDecimalString("0.050")).toBe("0.05");
    expect(normalizeTickDecimalString("5.0")).toBe("5");
    expect(normalizeTickDecimalString("1e2")).toBe("100");
    expect(normalizeTickDecimalString("abc")).toBeNull();
    expect(normalizeTickDecimalString(null)).toBeNull();
    expect(shiftTickDecimalString("5", -2)).toBe("0.05");
  });
});

describe("Upstox paise rows converted (derivativeAttributes + tick_size_raw evidence)", () => {
  test("5/1/10/50/0.25 matrix converts, mappings normalized, tick_size_raw preserved", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      // da-only evidence (pre-fix shape), with FYERS corroboration
      const id5 = seedContract(sql, { strike: "25000", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|U5", id5, { derivativeAttributes: { tickSize: 5, lotSize: 75 } });
      seedMapping(sql, "FYERS", "NSE:NIFTY5", id5, { derivativeAttributes: { tickSize: 0.05 } });
      const id1 = seedContract(sql, { strike: "25100", tickSize: "1", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|U1", id1, { derivativeAttributes: { tickSize: 1 } });
      // tick_size_raw evidence (canonical), da as string
      const id10 = seedContract(sql, { strike: "25200", tickSize: "10", contractSource: "UPSTOX_BOD_MASTER", canonicalSourceMeta: { tick_size_raw: 10, instrument_key: "NSE_FO|U10" } });
      seedMapping(sql, "UPSTOX", "NSE_FO|U10", id10, { tick_size_raw: 10, derivativeAttributes: { tickSize: "10" } });
      const id50 = seedContract(sql, { strike: "25300", tickSize: "50", contractSource: "UPSTOX_BOD_MASTER", canonicalSourceMeta: { tick_size_raw: "50" } });
      seedMapping(sql, "UPSTOX", "NSE_FO|U50", id50, { derivativeAttributes: { tickSize: 50 } });
      const id025 = seedContract(sql, { strike: "25400", tickSize: "0.25", contractSource: "UPSTOX_BOD_MASTER", canonicalSourceMeta: { tick_size_raw: 0.25 } });
      seedMapping(sql, "UPSTOX", "NSE_FO|U025", id025, { derivativeAttributes: { tickSize: 0.25 } });

      const result = repairUpstoxTickSizePaise(sql, { now: NOW });
      expect(result.skipped).toBe(false);
      expect(result.convertible).toBe(5);
      expect(result.mappingsNormalized).toBe(5);
      expect(result.byOldToNew).toEqual({ "5->0.05": 1, "1->0.01": 1, "10->0.1": 1, "50->0.5": 1, "0.25->0.0025": 1 });
      expect(tickOf(sql, id5)).toBe("0.05");
      expect(tickOf(sql, id1)).toBe("0.01");
      expect(tickOf(sql, id10)).toBe("0.1");
      expect(tickOf(sql, id50)).toBe("0.5");
      expect(tickOf(sql, id025)).toBe("0.0025");
      // mapping da normalized (number stays number, string stays string)
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|U5")?.derivativeAttributes.tickSize).toBe(0.05);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|U10")?.derivativeAttributes.tickSize).toBe("0.1");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|U025")?.derivativeAttributes.tickSize).toBe(0.0025);
      // tick_size_raw preserved verbatim as audit evidence
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|U10")?.tick_size_raw).toBe(10);
      const canMeta = JSON.parse((sql.query("SELECT source_meta_json FROM canonical_instruments WHERE canonical_id = ?").get(id10) as { source_meta_json: string }).source_meta_json);
      expect(canMeta.tick_size_raw).toBe(10);
      // FYERS mapping untouched
      expect(mappingMeta(sql, "FYERS", "NSE:NIFTY5")?.derivativeAttributes.tickSize).toBe(0.05);
      const marker = getMarker(sql)!;
      expect(marker.convertible).toBe(5);
      expect(marker.completedAt).toBe(NOW);
      expect(marker.beforeCountsByValue).toMatchObject({ "5": 1, "1": 1 });
      expect(marker.afterCountsByValue).toMatchObject({ "0.05": 1, "0.0025": 1 });
      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("FYERS-sourced, already-rupee and no-evidence rows untouched", () => {
  test("FYERS rows (incl. tick 5 rupees) untouched; already-rupee Upstox untouched; no-evidence reported", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      // FYERS-sourced rupees, Upstox mapping carries paise evidence
      const f1 = seedContract(sql, { strike: "25000", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "FYERS", "NSE:F1", f1, { derivativeAttributes: { tickSize: 0.05 } });
      seedMapping(sql, "UPSTOX", "NSE_FO|F1", f1, { derivativeAttributes: { tickSize: 5 } });
      // FYERS-sourced tick 5 RUPEES (500 paise): magnitude alone would convert, evidence must not
      const f2 = seedContract(sql, { strike: "25100", tickSize: "5", contractSource: "FYERS_SYMBOL_MASTER", canonicalSourceMeta: { tick_size_raw: 500 } });
      seedMapping(sql, "FYERS", "NSE:F2", f2, { derivativeAttributes: { tickSize: 5 } });
      seedMapping(sql, "UPSTOX", "NSE_FO|F2", f2, { derivativeAttributes: { tickSize: 500 } });
      // Already-rupee Upstox row: tick_size_raw=5 paise, stored 0.05, da already rupees
      const a1 = seedContract(sql, { strike: "25200", tickSize: "0.05", contractSource: "UPSTOX_BOD_MASTER", canonicalSourceMeta: { tick_size_raw: 5 } });
      seedMapping(sql, "UPSTOX", "NSE_FO|A1", a1, { derivativeAttributes: { tickSize: 0.05 } });
      // Already-rupee via da-only: stored == da/100
      const a2 = seedContract(sql, { strike: "25300", tickSize: "0.01", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|A2", a2, { derivativeAttributes: { tickSize: 1 } });
      seedMapping(sql, "FYERS", "NSE:A2", a2, { derivativeAttributes: { tickSize: 0.01 } });
      // No-evidence Upstox row: paise-looking magnitude, no raw/da evidence
      const n1 = seedContract(sql, { strike: "25400", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|N1", n1, { instrument_key: "NSE_FO|N1" });
      // Unknown-source row
      const u1 = seedContract(sql, { strike: "25500", tickSize: "5", contractSource: null });
      // One genuinely convertible row so the run writes a marker
      const c1 = seedContract(sql, { strike: "25600", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|C1", c1, { derivativeAttributes: { tickSize: 5 } });

      const result = repairUpstoxTickSizePaise(sql, { now: NOW });
      expect(result.convertible).toBe(1);
      expect(result.fyersSourced).toBe(2);
      expect(result.alreadyCorrect).toBe(2);
      expect(result.unknownSource).toBe(1);
      expect(result.noEvidence.map((r) => r.canonicalId)).toEqual([n1]);
      expect(tickOf(sql, f1)).toBe("0.05");
      expect(tickOf(sql, f2)).toBe("5");
      expect(tickOf(sql, a1)).toBe("0.05");
      expect(tickOf(sql, a2)).toBe("0.01");
      expect(tickOf(sql, n1)).toBe("5");
      expect(tickOf(sql, u1)).toBe("5");
      expect(tickOf(sql, c1)).toBe("0.05");
      // FYERS-sourced row's Upstox mapping da untouched (paise evidence preserved)
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|F1")?.derivativeAttributes.tickSize).toBe(5);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|F2")?.derivativeAttributes.tickSize).toBe(500);
      const marker = getMarker(sql)!;
      expect(marker.fyersSourced).toBe(2);
      expect(marker.noEvidence).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("ambiguous candidate STOPs the real run (fail-closed, no writes)", () => {
  test("stored matches neither raw nor raw/100 -> validation failed, DB unchanged", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const amb = seedContract(sql, { strike: "25000", tickSize: "1", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|AMB", amb, { derivativeAttributes: { tickSize: 5 } });
      seedMapping(sql, "FYERS", "NSE:AMB", amb, { derivativeAttributes: { tickSize: 0.05 } });
      const ok = seedContract(sql, { strike: "25100", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|OK", ok, { derivativeAttributes: { tickSize: 5 } });

      let caught: unknown = null;
      try { repairUpstoxTickSizePaise(sql, { now: NOW }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("UPSTOX_TICK_SIZE_CORRECTION_VALIDATION_FAILED");
      const problems = (caught as Error & { problems?: Array<{ check: string; detail: Record<string, unknown> }> }).problems ?? [];
      expect(problems.some((p) => p.check === "ambiguous_row" && p.detail.canonicalId === amb)).toBe(true);
      // No partial conversion, no marker
      expect(tickOf(sql, amb)).toBe("1");
      expect(tickOf(sql, ok)).toBe("5");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|OK")?.derivativeAttributes.tickSize).toBe(5);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("dry-run, idempotence, rollback, startup wiring", () => {
  test("dry-run reports would-change counts and writes nothing (incl. ambiguous DB)", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const c1 = seedContract(sql, { strike: "25000", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|D1", c1, { derivativeAttributes: { tickSize: 5 } });
      const c2 = seedContract(sql, { strike: "25100", tickSize: "10", contractSource: "UPSTOX_BOD_MASTER", canonicalSourceMeta: { tick_size_raw: 10 } });
      seedMapping(sql, "UPSTOX", "NSE_FO|D2", c2, { derivativeAttributes: { tickSize: 10 } });
      const amb = seedContract(sql, { strike: "25200", tickSize: "1", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|DAMB", amb, { derivativeAttributes: { tickSize: 5 } });

      const plan = planUpstoxTickSizeCorrection(sql);
      const result = repairUpstoxTickSizePaise(sql, { now: NOW, dryRun: true });
      expect(result.dryRun).toBe(true);
      expect(result.convertible).toBe(2);
      // Minor 1: dry-run reports the planned mapping count, not 0.
      expect(result.mappingsNormalized).toBe(plan.mappingsToNormalize.length);
      expect(result.mappingsNormalized).toBe(2);
      expect(result.byOldToNew).toEqual({ "5->0.05": 1, "10->0.1": 1 });
      expect(result.wouldChange.map((r) => r.canonicalId).sort()).toEqual([c1, c2].sort());
      expect(result.ambiguous.map((r) => r.canonicalId)).toEqual([amb]);
      expect(tickOf(sql, c1)).toBe("5");
      expect(tickOf(sql, c2)).toBe("10");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|D1")?.derivativeAttributes.tickSize).toBe(5);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("second run is idempotent (marker-gated skip, marker unchanged)", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const c1 = seedContract(sql, { strike: "25000", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|I1", c1, { derivativeAttributes: { tickSize: 5 } });
      const first = repairUpstoxTickSizePaise(sql, { now: NOW });
      expect(first.skipped).toBe(false);
      const markerBefore = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string }).value;

      const second = repairUpstoxTickSizePaise(sql, { now: NOW });
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("marker-exists");
      expect(tickOf(sql, c1)).toBe("0.05");
      const markerAfter = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string }).value;
      expect(markerAfter).toBe(markerBefore);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("rollback on forced failure leaves DB unchanged and marker absent", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const c1 = seedContract(sql, { strike: "25000", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|R1", c1, { derivativeAttributes: { tickSize: 5 } });
      expect(() => repairUpstoxTickSizePaise(sql, {
        now: NOW,
        beforeCommit: () => { throw new Error("forced failure"); }
      })).toThrow("forced failure");
      expect(tickOf(sql, c1)).toBe("5");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|R1")?.derivativeAttributes.tickSize).toBe(5);
      expect(getMarker(sql)).toBeNull();
      // Clean retry succeeds
      const retry = repairUpstoxTickSizePaise(sql, { now: NOW });
      expect(retry.skipped).toBe(false);
      expect(tickOf(sql, c1)).toBe("0.05");
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("runMigrations startup pass converts; opt-out leaves rows untouched; fresh DB is a no-op", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const c1 = seedContract(sql, { strike: "25000", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|S1", c1, { derivativeAttributes: { tickSize: 5 } });
      runMigrations(handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite,
        repair0012: false, repairUpstoxTickSize: { now: NOW }
      });
      expect(tickOf(sql, c1)).toBe("0.05");
      expect(getMarker(sql)).not.toBeNull();
    } finally { await teardown(dir, handle); }

    const second = await migratedDb();
    try {
      const c1 = seedContract(second.sql, { strike: "25000", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(second.sql, "UPSTOX", "NSE_FO|S2", c1, { derivativeAttributes: { tickSize: 5 } });
      runMigrations(second.handle.db, {
        migrationsFolder: defaultMigrationsFolder, sqlite: second.handle.sqlite,
        repair0012: false, repairUpstoxTickSize: false
      });
      expect(tickOf(second.sql, c1)).toBe("5");
      expect(getMarker(second.sql)).toBeNull();
      const direct = repairUpstoxTickSizePaise(second.sql, { now: NOW });
      expect(direct.skipped).toBe(false);
      expect(tickOf(second.sql, c1)).toBe("0.05");
    } finally { await teardown(second.dir, second.handle); }

    const fresh = await migratedDb();
    try {
      const result = repairUpstoxTickSizePaise(fresh.sql, { now: NOW });
      expect(result.skipped).toBe(true);
      expect(result.reason).toBe("no-convertible-rows");
      expect(getMarker(fresh.sql)).toBeNull();
    } finally { await teardown(fresh.dir, fresh.handle); }
  }, 20_000);
});

describe("explicit resolution for ambiguous rows (owner-approved list)", () => {
  function seedAmbiguous(sql: Sql, strike: string, upNative: string, fyNative: string): string {
    const id = seedContract(sql, { strike, tickSize: "1", contractSource: "UPSTOX_BOD_MASTER" });
    seedMapping(sql, "UPSTOX", upNative, id, { derivativeAttributes: { tickSize: 5 } });
    seedMapping(sql, "FYERS", fyNative, id, { derivativeAttributes: { tickSize: 0.05 } });
    return id;
  }
  function resolutionRow(canonicalId: string, upNative: string, fyNative: string): UpstoxTickAmbiguousResolutionRow {
    return {
      canonicalId,
      nativeIdentifiers: [upNative],
      fyersNativeIdentifiers: [fyNative],
      storedTickSize: "1",
      upstoxTickSize: "5",
      fyersTickSize: "0.05",
      targetTickSize: "0.05",
      reason: "owner_approved_explicit_resolution: stored 1 matches neither Upstox da 5 paise nor 0.05 rupees; FYERS da 0.05 corroborates 5 paise = 0.05 rupees"
    };
  }
  function buildResolution(rows: UpstoxTickAmbiguousResolutionRow[]) {
    return buildUpstoxTickAmbiguousResolution({ generatedAt: NOW, basis: "owner-approved explicit resolution (test)", rows });
  }
  function problemsOf(e: unknown): Array<{ check: string; detail: Record<string, any> }> {
    return (e as Error & { problems?: Array<{ check: string; detail: Record<string, any> }> }).problems ?? [];
  }

  test("override (file path) resolves exactly the listed rows and completes; marker counts + mapping normalization", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const ok = seedContract(sql, { strike: "25000", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|OKX", ok, { derivativeAttributes: { tickSize: 5 } });
      const amb1 = seedAmbiguous(sql, "25100", "NSE_FO|AMB1", "NSE:AMB1");
      const amb2 = seedAmbiguous(sql, "25200", "NSE_FO|AMB2", "NSE:AMB2");
      const resolution = buildResolution([
        resolutionRow(amb1, "NSE_FO|AMB1", "NSE:AMB1"),
        resolutionRow(amb2, "NSE_FO|AMB2", "NSE:AMB2")
      ]);
      // Round-trips through the parser (checksum verified).
      expect(parseUpstoxTickAmbiguousResolution(JSON.stringify(resolution)).checksum).toBe(resolution.checksum);
      const resolutionPath = join(dir, "resolution.json");
      writeFileSync(resolutionPath, JSON.stringify(resolution, null, 2));

      const result = repairUpstoxTickSizePaise(sql, { now: NOW, explicitResolution: resolutionPath });
      expect(result.skipped).toBe(false);
      expect(result.convertible).toBe(3);
      expect(result.ambiguous).toEqual([]);
      expect(result.explicitResolutionResolved).toBe(2);
      expect(result.explicitResolutionChecksum).toBe(resolution.checksum);
      expect(result.byOldToNew).toEqual({ "5->0.05": 1, "1->0.05": 2 });
      expect(result.mappingsNormalized).toBe(3);
      expect(result.wouldChange.find((r) => r.canonicalId === amb1)?.evidenceKind).toBe("explicit_resolution");
      expect(result.wouldChange.find((r) => r.canonicalId === amb2)?.newTickSize).toBe("0.05");
      expect(tickOf(sql, ok)).toBe("0.05");
      expect(tickOf(sql, amb1)).toBe("0.05");
      expect(tickOf(sql, amb2)).toBe("0.05");
      // Listed rows' Upstox mapping da normalized like other converted rows; FYERS untouched.
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|AMB1")?.derivativeAttributes.tickSize).toBe(0.05);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|AMB2")?.derivativeAttributes.tickSize).toBe(0.05);
      expect(mappingMeta(sql, "FYERS", "NSE:AMB1")?.derivativeAttributes.tickSize).toBe(0.05);
      const marker = getMarker(sql)!;
      expect(marker.convertible).toBe(3);
      expect(marker.mappingsNormalized).toBe(3);
      expect(marker.byOldToNew).toEqual({ "5->0.05": 1, "1->0.05": 2 });
      expect(marker.beforeCountsByValue).toEqual({ "5": 1, "1": 2 });
      expect(marker.afterCountsByValue).toEqual({ "0.05": 3 });
      expect(marker.explicitResolution).toEqual({ version: 1, checksum: resolution.checksum, rows: 2, resolved: 2 });
      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("checksum mismatch STOPs (parse and repair), no writes", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const amb = seedAmbiguous(sql, "25000", "NSE_FO|AMB", "NSE:AMB");
      const ok = seedContract(sql, { strike: "25100", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|OKC", ok, { derivativeAttributes: { tickSize: 5 } });
      const resolution = buildResolution([resolutionRow(amb, "NSE_FO|AMB", "NSE:AMB")]);
      const tamperedRow = { ...resolution, rows: resolution.rows.map((r) => ({ ...r, targetTickSize: "0.06" })) };
      const tamperedChecksum = { ...resolution, checksum: `sha256:${"0".repeat(64)}` };
      for (const bad of [tamperedRow, tamperedChecksum]) {
        let caught: unknown = null;
        try { parseUpstoxTickAmbiguousResolution(JSON.stringify(bad)); } catch (e) { caught = e; }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error & { code?: string }).code).toBe("CHECKSUM_MISMATCH");
        expect((caught as Error).message).toContain("checksum mismatch");
      }
      let caught: unknown = null;
      try { repairUpstoxTickSizePaise(sql, { now: NOW, explicitResolution: tamperedRow }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error & { code?: string }).code).toBe("CHECKSUM_MISMATCH");
      expect(tickOf(sql, amb)).toBe("1");
      expect(tickOf(sql, ok)).toBe("5");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|AMB")?.derivativeAttributes.tickSize).toBe(5);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("unsupported resolution version STOPs, no writes", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const amb = seedAmbiguous(sql, "25000", "NSE_FO|AMBV", "NSE:AMBV");
      const row = resolutionRow(amb, "NSE_FO|AMBV", "NSE:AMBV");
      const payload = { version: 2, generatedAt: NOW, basis: "owner-approved explicit resolution (test)", counts: { rows: 1 }, rows: [row] };
      const bad = { ...payload, checksum: computeUpstoxTickAmbiguousResolutionChecksum(payload) };
      let caught: unknown = null;
      try { repairUpstoxTickSizePaise(sql, { now: NOW, explicitResolution: bad as never }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error & { code?: string }).code).toBe("UNSUPPORTED_VERSION");
      expect(tickOf(sql, amb)).toBe("1");
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("listed row whose DB state changed STOPs, no writes (stored changed; no-longer-ambiguous)", async () => {
    const first = await migratedDb();
    try {
      const amb = seedAmbiguous(first.sql, "25000", "NSE_FO|AMB", "NSE:AMB");
      const ok = seedContract(first.sql, { strike: "25100", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(first.sql, "UPSTOX", "NSE_FO|OKD", ok, { derivativeAttributes: { tickSize: 5 } });
      const resolution = buildResolution([resolutionRow(amb, "NSE_FO|AMB", "NSE:AMB")]);
      // DB state drifts after the list was reviewed: stored 1 -> 2.
      first.sql.query("UPDATE derivative_contracts SET tick_size = '2' WHERE canonical_id = ?").run(amb);
      let caught: unknown = null;
      try { repairUpstoxTickSizePaise(first.sql, { now: NOW, explicitResolution: resolution }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("UPSTOX_TICK_SIZE_CORRECTION_VALIDATION_FAILED");
      const problems = problemsOf(caught);
      expect(problems.some((p) => p.check === "explicit_resolution_mismatch" && p.detail.canonicalId === amb && (p.detail.mismatches as string[]).includes("storedTickSize"))).toBe(true);
      expect(tickOf(first.sql, amb)).toBe("2");
      expect(tickOf(first.sql, ok)).toBe("5");
      expect(mappingMeta(first.sql, "UPSTOX", "NSE_FO|AMB")?.derivativeAttributes.tickSize).toBe(5);
      expect(getMarker(first.sql)).toBeNull();
    } finally { await teardown(first.dir, first.handle); }

    const second = await migratedDb();
    try {
      const amb = seedAmbiguous(second.sql, "25000", "NSE_FO|AMB2", "NSE:AMB2");
      const resolution = buildResolution([resolutionRow(amb, "NSE_FO|AMB2", "NSE:AMB2")]);
      // Row is no longer ambiguous (already rupees) when the run happens.
      second.sql.query("UPDATE derivative_contracts SET tick_size = '0.05' WHERE canonical_id = ?").run(amb);
      let caught: unknown = null;
      try { repairUpstoxTickSizePaise(second.sql, { now: NOW, explicitResolution: resolution }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("UPSTOX_TICK_SIZE_CORRECTION_VALIDATION_FAILED");
      expect(problemsOf(caught).some((p) => p.check === "explicit_resolution_row_not_ambiguous" && p.detail.canonicalId === amb)).toBe(true);
      expect(tickOf(second.sql, amb)).toBe("0.05");
      expect(getMarker(second.sql)).toBeNull();
    } finally { await teardown(second.dir, second.handle); }
  }, 20_000);

  test("unlisted ambiguous row STOPs even when another row is listed, no writes", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const listed = seedAmbiguous(sql, "25000", "NSE_FO|LISTED", "NSE:LISTED");
      const unlisted = seedAmbiguous(sql, "25100", "NSE_FO|UNLISTED", "NSE:UNLISTED");
      const ok = seedContract(sql, { strike: "25200", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|OKU", ok, { derivativeAttributes: { tickSize: 5 } });
      const resolution = buildResolution([resolutionRow(listed, "NSE_FO|LISTED", "NSE:LISTED")]);
      let caught: unknown = null;
      try { repairUpstoxTickSizePaise(sql, { now: NOW, explicitResolution: resolution }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("UPSTOX_TICK_SIZE_CORRECTION_VALIDATION_FAILED");
      const problems = problemsOf(caught);
      expect(problems.some((p) => p.check === "ambiguous_row" && p.detail.canonicalId === unlisted)).toBe(true);
      expect(problems.some((p) => p.check === "ambiguous_row" && p.detail.canonicalId === listed)).toBe(false);
      // Fail-closed whole run: even the listed row is not converted.
      expect(tickOf(sql, listed)).toBe("1");
      expect(tickOf(sql, unlisted)).toBe("1");
      expect(tickOf(sql, ok)).toBe("5");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|LISTED")?.derivativeAttributes.tickSize).toBe(5);
      expect(getMarker(sql)).toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("dry-run with override shows resolved plan without writing; second run idempotent", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const amb = seedAmbiguous(sql, "25000", "NSE_FO|AMB", "NSE:AMB");
      const ok = seedContract(sql, { strike: "25100", tickSize: "5", contractSource: "UPSTOX_BOD_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|OKY", ok, { derivativeAttributes: { tickSize: 5 } });
      const resolution = buildResolution([resolutionRow(amb, "NSE_FO|AMB", "NSE:AMB")]);

      // Without override: ambiguous reported, nothing resolved.
      const plainDry = repairUpstoxTickSizePaise(sql, { now: NOW, dryRun: true });
      expect(plainDry.convertible).toBe(1);
      expect(plainDry.ambiguous.map((r) => r.canonicalId)).toEqual([amb]);
      expect(plainDry.explicitResolutionResolved).toBe(0);

      // Planner with override resolves the listed row.
      const plan = planUpstoxTickSizeCorrection(sql, { explicitResolution: resolution });
      expect(plan.ambiguous).toEqual([]);
      expect(plan.convertible.map((r) => r.canonicalId).sort()).toEqual([amb, ok].sort());
      expect(plan.explicitResolution).toEqual({ version: 1, checksum: resolution.checksum, rows: 1, resolved: 1 });

      const dry = repairUpstoxTickSizePaise(sql, { now: NOW, dryRun: true, explicitResolution: resolution });
      expect(dry.dryRun).toBe(true);
      expect(dry.mappingsNormalized).toBe(2);
      expect(dry.convertible).toBe(2);
      expect(dry.ambiguous).toEqual([]);
      expect(dry.explicitResolutionResolved).toBe(1);
      expect(dry.explicitResolutionChecksum).toBe(resolution.checksum);
      expect(dry.byOldToNew).toEqual({ "5->0.05": 1, "1->0.05": 1 });
      expect(dry.wouldChange.find((r) => r.canonicalId === amb)?.evidenceKind).toBe("explicit_resolution");
      expect(tickOf(sql, amb)).toBe("1");
      expect(tickOf(sql, ok)).toBe("5");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|AMB")?.derivativeAttributes.tickSize).toBe(5);
      expect(getMarker(sql)).toBeNull();

      const first = repairUpstoxTickSizePaise(sql, { now: NOW, explicitResolution: resolution });
      expect(first.skipped).toBe(false);
      expect(tickOf(sql, amb)).toBe("0.05");
      const markerBefore = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string }).value;
      const second = repairUpstoxTickSizePaise(sql, { now: NOW, explicitResolution: resolution });
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("marker-exists");
      expect(tickOf(sql, amb)).toBe("0.05");
      const markerAfter = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_TICK_SIZE_CORRECTION_MARKER_KEY) as { value: string }).value;
      expect(markerAfter).toBe(markerBefore);
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

describe("UPSTOX mapping DA residue on FYERS-sourced contracts (separate cleanup pass)", () => {
  test("unambiguous conversion via contract x100 and via tick_size_raw; contracts untouched", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const f1 = seedContract(sql, { strike: "25000", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|R1", f1, { derivativeAttributes: { tickSize: 5, lotSize: 75 } });
      seedMapping(sql, "FYERS", "NSE:R1", f1, { derivativeAttributes: { tickSize: 0.05 } });
      const f2 = seedContract(sql, { strike: "25100", tickSize: "0.01", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|R2", f2, { tick_size_raw: 1, derivativeAttributes: { tickSize: 1 } });
      const f3 = seedContract(sql, { strike: "25200", tickSize: "5", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|R3", f3, { derivativeAttributes: { tickSize: 500 } });
      const f4 = seedContract(sql, { strike: "25300", tickSize: "0.1", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|R4", f4, { derivativeAttributes: { tickSize: "10" } });

      const plan = planUpstoxMappingDaResidueCleanup(sql);
      expect(plan.mappingsToNormalize.length).toBe(4);
      const result = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(result.skipped).toBe(false);
      expect(result.convertible).toBe(4);
      expect(result.mappingsNormalized).toBe(4);
      expect(result.byOldToNew).toEqual({ "5->0.05": 1, "1->0.01": 1, "500->5": 1, "10->0.1": 1 });
      expect(result.wouldChange.find((r) => r.nativeIdentifier === "NSE_FO|R1")?.evidenceKind).toBe("contract_tick_x100");
      expect(result.wouldChange.find((r) => r.nativeIdentifier === "NSE_FO|R2")?.evidenceKind).toBe("contract_tick_x100_and_tick_size_raw");
      // Mapping DA normalized (number stays number, string stays string); raw preserved.
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|R1")?.derivativeAttributes.tickSize).toBe(0.05);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|R1")?.derivativeAttributes.lotSize).toBe(75);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|R2")?.derivativeAttributes.tickSize).toBe(0.01);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|R2")?.tick_size_raw).toBe(1);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|R3")?.derivativeAttributes.tickSize).toBe(5);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|R4")?.derivativeAttributes.tickSize).toBe("0.1");
      // Contracts and FYERS mappings untouched.
      expect(tickOf(sql, f1)).toBe("0.05");
      expect(tickOf(sql, f3)).toBe("5");
      expect(mappingMeta(sql, "FYERS", "NSE:R1")?.derivativeAttributes.tickSize).toBe(0.05);
      const marker = getResidueMarker(sql)!;
      expect(marker.convertible).toBe(4);
      expect(marker.mappingsNormalized).toBe(4);
      expect(marker.completedAt).toBe(NOW);
      expect(sql.query("PRAGMA foreign_key_check").all().length).toBe(0);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("already-rupee DA untouched (no double conversion), incl. tick 5 rupees", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const a1 = seedContract(sql, { strike: "25000", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|A1", a1, { derivativeAttributes: { tickSize: 0.05 } });
      const a2 = seedContract(sql, { strike: "25100", tickSize: "5", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|A2", a2, { derivativeAttributes: { tickSize: 5 } });
      const a3 = seedContract(sql, { strike: "25200", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|A3", a3, { tick_size_raw: 5, derivativeAttributes: { tickSize: 0.05 } });
      const c1 = seedContract(sql, { strike: "25300", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|AC1", c1, { derivativeAttributes: { tickSize: 5 } });

      const result = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(result.convertible).toBe(1);
      expect(result.alreadyCorrect).toBe(3);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|A1")?.derivativeAttributes.tickSize).toBe(0.05);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|A2")?.derivativeAttributes.tickSize).toBe(5);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|A3")?.derivativeAttributes.tickSize).toBe(0.05);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|AC1")?.derivativeAttributes.tickSize).toBe(0.05);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("ambiguous DA reported and left unchanged; real run does NOT stop", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const amb1 = seedContract(sql, { strike: "25000", tickSize: "0.01", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|AMB1", amb1, { derivativeAttributes: { tickSize: 5 } });
      const amb2 = seedContract(sql, { strike: "25100", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|AMB2", amb2, { derivativeAttributes: { tickSize: 10 } });
      const conf = seedContract(sql, { strike: "25200", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|CONF", conf, { tick_size_raw: 500, derivativeAttributes: { tickSize: 5 } });
      const ok = seedContract(sql, { strike: "25300", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|OKR", ok, { derivativeAttributes: { tickSize: 5 } });
      const noda = seedContract(sql, { strike: "25400", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|NODA", noda, { instrument_key: "NSE_FO|NODA" });

      const result = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(result.skipped).toBe(false);
      expect(result.convertible).toBe(1);
      expect(result.ambiguous.map((r) => r.nativeIdentifier).sort()).toEqual(["NSE_FO|AMB1", "NSE_FO|AMB2", "NSE_FO|CONF"]);
      expect(result.ambiguous.find((r) => r.nativeIdentifier === "NSE_FO|CONF")?.reason).toBe("conflicting_evidence");
      expect(result.noDa).toBe(1);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|AMB1")?.derivativeAttributes.tickSize).toBe(5);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|AMB2")?.derivativeAttributes.tickSize).toBe(10);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|CONF")?.derivativeAttributes.tickSize).toBe(5);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|OKR")?.derivativeAttributes.tickSize).toBe(0.05);
      const marker = getResidueMarker(sql)!;
      expect(marker.ambiguous).toBe(3);
      expect(marker.convertible).toBe(1);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("dry-run writes nothing and reports planned count; second run idempotent (marker-gated)", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const f1 = seedContract(sql, { strike: "25000", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|D1", f1, { derivativeAttributes: { tickSize: 5 } });
      const f2 = seedContract(sql, { strike: "25100", tickSize: "0.01", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|D2", f2, { derivativeAttributes: { tickSize: 1 } });

      const plan = planUpstoxMappingDaResidueCleanup(sql);
      const dry = repairUpstoxMappingDaResidue(sql, { now: NOW, dryRun: true });
      expect(dry.dryRun).toBe(true);
      expect(dry.convertible).toBe(2);
      expect(dry.mappingsNormalized).toBe(plan.mappingsToNormalize.length);
      expect(dry.mappingsNormalized).toBe(2);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|D1")?.derivativeAttributes.tickSize).toBe(5);
      expect(getResidueMarker(sql)).toBeNull();

      const first = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(first.skipped).toBe(false);
      expect(first.mappingsNormalized).toBe(2);
      const markerBefore = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY) as { value: string }).value;
      const second = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(second.skipped).toBe(true);
      expect(second.reason).toBe("marker-exists");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|D1")?.derivativeAttributes.tickSize).toBe(0.05);
      const markerAfter = (sql.query("SELECT value FROM app_meta WHERE key = ?").get(UPSTOX_MAPPING_DA_RESIDUE_MARKER_KEY) as { value: string }).value;
      expect(markerAfter).toBe(markerBefore);
    } finally { await teardown(dir, handle); }
  }, 20_000);

  test("rollback on forced failure leaves DB unchanged and marker absent; retry succeeds", async () => {
    const { dir, handle, sql } = await migratedDb();
    try {
      const f1 = seedContract(sql, { strike: "25000", tickSize: "0.05", contractSource: "FYERS_SYMBOL_MASTER" });
      seedMapping(sql, "UPSTOX", "NSE_FO|RB1", f1, { derivativeAttributes: { tickSize: 5 } });
      expect(() => repairUpstoxMappingDaResidue(sql, {
        now: NOW,
        beforeCommit: () => { throw new Error("forced failure"); }
      })).toThrow("forced failure");
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|RB1")?.derivativeAttributes.tickSize).toBe(5);
      expect(getResidueMarker(sql)).toBeNull();
      const retry = repairUpstoxMappingDaResidue(sql, { now: NOW });
      expect(retry.skipped).toBe(false);
      expect(mappingMeta(sql, "UPSTOX", "NSE_FO|RB1")?.derivativeAttributes.tickSize).toBe(0.05);
      expect(getResidueMarker(sql)).not.toBeNull();
    } finally { await teardown(dir, handle); }
  }, 20_000);
});

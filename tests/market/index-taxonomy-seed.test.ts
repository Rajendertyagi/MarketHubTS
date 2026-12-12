/**
 * Stage 2 - index taxonomy seed import.
 *
 * Covers the offline, checksum-verified, transactional seed loader against
 * temp databases only: successful import, idempotent re-runs, checksum /
 * version / counts rejection, referential and uniqueness validation,
 * DB-CHECK-illegal values, collision rollback with no partial state, and
 * proof that nothing outside the taxonomy tables + app_meta is written.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TAXONOMY_SEED_PATH,
  STALE_EMBED_CHECK_MARKER_KEY,
  SUPPORTED_TAXONOMY_SEED_VERSION,
  TAXONOMY_SEED_META_KEYS,
  TAXONOMY_SEED_PATH_ENV,
  TaxonomySeedError,
  assertSchemaCurrent,
  computeTaxonomySeedChecksum,
  defaultMigrationsFolder,
  importTaxonomySeedFromFile,
  openDatabase,
  parseTaxonomySeed,
  resolveTaxonomySeedPath,
  runMigrations
} from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const LATER = new Date("2026-12-11T11:30:00.000Z");

type Sql = ReturnType<typeof openDatabase>["sqlite"];

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "taxonomy-seed-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  return { dir, handle, sql: handle.sqlite };
}

function count(sql: Sql, table: string): number {
  return (sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** app_meta rows excluding the runMigrations stale-embed cache marker
 *  (written by freshDb's startup passes, not by the seed import). */
function nonStaleMetaCount(sql: Sql): number {
  return (sql.query("SELECT COUNT(*) AS n FROM app_meta WHERE key != ?").get(STALE_EMBED_CHECK_MARKER_KEY) as { n: number }).n;
}

function metaValue(sql: Sql, key: string): string | null {
  const row = sql.query("SELECT value FROM app_meta WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? null;
}

/** Independent checksum implementation (spec: sha256 over JSON.stringify(payload without checksum)). */
function withChecksum(payload: Record<string, unknown>): string {
  const checksum = "sha256:" + createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  return JSON.stringify({ ...payload, checksum });
}

function writeSeed(dir: string, payload: Record<string, unknown>, name = "seed.json"): string {
  const path = join(dir, name);
  writeFileSync(path, withChecksum(payload), "utf8");
  return path;
}

/** Writes a seed payload checksummed via the production `computeTaxonomySeedChecksum`. */
function writeSeedWithProductionChecksum(dir: string, payload: Record<string, unknown>, name = "seed.json"): string {
  const path = join(dir, name);
  const checksum = computeTaxonomySeedChecksum(payload);
  writeFileSync(path, JSON.stringify({ ...payload, checksum }), "utf8");
  return path;
}

function syntheticPayload(): Record<string, unknown> {
  return {
    version: 1,
    generatedAt: "2026-12-09T00:00:00.000Z",
    sources: { official: "https://example.test/alpha", upstox: "https://example.test/upstox" },
    counts: { entries: 2, aliases: 2 },
    entries: [
      {
        taxonomyId: "idx-alpha",
        officialName: "ALPHA INDEX",
        officialAliases: [],
        family: "BROAD_MARKET",
        assetScope: "EQUITY",
        sourceUrl: "https://example.test/alpha",
        verifiedAt: "2026-12-09"
      },
      {
        taxonomyId: "idx-beta",
        officialName: "BETA INDEX",
        officialAliases: ["Beta Alt"],
        family: "SECTORAL",
        assetScope: "EQUITY",
        sourceUrl: "https://example.test/beta",
        verifiedAt: "2026-12-08"
      }
    ],
    aliases: [
      {
        taxonomyId: "idx-alpha",
        provider: "UPSTOX",
        sourceField: "trading_symbol",
        exchange: "NSE",
        providerSegment: "NSE_INDEX",
        alias: "ALPHA",
        normalizedAlias: "ALPHA",
        sourceUrl: "https://example.test/upstox",
        verifiedAt: "2026-12-09"
      },
      {
        taxonomyId: "idx-beta",
        provider: "FYERS",
        sourceField: "symTicker",
        exchange: "10",
        providerSegment: "10",
        alias: "BETA",
        normalizedAlias: "BETA",
        sourceUrl: "https://example.test/fyers",
        verifiedAt: "2026-12-08"
      }
    ]
  };
}

function bigPayload(entryCount: number, aliasCount: number): Record<string, unknown> {
  const families = ["BROAD_MARKET", "SECTORAL", "THEMATIC", "STRATEGY"];
  const entries = Array.from({ length: entryCount }, (_, i) => ({
    taxonomyId: `idx-gen-${i}`,
    officialName: `GEN INDEX ${i}`,
    officialAliases: [],
    family: families[i % families.length]!,
    assetScope: "EQUITY",
    sourceUrl: "https://example.test/gen",
    verifiedAt: "2026-12-09"
  }));
  const scopes = [
    { provider: "UPSTOX", sourceField: "trading_symbol", exchange: "NSE", providerSegment: "NSE_INDEX" },
    { provider: "FYERS", sourceField: "symTicker", exchange: "10", providerSegment: "10" },
    { provider: "NSE_FEED", sourceField: "indexSymbol", exchange: "NSE", providerSegment: "FEED" }
  ];
  const aliases = Array.from({ length: aliasCount }, (_, i) => ({
    taxonomyId: `idx-gen-${i % entryCount}`,
    ...scopes[i % scopes.length]!,
    alias: `GENALIAS${i}`,
    normalizedAlias: `GENALIAS${i}`,
    sourceUrl: "https://example.test/gen",
    verifiedAt: "2026-12-09"
  }));
  return {
    version: 1,
    generatedAt: "2026-12-09T00:00:00.000Z",
    sources: { official: "https://example.test/gen" },
    counts: { entries: entryCount, aliases: aliasCount },
    entries,
    aliases
  };
}

const OTHER_TABLES = [
  "canonical_instruments",
  "derivative_contracts",
  "provider_instrument_mappings",
  "provider_mapping_transitions",
  "instrument_aliases",
  "instrument_identifier_history",
  "catalog_sync_runs",
  "index_taxonomy_match_evidence",
  "streaming_subscriptions",
  "provider_settings",
  "provider_credentials",
  "provider_auth_states",
  "historical_candles",
  "candle_range_notes",
  "historical_sync_configs",
  "option_chain_capture_configs",
  "option_chain_snapshots",
  "mcp_activity"
];

describe("index taxonomy seed import (Stage 2)", () => {
  test("imports entries and aliases and records app_meta provenance", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const path = writeSeed(dir, syntheticPayload());
      const result = importTaxonomySeedFromFile(handle, path, { now: NOW });
      expect(result.entriesInserted).toBe(2);
      expect(result.entriesExisting).toBe(0);
      expect(result.aliasesInserted).toBe(2);
      expect(result.aliasesExisting).toBe(0);
      expect(result.entriesTotal).toBe(2);
      expect(result.aliasesTotal).toBe(2);
      expect(result.importedAt).toBe(NOW.toISOString());

      expect(count(sql, "index_taxonomy")).toBe(2);
      expect(count(sql, "index_taxonomy_alias")).toBe(2);
      const alpha = sql.query("SELECT official_aliases_json FROM index_taxonomy WHERE taxonomy_id = 'idx-alpha'").get() as { official_aliases_json: string | null };
      expect(alpha.official_aliases_json).toBeNull(); // empty aliases stored as NULL
      const beta = sql.query("SELECT official_aliases_json FROM index_taxonomy WHERE taxonomy_id = 'idx-beta'").get() as { official_aliases_json: string | null };
      expect(beta.official_aliases_json).toBe('["Beta Alt"]');

      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.version)).toBe("1");
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.checksum)).toBe(result.checksum);
      expect(JSON.parse(metaValue(sql, TAXONOMY_SEED_META_KEYS.sourcesJson)!)).toEqual({
        official: "https://example.test/alpha",
        upstox: "https://example.test/upstox"
      });
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.verifiedAt)).toBe("2026-12-09"); // max verifiedAt
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.importedAt)).toBe(NOW.toISOString());
      const recorded = JSON.parse(metaValue(sql, TAXONOMY_SEED_META_KEYS.resultJson)!);
      expect(recorded.entriesInserted).toBe(2);
      expect(recorded.aliasesInserted).toBe(2);
      expect(recorded.checksum).toBe(result.checksum);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("imports a 161-entry / 181-alias seed at full scale", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const path = writeSeed(dir, bigPayload(161, 181));
      const result = importTaxonomySeedFromFile(handle, path, { now: NOW });
      expect(result.entriesInserted).toBe(161);
      expect(result.aliasesInserted).toBe(181);
      expect(count(sql, "index_taxonomy")).toBe(161);
      expect(count(sql, "index_taxonomy_alias")).toBe(181);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("imports the real v2 seed artifact (161/200) when present", () => {
    const seedPath = resolveTaxonomySeedPath();
    if (!existsSync(seedPath)) return; // seed is operator-provided (env var or repo-relative data/ default)
    const { dir, handle, sql } = freshDb();
    try {
      const result = importTaxonomySeedFromFile(handle, seedPath, { now: NOW });
      expect(result.version).toBe(2);
      expect(result.entriesInserted).toBe(161);
      expect(result.aliasesInserted).toBe(200);
      expect(count(sql, "index_taxonomy")).toBe(161);
      expect(count(sql, "index_taxonomy_alias")).toBe(200);
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.checksum)).toBe(
        "sha256:17bd1b34fb9437836fa25320e8b50812261a35d00ff375eafcbac03da4825e18"
      );
      const oil = sql.query("SELECT official_aliases_json FROM index_taxonomy WHERE taxonomy_id = 'idx-nifty-oil-and-gas-index'").get() as { official_aliases_json: string | null };
      expect(oil.official_aliases_json).toBe('["Nifty Oil and Gas"]');
      // Idempotent second run against the real artifact.
      const again = importTaxonomySeedFromFile(handle, seedPath, { now: LATER });
      expect(again.entriesInserted).toBe(0);
      expect(again.aliasesInserted).toBe(0);
      expect(again.entriesExisting).toBe(161);
      expect(again.aliasesExisting).toBe(200);
      expect(count(sql, "index_taxonomy")).toBe(161);
      expect(count(sql, "index_taxonomy_alias")).toBe(200);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("identical re-run is a no-op for taxonomy rows", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const path = writeSeed(dir, syntheticPayload());
      importTaxonomySeedFromFile(handle, path, { now: NOW });
      const second = importTaxonomySeedFromFile(handle, path, { now: LATER });
      expect(second.entriesInserted).toBe(0);
      expect(second.aliasesInserted).toBe(0);
      expect(second.entriesExisting).toBe(2);
      expect(second.aliasesExisting).toBe(2);
      expect(count(sql, "index_taxonomy")).toBe(2);
      expect(count(sql, "index_taxonomy_alias")).toBe(2);
      // Provenance reflects the latest run.
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.importedAt)).toBe(LATER.toISOString());
      const recorded = JSON.parse(metaValue(sql, TAXONOMY_SEED_META_KEYS.resultJson)!);
      expect(recorded.entriesInserted).toBe(0);
      expect(recorded.entriesExisting).toBe(2);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("same-version re-import with a different checksum fails instead of lingering removed aliases", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const first = importTaxonomySeedFromFile(handle, writeSeed(dir, syntheticPayload(), "v1.json"), { now: NOW });
      expect(count(sql, "index_taxonomy_alias")).toBe(2);

      // Same version (1), one alias removed, checksum recomputed for the
      // new payload: this must fail closed rather than succeed while the
      // removed alias lingers (same-version imports do not prune).
      const payload = syntheticPayload() as Record<string, any>;
      payload.aliases = [payload.aliases[0]];
      payload.counts = { entries: 2, aliases: 1 };
      let caught: unknown;
      try {
        importTaxonomySeedFromFile(handle, writeSeed(dir, payload, "v1-removed-alias.json"), { now: LATER });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TaxonomySeedError);
      expect((caught as TaxonomySeedError).code).toBe("SEED_CHECKSUM_MISMATCH");
      // Nothing changed: both aliases remain, provenance still describes v1.
      expect(count(sql, "index_taxonomy")).toBe(2);
      expect(count(sql, "index_taxonomy_alias")).toBe(2);
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.checksum)).toBe(first.checksum);
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.importedAt)).toBe(NOW.toISOString());
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("checksum mismatch is rejected and writes nothing", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const path = join(dir, "tampered.json");
      writeFileSync(path, withChecksum(syntheticPayload()).replace("ALPHA INDEX", "ALPHA TAMPERED"), "utf8");
      let caught: unknown;
      try {
        importTaxonomySeedFromFile(handle, path, { now: NOW });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TaxonomySeedError);
      expect((caught as TaxonomySeedError).code).toBe("CHECKSUM_MISMATCH");
      expect(count(sql, "index_taxonomy")).toBe(0);
      expect(count(sql, "index_taxonomy_alias")).toBe(0);
      expect(nonStaleMetaCount(sql)).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("invalid version is rejected (checksum recomputed to isolate the check)", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const payload = syntheticPayload();
      payload.version = 0;
      const path = writeSeed(dir, payload);
      let caught: unknown;
      try {
        importTaxonomySeedFromFile(handle, path, { now: NOW });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TaxonomySeedError);
      expect((caught as TaxonomySeedError).code).toBe("UNSUPPORTED_VERSION");
      expect(count(sql, "index_taxonomy")).toBe(0);
      expect(nonStaleMetaCount(sql)).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("counts mismatch is rejected", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const payload = syntheticPayload();
      payload.counts = { entries: 99, aliases: 2 };
      const path = writeSeed(dir, payload);
      expect(() => importTaxonomySeedFromFile(handle, path, { now: NOW })).toThrow(/counts mismatch/i);
      expect(count(sql, "index_taxonomy")).toBe(0);
      expect(nonStaleMetaCount(sql)).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("alias referencing a missing taxonomy entry is rejected", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const payload = syntheticPayload();
      (payload.aliases as Array<Record<string, unknown>>)[0]!.taxonomyId = "idx-ghost";
      const path = writeSeed(dir, payload);
      expect(() => importTaxonomySeedFromFile(handle, path, { now: NOW })).toThrow(/no matching entry/);
      expect(count(sql, "index_taxonomy")).toBe(0);
      expect(count(sql, "index_taxonomy_alias")).toBe(0);
      expect(nonStaleMetaCount(sql)).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("duplicate alias tuple is rejected", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const payload = syntheticPayload();
      const aliases = payload.aliases as Array<Record<string, unknown>>;
      aliases.push({ ...aliases[0]!, taxonomyId: "idx-beta" }); // same tuple, different taxonomy
      payload.counts = { entries: 2, aliases: 3 };
      const path = writeSeed(dir, payload);
      expect(() => importTaxonomySeedFromFile(handle, path, { now: NOW })).toThrow(/duplicate alias tuple/);
      expect(count(sql, "index_taxonomy")).toBe(0);
      expect(count(sql, "index_taxonomy_alias")).toBe(0);
      expect(nonStaleMetaCount(sql)).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("values illegal for the DB CHECKs are rejected before any write", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const cases: Array<{ name: string; mutate: (p: Record<string, any>) => void; pattern: RegExp }> = [
        {
          name: "family UNKNOWN is search-only, not a taxonomy record",
          mutate: (p) => { p.entries[0].family = "UNKNOWN"; },
          pattern: /family/
        },
        {
          name: "illegal asset scope",
          mutate: (p) => { p.entries[0].assetScope = "OTHER"; },
          pattern: /assetScope/
        },
        {
          name: "slug without idx- prefix / with bad charset",
          mutate: (p) => { p.entries[0].taxonomyId = "alpha_idx"; p.aliases[0].taxonomyId = "alpha_idx"; },
          pattern: /taxonomyId/
        },
        {
          name: "lowercase normalized alias",
          mutate: (p) => { p.aliases[0].normalizedAlias = "alpha"; },
          pattern: /normalizedAlias/
        },
        {
          name: "normalized alias not equal to normIndexCode(alias)",
          mutate: (p) => { p.aliases[0].normalizedAlias = "ALPHAX"; },
          pattern: /normalizedAlias/
        },
        {
          name: "unapproved provider/field tuple",
          mutate: (p) => { p.aliases[1].sourceField = "trading_symbol"; },
          pattern: /tuple/
        },
        {
          name: "unapproved provider scope tuple",
          mutate: (p) => { p.aliases[0].providerSegment = "NSE_CM"; },
          pattern: /tuple/
        }
      ];
      for (const c of cases) {
        const payload = syntheticPayload() as Record<string, any>;
        c.mutate(payload);
        const path = writeSeed(dir, payload, "case.json");
        expect(() => importTaxonomySeedFromFile(handle, path, { now: NOW }), c.name).toThrow(c.pattern);
        expect(count(sql, "index_taxonomy"), c.name).toBe(0);
        expect(count(sql, "index_taxonomy_alias"), c.name).toBe(0);
        expect(nonStaleMetaCount(sql), c.name).toBe(0);
      }
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("collision with different content fails the whole import with no partial rows", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const firstPath = writeSeed(dir, syntheticPayload(), "a.json");
      const first = importTaxonomySeedFromFile(handle, firstPath, { now: NOW });

      // Seed B inserts a brand-new entry first, then collides on idx-alpha.
      const payloadB = syntheticPayload() as Record<string, any>;
      payloadB.entries = [
        {
          taxonomyId: "idx-gamma",
          officialName: "GAMMA INDEX",
          officialAliases: [],
          family: "THEMATIC",
          assetScope: "EQUITY",
          sourceUrl: "https://example.test/gamma",
          verifiedAt: "2026-12-09"
        },
        { ...payloadB.entries[0], officialName: "ALPHA CHANGED" }
      ];
      payloadB.aliases = [
        {
          taxonomyId: "idx-gamma",
          provider: "UPSTOX",
          sourceField: "name",
          exchange: "NSE",
          providerSegment: "NSE_INDEX",
          alias: "GAMMA",
          normalizedAlias: "GAMMA",
          sourceUrl: "https://example.test/upstox",
          verifiedAt: "2026-12-09"
        }
      ];
      payloadB.counts = { entries: 2, aliases: 1 };
      const secondPath = writeSeed(dir, payloadB, "b.json");

      let caught: unknown;
      try {
        importTaxonomySeedFromFile(handle, secondPath, { now: LATER });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TaxonomySeedError);
      expect((caught as TaxonomySeedError).code).toBe("COLLISION");

      // No partial state: gamma (inserted before the collision) is rolled back,
      // alpha keeps its original content, and provenance still describes seed A.
      expect(count(sql, "index_taxonomy")).toBe(2);
      expect(count(sql, "index_taxonomy_alias")).toBe(2);
      expect(sql.query("SELECT official_name FROM index_taxonomy WHERE taxonomy_id = 'idx-alpha'").get()).toEqual({ official_name: "ALPHA INDEX" });
      expect(sql.query("SELECT * FROM index_taxonomy WHERE taxonomy_id = 'idx-gamma'").get()).toBeNull();
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.checksum)).toBe(first.checksum);
      expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.importedAt)).toBe(NOW.toISOString());
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("alias tuple collision with a different taxonomy fails and rolls back", () => {
    const { dir, handle, sql } = freshDb();
    try {
      importTaxonomySeedFromFile(handle, writeSeed(dir, syntheticPayload(), "a.json"), { now: NOW });
      const payloadB = syntheticPayload() as Record<string, any>;
      // Same UPSTOX tuple as seed A's ALPHA alias, but pointing at idx-beta.
      payloadB.aliases = [{ ...payloadB.aliases[0], taxonomyId: "idx-beta" }];
      payloadB.counts = { entries: 2, aliases: 1 };
      let caught: unknown;
      try {
        importTaxonomySeedFromFile(handle, writeSeed(dir, payloadB, "b.json"), { now: LATER });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TaxonomySeedError);
      expect((caught as TaxonomySeedError).code).toBe("COLLISION");
      expect(count(sql, "index_taxonomy")).toBe(2);
      expect(count(sql, "index_taxonomy_alias")).toBe(2);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("same normalized alias under different provider/field tuples resolves by full tuple (#4)", () => {
    const { dir, handle, sql } = freshDb();
    try {
      const payload = syntheticPayload() as Record<string, any>;
      // Same normalizedAlias "SHARED" under two different full tuples,
      // pointing at different taxonomy entries: both must insert, and a
      // re-import must match each by its full tuple (not by normalized alone).
      payload.aliases = [
        {
          taxonomyId: "idx-alpha",
          provider: "UPSTOX",
          sourceField: "trading_symbol",
          exchange: "NSE",
          providerSegment: "NSE_INDEX",
          alias: "SHARED",
          normalizedAlias: "SHARED",
          sourceUrl: "https://example.test/upstox",
          verifiedAt: "2026-12-09"
        },
        {
          taxonomyId: "idx-beta",
          provider: "FYERS",
          sourceField: "symTicker",
          exchange: "10",
          providerSegment: "10",
          alias: "SHARED",
          normalizedAlias: "SHARED",
          sourceUrl: "https://example.test/fyers",
          verifiedAt: "2026-12-08"
        }
      ];
      payload.counts = { entries: 2, aliases: 2 };
      const path = writeSeed(dir, payload);
      const first = importTaxonomySeedFromFile(handle, path, { now: NOW });
      expect(first.aliasesInserted).toBe(2);
      expect(count(sql, "index_taxonomy_alias")).toBe(2);
      const rows = sql.query(
        "SELECT provider, taxonomy_id FROM index_taxonomy_alias WHERE normalized_alias = 'SHARED' ORDER BY provider"
      ).all() as Array<{ provider: string; taxonomy_id: string }>;
      expect(rows).toEqual([
        { provider: "FYERS", taxonomy_id: "idx-beta" },
        { provider: "UPSTOX", taxonomy_id: "idx-alpha" }
      ]);

      // Identical re-import matches both rows as existing (full-tuple lookup).
      const second = importTaxonomySeedFromFile(handle, path, { now: LATER });
      expect(second.aliasesInserted).toBe(0);
      expect(second.aliasesExisting).toBe(2);
      expect(count(sql, "index_taxonomy_alias")).toBe(2);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("writes nothing outside the taxonomy tables and app_meta", () => {
    const { dir, handle, sql } = freshDb();
    try {
      for (const table of OTHER_TABLES) expect(count(sql, table), table).toBe(0);
      importTaxonomySeedFromFile(handle, writeSeed(dir, syntheticPayload()), { now: NOW });
      for (const table of OTHER_TABLES) expect(count(sql, table), table).toBe(0);
      const keys = (sql.query("SELECT key FROM app_meta ORDER BY key").all() as { key: string }[]).map((r) => r.key);
      expect(keys).toEqual([...Object.values(TAXONOMY_SEED_META_KEYS), STALE_EMBED_CHECK_MARKER_KEY].sort());
      expect(count(sql, "index_taxonomy_match_evidence")).toBe(0);
    } finally {
      closeDatabaseHandle(handle);
      removeTempDir(dir);
    }
  });

  test("parseTaxonomySeed rejects malformed JSON and missing checksum", () => {
    expect(() => parseTaxonomySeed("{not json")).toThrow(/not valid JSON/);
    expect(() => parseTaxonomySeed(JSON.stringify({ version: 1, entries: [], aliases: [], counts: { entries: 0, aliases: 0 } }))).toThrow(/checksum/);
  });
});

test("seed command requires a current schema and never applies migrations", () => {
  const dir = mkdtempSync(join(tmpdir(), "taxonomy-schema-gate-"));
  const handle = openDatabase({ dbPath: join(dir, "test.sqlite") });
  try {
    expect(() => assertSchemaCurrent(handle.sqlite, defaultMigrationsFolder)).toThrow(/not the exact expected migration history/);
    runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
    expect(() => assertSchemaCurrent(handle.sqlite, defaultMigrationsFolder)).not.toThrow();
    // Exact history, not a count: removing any applied migration must fail.
    handle.sqlite.query("DELETE FROM __drizzle_migrations WHERE rowid = (SELECT min(rowid) FROM __drizzle_migrations)").run();
    expect(() => assertSchemaCurrent(handle.sqlite, defaultMigrationsFolder)).toThrow(/not the exact expected migration history/);
  } finally {
    closeDatabaseHandle(handle);
    removeTempDir(dir);
  }
});

test("version-gated corrections: newer seed updates and prunes, older seed is refused", () => {
  const { dir, handle, sql } = freshDb();
  try {
    const v1 = syntheticPayload();
    importTaxonomySeedFromFile(handle, writeSeed(dir, v1, "v1.json"), { now: NOW });
    const v2 = JSON.parse(JSON.stringify(v1)) as any;
    v2.version = 2;
    v2.entries[1].family = "THEMATIC";
    v2.aliases[0].sourceUrl = "https://example.test/upstox-v2";
    v2.aliases = [v2.aliases[0]];
    v2.counts = { entries: 2, aliases: 1 };
    const res = importTaxonomySeedFromFile(handle, writeSeed(dir, v2, "v2.json"), { now: LATER });
    expect(res.entriesUpdated).toBe(1);
    expect(res.aliasesUpdated).toBe(1);
    expect(res.aliasesPruned).toBe(1);
    expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.version)).toBe("2");
    expect((sql.query("SELECT family FROM index_taxonomy WHERE taxonomy_id = 'idx-beta'").get() as any).family).toBe("THEMATIC");
    expect(count(sql, "index_taxonomy_alias")).toBe(1);

    // Importing an older seed over a newer one is refused.
    expect(() => importTaxonomySeedFromFile(handle, writeSeed(dir, v1, "v1-again.json"), { now: LATER })).toThrow(/older than/);
    // The same version cannot change content.
    const v2b = JSON.parse(JSON.stringify(v2)) as any;
    v2b.entries[0].family = "STRATEGY";
    expect(() => importTaxonomySeedFromFile(handle, writeSeed(dir, v2b, "v2b.json"), { now: LATER })).toThrow(TaxonomySeedError);
  } finally {
    closeDatabaseHandle(handle);
    removeTempDir(dir);
  }
});

test("default taxonomy seed path resolves to data/index-taxonomy-seed-v2.json", () => {
  const previous = process.env[TAXONOMY_SEED_PATH_ENV];
  delete process.env[TAXONOMY_SEED_PATH_ENV];
  try {
    expect(DEFAULT_TAXONOMY_SEED_PATH).toBe("data/index-taxonomy-seed-v2.json");
    expect(SUPPORTED_TAXONOMY_SEED_VERSION).toBe(2);
    const resolved = resolveTaxonomySeedPath();
    expect(resolved.endsWith(join("data", "index-taxonomy-seed-v2.json"))).toBe(true);
  } finally {
    if (previous === undefined) delete process.env[TAXONOMY_SEED_PATH_ENV];
    else process.env[TAXONOMY_SEED_PATH_ENV] = previous;
  }
});

function v2PayloadWithAdditionalAliases(v1: Record<string, unknown>): Record<string, any> {
  const v2 = JSON.parse(JSON.stringify(v1)) as Record<string, any>;
  v2.version = 2;
  v2.aliases.push(
    {
      taxonomyId: "idx-alpha",
      provider: "UPSTOX",
      sourceField: "name",
      exchange: "NSE",
      providerSegment: "NSE_INDEX",
      alias: "Alpha Alt",
      normalizedAlias: "ALPHAALT",
      sourceUrl: "https://example.test/upstox",
      verifiedAt: "2026-12-09"
    },
    {
      taxonomyId: "idx-beta",
      provider: "FYERS",
      sourceField: "exSymName",
      exchange: "10",
      providerSegment: "10",
      alias: "BETAALT",
      normalizedAlias: "BETAALT",
      sourceUrl: "https://example.test/fyers",
      verifiedAt: "2026-12-08"
    }
  );
  v2.counts = { entries: 2, aliases: 4 };
  return v2;
}

test("v1 to v2 upgrade inserts exactly the added aliases and updates stored version/checksum", () => {
  const { dir, handle, sql } = freshDb();
  try {
    const v1 = syntheticPayload();
    const first = importTaxonomySeedFromFile(handle, writeSeedWithProductionChecksum(dir, v1, "v1.json"), { now: NOW });
    expect(first.version).toBe(1);
    expect(count(sql, "index_taxonomy_alias")).toBe(2);

    const v2 = v2PayloadWithAdditionalAliases(v1);
    const upgraded = importTaxonomySeedFromFile(handle, writeSeedWithProductionChecksum(dir, v2, "v2.json"), { now: LATER });
    expect(upgraded.version).toBe(2);
    expect(upgraded.entriesInserted).toBe(0);
    expect(upgraded.entriesExisting).toBe(2);
    expect(upgraded.entriesUpdated).toBe(0);
    expect(upgraded.aliasesInserted).toBe(2);
    expect(upgraded.aliasesExisting).toBe(2);
    expect(upgraded.aliasesUpdated).toBe(0);
    expect(upgraded.aliasesPruned).toBe(0);
    expect(count(sql, "index_taxonomy")).toBe(2);
    expect(count(sql, "index_taxonomy_alias")).toBe(4);
    // Original rows are unmodified.
    expect(sql.query("SELECT official_name FROM index_taxonomy WHERE taxonomy_id = 'idx-alpha'").get()).toEqual({ official_name: "ALPHA INDEX" });
    expect(sql.query("SELECT COUNT(*) AS n FROM index_taxonomy_alias WHERE normalized_alias IN ('ALPHA', 'BETA', 'ALPHAALT', 'BETAALT')").get()).toEqual({ n: 4 });
    // Stored provenance now describes v2.
    expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.version)).toBe("2");
    expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.checksum)).toBe(upgraded.checksum);
    expect(upgraded.checksum).not.toBe(first.checksum);
  } finally {
    closeDatabaseHandle(handle);
    removeTempDir(dir);
  }
});

test("downgrade from v2 to v1 is rejected after a v2 import", () => {
  const { dir, handle, sql } = freshDb();
  try {
    const v1 = syntheticPayload();
    importTaxonomySeedFromFile(handle, writeSeedWithProductionChecksum(dir, v1, "v1.json"), { now: NOW });
    const v2 = v2PayloadWithAdditionalAliases(v1);
    const upgraded = importTaxonomySeedFromFile(handle, writeSeedWithProductionChecksum(dir, v2, "v2.json"), { now: LATER });
    expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.version)).toBe("2");

    let caught: unknown;
    try {
      importTaxonomySeedFromFile(handle, writeSeedWithProductionChecksum(dir, v1, "v1-again.json"), { now: LATER });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TaxonomySeedError);
    expect((caught as TaxonomySeedError).code).toBe("SEED_DOWNGRADE");
    // Nothing changed.
    expect(count(sql, "index_taxonomy")).toBe(2);
    expect(count(sql, "index_taxonomy_alias")).toBe(4);
    expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.version)).toBe("2");
    expect(metaValue(sql, TAXONOMY_SEED_META_KEYS.checksum)).toBe(upgraded.checksum);
  } finally {
    closeDatabaseHandle(handle);
    removeTempDir(dir);
  }
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { openDatabase, SqliteCatalogRepository, defaultMigrationsFolder, runMigrations } from "../../packages/database/src/index";
import { CatalogSyncService } from "../../packages/market-core/src/index";
import type { CanonicalInstrument } from "../../packages/contracts/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const tempDirs: string[] = [];
const handles: Array<{ close: () => void } | null> = [];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "markethub-mh-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "test.sqlite");
  const handle = openDatabase({ dbPath, migrate: true });
  handles.push(handle);
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  const sync = new CatalogSyncService(repo);
  return { dir, dbPath, handle, repo, sync };
}

afterEach(() => {
  for (const h of handles.splice(0)) try { h?.close(); } catch {}
  for (const d of tempDirs.splice(0)) removeTempDir(d);
});

function equity(sym: string, isin: string): CanonicalInstrument {
  return {
    canonicalId: `EQ:${sym}`,
    identityKey: `NSE|CASH|EQUITY|${isin}`,
    identityVersion: 1,
    exchange: "NSE",
    segment: "CASH",
    marketType: "CASH",
    instrumentCategory: "EQUITY",
    canonicalSymbol: sym,
    displayName: sym,
    isin,
    tradingStatus: "ACTIVE",
    lifecycleStatus: "ACTIVE",
    createdAt: now,
    updatedAt: now
  } as CanonicalInstrument;
}

const now = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";

describe("Workstream A mapping history", () => {
  test("listMappingsByCanonicalId returns current-only; history API returns closed rows", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    await repo.transaction(async (tx) => {
      // close current by reconciliation-like direct transition not possible; simulate by inserting closed row via raw SQL not allowed.
      // Instead use transition path: create second instrument and transition.
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
    });
    // transition requires authorized descriptor
    await repo.transaction(async (tx) => {
      await tx.transitionMapping({
        transition: {
          transitionId: "t1",
          provider: "UPSTOX",
          nativeIdentifier: "K1",
          expectedPreviousCanonicalId: "EQ:AAA",
          newCanonicalId: "EQ:BBB",
          effectiveAt: later,
          corporateActionEvidence: { source: "test", reference: "r1", effectiveAt: later },
          providerMasterEvidence: {
            previous: { nativeIdentifier: "K1", canonicalId: "EQ:AAA" },
            current: { nativeIdentifier: "K1", canonicalId: "EQ:BBB" }
          }
        },
        incomingMapping: { provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" },
        now: later
      });
    });

    const currentAAA = await repo.listMappingsByCanonicalId("EQ:AAA");
    const currentBBB = await repo.listMappingsByCanonicalId("EQ:BBB");
    const histAAA = await repo.listMappingHistoryByCanonicalId("EQ:AAA");
    const histBBB = await repo.listMappingHistoryByCanonicalId("EQ:BBB");

    expect(currentAAA.length).toBe(0);
    expect(currentBBB.length).toBe(1);
    expect(currentBBB[0]?.canonicalId).toBe("EQ:BBB");
    expect(histAAA.length).toBe(1);
    expect(histAAA[0]?.validTo).toBe(later);
    expect(histBBB.length).toBe(1);
    expect(histBBB[0]?.validTo).toBeUndefined();
  });

  test("upsertMapping never transitions; different canonical throws MAPPING_TRANSITION_REQUIRED", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    await expect(repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: later, importTimestamp: later });
    })).rejects.toThrow("MAPPING_TRANSITION_REQUIRED");
  });

  test("reactivation creates new current row and never reopens closed history", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    // close by reconciliation
    await repo.transaction(async (tx) => {
      await tx.reconcileProviderMappings({
        provider: "UPSTOX",
        coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }],
        activeNativeIdentifiers: new Set(),
        now: later,
        sourceObservedAt: later
      });
    });
    const closed = await repo.listMappingHistoryByCanonicalId("EQ:AAA");
    expect(closed.length).toBe(1);
    expect(closed[0]?.status).toBe("REMOVED");
    expect(closed[0]?.validTo).toBe(later);

    const t3 = "2026-01-03T00:00:00.000Z";
    await repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: t3, importTimestamp: t3 });
    });
    const hist = await repo.listMappingHistoryByCanonicalId("EQ:AAA");
    expect(hist.length).toBe(2);
    const current = hist.find((r) => r.validTo == null);
    const old = hist.find((r) => r.validTo != null);
    expect(current?.validFrom).toBe(t3);
    expect(old?.validTo).toBe(later);
  });

  test("transition is atomic, replay same evidence is already_applied, different evidence conflicts", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    const transition = {
      transitionId: "t1",
      provider: "UPSTOX" as const,
      nativeIdentifier: "K1",
      expectedPreviousCanonicalId: "EQ:AAA",
      newCanonicalId: "EQ:BBB",
      effectiveAt: later,
      corporateActionEvidence: { source: "test", reference: "r1", effectiveAt: later },
      providerMasterEvidence: {
        previous: { nativeIdentifier: "K1", canonicalId: "EQ:AAA" },
        current: { nativeIdentifier: "K1", canonicalId: "EQ:BBB" }
      }
    };
    const r1 = await repo.transaction(async (tx) => tx.transitionMapping({
      transition, incomingMapping: { provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, now: later
    }));
    expect(r1.action).toBe("transitioned");

    const r2 = await repo.transaction(async (tx) => tx.transitionMapping({
      transition, incomingMapping: { provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, now: later
    }));
    expect(r2.action).toBe("already_applied");

    await expect(repo.transaction(async (tx) => tx.transitionMapping({
      transition: { ...transition, corporateActionEvidence: { ...transition.corporateActionEvidence, reference: "different" } },
      incomingMapping: { provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, now: later
    }))).rejects.toThrow("TRANSITION_EVIDENCE_CONFLICT");
  });

  test("reconciliation A5: REMOVED present refreshes in place; absent closes; closed history never mutated", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    // close it
    await repo.transaction(async (tx) => {
      await tx.reconcileProviderMappings({
        provider: "UPSTOX",
        coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }],
        activeNativeIdentifiers: new Set(),
        now: later,
        sourceObservedAt: later
      });
    });
    // reappear in active set - should not close/reopen; refresh happens via upsertMapping
    await repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: "2026-01-03T00:00:00.000Z", importTimestamp: "2026-01-03T00:00:00.000Z" });
    });
    const hist = await repo.listMappingHistoryByCanonicalId("EQ:AAA");
    expect(hist.length).toBe(2);
    const current = hist.find((r) => r.validTo == null);
    expect(current?.status).toBe("ACTIVE");
  });
});

describe("0008 migration preflight", () => {
  test("preflight fails on duplicate current and makes no writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markethub-mig-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "mig.sqlite");
    // create DB at 0007 state by copying schema? easier: open, migrate, then manually corrupt.
    const handle = openDatabase({ dbPath, migrate: true });
    handles.push(handle);
    // Insert duplicate current rows by dropping partial unique index temporarily is hard; instead insert via raw SQL after dropping index.
    handle.sqlite.exec("DROP INDEX IF EXISTS provider_mappings_provider_native_current_uq");
    handle.sqlite.exec("INSERT INTO canonical_instruments (canonical_id,identity_key,identity_version,exchange,segment,market_type,instrument_category,canonical_symbol,display_name,trading_status,lifecycle_status,created_at,updated_at) VALUES ('C1','K','1','NSE','CASH','CASH','EQUITY','A','A','ACTIVE','ACTIVE','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    handle.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,status,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','ACTIVE','2026-01-01T00:00:00.000Z',NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    handle.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,status,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','ACTIVE','2026-01-01T00:00:00.000Z',NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    // simulate pending 0008 by setting __drizzle_migrations last created_at before 0008? 0008 already applied in this DB. So this test is tricky.
    // Instead test preflight function behavior by calling runMigrations on a DB where 0008 is pending: create DB with migrations up to 0007.
    handle.close();
    handles.pop();

    const dir2 = mkdtempSync(join(tmpdir(), "markethub-mig2-"));
    tempDirs.push(dir2);
    const dbPath2 = join(dir2, "mig2.sqlite");
    // Build a 0007-only migrations folder
    const migDir = mkdtempSync(join(tmpdir(), "markethub-migs-"));
    tempDirs.push(migDir);
    const fs = await import("node:fs");
    const path = await import("node:path");
    fs.mkdirSync(path.join(migDir, "meta"), { recursive: true });
    for (let i = 0; i <= 7; i++) {
      const journal = JSON.parse(fs.readFileSync(resolve("packages/database/drizzle/meta/_journal.json"), "utf8"));
      const entry = journal.entries[i];
      fs.copyFileSync(resolve(`packages/database/drizzle/${entry.tag}.sql`), path.join(migDir, `${entry.tag}.sql`));
    }
    const fullJournal = JSON.parse(fs.readFileSync(resolve("packages/database/drizzle/meta/_journal.json"), "utf8"));
    fs.writeFileSync(path.join(migDir, "meta/_journal.json"), JSON.stringify({ ...fullJournal, entries: fullJournal.entries.filter((e: any) => e.idx <= 7) }, null, 2));
    for (let i = 0; i <= 7; i++) {
      const entry = fullJournal.entries[i];
      fs.copyFileSync(resolve(`packages/database/drizzle/meta/${entry.tag.split("_")[0]}_snapshot.json`), path.join(migDir, `meta/${entry.tag.split("_")[0]}_snapshot.json`));
    }

    const h2 = openDatabase({ dbPath: dbPath2, migrate: true, migrationsFolder: migDir });
    handles.push(h2);
    h2.sqlite.exec("DROP INDEX IF EXISTS provider_mappings_provider_native_uq");
    h2.sqlite.exec("INSERT INTO canonical_instruments (canonical_id,identity_key,identity_version,exchange,segment,market_type,instrument_category,canonical_symbol,display_name,trading_status,lifecycle_status,created_at,updated_at) VALUES ('C1','K','1','NSE','CASH','CASH','EQUITY','A','A','ACTIVE','ACTIVE','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    h2.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,status,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','ACTIVE',NULL,NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    h2.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,status,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','ACTIVE',NULL,NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    const before = h2.sqlite.query("SELECT COUNT(*) as c FROM __drizzle_migrations").get() as any;

    expect(() => runMigrations(h2.db, { migrationsFolder: defaultMigrationsFolder, sqlite: h2.sqlite })).toThrow("MIGRATION_0008_VALIDATION_FAILED");
    const after = h2.sqlite.query("SELECT COUNT(*) as c FROM __drizzle_migrations").get() as any;
    expect(after.c).toBe(before.c);
  });
});

describe("0008 populated DB verification", () => {
  test("migrates populated 0007 DB with foreign_keys=ON preserving rows/ids/metadata/indexes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markethub-mig8-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "mig8.sqlite");
    const migDir = mkdtempSync(join(tmpdir(), "markethub-migs8-"));
    tempDirs.push(migDir);
    const fs = await import("node:fs");
    const path = await import("node:path");
    fs.mkdirSync(path.join(migDir, "meta"), { recursive: true });
    const fullJournal = JSON.parse(fs.readFileSync(resolve("packages/database/drizzle/meta/_journal.json"), "utf8"));
    for (let i = 0; i <= 7; i++) {
      const entry = fullJournal.entries[i];
      fs.copyFileSync(resolve(`packages/database/drizzle/${entry.tag}.sql`), path.join(migDir, `${entry.tag}.sql`));
      fs.copyFileSync(resolve(`packages/database/drizzle/meta/${String(i).padStart(4,"0")}_snapshot.json`), path.join(migDir, `meta/${String(i).padStart(4,"0")}_snapshot.json`));
    }
    fs.writeFileSync(path.join(migDir, "meta/_journal.json"), JSON.stringify({ ...fullJournal, entries: fullJournal.entries.filter((e: any) => e.idx <= 7) }, null, 2));

    const h = openDatabase({ dbPath, migrate: true, migrationsFolder: migDir });
    handles.push(h);
    h.sqlite.exec("PRAGMA foreign_keys=ON");
    h.sqlite.exec("INSERT INTO canonical_instruments (canonical_id,identity_key,identity_version,exchange,segment,market_type,instrument_category,canonical_symbol,display_name,trading_status,lifecycle_status,created_at,updated_at) VALUES ('C1','K1','1','NSE','CASH','CASH','EQUITY','A','A','ACTIVE','ACTIVE','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    h.sqlite.exec("INSERT INTO canonical_instruments (canonical_id,identity_key,identity_version,exchange,segment,market_type,instrument_category,canonical_symbol,display_name,trading_status,lifecycle_status,created_at,updated_at) VALUES ('C2','K2','1','NSE','CASH','CASH','EQUITY','B','B','ACTIVE','ACTIVE','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    h.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,exchange,segment,status,source_meta_json,provenance_json,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','NSE','CASH','ACTIVE','{\"a\":1}','{\"b\":2}',NULL,NULL,'2026-01-01T00:00:00.000Z','2026-01-02T00:00:00.000Z')");
    h.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,exchange,segment,status,source_meta_json,provenance_json,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N2','C2','NSE','CASH','REMOVED','{\"x\":1}',NULL,'2026-01-01T00:00:00.000Z','2026-01-03T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-03T00:00:00.000Z')");
    const before = h.sqlite.query("SELECT id,provider,native_identifier,canonical_id,exchange,segment,status,source_meta_json,provenance_json,valid_from,valid_to,created_at,updated_at FROM provider_instrument_mappings ORDER BY id").all() as any[];

    runMigrations(h.db, { migrationsFolder: defaultMigrationsFolder, sqlite: h.sqlite });

    const after = h.sqlite.query("SELECT id,provider,native_identifier,canonical_id,exchange,segment,status,source_meta_json,provenance_json,valid_from,valid_to,created_at,updated_at FROM provider_instrument_mappings ORDER BY id").all() as any[];
    expect(after.length).toBe(before.length);
    expect(after[0].id).toBe(before[0].id);
    expect(after[0].valid_from).toBe("2026-01-01T00:00:00.000Z"); // COALESCE(valid_from, created_at)
    expect(after[0].source_meta_json).toBe(before[0].source_meta_json);
    expect(after[0].provenance_json).toBe(before[0].provenance_json);
    expect(after[1].valid_from).toBe("2026-01-01T00:00:00.000Z");

    const fk = h.sqlite.query("PRAGMA foreign_key_check").all();
    expect(fk.length).toBe(0);
    const indexes = h.sqlite.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='provider_instrument_mappings'").all() as any[];
    const names = indexes.map((i: any) => i.name);
    expect(names).toContain("provider_mappings_provider_native_current_uq");
    expect(names).toContain("provider_mappings_provider_native_valid_from_idx");
    expect(names).not.toContain("provider_mappings_provider_native_uq");
    const tables = h.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='provider_mapping_transitions'").get();
    expect(tables).toBeTruthy();
  });
});


  test("reconciliation A5 matrix: INACTIVE/UNKNOWN preserved, absent closes interval; ACTIVE absent becomes REMOVED", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      await tx.upsertInstrument(equity("CCC", "INE333A01033"));
      await tx.upsertInstrument(equity("DDD", "INE444A01044"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "A1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "I1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "INACTIVE" }, { now, importTimestamp: now });
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "U1", canonicalId: "EQ:CCC", exchange: "NSE", segment: "CASH", status: "UNKNOWN" }, { now, importTimestamp: now });
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "R1", canonicalId: "EQ:DDD", exchange: "NSE", segment: "CASH", status: "REMOVED" }, { now, importTimestamp: now });
    });
    const closeAt = "2026-01-02T00:00:00.000Z";
    await repo.transaction(async (tx) => {
      await tx.reconcileProviderMappings({
        provider: "UPSTOX",
        coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }],
        activeNativeIdentifiers: new Set(["A1","I1","U1","R1"]), // all present
        now: closeAt, sourceObservedAt: closeAt
      });
    });
    expect((await repo.getCurrentMapping("UPSTOX","A1"))?.status).toBe("ACTIVE");
    expect((await repo.getCurrentMapping("UPSTOX","I1"))?.status).toBe("INACTIVE");
    expect((await repo.getCurrentMapping("UPSTOX","U1"))?.status).toBe("UNKNOWN");
    expect((await repo.getCurrentMapping("UPSTOX","R1"))?.status).toBe("REMOVED");

    const closeAt2 = "2026-01-03T00:00:00.000Z";
    const res = await repo.transaction(async (tx) => tx.reconcileProviderMappings({
      provider: "UPSTOX",
      coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }],
      activeNativeIdentifiers: new Set(), // all absent
      now: closeAt2, sourceObservedAt: closeAt2
    }));
    expect(res.examined).toBe(4);
    expect((await repo.getLatestMapping("UPSTOX","A1"))?.status).toBe("REMOVED");
    expect((await repo.getLatestMapping("UPSTOX","A1"))?.validTo).toBe(closeAt2);
    expect((await repo.getLatestMapping("UPSTOX","I1"))?.status).toBe("INACTIVE");
    expect((await repo.getLatestMapping("UPSTOX","I1"))?.validTo).toBe(closeAt2);
    expect((await repo.getLatestMapping("UPSTOX","U1"))?.status).toBe("UNKNOWN");
    expect((await repo.getLatestMapping("UPSTOX","U1"))?.validTo).toBe(closeAt2);
    // REMOVED already current but open interval -> closed, status preserved
    expect((await repo.getLatestMapping("UPSTOX","R1"))?.status).toBe("REMOVED");
    expect((await repo.getLatestMapping("UPSTOX","R1"))?.validTo).toBe(closeAt2);
  });

  test("transition metadata isolation: no cross-identity sourceMeta/provenance leakage", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE", sourceMeta: { old: true }, provenance: { source: "old" } as any }, { now, importTimestamp: now });
    });
    await repo.transaction(async (tx) => {
      await tx.transitionMapping({
        transition: {
          transitionId: "t1", provider: "UPSTOX", nativeIdentifier: "K1",
          expectedPreviousCanonicalId: "EQ:AAA", newCanonicalId: "EQ:BBB", effectiveAt: later,
          corporateActionEvidence: { source: "test", reference: "r1", effectiveAt: later },
          providerMasterEvidence: { previous: { nativeIdentifier: "K1", canonicalId: "EQ:AAA" }, current: { nativeIdentifier: "K1", canonicalId: "EQ:BBB" } }
        },
        incomingMapping: { provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE", sourceMeta: { fresh: true } },
        now: later
      });
    });
    const cur = await repo.getCurrentMapping("UPSTOX", "K1");
    expect(cur?.canonicalId).toBe("EQ:BBB");
    expect((cur?.sourceMeta as any)?.old).toBeUndefined();
    expect((cur?.sourceMeta as any)?.fresh).toBe(true);
  });

  test("P1: derivative transition does not leak old-canonical derivativeAttributes into new mapping", async () => {
    const { repo, sync } = setup();
    const underlying: CanonicalInstrument = {
      canonicalId: "EQ:UND", identityKey: "NSE|CASH|EQUITY|INE000A01000", identityVersion: 1,
      exchange: "NSE", segment: "CASH", marketType: "CASH", instrumentCategory: "EQUITY",
      canonicalSymbol: "UND", displayName: "UND", isin: "INE000A01000",
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE", createdAt: now, updatedAt: now
    } as CanonicalInstrument;
    const d1: CanonicalInstrument = {
      canonicalId: "D:OLD", identityKey: "NSE|FO|STOCK_OPTION|UND|2026-01-30|100|CE", identityVersion: 1,
      exchange: "NSE", segment: "FO", marketType: "DERIVATIVE", instrumentCategory: "STOCK_OPTION",
      canonicalSymbol: "UND-OLD", displayName: "UND OLD", underlyingCanonicalId: "EQ:UND",
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE", createdAt: now, updatedAt: now,
      derivative: { underlyingCanonicalId: "EQ:UND", expiryDate: "2026-01-30", strike: "100", optionType: "CE", lotSize: 10 }
    } as CanonicalInstrument;
    const d2: CanonicalInstrument = {
      canonicalId: "D:NEW", identityKey: "NSE|FO|STOCK_OPTION|UND|2026-02-27|100|CE", identityVersion: 1,
      exchange: "NSE", segment: "FO", marketType: "DERIVATIVE", instrumentCategory: "STOCK_OPTION",
      canonicalSymbol: "UND-NEW", displayName: "UND NEW", underlyingCanonicalId: "EQ:UND",
      tradingStatus: "ACTIVE", lifecycleStatus: "ACTIVE", createdAt: now, updatedAt: now,
      derivative: { underlyingCanonicalId: "EQ:UND", expiryDate: "2026-02-27", strike: "100", optionType: "CE", lotSize: 20 }
    } as CanonicalInstrument;

    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(underlying);
      await tx.upsertInstrument(d1);
      await tx.upsertMapping({
        provider: "UPSTOX", nativeIdentifier: "N1", canonicalId: "D:OLD", exchange: "NSE", segment: "FO", status: "ACTIVE",
        sourceMeta: { derivativeAttributes: { lotSize: 10, leaked: "OLD_CANONICAL" } }
      }, { now, importTimestamp: now });
    });

    const batch = {
      source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" as const, completeness: "COMPLETE" as const,
      scope: { source: "UPSTOX_BOD_MASTER", exchange: "NSE", segment: "FO" },
      instruments: [underlying, d2],
      mappings: [{ provider: "UPSTOX" as const, nativeIdentifier: "N1", canonicalId: "D:NEW", exchange: "NSE" as const, segment: "FO", status: "ACTIVE" as const }],
      aliases: [], identifiers: []
    };
    const res = await sync.applyCompleteProviderSnapshot(batch as any, {
      provider: "UPSTOX",
      coverage: [{ exchange: "NSE", segment: "FO", instrumentCategories: ["STOCK_OPTION"] }],
      activeNativeIdentifiers: new Set(["N1"]),
      now: later, sourceObservedAt: later,
      transitions: [{
        transitionId: "t-deriv-1", provider: "UPSTOX", nativeIdentifier: "N1",
        expectedPreviousCanonicalId: "D:OLD", newCanonicalId: "D:NEW", effectiveAt: later,
        corporateActionEvidence: { source: "test", reference: "r1", effectiveAt: later },
        providerMasterEvidence: { previous: { nativeIdentifier: "N1", canonicalId: "D:OLD" }, current: { nativeIdentifier: "N1", canonicalId: "D:NEW" } }
      }]
    });
    expect(res.status).toBe("COMPLETED");
    const cur = await repo.getCurrentMapping("UPSTOX", "N1");
    expect(cur?.canonicalId).toBe("D:NEW");
    const attrs = (cur?.sourceMeta as any)?.derivativeAttributes;
    expect(attrs?.leaked).toBeUndefined();
  });

  test("P2: transition not already_applied without matching stored transition record/evidence", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      // Current mapping already at target canonical, but no transition record exists.
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    const transition = {
      transitionId: "t-unrecorded", provider: "UPSTOX" as const, nativeIdentifier: "K1",
      expectedPreviousCanonicalId: "EQ:AAA", newCanonicalId: "EQ:BBB", effectiveAt: later,
      corporateActionEvidence: { source: "test", reference: "r1", effectiveAt: later },
      providerMasterEvidence: { previous: { nativeIdentifier: "K1", canonicalId: "EQ:AAA" }, current: { nativeIdentifier: "K1", canonicalId: "EQ:BBB" } }
    };
    const incoming = { provider: "UPSTOX" as const, nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE" as const, segment: "CASH", status: "ACTIVE" as const };
    await expect(repo.transaction(async (tx) => {
      await tx.transitionMapping({ transition, incomingMapping: incoming, now: later });
    })).rejects.toThrow("TRANSITION_EVIDENCE_CONFLICT");
    // Same call again must still fail closed (no fabricated transition record / no false already_applied).
    await expect(repo.transaction(async (tx) => {
      await tx.transitionMapping({ transition, incomingMapping: incoming, now: later });
    })).rejects.toThrow("TRANSITION_EVIDENCE_CONFLICT");
  });

  test("upsertMapping refresh preserves valid_from and created_at", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    const before = await repo.getCurrentMapping("UPSTOX", "K1");
    await repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE", nativeSymbol: "NEW" }, { now: later, importTimestamp: later });
    });
    const after = await repo.getCurrentMapping("UPSTOX", "K1");
    expect(after?.validFrom).toBe(before?.validFrom);
    expect(after?.createdAt).toBe(before?.createdAt);
    expect(after?.updatedAt).toBe(later);
    expect(after?.nativeSymbol).toBe("NEW");
  });


  test("0008 preflight rejects invalid interval and makes no writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "markethub-mig3-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "mig3.sqlite");
    const migDir = mkdtempSync(join(tmpdir(), "markethub-migs3-"));
    tempDirs.push(migDir);
    const fs = await import("node:fs");
    const path = await import("node:path");
    fs.mkdirSync(path.join(migDir, "meta"), { recursive: true });
    const fullJournal = JSON.parse(fs.readFileSync(resolve("packages/database/drizzle/meta/_journal.json"), "utf8"));
    for (let i = 0; i <= 7; i++) {
      const entry = fullJournal.entries[i];
      fs.copyFileSync(resolve(`packages/database/drizzle/${entry.tag}.sql`), path.join(migDir, `${entry.tag}.sql`));
      fs.copyFileSync(resolve(`packages/database/drizzle/meta/${String(i).padStart(4,"0")}_snapshot.json`), path.join(migDir, `meta/${String(i).padStart(4,"0")}_snapshot.json`));
    }
    fs.writeFileSync(path.join(migDir, "meta/_journal.json"), JSON.stringify({ ...fullJournal, entries: fullJournal.entries.filter((e: any) => e.idx <= 7) }, null, 2));
    const h = openDatabase({ dbPath, migrate: true, migrationsFolder: migDir });
    handles.push(h);
    h.sqlite.exec("INSERT INTO canonical_instruments (canonical_id,identity_key,identity_version,exchange,segment,market_type,instrument_category,canonical_symbol,display_name,trading_status,lifecycle_status,created_at,updated_at) VALUES ('C1','K','1','NSE','CASH','CASH','EQUITY','A','A','ACTIVE','ACTIVE','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    h.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,status,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','ACTIVE','2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    const before = h.sqlite.query("SELECT COUNT(*) as c FROM __drizzle_migrations").get() as any;
    expect(() => runMigrations(h.db, { migrationsFolder: defaultMigrationsFolder, sqlite: h.sqlite })).toThrow("MIGRATION_0008_VALIDATION_FAILED");
    const after = h.sqlite.query("SELECT COUNT(*) as c FROM __drizzle_migrations").get() as any;
    expect(after.c).toBe(before.c);
  });

  test("clean install applies 0008 and enforces current-row partial unique index", async () => {
    const { handle } = setup();
    handle.sqlite.exec("INSERT INTO canonical_instruments (canonical_id,identity_key,identity_version,exchange,segment,market_type,instrument_category,canonical_symbol,display_name,trading_status,lifecycle_status,created_at,updated_at) VALUES ('C1','K','1','NSE','CASH','CASH','EQUITY','A','A','ACTIVE','ACTIVE','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    handle.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,status,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','ACTIVE','2026-01-01T00:00:00.000Z',NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    expect(() => {
      handle.sqlite.exec("INSERT INTO provider_instrument_mappings (provider,native_identifier,canonical_id,status,valid_from,valid_to,created_at,updated_at) VALUES ('UPSTOX','N1','C1','ACTIVE','2026-01-01T00:00:00.000Z',NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    }).toThrow();
  });


  test("A6: apply does not do per-row mapping lookups (bulk prefetch)", async () => {
    const { repo, sync } = setup();
    await repo.transaction(async (tx) => {
      for (let i = 0; i < 30; i++) await tx.upsertInstrument(equity("S"+i, "INE"+String(i).padStart(3,"0")+"A0101"+String(i%10)));
    });
    let currentBulk = 0, latestBulk = 0, singleCurrent = 0, singleLatest = 0;
    const origTx = repo.transaction.bind(repo);
    (repo as any).transaction = async (fn: any) => origTx(async (tx: any) => {
      const oc = tx.getCurrentMappingsBulk.bind(tx);
      const ol = tx.getLatestMappingsBulk.bind(tx);
      const osc = tx.getCurrentMapping.bind(tx);
      const osl = tx.getLatestMapping.bind(tx);
      tx.getCurrentMappingsBulk = async (...a: any[]) => { currentBulk++; return oc(...a); };
      tx.getLatestMappingsBulk = async (...a: any[]) => { latestBulk++; return ol(...a); };
      tx.getCurrentMapping = async (...a: any[]) => { singleCurrent++; return osc(...a); };
      tx.getLatestMapping = async (...a: any[]) => { singleLatest++; return osl(...a); };
      return fn(tx);
    });

    const mappings = Array.from({length:30}, (_,i)=>({ provider: "UPSTOX" as const, nativeIdentifier: "N"+i, canonicalId: "EQ:S"+i, exchange: "NSE" as const, segment: "CASH", status: "ACTIVE" as const }));
    const batch = { source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" as const, completeness: "COMPLETE" as const, scope: { source: "UPSTOX_BOD_MASTER", exchange: "NSE", segment: "CASH" }, instruments: [], mappings, aliases: [], identifiers: [] };
    const res = await sync.applyBatch(batch as any);
    expect(res.status).toBe("COMPLETED");
    expect(currentBulk).toBeGreaterThan(0);
    expect(latestBulk).toBeGreaterThan(0);
    expect(currentBulk).toBeLessThanOrEqual(2);
    expect(latestBulk).toBeLessThanOrEqual(2);
    // no per-row fallback lookups for these mappings
    expect(singleCurrent).toBe(0);
    expect(singleLatest).toBe(0);
  });


  test("A8: REMOVED-present in active set refreshes in place (no close, no reopen)", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "REMOVED" }, { now, importTimestamp: now });
    });
    // Same key present again in active set with same canonical - should refresh in place.
    await repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: later, importTimestamp: later });
    });
    const hist = await repo.listMappingHistoryByCanonicalId("EQ:AAA");
    expect(hist.length).toBe(1);
    expect(hist[0]?.status).toBe("ACTIVE");
    expect(hist[0]?.validTo).toBeUndefined();
    expect(hist[0]?.validFrom).toBe(now);
  });

  test("A8: INACTIVE/REMOVED source-present but active-set-absent across refresh+reconciliation in same tx (no boundary collision)", async () => {
    const { repo, sync } = setup();
    await repo.transaction(async (tx) => { await tx.upsertInstrument(equity("AAA", "INE111A01011")); });
    const batch = {
      source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" as const, completeness: "COMPLETE" as const,
      scope: { source: "UPSTOX_BOD_MASTER", exchange: "NSE", segment: "CASH" },
      instruments: [],
      mappings: [{ provider: "UPSTOX" as const, nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE" as const, segment: "CASH", status: "INACTIVE" as const }],
      aliases: [], identifiers: []
    };
    // Seed a closed INACTIVE row
    await repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
      await tx.reconcileProviderMappings({ provider: "UPSTOX", coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }], activeNativeIdentifiers: new Set(), now: later, sourceObservedAt: later });
    });
    // Refresh+reconciliation in same tx: source present as INACTIVE, absent from active set.
    const res = await sync.applyCompleteProviderSnapshot(batch as any, {
      provider: "UPSTOX", coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }],
      activeNativeIdentifiers: new Set(), now: "2026-01-03T00:00:00.000Z", sourceObservedAt: "2026-01-03T00:00:00.000Z"
    });
    expect(res.status).toBe("COMPLETED");
    const latest = await repo.getLatestMapping("UPSTOX", "K1");
    expect(latest?.validTo).toBeDefined();
    expect(latest?.canonicalId).toBe("EQ:AAA");
  });

  test("A8: reactivation after closed history creates new current (no reopen)", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    await repo.transaction(async (tx) => {
      await tx.reconcileProviderMappings({ provider: "UPSTOX", coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }], activeNativeIdentifiers: new Set(), now: later, sourceObservedAt: later });
    });
    const t3 = "2026-01-03T00:00:00.000Z";
    await repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: t3, importTimestamp: t3 });
    });
    const hist = await repo.listMappingHistoryByCanonicalId("EQ:AAA");
    expect(hist.length).toBe(2);
    expect(hist.find(r=>r.validTo==null)?.status).toBe("ACTIVE");
    expect(hist.find(r=>r.validTo!=null)?.status).toBe("REMOVED");
  });

  test("A8: unexplained mismatch fail-closed (upsertMapping different canonical)", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    await expect(repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: later, importTimestamp: later });
    })).rejects.toThrow("MAPPING_TRANSITION_REQUIRED");
  });

  test("A8: no-backdate reconciliation - closeAt <= validFrom fails closed", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: later, importTimestamp: later });
    });
    await expect(repo.transaction(async (tx) => {
      await tx.reconcileProviderMappings({ provider: "UPSTOX", coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }], activeNativeIdentifiers: new Set(), now, sourceObservedAt: now });
    })).rejects.toThrow("MAPPING_INTERVAL_INVALID");
  });

  test("A8: boundary respects A3-temporal - reactivation boundary <= latest.validTo fails closed when no later candidate", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    await repo.transaction(async (tx) => {
      await tx.reconcileProviderMappings({ provider: "UPSTOX", coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }], activeNativeIdentifiers: new Set(), now: later, sourceObservedAt: later });
    });
    // try to reactivate with boundary equal to latest.validTo and no later now - should fail
    await expect(repo.transaction(async (tx) => {
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now: later, importTimestamp: later });
    })).rejects.toThrow("MAPPING_INTERVAL_INVALID");
  });

  test("A8: exclude-transitioned-keys reconciliation does not close transitioned key", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    const t2 = "2026-01-02T00:00:00.000Z";
    await repo.transaction(async (tx) => {
      await tx.transitionMapping({
        transition: { transitionId: "t1", provider: "UPSTOX", nativeIdentifier: "K1", expectedPreviousCanonicalId: "EQ:AAA", newCanonicalId: "EQ:BBB", effectiveAt: t2, corporateActionEvidence: { source: "test", reference: "r1", effectiveAt: t2 }, providerMasterEvidence: { previous: { nativeIdentifier: "K1", canonicalId: "EQ:AAA" }, current: { nativeIdentifier: "K1", canonicalId: "EQ:BBB" } } },
        incomingMapping: { provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" },
        now: t2
      });
      await tx.reconcileProviderMappings({ provider: "UPSTOX", coverage: [{ exchange: "NSE", segment: "CASH", instrumentCategories: ["EQUITY"] }], activeNativeIdentifiers: new Set(), now: t2, sourceObservedAt: t2, excludeNativeIdentifiers: new Set(["K1"]) });
    });
    const cur = await repo.getCurrentMapping("UPSTOX", "K1");
    expect(cur?.canonicalId).toBe("EQ:BBB");
    expect(cur?.validTo).toBeUndefined();
  });

  test("A8: duplicate/conflicting batch mapping keys detected", async () => {
    const { repo, sync } = setup();
    await repo.transaction(async (tx) => { await tx.upsertInstrument(equity("AAA", "INE111A01011")); await tx.upsertInstrument(equity("BBB", "INE222A01022")); });
    const batch = {
      source: "UPSTOX_BOD_MASTER", provider: "UPSTOX" as const, completeness: "COMPLETE" as const,
      scope: { source: "UPSTOX_BOD_MASTER", exchange: "NSE", segment: "CASH" },
      instruments: [],
      mappings: [
        { provider: "UPSTOX" as const, nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE" as const, segment: "CASH", status: "ACTIVE" as const },
        { provider: "UPSTOX" as const, nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE" as const, segment: "CASH", status: "ACTIVE" as const }
      ],
      aliases: [], identifiers: []
    };
    const res = await sync.applyBatch(batch as any);
    expect(res.status).toBe("FAILED");
    expect(res.conflicts.some(c => c.type === "DUPLICATE_BATCH_MAPPING_KEY")).toBe(true);
  });

  test("A8: transition rollback-on-error leaves no partial state", async () => {
    const { repo } = setup();
    await repo.transaction(async (tx) => {
      await tx.upsertInstrument(equity("AAA", "INE111A01011"));
      await tx.upsertInstrument(equity("BBB", "INE222A01022"));
      await tx.upsertMapping({ provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:AAA", exchange: "NSE", segment: "CASH", status: "ACTIVE" }, { now, importTimestamp: now });
    });
    await expect(repo.transaction(async (tx) => {
      await tx.transitionMapping({
        transition: { transitionId: "t1", provider: "UPSTOX", nativeIdentifier: "K1", expectedPreviousCanonicalId: "EQ:AAA", newCanonicalId: "EQ:BBB", effectiveAt: later, corporateActionEvidence: { source: "test", reference: "r1", effectiveAt: later }, providerMasterEvidence: { previous: { nativeIdentifier: "K1", canonicalId: "EQ:AAA" }, current: { nativeIdentifier: "K1", canonicalId: "EQ:BBB" } } },
        incomingMapping: { provider: "UPSTOX", nativeIdentifier: "K1", canonicalId: "EQ:BBB", exchange: "NSE", segment: "CASH", status: "ACTIVE" },
        now: later
      });
      throw new Error("boom");
    })).rejects.toThrow("boom");
    const cur = await repo.getCurrentMapping("UPSTOX", "K1");
    expect(cur?.canonicalId).toBe("EQ:AAA");
    expect(cur?.validTo).toBeUndefined();
    const hist = await repo.listMappingHistoryByCanonicalId("EQ:BBB");
    expect(hist.length).toBe(0);
  });

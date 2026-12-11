import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  applyMappingTransitionDescriptor,
  generateMappingTransitionDescriptorFromMaster,
  loadPendingMappingTransitions,
  openDatabase,
  SqliteCatalogRepository,
  MAPPING_TRANSITION_META_KEYS
} from "../../packages/database/src/index";
import {
  CatalogSyncService,
  analyzeSharedDerivativeFields,
  buildMappingTransitionDescriptor,
  buildUpstoxImport,
  computeMappingTransitionDescriptorChecksum,
  computeMappingTransitionId,
  parseMappingTransitionDescriptor
} from "../../packages/market-core/src/index";
import { runProviderRefreshPipeline } from "../../packages/market-core/src/sync/refresh";
import type { AuthorizedMappingTransition } from "../../packages/contracts/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const T1 = "2026-11-27T09:47:11.188Z"; // v1 (pre-split) import time
const T2 = "2026-12-10T20:01:05.494Z"; // descriptor generation / effectiveAt
const T3 = "2026-12-11T00:00:00.000Z"; // v2 (post-split) refresh time
const ISIN = "INE669C01036";
const NATIVE = "NSE_FO|45970";

const tempDirs: string[] = [];
const handles: Array<{ close: () => void } | null> = [];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "markethub-mt-"));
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

/** Minimal Upstox master: TECHM equity + one CE option at the given strike (same native id). */
function masterRows(strike: number) {
  return [
    {
      segment: "NSE_EQ", name: "TECH MAHINDRA LTD", exchange: "NSE", isin: ISIN,
      instrument_type: "EQ", instrument_key: `NSE_EQ|${ISIN}`, lot_size: 1,
      freeze_quantity: 100000, exchange_token: "11536", tick_size: 0.05,
      trading_symbol: "TECHM", short_name: "TECHM"
    },
    {
      segment: "NSE_FO", name: "TECHM", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE",
      instrument_key: NATIVE, underlying_key: `NSE_EQ|${ISIN}`, underlying_type: "EQ",
      expiry: "2026-12-29T15:00:00+05:30", strike_price: strike, lot_size: 600, tick_size: 0.05,
      freeze_quantity: 10000, trading_symbol: `TECHM26DEC${strike}CE`, exchange_token: "45970"
    }
  ];
}

async function importV1(sync: CatalogSyncService) {
  const built = buildUpstoxImport(masterRows(2040), { now: T1, sourceVersion: "v1", sourceObservedAt: T1 });
  const result = await sync.applyCompleteProviderSnapshot(built.batch, built.reconciliation);
  expect(result.status).toBe("COMPLETED");
  return built;
}

function transitionCount(handle: { sqlite: { query: (s: string) => { get: () => unknown } } }): number {
  return (handle.sqlite.query("SELECT count(*) as c FROM provider_mapping_transitions").get() as { c: number }).c;
}

describe("WP2 descriptor generation", () => {
  test("derives the transition from master + stored ACTIVE mapping (read-only)", async () => {
    const { handle, repo, sync } = setup();
    const v1 = await importV1(sync);
    const oldId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;

    const { descriptor, report } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), {
      generatedAt: T2,
      masterUrl: "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz",
      basis: "old = stored ACTIVE mapping; new = canonical derived from the current Upstox master"
    });

    expect(report).toEqual({ candidates: 1, accepted: 1, rejected: [] });
    expect(descriptor.provider).toBe("UPSTOX");
    expect(descriptor.transitions.length).toBe(1);
    const row = descriptor.transitions[0]!;
    expect(row.nativeIdentifier).toBe(NATIVE);
    expect(row.oldCanonicalId).toBe(oldId);
    expect(row.evidence).toEqual({ isin: ISIN, expiry: "2026-12-29", optionType: "CE", oldStrike: "2040", newStrike: "1020" });
    expect(row.transitionId).toBe(computeMappingTransitionId("UPSTOX", NATIVE, row.oldCanonicalId, row.newCanonicalId));
    // Round-trips through the parser (checksum verified).
    expect(parseMappingTransitionDescriptor(JSON.stringify(descriptor)).checksum).toBe(descriptor.checksum);
    // Read-only: mapping unchanged, no transition rows written.
    expect((await repo.getCurrentActiveMapping("UPSTOX", NATIVE))?.canonicalId).toBe(oldId);
    expect(transitionCount(handle)).toBe(0);
  });

  test("rejects candidates whose strike ratio is not exactly 2", async () => {
    const { handle, sync } = setup();
    await importV1(sync);
    const { descriptor, report } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1000), { generatedAt: T2 });
    expect(report.candidates).toBe(1);
    expect(report.accepted).toBe(0);
    expect(report.rejected[0]?.reason).toContain("2 x");
    expect(descriptor.transitions.length).toBe(0);
  });

  test("parser rejects bad checksum, unsupported version and non-UPSTOX provider", async () => {
    const { handle, sync } = setup();
    await importV1(sync);
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });

    const codeOf = (fn: () => unknown): string => {
      try { fn(); } catch (e) { return (e as { code?: string }).code ?? ""; }
      return "";
    };
    const tampered = JSON.stringify(descriptor).replace("2040", "2041");
    expect(codeOf(() => parseMappingTransitionDescriptor(tampered))).toBe("CHECKSUM_MISMATCH");

    const v2 = { ...descriptor, version: 2 };
    const { checksum: _c2, ...v2Payload } = v2;
    const v2File = JSON.stringify({ ...v2Payload, checksum: computeMappingTransitionDescriptorChecksum(v2Payload) });
    expect(codeOf(() => parseMappingTransitionDescriptor(v2File))).toBe("UNSUPPORTED_VERSION");

    const fy = { ...descriptor, provider: "FYERS" };
    const { checksum: _cf, ...fyPayload } = fy;
    const fyFile = JSON.stringify({ ...fyPayload, checksum: computeMappingTransitionDescriptorChecksum(fyPayload) });
    expect(codeOf(() => parseMappingTransitionDescriptor(fyFile))).toBe("UNSUPPORTED_PROVIDER");
  });
});

describe("WP2 operator apply (dry-run default, transactional apply, provenance)", () => {
  test("dry run writes nothing; apply writes rows + provenance without touching mappings", async () => {
    const { handle, repo, sync } = setup();
    const v1 = await importV1(sync);
    const oldId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });

    const dry = await applyMappingTransitionDescriptor(handle, descriptor, { apply: false });
    expect(dry).toMatchObject({ mode: "dry-run", total: 1, wouldInsert: 1, inserted: 0 });
    expect(transitionCount(handle)).toBe(0);
    expect(handle.sqlite.query("SELECT key FROM app_meta WHERE key = ?").get(MAPPING_TRANSITION_META_KEYS.checksum)).toBeNull();

    const applied = await applyMappingTransitionDescriptor(handle, descriptor, { apply: true, now: new Date(T3) });
    expect(applied).toMatchObject({ mode: "apply", total: 1, inserted: 1, wouldInsert: 1 });
    expect(transitionCount(handle)).toBe(1);
    // Mappings/canonicals untouched by the operator command.
    expect((await repo.getCurrentActiveMapping("UPSTOX", NATIVE))?.canonicalId).toBe(oldId);
    // Provenance recorded.
    const meta = (key: string) => (handle.sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(key) as { value: string } | null)?.value;
    expect(meta(MAPPING_TRANSITION_META_KEYS.version)).toBe("1");
    expect(meta(MAPPING_TRANSITION_META_KEYS.checksum)).toBe(descriptor.checksum);
    expect(meta(MAPPING_TRANSITION_META_KEYS.appliedAt)).toBe(T3);
    expect(JSON.parse(meta(MAPPING_TRANSITION_META_KEYS.resultJson)!)).toMatchObject({ inserted: 1, total: 1 });
  });

  test("second apply is idempotent (no duplicates)", async () => {
    const { handle, sync } = setup();
    await importV1(sync);
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });
    await applyMappingTransitionDescriptor(handle, descriptor, { apply: true, now: new Date(T3) });
    const second = await applyMappingTransitionDescriptor(handle, descriptor, { apply: true, now: new Date(T3) });
    expect(second).toMatchObject({ inserted: 0, alreadyPresent: 1, total: 1 });
    expect(transitionCount(handle)).toBe(1);
  });

  test("unknown native id and mismatching target are rejected, nothing written", async () => {
    const { handle, sync } = setup();
    await importV1(sync);
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });
    const row = descriptor.transitions[0]!;

    const unknownRow = {
      ...row,
      nativeIdentifier: "NSE_FO|999999",
      transitionId: computeMappingTransitionId("UPSTOX", "NSE_FO|999999", row.oldCanonicalId, row.newCanonicalId)
    };
    const unknownDescriptor = buildMappingTransitionDescriptor({
      provider: "UPSTOX", generatedAt: T2, transitions: [unknownRow]
    });
    await expect(applyMappingTransitionDescriptor(handle, unknownDescriptor, { apply: true })).rejects.toThrow("DESCRIPTOR_VALIDATION_FAILED");

    const wrongNew = row.newCanonicalId.replace("|1020|", "|999|");
    const wrongRow = {
      ...row,
      newCanonicalId: wrongNew,
      transitionId: computeMappingTransitionId("UPSTOX", row.nativeIdentifier, row.oldCanonicalId, wrongNew)
    };
    const wrongDescriptor = buildMappingTransitionDescriptor({
      provider: "UPSTOX", generatedAt: T2, transitions: [wrongRow]
    });
    await expect(applyMappingTransitionDescriptor(handle, wrongDescriptor, { apply: true })).rejects.toThrow("DESCRIPTOR_VALIDATION_FAILED");
    expect(transitionCount(handle)).toBe(0);
  });

  test("operator CLI: dry run writes nothing, --apply writes once", async () => {
    const { dir, dbPath, handle, sync } = setup();
    await importV1(sync);
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });
    const descriptorPath = join(dir, "descriptor.json");
    writeFileSync(descriptorPath, JSON.stringify(descriptor, null, 2), "utf8");
    const script = resolve("packages/database/src/apply-mapping-transitions.ts");
    const env = { ...process.env, MARKETHUB_DB_PATH: dbPath };

    const dryOut = execFileSync(process.execPath, [script, descriptorPath], { env, encoding: "utf8" });
    expect(JSON.parse(dryOut)).toMatchObject({ mode: "dry-run", wouldInsert: 1 });
    expect(transitionCount(handle)).toBe(0);

    const applyOut = execFileSync(process.execPath, [script, descriptorPath, "--apply"], { env, encoding: "utf8" });
    expect(JSON.parse(applyOut)).toMatchObject({ mode: "apply", inserted: 1 });
    expect(transitionCount(handle)).toBe(1);
  });
});

describe("WP3 refresh consumption of pending transitions", () => {
  test("loader returns only pending rows; simulated apply completes with 0 AMBIGUOUS_MAPPING; consumed rows stop matching", async () => {
    const { handle, repo, sync } = setup();
    const v1 = await importV1(sync);
    const oldId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });
    const newId = descriptor.transitions[0]!.newCanonicalId;
    await applyMappingTransitionDescriptor(handle, descriptor, { apply: true, now: new Date(T3) });

    const pending = loadPendingMappingTransitions(handle.db, "UPSTOX");
    expect(pending.length).toBe(1);
    expect(pending[0]).toMatchObject({
      transitionId: descriptor.transitions[0]!.transitionId,
      provider: "UPSTOX",
      nativeIdentifier: NATIVE,
      expectedPreviousCanonicalId: oldId,
      newCanonicalId: newId,
      effectiveAt: T2
    });

    const v2 = buildUpstoxImport(masterRows(1020), { now: T3, sourceVersion: "v2", sourceObservedAt: T3 });
    const result = await sync.applyCompleteProviderSnapshot(v2.batch, { ...v2.reconciliation, transitions: pending });
    expect(result.status).toBe("COMPLETED");
    expect(result.conflicts.filter((c) => c.type === "AMBIGUOUS_MAPPING").length).toBe(0);
    expect((await repo.getCurrentActiveMapping("UPSTOX", NATIVE))?.canonicalId).toBe(newId);
    const oldHistory = await repo.listMappingHistoryByCanonicalId(oldId);
    expect(oldHistory.length).toBe(1);
    expect(oldHistory[0]?.validTo).toBe(T2);
    expect(transitionCount(handle)).toBe(1);

    // Consumed: loader no longer returns it; re-applying the same snapshot is a normal upsert.
    expect(loadPendingMappingTransitions(handle.db, "UPSTOX").length).toBe(0);
    const again = await sync.applyCompleteProviderSnapshot(v2.batch, {
      ...v2.reconciliation,
      transitions: loadPendingMappingTransitions(handle.db, "UPSTOX")
    });
    expect(again.status).toBe("COMPLETED");
    expect(transitionCount(handle)).toBe(1);
    expect((await repo.listMappingHistoryByCanonicalId(newId)).length).toBe(1);
  });

  test("transition target mismatch fails closed and leaves the mapping untouched", async () => {
    const { handle, repo, sync } = setup();
    const v1 = await importV1(sync);
    const oldId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });
    await applyMappingTransitionDescriptor(handle, descriptor, { apply: true, now: new Date(T3) });
    const pending = loadPendingMappingTransitions(handle.db, "UPSTOX");
    const tampered: AuthorizedMappingTransition = {
      ...pending[0]!,
      newCanonicalId: pending[0]!.newCanonicalId.replace("|1020|", "|999|"),
      providerMasterEvidence: {
        previous: pending[0]!.providerMasterEvidence.previous,
        current: { ...pending[0]!.providerMasterEvidence.current, canonicalId: pending[0]!.newCanonicalId.replace("|1020|", "|999|") }
      }
    };
    const v2 = buildUpstoxImport(masterRows(1020), { now: T3, sourceVersion: "v2", sourceObservedAt: T3 });
    const result = await sync.applyCompleteProviderSnapshot(v2.batch, { ...v2.reconciliation, transitions: [tampered] });
    expect(result.status).toBe("FAILED");
    expect(result.conflicts.some((c) => c.type === "MAPPING_TRANSITION_INVALID")).toBe(true);
    expect((await repo.getCurrentActiveMapping("UPSTOX", NATIVE))?.canonicalId).toBe(oldId);
  });

  test("pipeline core consumes pending transitions and ignores foreign-provider rows", async () => {
    const { handle, repo, sync } = setup();
    await importV1(sync);
    const { descriptor } = await generateMappingTransitionDescriptorFromMaster(handle, masterRows(1020), { generatedAt: T2 });
    await applyMappingTransitionDescriptor(handle, descriptor, { apply: true, now: new Date(T3) });
    const pending = loadPendingMappingTransitions(handle.db, "UPSTOX");
    const foreign: AuthorizedMappingTransition = { ...pending[0]!, provider: "FYERS" };

    // The pipeline's complete-import gate requires a non-empty BSE_FO segment.
    const pipelineRows = [
      ...masterRows(1020),
      {
        segment: "BSE_INDEX", name: "SENSEX", exchange: "BSE", instrument_type: "INDEX",
        instrument_key: "BSE_INDEX|SENSEX", exchange_token: "9998", tick_size: 0.05,
        trading_symbol: "SENSEX", short_name: "SENSEX"
      },
      {
        segment: "BSE_FO", name: "SENSEX", exchange: "BSE", instrument_type: "OPTIDX", option_type: "PE",
        instrument_key: "BSE_FO|SENSEX-PE-1", underlying_key: "BSE_INDEX|SENSEX", underlying_type: "INDEX",
        expiry: "2026-12-29T15:00:00+05:30", strike_price: 80000, lot_size: 15, tick_size: 0.05,
        freeze_quantity: 3000, trading_symbol: "SENSEX26DEC80000PE", exchange_token: "444"
      }
    ];
    const gz = gzipSync(Buffer.from(JSON.stringify(pipelineRows), "utf8"));
    const outcome = await runProviderRefreshPipeline({
      provider: "UPSTOX",
      nowIso: T3,
      fetchFn: async () => new Response(gz, { headers: { "content-type": "application/gzip" } }),
      sync,
      transitions: [...pending, foreign]
    });
    expect(outcome.status).toBe("COMPLETED");
    expect(outcome.committed).toBe(true);
    expect((await repo.getCurrentActiveMapping("UPSTOX", NATIVE))?.canonicalId).toBe(descriptor.transitions[0]!.newCanonicalId);
    expect(loadPendingMappingTransitions(handle.db, "UPSTOX").length).toBe(0);
  });
});

describe("WP4 contractObservedAt newest-wins semantics", () => {
  const base = {
    existing: {
      underlyingCanonicalId: "cat:und", expiryDate: "2026-12-29", strike: 2040, optionType: "CE" as const,
      lotSize: 600, tickSize: 0.05, quantityFreeze: 10000, contractSource: "UPSTOX_BOD_MASTER",
      contractObservedAt: "2026-11-27T09:47:11.188Z"
    },
    incoming: {
      underlyingCanonicalId: "cat:und", expiryDate: "2026-12-29", strike: 2040, optionType: "CE" as const,
      lotSize: 600, tickSize: 0.05, quantityFreeze: 10000, contractSource: "UPSTOX_BOD_MASTER",
      contractObservedAt: "2026-12-10T20:01:05.494Z"
    }
  };

  test("newer provider observation updates canonical with no warning; provider value retained per-mapping", () => {
    const analysis = analyzeSharedDerivativeFields({
      existing: base.existing, incoming: base.incoming, lastRecorded: undefined,
      provider: "UPSTOX", nativeIdentifier: NATIVE, canonicalId: "cat:x",
      source: "UPSTOX_BOD_MASTER", preserveLifecycle: true
    });
    expect(analysis.warnings).toEqual([]);
    expect(analysis.canonicalDerivative.contractObservedAt).toBe("2026-12-10T20:01:05.494Z");
    expect(analysis.derivativeAttributes.contractObservedAt).toBe("2026-12-10T20:01:05.494Z");
  });

  test("older provider observation keeps canonical value with no warning", () => {
    const analysis = analyzeSharedDerivativeFields({
      existing: base.incoming, incoming: base.existing, lastRecorded: undefined,
      provider: "UPSTOX", nativeIdentifier: NATIVE, canonicalId: "cat:x",
      source: "UPSTOX_BOD_MASTER", preserveLifecycle: true
    });
    expect(analysis.warnings).toEqual([]);
    expect(analysis.canonicalDerivative.contractObservedAt).toBe("2026-12-10T20:01:05.494Z");
  });

  test("end-to-end: re-import with newer sourceObservedAt advances canonical, older does not regress, no warnings", async () => {
    const { repo, sync } = setup();
    const v1 = await importV1(sync);
    const optId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
    expect((await repo.getInstrumentByCanonicalId(optId))?.derivative?.contractObservedAt).toBe(T1);

    const newer = buildUpstoxImport(masterRows(2040), { now: T3, sourceVersion: "v1b", sourceObservedAt: T3 });
    const r1 = await sync.applyBatch(newer.batch);
    expect(r1.status).toBe("COMPLETED");
    expect(r1.conflicts.filter((c) => (c.details as any)?.field === "contractObservedAt").length).toBe(0);
    expect((await repo.getInstrumentByCanonicalId(optId))?.derivative?.contractObservedAt).toBe(T3);

    const older = buildUpstoxImport(masterRows(2040), { now: T3, sourceVersion: "v1c", sourceObservedAt: T1 });
    const r2 = await sync.applyBatch(older.batch);
    expect(r2.status).toBe("COMPLETED");
    expect(r2.conflicts.filter((c) => (c.details as any)?.field === "contractObservedAt").length).toBe(0);
    expect((await repo.getInstrumentByCanonicalId(optId))?.derivative?.contractObservedAt).toBe(T3);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  applyMappingTransitionDescriptor,
  generateExpiryRetirementDescriptorFromMaster,
  generateMappingTransitionDescriptorFromMaster,
  loadPendingMappingTransitions,
  openDatabase,
  SqliteCatalogRepository
} from "../../packages/database/src/index";
import {
  CatalogSyncService,
  FYERS_COVERAGE,
  buildExpiryRetirementDescriptor,
  buildUpstoxImport,
  computeExpiryRetirementDescriptorChecksum,
  evaluateExpiryRetirement,
  evaluateExpiryRetirementRule,
  masterContractIdentityKey,
  parseExpiryRetirementDescriptor,
  type ExpiryRetirementDescriptor,
  type MasterContractIdentity,
  type PinnedMasterRow
} from "../../packages/market-core/src/index";
import { runProviderRefreshPipeline } from "../../packages/market-core/src/sync/refresh";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const T1 = "2026-11-27T09:47:11.188Z"; // v1 import (old contracts)
const T2 = "2026-12-11T00:00:00.000Z"; // descriptor generation / v2 snapshot
const T3 = "2026-12-11T01:00:00.000Z"; // v2 refresh time (TECHM test)
const SNAPSHOT = "2026-12-11";
const MASTER_SHA = "c9e20427d3cea38878c818ffa23f952327ad576817a5118ebf6808a61e7de35a";
const OLD_EXPIRY_ISO = "2026-12-01T15:00:00+05:30";
const NEW_EXPIRY_ISO = "2027-01-12T15:00:00+05:30";
const NATIVE = "NSE_FO|47996";
const ISIN = "INE669C01036";

const tempDirs: string[] = [];
const handles: Array<{ close: () => void } | null> = [];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "markethub-ret-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "test.sqlite");
  const handle = openDatabase({ dbPath, migrate: true });
  handles.push(handle);
  const repo = new SqliteCatalogRepository(handle.db, handle.sqlite);
  const sync = new CatalogSyncService(repo);
  return { dir, dbPath, handle, repo, sync };
}

afterEach(() => {
  for (const h of handles.splice(0)) closeDatabaseHandle(h as never);
  for (const d of tempDirs.splice(0)) removeTempDir(d);
});

function niftyIndexRow() {
  return {
    segment: "NSE_INDEX", name: "Nifty 50", exchange: "NSE", instrument_type: "INDEX",
    instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "99926000", tick_size: 0.05,
    trading_symbol: "NIFTY", short_name: "NIFTY"
  };
}

function niftyOptionRow(token: number, strike: number, optionType: "CE" | "PE", expiryIso: string) {
  return {
    segment: "NSE_FO", name: "NIFTY", exchange: "NSE", instrument_type: "OPTIDX", option_type: optionType,
    instrument_key: `NSE_FO|${token}`, underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX",
    expiry: expiryIso, strike_price: strike, lot_size: 65, tick_size: 5,
    freeze_quantity: 1755, trading_symbol: `NIFTY ${strike} ${optionType}`, exchange_token: String(token)
  };
}

/** Live BSE canary so synthetic masters pass complete-import validation (BSE_FO required). */
function bseCanaryRows() {
  return [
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
}

function currentMappingRow(handle: { sqlite: { query: (s: string) => { get: (...p: unknown[]) => unknown } } }, provider: string, native: string) {
  return handle.sqlite.query(
    "SELECT id, canonical_id, valid_from, valid_to, source_meta_json FROM provider_instrument_mappings WHERE provider = ? AND native_identifier = ? AND valid_to IS NULL"
  ).get(provider, native) as { id: number; canonical_id: string; valid_from: string; valid_to: string | null; source_meta_json: string | null } | null;
}

function mappingRowById(handle: { sqlite: { query: (s: string) => { get: (...p: unknown[]) => unknown } } }, id: number) {
  return handle.sqlite.query(
    "SELECT id, canonical_id, valid_from, valid_to, source_meta_json FROM provider_instrument_mappings WHERE id = ?"
  ).get(id) as { id: number; canonical_id: string; valid_from: string; valid_to: string | null; source_meta_json: string | null } | null;
}

function mappingCount(handle: { sqlite: { query: (s: string) => { get: () => unknown } } }): number {
  return (handle.sqlite.query("SELECT count(*) as c FROM provider_instrument_mappings").get() as { c: number }).c;
}

/** v2 import built with the pinned master digest so the importer attests completeness. */
function buildV2(v2Rows: unknown[]) {
  return buildUpstoxImport(v2Rows, {
    now: T2, sourceVersion: "v2", sourceObservedAt: T2, masterSha256: MASTER_SHA
  });
}

function defaultV2Rows() {
  return [niftyIndexRow(), niftyOptionRow(47996, 24300, "PE", NEW_EXPIRY_ISO), ...bseCanaryRows()];
}

/** Single expired NIFTY option: v1 (2026-12-01) imported, v2 (2027-01-12) reuses the token. */
async function setupSingle(opts: { oldExpiryIso?: string; withObservedAt?: boolean } = {}) {
  const ctx = setup();
  const { handle, sync } = ctx;
  const v1Rows = [niftyIndexRow(), niftyOptionRow(47996, 27300, "CE", opts.oldExpiryIso ?? OLD_EXPIRY_ISO), ...bseCanaryRows()];
  const v1 = buildUpstoxImport(v1Rows, {
    now: T1, sourceVersion: "v1",
    ...(opts.withObservedAt === false ? {} : { sourceObservedAt: T1 })
  });
  const r1 = await sync.applyCompleteProviderSnapshot(v1.batch, v1.reconciliation);
  expect(r1.status).toBe("COMPLETED");
  const oldCanonicalId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
  const oldRow = currentMappingRow(handle, "UPSTOX", NATIVE)!;
  const v2Rows = defaultV2Rows();
  const v2 = buildV2(v2Rows);
  const newCanonicalId = v2.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
  return { ...ctx, v1Rows, v2Rows, v2, oldCanonicalId, newCanonicalId, oldMappingId: oldRow.id };
}

/**
 * Apply v2 under the deterministic rule (plan §9): no descriptor is
 * supplied; retirement evidence comes from the importer-retained raw
 * master sets plus the verified-complete attestation on the
 * reconciliation descriptor.
 */
async function applyV2Rule(
  sync: CatalogSyncService,
  v2: ReturnType<typeof buildUpstoxImport>,
  overrides: Record<string, unknown> = {}
) {
  return sync.applyCompleteProviderSnapshot(v2.batch, { ...v2.reconciliation, ...overrides } as never);
}

function handBuiltDescriptor(args: {
  oldMappingId: number;
  oldCanonicalId: string;
  newCanonicalId: string;
  oldExpiry?: string;
}): ExpiryRetirementDescriptor {
  return buildExpiryRetirementDescriptor({
    generatedAt: T2,
    snapshotDate: SNAPSHOT,
    masterSha256: MASTER_SHA,
    retirements: [{
      provider: "UPSTOX",
      nativeIdentifier: NATIVE,
      oldMappingId: args.oldMappingId,
      oldCanonicalId: args.oldCanonicalId,
      newCanonicalId: args.newCanonicalId,
      oldExpiry: args.oldExpiry ?? "2026-12-01",
      snapshotDate: SNAPSHOT,
      masterSha256: MASTER_SHA
    }]
  });
}

describe("WP2 descriptor parsing (bootstrap/oracle only)", () => {
  test("parser rejects bad checksum, unsupported version, FYERS provider and non-expired rows", () => {
    const descriptor = handBuiltDescriptor({ oldMappingId: 1, oldCanonicalId: "cat:old", newCanonicalId: "cat:new" });
    expect(parseExpiryRetirementDescriptor(JSON.stringify(descriptor)).checksum).toBe(descriptor.checksum);

    const codeOf = (fn: () => unknown): string => {
      try { fn(); } catch (e) { return (e as { code?: string }).code ?? ""; }
      return "";
    };
    const tampered = JSON.stringify(descriptor).replace("cat:old", "cat:olx");
    expect(codeOf(() => parseExpiryRetirementDescriptor(tampered))).toBe("CHECKSUM_MISMATCH");

    const v2Payload = {
      version: 2, provider: "UPSTOX", generatedAt: T2, snapshotDate: SNAPSHOT,
      masterSha256: MASTER_SHA, retirements: descriptor.retirements
    };
    const v2File = JSON.stringify({ ...v2Payload, checksum: computeExpiryRetirementDescriptorChecksum(v2Payload) });
    expect(codeOf(() => parseExpiryRetirementDescriptor(v2File))).toBe("UNSUPPORTED_VERSION");

    const fyPayload = { ...v2Payload, version: 1, provider: "FYERS" };
    const fyFile = JSON.stringify({ ...fyPayload, checksum: computeExpiryRetirementDescriptorChecksum(fyPayload) });
    expect(codeOf(() => parseExpiryRetirementDescriptor(fyFile))).toBe("UNSUPPORTED_PROVIDER");

    const liveDescriptor = buildExpiryRetirementDescriptor({
      generatedAt: T2, snapshotDate: SNAPSHOT, masterSha256: MASTER_SHA,
      retirements: [{
        provider: "UPSTOX", nativeIdentifier: NATIVE, oldMappingId: 1,
        oldCanonicalId: "cat:old", newCanonicalId: "cat:new",
        oldExpiry: SNAPSHOT, snapshotDate: SNAPSHOT, masterSha256: MASTER_SHA
      }]
    });
    expect(codeOf(() => parseExpiryRetirementDescriptor(JSON.stringify(liveDescriptor)))).toBe("INVALID_DESCRIPTOR");
  });

  test("generator CLI writes a checksummed descriptor read-only", async () => {
    const { dir, dbPath, handle, sync } = setup();
    const v1Rows = [niftyIndexRow(), niftyOptionRow(47996, 27300, "CE", OLD_EXPIRY_ISO)];
    const v1 = buildUpstoxImport(v1Rows, { now: T1, sourceVersion: "v1", sourceObservedAt: T1 });
    expect((await sync.applyCompleteProviderSnapshot(v1.batch, v1.reconciliation)).status).toBe("COMPLETED");

    const masterPath = join(dir, "master.json");
    const outPath = join(dir, "retirements.json");
    writeFileSync(masterPath, JSON.stringify([niftyIndexRow(), niftyOptionRow(47996, 24300, "PE", NEW_EXPIRY_ISO)]), "utf8");
    const script = resolve("packages/database/src/generate-expiry-retirements.ts");
    execFileSync(process.execPath, [
      script, masterPath, outPath,
      "--db-path", dbPath, "--snapshot-date", SNAPSHOT, "--generated-at", T2
    ], { encoding: "utf8" });

    const descriptor = parseExpiryRetirementDescriptor(readFileSync(outPath, "utf8"));
    expect(descriptor.retirements.length).toBe(1);
    expect(descriptor.retirements[0]).toMatchObject({
      provider: "UPSTOX", nativeIdentifier: NATIVE, oldExpiry: "2026-12-01", snapshotDate: SNAPSHOT
    });
    // Read-only: stored mapping untouched, still current against the old canonical.
    expect(currentMappingRow(handle, "UPSTOX", NATIVE)?.canonical_id).toBe(
      v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId
    );
  });
});

describe("WP2 pure descriptor matcher (oracle)", () => {
  const descriptor = handBuiltDescriptor({ oldMappingId: 7, oldCanonicalId: "cat:old", newCanonicalId: "cat:new" });
  const baseCandidate = {
    provider: "UPSTOX", nativeIdentifier: NATIVE, segment: "NSE_FO", currentSegment: "NSE_FO",
    oldCanonicalId: "cat:old", newCanonicalId: "cat:new", oldMappingId: 7,
    oldValidFrom: T1, incomingValidFrom: T2
  };
  const baseEvidence = {
    oldContract: { expiryDate: "2026-12-01", contractSource: "UPSTOX_BOD_MASTER", contractObservedAt: T1 },
    newContract: { expiryDate: "2027-01-12" }
  };

  test("exact match applies; FYERS and wrong segment never do", () => {
    expect(evaluateExpiryRetirement({
      descriptor, runMasterSha256: MASTER_SHA, runSnapshotDate: SNAPSHOT,
      candidate: baseCandidate, evidence: baseEvidence
    })).toMatchObject({ applies: true });

    expect(evaluateExpiryRetirement({
      descriptor, runMasterSha256: MASTER_SHA, runSnapshotDate: SNAPSHOT,
      candidate: { ...baseCandidate, provider: "FYERS" }, evidence: baseEvidence
    })).toEqual({ applies: false, reason: "PROVIDER_SEGMENT_NOT_ALLOWLISTED" });

    expect(evaluateExpiryRetirement({
      descriptor, runMasterSha256: MASTER_SHA, runSnapshotDate: SNAPSHOT,
      candidate: { ...baseCandidate, segment: "BSE_FO" }, evidence: baseEvidence
    })).toEqual({ applies: false, reason: "PROVIDER_SEGMENT_NOT_ALLOWLISTED" });
  });

  test("missing evidence, expiry-day, expired incoming and bad boundary reject", () => {
    const run = (candidate: typeof baseCandidate, evidence: typeof baseEvidence) =>
      evaluateExpiryRetirement({ descriptor, runMasterSha256: MASTER_SHA, runSnapshotDate: SNAPSHOT, candidate, evidence });

    expect(run(baseCandidate, { oldContract: null, newContract: baseEvidence.newContract }))
      .toEqual({ applies: false, reason: "OLD_CONTRACT_EXPIRY_MISSING" });
    expect(run(baseCandidate, {
      oldContract: { expiryDate: "2026-12-01", contractSource: "UPSTOX_BOD_MASTER", contractObservedAt: null },
      newContract: baseEvidence.newContract
    })).toEqual({ applies: false, reason: "OLD_CONTRACT_EVIDENCE_MISSING" });
    expect(run(baseCandidate, {
      oldContract: { expiryDate: SNAPSHOT, contractSource: "UPSTOX_BOD_MASTER", contractObservedAt: T1 },
      newContract: baseEvidence.newContract
    })).toMatchObject({ applies: false });
    expect(run(baseCandidate, { oldContract: baseEvidence.oldContract, newContract: { expiryDate: "2026-12-10" } }))
      .toEqual({ applies: false, reason: "NEW_CONTRACT_EXPIRED_BEFORE_SNAPSHOT" });
    expect(run({ ...baseCandidate, incomingValidFrom: T1 }, baseEvidence))
      .toEqual({ applies: false, reason: "BOUNDARY_INVALID" });
    expect(evaluateExpiryRetirement({
      descriptor: undefined, runMasterSha256: MASTER_SHA, runSnapshotDate: SNAPSHOT,
      candidate: baseCandidate, evidence: baseEvidence
    })).toEqual({ applies: false, reason: "NO_DESCRIPTOR" });
  });
});

describe("deterministic rule matcher (plan §9)", () => {
  const oldIdentity: MasterContractIdentity = {
    underlyingCanonicalId: "cat:und", expiryDate: "2026-12-01", strikeNormalized: "27300", optionType: "CE"
  };
  const newIdentity: MasterContractIdentity = {
    underlyingCanonicalId: "cat:und", expiryDate: "2027-01-12", strikeNormalized: "24300", optionType: "PE"
  };
  const pinnedRow: PinnedMasterRow = {
    nativeIdentifier: NATIVE, instrumentKey: NATIVE, exchangeToken: "47996",
    exchange: "NSE", segment: "NSE_FO", underlyingKey: "NSE_INDEX|Nifty 50",
    contractIdentity: newIdentity,
    contractIdentityKey: masterContractIdentityKey(newIdentity),
    rawContractIdentityKey: null
  };
  const baseCandidate = {
    provider: "UPSTOX", nativeIdentifier: NATIVE, segment: "NSE_FO", currentSegment: "NSE_FO",
    oldCanonicalId: "cat:old", newCanonicalId: "cat:new", oldMappingId: 7,
    oldValidFrom: T1, incomingValidFrom: T2,
    storedNativeExchangeToken: "47996", incomingNativeExchangeToken: "47996",
    storedInstrumentKey: NATIVE, incomingInstrumentKey: NATIVE
  };
  const baseEvidence = {
    verifiedCompleteMaster: { masterSha256: MASTER_SHA, snapshotDate: SNAPSHOT, complete: true },
    contractIdentityKeys: new Set([masterContractIdentityKey(newIdentity)]),
    rawContractIdentityKeys: new Set<string>(),
    pinnedMasterRowsByNativeIdentifier: new Map([[NATIVE, pinnedRow]]),
    oldContract: {
      expiryDate: "2026-12-01", contractSource: "UPSTOX_BOD_MASTER", contractObservedAt: T1,
      underlyingCanonicalId: "cat:und", strike: 27300, optionType: "CE" as const
    },
    newContract: {
      expiryDate: "2027-01-12", contractSource: "UPSTOX_BOD_MASTER", contractObservedAt: T2,
      underlyingCanonicalId: "cat:und", strike: 24300, optionType: "PE" as const
    },
    oldUnderlyingKey: "NSE_INDEX|Nifty 50"
  };
  const run = (candidate: typeof baseCandidate, evidence: typeof baseEvidence) =>
    evaluateExpiryRetirementRule({ candidate, evidence });

  test("all eight conditions hold: applies with full audit record", () => {
    const result = run(baseCandidate, baseEvidence);
    expect(result.applies).toBe(true);
    if (result.applies) {
      expect(result.retirement).toMatchObject({
        provider: "UPSTOX", nativeIdentifier: NATIVE, oldMappingId: 7,
        oldCanonicalId: "cat:old", newCanonicalId: "cat:new",
        oldExpiry: "2026-12-01", snapshotDate: SNAPSHOT, masterSha256: MASTER_SHA,
        contractIdentityKey: masterContractIdentityKey(oldIdentity)
      });
    }
  });

  test("allowlist, completeness and collision failures reject", () => {
    expect(run({ ...baseCandidate, provider: "FYERS" }, baseEvidence))
      .toEqual({ applies: false, reason: "PROVIDER_SEGMENT_NOT_ALLOWLISTED" });
    expect(run({ ...baseCandidate, segment: "BSE_FO" }, baseEvidence))
      .toEqual({ applies: false, reason: "PROVIDER_SEGMENT_NOT_ALLOWLISTED" });
    expect(run({ ...baseCandidate, currentSegment: "BSE_FO" }, baseEvidence))
      .toEqual({ applies: false, reason: "CURRENT_SEGMENT_NOT_ALLOWLISTED" });
    expect(run({ ...baseCandidate, oldCanonicalId: "cat:new" }, baseEvidence))
      .toEqual({ applies: false, reason: "NOT_EXACT_COLLISION" });
    expect(run(baseCandidate, { ...baseEvidence, verifiedCompleteMaster: null }))
      .toEqual({ applies: false, reason: "MASTER_NOT_VERIFIED_COMPLETE" });
    expect(run(baseCandidate, {
      ...baseEvidence,
      verifiedCompleteMaster: { masterSha256: MASTER_SHA, snapshotDate: SNAPSHOT, complete: false }
    })).toEqual({ applies: false, reason: "MASTER_NOT_VERIFIED_COMPLETE" });
    expect(run(baseCandidate, { ...baseEvidence, contractIdentityKeys: null }))
      .toEqual({ applies: false, reason: "MASTER_EVIDENCE_MISSING" });
    expect(run(baseCandidate, { ...baseEvidence, pinnedMasterRowsByNativeIdentifier: null }))
      .toEqual({ applies: false, reason: "MASTER_EVIDENCE_MISSING" });
  });

  test("flat masterComplete/masterSha256/snapshotDate without verified attestation rejects; missing attestation snapshot date rejects", () => {
    // Defense-in-depth: the flat combination alone must never retire.
    expect(evaluateExpiryRetirementRule({
      candidate: baseCandidate,
      evidence: {
        ...baseEvidence,
        verifiedCompleteMaster: null,
        masterComplete: true,
        masterSha256: MASTER_SHA,
        snapshotDate: SNAPSHOT
      } as never
    })).toEqual({ applies: false, reason: "MASTER_NOT_VERIFIED_COMPLETE" });
    expect(evaluateExpiryRetirementRule({
      candidate: baseCandidate,
      evidence: {
        ...baseEvidence,
        verifiedCompleteMaster: undefined,
        masterComplete: true,
        masterSha256: MASTER_SHA,
        snapshotDate: SNAPSHOT
      } as never
    })).toEqual({ applies: false, reason: "MASTER_NOT_VERIFIED_COMPLETE" });
    // Verified attestation with no snapshot date must reject (no fallback).
    expect(run(baseCandidate, {
      ...baseEvidence,
      verifiedCompleteMaster: { masterSha256: MASTER_SHA, snapshotDate: "", complete: true }
    })).toEqual({ applies: false, reason: "MASTER_NOT_VERIFIED_COMPLETE" });
    expect(evaluateExpiryRetirementRule({
      candidate: baseCandidate,
      evidence: {
        ...baseEvidence,
        verifiedCompleteMaster: { masterSha256: MASTER_SHA, complete: true }
      } as never
    })).toEqual({ applies: false, reason: "MASTER_NOT_VERIFIED_COMPLETE" });
  });

  test("expiry, absence and incoming-contract failures reject", () => {
    expect(run(baseCandidate, {
      ...baseEvidence,
      oldContract: { ...baseEvidence.oldContract, expiryDate: SNAPSHOT }
    })).toEqual({ applies: false, reason: "OLD_CONTRACT_NOT_EXPIRED" });
    expect(run(baseCandidate, {
      ...baseEvidence,
      oldContract: { ...baseEvidence.oldContract, contractObservedAt: null }
    })).toEqual({ applies: false, reason: "OLD_CONTRACT_EVIDENCE_MISSING" });
    expect(run(baseCandidate, {
      ...baseEvidence,
      contractIdentityKeys: new Set([
        masterContractIdentityKey(newIdentity), masterContractIdentityKey(oldIdentity)
      ])
    })).toEqual({ applies: false, reason: "OLD_CONTRACT_PRESENT_IN_MASTER" });
    expect(run(baseCandidate, {
      ...baseEvidence,
      newContract: { ...baseEvidence.newContract, expiryDate: "2026-12-10" }
    })).toEqual({ applies: false, reason: "NEW_CONTRACT_EXPIRED_BEFORE_SNAPSHOT" });
    expect(run(baseCandidate, { ...baseEvidence, newContract: null }))
      .toEqual({ applies: false, reason: "NEW_CONTRACT_EXPIRY_MISSING" });
  });

  test("missing raw identity set with known old underlying key rejects (never silently skips)", () => {
    // oldUnderlyingKey is known ("NSE_INDEX|Nifty 50" in baseEvidence), so
    // the raw-underlying absence check is mandatory: an absent raw set
    // must reject instead of being skipped.
    expect(run(baseCandidate, { ...baseEvidence, rawContractIdentityKeys: null }))
      .toEqual({ applies: false, reason: "RAW_CONTRACT_IDENTITY_KEYS_MISSING" });
    expect(run(baseCandidate, { ...baseEvidence, rawContractIdentityKeys: undefined }))
      .toEqual({ applies: false, reason: "RAW_CONTRACT_IDENTITY_KEYS_MISSING" });
    // When the old underlying key is unknown the raw check is not
    // mandatory and the otherwise-qualifying candidate still applies.
    expect(run(baseCandidate, {
      ...baseEvidence, rawContractIdentityKeys: null, oldUnderlyingKey: null
    })).toMatchObject({ applies: true });
    // A present (even empty) raw set satisfies the mandatory check.
    expect(run(baseCandidate, {
      ...baseEvidence, rawContractIdentityKeys: new Set<string>()
    })).toMatchObject({ applies: true });
  });

  test("stale/changed raw fields and bad boundary reject", () => {
    expect(run(baseCandidate, {
      ...baseEvidence, pinnedMasterRowsByNativeIdentifier: new Map()
    })).toEqual({ applies: false, reason: "PINNED_MASTER_ROW_MISSING" });
    expect(run({ ...baseCandidate, storedNativeExchangeToken: "11111" }, baseEvidence))
      .toEqual({ applies: false, reason: "PINNED_TOKEN_MISMATCH" });
    expect(run({ ...baseCandidate, incomingNativeExchangeToken: null }, baseEvidence))
      .toEqual({ applies: false, reason: "PINNED_TOKEN_MISMATCH" });
    expect(run({ ...baseCandidate, incomingInstrumentKey: "NSE_FO|00000" }, baseEvidence))
      .toEqual({ applies: false, reason: "PINNED_INSTRUMENT_KEY_MISMATCH" });
    expect(run(baseCandidate, {
      ...baseEvidence,
      newContract: { ...baseEvidence.newContract, strike: 24400 }
    })).toEqual({ applies: false, reason: "PINNED_CONTRACT_MISMATCH" });
    expect(run({ ...baseCandidate, incomingValidFrom: T1 }, baseEvidence))
      .toEqual({ applies: false, reason: "BOUNDARY_INVALID" });
  });
});

describe("deterministic rule apply wiring", () => {
  test("44 reviewed cases all retire under the rule (descriptor rows as fixtures); history with reason", async () => {
    const { handle, repo, sync } = setup();
    const tokens = Array.from({ length: 44 }, (_, i) => 48000 + i);
    const v1Rows = [
      niftyIndexRow(),
      ...tokens.map((t, i) => niftyOptionRow(t, 27000 + i * 50, i % 2 === 0 ? "CE" : "PE", OLD_EXPIRY_ISO)),
      niftyOptionRow(49000, 25000, "CE", NEW_EXPIRY_ISO), // unrelated live contract, same in v1/v2
      ...bseCanaryRows()
    ];
    const v1 = buildUpstoxImport(v1Rows, { now: T1, sourceVersion: "v1", sourceObservedAt: T1 });
    expect((await sync.applyCompleteProviderSnapshot(v1.batch, v1.reconciliation)).status).toBe("COMPLETED");
    const liveBefore = currentMappingRow(handle, "UPSTOX", "NSE_FO|49000")!;
    const countBefore = mappingCount(handle);

    const v2Rows = [
      niftyIndexRow(),
      ...tokens.map((t, i) => niftyOptionRow(t, 24000 + i * 50, i % 2 === 0 ? "PE" : "CE", NEW_EXPIRY_ISO)),
      niftyOptionRow(49000, 25000, "CE", NEW_EXPIRY_ISO),
      ...bseCanaryRows()
    ];
    // The reviewed descriptor (oracle) enumerates exactly the 44 cases;
    // the apply below supplies NO descriptor — the rule must qualify all 44.
    const { descriptor, report } = await generateExpiryRetirementDescriptorFromMaster(handle, v2Rows, {
      generatedAt: T2, snapshotDate: SNAPSHOT, masterSha256: MASTER_SHA
    });
    expect(report).toEqual({ candidates: 44, accepted: 44, rejected: [] });
    expect(descriptor.retirements.length).toBe(44);
    expect(new Set(descriptor.retirements.map((r) => r.oldMappingId)).size).toBe(44);
    for (const row of descriptor.retirements) {
      expect(row.oldExpiry).toBe("2026-12-01");
      expect(row.provider).toBe("UPSTOX");
      expect(row.masterSha256).toBe(MASTER_SHA);
    }

    const v2 = buildV2(v2Rows);
    expect(v2.verifiedCompleteMaster).toMatchObject({
      masterSha256: MASTER_SHA, snapshotDate: SNAPSHOT, complete: true
    });
    const result = await applyV2Rule(sync, v2);
    expect(result.status).toBe("COMPLETED");
    expect(result.conflicts.filter((c) => c.type === "AMBIGUOUS_MAPPING").length).toBe(0);
    // Retirement audit visibility: dedicated count + per-run details.
    expect(result.counts.retirements).toBe(44);
    const retirementRun = await repo.getSyncRun(result.runId);
    expect(retirementRun).not.toBeNull();
    expect((JSON.parse(retirementRun!.countsJson) as { retirements: number }).retirements).toBe(44);
    const retirementMeta = JSON.parse(retirementRun!.metadataJson!) as {
      retirements: Array<{ nativeIdentifier: string; oldCanonicalId: string; newCanonicalId: string; oldExpiry: string; reason: string }>;
    };
    expect(retirementMeta.retirements.length).toBe(44);
    expect(retirementMeta.retirements.map((r) => r.nativeIdentifier)).toEqual(
      [...retirementMeta.retirements.map((r) => r.nativeIdentifier)].sort()
    );
    for (const detail of retirementMeta.retirements) {
      const row = descriptor.retirements.find((r) => r.nativeIdentifier === detail.nativeIdentifier)!;
      expect(detail).toEqual({
        nativeIdentifier: row.nativeIdentifier,
        oldCanonicalId: row.oldCanonicalId,
        newCanonicalId: row.newCanonicalId,
        oldExpiry: "2026-12-01",
        reason: "EXPIRED_TOKEN_REUSED"
      });
    }

    for (const row of descriptor.retirements) {
      const current = await repo.getCurrentActiveMapping("UPSTOX", row.nativeIdentifier);
      expect(current?.canonicalId).toBe(row.newCanonicalId);
      expect(current?.validFrom).toBe(T2);
      const closed = mappingRowById(handle, row.oldMappingId)!;
      expect(closed.valid_to).toBe(T2);
      expect(closed.canonical_id).toBe(row.oldCanonicalId);
      const meta = JSON.parse(closed.source_meta_json!) as { retirement?: Record<string, unknown> };
      expect(meta.retirement).toMatchObject({
        reason: "EXPIRED_TOKEN_REUSED",
        oldExpiry: "2026-12-01",
        snapshotDate: SNAPSHOT,
        masterSha256: MASTER_SHA,
        oldMappingId: row.oldMappingId,
        oldCanonicalId: row.oldCanonicalId,
        newCanonicalId: row.newCanonicalId
      });
      expect(meta.retirement?.descriptorId).toBeUndefined();
      expect(typeof meta.retirement?.contractIdentityKey).toBe("string");
      const history = await repo.listMappingHistoryByCanonicalId(row.oldCanonicalId);
      expect(history.length).toBe(1);
      expect(history[0]?.validTo).toBe(T2);
    }

    // No writes outside the retired rows: exactly 44 new mapping rows, live row identical.
    expect(mappingCount(handle)).toBe(countBefore + 44);
    const liveAfter = currentMappingRow(handle, "UPSTOX", "NSE_FO|49000")!;
    expect(liveAfter.id).toBe(liveBefore.id);
    expect(liveAfter.canonical_id).toBe(liveBefore.canonical_id);
    expect(liveAfter.valid_from).toBe(liveBefore.valid_from);
    expect(liveAfter.valid_to).toBeNull();
  });

  test("second run after a successful retirement is a no-op", async () => {
    const { handle, repo, sync, v2, oldCanonicalId, newCanonicalId } = await setupSingle();
    const first = await applyV2Rule(sync, v2);
    expect(first.status).toBe("COMPLETED");
    const countAfterFirst = mappingCount(handle);

    const second = await applyV2Rule(sync, v2);
    expect(second.status).toBe("COMPLETED");
    expect(second.conflicts.filter((c) => c.type === "AMBIGUOUS_MAPPING").length).toBe(0);
    expect(mappingCount(handle)).toBe(countAfterFirst);
    expect((await repo.listMappingHistoryByCanonicalId(oldCanonicalId)).length).toBe(1);
    expect((await repo.listMappingHistoryByCanonicalId(newCanonicalId)).length).toBe(1);
    expect((await repo.getCurrentActiveMapping("UPSTOX", NATIVE))?.canonicalId).toBe(newCanonicalId);
  });

  test("changed exchange_token, tampered instrument_key, omitted pinned row and incomplete master keep the conflict", async () => {
    // Changed raw exchange_token in the v2 master row.
    {
      const s = await setupSingle();
      const changedTokenRow = { ...niftyOptionRow(47996, 24300, "PE", NEW_EXPIRY_ISO), exchange_token: "99999" };
      const v2 = buildV2([niftyIndexRow(), changedTokenRow, ...bseCanaryRows()]);
      const result = await applyV2Rule(s.sync, v2);
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      const row = currentMappingRow(s.handle, "UPSTOX", NATIVE)!;
      expect(row.id).toBe(s.oldMappingId);
      expect(row.canonical_id).toBe(s.oldCanonicalId);
      expect(row.valid_to).toBeNull();
    }
    // Tampered incoming instrument_key relationship.
    {
      const s = await setupSingle();
      const tampered = buildV2(defaultV2Rows());
      const mapping = tampered.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!;
      mapping.sourceMeta = { ...(mapping.sourceMeta ?? {}), instrument_key: "NSE_FO|00000" };
      const result = await applyV2Rule(s.sync, tampered);
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
    }
    // Omitted pinned master row (incomplete raw evidence).
    {
      const s = await setupSingle();
      const pinned = new Map(s.v2.pinnedMasterRowsByNativeIdentifier);
      pinned.delete(NATIVE);
      const result = await applyV2Rule(s.sync, s.v2, { pinnedMasterRowsByNativeIdentifier: pinned });
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
    }
    // Incomplete master attestation.
    {
      const s = await setupSingle();
      const result = await applyV2Rule(s.sync, s.v2, {
        verifiedCompleteMaster: { masterSha256: MASTER_SHA, snapshotDate: SNAPSHOT, complete: false }
      });
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
    }
    // No verified master evidence at all.
    {
      const s = await setupSingle();
      const result = await applyV2Rule(s.sync, s.v2, { verifiedCompleteMaster: undefined });
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
    }
  });

  test("missing raw identity set with known old underlying key keeps the conflict (apply wiring)", async () => {
    const s = await setupSingle();
    // Sanity: the stored old mapping carries a known underlying_key, so
    // the raw-underlying absence check is mandatory for this candidate.
    const stored = currentMappingRow(s.handle, "UPSTOX", NATIVE)!;
    expect((JSON.parse(stored.source_meta_json!) as { underlying_key?: unknown }).underlying_key)
      .toBe("NSE_INDEX|Nifty 50");
    const result = await applyV2Rule(s.sync, s.v2, { masterRawContractIdentityKeys: undefined });
    expect(result.status).toBe("FAILED");
    expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
    expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.canonical_id).toBe(s.oldCanonicalId);
    expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
  });

  test("flat masterComplete without verified attestation keeps the conflict; missing attestation snapshot date keeps the conflict (apply wiring)", async () => {
    // Flat combination only: no verified attestation object. Even with
    // masterComplete/masterSha256/snapshotDate supplied, retirement must
    // not be evaluated (KEEP_CONFLICT) and the snapshot date must not
    // fall back to startedAt/sourceObservedAt.
    {
      const s = await setupSingle();
      const result = await applyV2Rule(s.sync, s.v2, {
        verifiedCompleteMaster: undefined,
        masterComplete: true,
        masterSha256: MASTER_SHA,
        snapshotDate: SNAPSHOT
      });
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      const row = currentMappingRow(s.handle, "UPSTOX", NATIVE)!;
      expect(row.id).toBe(s.oldMappingId);
      expect(row.canonical_id).toBe(s.oldCanonicalId);
      expect(row.valid_to).toBeNull();
    }
    // Verified attestation present but with no snapshot date.
    {
      const s = await setupSingle();
      const result = await applyV2Rule(s.sync, s.v2, {
        verifiedCompleteMaster: { masterSha256: MASTER_SHA, snapshotDate: "", complete: true }
      });
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      const row = currentMappingRow(s.handle, "UPSTOX", NATIVE)!;
      expect(row.id).toBe(s.oldMappingId);
      expect(row.canonical_id).toBe(s.oldCanonicalId);
      expect(row.valid_to).toBeNull();
    }
    // Verified attestation with the snapshotDate field absent entirely.
    {
      const s = await setupSingle();
      const result = await applyV2Rule(s.sync, s.v2, {
        verifiedCompleteMaster: { masterSha256: MASTER_SHA, complete: true }
      });
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
    }
    // Positive control: the verified attestation still retires.
    {
      const s = await setupSingle();
      const result = await applyV2Rule(s.sync, s.v2);
      expect(result.status).toBe("COMPLETED");
      expect(result.conflicts.filter((c) => c.type === "AMBIGUOUS_MAPPING").length).toBe(0);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.canonical_id).toBe(s.newCanonicalId);
      expect(mappingRowById(s.handle, s.oldMappingId)?.valid_to).toBe(T2);
    }
  });

  test("master response without Last-Modified gets no completeness attestation and keeps the conflict (refresh pipeline)", async () => {
    const s = await setupSingle();
    const gz = gzipSync(Buffer.from(JSON.stringify(defaultV2Rows()), "utf8"));
    // No Last-Modified header: the snapshot date cannot be verified from
    // the master, so the pipeline must not attest completeness (and must
    // never fall back to the run date). The otherwise-qualifying
    // retirement therefore keeps its AMBIGUOUS_MAPPING conflict.
    const outcome = await runProviderRefreshPipeline({
      provider: "UPSTOX",
      nowIso: T2,
      fetchFn: async () => new Response(gz, { headers: { "content-type": "application/gzip" } }),
      sync: s.sync
    });
    expect(outcome.status).toBe("FAILED");
    expect(outcome.committed).toBe(false);
    expect(outcome.conflicts?.some((c) => c.includes("already mapped to different canonical"))).toBe(true);
    const row = currentMappingRow(s.handle, "UPSTOX", NATIVE)!;
    expect(row.id).toBe(s.oldMappingId);
    expect(row.canonical_id).toBe(s.oldCanonicalId);
    expect(row.valid_to).toBeNull();

    // Positive control: the same master with a valid Last-Modified
    // (2026-12-11) verifies the snapshot date and retires as before.
    const withHeader = await runProviderRefreshPipeline({
      provider: "UPSTOX",
      nowIso: T2,
      fetchFn: async () => new Response(gz, {
        headers: { "content-type": "application/gzip", "last-modified": "Thu, 11 Dec 2026 00:00:00 GMT" }
      }),
      sync: s.sync
    });
    expect(withHeader.status).toBe("COMPLETED");
    expect(withHeader.committed).toBe(true);
    expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.canonical_id).toBe(s.newCanonicalId);
    expect(mappingRowById(s.handle, s.oldMappingId)?.valid_to).toBe(T2);
  });

  test("old contract still present in the complete master (in-scope and raw-only rows) is not retired", async () => {
    // In-scope: the old contract appears in v2 under a different token.
    {
      const s = await setupSingle();
      const v2Rows = [
        niftyIndexRow(),
        niftyOptionRow(47996, 24300, "PE", NEW_EXPIRY_ISO),
        niftyOptionRow(48996, 27300, "CE", OLD_EXPIRY_ISO),
        ...bseCanaryRows()
      ];
      const result = await applyV2Rule(s.sync, buildV2(v2Rows));
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.canonical_id).toBe(s.oldCanonicalId);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
    }
    // Raw-only: the old contract row is present in the raw master but
    // filtered out of the in-scope batch (BSE_FO row for the NSE NIFTY
    // underlying). Absence must still fail — the batch alone would pass.
    {
      const s = await setupSingle();
      const rawOnlyOldRow = {
        segment: "BSE_FO", name: "NIFTY", exchange: "BSE", instrument_type: "OPTIDX", option_type: "CE",
        instrument_key: "BSE_FO|47996", underlying_key: "NSE_INDEX|Nifty 50", underlying_type: "INDEX",
        expiry: OLD_EXPIRY_ISO, strike_price: 27300, lot_size: 65, tick_size: 5,
        freeze_quantity: 1755, trading_symbol: "NIFTY 27300 CE", exchange_token: "47996"
      };
      const v2Rows = [niftyIndexRow(), niftyOptionRow(47996, 24300, "PE", NEW_EXPIRY_ISO), rawOnlyOldRow, ...bseCanaryRows()];
      const v2 = buildV2(v2Rows);
      // The filtered batch does not contain the old contract...
      expect(v2.batch.instruments.some((i) => i.canonicalId === s.oldCanonicalId)).toBe(false);
      // ...but the retained raw identity set does.
      const result = await applyV2Rule(s.sync, v2);
      expect(result.status).toBe("FAILED");
      expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.canonical_id).toBe(s.oldCanonicalId);
      expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
    }
  });

  test("expiry-day old contract is not retired (generator and apply both reject)", async () => {
    const s = await setupSingle({ oldExpiryIso: "2026-12-11T15:00:00+05:30" });
    const { report } = await generateExpiryRetirementDescriptorFromMaster(s.handle, s.v2Rows, {
      generatedAt: T2, snapshotDate: SNAPSHOT, masterSha256: MASTER_SHA
    });
    expect(report.accepted).toBe(0);
    expect(report.rejected[0]?.reason).toContain("not strictly before");

    const result = await applyV2Rule(s.sync, s.v2);
    expect(result.status).toBe("FAILED");
    expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
    expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.canonical_id).toBe(s.oldCanonicalId);
  });

  test("missing contract evidence (no contractObservedAt) is not retired", async () => {
    const s = await setupSingle({ withObservedAt: false });
    const { report } = await generateExpiryRetirementDescriptorFromMaster(s.handle, s.v2Rows, {
      generatedAt: T2, snapshotDate: SNAPSHOT, masterSha256: MASTER_SHA
    });
    expect(report.accepted).toBe(0);
    expect(report.rejected[0]?.reason).toContain("evidence");

    const result = await applyV2Rule(s.sync, s.v2);
    expect(result.status).toBe("FAILED");
    expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
    expect(currentMappingRow(s.handle, "UPSTOX", NATIVE)?.valid_to).toBeNull();
  });

  test("FYERS never retires, even with complete UPSTOX rule evidence attached", async () => {
    const { handle, repo, sync } = setup();
    const v1Rows = [niftyIndexRow(), niftyOptionRow(47996, 27300, "CE", OLD_EXPIRY_ISO)];
    const v1 = buildUpstoxImport(v1Rows, { now: T1, sourceVersion: "v1", sourceObservedAt: T1 });
    const fyersV1 = {
      ...v1.batch,
      provider: "FYERS" as const,
      mappings: v1.batch.mappings.map((m) => ({ ...m, provider: "FYERS" as const }))
    };
    expect((await sync.applyBatch(fyersV1)).status).toBe("COMPLETED");
    const oldCanonicalId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;

    const v2 = buildV2(defaultV2Rows());
    const fyersV2 = {
      ...v2.batch,
      provider: "FYERS" as const,
      mappings: v2.batch.mappings.map((m) => ({ ...m, provider: "FYERS" as const }))
    };
    const result = await sync.applyCompleteProviderSnapshot(fyersV2, {
      provider: "FYERS",
      coverage: FYERS_COVERAGE,
      activeNativeIdentifiers: new Set(fyersV2.mappings.map((m) => m.nativeIdentifier)),
      now: T2,
      verifiedCompleteMaster: v2.verifiedCompleteMaster,
      masterContractIdentityKeys: v2.masterContractIdentityKeys,
      masterRawContractIdentityKeys: v2.masterRawContractIdentityKeys,
      pinnedMasterRowsByNativeIdentifier: v2.pinnedMasterRowsByNativeIdentifier,
      masterSha256: MASTER_SHA,
      snapshotDate: SNAPSHOT
    });
    expect(result.status).toBe("FAILED");
    expect(result.conflicts.some((x) => x.type === "AMBIGUOUS_MAPPING")).toBe(true);
    expect((await repo.getCurrentMapping("FYERS", NATIVE))?.canonicalId).toBe(oldCanonicalId);
    expect(currentMappingRow(handle, "FYERS", NATIVE)?.valid_to).toBeNull();
  });

  test("atomic rollback: a second non-qualifying row rolls back the first retirement (neither close nor insert)", async () => {
    const { handle, repo, sync } = setup();
    const v1Rows = [
      niftyIndexRow(),
      niftyOptionRow(47996, 27300, "CE", OLD_EXPIRY_ISO),
      niftyOptionRow(47997, 27350, "PE", OLD_EXPIRY_ISO),
      ...bseCanaryRows()
    ];
    const v1 = buildUpstoxImport(v1Rows, { now: T1, sourceVersion: "v1", sourceObservedAt: T1 });
    expect((await sync.applyCompleteProviderSnapshot(v1.batch, v1.reconciliation)).status).toBe("COMPLETED");
    const v2Rows = [
      niftyIndexRow(),
      niftyOptionRow(47996, 24300, "PE", NEW_EXPIRY_ISO),
      niftyOptionRow(47997, 24350, "CE", NEW_EXPIRY_ISO),
      // Second row's old contract is still present in the raw master: it
      // must keep its conflict and roll back the first retirement too.
      niftyOptionRow(48997, 27350, "PE", OLD_EXPIRY_ISO),
      ...bseCanaryRows()
    ];
    const v2 = buildV2(v2Rows);
    const canon = (b: typeof v1.batch, native: string) => b.mappings.find((m) => m.nativeIdentifier === native)!.canonicalId;
    const result = await applyV2Rule(sync, v2);
    expect(result.status).toBe("FAILED");
    for (const native of ["NSE_FO|47996", "NSE_FO|47997"]) {
      const row = currentMappingRow(handle, "UPSTOX", native)!;
      expect(row.canonical_id).toBe(canon(v1.batch, native));
      expect(row.valid_to).toBeNull();
    }
    expect(await repo.getInstrumentByCanonicalId(canon(v2.batch, "NSE_FO|47996"))).toBeNull();
    expect(await repo.getInstrumentByCanonicalId(canon(v2.batch, "NSE_FO|47997"))).toBeNull();
  });
});

describe("retirement audit visibility (count + per-run details)", () => {
  test("sync result and run record carry retirements count and details; 0/empty when nothing retires", async () => {
    const { repo, sync } = setup();
    const v1Rows = [niftyIndexRow(), niftyOptionRow(47996, 27300, "CE", OLD_EXPIRY_ISO), ...bseCanaryRows()];
    const v1 = buildUpstoxImport(v1Rows, {
      now: T1, sourceVersion: "v1", sourceObservedAt: T1
    });
    const r1 = await sync.applyCompleteProviderSnapshot(v1.batch, v1.reconciliation);
    expect(r1.status).toBe("COMPLETED");
    expect(r1.counts.retirements).toBe(0);
    const run1 = await repo.getSyncRun(r1.runId);
    expect(run1).not.toBeNull();
    expect((JSON.parse(run1!.countsJson) as { retirements: number }).retirements).toBe(0);
    expect((JSON.parse(run1!.metadataJson!) as { retirements: unknown[] }).retirements).toEqual([]);

    const oldCanonicalId = v1.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
    const v2 = buildV2(defaultV2Rows());
    const newCanonicalId = v2.batch.mappings.find((m) => m.nativeIdentifier === NATIVE)!.canonicalId;
    const r2 = await applyV2Rule(sync, v2);
    expect(r2.status).toBe("COMPLETED");
    expect(r2.counts.retirements).toBe(1);
    const run2 = await repo.getSyncRun(r2.runId);
    expect(run2).not.toBeNull();
    expect((JSON.parse(run2!.countsJson) as { retirements: number }).retirements).toBe(1);
    const meta2 = JSON.parse(run2!.metadataJson!) as {
      retirements: unknown[];
      reconciliation?: unknown;
    };
    expect(meta2.retirements).toEqual([{
      nativeIdentifier: NATIVE,
      oldCanonicalId,
      newCanonicalId,
      oldExpiry: "2026-12-01",
      reason: "EXPIRED_TOKEN_REUSED"
    }]);
    // Reconciliation metadata survives the retirement-details merge.
    expect(meta2.reconciliation).toBeDefined();

    // A repeat run retires nothing: count 0 and empty details.
    const r3 = await applyV2Rule(sync, v2);
    expect(r3.status).toBe("COMPLETED");
    expect(r3.counts.retirements).toBe(0);
    const run3 = await repo.getSyncRun(r3.runId);
    expect((JSON.parse(run3!.countsJson) as { retirements: number }).retirements).toBe(0);
    expect((JSON.parse(run3!.metadataJson!) as { retirements: unknown[] }).retirements).toEqual([]);
  });

  test("pipeline outcome (child IPC counts) carries the retirement count", async () => {
    const s = await setupSingle();
    const gz = gzipSync(Buffer.from(JSON.stringify(defaultV2Rows()), "utf8"));
    const outcome = await runProviderRefreshPipeline({
      provider: "UPSTOX",
      nowIso: T2,
      runId: "retirement-audit-pipeline-run",
      fetchFn: async () => new Response(gz, {
        headers: { "content-type": "application/gzip", "last-modified": "Thu, 11 Dec 2026 00:00:00 GMT" }
      }),
      sync: s.sync
    });
    expect(outcome.status).toBe("COMPLETED");
    expect(outcome.committed).toBe(true);
    expect(outcome.counts.retirements).toBe(1);
    const run = await s.repo.getSyncRun("retirement-audit-pipeline-run");
    expect(run).not.toBeNull();
    expect((JSON.parse(run!.countsJson) as { retirements: number }).retirements).toBe(1);
    expect((JSON.parse(run!.metadataJson!) as { retirements: unknown[] }).retirements).toEqual([{
      nativeIdentifier: NATIVE,
      oldCanonicalId: s.oldCanonicalId,
      newCanonicalId: s.newCanonicalId,
      oldExpiry: "2026-12-01",
      reason: "EXPIRED_TOKEN_REUSED"
    }]);
  });
});

describe("TECHM live contracts remain conflicts for retirement", () => {
  test("130 live TECHM contracts transition (never retire); rule alone keeps all 130 conflicts", async () => {
    const { handle, repo, sync } = setup();
    const eqRow = {
      segment: "NSE_EQ", name: "TECH MAHINDRA LTD", exchange: "NSE", isin: ISIN,
      instrument_type: "EQ", instrument_key: `NSE_EQ|${ISIN}`, lot_size: 1,
      freeze_quantity: 100000, exchange_token: "11536", tick_size: 0.05,
      trading_symbol: "TECHM", short_name: "TECHM"
    };
    const techmOption = (i: number, strike: number) => ({
      segment: "NSE_FO", name: "TECHM", exchange: "NSE", instrument_type: "OPTSTK", option_type: "CE",
      instrument_key: `NSE_FO|${45970 + i}`, underlying_key: `NSE_EQ|${ISIN}`, underlying_type: "EQ",
      expiry: "2026-12-29T15:00:00+05:30", strike_price: strike, lot_size: 600, tick_size: 0.05,
      freeze_quantity: 10000, trading_symbol: `TECHM26DEC${strike}CE`, exchange_token: String(45970 + i)
    });
    const v1Rows = [eqRow, ...Array.from({ length: 130 }, (_, i) => techmOption(i, 2000 + i * 2)), ...bseCanaryRows()];
    const v1 = buildUpstoxImport(v1Rows, { now: T1, sourceVersion: "v1", sourceObservedAt: T1 });
    expect((await sync.applyCompleteProviderSnapshot(v1.batch, v1.reconciliation)).status).toBe("COMPLETED");
    const countAfterV1 = mappingCount(handle);

    const v2Rows = [eqRow, ...Array.from({ length: 130 }, (_, i) => techmOption(i, 1000 + i)), ...bseCanaryRows()];
    // Retirement generation rejects every live TECHM contract (expiry not before snapshot).
    const retirementGen = await generateExpiryRetirementDescriptorFromMaster(handle, v2Rows, {
      generatedAt: T2, snapshotDate: SNAPSHOT, masterSha256: MASTER_SHA
    });
    expect(retirementGen.report.candidates).toBe(130);
    expect(retirementGen.report.accepted).toBe(0);
    expect(retirementGen.report.rejected.every((r) => r.reason.includes("not strictly before"))).toBe(true);

    // The deterministic rule alone (complete verified master, no
    // transitions) must keep all 130 as conflicts and write nothing.
    const v2 = buildV2(v2Rows);
    const ruleOnly = await applyV2Rule(sync, v2);
    expect(ruleOnly.status).toBe("FAILED");
    expect(ruleOnly.conflicts.filter((c) => c.type === "AMBIGUOUS_MAPPING").length).toBe(130);
    expect(mappingCount(handle)).toBe(countAfterV1);

    // Transitions (the reviewed TECHM mechanism) still apply exactly as before.
    const { descriptor: transitionDescriptor, report: transitionReport } =
      await generateMappingTransitionDescriptorFromMaster(handle, v2Rows, { generatedAt: T2 });
    expect(transitionReport).toEqual({ candidates: 130, accepted: 130, rejected: [] });
    await applyMappingTransitionDescriptor(handle, transitionDescriptor, { apply: true, now: new Date(T3) });
    const pending = loadPendingMappingTransitions(handle.db, "UPSTOX");
    expect(pending.length).toBe(130);

    const result = await sync.applyCompleteProviderSnapshot(v2.batch, {
      ...v2.reconciliation,
      transitions: pending
    });
    expect(result.status).toBe("COMPLETED");
    expect(result.conflicts.filter((c) => c.type === "AMBIGUOUS_MAPPING").length).toBe(0);

    // Every TECHM mapping moved by transition only: closed at the transition
    // boundary, no retirement reason recorded anywhere.
    const retiredCount = (handle.sqlite.query(
      "SELECT count(*) as c FROM provider_instrument_mappings WHERE source_meta_json LIKE '%EXPIRED_TOKEN_REUSED%'"
    ).get() as { c: number }).c;
    expect(retiredCount).toBe(0);
    for (const row of transitionDescriptor.transitions) {
      const history = await repo.listMappingHistoryByCanonicalId(row.oldCanonicalId);
      expect(history.length).toBe(1);
      expect(history[0]?.validTo).toBe(T2);
      expect((history[0]?.sourceMeta as { retirement?: unknown } | undefined)?.retirement).toBeUndefined();
      expect((await repo.getCurrentActiveMapping("UPSTOX", row.nativeIdentifier))?.canonicalId).toBe(row.newCanonicalId);
    }
  });
});

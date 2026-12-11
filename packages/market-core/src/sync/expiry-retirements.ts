import { createHash } from "node:crypto";
import type {
  CanonicalInstrument,
  ProviderInstrumentMapping
} from "@markethub/contracts";
import { normalizeStrike } from "../identity";

/**
 * Reviewed expiry-retirement descriptor (EXPIRY_MAPPING_RETIREMENT_PLAN,
 * WP2) — retained as a bootstrap/oracle only. The apply path no longer
 * depends on a descriptor file: it uses the single deterministic rule in
 * `evaluateExpiryRetirementRule` below (plan §9, owner-approved
 * 2026-12-11). A descriptor is an external, versioned, checksummed file
 * listing explicit native-identifier retirements: the stored mapping
 * points at an expired contract and the current master reuses the same
 * provider identifier for a different, live contract. No fuzzy matching,
 * no name/strike inference, no automatic remapping anywhere in this
 * module. The descriptor file itself is never committed to the public
 * repository; generation is read-only with respect to catalogue state
 * (see the database package CLI).
 *
 * Descriptor shape:
 *   { version, provider, generatedAt, snapshotDate, masterSha256,
 *     retirements: [{ provider, nativeIdentifier, oldMappingId,
 *                     oldCanonicalId, newCanonicalId, oldExpiry,
 *                     snapshotDate, masterSha256 }],
 *     checksum }
 * `checksum` is `sha256:<hex>` over the canonical JSON payload (fixed key
 * order, payload without the `checksum` key). `masterSha256` is the bare
 * lowercase hex SHA-256 of the pinned master file bytes.
 *
 * A retirement applies ONLY on an exact match (provider, native identifier,
 * old canonical, new canonical, old mapping id) against a descriptor row,
 * with the run's pinned master SHA-256 equal to the descriptor pin, the
 * provider/segment allowlisted (UPSTOX / NSE_FO only), the old contract
 * expiry strictly before the snapshot date with trusted contract evidence,
 * and the incoming contract expiry on or after the snapshot date. Any
 * stale or changed input rejects (KEEP_CONFLICT) — never a partial match.
 */

export const SUPPORTED_EXPIRY_RETIREMENT_DESCRIPTOR_VERSION = 1;

/** Recorded in `source_meta_json.retirement.reason` on the closed mapping. */
export const EXPIRY_RETIREMENT_REASON = "EXPIRED_TOKEN_REUSED";

/**
 * Explicit retirement allowlist (plan rule 3): only providers/segments whose
 * identifier-reuse behaviour is established and documented. FYERS is
 * deliberately absent until its reuse behaviour is established.
 */
export const EXPIRY_RETIREMENT_ALLOWLIST: ReadonlyArray<{ provider: string; segment: string }> = [
  { provider: "UPSTOX", segment: "NSE_FO" }
];

export interface ExpiryRetirementDescriptorRow {
  provider: string;
  nativeIdentifier: string;
  oldMappingId: number;
  oldCanonicalId: string;
  newCanonicalId: string;
  oldExpiry: string;
  snapshotDate: string;
  masterSha256: string;
}

export interface ExpiryRetirementDescriptor {
  version: number;
  provider: string;
  generatedAt: string;
  snapshotDate: string;
  masterSha256: string;
  retirements: ExpiryRetirementDescriptorRow[];
  checksum: string;
}

export class ExpiryRetirementDescriptorError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ExpiryRetirementDescriptorError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new ExpiryRetirementDescriptorError(code, message);
}

const CHECKSUM_RE = /^sha256:[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Normalizes a master SHA-256 (`sha256:<hex>` or bare hex, any case) to bare lowercase hex; null when invalid. */
export function normalizeMasterSha256(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const bare = value.trim().replace(/^sha256:/i, "").toLowerCase();
  return SHA256_HEX_RE.test(bare) ? bare : null;
}

/** SHA-256 (hex) over the UTF-8 of JSON.stringify(canonical payload without the checksum key). */
export function computeExpiryRetirementDescriptorChecksum(payloadWithoutChecksum: unknown): string {
  const hex = createHash("sha256").update(JSON.stringify(payloadWithoutChecksum), "utf8").digest("hex");
  return `sha256:${hex}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reqString(obj: Record<string, unknown>, field: string, ctx: string): string {
  const value = obj[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    fail("INVALID_DESCRIPTOR", `${ctx}: field "${field}" must be a non-empty string`);
  }
  return value as string;
}

function isIsoUtc(value: string): boolean {
  return ISO_UTC_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function isDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const DESCRIPTOR_KEYS = new Set(["version", "provider", "generatedAt", "snapshotDate", "masterSha256", "retirements", "checksum"]);
const ROW_KEYS = new Set(["provider", "nativeIdentifier", "oldMappingId", "oldCanonicalId", "newCanonicalId", "oldExpiry", "snapshotDate", "masterSha256"]);

function canonicalRow(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: raw.provider,
    nativeIdentifier: raw.nativeIdentifier,
    oldMappingId: raw.oldMappingId,
    oldCanonicalId: raw.oldCanonicalId,
    newCanonicalId: raw.newCanonicalId,
    oldExpiry: raw.oldExpiry,
    snapshotDate: raw.snapshotDate,
    masterSha256: raw.masterSha256
  };
}

/** Canonical payload (fixed key order) used for checksum computation and verification. */
function canonicalPayload(raw: Record<string, unknown>): Record<string, unknown> {
  const rows = Array.isArray(raw.retirements)
    ? raw.retirements.map((r) => (isRecord(r) ? canonicalRow(r) : r))
    : raw.retirements;
  return {
    version: raw.version,
    provider: raw.provider,
    generatedAt: raw.generatedAt,
    snapshotDate: raw.snapshotDate,
    masterSha256: raw.masterSha256,
    retirements: rows
  };
}

/**
 * Parses and structurally validates descriptor file text: checksum integrity
 * over the canonical payload first, then supported version, provider,
 * snapshot pin and per-row completeness (a row whose old expiry is not
 * strictly before its snapshot date is not a reviewed retirement).
 * Database-state validation lives in `evaluateExpiryRetirement` and the
 * apply path.
 */
export function parseExpiryRetirementDescriptor(raw: string): ExpiryRetirementDescriptor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail("INVALID_DESCRIPTOR", `Descriptor file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) fail("INVALID_DESCRIPTOR", "Descriptor file must contain a JSON object");
  for (const key of Object.keys(parsed)) {
    if (!DESCRIPTOR_KEYS.has(key)) fail("INVALID_DESCRIPTOR", `descriptor: unknown field "${key}"`);
  }

  const checksum = parsed.checksum;
  if (typeof checksum !== "string" || !CHECKSUM_RE.test(checksum)) {
    fail("INVALID_DESCRIPTOR", 'Descriptor field "checksum" must be a "sha256:<64 hex>" string');
  }
  const computed = computeExpiryRetirementDescriptorChecksum(canonicalPayload(parsed));
  if (computed !== checksum) {
    fail("CHECKSUM_MISMATCH", `Descriptor checksum mismatch: file declares ${checksum}, computed ${computed}`);
  }

  if (parsed.version !== SUPPORTED_EXPIRY_RETIREMENT_DESCRIPTOR_VERSION) {
    fail(
      "UNSUPPORTED_VERSION",
      `Unsupported expiry-retirement descriptor version: ${JSON.stringify(parsed.version)} (supported: ${SUPPORTED_EXPIRY_RETIREMENT_DESCRIPTOR_VERSION})`
    );
  }
  const provider = reqString(parsed, "provider", "descriptor");
  if (provider !== "UPSTOX") {
    fail("UNSUPPORTED_PROVIDER", `Expiry-retirement descriptors are supported for UPSTOX only (got "${provider}")`);
  }
  const generatedAt = reqString(parsed, "generatedAt", "descriptor");
  if (!isIsoUtc(generatedAt)) {
    fail("INVALID_DESCRIPTOR", `descriptor: generatedAt "${generatedAt}" must be an ISO-8601 UTC timestamp`);
  }
  const snapshotDate = reqString(parsed, "snapshotDate", "descriptor");
  if (!isDateString(snapshotDate)) {
    fail("INVALID_DESCRIPTOR", `descriptor: snapshotDate "${snapshotDate}" must be a valid YYYY-MM-DD date`);
  }
  const masterSha256Raw = reqString(parsed, "masterSha256", "descriptor");
  const masterSha256 = normalizeMasterSha256(masterSha256Raw);
  if (!masterSha256) {
    fail("INVALID_DESCRIPTOR", `descriptor: masterSha256 "${masterSha256Raw}" must be a SHA-256 hex digest`);
  }
  if (!Array.isArray(parsed.retirements)) {
    fail("INVALID_DESCRIPTOR", 'Descriptor field "retirements" must be an array');
  }

  const rows: ExpiryRetirementDescriptorRow[] = [];
  const seenNative = new Set<string>();
  const seenMappingId = new Set<number>();
  parsed.retirements.forEach((rawRow: unknown, i: number) => {
    const ctx = `retirements[${i}]`;
    if (!isRecord(rawRow)) fail("INVALID_DESCRIPTOR", `${ctx} must be an object`);
    for (const key of Object.keys(rawRow)) {
      if (!ROW_KEYS.has(key)) fail("INVALID_DESCRIPTOR", `${ctx}: unknown field "${key}"`);
    }
    const rowProvider = reqString(rawRow, "provider", ctx);
    if (rowProvider !== "UPSTOX") {
      fail("INVALID_DESCRIPTOR", `${ctx}: provider "${rowProvider}" is not allowlisted for expiry retirement`);
    }
    const nativeIdentifier = reqString(rawRow, "nativeIdentifier", ctx);
    const oldMappingId = rawRow.oldMappingId;
    if (typeof oldMappingId !== "number" || !Number.isInteger(oldMappingId) || oldMappingId <= 0) {
      fail("INVALID_DESCRIPTOR", `${ctx}: oldMappingId must be a positive integer`);
    }
    const oldCanonicalId = reqString(rawRow, "oldCanonicalId", ctx);
    const newCanonicalId = reqString(rawRow, "newCanonicalId", ctx);
    if (oldCanonicalId === newCanonicalId) {
      fail("INVALID_DESCRIPTOR", `${ctx}: oldCanonicalId and newCanonicalId must differ`);
    }
    const oldExpiry = reqString(rawRow, "oldExpiry", ctx);
    if (!isDateString(oldExpiry)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: oldExpiry "${oldExpiry}" must be a valid YYYY-MM-DD date`);
    }
    const rowSnapshotDate = reqString(rawRow, "snapshotDate", ctx);
    if (!isDateString(rowSnapshotDate)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: snapshotDate "${rowSnapshotDate}" must be a valid YYYY-MM-DD date`);
    }
    if (rowSnapshotDate !== snapshotDate) {
      fail("INVALID_DESCRIPTOR", `${ctx}: snapshotDate "${rowSnapshotDate}" does not match descriptor snapshotDate "${snapshotDate}"`);
    }
    if (!(oldExpiry < rowSnapshotDate)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: oldExpiry "${oldExpiry}" must be strictly before snapshotDate "${rowSnapshotDate}"`);
    }
    const rowMasterSha256Raw = reqString(rawRow, "masterSha256", ctx);
    const rowMasterSha256 = normalizeMasterSha256(rowMasterSha256Raw);
    if (!rowMasterSha256) {
      fail("INVALID_DESCRIPTOR", `${ctx}: masterSha256 "${rowMasterSha256Raw}" must be a SHA-256 hex digest`);
    }
    if (rowMasterSha256 !== masterSha256) {
      fail("INVALID_DESCRIPTOR", `${ctx}: masterSha256 does not match descriptor masterSha256`);
    }
    if (seenNative.has(nativeIdentifier)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: duplicate nativeIdentifier "${nativeIdentifier}"`);
    }
    seenNative.add(nativeIdentifier);
    if (seenMappingId.has(oldMappingId)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: duplicate oldMappingId ${oldMappingId}`);
    }
    seenMappingId.add(oldMappingId);
    rows.push({
      provider: rowProvider,
      nativeIdentifier,
      oldMappingId,
      oldCanonicalId,
      newCanonicalId,
      oldExpiry,
      snapshotDate: rowSnapshotDate,
      masterSha256: rowMasterSha256
    });
  });

  return {
    version: parsed.version as number,
    provider,
    generatedAt,
    snapshotDate,
    masterSha256,
    retirements: rows,
    checksum
  };
}

/** Builds a checksummed descriptor from rows (generator output). Rows are sorted by native identifier for determinism. */
export function buildExpiryRetirementDescriptor(args: {
  generatedAt: string;
  snapshotDate: string;
  masterSha256: string;
  retirements: ExpiryRetirementDescriptorRow[];
}): ExpiryRetirementDescriptor {
  const masterSha256 = normalizeMasterSha256(args.masterSha256) ?? args.masterSha256;
  const rows = [...args.retirements]
    .sort((a, b) => a.nativeIdentifier.localeCompare(b.nativeIdentifier))
    .map((r) => ({
      provider: r.provider,
      nativeIdentifier: r.nativeIdentifier,
      oldMappingId: r.oldMappingId,
      oldCanonicalId: r.oldCanonicalId,
      newCanonicalId: r.newCanonicalId,
      oldExpiry: r.oldExpiry,
      snapshotDate: r.snapshotDate,
      masterSha256: normalizeMasterSha256(r.masterSha256) ?? r.masterSha256
    }));
  const payload: Record<string, unknown> = {
    version: SUPPORTED_EXPIRY_RETIREMENT_DESCRIPTOR_VERSION,
    provider: "UPSTOX",
    generatedAt: args.generatedAt,
    snapshotDate: args.snapshotDate,
    masterSha256,
    retirements: rows
  };
  return { ...payload, retirements: rows, checksum: computeExpiryRetirementDescriptorChecksum(payload) } as ExpiryRetirementDescriptor;
}

/** The incoming mapping conflict under evaluation (exact-match candidate). */
export interface ExpiryRetirementCandidate {
  provider: string;
  nativeIdentifier: string;
  /** Incoming mapping segment (provider segment value, e.g. NSE_FO). */
  segment?: string | undefined;
  /** Stored current mapping segment. */
  currentSegment?: string | undefined;
  oldCanonicalId: string;
  newCanonicalId: string;
  /** Stored current mapping row id (database primary key). */
  oldMappingId?: number | null | undefined;
  oldValidFrom?: string | undefined;
  incomingValidFrom?: string | undefined;
}

export interface ExpiryRetirementContractEvidence {
  expiryDate?: string | null | undefined;
  contractSource?: string | null | undefined;
  contractObservedAt?: string | null | undefined;
}

export interface ExpiryRetirementEvidence {
  oldContract: ExpiryRetirementContractEvidence | null;
  newContract: ExpiryRetirementContractEvidence | null;
}

export type ExpiryRetirementEvaluation =
  | { applies: true; row: ExpiryRetirementDescriptorRow }
  | { applies: false; reason: string };

function reject(reason: string): ExpiryRetirementEvaluation {
  return { applies: false, reason };
}

/**
 * Pure retirement matcher. A retirement applies ONLY when every check
 * passes: allowlisted provider/segment, run master SHA-256 equal to the
 * descriptor pin, an exact descriptor-row match (provider, native
 * identifier, old canonical, new canonical, old mapping id), the old
 * contract expiry strictly before the snapshot date with trusted
 * contractSource/contractObservedAt evidence, the incoming contract expiry
 * on or after the snapshot date, and a valid temporal boundary (incoming
 * valid_from strictly after the old mapping's valid_from). Any failure
 * rejects with a reason code; the caller keeps the ordinary conflict.
 */
export function evaluateExpiryRetirement(args: {
  descriptor?: ExpiryRetirementDescriptor | null | undefined;
  runMasterSha256?: string | null | undefined;
  runSnapshotDate?: string | null | undefined;
  candidate: ExpiryRetirementCandidate;
  evidence: ExpiryRetirementEvidence;
}): ExpiryRetirementEvaluation {
  const { descriptor, candidate, evidence } = args;
  if (!descriptor) return reject("NO_DESCRIPTOR");
  if (!EXPIRY_RETIREMENT_ALLOWLIST.some((a) => a.provider === candidate.provider && a.segment === candidate.segment)) {
    return reject("PROVIDER_SEGMENT_NOT_ALLOWLISTED");
  }
  if (!EXPIRY_RETIREMENT_ALLOWLIST.some((a) => a.provider === candidate.provider && a.segment === candidate.currentSegment)) {
    return reject("CURRENT_SEGMENT_NOT_ALLOWLISTED");
  }
  const runSha = normalizeMasterSha256(args.runMasterSha256);
  if (!runSha) return reject("RUN_MASTER_SHA_MISSING");
  if (runSha !== normalizeMasterSha256(descriptor.masterSha256)) return reject("MASTER_SHA_MISMATCH");
  const runSnapshotDate = args.runSnapshotDate ?? "";
  if (!isDateString(runSnapshotDate)) return reject("RUN_SNAPSHOT_DATE_INVALID");

  const row = descriptor.retirements.find(
    (r) => r.provider === candidate.provider && r.nativeIdentifier === candidate.nativeIdentifier
  );
  if (!row) return reject("NO_MATCHING_RETIREMENT_ROW");
  if (normalizeMasterSha256(row.masterSha256) !== runSha) return reject("ROW_MASTER_SHA_MISMATCH");
  if (row.oldCanonicalId !== candidate.oldCanonicalId) return reject("STALE_OLD_CANONICAL");
  if (row.newCanonicalId !== candidate.newCanonicalId) return reject("STALE_NEW_CANONICAL");
  if (candidate.oldMappingId == null || row.oldMappingId !== candidate.oldMappingId) return reject("STALE_OLD_MAPPING_ID");
  if (row.snapshotDate > runSnapshotDate) return reject("STALE_SNAPSHOT_DATE");
  if (!isDateString(row.oldExpiry) || !(row.oldExpiry < row.snapshotDate)) return reject("DESCRIPTOR_OLD_EXPIRY_INVALID");

  const oldContract = evidence.oldContract;
  if (!oldContract || !oldContract.expiryDate) return reject("OLD_CONTRACT_EXPIRY_MISSING");
  if (oldContract.expiryDate !== row.oldExpiry) return reject("STALE_OLD_EXPIRY");
  if (!(oldContract.expiryDate < runSnapshotDate)) return reject("OLD_CONTRACT_NOT_EXPIRED");
  if (
    typeof oldContract.contractSource !== "string" || oldContract.contractSource.trim().length === 0 ||
    typeof oldContract.contractObservedAt !== "string" || oldContract.contractObservedAt.trim().length === 0 ||
    Number.isNaN(Date.parse(oldContract.contractObservedAt))
  ) {
    return reject("OLD_CONTRACT_EVIDENCE_MISSING");
  }

  const newContract = evidence.newContract;
  if (!newContract || !newContract.expiryDate) return reject("NEW_CONTRACT_EXPIRY_MISSING");
  if (!(newContract.expiryDate >= runSnapshotDate)) return reject("NEW_CONTRACT_EXPIRED_BEFORE_SNAPSHOT");

  if (!candidate.oldValidFrom || !candidate.incomingValidFrom || !(candidate.incomingValidFrom > candidate.oldValidFrom)) {
    return reject("BOUNDARY_INVALID");
  }
  return { applies: true, row };
}

/**
 * ---------------------------------------------------------------------------
 * Deterministic expiry-retirement rule (plan §9, owner-approved 2026-12-11).
 *
 * This is the ONLY retirement rule used by the apply path. A mapping
 * retires only when ALL eight conditions hold; any failure or uncertainty
 * means KEEP_CONFLICT (the ordinary AMBIGUOUS_MAPPING conflict):
 *
 *  1. Exact collision: same provider + native identifier, stored current
 *     mapping to a different canonical than the incoming row.
 *  2. Provider/segment allowlist UPSTOX/NSE_FO (stored and incoming).
 *  3. Verified complete master snapshot: the run's master SHA-256 and
 *     snapshot date are known and the master was fully
 *     downloaded/decompressed/parsed and passed importer validation.
 *     Completeness is established by the refresh pipeline only after the
 *     streaming download finishes without error (non-2xx, empty body,
 *     truncated gzip, malformed/truncated JSON and byte/row limits all
 *     fail closed), the incremental JSON parser reaches the end of the
 *     top-level array, and `validateCompleteImportReport` passes; only
 *     then does the pipeline attest `complete: true` with the raw-bytes
 *     SHA-256 and the actual snapshot date. A downloaded file is not
 *     automatically a complete snapshot.
 *  4. Old derivative expiry strictly before the snapshot date, with
 *     trusted contractSource/contractObservedAt evidence.
 *  5. Old contract ABSENT from the complete master, checked by exact
 *     contract identity (underlying, expiry, strike, option type) —
 *     never canonical ID strings, never name similarity. Absence is
 *     evaluated against the complete parsed master: the importer retains
 *     the identity set (and pinned raw rows) from ALL raw rows before
 *     product-scope filtering, not from the filtered in-scope batch. When
 *     the old contract's raw underlying key is known, the raw-underlying
 *     identity set is mandatory evidence: its absence rejects
 *     (RAW_CONTRACT_IDENTITY_KEYS_MISSING) instead of skipping the check.
 *  6. Incoming contract present, valid and independently verified: its
 *     pinned master row derives the incoming contract identity and its
 *     expiry is on or after the snapshot date.
 *  7. Raw instrument_key / exchange_token relationship rechecked during
 *     apply against the pinned master row: stored and incoming tokens
 *     both equal the pinned row's exchange_token (the reused token) and
 *     both instrument_keys equal the pinned row's instrument_key.
 *  8. Atomic closure (valid_to = deterministic boundary = new mapping
 *     valid_from > old valid_from) and insertion with full audit history
 *     and recorded reason EXPIRED_TOKEN_REUSED, old expiry, snapshot
 *     date/hash (performed by the repository inside the apply tx).
 *
 * The snapshot date is the actual verified date of the master being
 * applied, never a pinned descriptor date.
 */

/** Attestation that one master snapshot is verified complete (condition 3). */
export interface VerifiedCompleteMasterSnapshot {
  /** Bare lowercase hex SHA-256 of the raw received master bytes. */
  masterSha256: string;
  /** Actual verified snapshot date of the master being applied (YYYY-MM-DD). */
  snapshotDate: string;
  /** True only after full download/decompress/parse + importer validation. */
  complete: boolean;
  rowsSeen?: number;
}

/** Exact contract identity (condition 5): underlying, expiry, strike, option type. */
export interface MasterContractIdentity {
  underlyingCanonicalId: string;
  expiryDate: string;
  strikeNormalized: string | null;
  optionType: string | null;
}

/** One raw master row retained from the complete parsed master (conditions 5–7). */
export interface PinnedMasterRow {
  nativeIdentifier: string;
  instrumentKey: string;
  exchangeToken: string | null;
  exchange: string;
  segment: string;
  underlyingKey: string | null;
  contractIdentity: MasterContractIdentity | null;
  contractIdentityKey: string | null;
  rawContractIdentityKey: string | null;
}

/** Audit record written by a deterministic-rule retirement (condition 8). */
export interface ExpiryRetirementRecord {
  provider: string;
  nativeIdentifier: string;
  oldMappingId: number | null;
  oldCanonicalId: string;
  newCanonicalId: string;
  oldExpiry: string;
  snapshotDate: string;
  masterSha256: string;
  contractIdentityKey: string;
}

/** Deterministic key for an exact contract identity (never a canonical ID string). */
export function masterContractIdentityKey(identity: MasterContractIdentity): string {
  const strike = identity.strikeNormalized ? normalizeStrike(identity.strikeNormalized) : "";
  return [identity.underlyingCanonicalId, identity.expiryDate, strike, identity.optionType ?? ""].join("\u0000");
}

/** Raw-underlying variant of the exact contract identity key (underlying_key based). */
export function rawMasterContractIdentityKey(
  underlyingKey: string,
  expiryDate: string,
  strikeNormalized: string | null,
  optionType: string | null
): string {
  const strike = strikeNormalized ? normalizeStrike(strikeNormalized) : "";
  return [underlyingKey, expiryDate, strike, optionType ?? ""].join("\u0000");
}

export interface DerivativeIdentitySource {
  underlyingCanonicalId?: string | null | undefined;
  expiryDate?: string | null | undefined;
  strike?: number | string | null | undefined;
  strikeNormalized?: string | null | undefined;
  optionType?: string | null | undefined;
}

/**
 * Exact contract identity from a derivative spec, or null when the spec
 * cannot prove one (missing underlying/expiry, invalid strike, or a mixed
 * option/future shape). Futures carry neither strike nor option type;
 * options carry both.
 */
export function contractIdentityFromDerivative(
  derivative: DerivativeIdentitySource | null | undefined
): MasterContractIdentity | null {
  if (!derivative?.underlyingCanonicalId || !derivative.expiryDate) return null;
  const hasStrike = derivative.strike !== undefined && derivative.strike !== null ||
    typeof derivative.strikeNormalized === "string" && derivative.strikeNormalized.length > 0;
  const hasOptionType = typeof derivative.optionType === "string" && derivative.optionType.length > 0;
  if (hasStrike !== hasOptionType) return null;
  let strikeNormalized: string | null = null;
  if (hasStrike) {
    try {
      strikeNormalized = normalizeStrike(
        typeof derivative.strikeNormalized === "string" && derivative.strikeNormalized.length > 0
          ? derivative.strikeNormalized
          : derivative.strike!
      );
    } catch {
      return null;
    }
  }
  return {
    underlyingCanonicalId: derivative.underlyingCanonicalId,
    expiryDate: derivative.expiryDate,
    strikeNormalized,
    optionType: hasOptionType ? derivative.optionType! : null
  };
}

/** Exact contract identity from a canonical instrument, or null when not a derivative. */
export function contractIdentityFromInstrument(
  instrument: CanonicalInstrument | null | undefined
): MasterContractIdentity | null {
  return instrument?.derivative ? contractIdentityFromDerivative(instrument.derivative) : null;
}

/** The incoming mapping collision under deterministic-rule evaluation. */
export interface ExpiryRetirementRuleCandidate {
  provider: string;
  nativeIdentifier: string;
  segment?: string | undefined;
  currentSegment?: string | undefined;
  oldCanonicalId: string;
  newCanonicalId: string;
  oldMappingId?: number | null | undefined;
  oldValidFrom?: string | undefined;
  incomingValidFrom?: string | undefined;
  storedNativeExchangeToken?: string | null | undefined;
  incomingNativeExchangeToken?: string | null | undefined;
  storedInstrumentKey?: string | null | undefined;
  incomingInstrumentKey?: string | null | undefined;
}

export interface ExpiryRetirementRuleContractEvidence extends ExpiryRetirementContractEvidence {
  underlyingCanonicalId?: string | null | undefined;
  strike?: number | string | null | undefined;
  strikeNormalized?: string | null | undefined;
  optionType?: string | null | undefined;
}

export interface ExpiryRetirementRuleEvidence {
  verifiedCompleteMaster?: VerifiedCompleteMasterSnapshot | null | undefined;
  contractIdentityKeys?: ReadonlySet<string> | null | undefined;
  rawContractIdentityKeys?: ReadonlySet<string> | null | undefined;
  pinnedMasterRowsByNativeIdentifier?: ReadonlyMap<string, PinnedMasterRow> | null | undefined;
  oldContract: ExpiryRetirementRuleContractEvidence | null;
  newContract: ExpiryRetirementRuleContractEvidence | null;
  oldUnderlyingKey?: string | null | undefined;
}

export type ExpiryRetirementRuleEvaluation =
  | { applies: true; retirement: ExpiryRetirementRecord }
  | { applies: false; reason: string };

function rejectRule(reason: string): ExpiryRetirementRuleEvaluation {
  return { applies: false, reason };
}

/**
 * Pure deterministic retirement matcher (conditions 1–8 above). Any
 * failed or uncertain condition rejects with a stable reason code; the
 * caller keeps the ordinary AMBIGUOUS_MAPPING conflict.
 */
export function evaluateExpiryRetirementRule(args: {
  candidate: ExpiryRetirementRuleCandidate;
  evidence: ExpiryRetirementRuleEvidence;
}): ExpiryRetirementRuleEvaluation {
  const { candidate, evidence } = args;

  // 1. Exact collision.
  if (
    !candidate.provider || !candidate.nativeIdentifier ||
    !candidate.oldCanonicalId || !candidate.newCanonicalId ||
    candidate.oldCanonicalId === candidate.newCanonicalId
  ) {
    return rejectRule("NOT_EXACT_COLLISION");
  }

  // 2. Provider/segment allowlist (stored and incoming).
  if (!EXPIRY_RETIREMENT_ALLOWLIST.some((a) => a.provider === candidate.provider && a.segment === candidate.segment)) {
    return rejectRule("PROVIDER_SEGMENT_NOT_ALLOWLISTED");
  }
  if (!EXPIRY_RETIREMENT_ALLOWLIST.some((a) => a.provider === candidate.provider && a.segment === candidate.currentSegment)) {
    return rejectRule("CURRENT_SEGMENT_NOT_ALLOWLISTED");
  }

  // 3. Verified complete master snapshot (known SHA-256 + snapshot date).
  // Defense-in-depth: only the verified attestation object counts. A flat
  // masterComplete/masterSha256/snapshotDate combination is never accepted,
  // and a missing snapshot date in the attestation rejects (no fallback).
  const verified = evidence.verifiedCompleteMaster ?? null;
  if (!verified || verified.complete !== true) return rejectRule("MASTER_NOT_VERIFIED_COMPLETE");
  const masterSha256 = normalizeMasterSha256(verified.masterSha256);
  const snapshotDate = verified.snapshotDate ? verified.snapshotDate : null;
  if (!masterSha256 || !snapshotDate || !isDateString(snapshotDate)) {
    return rejectRule("MASTER_NOT_VERIFIED_COMPLETE");
  }
  if (!evidence.contractIdentityKeys || !evidence.pinnedMasterRowsByNativeIdentifier) {
    return rejectRule("MASTER_EVIDENCE_MISSING");
  }

  // 4. Old derivative expiry strictly before the snapshot date, trusted evidence.
  const oldContract = evidence.oldContract;
  if (!oldContract || !oldContract.expiryDate || !isDateString(oldContract.expiryDate)) {
    return rejectRule("OLD_CONTRACT_EXPIRY_MISSING");
  }
  if (!(oldContract.expiryDate < snapshotDate)) return rejectRule("OLD_CONTRACT_NOT_EXPIRED");
  if (
    typeof oldContract.contractSource !== "string" || oldContract.contractSource.trim().length === 0 ||
    typeof oldContract.contractObservedAt !== "string" || oldContract.contractObservedAt.trim().length === 0 ||
    Number.isNaN(Date.parse(oldContract.contractObservedAt))
  ) {
    return rejectRule("OLD_CONTRACT_EVIDENCE_MISSING");
  }

  // 5. Old contract absent from the complete master (exact identity only).
  const oldIdentity = contractIdentityFromDerivative(oldContract);
  if (!oldIdentity) return rejectRule("OLD_CONTRACT_IDENTITY_MISSING");
  const oldIdentityKey = masterContractIdentityKey(oldIdentity);
  if (evidence.contractIdentityKeys.has(oldIdentityKey)) {
    return rejectRule("OLD_CONTRACT_PRESENT_IN_MASTER");
  }
  // Raw-underlying absence check is mandatory when the old contract's
  // underlying key is known: an absent raw identity set must reject
  // (KEEP_CONFLICT), never silently skip the check.
  if (evidence.oldUnderlyingKey && !evidence.rawContractIdentityKeys) {
    return rejectRule("RAW_CONTRACT_IDENTITY_KEYS_MISSING");
  }
  if (evidence.oldUnderlyingKey && evidence.rawContractIdentityKeys) {
    const rawKey = rawMasterContractIdentityKey(
      evidence.oldUnderlyingKey, oldIdentity.expiryDate, oldIdentity.strikeNormalized, oldIdentity.optionType
    );
    if (evidence.rawContractIdentityKeys.has(rawKey)) {
      return rejectRule("OLD_CONTRACT_PRESENT_IN_MASTER");
    }
  }

  // 6. Incoming contract present, valid, expiry on/after the snapshot date.
  const newContract = evidence.newContract;
  if (!newContract || !newContract.expiryDate || !isDateString(newContract.expiryDate)) {
    return rejectRule("NEW_CONTRACT_EXPIRY_MISSING");
  }
  if (!(newContract.expiryDate >= snapshotDate)) return rejectRule("NEW_CONTRACT_EXPIRED_BEFORE_SNAPSHOT");
  const newIdentity = contractIdentityFromDerivative(newContract);
  if (!newIdentity) return rejectRule("NEW_CONTRACT_IDENTITY_MISSING");

  // 7. Raw instrument_key / exchange_token rechecked against the pinned row.
  const pinned = evidence.pinnedMasterRowsByNativeIdentifier.get(candidate.nativeIdentifier);
  if (!pinned) return rejectRule("PINNED_MASTER_ROW_MISSING");
  if (pinned.instrumentKey !== candidate.nativeIdentifier) return rejectRule("PINNED_INSTRUMENT_KEY_MISMATCH");
  if (candidate.incomingInstrumentKey && candidate.incomingInstrumentKey !== pinned.instrumentKey) {
    return rejectRule("PINNED_INSTRUMENT_KEY_MISMATCH");
  }
  if (candidate.storedInstrumentKey && candidate.storedInstrumentKey !== pinned.instrumentKey) {
    return rejectRule("PINNED_INSTRUMENT_KEY_MISMATCH");
  }
  if (!pinned.exchangeToken) return rejectRule("PINNED_TOKEN_MISSING");
  if (candidate.storedNativeExchangeToken !== pinned.exchangeToken) return rejectRule("PINNED_TOKEN_MISMATCH");
  if (candidate.incomingNativeExchangeToken !== pinned.exchangeToken) return rejectRule("PINNED_TOKEN_MISMATCH");
  if (pinned.segment && candidate.segment && pinned.segment !== candidate.segment) {
    return rejectRule("PINNED_SEGMENT_MISMATCH");
  }
  if (!pinned.contractIdentityKey || pinned.contractIdentityKey !== masterContractIdentityKey(newIdentity)) {
    return rejectRule("PINNED_CONTRACT_MISMATCH");
  }

  // 8. Deterministic temporal boundary (atomic closure is the repository's job).
  if (!candidate.oldValidFrom || !candidate.incomingValidFrom || !(candidate.incomingValidFrom > candidate.oldValidFrom)) {
    return rejectRule("BOUNDARY_INVALID");
  }

  return {
    applies: true,
    retirement: {
      provider: candidate.provider,
      nativeIdentifier: candidate.nativeIdentifier,
      oldMappingId: candidate.oldMappingId ?? null,
      oldCanonicalId: candidate.oldCanonicalId,
      newCanonicalId: candidate.newCanonicalId,
      oldExpiry: oldContract.expiryDate,
      snapshotDate,
      masterSha256,
      contractIdentityKey: oldIdentityKey
    }
  };
}

/** A stored current mapping plus its database row id (generator input). */
export interface StoredMappingWithId {
  id: number;
  mapping: ProviderInstrumentMapping;
}

export interface ExpiryRetirementGenerationReport {
  candidates: number;
  accepted: number;
  rejected: Array<{ nativeIdentifier: string; reason: string }>;
}

export interface ExpiryRetirementGenerationResult {
  descriptor: ExpiryRetirementDescriptor;
  report: ExpiryRetirementGenerationReport;
}

/**
 * Read-only descriptor generator (plan WP1/WP2): derives retirements from
 * the current master batch and the stored current mappings. A row is
 * emitted only when every review rule holds: allowlisted UPSTOX/NSE_FO,
 * stored current mapping points at a different canonical than the master
 * derives, the old contract expiry is strictly before the snapshot date
 * with contractSource/contractObservedAt present, the incoming contract
 * expiry is on or after the snapshot date, the old contract is absent
 * from the master batch by exact contract identity, and the native
 * identifier is proven to be the reused exchange token (stored and master
 * nativeExchangeToken present and equal). Rejected candidates are reported
 * with reasons, never silently dropped or guessed. This function never
 * writes mappings or canonicals.
 */
export function generateExpiryRetirementDescriptor(args: {
  generatedAt: string;
  snapshotDate: string;
  masterSha256: string;
  /** Master batch instruments (incoming contract derivation source). */
  masterInstruments: readonly CanonicalInstrument[];
  /** Master batch mappings (native -> master-derived canonical). */
  masterMappings: readonly ProviderInstrumentMapping[];
  /** Stored current mappings by native identifier, with database row ids. */
  storedCurrentByNative: ReadonlyMap<string, StoredMappingWithId>;
  /** Stored canonical instruments by id (old canonicals). */
  storedInstrumentsById: ReadonlyMap<string, CanonicalInstrument>;
  /** Optional reviewed-set restriction: only these old mapping ids may be emitted. */
  onlyOldMappingIds?: ReadonlySet<number> | undefined;
}): ExpiryRetirementGenerationResult {
  const masterSha256 = normalizeMasterSha256(args.masterSha256) ?? args.masterSha256;
  const masterInstrumentById = new Map(args.masterInstruments.map((i) => [i.canonicalId, i]));
  const masterContractIdentityKeys = new Set<string>();
  for (const inst of args.masterInstruments) {
    const identity = contractIdentityFromInstrument(inst);
    if (identity) masterContractIdentityKeys.add(masterContractIdentityKey(identity));
  }
  const rows: ExpiryRetirementDescriptorRow[] = [];
  const rejected: Array<{ nativeIdentifier: string; reason: string }> = [];
  const seenNative = new Set<string>();
  const seenMappingId = new Set<number>();
  let candidates = 0;

  for (const mapping of args.masterMappings) {
    if (mapping.provider !== "UPSTOX") continue;
    const stored = args.storedCurrentByNative.get(mapping.nativeIdentifier);
    if (!stored || stored.mapping.canonicalId === mapping.canonicalId) continue;
    candidates++;
    const nativeIdentifier = mapping.nativeIdentifier;
    const rejectRow = (reason: string) => rejected.push({ nativeIdentifier, reason });

    if (mapping.segment !== "NSE_FO" || stored.mapping.segment !== "NSE_FO") {
      rejectRow("segment is not allowlisted NSE_FO"); continue;
    }
    if (args.onlyOldMappingIds && !args.onlyOldMappingIds.has(stored.id)) {
      rejectRow("old mapping id is not in the reviewed set"); continue;
    }
    if (seenNative.has(nativeIdentifier)) { rejectRow("duplicate native identifier in master"); continue; }
    seenNative.add(nativeIdentifier);
    if (seenMappingId.has(stored.id)) { rejectRow("duplicate old mapping id"); continue; }
    seenMappingId.add(stored.id);

    const oldInstrument = args.storedInstrumentsById.get(stored.mapping.canonicalId);
    const newInstrument = masterInstrumentById.get(mapping.canonicalId);
    if (!oldInstrument?.derivative) { rejectRow("old canonical has no derivative contract"); continue; }
    if (!newInstrument?.derivative) { rejectRow("incoming canonical has no derivative contract"); continue; }
    if (!(oldInstrument.derivative.expiryDate < args.snapshotDate)) {
      rejectRow(`old contract expiry ${oldInstrument.derivative.expiryDate} is not strictly before snapshot date ${args.snapshotDate}`); continue;
    }
    if (!oldInstrument.derivative.contractSource || !oldInstrument.derivative.contractObservedAt) {
      rejectRow("old contract evidence (contractSource/contractObservedAt) missing"); continue;
    }
    if (!(newInstrument.derivative.expiryDate >= args.snapshotDate)) {
      rejectRow(`incoming contract expiry ${newInstrument.derivative.expiryDate} is before snapshot date ${args.snapshotDate}`); continue;
    }
    const oldIdentity = contractIdentityFromDerivative(oldInstrument.derivative);
    if (!oldIdentity || masterContractIdentityKeys.has(masterContractIdentityKey(oldIdentity))) {
      rejectRow("old contract is still present in the master (exact contract identity)"); continue;
    }
    if (
      !stored.mapping.nativeExchangeToken || !mapping.nativeExchangeToken ||
      stored.mapping.nativeExchangeToken !== mapping.nativeExchangeToken
    ) {
      rejectRow("exchange-token provenance not proven (stored/master nativeExchangeToken missing or different)"); continue;
    }

    rows.push({
      provider: "UPSTOX",
      nativeIdentifier,
      oldMappingId: stored.id,
      oldCanonicalId: stored.mapping.canonicalId,
      newCanonicalId: mapping.canonicalId,
      oldExpiry: oldInstrument.derivative.expiryDate,
      snapshotDate: args.snapshotDate,
      masterSha256
    });
  }

  rows.sort((a, b) => a.nativeIdentifier.localeCompare(b.nativeIdentifier));
  const descriptor = buildExpiryRetirementDescriptor({
    generatedAt: args.generatedAt,
    snapshotDate: args.snapshotDate,
    masterSha256,
    retirements: rows
  });
  return { descriptor, report: { candidates, accepted: rows.length, rejected } };
}

import { createHash } from "node:crypto";
import type {
  AuthorizedMappingTransition,
  CanonicalInstrument,
  ProviderInstrumentMapping
} from "@markethub/contracts";
import { computeIdentityKey, normalizeStrike } from "../identity";
import { canonicalIdFromIdentity } from "./import-report";

/**
 * Reviewed mapping-transition descriptor (UPSTOX_MAPPING_TRANSITION_PLAN §3,
 * WP2). A descriptor is an external, versioned, checksummed file listing
 * explicit native-identifier transitions (old stored canonical -> new
 * canonical derived from the current provider master). It is the ONLY source
 * of mapping transitions in production (AD-027): no ratio inference, no fuzzy
 * matching, no automatic remapping anywhere in this module. Generation is
 * read-only with respect to catalogue state; applying a descriptor only
 * inserts `provider_mapping_transitions` rows (see the database package).
 *
 * Descriptor shape (plan §3.3):
 *   { version, provider, generatedAt, sourceVersion?, masterUrl?, basis?,
 *     transitions: [{ transitionId, nativeIdentifier, oldCanonicalId,
 *                     newCanonicalId, effectiveAt, evidence:
 *                       { isin, expiry, optionType, oldStrike, newStrike } }],
 *     checksum }
 * `checksum` is `sha256:<hex>` over JSON.stringify of the payload without
 * the `checksum` key. `transitionId` is deterministic:
 * `sha256:` + first 32 hex chars of sha256(`UPSTOX|<native>|<old>|<new>`).
 */

export const SUPPORTED_MAPPING_TRANSITION_DESCRIPTOR_VERSION = 1;

export interface MappingTransitionDescriptorEvidence {
  isin: string;
  expiry: string;
  optionType: string;
  oldStrike: string;
  newStrike: string;
}

export interface MappingTransitionDescriptorRow {
  transitionId: string;
  nativeIdentifier: string;
  oldCanonicalId: string;
  newCanonicalId: string;
  effectiveAt: string;
  evidence: MappingTransitionDescriptorEvidence;
}

export interface MappingTransitionDescriptor {
  version: number;
  provider: string;
  generatedAt: string;
  sourceVersion?: string;
  masterUrl?: string;
  basis?: string;
  transitions: MappingTransitionDescriptorRow[];
  checksum: string;
}

export class MappingTransitionDescriptorError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MappingTransitionDescriptorError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new MappingTransitionDescriptorError(code, message);
}

const CHECKSUM_RE = /^sha256:[0-9a-f]{64}$/;
const TRANSITION_ID_RE = /^sha256:[0-9a-f]{32}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** SHA-256 (hex) over the UTF-8 of JSON.stringify(payload without the checksum key). */
export function computeMappingTransitionDescriptorChecksum(payloadWithoutChecksum: unknown): string {
  const hex = createHash("sha256").update(JSON.stringify(payloadWithoutChecksum), "utf8").digest("hex");
  return `sha256:${hex}`;
}

/** Deterministic transition id: sha256(`<provider>|<native>|<old>|<new>`) truncated to 32 hex chars. */
export function computeMappingTransitionId(
  provider: string,
  nativeIdentifier: string,
  oldCanonicalId: string,
  newCanonicalId: string
): string {
  const hex = createHash("sha256")
    .update(`${provider}|${nativeIdentifier}|${oldCanonicalId}|${newCanonicalId}`, "utf8")
    .digest("hex");
  return `sha256:${hex.slice(0, 32)}`;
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

/**
 * Parses and structurally validates descriptor file text: checksum integrity
 * first, then supported version, provider, and per-row completeness
 * (evidence included — a row without complete evidence is not "reviewed").
 * Database-state validation (ACTIVE mapping, master-derived target) lives in
 * `validateMappingTransitionDescriptorRows` and the database package.
 */
export function parseMappingTransitionDescriptor(raw: string): MappingTransitionDescriptor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail("INVALID_DESCRIPTOR", `Descriptor file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) fail("INVALID_DESCRIPTOR", "Descriptor file must contain a JSON object");

  const { checksum, ...payload } = parsed;
  if (typeof checksum !== "string" || !CHECKSUM_RE.test(checksum)) {
    fail("INVALID_DESCRIPTOR", 'Descriptor field "checksum" must be a "sha256:<64 hex>" string');
  }
  const computed = computeMappingTransitionDescriptorChecksum(payload);
  if (computed !== checksum) {
    fail("CHECKSUM_MISMATCH", `Descriptor checksum mismatch: file declares ${checksum}, computed ${computed}`);
  }

  if (parsed.version !== SUPPORTED_MAPPING_TRANSITION_DESCRIPTOR_VERSION) {
    fail(
      "UNSUPPORTED_VERSION",
      `Unsupported mapping-transition descriptor version: ${JSON.stringify(parsed.version)} (supported: ${SUPPORTED_MAPPING_TRANSITION_DESCRIPTOR_VERSION})`
    );
  }
  const provider = reqString(parsed, "provider", "descriptor");
  if (provider !== "UPSTOX") {
    fail("UNSUPPORTED_PROVIDER", `Mapping-transition descriptors are supported for UPSTOX only (got "${provider}")`);
  }
  const generatedAt = reqString(parsed, "generatedAt", "descriptor");
  if (!isIsoUtc(generatedAt)) {
    fail("INVALID_DESCRIPTOR", `descriptor: generatedAt "${generatedAt}" must be an ISO-8601 UTC timestamp`);
  }
  if (!Array.isArray(parsed.transitions)) {
    fail("INVALID_DESCRIPTOR", 'Descriptor field "transitions" must be an array');
  }

  const rows: MappingTransitionDescriptorRow[] = [];
  const seenNative = new Set<string>();
  const seenPair = new Set<string>();
  parsed.transitions.forEach((rawRow: unknown, i: number) => {
    const ctx = `transitions[${i}]`;
    if (!isRecord(rawRow)) fail("INVALID_DESCRIPTOR", `${ctx} must be an object`);
    const transitionId = reqString(rawRow, "transitionId", ctx);
    if (!TRANSITION_ID_RE.test(transitionId)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: transitionId "${transitionId}" must be "sha256:<32 hex>"`);
    }
    const nativeIdentifier = reqString(rawRow, "nativeIdentifier", ctx);
    const oldCanonicalId = reqString(rawRow, "oldCanonicalId", ctx);
    const newCanonicalId = reqString(rawRow, "newCanonicalId", ctx);
    if (oldCanonicalId === newCanonicalId) {
      fail("INVALID_DESCRIPTOR", `${ctx}: oldCanonicalId and newCanonicalId must differ`);
    }
    const expectedId = computeMappingTransitionId(provider, nativeIdentifier, oldCanonicalId, newCanonicalId);
    if (transitionId !== expectedId) {
      fail("INVALID_DESCRIPTOR", `${ctx}: transitionId "${transitionId}" does not match computed "${expectedId}"`);
    }
    const effectiveAt = reqString(rawRow, "effectiveAt", ctx);
    if (!isIsoUtc(effectiveAt)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: effectiveAt "${effectiveAt}" must be an ISO-8601 UTC timestamp`);
    }
    if (!isRecord(rawRow.evidence)) fail("INVALID_DESCRIPTOR", `${ctx}.evidence must be an object`);
    const evidence: MappingTransitionDescriptorEvidence = {
      isin: reqString(rawRow.evidence, "isin", `${ctx}.evidence`),
      expiry: reqString(rawRow.evidence, "expiry", `${ctx}.evidence`),
      optionType: reqString(rawRow.evidence, "optionType", `${ctx}.evidence`),
      oldStrike: reqString(rawRow.evidence, "oldStrike", `${ctx}.evidence`),
      newStrike: reqString(rawRow.evidence, "newStrike", `${ctx}.evidence`)
    };
    if (!DATE_RE.test(evidence.expiry)) {
      fail("INVALID_DESCRIPTOR", `${ctx}.evidence: expiry "${evidence.expiry}" must be YYYY-MM-DD`);
    }
    if (evidence.optionType !== "CE" && evidence.optionType !== "PE") {
      fail("INVALID_DESCRIPTOR", `${ctx}.evidence: optionType "${evidence.optionType}" must be CE or PE`);
    }
    if (seenNative.has(nativeIdentifier)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: duplicate nativeIdentifier "${nativeIdentifier}"`);
    }
    seenNative.add(nativeIdentifier);
    const pair = `${oldCanonicalId}\u0000${newCanonicalId}`;
    if (seenPair.has(pair)) {
      fail("INVALID_DESCRIPTOR", `${ctx}: duplicate (oldCanonicalId, newCanonicalId) pair`);
    }
    seenPair.add(pair);
    rows.push({ transitionId, nativeIdentifier, oldCanonicalId, newCanonicalId, effectiveAt, evidence });
  });

  return {
    version: parsed.version as number,
    provider,
    generatedAt,
    ...(typeof parsed.sourceVersion === "string" ? { sourceVersion: parsed.sourceVersion } : {}),
    ...(typeof parsed.masterUrl === "string" ? { masterUrl: parsed.masterUrl } : {}),
    ...(typeof parsed.basis === "string" ? { basis: parsed.basis } : {}),
    transitions: rows,
    checksum
  };
}

/** Builds a checksummed descriptor from validated rows (generator output). */
export function buildMappingTransitionDescriptor(args: {
  provider: string;
  generatedAt: string;
  sourceVersion?: string;
  masterUrl?: string;
  basis?: string;
  transitions: MappingTransitionDescriptorRow[];
}): MappingTransitionDescriptor {
  const payload: Record<string, unknown> = {
    version: SUPPORTED_MAPPING_TRANSITION_DESCRIPTOR_VERSION,
    provider: args.provider,
    generatedAt: args.generatedAt,
    ...(args.sourceVersion !== undefined ? { sourceVersion: args.sourceVersion } : {}),
    ...(args.masterUrl !== undefined ? { masterUrl: args.masterUrl } : {}),
    ...(args.basis !== undefined ? { basis: args.basis } : {}),
    transitions: args.transitions
  };
  return { ...payload, transitions: args.transitions, checksum: computeMappingTransitionDescriptorChecksum(payload) } as MappingTransitionDescriptor;
}

/**
 * Converts one reviewed descriptor row into the durable
 * `AuthorizedMappingTransition` consumed by the refresh apply path. The
 * conversion is deterministic (same descriptor + row always yields the same
 * transition object, including key order), so replay against a stored
 * `provider_mapping_transitions` row compares equal.
 */
export function descriptorRowToAuthorizedTransition(
  descriptor: Pick<MappingTransitionDescriptor, "provider" | "checksum" | "sourceVersion">,
  row: MappingTransitionDescriptorRow
): AuthorizedMappingTransition {
  const sourceVersion = descriptor.sourceVersion;
  return {
    transitionId: row.transitionId,
    provider: descriptor.provider as AuthorizedMappingTransition["provider"],
    nativeIdentifier: row.nativeIdentifier,
    expectedPreviousCanonicalId: row.oldCanonicalId,
    newCanonicalId: row.newCanonicalId,
    effectiveAt: row.effectiveAt,
    corporateActionEvidence: {
      source: "UPSTOX_MAPPING_TRANSITION_DESCRIPTOR",
      reference: descriptor.checksum,
      effectiveAt: row.effectiveAt,
      notes: `isin=${row.evidence.isin} expiry=${row.evidence.expiry} optionType=${row.evidence.optionType} oldStrike=${row.evidence.oldStrike} newStrike=${row.evidence.newStrike}`
    },
    providerMasterEvidence: {
      previous: {
        nativeIdentifier: row.nativeIdentifier,
        canonicalId: row.oldCanonicalId,
        ...(sourceVersion !== undefined ? { sourceVersion } : {})
      },
      current: {
        nativeIdentifier: row.nativeIdentifier,
        canonicalId: row.newCanonicalId,
        ...(sourceVersion !== undefined ? { sourceVersion } : {})
      }
    }
  };
}

/** Strips an optional `ISIN:` prefix from evidence ISIN values (reference descriptors carry it). */
export function normalizeEvidenceIsin(isin: string): string {
  return isin.startsWith("ISIN:") ? isin.slice("ISIN:".length) : isin;
}

/**
 * Recomputes the canonical id the current master derives for a row from the
 * stored old instrument plus the row evidence (same underlying, expiry and
 * option type; new strike). This is the exact derivation the Upstox importer
 * performs, so a descriptor target that does not match it cannot have come
 * from the master for that native identifier.
 */
export function expectedNewCanonicalIdFromEvidence(
  oldInstrument: CanonicalInstrument,
  evidence: MappingTransitionDescriptorEvidence
): string {
  if (!oldInstrument.derivative) {
    throw new Error(`old canonical ${oldInstrument.canonicalId} has no derivative spec`);
  }
  const identityKey = computeIdentityKey({
    exchange: oldInstrument.exchange,
    segment: oldInstrument.segment,
    instrumentCategory: oldInstrument.instrumentCategory,
    canonicalSymbol: oldInstrument.canonicalSymbol,
    derivative: {
      underlyingCanonicalId: oldInstrument.derivative.underlyingCanonicalId,
      expiryDate: evidence.expiry,
      strike: evidence.newStrike,
      optionType: evidence.optionType as "CE" | "PE"
    }
  });
  return canonicalIdFromIdentity(identityKey);
}

export interface StoredMappingState {
  /** Current ACTIVE mapping by native identifier (provider-scoped by caller). */
  activeByNative: ReadonlyMap<string, ProviderInstrumentMapping>;
  /** Canonical instruments by id (old canonicals and their underlyings). */
  instrumentsById: ReadonlyMap<string, CanonicalInstrument>;
  /** Optional master-derived canonical id by native identifier (strongest check). */
  masterDerivedByNative?: ReadonlyMap<string, string>;
}

/**
 * Validates every descriptor row against stored DB state (and, when supplied,
 * the master-derived target). Returns all errors; an empty list means the
 * descriptor is fully reviewed and consistent. Rows already consumed by a
 * refresh (native now ACTIVE against `newCanonicalId` with a matching stored
 * transition) are reported via `alreadyConsumed` by the caller, not here:
 * this pure check requires ACTIVE-against-old, matching the pre-consumption
 * operator flow. The database apply path layers the consumed case on top.
 */
export function validateMappingTransitionDescriptorRows(
  descriptor: MappingTransitionDescriptor,
  state: StoredMappingState
): string[] {
  const errors: string[] = [];
  const seenNative = new Set<string>();
  const seenPair = new Set<string>();
  for (const [i, row] of descriptor.transitions.entries()) {
    const ctx = `transitions[${i}] (${row.nativeIdentifier})`;
    if (seenNative.has(row.nativeIdentifier)) errors.push(`${ctx}: duplicate nativeIdentifier`);
    seenNative.add(row.nativeIdentifier);
    const pair = `${row.oldCanonicalId}\u0000${row.newCanonicalId}`;
    if (seenPair.has(pair)) errors.push(`${ctx}: duplicate (oldCanonicalId, newCanonicalId) pair`);
    seenPair.add(pair);
    if (row.oldCanonicalId === row.newCanonicalId) errors.push(`${ctx}: oldCanonicalId equals newCanonicalId`);

    const stored = state.activeByNative.get(row.nativeIdentifier);
    if (!stored) {
      errors.push(`${ctx}: native identifier has no current ACTIVE mapping`);
      continue;
    }
    if (stored.canonicalId !== row.oldCanonicalId) {
      errors.push(`${ctx}: ACTIVE mapping points to ${stored.canonicalId}, not oldCanonicalId ${row.oldCanonicalId}`);
      continue;
    }
    const validFrom = stored.validFrom ?? stored.createdAt;
    if (validFrom && row.effectiveAt <= validFrom) {
      errors.push(`${ctx}: effectiveAt ${row.effectiveAt} must be > current valid_from ${validFrom}`);
    }

    const oldInstrument = state.instrumentsById.get(row.oldCanonicalId);
    if (!oldInstrument) {
      errors.push(`${ctx}: old canonical instrument ${row.oldCanonicalId} not found`);
      continue;
    }
    if (!oldInstrument.derivative) {
      errors.push(`${ctx}: old canonical ${row.oldCanonicalId} is not a derivative`);
      continue;
    }
    const underlying = state.instrumentsById.get(oldInstrument.derivative.underlyingCanonicalId);
    const evidenceIsin = normalizeEvidenceIsin(row.evidence.isin);
    if (!underlying?.isin || underlying.isin !== evidenceIsin) {
      errors.push(`${ctx}: evidence isin ${evidenceIsin} does not match underlying isin ${underlying?.isin ?? "<missing>"}`);
    }
    if (oldInstrument.derivative.expiryDate !== row.evidence.expiry) {
      errors.push(`${ctx}: evidence expiry ${row.evidence.expiry} does not match old expiry ${oldInstrument.derivative.expiryDate}`);
    }
    if (oldInstrument.derivative.optionType !== row.evidence.optionType) {
      errors.push(`${ctx}: evidence optionType ${row.evidence.optionType} does not match old optionType ${oldInstrument.derivative.optionType ?? "<missing>"}`);
    }
    const oldStrike = oldInstrument.derivative.strikeNormalized ?? (oldInstrument.derivative.strike !== undefined ? normalizeStrike(oldInstrument.derivative.strike) : undefined);
    if (oldStrike === undefined || normalizeStrike(row.evidence.oldStrike) !== oldStrike) {
      errors.push(`${ctx}: evidence oldStrike ${row.evidence.oldStrike} does not match old strike ${oldStrike ?? "<missing>"}`);
    }
    const oldNum = Number(row.evidence.oldStrike);
    const newNum = Number(row.evidence.newStrike);
    if (!Number.isFinite(oldNum) || !Number.isFinite(newNum) || oldNum !== 2 * newNum) {
      errors.push(`${ctx}: oldStrike ${row.evidence.oldStrike} is not exactly 2 x newStrike ${row.evidence.newStrike}`);
    }

    if (state.masterDerivedByNative) {
      const derived = state.masterDerivedByNative.get(row.nativeIdentifier);
      if (!derived) {
        errors.push(`${ctx}: native identifier not present in the current master derivation`);
      } else if (derived !== row.newCanonicalId) {
        errors.push(`${ctx}: newCanonicalId ${row.newCanonicalId} does not match master-derived ${derived}`);
      }
    } else {
      try {
        const expected = expectedNewCanonicalIdFromEvidence(oldInstrument, row.evidence);
        if (expected !== row.newCanonicalId) {
          errors.push(`${ctx}: newCanonicalId ${row.newCanonicalId} does not match evidence-derived ${expected}`);
        }
      } catch (error) {
        errors.push(`${ctx}: cannot derive expected target: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return errors;
}

export interface MappingTransitionGenerationReport {
  candidates: number;
  accepted: number;
  rejected: Array<{ nativeIdentifier: string; reason: string }>;
}

export interface MappingTransitionGenerationResult {
  descriptor: MappingTransitionDescriptor;
  report: MappingTransitionGenerationReport;
}

/**
 * Read-only descriptor generator (plan §3.1): derives transitions from the
 * current master batch and the stored ACTIVE mappings. `old` is the stored
 * canonical; `new` is the canonical the master derives for the same native
 * identifier. A row is emitted only when every review rule holds: same ISIN,
 * expiry, option type and category; `oldStrike = 2 x newStrike` verified per
 * row; no duplicate native identifiers or (old, new) pairs. Rejected
 * candidates are reported with reasons, never silently dropped or guessed.
 * This function never writes mappings or canonicals.
 */
export function generateMappingTransitionDescriptor(args: {
  provider: string;
  generatedAt: string;
  sourceVersion?: string;
  masterUrl?: string;
  basis?: string;
  /** Master batch instruments (canonical derivation source). */
  masterInstruments: readonly CanonicalInstrument[];
  /** Master batch mappings (native -> master-derived canonical). */
  masterMappings: readonly ProviderInstrumentMapping[];
  /** Stored current ACTIVE mappings by native identifier. */
  storedActiveByNative: ReadonlyMap<string, ProviderInstrumentMapping>;
  /** Stored canonical instruments by id (old canonicals and underlyings). */
  storedInstrumentsById: ReadonlyMap<string, CanonicalInstrument>;
}): MappingTransitionGenerationResult {
  const masterInstrumentById = new Map(args.masterInstruments.map((i) => [i.canonicalId, i]));
  const rows: MappingTransitionDescriptorRow[] = [];
  const rejected: Array<{ nativeIdentifier: string; reason: string }> = [];
  const seenNative = new Set<string>();
  const seenPair = new Set<string>();
  let candidates = 0;

  for (const mapping of args.masterMappings) {
    if (mapping.provider !== args.provider) continue;
    const stored = args.storedActiveByNative.get(mapping.nativeIdentifier);
    if (!stored || stored.canonicalId === mapping.canonicalId) continue;
    candidates++;
    const nativeIdentifier = mapping.nativeIdentifier;
    const reject = (reason: string) => rejected.push({ nativeIdentifier, reason });

    if (seenNative.has(nativeIdentifier)) { reject("duplicate native identifier in master"); continue; }
    seenNative.add(nativeIdentifier);
    const pair = `${stored.canonicalId}\u0000${mapping.canonicalId}`;
    if (seenPair.has(pair)) { reject("duplicate (old, new) pair"); continue; }
    seenPair.add(pair);

    const oldInstrument = args.storedInstrumentsById.get(stored.canonicalId);
    const newInstrument = masterInstrumentById.get(mapping.canonicalId);
    if (!oldInstrument?.derivative || !newInstrument?.derivative) { reject("missing derivative spec on old or new canonical"); continue; }
    if (oldInstrument.instrumentCategory !== newInstrument.instrumentCategory) { reject("category differs between old and new canonical"); continue; }
    if (oldInstrument.derivative.underlyingCanonicalId !== newInstrument.derivative.underlyingCanonicalId) { reject("underlying differs between old and new canonical"); continue; }
    const underlying = args.storedInstrumentsById.get(oldInstrument.derivative.underlyingCanonicalId);
    if (!underlying?.isin) { reject("underlying ISIN missing"); continue; }
    if (oldInstrument.derivative.expiryDate !== newInstrument.derivative.expiryDate) { reject("expiry differs between old and new canonical"); continue; }
    if (oldInstrument.derivative.optionType !== newInstrument.derivative.optionType) { reject("option type differs between old and new canonical"); continue; }
    const oldStrikeRaw = oldInstrument.derivative.strikeNormalized ?? oldInstrument.derivative.strike;
    const newStrikeRaw = newInstrument.derivative.strikeNormalized ?? newInstrument.derivative.strike;
    if (oldStrikeRaw === undefined || newStrikeRaw === undefined) { reject("strike missing on old or new canonical"); continue; }
    const oldStrike = normalizeStrike(oldStrikeRaw);
    const newStrike = normalizeStrike(newStrikeRaw);
    if (Number(oldStrike) !== 2 * Number(newStrike)) { reject(`oldStrike ${oldStrike} is not exactly 2 x newStrike ${newStrike}`); continue; }

    rows.push({
      transitionId: computeMappingTransitionId(args.provider, nativeIdentifier, stored.canonicalId, mapping.canonicalId),
      nativeIdentifier,
      oldCanonicalId: stored.canonicalId,
      newCanonicalId: mapping.canonicalId,
      effectiveAt: args.generatedAt,
      evidence: {
        isin: underlying.isin,
        expiry: newInstrument.derivative.expiryDate,
        optionType: newInstrument.derivative.optionType ?? "",
        oldStrike,
        newStrike
      }
    });
  }

  rows.sort((a, b) => a.nativeIdentifier.localeCompare(b.nativeIdentifier));
  const descriptor = buildMappingTransitionDescriptor({
    provider: args.provider,
    generatedAt: args.generatedAt,
    ...(args.sourceVersion !== undefined ? { sourceVersion: args.sourceVersion } : {}),
    ...(args.masterUrl !== undefined ? { masterUrl: args.masterUrl } : {}),
    ...(args.basis !== undefined ? { basis: args.basis } : {}),
    transitions: rows
  });
  return { descriptor, report: { candidates, accepted: rows.length, rejected } };
}

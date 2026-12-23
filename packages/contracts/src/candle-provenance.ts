import { provenanceSchema, type Provenance } from "./market";

/**
 * Compact candle provenance (DATA_LAYER_UPGRADE_PLAN §6 P2, provenance
 * compaction).
 *
 * `historical_candles.provenance_json` is written once per persisted candle
 * and dominates the measured per-row footprint. The compact form keeps every
 * required field (source, provider, receivedAt, notes) losslessly while
 * shortening key names, encoding timestamps as epoch milliseconds and
 * dictionary-coding the provider and the few notes this repository emits.
 *
 * Both forms live in the same TEXT column and are distinguished by the
 * version marker `v`. Legacy rows stay readable: `parseCandleProvenance`
 * accepts the original full JSON object as well. Every decode is validated by
 * the shared `provenanceSchema`; unknown dictionary entries fall back to the
 * literal string, so no information is ever lost.
 */

export const COMPACT_PROVENANCE_VERSION = 1;

/** Provider dictionary (expandable; unknown values are stored literally). */
const PROVIDER_TO_CODE: Record<string, string> = { UPSTOX: "U", FYERS: "F" };
const PROVIDER_FROM_CODE: Record<string, string> = { U: "UPSTOX", F: "FYERS" };

/**
 * Notes dictionary for the fixed notes produced by the REST adapters and the
 * snapshot service. Unknown notes are stored literally, so this table is an
 * optimization only and may grow without a migration.
 */
const NOTE_TO_CODE: Record<string, string> = {
  "REST retrieval; not a streaming observation": "rn",
  "on-demand REST snapshot; not a streaming observation": "on"
};
const NOTE_FROM_CODE: Record<string, string> = { rn: "REST retrieval; not a streaming observation", on: "on-demand REST snapshot; not a streaming observation" };

/** Compact wire shape. Keys are stable for version 1. */
interface CompactProvenance {
  v: number;
  s: string;
  p?: string;
  o?: number;
  r?: number;
  y?: number;
  sv?: string;
  f?: number;
  t?: number;
  n?: string;
}

function toEpochMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function toIso(ms: number | undefined): string | undefined {
  if (ms === undefined) return undefined;
  return new Date(ms).toISOString();
}

/**
 * Encode a validated provenance object into the compact JSON form. Throws on
 * an invalid provenance (the shared schema is the single authority).
 */
export function compactProvenanceJson(provenance: Provenance): string {
  const parsed = provenanceSchema.parse(provenance);
  const compact: CompactProvenance = { v: COMPACT_PROVENANCE_VERSION, s: parsed.source };
  if (parsed.provider !== undefined) compact.p = PROVIDER_TO_CODE[parsed.provider] ?? parsed.provider;
  const observedAt = toEpochMs(parsed.sourceObservedAt);
  if (observedAt !== undefined) compact.o = observedAt;
  const receivedAt = toEpochMs(parsed.receivedAt);
  if (receivedAt !== undefined) compact.r = receivedAt;
  const syncedAt = toEpochMs(parsed.syncedAt);
  if (syncedAt !== undefined) compact.y = syncedAt;
  if (parsed.sourceVersion !== undefined) compact.sv = parsed.sourceVersion;
  const effectiveFrom = toEpochMs(parsed.effectiveFrom);
  if (effectiveFrom !== undefined) compact.f = effectiveFrom;
  const effectiveTo = toEpochMs(parsed.effectiveTo);
  if (effectiveTo !== undefined) compact.t = effectiveTo;
  if (parsed.notes !== undefined) compact.n = NOTE_TO_CODE[parsed.notes] ?? parsed.notes;
  return JSON.stringify(compact);
}

function isCompact(value: Record<string, unknown>): boolean {
  return value.v === COMPACT_PROVENANCE_VERSION && typeof value.s === "string";
}

function expandCompact(value: Record<string, unknown>): Provenance {
  const providerCode = typeof value.p === "string" ? value.p : undefined;
  const noteCode = typeof value.n === "string" ? value.n : undefined;
  const candidate: Provenance = { source: String(value.s) };
  if (providerCode !== undefined) candidate.provider = (PROVIDER_FROM_CODE[providerCode] ?? providerCode) as Provenance["provider"];
  const observedAt = toIso(typeof value.o === "number" ? value.o : undefined);
  if (observedAt !== undefined) candidate.sourceObservedAt = observedAt;
  const receivedAt = toIso(typeof value.r === "number" ? value.r : undefined);
  if (receivedAt !== undefined) candidate.receivedAt = receivedAt;
  const syncedAt = toIso(typeof value.y === "number" ? value.y : undefined);
  if (syncedAt !== undefined) candidate.syncedAt = syncedAt;
  if (typeof value.sv === "string") candidate.sourceVersion = value.sv;
  const effectiveFrom = toIso(typeof value.f === "number" ? value.f : undefined);
  if (effectiveFrom !== undefined) candidate.effectiveFrom = effectiveFrom;
  const effectiveTo = toIso(typeof value.t === "number" ? value.t : undefined);
  if (effectiveTo !== undefined) candidate.effectiveTo = effectiveTo;
  if (noteCode !== undefined) candidate.notes = NOTE_FROM_CODE[noteCode] ?? noteCode;
  return candidate;
}

/**
 * Strict decode of either stored form (compact or legacy full object). Throws
 * when the value is not valid JSON or violates the shared provenance schema.
 */
export function decodeProvenanceJson(json: string): Provenance {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("provenance_json must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  return provenanceSchema.parse(isCompact(record) ? expandCompact(record) : record);
}

/**
 * Lenient read used on stored rows: never throws for a corrupt legacy value,
 * but still only returns schema-valid fields. A missing source degrades to
 * "unknown" so one bad row cannot break a bounded candle page.
 */
export function parseCandleProvenance(json: string): Provenance {
  try {
    return decodeProvenanceJson(json);
  } catch {
    let source = "unknown";
    try {
      const parsed = JSON.parse(json) as { source?: unknown };
      if (typeof parsed?.source === "string" && parsed.source.length > 0) source = parsed.source;
    } catch {
      // not JSON at all: keep the honest placeholder
    }
    return { source };
  }
}

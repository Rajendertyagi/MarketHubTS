import type { DerivativeSpec, ProviderId, SyncConflict } from "@markethub/contracts";

export const DERIVATIVE_SHARED_FIELD_CONFLICT = "DERIVATIVE_SHARED_FIELD_CONFLICT";
export const DERIVATIVE_ATTRIBUTES_META_KEY = "derivativeAttributes";

/**
 * Provider-neutral derivative attributes that are shared across providers for
 * one canonical contract. `contractLifecycleStatus` is deliberately excluded:
 * it is owned by canonical lifecycle rules, never inferred from a provider.
 */
export const SHARED_DERIVATIVE_FIELDS = [
  "lotSize",
  "tickSize",
  "quantityFreeze",
  "contractSource",
  "contractObservedAt"
] as const;
export type SharedDerivativeField = (typeof SHARED_DERIVATIVE_FIELDS)[number];

export interface SharedFieldAnalysis {
  /** Canonical derivative after filling absent values and preserving existing ones. */
  canonicalDerivative: DerivativeSpec;
  /** Deterministic WARNING conflicts for values that disagree with the canonical row. */
  warnings: SyncConflict[];
  /** Provider-reported values persisted in the importing mapping's sourceMeta. */
  derivativeAttributes: Record<string, unknown>;
}

function stableValue(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

export interface AnalyzeSharedFieldsArgs {
  existing: DerivativeSpec | undefined;
  incoming: DerivativeSpec;
  lastRecorded: Record<string, unknown> | undefined;
  provider: ProviderId;
  nativeIdentifier: string;
  canonicalId: string;
  source: string;
  /** Provider imports must never set, clear or infer the canonical lifecycle status. */
  preserveLifecycle: boolean;
}

/**
 * Compare populated shared derivative attributes against the existing canonical
 * row. Absent canonical values are filled; disagreements preserve the existing
 * canonical value and emit a deterministic WARNING. The provider-reported value
 * is always retained in `derivativeAttributes` for the mapping's sourceMeta.
 * Re-importing an unchanged provider value does not repeat a warning; a changed
 * value emits one new warning.
 *
 * Exception — `contractObservedAt` (WP4 of the Upstox mapping-transition
 * plan, decided with evidence from the real master on a DB copy: 43,450 of
 * 65,537 warnings were this field): it is an observation timestamp (the
 * provider master's observed-at time), not a contract term and not identity.
 * Every refresh legitimately produces a newer value, so preserve-first would
 * warn on ~every derivative every refresh while the canonical value stayed
 * stale forever. The canonical value therefore advances to the newest
 * observation (max of canonical and provider) and never warns; an older
 * provider observation never moves it backwards. The provider-reported value
 * is still retained per-mapping in `derivativeAttributes`. All other shared
 * fields keep preserve-first-and-warn semantics unchanged.
 */
export function analyzeSharedDerivativeFields(args: AnalyzeSharedFieldsArgs): SharedFieldAnalysis {
  // Start from the incoming derivative (a valid DerivativeSpec) and restore any
  // existing populated field the incoming provider omitted. A provider that
  // omits a shared field must never erase an already-populated canonical value.
  const canonicalDerivative: DerivativeSpec = { ...args.incoming };
  if (args.existing) {
    for (const [key, value] of Object.entries(args.existing)) {
      if (stableValue(value) === undefined) continue;
      if (stableValue((args.incoming as Record<string, unknown>)[key]) !== undefined) continue;
      (canonicalDerivative as Record<string, unknown>)[key] = value;
    }
  }
  const derivativeAttributes: Record<string, unknown> = { ...(args.lastRecorded ?? {}) };
  const warnings: SyncConflict[] = [];

  for (const field of SHARED_DERIVATIVE_FIELDS) {
    const incomingValue = (args.incoming as Record<string, unknown>)[field];
    const incomingStable = stableValue(incomingValue);
    if (incomingStable === undefined) continue;

    derivativeAttributes[field] = incomingValue;

    const canonicalValue = (args.existing as Record<string, unknown> | undefined)?.[field];
    const canonicalStable = stableValue(canonicalValue);
    if (canonicalStable === undefined) {
      (canonicalDerivative as Record<string, unknown>)[field] = incomingValue;
      continue;
    }

    // contractObservedAt: newest observation wins, never a warning (see header).
    if (field === "contractObservedAt") {
      const canonicalMs = Date.parse(String(canonicalValue));
      const incomingMs = Date.parse(String(incomingValue));
      if (Number.isFinite(canonicalMs) && Number.isFinite(incomingMs)) {
        (canonicalDerivative as Record<string, unknown>)[field] =
          incomingMs > canonicalMs ? incomingValue : canonicalValue;
        continue;
      }
      // Unparseable timestamps fall through to the generic preserve-and-warn path.
    }

    // Both populated: preserve the existing canonical value (no last-provider-wins).
    (canonicalDerivative as Record<string, unknown>)[field] = canonicalValue;
    if (canonicalStable === incomingStable) continue;

    const recordedStable = stableValue(args.lastRecorded?.[field]);
    if (recordedStable === incomingStable) continue;

    warnings.push({
      type: DERIVATIVE_SHARED_FIELD_CONFLICT,
      severity: "WARNING",
      message: `Shared derivative field ${field} differs from canonical value`,
      canonicalId: args.canonicalId,
      provider: args.provider,
      nativeIdentifier: args.nativeIdentifier,
      details: {
        field,
        canonicalValue: canonicalValue ?? null,
        providerValue: incomingValue,
        source: args.source
      }
    });
  }

  if (args.preserveLifecycle) {
    const existingLifecycle = args.existing?.contractLifecycleStatus;
    if (existingLifecycle === undefined) delete canonicalDerivative.contractLifecycleStatus;
    else canonicalDerivative.contractLifecycleStatus = existingLifecycle;
  }

  return { canonicalDerivative, warnings, derivativeAttributes };
}

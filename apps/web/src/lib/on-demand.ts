import type { ComponentUpdate, ProviderId } from "@markethub/contracts";

export type OnDemandErrorKind = "forbidden" | "validation" | "unavailable" | "provider" | "internal";

export class OnDemandHttpError extends Error {
  constructor(readonly kind: OnDemandErrorKind, message: string) {
    super(message);
    this.name = "OnDemandHttpError";
  }
}

function classify(status: number, payload: unknown): OnDemandErrorKind {
  if (status === 403) return "forbidden";
  if (status === 400) return "validation";
  if (status === 503) return "unavailable";
  if (status === 502) {
    // Route uses error "provider_error" for upstream/provider failures.
    if (payload && typeof payload === "object" && (payload as { error?: unknown }).error === "provider_error") {
      return "provider";
    }
    return "provider";
  }
  return "internal";
}

function messageOf(payload: unknown, status: number): string {
  if (payload && typeof payload === "object" && "message" in payload) {
    const message = (payload as { message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message;
  }
  return `On-demand request failed (${status})`;
}

async function readPayload(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { return null; }
}

export interface OnDemandInstrument {
  canonicalId: string;
  nativeIdentifier: string;
}

export interface OnDemandQuoteRequest {
  provider: ProviderId;
  component: "quote" | "depth";
  instruments: OnDemandInstrument[];
}

export interface OnDemandSnapshot {
  update: ComponentUpdate;
  providerExtensions: Record<string, unknown>;
}

export interface OnDemandFailure {
  canonicalId: string;
  nativeIdentifier: string;
  reason: string;
  status?: string;
}

export interface OnDemandQuoteResult {
  snapshots: OnDemandSnapshot[];
  failures: OnDemandFailure[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseResult(payload: unknown): OnDemandQuoteResult {
  if (!isRecord(payload)) throw new OnDemandHttpError("internal", "Invalid on-demand response");
  const snapshots = payload.snapshots;
  const failures = payload.failures;
  if (!Array.isArray(snapshots) || !Array.isArray(failures)) {
    throw new OnDemandHttpError("internal", "Invalid on-demand response");
  }
  // Structural validation only: the backend owns provider parsing and canonical
  // normalization. We preserve the returned snapshot/update shape as-is.
  const parsedSnapshots: OnDemandSnapshot[] = snapshots.map((entry) => {
    if (!isRecord(entry) || !isRecord(entry.update)) {
      throw new OnDemandHttpError("internal", "Invalid on-demand snapshot");
    }
    const providerExtensions = isRecord(entry.providerExtensions) ? entry.providerExtensions : {};
    return { update: entry.update as unknown as ComponentUpdate, providerExtensions };
  });
  const parsedFailures: OnDemandFailure[] = failures.map((entry) => {
    if (!isRecord(entry) || typeof entry.canonicalId !== "string" || typeof entry.nativeIdentifier !== "string" || typeof entry.reason !== "string") {
      throw new OnDemandHttpError("internal", "Invalid on-demand failure");
    }
    return {
      canonicalId: entry.canonicalId,
      nativeIdentifier: entry.nativeIdentifier,
      reason: entry.reason,
      ...(typeof entry.status === "string" ? { status: entry.status } : {})
    };
  });
  return { snapshots: parsedSnapshots, failures: parsedFailures };
}

export async function fetchOnDemandQuotes(request: OnDemandQuoteRequest): Promise<OnDemandQuoteResult> {
  const response = await fetch("/api/on-demand/quotes", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(request)
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new OnDemandHttpError(classify(response.status, payload), messageOf(payload, response.status));
  return parseResult(payload);
}

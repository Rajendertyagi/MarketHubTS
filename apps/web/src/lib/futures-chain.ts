import type { ProviderId } from "@markethub/contracts";

export type FuturesChainErrorKind = "forbidden" | "validation" | "unavailable" | "provider" | "internal";

export class FuturesChainHttpError extends Error {
  constructor(readonly kind: FuturesChainErrorKind, message: string) {
    super(message);
    this.name = "FuturesChainHttpError";
  }
}

function classify(status: number, payload: unknown): FuturesChainErrorKind {
  if (status === 403) return "forbidden";
  if (status === 400) return "validation";
  if (status === 503) return "unavailable";
  if (status === 502) {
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
  return `Futures chain request failed (${status})`;
}

async function readPayload(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { return null; }
}

export type FuturesDerivation = "NATIVE_ENDPOINT" | "DERIVED_FROM_CATALOGUE";

export interface FuturesChainContract {
  provider: ProviderId;
  derivation: FuturesDerivation;
  canonicalId: string | null;
  nativeIdentifier: string;
  fyToken: string | null;
  expiryDate: string | null;
  expiryEpoch: number | null;
  ltp: number | null;
  change: number | null;
  changePercent: number | null;
  volume: number | null;
}

export interface FuturesChainUnderlying {
  provider: ProviderId;
  derivation: FuturesDerivation;
  canonicalId: string | null;
  nativeIdentifier: string;
  fyToken: string | null;
  expiryDate: null;
  ltp: number | null;
  change: number | null;
  changePercent: number | null;
  volume: number | null;
}

export interface ExpiredFuturesNotice {
  provider: ProviderId;
  canonicalId: string | null;
  nativeIdentifier: string;
  expiryDate: string | null;
  reason: "EXPIRED_ROUTED_TO_EXPIRY_DATE_FLOW";
  note: string;
}

export interface UnmappedFuturesNotice {
  provider: ProviderId;
  canonicalId: string;
  expiryDate: string | null;
  reason: "UPSTOX_FUTURE_UNMAPPED";
  note: string;
}

export interface InvalidFuturesNotice {
  provider: ProviderId;
  canonicalId: string | null;
  nativeIdentifier: string;
  rawExpiry: unknown;
  reason: "INVALID_EXPIRY";
  note: string;
}

export interface FuturesChainResult {
  provider: ProviderId;
  underlyingSymbol: string;
  derivation: FuturesDerivation;
  notes: string;
  underlying: FuturesChainUnderlying | null;
  contracts: FuturesChainContract[];
  expired: ExpiredFuturesNotice[];
  unmapped: UnmappedFuturesNotice[];
  invalid: InvalidFuturesNotice[];
  receivedAtMs: number;
}

export interface FuturesChainRequest {
  provider: ProviderId;
  underlying: string;
  underlyingIsCanonicalId?: boolean;
  expiryDate?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseResult(payload: unknown): FuturesChainResult {
  if (!isRecord(payload)) throw new FuturesChainHttpError("internal", "Invalid futures chain response");
  const { provider, underlyingSymbol, derivation, notes, underlying, contracts, expired, unmapped, invalid, receivedAtMs } = payload;
  if (typeof provider !== "string" || typeof underlyingSymbol !== "string" || typeof derivation !== "string" || typeof notes !== "string") {
    throw new FuturesChainHttpError("internal", "Invalid futures chain response");
  }
  if (!Array.isArray(contracts) || !Array.isArray(expired) || !Array.isArray(unmapped)) {
    throw new FuturesChainHttpError("internal", "Invalid futures chain response");
  }
  // `invalid` was added by WP5G; tolerate absence defensively but prefer the real field.
  const invalidList = Array.isArray(invalid) ? invalid : [];
  if (typeof receivedAtMs !== "number" || !Number.isFinite(receivedAtMs)) {
    throw new FuturesChainHttpError("internal", "Invalid futures chain response");
  }
  return {
    provider: provider as ProviderId,
    underlyingSymbol,
    derivation: derivation as FuturesDerivation,
    notes,
    underlying: (isRecord(underlying) ? underlying : null) as FuturesChainUnderlying | null,
    contracts: contracts as FuturesChainContract[],
    expired: expired as ExpiredFuturesNotice[],
    unmapped: unmapped as UnmappedFuturesNotice[],
    invalid: invalidList as InvalidFuturesNotice[],
    receivedAtMs
  };
}

export async function fetchFuturesChain(request: FuturesChainRequest): Promise<FuturesChainResult> {
  const params = new URLSearchParams({ provider: request.provider, underlying: request.underlying });
  if (request.underlyingIsCanonicalId) params.set("underlyingIsCanonicalId", "true");
  if (request.expiryDate && request.expiryDate.trim().length > 0) params.set("expiryDate", request.expiryDate.trim());
  const response = await fetch(`/api/futures-chain?${params.toString()}`, {
    headers: { Accept: "application/json" }
  });
  const payload = await readPayload(response);
  if (!response.ok) throw new FuturesChainHttpError(classify(response.status, payload), messageOf(payload, response.status));
  return parseResult(payload);
}

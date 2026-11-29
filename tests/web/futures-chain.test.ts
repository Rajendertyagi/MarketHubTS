import { afterEach, describe, expect, test } from "bun:test";
import { fetchFuturesChain, FuturesChainHttpError } from "../../apps/web/src/lib/futures-chain";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function fakeFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { status, body } = handler(String(input), init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

const baseResult = {
  provider: "FYERS",
  underlyingSymbol: "NSE:NIFTY50-INDEX",
  derivation: "NATIVE_ENDPOINT",
  notes: "FYERS native futures-chain endpoint; only currently available contracts are returned; expired contracts use the expiry-date flow.",
  underlying: {
    provider: "FYERS", derivation: "NATIVE_ENDPOINT", canonicalId: "canon-nifty", nativeIdentifier: "NSE:NIFTY50-INDEX",
    fyToken: "101000000026000", expiryDate: null, ltp: 25000, change: 10, changePercent: 0.04, volume: 100
  },
  contracts: [{
    provider: "FYERS", derivation: "NATIVE_ENDPOINT", canonicalId: "canon-nifty-fut", nativeIdentifier: "NSE:NIFTY26JUNFUT",
    fyToken: "1011260626000", expiryDate: "2026-06-25", expiryEpoch: 1782345600, ltp: 25100, change: 12, changePercent: 0.05, volume: 200
  }],
  expired: [{
    provider: "FYERS", canonicalId: null, nativeIdentifier: "NSE:NIFTY26MAYFUT", expiryDate: "2026-05-28",
    reason: "EXPIRED_ROUTED_TO_EXPIRY_DATE_FLOW", note: "Expired contracts are not part of the current chain; use the provider expiry-date historical flow."
  }],
  unmapped: [],
  invalid: [{
    provider: "FYERS", canonicalId: null, nativeIdentifier: "NSE:NIFTY26BADFUT", rawExpiry: "bad",
    reason: "INVALID_EXPIRY", note: "Contract excluded from the current chain because its expiry is present but invalid/malformed; expiry was not fabricated."
  }],
  receivedAtMs: 1700000000000
};

describe("futures chain web client", () => {
  test("calls the REST endpoint with provider, underlying and optional filters", async () => {
    let seenUrl = "";
    fakeFetch((url) => { seenUrl = url; return { status: 200, body: baseResult }; });

    const result = await fetchFuturesChain({
      provider: "FYERS",
      underlying: "canon-nifty",
      underlyingIsCanonicalId: true,
      expiryDate: "2026-06-25"
    });

    expect(seenUrl).toBe("/api/futures-chain?provider=FYERS&underlying=canon-nifty&underlyingIsCanonicalId=true&expiryDate=2026-06-25");
    expect(result.derivation).toBe("NATIVE_ENDPOINT");
    expect(result.contracts[0]!.derivation).toBe("NATIVE_ENDPOINT");
    expect(result.expired[0]!.reason).toBe("EXPIRED_ROUTED_TO_EXPIRY_DATE_FLOW");
    expect(result.invalid[0]!.reason).toBe("INVALID_EXPIRY");
  });

  test("omits optional filters when absent", async () => {
    let seenUrl = "";
    fakeFetch((url) => { seenUrl = url; return { status: 200, body: { ...baseResult, expired: [], invalid: [] } }; });
    await fetchFuturesChain({ provider: "UPSTOX", underlying: "canon-nifty" });
    expect(seenUrl).toBe("/api/futures-chain?provider=UPSTOX&underlying=canon-nifty");
  });

  test("classifies 503 locked/unavailable honestly", async () => {
    fakeFetch(() => ({ status: 503, body: { error: "unavailable", message: "Futures-chain provider reads are locked in this composition" } }));
    try {
      await fetchFuturesChain({ provider: "FYERS", underlying: "canon-nifty", underlyingIsCanonicalId: true });
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(FuturesChainHttpError);
      expect((error as FuturesChainHttpError).kind).toBe("unavailable");
      expect((error as FuturesChainHttpError).message).toContain("locked");
    }
  });

  test("classifies 400 validation and 502 provider errors", async () => {
    fakeFetch(() => ({ status: 400, body: { error: "invalid_request", message: "provider (UPSTOX|FYERS) and underlying are required" } }));
    await expect(fetchFuturesChain({ provider: "FYERS", underlying: "" })).rejects.toMatchObject({ kind: "validation" });

    fakeFetch(() => ({ status: 502, body: { error: "provider_error", message: "Provider read failed" } }));
    await expect(fetchFuturesChain({ provider: "FYERS", underlying: "x" })).rejects.toMatchObject({ kind: "provider" });
  });

  test("rejects malformed payloads", async () => {
    fakeFetch(() => ({ status: 200, body: { provider: "FYERS" } }));
    await expect(fetchFuturesChain({ provider: "FYERS", underlying: "x" })).rejects.toBeInstanceOf(FuturesChainHttpError);
  });
});

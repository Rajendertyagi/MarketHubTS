import { afterEach, describe, expect, test } from "bun:test";
import { fetchOnDemandQuotes, OnDemandHttpError } from "../../apps/web/src/lib/on-demand";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function fakeFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { status, body } = handler(String(input), init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

const request = {
  provider: "UPSTOX" as const,
  component: "quote" as const,
  instruments: [{ canonicalId: "v1|NSE|EQ|EQ|CODE:SBIN", nativeIdentifier: "NSE_EQ|INE002A01018" }]
};

describe("on-demand web client", () => {
  test("calls the dedicated REST endpoint with JSON body", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    fakeFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return {
        status: 200,
        body: {
          snapshots: [{
            update: {
              provider: "UPSTOX", canonicalId: request.instruments[0]!.canonicalId, component: "quote",
              set: { ltp: { value: 123.45, receivedAtMs: 1 } }, complete: true,
              provenance: { source: "provider-rest", provider: "UPSTOX", receivedAt: "2026-01-01T00:00:00.000Z", notes: "on-demand REST snapshot; not a streaming observation" },
              availability: "AVAILABLE", receivedAtMs: 1
            },
            providerExtensions: { oi: 10 }
          }],
          failures: []
        }
      };
    });

    const result = await fetchOnDemandQuotes(request);
    expect(seenUrl).toBe("/api/on-demand/quotes");
    expect(seenInit?.method).toBe("POST");
    expect((seenInit?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((seenInit?.headers as Record<string, string>).Accept).toBe("application/json");
    expect(JSON.parse(String(seenInit?.body))).toEqual(request);
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]!.update.provenance.source).toBe("provider-rest");
    expect(result.snapshots[0]!.update.provenance.notes).toContain("not a streaming observation");
    expect(result.failures).toEqual([]);
  });

  test("classifies 503 locked/unavailable honestly", async () => {
    fakeFetch(() => ({ status: 503, body: { error: "unavailable", message: "On-demand provider reads are locked in this composition" } }));
    try {
      await fetchOnDemandQuotes(request);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(OnDemandHttpError);
      expect((error as OnDemandHttpError).kind).toBe("unavailable");
      expect((error as OnDemandHttpError).message).toContain("locked");
    }
  });

  test("classifies 502 provider errors", async () => {
    fakeFetch(() => ({ status: 502, body: { error: "provider_error", message: "Provider read failed" } }));
    try {
      await fetchOnDemandQuotes(request);
      throw new Error("expected rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(OnDemandHttpError);
      expect((error as OnDemandHttpError).kind).toBe("provider");
    }
  });

  test("classifies 400 validation errors", async () => {
    fakeFetch(() => ({ status: 400, body: { error: "invalid_request", message: "Invalid on-demand request" } }));
    await expect(fetchOnDemandQuotes(request)).rejects.toMatchObject({ kind: "validation" });
  });

  test("rejects malformed payloads", async () => {
    fakeFetch(() => ({ status: 200, body: { snapshots: "nope", failures: [] } }));
    await expect(fetchOnDemandQuotes(request)).rejects.toBeInstanceOf(OnDemandHttpError);
  });
});

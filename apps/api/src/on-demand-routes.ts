import type { Hono } from "hono";
import { z } from "zod";
import { apiErrorSchema } from "@markethub/contracts";
import type { CatalogRepository } from "@markethub/market-core";
import { runWithRequestContext } from "@markethub/market-core";
import type { OnDemandQuoteService } from "./on-demand-quote-service";
import type { FuturesChainService } from "./futures-chain-service";
import { verifySensexCoverage } from "./sensex-coverage";

/**
 * WP5E — narrow read-only routes for the dedicated non-live data paths
 * (plan §7.7 items (c)/(d)). Every route delegates to a shared service; there
 * is no route-local provider parsing, credential handling or market logic.
 *
 * In the production composition the on-demand and futures-chain services are
 * null (locked mode), so these routes return an explicit retryable
 * `unavailable` state. They never mutate live selections, capture config or
 * any repository, and they are not interactive writes (no writeGuard gate).
 */

const onDemandInstrumentSchema = z.object({
  canonicalId: z.string().min(1),
  nativeIdentifier: z.string().min(1)
});

const onDemandRequestSchema = z.object({
  provider: z.enum(["UPSTOX", "FYERS"]),
  component: z.enum(["quote", "depth"]),
  instruments: z.array(onDemandInstrumentSchema).min(1).max(1000)
});

export interface OnDemandRouteDependencies {
  onDemand?: OnDemandQuoteService | null;
  futuresChain?: FuturesChainService | null;
  /** Catalogue used only by the pure, offline SENSEX coverage report. */
  catalog?: CatalogRepository | null;
  /** Deterministic clock for the SENSEX report's as-of date. */
  now?: () => number;
}

function unavailable(c: any, message: string) {
  return c.json(apiErrorSchema.parse({ error: "unavailable", message }), 503);
}

function providerError(c: any, error: unknown) {
  const message = error instanceof Error ? error.message.slice(0, 300) : "Provider read failed";
  return c.json(apiErrorSchema.parse({ error: "provider_error", message }), 502);
}

export function registerOnDemandRoutes(app: Hono, deps: OnDemandRouteDependencies): void {
  /**
   * Dedicated on-demand quote/depth read path (§4.7 / WP5F). The service
   * validates the provider response against shared contracts and returns the
   * snapshot directly; it never calls track()/applyComponentUpdate()/
   * applyProviderUpdate(), emits no SSE event and writes no repository.
   */
  app.post("/api/on-demand/quotes", async (c) => {
    if (!deps.onDemand) return unavailable(c, "On-demand provider reads are locked in this composition");
    const parsed = onDemandRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Invalid on-demand request" }), 400);
    }
    try {
      return c.json(await runWithRequestContext("INTERACTIVE", () => deps.onDemand!.read(parsed.data)));
    } catch (error) {
      return providerError(c, error);
    }
  });

  /** Futures chain through the shared service (native FYERS / derived Upstox). */
  app.get("/api/futures-chain", async (c) => {
    if (!deps.futuresChain) return unavailable(c, "Futures-chain provider reads are locked in this composition");
    const provider = c.req.query("provider");
    const underlying = c.req.query("underlying");
    if ((provider !== "UPSTOX" && provider !== "FYERS") || !underlying || underlying.trim() === "") {
      return c.json(apiErrorSchema.parse({
        error: "invalid_request", message: "provider (UPSTOX|FYERS) and underlying are required"
      }), 400);
    }
    const expiryDate = c.req.query("expiryDate");
    const underlyingIsCanonicalId = c.req.query("underlyingIsCanonicalId");
    try {
      const result = await runWithRequestContext("INTERACTIVE", () => deps.futuresChain!.read({
        provider,
        underlying,
        ...(underlyingIsCanonicalId === "true" ? { underlyingIsCanonicalId: true } : {}),
        ...(expiryDate ? { expiryDate } : {})
      }));
      return c.json(result);
    } catch (error) {
      return providerError(c, error);
    }
  });

  /** Bounded SENSEX-only coverage report from the one canonical catalogue. */
  app.get("/api/sensex/coverage", async (c) => {
    if (!deps.catalog) return unavailable(c, "Catalogue unavailable for SENSEX coverage");
    const requested = c.req.query("today");
    const today = requested ?? new Date((deps.now ?? (() => Date.now()))()).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) {
      return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "today must be YYYY-MM-DD" }), 400);
    }
    try {
      return c.json(await verifySensexCoverage(deps.catalog, { today }));
    } catch (error) {
      return providerError(c, error);
    }
  });
}

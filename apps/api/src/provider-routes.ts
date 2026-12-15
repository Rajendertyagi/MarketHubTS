import type { Hono } from "hono";
import {
  apiErrorSchema,
  providerStatusesResponseSchema,
  providerStatusMapSchema,
  type CredentialStore,
  type ProviderConfig,
  type ProviderId,
  type ProviderSettings,
  type ProviderStatus
} from "@markethub/contracts";
import { sanitizeError, type MarketDataService, type ProviderRegistry } from "@markethub/market-core";
import type { UpstoxAdapter } from "@markethub/broker-upstox";
import type { FyersAdapter } from "@markethub/broker-fyers";
import {
  busyResponse, CatalogWriteBusyError, runInteractiveWrite, writeBusyResponse, type ApiWriteGuard
} from "./catalog-write-coordinator";
import { isLocalPeer } from "./lib/net";

/**
 * R6: credential management is local-owner only. Reads (provider status)
 * stay LAN-accessible; every mutation below requires a loopback peer.
 * The FYERS callback is a browser redirect to the loopback redirect_uri,
 * so it passes only when the browser runs on the API host (consistent
 * with the loopback redirect-URI validation in the FYERS adapter).
 */
/** Commit-time catalog-busy must surface as retryable 503, never 400. */
function isBusyError(error: unknown): boolean {
  if (error instanceof CatalogWriteBusyError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "CATALOG_WRITE_BUSY" || code === "SQLITE_BUSY") return true;
  // P3-3: duck-typed busy errors carrying only the documented message (same
  // regex family as mapContentionError in the coordinator) are still busy,
  // never validation failures.
  const message = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown } | null)?.message === "string"
      ? (error as { message: string }).message
      : "";
  return /owns the database write lock|database is locked|database table is locked|SQLITE_BUSY/i.test(message);
}

function localOwnerOnly(c: { req: { raw: Request }; env: unknown }): Response | null {
  if (isLocalPeer(c.req.raw, c.env)) return null;
  return Response.json(
    apiErrorSchema.parse({ error: "forbidden", message: "Provider credential management is local-owner only" }),
    { status: 403 }
  );
}

export interface ProviderRouteDependencies {
  providerRegistry?: ProviderRegistry;
  credentials?: CredentialStore;
  settings?: ProviderSettings;
  providerConfig?: ProviderConfig;
  upstox?: UpstoxAdapter;
  fyers?: FyersAdapter;
  service?: MarketDataService;
  /** G0-C: injected write coordinator for fail-fast interactive writes. */
  writeGuard?: ApiWriteGuard | undefined;
}

/**
 * Compose one ProviderStatus with the authoritative runtime streaming state
 * from the canonical service. Auth fields stay owned by adapters/registry.
 */
function withRuntimeStreamingState(deps: ProviderRouteDependencies, status: ProviderStatus): ProviderStatus {
  return {
    ...status,
    streamingState: deps.service?.getConnectionStatus(status.id)?.state ?? "NOT_STARTED"
  };
}

/** Compose the full provider status map with runtime streaming state. Exported so the HTTP MCP adapter reuses the same composition as REST. */
export function composeProviderStatuses(deps: ProviderRouteDependencies) {
  const auth = deps.providerRegistry?.getStatuses() ?? null;
  if (!auth) return null;
  return providerStatusMapSchema.parse({
    UPSTOX: withRuntimeStreamingState(deps, auth.UPSTOX),
    FYERS: withRuntimeStreamingState(deps, auth.FYERS)
  });
}

/** Registers provider routes on the existing app. No separate listener or security framework. */
export function registerProviderRoutes(app: Hono, deps: ProviderRouteDependencies): void {  // Read-only provider diagnostics. Safe for LAN clients; never includes credentials.
  app.get("/api/providers/status", (c) => {
    return c.json(providerStatusesResponseSchema.parse({
      providers: composeProviderStatuses(deps),
      localManagement: false,
      note: "Provider configuration and credential management are available to LAN clients when the application is reachable over LAN."
    }));
  });

  if (deps.upstox && deps.credentials) {
    app.post("/api/provider/upstox/token", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      const body = await c.req.json().catch(() => ({})) as any;
      if (typeof body?.token !== "string" || !body.token.trim()) {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "A non-empty token is required" }), 400);
      }
      try {
        // R3: no route scope — setToken validates over the network first
        // (outside any DB scope), then commits via internally-scoped stores.
        const status = await deps.upstox!.setToken(body.token, typeof body.expiresAt === "string" ? body.expiresAt : undefined);
        return c.json(withRuntimeStreamingState(deps, status));
      } catch (error) {
        if (isBusyError(error)) return busyResponse(error instanceof CatalogWriteBusyError ? error : new CatalogWriteBusyError());
        return c.json(apiErrorSchema.parse({ error: "credential_error", message: error instanceof Error ? error.message : String(error) }), 400);
      }
    });
  }

  if (deps.fyers && deps.providerConfig) {
    app.post("/api/provider/fyers/config", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      const body = await c.req.json().catch(() => ({})) as any;
      if (typeof body?.appId !== "string" || typeof body?.redirectUri !== "string") {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "appId and redirectUri are required" }), 400);
      }
      try {
        // G0-C #11: one scope spans both settings.set writes.
        const result = await runInteractiveWrite(deps.writeGuard, async () => {
          await deps.fyers!.setConfig(body.appId, body.redirectUri);
          return { ok: true };
        });
        if (result instanceof Response) return result;
        return c.json(result);
      } catch (error) {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: error instanceof Error ? error.message : String(error) }), 400);
      }
    });

    app.post("/api/provider/fyers/app-secret", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      const body = await c.req.json().catch(() => ({})) as any;
      if (typeof body?.appSecret !== "string" || !body.appSecret.trim()) {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "A non-empty appSecret is required" }), 400);
      }
      const busy = writeBusyResponse(deps.writeGuard); // G0-C #12: before any write
      if (busy) return busy;
      try {
        await deps.fyers!.setAppSecret(body.appSecret);
        return c.json({ ok: true });
      } catch (error) {
        if (isBusyError(error)) return busyResponse(error instanceof CatalogWriteBusyError ? error : new CatalogWriteBusyError());
        return c.json(apiErrorSchema.parse({ error: "credential_error", message: error instanceof Error ? error.message : String(error) }), 400);
      }
    });

    app.post("/api/provider/fyers/auth/start", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      try {
        // No write scope: startAuth falls back to in-memory state when a
        // catalog refresh owns the write permit, so login never 503s here.
        const result = await deps.fyers!.startAuth();
        return c.json({ authorizationUrl: result.authorizationUrl, expiresAt: result.expiresAt });
      } catch (error) {
        return c.json(apiErrorSchema.parse({ error: "auth_error", message: error instanceof Error ? error.message : String(error) }), 400);
      }
    });

    app.get("/api/provider/fyers/callback", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      // FYERS returns `auth_code` as the authorization code and `code` as a
      // numeric response status (e.g. 200). Never pass the numeric status as
      // the authorization code.
      const authCode = c.req.query("auth_code");
      const state = c.req.query("state");
      const s = c.req.query("s");
      const message = c.req.query("message");
      let code: string | undefined;
      let error: string | undefined;
      if (s === "ok" && authCode) {
        code = authCode;
      } else if (s === "error") {
        error = message || "FYERS authorization failed";
      } else {
        error = s === "ok" ? "FYERS authorization code missing" : "FYERS callback status missing or invalid";
      }
      // No write scope: completeAuth exchanges the single-use code first and
      // persists (consume + credentials + settings) with busy-retry inside
      // the adapter, so a catalog refresh owning the permit cannot fail the
      // login with 503 after FYERS has redirected back.
      const status = await deps.fyers!.completeAuth({
        ...(code ? { code } : {}),
        ...(state ? { state } : {}),
        ...(error ? { error } : {})
      });
      const ok = status.authState === "AUTHENTICATED";
      // Standard redirect flow: bring the user back to the WebUI with a clear
      // one-shot result banner. Only a short sanitized reason crosses the URL.
      const reason = ok ? "" : sanitizeError(status.error ?? "login failed").slice(0, 120);
      const query = new URLSearchParams({ fyers_auth: ok ? "success" : "failed" });
      if (reason) query.set("reason", reason);
      return c.redirect(`/?${query.toString()}`, 303);
    });
  }

  if (deps.providerRegistry) {
    app.post("/api/provider/:id/validate", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      const id = c.req.param("id") as ProviderId;
      if (id !== "UPSTOX" && id !== "FYERS") {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Unknown provider" }), 400);
      }
      const busy = writeBusyResponse(deps.writeGuard); // G0-C #14: gate before adapter runs
      if (busy) return busy;
      const status = await deps.providerRegistry!.validate(id);
      return c.json(withRuntimeStreamingState(deps, status));
    });

    app.post("/api/provider/:id/remove", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      const id = c.req.param("id") as ProviderId;
      if (id !== "UPSTOX" && id !== "FYERS") {
        return c.json(apiErrorSchema.parse({ error: "invalid_request", message: "Unknown provider" }), 400);
      }
      const body = await c.req.json().catch(() => ({})) as any;
      if (body?.confirm !== true) {
        return c.json(apiErrorSchema.parse({ error: "confirmation_required", message: "Set confirm=true" }), 400);
      }
      // R3: no route scope — adapter remove() performs remote logout outside
      // any DB scope and scopes its short local deletes internally.
      try {
        await deps.providerRegistry!.remove(id);
      } catch (error) {
        if (error instanceof CatalogWriteBusyError) return busyResponse(error);
        throw error;
      }
      return c.json(composeProviderStatuses(deps));
    });
  }

  if (deps.credentials) {
    app.post("/api/credentials/reset", async (c) => {
      const forbidden = localOwnerOnly(c);
      if (forbidden) return forbidden;
      const body = await c.req.json().catch(() => ({})) as any;
      if (body?.confirm !== true) {
        return c.json(apiErrorSchema.parse({ error: "confirmation_required", message: "Set confirm=true" }), 400);
      }
      // G0-C #16: one scope spans DB delete + key-file replace; 503 before either.
      // R5: adapter local-state cleanup (gate held, auth states/expiry/status
      // cleared) runs INSIDE the admitted scope BEFORE the credential wipe,
      // so a busy-rejected reset cancels nothing and a completed reset
      // leaves no stale authenticated state behind.
      // P3-1: both adapters' lifecycle gates stay held across cleanup AND
      // the credential wipe (inside the admitted scope), so no login
      // admitted after cleanup can persist a token encrypted under the
      // pre-rotation key or resurrect a wiped credential. The inner
      // resetLocalState keeps its own refcount (2 during cleanup, 1 across
      // the wipe); reopen is guaranteed by finally even on failure.
      // Fail-closed: if cleanup throws, credentials are NOT wiped and the
      // route returns retryable 503 (an adapter may already have cleared
      // its own state; the next validate/reset reconciles).
      let reset: boolean | Response;
      try {
        reset = await runInteractiveWrite(deps.writeGuard, async () => {
          const doReset = async (): Promise<boolean> => {
            await deps.providerRegistry?.resetAllLocalState();
            await deps.credentials!.reset();
            return true;
          };
          return deps.providerRegistry
            ? deps.providerRegistry.withLocalReset(doReset)
            : doReset();
        });
      } catch (error) {
        return busyResponse(error instanceof CatalogWriteBusyError ? error : new CatalogWriteBusyError(
          `credential reset failed; verify credential state: ${error instanceof Error ? error.message : String(error)}`
        ));
      }
      if (reset instanceof Response) return reset;
      return c.json({ ok: true, message: "Credential store reset; re-authentication required" });
    });
  }


}

import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestContext } from "./rate-gate";

/**
 * Request-context propagation for the shared rate gate (plan §5.2):
 * INTERACTIVE (REST/MCP/WebUI), SCHEDULED (runner incremental work) or
 * BACKFILL (planner chunks). Same async-local pattern as the catalog write
 * coordinator; absence of a context is treated conservatively by the gate.
 */
const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

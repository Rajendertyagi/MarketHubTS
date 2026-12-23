import { z } from "zod";
import { providerIdSchema } from "./provider-identity";
import { marketSessionStateSchema, type MarketSessionState } from "./live";

/**
 * Market session calendar and provider data cache contracts
 * (DATA_LAYER_UPGRADE_PLAN §7, P1).
 *
 * Session rows are the normalized durable record of an official exchange
 * schedule. `state` is deliberately small and explicit: an unverified or
 * unparseable schedule is UNKNOWN (fail closed), never OPEN.
 */

export const marketSegmentSchema = z.enum(["CASH", "FO"]);
export type MarketSegment = z.infer<typeof marketSegmentSchema>;

/** One trading window in minutes after IST midnight (e.g. 555 = 09:15, 930 = 15:30). */
export const marketSessionWindowSchema = z
  .object({
    openMinutes: z.number().int().min(0).max(1440),
    endMinutes: z.number().int().min(0).max(1440),
    label: z.string().optional()
  })
  .refine((w) => w.endMinutes > w.openMinutes, { message: "window end must be after open" });
export type MarketSessionWindow = z.infer<typeof marketSessionWindowSchema>;

export const marketSessionSchema = z.object({
  exchange: z.string().min(1),
  segment: marketSegmentSchema,
  sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  state: marketSessionStateSchema,
  windowsJson: z.string(),
  source: z.string().min(1),
  fetchedAtMs: z.number().int().nonnegative(),
  expiresAtMs: z.number().int().nonnegative()
});
export type MarketSession = z.infer<typeof marketSessionSchema>;

/** Explicit operator-initiated calendar refresh result (P1 surface). */
export const marketSessionRefreshResultSchema = z.object({
  refreshed: z.boolean(),
  reason: z.string().nullable(),
  sessions: z.array(marketSessionSchema)
});
export type MarketSessionRefreshResult = z.infer<typeof marketSessionRefreshResultSchema>;

/** Strictly parse stored windows; invalid JSON or shape fails closed (null). */
export function parseMarketSessionWindows(windowsJson: string): MarketSessionWindow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(windowsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const windows: MarketSessionWindow[] = [];
  for (const raw of parsed) {
    const result = marketSessionWindowSchema.safeParse(raw);
    if (!result.success) return null;
    windows.push(result.data);
  }
  return windows;
}

/** Cache kinds ever stored in provider_data_cache (validated payloads, one latest result per request). */
export const providerDataCacheKindSchema = z.enum([
  "market-status",
  "market-timings",
  "market-holidays",
  "fundamentals",
  "analytics",
  "news",
  "screeners"
]);
export type ProviderDataCacheKind = z.infer<typeof providerDataCacheKindSchema>;

export const providerDataCacheEntrySchema = z.object({
  provider: providerIdSchema,
  kind: providerDataCacheKindSchema,
  subjectKey: z.string().min(1),
  paramsKey: z.string(),
  schemaVersion: z.number().int().positive(),
  payloadJson: z.string(),
  observedAtMs: z.number().int().nonnegative().nullable(),
  fetchedAtMs: z.number().int().nonnegative(),
  expiresAtMs: z.number().int().nonnegative()
});
export type ProviderDataCacheEntry = z.infer<typeof providerDataCacheEntrySchema>;

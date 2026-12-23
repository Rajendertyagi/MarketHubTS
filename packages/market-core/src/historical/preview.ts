import {
  istDateString,
  provisionalPreviewSchema,
  type CandleInterval,
  type MarketSessionWindow,
  type OhlcIntervalRecord,
  type ProvisionalPreview,
  type ProviderId
} from "@markethub/contracts";

/**
 * Provisional live preview (DATA_LAYER_UPGRADE_PLAN §6 P2, owner scope item 2).
 *
 * The live marketOHLC I1/1m and 1d values are forming buckets: they are built
 * here in memory, flagged `provisional: true`, and never written to SQLite
 * (the candle repository rejects provisional rows). Only a verified session
 * window may produce a preview; a missing observation is reported, never
 * synthesized.
 */

const MINUTE_MS = 60_000;
const ONE_MINUTE_ALIASES = new Set(["I1", "1m", "1min"]);
const DAILY_ALIASES = new Set(["1d", "1D", "d1"]);

export interface PreviewQuoteSource {
  provider: ProviderId | null;
  receivedAtMs: number;
  ohlc: OhlcIntervalRecord[];
  oi?: number | null;
}

export interface ProvisionalPreviewInput {
  canonicalId: string;
  interval: CandleInterval;
  nowMs: number;
  dayStartMs: number;
  windows: MarketSessionWindow[];
  sessionSource: "CALENDAR" | "DEFAULT" | "NONE";
  quote: PreviewQuoteSource | null;
}

/** Session window containing `tsMs` (IST day already applied), or null. */
export function sessionWindowAt(tsMs: number, dayStartMs: number, windows: MarketSessionWindow[]): MarketSessionWindow | null {
  for (const window of windows) {
    const open = dayStartMs + window.openMinutes * MINUTE_MS;
    const end = dayStartMs + window.endMinutes * MINUTE_MS;
    if (tsMs >= open && tsMs < end) return window;
  }
  return null;
}

export function buildProvisionalPreview(input: ProvisionalPreviewInput): ProvisionalPreview {
  const base = {
    canonicalId: input.canonicalId,
    interval: input.interval,
    sessionDate: istDateString(input.nowMs),
    sessionSource: input.sessionSource
  };
  if (input.interval !== "1m" && input.interval !== "1D") {
    return provisionalPreviewSchema.parse({ ...base, candle: null, reason: "preview is defined for base intervals only" });
  }
  if (!input.quote || input.quote.provider === null) {
    return provisionalPreviewSchema.parse({ ...base, candle: null, reason: "no live observation for this instrument" });
  }
  const window = sessionWindowAt(input.nowMs, input.dayStartMs, input.windows);
  if (!window) {
    return provisionalPreviewSchema.parse({ ...base, candle: null, reason: "outside the verified session window" });
  }
  const record = input.quote.ohlc.find((r) =>
    input.interval === "1m" ? ONE_MINUTE_ALIASES.has(r.interval) : DAILY_ALIASES.has(r.interval)
  );
  if (!record) {
    return provisionalPreviewSchema.parse({ ...base, candle: null, reason: `no ${input.interval} OHLC interval in the live observation` });
  }
  const open = input.dayStartMs + window.openMinutes * MINUTE_MS;
  const observedMs = record.timestamp.trusted && record.timestamp.normalizedMs !== null
    ? record.timestamp.normalizedMs
    : input.nowMs;
  const tsMs = input.interval === "1m"
    ? open + Math.floor((Math.max(observedMs, open) - open) / MINUTE_MS) * MINUTE_MS
    : input.dayStartMs;
  const volume = typeof record.volume === "number" && Number.isFinite(record.volume) && record.volume >= 0
    ? Math.trunc(record.volume)
    : null;
  const oi = typeof input.quote.oi === "number" && Number.isInteger(input.quote.oi) && input.quote.oi >= 0
    ? input.quote.oi
    : null;
  return provisionalPreviewSchema.parse({
    ...base,
    candle: {
      canonicalId: input.canonicalId,
      interval: input.interval,
      tsMs,
      open: record.open,
      high: record.high,
      low: record.low,
      close: record.close,
      volume,
      oi,
      provider: input.quote.provider,
      provenance: {
        source: "provider-feed",
        provider: input.quote.provider,
        receivedAt: new Date(input.quote.receivedAtMs).toISOString(),
        notes: "live preview; provisional forming bucket, never persisted"
      },
      receivedAtMs: input.quote.receivedAtMs,
      provisional: true
    },
    reason: null
  });
}

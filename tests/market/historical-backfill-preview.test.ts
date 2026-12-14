import { describe, expect, test } from "bun:test";
import {
  FYERS_RATE_GATE_LIMITS,
  UPSTOX_RATE_GATE_LIMITS,
  previewBackfill
} from "../../packages/market-core/src/index";

const NOW = Date.parse("2026-12-14T10:00:00+05:30");
const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY";
const mapping = (provider: "UPSTOX" | "FYERS") => ({
  provider, canonicalId: CANON, nativeIdentifier: provider === "UPSTOX" ? "NSE_INDEX|Nifty 50" : "NSE:NIFTY50-INDEX",
  status: "ACTIVE" as const, validFrom: "2026-01-01T00:00:00.000Z"
});

describe("previewBackfill", () => {
  const base = {
    request: {
      canonicalId: CANON, interval: "5m" as const,
      fromMs: Date.parse("2026-10-01T00:00:00Z"), toMs: Date.parse("2026-12-01T00:00:00Z")
    },
    mappings: [mapping("UPSTOX"), mapping("FYERS")],
    nowMs: NOW
  };

  test("reports chunk count, eligible providers and remaining caps without any provider call", () => {
    const preview = previewBackfill({
      ...base,
      backfillAttemptsToday: 10,
      limits: { FYERS: FYERS_RATE_GATE_LIMITS, UPSTOX: UPSTOX_RATE_GATE_LIMITS }
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.providers).toEqual(["FYERS", "UPSTOX"]); // deterministic order
    expect(preview.chunkCount).toBeGreaterThan(1); // two months of 5m → month chunks
    expect(preview.estimatedRequests).toBe(preview.chunkCount);
    expect(preview.backfillCapRemaining).toBe(90); // 100 - 10
    expect(preview.warnings).toEqual([]);
  });

  test("warns when the range predates a provider's documented availability window", () => {
    const preview = previewBackfill({
      ...base,
      request: { ...base.request, interval: "1D", fromMs: Date.parse("2018-01-01T00:00:00Z"), toMs: Date.parse("2018-02-01T00:00:00Z") },
      backfillAttemptsToday: 0,
      limits: { FYERS: FYERS_RATE_GATE_LIMITS, UPSTOX: UPSTOX_RATE_GATE_LIMITS }
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.warnings.some((w) => w.includes("FYERS"))).toBe(true); // daily only ~5y on Standard
  });

  test("rejects a range no provider can serve (no active mapping) with a typed reason", () => {
    const preview = previewBackfill({ ...base, mappings: [], backfillAttemptsToday: 0, limits: { FYERS: FYERS_RATE_GATE_LIMITS, UPSTOX: UPSTOX_RATE_GATE_LIMITS } });
    expect(preview.ok).toBe(false);
    if (preview.ok) return;
    expect(preview.reason).toBe("NO_ELIGIBLE_PROVIDER");
  });

  test("rejects when the persisted backfill cap is exhausted", () => {
    const preview = previewBackfill({
      ...base,
      backfillAttemptsToday: 100,
      limits: { FYERS: FYERS_RATE_GATE_LIMITS, UPSTOX: UPSTOX_RATE_GATE_LIMITS }
    });
    expect(preview.ok).toBe(false);
    if (preview.ok) return;
    expect(preview.reason).toBe("BACKFILL_DAILY_CAP");
  });

  test("rejects an inverted or empty range", () => {
    const preview = previewBackfill({
      ...base,
      request: { ...base.request, fromMs: 100, toMs: 50 },
      backfillAttemptsToday: 0,
      limits: { FYERS: FYERS_RATE_GATE_LIMITS, UPSTOX: UPSTOX_RATE_GATE_LIMITS }
    });
    expect(preview.ok).toBe(false);
    if (preview.ok) return;
    expect(preview.reason).toBe("INVALID_RANGE");
  });
});

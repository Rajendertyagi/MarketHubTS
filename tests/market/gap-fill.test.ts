import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseIstDateOnly,
  type CandleRangeRequest,
  type HistoricalCandle,
  type MarketSessionWindow
} from "../../packages/contracts/src/index";
import {
  HistoricalCandleService,
  type ChunkFetchOutcome,
  type HistoricalFetchOutcome,
  type HistoricalProvider
} from "../../packages/market-core/src/index";
import { AppSettings, CandleRepository, openDatabase } from "../../packages/database/src/index";
import { closeDatabaseHandle, removeTempDir } from "../helpers/fs-cleanup";

const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY50";
const MIN = 60_000;
const NOW = Date.parse("2026-03-02T18:00:00+05:30");
const SESSION_DATE = "2026-01-07";
const DAY = parseIstDateOnly(SESSION_DATE);
const WINDOWS: MarketSessionWindow[] = [{ openMinutes: 555, endMinutes: 945 }];

function candleAt(tsMs: number, over: Partial<HistoricalCandle> = {}): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1m", tsMs,
    open: 100, high: 101, low: 99, close: 100.5, volume: 10, oi: null,
    provider: "UPSTOX",
    provenance: { source: "provider-rest", provider: "UPSTOX", receivedAt: new Date(tsMs).toISOString() },
    receivedAtMs: tsMs,
    ...over
  };
}

class FakeProvider implements HistoricalProvider {
  calls: CandleRangeRequest[] = [];
  constructor(readonly id: "UPSTOX" | "FYERS", private readonly behavior: "full" | "empty" | "auth" = "full") {}
  async fetchCandles(request: CandleRangeRequest): Promise<HistoricalFetchOutcome> {
    this.calls.push(request);
    if (this.behavior === "auth") throw new Error("AUTH_REQUIRED: token expired");
    if (this.behavior === "empty") return { candles: [] };
    const candles: HistoricalCandle[] = [];
    // Honest session candles: only minutes inside 09:15-15:45 IST.
    for (let t = request.fromMs; t <= request.toMs; t += MIN) {
      const minuteOfDay = Math.floor((t - parseIstDateOnly(new Date(t + 5.5 * 3600_000).toISOString().slice(0, 10))) / MIN);
      if (minuteOfDay < 555 || minuteOfDay >= 945) continue;
      candles.push(candleAt(t));
    }
    return { candles };
  }
}

class GateProvider implements HistoricalProvider {
  readonly id = "UPSTOX" as const;
  calls: CandleRangeRequest[] = [];
  private releaseGate!: () => void;
  private readonly gate = new Promise<void>((resolve) => { this.releaseGate = resolve; });
  private markBothStarted!: () => void;
  /** Resolves once two fetches are in flight at the same time. */
  readonly bothStarted = new Promise<void>((resolve) => { this.markBothStarted = resolve; });
  release(): void { this.releaseGate(); }
  async fetchCandles(request: CandleRangeRequest): Promise<HistoricalFetchOutcome> {
    this.calls.push(request);
    if (this.calls.length >= 2) this.markBothStarted();
    await this.gate;
    const candles: HistoricalCandle[] = [];
    for (let t = request.fromMs; t <= request.toMs; t += MIN) candles.push(candleAt(t));
    return { candles };
  }
}

/** Bound a barrier wait so a serialized regression fails instead of hanging the test. */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function harness<T extends HistoricalProvider = FakeProvider>(
  opts: { provider?: T; days?: Record<string, { state: "OPEN" | "CLOSED" | "UNKNOWN"; windows?: MarketSessionWindow[] }> } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), "mh-gapfill-"));
  const handle = openDatabase({ dbPath: join(dir, "g.sqlite"), migrate: true });
  const candles = new CandleRepository(handle.db, handle.sqlite);
  const provider = (opts.provider ?? new FakeProvider("UPSTOX")) as T;
  const days = opts.days ?? { [SESSION_DATE]: { state: "OPEN", windows: WINDOWS } };
  const service = new HistoricalCandleService({
    candles,
    settings: new AppSettings(handle.db),
    providers: [provider],
    calendar: {
      getSession: ({ sessionDate }) => {
        const d = days[sessionDate];
        if (!d) return { state: "CLOSED" as const, windows: [] };
        if (d.state === "OPEN") return { state: "OPEN" as const, windows: d.windows ?? WINDOWS };
        return { state: d.state, windows: [] };
      }
    },
    now: () => NOW
  });
  return { dir, handle, candles, provider, service };
}

function request(over: Partial<CandleRangeRequest> = {}): CandleRangeRequest {
  return { canonicalId: CANON, interval: "1m", fromMs: DAY + 555 * MIN, toMs: DAY + 945 * MIN - 1, ...over };
}

describe("P2 on-demand gap fill", () => {
  test("fetches only the missing ranges and commits each chunk", async () => {
    const h = harness();
    try {
      const stored: HistoricalCandle[] = [];
      for (let m = 555; m < 585; m++) stored.push(candleAt(DAY + m * MIN));
      h.candles.upsertCandles(stored);
      const checkpoints: number[] = [];
      const result = await h.service.fillGaps(request(), { onChunkCommitted: (c) => checkpoints.push(c.fromMs) });
      expect(result.status).toBe("COMPLETE");
      expect(result.missingBefore.length).toBe(1);
      expect(result.missingBefore[0]!.fromMs).toBe(DAY + 585 * MIN); // 09:45, not after the latest
      expect(h.provider.calls.length).toBe(1);
      expect(h.provider.calls[0]!.fromMs).toBe(DAY + 585 * MIN);
      expect(checkpoints).toEqual([DAY + 585 * MIN]);
      expect(result.remaining).toEqual([]);
      // The earlier stored rows were not re-fetched or overwritten.
      expect(h.candles.getCandles(CANON, "1m", DAY + 555 * MIN, DAY + 555 * MIN).length).toBe(1);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("nothing missing: NO_GAPS without a provider call", async () => {
    const h = harness();
    try {
      const stored: HistoricalCandle[] = [];
      for (let m = 555; m < 945; m++) stored.push(candleAt(DAY + m * MIN));
      h.candles.upsertCandles(stored);
      const result = await h.service.fillGaps(request());
      expect(result.status).toBe("NO_GAPS");
      expect(h.provider.calls.length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("identical concurrent requests share one fill and the same result", async () => {
    const h = harness();
    try {
      const [a, b] = await Promise.all([h.service.fillGaps(request()), h.service.fillGaps(request())]);
      expect(h.provider.calls.length).toBe(1); // one shared provider fetch
      expect(a.status).toBe("COMPLETE");
      expect(b.status).toBe("COMPLETE"); // the shared outcome, not a re-check
      expect(a.deduplicated).toBe(false);
      expect(b.deduplicated).toBe(true); // joined the in-flight fill
      expect({ ...b, deduplicated: false }).toEqual(a);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("different ranges for the same instrument are not deduplicated and run concurrently", async () => {
    const provider = new GateProvider();
    const h = harness({ provider });
    try {
      const first = h.service.fillGaps(request({ fromMs: DAY + 555 * MIN, toMs: DAY + 590 * MIN }));
      const second = h.service.fillGaps(request({ fromMs: DAY + 600 * MIN, toMs: DAY + 640 * MIN }));
      // Both fetches must be in flight before either is released: serialization
      // behind the first fill would never start the second fetch.
      await withTimeout(provider.bothStarted, 2000, "the second fill did not start concurrently");
      provider.release();
      const [a, b] = await Promise.all([first, second]);
      expect(provider.calls.length).toBe(2);
      expect(a.deduplicated).toBe(false);
      expect(b.deduplicated).toBe(false);
      expect(a.status).toBe("COMPLETE");
      expect(b.status).toBe("COMPLETE");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("a failing in-flight fill rejects every caller with the same error and is cleaned up", async () => {
    const h = harness();
    try {
      const original = h.candles.withWriteTransaction!.bind(h.candles);
      let failures = 1;
      h.candles.withWriteTransaction = ((fn: () => unknown) => {
        if (failures > 0) { failures -= 1; throw new Error("write failed"); }
        return original(fn);
      }) as typeof h.candles.withWriteTransaction;
      const [r1, r2] = await Promise.allSettled([h.service.fillGaps(request()), h.service.fillGaps(request())]);
      expect(r1.status).toBe("rejected");
      expect(r2.status).toBe("rejected");
      const e1 = (r1 as PromiseRejectedResult).reason;
      const e2 = (r2 as PromiseRejectedResult).reason;
      expect(e1).toBe(e2); // the same error, not a swallowed retry
      expect(String(e1)).toContain("write failed");
      expect(h.provider.calls.length).toBe(1); // both joined the same fetch
      // The in-flight entry is removed when the fill settles: a later call re-executes.
      const after = await h.service.fillGaps(request());
      expect(after.status).toBe("COMPLETE");
      expect(h.provider.calls.length).toBe(2);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("chunks are split by the existing provider-safe planner", async () => {
    const jan = parseIstDateOnly("2026-01-01");
    const feb = parseIstDateOnly("2026-02-01");
    const shortWindow: MarketSessionWindow[] = [{ openMinutes: 555, endMinutes: 615 }]; // 60 minutes/day keeps the test fast
    const days: Record<string, { state: "OPEN"; windows: MarketSessionWindow[] }> = {};
    for (let d = jan; d <= feb; d += 86_400_000) {
      const date = new Date(d + 5.5 * 3600_000).toISOString().slice(0, 10);
      days[date] = { state: "OPEN", windows: shortWindow };
    }
    const h = harness({ days });
    try {
      const result = await h.service.fillGaps(request({ fromMs: jan + 555 * MIN, toMs: feb + 614 * MIN }), { maxChunks: 10 });
      // 1m is planned per calendar month: January and February.
      expect(h.provider.calls.length).toBe(2);
      expect(result.chunks.length).toBe(2);
      expect(result.status).toBe("COMPLETE");
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("maxChunks bounds the work and reports LIMIT_REACHED", async () => {
    const jan = parseIstDateOnly("2026-01-01");
    const mar = parseIstDateOnly("2026-03-01");
    const shortWindow: MarketSessionWindow[] = [{ openMinutes: 555, endMinutes: 615 }];
    const days: Record<string, { state: "OPEN"; windows: MarketSessionWindow[] }> = {};
    for (let d = jan; d <= mar; d += 86_400_000) {
      const date = new Date(d + 5.5 * 3600_000).toISOString().slice(0, 10);
      days[date] = { state: "OPEN", windows: shortWindow };
    }
    const h = harness({ days });
    try {
      const result = await h.service.fillGaps(request({ fromMs: jan + 555 * MIN, toMs: mar + 614 * MIN }), { maxChunks: 1 });
      expect(h.provider.calls.length).toBe(1);
      expect(result.status).toBe("LIMIT_REACHED");
      expect(result.remaining.length).toBeGreaterThan(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("auth failure stops the fill and reports UNAVAILABLE honestly", async () => {
    const h = harness({ provider: new FakeProvider("UPSTOX", "auth") });
    try {
      const result = await h.service.fillGaps(request(), { maxChunks: 3 });
      expect(result.status).toBe("UNAVAILABLE");
      expect(result.reason).toBe("auth required");
      expect(result.remaining.length).toBe(1);
      expect(h.provider.calls.length).toBe(1); // stopped, no retry storm
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("an empty provider response stays PARTIAL with the unresolved gaps", async () => {
    const h = harness({ provider: new FakeProvider("UPSTOX", "empty") });
    try {
      const result = await h.service.fillGaps(request(), { maxChunks: 2 });
      expect(result.status).toBe("PARTIAL");
      expect(result.remaining.length).toBeGreaterThan(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("without a verified calendar nothing is fetched", async () => {
    const h = harness({ days: { [SESSION_DATE]: { state: "UNKNOWN" } } });
    try {
      const result = await h.service.fillGaps(request());
      expect(result.status).toBe("UNAVAILABLE");
      expect(result.reason).toContain("calendar unavailable");
      expect(h.provider.calls.length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("listing bounds clamp the requested range", async () => {
    const h = harness();
    try {
      const result = await h.service.fillGaps(request(), { listingFromMs: DAY + 600 * MIN });
      expect(result.fromMs).toBe(DAY + 600 * MIN);
      expect(h.provider.calls[0]!.fromMs).toBe(DAY + 600 * MIN);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });

  test("candle writes and notes commit atomically (a note failure rolls the chunk back)", async () => {
    const h = harness();
    try {
      const outcome: ChunkFetchOutcome = {
        candles: [candleAt(DAY + 555 * MIN)],
        notes: [{
          canonicalId: CANON, interval: "1m", provider: "UPSTOX",
          rangeStartMs: DAY + 555 * MIN, kind: "UNAVAILABLE", rangeEndMs: DAY + 555 * MIN,
          reasonCode: "NO_DATA", reasonJson: "{}", requestedAtMs: NOW, updatedAtMs: NOW
        }],
        unavailable: [], providersTried: ["UPSTOX"],
        providerOutcomes: [{ provider: "UPSTOX", outcome: "PERSISTED" }],
        authRequired: false, collapsedConflicts: 0
      };
      h.candles.addRangeNote = () => { throw new Error("note write failed"); };
      await expect(h.service.persistChunk(request(), outcome)).rejects.toThrow("note write failed");
      expect(h.candles.getCandles(CANON, "1m", DAY + 555 * MIN, DAY + 555 * MIN).length).toBe(0);
    } finally { closeDatabaseHandle(h.handle); removeTempDir(h.dir); }
  });
});

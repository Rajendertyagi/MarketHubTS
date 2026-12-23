import { describe, expect, test } from "bun:test";
import {
  parseIstDateOnly,
  type CandleRangeNote,
  type CandleRangeRequest,
  type HistoricalCandle,
  type HistoricalSyncConfig,
  type ProviderId,
  type RoutingMode
} from "../../packages/contracts/src/index";
import {
  HistoricalCandleService,
  HistoricalScheduleRunner,
  type ChunkFetchOutcome,
  type CandleStore,
  type HistoricalFetchOutcome,
  type HistoricalProvider,
  type RunnerCalendarSource,
  type RunnerCatalogSource,
  type RunnerEnqueueInput,
  type RunnerJob,
  type RunnerJobStore
} from "../../packages/market-core/src/index";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const WED = "2026-01-07";
const WED_1605 = Date.parse("2026-01-07T16:05:00+05:30");
const WED_0835 = Date.parse("2026-01-07T08:35:00+05:30");
const CANON = "cat:v1|NSE|FO|INDEX_OPTION|cat:v1|NSE|INDEX|INDEX|CODE:NIFTY|2026-01-29|25000|CE";

class MemoryJobStore implements RunnerJobStore {
  rows: RunnerJob[] = [];
  heartbeats: string[] = [];
  /** Counts enqueue calls, including ones the store dedupes to an existing row. */
  enqueueAttempts = 0;
  enqueue(input: RunnerEnqueueInput): { job: RunnerJob; created: boolean } {
    this.enqueueAttempts++;
    const existing = this.rows.find((r) =>
      r.configId === input.configId && r.scheduledForMs === input.scheduledForMs && input.scheduledForMs !== null);
    if (existing) return { job: existing, created: false };
    const job: RunnerJob = {
      runId: input.runId, configId: input.configId, canonicalId: input.canonicalId, interval: input.interval,
      kind: input.kind, status: "QUEUED", requestedFromMs: input.requestedFromMs, requestedToMs: input.requestedToMs,
      nextFromMs: input.requestedFromMs || null, nextAttemptAtMs: null, pauseReason: null,
      cancelRequestedAtMs: null, scheduledForMs: input.scheduledForMs ?? null,
      sessionDate: input.sessionDate ?? null, taskKind: input.taskKind ?? null, requestedMode: input.requestedMode ?? null,
      configSnapshotJson: input.configSnapshotJson, consecutiveEmpty: 0,
      createdAt: input.now.toISOString(), attemptCount: 0
    };
    this.rows.push(job);
    return { job, created: true };
  }
  claimDue(input: { owner: string; now: Date }): RunnerJob | null {
    const nowMs = input.now.getTime();
    // Same ordering contract as the durable repository: retry time, then
    // creation time, then insertion order (stable FIFO, oldest first).
    const candidate = this.rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) =>
        row.status === "QUEUED" || (row.status === "PAUSED" && row.nextAttemptAtMs !== null && row.nextAttemptAtMs <= nowMs))
      .sort((a, b) =>
        (a.row.nextAttemptAtMs ?? 0) - (b.row.nextAttemptAtMs ?? 0) ||
        a.row.createdAt.localeCompare(b.row.createdAt) ||
        a.index - b.index
      )[0]?.row;
    if (!candidate) return null;
    candidate.status = "RUNNING";
    candidate.attemptCount++;
    candidate.nextAttemptAtMs = null;
    return candidate;
  }
  checkpoint(input: { runId: string; nextFromMs: number; outcome: { inserted: number; unchanged: number; conflicts: number; refreshed: number } }): boolean {
    const job = this.rows.find((r) => r.runId === input.runId);
    if (!job || job.status !== "RUNNING") return false;
    if (job.nextFromMs !== null && input.nextFromMs <= job.nextFromMs) return false;
    job.nextFromMs = input.nextFromMs;
    return true;
  }
  finish(input: { runId: string; status: RunnerJob["status"]; pauseReason?: string | null; nextAttemptAtMs?: number | null; errorCode?: string | null; consecutiveEmpty?: number; providersTriedJson?: string; unavailableJson?: string; providerRequests?: number }): boolean {
    const job = this.rows.find((r) => r.runId === input.runId);
    if (!job || job.status !== "RUNNING") return false;
    job.status = input.status;
    job.pauseReason = input.pauseReason ?? null;
    job.nextAttemptAtMs = input.nextAttemptAtMs ?? null;
    if (input.consecutiveEmpty !== undefined) job.consecutiveEmpty = input.consecutiveEmpty;
    if (input.providersTriedJson !== undefined) job.providersTriedJson = input.providersTriedJson;
    if (input.unavailableJson !== undefined) job.unavailableJson = input.unavailableJson;
    if (input.providerRequests !== undefined) job.providerRequests = input.providerRequests;
    return true;
  }
  recoverStale(): number { return 0; }
  latestForConfig(configId: string): RunnerJob | null {
    return this.rows.filter((r) => r.configId === configId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  }
  latestFloorFor(): number | null { return null; }
  heartbeat(runId: string, owner: string, now: Date): boolean {
    this.heartbeats.push(now.getTime());
    return true;
  }
  get(runId: string): RunnerJob | null {
    return this.rows.find((r) => r.runId === runId) ?? null;
  }
  hasJobForSession(occurrence: { canonicalId: string; interval: string; kind: string; sessionDate: string; taskKind?: string | null }): boolean {
    return this.rows.some((r) =>
      r.canonicalId === occurrence.canonicalId &&
      r.interval === occurrence.interval &&
      r.kind === occurrence.kind &&
      r.sessionDate === occurrence.sessionDate &&
      (r.taskKind ?? null) === (occurrence.taskKind ?? null));
  }
}

function config(over: Partial<HistoricalSyncConfig> = {}): HistoricalSyncConfig {
  return {
    id: "cfg-1", canonicalId: CANON, interval: "1m", enabled: true,
    dateRangeJson: null, scheduleJson: '{"everyMinutes":5}', providerPolicyJson: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over
  };
}

interface DayDecision { state: "OPEN" | "CLOSED" | "UNKNOWN"; openMinutes?: number; endMinutes?: number }

function fakeCalendar(days: Record<string, DayDecision>): RunnerCalendarSource & { refreshes: string[]; sessionCalls: string[] } {
  const refreshes: string[] = [];
  const sessionCalls: string[] = [];
  return {
    refreshes,
    sessionCalls,
    getSession: ({ sessionDate }) => {
      sessionCalls.push(sessionDate);
      const day = days[sessionDate];
      if (!day) return { state: "CLOSED", openMinutes: null, endMinutes: null, special: false, source: "fake-closed" };
      return {
        state: day.state,
        openMinutes: day.openMinutes ?? null,
        endMinutes: day.endMinutes ?? null,
        special: false,
        source: "fake"
      };
    },
    refreshForDate: async ({ sessionDate }) => { refreshes.push(sessionDate); }
  };
}

function chunk(over: Partial<ChunkFetchOutcome> = {}): ChunkFetchOutcome {
  return {
    candles: [], notes: [], unavailable: [], providersTried: ["FYERS"],
    providerOutcomes: [{ provider: "FYERS", outcome: "PERSISTED" }],
    authRequired: false, collapsedConflicts: 0,
    ...over
  };
}

function harness(opts: {
  days?: Record<string, DayDecision>;
  clock?: number;
  stored?: number[];
  /** Authoritative range notes served by the candle store's optional seam. */
  rangeNotes?: CandleRangeNote[];
  maxChunksPerTick?: number;
  maxJobsPerTick?: number;
  maxCalendarRefreshesPerTick?: number;
  service?: (request: CandleRangeRequest) => ChunkFetchOutcome | Promise<ChunkFetchOutcome>;
  chunkSpacingMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  configOver?: Partial<HistoricalSyncConfig>;
  configs?: HistoricalSyncConfig[];
  /** Omit the calendar entirely (legacy heuristic session profile). */
  noCalendar?: boolean;
  catalog?: RunnerCatalogSource;
  requestedRouting?: () => { mode: RoutingMode; provider: ProviderId | null };
  providers?: HistoricalProvider[];
  rolloverEvents?: () => import("../../packages/market-core/src/index").FuturesRolloverEvent[];
} = {}) {
  const jobs = new MemoryJobStore();
  const clock = { now: opts.clock ?? WED_1605 };
  const stored = (opts.stored ?? []).slice().sort((a, b) => a - b);
  const calls: CandleRangeRequest[] = [];
  const upsertOptions: Array<{ refresh?: boolean; finalize?: boolean; baseOnly?: boolean } | undefined> = [];
  const calendar = fakeCalendar(opts.days ?? {
    [WED]: { state: "OPEN", openMinutes: 555, endMinutes: 945 }
  });
  const candleStore: CandleStore = {
    getCandles: (_id: string, _interval: string, fromMs: number, toMs: number) =>
      stored.filter((ts) => ts >= fromMs && ts <= toMs).map((tsMs) => ({ tsMs })),
    getCoveredTimestamps: (_id: string, _interval: string, fromMs: number, toMs: number) =>
      stored.filter((ts) => ts >= fromMs && ts <= toMs),
    getCandleTimestampsPage: (_id: string, _interval: string, fromMs: number, toMs: number, afterTsMs: number | null, limit = 5000) =>
      stored.filter((ts) => ts >= fromMs && ts <= toMs && (afterTsMs === null || ts > afterTsMs)).slice(0, limit),
    getRangeNotes: (_id: string, _interval: string, fromMs: number, toMs: number) =>
      (opts.rangeNotes ?? []).filter((n) => n.rangeEndMs >= fromMs && n.rangeStartMs <= toMs),
    getLatestCandleTs: () => (stored.length > 0 ? stored[stored.length - 1]! : null),
    upsertCandles: (candles: HistoricalCandle[], options?: { refresh?: boolean; finalize?: boolean; baseOnly?: boolean }) => {
      upsertOptions.push(options);
      stored.push(...candles.map((c) => c.tsMs));
      stored.sort((x, y) => x - y);
      return { inserted: candles.length, unchanged: 0, conflicts: 0, refreshed: 0 };
    },
    addRangeNote: () => {}
  };
  // Real service for routing-semantics tests: provider selection is the
  // production code path, only the providers and store are fakes.
  const realService = opts.providers
    ? new HistoricalCandleService({
        candles: candleStore,
        settings: { getRetention: () => ({ valid: false, settings: null, error: null }) },
        providers: opts.providers
      })
    : null;
  const runner = new HistoricalScheduleRunner({
    jobs,
    configs: { listSyncConfigs: () => opts.configs ?? [config(opts.configOver)] },
    candles: candleStore,
    service: {
      async fetchChunk(request, options) {
        calls.push(request);
        if (realService) return realService.fetchChunk(request, options);
        return opts.service ? opts.service(request) : chunk();
      }
    },
    catalog: opts.catalog ?? {
      getInstrumentByCanonicalId: async () => ({ segment: "FO", instrumentCategory: "INDEX_OPTION" })
    },
    ...(opts.noCalendar ? {} : { calendar }),
    sessionSchedulerEnabled: () => true,
    maxChunksPerTick: opts.maxChunksPerTick ?? 100,
    ...(opts.maxJobsPerTick !== undefined ? { maxJobsPerTick: opts.maxJobsPerTick } : {}),
    ...(opts.maxCalendarRefreshesPerTick !== undefined ? { maxCalendarRefreshesPerTick: opts.maxCalendarRefreshesPerTick } : {}),
    requestedRouting: opts.requestedRouting ?? (() => ({ mode: "AUTO", provider: null })),
    ...(opts.rolloverEvents ? { rolloverEvents: opts.rolloverEvents } : {}),
    ...(opts.chunkSpacingMs ? { chunkSpacingMs: opts.chunkSpacingMs } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    now: () => clock.now,
    ownerId: "test-owner",
    tickIntervalMs: 1000,
    scheduledEnqueueEnabled: () => true
  });
  return { jobs, runner, calls, stored, clock, calendar, upsertOptions };
}

function fakeProvider(
  id: ProviderId,
  handler: (request: CandleRangeRequest) => HistoricalFetchOutcome
): HistoricalProvider & { calls: CandleRangeRequest[] } {
  const calls: CandleRangeRequest[] = [];
  return {
    id,
    calls,
    async fetchCandles(request) {
      calls.push(request);
      return handler(request);
    }
  };
}

function fiveMinuteCandle(tsMs: number, provider: ProviderId): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "5m", tsMs, open: 1, high: 2, low: 0.5, close: 1.5,
    volume: 1, oi: null, provider,
    provenance: { source: "provider-rest", provider, receivedAt: new Date(tsMs).toISOString() },
    receivedAtMs: tsMs
  };
}

const istDayStart = (date: string) => parseIstDateOnly(date);

describe("session-calendar scheduler (P1)", () => {
  test("trading day after close+15 enqueues one session-scoped EOD task with persisted identity", async () => {
    const h = harness();
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.length).toBe(1);
    const job = h.jobs.rows[0]!;
    expect(job.sessionDate).toBe(WED);
    expect(job.taskKind).toBe("EOD");
    expect(job.requestedMode).toBe("AUTO");
    expect(job.scheduledForMs).toBe(istDayStart(WED) + (945 + 15) * MIN); // F&O close + 15
    expect(job.requestedFromMs).toBe(istDayStart(WED) + 555 * MIN);
    expect(job.requestedToMs).toBe(istDayStart(WED) + 945 * MIN - 1);
    expect(job.status).toBe("SUCCEEDED"); // claimed and drained in the same tick
    expect(h.calls.length).toBe(1);
  });

  test("premarket refresh at 08:30 IST runs once per date and enqueues no EOD before it is due", async () => {
    const h = harness({ clock: WED_0835 });
    await h.runner.runOnce(h.clock.now);
    expect(h.calendar.refreshes).toEqual([WED]);
    expect(h.jobs.rows.length).toBe(0); // close+15 not reached
    await h.runner.runOnce(h.clock.now + MIN);
    expect(h.calendar.refreshes).toEqual([WED]); // once per date
  });

  test("startup refresh runs once even before 08:30", async () => {
    const early = Date.parse("2026-01-07T07:00:00+05:30");
    const h = harness({ clock: early });
    await h.runner.runOnce(h.clock.now);
    expect(h.calendar.refreshes).toEqual([WED]);
    await h.runner.runOnce(h.clock.now + MIN);
    expect(h.calendar.refreshes).toEqual([WED]);
  });

  test("weekends and holidays enqueue no candle work", async () => {
    const saturday = Date.parse("2026-01-10T16:05:00+05:30");
    const h = harness({
      clock: saturday,
      days: {
        "2026-01-10": { state: "CLOSED" },
        "2026-01-09": { state: "OPEN", openMinutes: 555, endMinutes: 945 }
      }
    });
    await h.runner.runOnce(h.clock.now);
    // No Saturday task; the Friday session is already stored by the caller in
    // this scenario only if covered, so a Friday catch-up is allowed. Assert
    // the Saturday date itself never appears.
    expect(h.jobs.rows.every((r) => r.sessionDate !== "2026-01-10")).toBe(true);
  });

  test("special session on a weekend uses official windows", async () => {
    const saturday = Date.parse("2026-01-10T16:05:00+05:30");
    const h = harness({
      clock: saturday,
      days: { "2026-01-10": { state: "OPEN", openMinutes: 600, endMinutes: 720 } }
    });
    await h.runner.runOnce(h.clock.now);
    const job = h.jobs.rows.find((r) => r.sessionDate === "2026-01-10")!;
    expect(job).toBeDefined();
    expect(job.requestedFromMs).toBe(istDayStart("2026-01-10") + 600 * MIN);
    expect(job.requestedToMs).toBe(istDayStart("2026-01-10") + 720 * MIN - 1);
  });

  test("unknown calendar fails closed (no enqueue)", async () => {
    const h = harness({ days: { [WED]: { state: "UNKNOWN" } } });
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.length).toBe(0);
  });

  test("an unknown older date never blocks today's independently verified session (bounded refresh)", async () => {
    const h = harness({
      maxCalendarRefreshesPerTick: 2,
      days: {
        [WED]: { state: "OPEN", openMinutes: 555, endMinutes: 945 },
        "2026-01-06": { state: "UNKNOWN" },
        "2026-01-05": { state: "UNKNOWN" },
        "2026-01-02": { state: "UNKNOWN" }
      }
    });
    await h.runner.runOnce(h.clock.now);
    // Today is verified OPEN, so it schedules even though older dates are unknown.
    expect(h.jobs.rows.some((r) => r.sessionDate === WED)).toBe(true);
    // Premarket refresh for today plus at most the per-tick budget for older dates.
    expect(h.calendar.refreshes.length).toBeLessThanOrEqual(1 + 2);
    expect(h.calendar.refreshes.filter((d) => d !== WED).length).toBe(2);
  });

  test("restart catch-up enqueues the most recent 5 missed sessions oldest-first", async () => {
    const tradingDays = [
      "2026-01-07", "2026-01-06", "2026-01-05", "2026-01-02", "2026-01-01",
      "2025-12-31", "2025-12-30", "2025-12-29"
    ];
    const days = Object.fromEntries(tradingDays.map((d) => [d, { state: "OPEN", openMinutes: 555, endMinutes: 945 }]));
    const h = harness({ days });
    await h.runner.runOnce(h.clock.now);
    const enqueued = h.jobs.rows.filter((r) => r.configId === "cfg-1").map((r) => r.sessionDate);
    // Newest five sessions, enqueued oldest first; anything older is explicit backfill.
    expect(enqueued).toEqual(["2026-01-01", "2026-01-02", "2026-01-05", "2026-01-06", "2026-01-07"]);
  });

  test("only missing ranges are enqueued (resumes after stored coverage, gap-aware)", async () => {
    // Every minute from the open through 10:00 is stored except nothing before;
    // the first missing start is 10:01, not "after the latest candle" blindly.
    const open = istDayStart(WED) + 555 * MIN;
    const storedTs: number[] = [];
    for (let t = open; t <= istDayStart(WED) + 600 * MIN; t += MIN) storedTs.push(t);
    const h = harness({ stored: storedTs });
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.length).toBe(1);
    expect(h.jobs.rows[0]!.requestedFromMs).toBe(istDayStart(WED) + 601 * MIN);
    expect(h.jobs.rows[0]!.requestedToMs).toBe(istDayStart(WED) + 945 * MIN - 1);
  });

  test("a single late candle does not make a session complete (no false complete)", async () => {
    // The P1 shortcut treated the latest candle as full coverage. A 1m session
    // with only its last candle stored still has 374 missing starts.
    const last = istDayStart(WED) + 944 * MIN;
    const h = harness({ stored: [last] });
    await h.runner.runOnce(h.clock.now);
    const job = h.jobs.rows[0]!;
    expect(job).toBeDefined();
    expect(job.requestedFromMs).toBe(istDayStart(WED) + 555 * MIN);
    expect(job.requestedToMs).toBe(istDayStart(WED) + 944 * MIN - 1); // end of the last missing minute (943)
  });

  test("fully covered session is skipped", async () => {
    const open = istDayStart(WED) + 555 * MIN;
    const storedTs: number[] = [];
    for (let t = open; t < istDayStart(WED) + 945 * MIN; t += MIN) storedTs.push(t);
    const h = harness({ stored: storedTs });
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.length).toBe(0);
  });

  test("a note-covered gap is not re-enqueued forever (UNAVAILABLE notes suppress expectations)", async () => {
    const open = istDayStart(WED) + 555 * MIN;
    const close = istDayStart(WED) + 945 * MIN;
    const storedTs: number[] = [];
    for (let t = open + 5 * MIN; t < close; t += MIN) storedTs.push(t);
    const note: CandleRangeNote = {
      canonicalId: CANON, interval: "1m", provider: "UPSTOX",
      rangeStartMs: open, rangeEndMs: open + 4 * MIN, kind: "UNAVAILABLE",
      reasonCode: "ENTITLEMENT", reasonJson: "{}", requestedAtMs: 0, updatedAtMs: 0
    };
    const h = harness({ stored: storedTs, rangeNotes: [note] });
    await h.runner.runOnce(h.clock.now);
    // The only missing starts are permanently unavailable: covered, not re-fetched.
    expect(h.jobs.rows.length).toBe(0);
  });

  test("a store without the range-note seam keeps the pre-seam behavior (no suppression)", async () => {
    const open = istDayStart(WED) + 555 * MIN;
    const close = istDayStart(WED) + 945 * MIN;
    const storedTs: number[] = [];
    for (let t = open + 5 * MIN; t < close; t += MIN) storedTs.push(t);
    const note: CandleRangeNote = {
      canonicalId: CANON, interval: "1m", provider: "UPSTOX",
      rangeStartMs: open, rangeEndMs: open + 4 * MIN, kind: "UNAVAILABLE",
      reasonCode: "ENTITLEMENT", reasonJson: "{}", requestedAtMs: 0, updatedAtMs: 0
    };
    const h = harness({ stored: storedTs, rangeNotes: [note] });
    delete (h.runner["opts"].candles as { getRangeNotes?: unknown }).getRangeNotes;
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.length).toBe(1);
    expect(h.jobs.rows[0]!.requestedFromMs).toBe(open);
  });

  test("newer data beyond a session does not hide an older missing session", async () => {
    const TUE = "2026-01-06";
    const open = { state: "OPEN" as const, openMinutes: 555, endMinutes: 945 };
    const h = harness({
      days: { [TUE]: open, [WED]: open },
      // Only Wednesday has data. Tuesday's session is empty, and the global
      // latest candle lies beyond Tuesday's window: it must not be treated
      // as Tuesday coverage, or the catch-up session would never enqueue.
      stored: [istDayStart(WED) + 600 * MIN]
    });
    await h.runner.runOnce(h.clock.now);
    const tuesday = h.jobs.rows.find((r) => r.sessionDate === TUE);
    expect(tuesday).toBeDefined();
    expect(tuesday!.requestedFromMs).toBe(istDayStart(TUE) + 555 * MIN);
    expect(tuesday!.requestedToMs).toBe(istDayStart(TUE) + 945 * MIN - 1);
    // Wednesday itself is still gap-aware: a single candle at 10:00 leaves the
    // whole 09:15-10:00 head missing, so the job starts at the session open.
    const wednesday = h.jobs.rows.find((r) => r.sessionDate === WED);
    expect(wednesday!.requestedFromMs).toBe(istDayStart(WED) + 555 * MIN);
  });

  test("due-session scan is memoized per exchange/segment within a tick", async () => {
    const h = harness({
      configs: [config({ id: "cfg-a" }), config({ id: "cfg-b" }), config({ id: "cfg-c" })]
    });
    await h.runner.runOnce(h.clock.now);
    // The 21-day scan asks the calendar once per date for the shared NSE|FO
    // scope, not once per config (three identical configs here).
    expect(h.calendar.sessionCalls.filter((d) => d === "2025-12-31").length).toBe(1);
  });

  test("session enqueue streams stored timestamps in keyset pages (no full session array)", async () => {
    const open = istDayStart(WED) + 555 * MIN;
    const storedTs: number[] = [];
    for (let t = open; t <= istDayStart(WED) + 600 * MIN; t += MIN) storedTs.push(t);
    const h = harness({ stored: storedTs });
    const pages: Array<number | null> = [];
    const original = h.runner["opts"].candles.getCandleTimestampsPage!;
    h.runner["opts"].candles.getCandleTimestampsPage = (...args) => {
      pages.push(args[4] ?? null);
      return original(...args);
    };
    let getCandlesCalls = 0;
    h.runner["opts"].candles.getCandles = () => { getCandlesCalls++; return []; };
    await h.runner.runOnce(h.clock.now);
    expect(getCandlesCalls).toBe(0); // keyset paging path
    expect(pages.length).toBeGreaterThan(0);
    expect(h.jobs.rows[0]!.requestedFromMs).toBe(istDayStart(WED) + 601 * MIN);
  });

  test("a session occurrence that already has a job is not re-planned", async () => {
    const h = harness();
    h.jobs.enqueue({
      runId: "run-existing", configId: "cfg-1", canonicalId: CANON, interval: "1m", kind: "SCHEDULED_INCREMENTAL",
      requestedFromMs: istDayStart(WED) + 555 * MIN, requestedToMs: istDayStart(WED) + 945 * MIN - 1,
      scheduledForMs: istDayStart(WED) + (945 + 15) * MIN, sessionDate: WED, taskKind: "EOD",
      configSnapshotJson: JSON.stringify(config()), now: new Date(WED_1605)
    });
    expect(h.jobs.enqueueAttempts).toBe(1);
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.enqueueAttempts).toBe(1); // the occurrence already owns its work (any status)
  });

  test("session-mode enqueue does not require a legacy interval schedule", async () => {
    const h = harness({ configOver: { scheduleJson: null } });
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.length).toBe(1);
    expect(h.jobs.rows[0]!.sessionDate).toBe(WED);
  });

  test("a startup refresh before 08:30 does not suppress the 08:30 premarket refresh", async () => {
    const early = Date.parse("2026-01-07T07:00:00+05:30");
    const h = harness({ clock: early });
    await h.runner.runOnce(h.clock.now);
    expect(h.calendar.refreshes).toEqual([WED]); // startup refresh only
    h.clock.now = Date.parse("2026-01-07T08:31:00+05:30");
    await h.runner.runOnce(h.clock.now);
    expect(h.calendar.refreshes).toEqual([WED, WED]); // real premarket refresh still ran
  });

  test("next-day catch-up of an expiry session uses the expiry day's close", async () => {
    const h = harness({
      noCalendar: true,
      clock: Date.parse("2026-01-08T10:00:00+05:30"), // day AFTER the expiry
      configOver: { enabled: false },
      catalog: {
        getInstrumentByCanonicalId: async () => ({
          segment: "FO", instrumentCategory: "INDEX_OPTION", derivative: { expiryDate: WED }
        })
      }
    });
    h.jobs.enqueue({
      runId: "run-expiry-catchup", configId: null, canonicalId: CANON, interval: "5m", kind: "SCHEDULED_INCREMENTAL",
      requestedFromMs: istDayStart(WED) + 555 * MIN, requestedToMs: istDayStart(WED) + 945 * MIN - 1,
      configSnapshotJson: JSON.stringify(config({ enabled: false })),
      sessionDate: WED, taskKind: "EOD", now: new Date(h.clock.now)
    });
    await h.runner.runOnce(h.clock.now);
    // The expiry session closed at 15:30 (930), not the 15:45 (945) F&O close.
    expect(h.calls[0]!.sessionEndMinutes).toBe(930);
  });
});

describe("EOD drain loop (P1)", () => {
  test("drains multiple session chunks sequentially within one tick", async () => {
    const h = harness();
    const from = Date.parse("2025-10-01T00:00:00+05:30");
    const to = Date.parse("2026-01-01T00:00:00+05:30");
    h.jobs.enqueue({
      runId: "run-drain", configId: null, canonicalId: CANON, interval: "5m", kind: "SCHEDULED_INCREMENTAL",
      requestedFromMs: from, requestedToMs: to, configSnapshotJson: JSON.stringify(config()),
      sessionDate: WED, taskKind: "EOD", now: new Date(WED_1605)
    });
    await h.runner.runOnce(WED_1605);
    expect(h.calls.length).toBeGreaterThan(1); // 5m chunks are monthly: 4 chunks
    expect(h.jobs.rows[0]!.status).toBe("SUCCEEDED");
  });

  test("drain is bounded by maxChunksPerTick and parks the remainder", async () => {
    // Disabled config: the scheduler enqueues nothing, so only this job drains.
    const h = harness({ maxChunksPerTick: 2, configOver: { enabled: false } });
    h.jobs.enqueue({
      runId: "run-bound", configId: null, canonicalId: CANON, interval: "5m", kind: "SCHEDULED_INCREMENTAL",
      requestedFromMs: Date.parse("2025-10-01T00:00:00+05:30"),
      requestedToMs: Date.parse("2026-01-01T00:00:00+05:30"),
      configSnapshotJson: JSON.stringify(config()),
      sessionDate: WED, taskKind: "EOD", now: new Date(WED_1605)
    });
    await h.runner.runOnce(WED_1605);
    expect(h.calls.length).toBe(2);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.nextAttemptAtMs).toBe(WED_1605 + 1000);
  });

  test("cancellation between drained chunks stops the loop at a safe boundary", async () => {
    const sleeps: number[] = [];
    const h = harness({
      configOver: { enabled: false },
      chunkSpacingMs: () => 5,
      sleep: async (ms) => { sleeps.push(ms); h.jobs.rows[0]!.cancelRequestedAtMs = WED_1605; }
    });
    h.jobs.enqueue({
      runId: "run-cancel", configId: null, canonicalId: CANON, interval: "5m", kind: "SCHEDULED_INCREMENTAL",
      requestedFromMs: Date.parse("2025-10-01T00:00:00+05:30"),
      requestedToMs: Date.parse("2026-01-01T00:00:00+05:30"),
      configSnapshotJson: JSON.stringify(config()),
      sessionDate: WED, taskKind: "EOD", now: new Date(WED_1605)
    });
    await h.runner.runOnce(WED_1605);
    expect(h.calls.length).toBe(1); // second chunk never dispatched
    expect(sleeps).toEqual([5]); // one pacing wait between chunks
    expect(h.jobs.rows[0]!.status).toBe("CANCELLED");
  });

  test("legacy non-session jobs keep one chunk per tick", async () => {
    // Disabled config: the scheduler enqueues nothing, so only this job runs.
    const h = harness({ configOver: { enabled: false } });
    h.jobs.enqueue({
      runId: "run-legacy", configId: null, canonicalId: CANON, interval: "5m", kind: "BACKFILL",
      requestedFromMs: Date.parse("2025-10-01T00:00:00+05:30"),
      requestedToMs: Date.parse("2026-01-01T00:00:00+05:30"),
      configSnapshotJson: JSON.stringify(config()),
      now: new Date(WED_1605)
    });
    await h.runner.runOnce(WED_1605);
    expect(h.calls.length).toBe(1);
    expect(h.jobs.rows[0]!.status).toBe("PAUSED");
  });

  test("N single-chunk session jobs all complete in one runOnce, oldest first", async () => {
    // No scheduled-enqueue noise: only the pre-enqueued jobs below exist.
    const h = harness({ configOver: { enabled: false } });
    const base = Date.parse("2026-01-07T10:00:00+05:30");
    const N = 4;
    for (let i = 0; i < N; i++) {
      h.jobs.enqueue({
        runId: `run-multi-${i}`, configId: null, canonicalId: CANON, interval: "5m", kind: "SCHEDULED_INCREMENTAL",
        requestedFromMs: base + i * DAY, requestedToMs: base + i * DAY + 60 * MIN, // one 5m chunk
        configSnapshotJson: JSON.stringify(config({ enabled: false })),
        sessionDate: WED, taskKind: "EOD", now: new Date(WED_1605 + i * 1000)
      });
    }
    await h.runner.runOnce(WED_1605);
    expect(h.jobs.rows.map((r) => r.status)).toEqual(Array(N).fill("SUCCEEDED"));
    // Successive claims drain in the store's oldest-first order, not one per tick.
    expect(h.calls.map((c) => c.fromMs)).toEqual([0, 1, 2, 3].map((i) => base + i * DAY));
  });

  test("successive-job drain is bounded by maxJobsPerTick", async () => {
    const h = harness({ configOver: { enabled: false }, maxJobsPerTick: 2 });
    const base = Date.parse("2026-01-07T10:00:00+05:30");
    for (let i = 0; i < 3; i++) {
      h.jobs.enqueue({
        runId: `run-bound-${i}`, configId: null, canonicalId: CANON, interval: "5m", kind: "SCHEDULED_INCREMENTAL",
        requestedFromMs: base + i * DAY, requestedToMs: base + i * DAY + 60 * MIN,
        configSnapshotJson: JSON.stringify(config({ enabled: false })),
        sessionDate: WED, taskKind: "EOD", now: new Date(WED_1605 + i * 1000)
      });
    }
    await h.runner.runOnce(WED_1605);
    expect(h.calls.length).toBe(2);
    expect(h.jobs.rows.map((r) => r.status)).toEqual(["SUCCEEDED", "SUCCEEDED", "QUEUED"]);
  });
});

describe("routing modes applied by the runner (P1)", () => {
  const CHUNK_TS = istDayStart(WED) + 600 * MIN;

  test("MANUAL scheduled job never falls back to the other provider", async () => {
    const fyers = fakeProvider("FYERS", () => { throw new Error("HTTP 500 upstream"); });
    const upstox = fakeProvider("UPSTOX", () => ({ candles: [fiveMinuteCandle(CHUNK_TS, "UPSTOX")] }));
    const h = harness({
      providers: [fyers, upstox],
      requestedRouting: () => ({ mode: "AUTO", provider: null }), // global must not override the policy
      configOver: { providerPolicyJson: JSON.stringify({ mode: "MANUAL", preferredProvider: "FYERS" }) }
    });
    await h.runner.runOnce(h.clock.now);
    const job = h.jobs.rows[0]!;
    expect(job.requestedMode).toBe("MANUAL");
    expect(fyers.calls.length).toBe(1);
    expect(fyers.calls[0]).toMatchObject({ routingMode: "MANUAL", provider: "FYERS" });
    expect(upstox.calls.length).toBe(0); // strict: no fallback, ever
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("PROVIDER_UNAVAILABLE");
  });

  test("AUTO job keeps AUTO semantics end-to-end (no provider pin, gap-driven failover)", async () => {
    const fyers = fakeProvider("FYERS", () => { throw new Error("HTTP 500 upstream"); });
    const upstox = fakeProvider("UPSTOX", () => ({ candles: [fiveMinuteCandle(CHUNK_TS, "UPSTOX")] }));
    const h = harness({
      providers: [fyers, upstox],
      // The global setting says MANUAL/FYERS, but the policy's AUTO was
      // persisted on the job and stays authoritative during execution.
      requestedRouting: () => ({ mode: "MANUAL", provider: "FYERS" }),
      configOver: { providerPolicyJson: JSON.stringify({ mode: "AUTO", preferredProvider: "FYERS" }) }
    });
    await h.runner.runOnce(h.clock.now);
    const job = h.jobs.rows[0]!;
    expect(job.requestedMode).toBe("AUTO");
    expect(fyers.calls[0]!.routingMode).toBe("AUTO");
    expect(fyers.calls[0]!.provider).toBeUndefined(); // AUTO never pins a provider
    expect(upstox.calls.length).toBe(1); // failed over for the unresolved range
    expect(job.status).toBe("SUCCEEDED");
  });

  test("PREFER tries the preferred provider first and still falls back", async () => {
    const upstox = fakeProvider("UPSTOX", () => { throw new Error("HTTP 500 upstream"); });
    const fyers = fakeProvider("FYERS", () => ({ candles: [fiveMinuteCandle(CHUNK_TS, "FYERS")] }));
    const h = harness({
      providers: [fyers, upstox],
      configOver: { providerPolicyJson: JSON.stringify({ mode: "PREFER", preferredProvider: "UPSTOX" }) }
    });
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows[0]!.requestedMode).toBe("PREFER");
    expect(upstox.calls.length).toBe(1);
    expect(fyers.calls.length).toBe(1);
    expect(upstox.calls[0]!.routingMode).toBe("PREFER");
  });

  test("per-config policy wins over the global routing setting; global fills only unspecified fields", async () => {
    // A preferred provider without an explicit mode keeps the legacy PREFER
    // semantics documented on providerPolicySchema, not the global MANUAL.
    const h = harness({
      requestedRouting: () => ({ mode: "MANUAL", provider: "UPSTOX" }),
      configOver: { providerPolicyJson: JSON.stringify({ preferredProvider: "FYERS" }) }
    });
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows[0]!.requestedMode).toBe("PREFER");
    expect(h.calls[0]).toMatchObject({ routingMode: "PREFER", provider: "FYERS" });

    // No policy at all: the global WebUI setting is the default.
    const h2 = harness({ requestedRouting: () => ({ mode: "MANUAL", provider: "UPSTOX" }) });
    await h2.runner.runOnce(h2.clock.now);
    expect(h2.jobs.rows[0]!.requestedMode).toBe("MANUAL");
    expect(h2.calls[0]).toMatchObject({ routingMode: "MANUAL", provider: "UPSTOX" });
  });
});

describe("P2 base-only session writes and rollover backfill", () => {
  test("derived-interval configs are not enqueued by the session scheduler", async () => {
    const h = harness({ configOver: { interval: "5m" } });
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.length).toBe(0);
  });

  test("rollover enqueues 30-day 1m + 1-year 1D backfill for the new contract only", async () => {
    const events = [{
      underlyingCanonicalId: "v1|NSE|INDEX|INDEX|CODE:NIFTY",
      previousCanonicalId: "v1|NSE|FO|INDEX_FUTURE|OLD",
      currentCanonicalId: "v1|NSE|FO|INDEX_FUTURE|NEW",
      detectedAtMs: WED_1605
    }];
    const h = harness({ rolloverEvents: () => events, configOver: { enabled: false } });
    await h.runner.runOnce(h.clock.now);
    const backfills = h.jobs.rows.filter((r) => r.kind === "BACKFILL");
    expect(backfills.map((j) => j.interval).sort()).toEqual(["1D", "1m"]);
    expect(backfills.every((j) => j.canonicalId === "v1|NSE|FO|INDEX_FUTURE|NEW")).toBe(true);
    expect(backfills.every((j) => j.taskKind === "ROLLOVER_BACKFILL")).toBe(true);
    expect(backfills.find((j) => j.interval === "1m")!.requestedFromMs).toBe(WED_1605 - 30 * DAY);
    expect(backfills.find((j) => j.interval === "1D")!.requestedFromMs).toBe(WED_1605 - 365 * DAY);
    // The expired contract is never touched.
    expect(h.jobs.rows.some((r) => r.canonicalId === "v1|NSE|FO|INDEX_FUTURE|OLD")).toBe(false);
    // One occurrence per contract/interval/IST day.
    await h.runner.runOnce(h.clock.now);
    expect(h.jobs.rows.filter((r) => r.kind === "BACKFILL").length).toBe(2);
  });

  test("session chunks persist with finalize+baseOnly; legacy jobs only finalize", async () => {
    const h = harness();
    await h.runner.runOnce(h.clock.now);
    expect(h.upsertOptions.some((o) => o?.finalize === true && o?.baseOnly === true)).toBe(true);

    const h2 = harness({ configOver: { enabled: false } });
    h2.jobs.enqueue({
      runId: "run-legacy-finalize", configId: null, canonicalId: CANON, interval: "1m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: istDayStart(WED) + 555 * MIN, requestedToMs: istDayStart(WED) + 565 * MIN,
      configSnapshotJson: JSON.stringify(config({ enabled: false })), now: new Date(WED_1605)
    });
    await h2.runner.runOnce(h2.clock.now);
    expect(h2.upsertOptions.some((o) => o?.finalize === true && o?.baseOnly === undefined)).toBe(true);
  });
});

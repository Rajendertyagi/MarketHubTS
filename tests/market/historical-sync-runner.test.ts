import { describe, expect, test } from "bun:test";
import type { CandleRangeRequest, HistoricalSyncConfig } from "../../packages/contracts/src/index";
import {
  HistoricalScheduleRunner,
  currentRequestContext,
  type ChunkFetchOutcome,
  type RunnerChunkOutcome,
  type RunnerEnqueueInput,
  type RunnerHistoricalService,
  type RunnerJob,
  type RunnerJobStore,
  type RunnerCatalogSource
} from "../../packages/market-core/src/index";

const NOW = Date.parse("2026-01-05T10:00:00Z");
const CANON = "v1|NSE|INDEX|INDEX|CODE:NIFTY";
const MIN = 60_000;

class MemoryJobStore implements RunnerJobStore {
  rows: RunnerJob[] = [];
  heartbeats: string[] = [];
  enqueue(input: RunnerEnqueueInput): { job: RunnerJob; created: boolean } {
    const existing = this.rows.find((r) => r.configId === input.configId && r.scheduledForMs === input.scheduledForMs && input.scheduledForMs !== null);
    if (existing) return { job: existing, created: false };
    const job: RunnerJob = {
      runId: input.runId, configId: input.configId, canonicalId: input.canonicalId, interval: input.interval,
      kind: input.kind, status: "QUEUED", requestedFromMs: input.requestedFromMs, requestedToMs: input.requestedToMs,
      nextFromMs: input.requestedFromMs || null, nextAttemptAtMs: null, pauseReason: null,
      cancelRequestedAtMs: null, scheduledForMs: input.scheduledForMs ?? null,
      configSnapshotJson: input.configSnapshotJson, consecutiveEmpty: 0,
      createdAt: input.now.toISOString(), attemptCount: 0
    };
    this.rows.push(job);
    return { job, created: true };
  }
  claimDue(input: { owner: string; now: Date }): RunnerJob | null {
    const nowMs = input.now.getTime();
    const job = this.rows.find((r) =>
      r.status === "QUEUED" || (r.status === "PAUSED" && r.nextAttemptAtMs !== null && r.nextAttemptAtMs <= nowMs));
    if (!job) return null;
    job.status = "RUNNING";
    job.attemptCount++;
    job.nextAttemptAtMs = null;
    return job;
  }
  checkpoint(input: { runId: string; nextFromMs: number; outcome: RunnerChunkOutcome }): boolean {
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
}

function config(over: Partial<HistoricalSyncConfig> = {}): HistoricalSyncConfig {
  return {
    id: "cfg-1", canonicalId: CANON, interval: "5m", enabled: true,
    dateRangeJson: null, scheduleJson: '{"everyMinutes":5}', providerPolicyJson: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over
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

function harness(opts: { configs?: HistoricalSyncConfig[]; stored?: number[]; serviceError?: Error; scheduledEnqueue?: boolean; catalog?: RunnerCatalogSource } = {}) {
  const jobs = new MemoryJobStore();
  const clock = { now: NOW };
  const stored = (opts.stored ?? [NOW - 30 * MIN]).slice().sort((a, b) => a - b);
  const calls: CandleRangeRequest[] = [];
  const service: RunnerHistoricalService = {
    async fetchChunk(request) {
      calls.push(request);
      if (opts.serviceError) throw opts.serviceError;
      return {
        candles: [], notes: [], unavailable: [], providersTried: ["FYERS"],
        providerOutcomes: [{ provider: "FYERS", outcome: "PERSISTED" }],
        authRequired: false, collapsedConflicts: 0
      };
    }
  };
  const runner = new HistoricalScheduleRunner({
    jobs,
    configs: { listSyncConfigs: () => opts.configs ?? [config()] },
    candles: {
      getCandles: (_id, _interval, fromMs, toMs) =>
        stored.filter((ts) => ts >= fromMs && ts <= toMs).map((tsMs) => ({ tsMs })),
      getLatestCandleTs: () => (stored.length > 0 ? stored[stored.length - 1]! : null),
      upsertCandles: (candles) => {
        stored.push(...candles.map((c) => c.tsMs));
        stored.sort((x, y) => x - y);
        return { inserted: candles.length, unchanged: 0, conflicts: 0, refreshed: 0 };
      },
      addRangeNote: () => {},
      withWriteTransaction: <T>(fn: () => T) => {
        const snapshot = [...stored];
        try {
          return { committed: true as const, value: fn() };
        } catch (error) {
          stored.splice(0, stored.length, ...snapshot); // rollback
          throw error;
        }
      }
    },
    service,
    now: () => clock.now,
    ownerId: "test-owner",
    tickIntervalMs: 1000,
    scheduledEnqueueEnabled: () => opts.scheduledEnqueue ?? true,
    ...(opts.catalog ? { catalog: opts.catalog } : {})
  });
  return { jobs, runner, calls, stored, clock };
}

describe("HistoricalScheduleRunner", () => {
  test("scheduled enqueue is OFF when no callback is supplied (fail-closed default)", async () => {
    const jobs = new MemoryJobStore();
    const runner = new HistoricalScheduleRunner({
      jobs,
      configs: { listSyncConfigs: () => [config()] },
      candles: {
        getCandles: () => [{ tsMs: NOW - 30 * MIN }],
        getLatestCandleTs: () => NOW - 30 * MIN,
        upsertCandles: () => ({ inserted: 1, unchanged: 0, conflicts: 0, refreshed: 0 }),
        addRangeNote: () => {}
      },
      service: { fetchChunk: async () => chunk() },
      now: () => NOW,
      tickIntervalMs: 1000
    });
    await runner.runOnce(NOW);
    expect(jobs.rows.length).toBe(0); // absent callback means OFF
  });

  test("catalog-derived session profile is sent with the request", async () => {
    const h = harness({ catalog: { getInstrumentByCanonicalId: async () => ({ segment: "FO", instrumentCategory: "INDEX_OPTION", derivative: { expiryDate: "2026-12-14" } }) } });
    h.clock.now = Date.parse("2026-12-14T15:50:00+05:30");
    await h.runner.runOnce(h.clock.now);
    expect(h.calls[0]!.sessionEndMinutes).toBe(930); // expiring INDEX derivative
    const h2 = harness({ catalog: { getInstrumentByCanonicalId: async () => ({ segment: "FO", instrumentCategory: "INDEX_OPTION", derivative: { expiryDate: "2026-12-17" } }) } });
    h2.clock.now = Date.parse("2026-12-14T15:50:00+05:30");
    await h2.runner.runOnce(h2.clock.now);
    expect(h2.calls[0]!.sessionEndMinutes).toBe(945); // non-expiring derivatives
    const h3 = harness({ catalog: { getInstrumentByCanonicalId: async () => ({ segment: "FO", instrumentCategory: "STOCK_OPTION", derivative: { expiryDate: "2026-12-14" } }) } });
    h3.clock.now = Date.parse("2026-12-14T15:50:00+05:30");
    await h3.runner.runOnce(h3.clock.now);
    expect(h3.calls[0]!.sessionEndMinutes).toBe(945); // expiring STOCK derivative is not the index exception
  });

  test("sentinel resume plans toMs on the F&O session grid", async () => {
    const h = harness({ catalog: { getInstrumentByCanonicalId: async () => ({ segment: "FO", instrumentCategory: "INDEX_OPTION", derivative: { expiryDate: "2026-12-17" } }) } });
    const cursor = Date.parse("2026-12-14T15:00:00+05:30");
    h.jobs.enqueue({
      runId: "run-sentinel", configId: null, canonicalId: CANON, interval: "1m", kind: "SCHEDULED_INCREMENTAL",
      requestedFromMs: 0, requestedToMs: 0, configSnapshotJson: JSON.stringify(config({ interval: "1m" })),
      now: new Date(cursor)
    });
    h.jobs.rows[0]!.nextFromMs = cursor; // a previous sentinel attempt already advanced the cursor
    h.clock.now = Date.parse("2026-12-14T15:50:00+05:30");
    await h.runner.runOnce(h.clock.now);
    expect(h.calls[0]!.fromMs).toBe(cursor);
    // F&O grid last completed 1m candle (15:44), not the cash-grid 15:29.
    expect(h.calls[0]!.toMs).toBe(Date.parse("2026-12-14T15:44:00+05:30"));
    expect(h.calls[0]!.sessionEndMinutes).toBe(945);
  });

  test("runner enforces availability on job fetches (WP5P-2 option B)", async () => {
    const h = harness({ configs: [config({ scheduleJson: null })] });
    h.jobs.enqueue({
      runId: "run-avail", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    let seenEnforce: boolean | undefined;
    h.runner["opts"].service.fetchChunk = async (_req, opts) => {
      seenEnforce = opts?.enforceAvailability;
      return chunk();
    };
    await h.runner.runOnce(NOW);
    expect(seenEnforce).toBe(true);
  });

  test("a throwing onTick cannot skip the tick", async () => {
    const h = harness({ configs: [config({ scheduleJson: null })] });
    h.jobs.enqueue({
      runId: "run-tick", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    h.runner["opts"].onTick = () => { throw new Error("prune failed"); };
    await h.runner.runOnce(NOW);
    expect(h.jobs.rows[0]!.status).toBe("SUCCEEDED"); // claim/execute still ran
  });

  test("onTick runs once per tick (gate flush / job prune hook)", async () => {
    const h = harness({ configs: [config({ scheduleJson: null })] });
    let ticks = 0;
    h.runner["opts"].onTick = () => { ticks++; };
    await h.runner.runOnce(NOW);
    await h.runner.runOnce(NOW);
    expect(ticks).toBe(2);
  });

  test("start runs an immediate tick; stop drains and prevents further claims", async () => {
    const h = harness({ configs: [config({ scheduleJson: null })] });
    h.jobs.enqueue({
      runId: "run-life", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    h.runner.start();
    await Bun.sleep(10);
    expect(h.jobs.rows[0]!.status).toBe("SUCCEEDED"); // immediate tick, no 30 s wait
    await h.runner.stop();
    h.jobs.enqueue({
      runId: "run-after-stop", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    await Bun.sleep(40);
    expect(h.jobs.rows[1]!.status).toBe("QUEUED"); // never claimed after stop
  });

  test("stop aborts and drains an in-flight tick before resolving", async () => {
    const h = harness({ configs: [config({ scheduleJson: null })] });
    h.jobs.enqueue({
      runId: "run-inflight", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    let started!: () => void;
    const startedP = new Promise<void>((r) => { started = r; });
    h.runner["opts"].service.fetchChunk = (_req, options) => new Promise((_res, reject) => {
      started();
      options?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
    const tick = h.runner.tick();
    await startedP;
    await h.runner.stop(); // must await settlement, not just abort
    await tick;
    expect(h.jobs.rows[0]!.status).toBe("INTERRUPTED");
  });

  test("tick is single-flight", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.runner["opts"].service.fetchChunk = async () => { await gate; return chunk(); };
    const first = h.runner.tick();
    const second = h.runner.tick();
    expect(first).toBe(second); // same in-flight promise, no overlapping reconciliation
    release();
    await first;
  });

  test("scheduled enqueue is gated off while manual/backfill jobs still execute", async () => {
    const h = harness({ scheduledEnqueue: false });
    h.jobs.enqueue({
      runId: "run-manual", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    await h.runner.runOnce(NOW);
    expect(h.jobs.rows.filter((r) => r.configId === "cfg-1").length).toBe(0); // no scheduled job
    expect(h.calls.length).toBe(1); // the manual job still ran
    expect(h.jobs.rows[0]!.status).toBe("SUCCEEDED");
  });

  test("a due config enqueues one job and coalesces repeat ticks within the interval", async () => {
    const h = harness();
    await h.runner.runOnce(NOW);
    expect(h.jobs.rows.length).toBe(1);
    await h.runner.runOnce(NOW + MIN); // same 5-minute bucket / cadence not elapsed
    expect(h.jobs.rows.length).toBe(1);
  });

  test("disabled or unscheduled configs never enqueue", async () => {
    const h = harness({ configs: [
      config({ id: "cfg-off", enabled: false }),
      config({ id: "cfg-null", scheduleJson: null }),
      config({ id: "cfg-invalid", scheduleJson: "not-json" })
    ] });
    await h.runner.runOnce(NOW);
    expect(h.jobs.rows.length).toBe(0);
  });

  test("scheduled run with no stored history pauses for an explicit initial backfill", async () => {
    const h = harness({ stored: [] });
    await h.runner.runOnce(NOW);
    expect(h.calls.length).toBe(0); // no provider call, no invented range
    expect(h.jobs.rows[0]!.status).toBe("PAUSED");
    expect(h.jobs.rows[0]!.pauseReason).toBe("INITIAL_BACKFILL_REQUIRED");
  });

  test("scheduled run fetches one bounded chunk and checkpoints durably", async () => {
    const h = harness();
    const tick = await h.runner.runOnce(NOW);
    expect(tick.outcome).toBe("SUCCEEDED");
    expect(h.calls.length).toBe(1);
    const call = h.calls[0]!;
    expect(call.provider).toBeUndefined(); // no preference configured
    expect(call.fromMs).toBe(NOW - 30 * MIN - 2 * 5 * MIN); // two-period overlap
    expect(call.toMs).toBe(NOW - 5 * MIN); // last completed 5m candle start
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("SUCCEEDED");
    expect(job.nextFromMs).toBe(call.toMs + 1);
  });

  test("multi-chunk backfill advances one chunk per tick and finishes", async () => {
    const h = harness({ stored: [] });
    const from = Date.parse("2026-01-01T00:00:00Z");
    const to = Date.parse("2026-03-01T00:00:00Z");
    h.jobs.enqueue({
      runId: "run-backfill", configId: null, canonicalId: CANON, interval: "5m", kind: "BACKFILL",
      requestedFromMs: from, requestedToMs: to, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    await h.runner.runOnce(NOW);
    expect(h.calls.length).toBe(1);
    expect(h.jobs.rows[0]!.status).toBe("PAUSED"); // more chunks
    expect(h.jobs.rows[0]!.nextFromMs).toBe(h.calls[0]!.toMs + 1);
    await h.runner.runOnce(NOW + 1000);
    expect(h.calls.length).toBe(2);
    expect(h.calls[1]!.fromMs).toBe(h.calls[0]!.toMs + 1); // resumes from the checkpoint
  });

  test("rate-gate deferral pauses with a retry time instead of failing the job", async () => {
    const deferred = Object.assign(new Error("RATE_GATE_DEFERRED: WINDOW_CAP"), { code: "RATE_GATE_DEFERRED" });
    const h = harness({ serviceError: deferred });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("RATE_LIMITED");
    expect(job.nextAttemptAtMs).toBe(NOW + 60_000);
  });

  test("a multi-chunk scheduled job resumes from its durable checkpoint across ticks and restarts", async () => {
    const h = harness({ stored: [NOW - 90 * 24 * 60 * MIN] }); // spans several 5m month-chunks
    await h.runner.runOnce(NOW);
    const first = h.calls[0]!;
    const job1 = h.jobs.rows[0]!;
    expect(job1.status).toBe("PAUSED");
    expect(job1.nextFromMs).toBe(first.toMs + 1);
    // Next tick: resumes from the checkpoint instead of repeating chunk 1.
    await h.runner.runOnce(NOW + 1000);
    expect(h.calls[1]!.fromMs).toBe(first.toMs + 1);
    // Restart: a new runner over the same store continues from the persisted cursor.
    const restarted = new HistoricalScheduleRunner(h.runner["opts"]);
    await restarted.runOnce(NOW + 2000);
    expect(h.calls[2]!.fromMs).toBe(h.calls[1]!.toMs + 1);
  });

  test("an empty first chunk parks without advancing the durable cursor", async () => {
    const h = harness({ stored: [NOW - 90 * 24 * 60 * MIN] });
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "EMPTY" }]
    });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("PROVIDER_EMPTY");
    expect(job.nextFromMs).toBe(job.requestedFromMs); // cursor unchanged
  });

  test("NO_DATA from one provider does not hide another provider's transient failure", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "NO_DATA" }, { provider: "UPSTOX", outcome: "TRANSIENT" }]
    });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.nextFromMs).toBe(job.requestedFromMs); // cursor unchanged
  });

  test("both providers authoritative-empty checkpoints with zero counters", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "NO_DATA" }, { provider: "UPSTOX", outcome: "PERMANENT" }]
    });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("SUCCEEDED");
    expect(job.nextFromMs).toBe(job.requestedToMs + 1);
  });

  test("persisted rows advance even if another provider failed transiently", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "PERSISTED" }, { provider: "UPSTOX", outcome: "TRANSIENT" }]
    });
    await h.runner.runOnce(NOW);
    expect(h.jobs.rows[0]!.status).toBe("SUCCEEDED");
  });

  test("a plain EMPTY outcome is not authoritative and parks without advancing", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "EMPTY" }]
    });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("PROVIDER_EMPTY");
    expect(job.nextFromMs).toBe(job.requestedFromMs);
  });

  test("an AUTH outcome pauses as AUTH_REQUIRED without advancing", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "AUTH" }],
      authRequired: true
    });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("AUTH_REQUIRED");
    expect(job.nextFromMs).toBe(job.requestedFromMs);
  });

  test("no eligible provider pauses PROVIDER_UNAVAILABLE without consuming the empty budget", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({ providerOutcomes: [] });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("PROVIDER_UNAVAILABLE");
    expect(job.consecutiveEmpty).toBe(0);
    expect(job.nextAttemptAtMs).toBe(NOW + 60_000);
  });

  test("backfill jobs run in the BACKFILL request context", async () => {
    const h = harness({ configs: [config({ scheduleJson: null })] });
    h.jobs.enqueue({
      runId: "run-ctx", configId: null, canonicalId: CANON, interval: "5m", kind: "BACKFILL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    let seen: string | undefined;
    h.runner["opts"].service.fetchChunk = async () => {
      seen = currentRequestContext();
      return chunk();
    };
    await h.runner.runOnce(NOW);
    expect(seen).toBe("BACKFILL");
  });

  test("a transient outage never parks the job as empty", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "TRANSIENT" }],
      unavailable: [{ canonicalId: CANON, interval: "5m", fromMs: NOW - 30 * MIN, toMs: NOW, provider: "FYERS", reasonCode: "REQUEST_ERROR", detail: "upstream 500" }]
    });
    for (let i = 0; i < 6; i++) await h.runner.runOnce(NOW + i * 30 * MIN);
    const job = h.jobs.rows[0]!;
    expect(job.pauseReason).toBe("PROVIDER_UNAVAILABLE");
    expect(job.consecutiveEmpty).toBe(0); // never consumed by transient failures
    expect(job.nextAttemptAtMs).not.toBeNull(); // always retryable
    // Diagnostics of the non-checkpointing chunk are kept (G4).
    expect(job.providersTriedJson).toContain("FYERS");
    expect(job.unavailableJson).toContain("upstream 500");
  });

  test("five genuine empty windows park the job", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "EMPTY" }]
    });
    for (let i = 0; i < 5; i++) await h.runner.runOnce(NOW + i * 60 * MIN);
    const job = h.jobs.rows[0]!;
    expect(job.pauseReason).toBe("PROVIDER_EMPTY");
    expect(job.consecutiveEmpty).toBe(5);
    expect(job.nextAttemptAtMs).toBeNull(); // parked for owner resume
  });

  test("NO_DATA mixed with TRANSIENT is a retryable outage, not an empty park", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "NO_DATA" }, { provider: "UPSTOX", outcome: "TRANSIENT" }]
    });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.pauseReason).toBe("PROVIDER_UNAVAILABLE");
    expect(job.consecutiveEmpty).toBe(0);
  });

  test("post-fetch heartbeat uses the actual completion time", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => {
      h.clock.now += 60_000; // a long fetch
      return chunk();
    };
    await h.runner.runOnce(NOW);
    expect(h.jobs.heartbeats.length).toBe(2);
    expect(h.jobs.heartbeats[1]! - h.jobs.heartbeats[0]!).toBe(60_000);
  });

  test("PERSISTED + DEFERRED still checkpoints; NO_DATA + DEFERRED pauses rate-limited", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "PERSISTED" }, { provider: "UPSTOX", outcome: "DEFERRED" }]
    });
    await h.runner.runOnce(NOW);
    expect(h.jobs.rows[0]!.status).toBe("SUCCEEDED"); // earlier provider's data is not discarded

    const h2 = harness();
    h2.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "NO_DATA" }, { provider: "UPSTOX", outcome: "DEFERRED" }]
    });
    await h2.runner.runOnce(NOW);
    const job = h2.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("RATE_LIMITED");
    expect(job.nextFromMs).toBe(job.requestedFromMs); // zero-data chunk never advances
    expect(job.consecutiveEmpty).toBe(0);

    // Precedence: AUTH and TRANSIENT outrank DEFERRED.
    const h3 = harness();
    h3.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "AUTH" }, { provider: "UPSTOX", outcome: "DEFERRED" }],
      authRequired: true
    });
    await h3.runner.runOnce(NOW);
    expect(h3.jobs.rows[0]!.pauseReason).toBe("AUTH_REQUIRED");
    const h4 = harness();
    h4.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "TRANSIENT" }, { provider: "UPSTOX", outcome: "DEFERRED" }]
    });
    await h4.runner.runOnce(NOW);
    expect(h4.jobs.rows[0]!.pauseReason).toBe("PROVIDER_UNAVAILABLE");
  });

  test("write-coordinator busy (typed code) pauses retryably without checkpointing", async () => {
    const busy = Object.assign(new Error("Catalog refresh owns the database write lock; retry shortly"), { code: "CATALOG_WRITE_BUSY" });
    const h = harness({ serviceError: busy });
    await h.runner.runOnce(NOW);
    expect(h.jobs.rows[0]!.status).toBe("PAUSED");
    expect(h.jobs.rows[0]!.pauseReason).toBe("WRITE_COORDINATOR_BUSY");
    expect(h.jobs.rows[0]!.nextAttemptAtMs).toBe(NOW + 2000);
  });

  test("an empty response without no_data pauses with durable backoff and never checkpoints", async () => {
    const h = harness();
    h.runner["opts"].service.fetchChunk = async () => chunk({
      providerOutcomes: [{ provider: "FYERS", outcome: "EMPTY" }]
    });
    await h.runner.runOnce(NOW);
    const job = h.jobs.rows[0]!;
    expect(job.status).toBe("PAUSED");
    expect(job.pauseReason).toBe("PROVIDER_EMPTY");
    expect(job.nextAttemptAtMs).toBe(NOW + 5 * MIN); // starts from the configured cadence
    expect(job.consecutiveEmpty).toBe(1);
  });

  test("latest stored candle comes from the indexed latest query, not the first page", async () => {
    const h = harness();
    let latestAsked = false;
    h.runner["opts"].candles = {
      getCandles: () => [{ tsMs: 1 }], // oldest page
      getLatestCandleTs: () => { latestAsked = true; return NOW - 30 * MIN; },
      upsertCandles: () => ({ inserted: 1, unchanged: 0, conflicts: 0, refreshed: 0 }),
      addRangeNote: () => {}
    };
    await h.runner.runOnce(NOW);
    expect(latestAsked).toBe(true);
    expect(h.calls[0]!.fromMs).toBe(NOW - 30 * MIN - 2 * 5 * MIN);
  });

  test("heartbeat is sent before and after the provider call", async () => {
    const h = harness();
    await h.runner.runOnce(NOW);
    expect(h.jobs.heartbeats.length).toBe(2);
  });

  test("a pre-existing cancel request finishes the job as CANCELLED before any provider call", async () => {
    // No scheduled enqueue: only the pre-enqueued job exists in this tick.
    const h = harness({ scheduledEnqueue: false });
    h.jobs.enqueue({
      runId: "run-cancel", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    h.jobs.rows[0]!.cancelRequestedAtMs = NOW;
    await h.runner.runOnce(NOW);
    expect(h.calls.length).toBe(0);
    expect(h.jobs.rows[0]!.status).toBe("CANCELLED");
  });

  test("a failure inside the chunk transaction rolls back its candle writes (atomic chunk)", async () => {
    const h = harness({ configs: [config({ scheduleJson: null })] });
    h.jobs.enqueue({
      runId: "run-atomic", configId: null, canonicalId: CANON, interval: "5m", kind: "MANUAL_INCREMENTAL",
      requestedFromMs: NOW - 10 * MIN, requestedToMs: NOW, configSnapshotJson: JSON.stringify(config()),
      now: new Date(NOW)
    });
    const fetchedTs = NOW - 5 * MIN;
    h.runner["opts"].candles.addRangeNote = () => { throw new Error("note write failed"); };
    h.runner["opts"].service.fetchChunk = async () => chunk({
      candles: [{
        canonicalId: CANON, interval: "5m", tsMs: fetchedTs, open: 1, high: 2, low: 0.5, close: 1.5,
        volume: 1, oi: null, provider: "FYERS",
        provenance: { source: "provider-rest", provider: "FYERS", receivedAt: new Date(NOW).toISOString() },
        receivedAtMs: NOW
      }],
      notes: [{
        canonicalId: CANON, interval: "5m", provider: "FYERS",
        rangeStartMs: NOW - 10 * MIN, kind: "UNAVAILABLE", rangeEndMs: NOW, reasonCode: "NO_DATA",
        reasonJson: "{}", requestedAtMs: NOW, updatedAtMs: NOW
      }]
    });
    await h.runner.runOnce(NOW);
    expect(h.stored).not.toContain(fetchedTs); // rolled back with the failed note write
    expect(h.jobs.rows[0]!.status).toBe("PAUSED");
    expect(h.jobs.rows[0]!.nextFromMs).toBe(NOW - 10 * MIN); // cursor untouched
  });

  test("shutdown aborts the active request and settles as INTERRUPTED", async () => {
    const h = harness();
    let observedSignal: AbortSignal | undefined;
    h.runner["opts"].service.fetchChunk = async (_req, options) => {
      observedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    };
    const running = h.runner.runOnce(NOW);
    await Bun.sleep(10);
    expect(observedSignal).toBeDefined();
    await h.runner.stop();
    await running;
    expect(h.jobs.rows[0]!.status).toBe("INTERRUPTED");
  });
});

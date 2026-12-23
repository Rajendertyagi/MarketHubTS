/**
 * Reproducible P2 candle benchmark (DATA_LAYER_UPGRADE_PLAN §6 P2).
 *
 * Seeds the REAL SQLite schema through the REAL candle repository with
 * deterministic 1m data, then measures:
 *  - p95 of a one-day 1m indexed range query (gate: < 100 ms);
 *  - p95 of a 30-day 5m aggregation streamed from 1m (gate: < 500 ms);
 *  - compacted provenance bytes/row vs the legacy full-JSON form (P0 ~280 B).
 *
 * Run: bun scripts/benchmark-candles.ts
 * Never touches the owner database: it creates a temporary file and removes it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAY_MS,
  istDayStartMs,
  parseIstDateOnly,
  type HistoricalCandle
} from "../packages/contracts/src/index";
import { CandleRepository, openDatabase } from "../packages/database/src/index";
import { aggregateCandles, type SessionWindowDay } from "../packages/market-core/src/index";

const CANON = "v1|NSE|INDEX|INDEX|CODE:BENCH";
const MIN = 60_000;
const SESSION_OPEN = 555;
const SESSION_END = 930; // cash session
const WINDOW = [{ openMinutes: SESSION_OPEN, endMinutes: SESSION_END }];
const ITERATIONS_QUERY = 100;
const ITERATIONS_AGG = 30;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!;
}

function candle(tsMs: number, provider: "UPSTOX" = "UPSTOX"): HistoricalCandle {
  return {
    canonicalId: CANON, interval: "1m", tsMs,
    open: 100, high: 101, low: 99, close: 100.5, volume: 10, oi: null,
    provider,
    provenance: {
      source: "provider-rest", provider, receivedAt: new Date(tsMs).toISOString(),
      notes: "REST retrieval; not a streaming observation"
    },
    receivedAtMs: tsMs
  };
}

const dir = mkdtempSync(join(tmpdir(), "mh-bench-"));
const handle = openDatabase({ dbPath: join(dir, "bench.sqlite"), migrate: true });
try {
  const repo = new CandleRepository(handle.db, handle.sqlite);
  const start = parseIstDateOnly("2026-01-05");
  const days = 30;
  const rows: HistoricalCandle[] = [];
  for (let d = 0; d < days; d++) {
    const dayStart = start + d * DAY_MS;
    for (let m = SESSION_OPEN; m < SESSION_END; m++) rows.push(candle(dayStart + m * MIN));
  }
  for (let i = 0; i < rows.length; i += 1000) repo.upsertCandles(rows.slice(i, i + 1000));
  const count = (handle.sqlite.query("SELECT COUNT(*) AS n FROM historical_candles").get() as { n: number }).n;

  // --- one-day 1m indexed range query ---
  const oneDayFrom = start + SESSION_OPEN * MIN;
  const oneDayTo = start + (SESSION_END - 1) * MIN;
  const querySamples: number[] = [];
  for (let i = 0; i < ITERATIONS_QUERY; i++) {
    const t0 = performance.now();
    const page = repo.getCandles(CANON, "1m", oneDayFrom, oneDayTo, 20000);
    querySamples.push(performance.now() - t0);
    if (page.length !== SESSION_END - SESSION_OPEN) throw new Error(`unexpected page size ${page.length}`);
  }

  // --- 30-day 5m aggregation, streamed page by page ---
  const aggSamples: number[] = [];
  let aggCandles = 0;
  for (let i = 0; i < ITERATIONS_AGG; i++) {
    const t0 = performance.now();
    const readPages = function* (): Generator<HistoricalCandle> {
      let cursor = start + SESSION_OPEN * MIN;
      const end = start + (days - 1) * DAY_MS + (SESSION_END - 1) * MIN;
      for (;;) {
        const page = repo.getCandles(CANON, "1m", cursor, end, 2000);
        if (page.length === 0) return;
        yield* page;
        const last = page[page.length - 1]!.tsMs;
        if (last >= end) return;
        cursor = last + 1;
      }
    };
    const result = aggregateCandles({
      canonicalId: CANON,
      source: readPages(),
      sourceInterval: "1m",
      targetInterval: "5m",
      fromMs: start + SESSION_OPEN * MIN,
      toMs: start + (days - 1) * DAY_MS + (SESSION_END - 1) * MIN,
      windowsForDay: (dayStartMs): SessionWindowDay => ({ dayStartMs, windows: WINDOW, source: "CALENDAR" })
    });
    aggCandles = result.candles.length;
    aggSamples.push(performance.now() - t0);
  }

  // --- bytes/row: actual compact column vs the legacy full JSON form ---
  const provenanceRows = handle.sqlite.query("SELECT provenance_json FROM historical_candles").all() as Array<{ provenance_json: string }>;
  const compactBytes = provenanceRows.reduce((sum, r) => sum + r.provenance_json.length, 0) / provenanceRows.length;
  const legacyBytes = provenanceRows.reduce((sum, r) => {
    const parsed = JSON.parse(r.provenance_json) as Record<string, unknown>;
    // Reconstruct the legacy textual form for the same logical provenance.
    const provider = parsed.p === "U" ? "UPSTOX" : parsed.p === "F" ? "FYERS" : parsed.p;
    const note = parsed.n === "rn" ? "REST retrieval; not a streaming observation" : parsed.n;
    return sum + JSON.stringify({
      source: parsed.s, provider, receivedAt: new Date(parsed.r as number).toISOString(), notes: note
    }).length;
  }, 0) / provenanceRows.length;
  const pageSize = (handle.sqlite.query("PRAGMA page_size").get() as { page_size: number }).page_size;
  const pageCount = (handle.sqlite.query("PRAGMA page_count").get() as { page_count: number }).page_count;

  const report = {
    seededRows: count,
    query1Day1mP95Ms: Number(p95(querySamples).toFixed(2)),
    query1Day1mGateMs: 100,
    aggregation30Day5mP95Ms: Number(p95(aggSamples).toFixed(2)),
    aggregation30Day5mGateMs: 500,
    aggregated5mCandles30Days: aggCandles,
    compactProvenanceBytesPerRow: Number(compactBytes.toFixed(1)),
    legacyProvenanceBytesPerRow: Number(legacyBytes.toFixed(1)),
    amortizedDbBytesPerRow: Number(((pageCount * pageSize) / count).toFixed(1)),
    note: "amortized DB bytes include the primary-key index; provenance bytes are the column only"
  };
  console.log(JSON.stringify(report, null, 2));
  if (report.query1Day1mP95Ms >= report.query1Day1mGateMs) process.exitCode = 2;
  if (report.aggregation30Day5mP95Ms >= report.aggregation30Day5mGateMs) process.exitCode = 2;
} finally {
  try { handle.close(); } catch { /* best effort */ }
  // Windows releases SQLite handles lazily; a short bounded retry is enough.
  for (let attempt = 0; attempt < 20; attempt++) {
    try { rmSync(dir, { recursive: true, force: true }); break; } catch { await Bun.sleep(25); }
  }
}

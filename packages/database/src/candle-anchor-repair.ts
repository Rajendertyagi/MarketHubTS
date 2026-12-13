import type { Database } from "bun:sqlite";
import type { CandleInterval } from "@markethub/contracts";
import { normalizeCandleStartMs } from "@markethub/market-core";

/**
 * One-time, marker-guarded, transactional repair of stored daily/weekly/monthly
 * candle starts to the canonical exchange-local (IST) anchor
 * (`normalizeCandleStartMs`).
 *
 * Background: FYERS stamps daily candles at UTC midnight while Upstox uses IST
 * midnight, so one IST trading date was stored as two rows with different
 * `ts_ms`; first-write-wins could never see them as duplicates. New writes are
 * normalized by `HistoricalCandleService`; this pass repairs rows written
 * before that. Collisions merge by earliest `received_at` (a deterministic
 * proxy for "first observation"; ties break on provider id, then original
 * ts), keeping the kept row's provider attribution.
 *
 * Absent-target convention (mirrors F1a/F2): when nothing needs repair, no
 * marker is written, so a later-restored pre-repair database is still repaired
 * on a subsequent startup (at the cost of a cheap rescan each startup).
 * Intraday intervals are never touched.
 */
export const DAILY_CANDLE_ANCHOR_MARKER_KEY = "daily_candle_ist_anchor_v1";

export interface DailyCandleAnchorRepairResult {
  skipped: boolean;
  reason: string | null;
  scanned: number;
  updated: number;
  mergedDuplicates: number;
  marker: unknown;
}

export function repairDailyCandleAnchors(sqlite: Database): DailyCandleAnchorRepairResult {
  const base = (over: Partial<DailyCandleAnchorRepairResult> = {}): DailyCandleAnchorRepairResult => ({
    skipped: false, reason: null, scanned: 0, updated: 0, mergedDuplicates: 0, marker: null, ...over
  });

  const markerRow = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(DAILY_CANDLE_ANCHOR_MARKER_KEY) as { value: string } | null;
  if (markerRow) {
    let parsed: unknown = markerRow.value;
    try { parsed = JSON.parse(markerRow.value) as unknown; } catch { /* raw value is the marker */ }
    return base({ skipped: true, reason: "marker-exists", marker: parsed });
  }

  // Upgrade paths run migrations from an older journal first: the table may not
  // exist yet. No-op WITHOUT a marker so the real repair still runs once the
  // current schema is applied.
  const table = sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='historical_candles'").get();
  if (!table) return base({ reason: "table-absent" });

  const rows = sqlite.query(
    "SELECT canonical_id, interval, ts_ms, provider, received_at FROM historical_candles WHERE interval IN ('1D','1W','1M') ORDER BY canonical_id, interval, received_at, provider, ts_ms"
  ).all() as Array<{ canonical_id: string; interval: string; ts_ms: number; provider: string; received_at: string }>;

  const needs = rows
    .map((r) => ({ ...r, normalized: normalizeCandleStartMs(r.ts_ms, r.interval as CandleInterval) }))
    .filter((r) => r.normalized !== r.ts_ms);
  if (needs.length === 0) return base({ scanned: rows.length, reason: "nothing-to-repair" });

  let updated = 0;
  let mergedDuplicates = 0;
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    // Re-check inside the write transaction: a concurrent startup may have
    // completed the repair between our first check and the lock.
    const markerInside = sqlite.query("SELECT value FROM app_meta WHERE key = ?").get(DAILY_CANDLE_ANCHOR_MARKER_KEY) as { value: string } | null;
    if (markerInside) {
      sqlite.exec("ROLLBACK");
      let parsed: unknown = markerInside.value;
      try { parsed = JSON.parse(markerInside.value) as unknown; } catch { /* raw value is the marker */ }
      return base({ skipped: true, reason: "marker-exists", marker: parsed });
    }
    for (const row of needs) {
      const existing = sqlite.query(
        "SELECT received_at, provider FROM historical_candles WHERE canonical_id = ? AND interval = ? AND ts_ms = ?"
      ).get(row.canonical_id, row.interval, row.normalized) as { received_at: string; provider: string } | null;
      if (!existing) {
        sqlite.query(
          "UPDATE historical_candles SET ts_ms = ? WHERE canonical_id = ? AND interval = ? AND ts_ms = ?"
        ).run(row.normalized, row.canonical_id, row.interval, row.ts_ms);
        updated++;
        continue;
      }
      // Same period already stored: keep the earliest observation, with a
      // deterministic tie-break (provider id) so the outcome never depends on
      // scan order. The kept row's provider attribution stays.
      const incomingWins = row.received_at < existing.received_at ||
        (row.received_at === existing.received_at && row.provider < existing.provider);
      if (incomingWins) {
        sqlite.query(
          "DELETE FROM historical_candles WHERE canonical_id = ? AND interval = ? AND ts_ms = ?"
        ).run(row.canonical_id, row.interval, row.normalized);
        sqlite.query(
          "UPDATE historical_candles SET ts_ms = ? WHERE canonical_id = ? AND interval = ? AND ts_ms = ?"
        ).run(row.normalized, row.canonical_id, row.interval, row.ts_ms);
      } else {
        sqlite.query(
          "DELETE FROM historical_candles WHERE canonical_id = ? AND interval = ? AND ts_ms = ?"
        ).run(row.canonical_id, row.interval, row.ts_ms);
      }
      mergedDuplicates++;
    }
    const marker = {
      version: 1,
      at: new Date().toISOString(),
      scanned: rows.length,
      updated,
      mergedDuplicates
    };
    sqlite.query("INSERT OR IGNORE INTO app_meta(key, value, updated_at) VALUES (?, ?, ?)").run(
      DAILY_CANDLE_ANCHOR_MARKER_KEY, JSON.stringify(marker), Date.now()
    );
    sqlite.exec("COMMIT");
    return base({ scanned: rows.length, updated, mergedDuplicates, marker });
  } catch (error) {
    try { sqlite.exec("ROLLBACK"); } catch { /* original error wins */ }
    throw error;
  }
}

# Data-layer P2 benchmark — base candles and aggregation (2026-12-24)

Reproducible measurement for the P2 acceptance gate (`docs/DATA_LAYER_UPGRADE_PLAN.md` §6 P2, owner scope item 6).
Script: [`scripts/benchmark-candles.ts`](../scripts/benchmark-candles.ts) (`bun scripts/benchmark-candles.ts`).
It seeds the real SQLite schema through the real `CandleRepository` with deterministic 1m data
(30 sessions × 375 minutes = 11,250 rows, one instrument) and removes its temporary database afterwards.

Environment: this development machine (Windows, Bun 1.5.0, SQLite via `bun:sqlite`), `cache_size=-64000`, WAL.

| Metric | Result | Gate |
|---|---:|---:|
| One-day 1m indexed range query, p95 (100 iterations, 375 rows) | **3.2 ms** | < 100 ms |
| 30-day 5m aggregation streamed from 1m, p95 (30 iterations) | **107.1 ms** | < 500 ms |
| Aggregated 5m candles produced (30 sessions) | 2,250 | — |
| Compacted `provenance_json`, bytes/row | **62 B** | — |
| Legacy full-JSON provenance for the same rows, bytes/row | 140 B | P0 baseline ~280 B/row overall |
| Amortized database bytes/row (table + primary-key index, `page_count × page_size / rows`) | 298.9 B | informational |

Notes:

- Both latency gates pass with large headroom on this hardware.
- The provenance column shrinks from 140 B to 62 B per row (−56 %) with no field loss: source, provider,
  receivedAt and notes all round-trip (see `tests/market/provenance-compaction.test.ts`).
- The amortized DB bytes/row includes the primary-key index and page overhead at a small 11k-row seed;
  it is informational and not a direct replacement for the P0 overall-row measurement. Growth, backup
  duration and restore verification remain part of the storage gate at real scale.
- Results vary with machine load; the script exits non-zero if either latency gate is exceeded.

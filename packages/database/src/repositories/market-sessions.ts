import type { CatalogWriteGuard, MarketSession, WritePriority } from "@markethub/contracts";
import { marketSessionSchema } from "@markethub/contracts";
import { and, eq } from "drizzle-orm";
import type { Database } from "bun:sqlite";
import { marketSessions } from "../schema";
import type { MarketHubDb } from "../index";

/**
 * Durable normalized exchange calendar (DATA_LAYER_UPGRADE_PLAN §7, P1).
 * Rows are retained as calendar history; `expires_at_ms` tells the calendar
 * service when a row must be re-verified. Reads are PK lookups or one indexed
 * date scan. Writes honour the injected write coordinator when present.
 */
export class MarketSessionRepository {
  constructor(
    private readonly db: MarketHubDb,
    private readonly sqlite: Database,
    private readonly guard?: CatalogWriteGuard
  ) {}

  /** Returns false only when a background write was skipped because the permit was busy. */
  upsert(session: MarketSession, priority: WritePriority = "I"): boolean {
    if (this.guard?.assertWritable(priority) === "SKIP") return false;
    const row = marketSessionSchema.parse(session);
    this.db.insert(marketSessions).values(row).onConflictDoUpdate({
      target: [marketSessions.exchange, marketSessions.segment, marketSessions.sessionDate],
      set: {
        state: row.state,
        windowsJson: row.windowsJson,
        source: row.source,
        fetchedAtMs: row.fetchedAtMs,
        expiresAtMs: row.expiresAtMs
      }
    }).run();
    return true;
  }

  get(exchange: string, segment: string, sessionDate: string): MarketSession | null {
    const row = this.db.select().from(marketSessions).where(and(
      eq(marketSessions.exchange, exchange),
      eq(marketSessions.segment, segment),
      eq(marketSessions.sessionDate, sessionDate)
    )).get();
    return row ? marketSessionSchema.parse(row) : null;
  }

  listForDate(sessionDate: string): MarketSession[] {
    const rows = this.db.select().from(marketSessions)
      .where(eq(marketSessions.sessionDate, sessionDate))
      .orderBy(marketSessions.exchange, marketSessions.segment)
      .all();
    return rows.map((row) => marketSessionSchema.parse(row));
  }

  /** Bounded retention: drop calendar rows that expired before the cutoff. */
  pruneOlderThan(cutoffMs: number): number {
    const result = this.sqlite.query("DELETE FROM market_sessions WHERE expires_at_ms < ?").run(cutoffMs) as { changes: number };
    return result.changes;
  }
}

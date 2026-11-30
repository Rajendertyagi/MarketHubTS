import { and, eq, gt, lte } from "drizzle-orm";
import type { CatalogWriteGuard, ProviderAuthStateStore, ProviderId } from "@markethub/contracts";
import { providerAuthStates } from "./schema";
import type { DatabaseHandle } from "./index";

/**
 * Shared SQLite-backed auth-state store for all providers.
 * Stores only SHA-256 hashes of random states; originals are never persisted.
 */
export class SqliteProviderAuthStateStore implements ProviderAuthStateStore {
  private readonly now: () => number;

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly guard?: CatalogWriteGuard,
    now?: () => number
  ) {
    this.now = now ?? (() => Date.now());
  }

  async create(provider: ProviderId, stateHash: string, expiresAtMs: number): Promise<void> {
    this.guard?.assertWritable("I");
    this.handle.db
      .insert(providerAuthStates)
      .values({
        id: crypto.randomUUID(),
        provider,
        stateHash,
        createdAtMs: this.now(),
        expiresAtMs
      })
      .run();
  }

  async consume(provider: ProviderId, stateHash: string): Promise<boolean> {
    this.guard?.assertWritable("I");
    const nowMs = this.now();
    // Atomic single-use consume: one DELETE ... RETURNING removes at most one
    // unexpired matching row and reports whether it existed. Two concurrent
    // consumes cannot both succeed because SQLite serializes the statement.
    const deleted = this.handle.db
      .delete(providerAuthStates)
      .where(
        and(
          eq(providerAuthStates.provider, provider),
          eq(providerAuthStates.stateHash, stateHash),
          gt(providerAuthStates.expiresAtMs, nowMs)
        )
      )
      .returning({ id: providerAuthStates.id })
      .get();
    return deleted !== undefined;
  }

  async deleteAll(provider: ProviderId): Promise<void> {
    this.guard?.assertWritable("I");
    this.handle.db
      .delete(providerAuthStates)
      .where(eq(providerAuthStates.provider, provider))
      .run();
  }

  async purgeExpired(nowMs: number = this.now()): Promise<number> {
    this.guard?.assertWritable("I");
    const deleted = this.handle.db
      .delete(providerAuthStates)
      .where(lte(providerAuthStates.expiresAtMs, nowMs))
      .returning({ id: providerAuthStates.id })
      .all();
    return deleted.length;
  }
}

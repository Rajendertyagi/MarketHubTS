import { and, eq, gt, lte } from "drizzle-orm";
import type { CatalogWriteGuard, ProviderAuthStateStore, ProviderId } from "@markethub/contracts";
import { providerAuthStates } from "./schema";
import type { DatabaseHandle } from "./index";

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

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

  private isValidExpiry(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) > this.now();
  }

  /** R1: one admitted scope held across purge + insert (no check-then-await gap). */
  private async scoped<T>(fn: () => Promise<T>): Promise<T> {
    if (this.guard?.withScope) return this.guard.withScope("I", fn);
    this.guard?.assertWritable("I");
    return fn();
  }

  async create(provider: ProviderId, stateHash: string, expiresAtMs: number): Promise<void> {
    if (!isSha256Hex(stateHash)) {
      throw new Error("Invalid provider auth state hash: expected lowercase 64-character SHA-256 hex");
    }
    if (!this.isValidExpiry(expiresAtMs)) {
      throw new Error("Invalid provider auth state expiry: expected a safe integer strictly in the future");
    }
    await this.scoped(async () => {
      await this.purgeExpired();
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
    });
  }

  async consume(provider: ProviderId, stateHash: string): Promise<boolean> {
    if (!isSha256Hex(stateHash)) {
      return false;
    }
    return this.scoped(async () => {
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
    });
  }

  async peek(provider: ProviderId, stateHash: string): Promise<boolean> {
    if (!isSha256Hex(stateHash)) {
      return false;
    }
    // Read-only: deliberately no write-guard assert, so login flows can
    // validate state while a catalog refresh owns the write permit.
    const nowMs = this.now();
    const row = this.handle.db
      .select({ id: providerAuthStates.id })
      .from(providerAuthStates)
      .where(
        and(
          eq(providerAuthStates.provider, provider),
          eq(providerAuthStates.stateHash, stateHash),
          gt(providerAuthStates.expiresAtMs, nowMs)
        )
      )
      .get();
    return row !== undefined;
  }

  async deleteAll(provider: ProviderId): Promise<void> {
    await this.scoped(async () => {
      this.handle.db
        .delete(providerAuthStates)
        .where(eq(providerAuthStates.provider, provider))
        .run();
    });
  }

  async purgeExpired(nowMs: number = this.now()): Promise<number> {
    return this.scoped(async () => {
      const deleted = this.handle.db
        .delete(providerAuthStates)
        .where(lte(providerAuthStates.expiresAtMs, nowMs))
        .returning({ id: providerAuthStates.id })
        .all();
      return deleted.length;
    });
  }
}

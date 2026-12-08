/**
 * S2 / B6 — fenceRepository lifecycle tests (test-first).
 *
 * Covers pinned B6.1-B6.4:
 * - legacy positional signature preserved (incl. B6.4 type-level regression:
 *   a callback explicitly typed `(outcome: "COMMITTED" | "ROLLED_BACK" | "FENCED") => void`
 *   must still be accepted by the positional overload);
 * - options overload with onTxnBegin/onTxnEnd (exactly once per attempt, same
 *   outcome as onSettled, fired in finally);
 * - FencedCatalogRepository.waitForTxnSettled() monotonic attempt tracker:
 *   before-first-attempt, in-flight, after-settle, sequential attempts;
 *   never rejects for normal settlement outcomes.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultMigrationsFolder, openDatabase, runMigrations,
  type SqliteCatalogRepository
} from "../../packages/database/src/index";
import { fenceRepository } from "../../apps/api/src/catalog-refresh-child-pipeline";
import {
  writeOwnerToken, type OwnerToken
} from "../../apps/api/src/catalog-write-ownership";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const NOW = "2026-11-27T10:00:00.000Z";

function token(runId: string, generation: number): OwnerToken {
  return {
    runId, provider: "UPSTOX", pid: process.pid,
    startedAt: NOW, heartbeatAt: NOW, phase: "INIT", generation
  };
}

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), "s2-fence-"));
  const dbPath = join(dir, "test.sqlite");
  const handle = openDatabase({ dbPath });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  const writes: string[] = [];
  const base = {
    transaction: async <T>(fn: (tx: any) => Promise<T> | T): Promise<T> => fn({
      createSyncRun: async () => { writes.push("createSyncRun"); },
      upsertInstrument: async () => { writes.push("upsertInstrument"); }
    } as any)
  } as unknown as SqliteCatalogRepository;
  let granted: number | null = 1;
  writeOwnerToken(handle.sqlite, token("s2-run", 1));
  return {
    dir, handle, base, writes,
    getGranted: () => granted,
    setGranted: (g: number | null) => { granted = g; }
  };
}

async function cleanup(h: ReturnType<typeof makeHarness>) {
  closeDatabaseHandle(h.handle);
  await removeTempDirAsync(h.dir);
}

/** Sentinel race: resolves "pending" if `p` has not settled within a tick. */
async function isPending(p: Promise<unknown>): Promise<boolean> {
  const sentinel = Symbol("pending");
  const raced = await Promise.race([
    p.then(() => "settled" as const),
    Bun.sleep(25).then(() => sentinel)
  ]);
  return raced === sentinel;
}

describe("S2/B6 fenceRepository lifecycle", () => {
  test("legacy positional signature preserved; B6.4 legacy-typed onSettled callback accepted", async () => {
    const h = makeHarness();
    try {
      const settled: string[] = [];
      let fences = 0;
      // B6.4 type-level regression: explicitly legacy-typed callback variable.
      const legacyOnSettled: (outcome: "COMMITTED" | "ROLLED_BACK" | "FENCED") => void =
        (outcome) => { settled.push(outcome); };
      const repo = fenceRepository(
        h.base, h.handle.sqlite, h.getGranted, legacyOnSettled, () => { fences++; }
      );

      await repo.transaction(async (tx) => { await tx.createSyncRun({} as any); });
      expect(h.writes).toEqual(["createSyncRun"]);
      expect(settled).toEqual(["COMMITTED"]);
      // New return type is available even via the legacy signature.
      expect(typeof repo.waitForTxnSettled).toBe("function");
      expect(await repo.waitForTxnSettled()).toBe("COMMITTED");

      // New parent bumps to G+1; old child still holds G=1 -> fenced, zero writes.
      writeOwnerToken(h.handle.sqlite, token("s2-new", 2));
      let fencedError: unknown;
      try {
        await repo.transaction(async (tx) => { await tx.upsertInstrument({} as any); });
      } catch (error) { fencedError = error; }
      expect(fencedError).toBeInstanceOf(Error);
      expect((fencedError as Error).message).toContain("generation mismatch");
      expect(h.writes).toEqual(["createSyncRun"]);
      expect(fences).toBe(1);
      expect(settled).toEqual(["COMMITTED", "FENCED"]);
      expect(await repo.waitForTxnSettled()).toBe("FENCED");
    } finally {
      await cleanup(h);
    }
  });

  test("options overload: onTxnBegin before txn, onTxnEnd+onSettled exactly once in finally with same outcome", async () => {
    const h = makeHarness();
    try {
      const events: string[] = [];
      const repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: (outcome) => { events.push(`settled:${outcome}`); },
        onFence: () => { events.push("fence"); },
        onTxnBegin: () => { events.push("begin"); },
        onTxnEnd: (outcome) => { events.push(`end:${outcome}`); }
      });

      await repo.transaction(async (tx) => {
        events.push("inside");
        await tx.createSyncRun({} as any);
      });
      events.push("after");
      expect(events).toEqual(["begin", "inside", "end:COMMITTED", "settled:COMMITTED", "after"]);
      expect(await repo.waitForTxnSettled()).toBe("COMMITTED");

      // Rollback attempt: error propagates; end/settled fire once with ROLLED_BACK.
      events.length = 0;
      let thrown: unknown;
      try {
        await repo.transaction(async () => { throw new Error("boom"); });
      } catch (error) { thrown = error; }
      expect((thrown as Error).message).toBe("boom");
      expect(events).toEqual(["begin", "end:ROLLED_BACK", "settled:ROLLED_BACK"]);
      // waitForTxnSettled resolves (never rejects) with the latest attempt outcome.
      expect(await repo.waitForTxnSettled()).toBe("ROLLED_BACK");
    } finally {
      await cleanup(h);
    }
  });

  test("waitForTxnSettled: before-first-attempt pending, in-flight pending, after-settle immediate, sequential follows latest", async () => {
    const h = makeHarness();
    try {
      const repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: () => {},
        onFence: () => {}
      });

      // Before first attempt: pending until first attempt settles (B6.3).
      const early = repo.waitForTxnSettled();
      expect(await isPending(early)).toBe(true);

      // In-flight attempt blocked inside fn.
      let release!: () => void;
      const gate = new Promise<void>((res) => { release = res; });
      const txPromise = repo.transaction(async (tx) => {
        await gate;
        await tx.createSyncRun({} as any);
        return "ok";
      });
      const inFlight = repo.waitForTxnSettled();
      expect(await isPending(inFlight)).toBe(true);

      release();
      expect(await txPromise).toBe("ok");
      expect(await early).toBe("COMMITTED");
      expect(await inFlight).toBe("COMMITTED");
      // After settle: resolves immediately with that attempt's outcome.
      expect(await repo.waitForTxnSettled()).toBe("COMMITTED");

      // Sequential attempt: latest started attempt wins.
      let thrown: unknown;
      try {
        await repo.transaction(async () => { throw new Error("second fails"); });
      } catch (error) { thrown = error; }
      expect((thrown as Error).message).toBe("second fails");
      expect(await repo.waitForTxnSettled()).toBe("ROLLED_BACK");
    } finally {
      await cleanup(h);
    }
  });

  test("retire() before any attempt resolves waiters NOT_ATTEMPTED; retire during in-flight keeps attempt outcome", async () => {
    const h = makeHarness();
    try {
      const repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: () => {},
        onFence: () => {}
      });
      const early = repo.waitForTxnSettled();
      repo.retire();
      expect(await early).toBe("NOT_ATTEMPTED");
      expect(await repo.waitForTxnSettled()).toBe("NOT_ATTEMPTED");

      // Retire during an in-flight attempt: latest attempt remains authoritative.
      const h2repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: () => {},
        onFence: () => {}
      });
      let release!: () => void;
      const gate = new Promise<void>((res) => { release = res; });
      const txPromise = h2repo.transaction(async (tx) => {
        await gate;
        await tx.createSyncRun({} as any);
        return "ok";
      });
      const inFlight = h2repo.waitForTxnSettled();
      h2repo.retire();
      release();
      expect(await txPromise).toBe("ok");
      expect(await inFlight).toBe("COMMITTED");
      expect(await h2repo.waitForTxnSettled()).toBe("COMMITTED");
    } finally {
      await cleanup(h);
    }
  });

  test("throwing onTxnEnd/onSettled callbacks are isolated: result and barrier unaffected", async () => {
    const h = makeHarness();
    try {
      const settled: string[] = [];
      const repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: (outcome) => { settled.push(outcome); throw new Error("settled boom"); },
        onFence: () => {},
        onTxnEnd: () => { throw new Error("end boom"); }
      });
      const value = await repo.transaction(async (tx) => {
        await tx.createSyncRun({} as any);
        return "ok";
      });
      expect(value).toBe("ok");
      expect(settled).toEqual(["COMMITTED"]);
      expect(await repo.waitForTxnSettled()).toBe("COMMITTED");
    } finally {
      await cleanup(h);
    }
  });

  test("throwing onTxnBegin propagates with FAILED outcome (no transaction attempted, zero writes)", async () => {
    const h = makeHarness();
    try {
      const events: string[] = [];
      const repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: (outcome) => { events.push(`settled:${outcome}`); },
        onFence: () => {},
        onTxnBegin: () => { throw new Error("begin boom"); },
        onTxnEnd: (outcome) => { events.push(`end:${outcome}`); }
      });
      let thrown: unknown;
      try {
        await repo.transaction(async (tx) => { await tx.createSyncRun({} as any); });
      } catch (error) { thrown = error; }
      expect((thrown as Error).message).toBe("begin boom");
      expect(h.writes).toEqual([]);
      expect(events).toEqual(["end:FAILED", "settled:FAILED"]);
      expect(await repo.waitForTxnSettled()).toBe("FAILED");
    } finally {
      await cleanup(h);
    }
  });

  test("throwing onFence is isolated: FencedError and FENCED outcome preserved", async () => {
    const h = makeHarness();
    try {
      const repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: () => {},
        onFence: () => { throw new Error("fence boom"); }
      });
      writeOwnerToken(h.handle.sqlite, token("s2-new", 2));
      let thrown: unknown;
      try {
        await repo.transaction(async (tx) => { await tx.upsertInstrument({} as any); });
      } catch (error) { thrown = error; }
      expect((thrown as Error).message).toContain("generation mismatch");
      expect(h.writes).toEqual([]);
      expect(await repo.waitForTxnSettled()).toBe("FENCED");
    } finally {
      await cleanup(h);
    }
  });

  test("options overload without onTxnBegin/onTxnEnd still settles and resolves waiters", async () => {
    const h = makeHarness();
    try {
      const settled: string[] = [];
      const repo = fenceRepository(h.base, h.handle.sqlite, {
        getGrantedGeneration: h.getGranted,
        onSettled: (outcome) => { settled.push(outcome); },
        onFence: () => {}
      });
      await repo.transaction(async (tx) => { await tx.upsertInstrument({} as any); });
      expect(settled).toEqual(["COMMITTED"]);
      expect(await repo.waitForTxnSettled()).toBe("COMMITTED");
    } finally {
      await cleanup(h);
    }
  });
});

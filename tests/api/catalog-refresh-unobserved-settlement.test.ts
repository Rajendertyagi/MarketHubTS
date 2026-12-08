/**
 * S4 / B7 - unobserved transaction settlement.
 *
 * The manager classifies each run's transaction settlement from IPC evidence
 * (txn-settled messages, terminal settlement fields, whether a grant was
 * actually sent). Anything ambiguous after a grant fails closed as UNOBSERVED
 * so ownership stays UNKNOWN and the durable token is retained (B7).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultMigrationsFolder, openDatabase, resolveDatabasePath, runMigrations
} from "../../packages/database/src/index";
import {
  CatalogRefreshChildManager, type ManagerEvent, type ManagerOwnershipHooks
} from "../../apps/api/src/catalog-refresh-child-manager";
import { createCatalogOwnershipWiring } from "../../apps/api/src/index";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";

const RUN_ID = "s4-run";

function makeDb(dir: string) {
  const dbPath = join(dir, "test.sqlite");
  const handle = openDatabase({ dbPath });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  return { dbPath, handle };
}

interface FakeApi {
  ipc: (message: unknown) => void;
  exit: (code?: number) => void;
  sent: unknown[];
}

async function runFakeChild(
  dbPath: string,
  script: (message: { type: string } & Record<string, unknown>, api: FakeApi) => void,
  hooks?: ManagerOwnershipHooks
): Promise<{ result: Awaited<ReturnType<CatalogRefreshChildManager["requestRefresh"]>>; events: ManagerEvent[] }> {
  const originalSpawn = Bun.spawn;
  let capturedIpc: ((raw: unknown) => void) | undefined;
  let capturedOnExit: ((child: unknown, code: number | null, signal: unknown) => void) | undefined;
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((r) => { resolveExited = r; });
  let exitCode: number | null = null;
  const sent: unknown[] = [];
  const fakeProc: Record<string, unknown> = {
    pid: 4343, exitCode: null, signalCode: null, killed: false, exited, stderr: null,
    send: (message: unknown) => {
      sent.push(message);
      script(message as { type: string } & Record<string, unknown>, api);
    },
    kill: () => {}
  };
  const api: FakeApi = {
    sent,
    ipc: (message) => capturedIpc?.(message),
    exit: (code = 0) => {
      if (exitCode !== null) return;
      exitCode = code;
      fakeProc.exitCode = code;
      resolveExited(code);
      capturedOnExit?.(fakeProc, code, null);
    }
  };
  (Bun as unknown as { spawn: unknown }).spawn = (_args: unknown, opts: { ipc: typeof capturedIpc; onExit: typeof capturedOnExit }) => {
    capturedIpc = opts.ipc;
    capturedOnExit = opts.onExit;
    return fakeProc;
  };
  const events: ManagerEvent[] = [];
  const manager = new CatalogRefreshChildManager({
    dbPath, mode: "pipeline", pipelineExitTimeoutMs: 2_000, messageTimeoutMs: 1_000,
    onEvent: (event) => { events.push(event); },
    ...(hooks ? { ownershipHooks: hooks } : {})
  });
  try {
    const result = await manager.requestRefresh({
      runId: RUN_ID, provider: "UPSTOX", nowIso: new Date().toISOString(),
      intentKey: "s4", generation: 1
    });
    return { result, events };
  } finally {
    (Bun as unknown as { spawn: unknown }).spawn = originalSpawn;
    await manager.shutdown();
  }
}

function ready(api: FakeApi, dbPath: string): void {
  api.ipc({
    type: "ready", runId: RUN_ID, pid: 4343, dbPath: resolveDatabasePath(dbPath),
    journalMode: "wal", sqliteVersion: process.versions.sqlite ?? "3.54.1"
  });
}

describe("S4/B7 unobserved txn settlement classification", () => {
  test("grant sent, exit, no txn-settled and no terminal -> UNOBSERVED", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-unobs-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        // Grant arrives, then the child dies before reporting any settlement.
        if (message.type === "txn-granted") api.exit(1);
      });
      expect(result.txnSettlementUnobserved).toBe(true);
      expect(result.txnSettlement).toBe("UNOBSERVED");
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("grant sent, error terminal, no txn-settled -> UNOBSERVED", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-unobs-err-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        if (message.type === "txn-granted") {
          api.ipc({ type: "error", runId: RUN_ID, code: "PIPELINE_FAILED", message: "boom" });
          api.exit(1);
        }
      });
      expect(result.txnSettlementUnobserved).toBe(true);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("explicit txn-settled UNOBSERVED -> UNOBSERVED", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-unobs-explicit-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        if (message.type === "txn-granted") {
          api.ipc({ type: "txn-settled", runId: RUN_ID, txnSettledOutcome: "UNOBSERVED" });
          api.exit(1);
        }
      });
      expect(result.txnSettlementUnobserved).toBe(true);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("txn-settled COMMITTED with missing terminal -> observed COMMITTED", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-obs-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        if (message.type === "txn-granted") {
          api.ipc({ type: "txn-settled", runId: RUN_ID, txnSettledOutcome: "COMMITTED" });
          api.exit(0);
        }
      });
      expect(result.txnSettlementUnobserved).toBe(false);
      expect(result.txnSettlement).toBe("COMMITTED");
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("clean exit without terminal -> failure with NOT_ATTEMPTED settlement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-clean-exit-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.exit(0); // clean exit, no terminal
        }
      });
      expect(result.ok).toBe(false);
      expect(result.terminal).toBeUndefined();
      expect(result.txnSettlement).toBe("NOT_ATTEMPTED");
      expect(result.txnSettlementUnobserved).toBe(false);
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("ack-send failure is a protocol failure: ok false, never marked acked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-ack-fail-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        if (message.type === "txn-granted") {
          api.ipc({
            type: "result", runId: RUN_ID, status: "COMPLETED", counts: {},
            applyAttempted: true, committed: true,
            txnSettledOutcome: "COMMITTED", pipelineSettledOutcome: "COMMITTED"
          });
        }
        if (message.type === "ack-complete") {
          api.exit(0);
          throw new Error("ack channel closed");
        }
      });
      expect(result.ok).toBe(false);
      expect(result.error ?? "").toContain("ack-complete send failed");
      expect(result.terminal?.type).toBe("result");
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("grant refused + error terminal -> NOT unobserved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-refused-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        if (message.type === "txn-refused") {
          api.ipc({ type: "error", runId: RUN_ID, code: "PIPELINE_FAILED", message: "no permit" });
          api.exit(1);
        }
      }, { requestGrant: () => ({ granted: false, reason: "no permit" }) });
      expect(result.txnSettlementUnobserved).toBe(false);
      expect(result.txnSettlement).toBe("NOT_ATTEMPTED");
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("grant sent + cancelled terminal WITHOUT settlement evidence -> UNOBSERVED (fail closed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-cancel-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        if (message.type === "txn-granted") {
          api.ipc({ type: "cancelled", runId: RUN_ID, reason: "shutdown" });
          api.exit(0);
        }
      });
      // A cancelled terminal alone is not proof the granted txn never entered.
      expect(result.txnSettlementUnobserved).toBe(true);
      expect(result.txnSettlement).toBe("UNOBSERVED");
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);

  test("grant sent + cancelled terminal WITH txn-settled NOT_ATTEMPTED -> NOT_ATTEMPTED", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-cancel-evidenced-"));
    const { dbPath, handle } = makeDb(dir);
    try {
      const { result } = await runFakeChild(dbPath, (message, api) => {
        if (message.type === "refresh") {
          ready(api, dbPath);
          api.ipc({ type: "txn-starting", runId: RUN_ID });
        }
        if (message.type === "txn-granted") {
          api.ipc({ type: "txn-settled", runId: RUN_ID, txnSettledOutcome: "NOT_ATTEMPTED" });
          api.ipc({ type: "cancelled", runId: RUN_ID, reason: "shutdown" });
          api.exit(0);
        }
      });
      expect(result.txnSettlementUnobserved).toBe(false);
      expect(result.txnSettlement).toBe("NOT_ATTEMPTED");
    } finally {
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 15_000);
});

describe("S4/B7 ownership guard", () => {
  function fakeOwnership() {
    const calls: string[] = [];
    const state = { value: "OWNED" };
    const ownership = {
      get currentState() { return state.value; },
      currentGeneration: 1,
      updatePhase: () => {},
      grant: async () => ({ granted: true, generation: 1 }),
      markUnknown: () => { calls.push("markUnknown"); state.value = "UNKNOWN"; },
      release: () => { calls.push("release"); state.value = "IDLE"; },
      recover: () => { calls.push("recover"); state.value = "IDLE"; return { decision: "RESUME", generation: 1 }; }
    };
    return { ownership: ownership as never, calls, state };
  }
  const exit = { code: 1, signal: null, killed: false };

  test("onSettled with unobserved settlement marks UNKNOWN and never releases", () => {
    const { ownership, calls } = fakeOwnership();
    const wiring = createCatalogOwnershipWiring(ownership, () => {});
    wiring.ownershipHooks.onSettled!({
      runId: RUN_ID, provider: "UPSTOX", ok: false, terminal: undefined, exit, exitObserved: true,
      txnSettlementUnobserved: true
    });
    expect(calls).toContain("markUnknown");
    expect(calls).not.toContain("release");
  });

  test("onUnexpectedExit with unobserved settlement does not run recover()", () => {
    const { ownership, calls } = fakeOwnership();
    const wiring = createCatalogOwnershipWiring(ownership, () => {});
    wiring.ownershipHooks.onUnexpectedExit!({
      runId: RUN_ID, exit, exitObserved: true, txnSettlementUnobserved: true
    });
    expect(calls).toContain("markUnknown");
    expect(calls).not.toContain("recover");
  });

  test("observed settlement keeps ordinary recover/release behavior (regression)", () => {
    const { ownership, calls } = fakeOwnership();
    const wiring = createCatalogOwnershipWiring(ownership, () => {});
    wiring.ownershipHooks.onUnexpectedExit!({
      runId: RUN_ID, exit, exitObserved: true, txnSettlementUnobserved: false
    });
    expect(calls).toContain("recover");
    wiring.ownershipHooks.onSettled!({
      runId: RUN_ID, provider: "UPSTOX", ok: false, terminal: undefined, exit, exitObserved: true,
      txnSettlementUnobserved: false
    });
    expect(calls).toContain("release");
  });
});

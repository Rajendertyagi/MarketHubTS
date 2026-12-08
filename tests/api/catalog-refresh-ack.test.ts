/**
 * S3 / B4+B5 — ack-complete protocol and child state machine tests (test-first).
 *
 * Pins covered:
 * - B5.1 ack-complete schema in the parent->child union;
 * - B4 child states: terminal sent -> TERMINAL_SENT_AWAITING_ACK (no exit until
 *   valid ack or bounded ack timeout); wrong-run ack ignored; shutdown during
 *   RUNNING / TERMINAL_SENT_AWAITING_ACK does not exit;
 * - B5.2/B5.3 manager: first valid terminal only, ack-complete exactly once
 *   (never shutdown as ack substitute).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  defaultMigrationsFolder, openDatabase, runMigrations
} from "../../packages/database/src/index";
import { CatalogRefreshChildManager } from "../../apps/api/src/catalog-refresh-child-manager";
import {
  parseChildMessage, parseParentMessage
} from "../../apps/api/src/catalog-refresh-ipc";
import {
  readOwnerToken, writeOwnerToken, type OwnerToken
} from "../../apps/api/src/catalog-write-ownership";
import { closeDatabaseHandle, removeTempDirAsync } from "../helpers/fs-cleanup";
import { upstoxRows } from "../fixtures/provider-masters";

const API_SRC = resolve(import.meta.dir, "../../apps/api/src");
const REPO_ROOT = resolve(API_SRC, "../..");
const ADAPTER_URL = pathToFileURL(resolve(API_SRC, "catalog-refresh-child-pipeline.ts")).href;
const NOW = "2026-11-27T10:00:00.000Z";

function token(runId: string, generation: number): OwnerToken {
  return {
    runId, provider: "UPSTOX", pid: process.pid,
    startedAt: NOW, heartbeatAt: NOW, phase: "INIT", generation
  };
}

function makeDb(dir: string) {
  const dbPath = join(dir, "test.sqlite");
  const handle = openDatabase({ dbPath });
  runMigrations(handle.db, { migrationsFolder: defaultMigrationsFolder, sqlite: handle.sqlite });
  writeOwnerToken(handle.sqlite, token("s3-run", 1));
  return { dbPath, handle };
}

/** Real pipeline adapter entry with fixture fetch (same seam as G0-B tests). */
function makePipelineEntry(dir: string): string {
  const path = join(dir, "child-pipeline.ts");
  const fixtures = JSON.stringify({ upstox: upstoxRows });
  const source = `
import { installChildPipeline } from ${JSON.stringify(ADAPTER_URL)};
const FIXTURES = ${fixtures};
const fetchFn = async () => {
  const cs = new CompressionStream("gzip");
  const w = cs.writable.getWriter();
  void w.write(new TextEncoder().encode(JSON.stringify(FIXTURES.upstox)));
  void w.close();
  const gz = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  return new Response(gz, { headers: { "content-type": "application/json" } });
};
installChildPipeline({ fetchFn });
`;
  writeFileSync(path, source, "utf8");
  return path;
}

interface ManualChild {
  proc: ReturnType<typeof Bun.spawn>;
  messages: any[];
  exited: Promise<number | null>;
  dbPath: string;
}

function spawnManual(entryPath: string, dbPath: string): ManualChild {
  const messages: any[] = [];
  const proc = Bun.spawn([process.execPath, entryPath, dbPath], {
    cwd: REPO_ROOT,
    windowsHide: true,
    serialization: "advanced",
    stdout: "ignore",
    stderr: "pipe",
    ipc: (raw: unknown) => { messages.push(raw); }
  });
  const exited = proc.exited.then(() => proc.exitCode);
  return { proc, messages, exited, dbPath };
}

async function waitForMessage(child: ManualChild, type: string, timeoutMs = 10_000): Promise<any> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const found = child.messages.find((m) => m && m.type === type);
    if (found) return found;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${type}; got ${JSON.stringify(child.messages.map((m) => m?.type))}`);
}

async function expectNotExited(child: ManualChild, ms: number): Promise<void> {
  const raced = await Promise.race([
    child.exited.then(() => "exited" as const),
    Bun.sleep(ms).then(() => "alive" as const)
  ]);
  expect(raced).toBe("alive");
}

async function driveToTerminal(child: ManualChild, runId: string): Promise<any> {
  child.proc.send({
    type: "refresh", runId, provider: "UPSTOX", dbPath: child.dbPath,
    nowIso: NOW, intentKey: "s3-test", generation: 1
  });
  await waitForMessage(child, "ready");
  await waitForMessage(child, "txn-starting");
  child.proc.send({ type: "txn-granted", runId, generation: 1 });
  return waitForMessage(child, "result");
}

describe("S3/B5.1 ack-complete schema", () => {
  test("ack-complete parses in parent union; malformed shapes rejected", () => {
    const ok = parseParentMessage({ type: "ack-complete", runId: "run-1" });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.message.type).toBe("ack-complete");
    expect(parseParentMessage({ type: "ack-complete" }).ok).toBe(false);
    expect(parseParentMessage({ type: "ack-complete", runId: "" }).ok).toBe(false);
  });

  test("pinned result/txn-settled fields are required and the legacy outcome key is rejected", () => {
    expect(parseChildMessage({
      type: "txn-settled", runId: "r", txnSettledOutcome: "COMMITTED"
    }).ok).toBe(true);
    expect(parseChildMessage({
      type: "txn-settled", runId: "r", outcome: "COMMITTED"
    }).ok).toBe(false);

    const baseResult = {
      type: "result", runId: "r", status: "COMPLETED", counts: {},
      applyAttempted: true, committed: true,
      txnSettledOutcome: "COMMITTED", pipelineSettledOutcome: "COMMITTED"
    };
    expect(parseChildMessage(baseResult).ok).toBe(true);
    for (const field of ["applyAttempted", "committed", "txnSettledOutcome", "pipelineSettledOutcome"] as const) {
      const { [field]: _omitted, ...rest } = baseResult;
      expect(parseChildMessage(rest).ok).toBe(false);
    }
    expect(parseChildMessage({ ...baseResult, txnSettledOutcome: "BOGUS" }).ok).toBe(false);
    expect(parseChildMessage({ ...baseResult, pipelineSettledOutcome: "BOGUS" }).ok).toBe(false);
  });
});

describe("S3/B4 child ack state machine (manual spawn)", () => {
  test("terminal waits for ack: wrong-run ack ignored, shutdown after terminal does not exit, valid ack exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s3-ack-"));
    const { dbPath, handle } = makeDb(dir);
    const child = spawnManual(makePipelineEntry(dir), dbPath);
    try {
      const runId = "s3-ack-run";
      const terminal = await driveToTerminal(child, runId);
      expect(terminal.type).toBe("result");
      // B2.3 settlement fields propagated end-to-end by the real child.
      expect(terminal.applyAttempted).toBe(true);
      expect(terminal.committed).toBe(true);
      expect(terminal.txnSettledOutcome).toBe("COMMITTED");
      expect(terminal.pipelineSettledOutcome).toBe("COMMITTED");
      // B4/B6.3 barrier: the txn settled before the terminal was sent.
      const settledIndex = child.messages.findIndex((m) => m && m.type === "txn-settled");
      const terminalIndex = child.messages.findIndex((m) => m && m.type === "result");
      expect(settledIndex).toBeGreaterThanOrEqual(0);
      expect(settledIndex).toBeLessThan(terminalIndex);
      // TERMINAL_SENT_AWAITING_ACK: child must not exit before ack.
      await expectNotExited(child, 400);
      // Wrong-run ack ignored (no state transition).
      child.proc.send({ type: "ack-complete", runId: "wrong-run" });
      await expectNotExited(child, 300);
      // Shutdown while awaiting ack: recorded, still no exit.
      child.proc.send({ type: "shutdown", runId });
      await expectNotExited(child, 300);
      // Valid ack -> ACKED_EXITING -> exit 0. A duplicate ack is ignored.
      child.proc.send({ type: "ack-complete", runId });
      try { child.proc.send({ type: "ack-complete", runId }); } catch {}
      expect(await child.exited).toBe(0);
      // B1: the child never writes/clears the parent ownership token.
      const tokenAfter = readOwnerToken(handle.sqlite);
      expect(tokenAfter?.runId).toBe("s3-run");
      expect(tokenAfter?.generation).toBe(1);
    } finally {
      try { child.proc.kill(); } catch {}
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("delayed ack within ACK_TIMEOUT exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s3-ack-delayed-"));
    const { dbPath, handle } = makeDb(dir);
    const child = spawnManual(makePipelineEntry(dir), dbPath);
    try {
      const runId = "s3-ack-delayed-run";
      await driveToTerminal(child, runId);
      await expectNotExited(child, 300);
      child.proc.send({ type: "ack-complete", runId });
      expect(await child.exited).toBe(0);
    } finally {
      try { child.proc.kill(); } catch {}
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("ack timeout -> FAILED_EXITING exit 1 (bounded)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s3-ack-timeout-"));
    const { dbPath, handle } = makeDb(dir);
    const child = spawnManual(makePipelineEntry(dir), dbPath);
    try {
      const terminal = await driveToTerminal(child, "s3-ack-timeout-run");
      expect(terminal.type).toBe("result");
      // Never ack: bounded ACK_TIMEOUT_MS (5s) -> protocol failure exit 1.
      expect(await child.exited).toBe(1);
    } finally {
      try { child.proc.kill(); } catch {}
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);

  test("shutdown during RUNNING does not exit; run completes after grant, then ack exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s3-shutdown-running-"));
    const { dbPath, handle } = makeDb(dir);
    const child = spawnManual(makePipelineEntry(dir), dbPath);
    try {
      const runId = "s3-shutdown-run";
      child.proc.send({
        type: "refresh", runId, provider: "UPSTOX", dbPath: child.dbPath,
        nowIso: NOW, intentKey: "s3-test", generation: 1
      });
      await waitForMessage(child, "ready");
      await waitForMessage(child, "txn-starting");
      // Shutdown while RUNNING (blocked awaiting grant): must not exit.
      child.proc.send({ type: "shutdown", runId });
      await expectNotExited(child, 400);
      // Grant arrives; pipeline completes despite earlier shutdown request.
      // (Shutdown requested controlled cancellation via abort+grant rejection
      // in the old behavior; B4 requires no exit and settlement via terminal.
      // The grant waiter may already have been rejected by shutdown handling,
      // in which case the terminal is cancelled/error — either way a terminal
      // must arrive and ack must exit cleanly.)
      child.proc.send({ type: "txn-granted", runId, generation: 1 });
      const terminal = await Promise.race([
        waitForMessage(child, "result", 10_000).catch(() => null),
        waitForMessage(child, "cancelled", 10_000).catch(() => null),
        waitForMessage(child, "error", 10_000).catch(() => null)
      ]);
      expect(terminal).not.toBeNull();
      child.proc.send({ type: "ack-complete", runId });
      expect(await child.exited).toBe(0);
    } finally {
      try { child.proc.kill(); } catch {}
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);
});

describe("S3/B4 single-terminal invariant", () => {
  test("duplicate refresh and invalid mid-run message emit no competing terminal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s3-single-terminal-"));
    const { dbPath, handle } = makeDb(dir);
    const child = spawnManual(makePipelineEntry(dir), dbPath);
    try {
      const runId = "s3-single-run";
      child.proc.send({
        type: "refresh", runId, provider: "UPSTOX", dbPath: child.dbPath,
        nowIso: NOW, intentKey: "s3-test", generation: 1
      });
      await waitForMessage(child, "ready");
      await waitForMessage(child, "txn-starting");
      // Duplicate refresh (same runId) while RUNNING: ignored, no terminal.
      child.proc.send({
        type: "refresh", runId, provider: "UPSTOX", dbPath: child.dbPath,
        nowIso: NOW, intentKey: "s3-test", generation: 1
      });
      // Invalid message mid-run: diagnostic only, no competing error terminal.
      child.proc.send({ type: "bogus-message", runId });
      await Bun.sleep(400);
      expect(child.messages.some((m) => m && m.type === "error")).toBe(false);
      await expectNotExited(child, 100);
      // Run still completes normally with exactly one terminal.
      child.proc.send({ type: "txn-granted", runId, generation: 1 });
      const terminal = await waitForMessage(child, "result");
      expect(terminal.type).toBe("result");
      child.proc.send({ type: "ack-complete", runId });
      expect(await child.exited).toBe(0);
      expect(child.messages.filter((m) => m && (m.type === "result" || m.type === "error" || m.type === "cancelled")).length).toBe(1);
    } finally {
      try { child.proc.kill(); } catch {}
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);
});

describe("S4/B7 child-side settlement reconciliation", () => {
  test("lost txn-settled send yields pinned UNOBSERVED_TXN_SETTLEMENT error terminal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-child-lost-"));
    const { dbPath, handle } = makeDb(dir);
    const entryPath = join(dir, "child-lost-settlement.ts");
    const fixtures = JSON.stringify({ upstox: upstoxRows });
    const source = `
import { installChildPipeline } from ${JSON.stringify(ADAPTER_URL)};
const FIXTURES = ${fixtures};
const fetchFn = async () => {
  const cs = new CompressionStream("gzip");
  const w = cs.writable.getWriter();
  void w.write(new TextEncoder().encode(JSON.stringify(FIXTURES.upstox)));
  void w.close();
  const gz = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  return new Response(gz, { headers: { "content-type": "application/json" } });
};
const send = (m) => {
  if (m && m.type === "txn-settled") throw new Error("ipc send lost");
  process.send(m);
};
installChildPipeline({ fetchFn, send });
`;
    writeFileSync(entryPath, source, "utf8");
    const child = spawnManual(entryPath, dbPath);
    try {
      const runId = "s4-child-lost-run";
      child.proc.send({
        type: "refresh", runId, provider: "UPSTOX", dbPath: child.dbPath,
        nowIso: NOW, intentKey: "s4-test", generation: 1
      });
      await waitForMessage(child, "ready");
      await waitForMessage(child, "txn-starting");
      child.proc.send({ type: "txn-granted", runId, generation: 1 });
      const terminal = await waitForMessage(child, "error");
      expect(terminal.code).toBe("UNOBSERVED_TXN_SETTLEMENT");
      // No result terminal claiming a settlement was ever sent.
      expect(child.messages.some((m) => m && m.type === "result")).toBe(false);
      child.proc.send({ type: "ack-complete", runId });
      expect(await child.exited).toBe(1);
    } finally {
      try { child.proc.kill(); } catch {}
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);
});

describe("S4/B7 pre-transaction failure after grant", () => {
  test("child evidences NOT_ATTEMPTED before PIPELINE_FAILED when failure occurs after grant but before txn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-pretax-"));
    const { dbPath, handle } = makeDb(dir);
    const entryPath = join(dir, "child-pretax-fail.ts");
    const fixtures = JSON.stringify({ upstox: upstoxRows });
    const source = `
import { installChildPipeline } from ${JSON.stringify(ADAPTER_URL)};
const FIXTURES = ${fixtures};
const fetchFn = async () => {
  const cs = new CompressionStream("gzip");
  const w = cs.writable.getWriter();
  void w.write(new TextEncoder().encode(JSON.stringify(FIXTURES.upstox)));
  void w.close();
  const gz = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  return new Response(gz, { headers: { "content-type": "application/json" } });
};
installChildPipeline({
  fetchFn,
  beforeTxn: () => { throw new Error("pre-tx boom"); }
});
`;
    writeFileSync(entryPath, source, "utf8");
    const child = spawnManual(entryPath, dbPath);
    try {
      const runId = "s4-pretax-run";
      child.proc.send({
        type: "refresh", runId, provider: "UPSTOX", dbPath: child.dbPath,
        nowIso: NOW, intentKey: "s4-test", generation: 1
      });
      await waitForMessage(child, "ready");
      await waitForMessage(child, "txn-starting");
      child.proc.send({ type: "txn-granted", runId, generation: 1 });
      // Positive no-attempt evidence must arrive before the error terminal,
      // so the manager does not fail closed as UNOBSERVED after the grant.
      const settled = await waitForMessage(child, "txn-settled");
      expect(settled.txnSettledOutcome).toBe("NOT_ATTEMPTED");
      const terminal = await waitForMessage(child, "error");
      expect(terminal.code).toBe("PIPELINE_FAILED");
      const settledIndex = child.messages.findIndex((m) => m && m.type === "txn-settled");
      const errorIndex = child.messages.findIndex((m) => m && m.type === "error");
      expect(settledIndex).toBeLessThan(errorIndex);
      child.proc.send({ type: "ack-complete", runId });
      expect(await child.exited).toBe(0);
    } finally {
      try { child.proc.kill(); } catch {}
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);
});

describe("S3/B5.3 manager ack sequence", () => {
  test("manager acks first valid terminal exactly once (never shutdown as substitute)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s3-manager-ack-"));
    const { dbPath, handle } = makeDb(dir);
    const ackCountPath = join(dir, "acks.txt");
    const entryPath = join(dir, "child-two-terminals.ts");
    const source = `
const dbPath = process.argv[2] ?? "";
const keepAlive = setInterval(() => {}, 1 << 30);
let acks = 0;
let runId = null;
const { writeFileSync } = await import("node:fs");
function finish() {
  writeFileSync(${JSON.stringify(ackCountPath)}, String(acks));
  process.exit(0);
}
process.on("message", (raw) => {
  const type = raw && raw.type;
  if (type === "refresh") {
    runId = raw.runId;
    process.send({ type: "ready", runId, pid: process.pid, dbPath, journalMode: "wal", sqliteVersion: process.versions.sqlite });
    const base = { type: "result", runId, counts: {}, applyAttempted: true, committed: true, txnSettledOutcome: "COMMITTED", pipelineSettledOutcome: "COMMITTED" };
    process.send({ ...base, status: "COMPLETED" });
    process.send({ ...base, status: "FAILED", error: "duplicate terminal" });
    return;
  }
  if (type === "ack-complete") { acks++; finish(); return; }
  if (type === "shutdown") { finish(); return; }
});
`;
    writeFileSync(entryPath, source, "utf8");
    const manager = new CatalogRefreshChildManager({
      dbPath, mode: "pipeline", childEntryPath: entryPath, cwd: REPO_ROOT,
      pipelineExitTimeoutMs: 5_000
    });
    try {
      const result = await manager.requestRefresh({
        runId: "s3-manager-run", provider: "UPSTOX", nowIso: NOW, intentKey: "s3-test", generation: 1
      });
      expect(result.ok).toBe(true);
      // First valid terminal wins.
      expect(result.terminal?.type).toBe("result");
      if (result.terminal?.type === "result") expect(result.terminal.status).toBe("COMPLETED");
      expect(existsSync(ackCountPath)).toBe(true);
      expect(readFileSync(ackCountPath, "utf8")).toBe("1");
    } finally {
      await manager.shutdown();
      closeDatabaseHandle(handle);
      await removeTempDirAsync(dir);
    }
  }, 20_000);
});

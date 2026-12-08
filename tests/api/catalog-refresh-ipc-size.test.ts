/**
 * Focused regression: schema-valid terminal `result` messages (including the
 * maximum allowed conflicts payload) must fit within the IPC transport bound and
 * be delivered by the child send seam, never silently dropped.
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_IPC_MESSAGE_BYTES,
  ipcMessageByteLength,
  isIpcMessageWithinLimit,
  parseChildMessage
} from "../../apps/api/src/catalog-refresh-ipc";
import { sendIpcMessage } from "../../apps/api/src/catalog-refresh-child-pipeline";

function maxConflictsResult() {
  return {
    type: "result" as const,
    runId: "run-max-conflicts",
    status: "COMPLETED_WITH_CONFLICTS",
    counts: { instrumentsUpserted: 1, mappingsUpserted: 1, conflicts: 64 },
    sourceVersion: "synthetic-source-version",
    conflicts: Array.from({ length: 64 }, (_, i) => `${"x".repeat(296)}${String(i).padStart(4, "0")}`),
    error: "y".repeat(300),
    generation: 7,
    applyAttempted: true,
    committed: true,
    txnSettledOutcome: "COMMITTED" as const,
    pipelineSettledOutcome: "COMMITTED" as const
  };
}

describe("catalog-refresh IPC size bound", () => {
  test("schema-valid max-conflicts result is within bound and delivered by child send seam", () => {
    const message = maxConflictsResult();

    // Schema-valid at the declared maximum.
    const parsed = parseChildMessage(message);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.message.type).toBe("result");
      if (parsed.message.type === "result") {
        expect(parsed.message.conflicts).toHaveLength(64);
        expect(parsed.message.conflicts?.every((c) => c.length === 300)).toBe(true);
      }
    }

    // Within the hard transport bound (this was the bug: 4096 dropped it).
    const bytes = ipcMessageByteLength(message);
    expect(bytes).toBeLessThanOrEqual(MAX_IPC_MESSAGE_BYTES);
    expect(isIpcMessageWithinLimit(message)).toBe(true);

    // Delivered by the real child send seam, not silently dropped.
    const originalSend = (process as unknown as { send?: unknown }).send;
    const sent: unknown[] = [];
    (process as unknown as { send: (msg: unknown) => boolean }).send = (msg: unknown) => {
      sent.push(msg);
      return true;
    };
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const delivered = sendIpcMessage(message);
      expect(delivered).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual(message);
      expect(errors).toHaveLength(0);
    } finally {
      console.error = originalError;
      if (originalSend === undefined) {
        delete (process as unknown as { send?: unknown }).send;
      } else {
        (process as unknown as { send: unknown }).send = originalSend;
      }
    }
  });

  test("oversized message is not silently dropped: emits bounded stderr diagnostic", () => {
    const oversized = { type: "result", runId: "r", status: "S", counts: {}, conflicts: ["z".repeat(300)] };
    // Force it over the bound synthetically by using an absurdly large field through a raw object.
    const tooBig = { type: "progress", runId: "r", phase: "INIT", detail: "x".repeat(MAX_IPC_MESSAGE_BYTES + 128) };

    const originalSend = (process as unknown as { send?: unknown }).send;
    const sent: unknown[] = [];
    (process as unknown as { send: (msg: unknown) => boolean }).send = (msg: unknown) => {
      sent.push(msg);
      return true;
    };
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      expect(ipcMessageByteLength(tooBig)).toBeGreaterThan(MAX_IPC_MESSAGE_BYTES);
      const delivered = sendIpcMessage(tooBig);
      expect(delivered).toBe(false);
      expect(sent).toHaveLength(0);
      expect(errors.length).toBeGreaterThan(0);
      const diagnostic = String(errors[0]?.[0] ?? "");
      expect(diagnostic).toContain("IPC message dropped:");
      expect(diagnostic).toContain("type=progress");
      expect(diagnostic).toContain("bytes=");
      expect(diagnostic).toContain(`limit=${MAX_IPC_MESSAGE_BYTES}`);
      expect(diagnostic).not.toContain("x".repeat(64)); // no message contents
    } finally {
      console.error = originalError;
      if (originalSend === undefined) {
        delete (process as unknown as { send?: unknown }).send;
      } else {
        (process as unknown as { send: unknown }).send = originalSend;
      }
    }

    // keep the small synthetic object referenced so it's clearly intentional
    expect(oversized.type).toBe("result");
  });
});

/**
 * G0-B/G0-D — refresh child pipeline adapter.
 *
 * Installs the child-side IPC handler and runs the complete download → parse →
 * validate → apply pipeline in THIS process on its own SQLite connection to the
 * same database file. All market-data parsing/validation/apply logic is reused
 * unchanged from `@markethub/market-core`; this module only owns the process
 * boundary: the child-owned `AbortController`, progress reporting, the
 * `txn-starting`/`txn-granted(generation)`/`txn-refused` handshake and the
 * structured terminal result. A parent `cancel` aborts the run and rejects any
 * pending grant waiter at once, so a run blocked in `AWAIT_TXN_GRANT` settles as
 * `cancelled` without waiting for the grant timeout.
 *
 * The child writes SQLite ONLY inside the atomic apply transaction: its
 * `CatalogSyncService` is constructed in child mode (diagnostic recorder
 * disabled), so no autocommit `recordSyncRun` happens on any failure path.
 * Terminal diagnostics are recorded by the parent after settlement.
 *
 * G0-D generation fence (plan §6.2 item 6): immediately after `BEGIN IMMEDIATE`
 * and BEFORE any catalog write, the current generation is read from `app_meta`
 * on THIS SAME connection and compared with the generation carried by
 * `txn-granted`. A mismatch rolls the transaction back with zero catalog writes
 * and a `FENCED` outcome. Because the check and all catalog writes share one
 * `BEGIN IMMEDIATE`, a recovering parent's generation bump cannot interleave
 * with an old child's transaction.
 *
 * Spawned as: [process.execPath, <absolute path to this file>, <resolved dbPath>]
 */
import { Database } from "bun:sqlite";
import type { AuthorizedMappingTransition } from "@markethub/contracts";
import {
  loadPendingMappingTransitions, loadTaxonomySnapshot, openDatabase, SqliteCatalogRepository,
  type DatabaseHandle, type MarketHubDb
} from "@markethub/database";
import {
  CatalogSyncService, createTaxonomyResolver,
  type TaxonomyResolver, type TaxonomySnapshot
} from "@markethub/market-core";
import type { CatalogRepository, CatalogRepositoryTx } from "../../../packages/market-core/src/types";
import {
  runProviderRefreshPipeline,
  type ProviderPipelineOutcome,
  type TxnSettledOutcome
} from "../../../packages/market-core/src/sync/refresh";
import type { MasterFetch } from "../../../packages/market-core/src/sync/refresh";
import { readGeneration } from "./catalog-write-ownership";
import {
  ACK_TIMEOUT_MS,
  MAX_IPC_MESSAGE_BYTES,
  ipcMessageByteLength,
  parseParentMessage,
  type ParentMessage
} from "./catalog-refresh-ipc";

/** Bounded wait for the parent's write-permit acknowledgement. */
const DEFAULT_GRANT_TIMEOUT_MS = 30_000;

export interface ChildPipelineOptions {
  /** Injectable for fixture-driven tests; production uses the global fetch. */
  fetchFn?: MasterFetch;
  /** Injectable for tests; production uses `process.send`. */
  send?: (message: unknown) => void;
  grantTimeoutMs?: number;
  /**
   * Stage 4 (WP4): taxonomy snapshot loader, called read-only on the
   * child's opened DB handle BEFORE download/parse. Production uses
   * `loadTaxonomySnapshot`; tests may inject a throwing loader to prove
   * load-failure degradation (no resolver, no evidence, ineligible run,
   * refresh still succeeds).
   */
  taxonomySnapshotLoader?: (db: MarketHubDb) => TaxonomySnapshot;
  /**
   * WP3: pending mapping-transition loader, called read-only on the child's
   * opened DB handle BEFORE download/parse (like the taxonomy snapshot).
   * Production uses `loadPendingMappingTransitions`: only reviewed
   * descriptor rows already recorded in `provider_mapping_transitions`
   * whose native identifier currently maps to the transition's old
   * canonical are returned. A loader failure aborts the refresh fail-closed
   * (corrupt transition evidence is never silently ignored).
   */
  pendingTransitionsLoader?: (db: MarketHubDb, provider: string) => AuthorizedMappingTransition[];
  // Deterministic expiry retirement (plan §9) needs no external file:
  // the pipeline attests verified-complete-master evidence itself after
  // download/decompress/parse + importer validation.
  /**
   * Test-only deterministic hook: awaited AFTER the grant is received but
   * BEFORE the atomic apply begins. Used by the fence-race test to hold an old
   * child at the transaction boundary while a new parent bumps the generation.
   */
  beforeTxn?: () => Promise<void> | void;
}

interface GrantWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** B4: exact pipeline-child states. Handshake child remains separate. */
type ChildState =
  | "IDLE_BEFORE_RUN"
  | "RUNNING"
  | "TERMINAL_SENT_AWAITING_ACK"
  | "ACKED_EXITING"
  | "FAILED_EXITING";

/** Internal signal: the in-transaction generation check failed. */
class FencedError extends Error {
  constructor(readonly expected: number, readonly actual: number) {
    super(`ownership generation mismatch: expected ${expected}, found ${actual}`);
    this.name = "FencedError";
  }
}

/** B6.2: fenced repository with a transaction-settlement barrier. */
export type FencedCatalogRepository = CatalogRepository & {
  waitForTxnSettled(): Promise<TxnSettledOutcome>;
  /**
   * Resolve pre-first-attempt waiters with `NOT_ATTEMPTED` (B6.3 retire case).
   * No-op for waiters while an attempt is in-flight or has settled — the latest
   * attempt's promise remains authoritative. S3 shutdown wiring calls this
   * before bounded barrier waits on exit paths.
   */
  retire(): void;
};

/** B6.1 options overload for {@link fenceRepository}. */
export interface FenceRepositoryOptions {
  getGrantedGeneration: () => number | null;
  onSettled: (outcome: TxnSettledOutcome) => void;
  onFence: (generation: number) => void;
  onTxnBegin?: () => void;
  onTxnEnd?: (outcome: TxnSettledOutcome) => void;
}

/**
 * Wrap the repository so the ownership generation is validated INSIDE the same
 * `BEGIN IMMEDIATE` as every catalog write. The check runs before `fn`, so a
 * mismatch throws before `createSyncRun`/upserts and the transaction rolls back
 * with zero catalog writes. All other repository methods are inherited from the
 * real `SqliteCatalogRepository` via the prototype chain.
 *
 * B6 lifecycle (S2): the legacy positional signature is preserved (its
 * `onSettled` accepts the legacy `"COMMITTED" | "ROLLED_BACK" | "FENCED"`
 * literal union — B6.4); the options overload adds `onTxnBegin`/`onTxnEnd`.
 * A monotonic attempt tracker backs `waitForTxnSettled()`: it follows the most
 * recently started attempt, resolves with that attempt's final outcome, and
 * never rejects for normal settlement outcomes. Before the first attempt it
 * resolves when the first attempt settles, or `NOT_ATTEMPTED` on `retire()`
 * (B6.3). `txnInFlight` is set conservatively before `base.transaction` and
 * cleared in `finally`; no shutdown/exit path may bypass the settlement
 * barrier. Settlement callbacks (`onFence`/`onTxnEnd`/`onSettled`) are
 * isolated: a throwing callback never masks the transaction result or strands
 * barrier waiters. A throwing `onTxnBegin` propagates with outcome `FAILED`
 * (no transaction was attempted).
 */
export function fenceRepository(
  base: CatalogRepository,
  sqlite: Database,
  getGrantedGeneration: () => number | null,
  onSettled: (outcome: "COMMITTED" | "ROLLED_BACK" | "FENCED") => void,
  onFence: (generation: number) => void
): FencedCatalogRepository;
export function fenceRepository(
  base: CatalogRepository,
  sqlite: Database,
  opts: FenceRepositoryOptions
): FencedCatalogRepository;
export function fenceRepository(
  base: CatalogRepository,
  sqlite: Database,
  getGrantedGenerationOrOpts: (() => number | null) | FenceRepositoryOptions,
  legacyOnSettled?: (outcome: "COMMITTED" | "ROLLED_BACK" | "FENCED") => void,
  legacyOnFence?: (generation: number) => void
): FencedCatalogRepository {
  const opts: FenceRepositoryOptions = typeof getGrantedGenerationOrOpts === "function"
    ? {
        getGrantedGeneration: getGrantedGenerationOrOpts,
        // The fence only ever emits COMMITTED/ROLLED_BACK/FENCED, so the legacy
        // narrow callback is safe; widen internally to TxnSettledOutcome.
        onSettled: (outcome) => {
          legacyOnSettled?.(outcome as "COMMITTED" | "ROLLED_BACK" | "FENCED");
        },
        onFence: legacyOnFence ?? (() => {})
      }
    : getGrantedGenerationOrOpts;

  let txnInFlight = false;
  let retired = false;
  let latestAttempt: {
    promise: Promise<TxnSettledOutcome>;
    resolve: (outcome: TxnSettledOutcome) => void;
  } | null = null;
  const preFirstWaiters: Array<(outcome: TxnSettledOutcome) => void> = [];

  const wrapped = Object.create(base) as CatalogRepository;
  Object.defineProperty(wrapped, "transaction", {
    configurable: false,
    writable: false,
    value: async <T>(fn: (tx: CatalogRepositoryTx) => Promise<T> | T): Promise<T> => {
      let resolveAttempt!: (outcome: TxnSettledOutcome) => void;
      const promise = new Promise<TxnSettledOutcome>((res) => { resolveAttempt = res; });
      latestAttempt = { promise, resolve: resolveAttempt };
      if (preFirstWaiters.length > 0) {
        const waiters = preFirstWaiters.splice(0, preFirstWaiters.length);
        void promise.then((outcome) => { for (const w of waiters) w(outcome); });
      }
      txnInFlight = true;
      let fencedThisTx = false;
      let txnAttempted = false;
      let outcome: TxnSettledOutcome = "ROLLED_BACK";
      try {
        opts.onTxnBegin?.();
        txnAttempted = true;
        const value = await base.transaction(async (tx) => {
          const granted = opts.getGrantedGeneration();
          const actual = readGeneration(sqlite);
          if (granted === null || actual !== granted) {
            fencedThisTx = true;
            try { opts.onFence(granted ?? -1); } catch { /* isolated: FencedError below is authoritative */ }
            throw new FencedError(granted ?? -1, actual);
          }
          return fn(tx);
        });
        outcome = "COMMITTED";
        return value;
      } catch (error) {
        outcome = fencedThisTx ? "FENCED" : (txnAttempted ? "ROLLED_BACK" : "FAILED");
        throw error;
      } finally {
        txnInFlight = false;
        // Resolve barrier waiters before user callbacks so a throwing callback
        // can never leave waitForTxnSettled() pending or rejected. Settlement
        // callbacks are isolated: they must never mask the transaction result.
        resolveAttempt(outcome);
        try { opts.onTxnEnd?.(outcome); } catch { /* isolated */ }
        try { opts.onSettled(outcome); } catch { /* isolated */ }
      }
    }
  });
  Object.defineProperty(wrapped, "waitForTxnSettled", {
    configurable: false,
    writable: false,
    value: (): Promise<TxnSettledOutcome> => {
      if (latestAttempt) return latestAttempt.promise;
      if (retired) return Promise.resolve("NOT_ATTEMPTED");
      return new Promise<TxnSettledOutcome>((res) => { preFirstWaiters.push(res); });
    }
  });
  Object.defineProperty(wrapped, "retire", {
    configurable: false,
    writable: false,
    value: (): void => {
      retired = true;
      // While an attempt is in-flight (or has settled) its promise is
      // authoritative and pre-first waiters cannot exist; only the
      // no-attempt case resolves here.
      if (txnInFlight || latestAttempt) return;
      const waiters = preFirstWaiters.splice(0, preFirstWaiters.length);
      for (const w of waiters) w("NOT_ATTEMPTED");
    }
  });
  return wrapped as FencedCatalogRepository;
}

/**
 * Default child IPC send seam. Returns true when the message was handed to
 * `process.send`, false when there is no IPC channel or the message exceeded
 * the hard size bound. Oversized messages are never silently dropped: a bounded,
 * control-character-free diagnostic is emitted to stderr (type + bytes only, no
 * message contents).
 */
export function sendIpcMessage(message: unknown): boolean {
  if (typeof process.send !== "function") return false;
  const bytes = ipcMessageByteLength(message);
  if (bytes > MAX_IPC_MESSAGE_BYTES) {
    const rawType =
      message && typeof message === "object" && "type" in message
        ? (message as { type?: unknown }).type
        : undefined;
    const type =
      typeof rawType === "string"
        ? rawType.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64)
        : "unknown";
    console.error(
      `IPC message dropped: type=${type} bytes=${Number.isFinite(bytes) ? bytes : "nonserializable"} limit=${MAX_IPC_MESSAGE_BYTES}`
    );
    return false;
  }
  process.send(message);
  return true;
}

/**
 * Install the child message handler. Must be called synchronously at module
 * startup so messages sent immediately after spawn are never dropped.
 */
export function installChildPipeline(options: ChildPipelineOptions = {}): void {
  const fetchFn: MasterFetch = options.fetchFn ?? ((input, init) => fetch(input, init));
  const send = options.send ?? sendIpcMessage;
  const grantTimeoutMs = options.grantTimeoutMs ?? DEFAULT_GRANT_TIMEOUT_MS;

  const argvDbPath = process.argv[2] ?? null;
  let handle: DatabaseHandle | null = null;
  let currentRunId: string | null = null;
  let controller: AbortController | null = null;
  let running = false;
  let refreshGeneration: number | null = null;
  let grantedGeneration: number | null = null;
  let fenced = false;
  const grantWaiters: GrantWaiter[] = [];
  let childState: ChildState = "IDLE_BEFORE_RUN";
  let ackWaiter: {
    runId: string;
    resolve: (acked: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  // Keep the event loop alive while the IPC channel is open. `process.exit`
  // below is authoritative, so this timer cannot outlive a clean shutdown.
  const keepAlive = setInterval(() => {}, 1 << 30);

  const exit = (code: number): never => {
    clearInterval(keepAlive);
    for (const waiter of grantWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("child exiting before txn grant"));
    }
    try { handle?.close(); } catch {}
    handle = null;
    process.exit(code);
  };

  /**
   * B4 single-terminal invariant: protocol faults are bounded stderr
   * diagnostics only (code + state, no message contents). They never emit a
   * competing error terminal — run terminals are sent exclusively by the
   * runRefresh/finishRun paths below.
   */
  const protocolDiagnostic = (code: string): void => {
    console.error(`child protocol diagnostic: code=${code} state=${childState}`);
  };
  let terminalSent = false;

  const resolveGrants = (): void => {
    for (const waiter of grantWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  };

  const rejectGrants = (reason: string): void => {
    for (const waiter of grantWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason.slice(0, 300)));
    }
  };

  /** B4/B5.2: wait for a valid ack-complete; bounded by ACK_TIMEOUT_MS. */
  const waitForAck = (runId: string): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (ackWaiter?.runId === runId) ackWaiter = null;
        resolve(false);
      }, ACK_TIMEOUT_MS);
      ackWaiter = { runId, resolve, timer };
    });

  /**
   * B4: after the single terminal is sent, wait in
   * TERMINAL_SENT_AWAITING_ACK. Valid ack -> ACKED_EXITING (exit with the
   * run's code); ack timeout -> FAILED_EXITING (exit 1, protocol failure).
   */
  const finishRun = async (
    runId: string, exitCode: number, repo?: FencedCatalogRepository | null
  ): Promise<never> => {
    terminalSent = true;
    childState = "TERMINAL_SENT_AWAITING_ACK";
    // Register the ack waiter synchronously, before any await: the parent may
    // ack immediately on terminal receipt, and an ack arriving before the
    // waiter exists would be dropped (then only the timeout would exit).
    const ackPromise = waitForAck(runId);
    // Yield once so the terminal IPC message is flushed before any exit; an
    // immediate process.exit() can drop the last write on the IPC channel.
    await Bun.sleep(10);
    const acked = await ackPromise;
    childState = acked ? "ACKED_EXITING" : "FAILED_EXITING";
    if (repo) {
      // B4/B6.3: never close the DB or exit bypassing the txn barrier. The
      // terminal is sent only after the pipeline returns (apply settled), so
      // this resolves immediately; retire() releases no-attempt waiters.
      repo.retire();
      await repo.waitForTxnSettled();
    }
    return exit(acked ? exitCode : 1);
  };

  const waitForGrant = (runId: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = grantWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) grantWaiters.splice(index, 1);
        reject(new Error("timed out waiting for txn-granted"));
      }, grantTimeoutMs);
      grantWaiters.push({ resolve, reject, timer });
      send({ type: "txn-starting", runId });
    });

  const runRefresh = async (message: Extract<ParentMessage, { type: "refresh" }>): Promise<void> => {
    if (running) {
      // Duplicate refresh: ignored (diagnostic only) so the active run keeps
      // its single-terminal invariant (B4).
      protocolDiagnostic("ALREADY_RUNNING");
      return;
    }
    running = true;
    childState = "RUNNING";
    terminalSent = false;
    currentRunId = message.runId;
    refreshGeneration = message.generation;
    grantedGeneration = null;
    fenced = false;
    // The parent passes the same resolved path in argv and in the message; a
    // mismatch means the two sides are not looking at the same file. Fatal
    // pre-terminal failure: single error terminal, FAILED_EXITING, controlled
    // exit (manager is still in the ready phase, so no ack wait applies).
    if (argvDbPath !== null && argvDbPath !== message.dbPath) {
      childState = "FAILED_EXITING";
      if (!terminalSent) {
        terminalSent = true;
        send({ type: "error", runId: message.runId, code: "DB_PATH_MISMATCH", message: "argv dbPath and refresh dbPath differ" });
      }
      exit(1);
    }
    controller = new AbortController();
    let repo: FencedCatalogRepository | null = null;
    let txnSettledSent = false;
    try {
      handle = openDatabase({ dbPath: message.dbPath, migrate: false });
      const journal = handle.sqlite.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
      const version = handle.sqlite.query("SELECT sqlite_version() AS version").get() as { version?: string } | null;
      send({
        type: "ready",
        runId: message.runId,
        pid: process.pid,
        dbPath: handle.path,
        journalMode: journal?.journal_mode ?? "unknown",
        sqliteVersion: version?.version ?? "unknown"
      });

      const baseRepo = new SqliteCatalogRepository(handle.db, handle.sqlite);
      // G0-D: validate the granted generation inside the same BEGIN IMMEDIATE
      // as every catalog write, before any write occurs.
      repo = fenceRepository(
        baseRepo,
        handle.sqlite,
        () => grantedGeneration,
        (outcome) => {
          // Track delivery: a swallowed/throwing send means the parent never
          // learns the settlement, so the terminal must report UNOBSERVED.
          try {
            send({
              type: "txn-settled",
              runId: message.runId,
              txnSettledOutcome: outcome,
              ...(grantedGeneration !== null ? { generation: grantedGeneration } : {})
            });
            txnSettledSent = true;
          } catch { /* keep txnSettledSent false */ }
        },
        () => { fenced = true; }
      );
      // Child-mode diagnostic bypass (plan §4.2 decision (a)): no autocommit
      // recordSyncRun outside the atomic apply transaction.
      const sync = new CatalogSyncService(repo, { disableDiagnosticRunRecording: true });

      // Stage 4 (WP4) refresh-process boundary: load the taxonomy snapshot
      // read-only on this child's opened DB handle BEFORE download/parse
      // and inject the in-memory resolver through the pipeline. The
      // importer itself gets no database access. On load failure the
      // refresh proceeds with no resolver, emits no evidence and reports
      // taxonomyIneligible=1 in the outcome counts (run recorded
      // ineligible) — taxonomy never fails the refresh.
      let taxonomyResolver: TaxonomyResolver | undefined;
      try {
        const loader = options.taxonomySnapshotLoader ?? ((db: MarketHubDb) => loadTaxonomySnapshot(db));
        taxonomyResolver = createTaxonomyResolver(loader(handle.db));
      } catch {
        taxonomyResolver = undefined;
        console.error("taxonomy snapshot load failed; refresh continues taxonomy-ineligible");
      }

      // WP3 refresh consumption: load pending reviewed transitions read-only
      // on this child's DB handle BEFORE download/parse and inject them
      // through the pipeline. Only descriptor rows already in
      // `provider_mapping_transitions` whose native identifier currently
      // maps to the old canonical are supplied — never inferred. A load
      // failure (corrupt evidence, ambiguous pending rows) aborts the
      // refresh fail-closed via the outer catch (PIPELINE_FAILED terminal);
      // the apply path additionally re-validates every target.
      let pendingTransitions: AuthorizedMappingTransition[] = [];
      try {
        const transitionsLoader = options.pendingTransitionsLoader ??
          ((db: MarketHubDb, provider: string) => loadPendingMappingTransitions(db, provider));
        pendingTransitions = transitionsLoader(handle.db, message.provider);
      } catch (error) {
        console.error(`pending mapping-transition load failed; refresh aborted fail-closed: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }

      const outcome: ProviderPipelineOutcome = await runProviderRefreshPipeline({
        provider: message.provider,
        nowIso: message.nowIso,
        fetchFn,
        sync,
        signal: controller.signal,
        runId: message.runId,
        ...(taxonomyResolver ? { taxonomyResolver } : {}),
        ...(pendingTransitions.length > 0 ? { transitions: pendingTransitions } : {}),
        onProgress: (phase) => send({ type: "progress", runId: message.runId, phase }),
        beforeApply: async () => {
          await waitForGrant(message.runId);
          if (options.beforeTxn) await options.beforeTxn();
        }
      });

      // B2.3/B7: reconcile the terminal with the transaction barrier. The
      // pipeline returned, so any attempt settled; retire() covers the
      // no-attempt case and the barrier never rejects.
      let barrierOutcome: TxnSettledOutcome | null = null;
      if (repo) {
        repo.retire();
        barrierOutcome = await repo.waitForTxnSettled();
      }
      const settlementLost = outcome.applyAttempted && (
        !txnSettledSent || barrierOutcome === "UNOBSERVED" || barrierOutcome === "NOT_ATTEMPTED"
      );
      if (!settlementLost && outcome.applyAttempted && barrierOutcome !== null) {
        // DB transaction outcome is authoritative (B2.3/B3).
        outcome.txnSettledOutcome = barrierOutcome;
        outcome.committed = barrierOutcome === "COMMITTED";
        outcome.pipelineSettledOutcome = barrierOutcome === "COMMITTED"
          ? "COMMITTED"
          : barrierOutcome === "FENCED" ? "FENCED" : "ROLLED_BACK";
      }

      // Positive no-attempt evidence: the parent fails closed as UNOBSERVED
      // after any grant unless settlement evidence arrives (B7).
      const sendNotAttemptedEvidence = (): void => {
        if (terminalSent) return;
        try {
          send({
            type: "txn-settled",
            runId: message.runId,
            txnSettledOutcome: "NOT_ATTEMPTED",
            ...(grantedGeneration !== null ? { generation: grantedGeneration } : {})
          });
        } catch { /* parent will fail closed as UNOBSERVED */ }
      };

      if (fenced) {
        // The in-transaction fence aborted with zero catalog writes. Report a
        // distinct FENCED terminal status so the parent never records a
        // successful refresh for a stale generation.
        send({
          type: "result",
          runId: message.runId,
          status: "FENCED",
          counts: {},
          error: "ownership generation mismatch; transaction aborted with zero writes",
          ...(grantedGeneration !== null ? { generation: grantedGeneration } : {}),
          applyAttempted: true,
          committed: false,
          txnSettledOutcome: "FENCED",
          pipelineSettledOutcome: "FENCED"
        });
      } else if (settlementLost) {
        // B7: the apply transaction was entered but its settlement never
        // reached the parent (lost IPC send / barrier evidence missing).
        // Fail closed: pinned error terminal; the parent marks UNKNOWN and
        // retains the durable token.
        if (!terminalSent) {
          terminalSent = true;
          send({
            type: "error",
            runId: message.runId,
            code: "UNOBSERVED_TXN_SETTLEMENT",
            message: "transaction settlement could not be confirmed"
          });
        }
      } else if (outcome.cancelled && !outcome.applyAttempted) {
        // Only true pre-apply cancellation uses the cancelled IPC terminal.
        // Post-apply abort carries settlement fields and must be reported as a
        // result so the parent does not synthesize pre-apply defaults (B2.3/B3).
        // Positively evidence the no-attempt settlement first: the parent
        // otherwise fails closed as UNOBSERVED after any grant (B7).
        sendNotAttemptedEvidence();
        send({ type: "cancelled", runId: message.runId, reason: "cancelled" });
      } else if (!outcome.applyAttempted && outcome.pipelineSettledOutcome === "FAILED_PRE_APPLY") {
        // B2.3: pre-apply failures use canonical error terminal (not result).
        // Evidence the no-attempt settlement first (same B7 rationale as the
        // cancelled branch): a failure after the grant but before the
        // transaction began must not be classified UNOBSERVED.
        sendNotAttemptedEvidence();
        send({
          type: "error",
          runId: message.runId,
          code: "PIPELINE_FAILED",
          message: outcome.error ?? "refresh failed before apply"
        });
      } else {
        send({
          type: "result",
          runId: message.runId,
          status: outcome.status,
          counts: outcome.counts,
          ...(outcome.sourceVersion ? { sourceVersion: outcome.sourceVersion } : {}),
          ...(outcome.conflicts ? { conflicts: outcome.conflicts } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(grantedGeneration !== null ? { generation: grantedGeneration } : {}),
          applyAttempted: outcome.applyAttempted,
          committed: outcome.committed,
          txnSettledOutcome: outcome.txnSettledOutcome,
          pipelineSettledOutcome: outcome.pipelineSettledOutcome
        });
      }
      // A lost settlement is a protocol failure: exit nonzero even if the
      // apply itself succeeded, so the parent never records success.
      await finishRun(message.runId, settlementLost ? 1 : 0, repo);
    } catch (error) {
      if (!terminalSent && currentRunId !== null) {
        terminalSent = true;
        send({
          type: "error", runId: currentRunId, code: "PIPELINE_FAILED",
          message: (error instanceof Error ? error.message : String(error)).slice(0, 300)
        });
      }
      if (childState === "RUNNING" && currentRunId !== null) {
        await finishRun(currentRunId, 1, repo);
      }
      exit(1);
    }
  };

  // Installed before any asynchronous work: messages sent immediately after
  // spawn must not be dropped.
  process.on("message", (raw: unknown) => {
    if (ipcMessageByteLength(raw) > MAX_IPC_MESSAGE_BYTES) {
      protocolDiagnostic("IPC_MESSAGE_TOO_LARGE");
      return;
    }
    const parsed = parseParentMessage(raw);
    if (!parsed.ok) {
      protocolDiagnostic("INVALID_MESSAGE");
      return;
    }
    const message: ParentMessage = parsed.message;
    if (currentRunId !== null && message.runId !== currentRunId) {
      // B5.2: a wrong-run ack is recorded as a protocol diagnostic (no state change).
      if (message.type === "ack-complete") protocolDiagnostic("ACK_WRONG_RUN");
      return;
    }

    switch (message.type) {
      case "refresh":
        void runRefresh(message);
        return;
      case "cancel":
        // B4: cancel is a no-op for an already-terminal run.
        if (childState === "TERMINAL_SENT_AWAITING_ACK" || childState === "ACKED_EXITING" || childState === "FAILED_EXITING") return;
        // Abort first so the pipeline's catch maps the rejected grant wait to
        // CANCELLED, then release any pending grant waiter immediately instead
        // of leaving it to expire at the (up to 30s) grant timeout.
        try { controller?.abort(); } catch {}
        rejectGrants(message.reason || "cancelled by parent");
        return;
      case "ack-complete": {
        // B5.2: only a valid ack for the awaiting run transitions state.
        // Wrong-run (filtered above), duplicate, and late acks are ignored.
        if (childState !== "TERMINAL_SENT_AWAITING_ACK" || ackWaiter === null || ackWaiter.runId !== message.runId) return;
        clearTimeout(ackWaiter.timer);
        const waiter = ackWaiter;
        ackWaiter = null;
        waiter.resolve(true);
        return;
      }
      case "txn-granted":
        // The grant generation is authoritative for the fence. A mismatch with
        // the dispatch generation is a protocol error: refuse to write at all.
        if (refreshGeneration !== null && message.generation !== refreshGeneration) {
          rejectGrants("txn-granted generation mismatch with refresh");
          return;
        }
        grantedGeneration = message.generation;
        resolveGrants();
        return;
      case "txn-refused":
        rejectGrants(message.reason);
        return;
      case "shutdown":
        // B4: pipeline child must not exit on shutdown during an active run.
        if (childState === "IDLE_BEFORE_RUN") return exit(0);
        if (childState === "RUNNING") {
          // Request controlled cancellation; settlement arrives via terminal.
          protocolDiagnostic("SHUTDOWN_DURING_RUNNING");
          try { controller?.abort(); } catch {}
          rejectGrants("shutdown requested");
          return;
        }
        if (childState === "TERMINAL_SENT_AWAITING_ACK") {
          // Recorded only: the child still waits for ack / ack timeout.
          protocolDiagnostic("SHUTDOWN_AWAITING_ACK");
          return;
        }
        return;
      case "ping":
        // The pipeline child does not implement the G0-A ping handshake; the
        // manager uses pipeline mode and waits for the terminal result instead.
        return;
      default:
        protocolDiagnostic("UNKNOWN_MESSAGE");
    }
  });
}

if (import.meta.main) installChildPipeline();

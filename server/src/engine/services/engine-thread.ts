/**
 * ENGINE THREAD — main side (§5.12 interim topology).
 *
 * Root cause this file fixes: the wasmoon engine ran on the server's
 * MAIN event-loop thread, and every module HTTP hop blocks its calling
 * thread inside `LoopbackHttpTransport.send()` (chunked `Atomics.wait`
 * — by design, for a blocked WORKER thread). One silent/slow origin
 * therefore froze the ENTIRE server for up to the 15 s hop timeout:
 * the Downloads page sat on "Loading jobs…" while a chapter's
 * GetPageNumber/GetImageURL dispatches hung, and /readyz stalled with
 * it (a lockup, not a crash — the loop resumed the moment the hop
 * timed out).
 *
 * `EngineThread` owns ONE persistent worker thread that hosts the real
 * engine (see engine-thread-worker.ts). The offloaded services below
 * keep the exact `ModuleInfoPort` / `ModuleDownloadHooks` contracts the
 * assembly and the download lane already consume, so the only
 * behavioral change is WHERE the blocking wait happens — a worker
 * thread, where it belongs.
 *
 * Marshaling discipline (per operation):
 * - registry rows, proxies, timeouts: plain config, re-read live from
 *   the main-thread closures (`modules()`, `proxyFor`) every op;
 * - §5.3 shared cookie jar: the worker READS the module jar from here
 *   when the op starts executing (`jar.read`), and the reply carries
 *   only the op's own changes (writes + deletions), applied to the real
 *   module-state jar in completion order through one serial chain that
 *   also answers the reads (persistence stays main-thread owned) —
 *   tla/EngineState F1/F2/F3/F7;
 * - engine log records: collected worker-side, forwarded to the real
 *   `logSink` after every op;
 * - `ApiError`s: serialized `{status, code, message}` and rehydrated
 *   main-side so the API envelope is byte-identical.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { HostLogRecord, NormalizedInfo } from '@fmd/contract';
import { ApiError } from '@fmd/contract';
import { CatalogFallbackError, type CatalogEntry } from '@fmd/contract';
import type { ModuleDownloadHooks } from './download-hooks.js';
import type { ModuleInfoPort, EngineInfoOptions } from './module-info.js';
import type {
  DirectoryWalkPort,
  DirectoryWalkRequest,
  EngineDirectoryWalkerOptions,
} from './directory-walk.js';
import { cancelWalkCell, createWalkCancelCell } from './walk-cancel.js';
import type {
  EngineLoginDriverOptions,
  ModuleLoginCredentials,
  ModuleLoginOutcome,
  ModuleLoginPort,
} from './account-session.js';
import type { CookieJarDelta } from '../shims/http-cookies.js';
import type { EngineDownloadOptions } from './download-hooks.js';
import type { TaskWriter } from './download-ports.js';
import type { ModuleRuntime } from './module-runtime.js';
import type { ModuleSharedState } from '../state/module-state.js';
import type { RootUrlProbeOutcome, SerializedAvailabilityOutcome } from './availability.js';
import type {
  JarDeltaNotice,
  JarReadReply,
  JarReadRequest,
  OpStartNotice,
  SerializedError,
  TaskSnapshot,
} from './engine-thread-worker.js';
import type { RegistrationRecord } from '../registry/capabilities.js';
import { moduleConnectionQueues, ownerIdFor, type ConnectionQueueCells } from '../state/connection-queue.js';
import { moduleBypassLeases, type BypassLeaseCells } from '../state/bypass-lease.js';
import { CausedError, type JobFailureCause } from './failure-cause.js';
import { DEFAULT_EVENT_DEADLINE_MS } from '../lua/worker-pool.js';

/**
 * Default per-op deadline for chapter ops (tla/EngineState F10), armed
 * when the op STARTS executing on the worker (never while it waits in
 * the worker's serial queue): one §5.2 event deadline (the watchdog
 * terminates the Lua call at 60 s, worker-pool.ts) plus the one hop
 * that may still be in flight when it fires (the transport's 120 s
 * `maxWaitMs` ceiling, http-transport.ts) plus a grace. Past it the
 * main side stops waiting: the op rejects with cause `engine`, its
 * chapter's cancel cell is flipped so the worker sends nothing more,
 * and its late reply (and stale cookie delta) is dropped.
 */
export const DEFAULT_CHAPTER_OP_DEADLINE_MS = DEFAULT_EVENT_DEADLINE_MS + 120_000 + 10_000;

/** Plain per-operation dependency payload (worker constructs the rest). */
export interface EngineThreadRequestDeps {
  readonly luaRoot: string;
  readonly modules: unknown;
  /** The module's MaxConnectionLimit queue cells (absent = no limit). */
  readonly connectionQueue?: ConnectionQueueCells;
  readonly allowedHosts: readonly string[];
  readonly ca?: readonly string[];
  readonly tlsVerify?: boolean;
  readonly egressAllow: readonly string[];
  readonly bypassUrl?: string;
  /** The module's anti-bot solve lease (story 48, EngineState F6); set with bypassUrl. */
  readonly bypassLease?: BypassLeaseCells;
  readonly proxy?: unknown;
  /** The operator's stored module options for the op (MODULE.GetOption). */
  readonly optionValues?: Readonly<Record<string, boolean | string | number>>;
}

/** The module jar an op reads and writes (absent = no shared state). */
export interface EngineThreadJarScope {
  readonly moduleId: string;
  readonly moduleState?: (moduleId: string) => Promise<ModuleSharedState>;
}

interface ThreadResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly error?: SerializedError;
  readonly info?: unknown;
  readonly sessionId?: string;
  readonly value?: unknown;
  readonly task?: TaskSnapshot;
  readonly jarDelta?: CookieJarDelta;
  readonly records?: readonly HostLogRecord[];
  readonly entries?: readonly CatalogEntry[];
  readonly login?: ModuleLoginOutcome;
  /** Site-availability outcomes marshaled home from the worker. */
  readonly availability?: readonly SerializedAvailabilityOutcome[];
  /** Raw probe outcome (availability.check op). */
  readonly probe?: { readonly resultCode: number; readonly resultString: string; readonly antiBot?: string };
  /** chapter.call: the typed cause behind the call (download-ports.ts). */
  readonly failureCause?: JobFailureCause;
  /** chapter.call: the last-hop failure in words (download-ports.ts). */
  readonly failureDetail?: string;
  /** ping: chapter sessions alive on the worker (diagnostics/tests). */
  readonly sessions?: number;
}

/** Per-call options (F10). */
export interface EngineCallOptions {
  /**
   * Deadline (ms) armed when the worker STARTS the op; past it the call
   * rejects with a `CausedError` (cause `engine`) and `onDeadline` runs.
   */
  readonly deadlineMs?: number;
  /** Invoked once when the deadline fires (e.g. flip a cancel cell). */
  readonly onDeadline?: () => void;
}

/** Worker bootstrap: resolve-shim .js→.ts (source runs), then load the
 * worker module. Kept as an eval script exactly like the transport /
 * sidecar workers — no build-path coupling for the worker file itself. */
const ENGINE_WORKER_BOOTSTRAP = `
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  // Type-stripping runs .ts directly on node >= 23.6, but the TS sources
  // import siblings with .js suffixes (NodeNext convention) — remap the
  // missing ones so the SOURCE tree is loadable (vitest / dev); compiled
  // dist paths resolve natively and never hit the fallback.
  const mod = await import('node:module');
  if (typeof mod.registerHooks === 'function') {
    mod.registerHooks({
      resolve(specifier, context, nextResolve) {
        try {
          return nextResolve(specifier, context);
        } catch (error) {
          if (typeof specifier === 'string' && specifier.endsWith('.js')) {
            return nextResolve(specifier.slice(0, -3) + '.ts', context);
          }
          throw error;
        }
      },
    });
  }
  const entry = await import(workerData.workerModule);
  entry.startEngineWorkerThread(parentPort);
})().catch((error) => {
  console.error('[engine-thread] bootstrap failed:', error);
  process.exit(1);
});
`;

function resolveWorkerModuleUrl(): string {
  const compiled = new URL('./engine-thread-worker.js', import.meta.url);
  if (existsSync(fileURLToPath(compiled))) {
    return compiled.href;
  }
  // Repo-layout build fallback: running from server/src (vitest) with a
  // compiled server/dist tree present. The SOURCE tree cannot load in a
  // raw worker under node type-stripping (parameter properties are
  // emit-only syntax), so the compiled sibling is the faithful stand-in
  // — same sources, built by `tsc -b` (the dev/preview flow builds
  // before running anyway).
  const self = import.meta.url;
  const srcAt = self.indexOf('/src/');
  if (srcAt !== -1 && self.indexOf('/dist/src/') === -1) {
    const distWorker = new URL(
      './engine-thread-worker.js',
      `${self.slice(0, srcAt)}/dist/src/engine/services/engine-thread.js`,
    );
    if (existsSync(fileURLToPath(distWorker))) {
      return distWorker.href;
    }
  }
  return new URL('./engine-thread-worker.ts', import.meta.url).href;
}

/** Rehydrate a worker-side failure into the same throwable shape the
 * in-process services raised (`ApiError` envelope preserved). */
function rehydrateError(error: SerializedError): Error {
  const rehydrated = error.api !== undefined
    ? new ApiError(error.api.status, error.api.code as ApiError['code'], error.api.message, error.api.details)
    : error.catalogFallback !== undefined
      ? new CatalogFallbackError(error.catalogFallback.kind, error.message)
      : new Error(error.message);
  // The typed cause set at the source survives the thread boundary.
  return error.failureCause !== undefined
    ? Object.assign(rehydrated, { failureCause: error.failureCause })
    : rehydrated;
}

/**
 * The ONE main-side serial chain every module-jar read and every delta
 * apply goes through — shared by every engine thread of the process
 * (the interactive thread and the walk thread). Worker messages reach
 * the main loop in arrival order and each is appended here
 * synchronously, so deltas land in COMPLETION order across threads and
 * a read always sees every delta that arrived before it, whichever
 * thread produced it (tla/EngineState F1/F2/F3/F7 across workers).
 */
export class EngineJarLedger {
  private chain: Promise<void> = Promise.resolve();

  /** Append one step (never rejects the chain). */
  public enqueue(step: () => Promise<void>): void {
    this.chain = this.chain.then(step).catch((): void => undefined);
  }

  /** Resolves once every step appended so far has run (tests). */
  public settled(): Promise<void> {
    return this.chain;
  }
}

export class EngineThread {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (response: ThreadResponse) => void;
    reject: (cause: Error) => void;
    readonly jar: EngineThreadJarScope | undefined;
    readonly op: string;
    readonly call: EngineCallOptions | undefined;
    timer?: NodeJS.Timeout;
  }>();
  /** The serial jar chain (shared with every sibling thread). */
  private readonly ledger: EngineJarLedger;
  private disposed = false;
  private idleTimer: NodeJS.Timeout | undefined;
  /** Worker spawns so far (observability/tests: idle retirement). */
  private spawnCount = 0;

  public readonly options: {
    readonly allowedHosts: readonly string[];
    readonly egressAllow: readonly string[];
    readonly ca?: readonly string[];
    readonly tlsVerify?: boolean;
    readonly bypassUrl?: string;
    readonly workerModuleUrl?: string;
    /** Shared jar chain (siblings over the same module jars MUST share
     * one); absent = a private chain. */
    readonly jarLedger?: EngineJarLedger;
    /**
     * Retire the worker after this long with no op in flight (its
     * wasmoon heap and isolate are freed; the next op respawns it).
     * Only for threads holding no state across ops — never the
     * interactive thread, whose chapter sessions live worker-side.
     * Absent = the worker lives until dispose.
     */
    readonly idleRetireMs?: number;
    /** Worker thread name (diagnostics). */
    readonly name?: string;
  };

  public constructor(options: EngineThread['options']) {
    this.options = options;
    this.ledger = options.jarLedger ?? new EngineJarLedger();
  }

  /** True while a worker is alive (idle retirement observability). */
  public get running(): boolean {
    return this.worker !== null;
  }

  /** How many workers this thread has spawned (respawn observability). */
  public get spawns(): number {
    return this.spawnCount;
  }

  /** Ops posted and not yet answered. */
  public get inFlight(): number {
    return this.pending.size;
  }

  /**
   * Fire one RPC op; the worker answers with a single response. `jar`
   * names the module jar the op may read (at execution) and change —
   * its delta is applied before the returned promise resolves.
   */
  public call(
    op: string,
    payload: Record<string, unknown> = {},
    jar?: EngineThreadJarScope,
    options?: EngineCallOptions,
  ): Promise<ThreadResponse> {
    if (this.disposed) {
      return Promise.reject(new CausedError('engine thread disposed', 'engine'));
    }
    const worker = this.ensureWorker();
    this.clearIdle();
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<ThreadResponse>((resolve, reject): void => {
      this.pending.set(id, { resolve, reject, jar, op, call: options });
      worker.postMessage({ id, op, ...payload });
    });
  }

  /** The worker started op `opId`: arm its deadline now (F10). */
  private onOpStart(opId: number): void {
    const entry = this.pending.get(opId);
    const deadlineMs = entry?.call?.deadlineMs;
    if (entry === undefined || deadlineMs === undefined || deadlineMs <= 0) {
      return;
    }
    entry.timer = setTimeout((): void => {
      if (this.pending.get(opId) !== entry) {
        return;
      }
      this.pending.delete(opId);
      this.armIdle();
      try {
        entry.call?.onDeadline?.();
      } finally {
        entry.reject(new CausedError(
          `engine op ${entry.op} exceeded its ${String(deadlineMs)} ms deadline — abandoned (the worker stops at its next request boundary)`,
          'engine',
        ));
      }
    }, deadlineMs);
    entry.timer.unref();
  }

  private onJar(step: () => Promise<void>): void {
    this.ledger.enqueue(step);
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** Arm idle retirement once nothing is in flight. */
  private armIdle(): void {
    const idleMs = this.options.idleRetireMs;
    if (idleMs === undefined || this.pending.size > 0 || this.worker === null || this.disposed) {
      return;
    }
    this.clearIdle();
    const worker = this.worker;
    this.idleTimer = setTimeout((): void => {
      this.idleTimer = undefined;
      if (this.worker === worker && this.pending.size === 0) {
        this.worker = null;
        void worker.terminate();
      }
    }, idleMs);
    this.idleTimer.unref();
  }

  /** Answer a worker `jar.read` with the module jar as of NOW. */
  private serveJarRead(worker: Worker, request: JarReadRequest): void {
    const scope = this.pending.get(request.opId)?.jar;
    this.onJar(async (): Promise<void> => {
      let cookies: ReadonlyArray<readonly [string, string]> = [];
      try {
        if (scope?.moduleState !== undefined) {
          const state = await scope.moduleState(scope.moduleId);
          cookies = Object.entries(state.cookies.snapshotSync().entries);
        }
      } finally {
        worker.postMessage({ kind: 'jar', reqId: request.reqId, cookies } satisfies JarReadReply);
      }
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.clearIdle();
    for (const [, entry] of this.pending) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      entry.reject(new CausedError('engine thread disposed', 'engine'));
    }
    this.pending.clear();
    if (this.worker !== null) {
      void this.worker.terminate();
      this.worker = null;
    }
  }

  private ensureWorker(): Worker {
    if (this.worker !== null) {
      return this.worker;
    }
    this.spawnCount += 1;
    const worker = new Worker(ENGINE_WORKER_BOOTSTRAP, {
      eval: true,
      ...(this.options.name !== undefined ? { name: this.options.name } : {}),
      workerData: {
        workerModule: this.options.workerModuleUrl ?? resolveWorkerModuleUrl(),
      },
    });
    // Captured NOW: `worker.threadId` reads -1 once the worker has exited,
    // and the exit handler needs it to reclaim the worker's slots.
    const connectionOwner = ownerIdFor(worker.threadId);
    worker.on('message', (message: ThreadResponse | JarReadRequest | JarDeltaNotice | OpStartNotice): void => {
      if ('kind' in message && message.kind === 'jar.read') {
        this.serveJarRead(worker, message);
        return;
      }
      if ('kind' in message && message.kind === 'op.start') {
        this.onOpStart(message.opId);
        return;
      }
      if ('kind' in message && message.kind === 'jar.delta') {
        // A walk's changes so far, shipped before it gives its turn away.
        const scope = this.pending.get(message.opId)?.jar;
        this.onJar((): Promise<void> => applyJarDelta(scope, message.delta));
        return;
      }
      const response = message as ThreadResponse;
      const entry = this.pending.get(response.id);
      if (entry === undefined) {
        return;
      }
      this.pending.delete(response.id);
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      this.armIdle();
      this.onJar(async (): Promise<void> => {
        try {
          await applyJarDelta(entry.jar, response.jarDelta);
        } finally {
          entry.resolve(response);
        }
      });
    });
    // Resilience (the transport-worker pattern): a dead worker fails
    // its pending RPCs and is FORGOTTEN — the next op respawns fresh.
    const failAll = (why: string): void => {
      // A worker retired idle (story 18) is already forgotten and had
      // nothing pending; its late exit must not fail the ops of the
      // worker spawned since.
      // A worker that died mid-request never released its module
      // connection slots (MaxConnectionLimit) — reclaim them, or the
      // module's limit shrinks for the rest of the process lifetime.
      moduleConnectionQueues.releaseOwner(connectionOwner);
      // ...and the same for an anti-bot solve lease it held (story 48).
      moduleBypassLeases.releaseOwner(connectionOwner);
      if (this.worker !== worker) {
        return;
      }
      for (const [, entry] of this.pending) {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
        }
        entry.reject(new CausedError(`engine thread died: ${why}`, 'engine'));
      }
      this.pending.clear();
      this.worker = null;
      this.clearIdle();
    };
    worker.on('error', (error: Error): void => {
      failAll(error.message);
    });
    // Any exit fails the pending RPCs — exit code 0 included (F9: a
    // clean exit used to leave every awaiting op hanging forever).
    worker.on('exit', (code: number): void => {
      failAll(`exit code ${String(code)}`);
    });
    this.worker = worker;
    return worker;
  }
}

// ─────────────────────────────────────────────────────────────────────
// Offloaded services (the ModuleRuntime seams the assembly consumes)
// ─────────────────────────────────────────────────────────────────────

function forwardRecords(
  logSink: ((record: HostLogRecord) => void) | undefined,
  records: readonly HostLogRecord[] | undefined,
): void {
  if (logSink === undefined || records === undefined) {
    return;
  }
  for (const record of records) {
    logSink(record);
  }
}

/** Apply one completed op's own cookie changes to the shared jar. */
async function applyJarDelta(
  scope: EngineThreadJarScope | undefined,
  delta: CookieJarDelta | undefined,
): Promise<void> {
  if (scope?.moduleState === undefined || delta === undefined) {
    return;
  }
  if (delta.set.length === 0 && delta.removed.length === 0) {
    return;
  }
  const state = await scope.moduleState(scope.moduleId);
  state.cookies.applyDelta(delta);
  await state.persist();
}

type ThreadOptions = {
  readonly allowedHosts: readonly string[];
  readonly egressAllow: readonly string[];
  readonly ca?: readonly string[];
  readonly tlsVerify?: boolean;
  readonly bypassUrl?: string;
};

/** The plain per-op dependency payload. */
function requestDeps(
  options: {
    readonly luaRoot: string;
    readonly modules: () => unknown;
    readonly proxyFor?: (moduleId: string) => unknown;
    readonly optionValuesFor?: (moduleId: string) => Readonly<Record<string, boolean | string | number>> | undefined;
  },
  threadOptions: ThreadOptions,
  moduleId: string,
): EngineThreadRequestDeps {
  const optionValues = options.optionValuesFor?.(moduleId);
  return {
    luaRoot: options.luaRoot,
    modules: options.modules(),
    allowedHosts: threadOptions.allowedHosts,
    ...(threadOptions.ca !== undefined ? { ca: threadOptions.ca } : {}),
    ...(threadOptions.tlsVerify !== undefined ? { tlsVerify: threadOptions.tlsVerify } : {}),
    egressAllow: threadOptions.egressAllow,
    ...(threadOptions.bypassUrl !== undefined
      ? { bypassUrl: threadOptions.bypassUrl, bypassLease: moduleBypassLeases.cellsFor(moduleId) }
      : {}),
    ...(options.proxyFor !== undefined ? { proxy: options.proxyFor(moduleId) ?? null } : {}),
    ...(optionValues !== undefined ? { optionValues: { ...optionValues } } : {}),
    ...connectionQueueFor(options.modules, moduleId),
  };
}

/**
 * The module's MaxConnectionLimit queue for this op (F11): the shared
 * cells ride the op, so every hop the worker makes for the module takes
 * a slot of the SAME queue the main-side image downloads use.
 */
function connectionQueueFor(
  modules: () => unknown,
  moduleId: string,
): { readonly connectionQueue?: ConnectionQueueCells } {
  const rows = modules();
  if (!Array.isArray(rows)) {
    return {};
  }
  const registration = (rows as readonly RegistrationRecord[]).find((m): boolean => m.id === moduleId);
  const cells = moduleConnectionQueues.cellsFor(moduleId, registration?.maxConnectionLimit);
  return cells !== undefined ? { connectionQueue: cells } : {};
}

function jarScope(
  moduleId: string,
  moduleState: ((moduleId: string) => Promise<ModuleSharedState>) | undefined,
): EngineThreadJarScope {
  return { moduleId, ...(moduleState !== undefined ? { moduleState } : {}) };
}

/** Marshal worker-collected availability outcomes into the REAL
 * main-side sink (fire-and-forget by contract; never throws). */
function forwardAvailability(
  sink: ((moduleId: string, outcome: import('./availability.js').SiteAvailabilityOutcome) => void) | undefined,
  outcomes: readonly SerializedAvailabilityOutcome[] | undefined,
): void {
  if (sink === undefined || outcomes === undefined) {
    return;
  }
  for (const outcome of outcomes) {
    try {
      sink(outcome.moduleId, {
        verdict: outcome.verdict,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      });
    } catch {
      // fire-and-forget by contract
    }
  }
}

/** The §5.8 info port, executed on the engine thread. */
export class OffloadedInfoService implements ModuleInfoPort {
  public constructor(
    private readonly options: EngineInfoOptions,
    private readonly thread: EngineThread,
    private readonly threadOptions: ThreadOptions,
  ) {}

  public async getInfo(moduleId: string, url: string): Promise<NormalizedInfo> {
    const response = await this.thread.call(
      'info.get',
      { moduleId, url, deps: requestDeps(this.options, this.threadOptions, moduleId) },
      jarScope(moduleId, this.options.moduleState),
    );
    forwardRecords(this.options.logSink, response.records);
    forwardAvailability(this.options.availabilitySink, response.availability);
    if (!response.ok) {
      throw rehydrateError(
        response.error ?? { message: 'engine thread: info.get failed without an error envelope' },
      );
    }
    return response.info as never;
  }

  public async dispose(): Promise<void> {
    // The thread is process-owned (assembly drain disposes it).
  }
}

function snapshotWriter(task: TaskWriter): TaskSnapshot {
  return {
    pageLinks: [...task.pageLinks],
    pageContainerLinks: [...task.pageContainerLinks],
    fileNames: [...task.fileNames],
    pageNumber: task.pageNumber,
    link: task.link,
  };
}

function applyWriter(task: TaskWriter, snapshot: TaskSnapshot | undefined): void {
  if (snapshot === undefined) {
    return;
  }
  task.pageLinks.length = 0;
  task.pageLinks.push(...snapshot.pageLinks);
  task.pageContainerLinks.length = 0;
  task.pageContainerLinks.push(...snapshot.pageContainerLinks);
  task.fileNames.length = 0;
  task.fileNames.push(...snapshot.fileNames);
  task.pageNumber = snapshot.pageNumber;
}

/** One chapter's §5.2 hooks, executed on the engine thread (the
 * dispatcher/engine/shims live worker-side for the chapter's lifetime). */
class OffloadedDownloadHooks implements ModuleDownloadHooks {
  private sessionId: string | undefined;
  private lastCause: JobFailureCause | undefined;
  private lastDetail: string | undefined;
  private cancelledWhy: string | undefined;

  public constructor(
    sessionId: string | undefined,
    private readonly moduleId: string,
    private readonly options: EngineDownloadOptions,
    private readonly thread: EngineThread,
    /** F10: shared with the worker-side session (main flips it). */
    private readonly cancelCell: Int32Array,
    private readonly deadlineMs: number,
  ) {
    this.sessionId = sessionId;
  }

  public static async create(
    moduleId: string,
    options: EngineDownloadOptions,
    thread: EngineThread,
    threadOptions: ThreadOptions,
    deadlineMs: number,
  ): Promise<OffloadedDownloadHooks> {
    const cancelCell = createWalkCancelCell();
    const response = await thread.call(
      'chapter.create',
      { moduleId, deps: requestDeps(options, threadOptions, moduleId), cancelCell },
      jarScope(moduleId, options.moduleState),
      { deadlineMs, onDeadline: (): void => { cancelWalkCell(cancelCell); } },
    );
    forwardRecords(options.logSink, response.records);
    forwardAvailability(options.availabilitySink, response.availability);
    if (!response.ok) {
      throw rehydrateError(
        response.error ?? { message: 'engine thread: chapter.create failed without an error envelope' },
      );
    }
    return new OffloadedDownloadHooks(response.sessionId, moduleId, options, thread, cancelCell, deadlineMs);
  }

  /**
   * §4 cancel INTO the worker (tla/EngineState F10): flip the shared
   * cell. The worker's chapter abort handle reads it at every request,
   * retry, redirect and connection-slot wait, so the in-flight call
   * sends nothing more once its current hop returns; calls still queued
   * on the worker never run, and later calls are refused here without
   * a round trip.
   */
  public cancel(reason?: string): void {
    this.cancelledWhy ??= reason ?? 'cancelled';
    cancelWalkCell(this.cancelCell);
  }

  public lastFailureCause(): JobFailureCause | undefined {
    return this.lastCause;
  }

  public lastFailureDetail(): string | undefined {
    return this.lastDetail;
  }

  public async taskStart(task: TaskWriter): Promise<boolean> {
    const value = await this.call('taskStart', task, {});
    return value === true;
  }

  public async getPageNumber(task: TaskWriter, url: string): Promise<boolean> {
    const value = await this.call('getPageNumber', task, { url });
    return value === true;
  }

  public async getImageURL(task: TaskWriter, workId: number, url: string): Promise<boolean> {
    const value = await this.call('getImageURL', task, { url, workId });
    return value === true;
  }

  public async beforeDownloadImage(
    workId: number,
    url: string,
  ): Promise<{ url?: string; headers?: Record<string, string> } | undefined> {
    return this.call('beforeDownloadImage', undefined, { url, workId }) as
      Promise<{ url?: string; headers?: Record<string, string> } | undefined>;
  }

  public async dispose(): Promise<void> {
    if (this.sessionId === undefined) {
      return;
    }
    const sessionId = this.sessionId;
    this.sessionId = undefined;
    const response = await this.thread.call(
      'chapter.dispose',
      { sessionId },
      jarScope(this.moduleId, this.options.moduleState),
    );
    forwardRecords(this.options.logSink, response.records);
    if (!response.ok) {
      throw rehydrateError(
        response.error ?? { message: 'engine thread: chapter.dispose failed without an error envelope' },
      );
    }
  }

  private async call(
    method: 'taskStart' | 'getPageNumber' | 'getImageURL' | 'beforeDownloadImage',
    task: TaskWriter | undefined,
    args: { readonly url?: string; readonly workId?: number },
  ): Promise<unknown> {
    if (this.sessionId === undefined) {
      throw new CausedError('engine thread: chapter session already disposed', 'engine');
    }
    if (this.cancelledWhy !== undefined) {
      throw new CausedError(`${method} not run: chapter ${this.cancelledWhy}`, 'engine');
    }
    this.lastCause = undefined;
    this.lastDetail = undefined;
    const response = await this.thread.call(
      'chapter.call',
      {
        sessionId: this.sessionId,
        method,
        ...(task !== undefined ? { task: snapshotWriter(task) } : {}),
        args,
      },
      jarScope(this.moduleId, this.options.moduleState),
      {
        deadlineMs: this.deadlineMs,
        // A call past its deadline: stop the worker at its next request
        // boundary — the chapter is failing anyway, nothing more may go out.
        onDeadline: (): void => { this.cancel('op deadline exceeded'); },
      },
    );
    this.lastCause = response.failureCause;
    this.lastDetail = response.failureDetail;
    if (task !== undefined) {
      applyWriter(task, response.task);
    }
    forwardRecords(this.options.logSink, response.records);
    forwardAvailability(this.options.availabilitySink, response.availability);
    if (!response.ok) {
      throw rehydrateError(
        response.error ?? { message: `engine thread: ${method} failed without an error envelope` },
      );
    }
    return response.value;
  }
}

/**
 * The §6.8 live-scrape walker, executed on the engine thread (F5): a
 * walk is GetDirectoryPageNumber + one synchronous GetNameAndLink hop
 * per page (up to MAX_DIRECTORY_PAGES × the hop budget, plus a possible
 * anti-bot solve) — on the main thread that froze the API, WS, health
 * probes and the download lane's worker replies for the whole walk.
 */
class OffloadedDirectoryWalker implements DirectoryWalkPort {
  public constructor(
    private readonly options: EngineDirectoryWalkerOptions,
    private readonly thread: EngineThread,
    private readonly threadOptions: ThreadOptions,
  ) {}

  public async walk(moduleId: string, request: DirectoryWalkRequest = {}): Promise<readonly CatalogEntry[]> {
    const signal = request.signal;
    if (signal?.aborted === true) {
      throw new CatalogFallbackError('walk_cancelled', 'live directory walk cancelled before it started');
    }
    const hostGate = this.options.hostGate?.describe?.();
    // The worker is blocked in a synchronous hop most of the walk, so
    // the cancel travels through shared memory, not a message.
    const cancelCell = createWalkCancelCell();
    const onAbort = (): void => {
      cancelWalkCell(cancelCell);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let response: ThreadResponse;
    try {
      response = await this.thread.call(
        'directory.walk',
        {
          moduleId,
          deps: requestDeps(this.options, this.threadOptions, moduleId),
          ...(hostGate !== undefined ? { hostGate } : {}),
          cancelCell,
        },
        jarScope(moduleId, this.options.moduleState),
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    forwardRecords(this.options.logSink, response.records);
    forwardAvailability(this.options.availabilitySink, response.availability);
    if (!response.ok) {
      throw rehydrateError(
        response.error ?? { message: 'engine thread: directory.walk failed without an error envelope' },
      );
    }
    return response.entries ?? [];
  }
}

/**
 * The §8.6 OnLogin session, executed on the engine thread (F5) over the
 * module's shared jar (F4): the session cookies the site sets during
 * OnLogin are applied to the jar every later info/download op reads.
 */
class OffloadedLoginSession implements ModuleLoginPort {
  public constructor(
    private readonly options: EngineLoginDriverOptions,
    private readonly thread: EngineThread,
    private readonly threadOptions: ThreadOptions,
  ) {}

  public async login(moduleId: string, credentials: ModuleLoginCredentials): Promise<ModuleLoginOutcome> {
    const response = await this.thread.call(
      'account.login',
      {
        moduleId,
        credentials: {
          enabled: credentials.enabled,
          username: credentials.username,
          password: credentials.password,
        },
        deps: requestDeps(this.options, this.threadOptions, moduleId),
      },
      jarScope(moduleId, this.options.moduleState),
    );
    forwardRecords(this.options.logSink, response.records);
    if (!response.ok || response.login === undefined) {
      throw rehydrateError(
        response.error ?? { message: 'engine thread: account.login failed without an error envelope' },
      );
    }
    return response.login;
  }

  public async dispose(): Promise<void> {
    // Engines are created and disposed per login on the worker.
  }
}

// ─────────────────────────────────────────────────────────────────────
// Manual site-availability probe (Settings registry Check)
// ─────────────────────────────────────────────────────────────────────

/**
 * Run the module RootURL probe ON the engine thread (the worker's
 * `availability.check` op): the worker's cached §5.4 transport does the
 * blocking hop, so a dead origin (15 s budget) never stalls the main
 * event loop. Returns the RAW outcome — classification + record write
 * stay in the main-side SiteAvailabilityService (one seam).
 */
export async function probeOnEngineThread(
  thread: EngineThread,
  deps: EngineThreadRequestDeps,
  moduleId: string,
): Promise<RootUrlProbeOutcome> {
  const response = await thread.call('availability.check', { moduleId, deps });
  if (!response.ok) {
    throw rehydrateError(
      response.error ?? { message: 'engine thread: availability.check failed without an error envelope' },
    );
  }
  if (response.probe === undefined) {
    throw new Error('engine thread: availability.check returned no probe outcome');
  }
  return response.probe;
}

/**
 * Wrap a substrate so every seam that makes module HTTP — info,
 * download hooks, the live-scrape directory walker and login sessions —
 * executes on an engine thread (DESIGN-NORTHSTAR §3: the main loop
 * never blocks on module I/O). The host factory and the registry sweep
 * stay on the calling thread: the sweep runs module Init only and gets
 * no transport (CPU, no network).
 *
 * Topology (story 18): `thread` is the INTERACTIVE engine thread — info,
 * chapter sessions (download steps), logins and the availability probe.
 * `topology.walkThread` is the dedicated WALK thread: live-scrape
 * directory walks only, so a walk of up to MAX_DIRECTORY_PAGES slow
 * hops (or one 15 s hop, or a 65 s anti-bot solve) never sits in front
 * of an interactive op. Both threads must share ONE EngineJarLedger:
 * the module cookie jar stays owned by the main thread and every delta
 * from either thread lands in completion order. Concurrent walks are
 * capped upstream (the §4 update-lane gate, one walk per module by the
 * store's single-flight); on the walk thread they interleave page by
 * page. Absent `walkThread`, walks share `thread` (the pre-18 shape).
 */
export function offloadEngineSubstrate(
  delegate: ModuleRuntime,
  thread: EngineThread,
  topology: {
    readonly walkThread?: EngineThread;
    /** F10 per-op deadline for chapter ops (default {@link DEFAULT_CHAPTER_OP_DEADLINE_MS}). */
    readonly chapterOpDeadlineMs?: number;
  } = {},
): ModuleRuntime {
  const walkThread = topology.walkThread ?? thread;
  const threadOptions = {
    allowedHosts: thread.options.allowedHosts,
    egressAllow: thread.options.egressAllow,
    ...(thread.options.ca !== undefined ? { ca: thread.options.ca } : {}),
    ...(thread.options.tlsVerify !== undefined ? { tlsVerify: thread.options.tlsVerify } : {}),
    ...(thread.options.bypassUrl !== undefined ? { bypassUrl: thread.options.bypassUrl } : {}),
  };
  return {
    createHostFactory: delegate.createHostFactory,
    createSweep: delegate.createSweep,
    createDirectoryWalker: (options): DirectoryWalkPort =>
      new OffloadedDirectoryWalker(options, walkThread, threadOptions),
    createLoginSession: (options): ModuleLoginPort =>
      new OffloadedLoginSession(options, thread, threadOptions),
    ...(delegate.initialModules !== undefined ? { initialModules: delegate.initialModules } : {}),
    createInfoService: (options): ModuleInfoPort =>
      new OffloadedInfoService(options, thread, threadOptions),
    createDownloadHooks: (moduleId, options): Promise<ModuleDownloadHooks> =>
      OffloadedDownloadHooks.create(
        moduleId,
        options,
        thread,
        threadOptions,
        topology.chapterOpDeadlineMs ?? DEFAULT_CHAPTER_OP_DEADLINE_MS,
      ),
  };
}

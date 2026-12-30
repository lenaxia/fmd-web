/**
 * ENGINE THREAD — worker side (§5.12 interim topology).
 *
 * The wasmoon Lua engine runs IN-PROCESS on its host thread, and the
 * §5.4 HTTP transport port is SYNCHRONOUS by contract (the Lua facade
 * calls it from a blocked thread — `Atomics.wait` against the transport
 * pump worker). While the engine lived on the MAIN event-loop thread
 * that block froze the whole server: every module HTTP hop (GetInfo,
 * GetPageNumber, GetImageURL …) stalled Fastify for up to the hop
 * timeout (15 s against a silent origin — the Downloads-page lockup).
 *
 * This module is the engine-thread half of the fix: it runs INSIDE one
 * dedicated worker_threads Worker and hosts the real engine services
 * (`EngineInfoService`, `EngineDownloadHooks`) with worker-local
 * dependencies — a fresh `LoopbackHttpTransport` (its blocking `send`
 * is exactly what a non-main thread is FOR), a worker-local
 * `EgressPolicy`, and per-op cookie-jar replicas. The main-thread half
 * (`engine-thread.ts`) marshals plain payloads across.
 *
 * Message shape (both directions JSON-cloneable):
 *   → { id, op, …payload }
 *   ← { id, ok: true, …result } | { id, ok: false, error }
 * `records` (HostLogRecord[]) and `jarDelta` ride every response so the
 * main thread can forward logs and apply the op's cookie changes.
 *
 * Cookie discipline (tla/EngineState F1/F2/F3/F7): an op reads its
 * module's shared jar when it STARTS EXECUTING (`jar.read` round trip —
 * never a snapshot taken when the op was queued), and a chapter session
 * re-reads it before every call. The reply carries only what the op
 * changed (writes + deletions); the main thread applies those deltas in
 * completion order. Since ops run one at a time here and the walker and
 * login run here too, nothing writes the shared jar between an op's
 * read and its delta.
 *
 * Topology (story 18): the process runs TWO of these workers — the
 * interactive one (info, chapter sessions, logins, probes) and the walk
 * one (live-scrape walks only) — over one main-side jar ledger, so the
 * reads/deltas above stay ordered across both. "Nothing writes the
 * shared jar between an op's read and its delta" therefore holds per
 * worker only; across workers an op merges just its own changes
 * (FMD2's update thread and task threads share one CookieManager the
 * same way), and a walk re-reads the jar between pages.
 *
 * Ops are handled STRICTLY SERIALLY (a FIFO of turns): one engine op
 * runs at a time, mirroring the pre-thread serialization the main event
 * loop imposed anyway — while a hung hop blocks this worker, the
 * server's main loop stays free (the defect being fixed). A live-scrape
 * walk (up to MAX_DIRECTORY_PAGES hops) gives its turn back between
 * pages: it ships its cookie delta, re-queues behind every op that
 * arrived meanwhile, and re-reads the jar when it resumes — so a queued
 * info or download step waits about one page, not the whole walk.
 */
import { threadId, type MessagePort } from 'node:worker_threads';
import type { HostLogRecord } from '@fmd/contract';
import { ApiError } from '@fmd/contract';
import { createModuleRuntime } from './module-runtime.js';
import { LoopbackHttpTransport, type HttpTransportPort } from '../shims/http-transport.js';
import { OutboundPolicy } from '../shims/outbound-policy.js';
import { EgressPolicy } from '../shims/http-egress.js';
import { DeltaCookieJar, type CookieJarDelta } from '../shims/http-cookies.js';
import { SyncHostGate, type HostGateConfig } from '../shims/http-hostgate.js';
import type { ProxyConfig } from '../shims/http-proxy.js';
import { FlareSolverrBypassExecutor, type BypassExecutorPort } from '../sidecar/bypass-adapter.js';
import { BYPASS_LEASE_WAIT_MARGIN_MS, withSolveLease, type BypassLeaseCells } from '../state/bypass-lease.js';
import { EngineInfoService } from './module-info.js';
import { EngineDownloadHooks, type ModuleDownloadHooks } from './download-hooks.js';
import { EngineDirectoryWalker } from './directory-walk.js';
import {
  EngineLoginSession,
  type ModuleLoginCredentials,
  type ModuleLoginOutcome,
} from './account-session.js';
import { CatalogFallbackError, type CatalogEntry, type CatalogFallbackErrorKind } from '@fmd/contract';
import {
  runRootUrlProbe,
  serializeOutcome,
  type AvailabilitySink,
  type SerializedAvailabilityOutcome,
} from './availability.js';
import type { RegistrationRecord } from '../registry/capabilities.js';
import type { ModuleSharedState } from '../state/module-state.js';
import type { TaskWriter } from './download-ports.js';
import { ConnectionQueuedTransport, ownerIdFor, type ConnectionQueueCells } from '../state/connection-queue.js';
import { isWalkCancelled } from './walk-cancel.js';
import { failureCauseOf, type JobFailureCause } from './failure-cause.js';

/** Plain transport/egress configuration marshaled per operation. */
export interface EngineThreadDeps {
  readonly luaRoot: string;
  readonly modules: readonly RegistrationRecord[];
  readonly allowedHosts: readonly string[];
  readonly ca?: readonly string[];
  readonly tlsVerify?: boolean;
  readonly egressAllow: readonly string[];
  readonly bypassUrl?: string;
  /** Settings-resolved proxy for the run (plain config; null = direct). */
  readonly proxy?: ProxyConfig | null;
  /** The operator's stored module options (MODULE.GetOption at run time). */
  readonly optionValues?: Readonly<Record<string, boolean | string | number>>;
  /**
   * The module's `MaxConnectionLimit` queue (shared cells — FMD2
   * `THTTPQueue`, httpsendthread.pas:413-437); absent = no limit.
   */
  readonly connectionQueue?: ConnectionQueueCells;
  /**
   * The module's anti-bot solve lease (story 48, TLA+ EngineState F6):
   * one solve per module across every engine thread; absent = unshared.
   */
  readonly bypassLease?: BypassLeaseCells;
}

interface ChapterSession {
  readonly hooks: ModuleDownloadHooks;
  /** Main-flipped cancel cell (F10: cancel reaches the worker). */
  readonly cancelCell: Int32Array | undefined;
  readonly jar: DeltaCookieJar;
  readonly records: HostLogRecord[];
  /** Site-availability outcomes collected across the session's dispatches. */
  readonly availability: SerializedAvailabilityOutcome[];
}

/** The availability sink shape used worker-side (collect, then marshal). */
function collectingSink(into: SerializedAvailabilityOutcome[]): AvailabilitySink {
  return (moduleId, outcome): void => {
    into.push(serializeOutcome(moduleId, outcome));
  };
}

/** Serialized error envelope ({@link rehydrateError} main side). */
export interface SerializedError {
  readonly api?: {
    readonly status: number;
    readonly code: string;
    readonly message: string;
    /** [plain-errors] the envelope `details` (plain JSON — structured-clone safe). */
    readonly details?: unknown;
  };
  /** A typed §6.8 walk failure (the live-scrape store maps the kind). */
  readonly catalogFallback?: { readonly kind: CatalogFallbackErrorKind };
  readonly message: string;
  /** The typed cause set at the source (failure-cause.ts). */
  readonly failureCause?: JobFailureCause;
  /** The op did not run because its chapter was cancelled (F10). */
  readonly cancelled?: boolean;
}

/** Worker → main: the cookie changes an op made so far (a walk ships
 * one before giving its turn away between pages). */
export interface JarDeltaNotice {
  readonly kind: 'jar.delta';
  readonly opId: number;
  readonly delta: CookieJarDelta;
}

/** Worker → main: read one module's shared jar for the executing op. */
export interface JarReadRequest {
  readonly kind: 'jar.read';
  readonly reqId: number;
  /** The id of the op that is executing (main resolves its jar source). */
  readonly opId: number;
}

/** Main → worker: the jar `jar.read` asked for. */
export interface JarReadReply {
  readonly kind: 'jar';
  readonly reqId: number;
  readonly cookies: ReadonlyArray<readonly [string, string]>;
}

interface WorkerResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly error?: SerializedError;
  readonly info?: unknown;
  readonly sessionId?: string;
  readonly value?: unknown;
  readonly task?: TaskSnapshot;
  /** What the op did to its module's cookie jar (see module doc). */
  readonly jarDelta?: CookieJarDelta;
  readonly records?: readonly HostLogRecord[];
  /** Live-scrape directory entries (directory.walk op only). */
  readonly entries?: readonly CatalogEntry[];
  /** OnLogin read-back (account.login op only). */
  readonly login?: ModuleLoginOutcome;
  /** Site-availability outcomes (dead-site discovery) riding every op. */
  readonly availability?: readonly SerializedAvailabilityOutcome[];
  /** The raw probe outcome (availability.check op only). */
  readonly probe?: { readonly resultCode: number; readonly resultString: string; readonly antiBot?: string };
  /** chapter.call: the typed cause of a `false` result (set at the source). */
  readonly failureCause?: JobFailureCause;
  /** chapter.call: the last-hop failure in words (set at the source). */
  readonly failureDetail?: string;
  /** ping: chapter sessions alive on this worker (diagnostics/tests). */
  readonly sessions?: number;
}

/** The TaskWriter fields that cross the thread boundary. */
export interface TaskSnapshot {
  readonly pageLinks: string[];
  readonly pageContainerLinks: string[];
  readonly fileNames: string[];
  readonly pageNumber: number;
  readonly link: string;
}

export function serializeError(cause: unknown): SerializedError {
  const failureCause = failureCauseOf(cause);
  const typed = failureCause !== undefined ? { failureCause } : {};
  if (cause instanceof ApiError) {
    return {
      api: {
        status: cause.status,
        code: cause.code,
        message: cause.message,
        ...(cause.details !== undefined ? { details: JSON.parse(JSON.stringify(cause.details)) as unknown } : {}),
      },
      message: cause.message,
      ...typed,
    };
  }
  if (cause instanceof CatalogFallbackError) {
    return { catalogFallback: { kind: cause.kind }, message: cause.message, ...typed };
  }
  return { message: cause instanceof Error ? cause.message : String(cause), ...typed };
}

/** Worker-local dedup for swallowed expression WARNs (bounded set). */
class BoundedDeduper {
  private readonly seen = new Set<string>();
  public report(moduleId: string, template: string): boolean {
    const key = `${moduleId}|${template}`;
    if (this.seen.has(key)) {
      return false;
    }
    if (this.seen.size >= 512) {
      this.seen.clear();
    }
    this.seen.add(key);
    return true;
  }
}

/** One per-config cache for stateful worker-side resources. */
class ResourceCache<T> {
  private entry: { readonly key: string; readonly value: T } | undefined;

  public get(key: string, make: () => T, dispose?: (value: T) => void): T {
    if (this.entry !== undefined && this.entry.key === key) {
      return this.entry.value;
    }
    if (this.entry !== undefined && dispose !== undefined) {
      dispose(this.entry.value);
    }
    const value = make();
    this.entry = { key, value };
    return value;
  }

  public disposeAll(dispose?: (value: T) => void): void {
    if (this.entry !== undefined && dispose !== undefined) {
      dispose(this.entry.value);
    }
    this.entry = undefined;
  }
}

const transports = new ResourceCache<LoopbackHttpTransport>();
const bypasses = new ResourceCache<FlareSolverrBypassExecutor>();
const hostGates = new ResourceCache<SyncHostGate>();
const deduper = new BoundedDeduper();

function depsKey(deps: EngineThreadDeps): string {
  return JSON.stringify([deps.allowedHosts, deps.ca ?? [], deps.tlsVerify ?? null]);
}

/**
 * The ONE transport every worker op uses, under the outbound policy
 * (outbound-policy.ts): the op's allow-list and its settings proxy are
 * enforced on every hop, whether or not the service on top forwards the
 * proxy into its HTTP objects. A configured proxy that is unreachable
 * fails the hop; nothing falls back to a direct connection.
 */
export function transportFor(
  deps: EngineThreadDeps,
  isTerminated?: () => boolean,
): HttpTransportPort {
  const socket = transports.get(depsKey(deps), (): LoopbackHttpTransport => {
    const allowedHosts = [...deps.allowedHosts];
    return new LoopbackHttpTransport({
      allowedHosts,
      ...(deps.ca !== undefined && deps.ca.length > 0 ? { ca: [...deps.ca] } : {}),
      ...(deps.tlsVerify !== undefined ? { tlsVerify: deps.tlsVerify } : {}),
    });
  }, (t): void => { t.dispose(); });
  const enforced = new OutboundPolicy({ allowedHosts: deps.allowedHosts, proxy: deps.proxy ?? null }).enforce(socket);
  // MaxConnectionLimit (F11): every hop of every op of the module holds
  // one slot of the module's shared queue for its duration.
  return deps.connectionQueue === undefined
    ? enforced
    : new ConnectionQueuedTransport(enforced, deps.connectionQueue, ownerIdFor(threadId), isTerminated);
}

function bypassFor(deps: EngineThreadDeps): BypassExecutorPort | undefined {
  if (deps.bypassUrl === undefined || deps.bypassUrl === '') {
    return undefined;
  }
  // keyed by the allow-list too: every solve target is checked against
  // the op's FMD_HTTP_ALLOW_HOSTS before the sidecar sees it
  const executor = bypasses.get(JSON.stringify([deps.bypassUrl, deps.allowedHosts]), (): FlareSolverrBypassExecutor =>
    new FlareSolverrBypassExecutor({ baseUrl: deps.bypassUrl as string, allowedHosts: [...deps.allowedHosts] }),
  (b): void => { b.dispose(); });
  if (deps.bypassLease === undefined) {
    return executor;
  }
  // Story 48 (EngineState F6): the module's solve is single-flight across
  // the engine threads; a waiter reuses the holder's solution. It waits
  // at most as long as the holder's own blocking budget (+ margin).
  return withSolveLease(executor, deps.bypassLease, {
    owner: ownerIdFor(threadId),
    waitMs: executor.budget.timeoutMs + BYPASS_LEASE_WAIT_MARGIN_MS,
  });
}

/** The live-scrape per-host gate (re-created here from its plain config;
 * walks run one at a time on this thread, so it only paces). */
function hostGateFor(config: HostGateConfig | undefined): SyncHostGate | undefined {
  if (config === undefined) {
    return undefined;
  }
  return hostGates.get(JSON.stringify([config.limit, config.delayMs]), (): SyncHostGate =>
    new SyncHostGate({ limit: config.limit, delayMs: config.delayMs }));
}

/** Reads the executing op's module jar from the main thread. */
type SharedJarReader = () => Promise<ReadonlyArray<readonly [string, string]>>;

/** Structural §5.3 stand-in: only `.cookies` + `.persist()` are consumed
 * by the engine services; persistence is owned by the MAIN thread (it
 * applies the op's jar delta to the real service). */
function fakeSharedState(moduleId: string, jar: DeltaCookieJar): ModuleSharedState {
  return {
    moduleId,
    cookies: jar,
    persist: async (): Promise<void> => undefined,
  } as unknown as ModuleSharedState;
}

function snapshotOf(task: TaskWriter): TaskSnapshot {
  return {
    pageLinks: [...task.pageLinks],
    pageContainerLinks: [...task.pageContainerLinks],
    fileNames: [...task.fileNames],
    pageNumber: task.pageNumber,
    link: task.link,
  };
}

function writerFrom(snapshot: TaskSnapshot): TaskWriter {
  return {
    pageLinks: [...snapshot.pageLinks],
    pageContainerLinks: [...snapshot.pageContainerLinks],
    fileNames: [...snapshot.fileNames],
    pageNumber: snapshot.pageNumber,
    link: snapshot.link,
  };
}

let nextSessionId = 1;
const sessions = new Map<string, ChapterSession>();

/** The production substrate (the sanctioned host-factory door): the
 * worker-side engine services construct their hosts exactly like the
 * in-process ones did, through `createModuleRuntime()`. */
const workerSubstrate = createModuleRuntime();

async function runInfo(
  deps: EngineThreadDeps,
  moduleId: string,
  url: string,
  readJar: SharedJarReader,
): Promise<Partial<WorkerResponse>> {
  const records: HostLogRecord[] = [];
  const availability: SerializedAvailabilityOutcome[] = [];
  const jar = new DeltaCookieJar(await readJar());
  const transport = transportFor(deps);
  const bypass = bypassFor(deps);
  const service = new EngineInfoService({
    luaRoot: deps.luaRoot,
    modules: (): readonly RegistrationRecord[] => deps.modules,
    transport,
    egress: new EgressPolicy({ allow: [...deps.egressAllow] }),
    swallowDeduper: deduper,
    logSink: (record): void => {
      records.push(record);
    },
    availabilitySink: collectingSink(availability),
    ...(deps.proxy !== undefined ? { proxyFor: (): ProxyConfig | undefined => deps.proxy ?? undefined } : {}),
    ...(deps.optionValues !== undefined ? { optionValuesFor: (): Readonly<Record<string, boolean | string | number>> | undefined => deps.optionValues } : {}),
    ...(bypass !== undefined ? { bypass } : {}),
    moduleState: (): Promise<ModuleSharedState> => Promise.resolve(fakeSharedState(moduleId, jar)),
    hostFactory: workerSubstrate.createHostFactory(),
  });
  try {
    const info = await service.getInfo(moduleId, url);
    return { info, jarDelta: jar.takeDelta(), records, availability };
  } catch (cause: unknown) {
    // The availability outcome (an unreachable verdict usually lands on
    // exactly this error path) must survive the error envelope; the
    // cookies the op really received before failing are still applied.
    return { error: serializeError(cause), jarDelta: jar.takeDelta(), records, availability };
  } finally {
    await service.dispose();
  }
}

async function createChapterSession(
  deps: EngineThreadDeps,
  moduleId: string,
  readJar: SharedJarReader,
  cancelCell: Int32Array | undefined,
): Promise<Partial<WorkerResponse>> {
  const records: HostLogRecord[] = [];
  const availability: SerializedAvailabilityOutcome[] = [];
  const jar = new DeltaCookieJar(await readJar());
  const transport = transportFor(
    deps,
    cancelCell !== undefined ? (): boolean => isWalkCancelled(cancelCell) : undefined,
  );
  const bypass = bypassFor(deps);
  const hooks = await EngineDownloadHooks.create(moduleId, {
    luaRoot: deps.luaRoot,
    modules: (): readonly RegistrationRecord[] => deps.modules,
    transport,
    egress: new EgressPolicy({ allow: [...deps.egressAllow] }),
    swallowDeduper: deduper,
    logSink: (record): void => {
      records.push(record);
    },
    availabilitySink: collectingSink(availability),
    ...(deps.proxy !== undefined ? { proxyFor: (): ProxyConfig | undefined => deps.proxy ?? undefined } : {}),
    ...(deps.optionValues !== undefined ? { optionValuesFor: (): Readonly<Record<string, boolean | string | number>> | undefined => deps.optionValues } : {}),
    ...(bypass !== undefined ? { bypass } : {}),
    moduleState: (): Promise<ModuleSharedState> => Promise.resolve(fakeSharedState(moduleId, jar)),
    hostFactory: workerSubstrate.createHostFactory(),
    ...(cancelCell !== undefined ? { cancelCell } : {}),
  });
  // The main side gave up while the session was being built (its
  // chapter.create deadline flips the cell, as does a cancel): it never
  // learns this session id, so registering it would leak the module VM
  // until the worker retires. Dispose it here instead.
  if (cancelCell !== undefined && isWalkCancelled(cancelCell)) {
    await hooks.dispose();
    return { error: { message: 'chapter.create abandoned: chapter cancelled or past its deadline', failureCause: 'engine', cancelled: true } };
  }
  const sessionId = `s${String(nextSessionId)}`;
  nextSessionId += 1;
  sessions.set(sessionId, { hooks, cancelCell, jar, records, availability });
  return { sessionId, jarDelta: jar.takeDelta(), records, availability };
}

async function callChapterSession(
  sessionId: string,
  method: 'taskStart' | 'getPageNumber' | 'getImageURL' | 'beforeDownloadImage',
  task: TaskSnapshot,
  args: { readonly url?: string; readonly workId?: number },
  readJar: SharedJarReader,
): Promise<Partial<WorkerResponse>> {
  const session = sessions.get(sessionId);
  if (session === undefined) {
    throw new Error(`engine thread: unknown chapter session ${JSON.stringify(sessionId)}`);
  }
  // F10: a call that was queued behind other ops when its chapter was
  // cancelled never runs — no module code, no request, no jar merge.
  if (session.cancelCell !== undefined && isWalkCancelled(session.cancelCell)) {
    return { error: { message: `${method} cancelled: chapter cancelled`, failureCause: 'engine', cancelled: true } };
  }
  // A chapter session lives for the whole chapter while other ops for
  // the module run in between: re-read the shared jar before EVERY call
  // (F3 — never send or merge back the create-time cookies).
  session.jar.reseed(await readJar());
  const writer = writerFrom(task);
  let value: unknown;
  try {
    if (method === 'taskStart') {
      value = await session.hooks.taskStart?.(writer) ?? true;
    } else if (method === 'getPageNumber') {
      value = await session.hooks.getPageNumber(writer, args.url ?? '');
    } else if (method === 'getImageURL') {
      value = await session.hooks.getImageURL(writer, args.workId ?? 0, args.url ?? '');
    } else {
      value = await session.hooks.beforeDownloadImage?.(args.workId ?? 0, args.url ?? '');
    }
  } catch (cause: unknown) {
    // A transport-class failure surfaces exactly here — its availability
    // verdict must ride the error envelope home.
    return {
      error: serializeError(cause),
      task: snapshotOf(writer),
      jarDelta: session.jar.takeDelta(),
      records: [...session.records.splice(0, session.records.length)],
      availability: [...session.availability.splice(0, session.availability.length)],
    };
  }
  const failureCause = session.hooks.lastFailureCause?.();
  const failureDetail = session.hooks.lastFailureDetail?.();
  return {
    value,
    ...(failureCause !== undefined ? { failureCause } : {}),
    ...(failureDetail !== undefined ? { failureDetail } : {}),
    task: snapshotOf(writer),
    jarDelta: session.jar.takeDelta(),
    records: [...session.records.splice(0, session.records.length)],
    availability: [...session.availability.splice(0, session.availability.length)],
  };
}

async function disposeChapterSession(sessionId: string, readJar: SharedJarReader): Promise<Partial<WorkerResponse>> {
  const session = sessions.get(sessionId);
  if (session === undefined) {
    throw new Error(`engine thread: unknown chapter session ${JSON.stringify(sessionId)}`);
  }
  sessions.delete(sessionId);
  session.jar.reseed(await readJar());
  await session.hooks.dispose();
  return {
    jarDelta: session.jar.takeDelta(),
    records: session.records.splice(0, session.records.length),
  };
}

/** §6.8 live-scrape directory walk ON this thread (F5: a walk is up to
 * MAX_DIRECTORY_PAGES synchronous hops — never on the main loop). */
async function runDirectoryWalk(
  deps: EngineThreadDeps,
  moduleId: string,
  hostGate: HostGateConfig | undefined,
  readJar: SharedJarReader,
  yieldTurn: () => Promise<void>,
  shipDelta: (delta: CookieJarDelta) => void,
  cancelCell: Int32Array | undefined,
): Promise<Partial<WorkerResponse>> {
  const records: HostLogRecord[] = [];
  const availability: SerializedAvailabilityOutcome[] = [];
  const jar = new DeltaCookieJar(await readJar());
  const bypass = bypassFor(deps);
  // Between pages: land this walk's cookie changes, let every op queued
  // meanwhile run, then continue with the jar as those ops left it.
  const betweenPages = async (): Promise<void> => {
    const delta = jar.takeDelta();
    if (delta.set.length > 0 || delta.removed.length > 0) {
      shipDelta(delta);
    }
    await yieldTurn();
    jar.reseed(await readJar());
  };
  const gate = hostGateFor(hostGate);
  const walker = new EngineDirectoryWalker({
    luaRoot: deps.luaRoot,
    modules: (): readonly RegistrationRecord[] => deps.modules,
    transport: transportFor(
      deps,
      cancelCell !== undefined ? (): boolean => isWalkCancelled(cancelCell) : undefined,
    ),
    egress: new EgressPolicy({ allow: [...deps.egressAllow] }),
    ...(gate !== undefined ? { hostGate: gate } : {}),
    swallowDeduper: deduper,
    logSink: (record): void => {
      records.push(record);
    },
    availabilitySink: collectingSink(availability),
    ...(deps.proxy !== undefined ? { proxyFor: (): ProxyConfig | undefined => deps.proxy ?? undefined } : {}),
    ...(deps.optionValues !== undefined ? { optionValuesFor: (): Readonly<Record<string, boolean | string | number>> | undefined => deps.optionValues } : {}),
    ...(bypass !== undefined ? { bypass } : {}),
    moduleState: (): Promise<ModuleSharedState> => Promise.resolve(fakeSharedState(moduleId, jar)),
    hostFactory: workerSubstrate.createHostFactory(),
    betweenPages,
  });
  try {
    const entries = await walker.walk(moduleId, cancelCell !== undefined ? { cancelCell } : {});
    return { entries, jarDelta: jar.takeDelta(), records, availability };
  } catch (cause: unknown) {
    return { error: serializeError(cause), jarDelta: jar.takeDelta(), records, availability };
  }
}

/** §8.6 OnLogin ON this thread (F5), over the module's shared jar (F4:
 * the session cookies the login receives ride the delta home). */
async function runLogin(
  deps: EngineThreadDeps,
  moduleId: string,
  credentials: ModuleLoginCredentials,
  readJar: SharedJarReader,
): Promise<Partial<WorkerResponse>> {
  const records: HostLogRecord[] = [];
  const jar = new DeltaCookieJar(await readJar());
  const session = new EngineLoginSession({
    luaRoot: deps.luaRoot,
    modules: (): readonly RegistrationRecord[] => deps.modules,
    transport: transportFor(deps),
    egress: new EgressPolicy({ allow: [...deps.egressAllow] }),
    swallowDeduper: deduper,
    logSink: (record): void => {
      records.push(record);
    },
    moduleState: (): Promise<ModuleSharedState> => Promise.resolve(fakeSharedState(moduleId, jar)),
    ...(deps.optionValues !== undefined ? { optionValuesFor: (): Readonly<Record<string, boolean | string | number>> | undefined => deps.optionValues } : {}),
    hostFactory: workerSubstrate.createHostFactory(),
  });
  try {
    const login = await session.login(moduleId, credentials);
    return { login, jarDelta: jar.takeDelta(), records };
  } catch (cause: unknown) {
    return { error: serializeError(cause), jarDelta: jar.takeDelta(), records };
  } finally {
    await session.dispose();
  }
}

interface EngineThreadRequest {
  readonly id: number;
  readonly op: string;
  readonly deps?: EngineThreadDeps;
  readonly moduleId?: string;
  readonly url?: string;
  readonly sessionId?: string;
  readonly method?: 'taskStart' | 'getPageNumber' | 'getImageURL' | 'beforeDownloadImage';
  readonly task?: TaskSnapshot;
  readonly args?: { readonly url?: string; readonly workId?: number };
  readonly hostGate?: HostGateConfig;
  readonly credentials?: ModuleLoginCredentials;
  /** directory.walk / chapter.create: the shared cancel cell (main flips it). */
  readonly cancelCell?: Int32Array;
}

/** Worker → main: the op left the queue and started executing (the
 * main side arms the op's deadline from here, never from post time). */
export interface OpStartNotice {
  readonly kind: 'op.start';
  readonly opId: number;
}

/** Entry point invoked by the bootstrap script (see engine-thread.ts). */
export function startEngineWorkerThread(parentPort: MessagePort): void {
  let chain: Promise<void> = Promise.resolve();
  let nextJarReq = 1;
  const jarWaiters = new Map<number, (cookies: ReadonlyArray<readonly [string, string]>) => void>();

  /** Queue for the engine slot (FIFO, appended synchronously); resolves
   * with the slot's release once every earlier turn has ended. */
  const acquireTurn = (): Promise<() => void> =>
    new Promise((granted): void => {
      chain = chain.then((): Promise<void> => new Promise<void>((release): void => {
        granted(release);
      }));
    });

  const handle = async (message: EngineThreadRequest, yieldTurn: () => Promise<void>): Promise<void> => {
    const reply = (body: Partial<WorkerResponse> & { readonly ok: boolean }): void => {
      parentPort.postMessage({ id: message.id, ...body });
    };
    parentPort.postMessage({ kind: 'op.start', opId: message.id } satisfies OpStartNotice);
    const readJar: SharedJarReader = () =>
      new Promise((resolve): void => {
        const reqId = nextJarReq;
        nextJarReq += 1;
        jarWaiters.set(reqId, resolve);
        parentPort.postMessage({ kind: 'jar.read', reqId, opId: message.id } satisfies JarReadRequest);
      });
    try {
      switch (message.op) {
        case 'info.get': {
          if (message.deps === undefined || message.moduleId === undefined || message.url === undefined) {
            throw new Error('engine thread: malformed info.get request');
          }
          const result = await runInfo(message.deps, message.moduleId, message.url, readJar);
          reply({ ok: result.error === undefined, ...result });
          return;
        }
        case 'chapter.create': {
          if (message.deps === undefined || message.moduleId === undefined) {
            throw new Error('engine thread: malformed chapter.create request');
          }
          const result = await createChapterSession(message.deps, message.moduleId, readJar, message.cancelCell);
          reply({ ok: result.error === undefined, ...result });
          return;
        }
        case 'chapter.call': {
          if (message.sessionId === undefined || message.method === undefined) {
            throw new Error('engine thread: malformed chapter.call request');
          }
          // BeforeDownloadImage takes no TaskWriter — its page-links
          // state lives in the worker-side session mirror — so an absent
          // task snapshot is legal there (empty stand-in).
          const result = await callChapterSession(
            message.sessionId,
            message.method,
            message.task ?? {
              pageLinks: [],
              pageContainerLinks: [],
              fileNames: [],
              pageNumber: 0,
              link: '',
            },
            message.args ?? {},
            readJar,
          );
          reply({ ok: result.error === undefined, ...result });
          return;
        }
        case 'availability.check': {
          if (message.deps === undefined || message.moduleId === undefined) {
            throw new Error('engine thread: malformed availability.check request');
          }
          // Manual registry Check (dead-site discovery): ONE probe of
          // the module RootURL through the module's own §5.4 HTTP path
          // on THIS worker thread (a dead origin takes up to the 15 s
          // hop budget — the main loop stays free). Classification is
          // the main-side service's one seam.
          const probe = runRootUrlProbe({
            transport: transportFor(message.deps),
            egress: new EgressPolicy({ allow: [...message.deps.egressAllow] }),
            modules: message.deps.modules,
            moduleId: message.moduleId,
            ...(message.deps.proxy !== undefined && message.deps.proxy !== null ? { proxy: message.deps.proxy } : {}),
          });
          reply({ ok: true, probe });
          return;
        }
        case 'chapter.dispose': {
          if (message.sessionId === undefined) {
            throw new Error('engine thread: malformed chapter.dispose request');
          }
          const result = await disposeChapterSession(message.sessionId, readJar);
          reply({ ok: true, ...result });
          return;
        }
        case 'directory.walk': {
          if (message.deps === undefined || message.moduleId === undefined) {
            throw new Error('engine thread: malformed directory.walk request');
          }
          const result = await runDirectoryWalk(
            message.deps,
            message.moduleId,
            message.hostGate,
            readJar,
            yieldTurn,
            (delta): void => {
              parentPort.postMessage({ kind: 'jar.delta', opId: message.id, delta } satisfies JarDeltaNotice);
            },
            message.cancelCell,
          );
          reply({ ok: result.error === undefined, ...result });
          return;
        }
        case 'account.login': {
          if (message.deps === undefined || message.moduleId === undefined || message.credentials === undefined) {
            throw new Error('engine thread: malformed account.login request');
          }
          const result = await runLogin(message.deps, message.moduleId, message.credentials, readJar);
          reply({ ok: result.error === undefined, ...result });
          return;
        }
        case 'ping': {
          reply({ ok: true, sessions: sessions.size });
          return;
        }
        default:
          throw new Error(`engine thread: unknown op ${JSON.stringify(message.op)}`);
      }
    } catch (cause: unknown) {
      reply({ ok: false, error: serializeError(cause) });
    }
  };

  parentPort.on('message', (message: EngineThreadRequest | JarReadReply): void => {
    if ('kind' in message && message.kind === 'jar') {
      // Answers the executing op's jar.read — never queued behind it.
      const waiter = jarWaiters.get(message.reqId);
      jarWaiters.delete(message.reqId);
      waiter?.(message.cookies);
      return;
    }
    const request = message as EngineThreadRequest;
    // STRICT serialization: one engine operation at a time (the same
    // discipline the single-threaded main loop imposed before). The turn
    // is queued NOW, in arrival order.
    const turn = acquireTurn();
    void (async (): Promise<void> => {
      let release = await turn;
      const yieldTurn = async (): Promise<void> => {
        const next = acquireTurn();
        release();
        release = await next;
      };
      try {
        await handle(request, yieldTurn);
      } finally {
        release();
      }
    })().catch((): void => undefined);
  });
}

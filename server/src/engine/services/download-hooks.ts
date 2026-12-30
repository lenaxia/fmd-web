/**
 * Engine-backed download hooks (§7.1) — MOVED inside the engine by the
 * engine-boundary story: host-driving MECHANISM. The jobs layer sees only
 * the ChapterModuleHooks port + the facade factory; failures throw the
 * contract's typed ApiError envelope.
 */
import { ApiError } from '@fmd/contract';
import { DeadlineAbortHandle, createDeadlineCells } from '../lua/abort.js';
import { createMemoryLogger, TeeMemoryLogger, type MemoryLogger } from '../lua/logger.js';
import { withOptionValues } from '../lua/module-facade.js';
import { initShimsHook, installShims, loadRealModuleFile } from '../shims/install.js';
import type { ProxyConfig } from '../shims/http-proxy.js';
import type { BypassExecutorPort } from '../sidecar/bypass-adapter.js';
import { RecordedResponseResolver } from '../shims/http-shim.js';
import type { EgressPolicy, HttpShimHandle, HttpTransportPort } from '../shims/http-shim.js';
import type { SwallowSharedDeduper } from '../shims/txquery-shim.js';
import type { HostLogRecord } from '@fmd/contract';
import type { EventDispatchResult, EventDispatcher, LuaEngine, LuaHost, LuaHostFactory, LuaModuleDescriptor } from '../contract.js';
import type { RegistrationRecord } from '../registry/capabilities.js';
import type { ModuleSharedState } from '../state/module-state.js';
import { antiBotCauseOf, blockedOutcome, classifyHttpOutcome, type AvailabilitySink } from './availability.js';
import type { ChapterModuleHooks, TaskWriter } from './download-ports.js';
import type { HttpAbortHandle } from '../contract.js';
import { CausedError, causeOfLastHop, detailOfLastHop, withFailureCause, type JobFailureCause } from './failure-cause.js';
import { isWalkCancelled } from './walk-cancel.js';

/**
 * Engine-backed download hooks (§7.1): one wasmoon engine per chapter
 * run, the §5.4 HTTP shims live, and the §5.2 download events
 * (TaskStart / GetPageNumber / GetImageURL) dispatched through the
 * contract dispatcher. TASK is the persistent download task across the
 * events — the host seeds `TASK.PageLinks` from the pipeline mirror
 * before each dispatch (the module reads the container URL at
 * [WORKID-1] and writes the resolved image URL back, LuaDownloadTask
 * parity) and reads the backing after the call (dispatcher `readTask`).
 *
 * BeforeDownloadImage is dispatched here too (its HTTP side effects —
 * e.g. FanFox's Referer for the CDN hotlink check — ride the seam's
 * header read-back, since the dispatcher builds a fresh HTTP object per
 * dispatch where FMD2 has one shared object per download thread).
 * SaveImage / AfterImageSaved stay HOST-DEFAULT: the hooks bind only
 * what the descriptor registers, and the seed fixture registers none —
 * the runner then downloads verbatim and writes files itself (FMD2's
 * default writer path).
 */

/** no_error (§5.2 dispatch result codes; GetPageNumber returns boolean). */
const NO_ERROR = 0;

export interface EngineDownloadOptions {
  /** Synced lua tree root (`<dataDir>/lua`). */
  readonly luaRoot: string;
  /** Registry rows provider (re-read per run — the registry can refresh). */
  readonly modules: () => readonly RegistrationRecord[];
  /** Live transport (LoopbackHttpTransport with the mock allow-list). */
  readonly transport: HttpTransportPort;
  /** Egress policy for module HTTP (allow-lists the mock upstream). */
  readonly egress: EgressPolicy;
  /** §5.6 run-level expression-failure dedup (same instance as the info path). */
  readonly swallowDeduper?: SwallowSharedDeduper;
  /** §4 structured-log tee (module print + swallow WARNs). */
  readonly logSink?: (record: HostLogRecord) => void;
  /**
   * Settings-resolved per-module proxy (module override → global →
   * none, §9/§10): seeds each HTTP object's initial SetProxy state.
   */
  readonly proxyFor?: (moduleId: string) => ProxyConfig | undefined;
  /**
   * The operator's stored module options (PUT /api/modules/:id): what
   * MODULE.GetOption returns at run time (FMD2 parity,
   * LuaWebsiteModules.pas:921-950). Absent = the AddOption* defaults.
   */
  readonly optionValuesFor?: (moduleId: string) => Readonly<Record<string, boolean | string | number>> | undefined;
  /** §5.11 browser sidecar adapter (undefined = denied stub stands). */
  readonly bypass?: BypassExecutorPort;
  /**
   * §5.3 per-module shared-state resolver (audit F-2): when wired, the
   * module's SharedCookieJar backs BOTH the HTTP shims (request cookie
   * injection) and the MODULE cookie methods, and the jar text persists
   * via module_state at hook creation.
   */
  readonly moduleState?: (moduleId: string) => Promise<ModuleSharedState>;
  /**
   * Site-availability sink (dead-site discovery): after every download
   * event dispatch the request-scoped HTTP handle state is classified
   * (transport/5xx → unreachable, 2xx/3xx → reachable, 4xx → nothing).
   * Fire-and-forget; never throws into the download lane.
   */
  readonly availabilitySink?: AvailabilitySink;
  /**
   * Lua host factory (injected by the composition root): constructs the
   * per-run host behind the contract LuaHost interface — substitute
   * hosts (test doubles) wire in here without touching these hooks.
   */
  readonly hostFactory: LuaHostFactory;
  /**
   * F10 cancel cell (Int32 over a SharedArrayBuffer; cell 0 ≠ 0 =
   * cancelled), flipped by the main thread when the job is cancelled:
   * the chapter's abort handle reads it, so `HTTP.Terminated` turns
   * true, no further request is sent and queued hops fail fast.
   */
  readonly cancelCell?: Int32Array;
}

/** The chapter's abort handle: its deadline handle OR the cancel cell. */
class ChapterAbortHandle implements HttpAbortHandle {
  constructor(
    private readonly inner: DeadlineAbortHandle,
    private readonly cancel: Int32Array,
  ) {}

  abort(reason?: string): void {
    this.inner.abort(reason);
  }

  get terminated(): boolean {
    return isWalkCancelled(this.cancel) || this.inner.terminated;
  }

  get reason(): string | undefined {
    return isWalkCancelled(this.cancel) ? 'chapter cancelled' : this.inner.reason;
  }
}

type DispatchResult = EventDispatchResult;

/** The download-hooks SERVICE shape (facade-exported; stubs implement this). */
export type ModuleDownloadHooks = ChapterModuleHooks & {
  /** Engine + host teardown (end of the chapter run). */
  dispose(): Promise<void>;
};

export class EngineDownloadHooks implements ModuleDownloadHooks {
  private readonly taskStartHandler: string | undefined;
  private readonly getPageNumberHandler: string | undefined;
  private readonly getImageURLHandler: string | undefined;
  private readonly beforeDownloadImageHandler: string | undefined;
  /** TASK.PageLinks mirror — the seed for the next dispatch. */
  private readonly pageLinksMirror: string[] = [];
  /** Typed cause of the last call that returned false (see port doc). */
  private lastCause: JobFailureCause | undefined;

  private constructor(
    private readonly dispatcher: EventDispatcher,
    private readonly descriptor: LuaModuleDescriptor,
    private readonly host: LuaHost,
    private readonly engine: LuaEngine,
    private readonly logger: MemoryLogger,
    private readonly lastHttpHandle: () => HttpShimHandle | undefined,
    private readonly sharedState?: ModuleSharedState,
    private readonly availabilitySink?: AvailabilitySink,
  ) {
    this.taskStartHandler = descriptor.eventHandlers['TaskStart'];
    this.getPageNumberHandler = descriptor.eventHandlers['GetPageNumber'];
    this.getImageURLHandler = descriptor.eventHandlers['GetImageURL'];
    this.beforeDownloadImageHandler = descriptor.eventHandlers['BeforeDownloadImage'];
  }

  /** Load the module (Init pass + chunk cache) and bind the engine. */
  static async create(
    moduleId: string,
    options: EngineDownloadOptions,
  ): Promise<EngineDownloadHooks> {
    const registration = options.modules().find((m) => m.id === moduleId);
    if (registration === undefined) {
      throw Object.assign(new ApiError(404, 'not_found', `unknown module: ${moduleId}`), {
        failureCause: 'module_error' as const,
      });
    }
    const sink = options.logSink;
    const logger: MemoryLogger = sink === undefined
      ? createMemoryLogger()
      : new TeeMemoryLogger(sink);
    const host = options.hostFactory.createHost(logger);
    const deadlineAbort = new DeadlineAbortHandle(createDeadlineCells());
    const abort: HttpAbortHandle = options.cancelCell !== undefined
      ? new ChapterAbortHandle(deadlineAbort, options.cancelCell)
      : deadlineAbort;
    const resolver = new RecordedResponseResolver([]);
    const luaRoot = options.luaRoot;
    const hook = initShimsHook({
      resolver,
      abort,
      logger,
      moduleId: registration.file,
      luaRoot,
      ...(options.bypass !== undefined ? { bypass: options.bypass } : {}),
    });
    const modulePath = `modules/${registration.file}`;
    // A module that cannot load (Lua syntax/load error) is the module's
    // failure, typed at the source.
    const descriptors = await loadRealModuleFile(host, luaRoot, modulePath, hook).catch(
      async (error: unknown): Promise<never> => {
        await host.dispose();
        throw withFailureCause(error instanceof Error ? error : new Error(String(error)), 'module_error');
      },
    );
    const loaded = descriptors.find((d) => d.id === moduleId) ?? descriptors[0];
    const descriptor = loaded === undefined ? undefined : withOptionValues(loaded, options.optionValuesFor?.(loaded.id));
    if (descriptor === undefined) {
      await host.dispose();
      throw Object.assign(new ApiError(502, 'upstream_error', `module ${moduleId} failed to initialize`), {
        failureCause: 'module_error' as const,
      });
    }
    const engine = await host.createEngine();
    try {
      // §5.3 module shared state (audit F-2): ONE jar per module id —
      // the HTTP objects' request-cookie injection and the MODULE cookie
      // methods run over it; the jar text persists via module_state.
      const sharedState = options.moduleState !== undefined
        ? await options.moduleState(descriptor.id)
        : undefined;
      const sharedCookies = sharedState?.cookies;
      let installed: ReturnType<typeof installShims> | undefined;
      const initialProxy: ProxyConfig | undefined = options.proxyFor?.(descriptor.id);
      await engine.loadModule(modulePath, (inner, bridge): void => {
        installed = installShims(inner, bridge, {
          resolver,
          abort,
          logger,
          moduleId: descriptor.id,
          luaRoot,
          egress: options.egress,
          transport: options.transport,
          ...(sharedCookies !== undefined ? { sharedCookies } : {}),
          ...(initialProxy !== undefined ? { initialProxy } : {}),
          ...(options.bypass !== undefined ? { bypass: options.bypass } : {}),
          ...(options.swallowDeduper !== undefined
            ? { swallowDeduper: options.swallowDeduper }
            : {}),
        });
      });
      if (installed === undefined) {
        throw new ApiError(502, 'upstream_error', 'shim install did not run');
      }
      const dispatcher = host.createDispatcher(engine, abort, undefined, {
        makeHTTP: installed.makeHTTP,
        ...(sharedCookies !== undefined ? { moduleCookies: () => sharedCookies } : {}),
      });
      if (sharedState !== undefined) {
        await sharedState.persist();
      }
      return new EngineDownloadHooks(
        dispatcher,
        descriptor,
        host,
        engine,
        logger,
        installed.lastHttpHandle,
        sharedState,
        options.availabilitySink,
      );
    } catch (error: unknown) {
      await engine.dispose();
      await host.dispose();
      throw error;
    }
  }

  /** Engine + host teardown (end of the chapter run); the module cookie
   * jar (§5.3, audit F-2) persists to module_state before disposal. */
  async dispose(): Promise<void> {
    if (this.sharedState !== undefined) {
      await this.sharedState.persist();
    }
    await this.engine.dispose();
    await this.host.dispose();
  }

  /** §5.2 TaskStart — unbound skips (Assigned(OnTaskStart) = false); false aborts. */
  async taskStart(_task: TaskWriter): Promise<boolean> {
    if (this.taskStartHandler === undefined) {
      return true;
    }
    const result = this.dispatcher.dispatch(this.descriptor, 'TaskStart', {
      task: { pageLinks: [...this.pageLinksMirror] },
    });
    this.reportAvailability();
    return this.toBoolean(result, 'TaskStart');
  }
  lastFailureCause(): JobFailureCause | undefined {
    return this.lastCause;
  }
  lastFailureDetail(): string | undefined {
    return this.lastCause === undefined || this.lastCause === 'module_error'
      ? undefined
      : detailOfLastHop(this.lastHttpHandle()?.pipeline);
  }

  /**
   * The typed cause of a failed dispatch, set HERE at the source: the
   * module's last HTTP hop decides (anti-bot page → antibot; transport
   * failure / error status → network); a clean or absent hop means the
   * module itself failed (module_error).
   */
  private causeOfFailure(): JobFailureCause {
    return causeOfLastHop(this.lastHttpHandle()?.pipeline) ?? 'module_error';
  }

  /** dispatch result → boolean, failures carrying the engine log tail
   * and their typed cause. */
  private toBoolean(result: DispatchResult, event: string): boolean {
    this.lastCause = undefined;
    if (result.kind === 'failed') {
      const tail = this.logger.records
        .slice(-3)
        .map((r) => r.message)
        .join(' | ');
      throw new CausedError(
        `${event} failed: ${result.reason}${result.timedOut ? ' (deadline)' : ''}${tail === '' ? '' : ` — ${tail}`}`,
        this.causeOfFailure(),
      );
    }
    const ok = result.kind === 'code'
      ? result.value === NO_ERROR
      : result.kind === 'boolean' ? result.value : false;
    if (!ok) {
      this.lastCause = this.causeOfFailure();
    }
    return ok;
  }

  /** §5.2 GetPageNumber — module sets TASK.PageNumber + TASK.PageLinks[]. */
  async getPageNumber(task: TaskWriter, url: string): Promise<boolean> {
    if (this.getPageNumberHandler === undefined) {
      this.lastCause = 'module_error';
      return false;
    }
    const result = this.dispatcher.dispatch(this.descriptor, 'GetPageNumber', {
      url,
      task: { pageLinks: [...this.pageLinksMirror] },
    });
    this.reportAvailability();
    if (!this.toBoolean(result, 'GetPageNumber')) {
      return false;
    }
    // FMD2's HTTP.GET succeeds on any non-empty body (httpsendthread.pas:717),
    // so a module can report success over a challenge/error page and list
    // nothing: keep the last hop's verdict for the runner's "no pages" case.
    this.lastCause = causeOfLastHop(this.lastHttpHandle()?.pipeline);
    return this.adoptReadBack(task, true);
  }

  /**
   * §5.2 GetImageURL — TASK.PageLinks seeded with the current state; the
   * module resolves slot `workId` in place (FMD2: TASK.PageLinks[WORKID-1]).
   * WORKID is 1-based on the Lua side (FMD2 convention) — the runner's
   * 0-based PipelineWorkId shifts by one at this boundary.
   */
  async getImageURL(task: TaskWriter, workId: number, url: string): Promise<boolean> {
    if (this.getImageURLHandler === undefined) {
      this.lastCause = 'module_error';
      return false;
    }
    const result = this.dispatcher.dispatch(this.descriptor, 'GetImageURL', {
      url,
      workId: workId + 1,
      task: { pageLinks: [...this.pageLinksMirror] },
    });
    this.reportAvailability();
    if (!this.toBoolean(result, 'GetImageURL')) {
      return false;
    }
    if (!this.adoptReadBack(task)) {
      return false;
    }
    return (this.pageLinksMirror[workId] ?? '').trim() !== '';
  }

  /**
   * §5.2 BeforeDownloadImage (:328-348, :370-371): dispatched before
   * each image fetch. FMD2 runs the hook on the download thread's ONE
   * shared HTTP object, so the module's header writes (FanFox sets
   * Referer = MODULE.RootURL for the CDN's hotlink check) persist into
   * the image GET. The dispatcher builds a fresh HTTP object per
   * dispatch, so the seam reads the dispatch-scoped handle back out and
   * returns the module-set headers for the runner to attach. The URL
   * itself stays push-only (binding semantics — never read back).
   */
  async beforeDownloadImage(
    workId: number,
    url: string,
  ): Promise<{ url?: string; headers?: Record<string, string> } | undefined> {
    if (this.beforeDownloadImageHandler === undefined) {
      return undefined;
    }
    const result = this.dispatcher.dispatch(this.descriptor, 'BeforeDownloadImage', {
      url,
      workId: workId + 1,
      task: { pageLinks: [...this.pageLinksMirror] },
    });
    this.reportAvailability();
    if (!this.toBoolean(result, 'BeforeDownloadImage')) {
      return undefined;
    }
    const handle = this.lastHttpHandle();
    if (handle === undefined) {
      return undefined;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of handle.headers.entries()) {
      headers[name] = value;
    }
    // URL rewrite: the module may have reassigned TASK.PageLinks[WORKID-1]
    const read = this.dispatcher.readTask();
    const rewritten = read.pageLinks[workId];
    return {
      ...(rewritten !== undefined && rewritten.trim() !== '' && rewritten !== url
        ? { url: rewritten }
        : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }

  /**
   * Classify the LAST dispatch-scoped HTTP handle into the availability
   * sink (the same §5.2 readback seam the info path uses, read from
   * the pipeline the shim exposes). Never throws.
   */
  private reportAvailability(): void {
    const sink = this.availabilitySink;
    if (sink === undefined) {
      return;
    }
    const handle = this.lastHttpHandle();
    if (handle === undefined) {
      return;
    }
    // An anti-bot page is recorded as `blocked` (alive, but this server
    // cannot get content without a bypass) — never `unreachable`, which
    // a Cloudflare 503 challenge would otherwise read as.
    const antiBot = antiBotCauseOf(handle.pipeline.lastResponse);
    const outcome = antiBot !== undefined
      ? blockedOutcome(antiBot)
      : classifyHttpOutcome(handle.pipeline.resultCode, handle.pipeline.resultString);
    if (outcome === undefined) {
      return;
    }
    try {
      sink(this.descriptor.id, outcome);
    } catch {
      // fire-and-forget by contract
    }
  }

  /**
   * Sync the read TASK backing into the mirror + the runner's writer.
   * `pad=true` replicates the DoGetPageNumber padding (uDownloadsManager
   * :849-856): PageLinks grow to PageNumber with 'W' placeholders — the
   * write path GetImageURL relies on (slots are pre-materialized
   * server-side, so the module's `TASK.PageLinks[WORKID-1] = url` never
   * raises an out-of-bounds error).
   */
  private adoptReadBack(task: TaskWriter, pad = false): boolean {
    const read = this.dispatcher.readTask();
    this.pageLinksMirror.length = 0;
    this.pageLinksMirror.push(...read.pageLinks);
    if (pad) {
      while (this.pageLinksMirror.length < read.pageNumber) {
        this.pageLinksMirror.push('W');
      }
    }
    task.pageLinks.length = 0;
    task.pageLinks.push(...this.pageLinksMirror);
    task.pageNumber = read.pageNumber;
    return true;
  }
}


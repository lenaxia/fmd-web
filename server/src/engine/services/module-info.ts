/**
 * Engine-backed live info (§5.8) — MOVED inside the engine by the
 * engine-boundary story: host-driving MECHANISM. The api layer sees only
 * the ModuleInfoPort + the contract's NormalizedInfo domain shape (via the
 * facade); failures throw the contract's typed ApiError envelope.
 */
import type { HostLogRecord } from '@fmd/contract';
import type { LuaHost, LuaHostFactory } from '../contract.js';
import {
  ApiError,
  MANGAINFO_TITLE_PLACEHOLDER,
  isProxyFailureText,
  type NormalizedInfo,
  type UpstreamErrorDetails,
} from '@fmd/contract';
import { causeOfLastHop, detailOfLastHop } from './failure-cause.js';
import { DeadlineAbortHandle, createDeadlineCells } from '../lua/abort.js';
import { createMemoryLogger, TeeMemoryLogger, type MemoryLogger } from '../lua/logger.js';
import { initShimsHook, installShims, loadRealModuleFile } from '../shims/install.js';
import { RecordedResponseResolver } from '../shims/http-shim.js';
import type { EgressPolicy, HttpTransportPort } from '../shims/http-shim.js';
import type { ProxyConfig } from '../shims/http-proxy.js';
import type { BypassExecutorPort } from '../sidecar/bypass-adapter.js';
import type { SwallowSharedDeduper } from '../shims/txquery-shim.js';
import { normalizeMangaInfo } from '../normalize/udata.js';
import { fillHost } from '../lua/pascal-strings.js';
import { withOptionValues } from '../lua/module-facade.js';
import type { HttpPipeline } from '../shims/http-pipeline.js';
import type { RegistrationRecord } from '../registry/capabilities.js';
import type { ModuleSharedState } from '../state/module-state.js';
import {
  antiBotCauseOf,
  blockedOutcome,
  classifyHttpOutcome,
  readHttpOutcome,
  type AvailabilitySink,
  type SiteAvailabilityOutcome,
} from './availability.js';

/**
 * Engine-backed live info (§5.8): POST /api/info runs the module's real
 * GetInfo through a wasmoon engine with the §5.4 HTTP shims — requests
 * go out over the configured transport (loopback / compose mock
 * allow-list) and the RAW MANGAINFO is post-processed by the §5.8
 * pipeline (`normalizeMangaInfo`) before it is cached/returned.
 *
 * One engine per call, created and disposed inside the call: the
 * worker-pool story (§5.12) replaces this with pooled engines once the
 * queue lands; a simple promise chain serializes calls meanwhile.
 */

export interface EngineInfoOptions {
  /** Synced lua tree root (`<dataDir>/lua`). */
  readonly luaRoot: string;
  /** Registry rows provider (re-read per call — the registry can refresh). */
  readonly modules: () => readonly RegistrationRecord[];
  /** Live transport (LoopbackHttpTransport with the mock allow-list). */
  readonly transport: HttpTransportPort;
  /** Egress policy for module HTTP (allow-lists the mock upstream). */
  readonly egress: EgressPolicy;
  /**
   * §5.6 run-level expression-failure dedup shared across every engine
   * this service creates (observability assembly binds its logger's
   * deduper so the max-1-WARN bound holds for the whole run).
   */
  readonly swallowDeduper?: SwallowSharedDeduper;
  /**
   * §4 structured-log tee: every HostLogRecord (module print routing +
   * swallowed-expression WARNs) is ALSO forwarded here, so the run log
   * carries module-id-correlated lines (the per-call MemoryLogger keeps
   * feeding the engine internals).
   */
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
   * via module_state at the end of the call.
   */
  readonly moduleState?: (moduleId: string) => Promise<ModuleSharedState>;
  /**
   * Site-availability sink (dead-site discovery): after every GetInfo
   * dispatch the request-scoped HTTP readback (the httpFailureDetail
   * seam) is classified — transport/5xx → unreachable, 2xx/3xx →
   * reachable, 4xx/abstain → nothing. Fire-and-forget; never throws
   * into the traffic path.
   */
  readonly availabilitySink?: AvailabilitySink;
  /**
   * Lua host factory (injected by the composition root): constructs the
   * per-call host behind the contract LuaHost interface — substitute
   * hosts (test doubles) wire in here without touching this service.
   */
  readonly hostFactory: LuaHostFactory;
}

/** no_error / net_problem (§5.2 dispatch result codes). */
const NO_ERROR = 0;

/** The module-info SERVICE port (facade-exported; stub substrates implement this). */
export interface ModuleInfoPort {
  getInfo(moduleId: string, url: string): Promise<NormalizedInfo>;
  /** Dispose any engine still alive (SIGTERM drain). */
  dispose(): Promise<void>;
}

export class EngineInfoService implements ModuleInfoPort {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly hosts: Set<LuaHost> = new Set();

  constructor(private readonly options: EngineInfoOptions) {}

  async getInfo(moduleId: string, url: string): Promise<NormalizedInfo> {
    // Serialize engine creation/disposal — one wasmoon engine at a time
    // until the pooled worker story lands.
    const run = this.tail.then((): Promise<NormalizedInfo> => this.runGetInfo(moduleId, url));
    this.tail = run.catch((): void => undefined);
    return run;
  }

  /** Dispose any engine still alive (SIGTERM drain). */
  async dispose(): Promise<void> {
    for (const host of this.hosts) {
      await host.dispose();
    }
    this.hosts.clear();
  }

  private async runGetInfo(moduleId: string, url: string): Promise<NormalizedInfo> {
    const registration = this.options.modules().find((m) => m.id === moduleId);
    if (registration === undefined) {
      throw new ApiError(404, 'not_found', `unknown module: ${moduleId}`);
    }
    const sink = this.options.logSink;
    const logger: MemoryLogger = sink === undefined
      ? createMemoryLogger()
      : new TeeMemoryLogger(sink);
    const host: LuaHost = this.options.hostFactory.createHost(logger);
    this.hosts.add(host);
    try {
      const abort = new DeadlineAbortHandle(createDeadlineCells());
      const resolver = new RecordedResponseResolver([]);
      const luaRoot = this.options.luaRoot;
      const hook = initShimsHook({
        resolver,
        abort,
        logger,
        moduleId: registration.file,
        luaRoot,
        ...(this.options.bypass !== undefined ? { bypass: this.options.bypass } : {}),
      });
      // registration.file is the basename within the tree's modules dir
      // (the sweep's discovery order); chunk cache + engine load are
      // keyed by the lua-root-relative path.
      const modulePath = `modules/${registration.file}`;
      const descriptors = await loadRealModuleFile(host, luaRoot, modulePath, hook);
      const loaded = descriptors.find((d) => d.id === moduleId) ?? descriptors[0];
      const descriptor = loaded === undefined ? undefined : withOptionValues(loaded, this.options.optionValuesFor?.(loaded.id));
      if (descriptor === undefined) {
        throw new ApiError(502, 'upstream_error', `module ${moduleId} failed to initialize`);
      }

      const engine = await host.createEngine();
      try {
        // §5.3 module shared state (audit F-2): ONE jar per module id —
        // the HTTP objects' request-cookie injection and the MODULE cookie
        // methods run over it; the jar text persists via module_state.
        const sharedState = this.options.moduleState !== undefined
          ? await this.options.moduleState(descriptor.id)
          : undefined;
        const sharedCookies = sharedState?.cookies;
        let installed: ReturnType<typeof installShims> | undefined;
        const initialProxy = this.options.proxyFor?.(descriptor.id);
        await engine.loadModule(modulePath, (inner, bridge): void => {
          installed = installShims(inner, bridge, {
            resolver,
            abort,
            logger,
            moduleId: descriptor.id,
            luaRoot,
            egress: this.options.egress,
            transport: this.options.transport,
            ...(sharedCookies !== undefined ? { sharedCookies } : {}),
            ...(initialProxy !== undefined ? { initialProxy } : {}),
            ...(this.options.bypass !== undefined ? { bypass: this.options.bypass } : {}),
            ...(this.options.swallowDeduper !== undefined
              ? { swallowDeduper: this.options.swallowDeduper }
              : {}),
          });
        });
        const shimKit = installed;
        if (shimKit === undefined) {
          throw new ApiError(502, 'upstream_error', 'shim install did not run');
        }
        const dispatcher = host.createDispatcher(engine, abort, undefined, {
          makeHTTP: shimKit.makeHTTP,
          ...(sharedCookies !== undefined ? { moduleCookies: () => sharedCookies } : {}),
        });
        // uData.pas:103-106: GetInfoFromURL seeds MANGAINFO.URL with
        // FillHost(Module.RootURL, AURL) before OnGetInfo — only 32/417
        // modules assign URL themselves. (The Clear of CoverLink /
        // NumChapter / chapter lists at :97-101 and the base-info restore
        // at :95/:140 are no-ops here: every call gets a fresh MANGAINFO.)
        const result = dispatcher.dispatch(descriptor, 'GetInfo', {
          url,
          mangaInfo: { url: fillHost(descriptor.rootURL, url) },
        });
        const lastPipeline = shimKit.lastHttpHandle()?.pipeline;
        const antiBot = antiBotCause(lastPipeline);
        let failure: ApiError | undefined;
        let info: NormalizedInfo | undefined;
        if (result.kind === 'failed') {
          failure = new ApiError(
            502,
            'upstream_error',
            `GetInfo failed: ${result.reason}${result.timedOut ? ' (deadline)' : ''}`,
            upstreamDetails(lastPipeline, 'module_error'),
          );
        } else if (result.kind !== 'code' || result.value !== NO_ERROR) {
          failure = new ApiError(
            502,
            'upstream_error',
            `GetInfo returned net_problem for ${url}${this.httpFailureDetail(engine, lastPipeline)}${
              antiBot !== undefined ? ` — blocked by ${antiBot}` : ''}`,
            upstreamDetails(lastPipeline, 'network'),
          );
        } else {
          info = this.readNormalizedInfo(engine.doStringSync.bind(engine));
          failure = this.blockedPageFailure(url, info, shimKit.lastHttpHandle()?.pipeline, antiBot);
        }
        // Site-availability opportunistic write: ONE seam point after
        // the dispatch — the §5.2 readback classifies the site's HTTP
        // state on success AND failure paths alike; an anti-bot page that
        // cost us the result is recorded as such (not left 'unknown').
        this.reportAvailability(
          descriptor.id,
          engine,
          failure !== undefined && antiBot !== undefined ? blockedOutcome(antiBot) : undefined,
        );
        if (sharedState !== undefined) {
          await sharedState.persist();
        }
        if (failure !== undefined || info === undefined) {
          throw failure ?? new ApiError(502, 'upstream_error', `GetInfo produced no result for ${url}`);
        }
        return info;
      } finally {
        await engine.dispose();
      }
    } finally {
      this.hosts.delete(host);
      await host.dispose();
    }
  }

  /**
   * The request-scoped HTTP object survives the dispatch on the engine
   * (same readback path MANGAINFO uses): after a net_problem its
   * ResultCode/ResultString name the failing hop — ResultString carries
   * the transport error text ('timeout', TLS failure…) or the response
   * status line (an error status with an empty body fails the
   * Document.Size>0 rule, e.g. a parked domain's 405). Without this the
   * upstream_error is an unattributable 'net_problem' (the MangaPark
   * incident: parked mirror + slow-origin 523s both rendered identically
   * silent). Reads are best-effort — a cleared env keeps the bare
   * message.
   */
  private httpFailureDetail(
    engine: { doStringSync: (code: string) => unknown },
    pipeline: HttpPipeline | undefined,
  ): string {
    // [plain-errors] (lens L-08) the pipeline's synthetic 500 is NOT an
    // HTTP status: with no response on record the transport's own text
    // stands alone ("getaddrinfo EAI_AGAIN …"), never "HTTP 500: …".
    if (pipeline !== undefined) {
      const detail = detailOfLastHop(pipeline);
      return detail === undefined ? '' : ` (${detail})`;
    }
    const read = readHttpOutcome(engine.doStringSync.bind(engine));
    if (read === undefined || read.resultString === '') {
      return '';
    }
    return ` (${read.resultString.slice(0, 200)})`;
  }

  /**
   * Classify the surviving request-scoped HTTP state into the
   * availability sink (never throws — a broken sink must not take the
   * info path down with it).
   */
  private reportAvailability(
    moduleId: string,
    engine: { doStringSync: (code: string) => unknown },
    override?: SiteAvailabilityOutcome,
  ): void {
    const sink = this.options.availabilitySink;
    if (sink === undefined) {
      return;
    }
    let outcome = override;
    if (outcome === undefined) {
      const read = readHttpOutcome(engine.doStringSync.bind(engine));
      if (read === undefined) {
        return;
      }
      outcome = classifyHttpOutcome(read.resultCode, read.resultString);
    }
    if (outcome === undefined) {
      return;
    }
    try {
      sink(moduleId, outcome);
    } catch {
      // fire-and-forget by contract
    }
  }

  /**
   * The "blocked page" rule (web-side; FMD2 has no equivalent seam).
   * FMD2's HTTP.GET succeeds whenever the body is non-empty
   * (httpsendthread.pas:717), so a 403 challenge page reaches the
   * module's parser, every XPath swallows, and GetInfoFromURL turns the
   * empty title into 'N/A' (uData.pas:137) — the desktop shows an empty
   * series the user immediately sees is broken. Unattended (favorites
   * checks, paste-URL follow) that silent result is the failure, and it
   * is treated exactly like FMD2's net_problem branch (the "cannot get
   * info" outcome, uGetMangaInfosThread.pas:93-96,135) when the result
   * has NO chapters and:
   * - the last hop was an anti-bot page (checkantibot.lua:5-12) —
   *   WHATEVER the title: 56 FMD2 modules take Title from //h1 or
   *   //title, which on the Cloudflare block page reads "Attention
   *   Required!", so the title proves nothing once the signature fired;
   * - or the title is the 'N/A' placeholder and the last hop was a plain
   *   HTTP failure (≥400, incl. the transport's synthetic 500). A titled
   *   0-chapter page behind a plain 4xx/5xx keeps succeeding (a real
   *   series with no chapters yet must stay followable).
   * A clean 2xx that parses to nothing keeps the FMD2 'N/A' parity.
   */
  private blockedPageFailure(
    url: string,
    info: NormalizedInfo,
    pipeline: HttpPipeline | undefined,
    antiBot: string | undefined,
  ): ApiError | undefined {
    if (info.chapterLinks.length > 0 || pipeline === undefined) {
      return undefined;
    }
    const untitled = info.title === MANGAINFO_TITLE_PLACEHOLDER;
    const code = Math.trunc(pipeline.resultCode);
    if (antiBot === undefined && (!untitled || code < 400)) {
      return undefined;
    }
    const status = detailOfLastHop(pipeline) ?? `HTTP ${String(code)}`;
    return new ApiError(
      502,
      'upstream_error',
      `GetInfo found ${untitled ? 'no title and no chapters' : 'no chapters'} for ${url} (${status})${
        antiBot !== undefined ? ` — blocked by ${antiBot}` : ''}`,
      upstreamDetails(pipeline, 'network'),
    );
  }

  /**
   * Read the MANGAINFO backing after a successful dispatch: scalar
   * fields one round-trip each, chapter TStrings by index — the same
   * host-side reads the e2e golden harness uses — then run §5.8.
   */
  private readNormalizedInfo(
    runLua: (code: string) => unknown,
  ): NormalizedInfo {
    const field = (name: string): string => String(runLua(`return MANGAINFO.${name}`) ?? '');
    const count = Number(runLua('return MANGAINFO.ChapterLinks.Count') ?? 0);
    const chapterLinks: string[] = [];
    const chapterNames: string[] = [];
    for (let i = 0; i < count; i += 1) {
      chapterLinks.push(String(runLua(`return MANGAINFO.ChapterLinks[${String(i)}]`) ?? ''));
      chapterNames.push(String(runLua(`return MANGAINFO.ChapterNames[${String(i)}]`) ?? ''));
    }
    const normalized = normalizeMangaInfo({
      url: field('URL'),
      title: field('Title'),
      altTitles: field('AltTitles'),
      authors: field('Authors'),
      artists: field('Artists'),
      genres: field('Genres'),
      status: field('Status'),
      summary: field('Summary'),
      coverLink: field('CoverLink'),
      link: field('Link'),
      chapterLinks,
      chapterNames,
    });
    return {
      title: normalized.title,
      altTitles: normalized.altTitles,
      authors: normalized.authors,
      artists: normalized.artists,
      genres: normalized.genres,
      status: normalized.status,
      summary: normalized.summary,
      coverLink: normalized.coverLink,
      url: normalized.url,
      link: normalized.link,
      chapterLinks: [...normalized.chapterLinks],
      chapterNames: [...normalized.chapterNames],
      numChapter: normalized.numChapter,
    };
  }
}

/** The anti-bot verdict on the dispatch's last hop (the shared
 * availability helper; read from the pipeline snapshot that survives a
 * module Reset). */
/**
 * [plain-errors] (lens L-05/L-08) The typed `details` of a GetInfo
 * `upstream_error`: WHY the site request failed — the operator's proxy,
 * our own outbound policy, an anti-bot page, the network/origin — and
 * the REAL HTTP status, only when the site actually answered (the
 * pipeline's synthetic 500 for a transport failure is not one).
 */
export function upstreamDetails(
  pipeline: HttpPipeline | undefined,
  fallback: UpstreamErrorDetails['cause'],
): UpstreamErrorDetails {
  const status = pipeline?.lastResponse?.resultCode;
  const httpStatus = status !== undefined && Number.isFinite(status) && status > 0 ? { httpStatus: Math.trunc(status) } : {};
  if (pipeline !== undefined && pipeline.lastResponse === undefined && isProxyFailureText(pipeline.resultString)) {
    return { cause: 'proxy' };
  }
  const hop = causeOfLastHop(pipeline);
  return { cause: hop ?? fallback, ...httpStatus };
}

function antiBotCause(pipeline: HttpPipeline | undefined): string | undefined {
  return antiBotCauseOf(pipeline?.lastResponse);
}

/** Shape used only for the log projection of a failed dispatch. */
export function summarizeLog(records: readonly HostLogRecord[]): string {
  return records.slice(-5).map((r) => r.message).join(' | ');
}

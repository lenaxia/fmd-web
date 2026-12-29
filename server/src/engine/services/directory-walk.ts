/**
 * §6.8 live-scrape directory walker — MOVED inside the engine by the
 * engine-boundary story: the walker drives the module's §5.2 directory
 * events (host MECHANISM); the catalog layer sees only the
 * DirectoryWalkPort through the facade.
 */
import { CatalogFallbackError, type CatalogEntry } from '@fmd/contract';
import type { EventDispatcher, LuaHostFactory, LuaModuleDescriptor } from '../contract.js';
import type { RegistrationRecord } from '../registry/capabilities.js';
import { DeadlineAbortHandle, createDeadlineCells } from '../lua/abort.js';
import type { HttpAbortHandle } from '../contract.js';
import { cancelWalkCell, createWalkCancelCell, isWalkCancelled } from './walk-cancel.js';
import { createMemoryLogger, TeeMemoryLogger, type MemoryLogger } from '../lua/logger.js';
import { withOptionValues } from '../lua/module-facade.js';
import { initShimsHook, installShims, loadRealModuleFile } from '../shims/install.js';
import { RecordedResponseResolver } from '../shims/http-shim.js';
import type { EgressPolicy, HttpTransportPort } from '../shims/http-shim.js';
import type { HostGatePort } from '../shims/http-hostgate.js';
import type { ProxyConfig } from '../shims/http-proxy.js';
import type { BypassExecutorPort } from '../sidecar/bypass-adapter.js';
import type { SwallowSharedDeduper } from '../shims/txquery-shim.js';
import type { HostLogRecord } from '@fmd/contract';
import { normalizeMangaInfo } from '../normalize/udata.js';
import type { ModuleSharedState } from '../state/module-state.js';
import {
  classifyHttpOutcome,
  readHttpOutcome,
  type AvailabilitySink,
} from './availability.js';

/**
 * §6.8 live-scrape directory walk: ONE pass of the FMD2 update-thread
 * directory algorithm (uUpdateThread.pas) against a real module file —
 *
 * 1. `GetDirectoryPageNumber` (PAGENUMBER in → READ BACK, §5.2) gives
 *    the site's directory page count. A failed/net_problem answer is a
 *    typed `walk_failed` — FMD2 would log-and-continue with 1 page, but
 *    a browse response must NEVER be a silently truncated directory.
 * 2. `GetNameAndLink` per page (`URL` = 0-based page index; modules do
 *    `URL + 1` against their pagination template, uUpdateThread loop
 *    parity). NAMES/LINKS are read back host-side after each call (the
 *    same runLua reads the e2e golden harness uses). ANY page failure
 *    discards the whole walk — never a partial page.
 * 3. Every (title, link) pair goes through the §5.8 post-processing
 *    pipeline (`normalizeMangaInfo`, uData.pas:85-207): title cleanup
 *    chain + the link fallback from URL (`removeHostFromURL`,
 *    uData.pas:111-113) — the same host-strip uUpdateThread.pas:236-239
 *    applies to update-list scraped links. Entries whose link reduces
 *    to '' are dropped (RemoveHostFromURLsPair :983 parity).
 *
 * Each walk runs one wasmoon engine created and disposed inside the
 * call (the engine-per-call model EngineInfoService uses), under the
 * §5.4 HTTP shims: egress policy, per-host gate, proxy, sidecar bypass.
 * The wall-clock story is the per-event deadline (§4) wired by the
 * dispatcher — every page event is bounded; the caller (the fallback
 * store) bounds WALKS with the update-lane slot budget.
 */

/** Directory entries exactly as the module wrote them (pre-§5.8). */
export interface RawDirectoryEntry {
  readonly title: string;
  readonly link: string;
}

/** Per-walk request options (§6.8 walk cancellation). */
export interface DirectoryWalkRequest {
  /**
   * Aborted when every browsing client waiting on this walk went away.
   * The walk then issues no further module HTTP: the hop already in
   * flight finishes (a synchronous hop cannot be pre-empted), every
   * later request, retry, redirect, host-gate wait and `sleep` is
   * refused, no further page is dispatched, and the walk rejects with
   * `CatalogFallbackError('walk_cancelled')`.
   */
  readonly signal?: AbortSignal;
}

/** Engine-internal walk request: the engine thread hands the walker
 * the SHARED cancel cell its main-side signal flips (the walk worker is
 * blocked in `Atomics.wait` during a hop — a message could not reach
 * it; shared memory can). */
export interface EngineDirectoryWalkRequest extends DirectoryWalkRequest {
  /** Int32Array over a SharedArrayBuffer; cell 0 !== 0 = cancelled. */
  readonly cancelCell?: Int32Array;
}

/** The module-API walk seam the fallback store consumes (§6.8). */
export interface DirectoryWalkPort {
  walk(moduleId: string, request?: DirectoryWalkRequest): Promise<readonly CatalogEntry[]>;
}

function walkCancelledError(): CatalogFallbackError {
  return new CatalogFallbackError(
    'walk_cancelled',
    'live directory walk cancelled: every browsing client waiting on it went away',
  );
}

/**
 * The walk's abort handle: the per-walk deadline handle OR the shared
 * cancel cell. Every HTTP request/retry/redirect, host-gate wait and
 * `sleep` consults `terminated`, so a cancelled walk stops issuing
 * module HTTP at the next request boundary.
 */
class WalkAbortHandle implements HttpAbortHandle {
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
    return isWalkCancelled(this.cancel) ? 'walk cancelled' : this.inner.reason;
  }
}

/** Sane ceiling on a module-reported directory page count — a hostile
 * PAGENUMBER (1e9) is a walk failure, never a truncated crawl. */
export const MAX_DIRECTORY_PAGES = 10_000;

export interface EngineDirectoryWalkerOptions {
  /** Synced lua tree root (`<dataDir>/lua`). */
  readonly luaRoot: string;
  /** Registry rows provider (re-read per walk — the registry can refresh). */
  readonly modules: () => readonly RegistrationRecord[];
  /** Live transport (LoopbackHttpTransport with the mock allow-list). */
  readonly transport: HttpTransportPort;
  /** Egress policy for module HTTP. */
  readonly egress: EgressPolicy;
  /** §5.4 per-host connection gate (limits + start-interval delays). */
  readonly hostGate?: HostGatePort;
  /** §5.6 run-level expression-failure dedup (shared with the run). */
  readonly swallowDeduper?: SwallowSharedDeduper;
  /** §4 structured-log tee (module print routing + WARNs). */
  readonly logSink?: (record: HostLogRecord) => void;
  /** Settings-resolved per-module proxy (§9/§10). */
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
   * via module_state at the end of the walk.
   */
  readonly moduleState?: (moduleId: string) => Promise<ModuleSharedState>;
  /**
   * Site-availability sink (dead-site discovery): after the walk (success
   * OR failure) the surviving request-scoped HTTP readback is classified
   * — transport/5xx → unreachable, 2xx/3xx → reachable, 4xx → nothing.
   * Fire-and-forget; never throws into the browse path.
   */
  readonly availabilitySink?: AvailabilitySink;
  /**
   * Lua host factory (injected by the composition root): constructs the
   * per-walk host behind the contract LuaHost interface — substitute
   * hosts (test doubles) wire in here without touching the walker.
   */
  readonly hostFactory: LuaHostFactory;
  /**
   * Awaited before every GetNameAndLink page. The engine thread uses it
   * to hand its serial slot to queued info/download ops between pages
   * (a walk is up to MAX_DIRECTORY_PAGES hops long); absent = the pages
   * run back to back.
   */
  readonly betweenPages?: () => Promise<void>;
}

/** no_error / net_problem (§5.2 dispatch result codes). */
const NO_ERROR = 0;

export class EngineDirectoryWalker implements DirectoryWalkPort {
  constructor(private readonly options: EngineDirectoryWalkerOptions) {}

  /** §6.8 capability check shared by the store's `supports()`. */
  canWalk(moduleId: string): boolean {
    const row = this.options.modules().find((m) => m.id === moduleId);
    return row?.capabilities.live_scrape_fallback === true;
  }

  async walk(moduleId: string, request: EngineDirectoryWalkRequest = {}): Promise<readonly CatalogEntry[]> {
    const cancel = request.cancelCell ?? createWalkCancelCell();
    const signal = request.signal;
    const onAbort = (): void => {
      cancelWalkCell(cancel);
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    try {
      return await this.walkWith(moduleId, cancel);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async walkWith(moduleId: string, cancel: Int32Array): Promise<readonly CatalogEntry[]> {
    if (isWalkCancelled(cancel)) {
      throw walkCancelledError();
    }
    const registration = this.options.modules().find((m) => m.id === moduleId);
    if (registration === undefined || registration.capabilities.live_scrape_fallback !== true) {
      throw new CatalogFallbackError(
        'fallback_unavailable',
        `module ${moduleId} is not registered (or declares no directory walk) — no catalog and no live fallback (§6.8)`,
      );
    }
    const sink = this.options.logSink;
    const logger: MemoryLogger = sink === undefined
      ? createMemoryLogger()
      : new TeeMemoryLogger(sink);
    const host = this.options.hostFactory.createHost(logger);
    try {
      const abort = new WalkAbortHandle(new DeadlineAbortHandle(createDeadlineCells()), cancel);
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
      const modulePath = `modules/${registration.file}`;
      const descriptors = await loadRealModuleFile(host, luaRoot, modulePath, hook);
      const loaded = descriptors.find((d) => d.id === moduleId) ?? descriptors[0];
      const descriptor = loaded === undefined ? undefined : withOptionValues(loaded, this.options.optionValuesFor?.(loaded.id));
      if (descriptor === undefined) {
        throw new CatalogFallbackError('walk_failed', `module ${moduleId} failed to initialize`);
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
            ...(this.options.hostGate !== undefined ? { gate: this.options.hostGate } : {}),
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
          throw new CatalogFallbackError('walk_failed', 'shim install did not run');
        }
        const dispatcher = host.createDispatcher(engine, abort, undefined, {
          makeHTTP: shimKit.makeHTTP,
          ...(sharedCookies !== undefined ? { moduleCookies: () => sharedCookies } : {}),
        });
        const runLua = (code: string): unknown => engine.doStringSync(code);
        // Site-availability opportunistic write: ONE seam point around
        // the whole walk — the surviving HTTP readback classifies the
        // site whether the walk succeeded or threw (a dead mirror fails
        // GetDirectoryPageNumber/GetNameAndLink with the transport error
        // still on the HTTP object).
        try {
          const raw = await walkDirectory(dispatcher, descriptor, runLua, this.options.betweenPages, cancel);
          if (sharedState !== undefined) {
            await sharedState.persist();
          }
          return normalizeDirectoryEntries(raw);
        } catch (cause: unknown) {
          // A hop refused BECAUSE the walk was cancelled surfaces as a
          // failed page — report the cancellation, not a site failure.
          throw isWalkCancelled(cancel) ? walkCancelledError() : cause;
        } finally {
          // A cancelled walk's refused request is no evidence about the
          // site: never classify it into the availability record.
          if (!isWalkCancelled(cancel)) {
            this.reportAvailability(descriptor.id, runLua);
          }
        }
      } finally {
        await engine.dispose();
      }
    } finally {
      await host.dispose();
    }
  }

  /** Classify the surviving HTTP readback into the sink (never throws). */
  private reportAvailability(moduleId: string, runLua: (code: string) => unknown): void {
    const sink = this.options.availabilitySink;
    if (sink === undefined) {
      return;
    }
    const read = readHttpOutcome(runLua);
    if (read === undefined) {
      return;
    }
    const outcome = classifyHttpOutcome(read.resultCode, read.resultString);
    if (outcome === undefined) {
      return;
    }
    try {
      sink(moduleId, outcome);
    } catch {
      // fire-and-forget by contract
    }
  }
}

/** The uUpdateThread directory loop: page count → per-page pair
 * harvest; ANY failure throws `walk_failed` (never partial). */
async function walkDirectory(
  dispatcher: EventDispatcher,
  descriptor: LuaModuleDescriptor,
  runLua: (code: string) => unknown,
  betweenPages: (() => Promise<void>) | undefined,
  cancel: Int32Array,
): Promise<readonly RawDirectoryEntry[]> {
  const pages = readDirectoryPageCount(dispatcher, descriptor);
  const raw: RawDirectoryEntry[] = [];
  for (let page = 0; page < pages; page += 1) {
    if (betweenPages !== undefined) {
      await betweenPages();
    }
    // Cancelled while this walk waited for its turn (or during the page
    // that just finished): dispatch nothing more.
    if (isWalkCancelled(cancel)) {
      throw walkCancelledError();
    }
    const result = dispatcher.dispatch(descriptor, 'GetNameAndLink', { url: String(page) });
    if (result.kind === 'failed') {
      throw new CatalogFallbackError(
        'walk_failed',
        `GetNameAndLink failed on page ${page}: ${result.reason}${result.timedOut ? ' (deadline)' : ''}`,
      );
    }
    if (result.kind !== 'code' || result.value !== NO_ERROR) {
      throw new CatalogFallbackError('walk_failed', `GetNameAndLink returned net_problem on page ${page}`);
    }
    raw.push(...readNamesAndLinks(runLua));
  }
  return raw;
}

/** GetDirectoryPageNumber with the §5.2 PAGENUMBER read-back. */
function readDirectoryPageCount(
  dispatcher: EventDispatcher,
  descriptor: LuaModuleDescriptor,
): number {
  if (descriptor.eventHandlers['GetDirectoryPageNumber'] === undefined) {
    return 1; // static TotalDirectory modules are not §6.8-capable anyway
  }
  const result = dispatcher.dispatch(descriptor, 'GetDirectoryPageNumber', {
    pageNumber: 1,
    workPtr: 0,
  });
  if (result.kind === 'failed') {
    throw new CatalogFallbackError(
      'walk_failed',
      `GetDirectoryPageNumber failed: ${result.reason}${result.timedOut ? ' (deadline)' : ''}`,
    );
  }
  if (result.kind !== 'code' || result.value !== NO_ERROR) {
    throw new CatalogFallbackError('walk_failed', 'GetDirectoryPageNumber returned net_problem');
  }
  const reported = result.readBack['PAGENUMBER'];
  const pages =
    typeof reported === 'number' && Number.isFinite(reported) ? Math.trunc(reported) : 1;
  if (pages > MAX_DIRECTORY_PAGES) {
    throw new CatalogFallbackError(
      'walk_failed',
      `module reported ${pages} directory pages (over the ${MAX_DIRECTORY_PAGES} safety ceiling)`,
    );
  }
  return Math.max(1, pages);
}

/** Host-side NAMES/LINKS read-back after one GetNameAndLink call —
 * the same runLua reads the e2e golden harness uses. Pairs zip to the
 * SHORTER list (defensive: FMD2 assumes parallel lists). */
function readNamesAndLinks(runLua: (code: string) => unknown): readonly RawDirectoryEntry[] {
  const nameCount = Number(runLua('return NAMES.Count') ?? 0);
  const linkCount = Number(runLua('return LINKS.Count') ?? 0);
  const count = Math.max(0, Math.min(Math.trunc(nameCount), Math.trunc(linkCount)));
  const pairs: RawDirectoryEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    pairs.push({
      title: String(runLua(`return NAMES[${String(i)}]`) ?? ''),
      link: String(runLua(`return LINKS[${String(i)}]`) ?? ''),
    });
  }
  return pairs;
}

/** §5.8 pipeline over the scraped pairs (see module doc): title cleanup
 * chain + link fallback from URL (host strip, uData.pas:111-113);
 * link-less entries are dropped (uBaseUnit.pas:983 pair parity). */
export function normalizeDirectoryEntries(
  raw: readonly RawDirectoryEntry[],
): readonly CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const pair of raw) {
    const normalized = normalizeMangaInfo({
      url: pair.link,
      title: pair.title,
      link: '',
      chapterLinks: [],
      chapterNames: [],
    });
    if (normalized.link === '') {
      continue;
    }
    entries.push({
      link: normalized.link,
      title: normalized.title,
      alttitles: '',
      authors: '',
      artists: '',
      genres: '',
      status: '',
      summary: '',
      numChapter: 0,
      jdn: 0,
    });
  }
  return entries;
}

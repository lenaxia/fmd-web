import { Agent as UndiciAgent, fetch as undiciFetch, type Dispatcher, type Response } from 'undici';
import { EgressPolicy } from './http-egress.js';
import {
  guardedConnector,
  PrivateAddressRefusedError,
  systemResolveAll,
  type ResolveAll,
} from './private-address.js';
import { describeProxySelection, normalizeProxyConfig, type ProxyConfig } from './http-proxy.js';
import {
  allowListRefusal,
  type HttpTransportPort,
  type RawHttpRequest,
  type RawHttpResult,
  type RawProxy,
} from './http-transport.js';

/**
 * Outbound policy (NORTHSTAR §3 "module-validated outbound"; operator
 * review F4 + NEW-3): the ONE rule set every module/site HTTP hop obeys,
 * whichever transport carries it.
 *
 * 1. Host allow-list: loopback is always allowed (the hermetic posture,
 *    DESIGN §13); any other host needs an exact FMD_HTTP_ALLOW_HOSTS
 *    entry, or `*`. Same semantics as LoopbackHttpTransport.
 * 2. SSRF guard: private/link-local IP literals are refused unless the
 *    allow-list names them (EgressPolicy, with loopback re-admitted
 *    exactly as the assembly does for module HTTP). `*` does not
 *    re-admit private ranges. Rule 2b, resolve-then-connect: a DIRECT
 *    hop's hostname is resolved where the socket is made (the transport
 *    worker's lookup hook; the undici guarded connector here) and EVERY
 *    address is range-checked there (private-address.ts); the
 *    socket connects only to the checked addresses, so a DNS answer
 *    that changes between check and connect (rebinding) has nothing to
 *    change. Loopback names → loopback addresses and exact allow-list
 *    names stay admitted by design; `*` admits no private address.
 * 3. Proxy, fail closed: when the module's effective proxy is set,
 *    every hop goes through it. A dead proxy fails the request; there is
 *    no direct fallback. The proxy host itself must pass rule 1 (the
 *    transport worker refuses a non-allow-listed proxy host too).
 *
 * FMD2 parity: every THTTPSendThread starts with the default proxy
 * (httpsendthread.pas:518) and the per-module override is applied on
 * top (WebsiteModules.pas:368-378); the page-image GET rides that same
 * object (uDownloadsManager.pas DownloadImage). No bundled Lua module
 * calls SetProxy, so pinning the operator's proxy changes nothing for
 * module code while making the setting impossible to bypass.
 *
 * Two carriers apply it:
 * - the synchronous §5.4 transport (engine HTTP objects) through
 *   {@link OutboundPolicy.enforce};
 * - async main-thread fetches (page images, covers) through
 *   {@link OutboundPolicy.fetch}, which follows redirects by hand so
 *   every hop is re-checked.
 */

/** FMD2 FMaxRedirect (httpsendthread.pas:516). */
export const MAX_OUTBOUND_REDIRECTS = 5;

/** The refusal prefix every policy denial carries (stable for logs/tests). */
export const OUTBOUND_REFUSED = 'outbound refused';

export interface OutboundPolicyOptions {
  /** FMD_HTTP_ALLOW_HOSTS entries (exact hostnames, or `*`). */
  readonly allowedHosts?: readonly string[];
  /**
   * The module's effective proxy (module override, else global). An
   * absent/null/empty-type config means direct.
   */
  readonly proxy?: ProxyConfig | null;
  /** Shared dispatcher cache (see {@link OutboundPolicies}). */
  readonly dispatchers?: DispatcherCache;
  /**
   * The resolver behind the resolve-then-connect guard (default: the
   * system resolver). Tests inject answers (a rebinding DNS server).
   */
  readonly resolveAll?: ResolveAll;
}

export interface OutboundVerdict {
  readonly allowed: boolean;
  readonly reason: string;
}

/** A policy denial (thrown by {@link OutboundPolicy.fetch}). */
export class OutboundRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'OutboundRefusedError';
  }
}

export function isLoopbackHost(host: string): boolean {
  const s = host.toLowerCase();
  return (
    s === 'localhost' ||
    s.endsWith('.localhost') ||
    s.startsWith('127.') ||
    s === '::1' ||
    s === '[::1]'
  );
}

/** Rule 1 (LoopbackHttpTransport parity). */
export function hostAllowed(host: string, allowedHosts: readonly string[]): boolean {
  const lower = host.toLowerCase();
  return isLoopbackHost(lower) || allowedHosts.includes('*') || allowedHosts.includes(lower);
}

function activeProxy(proxy: ProxyConfig | null | undefined): ProxyConfig | undefined {
  if (proxy === undefined || proxy === null) {
    return undefined;
  }
  const normalized = normalizeProxyConfig(proxy.type, proxy.host, proxy.port, proxy.user, proxy.pass);
  return normalized.type === '' || normalized.host === '' ? undefined : normalized;
}

function proxyKey(proxy: ProxyConfig): string {
  return JSON.stringify([proxy.type, proxy.host, proxy.port, proxy.user, proxy.pass]);
}

function proxyLabel(proxy: ProxyConfig): string {
  return `${proxy.type} proxy ${proxy.host}:${proxy.port === '' ? (proxy.type === 'HTTP' ? '8080' : '1080') : proxy.port}`;
}

/**
 * One undici dispatcher per distinct proxy config (plus one guarded
 * DIRECT dispatcher per allow-list + resolver), closed on dispose.
 */
export class DispatcherCache {
  private readonly byKey = new Map<string, Dispatcher>();
  private readonly directByResolver = new Map<ResolveAll, Map<string, Dispatcher>>();

  /**
   * The direct-hop dispatcher: every new connection resolves through
   * {@link guardedConnector} (resolve once, check every address, connect
   * only to what was checked).
   */
  direct(allowedHosts: readonly string[], resolveAll: ResolveAll): Dispatcher {
    let byHosts = this.directByResolver.get(resolveAll);
    if (byHosts === undefined) {
      byHosts = new Map<string, Dispatcher>();
      this.directByResolver.set(resolveAll, byHosts);
    }
    const key = JSON.stringify([...allowedHosts].sort());
    let dispatcher = byHosts.get(key);
    if (dispatcher === undefined) {
      dispatcher = new UndiciAgent({ connect: guardedConnector(allowedHosts, resolveAll) });
      byHosts.set(key, dispatcher);
    }
    return dispatcher;
  }

  get(proxy: ProxyConfig): Dispatcher {
    const key = proxyKey(proxy);
    let dispatcher = this.byKey.get(key);
    if (dispatcher === undefined) {
      const selected = describeProxySelection(proxy).agent;
      if (selected === undefined) {
        throw new Error(`no dispatcher for proxy type ${JSON.stringify(proxy.type)}`);
      }
      dispatcher = selected;
      this.byKey.set(key, dispatcher);
    }
    return dispatcher;
  }

  async close(): Promise<void> {
    const all = [...this.byKey.values()];
    for (const byHosts of this.directByResolver.values()) {
      all.push(...byHosts.values());
    }
    this.byKey.clear();
    this.directByResolver.clear();
    await Promise.allSettled(all.map((d): Promise<void> => d.close()));
  }
}

export interface OutboundFetchInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

const CREDENTIAL_HEADERS = new Set(['cookie', 'authorization', 'proxy-authorization']);

/** Request headers minus the credential-bearing ones (cross-origin redirect hop). */
export function stripCredentialHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]): boolean => !CREDENTIAL_HEADERS.has(name.toLowerCase())),
  );
}

function causeText(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message !== '') {
    return cause.message;
  }
  return error.message;
}

/** The connect-time refusal anywhere in an error's cause chain. */
function privateRefusalIn(error: unknown): PrivateAddressRefusedError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof PrivateAddressRefusedError) {
      return current;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export class OutboundPolicy {
  private readonly allowedHosts: readonly string[];
  private readonly egress: EgressPolicy;
  private readonly proxyConfig: ProxyConfig | undefined;
  private readonly dispatchers: DispatcherCache;
  private readonly ownsDispatchers: boolean;
  private readonly resolveAll: ResolveAll;

  constructor(options: OutboundPolicyOptions = {}) {
    this.allowedHosts = (options.allowedHosts ?? []).map((h): string => h.toLowerCase());
    this.egress = new EgressPolicy({ allow: [...this.allowedHosts, '127.0.0.1', 'localhost', '::1'] });
    this.proxyConfig = activeProxy(options.proxy);
    this.ownsDispatchers = options.dispatchers === undefined;
    this.dispatchers = options.dispatchers ?? new DispatcherCache();
    this.resolveAll = options.resolveAll ?? systemResolveAll;
  }

  /** The proxy every hop must use (undefined = direct). */
  get proxy(): ProxyConfig | undefined {
    return this.proxyConfig;
  }

  /** Rules 1 + 2 (+ the proxy host under rule 1) for one hop URL. */
  check(url: string): OutboundVerdict {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { allowed: false, reason: `${OUTBOUND_REFUSED}: not an absolute url: ${url}` };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { allowed: false, reason: `${OUTBOUND_REFUSED}: scheme ${parsed.protocol} is not http(s)` };
    }
    const host = parsed.hostname;
    if (!hostAllowed(host, this.allowedHosts)) {
      return {
        allowed: false,
        reason: allowListRefusal(host),
      };
    }
    // The NORMALIZED href: WHATWG parsing turns http://2130706433/ and
    // http://0x7f.1/ into 127.0.0.1 — the literal guard must see the
    // host the socket will see.
    const egress = this.egress.check(parsed.href);
    if (!egress.allowed) {
      return { allowed: false, reason: `${OUTBOUND_REFUSED}: ${egress.reason}` };
    }
    const proxy = this.proxyConfig;
    if (proxy !== undefined && !hostAllowed(proxy.host, this.allowedHosts)) {
      return {
        allowed: false,
        reason: allowListRefusal(proxy.host, 'proxy host'),
      };
    }
    return { allowed: true, reason: '' };
  }

  /** The hop-level descriptor the §5.4 transport worker understands. */
  rawProxy(): RawProxy | undefined {
    const proxy = this.proxyConfig;
    if (proxy === undefined) {
      return undefined;
    }
    return {
      type: proxy.type === 'HTTP' ? 'HTTP' : proxy.type === 'SOCKS4' ? 'SOCKS4' : 'SOCKS5',
      host: proxy.host,
      port: proxy.port,
      user: proxy.user,
      pass: proxy.pass,
    };
  }

  /**
   * Wrap a synchronous transport: refused hops never reach it, and when
   * a proxy is set every hop carries it (whatever the HTTP object's own
   * SetProxy state says).
   */
  enforce(transport: HttpTransportPort): HttpTransportPort {
    return {
      send: (request: RawHttpRequest): RawHttpResult => {
        const verdict = this.check(request.url);
        if (!verdict.allowed) {
          return {
            ok: false,
            error: verdict.reason,
            status: 0,
            statusText: '',
            headers: [],
            setCookie: [],
            body: new Uint8Array(0),
            refused: true,
          };
        }
        const proxy = this.rawProxy();
        if (proxy === undefined) {
          return transport.send(request);
        }
        return transport.send({ ...request, proxy });
      },
    };
  }

  /**
   * Async fetch under the policy: every hop (including each redirect
   * target, at most {@link MAX_OUTBOUND_REDIRECTS}) is checked, and a set
   * proxy carries every hop. Refusals throw {@link OutboundRefusedError};
   * transport failures through a proxy name it.
   */
  async fetch(url: string, init: OutboundFetchInit = {}): Promise<Response> {
    const proxy = this.proxyConfig;
    // direct hops ride the guarded dispatcher (rule 2b); proxied hops
    // are resolved by the proxy (documented boundary, private-address.ts)
    const dispatcher =
      proxy === undefined ? this.dispatchers.direct(this.allowedHosts, this.resolveAll) : this.dispatchers.get(proxy);
    let target = url;
    let method = init.method ?? 'GET';
    let headers: Record<string, string> | undefined = init.headers !== undefined ? { ...init.headers } : undefined;
    for (let hop = 0; ; hop += 1) {
      const verdict = this.check(target);
      if (!verdict.allowed) {
        throw new OutboundRefusedError(verdict.reason);
      }
      let response: Response;
      try {
        response = await undiciFetch(target, {
          method,
          ...(headers !== undefined ? { headers: { ...headers } } : {}),
          ...(init.signal !== undefined ? { signal: init.signal } : {}),
          redirect: 'manual',
          dispatcher,
        });
      } catch (error: unknown) {
        const refusal = privateRefusalIn(error);
        if (refusal !== undefined) {
          // the connect-time guard refused the resolved address: a
          // policy denial like any other (not retried, not a net error)
          throw new OutboundRefusedError(refusal.message);
        }
        if (proxy !== undefined && !(init.signal?.aborted ?? false)) {
          throw new Error(`proxy request failed via ${proxyLabel(proxy)}: ${causeText(error)}`, { cause: error });
        }
        throw error;
      }
      const location = response.headers.get('location');
      if (response.status < 300 || response.status > 399 || location === null || location === '') {
        return response;
      }
      await response.body?.cancel();
      if (hop >= MAX_OUTBOUND_REDIRECTS) {
        throw new Error(`too many redirects (> ${String(MAX_OUTBOUND_REDIRECTS)}) from ${url}`);
      }
      const next = new URL(location, target);
      if (headers !== undefined && next.origin !== new URL(target).origin) {
        // A cross-origin redirect never carries the module's credentials
        // (the Fetch spec's Authorization rule, extended to Cookie): the
        // session cookie for site A must not reach host B.
        headers = stripCredentialHeaders(headers);
      }
      target = next.toString();
      if (response.status === 303) {
        method = 'GET';
      }
    }
  }

  /** Close the dispatchers this policy created (a shared cache is the owner's). */
  async close(): Promise<void> {
    if (this.ownsDispatchers) {
      await this.dispatchers.close();
    }
  }
}

/**
 * The process-level factory: one allow-list, per-module effective proxy,
 * shared dispatchers. The assembly builds one and disposes it on drain.
 */
export class OutboundPolicies {
  private readonly dispatchers = new DispatcherCache();

  constructor(
    private readonly options: {
      readonly allowedHosts: readonly string[];
      readonly proxyFor?: (moduleId: string) => ProxyConfig | null | undefined;
      /** Resolver seam for the resolve-then-connect guard (tests). */
      readonly resolveAll?: ResolveAll;
    },
  ) {}

  forModule(moduleId: string): OutboundPolicy {
    return new OutboundPolicy({
      allowedHosts: this.options.allowedHosts,
      proxy: this.options.proxyFor?.(moduleId) ?? null,
      dispatchers: this.dispatchers,
      ...(this.options.resolveAll !== undefined ? { resolveAll: this.options.resolveAll } : {}),
    });
  }

  async dispose(): Promise<void> {
    await this.dispatchers.close();
  }
}

/**
 * The engine-shim seam: pin a settings proxy on a transport (installShims
 * applies it to every HTTP object it binds). The allow-list stays with
 * the transport and the pipeline's EgressPolicy there.
 */
export function withEnforcedProxy(
  transport: HttpTransportPort,
  proxy: ProxyConfig | null | undefined,
): HttpTransportPort {
  const pinned = activeProxy(proxy);
  if (pinned === undefined) {
    return transport;
  }
  const raw = new OutboundPolicy({ proxy: pinned }).rawProxy();
  return {
    send: (request: RawHttpRequest): RawHttpResult =>
      transport.send(raw === undefined ? request : { ...request, proxy: raw }),
  };
}

/** The fetch shape the sync layer injects (global WHATWG types). */
export type PlatformFetch = (url: string, init: RequestInit) => Promise<Response_>;
type Response_ = globalThis.Response;

/**
 * Platform (non-module) outbound — GitHub module-tree sync and FMD2-DB
 * catalog sync (story 07 follow-up: they went direct even with a proxy
 * configured). The operator's GLOBAL proxy is read at call time (a
 * settings change applies to the next request) and, when set, carries
 * every request — fail closed: a dead proxy fails the sync, nothing
 * falls back to a direct connection. No proxy = Node's global fetch,
 * exactly as before. FMD2 parity: every THTTPSendThread, the updater's
 * included, starts from the default proxy (httpsendthread.pas:518).
 * These hosts are fixed platform endpoints (api.github.com, codeload,
 * raw.githubusercontent.com or the operator's FMD_DB_URL), so the
 * module allow-list and the private-address guard do not apply here.
 */
export function createProxiedFetch(proxyOf: () => ProxyConfig | null | undefined): {
  readonly fetch: PlatformFetch;
  close(): Promise<void>;
} {
  const dispatchers = new DispatcherCache();
  const proxiedFetch = async (url: string, init: RequestInit): Promise<Response_> => {
    const proxy = activeProxy(proxyOf());
    if (proxy === undefined) {
      return fetch(url, init);
    }
    try {
      const response = await undiciFetch(url, {
        ...(init as unknown as Parameters<typeof undiciFetch>[1]),
        dispatcher: dispatchers.get(proxy),
      });
      return response as unknown as Response_;
    } catch (error: unknown) {
      if (init.signal?.aborted ?? false) {
        throw error;
      }
      throw new Error(`proxy request failed via ${proxyLabel(proxy)}: ${causeText(error)}`, { cause: error });
    }
  };
  return { fetch: proxiedFetch, close: (): Promise<void> => dispatchers.close() };
}

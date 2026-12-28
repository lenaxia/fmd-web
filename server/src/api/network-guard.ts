/**
 * Network guard — the reverse proxy is REQUIRED (owner ruling
 * 2026-12-27, docs/DESIGN-NORTHSTAR.md §4 assumption 2 / §5 REVERSED).
 *
 * fmd-web performs no user auth (R4: one script token, never a gate);
 * the reverse proxy in front of it owns user authentication. This
 * module enforces the deployment shape that ruling relies on, on EVERY
 * HTTP request (Fastify `onRequest` hook) and EVERY `/ws` upgrade:
 *
 * 1. Peer admission. Only loopback peers and the addresses listed in
 *    FMD_TRUSTED_PROXIES (IPs, CIDRs, or hostnames such as the compose
 *    service name `proxy`, re-resolved on a short TTL) reach the app.
 *    Anything else is a 403 naming the setting (FMD_ALLOW_DIRECT=1 is
 *    the loudly-logged test-only escape hatch). `GET|HEAD /healthz`
 *    and `/readyz` are exempt so probes keep working.
 * 2. Host validation (DNS rebinding). The authority the browser used
 *    (X-Forwarded-Host from a TRUSTED proxy, else Host) must be one of
 *    FMD_PUBLIC_ORIGIN's hosts; a loopback peer talking directly must
 *    use a loopback name. X-Forwarded-* from any other peer is ignored.
 *    FMD_PUBLIC_ORIGIN is mandatory once any proxy is trusted (boot
 *    refusal otherwise), so the allowed host is never derived from a
 *    client-controllable X-Forwarded-Host.
 * 3. Origin validation (CSRF / cross-site WebSocket hijacking). A
 *    state-changing request (any method but GET/HEAD/OPTIONS) and every
 *    WS upgrade must carry no Origin (a non-browser client) or the
 *    app's own origin; `Origin: null` and a cross-site/same-site
 *    Sec-Fetch-Site with no Origin are refused. Content type does not
 *    matter, so text/plain and multipart "simple" requests are covered.
 *
 * Refusals are the §10 envelope (`{ error: { code, message, details } }`)
 * with `details.reason` + `details.setting` + `details.docs`.
 */
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { ApiErrorCode } from '@fmd/contract';

export const REVERSE_PROXY_DOCS = 'docs/REVERSE-PROXY.md';

/** Parsed FMD_TRUSTED_PROXIES / FMD_PUBLIC_ORIGIN / FMD_ALLOW_DIRECT. */
export interface NetworkGuardConfig {
  /** IP literals + CIDRs (normalized `addr/prefix`). */
  readonly trustedProxyCidrs: readonly string[];
  /** Hostnames resolved at request time (e.g. the compose service `proxy`). */
  readonly trustedProxyHosts: readonly string[];
  /**
   * Normalized origins (`https://fmd.example.com`). REQUIRED whenever a
   * trusted proxy is configured ({@link assertPinnedWhenProxied}); empty
   * only for loopback-only (and FMD_ALLOW_DIRECT test) deployments.
   */
  readonly publicOrigins: readonly string[];
  /** FMD_ALLOW_DIRECT=1: any peer is admitted (testing only). */
  readonly allowDirect: boolean;
}

export const STRICT_NETWORK_GUARD_CONFIG: NetworkGuardConfig = {
  trustedProxyCidrs: [],
  trustedProxyHosts: [],
  publicOrigins: [],
  allowDirect: false,
};

export class NetworkGuardConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkGuardConfigError';
  }
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[\s,]+/)
    .map((part): string => part.trim())
    .filter((part): boolean => part !== '');
}

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function parseTrustedEntry(entry: string): { cidr: string } | { host: string } {
  const slash = entry.indexOf('/');
  const addr = slash === -1 ? entry : entry.slice(0, slash);
  const family = isIP(addr);
  if (family !== 0) {
    const max = family === 4 ? 32 : 128;
    const prefix = slash === -1 ? max : Number(entry.slice(slash + 1));
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || (slash !== -1 && !/^\d+$/.test(entry.slice(slash + 1)))) {
      throw new NetworkGuardConfigError(`FMD_TRUSTED_PROXIES: invalid prefix length in ${JSON.stringify(entry)}`);
    }
    if (prefix === 0) {
      // A /0 would trust EVERY peer's X-Forwarded-* — spoofable host
      // headers for the whole internet. That is not a proxy list.
      throw new NetworkGuardConfigError(
        `FMD_TRUSTED_PROXIES: ${JSON.stringify(entry)} trusts every address — list your proxy's address instead (FMD_ALLOW_DIRECT=1 is the explicit test-only switch)`,
      );
    }
    // Peers are normalized (`::ffff:10.0.0.1` → `10.0.0.1`), so an
    // IPv4-mapped entry becomes its IPv4 subnet; a mapped prefix below
    // /96 spans non-mapped IPv6 space and is not a proxy list.
    const normalized = normalizePeer(addr);
    let effectivePrefix = prefix;
    if (family === 6 && isIP(normalized) === 4) {
      if (prefix < 96) {
        throw new NetworkGuardConfigError(
          `FMD_TRUSTED_PROXIES: ${JSON.stringify(entry)} — an IPv4-mapped prefix must be /96 or longer (write the IPv4 CIDR instead)`,
        );
      }
      effectivePrefix = slash === -1 ? 32 : prefix - 96;
    }
    const cidr = `${normalized}/${String(effectivePrefix)}`;
    try {
      new BlockList().addSubnet(normalized, effectivePrefix, isIP(normalized) === 4 ? 'ipv4' : 'ipv6');
    } catch {
      throw new NetworkGuardConfigError(`FMD_TRUSTED_PROXIES: ${JSON.stringify(entry)} is not a valid CIDR`);
    }
    return { cidr };
  }
  if (slash === -1 && HOSTNAME_RE.test(entry)) {
    return { host: entry.toLowerCase() };
  }
  throw new NetworkGuardConfigError(
    `FMD_TRUSTED_PROXIES: ${JSON.stringify(entry)} is not an IP address, CIDR or hostname`,
  );
}

function parsePublicOrigin(entry: string): string {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    throw new NetworkGuardConfigError(`FMD_PUBLIC_ORIGIN: ${JSON.stringify(entry)} is not a URL (expected e.g. https://fmd.example.com)`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NetworkGuardConfigError(`FMD_PUBLIC_ORIGIN: ${JSON.stringify(entry)} must be http(s)`);
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new NetworkGuardConfigError(
      `FMD_PUBLIC_ORIGIN: ${JSON.stringify(entry)} must be a bare origin (scheme://host[:port]) — fmd-web is served at the root of its host`,
    );
  }
  return url.origin;
}

/** Parse the guard env (throws {@link NetworkGuardConfigError} on a bad value — fail closed, never widen). */
export function loadNetworkGuardConfig(env: Record<string, string | undefined>): NetworkGuardConfig {
  const cidrs: string[] = [];
  const hosts: string[] = [];
  for (const entry of splitList(env['FMD_TRUSTED_PROXIES'])) {
    const parsed = parseTrustedEntry(entry);
    if ('cidr' in parsed) {
      cidrs.push(parsed.cidr);
    } else {
      hosts.push(parsed.host);
    }
  }
  const origins = [...new Set(splitList(env['FMD_PUBLIC_ORIGIN']).map(parsePublicOrigin))];
  const direct = (env['FMD_ALLOW_DIRECT'] ?? '').trim();
  if (direct !== '' && direct !== '0' && direct !== '1') {
    throw new NetworkGuardConfigError(`FMD_ALLOW_DIRECT must be 1 or 0 (unset = 0), got ${JSON.stringify(direct)}`);
  }
  const config: NetworkGuardConfig = {
    trustedProxyCidrs: cidrs,
    trustedProxyHosts: hosts,
    publicOrigins: origins,
    allowDirect: direct === '1',
  };
  assertPinnedWhenProxied(config);
  return config;
}

/**
 * A trusted proxy REQUIRES FMD_PUBLIC_ORIGIN (PR #3 review, finding 2).
 * Without a pinned origin the only notion of "our host" would be the
 * X-Forwarded-Host the trusted peer sends — and when that peer address
 * is shared with other software (loopback, a Docker bridge gateway), a
 * DNS-rebound page reaching it can send any X-Forwarded-Host it likes,
 * becoming same-origin with the app (token read + rotate). There is no
 * header-only way to tell that page from the real proxy, so the boot
 * refuses instead of guessing.
 */
export function assertPinnedWhenProxied(config: NetworkGuardConfig): void {
  const proxies = [...config.trustedProxyCidrs, ...config.trustedProxyHosts];
  if (proxies.length > 0 && config.publicOrigins.length === 0) {
    throw new NetworkGuardConfigError(
      `FMD_PUBLIC_ORIGIN is required when FMD_TRUSTED_PROXIES is set (${proxies.join(', ')}): set it to the URL people type, ` +
        `e.g. FMD_PUBLIC_ORIGIN=https://fmd.example.com — without it a DNS-rebinding page that reaches the proxy address could ` +
        `choose its own X-Forwarded-Host`,
    );
  }
}

/** `::ffff:10.0.0.1` → `10.0.0.1`; `fe80::1%eth0` → `fe80::1`; lower-case. */
export function normalizePeer(address: string): string {
  let value = address.trim().toLowerCase();
  const zone = value.indexOf('%');
  if (zone !== -1) {
    value = value.slice(0, zone);
  }
  if (value.startsWith('::ffff:') && isIP(value.slice(7)) === 4) {
    return value.slice(7);
  }
  return value;
}

function ipFamily(address: string): 'ipv4' | 'ipv6' | undefined {
  const family = isIP(address);
  return family === 4 ? 'ipv4' : family === 6 ? 'ipv6' : undefined;
}

export function isLoopbackAddress(address: string): boolean {
  const peer = normalizePeer(address);
  if (isIP(peer) === 4) {
    return peer.startsWith('127.');
  }
  return peer === '::1';
}

/** Split an authority (`host[:port]`, `[v6]:port`) into hostname + port. */
function parseAuthority(authority: string): { hostname: string; port: string } | undefined {
  const value = authority.trim().toLowerCase();
  if (value === '' || /[\s/?#@\\]/.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(`http://${value}`);
    if (url.host === '' || url.username !== '' || url.password !== '') {
      return undefined;
    }
    // URL drops :80 for http — keep the port the client actually sent.
    const explicitPort = /:(\d+)$/.exec(value)?.[1] ?? '';
    return { hostname: url.hostname, port: explicitPort };
  } catch {
    return undefined;
  }
}

/** Names only the local machine can answer for (RFC 6761 + literals). */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  if (host === '[::1]') {
    return true;
  }
  return isIP(host) === 4 && host.startsWith('127.');
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) {
    return undefined;
  }
  // Chained proxies append: the FIRST entry is the client-facing value.
  const first = raw.split(',')[0]?.trim();
  return first === undefined || first === '' ? undefined : first;
}

export type RefusalReason = 'untrusted_peer' | 'host_not_allowed' | 'cross_origin';

export interface GuardRefusal {
  readonly ok: false;
  readonly status: 403 | 421;
  readonly reason: RefusalReason;
  readonly message: string;
  readonly setting: string;
  /** The normalized peer address (logs only). */
  readonly peer: string;
}

export interface GuardAdmit {
  readonly ok: true;
  /** True when the peer was neither loopback nor trusted (FMD_ALLOW_DIRECT). */
  readonly direct: boolean;
  readonly peer: string;
}

export type GuardVerdict = GuardAdmit | GuardRefusal;

export interface GuardRequest {
  readonly remoteAddress: string | undefined;
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  /** True for a WebSocket upgrade (always Origin-checked). */
  readonly upgrade?: boolean;
}

/** The §10 envelope a refusal renders as (HTTP body and WS upgrade body). */
export function refusalBody(refusal: GuardRefusal): {
  error: { code: Extract<ApiErrorCode, 'forbidden' | 'misdirected_request'>; message: string; details: { reason: RefusalReason; setting: string; docs: string } };
} {
  return {
    error: {
      code: refusal.status === 421 ? 'misdirected_request' : 'forbidden',
      message: refusal.message,
      details: { reason: refusal.reason, setting: refusal.setting, docs: REVERSE_PROXY_DOCS },
    },
  };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const PROBE_PATHS = new Set(['/healthz', '/readyz']);

type Resolver = (hostname: string) => Promise<readonly string[]>;

const defaultResolver: Resolver = async (hostname: string): Promise<readonly string[]> => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r): string => normalizePeer(r.address));
};

interface ResolvedName {
  readonly addresses: ReadonlySet<string>;
  readonly at: number;
}

export interface NetworkGuardOptions {
  readonly resolve?: Resolver;
  readonly now?: () => number;
  /** Max age of a resolved trusted hostname before it is re-resolved. */
  readonly hostTtlMs?: number;
  /** A peer not in the cached set forces a re-resolve at most this often. */
  readonly missRefreshMs?: number;
}

export class NetworkGuard {
  readonly config: NetworkGuardConfig;
  private readonly blockList = new BlockList();
  private readonly publicAuthorities = new Set<string>();
  private readonly publicHostnames = new Set<string>();
  private readonly resolve: Resolver;
  private readonly now: () => number;
  private readonly hostTtlMs: number;
  private readonly missRefreshMs: number;
  private readonly resolved = new Map<string, ResolvedName>();
  private readonly inflight = new Map<string, Promise<ResolvedName>>();

  constructor(config: NetworkGuardConfig = STRICT_NETWORK_GUARD_CONFIG, options: NetworkGuardOptions = {}) {
    assertPinnedWhenProxied(config);
    this.config = config;
    for (const cidr of config.trustedProxyCidrs) {
      const [addr = '', prefix = ''] = cidr.split('/');
      const family = ipFamily(addr);
      if (family !== undefined) {
        this.blockList.addSubnet(addr, Number(prefix), family);
      }
    }
    for (const origin of config.publicOrigins) {
      const url = new URL(origin);
      const defaultPort = url.protocol === 'https:' ? '443' : '80';
      const port = url.port === '' ? defaultPort : url.port;
      this.publicHostnames.add(url.hostname);
      this.publicAuthorities.add(`${url.hostname}:${port}`);
      if (port === defaultPort) {
        this.publicAuthorities.add(url.hostname);
      }
    }
    this.resolve = options.resolve ?? defaultResolver;
    this.now = options.now ?? Date.now;
    this.hostTtlMs = options.hostTtlMs ?? 30_000;
    this.missRefreshMs = options.missRefreshMs ?? 2_000;
  }

  /** One line describing the posture (startup log). */
  describe(): string {
    const proxies = [...this.config.trustedProxyCidrs, ...this.config.trustedProxyHosts];
    return [
      `trusted proxies: ${proxies.length === 0 ? 'none (loopback only)' : proxies.join(', ')}`,
      `public origin: ${this.config.publicOrigins.length === 0 ? 'none (loopback names only)' : this.config.publicOrigins.join(', ')}`,
      `direct access: ${this.config.allowDirect ? 'ALLOWED (FMD_ALLOW_DIRECT=1)' : 'refused'}`,
    ].join('; ');
  }

  private async resolveName(name: string, force: boolean): Promise<ResolvedName> {
    const cached = this.resolved.get(name);
    const age = cached === undefined ? Infinity : this.now() - cached.at;
    if (cached !== undefined && age < this.hostTtlMs && (!force || age < this.missRefreshMs)) {
      return cached;
    }
    const pending = this.inflight.get(name);
    if (pending !== undefined) {
      return pending;
    }
    const run = (async (): Promise<ResolvedName> => {
      let addresses: ReadonlySet<string>;
      try {
        addresses = new Set(await this.resolve(name));
      } catch {
        // Fail closed: an unresolvable proxy name trusts nobody.
        addresses = new Set();
      }
      const entry: ResolvedName = { addresses, at: this.now() };
      this.resolved.set(name, entry);
      return entry;
    })();
    this.inflight.set(name, run);
    try {
      return await run;
    } finally {
      this.inflight.delete(name);
    }
  }

  /** Whether `peer` (normalized) is a configured trusted proxy. */
  async isTrustedProxy(peer: string): Promise<boolean> {
    const family = ipFamily(peer);
    if (family === undefined) {
      return false;
    }
    if (this.blockList.check(peer, family)) {
      return true;
    }
    for (const name of this.config.trustedProxyHosts) {
      if ((await this.resolveName(name, false)).addresses.has(peer)) {
        return true;
      }
    }
    for (const name of this.config.trustedProxyHosts) {
      // The proxy container may have been recreated with a new address.
      if ((await this.resolveName(name, true)).addresses.has(peer)) {
        return true;
      }
    }
    return false;
  }

  async check(req: GuardRequest): Promise<GuardVerdict> {
    const peer = normalizePeer(req.remoteAddress ?? '');
    const method = req.method.toUpperCase();
    const pathname = req.url.split('?')[0] ?? '';
    if (req.upgrade !== true && (method === 'GET' || method === 'HEAD') && PROBE_PATHS.has(pathname)) {
      return { ok: true, direct: false, peer };
    }

    // ── 1. peer admission ────────────────────────────────────────────
    const loopback = ipFamily(peer) !== undefined && isLoopbackAddress(peer);
    const trusted = await this.isTrustedProxy(peer);
    if (!loopback && !trusted && !this.config.allowDirect) {
      return {
        ok: false,
        status: 403,
        reason: 'untrusted_peer',
        setting: 'FMD_TRUSTED_PROXIES',
        peer,
        message:
          `fmd-web must be reached through a reverse proxy: connections are accepted only from loopback and FMD_TRUSTED_PROXIES, ` +
          `and this one came from ${peer === '' ? 'an unknown address' : peer}. Put a reverse proxy in front of fmd-web and add its ` +
          `address to FMD_TRUSTED_PROXIES (see ${REVERSE_PROXY_DOCS}).`,
      };
    }

    // ── 2. host validation (DNS rebinding) ───────────────────────────
    const rawHost = firstHeader(req.headers.host);
    // X-Forwarded-* is honoured ONLY from a configured trusted proxy.
    // (Construction guarantees a pinned origin whenever a proxy is
    // trusted; the `pinned` guard keeps an unpinned XFH from EVER
    // defining the allowed host, even if that invariant is bypassed.)
    const forwardedHost =
      trusted && this.publicAuthorities.size > 0 ? firstHeader(req.headers['x-forwarded-host']) : undefined;
    const effective = forwardedHost ?? rawHost;
    const effectiveParsed = effective === undefined ? undefined : parseAuthority(effective);
    const rawParsed = rawHost === undefined ? undefined : parseAuthority(rawHost);
    if (effective === undefined || effectiveParsed === undefined || rawParsed === undefined) {
      return this.hostRefusal(peer, `the request carries no valid Host header (${JSON.stringify(effective ?? '')})`);
    }
    const authority = effectiveParsed.port === '' ? effectiveParsed.hostname : `${effectiveParsed.hostname}:${effectiveParsed.port}`;
    const usedForwarded = forwardedHost !== undefined;
    const pinned = this.publicAuthorities.size > 0;
    if (pinned) {
      // The browser's Host can never be forged by a page, so the raw
      // Host must also be ours (or a loopback name a local proxy uses
      // upstream) — this is what defeats a same-origin rebound page
      // that adds its own X-Forwarded-Host.
      const rawOk = this.publicHostnames.has(rawParsed.hostname) || isLoopbackHostname(rawParsed.hostname);
      const effectiveOk =
        this.publicAuthorities.has(authority) || (!usedForwarded && loopback && isLoopbackHostname(effectiveParsed.hostname));
      if (!rawOk || !effectiveOk) {
        return this.hostRefusal(
          peer,
          `host ${JSON.stringify(usedForwarded ? `${forwardedHost} (via Host ${rawHost ?? ''})` : authority)} is not FMD_PUBLIC_ORIGIN ` +
            `(${this.config.publicOrigins.join(', ')}). Use the public URL, or make the proxy pass the original Host header ` +
            `(nginx: proxy_set_header Host $host)`,
        );
      }
    } else if (loopback && !usedForwarded && !isLoopbackHostname(effectiveParsed.hostname)) {
      // A direct loopback client must use a loopback name: a page that
      // rebinds its own domain to 127.0.0.1 arrives with ITS Host.
      return this.hostRefusal(
        peer,
        `host ${JSON.stringify(authority)} is not a loopback name; direct local access must use localhost/127.0.0.1, ` +
          `and a proxy must be listed in FMD_TRUSTED_PROXIES (or set FMD_PUBLIC_ORIGIN to the public URL)`,
      );
    }

    // ── 3. origin validation (CSRF + cross-site WebSockets) ──────────
    if (req.upgrade === true || !SAFE_METHODS.has(method)) {
      const refusal = this.checkOrigin(peer, req.headers, effectiveParsed.hostname, effectiveParsed.port);
      if (refusal !== undefined) {
        return refusal;
      }
    }
    return { ok: true, direct: !loopback && !trusted, peer };
  }

  private checkOrigin(
    peer: string,
    headers: IncomingHttpHeaders,
    hostname: string,
    port: string,
  ): GuardRefusal | undefined {
    const originHeader = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
    const fetchSite = (Array.isArray(headers['sec-fetch-site']) ? headers['sec-fetch-site'][0] : headers['sec-fetch-site'])?.toLowerCase();
    if (originHeader === undefined || originHeader.trim() === '') {
      if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
        return this.originRefusal(peer, `a ${fetchSite} browser request without an Origin header`);
      }
      // No Origin and no cross-site fetch metadata: a non-browser client
      // (curl, scripts, *arr tools) — not a CSRF vector.
      return undefined;
    }
    let origin: URL;
    try {
      origin = new URL(originHeader.trim());
    } catch {
      return this.originRefusal(peer, `Origin ${JSON.stringify(originHeader)}`);
    }
    if (originHeader.trim() === 'null' || (origin.protocol !== 'http:' && origin.protocol !== 'https:')) {
      return this.originRefusal(peer, `Origin ${JSON.stringify(originHeader)}`);
    }
    if (this.config.publicOrigins.includes(origin.origin)) {
      return undefined;
    }
    // Same host as the (already validated) request authority. Scheme is
    // compared by its default port only: TLS terminates at the proxy, so
    // the app itself cannot see whether the browser used https.
    const defaultPort = origin.protocol === 'https:' ? '443' : '80';
    const originPort = origin.port === '' ? defaultPort : origin.port;
    const requestPort = port === '' ? defaultPort : port;
    const sameAuthority = origin.hostname === hostname && originPort === requestPort;
    const derivedAllowed = this.publicAuthorities.size === 0 || isLoopbackHostname(hostname);
    if (sameAuthority && derivedAllowed) {
      return undefined;
    }
    return this.originRefusal(peer, `Origin ${JSON.stringify(origin.origin)}`);
  }

  private hostRefusal(peer: string, detail: string): GuardRefusal {
    return {
      ok: false,
      status: 421,
      reason: 'host_not_allowed',
      setting: 'FMD_PUBLIC_ORIGIN',
      peer,
      message: `fmd-web refused this request: ${detail}. See ${REVERSE_PROXY_DOCS}.`,
    };
  }

  private originRefusal(peer: string, detail: string): GuardRefusal {
    return {
      ok: false,
      status: 403,
      reason: 'cross_origin',
      setting: 'FMD_PUBLIC_ORIGIN',
      peer,
      message:
        `fmd-web refused a cross-origin state-changing request (${detail}): only the app's own origin may change settings, ` +
        `start downloads or open the live socket. If this is your own fmd-web URL, set FMD_PUBLIC_ORIGIN to it (see ${REVERSE_PROXY_DOCS}).`,
    };
  }
}

/** The `/ws` upgrade admission seam (api/ws/attach.ts `admit`). */
export function wsAdmission(
  guard: NetworkGuard,
  onRefusal?: (refusal: GuardRefusal) => void,
): (req: IncomingMessage) => Promise<GuardRefusal | undefined> {
  return async (req: IncomingMessage): Promise<GuardRefusal | undefined> => {
    const verdict = await guard.check({
      remoteAddress: req.socket.remoteAddress,
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      upgrade: true,
    });
    if (verdict.ok) {
      return undefined;
    }
    onRefusal?.(verdict);
    return verdict;
  };
}

/**
 * Anti-framing + MIME hardening on every response (clickjacking of
 * Settings → Regenerate / delete; NEW-4). `frame-ancestors` is the
 * modern control, X-Frame-Options the legacy twin.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
};

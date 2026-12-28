import * as zlib from 'node:zlib';
import { NameValueMap, applyAcceptImage, composeReset, composeResetBasic, firstCrlfIndex, moveContentTypeToMimeType } from './http-headers.js';
import { massageUrl, resolveRedirectLocation } from './http-url.js';
import { CookieStore } from './http-cookies.js';
import { isSameSite } from './http-site.js';
import type { EgressPolicy } from './http-egress.js';
import type { HostGatePort } from './http-hostgate.js';
import type { HttpTransportPort, RawHttpRequest, RawProxy } from './http-transport.js';

/**
 * The §5.4 request pipeline: a faithful port of
 * `THTTPSendThread.DefaultHTTPRequest` (httpsendthread.pas:594-711) —
 * URL massaging (:612-616), the retry loop (`>500` when
 * AllowServerErrorResponse is off, bounded by RetryCount, no delay,
 * :623-629), the redirect loop (301/302/303/307 followed AS GET, max
 * MaxRedirect, Referer = pre-redirect URL, :642-674), response-side
 * state (Document/Headers/MimeType/cookies per hop), Content-Encoding
 * decompression (gzip/deflate/brotli, zstd per D13) and the success
 * rule (`Document.Size > 0`, :717).
 *
 * Divergences (documented): the Pascal unit-level `counter`/
 * `redirectcounter` globals are per-request here; `ResetBasic` keeps
 * the shared cookie jar (persistent per §5.3) where FMD2 clears the
 * per-request working set that its CookieManager re-seeds.
 *
 * Security divergence (story 35, DESIGN-NORTHSTAR §6 "mechanisms are a
 * strong prior, not a contract"): FMD2 re-sends the module's cookies on
 * EVERY redirect hop, whatever the target — synapse's per-object
 * `Cookies` list is name-only (ParseCookies, synapse/httpsend.pas:780-795
 * `FCookies.Values[sn] := sv`), `Clear` between hops leaves it intact
 * (:346-355), and every HTTPMethod emits all of it as `Cookie:`
 * (:488-497); the redirect loop also re-assigns the module-written
 * request headers, Cookie/Authorization included, to the new URL
 * (`Headers.Assign(HTTPHeader)`, httpsendthread.pas:642-674). Only the
 * domain-scoped CookieManager (httpcookiemanager.pas:218-283) is
 * host-aware. Here, once a redirect chain lands on a different
 * registrable domain than the request's own URL, that hop and every
 * later hop of the chain go out WITHOUT the jar's cookies and without a
 * module-written Cookie or Authorization header: a module's session for
 * site A never reaches host B. Same-site redirects (www.a → cdn.a,
 * http → https on a) keep FMD2's behaviour exactly. Set-Cookie from a
 * foreign hop is still stored (FMD2 parity: the jar is per module).
 */

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
export const DEFAULT_TIMEOUT_MS = 15000;

/**
 * [parity-sweep] M10: the settings-driven default request timeout
 * (PUT /api/settings/performance). Seeds every NEW pipeline's `timeout`
 * (module code may still override per request via the shim); the
 * module-level default is the seam the settings sink writes — existing
 * pipelines keep their value until the next module run.
 */
let currentDefaultRequestTimeoutMs: number = DEFAULT_TIMEOUT_MS;

export function setDefaultRequestTimeoutMs(ms: number): void {
  const clamped: number = Math.max(1, Math.trunc(ms));
  if (Number.isFinite(clamped)) {
    currentDefaultRequestTimeoutMs = clamped;
  }
}

export function defaultRequestTimeoutMs(): number {
  return currentDefaultRequestTimeoutMs;
}

const REDIRECT_CODES = new Set([301, 302, 303, 307]);

/** Stream facade backing (bytes; string views are UTF-8). */
export class HttpDocument {
  private content: Buffer = Buffer.alloc(0);

  /** Size in bytes; request success ⇔ Size > 0 (httpsendthread.pas:717). */
  get size(): number {
    return this.content.length;
  }

  /** Writable Size (FMD2 SetSize): truncate or zero-fill. */
  set size(value: number) {
    const target = Math.max(0, Math.trunc(value));
    if (target <= this.content.length) {
      this.content = this.content.subarray(0, target);
      return;
    }
    const grown = Buffer.alloc(target);
    this.content.copy(grown, 0);
    this.content = grown;
  }

  writeString(s: string): void {
    this.content = Buffer.concat([this.content, Buffer.from(s, 'utf8')]);
  }

  clear(): void {
    this.content = Buffer.alloc(0);
  }

  /** `ToString` (= `ReadString`): UTF-8 decode of the stream bytes. */
  toString(): string {
    return this.content.toString('utf8');
  }

  setContent(s: string): void {
    this.content = Buffer.from(s, 'utf8');
  }

  get bytes(): Uint8Array {
    return new Uint8Array(this.content);
  }

  setBytes(b: Uint8Array): void {
    this.content = Buffer.from(b);
  }
}

export interface HttpPipelineOptions {
  readonly transport: HttpTransportPort;
  readonly egress: EgressPolicy;
  readonly cookies: CookieStore;
  readonly gate?: HostGatePort | undefined;
  /** The abort handle read (Terminated semantics). */
  readonly isTerminated: () => boolean;
  /**
   * Active proxy per hop (SetProxy semantics, httpsendthread.pas:838-874):
   * consulted on EVERY send (redirect targets too) so a SetProxy call
   * mid-run takes effect from the next hop on. Undefined/empty → direct.
   */
  readonly proxyProvider?: () => RawProxy | undefined;
}

interface HopResult {
  /** A transport-level response was read (synapse `HTTPMethod` result). */
  readonly sent: boolean;
  readonly status: number;
  /** Hard policy stop (egress deny) — abandon the whole request. */
  readonly denied: boolean;
}

export class HttpPipeline {
  resultCode = 0;
  resultString = '';
  lastURL = '';
  mimeType = 'text/html';
  userAgent = DEFAULT_USER_AGENT;
  timeout = defaultRequestTimeoutMs();
  retryCount = 0;
  maxRedirect = 5;
  enabledCookies = true;
  followRedirection = true;
  allowServerErrorResponse = false;
  compress = true;
  readonly headers = new NameValueMap();
  readonly document = new HttpDocument();
  /**
   * Host-side readback of the last completed hop (status + the two
   * headers checkantibot.lua:5-12 sniffs). Unlike `headers` it survives
   * Reset/ResetBasic — modules routinely Reset after a "successful" GET
   * (MangaPill.lua:64), which would otherwise erase the evidence that
   * the body was an anti-bot page. Never visible to Lua.
   */
  lastResponse: { readonly resultCode: number; readonly contentType: string; readonly server: string } | undefined;
  /**
   * [story 25] Host-side readback: the last hop was refused by fmd-web's
   * own outbound policy (egress deny, allow-list, proxy host) before
   * anything was sent. Set at the refusal; never visible to Lua.
   */
  refused = false;

  private readonly transport: HttpTransportPort;
  private readonly egress: EgressPolicy;
  readonly cookies: CookieStore;
  private readonly gate: HostGatePort | undefined;
  private readonly isTerminated: () => boolean;
  private readonly proxyProvider: (() => RawProxy | undefined) | undefined;

  constructor(options: HttpPipelineOptions) {
    this.transport = options.transport;
    this.egress = options.egress;
    this.cookies = options.cookies;
    this.gate = options.gate;
    this.isTerminated = options.isTerminated;
    this.proxyProvider = options.proxyProvider;
    // constructor parity: THTTPSendThread.Create runs Reset (:548)
    composeReset(this.headers, this.compress);
  }

  // --- default header sets -------------------------------------------------

  /** `Reset` (:924-932): ResetBasic + the five browser default headers. */
  reset(): void {
    composeReset(this.headers, this.compress);
    this.resetState();
  }

  /** `ResetBasic` (:944-954): clears + Accept-Encoding per Compress (D13). */
  resetBasic(): void {
    composeResetBasic(this.headers, this.compress);
    this.resetState();
  }

  private resetState(): void {
    this.document.clear();
    this.mimeType = 'text/html';
  }

  /** `AcceptImage` (:919-922). */
  acceptImage(): void {
    applyAcceptImage(this.headers);
  }

  // --- request methods -----------------------------------------------------

  /** `Request(method, url)` — no POST normalization (LuaHTTPSend :32-36). */
  request(method: string, url: string): boolean {
    const upper = method.toUpperCase();
    return this.requestNormalized(upper === '' ? 'GET' : upper, url);
  }

  /** `GET` (:714-716). */
  get(url: string): boolean {
    return this.requestNormalized('GET', url);
  }

  /** `HEAD` (:712-713). */
  head(url: string): boolean {
    return this.requestNormalized('HEAD', url);
  }

  /**
   * `POST` (:726-747): body rides in Document; the Content-Type header
   * moves into MimeType; exact `text/html` is rewritten.
   */
  post(url: string, postData: string): boolean {
    if (postData !== '') {
      this.document.clear();
      this.document.writeString(postData);
    }
    this.mimeType = moveContentTypeToMimeType(this.headers, this.mimeType);
    return this.requestNormalized('POST', url);
  }

  /** `XHR` (:749-755): GET + X-Requested-With (the header persists). */
  xhr(url: string): boolean {
    if (this.firstHeaderLine().startsWith('HTTP/')) {
      this.reset();
    }
    this.headers.set('X-Requested-With', 'XMLHttpRequest');
    return this.requestNormalized('GET', url);
  }

  private firstHeaderLine(): string {
    const entries = this.headers.entries();
    const first = entries[0];
    return first === undefined ? '' : `${first[0]}: ${first[1]}`;
  }

  private requestNormalized(method: string, url: string): boolean {
    if (this.isTerminated()) {
      return false;
    }
    const furl = massageUrl(url);
    if (furl === '') {
      return false; // :613-614 Exit
    }
    // FMD2 quirk (:618-620): first header line starting with 'HTTP/' → Reset
    if (this.firstHeaderLine().startsWith('HTTP/')) {
      this.reset();
    }
    return this.run(furl, method);
  }

  // --- the DefaultHTTPRequest port (:594-711) ------------------------------

  /**
   * First request-side name that would carry CR/LF onto the wire — the
   * module-written headers plus the cookie jar's names/values (the Cookie
   * header is injected from the jar at header-build time; a jar entry with
   * CR/LF poisons that header). Undefined = clean. Safe to call at every
   * attempt() entry: this.headers holds the module-written snapshot there
   * (response headers only land after a hop and are restored away before
   * any retry/redirect attempt).
   */
  private firstPoisonedHeader(): string | undefined {
    for (const [name, value] of this.headers.entries()) {
      if (firstCrlfIndex(name) !== -1 || firstCrlfIndex(value) !== -1) {
        return name;
      }
    }
    for (const line of this.cookies.lines()) {
      if (firstCrlfIndex(line) !== -1) {
        return 'Cookie';
      }
    }
    return undefined;
  }

  private cloneHeaders(source: NameValueMap): NameValueMap {
    const copy = new NameValueMap();
    for (const [name, value] of source.entries()) {
      copy.set(name, value);
    }
    return copy;
  }

  private restoreHeaders(snapshot: NameValueMap): void {
    const clone = this.cloneHeaders(snapshot);
    this.headers.clear();
    for (const [name, value] of clone.entries()) {
      this.headers.set(name, value);
    }
  }

  private run(furl: string, method: string): boolean {
    this.lastResponse = undefined;
    this.refused = false;
    const snapshot = this.cloneHeaders(this.headers);
    let redirectCounter = 0;
    let currentMethod = method;
    let currentURL = furl;
    // Credential scoping (see the class doc): sticky for the rest of the
    // chain once any hop leaves the request's registrable domain — a
    // foreign host must not bounce us back to A with A's session either.
    let crossSite = false;

    let hop = this.attemptWithRetries(currentMethod, currentURL, snapshot, crossSite);
    if (hop.denied) {
      return false;
    }

    // redirect loop (:642-674): 301/302/303/307 followed AS GET
    while (this.followRedirection && REDIRECT_CODES.has(hop.status)) {
      if (this.isTerminated()) {
        return false;
      }
      if (redirectCounter >= this.maxRedirect) {
        return false;
      }
      redirectCounter += 1;
      if (!snapshot.has('Referer')) {
        snapshot.set('Referer', currentURL); // the pre-redirect URL
      }
      const location = this.headers.get('Location');
      if (location !== '') {
        currentURL = resolveRedirectLocation(currentURL, location);
      }
      currentMethod = 'GET';
      if (!crossSite && !isSameSite(furl, currentURL)) {
        crossSite = true;
        snapshot.remove('Cookie');
        snapshot.remove('Authorization');
      }
      this.document.clear();
      this.restoreHeaders(snapshot);
      hop = this.attemptWithRetries(currentMethod, currentURL, snapshot, crossSite);
      if (hop.denied) {
        return false;
      }
    }

    // success ⇔ Document.Size > 0 (:717)
    return this.document.size > 0;
  }

  /**
   * One attempt + its retry loop (:623-629): while the hop failed or
   * (AllowServerErrorResponse off and ResultCode > 500): abort check,
   * RetryCount bound (negative = unlimited), restore headers, retry —
   * no delay. The counter starts at 0 for every redirect hop (:668).
   */
  private attemptWithRetries(
    method: string,
    url: string,
    snapshot: NameValueMap,
    crossSite: boolean,
  ): HopResult {
    let counter = 0;
    let hop = this.attempt(method, url, crossSite);
    while (!hop.sent || (!this.allowServerErrorResponse && hop.status > 500)) {
      if (hop.denied || this.isTerminated()) {
        return hop;
      }
      if (this.retryCount > -1 && this.retryCount <= counter) {
        return hop;
      }
      counter += 1;
      this.restoreHeaders(snapshot);
      hop = this.attempt(method, url, crossSite);
    }
    return hop;
  }

  /** One transport hop + response-side state (synapse HTTPMethod). */
  private attempt(method: string, url: string, crossSite: boolean): HopResult {
    // Wire-boundary guard (audit F-1): module-controlled header values
    // (and the cookie jar's raw names/values feeding the Cookie header)
    // are stored FMD2-verbatim, but a CR/LF reaching the wire would split
    // the request line. Fail THIS request fast with a typed reason —
    // hard stop, no retry loop, transport untouched. FMD2's synapse would
    // equally fail the socket write; we refuse before any byte is built.
    const poisoned = this.firstPoisonedHeader();
    if (poisoned !== undefined) {
      this.resultCode = 0;
      this.resultString = `header "${poisoned}" contains CR/LF — refused at the wire boundary`;
      return { sent: false, status: 0, denied: true };
    }

    // egress policy hook — checked before EVERY send (redirect targets too)
    const verdict = this.egress.check(url);
    if (!verdict.allowed) {
      this.resultCode = 0;
      this.resultString = verdict.reason;
      this.refused = true;
      return { sent: false, status: 0, denied: true };
    }

    const release =
      this.gate !== undefined ? this.gate.acquire(url, this.isTerminated) : () => undefined;
    if (release === null) {
      // queued-but-unstarted request failing fast on abort
      this.resultCode = 0;
      this.resultString = 'Terminated';
      return { sent: false, status: 0, denied: false };
    }
    try {
      const requestHeaders: Record<string, string> = {};
      for (const [name, value] of this.headers.entries()) {
        requestHeaders[name] = value;
      }
      // synapse request-side inserts (:469-477): UA always, Content-Type
      // only when a body is sent; cookies via the jar (SetHTTPCookies)
      if (this.userAgent !== '') {
        requestHeaders['User-Agent'] = this.userAgent;
      }
      const body = this.document.toString();
      if (body !== '' && this.mimeType !== '') {
        requestHeaders['Content-Type'] = this.mimeType;
      }
      if (this.enabledCookies && !crossSite) {
        const cookieHeader = this.cookies.requestHeader();
        if (cookieHeader !== '' && requestHeaders['Cookie'] === undefined) {
          requestHeaders['Cookie'] = cookieHeader;
        }
      }

      const proxy = this.proxyProvider?.();
      const raw: RawHttpRequest = {
        method,
        url,
        headers: requestHeaders,
        body,
        timeoutMs: this.timeout,
        ...(proxy !== undefined ? { proxy } : {}),
      };
      const result = this.transport.send(raw);
      if (!result.ok) {
        // synapse failure path: ResultCode stays at the initial 500
        // (:615). ResultString keeps the transport's failure text — a
        // documented divergence from synapse's clear: desktop FMD2
        // surfaces the socket error through its own log, while this
        // server's diagnosis rides HTTP.ResultString into the module
        // dispatch error (module-info appends it to the net_problem
        // message), so the reason must survive the hop. Clearing it
        // made every transport failure an unattributable net_problem
        // (the MangaPark parked-domain/slow-origin incident).
        this.resultCode = 500;
        this.resultString = result.error;
        this.refused = result.refused === true;
        this.lastResponse = undefined;
        this.document.clear();
        this.headers.clear();
        return { sent: false, status: 500, denied: false };
      }

      this.resultCode = result.status;
      this.resultString = result.statusText;
      this.refused = false;
      this.lastURL = url;
      const header = (name: string): string =>
        result.headers.find(([key]): boolean => key.toLowerCase() === name)?.[1] ?? '';
      this.lastResponse = {
        resultCode: result.status,
        contentType: header('content-type'),
        server: header('server'),
      };

      // response headers replace the request headers (synapse Clear+read)
      this.headers.clear();
      for (const [name, value] of result.headers) {
        const existing = this.headers.get(name);
        this.headers.set(name, existing === '' ? value : `${existing}\n${value}`);
      }

      // cookies per hop (:572-574): enabled → parse; disabled → clear
      if (this.enabledCookies) {
        for (const setCookie of result.setCookie) {
          this.cookies.addServerCookie(setCookie);
        }
      } else {
        this.cookies.clear();
      }

      // MimeType ← received Content-Type, default 'text/html' (:669-670)
      const contentType = this.headers.get('Content-Type');
      this.mimeType = contentType !== '' ? contentType : 'text/html';

      // response body into the Document, then decompress in place (:684-710)
      this.document.setBytes(result.body);
      this.decompressDocument();
      return { sent: true, status: result.status, denied: false };
    } finally {
      release();
    }
  }

  /** Decompression (:684-710): zstd, then br, then gzip/deflate (D13). */
  private decompressDocument(): void {
    if (this.document.size <= 0) {
      return;
    }
    const encoding = this.headers.get('Content-Encoding').toLowerCase();
    let kind: 'zstd' | 'br' | 'gzip' | undefined;
    if (encoding.includes('zstd')) {
      kind = 'zstd';
    } else if (encoding.includes('br')) {
      kind = 'br';
    } else if (encoding.includes('gzip') || encoding.includes('deflate')) {
      kind = 'gzip';
    }
    if (kind === undefined) {
      return;
    }
    const input = Buffer.from(this.document.bytes);
    try {
      let decoded: Buffer;
      switch (kind) {
        case 'zstd':
          decoded = decompressZstd(input);
          break;
        case 'br':
          decoded = zlib.brotliDecompressSync(input);
          break;
        case 'gzip':
          decoded = gunzipOrInflate(input);
          break;
      }
      this.document.setBytes(decoded);
    } catch {
      // decode failure keeps the raw bytes (the Pascal try/except)
    }
  }
}

function gunzipOrInflate(input: Buffer): Buffer {
  try {
    return zlib.gunzipSync(input);
  } catch {
    return zlib.inflateSync(input);
  }
}

function decompressZstd(input: Buffer): Buffer {
  const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;
  if (zstd === undefined) {
    throw new Error('zstd decoding unavailable (D13)');
  }
  return zstd(input);
}

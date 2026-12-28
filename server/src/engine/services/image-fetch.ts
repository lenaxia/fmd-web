import { applyAcceptImage, composeReset, NameValueMap } from '../shims/http-headers.js';
import { DEFAULT_USER_AGENT } from '../shims/http-pipeline.js';
import { massageUrl } from '../shims/http-url.js';
import { OutboundPolicy, OutboundRefusedError } from '../shims/outbound-policy.js';
import type { CancelToken, ImageDownloader, ImageFetchResult } from './download-ports.js';
import { checkAntiBot } from '../state/antibot.js';

/**
 * The per-image HTTP download step (DESIGN §7.1; FMD2 `DownloadImage`
 * :367-378) — MOVED inside the engine by the engine-boundary story:
 * §5.4 header parity is engine mechanism. `HTTP.Reset;
 * HTTP.AcceptImage; HTTP.GET(workURL)`: the §5.4 default header set
 * with AcceptImage, the per-site limiter slot around every hop, the
 * transport retry loop (`>500`/no-response bounded by the retry budget
 * — the per-image retry within the job budget), and §4 cancellation:
 * the abort signal kills in-flight hops, queued limiter waiters fail
 * fast via the limiter. The jobs layer's SiteLimiter/CancelToken satisfy
 * the option ports structurally (supersets of the narrow shapes).
 */
export interface ModuleImageDownloaderOptions {
  /** Per-site connection limiter (jobs' SiteLimiter satisfies this structurally). */
  readonly limiter: Pick<SiteLimiterShape, 'acquire'>;
  readonly cancel: CancelToken;
  /** Per-image retry budget for transport failures / 5xx (FMD2 RetryCount analog). */
  readonly retryCount?: number;
  /** Per-request timeout (ms). */
  readonly timeoutMs?: number;
  /** Extra headers the module set (e.g. Referer via BeforeDownloadImage). */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /**
   * The module's outbound policy (allow-list + SSRF guard + effective
   * proxy, outbound-policy.ts). Default: loopback-only and direct, so an
   * unwired caller can never reach the network.
   */
  readonly outbound?: OutboundPolicy;
}

const DEFAULT_RETRY_COUNT = 2;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Structural slice the downloader needs from the jobs SiteLimiter. */
interface SiteLimiterShape {
  acquire(url: string, isCancelled: () => boolean): Promise<(() => void) | null>;
}

export class ModuleImageDownloader implements ImageDownloader {
  private readonly headers = new NameValueMap();
  private readonly retryCount: number;
  private readonly timeoutMs: number;
  private readonly outbound: OutboundPolicy;

  constructor(private readonly options: ModuleImageDownloaderOptions) {
    this.outbound = options.outbound ?? new OutboundPolicy();
    this.retryCount = Math.max(0, Math.trunc(options.retryCount ?? DEFAULT_RETRY_COUNT));
    this.timeoutMs = Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  async download(url: string, extraHeaders?: Readonly<Record<string, string>>): Promise<ImageFetchResult> {
    if (this.options.cancel.cancelled) {
      return { ok: false, status: 0, contentType: '', bytes: new Uint8Array(0), cancelled: true };
    }
    const release = await this.options.limiter.acquire(url, () => this.options.cancel.cancelled);
    if (release === null) {
      // queued-but-unstarted → fail fast (§4, httpsendthread.pas:417-435 divergence)
      return { ok: false, status: 0, contentType: '', bytes: new Uint8Array(0), cancelled: true };
    }
    try {
      let result: ImageFetchResult = {
        ok: false,
        status: 0,
        contentType: '',
        bytes: new Uint8Array(0),
        cancelled: false,
      };
      for (let attempt = 0; attempt <= this.retryCount; attempt += 1) {
        result = await this.hop(url, extraHeaders);
        if (result.cancelled || result.ok || result.refused === true) {
          return result;
        }
        if (this.options.cancel.cancelled) {
          return { ...result, cancelled: true };
        }
        // retry while the hop did not produce a response or carried a 5xx
        // (httpsendthread.pas:623-629: `not sent or ResultCode > 500`)
        if (result.status <= 500 && result.status !== 0) {
          return result;
        }
      }
      return result;
    } finally {
      release();
    }
  }

  /** One transport hop with the Reset+AcceptImage header set (:367-369). */
  private async hop(url: string, extraHeaders?: Readonly<Record<string, string>>): Promise<ImageFetchResult> {
    composeReset(this.headers, true);
    applyAcceptImage(this.headers); // HTTP.AcceptImage (httpsendthread.pas:919-922)
    // the request-side UA insert (httpsendthread.pas:469-477)
    this.headers.set('User-Agent', DEFAULT_USER_AGENT);
    for (const [name, value] of Object.entries(this.options.extraHeaders ?? {})) {
      this.headers.set(name, value);
    }
    // per-image module headers (BeforeDownloadImage seam) override the
    // constructor-level set — FMD2's single shared HTTP object semantics
    for (const [name, value] of Object.entries(extraHeaders ?? {})) {
      this.headers.set(name, value);
    }
    const requestHeaders: Record<string, string> = {};
    for (const [name, value] of this.headers.entries()) {
      requestHeaders[name] = value;
    }
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    this.options.cancel.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    try {
      // FMD2 URL massaging parity (:612-616): protocol-relative image
      // links (FanFox serves `//zjcdn…`) get their scheme prepended —
      // raw fetch would refuse to parse them. The outbound policy checks
      // every hop (redirects included) and carries the module's proxy
      // (operator review NEW-3: this used to be Node's global fetch).
      const response = await this.outbound.fetch(massageUrl(url), {
        method: 'GET',
        headers: requestHeaders,
        signal: controller.signal,
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      const contentType = response.headers.get('content-type') ?? '';
      // An anti-bot challenge page instead of the image (checkantibot.lua:5-12)
      // — typed at the source so the job failure says `antibot`, not `network`.
      const antiBot = checkAntiBot({
        resultCode: response.status,
        contentType,
        server: response.headers.get('server') ?? '',
      });
      return {
        ok: response.ok && bytes.length > 0,
        status: response.status,
        contentType,
        bytes,
        cancelled: false,
        ...(antiBot ? { antiBot: true } : {}),
      };
    } catch (error: unknown) {
      // transport error / abort — the aborted flag distinguishes §4 cancel
      const aborted = this.options.cancel.cancelled;
      return {
        ok: false,
        status: 0,
        contentType: '',
        bytes: new Uint8Array(0),
        cancelled: aborted,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof OutboundRefusedError ? { refused: true } : {}),
      };
    } finally {
      clearTimeout(timer);
      this.options.cancel.signal.removeEventListener('abort', onAbort);
    }
  }
}

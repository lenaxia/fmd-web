/**
 * Outbound webhook delivery (DESIGN-NORTHSTAR §3 Pipeline: "at most one
 * webhook, zero channel adapters") — the ONE generic JSON POST this app
 * will ever make for notifications. Bridging to any chat/push service is
 * the operator's business (their own receiver); no per-channel adapter
 * code exists in this tree and the no-channel-adapters grep gate keeps
 * it that way.
 *
 * Posture (charter-pinned): fire-and-forget and ADVISORY — the inbox
 * remains the source of truth, so delivery is lossy-tolerated:
 *
 * - `emit()` NEVER throws and never blocks the caller: it builds the
 *   envelope synchronously, then delivers on a floating promise.
 * - Each delivery gets the FULL retry budget (initial attempt + 2
 *   retries = 3 attempts max); after that the event is DROPPED with a
 *   structured log line — except when every attempt failed ON THE
 *   PROXY (lens L-05: a dead global proxy used to drop the very
 *   failure digest that would have told the operator): such an event is
 *   PARKED in a small in-memory queue and redelivered on a backoff
 *   timer until the proxy is back (bounded: {@link PARKED_MAX} events,
 *   {@link PARKED_MAX_AGE_MS} old; overflow and expiry drop with the
 *   same log line). The queue is PERSISTED through {@link ParkedStore}
 *   (app_settings `webhook.parked` in the assembly) on every change and
 *   reloaded at boot, so a restart during a proxy outage keeps it.
 *   Redelivery is AT MOST ONCE: an event leaves the persisted queue
 *   before its redelivery attempt and goes back only if that attempt
 *   failed on the proxy again — a crash in the middle of an attempt can
 *   lose that one event, never send it twice.
 * - With a secret configured, every attempt carries
 *   {@link WEBHOOK_SIGNATURE_HEADER}: `sha256=<hex>` — the HMAC-SHA256
 *   of the EXACT serialized body string under the secret, so a receiver
 *   recomputes the MAC over the raw bytes it received. No secret → the
 *   header is omitted (unsigned deliveries).
 *
 * The HTTP hop is a transport seam (`WebhookPostFn`) so tests pin the
 * wire shape (body, headers, signature, retry count, drop logging)
 * without sockets; the production implementation is fetch, through the
 * global proxy when one is set ({@link proxiedWebhookPost}). The
 * destination is OPERATOR-configured (PUT /api/settings/webhook) and
 * validated http(s) at the settings layer — this module re-checks the
 * scheme before every hop and drops anything else.
 */

import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { WebhookEnvelope, WebhookEventClass } from '@fmd/contract';
import { WEBHOOK_SIGNATURE_HEADER, WebhookEventClassSchema, isProxyFailureText } from '@fmd/contract';
import type { WebhookSettingsT } from '../api/schemas.js';
import type { PlatformFetch } from '../engine/facade.js';

/**
 * One POST attempt. Resolves with the HTTP status on any response and
 * rejects on transport failure/timeout — both count as failed attempts
 * for the retry budget.
 */
export type WebhookPostFn = (
  url: string,
  body: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs: number,
) => Promise<{ status: number }>;

/** Production transport: global fetch with a hard per-attempt timeout. */
export const fetchWebhookPost: WebhookPostFn = async (url, body, headers, timeoutMs) => {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  // The body is never consumed by us — drain it so the socket frees.
  await response.arrayBuffer().catch((): void => undefined);
  return { status: response.status };
};

/**
 * Production transport over the platform's proxied fetch
 * (createProxiedFetch, the one the module/catalog sync uses): with the
 * operator's GLOBAL proxy set (Settings → Proxy, read per attempt, so a
 * PUT applies to the next delivery) every attempt goes through it and
 * fails closed — `proxy request failed via …`, no direct fallback — the
 * posture engine, image and cover traffic already have. No proxy →
 * plain fetch. The destination is operator configuration, not site
 * input, so the module allow-list does not apply.
 */
export function proxiedWebhookPost(platformFetch: PlatformFetch): WebhookPostFn {
  return async (url, body, headers, timeoutMs) => {
    const response = await platformFetch(url, {
      method: 'POST',
      headers: { ...headers },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.arrayBuffer().catch((): void => undefined);
    return { status: response.status };
  };
}

/** What happened to one delivered (or dropped) event. */
export interface WebhookDeliveryReport {
  /** True iff some attempt returned a 2xx status. */
  readonly delivered: boolean;
  /** POST attempts actually made (0..3). */
  readonly attempts: number;
  /** Last HTTP status seen (absent when every attempt failed pre-response). */
  readonly status?: number;
  /** Last failure message (absent when delivered). */
  readonly error?: string;
  /** [proxy-blame] Parked for redelivery (every attempt failed on the proxy). */
  readonly parked?: boolean;
}

export interface WebhookNotifierDeps {
  /** Live settings read (the in-memory settings service — cheap). */
  readonly settings: () => WebhookSettingsT;
  /** Transport seam (tests inject a fake; production uses fetch). */
  readonly post?: WebhookPostFn;
  /** Per-attempt timeout (default 10 s). */
  readonly timeoutMs?: number;
  /** Delay between retries (default 500 ms then 1000 ms; injectable for tests). */
  readonly backoffMs?: (attempt: number) => number;
  /** Wall clock (default Date.now). */
  readonly now?: () => number;
  /** Drop/failure log line sink (the structured logger, event-scoped). */
  readonly onDrop?: (line: { event: WebhookEventClass; attempts: number; error: string }) => void;
  /** [proxy-blame] An event parked because the proxy failed (log line sink). */
  readonly onPark?: (line: { event: WebhookEventClass; parked: number; error: string }) => void;
  /** [proxy-blame] Parked-queue retry delay for the n-th retry round (default 30 s doubling to 15 min). */
  readonly parkedRetryMs?: (round: number) => number;
  /** [proxy-blame] Durable home of the parked queue (absent = memory only). */
  readonly parkedStore?: ParkedStore;
}

/**
 * [proxy-blame] Where the parked queue lives across restarts. `load` runs
 * once at construction; `save` gets the WHOLE queue after every change
 * (bounded by {@link PARKED_MAX}, so a whole-value write is cheap).
 * Neither may throw into delivery — failures are swallowed.
 */
export interface ParkedStore {
  load(): readonly ParkedEvent[];
  save(events: readonly ParkedEvent[]): void;
}

/** [proxy-blame] The app_settings key the assembly persists the parked queue under. */
export const WEBHOOK_PARKED_SETTING = 'webhook.parked';

/** [proxy-blame] One parked delivery as persisted (`webhook.parked` entries). */
export const PersistedParkedEventSchema = z.object({
  event: WebhookEventClassSchema,
  data: z.unknown(),
  sentAt: z.number().int().nonnegative(),
});

/**
 * [proxy-blame] The parked queue over a key/value settings store (the
 * app_settings table — the assembly's wiring, exported so the restart
 * tests use the same one). A malformed stored value reads as empty.
 */
export function settingsParkedStore(settings: {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
}): ParkedStore {
  return {
    load: (): readonly ParkedEvent[] => {
      const raw = settings.getSetting(WEBHOOK_PARKED_SETTING);
      if (raw === undefined) {
        return [];
      }
      try {
        // validated like story 50's persisted windows (zod, whole row);
        // a malformed row reads as empty, malformed entries are skipped
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
          return [];
        }
        return parsed.flatMap((entry: unknown): ParkedEvent[] => {
          const one = PersistedParkedEventSchema.safeParse(entry);
          return one.success ? [{ event: one.data.event, data: one.data.data, sentAt: one.data.sentAt }] : [];
        });
      } catch {
        return [];
      }
    },
    save: (events): void => {
      settings.setSetting(WEBHOOK_PARKED_SETTING, JSON.stringify(events));
    },
  };
}

/** [proxy-blame] Parked-event cap (oldest dropped first). */
export const PARKED_MAX = 100;
/** [proxy-blame] A parked event older than this is dropped (24 h). */
export const PARKED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function defaultParkedRetry(round: number): number {
  return Math.min(30_000 * 2 ** Math.min(round, 5), 15 * 60_000);
}

export interface ParkedEvent {
  readonly event: WebhookEventClass;
  readonly data: unknown;
  /** The original emit time (the envelope's `sentAt` stays the event's). */
  readonly sentAt: number;
}

/** Total attempts per event: the initial POST + 2 retries (charter). */
export const WEBHOOK_RETRY_BUDGET = 2;

function defaultBackoff(attempt: number): number {
  return attempt <= 1 ? 500 : 1_000;
}

/**
 * Serializes + signs one envelope. The signature MACs the EXACT string
 * that goes on the wire (body and header derive from the same bytes).
 */
export function serializeEnvelope(
  secret: string,
  envelope: WebhookEnvelope<unknown>,
): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(envelope);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'fmd-web-webhook',
  };
  if (secret !== '') {
    headers[WEBHOOK_SIGNATURE_HEADER] = `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
  }
  return { body, headers };
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Whether the toggle for one event class admits deliveries. */
export function eventEnabled(settings: WebhookSettingsT, event: WebhookEventClass): boolean {
  switch (event) {
    case 'chapter.downloaded':
      return settings.events.chapterDownloaded;
    case 'favorites.digest':
      return settings.events.favoritesDigest;
    case 'failure.digest':
      return settings.events.failureDigest;
    case 'chapter.new':
      return settings.events.chapterNew;
    case 'job.failed':
      return settings.events.jobFailed;
    case 'health.degraded':
    case 'health.recovered':
      return settings.events.health;
    case 'webhook.test':
      // Explicit user action — never toggle-gated (and never emitted
      // by the runtime either; only the test-send route reaches it).
      return true;
  }
}

export class WebhookNotifier {
  private readonly post: WebhookPostFn;
  private readonly timeoutMs: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly now: () => number;
  private readonly parkedRetryMs: (round: number) => number;
  private readonly parked: ParkedEvent[] = [];
  private parkedTimer: ReturnType<typeof setTimeout> | undefined;
  private parkedRound = 0;
  private flushing = false;
  private disposed = false;

  public constructor(private readonly deps: WebhookNotifierDeps) {
    this.post = deps.post ?? fetchWebhookPost;
    this.timeoutMs = deps.timeoutMs ?? 10_000;
    this.backoffMs = deps.backoffMs ?? defaultBackoff;
    this.now = deps.now ?? ((): number => Date.now());
    this.parkedRetryMs = deps.parkedRetryMs ?? defaultParkedRetry;
    // a restart during a proxy outage: the persisted queue comes back
    // (malformed entries skipped) and its redelivery timer is armed
    let restored: readonly ParkedEvent[] = [];
    try {
      restored = deps.parkedStore?.load() ?? [];
    } catch {
      restored = [];
    }
    for (const entry of restored.slice(-PARKED_MAX)) {
      if (typeof entry.event === 'string' && typeof entry.sentAt === 'number' && Number.isFinite(entry.sentAt)) {
        this.parked.push({ event: entry.event, data: entry.data, sentAt: entry.sentAt });
      }
    }
    this.armParked();
  }

  private persistParked(): void {
    try {
      this.deps.parkedStore?.save([...this.parked]);
    } catch {
      // durability is best-effort; delivery never fails on it
    }
  }

  /** [proxy-blame] Events waiting for the proxy (diagnostics/tests). */
  public parkedCount(): number {
    return this.parked.length;
  }

  /** Stop the parked-queue timer (shutdown); the persisted queue stays for the next boot. */
  public dispose(): void {
    this.disposed = true;
    if (this.parkedTimer !== undefined) {
      clearTimeout(this.parkedTimer);
      this.parkedTimer = undefined;
    }
  }

  /**
   * Fire-and-forget emit: consults the url + the event toggle, then
   * delivers on a floating promise with the full retry budget. NEVER
   * throws — a disabled or dropped webhook is never the caller's
   * problem (the pipe never blocks on notifications, D1 §3).
   */
  public emit(event: WebhookEventClass, data: unknown): void {
    const settings = this.deps.settings();
    if (settings.url === '' || !eventEnabled(settings, event)) {
      return;
    }
    const sentAt = this.now();
    void this.deliver(event, data, settings, sentAt, 'emit').catch((): void => {
      // deliver() already swallows everything; this belt-and-braces
      // clause keeps emit's never-throws contract total.
    });
  }

  /** [proxy-blame] Park one event whose every attempt failed on the proxy. */
  private park(entry: ParkedEvent, error: string): void {
    // after dispose (a delivery finishing during shutdown) it is still
    // persisted for the next boot — only the timer is not armed
    this.parked.push(entry);
    while (this.parked.length > PARKED_MAX) {
      const dropped = this.parked.shift();
      if (dropped !== undefined) {
        this.deps.onDrop?.({ event: dropped.event, attempts: 0, error: 'parked-queue overflow while the proxy is down' });
      }
    }
    this.persistParked();
    this.deps.onPark?.({ event: entry.event, parked: this.parked.length, error });
    this.armParked();
  }

  private armParked(): void {
    if (this.parkedTimer !== undefined || this.disposed || this.parked.length === 0) {
      return;
    }
    const timer = setTimeout((): void => {
      this.parkedTimer = undefined;
      void this.flushParked().catch((): void => {
        // flushParked re-arms in its finally; a stray rejection (a
        // throwing onDrop seam) must not surface as unhandled
      });
    }, this.parkedRetryMs(this.parkedRound));
    timer.unref?.();
    this.parkedTimer = timer;
  }

  /**
   * One redelivery round, oldest first: a delivered event leaves the
   * queue; the proxy still failing stops the round (the rest wait for
   * the next one, on a longer delay); any other failure drops that one
   * event with the usual log line.
   */
  public async flushParked(): Promise<void> {
    if (this.flushing || this.disposed) {
      return;
    }
    this.flushing = true;
    try {
      while (this.parked.length > 0 && !this.disposed) {
        const head = this.parked.shift();
        if (head === undefined) {
          break;
        }
        // at most once: the event leaves the durable queue BEFORE the attempt
        this.persistParked();
        let settings: WebhookSettingsT;
        try {
          settings = this.deps.settings();
        } catch {
          // Story 68: the settings read failed (SQLite) — the event goes
          // back at the head and waits for the next round; it used to be
          // lost silently, with the rejection unhandled.
          this.parked.unshift(head);
          this.persistParked();
          this.parkedRound += 1;
          break;
        }
        if (settings.url === '' || !eventEnabled(settings, head.event)) {
          continue;
        }
        if (this.now() - head.sentAt > PARKED_MAX_AGE_MS) {
          this.deps.onDrop?.({ event: head.event, attempts: 0, error: 'parked past 24 h while the proxy was down' });
          continue;
        }
        const report = await this.deliver(head.event, head.data, settings, head.sentAt, 'redeliver');
        if (report.delivered) {
          this.parkedRound = 0;
          continue;
        }
        if (isProxyFailureText(report.error)) {
          // still down: back at the head, durably
          this.parked.unshift(head);
          this.persistParked();
          this.parkedRound += 1;
          break;
        }
        this.deps.onDrop?.({ event: head.event, attempts: report.attempts, error: report.error ?? 'unknown' });
      }
    } finally {
      this.flushing = false;
      this.armParked();
    }
  }

  /**
   * The test-send action's awaited path: ONE full delivery cycle (up
   * to 3 attempts) and the honest report back to the operator. This is
   * the ONLY place delivery is awaited — real events stay
   * fire-and-forget.
   */
  public async sendNow(event: WebhookEventClass, data: unknown): Promise<WebhookDeliveryReport> {
    const settings = this.deps.settings();
    if (settings.url === '') {
      return { delivered: false, attempts: 0, error: 'no webhook url configured' };
    }
    // webhook.test bypasses toggles by construction (eventEnabled);
    // other classes honor them even on the awaited path.
    if (!eventEnabled(settings, event)) {
      return { delivered: false, attempts: 0, error: `event class ${event} is disabled` };
    }
    return this.deliver(event, data, settings, this.now(), 'send');
  }

  /**
   * One delivery cycle. `mode`: an `emit` (fire-and-forget) event whose
   * every attempt failed on the proxy is parked instead of dropped; the
   * awaited test `send` reports honestly and never parks; a `redeliver`
   * round keeps a still-proxy-failing event at the queue head itself.
   */
  private async deliver(
    event: WebhookEventClass,
    data: unknown,
    settings: WebhookSettingsT,
    sentAt: number,
    mode: 'emit' | 'send' | 'redeliver',
  ): Promise<WebhookDeliveryReport> {
    const { body, headers } = serializeEnvelope(settings.secret, {
      event,
      sentAt: new Date(sentAt).toISOString(),
      data,
    });
    let lastStatus: number | undefined;
    let lastError: string | undefined;
    const maxAttempts = 1 + WEBHOOK_RETRY_BUDGET;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!isHttpUrl(settings.url)) {
        // Belt-and-braces: the settings layer validated this, but the
        // outbound hop re-checks (never an accidental generic fetcher).
        const error = `webhook url is not http(s): ${settings.url}`;
        this.deps.onDrop?.({ event, attempts: attempt - 1, error });
        return { delivered: false, attempts: attempt - 1, error };
      }
      try {
        const result = await this.post(settings.url, body, headers, this.timeoutMs);
        lastStatus = result.status;
        if (result.status >= 200 && result.status < 300) {
          return { delivered: true, attempts: attempt, status: result.status };
        }
        lastError = `HTTP ${String(result.status)}`;
      } catch (error: unknown) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (attempt < maxAttempts) {
        await new Promise((resolve): void => {
          setTimeout(resolve, this.backoffMs(attempt));
        });
      }
    }
    // [proxy-blame] every attempt died on the operator's proxy: park it
    // for redelivery instead of losing it (lens L-05).
    const proxyDown = lastStatus === undefined && isProxyFailureText(lastError);
    if (proxyDown && mode === 'emit') {
      this.park({ event, data, sentAt }, lastError ?? 'proxy');
      return { delivered: false, attempts: maxAttempts, error: lastError ?? 'proxy', parked: true };
    }
    if (proxyDown && mode === 'redeliver') {
      // still parked: the redelivery round decides (no drop line)
      return { delivered: false, attempts: maxAttempts, error: lastError ?? 'proxy' };
    }
    // Budget exhausted: DROP with a log line — lossy-tolerated by
    // contract; the inbox (and TRIAGE) remain the source of truth.
    this.deps.onDrop?.({ event, attempts: maxAttempts, error: lastError ?? 'unknown' });
    return {
      delivered: false,
      attempts: maxAttempts,
      ...(lastStatus !== undefined ? { status: lastStatus } : {}),
      error: lastError ?? 'unknown',
    };
  }
}

import type { LimiterRelease, SiteLimiter } from './types.js';

/** Lowercased URL host (host:port kept — different ports limit apart). */
function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

interface HostState {
  active: number;
  queue: Array<{ grant: (r: LimiterRelease) => void; fail: () => void }>;
}

interface HostLimit {
  limit: number;
  state: HostState;
}

/**
 * Per-site connection limiter (DESIGN §7.1 "per-site limiter"; FMD2
 * `THTTPQueue` / `ModuleContainer.MaxConnectionLimit` — a limit of 0
 * means no limit). FIFO slot queue per host with direct hand-off on
 * release, and §4 cancellation: `cancelAll()` resolves every queued
 * waiter with null (queued-but-unstarted → fail fast) while granted
 * slots are untouched; releases keep decrementing normally.
 */
export class PerHostSiteLimiter implements SiteLimiter {
  private readonly hosts = new Map<string, HostLimit>();
  private cancelled = false;

  constructor(private defaultLimit = 0) {}

  setHostLimit(host: string, limit: number): void {
    this.entry(host).limit = Math.max(0, Math.trunc(limit));
  }

  limitFor(url: string): number {
    return this.entry(hostOf(url)).limit;
  }

  activeFor(url: string): number {
    return this.entry(hostOf(url)).state.active;
  }

  async acquire(url: string, isCancelled: () => boolean): Promise<LimiterRelease | null> {
    const entry = this.entry(hostOf(url));
    if (entry.limit <= 0) {
      return () => undefined; // unlimited: nothing to count (FMD2 limit 0)
    }
    if (this.cancelled || isCancelled()) {
      return null; // cancelled before start (§4 fail fast)
    }
    const st = entry.state;
    if (st.active < entry.limit) {
      st.active += 1;
      return this.makeRelease(st);
    }
    return new Promise<LimiterRelease | null>((resolve) => {
      st.queue.push({
        grant: (release) => resolve(release),
        fail: () => resolve(null),
      });
    });
  }

  cancelAll(): void {
    this.cancelled = true;
    for (const entry of this.hosts.values()) {
      const waiters = entry.state.queue.splice(0, entry.state.queue.length);
      for (const w of waiters) {
        w.fail();
      }
    }
  }

  private makeRelease(st: HostState): LimiterRelease {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = st.queue.shift();
      if (next !== undefined) {
        next.grant(this.makeRelease(st)); // slot transfers; active unchanged
        return;
      }
      st.active = Math.max(0, st.active - 1);
    };
  }

  private entry(host: string): HostLimit {
    const key = host === '' ? '(invalid-url)' : host;
    let entry = this.hosts.get(key);
    if (entry === undefined) {
      entry = { limit: this.defaultLimit, state: { active: 0, queue: [] } };
      this.hosts.set(key, entry);
    }
    return entry;
  }
}

/** The module-wide connection queue port (engine facade's ModuleConnectionGate). */
export interface ModuleConnectionGatePort {
  readonly limit: number;
  active(): number;
  acquire(isCancelled: () => boolean, signal?: AbortSignal): Promise<LimiterRelease | null>;
}

/**
 * The per-job limiter over a module's MaxConnectionLimit queue (FMD2
 * `ModuleContainer.ConnectionsQueue`, WebsiteModules.pas:309,358 — ONE
 * queue per module, shared by every task and every HTTP object of the
 * module, not one per job and not one per host). Every image fetch of
 * every concurrent chapter of the module takes a slot of the SAME
 * queue the engine workers' module requests take
 * (`THTTPSendThread.HTTPRequest`, httpsendthread.pas:578-590), so the
 * module never has more than MaxConnectionLimit connections open.
 *
 * Per-job like {@link PerHostSiteLimiter}: `cancelAll()` fails only
 * THIS job's queued waiters fast (§4) and is terminal for this job;
 * other jobs of the module keep their place in the shared queue.
 */
export class ModuleConnectionSiteLimiter implements SiteLimiter {
  private cancelled = false;
  private readonly controller = new AbortController();

  constructor(private readonly gate: ModuleConnectionGatePort) {}

  setHostLimit(): void {
    // The module's declared limit governs (MaxConnectionLimit) — not per host.
  }

  limitFor(): number {
    return this.gate.limit;
  }

  activeFor(): number {
    return this.gate.active();
  }

  acquire(_url: string, isCancelled: () => boolean): Promise<LimiterRelease | null> {
    return this.gate.acquire(() => this.cancelled || isCancelled(), this.controller.signal);
  }

  cancelAll(): void {
    this.cancelled = true;
    this.controller.abort();
  }
}

/**
 * The per-chapter download thread count — FMD2 `TTaskThread.GetCurrentLimit`
 * (uDownloadsManager.pas:869-880): the module's MaxThreadPerTaskLimit
 * replaces the option when set, never exceeding the option; the
 * module's MaxConnectionLimit caps it again (a thread without a
 * connection slot would only wait); at least 1.
 */
export function currentMaxThread(
  optionMaxThreads: number,
  moduleMaxThreadPerTaskLimit: number | undefined,
  moduleMaxConnectionLimit: number | undefined,
): number {
  const option = Math.trunc(optionMaxThreads);
  const perTask = Math.trunc(moduleMaxThreadPerTaskLimit ?? 0);
  const maxConnections = Math.trunc(moduleMaxConnectionLimit ?? 0);
  let current = perTask > 0 ? perTask : option;
  if (current > option) {
    current = option;
  }
  if (maxConnections > 0 && current > maxConnections) {
    current = maxConnections;
  }
  return current < 1 ? 1 : current;
}

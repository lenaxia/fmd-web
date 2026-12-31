/**
 * Per-site failure coalescing for `failure.digest` (charter-pinned):
 * check failures accumulate per SITE inside a 15-minute digest window
 * keyed on the FIRST failure; when the window closes, ONE digest entry
 * is emitted for that site. A dead site with 50 favorites therefore
 * produces ONE entry per digest window — never 50 notifications. A
 * failure arriving after the close opens a fresh window.
 *
 * "Site" is the module id (one module = one site = one origin; the
 * same taxonomy TRIAGE and the availability record use).
 *
 * Deterministic by construction: the window timer is an injected
 * scheduling seam (tests drive it manually; production uses unref'd
 * setTimeout — a pending digest never holds the process open).
 *
 * Durable like `job.failed` (story 50): with a `persist` port bound (the
 * assembly binds app_settings `webhook.failureDigestWindows`) every
 * change rewrites the snapshot of the open windows, and a restart
 * re-arms each one for its remaining time (an expired one is delivered
 * on the next tick). The snapshot is rewritten BEFORE the entry is
 * emitted, so a restored window is delivered at most once (story 72).
 * If that rewrite FAILS while the store still holds the window (app.db
 * is dead at the close), the entry is NOT emitted: the window stays
 * open and the close is retried every {@link FAILURE_FLUSH_RETRY_MS}, so
 * it is sent once the store accepts the clear — or, after a restart,
 * once by the boot that restores it (PR #55 review round 2). A window
 * the store never held is emitted at once (nothing could repeat it).
 */

import { z } from 'zod';
import type { FailureDigestData } from '@fmd/contract';

/** app_settings key of the durable open failure.digest windows. */
export const FAILURE_DIGEST_WINDOWS_SETTING = 'webhook.failureDigestWindows';

/** The digest window length (ms) — 15 minutes per site, charter-frozen. */
export const FAILURE_DIGEST_WINDOW_MS = 15 * 60 * 1000;

/** Retry cadence of a window close whose snapshot rewrite failed. */
export const FAILURE_FLUSH_RETRY_MS = 60_000;

/** Cap on the affected-favorites sample riding a digest entry. */
export const FAILURE_DIGEST_SAMPLE_CAP = 5;

/** Cancellation handle for one armed window-flush timer. */
export interface FailureWindowTimer {
  cancel(): void;
}

/** Scheduling seam (production: unref'd setTimeout; tests: manual). */
export type ScheduleFlush = (fire: () => void, ms: number) => FailureWindowTimer;

export const setTimeoutFlush: ScheduleFlush = (fire, ms): FailureWindowTimer => {
  const timer = setTimeout(fire, ms);
  timer.unref?.();
  return {
    cancel: (): void => {
      clearTimeout(timer);
    },
  };
};

/** One open failure.digest window as persisted across restarts. */
export const PersistedFailureWindowSchema = z.object({
  moduleId: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  favorites: z.array(z.string()).min(1),
  failureCount: z.number().int().positive(),
  firstError: z.string(),
  lastError: z.string(),
});
export type PersistedFailureWindowT = z.infer<typeof PersistedFailureWindowSchema>;

/** Durable store for the open windows (absent = in-memory only). */
export interface FailureWindowStore {
  /** The last saved snapshot (undefined / unparseable = none). */
  load(): unknown;
  save(windows: readonly PersistedFailureWindowT[]): void;
}

/** The app_settings binding the assembly uses (one JSON row). */
export function settingsFailureWindowStore(store: {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
}): FailureWindowStore {
  return {
    load: (): unknown => {
      const raw = store.getSetting(FAILURE_DIGEST_WINDOWS_SETTING);
      if (raw === undefined) {
        return undefined;
      }
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return undefined;
      }
    },
    save: (windows): void => {
      store.setSetting(FAILURE_DIGEST_WINDOWS_SETTING, JSON.stringify(windows));
    },
  };
}

export interface SiteFailureCoalescerDeps {
  /** Digest-window length override (tests shrink it; default 15 min). */
  readonly windowMs?: number;
  /** Wall clock (default Date.now). */
  readonly now?: () => number;
  /** Timer scheduling (default unref'd setTimeout). */
  readonly schedule?: ScheduleFlush;
  /** The ONE emission sink — the notifier's fire-and-forget emit. */
  readonly onDigest: (entry: FailureDigestData) => void;
  /** Durable open windows (restored + re-armed at construction). */
  readonly persist?: FailureWindowStore;
}

interface OpenWindow {
  readonly moduleId: string;
  readonly startedAt: number;
  readonly favorites: Set<string>;
  failureCount: number;
  firstError: string;
  lastError: string;
  timer: FailureWindowTimer;
}

export class SiteFailureCoalescer {
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly schedule: ScheduleFlush;

  public constructor(private readonly deps: SiteFailureCoalescerDeps) {
    this.windowMs = deps.windowMs ?? FAILURE_DIGEST_WINDOW_MS;
    this.now = deps.now ?? ((): number => Date.now());
    this.schedule = deps.schedule ?? setTimeoutFlush;
    this.restore();
  }

  /**
   * Record one check failure against its site. Opens the site's window
   * on first sight (arming the flush timer for the window's full
   * length from the FIRST failure — later failures never extend it);
   * coalesces otherwise. Never throws (a notification path must never
   * take the pipe down).
   */
  public record(moduleId: string, mangaKey: string, error: unknown, at?: number): void {
    const now = at ?? this.now();
    const message = error instanceof Error ? error.message : String(error);
    const messageTruncated = message.slice(0, 500);
    const open = this.windows.get(moduleId);
    if (open !== undefined) {
      open.failureCount += 1;
      open.favorites.add(mangaKey);
      open.lastError = messageTruncated;
      this.save();
      return;
    }
    const moduleIdSafe = moduleId;
    const timer = this.schedule((): void => this.flush(moduleIdSafe), this.windowMs);
    this.windows.set(moduleIdSafe, {
      moduleId: moduleIdSafe,
      startedAt: now,
      favorites: new Set([mangaKey]),
      failureCount: 1,
      firstError: messageTruncated,
      lastError: messageTruncated,
      timer,
    });
    this.save();
  }

  /**
   * Close one site's window and emit its single coalesced entry. The
   * timer calls this; tests may call it directly at a chosen clock
   * time (pass `at` to stamp the window end deterministically).
   */
  public flush(moduleId: string, at?: number): void {
    const open = this.windows.get(moduleId);
    if (open === undefined) {
      return;
    }
    open.timer.cancel();
    this.windows.delete(moduleId);
    if (!this.save() && this.stored.has(moduleId)) {
      // The store still holds this window and could not be told it was
      // sent: emitting now would repeat it after a restart. Keep it open
      // and retry the close; the next boot delivers it otherwise.
      open.timer = this.schedule((): void => this.flush(moduleId), FAILURE_FLUSH_RETRY_MS);
      this.windows.set(moduleId, open);
      return;
    }
    const endedAt = at ?? this.now();
    this.deps.onDigest({
      moduleId: open.moduleId,
      windowStartedAt: new Date(open.startedAt).toISOString(),
      windowEndedAt: new Date(endedAt).toISOString(),
      failureCount: open.failureCount,
      affectedFavoritesCount: open.favorites.size,
      affectedFavoritesSample: [...open.favorites].slice(0, FAILURE_DIGEST_SAMPLE_CAP),
      firstError: open.firstError,
      lastError: open.lastError,
    });
  }

  /** Sites with an open window right now (test/observability seam). */
  public openSites(): readonly string[] {
    return [...this.windows.keys()].sort();
  }

  /**
   * Shutdown path: cancel every timer WITHOUT emitting. The persisted
   * snapshot is left in place, so the next boot re-arms (and delivers)
   * every window that was still open.
   */
  public dispose(): void {
    for (const open of this.windows.values()) {
      open.timer.cancel();
    }
    this.windows.clear();
  }

  private restore(): void {
    if (this.deps.persist === undefined) {
      return;
    }
    let raw: unknown;
    try {
      raw = this.deps.persist.load();
    } catch {
      return;
    }
    const parsed = z.array(PersistedFailureWindowSchema).safeParse(raw);
    if (!parsed.success) {
      return;
    }
    const now = this.now();
    for (const row of parsed.data) {
      if (this.windows.has(row.moduleId)) {
        continue;
      }
      const remaining = Math.max(0, row.startedAt + this.windowMs - now);
      const moduleId = row.moduleId;
      const timer = this.schedule((): void => this.flush(moduleId), remaining);
      this.windows.set(moduleId, {
        moduleId,
        startedAt: row.startedAt,
        favorites: new Set(row.favorites),
        failureCount: row.failureCount,
        firstError: row.firstError,
        lastError: row.lastError,
        timer,
      });
      this.stored.add(moduleId);
    }
  }

  /** Rewrite the snapshot; false = the store refused (it keeps its last snapshot). */
  private save(): boolean {
    if (this.deps.persist === undefined) {
      return true;
    }
    try {
      this.deps.persist.save(
        [...this.windows.values()].map(
          (open): PersistedFailureWindowT => ({
            moduleId: open.moduleId,
            startedAt: open.startedAt,
            favorites: [...open.favorites],
            failureCount: open.failureCount,
            firstError: open.firstError,
            lastError: open.lastError,
          }),
        ),
      );
      this.stored = new Set(this.windows.keys());
      return true;
    } catch {
      // a store error never reaches the check; the window stays in memory
      return false;
    }
  }

  private readonly windows = new Map<string, OpenWindow>();
  /** The sites the store's last accepted snapshot holds. */
  private stored = new Set<string>();
}

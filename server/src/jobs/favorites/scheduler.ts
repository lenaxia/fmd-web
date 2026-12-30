/**
 * Favorites scheduler (DESIGN §7.2 item 5) — the `OptionMaxFavoriteThreads`
 * / `OptionAutoCheckFavIntervalMinutes` analogs (FMDOptions.pas:130,
 * :153-154; uFavoritesManager.pas:717, :737): favorites are checked on a
 * per-favorite interval with AT MOST `maxConcurrent` checks in flight
 * (FMD2 default: 1 thread), each dispatch delayed by a jitter term so
 * sweeps spread out, and a slow favorite's check blocks ONLY its own
 * slot — the dispatch loop runs again after every completion, so the
 * remaining slots keep serving the other due favorites (no head-of-line
 * starvation).
 *
 * Fully deterministic under an injected {@link FavoriteClock} (the same
 * `now()/delay()` shape as the §6.1 `SyncClock`): unit tests drive
 * virtual time with a `FakeClock` and prove the concurrency bound, the
 * interval+jitter scheduling and the no-starvation property without any
 * wall-clock sleeps.
 */

/** Time source + delay primitive the scheduler runs on. */
export interface FavoriteClock {
  /** Current time in ms (arbitrary epoch). */
  now(): number;
  /** Resolve after `ms` of clock time (cancellation is by flag). */
  delay(ms: number): Promise<void>;
}

/** Wall-clock implementation (production). */
export const systemFavoriteClock: FavoriteClock = {
  now(): number {
    return Date.now();
  },
  delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  },
};

/** The scheduler's view of one favorite (identity + cadence). */
export interface SchedulerFavorite {
  /** `LowerCase(ModuleID+Link)` — the stable identity. */
  readonly mangaKey: string;
  /** Per-favorite override of the scheduler default interval. */
  readonly intervalMs?: number;
}

export interface FavoriteSchedulerOptions {
  /** Max checks in flight (`OptionMaxFavoriteThreads`; FMD2 default 1). */
  readonly maxConcurrent?: number;
  /** Default per-favorite interval (`OptionAutoCheckFavIntervalMinutes`). */
  readonly intervalMs?: number;
  /** Random extra delay added to every computed interval (>= 0). */
  readonly jitterMs?: number;
  /** Jitter source in [0,1) — inject a deterministic one in tests. */
  readonly jitter?: () => number;
  readonly clock?: FavoriteClock;
  /** Failure sink — a failed check must never break the loop. */
  readonly onError?: (favorite: SchedulerFavorite, error: unknown) => void;
  /**
   * Sweep-boundary seam (webhook story, D1 §3 pipeline): fires when a
   * check sweep ENDS — the running set just drained AND no favorite is
   * due at the current clock time (a completion that immediately
   * re-claims the next due favorite does NOT end the sweep; the
   * contiguous busy period is the sweep). A busy period that never
   * ends (the sweep outgrew the interval) is cut into rounds: a sweep
   * also ends when a favorite it already checked is due again (TLA+
   * FavoritesPipe F13). The favorites.digest consumer hangs off this;
   * absent = no sweep boundary observed.
   */
  readonly onSweepIdle?: () => void;
}

export interface SchedulerStats {
  /** Manga keys with a check in flight right now. */
  readonly running: readonly string[];
  /** Keys past their due time, waiting for a free slot. */
  readonly pending: readonly string[];
  /** Next wake time among idle favorites (undefined = nothing armed). */
  readonly nextWakeAt: number | undefined;
}

/** FMD2 defaults (FMDOptions.pas:130, :153-154). */
export const DEFAULT_MAX_CONCURRENT = 1;
export const DEFAULT_INTERVAL_MS = 60 * 60 * 1_000;
export const DEFAULT_JITTER_MS = 30_000;
/** Backstop re-check while a favorite is due but every slot is busy. */
export const BACKSTOP_RECHECK_MS = 60_000;

export class FavoriteScheduler {
  private readonly clock: FavoriteClock;
  private readonly maxConcurrent: number;
  private defaultIntervalMsField: number;
  private readonly jitterMs: number;
  private readonly jitter: () => number;
  private readonly onError: (favorite: SchedulerFavorite, error: unknown) => void;
  private readonly onSweepIdle: () => void;

  private readonly nextDue = new Map<string, number>();
  private readonly running = new Set<string>();
  /**
   * Favorites whose check completed in the current sweep (TLA+
   * FavoritesPipe F13): one of them due again means the round wrapped.
   */
  private readonly sweepChecked = new Set<string>();
  private stopped = true;
  /** Set by stop(): the loop never restarts after dispose. */
  private disposed = false;
  /** Set while a dispatch is walking the queue (re-entrancy guard). */
  private dispatching = false;
  /** The wake time the pending delay timer targets (dedupe). */
  private armedAt: number | undefined;
  /** A full-slots backstop timer is pending (at most one). */
  private backstopArmed = false;
  private drained: (() => void) | undefined;

  public constructor(
    private readonly deps: {
      readonly list: () => readonly SchedulerFavorite[];
      readonly check: (favorite: SchedulerFavorite) => Promise<void>;
    } & FavoriteSchedulerOptions,
  ) {
    this.clock = deps.clock ?? systemFavoriteClock;
    this.maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.defaultIntervalMsField = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.jitterMs = Math.max(0, deps.jitterMs ?? DEFAULT_JITTER_MS);
    this.jitter = deps.jitter ?? Math.random;
    this.onError = deps.onError ?? ((): void => {});
    this.onSweepIdle = deps.onSweepIdle ?? ((): void => {});
  }

  /**
   * Start the loop (once; a stopped scheduler never restarts). FMD2 has
   * two independent options (FMDOptions.pas:152-154): the startup check
   * (`OptionAutoCheckFavStartup`, frmMain.pas:2078-2081) and the periodic
   * timer (`OptionAutoCheckFavInterval`, frmMain.pas:6335-6336) — so the
   * loop always runs and `immediate` only picks the first due point:
   * - `immediate` (default): every favorite is due now (the startup
   *   check), bounded by the slot count;
   * - otherwise: every favorite is first due one interval (+jitter) from
   *   now (the timer's first tick).
   * The first dispatch runs synchronously; the wake timer arms for the
   * following due points.
   */
  public start(options: { readonly immediate?: boolean } = {}): void {
    if (!this.stopped || this.disposed) {
      return;
    }
    this.stopped = false;
    const now = this.clock.now();
    const immediate = options.immediate !== false;
    for (const favorite of this.deps.list()) {
      if (!this.nextDue.has(favorite.mangaKey) && this.intervalFor(favorite) > 0) {
        this.nextDue.set(favorite.mangaKey, immediate ? now : now + this.nextDelayMs(favorite));
      }
    }
    this.dispatch();
  }

  /**
   * Stop accepting favorites; in-flight checks settle via {@link drain}.
   * Final: a later {@link start} is a no-op (a registry boot that lands
   * after dispose must not revive the loop).
   */
  public stop(): void {
    this.stopped = true;
    this.disposed = true;
  }

  /**
   * The favorites set changed (create, re-add, enable, transfer, import):
   * rescan + dispatch so a new or re-enabled favorite is scheduled even
   * when nothing else is armed (an EMPTY scheduler has no wake timer).
   * A no-op until {@link start} — start lists every favorite itself.
   */
  public poke(): void {
    this.dispatch();
  }

  /** The live default per-favorite interval (Settings → Updates parity). */
  public defaultIntervalMs(): number {
    return this.defaultIntervalMsField;
  }

  /**
   * Replace the default interval at runtime (PUT /api/settings/favorites):
   * every idle next-due stamp is invalidated so the new cadence applies
   * from now (in-flight checks complete normally and re-arm under the
   * new default). `<= 0` disables future scheduling entirely. An
   * UNCHANGED interval is a no-op: re-saving the settings (or changing
   * only checkAtStartup) must not trigger a sweep of live site traffic
   * (operator dry run P3-9).
   */
  public setDefaultIntervalMs(ms: number): void {
    if (ms === this.defaultIntervalMsField) {
      return;
    }
    this.defaultIntervalMsField = ms;
    if (ms <= 0) {
      this.nextDue.clear();
      return;
    }
    if (this.stopped) {
      // Not started yet (the registry is still booting) or disposed:
      // start() stamps every favorite under the new default itself.
      return;
    }
    // Re-arm everything without an explicit per-favorite override at
    // `now` — the dispatch loop claims only what slots allow, so a
    // shorter interval surfaces immediately without a check storm.
    const now = this.clock.now();
    for (const favorite of this.deps.list()) {
      if (favorite.intervalMs === undefined || favorite.intervalMs <= 0) {
        this.nextDue.set(favorite.mangaKey, now);
      }
    }
    this.dispatch();
  }

  /** Resolve once every in-flight check has settled (no new claims). */
  public async drain(): Promise<void> {
    if (this.running.size === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.drained = resolve;
    });
    this.drained = undefined;
  }

  /**
   * Dispatch pass: claim every due favorite while free slots remain,
   * then re-arm the wake timer. Public so tests (and `fire`) can drive
   * dispatches manually at a fixed clock time.
   */
  public dispatch(): void {
    if (this.stopped || this.dispatching) {
      return;
    }
    this.dispatching = true;
    // ONE clock read per pass: arm() must judge "already due" at the same
    // instant the claim loop did. With a second read, a timer that fires
    // 1 ms early (Node timers run on the monotonic loop clock, not
    // Date.now()) plus a clock tick during rescan() left the favorite
    // neither claimed nor armed — the loop stopped for good.
    const now = this.clock.now();
    try {
      this.rescan(now);
      const due = [...this.nextDue.entries()]
        .filter(([key, at]) => at <= now && !this.running.has(key))
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
      for (const [key] of due) {
        if (this.running.size >= this.maxConcurrent) {
          break;
        }
        this.claim(key, now);
      }
    } finally {
      this.dispatching = false;
    }
    void this.arm(now);
  }

  /** Scheduling snapshot (test/observability seam). */
  public stats(): SchedulerStats {
    const now = this.clock.now();
    const pending = [...this.nextDue.entries()]
      .filter(([key, at]) => at <= now && !this.running.has(key))
      .map(([key]) => key)
      .sort();
    const idle = [...this.nextDue.entries()]
      .filter(([key]) => !this.running.has(key))
      .map(([, at]) => at);
    return {
      running: [...this.running].sort(),
      pending,
      nextWakeAt: idle.length > 0 ? Math.min(...idle) : undefined,
    };
  }

  /** Interval for one favorite: override > scheduler default (<= 0 = never auto). */
  private intervalFor(favorite: SchedulerFavorite): number {
    return favorite.intervalMs ?? this.defaultIntervalMsField;
  }

  /** True when no idle favorite is due at the current clock time. */
  private nothingDueNow(): boolean {
    const now = this.clock.now();
    for (const at of this.nextDue.values()) {
      if (at <= now) {
        return false;
      }
    }
    return true;
  }

  /** True when a favorite already checked in this sweep is due again. */
  private sweepWrapped(): boolean {
    const now = this.clock.now();
    for (const key of this.sweepChecked) {
      const at = this.nextDue.get(key);
      if (at !== undefined && at <= now) {
        return true;
      }
    }
    return false;
  }

  /** interval + jitter — the next check lands in `[I, I+J)` after this one. */
  private nextDelayMs(favorite: SchedulerFavorite): number {
    const base = this.intervalFor(favorite);
    if (base <= 0) {
      return base;
    }
    return base + (this.jitterMs > 0 ? Math.floor(this.jitter() * this.jitterMs) : 0);
  }

  /** Add new favorites (first due one interval + jitter from now); drop
   * deleted ones (unless running). FMD2 has one global timer, so a
   * favorite added or re-enabled mid-run is first checked at the next
   * tick — at most one interval later (frmMain.pas:1871-1882, :6335);
   * its Add already fetched and seeded the chapter list
   * (frmMain.pas:2829-2836), so an immediate re-check would only spend
   * the site's request budget. Interval <= 0 favorites are check-now
   * only — the scheduler must NEVER schedule them, or the rescan loop
   * would re-add and re-check them forever. */
  private rescan(now: number): void {
    const live = new Set(this.deps.list().map((f) => f.mangaKey));
    for (const key of [...this.nextDue.keys()]) {
      if (!live.has(key) && !this.running.has(key)) {
        this.nextDue.delete(key);
      }
    }
    for (const favorite of this.deps.list()) {
      if (!this.nextDue.has(favorite.mangaKey) && !this.running.has(favorite.mangaKey) && this.intervalFor(favorite) > 0) {
        this.nextDue.set(favorite.mangaKey, now + this.nextDelayMs(favorite));
      }
    }
  }

  /** Claim one slot and run the check; completion re-dispatches. */
  private claim(key: string, startedAt: number): void {
    const favorite = this.deps.list().find((f) => f.mangaKey === key);
    if (favorite === undefined) {
      this.nextDue.delete(key);
      return;
    }
    this.running.add(key);
    void this.deps
      .check(favorite)
      .catch((error: unknown): void => {
        this.onError(favorite, error);
      })
      .then((): void => {
        this.running.delete(key);
        this.sweepChecked.add(key);
        // Next due = completion time + interval + jitter (:376 parity —
        // the check stamps lastCheck, the cadence counts from it).
        const delayMs = this.nextDelayMs(favorite);
        if (delayMs > 0) {
          this.nextDue.set(key, this.clock.now() + delayMs);
        } else {
          this.nextDue.delete(key);
        }
        // Sweep boundary (webhook story, D1 §3): the contiguous busy
        // period ends here — nothing in flight AND nothing due at the
        // clock (a completion with the next favorite still due does NOT
        // end the sweep; the re-dispatch below claims it). TLA+
        // FavoritesPipe F13: once favorites ÷ maxConcurrent × the check
        // time outgrows the interval, early favorites are due again
        // before the rest were checked and the busy period never ends —
        // favorites.digest starved forever. So a busy sweep ALSO ends
        // when a favorite it already checked is due again (the round
        // wrapped): one digest per round in overload, and a short busy
        // period still ends exactly once, at idle.
        const idle = this.running.size === 0 && this.nothingDueNow();
        if (idle || this.sweepWrapped()) {
          try {
            this.onSweepIdle();
          } catch {
            // a digest seam must never break the loop
          }
          this.sweepChecked.clear();
        }
        const resolveDrain = this.drained;
        if (this.running.size === 0 && resolveDrain !== undefined) {
          resolveDrain();
        }
        this.dispatch();
      });
    void startedAt;
  }

  /**
   * Arm the wake timer for the earliest due idle favorite, judged at the
   * dispatch pass's own `now`. Never returns without a timer while an
   * idle favorite exists. An ALREADY-due one with every slot busy waits
   * for a completion (which re-dispatches), backed by ONE pending
   * {@link BACKSTOP_RECHECK_MS} timer instead of a delay(0) busy-loop; an
   * already-due one with a free slot (clock skew) re-dispatches at once.
   */
  private async arm(now: number): Promise<void> {
    if (this.stopped) {
      return;
    }
    const idle = [...this.nextDue.entries()]
      .filter(([key]) => !this.running.has(key))
      .map(([, at]) => at);
    if (idle.length === 0) {
      return;
    }
    const wake = Math.min(...idle);
    if (wake <= now && this.running.size >= this.maxConcurrent) {
      if (this.backstopArmed) {
        return;
      }
      this.backstopArmed = true;
      await this.clock.delay(BACKSTOP_RECHECK_MS);
      this.backstopArmed = false;
    } else {
      if (this.armedAt === wake) {
        return;
      }
      this.armedAt = wake;
      await this.clock.delay(Math.max(0, wake - now));
      this.armedAt = undefined;
    }
    if (this.stopped) {
      return;
    }
    this.dispatch();
  }
}

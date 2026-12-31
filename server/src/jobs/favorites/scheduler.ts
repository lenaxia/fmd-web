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
  /**
   * A dispatch pass could not read the favorites (a SQLite error inside
   * `list()`): told ONCE per failure streak — the first failed pass —
   * never once per retry tick. The pass still ends with a timer armed
   * ({@link LIST_RETRY_MS}), so the loop outlives the outage.
   */
  readonly onListError?: (error: unknown) => void;
  /** The first pass that read the favorites again after a streak. */
  readonly onListRecovered?: (info: { readonly failedPasses: number }) => void;
  /**
   * EVERY failed pass (story 72's health alerts count the streak):
   * `failedPasses` is the streak length including this pass.
   */
  readonly onListFailed?: (info: { readonly failedPasses: number; readonly error: unknown }) => void;
  /** EVERY pass that listed the favorites (story 72: closes a database episode, also one restored after a restart). */
  readonly onListed?: () => void;
  /**
   * Stall watchdog: its LONGEST sleep (ms; absent/<= 0 = no watchdog).
   * It wakes at the stall deadline (or after this cap, whichever comes
   * first — so a shortened interval is picked up) and judges
   * {@link FavoriteScheduler.health}; `onStall` fires once when the
   * scheduler turns stalled, `onStallCleared` once when a check runs
   * again. The watchdog has its own timer — it does not ride the wake
   * chain it is watching.
   */
  readonly watchdogMs?: number;
  readonly onStall?: (health: SchedulerHealth) => void;
  readonly onStallCleared?: (health: SchedulerHealth) => void;
}

/** Liveness snapshot: is the periodic check still running? */
export interface SchedulerHealth {
  /**
   * Scheduled favorites exist (as of the last successful listing; before
   * any listing has succeeded, a default interval above 0 counts as
   * scheduled) and no scheduled check has STARTED for
   * {@link SchedulerHealth.thresholdMs}.
   */
  readonly stalled: boolean;
  /** Start time of the last scheduled check (undefined = none yet). */
  readonly lastCheckAt: number | undefined;
  /**
   * `STALL_INTERVALS` × the shortest interval among the scheduled
   * favorites, plus the jitter term (undefined = nothing scheduled).
   */
  readonly thresholdMs: number | undefined;
  /** Consecutive dispatch passes that could not list the favorites. */
  readonly listFailures: number;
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
/** Retry cadence after a pass that could not list the favorites. */
export const LIST_RETRY_MS = 60_000;
/** No scheduled check for this many intervals = stalled (watchdog). */
export const STALL_INTERVALS = 3;
/** The runtime's longest watchdog sleep (it otherwise wakes at the stall deadline). */
export const DEFAULT_WATCHDOG_MS = 15 * 60_000;

export class FavoriteScheduler {
  private readonly clock: FavoriteClock;
  private readonly maxConcurrent: number;
  private defaultIntervalMsField: number;
  private readonly jitterMs: number;
  private readonly jitter: () => number;
  private readonly onError: (favorite: SchedulerFavorite, error: unknown) => void;
  private readonly onSweepIdle: () => void;
  private readonly watchdogMs: number;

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
  /** A list-failure retry timer is pending (at most one). */
  private retryArmed = false;
  /** start() still owes the first listing (it failed, or runs in the pass). */
  private seedPending: { readonly immediate: boolean } | undefined;
  /** setDefaultIntervalMs() still owes the re-stamp of default-interval favorites. */
  private restampPending = false;
  /** Consecutive passes whose listing threw (the error streak). */
  private listFailures = 0;
  /** Start time of the last scheduled check. */
  private lastCheckAt: number | undefined;
  /** Shortest interval among the listed scheduled favorites. */
  private minIntervalMs: number | undefined;
  /** Stall clock origin: start, or the last change of {@link minIntervalMs}. */
  private watchSince = 0;
  /** A dispatch pass has listed the favorites at least once. */
  private listedOnce = false;
  private stallReported = false;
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
    this.watchdogMs = deps.watchdogMs ?? 0;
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
   * following due points. The first listing runs inside that pass, so a
   * database error at boot is retried like any other failed pass (and
   * the startup check still runs once the listing succeeds) instead of
   * throwing out of start() with nothing armed.
   */
  public start(options: { readonly immediate?: boolean } = {}): void {
    if (!this.stopped || this.disposed) {
      return;
    }
    this.stopped = false;
    this.watchSince = this.clock.now();
    this.seedPending = { immediate: options.immediate !== false };
    this.dispatch();
    if (this.watchdogMs > 0) {
      void this.watch();
    }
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
    if (!this.listedOnce) {
      // never listed: the stall window runs on the default interval, so
      // a new default opens a fresh one (see stallIntervalMs)
      this.watchSince = this.clock.now();
    }
    if (ms <= 0) {
      this.nextDue.clear();
      // paused: nothing is scheduled, so nothing can stall
      this.minIntervalMs = undefined;
      this.watchSince = this.clock.now();
      this.reportStallCleared();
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
    // The re-stamp itself runs inside the dispatch pass (a listing that
    // throws there is retried; it never escapes into the settings PUT).
    this.restampPending = true;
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
    // Every pass ends with a timer armed, whatever the listing does: a
    // `list()` that throws (SQLite busy/corrupt/closed) used to escape
    // here — before arm() — so a timer-fired pass rejected unhandled and
    // nothing was ever armed again (PR #50 review follow-up 1).
    let listed = true;
    try {
      this.seed(now);
      this.restamp(now);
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
    } catch (error: unknown) {
      listed = false;
      this.listFailed(error);
    } finally {
      this.dispatching = false;
    }
    if (listed) {
      this.listedOnce = true;
      this.listRecovered();
      this.reportStallCleared();
      void this.arm(now);
    } else {
      void this.armRetry();
    }
  }

  /**
   * Liveness (the watchdog's and the metrics' input): stalled when
   * scheduled favorites exist and no scheduled check has started for
   * {@link STALL_INTERVALS} × the shortest interval (+ jitter) — counted
   * from the later of the last check, start(), and the last change of
   * that shortest interval (a favorite added to an empty scheduler, or a
   * new default, starts a fresh window).
   */
  public health(): SchedulerHealth {
    const intervalMs = this.stallIntervalMs();
    const thresholdMs = intervalMs === undefined ? undefined : STALL_INTERVALS * intervalMs + this.jitterMs;
    const since = Math.max(this.watchSince, this.lastCheckAt ?? Number.NEGATIVE_INFINITY);
    return {
      stalled: !this.stopped && thresholdMs !== undefined && this.clock.now() - since >= thresholdMs,
      lastCheckAt: this.lastCheckAt,
      thresholdMs,
      listFailures: this.listFailures,
    };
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

  /** start()'s first listing: every favorite's first due point. */
  private seed(now: number): void {
    if (this.seedPending === undefined) {
      return;
    }
    const { immediate } = this.seedPending;
    for (const favorite of this.deps.list()) {
      if (!this.nextDue.has(favorite.mangaKey) && this.intervalFor(favorite) > 0) {
        this.nextDue.set(favorite.mangaKey, immediate ? now : now + this.nextDelayMs(favorite));
      }
    }
    this.seedPending = undefined;
  }

  /** A new default interval: default-interval favorites are due now. */
  private restamp(now: number): void {
    if (!this.restampPending) {
      return;
    }
    for (const favorite of this.deps.list()) {
      if (favorite.intervalMs === undefined || favorite.intervalMs <= 0) {
        this.nextDue.set(favorite.mangaKey, now);
      }
    }
    this.restampPending = false;
  }

  /** One failed pass: told once per streak, never once per retry tick. */
  private listFailed(error: unknown): void {
    this.listFailures += 1;
    if (this.listFailures === 1) {
      try {
        this.deps.onListError?.(error);
      } catch {
        // a log seam must never break the loop
      }
    }
    try {
      this.deps.onListFailed?.({ failedPasses: this.listFailures, error });
    } catch {
      // an alert seam must never break the loop
    }
  }

  private listRecovered(): void {
    try {
      this.deps.onListed?.();
    } catch {
      // an alert seam must never break the loop
    }
    if (this.listFailures === 0) {
      return;
    }
    const failedPasses = this.listFailures;
    this.listFailures = 0;
    try {
      this.deps.onListRecovered?.({ failedPasses });
    } catch {
      // a log seam must never break the loop
    }
  }

  /**
   * The pass after a failed listing: ONE pending retry, never the normal
   * wake — the stale due stamps would otherwise re-dispatch at once
   * (delay(0)) into the same error, a hot loop.
   */
  private async armRetry(): Promise<void> {
    if (this.stopped || this.retryArmed) {
      return;
    }
    this.retryArmed = true;
    await this.clock.delay(LIST_RETRY_MS);
    this.retryArmed = false;
    if (this.stopped) {
      return;
    }
    this.dispatch();
  }

  /** The stall watchdog loop (own timer; one report per stall). */
  private async watch(): Promise<void> {
    while (!this.stopped) {
      await this.clock.delay(this.watchdogSleepMs());
      if (this.stopped) {
        return;
      }
      try {
        const health = this.health();
        if (health.stalled && !this.stallReported) {
          this.stallReported = true;
          this.deps.onStall?.(health);
        } else if (!health.stalled && this.stallReported) {
          this.stallReported = false;
          this.deps.onStallCleared?.(health);
        }
      } catch {
        // a log seam must never stop the watchdog
      }
    }
  }

  /**
   * The cadence the stall window is judged on: the shortest listed
   * interval. Before ANY listing has succeeded (the DB is down from boot)
   * nothing is known about the favorites, so the default interval stands
   * in — otherwise a scheduler that never read its favorites could never
   * be stalled (PR #52 review suggestion 1). A good listing with nothing
   * scheduled is genuinely idle (undefined).
   */
  private stallIntervalMs(): number | undefined {
    if (this.minIntervalMs !== undefined) {
      return this.minIntervalMs;
    }
    return !this.listedOnce && this.defaultIntervalMsField > 0 ? this.defaultIntervalMsField : undefined;
  }

  /**
   * A reported stall that no longer holds is cleared at once, from the
   * pass that ended it — not at the watchdog's next wake, up to
   * {@link watchdogMs} later (PR #52 review suggestion 2).
   */
  private reportStallCleared(): void {
    if (this.stopped || !this.stallReported || this.health().stalled) {
      return;
    }
    this.stallReported = false;
    try {
      this.deps.onStallCleared?.(this.health());
    } catch {
      // a log seam must never break the loop
    }
  }

  /** Until the stall deadline, capped at {@link watchdogMs}. */
  private watchdogSleepMs(): number {
    const health = this.health();
    if (health.stalled || health.thresholdMs === undefined) {
      return this.watchdogMs;
    }
    const since = Math.max(this.watchSince, health.lastCheckAt ?? Number.NEGATIVE_INFINITY);
    const untilDeadline = since + health.thresholdMs - this.clock.now();
    return Math.min(this.watchdogMs, Math.max(1, untilDeadline));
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
    let minIntervalMs: number | undefined;
    for (const favorite of this.deps.list()) {
      const interval = this.intervalFor(favorite);
      if (interval > 0) {
        minIntervalMs = minIntervalMs === undefined ? interval : Math.min(minIntervalMs, interval);
      }
      if (!this.nextDue.has(favorite.mangaKey) && !this.running.has(favorite.mangaKey) && interval > 0) {
        this.nextDue.set(favorite.mangaKey, now + this.nextDelayMs(favorite));
      }
    }
    if (minIntervalMs !== this.minIntervalMs) {
      // a new cadence (or the first scheduled favorite) opens a fresh
      // stall window — the old gap is not this cadence's stall
      this.minIntervalMs = minIntervalMs;
      this.watchSince = now;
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
    this.lastCheckAt = startedAt;
    let run: Promise<void>;
    try {
      run = this.deps.check(favorite);
    } catch (error: unknown) {
      run = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    void run
      .catch((error: unknown): void => {
        // a throwing failure sink (its own DB read) must not skip the
        // completion below — the slot would stay `running` forever
        try {
          this.onError(favorite, error);
        } catch {
          // swallowed: the loop outlives its log seam
        }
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

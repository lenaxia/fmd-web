// @vitest-environment node
/**
 * Favorites scheduler tests (DESIGN §7.2 item 5) — bounded concurrency
 * (`OptionMaxFavoriteThreads` analog), per-favorite interval
 * (`OptionAutoCheckFavIntervalMinutes` analog) + jitter, under a
 * deterministic FakeClock: time moves only inside `advance`, so every
 * claim/wake decision is observable without wall-clock sleeps.
 *
 * Pinned properties:
 *   - at most `maxConcurrent` checks in flight, ever;
 *   - freed slots immediately serve the next due favorite — a slow
 *     favorite blocks only ITS slot (no head-of-line starvation);
 *   - the next due time lands in `[interval, interval + jitter)` after
 *     the completion time (deterministic jitter source);
 *   - a failing check feeds `onError` and never breaks the loop;
 *   - favorites created after `start()` are picked up (rescan), first
 *     due one interval later (FMD2's next timer tick);
 *   - lifecycle: `start({ immediate: false })` defers the first sweep one
 *     interval, `poke()` wakes an empty scheduler, `stop()` is final.
 */
import { describe, expect, it } from 'vitest';
import {
  FavoriteScheduler,
  DEFAULT_INTERVAL_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_MAX_CONCURRENT,
  BACKSTOP_RECHECK_MS,
  LIST_RETRY_MS,
  type FavoriteClock,
  type SchedulerHealth,
  type SchedulerFavorite,
} from '../../../src/jobs/favorites/scheduler.js';

interface Timer {
  readonly at: number;
  readonly resolve: () => void;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** Several macrotask turns — the scheduler chain (timer wake → dispatch →
 * claim → completion → re-dispatch → re-arm) spans multiple promise hops,
 * each needing a turn to settle before the clock's bookkeeping runs. */
async function settle(turns: number = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await flushMicrotasks();
  }
}

/** Deterministic virtual clock — same discipline as the §6.1 SyncClock. */
class FakeClock implements FavoriteClock {
  private t = 0;
  private timers: Timer[] = [];

  now(): number {
    return this.t;
  }

  delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const at = this.t + ms;
      let i = 0;
      while (i < this.timers.length && this.timers[i]!.at <= at) {
        i += 1;
      }
      this.timers.splice(i, 0, { at, resolve });
    });
  }

  /** Resolve every timer due within `ms`, letting continuations run. */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    await settle();
    for (;;) {
      const next = this.timers[0];
      if (next === undefined || next.at > target) {
        break;
      }
      this.t = Math.max(this.t, next.at);
      this.timers.shift();
      next.resolve();
      await settle();
    }
    this.t = target;
    await settle();
  }
}

/** Manual-gate check: each favorite's check resolves via `release(key)`. */
class GatedChecks {
  readonly started: string[] = [];
  readonly gates = new Map<string, () => void>();
  readonly errors: Array<{ favorite: SchedulerFavorite; error: unknown }> = [];

  run(favorite: SchedulerFavorite): Promise<void> {
    this.started.push(favorite.mangaKey);
    return new Promise((resolve) => {
      this.gates.set(favorite.mangaKey, resolve);
    });
  }

  release(key: string): void {
    this.gates.get(key)?.();
    this.gates.delete(key);
  }
}

/** favorites.digest count origin/main's scheduler sends in the 50-favorite short-sweep drill. */
const SHORT_SWEEP_DIGESTS_ON_MAIN = 412;

function favorites(...keys: string[]): SchedulerFavorite[] {
  return keys.map((mangaKey) => ({ mangaKey }));
}

describe('FavoriteScheduler — bounded concurrency under a fake clock', (): void => {
  it('starts at most maxConcurrent checks among due favorites (FMD2 default 1)', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a', 'b', 'c'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      maxConcurrent: 2,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();

    // due order ties break by key: 'a' and 'b' claim, 'c' waits
    expect(checks.started.sort()).toEqual(['a', 'b']);
    expect([...scheduler.stats().running].sort()).toEqual(['a', 'b']);
    expect(scheduler.stats().pending).toEqual(['c']);
    expect(DEFAULT_MAX_CONCURRENT).toBe(1);
    scheduler.stop();
  });

  it('a freed slot immediately serves the next due favorite (a slow favorite does not starve others)', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('slow', 'b', 'c', 'd'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      maxConcurrent: 2,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    // due order ties break by key: 'b' and 'c' claim ('slow'/'d' wait)
    expect(checks.started.sort()).toEqual(['b', 'c']);

    // 'slow' never resolves; completing 'b' frees a slot → 'd' starts
    // (key order), then completing 'c' frees the last slot for 'slow' —
    // the slow favorite starves nobody.
    checks.release('b');
    await settle();
    expect(checks.started.sort()).toEqual(['b', 'c', 'd']);
    checks.release('c');
    await settle();
    expect(checks.started.sort()).toEqual(['b', 'c', 'd', 'slow']);
    expect([...scheduler.stats().running].sort()).toEqual(['d', 'slow']);
    scheduler.stop();
    checks.release('slow');
    checks.release('d');
  });

  it('reschedules into [interval, interval + jitter) after completion (deterministic jitter)', async (): Promise<void> => {
    const clock = new FakeClock();
    const ran: string[] = [];
    let nextJitter = 0.5;
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: async (favorite): Promise<void> => {
        ran.push(favorite.mangaKey);
      },
      clock,
      maxConcurrent: 1,
      intervalMs: 100_000,
      jitterMs: 1_000,
      jitter: (): number => nextJitter,
    });
    scheduler.start();
    await settle();
    expect(ran).toEqual(['a']);

    // completion at t≈0 → next due ≈ 100_000 + floor(0.5*1000) = 100_500
    expect(scheduler.stats().nextWakeAt).toBe(100_500);
    // waking just BEFORE the due point does nothing
    await clock.advance(100_499);
    expect(ran).toEqual(['a']);
    // waking past it reruns; run #2 completes at t=100_500
    await clock.advance(2);
    expect(ran).toEqual(['a', 'a']);
    // next due = completion(100_500) + interval + jitter = 201_000 —
    // short of it nothing reruns
    await clock.advance(99_000);
    expect(ran).toEqual(['a', 'a']);
    expect(scheduler.stats().nextWakeAt).toBe(201_000);

    // jitter 0.0 → the next due lands EXACTLY interval after the wake
    nextJitter = 0;
    await clock.advance(2_000);
    expect(ran).toEqual(['a', 'a', 'a']);
    expect(scheduler.stats().nextWakeAt).toBe(301_000);
    expect(DEFAULT_INTERVAL_MS).toBe(60 * 60 * 1_000);
    expect(DEFAULT_JITTER_MS).toBeGreaterThan(0);
    scheduler.stop();
  });

  it('per-favorite interval overrides the scheduler default; interval <= 0 never auto-reruns', async (): Promise<void> => {
    const clock = new FakeClock();
    const ran: string[] = [];
    const rows: SchedulerFavorite[] = [
      { mangaKey: 'fast', intervalMs: 10_000 },
      { mangaKey: 'manual', intervalMs: 0 },
    ];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => rows,
      check: async (favorite): Promise<void> => {
        ran.push(favorite.mangaKey);
      },
      clock,
      intervalMs: 999_999,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    // interval <= 0 favorites are check-now only: 'manual' is never
    // auto-scheduled, 'fast' runs immediately
    expect(ran).toEqual(['fast']);

    await clock.advance(10_000);
    expect(ran.filter((k) => k === 'fast').length).toBe(2);
    // 'manual' stays out of the schedule entirely; nothing is running
    expect(scheduler.stats().running).toEqual([]);
    expect(ran.filter((k) => k === 'manual').length).toBe(0);
    scheduler.stop();
  });

  it('a failing check feeds onError and the loop continues', async (): Promise<void> => {
    const clock = new FakeClock();
    const errors: unknown[] = [];
    const ran: string[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a', 'b'),
      check: async (favorite): Promise<void> => {
        if (favorite.mangaKey === 'a') {
          throw new Error('boom');
        }
        ran.push(favorite.mangaKey);
      },
      onError: (_favorite, error): void => {
        errors.push(error);
      },
      clock,
      maxConcurrent: 1,
      intervalMs: 50_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(errors).toEqual([new Error('boom')]);
    expect(ran).toEqual(['b']);
    // 'a' is scheduled again for its next interval
    expect(scheduler.stats().nextWakeAt).toBe(50_000);
    scheduler.stop();
  });

  it('favorites created after start() are picked up by the rescan, first due one interval later (FMD2 next tick)', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const rows: SchedulerFavorite[] = favorites('a');
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => rows,
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      maxConcurrent: 1,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(checks.started).toEqual(['a']);

    rows.push({ mangaKey: 'new' });
    checks.release('a');
    await settle();
    // FMD2 has one global timer: a favorite added mid-run is checked at
    // the next tick (frmMain.pas:1871-1882), never re-fetched right
    // after its Add seeded the list (frmMain.pas:2829-2836).
    expect(checks.started).toEqual(['a']);
    await clock.advance(60_000);
    expect(checks.started).toEqual(['a', 'a']);
    checks.release('a');
    await settle();
    expect(checks.started).toEqual(['a', 'a', 'new']);
    scheduler.stop();
    checks.release('new');
  });

  it('drain() resolves when the last in-flight check settles', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a', 'b'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      maxConcurrent: 2,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(scheduler.stats().running).toHaveLength(2);

    let drained = false;
    void scheduler.drain().then((): void => {
      drained = true;
    });
    await settle();
    expect(drained).toBe(false);
    checks.release('a');
    await settle();
    expect(drained).toBe(false);
    checks.release('b');
    await settle();
    expect(drained).toBe(true);
    scheduler.stop();
  });
});

describe('FavoriteScheduler.setDefaultIntervalMs — runtime interval (Settings → Updates parity)', (): void => {
  it('a shorter interval re-arms idle favorites due-now and they are checked immediately', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      maxConcurrent: 1,
      intervalMs: 3_600_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(checks.started).toEqual(['a']);
    checks.release('a');
    await settle();
    // next due = +3_600_000 — nothing fires before that.
    await clock.advance(60_000);
    expect(checks.started).toEqual(['a']);

    scheduler.setDefaultIntervalMs(1_000);
    expect(scheduler.defaultIntervalMs()).toBe(1_000);
    await settle();
    // 'a' re-armed due-now under the new cadence → claimed again.
    expect(checks.started).toEqual(['a', 'a']);
    checks.release('a');
    await settle();
    scheduler.stop();
  });

  it('an UNCHANGED interval (a settings re-save) re-arms nothing — no check runs (operator dry run P3-9)', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      maxConcurrent: 1,
      intervalMs: 3_600_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    checks.release('a');
    await settle();
    await clock.advance(60_000);
    const wake = scheduler.stats().nextWakeAt;

    scheduler.setDefaultIntervalMs(3_600_000);
    await settle();
    expect(checks.started).toEqual(['a']);
    expect(scheduler.stats().nextWakeAt).toBe(wake);
    scheduler.stop();
  });

  it('interval 0 (scheduled checks off) clears every pending wake — no future check fires', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      maxConcurrent: 1,
      intervalMs: 3_600_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(checks.started).toEqual(['a']);
    checks.release('a');
    await settle();
    // 'a' re-armed at +3_600_000 — flipping the interval off mid-flight
    // must clear that wake, not just future completions.
    scheduler.setDefaultIntervalMs(0);
    expect(scheduler.defaultIntervalMs()).toBe(0);
    expect(scheduler.stats().nextWakeAt).toBeUndefined();
    await clock.advance(100_000_000);
    expect(checks.started).toEqual(['a']);
    scheduler.stop();
  });
});

describe('FavoriteScheduler — onSweepIdle (the favorites.digest boundary)', (): void => {
  /** Immediate checks (no gates): every claimed check settles at once. */
  function immediateScheduler(
    opts: { keys: string[]; onSweepIdle: () => void },
  ): { scheduler: FavoriteScheduler; clock: FakeClock } {
    const clock = new FakeClock();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites(...opts.keys),
      check: (): Promise<void> => Promise.resolve(),
      onSweepIdle: opts.onSweepIdle,
      clock,
      maxConcurrent: 1,
      intervalMs: 60 * 60_000,
      jitterMs: 0,
    });
    return { scheduler, clock };
  }

  it('ONE sweep of many back-to-back checks fires onSweepIdle exactly once', async (): Promise<void> => {
    let sweeps = 0;
    const { scheduler, clock } = immediateScheduler({
      keys: ['a', 'b', 'c', 'd', 'e'],
      onSweepIdle: (): void => {
        sweeps += 1;
      },
    });
    scheduler.start();
    await settle();
    expect(sweeps).toBe(1);
    // Nothing further until the next interval — still one sweep.
    await clock.advance(30 * 60_000);
    expect(sweeps).toBe(1);
    scheduler.stop();
  });

  it('the next interval is a NEW sweep (a second firing)', async (): Promise<void> => {
    let sweeps = 0;
    const { scheduler, clock } = immediateScheduler({
      keys: ['a', 'b'],
      onSweepIdle: (): void => {
        sweeps += 1;
      },
    });
    scheduler.start();
    await settle();
    expect(sweeps).toBe(1);
    await clock.advance(60 * 60_000);
    await settle();
    expect(sweeps).toBe(2);
    scheduler.stop();
  });

  it('a zero-favorite scheduler never fires (nothing due, nothing ran)', async (): Promise<void> => {
    let sweeps = 0;
    const { scheduler, clock } = immediateScheduler({
      keys: [],
      onSweepIdle: (): void => {
        sweeps += 1;
      },
    });
    scheduler.start();
    await clock.advance(120 * 60_000);
    expect(sweeps).toBe(0);
    scheduler.stop();
  });

  it('a throwing onSweepIdle consumer never breaks the loop', async (): Promise<void> => {
    const started: string[] = [];
    const clock = new FakeClock();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a', 'b'),
      check: (favorite): Promise<void> => {
        started.push(favorite.mangaKey);
        return Promise.resolve();
      },
      onSweepIdle: (): void => {
        throw new Error('digest consumer exploded');
      },
      clock,
      maxConcurrent: 1,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(started.sort()).toEqual(['a', 'b']);
    // And the next sweep still runs — the loop survived the throw.
    await clock.advance(60_000);
    await settle();
    expect(started.length).toBe(4);
    scheduler.stop();
  });

  it('F13: a sweep that outlasts the interval still ends once its round wraps (favorites.digest is never starved)', async (): Promise<void> => {
    // 3 favorites × 30 min per check on one slot = a 90 min sweep
    // against a 60 min interval: the first favorite is due again before
    // the pass ends, so the scheduler never goes idle (TLA+
    // FavoritesPipe live_digest_starve). Each completed pass is a sweep.
    const HOUR = 60 * 60_000;
    const clock = new FakeClock();
    const sweepsAt: number[] = [];
    const checks: string[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a', 'b', 'c'),
      check: async (favorite): Promise<void> => {
        checks.push(favorite.mangaKey);
        await clock.delay(HOUR / 2);
      },
      onSweepIdle: (): void => {
        sweepsAt.push(clock.now());
      },
      clock,
      maxConcurrent: 1,
      intervalMs: HOUR,
      jitterMs: 0,
    });
    scheduler.start();
    await clock.advance(10 * HOUR);
    // the scheduler never idled: back to back the whole time (20 done, the 21st in flight)
    expect(checks).toHaveLength(21);
    // one digest per completed round of the 3 favorites (never one per check)
    expect(sweepsAt).toHaveLength(6);
    expect(sweepsAt[0]).toBe(1.5 * HOUR);
    for (let i = 1; i < sweepsAt.length; i += 1) {
      expect((sweepsAt[i] ?? 0) - (sweepsAt[i - 1] ?? 0)).toBe(1.5 * HOUR);
    }
    scheduler.stop();
  });

  it('F13 short sweeps (pinned to main): a later-due favorite joining a busy period does not split it', async (): Promise<void> => {
    // a due at 0, b first due at 60 min (added after start), 10 min
    // checks, one slot. From 60 min on, b's check runs into a's due time,
    // so each busy period is b then a: ONE sweep, as on origin/main.
    const MIN = 60_000;
    const clock = new FakeClock();
    const sweepsAt: number[] = [];
    let live = ['a'];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites(...live),
      check: async (): Promise<void> => {
        await clock.delay(10 * MIN);
      },
      onSweepIdle: (): void => {
        sweepsAt.push(clock.now() / MIN);
      },
      clock,
      maxConcurrent: 1,
      intervalMs: 60 * MIN,
      jitterMs: 0,
    });
    scheduler.start();
    live = ['a', 'b'];
    scheduler.poke();
    await clock.advance(4 * 60 * MIN);
    scheduler.stop();
    expect(sweepsAt).toEqual([10, 80, 150, 220]);
  });

  it('F13 short sweeps (pinned to main): 50 favorites × 5 s checks, 1 h + 30 s jitter, 24 h → the same digest count as main', async (): Promise<void> => {
    const clock = new FakeClock();
    let seed = 0x5eed;
    const prng = (): number => {
      // mulberry32
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const keys = Array.from({ length: 50 }, (_, i) => `f${String(i).padStart(2, '0')}`);
    let digests = 0;
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites(...keys),
      check: async (): Promise<void> => {
        await clock.delay(5_000);
      },
      onSweepIdle: (): void => {
        digests += 1;
      },
      clock,
      maxConcurrent: 1,
      intervalMs: DEFAULT_INTERVAL_MS,
      jitterMs: DEFAULT_JITTER_MS,
      jitter: prng,
    });
    scheduler.start();
    for (let h = 0; h < 24; h += 1) {
      await clock.advance(60 * 60_000);
    }
    scheduler.stop();
    expect(digests).toBe(SHORT_SWEEP_DIGESTS_ON_MAIN);
  });

  it('F13 overload: at least one digest per round of checks', async (): Promise<void> => {
    // 10 favorites × 10 min on one slot = a 100 min round against a
    // 60 min interval: the scheduler never idles. A sweep ends when a
    // favorite it already checked is due again (k0, checked at 10, is
    // due at 70), so digests come about once per interval + one check,
    // never further apart than one full round.
    const MIN = 60_000;
    const clock = new FakeClock();
    const sweepsAt: number[] = [];
    const keys = Array.from({ length: 10 }, (_, i) => `k${String(i)}`);
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites(...keys),
      check: async (): Promise<void> => {
        await clock.delay(10 * MIN);
      },
      onSweepIdle: (): void => {
        sweepsAt.push(clock.now() / MIN);
      },
      clock,
      maxConcurrent: 1,
      intervalMs: 60 * MIN,
      jitterMs: 0,
    });
    scheduler.start();
    await clock.advance(24 * 60 * MIN);
    scheduler.stop();
    expect(sweepsAt[0]).toBe(70);
    expect(sweepsAt.length).toBeGreaterThanOrEqual(Math.floor((24 * 60) / 100));
    for (let i = 1; i < sweepsAt.length; i += 1) {
      const gap = (sweepsAt[i] ?? 0) - (sweepsAt[i - 1] ?? 0);
      expect(gap).toBeGreaterThanOrEqual(60); // never one per check
      expect(gap).toBeLessThanOrEqual(100); // at least one per round
    }
  });

  it('F13: a favorite removed mid-sweep does not hold the sweep open', async (): Promise<void> => {
    const clock = new FakeClock();
    const gated = new GatedChecks();
    let live = ['a', 'b', 'c'];
    let sweeps = 0;
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites(...live),
      check: (favorite): Promise<void> => gated.run(favorite),
      onSweepIdle: (): void => {
        sweeps += 1;
      },
      clock,
      maxConcurrent: 1,
      intervalMs: 60 * 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(gated.started).toEqual(['a']);
    live = ['a', 'b'];
    gated.release('a');
    await settle();
    expect(gated.started).toEqual(['a', 'b']);
    expect(sweeps).toBe(0);
    gated.release('b');
    await settle();
    expect(sweeps).toBe(1);
    scheduler.stop();
  });
});

describe('FavoriteScheduler lifecycle (start mode, poke, final stop)', (): void => {
  const HOUR = 3_600_000;

  function instantScheduler(rows: Map<string, boolean>): {
    scheduler: FavoriteScheduler;
    clock: FakeClock;
    checked: string[];
  } {
    const clock = new FakeClock();
    const checked: string[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] =>
        [...rows.entries()].filter(([, enabled]) => enabled).map(([mangaKey]) => ({ mangaKey })),
      check: (favorite): Promise<void> => {
        checked.push(favorite.mangaKey);
        return Promise.resolve();
      },
      clock,
      maxConcurrent: 2,
      intervalMs: HOUR,
      jitterMs: 0,
    });
    return { scheduler, clock, checked };
  }

  it('start({ immediate: false }) checks nothing until one interval has passed, then periodically', async (): Promise<void> => {
    const h = instantScheduler(new Map([['a', true], ['b', true]]));
    h.scheduler.start({ immediate: false });
    await settle();
    expect(h.checked).toEqual([]);
    expect(h.scheduler.stats().nextWakeAt).toBe(HOUR);
    await h.clock.advance(HOUR - 1);
    expect(h.checked).toEqual([]);
    await h.clock.advance(1);
    expect(h.checked.sort()).toEqual(['a', 'b']);
    await h.clock.advance(HOUR);
    expect(h.checked).toHaveLength(4);
    h.scheduler.stop();
  });

  it('start({ immediate: false }) honors the jitter term on the first due point', async (): Promise<void> => {
    const clock = new FakeClock();
    const checked: string[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: (favorite): Promise<void> => {
        checked.push(favorite.mangaKey);
        return Promise.resolve();
      },
      clock,
      intervalMs: HOUR,
      jitterMs: 1_000,
      jitter: (): number => 0.5,
    });
    scheduler.start({ immediate: false });
    expect(scheduler.stats().nextWakeAt).toBe(HOUR + 500);
    scheduler.stop();
  });

  it('an interval change before start() only changes the cadence (no pre-start stamps)', async (): Promise<void> => {
    const h = instantScheduler(new Map([['a', true]]));
    h.scheduler.setDefaultIntervalMs(30 * 60_000);
    expect(h.scheduler.stats().nextWakeAt).toBeUndefined();
    h.scheduler.start({ immediate: false });
    await settle();
    expect(h.checked).toEqual([]);
    expect(h.scheduler.stats().nextWakeAt).toBe(30 * 60_000);
    h.scheduler.stop();
  });

  it('poke() schedules a favorite added to an EMPTY scheduler (nothing was armed)', async (): Promise<void> => {
    const rows = new Map<string, boolean>();
    const h = instantScheduler(rows);
    h.scheduler.start();
    await settle();
    expect(h.scheduler.stats().nextWakeAt).toBeUndefined();
    rows.set('fav-1', true);
    h.scheduler.poke();
    expect(h.scheduler.stats().nextWakeAt).toBe(HOUR);
    await h.clock.advance(HOUR);
    expect(h.checked).toEqual(['fav-1']);
    h.scheduler.stop();
  });

  it('poke() before start() is a no-op; start() then lists the favorite itself', async (): Promise<void> => {
    const rows = new Map<string, boolean>([['a', true]]);
    const h = instantScheduler(rows);
    h.scheduler.poke();
    await settle();
    expect(h.checked).toEqual([]);
    expect(h.scheduler.stats().nextWakeAt).toBeUndefined();
    h.scheduler.start();
    await settle();
    expect(h.checked).toEqual(['a']);
    h.scheduler.stop();
  });

  it('stop() is final: a later start() never revives the loop', async (): Promise<void> => {
    const h = instantScheduler(new Map([['a', true]]));
    h.scheduler.start();
    await settle();
    expect(h.checked).toEqual(['a']);
    h.scheduler.stop();
    h.scheduler.start();
    h.scheduler.poke();
    await h.clock.advance(10 * HOUR);
    expect(h.checked).toEqual(['a']);
  });

  it('a never-started scheduler is stopped too: stop() then start() checks nothing', async (): Promise<void> => {
    const h = instantScheduler(new Map([['a', true]]));
    h.scheduler.stop();
    h.scheduler.start();
    await h.clock.advance(10 * HOUR);
    expect(h.checked).toEqual([]);
  });
});

/**
 * Lost-wake regression (P0, PR #49 soak): Node timers run on libuv's
 * monotonic loop clock, so ~10% of long timers fire 1 ms EARLY relative
 * to Date.now(); when the clock then ticks during rescan()'s favorites
 * read, a second clock read in arm() saw the favorite due and returned
 * WITHOUT a timer — nothing running, nothing armed, checks stopped for
 * good. This clock reproduces exactly that: delay(ms) resolves at
 * `now + ms - 1`, and the first list() after each wake ticks 1 ms.
 */
class EarlyFireClock implements FavoriteClock {
  t = 1_000_000;
  tickOnNextList = false;
  readonly timers: Array<{ at: number; resolve: () => void }> = [];

  now(): number {
    return this.t;
  }

  delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timers.push({ at: this.t + (ms > 1 ? ms - 1 : ms), resolve });
    });
  }

  /** Fire the earliest timer (early by 1 ms); false = nothing armed. */
  async fireNext(): Promise<boolean> {
    await settle();
    this.timers.sort((a, b) => a.at - b.at);
    const next = this.timers.shift();
    if (next === undefined) {
      return false;
    }
    this.t = Math.max(this.t, next.at);
    this.tickOnNextList = true;
    next.resolve();
    await settle();
    return true;
  }
}

describe('FavoriteScheduler — a timer that fires 1 ms early never stalls the loop', (): void => {
  it('keeps checking when every wake fires 1 ms early and the clock ticks during the favorites read', async (): Promise<void> => {
    const clock = new EarlyFireClock();
    let checks = 0;
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => {
        if (clock.tickOnNextList) {
          clock.tickOnNextList = false;
          clock.t += 1;
        }
        return favorites('k');
      },
      check: (): Promise<void> => {
        checks += 1;
        return Promise.resolve();
      },
      clock,
      intervalMs: 180_000,
      jitterMs: 0,
    });
    scheduler.start({ immediate: true });
    for (let wake = 0; wake < 40; wake += 1) {
      const fired = await clock.fireNext();
      // on 90c864c: "nothing armed" after the first check, stats
      // { running: [], pending: ['k'] } — a dead scheduler
      expect({ wake, fired, stats: fired ? 'ok' : scheduler.stats() }).toEqual({ wake, fired: true, stats: 'ok' });
    }
    expect(checks).toBeGreaterThanOrEqual(20);
    scheduler.stop();
  });

  it('with every slot busy and a favorite due, ONE backstop timer is pending (no delay(0) busy-loop)', async (): Promise<void> => {
    const clock = new FakeClock();
    const delays: number[] = [];
    const checks = new GatedChecks();
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a', 'b', 'c'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock: {
        now: (): number => clock.now(),
        delay: (ms: number): Promise<void> => {
          delays.push(ms);
          return clock.delay(ms);
        },
      },
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(checks.started).toEqual(['a']);
    scheduler.poke();
    scheduler.poke();
    await settle();
    expect(delays).toEqual([BACKSTOP_RECHECK_MS]);
    // a hung check: the backstop re-checks once per BACKSTOP_RECHECK_MS and claims nothing
    await clock.advance(10 * BACKSTOP_RECHECK_MS);
    expect(checks.started).toEqual(['a']);
    expect(delays).toEqual(Array.from({ length: 11 }, () => BACKSTOP_RECHECK_MS));
    checks.release('a');
    await settle();
    expect(checks.started).toEqual(['a', 'b']);
    scheduler.stop();
  });
});

/**
 * Story 68 (PR #50 review follow-up 1): a database error while the
 * scheduler lists the favorites. On 528c1fd `list()` threw out of
 * `dispatch()` before `arm()` — a timer-fired pass rejected unhandled
 * and nothing was ever armed again (the loop stopped for good); a
 * throwing `onError` sink skipped the completion, so the slot stayed
 * `running` forever.
 */
describe('FavoriteScheduler — a DB error while listing favorites never stops the loop (story 68)', (): void => {
  /** list() over a switchable "database": `down` = every read throws. */
  function flakyDb(...keys: string[]): { down: boolean; list: () => SchedulerFavorite[] } {
    const db = {
      down: false,
      list: (): SchedulerFavorite[] => {
        if (db.down) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return favorites(...keys);
      },
    };
    return db;
  }

  it('the checks resume after a DB outage that began on a timer-fired pass (no new seams used)', async (): Promise<void> => {
    const clock = new FakeClock();
    const db = flakyDb('k');
    const checkedAt: number[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => db.list(),
      check: (): Promise<void> => {
        checkedAt.push(clock.now());
        return Promise.resolve();
      },
      clock,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    db.down = true;
    await clock.advance(90_000);
    db.down = false;
    await clock.advance(10 * 60_000);
    // on 528c1fd: [0] — the t = 60 s pass threw before arm(); nothing was armed again
    expect(checkedAt.length).toBeGreaterThanOrEqual(5);
    expect(scheduler.stats().nextWakeAt).toBeGreaterThan(clock.now());
    scheduler.stop();
  });

  it('a list() error on a timer-fired pass is retried, logged once per streak, and the checks resume', async (): Promise<void> => {
    const clock = new FakeClock();
    const db = flakyDb('k');
    const checkedAt: number[] = [];
    const listErrors: unknown[] = [];
    const recovered: number[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => db.list(),
      check: (): Promise<void> => {
        checkedAt.push(clock.now());
        return Promise.resolve();
      },
      onListError: (error): void => {
        listErrors.push(error);
      },
      onListRecovered: ({ failedPasses }): void => {
        recovered.push(failedPasses);
      },
      clock,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(checkedAt).toEqual([0]);
    // the database goes away before the next wake (t = 60 s) and stays
    // away for ten minutes: ~10 failing passes, ONE log line
    db.down = true;
    await clock.advance(10 * 60_000 + 30_000);
    expect(checkedAt).toEqual([0]);
    expect(listErrors).toHaveLength(1);
    expect(String(listErrors[0])).toContain('SQLITE_BUSY');
    expect(scheduler.health().listFailures).toBeGreaterThanOrEqual(10);
    db.down = false;
    // the next retry tick reads the favorites again; the cadence resumes
    await clock.advance(5 * 60_000);
    // on 528c1fd: checkedAt stays [0] — the loop died on the first error
    expect(checkedAt.length).toBeGreaterThanOrEqual(5);
    expect(listErrors).toHaveLength(1);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toBeGreaterThanOrEqual(10);
    expect(scheduler.health().listFailures).toBe(0);
    // a second outage is a new streak: logged again, once
    db.down = true;
    await clock.advance(3 * 60_000);
    expect(listErrors).toHaveLength(2);
    scheduler.stop();
  });

  it('a failing pass arms ONE retry timer (no delay(0) hot loop into the same error)', async (): Promise<void> => {
    const clock = new FakeClock();
    const db = flakyDb('a', 'b');
    const delays: number[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => db.list(),
      check: (): Promise<void> => Promise.resolve(),
      clock: {
        now: (): number => clock.now(),
        delay: (ms: number): Promise<void> => {
          delays.push(ms);
          return clock.delay(ms);
        },
      },
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start({ immediate: false });
    await settle();
    db.down = true;
    delays.length = 0;
    await clock.advance(60_000);
    scheduler.poke();
    scheduler.poke();
    await settle();
    // the stale stamps are due, a slot is free — yet only the retry is pending
    expect(delays).toEqual([LIST_RETRY_MS]);
    await clock.advance(3 * LIST_RETRY_MS);
    expect(delays).toEqual(Array.from({ length: 4 }, () => LIST_RETRY_MS));
    scheduler.stop();
  });

  it('a list() error at start() neither throws nor loses the startup check', async (): Promise<void> => {
    const clock = new FakeClock();
    const db = flakyDb('a');
    db.down = true;
    const started: number[] = [];
    const errors: unknown[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => db.list(),
      check: (): Promise<void> => {
        started.push(clock.now());
        return Promise.resolve();
      },
      onListError: (error): void => {
        errors.push(error);
      },
      clock,
      intervalMs: 3_600_000,
      jitterMs: 0,
    });
    expect(() => {
      scheduler.start({ immediate: true });
    }).not.toThrow();
    await settle();
    expect(started).toEqual([]);
    expect(errors).toHaveLength(1);
    db.down = false;
    await clock.advance(LIST_RETRY_MS);
    // the startup check runs on the first pass that can list
    expect(started).toEqual([LIST_RETRY_MS]);
    scheduler.stop();
  });

  it('a list() error during a live interval change neither throws into the PUT nor loses the new cadence', async (): Promise<void> => {
    const clock = new FakeClock();
    const db = flakyDb('a');
    const started: number[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => db.list(),
      check: (): Promise<void> => {
        started.push(clock.now());
        return Promise.resolve();
      },
      clock,
      intervalMs: 3_600_000,
      jitterMs: 0,
    });
    scheduler.start({ immediate: false });
    await settle();
    db.down = true;
    expect(() => {
      scheduler.setDefaultIntervalMs(120_000);
    }).not.toThrow();
    db.down = false;
    await clock.advance(LIST_RETRY_MS);
    // the owed re-stamp ran on the retry pass: due now, checked now
    expect(started).toEqual([LIST_RETRY_MS]);
    await clock.advance(120_000);
    expect(started).toEqual([LIST_RETRY_MS, LIST_RETRY_MS + 120_000]);
    scheduler.stop();
  });

  it('a throwing onError sink (its own DB read) does not leave the slot running', async (): Promise<void> => {
    const clock = new FakeClock();
    let calls = 0;
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: (): Promise<void> => {
        calls += 1;
        return Promise.reject(new Error('HTTP 500'));
      },
      onError: (): void => {
        throw new Error('SQLITE_CORRUPT: database disk image is malformed');
      },
      clock,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    // on 528c1fd: stats().running stays ['a'] and no check runs again
    expect(scheduler.stats().running).toEqual([]);
    await clock.advance(3 * 60_000);
    expect(calls).toBe(4);
    scheduler.stop();
  });

  it('a check() that throws synchronously is a failed check, not a leaked slot', async (): Promise<void> => {
    const clock = new FakeClock();
    let calls = 0;
    const errors: unknown[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: (): Promise<void> => {
        calls += 1;
        throw new Error('sync throw');
      },
      onError: (_favorite, error): void => {
        errors.push(error);
      },
      clock,
      intervalMs: 60_000,
      jitterMs: 0,
    });
    scheduler.start();
    await settle();
    expect(scheduler.stats().running).toEqual([]);
    await clock.advance(60_000);
    expect(calls).toBe(2);
    expect(errors).toHaveLength(2);
    scheduler.stop();
  });

  it('story 72: onListFailed fires on EVERY failed pass with the streak length; onListed on every good pass', async (): Promise<void> => {
    const clock = new FakeClock();
    const db = flakyDb('k');
    const failed: number[] = [];
    let listed = 0;
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => db.list(),
      check: (): Promise<void> => Promise.resolve(),
      onListFailed: ({ failedPasses }): void => {
        failed.push(failedPasses);
      },
      onListed: (): void => {
        listed += 1;
        // a throwing alert seam never breaks the loop
        throw new Error('webhook sink EPIPE');
      },
      clock,
      intervalMs: 60 * 60_000,
      jitterMs: 0,
    });
    db.down = true;
    scheduler.start();
    await settle();
    await clock.advance(4 * LIST_RETRY_MS);
    expect(failed).toEqual([1, 2, 3, 4, 5]);
    expect(listed).toBe(0);
    db.down = false;
    await clock.advance(LIST_RETRY_MS);
    expect(listed).toBeGreaterThanOrEqual(1);
    expect(failed).toEqual([1, 2, 3, 4, 5]);
    db.down = true;
    scheduler.poke();
    await settle();
    expect(failed).toEqual([1, 2, 3, 4, 5, 1]);
    scheduler.stop();
  });
});

/**
 * Story 68 (PR #50 review follow-up 4): a stalled scheduler is visible.
 * Scheduled favorites exist and no scheduled check has started for
 * STALL_INTERVALS × the interval (+ jitter) → ONE onStall, ONE
 * onStallCleared once checks run again; never on a healthy cadence.
 */
describe('FavoriteScheduler — stall watchdog (story 68)', (): void => {
  const MIN = 60_000;

  it('a hung check: one warning after 3 × the interval, not one per tick; cleared when checks run again', async (): Promise<void> => {
    const clock = new FakeClock();
    const checks = new GatedChecks();
    const stalls: SchedulerHealth[] = [];
    const cleared: SchedulerHealth[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites('a'),
      check: (favorite): Promise<void> => checks.run(favorite),
      clock,
      intervalMs: 10 * MIN,
      jitterMs: 0,
      watchdogMs: MIN,
      onStall: (health): void => {
        stalls.push(health);
      },
      onStallCleared: (health): void => {
        cleared.push(health);
      },
    });
    scheduler.start();
    await settle();
    expect(checks.started).toEqual(['a']);
    await clock.advance(29 * MIN);
    expect(stalls).toEqual([]);
    expect(scheduler.health().stalled).toBe(false);
    await clock.advance(MIN);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]).toMatchObject({ stalled: true, lastCheckAt: 0, thresholdMs: 30 * MIN });
    expect(scheduler.health().stalled).toBe(true);
    await clock.advance(120 * MIN);
    expect(stalls).toHaveLength(1);
    checks.release('a');
    await clock.advance(10 * MIN + MIN);
    expect(checks.started).toEqual(['a', 'a']);
    expect(cleared).toHaveLength(1);
    expect(scheduler.health().stalled).toBe(false);
    scheduler.stop();
  });

  it('a DB outage longer than 3 × the interval is reported as a stall (and the list error once)', async (): Promise<void> => {
    const clock = new FakeClock();
    let down = false;
    const stalls: SchedulerHealth[] = [];
    const listErrors: unknown[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => {
        if (down) {
          throw new Error('SQLITE_IOERR');
        }
        return favorites('a');
      },
      check: (): Promise<void> => Promise.resolve(),
      clock,
      intervalMs: 5 * MIN,
      jitterMs: 0,
      watchdogMs: MIN,
      onStall: (health): void => {
        stalls.push(health);
      },
      onListError: (error): void => {
        listErrors.push(error);
      },
    });
    scheduler.start();
    await settle();
    down = true;
    await clock.advance(60 * MIN);
    expect(listErrors).toHaveLength(1);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]?.listFailures).toBeGreaterThan(0);
    scheduler.stop();
  });

  it('no false alarm: a healthy 24 h cadence with jitter, a deferred first sweep, a late first favorite, a paused interval', async (): Promise<void> => {
    const clock = new FakeClock();
    let keys: string[] = [];
    const stalls: SchedulerHealth[] = [];
    let jitterSeq = 0;
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => favorites(...keys),
      check: async (): Promise<void> => {
        await clock.delay(5_000);
      },
      clock,
      intervalMs: MIN,
      jitterMs: 30_000,
      jitter: (): number => {
        jitterSeq = (jitterSeq + 0.37) % 1;
        return jitterSeq;
      },
      watchdogMs: 10_000,
      onStall: (health): void => {
        stalls.push(health);
      },
    });
    // an empty scheduler for a day: nothing scheduled, nothing stalled
    scheduler.start({ immediate: false });
    await clock.advance(24 * 60 * MIN);
    expect(scheduler.health()).toMatchObject({ stalled: false, thresholdMs: undefined });
    // the first favorite arrives a day later: a fresh window, not a day-old gap
    keys = ['a', 'b', 'c'];
    scheduler.poke();
    await clock.advance(24 * 60 * MIN);
    expect(stalls).toEqual([]);
    expect(scheduler.health().lastCheckAt).toBeGreaterThan(47 * 60 * MIN);
    // paused (interval 0): nothing scheduled, so a long silence is not a stall
    scheduler.setDefaultIntervalMs(0);
    await clock.advance(24 * 60 * MIN);
    expect(stalls).toEqual([]);
    // resumed with a longer interval: a fresh window under the new cadence
    scheduler.setDefaultIntervalMs(60 * MIN);
    await clock.advance(24 * 60 * MIN);
    expect(stalls).toEqual([]);
    scheduler.stop();
  });

  it('a DB that is down from boot is reported as stalled after 3 × the default interval (story 75)', async (): Promise<void> => {
    const clock = new FakeClock();
    const stalls: SchedulerHealth[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => {
        throw new Error('SQLITE_IOERR');
      },
      check: (): Promise<void> => Promise.resolve(),
      clock,
      intervalMs: 5 * MIN,
      jitterMs: 0,
      watchdogMs: 15 * MIN,
      onStall: (health): void => {
        stalls.push(health);
      },
    });
    scheduler.start();
    await clock.advance(15 * MIN - 1);
    expect(stalls).toEqual([]);
    await clock.advance(1);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]).toMatchObject({ stalled: true, lastCheckAt: undefined, thresholdMs: 15 * MIN });
    expect(stalls[0]?.listFailures).toBeGreaterThan(0);
    expect(scheduler.health().stalled).toBe(true);
    scheduler.stop();
  });

  it('down from boot but paused (interval 0), or a good listing with no favorites: never stalled (story 75)', async (): Promise<void> => {
    const clock = new FakeClock();
    const stalls: SchedulerHealth[] = [];
    const paused = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => {
        throw new Error('SQLITE_IOERR');
      },
      check: (): Promise<void> => Promise.resolve(),
      clock,
      intervalMs: 0,
      watchdogMs: MIN,
      onStall: (health): void => {
        stalls.push(health);
      },
    });
    const empty = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => [],
      check: (): Promise<void> => Promise.resolve(),
      clock,
      intervalMs: 5 * MIN,
      watchdogMs: MIN,
      onStall: (health): void => {
        stalls.push(health);
      },
    });
    paused.start();
    empty.start();
    await clock.advance(24 * 60 * MIN);
    expect(stalls).toEqual([]);
    expect(paused.health().thresholdMs).toBeUndefined();
    expect(empty.health().thresholdMs).toBeUndefined();
    paused.stop();
    empty.stop();
  });

  it('"running again" is reported by the pass that ends the stall, not up to watchdogMs later (story 75)', async (): Promise<void> => {
    const clock = new FakeClock();
    let down = false;
    const events: Array<{ at: number; kind: 'stall' | 'cleared' }> = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => {
        if (down) {
          throw new Error('SQLITE_IOERR');
        }
        return favorites('a');
      },
      check: (): Promise<void> => Promise.resolve(),
      clock,
      intervalMs: 5 * MIN,
      jitterMs: 0,
      watchdogMs: 15 * MIN,
      onStall: (): void => {
        events.push({ at: clock.now(), kind: 'stall' });
      },
      onStallCleared: (): void => {
        events.push({ at: clock.now(), kind: 'cleared' });
      },
    });
    scheduler.start();
    await settle();
    down = true;
    await clock.advance(31 * MIN);
    expect(events.map((e) => e.kind)).toEqual(['stall']);
    down = false;
    // the next list retry (≤ LIST_RETRY_MS) runs the overdue check and
    // clears the stall right there — the watchdog's own wake is at 45 min
    await clock.advance(LIST_RETRY_MS);
    expect(events.map((e) => e.kind)).toEqual(['stall', 'cleared']);
    expect(events[1]!.at).toBeLessThanOrEqual(31 * MIN + LIST_RETRY_MS);
    expect(scheduler.health().stalled).toBe(false);
    await clock.advance(60 * MIN);
    expect(events.map((e) => e.kind)).toEqual(['stall', 'cleared']);
    scheduler.stop();
  });

  it('without watchdogMs there is no watchdog timer; health() still answers', async (): Promise<void> => {
    const clock = new FakeClock();
    const delays: number[] = [];
    const scheduler = new FavoriteScheduler({
      list: (): SchedulerFavorite[] => [],
      check: (): Promise<void> => Promise.resolve(),
      clock: {
        now: (): number => clock.now(),
        delay: (ms: number): Promise<void> => {
          delays.push(ms);
          return clock.delay(ms);
        },
      },
    });
    scheduler.start();
    await settle();
    expect(delays).toEqual([]);
    expect(scheduler.health()).toEqual({ stalled: false, lastCheckAt: undefined, thresholdMs: undefined, listFailures: 0 });
    scheduler.stop();
  });
});

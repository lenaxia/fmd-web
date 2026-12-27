// @vitest-environment node
/**
 * TLA+ FavoritesPipe repro (tla/FavoritesPipe/README.md, findings F1/F2),
 * FLIPPED by story 03 (tsk-valiant-lobster-restricts) — these now pin the
 * FIXED behavior (README §8 items 1–2: FixStartAfterBoot + FixPoke).
 *
 * Was: the scheduler was only ever poked by start(), setDefaultIntervalMs(),
 * its own wake timer and check completions. With an EMPTY nextDue map no
 * timer was armed and nothing else (create/enable) called dispatch() — so a
 * favorite added to an empty scheduler, or re-enabled after every favorite
 * was disabled/removed, was never auto-checked again until a restart. And a
 * scheduler that was never start()ed (assembly.ts: checkAtStartup=false)
 * never checked anything, even after setDefaultIntervalMs.
 *
 * Now: every favorites write in SqliteFavoritesService (create, update incl.
 * enable, remove, transfer, import) calls the scheduler's poke() (rescan +
 * dispatch), and the assembly ALWAYS starts the scheduler once the registry
 * is booted — checkAtStartup=false only defers the first sweep one interval
 * (start({ immediate: false })). The wiring itself is pinned end-to-end on
 * the real assembly in server/test/runtime/favorites-scheduler-boot.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { FavoriteScheduler, type FavoriteClock, type SchedulerFavorite } from '../../src/jobs/favorites/scheduler.js';

const HOUR = 60 * 60 * 1000;

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

class FakeClock implements FavoriteClock {
  private t = 0;
  private timers: Array<{ at: number; resolve: () => void }> = [];
  now(): number {
    return this.t;
  }
  delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timers.push({ at: this.t + ms, resolve });
      this.timers.sort((a, b) => a.at - b.at);
    });
  }
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (let i = 0; i < 4; i += 1) await settle();
    for (;;) {
      const next = this.timers[0];
      if (next === undefined || next.at > target) break;
      this.t = Math.max(this.t, next.at);
      this.timers.shift();
      next.resolve();
      for (let i = 0; i < 4; i += 1) await settle();
    }
    this.t = target;
    for (let i = 0; i < 4; i += 1) await settle();
  }
}

function harness(initial: string[]): {
  sched: FavoriteScheduler;
  clock: FakeClock;
  rows: Map<string, boolean>;
  checked: string[];
  /** A favorites write as SqliteFavoritesService performs it: row write + poke. */
  write: (mangaKey: string, enabled: boolean) => void;
} {
  const clock = new FakeClock();
  const rows = new Map<string, boolean>(initial.map((k) => [k, true]));
  const checked: string[] = [];
  const sched = new FavoriteScheduler({
    // assembly.ts — disabled favorites are filtered out
    list: (): SchedulerFavorite[] =>
      [...rows.entries()].filter(([, enabled]) => enabled).map(([mangaKey]) => ({ mangaKey })),
    check: async (fav): Promise<void> => {
      checked.push(fav.mangaKey);
    },
    intervalMs: HOUR,
    jitterMs: 0,
    clock,
  });
  const write = (mangaKey: string, enabled: boolean): void => {
    rows.set(mangaKey, enabled);
    sched.poke();
  };
  return { sched, clock, rows, checked, write };
}

describe('FavoritesPipe F2 (fixed) — a favorite added to an idle (empty) scheduler is checked', (): void => {
  it('fresh install: start() with zero favorites, then the user adds one → checked within one interval', async (): Promise<void> => {
    const h = harness([]);
    h.sched.start();
    await h.clock.advance(1);
    h.write('fav-1', true); // POST /api/favorites → service.create → poke
    expect(h.sched.stats().nextWakeAt).toBe(1 + HOUR);
    await h.clock.advance(HOUR);
    expect(h.checked).toEqual(['fav-1']);
    // and it stays on the periodic schedule
    await h.clock.advance(HOUR);
    expect(h.checked).toEqual(['fav-1', 'fav-1']);
  });

  it('every favorite disabled, then re-enabled → checked again within one interval', async (): Promise<void> => {
    const h = harness(['fav-1']);
    h.sched.start();
    await h.clock.advance(1);
    expect(h.checked).toEqual(['fav-1']);
    h.write('fav-1', false); // PATCH enabled=false
    await h.clock.advance(HOUR + 1); // the rescan drops the key; nothing armed
    expect(h.checked).toEqual(['fav-1']);
    expect(h.sched.stats().nextWakeAt).toBeUndefined();
    h.write('fav-1', true); // PATCH enabled=true → poke
    await h.clock.advance(HOUR);
    expect(h.checked).toEqual(['fav-1', 'fav-1']);
  });
});

describe('FavoritesPipe F1 (fixed) — checkAtStartup=false no longer disables periodic checks', (): void => {
  it('the scheduler always starts; startup=false defers only the first sweep; interval changes apply live', async (): Promise<void> => {
    const h = harness(['fav-1', 'fav-2']);
    // assembly.ts: start({ immediate: checkAtStartup }) after registry boot
    h.sched.start({ immediate: false });
    await h.clock.advance(HOUR - 1);
    expect(h.checked).toEqual([]);
    await h.clock.advance(1);
    expect([...h.checked].sort()).toEqual(['fav-1', 'fav-2']);
    h.sched.setDefaultIntervalMs(30 * 60 * 1000); // PUT /api/settings/favorites
    await h.clock.advance(1);
    expect(h.checked).toHaveLength(4);
    await h.clock.advance(30 * 60 * 1000);
    expect(h.checked).toHaveLength(6);
  });
});

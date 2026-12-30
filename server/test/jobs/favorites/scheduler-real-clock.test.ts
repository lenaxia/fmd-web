// @vitest-environment node
/**
 * Lost-wake regression on the REAL clock (the PR #49 soak investigation's
 * harness, evidence/scheduler-stall-investigation.md §2): the production
 * `systemFavoriteClock` (setTimeout + Date.now), a favorites read that
 * costs ~0.4 ms like the SQLite query, and a short interval so many wakes
 * happen per trial. Node fires a few percent of timers 1 ms early relative
 * to Date.now(); on 90c864c that stalled 40/40 trials within 2–17 checks.
 *
 * Bounded: each trial ends after CHECKS_PER_TRIAL checks (~20 ms apart)
 * or after IDLE_MS without a check (= stalled; the next wake is never
 * more than 20 ms away, so a slow CI box cannot fake a stall).
 */
import { describe, expect, it } from 'vitest';
import { FavoriteScheduler, type SchedulerFavorite } from '../../../src/jobs/favorites/scheduler.js';

const TRIALS = 40;
const CHECKS_PER_TRIAL = 25;
const IDLE_MS = 1_000;

function busyWaitUs(us: number): void {
  const end = process.hrtime.bigint() + BigInt(us * 1_000);
  while (process.hrtime.bigint() < end) {
    // the favorites SQLite read
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('FavoriteScheduler — real timers (setTimeout vs Date.now skew)', (): void => {
  it(`${TRIALS} trials of ${CHECKS_PER_TRIAL} wakes each: no trial stalls`, async (): Promise<void> => {
    const stalled: string[] = [];
    for (let trial = 0; trial < TRIALS; trial += 1) {
      let checks = 0;
      let last = Date.now();
      const scheduler = new FavoriteScheduler({
        list: (): SchedulerFavorite[] => {
          busyWaitUs(400);
          return [{ mangaKey: 'k' }];
        },
        check: (): Promise<void> => {
          checks += 1;
          last = Date.now();
          return Promise.resolve();
        },
        intervalMs: 7,
        jitterMs: 13,
      });
      scheduler.start({ immediate: true });
      while (checks < CHECKS_PER_TRIAL && Date.now() - last < IDLE_MS) {
        await sleep(10);
      }
      if (checks < CHECKS_PER_TRIAL) {
        stalled.push(`trial ${String(trial)}: stalled after ${String(checks)} checks ${JSON.stringify(scheduler.stats())}`);
      }
      scheduler.stop();
      await scheduler.drain();
    }
    expect(stalled).toEqual([]);
  }, 120_000);
});

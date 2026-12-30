// @vitest-environment node
/**
 * favorites.digest span (operator dry run P3-8, tsk-marshy-chalk-indicates):
 * a startup / scheduled sweep of ONE favorite reported startedAt == endedAt
 * (the tally opened when the first check FINISHED). The wrapped scheduler
 * check now calls `begin()` before checking, so the span covers the work.
 */
import { describe, expect, it } from 'vitest';
import type { FavoriteCheckResult } from '../../src/jobs/favorites/engine.js';
import { SweepAccumulator } from '../../src/webhook/sweep.js';

const T0 = Date.parse('2026-12-29T20:40:26.365Z');

function checked(newChapters = 0): FavoriteCheckResult {
  return {
    favorite: {} as FavoriteCheckResult['favorite'],
    outcome: 'checked',
    newChapters: Array.from({ length: newChapters }, (_, i) => ({ position: i, link: `/c${String(i)}`, name: `C${String(i)}` })),
    queuedDownloads: 0,
    transferIngest: false,
  };
}

describe('SweepAccumulator span', () => {
  it('a one-favorite sweep spans from the check start to its end', () => {
    const tally = new SweepAccumulator();
    tally.begin(T0);
    tally.recordCheck(checked(1), T0 + 627);
    expect(tally.take()).toEqual({
      startedAt: new Date(T0).toISOString(),
      endedAt: new Date(T0 + 627).toISOString(),
      favoritesChecked: 1,
      newChaptersFound: 1,
      downloadsQueued: 0,
      checkFailures: 0,
    });
  });

  it('later begins never move startedAt; a failed check also closes on its own time', () => {
    const tally = new SweepAccumulator();
    tally.begin(T0);
    tally.begin(T0 + 10);
    tally.recordCheck(checked(), T0 + 500);
    tally.begin(T0 + 600);
    tally.recordFailure(T0 + 900);
    const digest = tally.take();
    expect(digest?.startedAt).toBe(new Date(T0).toISOString());
    expect(digest?.endedAt).toBe(new Date(T0 + 900).toISOString());
    expect(digest).toMatchObject({ favoritesChecked: 1, checkFailures: 1 });
  });

  it('a begin with no completed check emits nothing and resets', () => {
    const tally = new SweepAccumulator();
    tally.begin(T0);
    expect(tally.take()).toBeNull();
    tally.recordCheck(checked(), T0 + 5_000);
    expect(tally.take()?.startedAt).toBe(new Date(T0 + 5_000).toISOString());
  });
});

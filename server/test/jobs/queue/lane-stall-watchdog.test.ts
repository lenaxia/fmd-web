// @vitest-environment node
/**
 * TLA+ JobLifecycle F6 / FixLaneDeadline (story 48): the LaneRunner's
 * lane-level bound. Every await inside a download has its own timeout,
 * but the lane awaited the handler with none, so ONE await that never
 * settled kept the row `running` and the slot held until a restart
 * (MC_find_hang). With `stallTimeoutMs` a handler that reports no
 * progress for the bound is aborted (ctx.signal) and fenced, the runner
 * applies retry / failed `worker_stalled`, and the slot frees — the
 * model's MC_fix_hang (L1, L2) and MC_fixed_hang (S1-S7 with hangs).
 *
 * Old behaviour: the option did not exist; each test below times out
 * waiting for the row to leave `running`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeJobService } from '../../../src/runtime/download-lane.js';
import { LaneRunner, LaneStallError } from '../../../src/jobs/queue/queue.js';
import type { LaneHandlerOutcome, SqliteJobQueue } from '../../../src/jobs/queue/queue.js';
import { mkTmpDir, openHarness, rmDir } from '../helpers.js';

const MODULE = 'a'.repeat(32);
const MANGA_URL = 'https://a.example/manga/one';

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) {
      throw new Error('timeout waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

const never = new Promise<never>((): void => undefined);

describe('LaneRunner stall watchdog (JobLifecycle F6)', (): void => {
  let dir = '';
  let queue: SqliteJobQueue;
  let service: RuntimeJobService;

  beforeEach((): void => {
    dir = mkTmpDir('joblife-lane-stall');
    queue = openHarness(dir).queue;
    service = new RuntimeJobService(queue, (): boolean => false);
  });

  afterEach((): void => {
    queue.close();
    rmDir(dir);
  });

  it('a handler that never settles is aborted: the row fails worker_stalled, the slot frees and claims the next job', async (): Promise<void> => {
    const logs: string[] = [];
    const signals: AbortSignal[] = [];
    const runner = new LaneRunner(queue, {
      maxAttempts: 1,
      log: (message): void => {
        logs.push(message);
      },
      lanes: {
        download: {
          concurrency: 1,
          pollIntervalMs: 1,
          stallTimeoutMs: 60,
          stallGraceMs: 20,
          handler: async (job, ctx): Promise<LaneHandlerOutcome> => {
            if (ctx.signal !== undefined) {
              signals.push(ctx.signal);
            }
            if (job.payload.type === 'download' && job.payload.chapterLink === '/c/hang') {
              return never; // an await with no timeout of its own
            }
            return { type: 'done' };
          },
        },
      },
    });
    const hung = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/hang' }).job;
    const next = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/next' }).job;
    runner.start();
    await until(() => queue.get(next.id)?.state === 'done');
    const row = queue.get(hung.id);
    expect(row?.state).toBe('failed');
    expect(row?.failureKind).toBe('worker_stalled');
    expect(row?.failureCause).toBe('engine');
    expect(row?.error).toMatch(/no progress for 0 s \(lane watchdog\); the attempt was aborted/);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[0]?.reason).toBeInstanceOf(LaneStallError);
    expect(logs.some((line) => line.includes(`job ${hung.id}: no progress`))).toBe(true);
    expect(logs.some((line) => line.includes('did not settle in time — slot freed'))).toBe(true);
    // stop() no longer waits on the hung handler forever
    await expect(runner.stop()).resolves.toBeUndefined();
  });

  it('with attempts left the stalled row goes to retry, and the fenced handler can no longer write progress or an outcome', async (): Promise<void> => {
    let wake: () => void = (): void => undefined;
    const woke = new Promise<void>((resolve) => {
      wake = resolve;
    });
    let calls = 0;
    const runner = new LaneRunner(queue, {
      maxAttempts: 3,
      // keep the retry row out of the pool for the whole test
      retryBackoff: { baseMs: 3_600_000, jitter: (): number => 1 },
      lanes: {
        download: {
          concurrency: 1,
          pollIntervalMs: 1,
          stallTimeoutMs: 60,
          stallGraceMs: 20,
          handler: async (_job, ctx): Promise<LaneHandlerOutcome> => {
            calls += 1;
            await woke; // slow, not dead: it wakes after the watchdog fired
            ctx.setProgress({ stage: 'download', done: 99, total: 99 });
            return { type: 'done' };
          },
        },
      },
    });
    const { job } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/slow' });
    const written: unknown[] = [];
    const updateProgress = queue.updateProgress.bind(queue);
    queue.updateProgress = (id, progress): void => {
      written.push(progress.done);
      updateProgress(id, progress);
    };
    runner.start();
    await until(() => queue.get(job.id)?.state === 'retry');
    wake();
    await new Promise((r) => setTimeout(r, 30));
    const row = queue.get(job.id);
    expect(row?.state).toBe('retry'); // the late 'done' was dropped
    expect(written).not.toContain(99); // the late progress was dropped
    expect(row?.error).toMatch(/lane watchdog/);
    expect(calls).toBe(1);
    await runner.stop();
  });

  it('progress re-arms the watchdog: a long handler that keeps reporting is never aborted', async (): Promise<void> => {
    let aborted = false;
    const runner = new LaneRunner(queue, {
      lanes: {
        download: {
          concurrency: 1,
          pollIntervalMs: 1,
          stallTimeoutMs: 80,
          handler: async (_job, ctx): Promise<LaneHandlerOutcome> => {
            ctx.signal?.addEventListener('abort', (): void => {
              aborted = true;
            });
            for (let i = 0; i < 10; i += 1) {
              await new Promise((r) => setTimeout(r, 30)); // 300 ms total, 30 ms gaps
              ctx.setProgress({ stage: 'download', done: i + 1, total: 10 });
            }
            return { type: 'done' };
          },
        },
      },
    });
    const { job } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/long' });
    runner.start();
    await until(() => queue.get(job.id)?.state === 'done');
    expect(aborted).toBe(false);
    await runner.stop();
  });
});

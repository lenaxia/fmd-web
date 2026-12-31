// @vitest-environment node
/**
 * TLA+ JobLifecycle F6 / FixLaneDeadline (story 48), end to end: the
 * REAL download-lane handler under the REAL LaneRunner over a REAL
 * SQLite queue. A chapter whose module hook never answers (an await
 * with no timeout of its own) used to hold its row `running` and the
 * lane slot until a restart. Now the lane watchdog aborts it, the row
 * fails `worker_stalled` with a clear cause, the slot runs the next
 * chapter, and when the stalled run finally wakes it is FENCED: it
 * writes no library file, no ledger entry, and does not unhook the run
 * that re-claimed the same chapter (MC_fixed_hang: S1-S7 with hangs).
 *
 * Old behaviour: no stall bound existed — the first `until` times out.
 *
 * Event-driven (story 75): the watchdog's timers are manual. A stall
 * fires when the hung hook is entered, never on a wall-clock bound — CI
 * run 52842462949 timed out because the RETRIED run, on a loaded runner,
 * went 200 ms without progress and was stalled too (maxAttempts 1 →
 * failed, never done). A grace window ends at once; every later step
 * waits on the runner's own "late outcome dropped (fenced)" line.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { WsHub } from '../../src/api/ws/hub.js';
import {
  ActiveDownloadRegistry,
  DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
  RuntimeJobService,
  downloadLane,
} from '../../src/runtime/download-lane.js';
import type { DownloadLaneDeps } from '../../src/runtime/download-lane.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import {
  LaneRunner,
  type LaneTimer,
  type LaneTimers,
  type QueueJob,
  type SqliteJobQueue,
} from '../../src/jobs/queue/queue.js';
import type { ChapterModuleHooks, TaskWriter } from '../../src/jobs/download/types.js';
import type { EngineDownloadOptions, ModuleDownloadHooks } from '../../src/engine/facade.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

const MODULE = 'e'.repeat(32);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) {
      throw new Error('timeout waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Manual lane-watchdog timers: a stall fires only through
 * {@link ManualLaneTimers.stallLatest}; a grace window ends at once.
 */
class ManualLaneTimers implements LaneTimers {
  private readonly stalls: Array<{ readonly jobId: string; readonly fire: () => void; cleared: boolean }> = [];

  start(kind: 'stall' | 'grace', _ms: number, fire: () => void, job: QueueJob): LaneTimer {
    if (kind === 'grace') {
      queueMicrotask(fire);
      return { refresh: (): void => undefined, clear: (): void => undefined };
    }
    const entry = { jobId: job.id, fire, cleared: false };
    this.stalls.push(entry);
    return {
      refresh: (): void => undefined,
      clear: (): void => {
        entry.cleared = true;
      },
    };
  }

  /** Fire the watchdog of the run armed last (the one in the slot now). */
  stallLatest(): void {
    const entry = this.stalls[this.stalls.length - 1];
    if (entry === undefined || entry.cleared) {
      throw new Error('no armed stall timer');
    }
    entry.fire();
  }

  get armed(): number {
    return this.stalls.length;
  }
}

function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) {
    return [];
  }
  return (fs.readdirSync(root, { recursive: true }) as string[]).filter((entry) =>
    fs.statSync(path.join(root, entry)).isFile(),
  );
}

describe('download lane stall watchdog (JobLifecycle F6)', (): void => {
  let dir = '';
  let queue: SqliteJobQueue;
  let db: InstanceType<typeof Database>;
  let server: http.Server;
  let base = '';

  beforeEach(async (): Promise<void> => {
    dir = mkTmpDir('lane-stall-');
    queue = openHarness(dir).queue;
    db = new Database(path.join(dir, 'lib.db'));
    server = http.createServer((_req, res): void => {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(PNG.length) });
      res.end(PNG);
    });
    await new Promise<void>((resolve): void => {
      server.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterEach(async (): Promise<void> => {
    await new Promise<void>((resolve): void => {
      server.close((): void => resolve());
    });
    db.close();
    queue.close();
    rmDir(dir);
  });

  it('the default bound is 10 minutes of no progress', (): void => {
    const lane = downloadLane({ queue } as unknown as DownloadLaneDeps);
    expect(DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS).toBe(600_000);
    expect(lane.stallTimeoutMs).toBe(DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS);
  });

  it('a hung module hook: the row fails worker_stalled, the slot frees, and the late wake-up is fenced (no file, no ledger, no unhook)', async (): Promise<void> => {
    let wake: () => void = (): void => undefined;
    const woke = new Promise<void>((resolve) => {
      wake = resolve;
    });
    let hookCalls = 0;
    let lateReturned = false;
    const pages = (task: TaskWriter): boolean => {
      task.pageNumber = 1;
      task.pageLinks[0] = `${base}/img/1.png`;
      return true;
    };
    const hooksFor = (hang: boolean): ModuleDownloadHooks =>
      ({
        getPageNumber: async (task: TaskWriter): Promise<boolean> => {
          if (hang) {
            timers.stallLatest(); // no progress from here on: the watchdog fires
            await woke; // the site never answers (until long after the bound)
            lateReturned = true;
          }
          return pages(task);
        },
        getImageURL: async (): Promise<boolean> => true,
        dispose: async (): Promise<void> => undefined,
      }) as unknown as ChapterModuleHooks as ModuleDownloadHooks;
    const timers = new ManualLaneTimers();
    const library = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    const active = new ActiveDownloadRegistry();
    const logs: string[] = [];
    const deps: DownloadLaneDeps = {
      queue,
      wsHub: new WsHub(),
      library,
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [] } as never,
      createHooks: async (_moduleId: string, _engine: EngineDownloadOptions): Promise<ModuleDownloadHooks> => {
        hookCalls += 1;
        return hooksFor(hookCalls === 1);
      },
      active,
      log: (message): void => {
        logs.push(message);
      },
      imageRetryBudget: 0,
      stallTimeoutMs: DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS, // never reached: the manual timers fire the stall
    };
    const runner = new LaneRunner(queue, {
      laneTimers: timers,
      maxAttempts: 1,
      log: (message): void => {
        logs.push(message);
      },
      lanes: { download: { ...downloadLane(deps), pollIntervalMs: 1 } },
    });
    const service = new RuntimeJobService(queue, (): boolean => false);
    const mangaUrl = `${base}/m`;
    const stalled = service.createDownload({ moduleId: MODULE, mangaUrl, mangaTitle: 'Stall Manga', chapterLink: '/c/1' }).job;
    runner.start();
    try {
      await until(() => queue.get(stalled.id)?.state === 'failed');
      const row = queue.get(stalled.id);
      expect(row?.failureKind).toBe('worker_stalled');
      expect(row?.error).toMatch(/lane watchdog/);
      expect(service.get(stalled.id)?.failureCause).toBe('engine');

      // the user retries: a NEW row of the same chapter runs in the freed slot
      const retried = service.action(stalled.id, 'retry');
      expect(retried.id).not.toBe(stalled.id);
      await until(() => queue.get(retried.id)?.state === 'done');
      expect(library.getDownloadedChapters(MODULE, mangaUrl).trim()).toBe('/c/1');
      const filesAfterRetry = filesUnder(path.join(dir, 'library'));
      expect(filesAfterRetry).toHaveLength(1);

      // the stalled run wakes now: fenced, it changes nothing
      wake();
      await until(() => lateReturned);
      await until(() => logs.some((line) => line.includes(`job ${stalled.id}: late`) && line.includes('dropped (fenced)')));
      expect(timers.armed).toBe(2); // the stalled run and the retry; only the first ever fired
      expect(queue.get(stalled.id)?.state).toBe('failed');
      expect(queue.get(stalled.id)?.failureKind).toBe('worker_stalled');
      expect(queue.get(retried.id)?.state).toBe('done');
      expect(filesUnder(path.join(dir, 'library'))).toEqual(filesAfterRetry);
      expect(library.getDownloadedChapters(MODULE, mangaUrl).trim()).toBe('/c/1');
      expect(active.size).toBe(0);
    } finally {
      wake();
      await runner.stop();
    }
  }, 30_000);

  it('attempts left: the SAME job is re-claimed while the stalled run is still alive; when it wakes, the abort fences it (no image fetched, no second run, the new run keeps its hook)', async (): Promise<void> => {
    const harness = openHarness(mkTmpDir('lane-stall-same-'));
    const q = harness.queue;
    let served = 0;
    server.removeAllListeners('request');
    server.on('request', (_req: http.IncomingMessage, res: http.ServerResponse): void => {
      served += 1;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(PNG.length) });
      res.end(PNG);
    });
    const gates = [0, 1].map(() => {
      let open: () => void = (): void => undefined;
      const wait = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { wait, open };
    });
    let hookCalls = 0;
    let zombieReturned = false;
    const timers = new ManualLaneTimers();
    const runnerLogs: string[] = [];
    const active = new ActiveDownloadRegistry();
    const library = new SqliteLibraryStore({ db, libraryRoot: path.join(harness.dir, 'library') });
    const deps: DownloadLaneDeps = {
      queue: q,
      wsHub: new WsHub(),
      library,
      dataDir: harness.dir,
      engine: { modules: (): readonly unknown[] => [] } as never,
      createHooks: async (): Promise<ModuleDownloadHooks> => {
        const run = hookCalls;
        hookCalls += 1;
        return {
          getPageNumber: async (task: TaskWriter): Promise<boolean> => {
            if (run === 0) {
              timers.stallLatest(); // run 1 goes quiet: the watchdog fires
            }
            await gates[run]?.wait;
            if (run === 0) {
              zombieReturned = true;
            }
            task.pageNumber = 1;
            task.pageLinks[0] = `${base}/img/1.png`;
            return true;
          },
          getImageURL: async (): Promise<boolean> => true,
          dispose: async (): Promise<void> => undefined,
        } as unknown as ChapterModuleHooks as ModuleDownloadHooks;
      },
      active,
      log: (): void => undefined,
      imageRetryBudget: 0,
      stallTimeoutMs: DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
    };
    // the queue's fake clock never advances: a zero backoff makes the
    // retry row due at once, so the same job id is re-claimed
    const clock = { now: (): number => harness.clock.now(), delay: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };
    const runner = new LaneRunner(q, {
      clock,
      laneTimers: timers,
      log: (message): void => {
        runnerLogs.push(message);
      },
      maxAttempts: 3,
      retryBackoff: { baseMs: 0, capMs: 0, jitter: (): number => 0 },
      lanes: { download: { ...downloadLane(deps), pollIntervalMs: 1 } },
    });
    const service = new RuntimeJobService(q, (): boolean => false);
    const mangaUrl = `${base}/m`;
    const { job } = service.createDownload({ moduleId: MODULE, mangaUrl, mangaTitle: 'Same Manga', chapterLink: '/c/1' });
    runner.start();
    try {
      await until(() => hookCalls === 2 && q.get(job.id)?.state === 'running'); // re-claimed, run 2 waiting
      expect(q.get(job.id)?.attempts).toBe(2);
      gates[0]?.open(); // the stalled run wakes while its job runs again
      await until(() => zombieReturned);
      await until(() => runnerLogs.some((line) => line.includes(`job ${job.id}: late`) && line.includes('dropped (fenced)')));
      expect(served).toBe(0); // the fenced run fetched nothing
      expect(library.getDownloadedChapters(MODULE, mangaUrl)).toBe('');
      expect(active.size).toBe(1); // run 2 is still hooked (cancel reaches it)
      gates[1]?.open();
      await until(() => q.get(job.id)?.state === 'done');
      expect(served).toBe(1);
      expect(library.getDownloadedChapters(MODULE, mangaUrl).trim()).toBe('/c/1');
    } finally {
      gates.forEach((g) => g.open());
      await runner.stop();
      q.close();
      rmDir(harness.dir);
    }
  }, 30_000);

  it('a fenced run never unhooks the run that re-claimed its job', (): void => {
    const active = new ActiveDownloadRegistry();
    const stops: string[] = [];
    const fenced = (): void => {
      stops.push('fenced');
    };
    const current = (): void => {
      stops.push('current');
    };
    active.register('7', fenced);
    active.register('7', current); // the re-claim registers over it
    active.unregister('7', fenced); // the fenced run unwinds late
    expect(active.cancel('7')).toBe(true);
    expect(stops).toEqual(['current']);
  });
});

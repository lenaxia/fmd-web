// @vitest-environment node
/**
 * Story 25 (review round 2) — the PRODUCTION wiring of a module's
 * `MaxConnectionLimit`: the REAL download-lane handler under the REAL
 * LaneRunner over a REAL SQLite queue, two chapters of the same module
 * running at once (parallelChapters = 2, threadsPerChapter = 4), their
 * page images served by a loopback origin that counts open requests.
 *
 * FMD2 parity: one `THTTPQueue` per module container
 * (WebsiteModules.pas:309,358) — every image request of every running
 * task holds a slot of it (httpsendthread.pas:578-590) — and
 * `TTaskThread.GetCurrentLimit` caps a task's threads at the module's
 * MaxConnections (uDownloadsManager.pas:869-880).
 *
 * The lane itself must pick the module gate (not the per-host limiter)
 * and clamp the thread count: the engine-fidelity suite builds its
 * limiter by hand, so only this test fails when download-lane.ts
 * ignores the registration's limit.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { WsHub } from '../../src/api/ws/hub.js';
import { ActiveDownloadRegistry, RuntimeJobService, downloadLane } from '../../src/runtime/download-lane.js';
import type { DownloadLaneDeps } from '../../src/runtime/download-lane.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { LaneRunner, type SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import type { ChapterModuleHooks, TaskWriter } from '../../src/jobs/download/types.js';
import type { EngineDownloadOptions, ModuleDownloadHooks } from '../../src/engine/facade.js';
import type { PerformanceSettingsT } from '../../src/api/schemas.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

const LIMIT = 2;
const THREADS = 4;
const PAGES = 6;
const IMAGE_MS = 150;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

interface Origin {
  readonly base: string;
  peak: number;
  served: number;
  stop(): Promise<void>;
}

async function startOrigin(): Promise<Origin> {
  let open = 0;
  const state = { peak: 0, served: 0 };
  const server = http.createServer((_req, res): void => {
    open += 1;
    state.peak = Math.max(state.peak, open);
    setTimeout((): void => {
      open -= 1;
      state.served += 1;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(PNG.length) });
      res.end(PNG);
    }, IMAGE_MS);
  });
  await new Promise<void>((resolve): void => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${String(port)}`,
    get peak(): number {
      return state.peak;
    },
    get served(): number {
      return state.served;
    },
    stop: (): Promise<void> =>
      new Promise((resolve): void => {
        server.close((): void => resolve());
      }),
  } as Origin;
}

/** Threads inside one chapter's image work right now (entered
 * BeforeDownloadImage, not yet through AfterImageSaved) — a thread
 * waiting for a connection slot counts: it is a running task thread. */
interface ThreadMeter {
  inside: number;
  peak: number;
}

function chapterHooks(base: string, chapter: string, meter: ThreadMeter): ModuleDownloadHooks {
  const hooks: ChapterModuleHooks = {
    getPageNumber: async (task: TaskWriter): Promise<boolean> => {
      task.pageNumber = PAGES;
      for (let i = 0; i < PAGES; i += 1) {
        task.pageLinks[i] = `${base}/img/${chapter}/${String(i)}.png`;
      }
      return true;
    },
    getImageURL: async (): Promise<boolean> => true,
    beforeDownloadImage: async (): Promise<undefined> => {
      meter.inside += 1;
      meter.peak = Math.max(meter.peak, meter.inside);
      return undefined;
    },
    afterImageSaved: async (): Promise<boolean> => {
      meter.inside -= 1;
      return true;
    },
    dispose: async (): Promise<void> => undefined,
  } as unknown as ChapterModuleHooks;
  return hooks as ModuleDownloadHooks;
}

async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) {
      throw new Error('timeout waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('download lane applies the module MaxConnectionLimit (FMD2 THTTPQueue + GetCurrentLimit)', (): void => {
  let dir = '';
  let queue: SqliteJobQueue;
  let db: InstanceType<typeof Database>;
  let origin: Origin;

  beforeEach(async (): Promise<void> => {
    dir = mkTmpDir('lane-connection-limit-');
    queue = openHarness(dir).queue;
    db = new Database(path.join(dir, 'lib.db'));
    origin = await startOrigin();
  });

  afterEach(async (): Promise<void> => {
    await origin.stop();
    db.close();
    queue.close();
    rmDir(dir);
  });

  /** Two chapters of ONE module through the real lane; per-chapter thread meters. */
  async function runTwoChapters(moduleId: string, maxConnectionLimit: number | undefined): Promise<ThreadMeter[]> {
    const meters = new Map<string, ThreadMeter>();
    const deps: DownloadLaneDeps = {
      queue,
      wsHub: new WsHub(),
      library: new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') }),
      dataDir: dir,
      engine: {
        modules: (): readonly unknown[] => [
          { id: moduleId, name: 'LimitSite', ...(maxConnectionLimit !== undefined ? { maxConnectionLimit } : {}) },
        ],
      } as never,
      createHooks: async (_moduleId: string, _engine: EngineDownloadOptions): Promise<ModuleDownloadHooks> => {
        const chapter = String(meters.size + 1);
        const meter: ThreadMeter = { inside: 0, peak: 0 };
        meters.set(chapter, meter);
        return chapterHooks(origin.base, chapter, meter);
      },
      active: new ActiveDownloadRegistry(),
      log: (): void => undefined,
      performance: (): PerformanceSettingsT =>
        ({ requestTimeoutSeconds: 30, retryCount: 0, parallelChapters: 2, threadsPerChapter: THREADS }) as PerformanceSettingsT,
      parallelChapters: 2,
    };
    const lane = downloadLane(deps);
    expect(lane.concurrency).toBe(2);
    const runner = new LaneRunner(queue, { maxAttempts: 1, lanes: { download: { ...lane, pollIntervalMs: 1 } } });
    const service = new RuntimeJobService(queue, (): boolean => false);
    const ids = ['/c/1', '/c/2'].map((chapterLink) =>
      service.createDownload({ moduleId, mangaUrl: `${origin.base}/m`, mangaTitle: 'Limit Manga', chapterLink }).job.id);
    runner.start();
    try {
      await until(() => ids.every((jobId) => ['done', 'failed'].includes(queue.get(jobId)?.state ?? '')));
    } finally {
      await runner.stop();
    }
    expect(ids.map((jobId) => queue.get(jobId)?.state)).toEqual(['done', 'done']);
    expect(origin.served).toBe(2 * PAGES);
    expect([...meters.values()]).toHaveLength(2);
    return [...meters.values()];
  }

  it(`MaxConnectionLimit=${String(LIMIT)}: two running chapters × ${String(THREADS)} threads never hold more than ${String(LIMIT)} connections, and each chapter runs at most ${String(LIMIT)} threads`, async (): Promise<void> => {
    const meters = await runTwoChapters('c'.repeat(32), LIMIT);
    // the ONE module queue across both jobs (WebsiteModules.pas:309,358)
    expect(origin.peak).toBeLessThanOrEqual(LIMIT);
    expect(origin.peak).toBe(LIMIT);
    // GetCurrentLimit: threads clamped to MaxConnections (uDownloadsManager.pas:869-880)
    for (const meter of meters) {
      expect(meter.peak).toBeLessThanOrEqual(LIMIT);
    }
  }, 60_000);

  it('control: the same workload WITHOUT a declared limit opens more connections and runs every thread', async (): Promise<void> => {
    const meters = await runTwoChapters('d'.repeat(32), undefined);
    expect(origin.peak).toBeGreaterThan(LIMIT);
    expect(Math.max(...meters.map((m) => m.peak))).toBe(THREADS);
  }, 60_000);
});

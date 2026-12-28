/**
 * TLA+ FavoritesPipe F9 (story 39): a crash between finalize/record and
 * the `done` transition leaves the job row `running`; boot recovery
 * (recoverOrphans → retry) hands it to the lane again, which used to
 * download the finished chapter a second time (model: finN=2, configs
 * fix_crash_finalize / fix_crash_preboot_job / fix_hardcrash_enqueue).
 * REAL queue, library store, packers and lane handler over the loopback
 * fixture site; only the module hooks are scripted.
 *
 * The guard is the library file recorded AFTER the row was created —
 * never the ledger (F16: the engine writes the ledger at enqueue, so a
 * ledger-keyed skip would skip every auto-download).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { WsHub } from '../../src/api/ws/hub.js';
import { ActiveDownloadRegistry, downloadLane } from '../../src/runtime/download-lane.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { finalizeStagingRoot } from '../../src/jobs/library/staging.js';
import type { ChapterModuleHooks, TaskWriter } from '../../src/jobs/download/types.js';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import type { QueueJob } from '../../src/jobs/queue/queue.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

const MODULE = 'c'.repeat(32);
const PAGES = 2;

describe('download lane — F9 crash between finalize and done', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let dir = '';
  let harness: ReturnType<typeof openHarness>;
  let db: InstanceType<typeof Database>;
  let library: SqliteLibraryStore;

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 5 });
    base = await site.start();
    dir = mkTmpDir('lane-f9-');
    harness = openHarness(dir);
    db = new Database(path.join(dir, 'lib.db'));
    library = new SqliteLibraryStore({
      db,
      libraryRoot: path.join(dir, 'library'),
      stagingRoot: finalizeStagingRoot(dir),
    });
  });

  afterEach(async (): Promise<void> => {
    await site.stop();
    db.close();
    harness.queue.close();
    rmDir(dir);
  });

  function handler(): ReturnType<typeof downloadLane>['handler'] {
    const hooks = {
      getPageNumber: async (task: TaskWriter): Promise<boolean> => {
        task.pageNumber = PAGES;
        for (let i = 0; i < PAGES; i += 1) {
          task.pageLinks[i] = `${base}/img/p${String(70 + i)}`;
        }
        return true;
      },
      getImageURL: async (): Promise<boolean> => true,
      dispose: async (): Promise<void> => undefined,
    } as unknown as ChapterModuleHooks;
    return downloadLane({
      queue: harness.queue,
      wsHub: new WsHub(),
      library,
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [{ id: MODULE, name: 'SiteC' }] } as never,
      createHooks: async (): Promise<ModuleDownloadHooks> => hooks as ModuleDownloadHooks,
      active: new ActiveDownloadRegistry(),
      log: (): void => undefined,
    }).handler;
  }

  const payload = (): Record<string, unknown> => ({
    type: 'download',
    moduleId: MODULE,
    mangaUrl: `${base}/berserk/`,
    mangaTitle: 'Berserk',
    chapterLink: `${base}/berserk/chapter-1`,
    chapterName: 'Chapter 1',
    chapterPosition: 1,
  });

  async function runClaimed(h: ReturnType<typeof downloadLane>['handler']): Promise<{ job: QueueJob; type: string; progress: unknown[] }> {
    const job = harness.queue.claim('download', { workerId: 'w-0' });
    expect(job).toBeDefined();
    const progress: unknown[] = [];
    const outcome = (await h(job as never, { setProgress: (p: unknown): void => void progress.push(p) } as never)) as {
      type: string;
    };
    return { job: job as QueueJob, type: outcome.type, progress };
  }

  it('the recovered job completes WITHOUT downloading the finalized chapter again', async (): Promise<void> => {
    const h = handler();
    harness.queue.enqueue(payload() as never);
    const first = await runClaimed(h);
    expect(first.type).toBe('done');
    expect(site.pathsFor('/img/')).toHaveLength(PAGES);
    expect(library.allLibraryLedgerRows()).toHaveLength(1);

    // The attempt's durable progress snapshot (the runner flushes it);
    // then the crash: the outcome is never applied (the row stays
    // `running`) and boot recovery turns it into a retry the lane claims.
    harness.queue.updateProgress(first.job.id, { stage: 'download', done: PAGES, total: PAGES });
    expect(harness.queue.get(first.job.id)?.state).toBe('running');
    expect(harness.queue.recoverOrphans()).toBe(1);
    await harness.clock.advance(24 * 60 * 60 * 1000);

    const second = await runClaimed(h);
    expect(second.job.id).toBe(first.job.id);
    expect(second.job.attempts).toBe(2);
    expect(second.type).toBe('done');
    // no second fetch, no second artifact
    expect(site.pathsFor('/img/')).toHaveLength(PAGES);
    const rows = library.allLibraryLedgerRows();
    expect(rows).toHaveLength(1);
    expect(fs.existsSync(rows[0]?.path ?? '')).toBe(true);
    // the ledger is (re)written and the row carries the artifact path
    expect(library.getDownloadedChapters(MODULE, `${base}/berserk/`)).toContain('chapter-1');
    // the row keeps its real page total (not 0/0) and the artifact path
    expect(second.progress).toContainEqual(
      expect.objectContaining({ stage: 'finalize', done: PAGES, total: PAGES, libraryPath: rows[0]?.path }),
    );
  });

  it('a recorded file that is gone from disk is NOT finished: the recovered job downloads again', async (): Promise<void> => {
    const h = handler();
    harness.queue.enqueue(payload() as never);
    const first = await runClaimed(h);
    expect(first.type).toBe('done');
    const recorded = library.allLibraryLedgerRows()[0]?.path ?? '';
    fs.rmSync(recorded); // lost in the crash window
    expect(harness.queue.recoverOrphans()).toBe(1);
    await harness.clock.advance(24 * 60 * 60 * 1000);
    const second = await runClaimed(h);
    expect(second.job.attempts).toBe(2);
    expect(second.type).toBe('done');
    expect(site.pathsFor('/img/')).toHaveLength(2 * PAGES);
    expect(fs.existsSync(recorded)).toBe(true);
  });

  it('a RE-CLAIMED explicit redownload (crash before its finalize) still downloads', async (): Promise<void> => {
    const h = handler();
    harness.queue.enqueue(payload() as never);
    const first = await runClaimed(h);
    expect(first.type).toBe('done');
    harness.queue.transition(first.job.id, 'done');
    // the redownload row is created later than the file it replaces …
    await harness.clock.advance(Date.now() + 60_000);
    harness.queue.enqueue(payload() as never, { idempotencyKey: 'redl' });
    // … its first attempt is claimed, then the process dies before finalize
    const claimed = harness.queue.claim('download', { workerId: 'w-0' });
    expect(claimed?.attempts).toBe(1);
    expect(harness.queue.recoverOrphans()).toBe(1);
    await harness.clock.advance(24 * 60 * 60 * 1000);
    const again = await runClaimed(h);
    expect(again.job.id).toBe(claimed?.id);
    expect(again.job.attempts).toBe(2);
    expect(again.type).toBe('done');
    // the older file predates the row: not a finish of THIS row
    expect(site.pathsFor('/img/')).toHaveLength(2 * PAGES);
  });

  it('a ledger-only chapter (written at enqueue, never finished) is still downloaded (F16)', async (): Promise<void> => {
    library.completeChapter({ moduleId: MODULE, url: `${base}/berserk/`, chapterLinks: [`${base}/berserk/chapter-1`] });
    harness.queue.enqueue(payload() as never);
    const run = await runClaimed(handler());
    expect(run.type).toBe('done');
    expect(site.pathsFor('/img/')).toHaveLength(PAGES);
  });

  it('an explicit redownload row (created after the recorded file) still downloads', async (): Promise<void> => {
    const h = handler();
    harness.queue.enqueue(payload() as never);
    const first = await runClaimed(h);
    expect(first.type).toBe('done');
    harness.queue.transition(first.job.id, 'done');
    // the redownload row is created later than the file it replaces
    await harness.clock.advance(Date.now() + 60_000);
    harness.queue.enqueue(payload() as never, { idempotencyKey: 'redl' });
    const again = await runClaimed(h);
    expect(again.job.id).not.toBe(first.job.id);
    expect(again.type).toBe('done');
    expect(site.pathsFor('/img/')).toHaveLength(2 * PAGES);
  });
});

// @vitest-environment node
/**
 * Cancel wins (TLA+ JobLifecycle F1 ≡ api-surface L5; validated P1).
 * Supersedes the tla-repro "F1" pin (flipped).
 *
 * The download handler was only abortable inside the run() registry
 * window: cancelled while parked on the host pacer, while createHooks
 * ran, or after run() returned (the last image landed / packing), the
 * row flipped to `cancelled` and the handler STILL finalized the
 * library file, wrote the library_files row and the downloaded_chapters
 * ledger (and fired the webhook, and stamped libraryPath on the
 * cancelled row). Each window below now leaves NO artifact, NO library
 * row and NO ledger entry, the outcome is not `done`, and the row stays
 * `cancelled`.
 *
 * Drives the REAL download-lane handler, RuntimeJobService, SQLite
 * queue and library store against a loopback fixture site; the handler
 * starts synchronously after the claim exactly as LaneRunner.runSlot
 * does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { WsHub } from '../../src/api/ws/hub.js';
import { ActiveDownloadRegistry, RuntimeJobService, downloadLane } from '../../src/runtime/download-lane.js';
import type { DownloadLaneDeps } from '../../src/runtime/download-lane.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import type { SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import type { JobProgress } from '../../src/jobs/queue/coalesce.js';
import type { OutputDefaultsT } from '../../src/api/schemas.js';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';
import { gate, pageHooks, until } from './scripted-runtime.js';

const MODULE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MANGA_URL = 'https://a.example/manga/one';
const OUTPUT: OutputDefaultsT = {
  format: 'zip',
  chapterNameTemplate: '',
  unicodeReplacement: false,
  unicodeReplacementChar: '_',
  digitPadding: 0,
  removeMangaName: false,
};

type Window = 'pacer' | 'hooks' | 'last-image' | 'after-run';

describe('job lifecycle: a cancel landing outside the run() window still wins', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let dir = '';
  let queue: SqliteJobQueue;
  let db: InstanceType<typeof Database>;

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 1 });
    base = await site.start();
    dir = mkTmpDir('joblife-cancel');
    queue = openHarness(dir).queue;
    db = new Database(path.join(dir, 'lib.db'));
  });

  afterEach(async (): Promise<void> => {
    await site.stop();
    db.close();
    queue.close();
    rmDir(dir);
  });

  async function runCancelledIn(window: Window, action: 'cancel' | 'pause' = 'cancel'): Promise<void> {
    const library = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    const active = new ActiveDownloadRegistry();
    const service = new RuntimeJobService(queue, (id): boolean => active.cancel(id));
    const pacerGate = gate();
    const hooksGate = gate();
    let parked = false;
    const webhooks: unknown[] = [];
    let jobId = '';
    const userCancels = (): void => {
      if (action === 'cancel') {
        service.cancel(jobId);
      } else {
        service.action(jobId, 'pause');
      }
    };
    const deps: DownloadLaneDeps = {
      queue,
      wsHub: new WsHub(),
      library,
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [] } as never,
      createHooks: async (): Promise<ModuleDownloadHooks> => {
        if (window === 'hooks') {
          parked = true;
          await hooksGate.wait;
        }
        return pageHooks(base);
      },
      active,
      log: (): void => undefined,
      outputDefaults: (): OutputDefaultsT => OUTPUT,
      pacer: {
        acquire: async (): Promise<void> => {
          if (window === 'pacer') {
            parked = true;
            await pacerGate.wait;
          }
        },
      },
      onChapterDownloaded: (data): void => {
        webhooks.push(data);
      },
    };
    const lane = downloadLane(deps);
    const { job } = service.createDownload({
      moduleId: MODULE,
      mangaUrl: MANGA_URL,
      mangaTitle: 'Cancel Race',
      chapterLink: `${base}/manga/chapter-1`,
      chapterName: 'Chapter 1',
    });
    jobId = job.id;
    const claimed = queue.claim('download', { workerId: 'w1' });
    expect(claimed?.id).toBe(job.id);
    let cancelledFromProgress = false;
    const run = lane.handler(claimed!, {
      setProgress: (p: JobProgress): void => {
        queue.updateProgress(job.id, p);
        if (cancelledFromProgress) {
          return;
        }
        // The last image just landed (run() is about to report done) /
        // run() returned and packing starts.
        const lastImage = window === 'last-image' && p['stage'] === 'download' && p['done'] === 2;
        const afterRun = window === 'after-run' && p['stage'] === 'compress';
        if (lastImage || afterRun) {
          cancelledFromProgress = true;
          userCancels();
        }
      },
    });

    if (window === 'pacer' || window === 'hooks') {
      await until((): boolean => parked);
      // The user hits cancel (or pause — the same path) while the row
      // shows `running` but the handler is parked.
      userCancels();
      expect(queue.get(job.id)?.state).toBe('cancelled');
      (window === 'pacer' ? pacerGate : hooksGate).open();
    }
    const outcome = await run;

    expect(queue.get(job.id)?.state).toBe('cancelled');
    expect(outcome.type).not.toBe('done');
    expect(library.listLibraryFiles()).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'library', 'Cancel Race', 'Chapter 1.zip'))).toBe(false);
    expect(library.getDownloadedChapters(MODULE, MANGA_URL)).not.toContain(`${base}/manga/chapter-1`);
    expect(webhooks).toEqual([]);
    expect(queue.progressOf(job.id)?.['libraryPath']).toBeUndefined();
    expect(active.size).toBe(0);
    if (window === 'pacer' || window === 'hooks') {
      // Nothing upstream was fetched for the cancelled job.
      expect(site.countFor('/img/')).toBe(0);
    }
  }

  it('cancel during the host pacer wait: no file, no library row, no ledger entry', async (): Promise<void> => {
    await runCancelledIn('pacer');
  });

  it('pause (= cancel of a running row) during the host pacer wait loses nothing and writes nothing', async (): Promise<void> => {
    await runCancelledIn('pacer', 'pause');
  });

  it('cancel during hook creation: no file, no library row, no ledger entry', async (): Promise<void> => {
    await runCancelledIn('hooks');
  });

  it('cancel as the last image lands (run() reports done): no file, no library row, no ledger entry', async (): Promise<void> => {
    await runCancelledIn('last-image');
  });

  it('cancel after run() returned (packing): no file, no library row, no ledger entry', async (): Promise<void> => {
    await runCancelledIn('after-run');
  });

  it('a pacer wait is cut short by the cancel (the slot is not held for the pacing interval)', async (): Promise<void> => {
    const library = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    const active = new ActiveDownloadRegistry();
    const service = new RuntimeJobService(queue, (id): boolean => active.cancel(id));
    const never = new Promise<void>(() => undefined);
    const lane = downloadLane({
      queue,
      wsHub: new WsHub(),
      library,
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [] } as never,
      createHooks: async (): Promise<ModuleDownloadHooks> => pageHooks(base),
      active,
      log: (): void => undefined,
      outputDefaults: (): OutputDefaultsT => OUTPUT,
      pacer: { acquire: (): Promise<void> => never },
    });
    const { job } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: `${base}/manga/chapter-1` });
    const claimed = queue.claim('download', { workerId: 'w1' });
    const run = lane.handler(claimed!, { setProgress: (p): void => queue.updateProgress(job.id, p) });
    service.cancel(job.id);
    const outcome = await run; // resolves although the pacer never would
    expect(outcome.type).toBe('failed');
  }, 10_000);

  it('F7: a library-row write failing after finalize retries (and the retry records the file) instead of orphaning it', async (): Promise<void> => {
    const real = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    let failNext = true;
    const library = new Proxy(real, {
      get(target, prop, receiver): unknown {
        if (prop === 'recordLibraryFile' && failNext) {
          return (): never => {
            failNext = false;
            throw new Error('SQLITE_FULL: database or disk is full');
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const active = new ActiveDownloadRegistry();
    const service = new RuntimeJobService(queue, (id): boolean => active.cancel(id));
    const lane = downloadLane({
      queue,
      wsHub: new WsHub(),
      library,
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [] } as never,
      createHooks: async (): Promise<ModuleDownloadHooks> => pageHooks(base),
      active,
      log: (): void => undefined,
      outputDefaults: (): OutputDefaultsT => OUTPUT,
    });
    const { job } = service.createDownload({
      moduleId: MODULE,
      mangaUrl: MANGA_URL,
      mangaTitle: 'Record Fail',
      chapterLink: `${base}/manga/chapter-1`,
      chapterName: 'Chapter 1',
    });
    const first = await lane.handler(queue.claim('download')!, { setProgress: (p): void => queue.updateProgress(job.id, p) });
    expect(first.type).toBe('retry');
    // The fresh, unrecordable artifact was rolled back (no orphan).
    expect(fs.existsSync(path.join(dir, 'library', 'Record Fail'))).toBe(false);
    queue.transition(job.id, 'retry');
    const second = await lane.handler(queue.claim('download')!, { setProgress: (p): void => queue.updateProgress(job.id, p) });
    expect(second.type).toBe('done');
    const rows = real.listLibraryLedgerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.path).toBe(path.join(dir, 'library', 'Record Fail', 'Chapter 1.zip'));
    expect(fs.readdirSync(path.join(dir, 'library'))).toEqual(['Record Fail']);
    expect(real.getDownloadedChapters(MODULE, MANGA_URL)).toContain(`${base}/manga/chapter-1`);
  });

  it('control: an uncancelled job still finalizes, records and ledgers', async (): Promise<void> => {
    const library = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    const active = new ActiveDownloadRegistry();
    const service = new RuntimeJobService(queue, (id): boolean => active.cancel(id));
    const lane = downloadLane({
      queue,
      wsHub: new WsHub(),
      library,
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [] } as never,
      createHooks: async (): Promise<ModuleDownloadHooks> => pageHooks(base),
      active,
      log: (): void => undefined,
      outputDefaults: (): OutputDefaultsT => OUTPUT,
      pacer: { acquire: async (): Promise<void> => undefined },
    });
    const { job } = service.createDownload({
      moduleId: MODULE,
      mangaUrl: MANGA_URL,
      mangaTitle: 'Cancel Race',
      chapterLink: `${base}/manga/chapter-1`,
      chapterName: 'Chapter 1',
    });
    const claimed = queue.claim('download', { workerId: 'w1' });
    const outcome = await lane.handler(claimed!, { setProgress: (p): void => queue.updateProgress(job.id, p) });
    expect(outcome.type).toBe('done');
    expect(library.listLibraryFiles().length).toBe(1);
    expect(library.getDownloadedChapters(MODULE, MANGA_URL)).toContain(`${base}/manga/chapter-1`);
  });
});

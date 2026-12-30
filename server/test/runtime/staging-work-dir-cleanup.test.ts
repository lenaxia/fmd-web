// @vitest-environment node
/**
 * Staging work dirs stay bounded (validated api-surface NEW-3 re-check,
 * story 57). A failed or cancelled chapter keeps its work dir under
 * `<data>/staging/work/<key>` so a retry/resume continues from its
 * markers — but only while a job row can still resume from it. Once
 * the row is gone (DELETE /api/jobs/:id, or the retention prune) the
 * dir is spent. The boot sweep used to be the only thing that removed
 * it, so a long-running server leaked every deleted failed chapter's
 * images, and a row pruned at boot (the first prune runs AFTER the boot
 * sweep) leaked until the boot after that.
 *
 * Driven through the REAL buildRuntime assembly (scripted substrate,
 * loopback fixture site).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import type { ModuleDownloadHooks, TaskWriter } from '../../src/engine/facade.js';
import * as os from 'node:os';
import { WorkDirLeases, WorkDirSweeper, chapterWorkDir, workStagingRoot } from '../../src/jobs/library/staging.js';
import { storedChapterLink } from '../../src/jobs/links.js';
import { SCRIPTED_MODULE_ID, bootScriptedRuntime, pageHooks, until, type ScriptedBoot } from './scripted-runtime.js';

const MANGA_URL = 'https://scripted.example/manga/bounded';

/** Hooks listing explicit loopback image paths (e.g. one that 404s). */
function linkHooks(base: string, links: readonly string[]): ModuleDownloadHooks {
  return {
    getPageNumber: async (task: TaskWriter): Promise<boolean> => {
      task.pageNumber = links.length;
      links.forEach((link, i): void => {
        task.pageLinks[i] = `${base}${link}`;
      });
      return true;
    },
    getImageURL: async (): Promise<boolean> => true,
    dispose: async (): Promise<void> => undefined,
  } as unknown as ModuleDownloadHooks;
}

describe('staging work dirs: removed once no job row can resume from them', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let boot: ScriptedBoot | undefined;
  let dataDir: string | undefined;
  let script: Array<() => ModuleDownloadHooks> = [];

  const hooks = async (): Promise<ModuleDownloadHooks> => {
    const next = script.shift();
    return next !== undefined ? next() : pageHooks(base);
  };

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 1, slowDelayMs: 60_000 });
    base = await site.start();
    script = [];
    boot = await bootScriptedRuntime(hooks);
    dataDir = boot.dataDir;
  });

  afterEach(async (): Promise<void> => {
    await boot?.dispose();
    boot = undefined;
    if (dataDir !== undefined) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
    dataDir = undefined;
    await site.stop();
  });

  function chapterLink(chapter: number): string {
    return `${base}/manga/chapter-${String(chapter)}`;
  }

  function workDirOf(chapter: number): string {
    // The job stores the chapter link host-relative (jobs/links.ts).
    return chapterWorkDir(dataDir!, SCRIPTED_MODULE_ID, MANGA_URL, storedChapterLink(chapterLink(chapter)));
  }

  function imagesIn(dir: string): string[] {
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name): boolean => name.endsWith('.jpg')) : [];
  }

  async function enqueue(chapter: number): Promise<string> {
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: {
        moduleId: SCRIPTED_MODULE_ID,
        mangaUrl: MANGA_URL,
        mangaTitle: 'Bounded Staging',
        chapterLink: chapterLink(chapter),
        chapterName: `Chapter ${String(chapter)}`,
        chapterPosition: chapter,
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json().job as { id: string }).id;
  }

  async function stateOf(id: string): Promise<string | undefined> {
    const res = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` });
    return res.statusCode === 200 ? (res.json().job as { state: string }).state : undefined;
  }

  async function idle(): Promise<void> {
    await until((): boolean => boot!.runtime.lane.activeCount('download') === 0, 8000);
  }

  /**
   * A chapter parked on its second (slow) image: page 1 is staged, then
   * the row is cancelled — a terminal row a resume continues from.
   */
  async function cancelledChapter(chapter: number, resumeOf?: string): Promise<string> {
    script.push((): ModuleDownloadHooks => linkHooks(base, ['/img/p0', '/img/slow1']));
    let id: string;
    if (resumeOf === undefined) {
      id = await enqueue(chapter);
    } else {
      const res = await boot!.runtime.app.inject({
        method: 'POST',
        url: `/api/jobs/${resumeOf}/action`,
        payload: { type: 'resume' },
      });
      expect(res.statusCode).toBe(200);
      id = (res.json().job as { id: string }).id;
      expect(id).not.toBe(resumeOf);
    }
    const slowBefore = site.countFor('/img/slow1');
    await until((): boolean => site.countFor('/img/slow1') > slowBefore, 8000);
    expect(await stateOf(id)).toBe('running');
    const cancel = await boot!.runtime.app.inject({ method: 'POST', url: `/api/jobs/${id}/cancel` });
    expect(cancel.statusCode).toBe(200);
    await idle();
    expect(await stateOf(id)).toBe('cancelled');
    expect(imagesIn(workDirOf(chapter))).toEqual(['001.jpg']);
    return id;
  }

  it('success removes the work dir (baseline)', async (): Promise<void> => {
    const id = await enqueue(1);
    await until(async (): Promise<boolean> => (await stateOf(id)) === 'done', 8000);
    await idle();
    expect(fs.existsSync(workDirOf(1))).toBe(false);
  });

  it('a row in retry backoff keeps its work dir; deleting it removes the dir without a restart', async (): Promise<void> => {
    script.push((): ModuleDownloadHooks => linkHooks(base, ['/img/p0', '/img/route-a7']));
    const id = await enqueue(2);
    await until(async (): Promise<boolean> => (await stateOf(id)) === 'retry', 8000);
    await idle();
    expect(imagesIn(workDirOf(2))).toEqual(['001.jpg']);

    const del = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${id}` });
    expect(del.statusCode).toBe(200);
    await until((): boolean => !fs.existsSync(workDirOf(2)), 2000);
  });

  it('a cancelled row keeps its work dir; deleting it removes the dir', async (): Promise<void> => {
    const id = await cancelledChapter(3);
    const del = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${id}` });
    expect(del.statusCode).toBe(200);
    await until((): boolean => !fs.existsSync(workDirOf(3)), 2000);
  });

  it('deleting a RUNNING row removes its work dir once the handler lets go', async (): Promise<void> => {
    script.push((): ModuleDownloadHooks => linkHooks(base, ['/img/p0', '/img/slow1']));
    const id = await enqueue(4);
    await until((): boolean => site.countFor('/img/slow1') > 0, 8000);
    expect(await stateOf(id)).toBe('running');
    expect(imagesIn(workDirOf(4))).toEqual(['001.jpg']);

    const del = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${id}` });
    expect(del.statusCode).toBe(200);
    await idle();
    await until((): boolean => !fs.existsSync(workDirOf(4)), 2000);
  });

  it('deleting one of two rows of the same chapter keeps the dir the other row resumes from', async (): Promise<void> => {
    const first = await cancelledChapter(5);
    const second = await cancelledChapter(5, first);
    const del = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${first}` });
    expect(del.statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await stateOf(second)).toBe('cancelled');
    expect(imagesIn(workDirOf(5))).toEqual(['001.jpg']);
  });

  it('a cancelled row pruned by retention at boot leaves no work dir behind', async (): Promise<void> => {
    const id = await cancelledChapter(6);
    await boot!.dispose();
    boot = undefined;

    // Age the row past the 30-day retention window.
    const db = new Database(path.join(dataDir!, 'app.db'));
    try {
      const old = Date.now() - 40 * 86_400_000;
      const changed = db.prepare('UPDATE job SET updated_at = ?, created_at = ? WHERE id = ?').run(old, old, Number(id));
      expect(changed.changes).toBe(1);
    } finally {
      db.close();
    }

    boot = await bootScriptedRuntime(hooks, { dataDir: dataDir! });
    expect(await stateOf(id)).toBeUndefined();
    await until((): boolean => !fs.existsSync(workDirOf(6)), 2000);
  });
});

describe('WorkDirSweeper (unit)', (): void => {
  it('keeps dirs a live row needs or a handler holds; removes the rest; survives a closed queue', (): void => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-sweeper-'));
    try {
      const leases = new WorkDirLeases();
      const payload = (link: string) =>
        ({ type: 'download', moduleId: SCRIPTED_MODULE_ID, mangaUrl: MANGA_URL, chapterLink: link }) as const;
      const live = chapterWorkDir(dataDir, SCRIPTED_MODULE_ID, MANGA_URL, 'live');
      const held = chapterWorkDir(dataDir, SCRIPTED_MODULE_ID, MANGA_URL, 'held');
      const doneDir = chapterWorkDir(dataDir, SCRIPTED_MODULE_ID, MANGA_URL, 'done');
      const orphan = path.join(workStagingRoot(dataDir), 'orphan');
      for (const dir of [live, held, doneDir, orphan]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, '001.jpg'), 'x');
      }
      const lease = leases.acquire(held);
      let closed = false;
      const sweeper = new WorkDirSweeper({
        dataDir,
        leases,
        rows: () => {
          if (closed) {
            throw new Error('queue closed');
          }
          return [
            { state: 'failed', payload: payload('live') },
            { state: 'done', payload: payload('done') },
          ];
        },
      });
      expect(sweeper.runNow()).toBe(2);
      expect([live, held, doneDir, orphan].map((dir) => fs.existsSync(dir))).toEqual([true, true, false, false]);
      lease.release(); // not completed: the dir stays for the next sweep to judge
      expect(fs.existsSync(held)).toBe(true);
      expect(sweeper.runNow()).toBe(1);
      expect(fs.existsSync(held)).toBe(false);
      closed = true;
      expect(sweeper.runNow()).toBe(0);
      sweeper.schedule();
      sweeper.dispose();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

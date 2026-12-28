// @vitest-environment node
/**
 * TLA+ FavoritesPipe F9 (formal re-verification, story 31; configs
 * fix_crash_finalize / fixed_safety_combo → *_f9fix): a crash between
 * the lane's finalize (file + library_files row + ledger, written
 * synchronously) and the queue's `done` write leaves the row `running`.
 * Boot recovery (recoverOrphans) turns it into `retry` and, before the
 * fix, the lane downloaded the finished chapter AGAIN.
 *
 * The crash is reproduced on the REAL assembly: a first runtime
 * downloads the chapter to done, then the row is put back to `running`
 * exactly as a power loss before applyOutcome(done) leaves it (every
 * finalize write already landed), and a second runtime boots on the
 * same data dir.
 *
 * F16 guard: the fix keys on a library file recorded AFTER the job was
 * created — never on downloaded_chapters ledger presence, which the
 * favorites engine writes at ENQUEUE. The second test pins that a
 * ledger-only chapter (the auto-download shape) still downloads, and
 * the third that an explicit redownload still downloads.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { SCRIPTED_MODULE_ID, bootScriptedRuntime, pageHooks, until, type ScriptedBoot } from './scripted-runtime.js';

const MANGA_URL = 'https://scripted.example/manga/f9';

describe('F9: a job recovered after a crash between finalize and done is not downloaded again', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let boot: ScriptedBoot | undefined;
  let dataDir = '';
  let hookRuns = 0;

  const hooks = async (): Promise<ModuleDownloadHooks> => {
    hookRuns += 1;
    return pageHooks(base);
  };

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 1 });
    base = await site.start();
    hookRuns = 0;
    boot = await bootScriptedRuntime(hooks);
    dataDir = boot.dataDir;
  });

  afterEach(async (): Promise<void> => {
    await boot?.dispose();
    boot = undefined;
    fs.rmSync(dataDir, { recursive: true, force: true });
    await site.stop();
  });

  const link = (n: number): string => `${base}/manga/chapter-${String(n)}`;

  async function post(n: number, extra: Record<string, unknown> = {}): Promise<{ status: number; id: string }> {
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: {
        moduleId: SCRIPTED_MODULE_ID,
        mangaUrl: MANGA_URL,
        mangaTitle: 'Crash Quest',
        chapterLink: link(n),
        chapterName: `Chapter ${String(n)}`,
        chapterPosition: n,
        ...extra,
      },
    });
    return { status: res.statusCode, id: (res.json().job as { id: string }).id };
  }

  async function job(id: string): Promise<{ state: string; progress?: { libraryPath?: string } }> {
    const res = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` });
    return res.json().job;
  }

  /** Raw access to the data dir's app.db (runtime stopped). */
  function withDb<T>(fn: (db: Database.Database) => T): T {
    const db = new Database(path.join(dataDir, 'app.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  function libraryRows(): number {
    return withDb(
      (db) => (db.prepare('SELECT COUNT(*) AS n FROM library_files').get() as { n: number }).n,
    );
  }

  /** Power loss after finalize, before applyOutcome(done): the row is still `running`. */
  async function crashBeforeDone(id: string): Promise<void> {
    await boot!.dispose();
    boot = undefined;
    withDb((db) => {
      db.prepare(`UPDATE job SET state = 'running' WHERE id = ?`).run(Number(id));
    });
  }

  async function reboot(): Promise<void> {
    boot = await bootScriptedRuntime(hooks, { dataDir });
  }

  it('recovered row → done without a second download; the artifact and ledger stand', async (): Promise<void> => {
    const { status, id } = await post(1);
    expect(status).toBe(201);
    await until(async () => (await job(id)).state === 'done', 8000);
    const finalized = (await job(id)).progress?.libraryPath;
    expect(finalized).toBeDefined();
    expect(hookRuns).toBe(1);
    expect(libraryRows()).toBe(1);

    await crashBeforeDone(id);
    await reboot();
    await until(async () => (await job(id)).state === 'done', 8000);

    // F9: before the fix the recovered retry ran the download again (hookRuns = 2).
    expect(hookRuns).toBe(1);
    const after = await job(id);
    expect(after.progress?.libraryPath).toBe(finalized);
    expect(fs.existsSync(finalized!)).toBe(true);
    expect(libraryRows()).toBe(1);
    expect(boot!.logs.some((line) => line.includes('already finalized'))).toBe(true);
  });

  it('F16: a chapter only in the ledger (written at enqueue) is still downloaded', async (): Promise<void> => {
    // The favorites engine's shape: createDownload, then the ledger dual-write.
    const { id } = await post(2);
    await boot!.dispose();
    boot = undefined;
    withDb((db) => {
      new SqliteLibraryStore({ db }).setDownloadedChapters(SCRIPTED_MODULE_ID, MANGA_URL, link(2));
      db.prepare(`UPDATE job SET state = 'running' WHERE id = ?`).run(Number(id));
      db.prepare('DELETE FROM library_files').run();
    });
    hookRuns = 0;
    await reboot();
    await until(async () => (await job(id)).state === 'done', 8000);
    expect(hookRuns).toBe(1);
    expect(libraryRows()).toBe(1);
  });

  it('an explicit redownload of a finished chapter still downloads', async (): Promise<void> => {
    const first = await post(3);
    await until(async () => (await job(first.id)).state === 'done', 8000);
    const redo = await post(3, { redownload: true });
    expect(redo.status).toBe(201);
    await until(async () => (await job(redo.id)).state === 'done', 8000);
    expect(hookRuns).toBe(2);
  });
});

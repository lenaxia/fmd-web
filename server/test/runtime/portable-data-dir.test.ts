// @vitest-environment node
/**
 * [portable-data-dir] Validated operator F11 + NEW-4: a data dir copied
 * to ANOTHER absolute path (`cp -a` to a new mount, process mode →
 * Docker) and booted there must serve every library file, rescan clean,
 * and keep every series in ONE folder — before this fix every row held
 * the old absolute path, so files 403'd as "outside the library", the
 * rescan reported them missing + orphaned, and the next chapter of an
 * existing series resolved its own folder as a foreign claim and landed
 * in a `<title> [<moduleId>]` duplicate (persisted on the favorite).
 *
 * Driven through the REAL buildRuntime assembly + HTTP app (scripted
 * substrate, loopback fixture site). Path A is deleted after the copy,
 * so nothing can silently keep reading it. Two shapes of data dir:
 *   - written by this build (root-relative rows);
 *   - a v0.5 data dir (absolute rows, no path marker) whose series
 *     predates the folder-claim table and is a favorite — the exact
 *     NEW-4 state; its first boot at B converts the rows (inferring
 *     the old root) before the series' next chapter resolves a folder.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { downloadedChaptersKey } from '../../src/jobs/library/merge.js';
import {
  LIBRARY_PATHS_MARKER_KEY,
  LIBRARY_PREVIOUS_ROOTS_KEY,
  LIBRARY_ROOT_KEY,
} from '../../src/jobs/library/portable-paths.js';
import { SCRIPTED_MODULE_ID, bootScriptedRuntime, pageHooks, until, type ScriptedBoot } from './scripted-runtime.js';

const MANGA_URL = 'https://scripted.example/manga/portable';
const TITLE = 'Portable Quest';

describe('portable data dir: a copy booted at a new path just works', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let boot: ScriptedBoot | undefined;
  let parent = '';

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 1 });
    base = await site.start();
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-portable-'));
  });

  afterEach(async (): Promise<void> => {
    await boot?.dispose();
    boot = undefined;
    await site.stop();
    fs.rmSync(parent, { recursive: true, force: true });
  });

  async function start(dataDir: string): Promise<ScriptedBoot> {
    boot = await bootScriptedRuntime(async () => pageHooks(base), { dataDir });
    return boot;
  }

  async function stop(): Promise<void> {
    await boot?.dispose();
    boot = undefined;
  }

  async function download(chapter: number): Promise<string> {
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: {
        moduleId: SCRIPTED_MODULE_ID,
        mangaUrl: MANGA_URL,
        mangaTitle: TITLE,
        chapterLink: `${base}/manga/chapter-${String(chapter)}`,
        chapterName: `Chapter ${String(chapter)}`,
        chapterPosition: chapter,
      },
    });
    expect(res.statusCode).toBe(201);
    const id = (res.json().job as { id: string }).id;
    await until(async (): Promise<boolean> => {
      const job = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` });
      return (job.json().job as { state: string }).state === 'done';
    }, 8000);
    return id;
  }

  /**
   * Review finding 2: "Delete job + data" on jobs that finished BEFORE the
   * move (their progress.libraryPath is the old absolute path) removes the
   * file at its new location and its row; a job whose file is already gone
   * from the library says why instead of a silent false.
   */
  async function assertPreMoveJobDelete(dataDirB: string, jobIds: readonly string[]): Promise<void> {
    const [first, second] = jobIds;
    const job = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${first!}` });
    const recorded = (job.json().job as { progress?: { libraryPath?: string } }).progress?.libraryPath ?? '';
    expect(recorded).not.toContain(dataDirB);
    const file = path.join(dataDirB, 'library', TITLE, '0001 Chapter 1.cbz');
    expect(fs.existsSync(file)).toBe(true);
    const deleted = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${first!}?data=true` });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ dataDeleted: true });
    expect(deleted.json().dataNotDeletedReason).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
    expect(await libraryIds()).toHaveLength(2);

    // Chapter 2's library entry is removed first; its job then reports why.
    const rows = (await boot!.runtime.app.inject({ method: 'GET', url: '/api/library' })).json().files as Array<{
      id: string;
      fileName: string;
    }>;
    const ch2 = rows.find((row): boolean => row.fileName === '0002 Chapter 2.cbz');
    expect((await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/library/${ch2!.id}` })).statusCode).toBe(200);
    const again = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${second!}?data=true` });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ dataDeleted: false, dataNotDeletedReason: 'not_in_library' });
  }

  async function libraryIds(): Promise<string[]> {
    const res = await boot!.runtime.app.inject({ method: 'GET', url: '/api/library' });
    expect(res.statusCode).toBe(200);
    return (res.json().files as Array<{ id: string }>).map((file): string => file.id);
  }

  /** Copy A → B like `cp -a`, then delete A so nothing can read it. */
  function relocate(from: string, to: string): void {
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    fs.rmSync(from, { recursive: true, force: true });
  }

  /**
   * Turn a data dir this build wrote into the v0.5 shape (absolute rows,
   * pre-claim series, a favorite). `rootFor` names the root v0.5 recorded
   * each row under (default: this dir's own library) — a dir moved under
   * v0.5 holds rows of every root it ran at.
   */
  function downgradeToV05(dataDir: string, rootFor?: (id: number) => string): void {
    const db = new Database(path.join(dataDir, 'app.db'));
    try {
      const root = path.join(dataDir, 'library');
      const rows = db.prepare("SELECT id FROM library_files WHERE substr(path, 1, 1) != '/'").all() as Array<{ id: number }>;
      for (const row of rows) {
        db.prepare("UPDATE library_files SET path = ? || '/' || path WHERE id = ?").run(rootFor?.(row.id) ?? root, row.id);
      }
      for (const key of [LIBRARY_PATHS_MARKER_KEY, LIBRARY_ROOT_KEY, LIBRARY_PREVIOUS_ROOTS_KEY]) {
        db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
      }
      db.prepare('DELETE FROM library_series_folder').run();
      db.prepare('INSERT OR IGNORE INTO favorite (manga_key, module_id, url, title) VALUES (?, ?, ?, ?)').run(
        downloadedChaptersKey(SCRIPTED_MODULE_ID, MANGA_URL),
        SCRIPTED_MODULE_ID,
        MANGA_URL,
        TITLE,
      );
      const paths = db.prepare('SELECT path FROM library_files').all() as Array<{ path: string }>;
      expect(paths.every((row): boolean => path.isAbsolute(row.path))).toBe(true);
    } finally {
      db.close();
    }
  }

  async function assertPortable(dataDirB: string): Promise<void> {
    const ids = await libraryIds();
    expect(ids).toHaveLength(2);
    // Every library file is served (no 403 path_outside_library_root).
    for (const id of ids) {
      const file = await boot!.runtime.app.inject({ method: 'GET', url: `/api/library/${id}/file` });
      expect(file.statusCode).toBe(200);
      expect(file.rawPayload.length).toBeGreaterThan(0);
    }
    // The rescan finds every recorded file where the ledger says.
    const rescan = await boot!.runtime.app.inject({ method: 'POST', url: '/api/library/rescan', payload: {} });
    expect(rescan.statusCode).toBe(200);
    const counts = (rescan.json().report as { counts: Record<string, number> }).counts;
    expect(counts).toMatchObject({ scanned: 2, present: 2, missing: 0, orphans: 0, outsideRoot: 0, relinked: 0 });

    // A new chapter of the existing series lands in the SAME folder.
    await download(3);
    const folders = fs.readdirSync(path.join(dataDirB, 'library')).filter((name): boolean => !name.startsWith('.'));
    expect(folders).toEqual([TITLE]);
    expect(fs.readdirSync(path.join(dataDirB, 'library', TITLE)).sort()).toEqual([
      '0001 Chapter 1.cbz',
      '0002 Chapter 2.cbz',
      '0003 Chapter 3.cbz',
    ]);
    expect(await libraryIds()).toHaveLength(3);

    const db = new Database(path.join(dataDirB, 'app.db'), { readonly: true });
    try {
      const rows = db.prepare('SELECT path FROM library_files ORDER BY id').all() as Array<{ path: string }>;
      expect(rows.map((row): string => row.path)).toEqual([
        `${TITLE}/0001 Chapter 1.cbz`,
        `${TITLE}/0002 Chapter 2.cbz`,
        `${TITLE}/0003 Chapter 3.cbz`,
      ]);
      const claim = db.prepare('SELECT folder FROM library_series_folder').all() as Array<{ folder: string }>;
      expect(claim).toEqual([{ folder: TITLE }]);
      const favorite = db.prepare('SELECT library_folder FROM favorite').all() as Array<{ library_folder: string | null }>;
      for (const row of favorite) {
        expect(row.library_folder).toBe(TITLE);
      }
    } finally {
      db.close();
    }
  }

  it('a data dir written by this build, copied to B and booted there, serves, rescans clean and keeps one series folder', async (): Promise<void> => {
    const dataDirA = path.join(parent, 'a', 'data');
    const dataDirB = path.join(parent, 'b', 'elsewhere', 'data');
    fs.mkdirSync(dataDirA, { recursive: true });
    await start(dataDirA);
    const jobs = [await download(1), await download(2)];
    await stop();

    fs.mkdirSync(path.dirname(dataDirB), { recursive: true });
    relocate(dataDirA, dataDirB);
    await start(dataDirB);
    await assertPortable(dataDirB);
    await assertPreMoveJobDelete(dataDirB, jobs);
  });

  it('a v0.5 data dir (absolute rows, pre-claim favorite series) restored to B converts on first boot and never splits the series', async (): Promise<void> => {
    const dataDirA = path.join(parent, 'a', 'data');
    const dataDirB = path.join(parent, 'b', 'elsewhere', 'data');
    fs.mkdirSync(dataDirA, { recursive: true });
    await start(dataDirA);
    const jobs = [await download(1), await download(2)];
    await stop();
    downgradeToV05(dataDirA);

    fs.mkdirSync(path.dirname(dataDirB), { recursive: true });
    relocate(dataDirA, dataDirB);
    await start(dataDirB);
    await assertPortable(dataDirB);
    await assertPreMoveJobDelete(dataDirB, jobs);
  });

  it('round 2 F1: a v0.5 dir moved TWICE (A → B under v0.5, chapter 3 at B, then B → C) converts every row at C', async (): Promise<void> => {
    const dataDirA = path.join(parent, 'a', 'data');
    const dataDirB = path.join(parent, 'b', 'data');
    const dataDirC = path.join(parent, 'c', 'data');
    fs.mkdirSync(dataDirA, { recursive: true });
    await start(dataDirA);
    await download(1);
    await download(2);
    await stop();
    fs.mkdirSync(path.dirname(dataDirB), { recursive: true });
    relocate(dataDirA, dataDirB);
    await start(dataDirB);
    await download(3);
    await stop();
    // v0.5 never converted: rows 1-2 still name A, row 3 names B.
    downgradeToV05(dataDirB, (id): string => path.join(id <= 2 ? dataDirA : dataDirB, 'library'));
    fs.mkdirSync(path.dirname(dataDirC), { recursive: true });
    relocate(dataDirB, dataDirC);

    await start(dataDirC);
    const ids = await libraryIds();
    expect(ids).toHaveLength(3);
    for (const id of ids) {
      expect((await boot!.runtime.app.inject({ method: 'GET', url: `/api/library/${id}/file` })).statusCode).toBe(200);
    }
    const rescan = await boot!.runtime.app.inject({ method: 'POST', url: '/api/library/rescan', payload: {} });
    expect((rescan.json().report as { counts: Record<string, number> }).counts).toMatchObject({
      scanned: 3,
      present: 3,
      missing: 0,
      orphans: 0,
      outsideRoot: 0,
    });
    await download(4);
    expect(fs.readdirSync(path.join(dataDirC, 'library')).filter((name): boolean => !name.startsWith('.'))).toEqual([TITLE]);
    const db = new Database(path.join(dataDirC, 'app.db'), { readonly: true });
    try {
      const rows = db.prepare('SELECT path FROM library_files ORDER BY id').all() as Array<{ path: string }>;
      expect(rows.every((row): boolean => !path.isAbsolute(row.path))).toBe(true);
      expect(rows).toHaveLength(4);
    } finally {
      db.close();
    }
  });

  it('round 2 F2 + runbook: a copy booted BESIDE its original never deletes there; after the original is moved away the copy converts', async (): Promise<void> => {
    const dataDirA = path.join(parent, 'k1', 'data');
    const dataDirK2 = path.join(parent, 'k2', 'data');
    fs.mkdirSync(dataDirA, { recursive: true });
    await start(dataDirA);
    const jobs = [await download(1), await download(2)];
    await stop();
    downgradeToV05(dataDirA);
    fs.mkdirSync(path.dirname(dataDirK2), { recursive: true });
    fs.cpSync(dataDirA, dataDirK2, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    const originals = ['0001 Chapter 1.cbz', '0002 Chapter 2.cbz'].map((file): string => path.join(dataDirA, 'library', TITLE, file));

    // First boot of the copy while the original still exists: rows stay
    // on the original (unproven), and every delete refuses.
    await start(dataDirK2);
    const ids = await libraryIds();
    for (const id of ids) {
      expect((await boot!.runtime.app.inject({ method: 'GET', url: `/api/library/${id}/file` })).statusCode).toBe(403);
    }
    const jobData = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${jobs[0]!}?data=true` });
    expect(jobData.json()).toMatchObject({ dataDeleted: false, dataNotDeletedReason: 'outside_library_root' });
    const libraryDelete = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/library/${ids[0]!}` });
    expect(libraryDelete.statusCode).toBe(403);
    expect((libraryDelete.json() as { error: { code: string } }).error.code).toBe('path_outside_library_root');
    for (const file of originals) {
      expect(fs.existsSync(file)).toBe(true);
    }
    await stop();

    // The runbook step: move the original away, boot the copy again.
    fs.renameSync(path.dirname(dataDirA), `${path.dirname(dataDirA)}.moved`);
    await start(dataDirK2);
    for (const id of await libraryIds()) {
      expect((await boot!.runtime.app.inject({ method: 'GET', url: `/api/library/${id}/file` })).statusCode).toBe(200);
    }
    const rescan = await boot!.runtime.app.inject({ method: 'POST', url: '/api/library/rescan', payload: {} });
    expect((rescan.json().report as { counts: Record<string, number> }).counts).toMatchObject({
      present: 2,
      missing: 0,
      orphans: 0,
      outsideRoot: 0,
    });
    const deleted = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${jobs[1]!}?data=true` });
    expect(deleted.json()).toMatchObject({ dataDeleted: true });
    expect(fs.existsSync(path.join(dataDirK2, 'library', TITLE, '0002 Chapter 2.cbz'))).toBe(false);
    expect(fs.existsSync(path.join(`${path.dirname(dataDirA)}.moved`, 'data', 'library', TITLE, '0002 Chapter 2.cbz'))).toBe(true);
  });
});

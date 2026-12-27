// @vitest-environment node
/**
 * [seed-known] Regression suite for the P0 "first check floods the
 * backlog" defect: adding a favorite used to seed an EMPTY known set,
 * so the first check reported the whole series (One Piece: 1219 'new')
 * and, with auto-download on, queued every chapter against one host.
 *
 * FMD2 ground truth (pinned /workspace/FMD2):
 *   - every add path hands the CURRENT chapter list to
 *     `TFavoriteManager.Add` as `ADownloadedChapterList`
 *     (uFavoritesManager.pas:1213-1232): the info-panel button
 *     (frmMain.pas:2829-2836, `mangaInfo.ChapterLinks.Text`) and the
 *     silent add-to-favorites thread after a live `GetInfoFromURL`
 *     (uSilentThread.pas:500-506 → :434-441);
 *   - the FMD2 file import seeds the file's own `downloadedchapterlist`
 *     offline (frmImportFavorites.pas:132,150-160 → uSilentThread.pas:
 *     507-513 → :465-473) — preserved verbatim here;
 *   - every ledger write also merges into the favorite's list
 *     (`AddToDownloadedChaptersList`, uFavoritesManager.pas:1356-1372,
 *     called at frmMain.pas:2782-2783 and uSilentThread.pas:393-396), so
 *     a chapter in `downloaded_chapters` is never in DoCheck's new set
 *     (:364-370) — the web check reads the ledger row of the SAME key
 *     (`LowerCase(ModuleID+Link)`, the favorite's mangaKey) directly.
 *
 * Runs the production adapter (SqliteFavoritesService → FavoritesEngine
 * → SqliteLibraryStore) with a scripted info service. Link-keyed
 * throughout — no chapter number is ever parsed (NORTHSTAR §3).
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteFavoritesService } from '../../../src/runtime/favorites-service.js';
import { FavoritesEngine, type FavoriteDownloadQueue } from '../../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../../src/jobs/library/store.js';
import { downloadedChaptersKey } from '../../../src/jobs/library/merge.js';
import type { JobCreateInput, NormalizedInfo } from '../../../src/api/services.js';
import { mkTmpDir, rmDir } from '../helpers.js';

const MODULE = 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8';
const MANGA_URL = 'https://site.example/manga/one-piece';
const KEY = downloadedChaptersKey(MODULE, MANGA_URL);

let dbFile = '';

afterEach(() => {
  if (dbFile !== '') rmDir(path.dirname(dbFile));
  dbFile = '';
});

function chapters(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `https://site.example/ch/${i + 1}`);
}

class ScriptedInfo {
  public chapterLinks: string[] = [];
  public calls = 0;

  async getInfo(_moduleId: string, _url: string): Promise<NormalizedInfo> {
    this.calls += 1;
    return {
      title: 'One Piece',
      altTitles: '',
      authors: '',
      artists: '',
      genres: '',
      status: 'Ongoing',
      summary: '',
      coverLink: '',
      url: MANGA_URL,
      link: MANGA_URL,
      chapterLinks: [...this.chapterLinks],
      chapterNames: this.chapterLinks.map((_, i) => `Chapter ${i + 1}`),
      numChapter: this.chapterLinks.length,
    };
  }
}

class RecordingQueue implements FavoriteDownloadQueue {
  readonly created: JobCreateInput[] = [];
  createDownload(input: JobCreateInput): { jobId: string } {
    this.created.push(input);
    return { jobId: `job-${this.created.length}` };
  }
}

function open(): {
  service: SqliteFavoritesService;
  engine: FavoritesEngine;
  store: SqliteLibraryStore;
  info: ScriptedInfo;
  queue: RecordingQueue;
} {
  const dir = mkTmpDir('fav-seed-known');
  dbFile = path.join(dir, 'app.db');
  const store = new SqliteLibraryStore({ db: new Database(dbFile), libraryRoot: path.join(dir, 'library') });
  const info = new ScriptedInfo();
  const queue = new RecordingQueue();
  const engine = new FavoritesEngine({ store, info, downloads: queue, now: (): number => 1_760_000_000_000 });
  return { service: new SqliteFavoritesService(engine), engine, store, info, queue };
}

describe('[seed-known] add seeds the known set with the current chapter list', (): void => {
  it('POST /api/favorites path: add a 1219-chapter series, first check reports 0 new and queues nothing', async (): Promise<void> => {
    const h = open();
    h.info.chapterLinks = chapters(1219);
    const created = await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    // the add itself is the GetInfoFromURL + Add (uSilentThread.pas:500-506, :434-441)
    expect(h.info.calls).toBe(1);
    expect(created.currentChapter).toBe(1219);
    expect(created.newChapterCount).toBe(0);

    const first = await h.service.checkNow(KEY);
    expect(first.newChapters).toEqual([]);
    expect(first.favorite.newChapterCount).toBe(0);
    expect(first.queuedDownloads).toBe(0);
    expect(h.queue.created).toHaveLength(0);
  });

  it('one chapter appended upstream after the add → exactly 1 new, auto-download enqueues exactly 1 job', async (): Promise<void> => {
    const h = open();
    h.info.chapterLinks = chapters(1219);
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });

    h.info.chapterLinks = chapters(1220);
    const result = await h.service.checkNow(KEY);
    expect(result.newChapters).toEqual([
      { position: 1219, link: 'https://site.example/ch/1220', name: 'Chapter 1220' },
    ]);
    expect(result.favorite.newChapterCount).toBe(1);
    expect(result.queuedDownloads).toBe(1);
    expect(h.queue.created).toHaveLength(1);
    expect(h.queue.created[0]?.chapterLink).toBe('https://site.example/ch/1220');

    // and it is not re-detected on the next check (dual-write, :1131-1133)
    const again = await h.service.checkNow(KEY);
    expect(again.newChapters).toEqual([]);
    expect(h.queue.created).toHaveLength(1);
  });

  it('auto-download OFF: the appended chapter badges as 1 new and enqueues nothing', async (): Promise<void> => {
    const h = open();
    h.info.chapterLinks = chapters(3);
    await h.service.create({ moduleId: MODULE, url: MANGA_URL });
    h.info.chapterLinks = chapters(4);
    const result = await h.service.checkNow(KEY);
    expect(result.newChapters.map((c) => c.link)).toEqual(['https://site.example/ch/4']);
    expect(h.queue.created).toHaveLength(0);
  });

  it('a failed add-time fetch creates no row (SyncAddToFavorite only runs on NO_ERROR) and is a typed 502', async (): Promise<void> => {
    const h = open();
    h.info.getInfo = async (): Promise<NormalizedInfo> => {
      throw new Error('host down');
    };
    await expect(h.service.create({ moduleId: MODULE, url: MANGA_URL })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
    });
    expect(h.store.getFavorite(KEY)).toBeUndefined();
  });

  it('transfer with clearDownloadedList (tag 100, frmTransferFavorites.pas:282-284) seeds the live target list', async (): Promise<void> => {
    const h = open();
    h.info.chapterLinks = chapters(5);
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    const target = { moduleId: 'b1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8', url: 'https://other.example/m/op', clearDownloadedList: true };
    h.info.chapterLinks = ['https://other.example/c/1', 'https://other.example/c/2'];
    const moved = await h.service.transfer(KEY, target);
    const check = await h.service.checkNow(moved.favorite.id);
    expect(check.newChapters).toEqual([]);
    expect(h.queue.created).toHaveLength(0);
  });

  it('a failed clear-and-reload transfer fetch keeps the old favorite and creates no emptied target row', async (): Promise<void> => {
    const h = open();
    h.info.chapterLinks = chapters(5);
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    h.info.getInfo = async (): Promise<NormalizedInfo> => {
      throw new Error('target host down');
    };
    const target = { moduleId: 'b1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8', url: 'https://other.example/m/op', clearDownloadedList: true };
    await expect(h.service.transfer(KEY, target)).rejects.toThrow('target host down');
    expect(h.store.getFavorite(KEY)?.downloadedChapterList).toBe(chapters(5).join('\n') + '\n');
    expect(h.store.getFavorite(downloadedChaptersKey(target.moduleId, target.url))).toBeUndefined();
  });

  it('tag-100 list import (POST /api/favorites/import): a failed fetch leaves no unseeded row behind', async (): Promise<void> => {
    const h = open();
    h.info.getInfo = async (): Promise<NormalizedInfo> => {
      throw new Error('host down');
    };
    await expect(h.service.import({ moduleId: MODULE, url: MANGA_URL, autoDownload: true })).rejects.toThrow('host down');
    expect(h.store.getFavorite(KEY)).toBeUndefined();
  });
});

describe('[seed-known] the downloaded_chapters ledger is never reported new', (): void => {
  it('a chapter appended upstream and downloaded manually before the check is neither new nor enqueued', async (): Promise<void> => {
    const h = open();
    h.info.chapterLinks = chapters(3);
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    h.info.chapterLinks = chapters(5);
    // the manual download's ledger write (frmMain.pas:2782 analog) — the
    // favorite's own list never learned ch/4
    h.store.setDownloadedChapters(MODULE, MANGA_URL, 'https://site.example/ch/4\n');
    expect(h.store.getFavoriteDownloadedList(KEY)).not.toContain('https://site.example/ch/4');
    const result = await h.service.checkNow(KEY);
    expect(result.newChapters.map((c) => c.link)).toEqual(['https://site.example/ch/5']);
    expect(h.queue.created.map((j) => j.chapterLink)).toEqual(['https://site.example/ch/5']);
  });
  it('a series downloaded BEFORE it was favorited (NEW-2) re-downloads nothing', async (): Promise<void> => {
    const h = open();
    h.store.setDownloadedChapters(MODULE, MANGA_URL, chapters(10).join('\n'));
    h.info.chapterLinks = chapters(10);
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    const result = await h.service.checkNow(KEY);
    expect(result.newChapters).toEqual([]);
    expect(h.queue.created).toHaveLength(0);
  });

  it('a favorite whose OWN list is empty (FMD2 file import seeds the file list verbatim) still skips ledger links', async (): Promise<void> => {
    const h = open();
    // FMD2 file-import path: the file carried no downloadedchapterlist,
    // but its downloadedchapters.db row did (merged into the ledger).
    await h.service.import({
      moduleId: MODULE,
      url: MANGA_URL,
      autoDownload: true,
      seed: { ledgerChapters: ['https://site.example/ch/1', 'https://site.example/ch/2'].join('\n') },
    });
    expect(h.store.getFavoriteDownloadedList(KEY)).toBe('');
    h.info.chapterLinks = chapters(3);

    const result = await h.service.checkNow(KEY);
    expect(result.newChapters.map((c) => c.link)).toEqual(['https://site.example/ch/3']);
    expect(result.favorite.newChapterCount).toBe(1);
    expect(h.queue.created.map((j) => j.chapterLink)).toEqual(['https://site.example/ch/3']);
  });

  it('a ledger row under a DIFFERENT key does not suppress anything (the key must match exactly)', async (): Promise<void> => {
    const h = open();
    h.store.setDownloadedChapters(MODULE, 'https://site.example/manga/other', 'https://site.example/ch/1\n');
    await h.service.import({ moduleId: MODULE, url: MANGA_URL, seed: {} });
    h.info.chapterLinks = chapters(2);
    const result = await h.service.checkNow(KEY);
    expect(result.newChapters.map((c) => c.link)).toEqual(['https://site.example/ch/1', 'https://site.example/ch/2']);
  });
});

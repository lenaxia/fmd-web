// @vitest-environment node
/**
 * [correctness-sweep] Website transfer (clear-and-reload) and the tag-100
 * list import await a live fetch, then wrote back the favorite row they
 * had read BEFORE the await. Anything that changed meanwhile was lost: a
 * rename, a save-to fix, a disable or auto-download toggle reverted; a
 * deleted favorite came back under the target key; a chapter merged into
 * the stored list by a finished download disappeared. The favorites check
 * had the same defect and was fixed by re-reading the row after the
 * await (FixFreshRow, story 16). These drills park the live fetch, change
 * the row through the production service, then let the fetch finish.
 *
 * Production adapter throughout: SqliteFavoritesService → FavoritesEngine
 * → SqliteLibraryStore, scripted info service.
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
const MANGA_URL = 'https://site.example/manga/one';
const KEY = downloadedChaptersKey(MODULE, MANGA_URL);
const TARGET = {
  moduleId: 'b1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8',
  url: 'https://other.example/m/one',
  clearDownloadedList: true,
};
const TARGET_KEY = downloadedChaptersKey(TARGET.moduleId, TARGET.url);

let dir = '';

afterEach((): void => {
  if (dir !== '') rmDir(dir);
  dir = '';
});

/** GetInfo that can be parked: `park()` makes the next call (only) wait for `release()`. */
class ParkableInfo {
  public chapterLinks: string[] = ['https://site.example/ch/1', 'https://site.example/ch/2'];
  public parked = 0;
  private gate: Promise<void> | undefined;
  private open: (() => void) | undefined;

  park(): void {
    this.gate = new Promise<void>((resolve) => {
      this.open = resolve;
    });
  }

  release(): void {
    this.open?.();
    this.gate = undefined;
  }

  async getInfo(_moduleId: string, url: string): Promise<NormalizedInfo> {
    const links = [...this.chapterLinks];
    const gate = this.gate;
    if (gate !== undefined) {
      // single-shot: a later call (the transfer's own live fetch, since
      // the transfer seeds the target list) runs straight through
      this.gate = undefined;
      this.parked += 1;
      await gate;
    }
    return {
      title: 'One',
      altTitles: '',
      authors: '',
      artists: '',
      genres: '',
      status: 'Ongoing',
      summary: '',
      coverLink: '',
      url,
      link: url,
      chapterLinks: links,
      chapterNames: links.map((_, i) => `Chapter ${i + 1}`),
      numChapter: links.length,
    };
  }
}

class NullQueue implements FavoriteDownloadQueue {
  createDownload(_input: JobCreateInput): { jobId: string } {
    return { jobId: '' };
  }
}

function open(): { service: SqliteFavoritesService; store: SqliteLibraryStore; info: ParkableInfo } {
  dir = mkTmpDir('fav-write-back');
  const store = new SqliteLibraryStore({
    db: new Database(path.join(dir, 'app.db')),
    libraryRoot: path.join(dir, 'library'),
  });
  const info = new ParkableInfo();
  const engine = new FavoritesEngine({ store, info, downloads: new NullQueue(), now: (): number => 1_760_000_000_000 });
  return { service: new SqliteFavoritesService(engine), store, info };
}

/** Let the parked call reach its await. */
async function untilParked(info: ParkableInfo): Promise<void> {
  for (let i = 0; i < 50 && info.parked === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(info.parked).toBe(1);
}

describe('clear-and-reload transfer re-reads the favorite after its live fetch', (): void => {
  it('edits made during the transfer carry over to the target row (none reverted)', async (): Promise<void> => {
    const h = open();
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, title: 'Before', autoDownload: true });
    h.info.park();
    const transfer = h.service.transfer(KEY, TARGET);
    await untilParked(h.info);
    h.service.update(KEY, { title: 'Renamed', saveTo: 'Shelf/New', enabled: false, autoDownload: false });
    h.info.release();
    const moved = await transfer;

    const row = h.store.getFavorite(TARGET_KEY);
    expect(row).toMatchObject({ title: 'Renamed', saveTo: 'Shelf/New', enabled: false, autoDownload: false });
    expect(moved.favorite).toMatchObject({ title: 'Renamed', saveTo: 'Shelf/New', enabled: false, autoDownload: false });
    expect(h.store.getFavorite(KEY)).toBeUndefined();
  });

  it('a favorite deleted during the transfer stays deleted (no target row is created)', async (): Promise<void> => {
    const h = open();
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    h.info.park();
    const transfer = h.service.transfer(KEY, TARGET);
    await untilParked(h.info);
    h.service.remove(KEY);
    h.info.release();
    await expect(transfer).rejects.toMatchObject({ status: 404 });
    expect(h.store.getFavorite(KEY)).toBeUndefined();
    expect(h.store.getFavorite(TARGET_KEY)).toBeUndefined();
  });

  it('control: an undisturbed transfer still re-ingests the live target list', async (): Promise<void> => {
    const h = open();
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, title: 'Kept', autoDownload: true });
    h.service.update(KEY, { saveTo: 'Shelf/Kept' });
    h.info.chapterLinks = ['https://other.example/c/1'];
    await h.service.transfer(KEY, TARGET);
    expect(h.store.getFavorite(TARGET_KEY)).toMatchObject({
      title: 'Kept',
      saveTo: 'Shelf/Kept',
      downloadedChapterList: 'https://other.example/c/1\n',
    });
  });
});

describe('tag-100 import re-ingest re-reads the favorite after its live fetch', (): void => {
  it('fields edited during the re-ingest are kept (not reverted to the pre-fetch row)', async (): Promise<void> => {
    const h = open();
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, title: 'Before', autoDownload: true });
    h.info.park();
    const reimport = h.service.import({ moduleId: MODULE, url: MANGA_URL });
    await untilParked(h.info);
    h.service.update(KEY, { title: 'Renamed', saveTo: 'Shelf/New', enabled: false, autoDownload: false });
    h.info.release();
    const result = await reimport;

    expect(result.importOutcome).toBe('updated');
    expect(h.store.getFavorite(KEY)).toMatchObject({
      title: 'Renamed',
      saveTo: 'Shelf/New',
      enabled: false,
      autoDownload: false,
    });
  });

  it('a chapter merged into the stored list during the re-ingest stays in it', async (): Promise<void> => {
    const h = open();
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    h.info.park();
    const reimport = h.service.import({ moduleId: MODULE, url: MANGA_URL });
    await untilParked(h.info);
    // a finished download's §7.2 dual-write lands meanwhile — a link the
    // live list the import fetched does not hold
    h.store.completeChapter({
      moduleId: MODULE,
      url: MANGA_URL,
      chapterLinks: ['https://site.example/ch/extra'],
      mangaKey: KEY,
    });
    h.info.release();
    await reimport;
    const list = (h.store.getFavorite(KEY)?.downloadedChapterList ?? '').split('\n').filter((line) => line !== '');
    expect(list).toContain('https://site.example/ch/extra');
    expect(list).toEqual(expect.arrayContaining(['https://site.example/ch/1', 'https://site.example/ch/2']));
  });

  it('a favorite deleted during the re-ingest is not resurrected (typed 409, no row)', async (): Promise<void> => {
    const h = open();
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    h.info.park();
    const reimport = h.service.import({ moduleId: MODULE, url: MANGA_URL });
    await untilParked(h.info);
    h.service.remove(KEY);
    h.info.release();
    await expect(reimport).rejects.toMatchObject({ status: 409, message: expect.stringContaining('removed during the import') });
    expect(h.store.getFavorite(KEY)).toBeUndefined();
    expect(h.store.listFavorites()).toHaveLength(0);
  });

  it('a favorite transferred away during the re-ingest stays a single favorite on the target site', async (): Promise<void> => {
    const h = open();
    await h.service.create({ moduleId: MODULE, url: MANGA_URL, autoDownload: true });
    h.info.park();
    const reimport = h.service.import({ moduleId: MODULE, url: MANGA_URL });
    await untilParked(h.info);
    await h.service.transfer(KEY, { ...TARGET, clearDownloadedList: false });
    h.info.release();
    await expect(reimport).rejects.toMatchObject({ status: 409 });
    expect(h.store.listFavorites().map((row) => row.mangaKey)).toEqual([TARGET_KEY]);
  });

  it('control: an import of a new favorite creates it from the live list', async (): Promise<void> => {
    const h = open();
    const result = await h.service.import({ moduleId: MODULE, url: MANGA_URL, title: 'New', autoDownload: true });
    expect(result.importOutcome).toBe('created');
    expect(h.store.getFavorite(KEY)).toMatchObject({
      title: 'New',
      autoDownload: true,
      downloadedChapterList: 'https://site.example/ch/1\nhttps://site.example/ch/2\n',
    });
  });
});

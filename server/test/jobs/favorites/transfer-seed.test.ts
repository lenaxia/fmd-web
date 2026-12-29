// @vitest-environment node

/**
 * [transfer-seed] Lens L-01 (desktop dry run, P1): Favorites → Transfer
 * site with "Clear downloaded chapter list" at its default (off) carried
 * the OLD site's links over verbatim (FMD2 frmTransferFavorites.pas:
 * 241-244). The target site's links never match them, so the next check
 * reported the whole backlog as new — 999 inbox rows including a chapter
 * already on disk, and with auto-download on, ~1000 queued downloads.
 *
 * Pinned here, over the real app.db store and the real inbox:
 * 1. transfer then check → 0 new, nothing queued, no inbox rows — with
 *    the box unchecked (the default) and checked;
 * 2. a chapter the new site adds AFTER the transfer is announced once
 *    (and auto-downloaded once);
 * 3. the chapter already downloaded from the old site stays downloaded:
 *    matched on the new site by its chapter number (links differ), it
 *    lands in the new key's downloaded ledger;
 * 4. a transfer while the new site is unreachable still moves the row,
 *    and its first successful check seeds instead of flooding.
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { FavoritesEngine } from '../../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../../src/jobs/library/store.js';
import { SqliteInboxService } from '../../../src/runtime/inbox.js';
import { downloadedChaptersKey, splitTextLines } from '../../../src/jobs/library/merge.js';
import {
  chapterLabelOfFileName,
  chapterNumberOf,
  matchDownloadedChapters,
} from '../../../src/jobs/favorites/transfer-match.js';
import type { NormalizedInfo } from '../../../src/api/services.js';
import { mkTmpDir, rmDir } from '../helpers.js';

const OLD_MODULE = 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8';
const NEW_MODULE = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const OLD_URL = 'https://old.example/manga/one-piece';
const NEW_URL = 'https://new.example/series/one-piece';
const OLD_KEY = downloadedChaptersKey(OLD_MODULE, OLD_URL);
const NEW_KEY = downloadedChaptersKey(NEW_MODULE, NEW_URL);

const oldLink = (n: number): string => `${OLD_URL}/c${String(n)}`;
const newLink = (n: number): string => `${NEW_URL}/chapter-${String(n)}`;

function info(url: string, links: string[], names: string[]): NormalizedInfo {
  return {
    title: 'One Piece',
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
    chapterNames: names,
    numChapter: links.length,
  };
}

/** Per-site scripted lists; `down` makes a module's fetch throw. */
class SitesInfo {
  public readonly lists = new Map<string, number>([
    [OLD_MODULE, 5],
    [NEW_MODULE, 8],
  ]);
  public readonly down = new Set<string>();
  async getInfo(moduleId: string, url: string): Promise<NormalizedInfo> {
    if (this.down.has(moduleId)) {
      throw new Error('connect ECONNREFUSED');
    }
    const n = this.lists.get(moduleId) ?? 0;
    const ns = Array.from({ length: n }, (_, i) => i + 1);
    // newest first, like most sites
    ns.reverse();
    return moduleId === OLD_MODULE
      ? info(url, ns.map(oldLink), ns.map((k) => `Chapter ${String(k)}`))
      : info(url, ns.map(newLink), ns.map((k) => `One Piece Ch.${String(k).padStart(3, '0')}`));
  }
}

let dir = '';

afterEach((): void => {
  if (dir !== '') rmDir(dir);
  dir = '';
});

function harness(): {
  engine: FavoritesEngine;
  store: SqliteLibraryStore;
  inbox: SqliteInboxService;
  sites: SitesInfo;
  queued: string[];
} {
  dir = mkTmpDir('fav-transfer-seed');
  const db = new Database(path.join(dir, 'app.db'));
  const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
  const inbox = new SqliteInboxService(db);
  const sites = new SitesInfo();
  const queued: string[] = [];
  const engine = new FavoritesEngine({
    store,
    info: sites,
    inbox: {
      recordNewChapters: (favorite, chapters, at): void => {
        inbox.record({
          moduleId: favorite.moduleId,
          mangaKey: favorite.mangaKey,
          mangaUrl: favorite.url,
          chapters: chapters.map((chapter) => ({ link: chapter.link, name: chapter.name })),
          at,
        });
      },
    },
    downloads: {
      createDownload: (input): { jobId: string } => {
        queued.push(input.chapterLink);
        return { jobId: String(queued.length) };
      },
    },
    downloadedChapterLabels: (moduleId, url): readonly string[] =>
      store
        .listLibraryRowsForTitle(moduleId, url, [])
        .map((row): string => chapterLabelOfFileName(row.fileName)),
  });
  return { engine, store, inbox, sites, queued };
}

/** A followed series on the old site with Chapter 1 already on disk. */
async function followedWithOneDownload(h: ReturnType<typeof harness>): Promise<void> {
  await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece', autoDownload: true });
  h.store.setDownloadedChapters(OLD_MODULE, OLD_URL, `${oldLink(1)}\n`);
  h.store.recordLibraryFile({
    moduleId: OLD_MODULE,
    manga: 'One Piece',
    fileName: '0005 Chapter 1.cbz',
    path: path.join(dir, 'library', 'One Piece', '0005 Chapter 1.cbz'),
    bytes: 10,
    mangaUrl: OLD_URL,
    chapterLink: oldLink(1),
  });
}

function inboxLinks(h: ReturnType<typeof harness>): string[] {
  return h.inbox.list('new').entries.map((entry) => entry.chapterLink);
}

describe('transfer site seeds the new site as known (lens L-01)', (): void => {
  for (const clearDownloadedList of [false, true]) {
    it(`transfer then check → 0 new, nothing queued, no inbox rows (clear box ${clearDownloadedList ? 'on' : 'off'})`, async (): Promise<void> => {
      const h = harness();
      await followedWithOneDownload(h);
      const moved = await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList });
      expect(moved.mangaKey).toBe(NEW_KEY);
      expect(h.store.getFavorite(OLD_KEY)).toBeUndefined();
      const check = await h.engine.checkFavorite(NEW_KEY);
      expect(check.newChapters).toEqual([]);
      expect(check.queuedDownloads).toBe(0);
      expect(h.queued).toEqual([]);
      expect(inboxLinks(h)).toEqual([]);
      expect(h.store.getFavorite(NEW_KEY)).toMatchObject({ autoDownload: true, currentChapter: 8, newChapterCount: 0 });

      // a chapter the new site adds afterwards: announced once, queued once
      h.sites.lists.set(NEW_MODULE, 9);
      const next = await h.engine.checkFavorite(NEW_KEY);
      expect(next.newChapters.map((c) => c.link)).toEqual([newLink(9)]);
      expect(h.queued).toEqual([newLink(9)]);
      expect(inboxLinks(h)).toEqual([newLink(9)]);
      const again = await h.engine.checkFavorite(NEW_KEY);
      expect(again.newChapters).toEqual([]);
      expect(h.queued).toEqual([newLink(9)]);
      expect(inboxLinks(h)).toEqual([newLink(9)]);
    });
  }

  it('the chapter downloaded from the old site stays downloaded on the new one (matched by number, links differ)', async (): Promise<void> => {
    const h = harness();
    await followedWithOneDownload(h);
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    expect(splitTextLines(h.store.getDownloadedChapters(NEW_MODULE, NEW_URL))).toEqual([newLink(1)]);
    // the old site's ledger row is left alone (same as a plain delete)
    expect(splitTextLines(h.store.getDownloadedChapters(OLD_MODULE, OLD_URL))).toEqual([oldLink(1)]);
  });

  it('a transfer while the new site is unreachable still moves the row; its first good check seeds, never floods', async (): Promise<void> => {
    const h = harness();
    await followedWithOneDownload(h);
    h.sites.down.add(NEW_MODULE);
    const moved = await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    expect(moved.knownSeedPending).toBe(true);
    expect(h.store.getFavorite(OLD_KEY)).toBeUndefined();
    // the checked box fails closed instead (nothing to reload from)
    h.sites.down.delete(NEW_MODULE);
    const check = await h.engine.checkFavorite(NEW_KEY);
    expect(check.newChapters).toEqual([]);
    expect(h.queued).toEqual([]);
    expect(inboxLinks(h)).toEqual([]);
    h.sites.lists.set(NEW_MODULE, 9);
    const next = await h.engine.checkFavorite(NEW_KEY);
    expect(next.newChapters.map((c) => c.link)).toEqual([newLink(9)]);
  });

  it('clear-and-reload with the new site unreachable fails closed: the old favorite stays', async (): Promise<void> => {
    const h = harness();
    await followedWithOneDownload(h);
    h.sites.down.add(NEW_MODULE);
    await expect(
      h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: true }),
    ).rejects.toThrow(/ECONNREFUSED/);
    expect(h.store.getFavorite(OLD_KEY)).toBeDefined();
    expect(h.store.getFavorite(NEW_KEY)).toBeUndefined();
  });
});

describe('transfer-match (chapter identity across sites)', (): void => {
  it('reads chapter numbers after a keyword, or a bare number', (): void => {
    expect(chapterNumberOf('Chapter 12')).toBe('12');
    expect(chapterNumberOf('One Piece Ch.012.50')).toBe('12.5');
    expect(chapterNumberOf('Vol.3 Chapter 1045: The Peak')).toBe('1045');
    expect(chapterNumberOf('Episode 7')).toBe('7');
    expect(chapterNumberOf('ch-3')).toBe('3');
    expect(chapterNumberOf('42')).toBe('42');
    expect(chapterNumberOf('Prologue')).toBeUndefined();
    expect(chapterNumberOf('Chapters of Fate 9')).toBeUndefined();
  });

  it('strips the default numbering prefix and the archive extension off a library file name', (): void => {
    expect(chapterLabelOfFileName('0001 Chapter 1.cbz')).toBe('Chapter 1');
    expect(chapterLabelOfFileName('Chapter 1.pdf')).toBe('Chapter 1');
    expect(chapterLabelOfFileName('0007 12.cbz')).toBe('12');
  });

  it('matches by folded title, else by number; nothing for unreadable labels', (): void => {
    const live = {
      chapterLinks: ['l3', 'l2', 'l1', 'lp'],
      chapterNames: ['Ch. 3', 'Ch. 2', 'Ch. 1', 'Prologue: Romance Dawn'],
    };
    expect(matchDownloadedChapters(['Chapter 1', 'Prologue - Romance Dawn'], live)).toEqual(['l1', 'lp']);
    expect(matchDownloadedChapters(['Side story'], live)).toEqual([]);
    expect(matchDownloadedChapters([], live)).toEqual([]);
  });
});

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
 *    matched on the new site by its host-less link (a mirror) or its exact
 *    title — never a number read from a title (D1 §5/§7) — it lands in
 *    the new site's ledger under the CANONICAL ABSOLUTE url /api/info
 *    reads, although the favorite and the transfer target are stored
 *    host-relative (catalog links) and the download records absolute
 *    (review of PR #38: the stubbed-absolute tests hid "0 matched");
 * 4. a transfer while the new site is unreachable still moves the row,
 *    and its first successful check seeds instead of flooding.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { FavoritesEngine } from '../../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../../src/jobs/library/store.js';
import { SqliteInboxService } from '../../../src/runtime/inbox.js';
import { downloadedChaptersKey, splitTextLines } from '../../../src/jobs/library/merge.js';
import {
  chapterLinkKey,
  matchDownloadedChapters,
  titleOfLibraryFileName,
} from '../../../src/jobs/favorites/transfer-match.js';
import { transferSeedPorts } from '../../../src/runtime/transfer-seed-ports.js';
import { SqliteLibraryFileStateService } from '../../../src/runtime/library-file-state.js';
import type { NormalizedInfo } from '../../../src/api/services.js';
import { mkTmpDir, rmDir } from '../helpers.js';

const OLD_MODULE = 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8';
const NEW_MODULE = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
// Catalog links — and so the favorite and the transfer target — are
// HOST-RELATIVE (§5.8); the download lane records the ABSOLUTE url.
const OLD_ROOT = 'https://old.example';
const NEW_ROOT = 'https://new.example';
const OLD_URL = '/manga/one-piece';
const NEW_URL = '/series/one-piece';
const OLD_ABS = `${OLD_ROOT}${OLD_URL}`;
const NEW_ABS = `${NEW_ROOT}${NEW_URL}`;
// a third site for the chained transfer (A → B → C)
const THIRD_MODULE = '0123456789abcdef0123456789abcdef';
const THIRD_ROOT = 'https://www.third.example';
const THIRD_URL = '/read/one-piece';
const THIRD_ABS = `${THIRD_ROOT}${THIRD_URL}`;
const THIRD_KEY = downloadedChaptersKey(THIRD_MODULE, THIRD_URL);
const thirdLink = (n: number): string => `${THIRD_URL}/ep-${String(n)}`;
const ROOTS = new Map([
  [OLD_MODULE, OLD_ROOT],
  [NEW_MODULE, NEW_ROOT],
  [THIRD_MODULE, THIRD_ROOT],
]);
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
    [THIRD_MODULE, 6],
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
    // the new site names its chapters differently — except chapter 1,
    // whose title is the same on both (the exact-title match)
    if (moduleId === THIRD_MODULE) {
      return info(url, ns.map(thirdLink), ns.map((k) => (k === 1 ? 'Chapter 1' : `Episode ${String(k)}`)));
    }
    return moduleId === OLD_MODULE
      ? info(url, ns.map(oldLink), ns.map((k) => `Chapter ${String(k)}`))
      : info(url, ns.map(newLink), ns.map((k) => (k === 1 ? 'Chapter 1' : `One Piece Ch.${String(k).padStart(3, '0')}`)));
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
  matches: number[];
} {
  dir = mkTmpDir('fav-transfer-seed');
  const db = new Database(path.join(dir, 'app.db'));
  const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
  const inbox = new SqliteInboxService(db);
  const sites = new SitesInfo();
  const queued: string[] = [];
  const matches: number[] = [];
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
    // the assembly's own wiring (runtime/transfer-seed-ports.ts)
    ...transferSeedPorts(store, (moduleId) => ROOTS.get(moduleId)),
    onTransferSeed: (_favorite, _known, downloaded): void => {
      matches.push(downloaded);
    },
  });
  return { engine, store, inbox, sites, queued, matches };
}

/** A followed series on the old site with Chapter 1 already on disk. */
async function followedWithOneDownload(h: ReturnType<typeof harness>): Promise<void> {
  await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece', autoDownload: true });
  // what the download lane records for a manga-page download: the
  // absolute manga url, the host-relative chapter link
  h.store.setDownloadedChapters(OLD_MODULE, OLD_ABS, `${oldLink(1)}\n`);
  h.store.recordLibraryFile({
    moduleId: OLD_MODULE,
    manga: 'One Piece',
    fileName: '0005 Chapter 1.cbz',
    path: path.join(dir, 'library', 'One Piece', '0005 Chapter 1.cbz'),
    bytes: 10,
    mangaUrl: OLD_ABS,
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

  it('the chapter downloaded from the old site stays downloaded on the new one: relative favorite + target, absolute records', async (): Promise<void> => {
    const h = harness();
    await followedWithOneDownload(h);
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    // written where POST /api/info reads it: the RootURL-joined absolute url
    expect(splitTextLines(h.store.getDownloadedChapters(NEW_MODULE, NEW_ABS))).toEqual([newLink(1)]);
    // the old site's ledger row is left alone (same as a plain delete)
    expect(splitTextLines(h.store.getDownloadedChapters(OLD_MODULE, OLD_ABS))).toEqual([oldLink(1)]);
  });

  it('chained transfers keep "downloaded": A → B → C, a match on every hop (PR #38 review round 2)', async (): Promise<void> => {
    const h = harness();
    await followedWithOneDownload(h);
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    expect(splitTextLines(h.store.getDownloadedChapters(NEW_MODULE, NEW_ABS))).toEqual([newLink(1)]);
    // the second hop: B's own records hold no file, the A file still counts
    const moved = await h.engine.transferFavorite(NEW_KEY, { moduleId: THIRD_MODULE, url: THIRD_URL, clearDownloadedList: false });
    expect(h.matches).toEqual([1, 1]);
    expect(splitTextLines(h.store.getDownloadedChapters(THIRD_MODULE, THIRD_ABS))).toEqual([thirdLink(1)]);
    expect(moved.priorSites).toEqual([
      { moduleId: NEW_MODULE, url: NEW_ABS },
      { moduleId: OLD_MODULE, url: OLD_ABS },
    ]);
    // and the move still announces / queues nothing
    const check = await h.engine.checkFavorite(THIRD_KEY);
    expect(check.newChapters).toEqual([]);
    expect(h.queued).toEqual([]);
  });

  it('a mirror (same paths, other host) matches by host-less link — names differ', async (): Promise<void> => {
    const h = harness();
    await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece' });
    // the old ledger holds absolute chapter links (a favorites auto-download)
    h.store.setDownloadedChapters(OLD_MODULE, OLD_URL, `${OLD_ROOT}${newLink(3)}\n`);
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    expect(splitTextLines(h.store.getDownloadedChapters(NEW_MODULE, NEW_ABS))).toEqual([newLink(3)]);
  });

  it('no number is read from a title: "Chapter 2" on disk does not mark "One Piece Ch.002"', async (): Promise<void> => {
    const h = harness();
    await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece' });
    h.store.recordLibraryFile({
      moduleId: OLD_MODULE,
      manga: 'One Piece',
      fileName: '0004 Chapter 2.cbz',
      path: path.join(dir, 'library', 'One Piece', '0004 Chapter 2.cbz'),
      bytes: 10,
      mangaUrl: OLD_ABS,
      chapterLink: oldLink(2),
    });
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    expect(h.store.getDownloadedChapters(NEW_MODULE, NEW_ABS)).toBe('');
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

describe('transfer-match (link or title identity — no title parsing)', (): void => {
  it('chapterLinkKey = ASCII fold of the shared storedChapterLink (FMD2 RemoveHostFromURL): the review table inputs', (): void => {
    // inputs where the round-2 regex disagreed with the FMD2 port
    expect(chapterLinkKey('mangakatana.com/manga/x/c1')).toBe('/manga/x/c1');
    expect(chapterLinkKey('manga/x/c1')).toBe('/manga/x/c1');
    // scheme, www, host case, port, relative vs absolute: one key
    const variants = [
      '/manga/x/c1',
      'https://site.example/manga/x/c1',
      'http://site.example/manga/x/c1',
      'https://www.site.example/manga/x/c1',
      'https://SITE.Example/manga/x/c1',
      'https://site.example:443/manga/x/c1',
      'http://www.site.example:8080/Manga/X/C1',
    ];
    expect(new Set(variants.map(chapterLinkKey))).toEqual(new Set(['/manga/x/c1']));
  });

  it('chapterLinkKey is RemoveHostFromURL + ASCII fold', (): void => {
    expect(chapterLinkKey('https://Old.Example/Manga/X/c1')).toBe('/manga/x/c1');
    expect(chapterLinkKey('//cdn.example/manga/x/c1?p=2')).toBe('/manga/x/c1?p=2');
    expect(chapterLinkKey('/manga/x/c1')).toBe('/manga/x/c1');
  });

  it('a library file name gives back the title it renders (our numbering prefix + extension off)', (): void => {
    expect(titleOfLibraryFileName('0001 Chapter 1.cbz')).toBe('Chapter 1');
    expect(titleOfLibraryFileName('Chapter 1.pdf')).toBe('Chapter 1');
  });

  it('matches by host-less link, else by folded title; nothing otherwise', (): void => {
    const live = {
      chapterLinks: ['/s/x/3', '/s/x/2', '/s/x/1', '/s/x/p'],
      chapterNames: ['Ch. 3', 'Ch. 2', 'Ch. 1', 'Prologue: Romance Dawn'],
    };
    expect(matchDownloadedChapters({ links: ['https://m.example/s/x/2'], titles: ['Prologue - Romance Dawn'] }, live)).toEqual([
      '/s/x/2',
      '/s/x/p',
    ]);
    expect(matchDownloadedChapters({ links: [], titles: ['Chapter 1'] }, live)).toEqual([]);
    expect(matchDownloadedChapters({ links: [], titles: [] }, live)).toEqual([]);
  });
});

/**
 * v0.7.0 audit GAP 4 (story 63): after a transfer, a download started from
 * the manga page (the ABSOLUTE manga url — POST /api/jobs canonicalises)
 * opened `One Piece [<module>]` beside the favorite's folder, because the
 * folder seam looked the favorite up by the absolute key only and the
 * transferred favorite is stored host-relative. FMD2's transfer re-adds
 * the favorite with its OWN SaveTo (frmTransferFavorites.pas:249-268), so
 * a transferred series keeps writing into the folder it already has.
 */
describe('a transferred favorite keeps its library folder (audit GAP 4)', (): void => {
  /** The lane sequence for one chapter: resolve the folder, then record the file. */
  function download(h: ReturnType<typeof harness>, moduleId: string, mangaUrl: string, n: number): string {
    const folder = h.store.resolveMangaFolder({ moduleId, mangaUrl, segment: 'One Piece', title: 'One Piece' });
    const file = path.join(dir, 'library', folder, `${String(n).padStart(4, '0')} Chapter ${String(n)}.cbz`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, Buffer.alloc(10, 1));
    h.store.recordLibraryFile({
      moduleId,
      manga: folder,
      fileName: path.basename(file),
      path: file,
      bytes: 10,
      mangaUrl,
      chapterLink: `/c${String(n)}`,
    });
    return folder;
  }

  it('manga-page downloads before and after the transfer land in ONE folder', async (): Promise<void> => {
    const h = harness();
    await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece' });
    expect(download(h, OLD_MODULE, OLD_ABS, 1)).toBe('One Piece');
    expect(h.store.getFavorite(OLD_KEY)?.libraryFolder).toBe('One Piece');
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    expect(h.store.getFavorite(NEW_KEY)?.url).toBe(NEW_URL);
    // the manga page (absolute) and a favorite-made auto-download (the stored, relative url)
    expect(download(h, NEW_MODULE, NEW_ABS, 2)).toBe('One Piece');
    expect(download(h, NEW_MODULE, NEW_URL, 3)).toBe('One Piece');
    expect(h.store.getFavorite(NEW_KEY)?.libraryFolder).toBe('One Piece');
  });

  it('downloaded before it was followed: the folder the old site claimed carries over', async (): Promise<void> => {
    const h = harness();
    expect(download(h, OLD_MODULE, OLD_ABS, 1)).toBe('One Piece');
    // a favorite row from before the column was filled (an old data dir)
    h.store.upsertFavorite({ mangaKey: OLD_KEY, moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece' });
    expect(h.store.getFavorite(OLD_KEY)?.libraryFolder).toBeUndefined();
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    expect(download(h, NEW_MODULE, NEW_ABS, 2)).toBe('One Piece');
  });

  it('a series v0.7.0 ALREADY split keeps its original folder; the duplicate is left alone, not adopted', async (): Promise<void> => {
    const h = harness();
    await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece' });
    // a favorite-made auto-download (the stored, relative url) fills the column
    expect(download(h, OLD_MODULE, OLD_URL, 1)).toBe('One Piece');
    await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
    // what v0.7.0 left behind: a manga-page download that missed the
    // favorite claimed (and filled) the suffixed folder under the absolute key
    const split = `One Piece [${NEW_MODULE}]`;
    const raw = new Database(path.join(dir, 'app.db'));
    raw
      .prepare('INSERT INTO library_series_folder (series_key, module_id, manga_url, folder, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(downloadedChaptersKey(NEW_MODULE, NEW_ABS), NEW_MODULE, NEW_ABS, split, Date.now());
    raw.close();
    const splitFile = path.join(dir, 'library', split, '0002 Chapter 2.cbz');
    mkdirSync(path.dirname(splitFile), { recursive: true });
    writeFileSync(splitFile, Buffer.alloc(10, 1));

    // the next manga-page download and the next auto-download both keep the original folder …
    expect(download(h, NEW_MODULE, NEW_ABS, 3)).toBe('One Piece');
    expect(download(h, NEW_MODULE, NEW_URL, 4)).toBe('One Piece');
    // … the favorite is not re-pointed at the duplicate …
    expect(h.store.getFavorite(NEW_KEY)?.libraryFolder).toBe('One Piece');
    // … and nothing about the duplicate is touched (no move, no delete, its claim stays)
    expect(h.store.getSeriesFolder(NEW_MODULE, NEW_ABS)).toBe(split);
    expect(existsSync(splitFile)).toBe(true);
  });

  for (const scope of ['library', 'title'] as const) {
    it(`the runbook hand merge of a split series: move the files, Rescan (${scope}) re-links them`, async (): Promise<void> => {
      const h = harness();
      await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece' });
      expect(download(h, OLD_MODULE, OLD_URL, 1)).toBe('One Piece');
      await h.engine.transferFavorite(OLD_KEY, { moduleId: NEW_MODULE, url: NEW_URL, clearDownloadedList: false });
      // the v0.7.0 split: claim + a recorded chapter file in the suffixed folder
      const split = `One Piece [${NEW_MODULE}]`;
      const raw = new Database(path.join(dir, 'app.db'));
      raw
        .prepare('INSERT INTO library_series_folder (series_key, module_id, manga_url, folder, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(downloadedChaptersKey(NEW_MODULE, NEW_ABS), NEW_MODULE, NEW_ABS, split, Date.now());
      raw.close();
      expect(download(h, NEW_MODULE, NEW_ABS, 2)).toBe('One Piece');
      const before = path.join(dir, 'library', split, '0003 Chapter 3.cbz');
      mkdirSync(path.dirname(before), { recursive: true });
      writeFileSync(before, Buffer.alloc(10, 1));
      h.store.recordLibraryFile({
        moduleId: NEW_MODULE, manga: split, fileName: '0003 Chapter 3.cbz', path: before, bytes: 10,
        mangaUrl: NEW_ABS, chapterLink: '/c3',
      });

      // runbook step 2: the operator moves the file into the original folder
      const after = path.join(dir, 'library', 'One Piece', '0003 Chapter 3.cbz');
      renameSync(before, after);
      rmSync(path.dirname(before), { recursive: true });

      // step 3: Rescan
      const files = new SqliteLibraryFileStateService({ store: h.store, root: path.join(dir, 'library') });
      const report = scope === 'library' ? files.rescan() : files.rescan({ moduleId: NEW_MODULE, url: NEW_ABS });
      expect(report.counts).toMatchObject({ relinked: 1, missing: 0, orphans: 0 });
      expect(report.relinked.map((r) => [r.fromPath, r.toPath])).toEqual([
        [`${split}/0003 Chapter 3.cbz`, 'One Piece/0003 Chapter 3.cbz'],
      ]);
      const listed = files.titleFiles({ moduleId: NEW_MODULE, url: NEW_ABS, refresh: true });
      expect(listed.files.find((f) => f.chapterLink === '/c3')).toMatchObject({
        state: 'downloaded',
        path: 'One Piece/0003 Chapter 3.cbz',
      });
    });
  }

  it('another series with the same title on another site still gets the suffixed folder', async (): Promise<void> => {
    const h = harness();
    await h.engine.addFavorite({ moduleId: OLD_MODULE, url: OLD_URL, title: 'One Piece' });
    expect(download(h, OLD_MODULE, OLD_ABS, 1)).toBe('One Piece');
    // not a transfer: a second, unrelated follow of the same title
    await h.engine.addFavorite({ moduleId: NEW_MODULE, url: NEW_URL, title: 'One Piece' });
    expect(download(h, NEW_MODULE, NEW_ABS, 1)).toBe(`One Piece [${NEW_MODULE}]`);
  });
});

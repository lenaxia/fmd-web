// @vitest-environment node
/**
 * TLA+ FavoritesPipe repro (tla/FavoritesPipe/README.md, findings F3-F8).
 * The original defect: engine.checkFavorite read the favorite row BEFORE
 * its awaits (pacer.acquire + getInfo) and afterwards wrote the WHOLE row
 * back from that snapshot, with no per-favorite guard. Every test here now
 * asserts the FIXED behaviour (story 02: F8; story 16: F3-F7 — single-flight,
 * fresh row after the awaits, check-owned columns only, announce once).
 * Real SqliteLibraryStore + SqliteFavoritesService, gated getInfo — fully
 * offline.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { FavoritesEngine, type FavoriteDownloadQueue } from '../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { downloadedChaptersKey } from '../../src/jobs/library/merge.js';
import { SqliteInboxService, INBOX_ARCHIVE_WINDOW_MS } from '../../src/runtime/inbox.js';
import { SqliteFavoritesService } from '../../src/runtime/favorites-service.js';
import type { JobCreateInput, NormalizedInfo } from '../../src/api/services.js';

const MODULE = 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8';
const URL = 'https://site.example/manga/x';
const KEY = downloadedChaptersKey(MODULE, URL);
const CH1 = 'https://site.example/ch/1';
const CH2 = 'https://site.example/ch/2';

let dir = '';
afterEach(() => {
  if (dir !== '') fs.rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function info(links: string[]): NormalizedInfo {
  return {
    title: 'X', altTitles: '', authors: '', artists: '', genres: '', status: 'Ongoing',
    summary: '', coverLink: '', url: URL, link: URL, chapterLinks: links,
    chapterNames: links.map((_, i) => `Ch. ${i + 1}`), numChapter: links.length,
  } as NormalizedInfo;
}

/** getInfo that parks every call until release(). */
class GatedInfo {
  public live: string[] = [CH1];
  public gated = false;
  public calls = 0;
  private waiters: Array<() => void> = [];
  async getInfo(): Promise<NormalizedInfo> {
    this.calls += 1;
    if (this.gated) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    return info(this.live);
  }
  release(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }
  get parked(): number {
    return this.waiters.length;
  }
}

class Queue implements FavoriteDownloadQueue {
  readonly created: string[] = [];
  readonly inputs: JobCreateInput[] = [];
  /** Links whose NEXT enqueue throws (once). */
  readonly failOnce = new Set<string>();
  createDownload(input: JobCreateInput): { jobId: string } {
    if (this.failOnce.delete(input.chapterLink)) {
      throw new Error('queue unavailable');
    }
    this.created.push(input.chapterLink);
    this.inputs.push(input);
    return { jobId: `job-${this.created.length}` };
  }
}

interface Harness {
  store: SqliteLibraryStore;
  engine: FavoritesEngine;
  service: SqliteFavoritesService;
  gi: GatedInfo;
  q: Queue;
  inbox: SqliteInboxService;
  clock: { t: number };
  enqueueErrors: string[];
}

function open(): Harness {
  dir = fs.mkdtempSync('/tmp/opencode/favpipe-');
  const db = new Database(path.join(dir, 'app.db'));
  const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
  const inbox = new SqliteInboxService(db);
  const gi = new GatedInfo();
  const q = new Queue();
  const clock = { t: 1_000_000 };
  const enqueueErrors: string[] = [];
  const engine = new FavoritesEngine({
    store, info: gi, downloads: q, now: (): number => clock.t,
    onEnqueueError: (_fav, link): void => {
      enqueueErrors.push(link);
    },
    // assembly.ts:1038-1055 wiring (projection trimmed to what record() needs)
    inbox: {
      recordNewChapters: (fav, chapters, at): void => {
        inbox.record({ moduleId: fav.moduleId, mangaKey: fav.mangaKey, mangaUrl: fav.url, chapters: [...chapters], at });
      },
    },
  });
  return { store, engine, service: new SqliteFavoritesService(engine), gi, q, inbox, clock, enqueueErrors };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('FavoritesPipe — concurrent checks of the same favorite', (): void => {
  it('F3/F4 (fixed, story 16): scheduled + check-now + batch checks of one favorite run ONE check and enqueue each new chapter once', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    h.gi.live = [CH1, CH2];
    h.gi.gated = true;
    const scheduled = h.engine.checkFavorite(KEY); // the scheduler's check callback (assembly.ts)
    await tick();
    const manual = h.service.checkNow(KEY); // POST /api/favorites/:id/check
    const batch = h.service.checkBatch('all'); // POST /api/favorites/check
    await tick();
    expect(h.gi.parked).toBe(1); // single-flight: one live fetch, the others joined it
    h.gi.release();
    const [s, m, b] = await Promise.all([scheduled, manual, batch]);
    expect(h.gi.calls).toBe(1);
    expect(h.q.created).toEqual([CH1, CH2]);
    // every caller sees the one check's result
    expect(s.queuedDownloads).toBe(2);
    expect(m.queuedDownloads).toBe(2);
    expect(b.queuedDownloads).toBe(2);
    expect(h.inbox.list('new').newCount).toBe(2);
    // a later check is a fresh one (the join ends with the check)
    h.gi.gated = false;
    await h.service.checkNow(KEY);
    expect(h.gi.calls).toBe(2);
    expect(h.q.created).toEqual([CH1, CH2]);
  });

  it('F4 control: a failed enqueue does not skip the remaining chapters and is retried by the next check', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    h.gi.live = [CH1, CH2];
    h.q.failOnce.add(CH1);
    const first = await h.engine.checkFavorite(KEY);
    expect(first.queuedDownloads).toBe(1);
    expect(h.q.created).toEqual([CH2]);
    expect(h.enqueueErrors).toEqual([CH1]);
    expect(h.store.getDownloadedChapters(MODULE, URL)).not.toContain(CH1);
    await h.engine.checkFavorite(KEY);
    expect(h.q.created).toEqual([CH2, CH1]);
  });
});

describe('FavoritesPipe — a check never clobbers concurrent user edits (FixFreshRow)', (): void => {
  it('F5 (fixed): a favorite DELETED while its check is in flight stays deleted', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY);
    await tick();
    h.service.remove(KEY); // DELETE /api/favorites/:id
    h.gi.release();
    const result = await a;
    expect(result.outcome).toBe('skipped');
    expect(h.store.getFavorite(KEY)).toBeUndefined();
    expect(h.q.created).toEqual([]);
    expect(h.inbox.list('new').newCount).toBe(0);
  });

  it('F6 (fixed): a mid-check disable, rename and save-to edit are preserved', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: false });
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY);
    await tick();
    h.service.update(KEY, { enabled: false, title: 'Renamed', saveTo: 'custom/x' }); // PATCH
    h.gi.release();
    await a;
    const after = h.store.getFavorite(KEY)!;
    expect(after.enabled).toBe(false);
    expect(after.title).toBe('Renamed');
    expect(after.saveTo).toBe('custom/x');
    // the check's own columns did land
    expect(after.lastCheck).toBe(h.clock.t);
    expect(after.newChapterCount).toBe(1);
  });

  it('F6b (fixed): auto-download turned OFF mid-check stays off and enqueues nothing', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY);
    await tick();
    h.service.update(KEY, { autoDownload: false });
    h.gi.release();
    const result = await a;
    expect(result.queuedDownloads).toBe(0);
    expect(h.q.created).toEqual([]);
    expect(h.store.getFavorite(KEY)?.autoDownload).toBe(false);
    // the chapter is still reported (badge + inbox), just not downloaded
    expect(result.newChapters.map((c) => c.link)).toEqual([CH1]);
    expect(h.inbox.list('new').newCount).toBe(1);
  });

  it('F6c (fixed): auto-download turned ON mid-check applies to that check', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: false });
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY);
    await tick();
    h.service.update(KEY, { autoDownload: true, saveTo: 'picked/here' });
    h.gi.release();
    await a;
    expect(h.q.created).toEqual([CH1]);
    expect(h.q.inputs[0]?.saveTo).toBe('picked/here');
  });

  it('F4b (fixed): a check merges into the STORED list — a concurrent writer is never overwritten', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    h.gi.live = [CH1, CH2];
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY);
    await tick();
    // a chapter completion lands on the favorite side meanwhile (store.ts completeChapter)
    h.store.completeChapter({ moduleId: MODULE, url: URL, chapterLinks: [CH2], mangaKey: KEY });
    h.gi.release();
    await a;
    const list = h.store.getFavoriteDownloadedList(KEY);
    expect(list).toContain(CH1);
    expect(list).toContain(CH2);
    expect(h.q.created).toEqual([CH1]); // CH2 was already in the ledger
  });
});

describe('FavoritesPipe — idempotent detection over time', (): void => {
  it('F7 (fixed): an acknowledged chapter of a non-auto favorite is not re-fed to the inbox after the 30-day purge', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: false });
    await h.engine.checkFavorite(KEY);
    expect(h.inbox.list('new').newCount).toBe(1);
    h.inbox.caughtUp(h.clock.t); // user: "caught up"
    expect(h.inbox.list('new').newCount).toBe(0);
    h.clock.t += INBOX_ARCHIVE_WINDOW_MS + 60_000;
    h.inbox.purge(h.clock.t); // hourly housekeeping
    const again = await h.engine.checkFavorite(KEY);
    // FMD2 badge semantics are unchanged: the chapter is still not downloaded ...
    expect(again.newChapters.map((c) => c.link)).toEqual([CH1]);
    expect(h.store.getFavorite(KEY)?.newChapterCount).toBe(1);
    // ... but the favorite already announced it — the inbox stays caught up
    expect(h.inbox.list('new').newCount).toBe(0);
    // a genuinely new chapter is still announced
    h.gi.live = [CH1, CH2];
    await h.engine.checkFavorite(KEY);
    expect(h.inbox.list('new').newCount).toBe(1);
  });

  it('F8 (fixed, story 02): remove + re-add an auto-download favorite re-downloads nothing', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    await h.engine.checkFavorite(KEY);
    expect(h.q.created).toEqual([CH1]);
    expect(h.store.getDownloadedChapters(MODULE, URL)).toContain(CH1); // ledger knows CH1
    h.store.deleteFavorite(KEY);
    // even the unseeded low-level re-add: the diff skips ledger links
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    await h.engine.checkFavorite(KEY);
    expect(h.q.created).toEqual([CH1]);
    // the user-facing add seeds the live list too (FixReAddSeed)
    h.store.deleteFavorite(KEY);
    await h.engine.addFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    expect(h.store.getFavoriteDownloadedList(KEY)).toContain(CH1);
    await h.engine.checkFavorite(KEY);
    expect(h.q.created).toEqual([CH1]);
  });

  it('control: renamed chapter (same link, new title) is NOT re-downloaded', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    await h.engine.checkFavorite(KEY);
    const renamed = { ...info([CH1]), chapterNames: ['Chapter One (HQ)'] } as NormalizedInfo;
    h.gi.getInfo = async (): Promise<NormalizedInfo> => renamed;
    await h.engine.checkFavorite(KEY);
    expect(h.q.created).toEqual([CH1]);
  });
});

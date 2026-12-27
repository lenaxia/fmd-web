// @vitest-environment node
/**
 * TLA+ FavoritesPipe repro (tla/FavoritesPipe/README.md, findings F4-F8):
 * engine.checkFavorite reads the favorite row BEFORE its awaits
 * (pacer.acquire + getInfo, engine.ts:120-132) and afterwards writes the
 * WHOLE row back from that snapshot (upsertFavorite, store.ts:391 is a
 * full-row INSERT .. ON CONFLICT DO UPDATE). Real SqliteLibraryStore, gated
 * getInfo — fully offline.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { FavoritesEngine, type FavoriteDownloadQueue } from '../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { downloadedChaptersKey } from '../../src/jobs/library/merge.js';
import { SqliteInboxService, INBOX_ARCHIVE_WINDOW_MS } from '../../src/runtime/inbox.js';
import type { NormalizedInfo } from '../../src/api/services.js';

const MODULE = 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8';
const URL = 'https://site.example/manga/x';
const KEY = downloadedChaptersKey(MODULE, URL);
const CH1 = 'https://site.example/ch/1';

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
  private waiters: Array<() => void> = [];
  async getInfo(): Promise<NormalizedInfo> {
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
  createDownload(input: { chapterLink: string }): { jobId: string } {
    this.created.push(input.chapterLink);
    return { jobId: `job-${this.created.length}` };
  }
}

function open(): { store: SqliteLibraryStore; engine: FavoritesEngine; gi: GatedInfo; q: Queue; inbox: SqliteInboxService; clock: { t: number } } {
  dir = fs.mkdtempSync('/tmp/opencode/favpipe-');
  const db = new Database(path.join(dir, 'app.db'));
  const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
  const inbox = new SqliteInboxService(db);
  const gi = new GatedInfo();
  const q = new Queue();
  const clock = { t: 1_000_000 };
  const engine = new FavoritesEngine({
    store, info: gi, downloads: q, now: (): number => clock.t,
    // assembly.ts:1038-1055 wiring (projection trimmed to what record() needs)
    inbox: {
      recordNewChapters: (fav, chapters, at): void => {
        inbox.record({ moduleId: fav.moduleId, mangaKey: fav.mangaKey, mangaUrl: fav.url, chapters: [...chapters], at });
      },
    },
  });
  return { store, engine, gi, q, inbox, clock };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('FavoritesPipe — concurrent checks of the same favorite', (): void => {
  it('F4: scheduled + manual check of one auto-download favorite enqueue the SAME chapter twice', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: true });
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY); // scheduler claim
    const b = h.engine.checkFavorite(KEY); // POST /api/favorites/:id/check (or a batch row)
    await tick();
    expect(h.gi.parked).toBe(2);
    h.gi.release();
    await Promise.all([a, b]);
    // Story 02 reads the ledger AFTER the fetch (validated NEW-5): the
    // first check's synchronous dual-write is visible to the second, so
    // the duplicate JOB is gone. The duplicate FETCH (F3, parked === 2
    // above) is still reproduced — single-flight stays with story 16.
    expect(h.q.created).toEqual([CH1]);
  });
});

describe('FavoritesPipe — snapshot write-back clobbers concurrent user edits', (): void => {
  it('F5: a favorite DELETED while its check is in flight is resurrected', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL });
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY);
    await tick();
    h.store.deleteFavorite(KEY); // DELETE /api/favorites/:id (favorites-service.ts:115)
    expect(h.store.getFavorite(KEY)).toBeUndefined();
    h.gi.release();
    await a;
    expect(h.store.getFavorite(KEY)).toBeDefined(); // back from the dead
  });

  it('F6: a favorite DISABLED while its check is in flight is re-enabled', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: false });
    h.gi.gated = true;
    const a = h.engine.checkFavorite(KEY);
    await tick();
    const row = h.store.getFavorite(KEY)!;
    h.store.upsertFavorite({ ...row, enabled: false, autoDownload: true }); // PATCH (service.update :95-108)
    h.gi.release();
    await a;
    const after = h.store.getFavorite(KEY)!;
    expect(after.enabled).toBe(true);
    expect(after.autoDownload).toBe(false);
  });
});

describe('FavoritesPipe — idempotent detection over time', (): void => {
  it('F7: a non-auto favorite re-feeds an acknowledged chapter to the inbox after the 30-day purge', async (): Promise<void> => {
    const h = open();
    h.engine.createFavorite({ moduleId: MODULE, url: URL, autoDownload: false });
    await h.engine.checkFavorite(KEY);
    expect(h.inbox.list('new').newCount).toBe(1);
    h.inbox.caughtUp(h.clock.t); // user: "caught up"
    expect(h.inbox.list('new').newCount).toBe(0);
    h.clock.t += INBOX_ARCHIVE_WINDOW_MS + 60_000;
    h.inbox.purge(h.clock.t); // hourly housekeeping
    await h.engine.checkFavorite(KEY); // the stored list never learned CH1 (do-check.ts:101)
    expect(h.inbox.list('new').newCount).toBe(1); // the same chapter is "new" again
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

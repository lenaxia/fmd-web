/**
 * [upgrade-seed] v0.5.0 release audit GAP 1 (P1, tsk-tranquil-kelp-tints):
 * a favorite created on 0.4.4 has an EMPTY known-chapter list (0.4.4's
 * add path did not seed it — story 02 fixed new adds only). Its first
 * 0.5.0 check reported the whole backlog as new: 1219 inbox rows, a
 * favorites.digest announcing them and, with auto-download on, one
 * download per chapter.
 *
 * FMD2 never has such a row: every add path hands `TFavoriteManager.Add`
 * the CURRENT chapter list as the downloaded list
 * (uFavoritesManager.pas:1213-1232; frmMain.pas:2829-2836,
 * uSilentThread.pas:434-441, :500-506). The upgrade therefore restores
 * the FMD2 invariant once: the store marks every pre-0.5 favorite with
 * an empty list when it adds the marker column (exactly once — the
 * column's existence is the migration record), and that favorite's
 * next successful check stores the live list as known (no inbox rows,
 * no new chapters in the digest, no downloads) and clears the marker.
 *
 * The data dir is a REAL v0.4.4 app.db: `fixtures/app-db-0.4.4/app.sql`
 * is the `.dump` of the database the v0.4.4 runtime (6f6231f) wrote —
 * see that directory's README for the generator. Fully offline (stub
 * substrate, loopback webhook receiver).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import type { NormalizedInfo } from '@fmd/contract';
import { buildRuntime } from '../../src/runtime/assembly.js';
import { FavoritesEngine, KNOWN_SEED_MAX_CHECKS } from '../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import type { EngineInfoOptions, ModuleInfoPort } from '../../src/engine/facade.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import { BootGatedStub, STUB_MODULE_ID, bootGateConfig, waitFor, type StubRuntime } from './boot-gated-stub.js';

const FIXTURE_SQL = path.join(import.meta.dirname, '..', 'fixtures', 'app-db-0.4.4', 'app.sql');

const NEVER = 'https://boot-gate.example/manga/never-checked';
const AUTO = 'https://boot-gate.example/manga/checked-auto';
const BADGE = 'https://boot-gate.example/manga/checked-badge';
const keyOf = (url: string): string => `${STUB_MODULE_ID}${url}`;
const chapter = (url: string, n: number): string => `${url}/ch/${String(n)}`;
const chapters = (url: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => chapter(url, i + 1));

/** Per-series live chapter counts (the 0.4.4 generator served 3 each). */
class SeriesStub extends BootGatedStub {
  public live = new Map<string, number>([
    [NEVER, 3],
    [AUTO, 3],
    [BADGE, 3],
  ]);
  public failInfo = false;
  public getInfoCalls = 0;

  override createInfoService(_options: EngineInfoOptions): ModuleInfoPort {
    return {
      getInfo: async (_moduleId: string, url: string): Promise<NormalizedInfo> => {
        this.getInfoCalls += 1;
        if (this.failInfo) {
          throw new Error('site down');
        }
        const links = chapters(url, this.live.get(url) ?? 0);
        return {
          title: url.split('/').pop() ?? '',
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
          chapterNames: links.map((_, i): string => `Chapter ${String(i + 1)}`),
          numChapter: links.length,
        };
      },
      dispose: async (): Promise<void> => undefined,
    };
  }
}

interface Delivery {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

interface InboxEntry {
  readonly mangaKey: string;
  readonly chapterLink: string;
}

let dataDir = '';
let receiver: http.Server;
let receiverUrl = '';
let deliveries: Delivery[] = [];
let logs: string[] = [];
const runtimes: StubRuntime[] = [];

beforeEach(async (): Promise<void> => {
  dataDir = mkTmpDir('fav-upgrade-seed');
  // The v0.4.4 data dir: its app.db, restored from the committed dump.
  const db = new Database(path.join(dataDir, 'app.db'));
  db.exec(fs.readFileSync(FIXTURE_SQL, 'utf8'));
  db.close();
  deliveries = [];
  logs = [];
  receiver = http.createServer((req, res): void => {
    let body = '';
    req.on('data', (chunk: Buffer): void => {
      body += chunk.toString('utf8');
    });
    req.on('end', (): void => {
      const parsed = JSON.parse(body) as Delivery;
      deliveries.push({ event: parsed.event, data: parsed.data });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => {
    receiver.listen(0, '127.0.0.1', resolve);
  });
  receiverUrl = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/hook`;
});

afterEach(async (): Promise<void> => {
  for (const rt of runtimes.splice(0)) {
    await rt.dispose();
  }
  await new Promise<void>((resolve) => {
    receiver.close((): void => resolve());
  });
  rmDir(dataDir);
});

/**
 * Boot 0.5.0 on the data dir with the registry held back, turn the
 * webhook on, then release the registry: the startup sweep (default
 * checkAtStartup) checks every favorite.
 */
async function bootAndSweep(stub: SeriesStub, sweep: 'succeeds' | 'fails' = 'succeeds'): Promise<StubRuntime> {
  const before = stub.getInfoCalls;
  const rt = await buildRuntime({
    config: bootGateConfig(dataDir),
    log: (message: string): void => {
      logs.push(message);
    },
    version: '0.5.0-upgrade-seed',
    substrate: stub,
  });
  runtimes.push(rt);
  const bootstrap = rt.bootstrap.run();
  const res = await rt.app.inject({
    method: 'PUT',
    url: '/api/settings/webhook',
    payload: { url: receiverUrl, secret: '' },
  });
  expect(res.statusCode).toBe(200);
  stub.release();
  await bootstrap;
  await waitFor(() => stub.getInfoCalls >= before + 3);
  if (sweep === 'succeeds') {
    await waitFor(() => deliveries.some((d) => d.event === 'favorites.digest'));
  } else {
    await waitFor(() => logs.filter((line) => line.includes('favorites: check failed')).length >= 3);
  }
  return rt;
}

async function dispose(rt: StubRuntime): Promise<void> {
  runtimes.splice(runtimes.indexOf(rt), 1);
  await rt.dispose();
}

async function inbox(rt: StubRuntime): Promise<InboxEntry[]> {
  const res = await rt.app.inject({ method: 'GET', url: '/api/inbox?view=new' });
  expect(res.statusCode).toBe(200);
  return (res.json() as { entries: InboxEntry[] }).entries;
}

async function jobChapters(rt: StubRuntime): Promise<string[]> {
  const res = await rt.app.inject({ method: 'GET', url: '/api/jobs' });
  expect(res.statusCode).toBe(200);
  const jobs = (res.json() as { jobs: Array<{ payload?: { chapterLink?: string }; chapterLink?: string }> }).jobs;
  return jobs.map((job): string => job.payload?.chapterLink ?? job.chapterLink ?? '').sort();
}

function favorite(rt: StubRuntime, url: string): { newChapterCount?: number; currentChapter?: number | null } {
  const row = rt.services.favorites.get(keyOf(url));
  expect(row).toBeDefined();
  return row as { newChapterCount?: number; currentChapter?: number | null };
}

function storedList(url: string): string[] {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db
      .prepare('SELECT downloaded_chapter_list AS list FROM favorite WHERE manga_key = ?')
      .get(keyOf(url)) as { list: string | null } | undefined;
    return (row?.list ?? '').split('\n').filter((line): boolean => line !== '');
  } finally {
    db.close();
  }
}

function seedPending(url: string): number | undefined {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db
      .prepare('SELECT known_seed_pending AS pending FROM favorite WHERE manga_key = ?')
      .get(keyOf(url)) as { pending: number } | undefined;
    return row?.pending;
  } finally {
    db.close();
  }
}

function digests(): Delivery[] {
  return deliveries.filter((d) => d.event === 'favorites.digest');
}

describe('upgrade from 0.4.4: favorites without a known list are seeded on their first 0.5.0 check', (): void => {
  it('the fixture is the 0.4.4 state: one never-checked favorite with an empty list, 6 inbox rows from 0.4.4 checks', (): void => {
    const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
    try {
      const rows = db
        .prepare('SELECT url, last_check, downloaded_chapter_list AS list FROM favorite ORDER BY rowid')
        .all() as Array<{ url: string; last_check: number | null; list: string | null }>;
      expect(rows.map((r) => r.url)).toEqual([NEVER, AUTO, BADGE]);
      expect(rows[0]).toMatchObject({ last_check: null, list: '' });
      expect(rows[1]?.list).toBe(`${chapters(AUTO, 3).join('\n')}\n`);
      expect(rows[2]?.list).toBe('');
      const columns = (db.prepare('PRAGMA table_info(favorite)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns).not.toContain('announced_chapter_list');
      expect((db.prepare('SELECT COUNT(*) AS n FROM inbox_event').get() as { n: number }).n).toBe(6);
    } finally {
      db.close();
    }
  });

  it('first sweep: 0 new for the unseeded favorites (no inbox rows, no downloads, digest counts only the real new chapter); a seeded favorite still reports its genuinely new chapter', async (): Promise<void> => {
    const stub = new SeriesStub(() => 'http://127.0.0.1:9');
    // One chapter appeared upstream since 0.4.4 checked (and seeded) AUTO.
    stub.live.set(AUTO, 4);
    const inboxBefore = new Set((await (async () => {
      const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
      try {
        return (db.prepare('SELECT chapter_link AS link FROM inbox_event').all() as Array<{ link: string }>).map((r) => r.link);
      } finally {
        db.close();
      }
    })()));
    const rt = await bootAndSweep(stub);

    await waitFor(() => favorite(rt, AUTO).newChapterCount === 1);
    expect(favorite(rt, NEVER)).toMatchObject({ newChapterCount: 0, currentChapter: 3 });
    expect(favorite(rt, BADGE)).toMatchObject({ newChapterCount: 0, currentChapter: 3 });
    expect(storedList(NEVER)).toEqual(chapters(NEVER, 3));
    expect(storedList(BADGE)).toEqual(chapters(BADGE, 3));

    const fresh = (await inbox(rt)).filter((entry) => !inboxBefore.has(entry.chapterLink));
    expect(fresh.map((entry) => entry.chapterLink)).toEqual([chapter(AUTO, 4)]);
    expect((await inbox(rt)).some((entry) => entry.mangaKey === keyOf(NEVER))).toBe(false);

    // Auto-download is on for NEVER and AUTO: only the genuinely new chapter queues.
    expect(await jobChapters(rt)).toEqual([chapter(AUTO, 4)]);

    expect(digests()).toHaveLength(1);
    expect(digests()[0]?.data).toMatchObject({ favoritesChecked: 3, newChaptersFound: 1, checkFailures: 0 });
  });

  it('idempotent across restarts: a failed first check keeps the marker; after seeding, a later chapter IS new', async (): Promise<void> => {
    const stub = new SeriesStub(() => 'http://127.0.0.1:9');
    // Boot 1: the site is down — nothing is seeded, nothing is lost.
    stub.failInfo = true;
    const rt1 = await bootAndSweep(stub, 'fails');
    expect(favorite(rt1, NEVER).newChapterCount).toBe(0);
    expect(storedList(NEVER)).toEqual([]);
    await dispose(rt1);

    // Boot 2: the site is back — the deferred seed runs now, still silent.
    stub.failInfo = false;
    deliveries = [];
    const rt2 = await bootAndSweep(stub);
    await waitFor(() => storedList(NEVER).length === 3);
    expect(favorite(rt2, NEVER).newChapterCount).toBe(0);
    expect((await inbox(rt2)).some((entry) => entry.mangaKey === keyOf(NEVER))).toBe(false);
    expect(await jobChapters(rt2)).toEqual([]);
    expect(digests()[0]?.data).toMatchObject({ newChaptersFound: 0 });
    await dispose(rt2);

    // Boot 3 (F18): the same listing agrees with the seed and clears the marker.
    deliveries = [];
    const rt2b = await bootAndSweep(stub);
    expect(seedPending(NEVER)).toBe(0);
    expect(favorite(rt2b, NEVER).newChapterCount).toBe(0);
    expect(await jobChapters(rt2b)).toEqual([]);
    await dispose(rt2b);

    // Boot 4: the marker is gone for good — a new upstream chapter is new.
    stub.live.set(NEVER, 4);
    deliveries = [];
    const rt3 = await bootAndSweep(stub);
    await waitFor(() => favorite(rt3, NEVER).newChapterCount === 1);
    expect((await inbox(rt3)).filter((entry) => entry.mangaKey === keyOf(NEVER)).map((e) => e.chapterLink)).toEqual([
      chapter(NEVER, 4),
    ]);
    expect(await jobChapters(rt3)).toEqual([chapter(NEVER, 4)]);
    expect(digests()[0]?.data).toMatchObject({ newChaptersFound: 1 });
    expect(logs.filter((line) => line.includes('known-chapter seed')).length).toBeGreaterThan(0);
  });
});

describe('[upgrade-seed] marker scope (store + engine over the fixture and a fresh db)', (): void => {
  class ListInfo {
    public links: string[] = [];
    async getInfo(_moduleId: string, url: string): Promise<NormalizedInfo> {
      return {
        title: 't',
        altTitles: '',
        authors: '',
        artists: '',
        genres: '',
        status: 'Ongoing',
        summary: '',
        coverLink: '',
        url,
        link: url,
        chapterLinks: [...this.links],
        chapterNames: this.links.map((): string => ''),
        numChapter: this.links.length,
      };
    }
  }

  function openEngine(): { engine: FavoritesEngine; store: SqliteLibraryStore; info: ListInfo; queued: string[]; db: Database.Database } {
    const db = new Database(path.join(dataDir, 'app.db'));
    const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dataDir, 'library') });
    const info = new ListInfo();
    const queued: string[] = [];
    const engine = new FavoritesEngine({
      store,
      info,
      downloads: {
        createDownload: (input): { jobId: string } => {
          queued.push(input.chapterLink);
          return { jobId: String(queued.length) };
        },
      },
    });
    return { engine, store, info, queued, db };
  }

  it('a fresh 0.5 db never marks: an empty-list favorite created on 0.5 keeps reporting new chapters across reopen', async (): Promise<void> => {
    fs.rmSync(path.join(dataDir, 'app.db'));
    const first = openEngine();
    const row = first.engine.createFavorite({ moduleId: STUB_MODULE_ID, url: NEVER, autoDownload: true });
    first.db.close();
    const h = openEngine();
    expect(h.store.getFavorite(row.mangaKey)?.knownSeedPending).toBeUndefined();
    h.info.links = chapters(NEVER, 2);
    const result = await h.engine.checkFavorite(row.mangaKey);
    expect(result.newChapters).toHaveLength(2);
    expect(h.queued).toEqual(chapters(NEVER, 2));
    h.db.close();
  });

  it('the schema step marks exactly the empty-list rows, once; reopening never marks again', (): void => {
    const h = openEngine();
    expect(h.store.getFavorite(keyOf(NEVER))?.knownSeedPending).toBe(true);
    expect(h.store.getFavorite(keyOf(BADGE))).toMatchObject({ knownSeedPending: true, newChapterCount: 0 });
    expect(h.store.getFavorite(keyOf(AUTO))?.knownSeedPending).toBeUndefined();
    h.store.recordFavoriteCheck(keyOf(NEVER), { knownSeedPending: false });
    h.db.close();
    const again = openEngine();
    expect(again.store.getFavorite(keyOf(NEVER))?.knownSeedPending).toBeUndefined();
    expect(again.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBe(true);
    again.db.close();
  });

  it('an empty live list keeps the marker; a user edit does not clear it; a transfer carries it to the new key', async (): Promise<void> => {
    const h = openEngine();
    const empty = await h.engine.checkFavorite(keyOf(NEVER));
    expect(empty.newChapters).toEqual([]);
    expect(h.store.getFavorite(keyOf(NEVER))?.knownSeedPending).toBe(true);

    // whole-row write (PUT /api/favorites/:id goes through upsertFavorite)
    const row = h.store.getFavorite(keyOf(NEVER));
    h.store.upsertFavorite({ ...(row as NonNullable<typeof row>), title: 'renamed' });
    expect(h.store.getFavorite(keyOf(NEVER))?.knownSeedPending).toBe(true);

    const target = 'https://boot-gate.example/manga/moved';
    const moved = await h.engine.transferFavorite(keyOf(NEVER), {
      moduleId: STUB_MODULE_ID,
      url: target,
      clearDownloadedList: false,
    });
    expect(h.store.getFavorite(moved.mangaKey)?.knownSeedPending).toBe(true);
    h.info.links = chapters(target, 5);
    const seeded = await h.engine.checkFavorite(moved.mangaKey);
    expect(seeded.newChapters).toEqual([]);
    expect(h.queued).toEqual([]);
    expect(h.store.getFavorite(moved.mangaKey)?.knownSeedPending).toBeUndefined();
    h.info.links = chapters(target, 6);
    const next = await h.engine.checkFavorite(moved.mangaKey);
    expect(next.newChapters.map((c) => c.link)).toEqual([chapter(target, 6)]);
    expect(h.queued).toEqual([chapter(target, 6)]);
    h.db.close();
  });

  it('F17: a truncated first listing (shorter than the 0.4.x count) seeds what it has and KEEPS the marker; the full list then seeds the rest silently and clears it', async (): Promise<void> => {
    const h = openEngine();
    // BADGE was checked on 0.4.4 (3 chapters stored), its list is empty.
    expect(h.store.getFavorite(keyOf(BADGE))).toMatchObject({ knownSeedPending: true, currentChapter: 3 });
    h.info.links = chapters(BADGE, 1);
    const truncated = await h.engine.checkFavorite(keyOf(BADGE));
    expect(truncated.newChapters).toEqual([]);
    expect(storedList(BADGE)).toEqual(chapters(BADGE, 1));

    // the full list next: the 2 chapters the truncated page lacked are
    // NOT new (they used to flood the inbox here)
    h.info.links = chapters(BADGE, 3);
    const full = await h.engine.checkFavorite(keyOf(BADGE));
    expect(full.newChapters.map((c) => c.link)).toEqual([]);
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBeUndefined();
    expect(storedList(BADGE)).toEqual(chapters(BADGE, 3));
    expect(h.store.getFavorite(keyOf(BADGE))?.newChapterCount).toBe(0);

    h.info.links = chapters(BADGE, 4);
    const next = await h.engine.checkFavorite(keyOf(BADGE));
    expect(next.newChapters.map((c) => c.link)).toEqual([chapter(BADGE, 4)]);
    h.db.close();
  });

  it('F17/F18: the marker survives a short or empty listing, and a series that really shrank clears it after KNOWN_SEED_MAX_CHECKS checks (never pinned)', async (): Promise<void> => {
    const h = openEngine();
    h.info.links = chapters(BADGE, 2);
    await h.engine.checkFavorite(keyOf(BADGE));
    // F18: the bar (the 0.4.x count of 3) is never lowered while pending
    expect(h.store.getFavorite(keyOf(BADGE))).toMatchObject({ knownSeedPending: true, currentChapter: 3 });
    // an empty scrape in between neither clears the marker nor lowers the bar
    h.info.links = [];
    await h.engine.checkFavorite(keyOf(BADGE));
    expect(h.store.getFavorite(keyOf(BADGE))).toMatchObject({ knownSeedPending: true, currentChapter: 3, knownSeedChecks: 1 });
    h.info.links = chapters(BADGE, 2);
    for (let i = 2; i < KNOWN_SEED_MAX_CHECKS; i += 1) {
      await h.engine.checkFavorite(keyOf(BADGE));
      expect(h.store.getFavorite(keyOf(BADGE))).toMatchObject({ knownSeedPending: true, knownSeedChecks: i });
    }
    await h.engine.checkFavorite(keyOf(BADGE));
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBeUndefined();
    expect(h.store.getFavorite(keyOf(BADGE))?.currentChapter).toBe(2);
    h.info.links = chapters(BADGE, 3);
    const next = await h.engine.checkFavorite(keyOf(BADGE));
    expect(next.newChapters.map((c) => c.link)).toEqual([chapter(BADGE, 3)]);
    h.db.close();
  });
});

describe('[upgrade-seed] F18: the seed is applied by chapter identity, not a count (TLA+ FavoritesPipe FixSeedSet)', (): void => {
  class ListInfo {
    public links: string[] = [];
    async getInfo(_moduleId: string, url: string): Promise<NormalizedInfo> {
      return {
        title: 't', altTitles: '', authors: '', artists: '', genres: '', status: 'Ongoing', summary: '',
        coverLink: '', url, link: url,
        chapterLinks: [...this.links],
        chapterNames: this.links.map((): string => ''),
        numChapter: this.links.length,
      };
    }
  }
  function openEngine(): { engine: FavoritesEngine; store: SqliteLibraryStore; info: ListInfo; queued: string[]; db: Database.Database } {
    const db = new Database(path.join(dataDir, 'app.db'));
    const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dataDir, 'library') });
    const info = new ListInfo();
    const queued: string[] = [];
    const engine = new FavoritesEngine({
      store,
      info,
      downloads: {
        createDownload: (input): { jobId: string } => {
          queued.push(input.chapterLink);
          return { jobId: String(queued.length) };
        },
      },
    });
    return { engine, store, info, queued, db };
  }
  async function flooded(h: ReturnType<typeof openEngine>, links: string[]): Promise<string[]> {
    h.info.links = links;
    const result = await h.engine.checkFavorite(keyOf(BADGE));
    return result.newChapters.map((c) => c.link);
  }

  it('F18a: two identical truncated listings in a row do not clear the marker; the full list then floods nothing (model upgrade_seed_partial2)', async (): Promise<void> => {
    const h = openEngine();
    // BADGE: 3 chapters stored by 0.4.4, empty list
    expect(await flooded(h, chapters(BADGE, 1))).toEqual([]);
    expect(await flooded(h, chapters(BADGE, 1))).toEqual([]);
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBe(true);
    expect(await flooded(h, chapters(BADGE, 3))).toEqual([]);
    expect(h.queued).toEqual([]);
    h.db.close();
  });

  it('F18a: a missing-chapter check on a short listing does not lower the bar', async (): Promise<void> => {
    const h = openEngine();
    h.info.links = chapters(BADGE, 1);
    await h.engine.checkMissing(keyOf(BADGE));
    expect(h.store.getFavorite(keyOf(BADGE))?.currentChapter).toBe(3);
    expect(await flooded(h, chapters(BADGE, 1))).toEqual([]);
    expect(await flooded(h, chapters(BADGE, 1))).toEqual([]);
    expect(await flooded(h, chapters(BADGE, 3))).toEqual([]);
    expect(h.queued).toEqual([]);
    h.db.close();
  });

  it('F18b (order-free residual): a first listing that drops an old chapter while a new one appeared has the full count and clears; the dropped chapter is reported once, the backlog never', async (): Promise<void> => {
    const h = openEngine();
    expect(await flooded(h, chapters(BADGE, 4).slice(1))).toEqual([]);
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBeUndefined();
    // a set cannot tell the returning ch1 from a new chapter (FMD2's own test is a set difference)
    expect(await flooded(h, chapters(BADGE, 4))).toEqual([chapter(BADGE, 1)]);
    expect(h.queued).toEqual([]);
    h.db.close();
  });

  // growth over 10 checks after the seed, in every list order: each new
  // chapter is new from the check it appears in (BADGE: the unread ones
  // stay new, FMD2 badge semantics) and NEVER (auto-download) queues each
  // exactly once
  const orders: ReadonlyArray<readonly [string, (links: string[]) => string[]]> = [
    ['oldest-first', (links) => links],
    ['newest-first', (links) => [...links].reverse()],
    ['reordered at every check', (links) => {
      // deterministic shuffle that differs per length
      return [...links].sort((a, b) => ((a.length * 7 + links.length + a.charCodeAt(a.length - 1)) % 5) - ((b.length * 7 + links.length + b.charCodeAt(b.length - 1)) % 5) || a.localeCompare(b));
    }],
  ];
  for (const [label, order] of orders) {
    it(`B1: ${label} listing that gains chapters at every check (1 or 2 per check, 10 checks): each new chapter announced from its first check, downloaded exactly once`, async (): Promise<void> => {
      const h = openEngine();
      expect(await flooded(h, order(chapters(BADGE, 3)))).toEqual([]);
      const check = async (url: string, n: number): Promise<string[]> => {
        h.info.links = order(chapters(url, n));
        return (await h.engine.checkFavorite(keyOf(url))).newChapters.map((c) => c.link).sort();
      };
      let n = 3;
      for (let i = 0; i < 10; i += 1) {
        n += i % 3 === 2 ? 2 : 1;
        expect(await check(BADGE, n)).toEqual(chapters(BADGE, n).slice(3).sort());
      }
      expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBeUndefined();
      expect(await check(NEVER, 3)).toEqual([]);
      let m = 3;
      const expected: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        const before = m;
        m += i % 3 === 2 ? 2 : 1;
        const fresh = chapters(NEVER, m).slice(before);
        expected.push(...fresh);
        expect(await check(NEVER, m)).toEqual([...fresh].sort());
      }
      expect([...h.queued].sort()).toEqual([...expected].sort());
      expect(h.queued).toHaveLength(new Set(h.queued).size);
      h.db.close();
    });
  }

  it('a truncated first listing, newest-first: the full list then floods nothing', async (): Promise<void> => {
    const h = openEngine();
    expect(await flooded(h, [chapter(BADGE, 3)])).toEqual([]);
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBe(true);
    expect(await flooded(h, [...chapters(BADGE, 3)].reverse())).toEqual([]);
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBeUndefined();
    expect(await flooded(h, [...chapters(BADGE, 4)].reverse())).toEqual([chapter(BADGE, 4)]);
    h.db.close();
  });

  it('a series that shrank and keeps growing still clears within KNOWN_SEED_MAX_CHECKS checks; chapters after that are new', async (): Promise<void> => {
    const h = openEngine();
    // 0.4.x counted 3; the site now lists 1 chapter (others taken down) and grows by one per check
    const listing = (n: number): string[] => [chapter(BADGE, 1), ...chapters(BADGE, n).slice(3)];
    expect(await flooded(h, listing(3))).toEqual([]);
    let n = 3;
    for (let i = 1; i < KNOWN_SEED_MAX_CHECKS; i += 1) {
      n += 1;
      await flooded(h, listing(n));
    }
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBeUndefined();
    n += 1;
    expect(await flooded(h, listing(n))).toEqual([chapter(BADGE, n)]);
    h.db.close();
  });

  it('after the seed clears, a genuinely new chapter is new again', async (): Promise<void> => {
    const h = openEngine();
    expect(await flooded(h, chapters(BADGE, 3))).toEqual([]);
    expect(await flooded(h, chapters(BADGE, 3))).toEqual([]);
    expect(h.store.getFavorite(keyOf(BADGE))?.knownSeedPending).toBeUndefined();
    expect(await flooded(h, chapters(BADGE, 4))).toEqual([chapter(BADGE, 4)]);
    h.db.close();
  });
});

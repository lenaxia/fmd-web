/**
 * A-P1-1 (mobile/API dry run, story 55): following `nextCursor` on
 * GET /api/search must TERMINATE, never repeat a cursor and never
 * re-serve a row.
 *
 * Live shape (`q=one piece&limit=5`, 3 starter sites): 100 rows, only 59
 * unique, the cursor repeated at page 20 and Browse "Show more" reached
 * "Showing 260 of 159". The v2 walk kept a lane's scan start pinned at
 * its first DEFERRED row (a low-ranked "filter"-tier row the other
 * lanes kept outranking) and remembered the rows it emitted past that
 * start in a digest ledger capped at 2 × window width — once the walk
 * emitted more than the cap behind a pinned head, the oldest digests
 * fell out and those rows were served again, in a cycle.
 *
 * The fixtures below plant exactly that shape: each site leads with a
 * summary-only ("filter"-tier) match, followed by many title matches.
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CatalogEntry } from '@fmd/contract';
import { buildApp } from '../../src/api/app.js';
import {
  InMemoryFavoriteService,
  InMemoryJobService,
  InMemoryLibraryService,
  InMemoryModuleService,
  InMemorySettingsService,
} from '../../src/api/services.js';
import { InMemoryCatalogStore, FakeInfoService, TEST_VERSION, makeRegistration } from './helpers.js';
import { UnionSearchService, UnionWalkStore } from '../../src/api/search-service.js';

/** 24 site ids (32 hex each); the first three are the classic fixture. */
const SITES: readonly string[] = Array.from({ length: 24 }, (_, i) =>
  i < 3 ? (['a', 'b', 'c'][i] as string).repeat(32) : i.toString(16).padStart(2, '0').repeat(16),
);

function entry(link: string, title: string, chapters: number, summary = ''): CatalogEntry {
  return {
    link,
    title,
    alttitles: '',
    authors: 'A',
    artists: '',
    genres: 'Action',
    status: 'Ongoing',
    summary,
    numChapter: chapters,
    jdn: 2460000,
  };
}

/** Deterministic PRNG (mulberry32) — seeded fixtures, never Math.random. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One site's catalog: a summary-only match first (the pinned head),
 * then `n` rows with unique titles spread over every ladder tier.
 */
function siteEntries(site: number, n: number, seed: number): CatalogEntry[] {
  const next = rng(seed);
  const rows: CatalogEntry[] = [
    entry(`/s${String(site)}/head`, `Unrelated Head ${String(site)}`, 300, 'a one piece crossover'),
  ];
  const shapes = [
    (i: number): string => `One Piece ${String(i)}`,
    (i: number): string => `One Piece Party ${String(i)}`,
    (i: number): string => `Tales of One Piece ${String(i)}`,
    (i: number): string => `Someone Piece ${String(i)}`,
  ];
  for (let i = 0; i < n; i += 1) {
    const shape = shapes[Math.floor(next() * shapes.length)] as (i: number) => string;
    rows.push(entry(`/s${String(site)}/${String(i)}`, shape(i), Math.floor(next() * 500)));
  }
  return rows;
}

function buildHarness(catalogs: readonly CatalogEntry[][], store = new InMemoryCatalogStore()): FastifyInstance {
  catalogs.forEach((rows, i): void => {
    store.install(SITES[i] as string, rows);
  });
  const modules = new InMemoryModuleService(
    catalogs.map((_, i) => makeRegistration({ id: SITES[i] as string, name: `Site ${String(i)}` })),
    false,
    (id) => store.getMeta(id) !== undefined,
  );
  return buildApp(
    {
      modules,
      settings: new InMemorySettingsService(modules),
      catalogs: store,
      info: new FakeInfoService(SITES),
      jobs: new InMemoryJobService(),
      sync: {
        syncModules: async () => {
          throw new Error('not used');
        },
        syncCatalog: async () => {
          throw new Error('not used');
        },
        syncAllCatalogs: async () => [],
      },
      library: new InMemoryLibraryService(),
      favorites: new InMemoryFavoriteService(),
    },
    { version: TEST_VERSION },
  );
}

interface WalkRow {
  readonly site: string;
  readonly link: string;
}

interface Walk {
  readonly rows: WalkRow[];
  readonly maxCursorBytes: number;
  readonly cursors: string[];
  readonly pages: number;
  readonly ended: boolean;
}

async function walk(app: FastifyInstance, q: string, limit: number, maxPages: number): Promise<Walk> {
  const rows: WalkRow[] = [];
  const cursors: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const res = await app.inject({
      method: 'GET',
      url: `/api/search?q=${encodeURIComponent(q)}&limit=${String(limit)}${
        cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { entries: WalkRow[]; nextCursor?: string };
    rows.push(...body.entries.map((e): WalkRow => ({ site: e.site, link: e.link })));
    cursor = body.nextCursor;
    if (cursor !== undefined) {
      cursors.push(cursor);
    }
    pages += 1;
  } while (cursor !== undefined && pages < maxPages);
  const maxCursorBytes = Math.max(0, ...cursors.map((c) => Buffer.byteLength(c)));
  return { rows, cursors, pages, ended: cursor === undefined, maxCursorBytes };
}

function expectCompleteWalk(result: Walk, catalogs: readonly CatalogEntry[][], limit: number): void {
  const total = catalogs.reduce((n, rows) => n + rows.length, 0);
  expect(result.ended).toBe(true);
  // Strictly advancing: no cursor is ever issued twice.
  expect(new Set(result.cursors).size).toBe(result.cursors.length);
  // No duplicates, and every matching row is served exactly once.
  const keys = result.rows.map((r) => `${r.site}:${r.link}`);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.length).toBe(total);
  // The walk ends in the minimum number of full pages (a short or
  // empty last page at most).
  expect(result.pages).toBeLessThanOrEqual(Math.ceil(total / limit) + 1);
}

describe('GET /api/search — cursor walk contract (A-P1-1)', () => {
  it('a pinned low-ranked head never makes the walk re-serve rows (limit 5, the live repro)', async () => {
    const catalogs = [siteEntries(0, 60, 1), siteEntries(1, 40, 2), siteEntries(2, 30, 3)];
    const result = await walk(buildHarness(catalogs), 'one piece', 5, 200);
    expectCompleteWalk(result, catalogs, 5);
  });

  it('the UI page size (limit 20) walks to the end with no duplicates', async () => {
    const catalogs = [siteEntries(0, 120, 4), siteEntries(1, 90, 5), siteEntries(2, 70, 6)];
    const result = await walk(buildHarness(catalogs), 'one piece', 20, 200);
    expectCompleteWalk(result, catalogs, 20);
  });

  it('seeded catalogs: every walk terminates with each row exactly once', async () => {
    for (let seed = 10; seed < 30; seed += 1) {
      const next = rng(seed);
      const catalogs = [0, 1, 2].map((site) =>
        siteEntries(site, 5 + Math.floor(next() * 80), seed * 7 + site),
      );
      const limit = 1 + Math.floor(next() * 12);
      const result = await walk(buildHarness(catalogs), 'one piece', limit, 500);
      expectCompleteWalk(result, catalogs, limit);
    }
  });

  it('the cursor stays a few bytes however many catalogs take part (24 catalogs, limit 100 and 20)', async () => {
    // Review of PR #39: the inline v3 state was ~5 KB per catalog at
    // limit=100 — 4 catalogs crossed the 16 KiB cap (HTTP 431).
    const catalogs = SITES.map((_, site) => siteEntries(site, 150, 100 + site));
    for (const limit of [100, 20]) {
      const result = await walk(buildHarness(catalogs), 'one piece', limit, 1000);
      expectCompleteWalk(result, catalogs, limit);
      expect(result.maxCursorBytes).toBeLessThanOrEqual(32);
    }
  });
});

describe('GET /api/search — a cursor never outlives its catalogs (A-P1-1 review)', () => {
  async function page(app: FastifyInstance, cursor?: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/search?q=one%20piece&limit=5${cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    });
    return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
  }

  it('a catalog re-installed mid-walk answers the typed restart signal; the restarted walk serves every row once', async () => {
    const store = new InMemoryCatalogStore();
    const catalogs = [siteEntries(0, 40, 7), siteEntries(1, 30, 8), siteEntries(2, 20, 9)];
    const app = buildHarness(catalogs, store);
    let cursor: string | undefined;
    for (let i = 0; i < 3; i += 1) {
      const res = await page(app, cursor);
      expect(res.status).toBe(200);
      cursor = res.body['nextCursor'] as string;
    }
    // sync re-installs site 0 with 40 more matching rows
    const grown = [...(catalogs[0] as CatalogEntry[]), ...siteEntries(0, 40, 77).slice(1).map((e, i) => ({ ...e, link: `/s0/new-${String(i)}`, title: `${e.title} New` }))];
    store.install(SITES[0] as string, grown);
    const stale = await page(app, cursor);
    expect(stale.status).toBe(409);
    expect(stale.body['error']).toMatchObject({
      code: 'conflict',
      details: { reason: 'restart_search', cause: 'catalog_changed', siteId: SITES[0] },
    });
    const restarted = await walk(app, 'one piece', 5, 500);
    expectCompleteWalk(restarted, [grown, catalogs[1] as CatalogEntry[], catalogs[2] as CatalogEntry[]], 5);
  });

  it('an unrelated catalog installed mid-walk joins from its first row (no restart, nothing twice)', async () => {
    const store = new InMemoryCatalogStore();
    const catalogs = [siteEntries(0, 30, 3), siteEntries(1, 30, 4)];
    const app = buildHarness([...catalogs, []], store);
    const first = await page(app);
    store.install(SITES[2] as string, siteEntries(2, 12, 5));
    const rows = (first.body['entries'] as WalkRow[]).map((e) => `${e.site}:${e.link}`);
    let cursor = first.body['nextCursor'] as string | undefined;
    while (cursor !== undefined) {
      const res = await page(app, cursor);
      expect(res.status).toBe(200);
      rows.push(...(res.body['entries'] as WalkRow[]).map((e) => `${e.site}:${e.link}`));
      cursor = res.body['nextCursor'] as string | undefined;
    }
    expect(new Set(rows).size).toBe(rows.length);
    expect(rows.length).toBe(31 + 31 + 13);
  });

  it('an expired or evicted walk position is the restart signal, never a wrong page', async () => {
    let now = 0;
    const store = new InMemoryCatalogStore();
    store.install(SITES[0] as string, siteEntries(0, 30, 11));
    const modules = new InMemoryModuleService([makeRegistration({ id: SITES[0] as string, name: 'Site 0' })], false, (id) =>
      store.getMeta(id) !== undefined,
    );
    const walks = new UnionWalkStore({ ttlMs: 1000, maxEntries: 2, now: () => now });
    const service = new UnionSearchService(modules, store, walks);
    const first = await service.search({ q: 'one piece', limit: 5 });
    now = 1001;
    await expect(service.search({ q: 'one piece', limit: 5, cursor: first.nextCursor as string })).rejects.toMatchObject({
      status: 409,
      details: { reason: 'restart_search', cause: 'cursor_expired' },
    });
    // eviction: three live positions in a 2-entry store drop the oldest
    const a = await service.search({ q: 'one piece', limit: 5 });
    const b = await service.search({ q: 'one piece', limit: 5, cursor: a.nextCursor as string });
    await service.search({ q: 'one piece', limit: 5, cursor: b.nextCursor as string });
    expect(walks.size).toBe(2);
    await expect(service.search({ q: 'one piece', limit: 5, cursor: a.nextCursor as string })).rejects.toMatchObject({
      status: 409,
    });
    // the same position is the same cursor (deterministic bytes)
    const again = await service.search({ q: 'one piece', limit: 5, cursor: b.nextCursor as string });
    expect(again.entries.map((e) => e.link)).toEqual(
      (await service.search({ q: 'one piece', limit: 5, cursor: b.nextCursor as string })).entries.map((e) => e.link),
    );
  });

  it('pre-0.7 inline cursors are a typed 400 (start again)', async () => {
    const app = buildHarness([siteEntries(0, 10, 1)]);
    const v3 = Buffer.from(JSON.stringify({ v: 3, k: 'x', s: [] }), 'utf8').toString('base64url');
    const res = await page(app, v3);
    expect(res.status).toBe(400);
    expect((res.body['error'] as { message: string }).message).toContain('cursor predates');
  });
});

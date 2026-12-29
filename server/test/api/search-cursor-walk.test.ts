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

const SITES = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)] as const;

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

function buildHarness(catalogs: readonly CatalogEntry[][]): FastifyInstance {
  const store = new InMemoryCatalogStore();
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
      info: new FakeInfoService([...SITES]),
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
  return { rows, cursors, pages, ended: cursor === undefined };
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
});

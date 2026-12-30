/**
 * Story 59 (PR #39 review follow-up): the all-sites search walk must
 * not slow down as it goes. The reviewer's walk over 24 catalogs went
 * from 104 ms to 258 ms per page over 900 pages (`q=the&limit=100`): each
 * lane read its window with `page: n`, which the store served with
 * `LIMIT ? OFFSET ?` — page n sorted and skipped n × K rows.
 *
 * The lanes now read from an ANCHOR — a position plus the store's own
 * `nextCursor` for it, kept in the server-side walk state — and the
 * store's cursor is a keyset seek (on story 56's relevance stream, the
 * last row's ladder key). Since story 56 the walk reads that stream
 * through a cached sorted order, so the walk-level timing below already
 * holds on main while the cache holds; the store-level benchmark
 * (catalog-store-keyset.test.ts) is the depth test that fails on main,
 * and the no-`page`-read assertion here fails on main. Pinned here:
 *
 * - on a REAL SQLite catalog of 100,050 rows, page 2,000 of the walk
 *   costs at most 2× page 1, and the walk serves every row exactly once
 *   and ends (no duplicate, no gap);
 * - the walk never asks a store for a `page` (offset) read: every read
 *   after a lane's first one resumes from a store cursor;
 * - the cursor stays the fixed-size `w1.` id, and a re-installed
 *   catalog is still the typed 409 `restart_search`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CatalogEntry, CatalogSearchQuery, CatalogStore } from '@fmd/contract';
import { InMemoryModuleService } from '../../src/api/services.js';
import { ApiError } from '../../src/api/errors.js';
import { UnionSearchService, type UnionSearchPage } from '../../src/api/search-service.js';
import { CatalogFileStore, fileSha256 } from '../../src/sync/db/catalog-store.js';
import { createCatalogDb, type FixtureRow } from '../sync/db/fixtures.js';
import { InMemoryCatalogStore, makeRegistration } from './helpers.js';

const SITE_A = 'a1'.repeat(16);
const SITE_B = 'b2'.repeat(16);

const LIMIT = 50;
const DEEP_PAGE = 2000;
const ROWS: number = DEEP_PAGE * LIMIT + LIMIT;

function median(values: readonly number[]): number {
  const sorted: number[] = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

function modulesFor(store: CatalogStore, ids: readonly string[]): InMemoryModuleService {
  return new InMemoryModuleService(
    ids.map((id, i) => makeRegistration({ id, name: `Site ${String(i)}` })),
    false,
    (id) => store.getMeta(id) !== undefined,
  );
}

describe('all-sites search walk: keyset reads (story 59)', () => {
  let tmp: string;
  let store: CatalogFileStore;

  beforeAll(() => {
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    tmp = fs.mkdtempSync('/tmp/opencode/walk-keyset-');
    const rows: FixtureRow[] = [];
    for (let i = 0; i < ROWS; i += 1) {
      rows.push({
        link: `/w/${String(i)}`,
        // Unique families: no sibling suppression, so the walk must serve
        // exactly ROWS rows.
        title: `Walk Series ${String(i)}`,
        genres: 'Action',
        status: 'Ongoing',
        summary: 'A long walk through a large catalog, one page at a time. '.repeat(4),
        numchapter: i % 400,
        jdn: 2460000 + (i % 30),
      });
    }
    const file: string = path.join(tmp, 'catalogs', `${SITE_A}.db`);
    createCatalogDb(file, rows);
    store = new CatalogFileStore({ dataDir: tmp });
    store.writeInstallReceipt(SITE_A, fileSha256(file), '2026-12-30T00:00:00Z');
    store.search(SITE_A, { status: 'Ongoing', limit: 1 });
  }, 180_000);

  afterAll(() => {
    store.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it(`page ${String(DEEP_PAGE)} of a ${String(ROWS)}-row walk costs at most 2× page 1; every row once, then the end`, async () => {
    const service = new UnionSearchService(modulesFor(store, [SITE_A]), store);
    const times: number[] = [];
    const seen = new Set<string>();
    let duplicates = 0;
    let cursor: string | undefined;
    let pages = 0;
    do {
      const started: bigint = process.hrtime.bigint();
      const page: UnionSearchPage = await service.search({
        status: 'Ongoing',
        limit: LIMIT,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
      for (const entry of page.entries) {
        if (seen.has(entry.link)) {
          duplicates += 1;
        }
        seen.add(entry.link);
      }
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        expect(cursor).toMatch(/^w1\.[A-Za-z0-9_-]{22}$/);
      }
      pages += 1;
      // Fail fast on a slowing walk (the OFFSET store reaches 2× long
      // before page 2,000 — no need to sit through the whole walk).
      if (pages % 100 === 0 && pages >= 200) {
        const early: number = median(times.slice(1, 21));
        const recent: number = median(times.slice(-20));
        expect(recent, `page ${String(pages)}`).toBeLessThanOrEqual(2 * Math.max(early, 1));
      }
      expect(pages).toBeLessThanOrEqual(Math.ceil(ROWS / LIMIT) + 1);
    } while (cursor !== undefined);

    expect(duplicates).toBe(0);
    expect(seen.size).toBe(ROWS);
    expect(pages).toBe(Math.ceil(ROWS / LIMIT));
    // Page 1 vs page 2,000: medians of a page's neighbourhood (pages
    // 2–21 against 1981–2000 — page 1 alone also pays the first count).
    const first: number = median(times.slice(1, 21));
    const deep: number = median(times.slice(DEEP_PAGE - 20, DEEP_PAGE));
    console.log(
      `[keyset] union walk: ${String(pages)} pages, page 1 ${(times[0] as number).toFixed(2)} ms, pages 2-21 ${first.toFixed(2)} ms, pages 1981-2000 ${deep.toFixed(2)} ms (×${(deep / first).toFixed(2)})`,
    );
    expect(deep).toBeLessThanOrEqual(2 * Math.max(first, 1));
  }, 300_000);
});

/** Records every store search the walk issues. */
class RecordingStore implements CatalogStore {
  public readonly calls: { readonly site: string; readonly query: CatalogSearchQuery }[] = [];
  public constructor(public readonly inner: InMemoryCatalogStore) {}
  getMeta(catalogId: string) {
    return this.inner.getMeta(catalogId);
  }
  latest(catalogId: string, query?: { page?: number; limit?: number }) {
    return this.inner.latest(catalogId, query);
  }
  byTitle(catalogId: string, query?: { page?: number; limit?: number }) {
    return this.inner.byTitle(catalogId, query);
  }
  search(catalogId: string, query: CatalogSearchQuery) {
    this.calls.push({ site: catalogId, query });
    return this.inner.search(catalogId, query);
  }
}

function entries(prefix: string, n: number): CatalogEntry[] {
  return Array.from({ length: n }, (_, i): CatalogEntry => ({
    link: `/${prefix}/${String(i)}`,
    title: `Saga ${prefix} ${String(i).padStart(4, '0')}`,
    alttitles: '',
    authors: '',
    artists: '',
    genres: 'Action',
    status: 'Ongoing',
    summary: '',
    numChapter: (i * 37) % 101,
    jdn: 2460000,
  }));
}

describe('all-sites search walk: store reads resume from cursors (story 59)', () => {
  it('no store read is a page (offset) read; every read after a lane’s first carries a cursor', async () => {
    const inner = new InMemoryCatalogStore();
    inner.install(SITE_A, entries('a', 700));
    inner.install(SITE_B, entries('b', 450));
    const store = new RecordingStore(inner);
    const service = new UnionSearchService(modulesFor(store, [SITE_A, SITE_B]), store);
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.search({ q: 'saga', limit: 7, ...(cursor !== undefined ? { cursor } : {}) });
      for (const entry of page.entries) {
        expect(seen.has(`${entry.site}${entry.link}`)).toBe(false);
        seen.add(`${entry.site}${entry.link}`);
      }
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== undefined && pages < 1000);
    expect(cursor).toBeUndefined();
    expect(seen.size).toBe(1150);

    expect(store.calls.filter((c) => c.query.page !== undefined)).toEqual([]);
    for (const site of [SITE_A, SITE_B]) {
      const reads = store.calls.filter((c) => c.site === site);
      const fromStart = reads.filter((c) => c.query.cursor === undefined);
      // Only reads of a lane's FIRST window go without a cursor (while a
      // deferred head row keeps its scan start below the first page end).
      expect(fromStart.length).toBeLessThanOrEqual(10);
      expect(reads.length - fromStart.length).toBeGreaterThan(50);
    }
  });

  it('a catalog re-installed mid-walk is still the typed 409 restart_search', async () => {
    const inner = new InMemoryCatalogStore();
    inner.install(SITE_A, entries('a', 300));
    const store = new RecordingStore(inner);
    const service = new UnionSearchService(modulesFor(store, [SITE_A]), store);
    const first = await service.search({ q: 'saga', limit: 10 });
    const second = await service.search({ q: 'saga', limit: 10, cursor: first.nextCursor as string });
    inner.install(SITE_A, entries('a', 340));
    const err: unknown = await service
      .search({ q: 'saga', limit: 10, cursor: second.nextCursor as string })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).details).toMatchObject({ reason: 'restart_search', cause: 'catalog_changed' });
  });
});

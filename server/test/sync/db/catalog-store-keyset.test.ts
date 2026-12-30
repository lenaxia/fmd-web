/**
 * Story 59 (PR #39 review follow-up): the search walk's per-page cost
 * must not grow with depth. The store paged with `LIMIT ? OFFSET ?`, so
 * page N sorted and materialized N × limit rows only to throw them away:
 * the reviewer's all-sites walk went from 104 ms to 258 ms per page over
 * 900 pages, and a 3,400-page walk took more than an hour.
 *
 * The store now seeks: its cursor carries the stable order key of the
 * page's last row — (bm25 rank, rowid) with a query, (sk, ord) without
 * one (`sk` the jdn-DESC key, `ord` the rowid, indexed together) — and
 * the next page starts strictly after it. Pinned here on a REAL SQLite catalog of
 * 100,050 rows:
 *
 * - page 2,000 costs at most 2× page 1, on the FTS path and on the
 *   filter-only path (on the OFFSET store page 2,000 costs 2.6× / 5.3×
 *   page 1), and on story 56's relevance stream, whose cursor now carries
 *   the last row's ladder key (plus a verified position hint; without
 *   it the key is binary-searched in the sorted stream, so a cursor
 *   resumes at the same row after the cache re-sorted);
 * - a cursor walk serves every row exactly once, in the order a single
 *   unpaged query returns (no duplicate, no gap — rank ties included);
 * - the filter-only seek is an index range search (entry_latest), and a
 *   sidecar built before that index is rebuilt with it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CatalogPage, CatalogSearchQuery } from '@fmd/contract';
import { CatalogFileStore } from '../../../src/sync/db/catalog-store.js';
import { createCatalogDb, fixtureId, type FixtureRow } from './fixtures.js';

const ID: string = fixtureId('keyset-paging');
const SMALL: string = fixtureId('keyset-small');

const LIMIT = 50;
const DEEP_PAGE = 2000;
/** Page 2,000 must be full, and there must be a page after it. */
const ROWS: number = DEEP_PAGE * LIMIT + LIMIT;

const WORDS: readonly string[] = ['sky', 'river', 'stone', 'fire', 'moon', 'hero', 'storm', 'blade'];

/** Catalog-shaped rows: unique titles, realistic summaries, few distinct
 * lengths (so bm25 ties are common and the rowid tiebreak matters). */
function fixtureRows(n: number, prefix: string): FixtureRow[] {
  const rows: FixtureRow[] = [];
  for (let i = 0; i < n; i += 1) {
    const word: string = WORDS[i % WORDS.length] as string;
    rows.push({
      link: `/${prefix}/${String(i)}`,
      title: `Keyset Tale ${word} ${String(i)}`,
      genres: 'Action, Fantasy',
      status: 'Ongoing',
      summary: `The tale of the ${word} and the long road home. `.repeat(2 + (i % 6)),
      numchapter: i % 300,
      // Many rows share a day: the jdn tiebreak (rowid) is exercised.
      jdn: 2460000 + (i % 40),
    });
  }
  return rows;
}

function median(values: readonly number[]): number {
  const sorted: number[] = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

/** Median wall time (ms) of `samples` batches of `batch` calls. */
function timeIt(fn: () => unknown, samples: number, batch: number): number {
  const times: number[] = [];
  for (let s = 0; s < samples; s += 1) {
    const start: bigint = process.hrtime.bigint();
    for (let b = 0; b < batch; b += 1) {
      fn();
    }
    times.push(Number(process.hrtime.bigint() - start) / 1e6 / batch);
  }
  return median(times);
}

describe('catalog store search: keyset paging (story 59)', () => {
  let tmp: string;
  let store: CatalogFileStore;

  beforeAll(() => {
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    tmp = fs.mkdtempSync('/tmp/opencode/keyset-');
    createCatalogDb(path.join(tmp, 'catalogs', `${ID}.db`), fixtureRows(ROWS, 'm'));
    createCatalogDb(path.join(tmp, 'catalogs', `${SMALL}.db`), fixtureRows(3001, 's'));
    store = new CatalogFileStore({ dataDir: tmp });
    // Build both sidecars outside the timed sections.
    store.search(ID, { query: 'tale', limit: 1 });
    store.search(SMALL, { query: 'tale', limit: 1 });
  }, 180_000);

  afterAll(() => {
    store.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** The cursor that resumes at page `page` (1-based) of `limit` rows —
   * the next cursor of the one-row page just before it. */
  function cursorForPage(query: CatalogSearchQuery, page: number, limit: number): string {
    const before: CatalogPage = store.search(ID, { ...query, limit: 1, page: (page - 1) * limit });
    expect(before.nextCursor).toBeDefined();
    return before.nextCursor as string;
  }

  for (const [label, query, samples, batch] of [
    ['FTS query (rank order)', { query: 'tale' }, 7, 3],
    ['filter-only (jdn order)', { status: 'Ongoing' }, 7, 30],
    ['relevance stream (story 56 ladder)', { query: 'tale', order: 'relevance' }, 7, 30],
  ] as const) {
    it(`${label}: page ${String(DEEP_PAGE)} costs at most 2× page 1`, () => {
      const deepCursor: string = cursorForPage(query, DEEP_PAGE, LIMIT);
      const first = (): CatalogPage => store.search(ID, { ...query, limit: LIMIT });
      const deep = (): CatalogPage => store.search(ID, { ...query, limit: LIMIT, cursor: deepCursor });

      // The deep cursor really lands on page 2,000 and pages on from it.
      const deepPage: CatalogPage = deep();
      expect(deepPage.entries).toHaveLength(LIMIT);
      expect(deepPage.nextCursor).toBeDefined();
      const offsetPage: CatalogPage = store.search(ID, { ...query, limit: LIMIT, page: DEEP_PAGE });
      expect(deepPage.entries.map((e) => e.link)).toEqual(offsetPage.entries.map((e) => e.link));

      // Warm both paths, then interleave the measurements.
      first();
      deep();
      const page1: number = timeIt(first, samples, batch);
      const page2000: number = timeIt(deep, samples, batch);
      const page1Again: number = timeIt(first, samples, batch);
      const baseline: number = Math.max(page1, page1Again);
      console.log(
        `[keyset] ${label}: page 1 ${page1.toFixed(2)} ms / ${page1Again.toFixed(2)} ms, page ${String(DEEP_PAGE)} ${page2000.toFixed(2)} ms (×${(page2000 / baseline).toFixed(2)})`,
      );
      expect(page2000).toBeLessThanOrEqual(2 * baseline);
    }, 180_000);
  }

  for (const [label, query] of [
    ['FTS query (rank ties)', { query: 'tale' }],
    ['filter-only (jdn ties)', { status: 'Ongoing' }],
    ['relevance stream (ladder ties)', { query: 'tale', order: 'relevance' }],
  ] as const) {
    it(`${label}: a cursor walk serves every row once, in the unpaged order`, () => {
      // Reference order: ONE unpaged read (no cursor, no offset).
      const reference: string[] = [];
      for (let page = 1; ; page += 1) {
        const p: CatalogPage = store.search(SMALL, { ...query, limit: 200, page });
        reference.push(...p.entries.map((e) => e.link));
        if (p.nextCursor === undefined) {
          break;
        }
      }
      expect(reference).toHaveLength(3001);

      const walked: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const p: CatalogPage = store.search(SMALL, {
          ...query,
          limit: 37,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        walked.push(...p.entries.map((e) => e.link));
        cursor = p.nextCursor;
        pages += 1;
        expect(pages).toBeLessThanOrEqual(Math.ceil(3001 / 37));
      } while (cursor !== undefined);
      expect(new Set(walked).size).toBe(walked.length);
      expect(walked).toEqual(reference);
    }, 60_000);
  }

  it('a relevance cursor resumes at the same row after the sorted stream was evicted', () => {
    const query: CatalogSearchQuery = { query: 'tale', order: 'relevance', limit: 40 };
    const p1: CatalogPage = store.search(SMALL, query);
    const p2: CatalogPage = store.search(SMALL, { ...query, cursor: p1.nextCursor as string });
    // A fresh store has no cached order: it re-sorts, then seeks by key.
    const fresh = new CatalogFileStore({ dataDir: tmp });
    try {
      const again: CatalogPage = fresh.search(SMALL, { ...query, cursor: p1.nextCursor as string });
      expect(again.entries.map((e) => e.link)).toEqual(p2.entries.map((e) => e.link));
      expect(again.nextCursor).toBe(p2.nextCursor);
    } finally {
      fresh.closeAll();
    }
    // Without its position hint (or with a stale one) the cursor still
    // resumes at the same row: the ladder key is binary-searched.
    for (const p of [undefined, 0, 999_999]) {
      const payload = JSON.parse(Buffer.from(p1.nextCursor as string, 'base64url').toString('utf8')) as {
        p?: number;
      };
      if (p === undefined) {
        delete payload.p;
      } else {
        payload.p = p;
      }
      const cursor: string = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const searched: CatalogPage = store.search(SMALL, { ...query, cursor });
      expect(searched.entries.map((e) => e.link)).toEqual(p2.entries.map((e) => e.link));
    }
    // The ladder cursor is bound to the relevance stream: the default
    // (bm25) order refuses it, and vice versa.
    expect(() => store.search(SMALL, { query: 'tale', limit: 40, cursor: p1.nextCursor as string })).toThrow(
      /cursor does not match/,
    );
  });

  it('a cursor still refuses another query', () => {
    const p: CatalogPage = store.search(SMALL, { query: 'tale', limit: 10 });
    expect(() => store.search(SMALL, { query: 'river', limit: 10, cursor: p.nextCursor as string })).toThrow(
      /cursor does not match/,
    );
    const f: CatalogPage = store.search(SMALL, { status: 'Ongoing', limit: 10 });
    expect(() => store.search(SMALL, { query: 'tale', limit: 10, cursor: f.nextCursor as string })).toThrow(
      /cursor does not match/,
    );
  });

  it('a pre-keyset offset cursor ({o}) still resumes at its offset', () => {
    const legacy: string = Buffer.from(JSON.stringify({ q: '', o: 40, st: 'Ongoing' }), 'utf8').toString(
      'base64url',
    );
    const resumed: CatalogPage = store.search(SMALL, { status: 'Ongoing', limit: 10, cursor: legacy });
    const byPage: CatalogPage = store.search(SMALL, { status: 'Ongoing', limit: 10, page: 5 });
    expect(resumed.entries.map((e) => e.link)).toEqual(byPage.entries.map((e) => e.link));
  });

  it('the filter-only seek is an index range search on entry_latest', () => {
    const db = new Database(path.join(tmp, 'fts', `${SMALL}.db`), { readonly: true });
    try {
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT e.rowid FROM entry e WHERE (e."sk", e."ord") > (?, ?)
           ORDER BY e."sk", e."ord" LIMIT 10`,
        )
        .all(0, 0) as { detail: string }[];
      expect(plan.map((row) => row.detail).join(' | ')).toMatch(/SEARCH e USING INDEX entry_latest \(\(sk,ord\)>\(\?,\?\)\)/);
    } finally {
      db.close();
    }
  });

  it('a sidecar built before the seek index is rebuilt with it (schema migration)', () => {
    const id: string = fixtureId('keyset-legacy');
    createCatalogDb(path.join(tmp, 'catalogs', `${id}.db`), fixtureRows(30, 'l'));
    const first = new CatalogFileStore({ dataDir: tmp });
    first.search(id, { query: 'tale', limit: 5 });
    first.closeAll();
    // Rewrite the sidecar to the pre-story-59 shape: no sk, no index,
    // no schema marker — what an existing install has on disk.
    const sidecar: string = path.join(tmp, 'fts', `${id}.db`);
    const db = new Database(sidecar);
    db.exec(`DROP INDEX IF EXISTS entry_latest; DELETE FROM meta WHERE key = 'schema'`);
    db.close();

    const second = new CatalogFileStore({ dataDir: tmp });
    try {
      const page: CatalogPage = second.search(id, { status: 'Ongoing', limit: 50 });
      expect(page.entries).toHaveLength(30);
      const check = new Database(sidecar, { readonly: true });
      try {
        const index = check
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'entry_latest'`)
          .get();
        expect(index).toBeDefined();
        const schema = check.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get() as
          | { value: string }
          | undefined;
        expect(schema?.value).toBe('2');
      } finally {
        check.close();
      }
    } finally {
      second.closeAll();
    }
  });
});

/**
 * Story 56: the catalog store's RELEVANCE stream (`order: 'relevance'`)
 * over a REAL SQLite catalog + FTS sidecar — the order the all-sites
 * union merges by (search-ranking.ts compareRankedEntries), page after
 * page, with the default FTS rank order untouched.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CatalogFileStore } from '../../../src/sync/db/catalog-store.js';
import { compareRankedEntries, titleMatchTier } from '../../../src/api/search-ranking.js';
import { createCatalogDb, fixtureId, type FixtureRow } from './fixtures.js';

const ID: string = fixtureId('relevance-order');

const ROWS: readonly FixtureRow[] = [
  // Summary-only matches (filter tier) — FTS bm25 can rank these first.
  { link: '/m/a1', title: 'Admiral of the Seas', summary: 'one piece one piece one piece of treasure', numchapter: 300, jdn: 1 },
  { link: '/m/a2', title: 'Ballad of Rust', summary: 'one piece at a time', numchapter: 20, jdn: 1 },
  // Title tiers.
  { link: '/m/op', title: 'One Piece', summary: 'pirates', numchapter: 1175, jdn: 1 },
  { link: '/m/op-dup', title: 'ONE PIECE!', summary: 'mirror row', numchapter: 2, jdn: 1 },
  { link: '/m/op-rec', title: 'One Piece: Pirate Recipes', summary: 'cooking', numchapter: 12, jdn: 1 },
  { link: '/m/op-upd', title: 'One Piece Party', summary: 'spin-off', status: 'Updating', numchapter: 40, jdn: 1 },
  { link: '/m/wanted', title: 'Wanted One Piece', summary: 'bounty', numchapter: 3, jdn: 1 },
  { link: '/m/zero', title: 'Zero One Piece', summary: 'empty', numchapter: 0, jdn: 1 },
];

describe('catalog store: the relevance stream (real SQL)', () => {
  let tmp: string;
  let store: CatalogFileStore;

  beforeEach(() => {
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    tmp = fs.mkdtempSync('/tmp/opencode/relevance-');
    createCatalogDb(path.join(tmp, 'catalogs', `${ID}.db`), ROWS);
    store = new CatalogFileStore({ dataDir: tmp });
  });

  afterEach(() => {
    store.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("order: 'relevance' streams in the union's ladder order, across pages", () => {
    const links: string[] = [];
    for (let page = 1; page <= 4; page += 1) {
      const result = store.search(ID, { query: 'one piece', order: 'relevance', limit: 3, page });
      expect(result.total).toBe(ROWS.length);
      links.push(...result.entries.map((e) => e.link));
    }
    expect(links).toEqual([
      // exact (healthy, chapters DESC): the series, then its mirror row
      '/m/op',
      '/m/op-dup',
      // prefix: healthy first, then the de-prioritized 'Updating' row
      '/m/op-rec',
      '/m/op-upd',
      // word-boundary: healthy, then the zero-chapter row
      '/m/wanted',
      '/m/zero',
      // filter (summary-only): chapters DESC
      '/m/a1',
      '/m/a2',
    ]);
  });

  it('agrees with compareRankedEntries row for row (the merge precondition)', () => {
    const all = store.search(ID, { query: 'one piece', order: 'relevance', limit: 50 }).entries;
    const ranked = all.map((e) => ({ ...e, site: '', siteName: '', tier: titleMatchTier('one piece', e.title) }));
    const resorted = [...ranked].sort(compareRankedEntries);
    expect(ranked.map((r) => r.link)).toEqual(resorted.map((r) => r.link));
  });

  it('a relevance cursor walks the same order and is bound to it', () => {
    const first = store.search(ID, { query: 'one piece', order: 'relevance', limit: 4 });
    expect(first.nextCursor).toBeDefined();
    const second = store.search(ID, { query: 'one piece', order: 'relevance', limit: 4, cursor: first.nextCursor as string });
    expect(second.entries.map((e) => e.link)).toEqual(['/m/wanted', '/m/zero', '/m/a1', '/m/a2']);
    expect(second.nextCursor).toBeUndefined();
    // The default-order walk cannot resume a relevance cursor (and back).
    expect(() => store.search(ID, { query: 'one piece', limit: 4, cursor: first.nextCursor as string })).toThrow(/cursor/);
  });

  it('the default order is unchanged (FTS rank), same row set', () => {
    const ranked = store.search(ID, { query: 'one piece', limit: 50 }).entries.map((e) => e.link);
    const relevance = store.search(ID, { query: 'one piece', order: 'relevance', limit: 50 }).entries.map((e) => e.link);
    expect([...ranked].sort()).toEqual([...relevance].sort());
  });

  it('row filters compose with the relevance order', () => {
    const page = store.search(ID, { query: 'one piece', status: 'Updating', order: 'relevance', limit: 50 });
    expect(page.entries.map((e) => e.link)).toEqual(['/m/op-upd']);
    expect(page.total).toBe(1);
  });
});

/**
 * Story 56 (mobile/API lens P2-11): the all-sites union's pages are in
 * relevance order ACROSS pages, not just within each page.
 *
 * The lens walked `q=one piece&limit=5` and met MangaKatana's exact
 * title "One Piece" first on page 7, after filter-tier rows from the
 * other sites: each site streamed in its own store order (FTS rank), the
 * union ranked only the per-site windows it had read, so a better row
 * deeper in one site's stream surfaced pages later.
 *
 * The defined order (docs/API.md "All-sites search"): the ranking
 * ladder — tier (exact → prefix → word → substring → filter), healthy
 * before de-prioritized, chapter count DESC, site name, site id,
 * canonical title, link — over the WHOLE walk: concatenating every page
 * gives a non-decreasing sequence under that comparator. Two parts make
 * it true: each site streams in the ladder order (`order: 'relevance'`
 * on the catalog store), and the union emits a row only when no row a
 * site has not served yet could outrank it (the merge frontier).
 *
 * The store here serves TITLE order by default (it disagrees with the
 * ladder, as FTS rank does) and the ladder order when asked.
 */
import { describe, expect, it } from 'vitest';
import type { CatalogEntry } from '@fmd/contract';
import type { RegistrationRecord } from '../../src/engine/registry/capabilities.js';
import { buildApp } from '../../src/api/app.js';
import {
  InMemoryFavoriteService,
  InMemoryJobService,
  InMemoryLibraryService,
  InMemoryModuleService,
  InMemorySettingsService,
} from '../../src/api/services.js';
import { compareRankedEntries, type MatchTier } from '../../src/api/search-ranking.js';
import { InMemoryCatalogStore, FakeInfoService, TEST_VERSION, makeRegistration } from './helpers.js';

const KATANA = '6'.repeat(32);
const KAKALOT = '7'.repeat(32);
const NATO = '8'.repeat(32);
const NAMES: Record<string, string> = { [KATANA]: 'MangaKatana', [KAKALOT]: 'MangaKakalot', [NATO]: 'MangaNato' };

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

/** Filter-tier rows (summary-only matches) whose titles sort BEFORE "One Piece". */
function summaryOnly(prefix: string, n: number): CatalogEntry[] {
  return Array.from({ length: n }, (_, i): CatalogEntry =>
    entry(`/${prefix}/${String(i)}`, `A ${prefix} story ${String(i).padStart(2, '0')}`, 10 + i, 'a one piece of the puzzle'),
  );
}

function buildHarness(): ReturnType<typeof buildApp> {
  const catalogs = new InMemoryCatalogStore();
  // MangaKatana: 30 summary-only matches ahead of the exact title in
  // its default (title) stream, then the series itself and a prefix hit.
  catalogs.install(KATANA, [
    ...summaryOnly('katana', 30),
    entry('/manga/one-piece.49', 'One Piece', 1175),
    entry('/manga/one-piece-recipes', 'One Piece: Pirate Recipes', 12),
  ]);
  catalogs.install(KAKALOT, [...summaryOnly('kakalot', 12), entry('/kk/one-piece-party', 'One Piece Party', 40)]);
  catalogs.install(NATO, [...summaryOnly('nato', 12), entry('/mn/wanted', 'Wanted One Piece', 3)]);
  const registrations: RegistrationRecord[] = [KATANA, KAKALOT, NATO].map(
    (id): RegistrationRecord => makeRegistration({ id, name: NAMES[id] ?? id }),
  );
  const modules = new InMemoryModuleService(registrations, false, (id) => catalogs.getMeta(id) !== undefined);
  return buildApp(
    {
      modules,
      settings: new InMemorySettingsService(modules),
      catalogs,
      info: new FakeInfoService([KATANA, KAKALOT, NATO]),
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

interface WireRow {
  readonly title: string;
  readonly link: string;
  readonly site: string;
  readonly siteName: string;
  readonly status: string;
  readonly numChapter: number;
  readonly relevance: { readonly tier: MatchTier };
}

async function walk(limit: number): Promise<{ pages: WireRow[][]; rows: WireRow[] }> {
  const app = buildHarness();
  const pages: WireRow[][] = [];
  let cursor: string | undefined;
  do {
    const res = await app.inject({
      method: 'GET',
      url: `/api/search?q=one%20piece&limit=${String(limit)}${cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ entries: WireRow[]; nextCursor?: string }>();
    pages.push(body.entries);
    cursor = body.nextCursor;
  } while (cursor !== undefined && pages.length < 50);
  await app.close();
  return { pages, rows: pages.flat() };
}

const asRankable = (row: WireRow): Parameters<typeof compareRankedEntries>[0] => ({
  title: row.title,
  numChapter: row.numChapter,
  status: row.status,
  site: row.site,
  siteName: row.siteName,
  link: row.link,
  tier: row.relevance.tier,
});

describe('all-sites search: one stable relevance order across pages', (): void => {
  for (const limit of [5, 20]) {
    it(`limit=${String(limit)}: the whole walk is in ladder order (page N+1 never outranks page N)`, async (): Promise<void> => {
      const { rows } = await walk(limit);
      const inversions: string[] = [];
      for (let i = 1; i < rows.length; i += 1) {
        const prev = rows[i - 1] as WireRow;
        const next = rows[i] as WireRow;
        if (compareRankedEntries(asRankable(prev), asRankable(next)) > 0) {
          inversions.push(`#${String(i)}: "${next.title}" (${next.relevance.tier}) after "${prev.title}" (${prev.relevance.tier})`);
        }
      }
      expect(inversions).toEqual([]);
      // Every matching row exactly once (30+2 + 12+1 + 12+1).
      expect(rows.length).toBe(58);
      expect(new Set(rows.map((r): string => `${r.site}:${r.link}`)).size).toBe(58);
    });
  }

  it('the exact title leads page 1 — not page 7 behind summary-only matches', async (): Promise<void> => {
    const { pages } = await walk(5);
    const first = pages[0] ?? [];
    expect(first[0]?.title).toBe('One Piece');
    expect(first[0]?.relevance.tier).toBe('exact');
    // The prefix hits follow, before any filter-tier row.
    expect(first.slice(1, 3).map((r): string => r.relevance.tier)).toEqual(['prefix', 'prefix']);
  });

  it('the same walk is byte-stable (deterministic order)', async (): Promise<void> => {
    const a = await walk(5);
    const b = await walk(5);
    expect(b.rows.map((r): string => `${r.site}:${r.link}`)).toEqual(a.rows.map((r): string => `${r.site}:${r.link}`));
  });
});

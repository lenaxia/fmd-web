/**
 * GET /api/search — the RANKED, DEDUPED union (the owner-reported live
 * pain cluster, 'tower dungeon', as the acceptance fixture):
 *
 * - RELEVANCE: the exact-match series surfaces FIRST — the
 *   alphabetical accident ('Admission is a Waste of Time', matched
 *   only through its summary) no longer outranks it; every tier,
 *   the chapter-count tiebreak and the de-prioritized sink are pinned
 *   end-to-end through the service over seeded multi-catalog
 *   fixtures.
 * - DEDUP: planted duplicates (the same (site, canonical title) under
 *   different links — the FMD2-DB masterlist shape: 'Boukensha
 *   Party…' twice, 'Necromancer Survival' twice) collapse to ONE row
 *   at the union boundary, keyed (siteId, canonical title), keeping
 *   the ladder-best occurrence.
 * - PAGINATION OVERLAP (the duplication ROOT CAUSE): the v1 walk
 *   advanced each lane's consumed COUNT while slicing store PAGES in
 *   stream order, so comparator-scattered emission re-entered later
 *   windows — the same (site, title) rows (whole blocks) re-listed
 *   after other entries. The v2 walk (monotone scan starts + the
 *   emitted-family digest ledger) never re-serves an emitted row:
 *   walked with a store order that deliberately disagrees with the
 *   ladder, every (site, link) appears exactly once across the whole
 *   walk.
 * - 'Updating' / zero-chapter rows: de-prioritized (sunk below every
 *   healthy row of their tier), never hidden.
 */
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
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
import { InMemoryCatalogStore, FakeInfoService, TEST_VERSION, makeRegistration } from './helpers.js';
import { canonicalTitle } from '../../src/api/search-ranking.js';

const MANGADEX = '5'.repeat(32);
const KATANA = '6'.repeat(32);
const MANGADEX_NAME = 'MangaDex';
const KATANA_NAME = 'MangaKatana';

function entry(spec: {
  link: string;
  title: string;
  chapters?: number;
  status?: string;
  summary?: string;
  alttitles?: string;
}): CatalogEntry {
  return {
    link: spec.link,
    title: spec.title,
    alttitles: spec.alttitles ?? '',
    authors: 'A',
    artists: '',
    genres: 'Action',
    status: spec.status ?? 'Ongoing',
    summary: spec.summary ?? '',
    numChapter: spec.chapters ?? 1,
    jdn: 2460000,
  };
}

/** The owner's paste shape: the tower-dungeon cluster + decoys. */
function dexEntries(): CatalogEntry[] {
  return [
    entry({
      link: '/dex/admission',
      title: 'Admission is a Waste of Time',
      chapters: 200,
      // Summary-only FTS match: the row the old alphabetical order
      // served ABOVE the series the user meant.
      summary: 'A tower appears; its dungeon rejects her application.',
    }),
    entry({ link: '/dex/tower', title: 'Tower Dungeon', chapters: 120 }),
    // Planted catalog-internal duplicate: same (site, canonical title),
    // different link — the 'Boukensha Party…' MangaDex-twice shape.
    entry({ link: '/dex/tower-alt', title: 'Tower Dungeon', chapters: 120 }),
    entry({ link: '/dex/rising', title: 'Tower Dungeon Rising', chapters: 40 }),
    entry({ link: '/dex/boukensha', title: 'Boukensha Party o Tsuihou shita', chapters: 88 }),
    entry({ link: '/dex/boukensha-2', title: 'Boukensha Party o Tsuihou shita', chapters: 88 }),
    entry({ link: '/dex/climbing', title: 'Climbing the Tower Dungeon', chapters: 12 }),
    entry({ link: '/dex/sometower', title: 'Sometower Dungeon', chapters: 9 }),
    entry({ link: '/dex/necro', title: 'Necromancer Survival', chapters: 73 }),
    entry({ link: '/dex/necro-2', title: 'necromancer  survival', chapters: 73 }),
    entry({ link: '/dex/tower-zero', title: 'Tower Dungeon Zero', chapters: 0 }),
    entry({ link: '/dex/tower-upd', title: 'Tower Dungeon Upd', chapters: 55, status: 'Updating' }),
  ];
}

function katanaEntries(): CatalogEntry[] {
  return [
    entry({ link: '/kat/tower', title: 'Tower Dungeon', chapters: 90 }),
    entry({ link: '/kat/necro', title: 'Necromancer Survival', chapters: 30 }),
  ];
}

function registrations(): RegistrationRecord[] {
  return [
    makeRegistration({ id: MANGADEX, name: MANGADEX_NAME }),
    makeRegistration({ id: KATANA, name: KATANA_NAME }),
  ];
}

interface Row {
  readonly title: string;
  readonly site: string;
  readonly link: string;
  readonly relevance: { tier: string; deprioritized: boolean };
}

interface Harness {
  readonly app: FastifyInstance;
}

function buildHarness(dex: CatalogEntry[] = dexEntries(), katana: CatalogEntry[] = katanaEntries()): Harness {
  const catalogs = new InMemoryCatalogStore();
  catalogs.install(MANGADEX, dex);
  catalogs.install(KATANA, katana);
  const modules = new InMemoryModuleService(
    registrations(),
    false,
    (id) => catalogs.getMeta(id) !== undefined,
  );
  const app = buildApp(
    {
      modules,
      settings: new InMemorySettingsService(modules),
      catalogs,
      info: new FakeInfoService([MANGADEX, KATANA]),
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
  return { app };
}

type Page = Record<string, unknown> & { entries?: Row[]; nextCursor?: string };

async function search(
  app: FastifyInstance,
  query: string,
): Promise<{ status: number; body: Page }> {
  const res = await app.inject({ method: 'GET', url: `/api/search${query}` });
  return { status: res.statusCode, body: res.body === '' ? {} : (JSON.parse(res.body) as Page) };
}

describe('GET /api/search — ranked union (the tower-dungeon cluster)', () => {
  it('the exact-match series is the TOP row; the alphabetical decoy sinks to the filter tier', async () => {
    const h = buildHarness();
    const res = await search(h.app, '?q=tower dungeon&limit=10');
    expect(res.status).toBe(200);
    const rows = res.body.entries ?? [];
    expect(rows.length).toBeGreaterThan(0);
    // THE acceptance shape: 'Tower Dungeon' (the 120-chapter original
    // on MangaDex) first — above every prefix/boundary/substring row
    // and above the summary-matched alphabetical accident.
    expect([rows[0]?.title, rows[0]?.site, rows[0]?.link]).toEqual([
      'Tower Dungeon',
      MANGADEX,
      '/dex/tower',
    ]);
    expect(rows[0]?.relevance).toEqual({ tier: 'exact', deprioritized: false });
    // The full ladder for the fixture (tier FIRST — a title-relevant
    // "Updating" mirror still outranks a summary-only filter match;
    // the de-prioritized flag sinks it below every HEALTHY row of its
    // own tier and drives the muted rendering):
    expect(
      rows.map((r) => [r.title, r.site, r.relevance.tier, r.relevance.deprioritized]),
    ).toEqual([
      ['Tower Dungeon', MANGADEX, 'exact', false], // 120ch
      ['Tower Dungeon', KATANA, 'exact', false], // 90ch — chapter tiebreak
      ['Tower Dungeon Rising', MANGADEX, 'prefix', false], // 40ch, healthy
      // Prefix-tier DE-PRIORITIZED rows sink below every healthy row
      // of their own tier (Upd: Updating at 55ch; Zero: 0 chapters) —
      // sunk, never hidden, still above the lower tiers.
      ['Tower Dungeon Upd', MANGADEX, 'prefix', true],
      ['Tower Dungeon Zero', MANGADEX, 'prefix', true],
      ['Climbing the Tower Dungeon', MANGADEX, 'word-boundary', false],
      ['Sometower Dungeon', MANGADEX, 'substring', false],
      // The alphabetical accident (summary-only match) sits LAST —
      // the old raw-title-order union served it FIRST.
      ['Admission is a Waste of Time', MANGADEX, 'filter', false], // 200ch
    ]);
    // The de-prioritized rows rank BELOW every healthy row even
    // though their titles are exact matches ('Upd' carries 55
    // chapters and 'Zero' is a title-exact row — both still render).
    expect(rows.filter((r) => r.relevance.deprioritized).length).toBe(2);
  });

  it('planted (site, canonical-title) duplicates collapse to ONE row each', async () => {
    const h = buildHarness();
    const res = await search(h.app, '?q=tower dungeon&limit=10');
    expect(res.status).toBe(200);
    const rows = res.body.entries ?? [];
    // 'Tower Dungeon' MangaDex twice planted (/dex/tower, /dex/tower-alt)
    // → exactly ONE MangaDex row (the ladder-best link).
    const towerDex = rows.filter(
      (r) => r.site === MANGADEX && canonicalTitle(r.title) === 'tower dungeon',
    );
    expect(towerDex.map((r) => r.link)).toEqual(['/dex/tower']);

    // The 'Boukensha Party' / 'Necromancer Survival' duplicate pairs
    // (case/space-variant titles under different links) collapse too.
    const bouk = await search(h.app, '?q=boukensha party&limit=10');
    const boukRows = bouk.body.entries ?? [];
    expect(boukRows.map((r) => [r.title, r.link])).toEqual([
      ['Boukensha Party o Tsuihou shita', '/dex/boukensha'],
    ]);
    const necro = await search(h.app, '?q=necromancer survival&limit=10');
    const necroRows = (necro.body.entries ?? []).filter((r) => r.site === MANGADEX);
    expect(necroRows.map((r) => r.link)).toEqual(['/dex/necro']);
  });

  it('NO duplicate (site, canonical-title) rows across a FULL multi-page walk (the pagination-overlap regression)', async () => {
    // Stream order (the store serves title-asc) deliberately
    // disagrees with the ladder (tier → chapters): the take is
    // scattered across the window, which is exactly the emission
    // pattern that made the v1 count-based offsets re-serve rows on
    // later pages.
    const h = buildHarness();
    const seen: Array<{ title: string; site: string; link: string }> = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await search(
        h.app,
        `?q=tower dungeon&limit=4${cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(res.status).toBe(200);
      const entries = (res.body.entries ?? []).map((e) => ({
        title: e.title,
        site: e.site,
        link: e.link,
      }));
      seen.push(...entries);
      // Every page is itself ladder-ordered (tier → deprioritized →
      // chapters → siteName): pin it via the relevance contract.
      const tiers = (res.body.entries ?? []).map((e) => e.relevance.tier);
      const rank = (t: string): number =>
        ['exact', 'prefix', 'word-boundary', 'substring', 'filter'].indexOf(t);
      for (let i = 1; i < tiers.length; i += 1) {
        expect(rank(tiers[i] as string)).toBeGreaterThanOrEqual(rank(tiers[i - 1] as string));
      }
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor !== undefined && pages < 25);

    // No (site, link) row appears twice — the walk never re-serves.
    const rowKeys = seen.map((r) => `${r.site}:${r.link}`);
    expect(new Set(rowKeys).size).toBe(rowKeys.length);
    // No (site, canonical title) family appears twice across the
    // whole accumulated walk — the union render contract.
    const familyKeys = seen.map((r) => `${r.site}:${canonicalTitle(r.title)}`);
    expect(new Set(familyKeys).size).toBe(familyKeys.length);
    // The deduped family set is exactly the fixture's families that
    // match the query (MangaDex 7 families + Katana 1 family).
    expect(seen.length).toBe(8);
    expect(pages).toBe(2);
  });
});

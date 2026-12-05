/**
 * E2E — all-sites union search, RANKED + DEDUPED (the owner-reported
 * live pain cluster, searching 'tower dungeon', as the acceptance
 * fixture):
 *
 * - the exact-match series is the TOP row ('exact match' badge, cover
 *   visible through the same-origin /api/cover proxy, DECODED bytes —
 *   the raw CDN url never reaches the DOM), above the alphabetical
 *   decoy that raw-title-order used to serve first;
 * - de-prioritized rows ('Updating' / zero-chapter) render MUTED,
 *   never hidden (data-deprioritized);
 * - a two-page walk (Load more) stays duplicate-free: the re-served
 *   far-apart family sibling on page 2 is collapsed by the render's
 *   (site, canonical-title) dedup — no duplicate (site, title) pairs
 *   ever render.
 *
 * Fixture-driven like the parity specs (loopback + route
 * interception); the RANKING itself is pinned server-side by
 * server/test/api/search-all-sites-ranked.test.ts — this spec pins
 * the RENDERED contract.
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import { MODULE_ID, installMockApi, module as moduleFixture } from './fixtures';

const SITE_B_ID = 'b1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';

const modulesBody = {
  modules: [
    { ...moduleFixture, id: MODULE_ID, name: 'FixtureSite' },
    { ...moduleFixture, id: SITE_B_ID, name: 'BetaSite' },
  ],
  count: 2,
};

const COVER_A = 'http://fmcdn.mfcdn.net/store/manga/tower/cover.jpg?token=abc';
const COVER_B = 'https://uploads.mangadex.org/covers/tower-dungeon/cover.jpg';

interface RankedRow {
  readonly link: string;
  readonly title: string;
  readonly alttitles?: string;
  readonly authors?: string;
  readonly artists?: string;
  readonly genres?: string;
  readonly status?: string;
  readonly summary?: string;
  readonly numChapter?: number;
  readonly jdn?: number;
  readonly site: string;
  readonly siteName: string;
  readonly cover?: string;
  readonly relevance: { tier: string; deprioritized: boolean };
}

function row(
  link: string,
  title: string,
  site: string,
  siteName: string,
  tier: string,
  opts: {
    chapters?: number;
    status?: string;
    cover?: string;
    summary?: string;
    deprioritized?: boolean;
  } = {},
): RankedRow {
  return {
    link,
    title,
    alttitles: '',
    authors: 'Author A',
    artists: '',
    genres: 'Action',
    status: opts.status ?? 'Ongoing',
    summary: opts.summary ?? '',
    numChapter: opts.chapters ?? 10,
    jdn: 2460000,
    site,
    siteName,
    ...(opts.cover !== undefined ? { cover: opts.cover } : {}),
    relevance: { tier, deprioritized: opts.deprioritized ?? false },
  };
}

/** Page 1: the exact-match cluster on top, the decoy LAST. */
const PAGE_1: RankedRow[] = [
  row('/title/tower', 'Tower Dungeon', MODULE_ID, 'FixtureSite', 'exact', {
    chapters: 120,
    cover: COVER_A,
  }),
  row('/title/tower-b', 'Tower Dungeon', SITE_B_ID, 'BetaSite', 'exact', {
    chapters: 90,
    cover: COVER_B,
  }),
  row('/title/tower-rising', 'Tower Dungeon Rising', MODULE_ID, 'FixtureSite', 'prefix', {
    chapters: 40,
    cover: COVER_A,
  }),
  row('/title/tower-upd', 'Tower Dungeon Upd', MODULE_ID, 'FixtureSite', 'prefix', {
    chapters: 55,
    status: 'Updating',
    deprioritized: true,
  }),
  row(
    '/title/admission',
    'Admission is a Waste of Time',
    MODULE_ID,
    'FixtureSite',
    'filter',
    // The alphabetical accident: summary-only match, 200 chapters —
    // the old raw-title-order union served it FIRST.
    { chapters: 200, summary: 'A tower appears; its dungeon rejects her.' },
  ),
];

/**
 * Page 2 (the cursor walk): fresh rows PLUS the re-served far-apart
 * family sibling — the same (site, canonical title) as page 1's top
 * row under a different link. The render's accumulated dedup must
 * collapse it (the visible list never shows the series twice per
 * site).
 */
const PAGE_2: RankedRow[] = [
  row('/title/climbing', 'Climbing the Tower Dungeon', SITE_B_ID, 'BetaSite', 'word-boundary', {
    chapters: 12,
  }),
  row('/title/tower-far-mirror', 'Tower  Dungeon', MODULE_ID, 'FixtureSite', 'exact', {
    chapters: 3,
    deprioritized: true,
    cover: COVER_A,
  }),
  row('/title/sometower', 'Sometower Dungeon', SITE_B_ID, 'BetaSite', 'substring', {
    chapters: 9,
  }),
];

/** 1x1 transparent PNG — enough for the browser to decode + fire onLoad. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** The cover proxy boundary with real image bytes (loopback only). */
async function installCoverProxy(page: Page): Promise<void> {
  await page.route(/^https?:\/\/[^/]+\/api\/cover/, (route: Route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'image/png',
      headers: { 'cache-control': 'public, max-age=3600' },
      body: Buffer.from(PNG_BASE64, 'base64'),
    });
  });
}

interface SearchMock {
  readonly searchRequests: string[];
}

/** Layered OVER installMockApi: /api/modules + the ranked /api/search walk. */
async function installRankedSearchMock(page: Page): Promise<SearchMock> {
  const searchRequests: string[] = [];
  await page.route(/\/api\/modules/, (route: Route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(modulesBody),
    });
  });
  await page.route(/\/api\/search/, (route: Route): void => {
    const url = new URL(route.request().url());
    searchRequests.push(url.search);
    const walking: boolean = url.searchParams.has('cursor');
    const body: Record<string, unknown> = {
      entries: walking ? PAGE_2 : PAGE_1,
      ...(walking ? {} : { nextCursor: 'v2-ranked-walk' }),
      facets: [
        { siteId: MODULE_ID, siteName: 'FixtureSite', count: 6 },
        { siteId: SITE_B_ID, siteName: 'BetaSite', count: 5 },
      ],
      warnings: [],
      excluded: [],
      scope: 'all',
    };
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  return { searchRequests };
}

async function gotoUnionSearch(page: Page): Promise<void> {
  await page.goto('/#/browse?allsites=1&q=tower%20dungeon');
  await expect(page.getByRole('region', { name: 'All-sites search' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'All-sites search' })).toHaveAttribute(
    'data-all-sites-search',
    'results',
  );
}

test.beforeEach(async ({ page }: { page: Page }): Promise<void> => {
  await installMockApi(page);
  await installCoverProxy(page);
});

test('ranked union: exact-match series on top with covers, decoy last, de-prioritized muted — and a duplicate-free two-page walk', async ({
  page,
}: {
  page: Page;
}): Promise<void> => {
  const { searchRequests } = await installRankedSearchMock(page);
  await gotoUnionSearch(page);

  // ── page 1: the exact-match series leads ─────────────────────────
  const list = page.getByRole('list', { name: 'All-sites search results' });
  await expect(list).toBeVisible();
  const rows = list.locator('[data-entry-link]');
  await expect(rows.first()).toHaveAttribute('data-entry-link', '/title/tower');
  await expect(rows.first()).toHaveAttribute('data-match-tier', 'exact');
  // The exact-match badge marks the row the user meant.
  await expect(rows.first().getByText('exact match')).toBeVisible();

  // THE acceptance shape: the exact series ABOVE the alphabetical
  // decoy ('Admission is a Waste of Time' — a summary-only match the
  // old raw-title-order union served first).
  const decoy = page.locator('[data-entry-link="/title/admission"]');
  await expect(decoy).toBeVisible();
  const rowOrder: string[] = await rows.evaluateAll((els) =>
    els.map((el) => (el as HTMLElement).getAttribute('data-entry-link') ?? ''),
  );
  expect(rowOrder.indexOf('/title/tower')).toBeLessThan(rowOrder.indexOf('/title/admission'));
  // The full page-1 ladder order (exact > exact > prefix >
  // prefix-deprioritized > filter).
  expect(rowOrder).toEqual([
    '/title/tower',
    '/title/tower-b',
    '/title/tower-rising',
    '/title/tower-upd',
    '/title/admission',
  ]);

  // ── covers: the top row's thumb renders through the SAME-ORIGIN
  // proxy (never the raw CDN url) and the bytes DECODE ──────────────
  const coverImg = rows.first().locator('img');
  await expect(coverImg).toHaveCount(1);
  await expect(coverImg).toHaveAttribute('src', new RegExp(`^/api/cover\\?moduleId=${MODULE_ID}`));
  const rawInDom: string = await page.evaluate(
    // The RAW (unencoded) CDN url never reaches the DOM — only its
    // urlencoded form inside the proxy's url= param (matched above).
    (): string => document.documentElement.innerHTML.match(/http:\/\/fmcdn\.mfcdn\.net[^"']*/)?.[0] ?? '',
  );
  expect(rawInDom).toBe(''); // the raw CDN url never reaches the DOM
  const decoded: number = await coverImg.first().evaluate((img) => (img as HTMLImageElement).naturalWidth);
  expect(decoded).toBeGreaterThan(0);

  // ── de-prioritized rows: MUTED (data hook), NEVER hidden ─────────
  const updating = page.locator('[data-entry-link="/title/tower-upd"]');
  await expect(updating).toBeVisible();
  await expect(updating).toHaveAttribute('data-deprioritized', 'true');
  await expect(updating).toHaveAttribute('data-match-tier', 'prefix');
  // Visible means rendered with real box size (not display:none).
  await expect(updating).toBeInViewport();

  // The union request fired with the typed q (server-side ranking).
  await expect
    .poll((): number => searchRequests.filter((s) => s.includes('q=tower')).length)
    .toBeGreaterThanOrEqual(1);

  // ── page 2 (Load more): duplicate-free accumulated render ────────
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('[data-entry-link="/title/climbing"]')).toBeVisible();
  await expect(page.locator('[data-entry-link="/title/sometower"]')).toBeVisible();
  // The re-served far-apart family sibling NEVER renders: one row per
  // (site, canonical title) — the mirror is collapsed.
  await expect(page.locator('[data-entry-link="/title/tower-far-mirror"]')).toHaveCount(0);
  // Every visible row is unique per link (the walk never re-serves a
  // row; the render collapses families).
  const links: string[] = await list.locator('[data-entry-link]').evaluateAll((els) =>
    els.map((el) => (el as HTMLElement).getAttribute('data-entry-link') ?? ''),
  );
  expect(new Set(links).size).toBe(links.length);
  // No (site, canonical-title) pair renders twice across the walk:
  // 'Tower Dungeon' (exact title) appears exactly twice — one per
  // site; its spacing-variant sibling and the prefix-family rows are
  // distinct titles, counted separately only once each.
  const titles: string[] = await list.locator('[data-entry-link] .entry-title').evaluateAll(
    (els) => els.map((el) => (el.textContent ?? '').trim()),
  );
  expect(titles.filter((t) => t === 'Tower Dungeon').length).toBe(2);
});

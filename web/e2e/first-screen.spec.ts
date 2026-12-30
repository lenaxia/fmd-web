/**
 * FIRST SCREEN + SHELL LABELS (story 56 — mobile/API dry-run P2-1, P2-7):
 *
 *  1. On a phone the content the user came for starts in the first
 *     screen: at 360×740 and 390×844 the first search result and the
 *     first download row start in the top 60% of the viewport, with at
 *     least two whole rows above the bottom nav (the lens measured the
 *     first rows at y=810/844 and y=631/740 — the bottom edge). The
 *     fixtures keep the first-run banner on screen, the worst case.
 *  2. Shell labels are never clipped: every bottom-nav label shows its
 *     whole word at 360 and 390 ("Downlo…" before), and in landscape
 *     (844×390, touch) every top tab fits and no keyboard hint shows
 *     ("Set…" and "Ctrl K" before).
 *
 * Mobile project only (touch emulation). Fully offline: the fixture
 * mock API plus a union-search mock shaped like the lens's live answer
 * (three answering sites, hundreds of skipped catalog-less sites, one
 * failed site).
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import { MODULE_ID, entries, installMockApi, job as jobFixture } from './fixtures';
import type { JobT } from '../src/api/hooks';

const SITES = [
  { siteId: MODULE_ID, siteName: 'MangaKatana' },
  { siteId: 'b'.repeat(32), siteName: 'MangaKakalot' },
  { siteId: 'c'.repeat(32), siteName: 'MangaNato' },
];

async function installUnionMock(page: Page): Promise<void> {
  await page.route(/\/api\/search/, (route: Route): void => {
    const rows = Array.from({ length: 20 }, (_, i): unknown => ({
      ...entries[0],
      link: `/manga/hit-${String(i)}`,
      title: `One Piece result ${String(i)}`,
      site: SITES[i % 3]?.siteId,
      siteName: SITES[i % 3]?.siteName,
    }));
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        entries: rows,
        nextCursor: 'next',
        facets: SITES.map((site, i): unknown => ({ ...site, count: 50 + i })),
        warnings: [{ siteId: 'd'.repeat(32), siteName: 'SlowSite', error: 'timeout' }],
        excluded: Array.from({ length: 421 }, (_, i): unknown => ({
          siteId: i.toString(16).padStart(32, '0'),
          siteName: `Skipped ${String(i)}`,
          reason: 'no-catalog',
        })),
      }),
    });
  });
}

async function installJobs(page: Page): Promise<void> {
  const jobs: JobT[] = Array.from({ length: 6 }, (_, i): JobT => ({
    ...jobFixture,
    id: String(30 + i),
    state: i === 0 ? 'running' : 'queued',
    payload: { mangaTitle: 'One Piece', chapterName: `Chapter ${String(i + 1)}` },
  }));
  await page.route(/\/api\/jobs\?/, (route): void => {
    void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ jobs }) });
  });
}

test.beforeEach(async ({ page }: { page: Page }): Promise<void> => {
  await installMockApi(page);
  await page.route(/^https?:\/\/[^/]+\/api\/readyz$/, (route): Promise<void> => {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ready: true, reason: 'ready' }),
    });
  });
});

/**
 * Where the list starts on the first screen: the first row's top as a
 * fraction of the viewport, and how many rows are WHOLLY visible above
 * the fixed bottom nav (the lens saw the first row's title at the very
 * bottom edge — zero whole rows).
 */
async function firstScreen(page: Page, rowSelector: string): Promise<{ top: number; px: number; whole: number }> {
  return await page.evaluate((sel: string): { top: number; px: number; whole: number } => {
    const rows = Array.from(document.querySelectorAll(sel));
    const nav = document.querySelector('[data-testid="bottom-nav"]');
    const floor = nav === null ? window.innerHeight : nav.getBoundingClientRect().top;
    const first = rows[0];
    if (first === undefined) {
      return { top: Number.POSITIVE_INFINITY, px: Number.POSITIVE_INFINITY, whole: 0 };
    }
    const px = first.getBoundingClientRect().top;
    const whole = rows.filter((row): boolean => {
      const rect = row.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= floor;
    }).length;
    return { top: px / window.innerHeight, px, whole };
  }, rowSelector);
}

/** First row starts in the top 60% of the screen, >= 2 rows wholly visible. */
function expectListOnFirstScreen(measured: { top: number; px: number; whole: number }, what: string): void {
  expect(measured.top, `${what}: first row top at ${String(Math.round(measured.px))} px`).toBeLessThan(0.6);
  expect(measured.whole, `${what}: rows wholly on the first screen`).toBeGreaterThanOrEqual(2);
}

for (const viewport of [
  { width: 360, height: 740 },
  { width: 390, height: 844 },
]) {
  test.describe(`first screen at ${String(viewport.width)}×${String(viewport.height)}`, (): void => {
    test.use({ viewport });

    test('the first search results are on the first screen', async ({ page }: { page: Page }): Promise<void> => {
      await installUnionMock(page);
      await page.goto('/#/browse?q=one%20piece', { waitUntil: 'networkidle' });
      const list = page.getByRole('list', { name: 'Search results' });
      await expect(list.getByText('One Piece result 0')).toBeVisible();
      await page.screenshot({ path: `/tmp/opencode/mp56/search-${String(viewport.width)}.png` });
      expectListOnFirstScreen(await firstScreen(page, '[aria-label="Search results"] li'), 'search');
      // The folded controls stay one tap away, and the paste box is
      // still on the page (below the results).
      await page.getByTestId('search-options-toggle').tap();
      await expect(page.getByRole('button', { name: /Browse sites/ })).toBeVisible();
      await expect(page.getByTestId('paste-url-add')).toBeAttached();
    });

    test('the first download rows are on the first screen', async ({ page }: { page: Page }): Promise<void> => {
      await installJobs(page);
      await page.goto('/#/downloads', { waitUntil: 'networkidle' });
      await expect(page.locator('[data-job-id="30"]')).toBeVisible();
      await page.screenshot({ path: `/tmp/opencode/mp56/downloads-${String(viewport.width)}.png` });
      expectListOnFirstScreen(await firstScreen(page, '.job-list [data-job-id]'), 'downloads');
      // Search, bulk actions and filters are behind ONE toggle.
      await expect(page.getByTestId('jobs-toolbar')).toBeHidden();
      await page.getByTestId('downloads-controls-toggle').tap();
      await expect(page.getByTestId('jobs-toolbar')).toBeVisible();
      await expect(page.getByTestId('job-filters')).toBeVisible();
    });

    test('every bottom-nav label shows its whole word', async ({ page }: { page: Page }): Promise<void> => {
      await page.goto('/#/downloads', { waitUntil: 'networkidle' });
      const clipped = await page.evaluate((): string[] =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid="bottom-nav-label"]'))
          .filter((label): boolean => label.scrollWidth > label.clientWidth)
          .map((label): string => label.textContent ?? ''),
      );
      expect(clipped).toEqual([]);
    });
  });
}

test.describe('landscape phone 844×390 (touch)', (): void => {
  test.use({ viewport: { width: 844, height: 390 } });

  test('every top tab fits and no keyboard hint shows on a touch screen', async ({ page }: { page: Page }): Promise<void> => {
    await page.goto('/#/browse', { waitUntil: 'networkidle' });
    const nav = page.locator('header nav[aria-label="Primary"]');
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Settings' })).toBeVisible();
    const overflow = await nav.evaluate((el): { scroll: number; client: number; clipped: string[] } => {
      const list = el.querySelector('ul') as HTMLElement;
      const box = el.getBoundingClientRect();
      const clipped = Array.from(el.querySelectorAll<HTMLElement>('a'))
        .filter((a): boolean => a.getBoundingClientRect().right > box.right + 0.5)
        .map((a): string => a.textContent ?? '');
      return { scroll: list.scrollWidth, client: list.clientWidth, clipped };
    });
    expect(overflow.clipped).toEqual([]);
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.client);
    await expect(page.locator('header kbd')).toBeHidden();
  });
});

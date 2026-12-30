/**
 * Visual regression fixtures (design system AC): one committed
 * screenshot per page × per theme — the zero-treshold diff gate that
 * keeps every tab on the design system. Runs under its own config
 * (playwright.visual.config.ts) so the fixtures land in
 * web/e2e/visual/fixtures/ (committed), never in test-results.
 *
 * Reviewed-update flow for INTENTIONAL visual changes:
 *   npm run e2e:visual -- --update-snapshots   # regenerate
 *   # review the fixture diff in the PR, commit alongside the change
 */
import { test, expect, type Page } from '@playwright/test';
import { CATALOG_ID, MODULE_ID, info as infoFixture, installMockApi, module as fixtureModule, type ModuleSummaryT } from './fixtures';

type PageName = 'browse' | 'manga' | 'downloads' | 'favorites' | 'library' | 'settings';
type ThemeName = 'dark' | 'light';

const ROUTES: Record<PageName, string> = {
  browse: `/#/browse?catalog=${CATALOG_ID}`,
  manga: `/#/manga?catalog=${CATALOG_ID}&module=${MODULE_ID}&url=${encodeURIComponent(
    'https://fixtures.example/manga/alpha',
  )}&title=${encodeURIComponent('Alpha Quest')}`,
  downloads: '/#/downloads',
  favorites: '/#/favorites',
  library: '/#/library',
  settings: '/#/settings',
};

/**
 * [tsk-verdant-henna-pearls] The settings fixtures carry a SAME-NAME
 * MIRROR group so the registry's mirror-group affordance (×N on every
 * same-name row, registry-wide count) is locked by the committed
 * screenshots: three MangaPark mirror ids (one catalog ready, two
 * missing — the production skew) next to unique sites. Registered
 * AFTER installMockApi so it takes precedence (LIFO); settings is the
 * only page rendering the registry, so no other fixture moves.
 */
async function installSettingsMirrorRegistry(page: Page): Promise<void> {
  // Clean-capability base: the mirror rows must render their row-level
  // Install buttons (R4) and full controls; FixtureSite below keeps the
  // baseline shape (known-broken dim row) the fixture always carried.
  const clean = { ...fixtureModule, capabilities: { ...fixtureModule.capabilities, known_broken_flags: [] } };
  const modules: ModuleSummaryT[] = [
    { ...clean, id: 'a'.repeat(32), name: 'MangaPark', category: 'English', catalogInstalled: true },
    {
      ...clean,
      id: 'b'.repeat(32),
      name: 'MangaPark',
      category: 'English',
      rootURL: 'https://mangapark-mirror.example',
      catalogInstalled: false,
    },
    {
      ...clean,
      id: 'c'.repeat(32),
      name: 'MangaPark',
      category: 'English',
      rootURL: 'https://mangapark-alt.example',
      catalogInstalled: false,
    },
    { ...clean, id: 'd'.repeat(32), name: 'UniqueReader', category: 'English' },
    { ...clean, id: '1'.repeat(32), name: 'RawDex', category: 'Raw' },
    { ...fixtureModule },
  ];
  await page.route(/^https?:\/\/[^/]+\/api\/modules$/, (route): void => {
    void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ modules, count: modules.length }) });
  });
}

/**
 * [story 62] The manga fixtures carry EVERY file-state badge (v0.7.0
 * audit GAP 1, PR #46 review): chapter 2 downloaded, chapter 3 missing
 * (both on the downloaded row's tint), and in the Files section the
 * downloaded, missing and orphan badges. Registered after
 * installMockApi so it takes precedence (LIFO); only the manga page
 * reads these routes. Fixed dates only, except the header's verifiedAt,
 * which keeps the mock's fixed offset ("Verified 2 h ago").
 */
async function installMangaBadgeStates(page: Page): Promise<void> {
  const links = ['/manga/alpha/ch-1', '/manga/alpha/ch-2', '/manga/alpha/ch-3'];
  await page.route(/^https?:\/\/[^/]+\/api\/info$/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...infoFixture,
        chapterLinks: links,
        chapterNames: ['Chapter 1: The Beginning', 'Chapter 2: The Middle', 'Chapter 3: The Finale'],
        numChapter: 3,
        downloaded: [links[1], links[2]],
      }),
    });
  });
  await page.route(/^https?:\/\/[^/]+\/api\/library\/title-files/, (route): void => {
    const at = '2026-11-19T00:00:00.000Z';
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        moduleId: MODULE_ID,
        url: 'https://fixtures.example/manga/alpha',
        verifiedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
        files: [
          { id: '102', chapterLink: links[1], fileName: 'Chapter 2 The Middle.cbz', path: 'Alpha Quest/Chapter 2 The Middle.cbz', bytes: 2048, mtime: at, state: 'downloaded', verifiedAt: at },
          { id: '103', chapterLink: links[2], fileName: 'Chapter 3 The Finale.cbz', path: 'Alpha Quest/Chapter 3 The Finale.cbz', state: 'missing', verifiedAt: at },
        ],
        orphans: [{ path: 'Alpha Quest/untracked-legacy.cbz', absolutePath: '/srv/fmd/library/Alpha Quest/untracked-legacy.cbz', bytes: 512, mtime: at }],
      }),
    });
  });
}

async function expectMangaBadgeStates(page: Page): Promise<void> {
  await expect(page.locator('.chapter-list [data-state="downloaded"]')).toBeVisible();
  await expect(page.locator('.chapter-list [data-state="missing"]')).toBeVisible();
  for (const state of ['downloaded', 'missing', 'orphan']) {
    await expect(page.locator(`.files-row .file-state-badge[data-state="${state}"]`)).toBeVisible();
  }
}

test.beforeEach(async ({ page }: { page: Page }): Promise<void> => {
  await installMockApi(page);
  await page.route(/^https?:\/\/[^/]+\/api\/readyz$/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ready: true, reason: 'ready' }),
    });
  });
  await page.routeWebSocket(/^ws:\/\/[^/]+\/ws$/, (ws): void => {
    ws.onMessage((): void => {});
  });
});

/**
 * [story 19] The library fixtures (desktop + mobile, both themes)
 * assert the page's LOADING state: `GET /api/library` is held pending
 * for the whole test. The mock API never answered that route, and
 * before story 05 (tsk-linear-bloom-sings, `shouldRetryQuery` in
 * web/src/api/errors.ts) the SPA's blanket `retry: 2` kept the query
 * pending through the screenshot, so the amd64-certified fixtures
 * caught "Loading library…" by accident. Since story 05 a typed 404
 * surfaces at once ("not_found unmocked GET /api/library"; PR #2's
 * first amd64 run failed exactly these 4 fixtures). Holding the
 * request makes the captured state deliberate, and the certified
 * baselines stay valid.
 *
 * `networkidle` would wait forever on the held request, so the library
 * tests navigate with `load`, then wait until every OTHER request has
 * been quiet for 500 ms (Playwright's networkidle rule) and the
 * loading status is on screen.
 */
const LIBRARY_LIST = /^https?:\/\/[^/]+\/api\/library(\?|$)/;

async function gotoLibraryHeldPending(page: Page, route: string): Promise<void> {
  await page.route(LIBRARY_LIST, (): void => {
    // Never fulfilled: the query stays pending (see above).
  });
  const inflight = new Set<string>();
  let lastChange = Date.now();
  const track = (url: string, add: boolean): void => {
    if (LIBRARY_LIST.test(url)) return;
    if (add) inflight.add(url);
    else inflight.delete(url);
    lastChange = Date.now();
  };
  page.on('request', (r): void => track(r.url(), true));
  page.on('requestfinished', (r): void => track(r.url(), false));
  page.on('requestfailed', (r): void => track(r.url(), false));
  await page.goto(route, { waitUntil: 'load' });
  await expect(page.getByRole('status').filter({ hasText: 'Loading library…' })).toBeVisible();
  await expect
    .poll((): boolean => inflight.size === 0 && Date.now() - lastChange >= 500, { intervals: [100] })
    .toBe(true);
}

async function gotoPage(page: Page, name: PageName): Promise<void> {
  if (name === 'library') {
    await gotoLibraryHeldPending(page, ROUTES[name]);
    return;
  }
  await page.goto(ROUTES[name], { waitUntil: 'networkidle' });
}

for (const theme of ['dark', 'light'] as const satisfies readonly ThemeName[]) {
  test.describe(`theme=${theme}`, (): void => {
    for (const name of Object.keys(ROUTES) as PageName[]) {
      test(`${name} matches its committed ${theme} fixture`, async ({ page }: { page: Page }): Promise<void> => {
        // Pre-hydration persistence: the inline theme script picks this up
        // before first paint — exactly what a real returning user gets.
        await page.addInitScript((t): void => {
          window.localStorage.setItem('fmd-web-theme', t);
        }, theme);

        // [tsk-verdant-henna-pearls] the settings fixture ships the
        // mirror group so the registry's ×N affordance is locked.
        if (name === 'settings') {
          await installSettingsMirrorRegistry(page);
        }
        if (name === 'manga') {
          await installMangaBadgeStates(page);
        }

        await gotoPage(page, name);
        await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /^.*\bdark\b.*$/ : /^.*\blight\b.*$/);
        if (name === 'manga') {
          await expectMangaBadgeStates(page);
        }

        await expect(page).toHaveScreenshot(`${name}-${theme}.png`, {
          fullPage: true,
          animations: 'disabled',
          caret: 'hide',
        });
      });
    }
  });
}

/**
 * R3 mobile viewport column (tsk-verdant-manger-hovers): the same
 * 6-page × 2-theme matrix at 390×844 — 12 more committed fixtures
 * (24 total), EVERY one carrying the bottom-nav shell (asserted
 * before the shot so a shell regression fails loudly, not just
 * visually).
 */
for (const theme of ['dark', 'light'] as const satisfies readonly ThemeName[]) {
  test.describe(`mobile theme=${theme}`, (): void => {
    test.use({ viewport: { width: 390, height: 844 } });

    for (const name of Object.keys(ROUTES) as PageName[]) {
      test(`${name} mobile matches its committed ${theme} fixture`, async ({ page }: { page: Page }): Promise<void> => {
        await page.addInitScript((t): void => {
          window.localStorage.setItem('fmd-web-theme', t);
        }, theme);

        // [tsk-verdant-henna-pearls] mirror group on the mobile settings
        // fixture too (both viewports are designed together, R3).
        if (name === 'settings') {
          await installSettingsMirrorRegistry(page);
        }
        if (name === 'manga') {
          await installMangaBadgeStates(page);
        }

        await gotoPage(page, name);
        await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /^.*\bdark\b.*$/ : /^.*\blight\b.*$/);
        if (name === 'manga') {
          await expectMangaBadgeStates(page);
        }
        // The bottom-nav shell IS part of every mobile fixture.
        await expect(page.getByTestId('bottom-nav')).toBeVisible();

        await expect(page).toHaveScreenshot(`${name}-mobile-${theme}.png`, {
          fullPage: true,
          animations: 'disabled',
          caret: 'hide',
        });
      });
    }
  });
}

/**
 * Search-first home + command palette (R5): BOTH viewports × both
 * themes — desktop (1280×800) and mobile (390×844) are designed
 * together, so both are locked by fixtures. Recents are seeded for a
 * deterministic, fully-populated home (names only — no timestamps).
 */
for (const theme of ['dark', 'light'] as const satisfies readonly ThemeName[]) {
  test.describe(`search-home theme=${theme}`, (): void => {
    test.use({ viewport: { width: 1280, height: 800 } });

    test(`search-home-desktop-${theme} matches its committed fixture`, async ({
      page,
    }: {
      page: Page;
    }): Promise<void> => {
      await seedSearchHome(page, theme);
      await page.goto('/#/browse', { waitUntil: 'networkidle' });
      await expect(page.getByLabel('Search all sites')).toBeVisible();
      await expect(page).toHaveScreenshot(`search-home-desktop-${theme}.png`, {
        fullPage: true,
        animations: 'disabled',
        caret: 'hide',
      });
    });

    test(`palette-desktop-${theme} matches its committed fixture`, async ({
      page,
    }: {
      page: Page;
    }): Promise<void> => {
      await seedSearchHome(page, theme);
      await page.goto('/#/browse', { waitUntil: 'networkidle' });
      // Open via the visible affordance — deterministic, and the R3
      // mobile path into the bargain.
      await page.getByRole('button', { name: 'Open command palette' }).click();
      await expect(page.getByTestId('palette-input')).toBeVisible();
      await page.waitForTimeout(400); // dialog enter animation settles (animations are NOT fully disabled for overlays)
      await expect(page).toHaveScreenshot(`palette-desktop-${theme}.png`, {
        animations: 'disabled',
        caret: 'hide',
      });
    });
  });

  test.describe(`search-home-mobile theme=${theme}`, (): void => {
    test.use({ viewport: { width: 390, height: 844 } });

    test(`search-home-mobile-${theme} matches its committed fixture`, async ({
      page,
    }: {
      page: Page;
    }): Promise<void> => {
      await seedSearchHome(page, theme);
      await page.goto('/#/browse', { waitUntil: 'networkidle' });
      await expect(page.getByLabel('Search all sites')).toBeVisible();
      await expect(page).toHaveScreenshot(`search-home-mobile-${theme}.png`, {
        fullPage: true,
        animations: 'disabled',
        caret: 'hide',
      });
    });

    test(`palette-mobile-${theme} matches its committed fixture`, async ({
      page,
    }: {
      page: Page;
    }): Promise<void> => {
      await seedSearchHome(page, theme);
      await page.goto('/#/browse', { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Open command palette' }).click();
      await expect(page.getByTestId('palette-input')).toBeVisible();
      await page.waitForTimeout(400);
      await expect(page).toHaveScreenshot(`palette-mobile-${theme}.png`, {
        animations: 'disabled',
        caret: 'hide',
      });
    });
  });
}

/** Deterministic home state: theme + seeded recents (no timestamps). */
async function seedSearchHome(page: Page, theme: 'dark' | 'light'): Promise<void> {
  await page.addInitScript((t): void => {
    window.localStorage.setItem('fmd-web-theme', t);
    window.localStorage.setItem(
      'fmd.recent-sites',
      JSON.stringify([
        { id: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5dd', name: 'MangaRock' },
        { id: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5de', name: 'ManhuaFresh' },
      ]),
    );
    window.localStorage.setItem(
      'fmd.recent-manga',
      JSON.stringify([
        {
          moduleId: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
          url: 'https://fixtures.example/manga/alpha',
          title: 'Alpha Quest',
        },
      ]),
    );
  }, theme);
}

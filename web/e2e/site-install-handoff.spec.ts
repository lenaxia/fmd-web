/**
 * E2E — the site-install hand-off ([cozy-piano-verifies], the v0.4.1
 * owner-reported dead end): W3 "enable a site" as a pinned round trip.
 *
 * R1: the search-excluded row carries its remedy — the 'Install site
 * catalogs' action lands on the canonical site-management surface
 * (Settings → Websites) FILTERED to installable sites, with the search
 * URL riding as `from`.
 * R4/R5: the filtered view renders the row-level 'Install catalog'
 * action; installing RETURNS the user to the origin search — and the
 * stateful mock makes the site searchable on the return visit (the
 * excluded row is gone, the site's entries answer).
 *
 * Fully offline (fixture-driven mock API, the same posture as
 * all-sites-search.spec.ts). Runs under BOTH projects (R3).
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import { installMockApi, module as moduleFixture, entries } from './fixtures';

const SITE_A = 'a'.repeat(32); // FixtureSite-adjacent, catalog installed
const SITE_C = 'c'.repeat(32); // enabled, NO catalog (the excluded one)

/** The registry: one installed site + one catalog-less (excluded) site. */
function modulesBody(siteCInstalled: boolean): object {
  return {
    modules: [
      { ...moduleFixture, id: SITE_A, name: 'AlphaSource', catalogInstalled: true },
      {
        ...moduleFixture,
        id: SITE_C,
        name: 'Charlie Catalogless',
        catalogInstalled: siteCInstalled,
        capabilities: { ...moduleFixture.capabilities, known_broken_flags: [] },
      },
    ],
    count: 2,
  };
}

/** One union-search entry served by Charlie once its catalog exists. */
const CHARLIE_ENTRY = {
  ...entries[0],
  site: SITE_C,
  siteName: 'Charlie Catalogless',
  link: 'https://charlie.example/quest/1',
  title: 'Quest (Charlie)',
};

/**
 * STATEFUL layered mock: the install POST flips the registry (Charlie
 * gains a catalog) and the union search answers for it thereafter —
 * the honest server semantics the hand-off's return depends on.
 */
async function installHandoffMock(page: Page): Promise<{
  installPosts: string[];
}> {
  const installPosts: string[] = [];
  let charlieInstalled = false;
  await page.route(/\/api\/modules/, (route: Route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(modulesBody(charlieInstalled)),
    });
  });
  await page.route(/\/api\/search/, (route: Route): void => {
    const url = new URL(route.request().url());
    const q: string = url.searchParams.get('q') ?? '';
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        entries: q === '' ? [] : charlieInstalled ? [CHARLIE_ENTRY, ...entries] : [...entries],
        facets: [{ siteId: SITE_A, siteName: 'AlphaSource', count: 1 }],
        warnings: [],
        excluded: charlieInstalled
          ? []
          : [{ siteId: SITE_C, siteName: 'Charlie Catalogless', reason: 'no-catalog' }],
      }),
    });
  });
  await page.route(/\/api\/sync\/catalog\/[0-9a-f]{32}$/, (route: Route): void => {
    installPosts.push(`POST ${new URL(route.request().url()).pathname}`);
    charlieInstalled = true;
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ result: { id: SITE_C, state: 'updated' } }),
    });
  });
  return { installPosts };
}

test.beforeEach(async ({ page }: { page: Page }): Promise<void> => {
  await installMockApi(page);
});

test('W3 round trip: search exclusion → install site catalogs → filtered install view → RETURN, site searchable', async ({
  page,
}: {
  page: Page;
}): Promise<void> => {
  const { installPosts } = await installHandoffMock(page);
  await page.goto('/#/browse?q=quest');

  // R1: the excluded row names the skipped site AND carries the
  // labeled remedy action (no dead end).
  await expect(page.getByTestId('search-excluded')).toBeVisible();
  await expect(page.getByRole('button', { name: /Install site catalogs/ })).toBeVisible();

  // The hand-off: one tap from the exclusion to the install surface.
  await page.getByTestId('install-catalogs-handoff').click();
  await expect(page).toHaveURL(/#\/settings\?section=websites&catalog=missing/);
  await expect(page).toHaveURL(new RegExp(`from=${encodeURIComponent('#/browse?q=quest').replace(/[?*]/g, (c) => `\\${c}`)}`));

  // The hand-off visit states its job + the manual return affordance.
  await expect(page.getByTestId('install-handoff-banner')).toBeVisible();
  await expect(page.getByTestId('install-handoff-return')).toBeVisible();

  // The filtered view: ONLY the catalog-less site renders (the
  // installed AlphaSource is filtered out by catalog=missing).
  await expect(page.getByTestId(`install-catalog-${SITE_C}`)).toBeVisible();
  await expect(page.getByTestId(`install-catalog-${SITE_A}`)).toHaveCount(0);

  // R4: the row-level action installs; R5: the visit RETURNS to the
  // origin once the install settles.
  await page.getByTestId(`install-catalog-${SITE_C}`).click();
  await expect
    .poll((): number => installPosts.length)
    .toBeGreaterThanOrEqual(1);
  await expect(page).toHaveURL(/#\/browse\?q=quest$/);

  // The origin now includes the site: the union answers for Charlie
  // and the exclusion row is GONE (the dead end is closed).
  await expect(page.getByRole('button', { name: /^Quest \(Charlie\)/ })).toBeVisible();
  await expect(page.getByTestId('search-excluded')).toHaveCount(0);
});

test('W3 manual exit: the Return link goes home even without installing', async ({
  page,
}: {
  page: Page;
}): Promise<void> => {
  const { installPosts } = await installHandoffMock(page);
  await page.goto('/#/browse?q=quest');
  await page.getByTestId('install-catalogs-handoff').click();
  await expect(page.getByTestId('install-handoff-banner')).toBeVisible();

  // No install fired; the manual return is the exit.
  await page.getByTestId('install-handoff-return').click();
  await expect(page).toHaveURL(/#\/browse\?q=quest$/);
  expect(installPosts).toHaveLength(0);
  // The exclusion is still honestly reported on the origin.
  await expect(page.getByTestId('search-excluded')).toBeVisible();
});

/**
 * First-run onboarding e2e ([salted-pintail-shines], owner post-v0.3.2
 * polish; R6/I3/R4-aligned by [tsk-weathered-marsh-generates]): the
 * fresh-install welcome path, end to end against the fixture-mocked
 * API —
 *
 *   empty inbox → the first-run card ("Choose your sites") → the flow
 *   renders the SHARED SiteRow starter set → the row-level 'Install
 *   catalog' action provisions ONE seeded catalog through the ONE
 *   install-progress experience (same toast copy as everywhere) → the
 *   preferred-sites star seeds the allowlist → files peek → notify →
 *   finish → the one-way completion flag is set → reload NEVER shows
 *   the card again → Settings re-entry re-opens the flow, and the
 *   webhook settings form's permanent Settings home is reachable.
 *
 * The settings mock here is STATEFUL (the real server's shape): the
 * onboarding group starts completed:false and the PUT flips it — that
 * is what makes the "never shows again" leg honest rather than
 * asserted. Both projects (desktop + mobile): the inbox empty state
 * is mobile-home.
 */
import { expect, test, type Page } from '@playwright/test';
import { installMockApi, module as fixtureModule, type ModuleSummaryT } from './fixtures';

/** One starter-set member as a fresh (catalog-less) site to install. */
const STARTER_ID = '29826228ef9e4d1bad17f4c22e8d9951'; // MangaKatana (curated starter)
const STARTER_NAME = 'MangaKatana';

const starterModule: ModuleSummaryT = {
  ...fixtureModule,
  id: STARTER_ID,
  name: STARTER_NAME,
  catalogInstalled: false,
  // Known-broken flags cleared: the row dims via LAST-CHECK-unreachable
  // (the dead-site hint), not the known-broken disable — the leg the
  // flow's dimming actually exercises.
  capabilities: { ...fixtureModule.capabilities, known_broken_flags: [] },
  availability: { status: 'unreachable', checkedAt: '2026-11-01T00:00:00Z', reason: 'connect timeout' },
};

/** Stateful onboarding settings: false until the one-way PUT flips it. */
async function installStatefulOnboarding(page: Page): Promise<void> {
  let completed = false;
  await page.route(/^https?:\/\/[^/]+\/api\/settings$/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        proxy: { type: '', host: '', port: '', user: '', passSet: false, passState: 'unset' },
        output: {
          format: 'cbz',
          chapterNameTemplate: '%NUMBERING% %CHAPTER%',
          unicodeReplacement: false,
          unicodeReplacementChar: '_',
          digitPadding: 0,
          removeMangaName: false,
        },
        favorites: { intervalMinutes: 60, checkAtStartup: true },
        performance: { requestTimeoutSeconds: 15, retryCount: 2, parallelChapters: 1, threadsPerChapter: 1 },
        retention: { days: 30 },
        filenamePolicy: { normalizePaths: false },
        diagnostics: { logEnabled: true, logLevel: 'info' },
        webhook: { url: '', secretSet: false, secretState: 'unset', events: { chapterDownloaded: true, favoritesDigest: true, failureDigest: true, chapterNew: true, jobFailed: true } },
        onboarding: { completed },
        browser: { enabled: false, url: '' },
      }),
    });
  });
  await page.route(/^https?:\/\/[^/]+\/api\/settings\/onboarding$/, (route): void => {
    if (route.request().method() === 'PUT') {
      completed = true;
    }
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });
}

test.describe('onboarding first-run flow', (): void => {
  test('empty inbox → card → row-level install → finish → flag set → card gone; Settings re-entry + webhook home', async ({
    page,
  }: {
    page: Page;
  }): Promise<void> => {
    await installMockApi(page);
    await installStatefulOnboarding(page);
    // Registry override (registered AFTER the shared mock so it wins):
    // the starter-set member is present, catalog-less and known-dead.
    await page.route(/^https?:\/\/[^/]+\/api\/modules$/, (route): void => {
      void route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ modules: [starterModule, fixtureModule], count: 2 }),
      });
    });

    const apiWrites: string[] = [];
    page.on('request', (request): void => {
      const method = request.method();
      if (method === 'POST' || method === 'PUT') {
        apiWrites.push(`${method} ${new URL(request.url()).pathname}`);
      }
    });

    // 1. Fresh data: the card rides the EMPTY inbox.
    await page.goto('/#/inbox', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('onboarding-card')).toBeVisible();
    await expect(page.getByTestId('inbox-empty')).toBeVisible();
    await expect(page.getByTestId('onboarding-card-title')).toHaveText('Choose your sites');
    // R7 (tsk-remote-papaya-folds): the caught-up card names W4's exit
    // as an action — Browse for something new, a real link.
    await expect(page.getByTestId('inbox-empty-browse')).toHaveAttribute('href', '#/browse');
    await expect(page.getByTestId('inbox-empty-browse')).toHaveText(/browse for something new/i);

    // 2. Open the flow: URL truth (?welcome=1&step=sites); the curated
    //    starter set renders registry-joined through the SHARED SiteRow
    //    (I3) and the dead starter DIMS (never disables).
    await page.getByTestId('onboarding-card-open').click();
    await expect(page).toHaveURL(/#\/inbox\?welcome=1&step=sites$/);
    await expect(page.getByTestId('onboarding-flow')).toBeVisible();
    await expect(page.getByTestId('onboarding-starter-list')).toContainText(STARTER_NAME);
    const starterRow = page.getByTestId(`onboarding-site-${STARTER_ID}`).locator('.site-row');
    await expect(starterRow).toHaveAttribute('data-unavailable', 'true');
    await expect(starterRow).toHaveAttribute('data-catalog', 'missing');

    // 3. The row-level Install action (R4/R6 — the ONE install path,
    //    the same progress toast as every surface) provisions the
    //    catalog through the EXISTING per-site machinery.
    await page.getByTestId(`install-catalog-${STARTER_ID}`).click();
    await expect
      .poll((): boolean => apiWrites.includes(`POST /api/sync/catalog/${STARTER_ID}`))
      .toBe(true);
    // The R6 terminal copy settles from the REST resolution.
    await expect(page.getByText(`${STARTER_NAME} catalog installed`)).toBeVisible();

    // 4. The preferred-sites star is the step's allowlist seam — the
    //    one-decision add, no batching behind the flow.
    await page.getByTestId(`prefer-toggle-${STARTER_ID}`).click();
    await expect
      .poll((): boolean => apiWrites.includes('PUT /api/preferred-sites'))
      .toBe(true);

    // 5. Continue advances WITHOUT waiting on installs (they settle in
    //    the background; continuing is never install-gated).
    await page.getByTestId('onboarding-install-continue').click();
    await expect(page).toHaveURL(/#\/inbox\?welcome=1&step=files$/);

    // 6. Files peek: display-only, the example filename per the frozen
    //    convention + the cbz default + the cadence pointer.
    await expect(page.getByTestId('onboarding-example-filename')).toHaveText('0004 Ch.002.2.cbz');
    await expect(page.getByTestId('onboarding-library-root')).toBeVisible();
    await expect(page.getByTestId('onboarding-cadence-link')).toHaveAttribute(
      'href',
      '#/settings?section=favorites',
    );
    await page.getByTestId('onboarding-files-continue').click();
    await expect(page).toHaveURL(/#\/inbox\?welcome=1&step=notify$/);

    // 7. Notify step: the embedded webhook surface (the SAME form that
    //    has its permanent Settings home).
    await expect(page.getByTestId('onboarding-webhook-form')).toBeVisible();

    // 8. Finish: the one-way flag write fires and Browse lands with
    //    the Add-by-URL paste box FOCUSED (follow-your-first-series).
    await page.getByTestId('onboarding-finish').click();
    await expect
      .poll((): boolean => apiWrites.includes('PUT /api/settings/onboarding'))
      .toBe(true);
    await expect(page).toHaveURL(/#\/browse$/);
    await expect(page.getByTestId('paste-url-add')).toBeVisible();
    await expect(page.locator('#paste-url-input')).toBeFocused();

    // 9. The card never shows again (the stateful flag says completed).
    await page.goto('/#/inbox', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('inbox-empty')).toBeVisible();
    await expect(page.getByTestId('onboarding-card')).toHaveCount(0);

    // 10. Settings re-entry re-opens the flow regardless of the flag,
    //     and the webhook settings form's PERMANENT home is reachable
    //     from Settings OUTSIDE the flow (deep-linkable section).
    await page.goto('/#/settings', { waitUntil: 'networkidle' });
    await page.getByTestId('settings-run-setup').click();
    await expect(page).toHaveURL(/#\/inbox\?welcome=1&step=sites$/);
    await expect(page.getByTestId('onboarding-flow')).toBeVisible();
    // Closing it returns the feed without re-showing the card.
    await page.getByTestId('onboarding-flow-close').click();
    await expect(page).toHaveURL(/#\/inbox$/);
    await expect(page.getByTestId('onboarding-card')).toHaveCount(0);
    await expect(page.getByTestId('inbox-empty')).toBeVisible();

    // 11. The webhook home: Settings → Webhook section renders the
    //     shared form outside the flow.
    await page.goto('/#/settings?section=webhook', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('settings-webhook-form')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Webhook' })).toBeVisible();
  });

  test('skipping from the card sets the same flag (a hint, never a gate)', async ({
    page,
  }: {
    page: Page;
  }): Promise<void> => {
    await installMockApi(page);
    await installStatefulOnboarding(page);
    await page.goto('/#/inbox', { waitUntil: 'networkidle' });

    await expect(page.getByTestId('onboarding-card')).toBeVisible();
    await page.getByTestId('onboarding-card-skip').click();

    await expect(page.getByTestId('onboarding-card')).toHaveCount(0);
    await expect(page.getByTestId('inbox-empty')).toBeVisible();
    // Reload: still gone — the skip set the flag exactly like a finish.
    await page.goto('/#/inbox', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('onboarding-card')).toHaveCount(0);
  });
});

/**
 * E2E — install-progress PARITY (UX-WORKFLOWS R6,
 * [tsk-obscure-drifter-orders]): ONE install action = ONE progress
 * experience. The install action's progress and terminal states are
 * THE SAME COPY on every surface that starts a catalog install — this
 * spec pins that parity across TWO surfaces end to end:
 *
 *   A. the settings hand-off (W3: search exclusion → 'Install site
 *      catalogs' → the registry's row-level action)
 *   B. the onboarding installer (the welcome flow's sites step — the
 *      SAME row-level action on the shared SiteRow)
 *
 * The pin is structural: both surfaces assert the IDENTICAL
 * expected-string constants (declared ONCE below) through the shared
 * `expectInstallProgressParity` helper — the opener, a WS-driven
 * phase, and the REST-settled terminal. If either surface drifts to a
 * bespoke copy, its assertion fails against the SAME strings the
 * other surface still passes.
 *
 * Frame control is explicit (the site-picker-smoke posture): the WS
 * mock records connections; the test pushes the phase frames at the
 * right moment (after the opener is asserted) and the REST settle is
 * HELD until the phase toast has been observed (a gate the test
 * releases — never a timer, which a loaded runner outlasts). Fully
 * offline. Runs under BOTH projects (R3 — mobile is a first-class
 * surface for the install action).
 */
import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { installMockApi, module as moduleFixture, entries } from './fixtures';

const PARITY_ID = '29826228ef9e4d1bad17f4c22e8d9951'; // MangaKatana (a curated starter)
const PARITY_NAME = 'MangaKatana';
const INSTALLED_ID = '9'.repeat(32);

// THE parity pin — ONE set of expected strings, asserted on EVERY
// surface (install-progress.tsx is the single source):
const OPENER = `Installing the ${PARITY_NAME} site catalog…`;
const PHASE = `${PARITY_NAME}: Downloading the site’s list…`;
const TERMINAL = `${PARITY_NAME} catalog installed`;

/** The registry: one installed site + the catalog-less parity site. */
function modulesBody(parityInstalled: boolean): object {
  return {
    modules: [
      { ...moduleFixture, id: INSTALLED_ID, name: 'AlphaReady', catalogInstalled: true },
      {
        ...moduleFixture,
        id: PARITY_ID,
        name: PARITY_NAME,
        catalogInstalled: parityInstalled,
        capabilities: { ...moduleFixture.capabilities, known_broken_flags: [] },
      },
    ],
    count: 2,
  };
}

interface ParityWs {
  /** Every live connection (frames broadcast to all hello'd sockets). */
  routes: WebSocketRoute[];
  /** Connections that completed the hello handshake. */
  helloed: Set<WebSocketRoute>;
}

/**
 * The WS mock: records connections + hellos, pushes NOTHING on its
 * own — the test pushes the phase frames at the deterministic moment.
 */
async function installParityWs(page: Page): Promise<ParityWs> {
  const ws: ParityWs = { routes: [], helloed: new Set() };
  await page.routeWebSocket(/^ws:\/\/[^/]+\/ws$/, (route): void => {
    ws.routes.push(route);
    route.onMessage((): void => {
      ws.helloed.add(route);
    });
  });
  return ws;
}

function pushSyncFrame(ws: ParityWs, frame: unknown): void {
  for (const route of ws.helloed) {
    route.send(JSON.stringify(frame));
  }
}

/**
 * STATEFUL surface mock: the registry flips when the install POST
 * lands — HELD until `releaseInstall()`, so the WS phase toast is
 * observed first (the former 500 ms setTimeout was the same latent
 * race tsk-daring-hurdle-kicks hit in site-picker-smoke: under load
 * the REST terminal could land before the phase was asserted).
 */
async function installParitySurface(
  page: Page,
  opts?: { readonly onboardingStateful?: boolean },
): Promise<{ installPosts: string[]; releaseInstall: () => void }> {
  await installMockApi(page);
  const installPosts: string[] = [];
  let parityInstalled = false;
  const held: Array<() => void> = [];

  await page.route(/^https?:\/\/[^/]+\/api\/modules$/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(modulesBody(parityInstalled)),
    });
  });
  await page.route(new RegExp(`^https?://[^/]+/api/sync/catalog/${PARITY_ID}$`), (route): void => {
    installPosts.push(`POST ${new URL(route.request().url()).pathname}`);
    // Held settle: the phase toast is visible between the pushed WS
    // frames and the REST terminal by construction.
    held.push((): void => {
      parityInstalled = true;
      void route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          result: { id: PARITY_ID, state: 'updated', dbSha: 'ab'.repeat(32), bytes: 4096 },
        }),
      });
    });
  });

  if (opts?.onboardingStateful === true) {
    // The onboarding surface: the flag starts false so the welcome
    // card renders (the settings default is completed:true).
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
      void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
  }

  return {
    installPosts,
    releaseInstall: (): void => {
      for (const fulfill of held.splice(0)) fulfill();
    },
  };
}

/** The toast locator — the transient half of the ONE experience. */
function toastText(page: Page, text: string) {
  return page.locator('[data-sonner-toaster]').getByText(text, { exact: true });
}

/**
 * THE parity helper: asserts the SAME three states on whatever
 * surface just fired the install. `wsHelloed` is the count of hello'd
 * connections observed BEFORE the click — the watcher's socket opens
 * on click, so the test first waits for its hello, then drives the
 * phase frames.
 */
async function expectInstallProgressParity(
  page: Page,
  ws: ParityWs,
  wsHelloedBefore: number,
  releaseInstall: () => void,
): Promise<void> {
  // start — the ONE opener, everywhere.
  await expect(toastText(page, OPENER)).toBeVisible();

  // progress — the WS-driven phase advances THE SAME toast.
  await expect
    .poll((): number => ws.helloed.size, { timeout: 10_000 })
    .toBeGreaterThan(wsHelloedBefore);
  pushSyncFrame(ws, {
    type: 'sync',
    id: '1',
    sync: { jobId: `catalog-sync:${PARITY_ID}`, moduleId: PARITY_ID, phase: 'checking' },
  });
  pushSyncFrame(ws, {
    type: 'sync',
    id: '2',
    sync: { jobId: `catalog-sync:${PARITY_ID}`, moduleId: PARITY_ID, phase: 'downloading', percent: 40 },
  });
  await expect(toastText(page, PHASE)).toBeVisible();

  // terminal — the REST resolution settles the SAME toast.
  releaseInstall();
  await expect(toastText(page, TERMINAL)).toBeVisible({ timeout: 10_000 });
}

test.describe('install-progress parity (R6: one install action, one progress experience)', (): void => {
  test('surface A — the settings hand-off: the row action renders the shared progress + terminal copy', async ({
    page,
  }: {
    page: Page;
  }): Promise<void> => {
    const { installPosts, releaseInstall } = await installParitySurface(page);
    const ws = await installParityWs(page);

    // The union search reports the parity site excluded (no catalog).
    await page.route(/^https?:\/\/[^/]+\/api\/search/, (route): void => {
      const q: string = new URL(route.request().url()).searchParams.get('q') ?? '';
      void route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          entries: q === '' ? [] : [...entries],
          facets: [{ siteId: INSTALLED_ID, siteName: 'AlphaReady', count: 1 }],
          warnings: [],
          excluded: [{ siteId: PARITY_ID, siteName: PARITY_NAME, reason: 'no-catalog' }],
        }),
      });
    });

    await page.goto('/#/browse?q=parity');
    await expect(page.getByTestId('search-excluded')).toBeVisible();
    await page.getByTestId('install-catalogs-handoff').click();
    await expect(page).toHaveURL(/#\/settings\?section=websites&catalog=missing/);

    // The row-level action (R4) — the SAME component the other
    // surfaces render.
    await expect(page.getByTestId(`install-catalog-${PARITY_ID}`)).toBeVisible();
    const wsHelloedBefore: number = ws.helloed.size;
    await page.getByTestId(`install-catalog-${PARITY_ID}`).click();
    await expectInstallProgressParity(page, ws, wsHelloedBefore, releaseInstall);
    expect(installPosts).toHaveLength(1);

    // R5: the settle also returns the visit to the origin (the same
    // REST event the terminal toast reports).
    await expect(page).toHaveURL(/#\/browse\?q=parity$/);
  });

  test('surface B — the onboarding installer: the SAME row action, the SAME copy', async ({
    page,
  }: {
    page: Page;
  }): Promise<void> => {
    const { installPosts, releaseInstall } = await installParitySurface(page, { onboardingStateful: true });
    const ws = await installParityWs(page);

    await page.goto('/#/inbox', { waitUntil: 'networkidle' });
    await expect(page.getByTestId('onboarding-card')).toBeVisible();
    await page.getByTestId('onboarding-card-open').click();
    await expect(page).toHaveURL(/#\/inbox\?welcome=1&step=sites$/);

    // AC2: the flow's starter rows ARE the shared SiteRow, carrying
    // the row-level 'Install catalog' action (R4) — never a bespoke
    // installer UI.
    await expect(page.getByTestId('onboarding-starter-list')).toContainText(PARITY_NAME);
    const starterRow = page.getByTestId(`onboarding-site-${PARITY_ID}`).locator('.site-row');
    await expect(starterRow).toHaveAttribute('data-catalog', 'missing');
    await expect(page.getByTestId(`install-catalog-${PARITY_ID}`)).toBeVisible();

    const wsHelloedBefore: number = ws.helloed.size;
    await page.getByTestId(`install-catalog-${PARITY_ID}`).click();
    await expectInstallProgressParity(page, ws, wsHelloedBefore, releaseInstall);
    expect(installPosts).toHaveLength(1);
  });
});

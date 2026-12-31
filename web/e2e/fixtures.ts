/**
 * E2E fixtures — the ENTIRE §10 API mocked at the network edge
 * (fixture-driven; the SPA talks to the real dev server, the API is
 * interception only). Shapes mirror the generated client types.
 */
import type { Page } from '@playwright/test';
import type { ModuleSummaryT, CatalogEntryT, InfoResponseT, JobT } from '../src/api/hooks';

/** Re-exported for specs (e.g. site-picker-smoke) that build fixture modules. */
export type { ModuleSummaryT } from '../src/api/hooks';

export const CATALOG_ID = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
export const MODULE_ID = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';

export const entries: CatalogEntryT[] = [
  {
    link: '/manga/alpha',
    title: 'Alpha Quest',
    alttitles: '',
    authors: 'Author A',
    artists: '',
    genres: 'Action',
    status: 'Ongoing',
    summary: '',
    numChapter: 10,
    jdn: 2,
  },
  {
    link: '/manga/beta',
    title: 'Beta Trails',
    alttitles: '',
    authors: 'Author B',
    artists: '',
    genres: 'Drama',
    status: 'Complete',
    summary: '',
    numChapter: 5,
    jdn: 1,
  },
];

export const module: ModuleSummaryT = {
  id: MODULE_ID,
  name: 'FixtureSite',
  rootURL: 'https://fixtures.example',
  category: 'Fixtures',
  accountSupport: true,
  file: 'modules/FixtureSite.lua',
  enabled: true,
  proxy: null,
  catalogInstalled: true,
  preferred: false,
  availability: { status: 'unknown', checkedAt: null, reason: null },
  options: [
    { name: 'Auto-skip pages', caption: '', kind: 'checkbox', defaultValue: false },
    { name: 'Quality', caption: '', kind: 'combobox', defaultValue: 1, items: ['low', 'medium', 'high'] },
  ],
  capabilities: {
    requires_subprocess: false,
    requires_browser: true,
    bypass_python_gated: false,
    requires_imagepuzzle: false,
    requires_mangafoxwatermark: false,
    events: [],
    known_broken_flags: ['cloudflare-loop'],
    live_scrape_fallback: false,
  },
};

/**
 * Catalog-required rows from the real FMD2 registry (ARESManga.lua,
 * AzoraManga.lua) plus a long-named one, with the plain capability set
 * most real sites have. In the site picker at 390 and 360 px the
 * identity + Install button filled the line, so the "preferred" star
 * wrapped onto a line of its own as a 44 x 16 px target (v1.0.0-rc1
 * audit GAP 1).
 */
export const starWrapModules: readonly ModuleSummaryT[] = [
  { id: '1fd00c70f0b04a5e91eaf59b3e73de25', name: 'ARESManga', rootURL: 'https://fl-ares.com', category: 'Arabic-Scanlation' },
  { id: '27c2c6db9ce24942a89a28aa6c6ed35d', name: 'Azora Manga', rootURL: 'https://azorafly.com', category: 'Arabic-Scanlation' },
  { id: '5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a', name: 'Tenshi Scanlations Reader', rootURL: 'https://reader.tenshi-scans.example', category: 'English-Scanlation' },
].map((row): ModuleSummaryT => ({
  ...module,
  ...row,
  file: `modules/${row.name.replace(/ /g, '')}.lua`,
  catalogInstalled: false,
  options: [],
  capabilities: { ...module.capabilities, requires_browser: false, known_broken_flags: [] },
}));

export const info: InfoResponseT = {
  title: 'Alpha Quest',
  moduleId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  altTitles: 'Alpha Quest (Alt)',
  authors: 'Author A',
  artists: 'Artist B',
  genres: 'Action, Adventure',
  status: 'Ongoing',
  summary: 'The alpha fixture manga.',
  coverLink: '',
  url: 'https://fixtures.example/manga/alpha',
  link: '/manga/alpha',
  chapterLinks: ['/manga/alpha/ch-1', '/manga/alpha/ch-2'],
  chapterNames: ['Chapter 1: The Beginning', 'Chapter 2: The Middle'],
  numChapter: 2,
  downloaded: [],
};

export const job: JobT = {
  id: 'e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
  type: 'download',
  moduleId: MODULE_ID,
  payload: { mangaTitle: 'Alpha Quest', chapterName: 'Chapter 1: The Beginning' },
  state: 'queued',
  priority: 0,
  createdAt: '2026-11-13T00:00:00Z',
  updatedAt: '2026-11-13T00:00:00Z',
};

function json(body: unknown, status = 200): { status: number; contentType: string; body: string } {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

/** The default GET /api/settings body (every Settings section's groups). */
export const settingsFixture = {
  proxy: { type: '', host: '', port: '', user: '', passSet: false, passState: 'unset' },
  output: {
    format: 'zip',
    chapterNameTemplate: '',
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
  // [salted-pintail-shines] the onboarding group rides settings:
  // COMPLETED by default so no unrelated spec ever sees the
  // first-run card (the onboarding spec overrides this route
  // with its own stateful false→true mock).
  onboarding: { completed: true },
  browser: { enabled: false, url: '' },
};

// Route patterns are ANCHORED to the API root so they never match the
// SPA's own /src/api/* modules (a bare '**/api/**' glob would).
const API = (suffix: string): RegExp => new RegExp(`^https?://[^/]+/api/${suffix}`);

/**
 * Install the fixture-driven mock API for a page: every §10 route the
 * SPA can hit during the smoke run is answered from these fixtures.
 */
export async function installMockApi(page: Page): Promise<void> {
  // Catch-all FIRST: Playwright matches routes in reverse (registration)
  // order, so the specific fixtures below take precedence over it.
  await page.route(API(''), (route): void => {
    void route.fulfill(
      json(
        {
          error: {
            code: 'not_found',
            message: `unmocked ${route.request().method()} ${new URL(route.request().url()).pathname}`,
          },
        },
        404,
      ),
    );
  });
  await page.route(API('modules'), (route): void => {
    void route.fulfill(json({ modules: [module], count: 1 }));
  });
  // [v0.5 integration] GET /api/accounts — no stored accounts. Never
  // mocked before: the 404 catch-all answered it, and the SPA's old
  // blanket `retry: 2` kept the query pending through the screenshot, so
  // the Settings fixtures caught the account cards by accident. Since
  // tsk-linear-bloom-sings a typed 404 envelope surfaces at once (no
  // retry), which rendered "not_found unmocked GET /api/accounts" in
  // place of the cards. The mock now states the empty list explicitly.
  // Anchored with `(\?|$)` so /api/accounts/:id routes stay unmocked.
  await page.route(/^https?:\/\/[^/]+\/api\/accounts(\?|$)/, (route): void => {
    if (route.request().method() !== 'GET') {
      void route.fallback();
      return;
    }
    void route.fulfill(json({ accounts: [], count: 0 }));
  });
  // [salted-pintail-shines] the HOME route's feed: an EMPTY new view
  // by default (the caught-up state) so specs landing on the inbox
  // see the real surface (specs layer stateful variants over this).
  await page.route(API('inbox'), (route): void => {
    const view = new URL(route.request().url()).searchParams.get('view') ?? 'new';
    void route.fulfill(json({ view, newCount: 0, entries: [] }));
  });
  // [fuzzy-javelin-pearls] preferred-sites allowlist: empty default
  // (the search home's scope selector reads it on every mount); PUT
  // echoes the submitted list so star-toggle flows round-trip.
  await page.route(API('preferred-sites$'), (route): void => {
    if (route.request().method() === 'PUT') {
      const body = JSON.parse(route.request().postData() ?? '{"sites":[]}') as {
        sites?: string[];
      };
      void route.fulfill(json({ sites: body.sites ?? [] }));
      return;
    }
    void route.fulfill(json({ sites: [] }));
  });
  // [parity-sweep] Settings groups + About version: the default GETs
  // every Settings section issues (kept deterministic for fixtures).
  // ANCHORED (`settings$`) — an unanchored pattern would also swallow
  // /api/settings/api-token with this body (no token/mode fields) and
  // crash ApiTokenSection's mask(); the subpath gets its own route.
  await page.route(API('settings$'), (route): void => {
    void route.fulfill(json(settingsFixture));
  });
  // [salted-pintail-shines] per-site catalog provision (the onboarding
  // installer + any auto-provision flow): echo the module id back in
  // the terminal 'updated' state.
  await page.route(API('sync/catalog/[^/]+$'), (route): void => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1) ?? '';
    void route.fulfill(json({ result: { state: 'updated', id, dbSha: '01', bytes: 1 } }));
  });
  // [file-state] neutral library file-state defaults: the manga page's
  // Files section + the Library page's rescan state stay quiet (empty)
  // unless a spec overrides them with its own routes.
  await page.route(API('library/title-files'), (route): void => {
    void route.fulfill(
      json({
        moduleId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        url: 'https://fixtures.example/manga/alpha',
        // [visual-baseline stability] a fixed wall-clock stamp here drifts
        // the manga page's VISIBLE "Verified N h ago" line (FilesSection
        // header) past every hour rollover, staling the committed manga
        // fixtures within the hour they were shot. Serve a FIXED OFFSET
        // from mock-install time instead: the rendered label is
        // invariantly "Verified 2 h ago" at any run time.
        verifiedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
        files: [],
        orphans: [],
      }),
    );
  });
  await page.route(API('library/rescan'), (route): void => {
    void route.fulfill(json({ report: null }));
  });
  // R4 API-token state: the SettingsPage fetches this on every render
  // (ApiTokenSection). Deterministic answer — a real deployment ALWAYS
  // carries a token now (*arr semantics: generated on first boot; the
  // app is open, token-only).
  await page.route(API('settings/api-token'), (route): void => {
    void route.fulfill(json({ token: 'e'.repeat(64), envManaged: false }));
  });
  await page.route(/\/healthz$/, (route): void => {
    void route.fulfill(json({ status: 'ok', version: '0.3.0-e2e' }));
  });
  await page.route(API('catalog/[^/]+/latest'), (route): void => {
    const url = new URL(route.request().url());
    const pageParam = Number(url.searchParams.get('page') ?? '1');
    if (pageParam === 1) {
      void route.fulfill(json({ entries: [entries[0]], total: 2 }));
    } else {
      void route.fulfill(json({ entries: [entries[1]], total: 2 }));
    }
  });
  await page.route(API('catalog/[^/]+/search'), (route): void => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor === null) {
      void route.fulfill(json({ entries: [entries[0]], nextCursor: 'c1', total: 2 }));
    } else {
      void route.fulfill(json({ entries: [entries[1]], total: 2 }));
    }
  });
  await page.route(API('info'), (route): void => {
    void route.fulfill(json(info));
  });
  await page.route(API('jobs\\?'), (route): void => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get('cursor');
    if (cursor === null) {
      void route.fulfill(json({ jobs: [job], nextCursor: 'c9' }));
    } else {
      void route.fulfill(json({ jobs: [] }));
    }
  });
  await page.route(API('jobs/download'), (route): void => {
    void route.fulfill(json({ job }, 201));
  });
  // Browse row-menu batch download-all: fresh 201, replay 200 (specs
  // layer stateful variants over this).
  await page.route(API('jobs/download/batch'), (route): void => {
    void route.fulfill(json({ jobs: [job, { ...job, id: 'e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b1' }], replayed: false }, 201));
  });
  // Entry rows derive favorited-ness from this list on mount.
  await page.route(API('favorites'), (route): void => {
    if (route.request().method() === 'GET') {
      void route.fulfill(json({ favorites: [] }));
    } else {
      void route.fulfill(json({ favorite: {} }, 201));
    }
  });
  await page.route(API('sync/modules'), (route): void => {
    void route.fulfill(
      json({
        ok: true,
        summary: {
          treeSha: 'deadbeefcafe',
          totalFiles: 3,
          registeredFiles: 3,
          failedFiles: 0,
          totalModules: 3,
          failures: [],
          knownBroken: {},
          eventCoverage: {},
        },
      }),
    );
  });
  await page.route(API('sync/catalog/all'), (route): void => {
    void route.fulfill(
      json({ ok: true, results: [{ id: CATALOG_ID, state: 'unchanged', dbSha: '01', bytes: 1 }] }),
    );
  });
}

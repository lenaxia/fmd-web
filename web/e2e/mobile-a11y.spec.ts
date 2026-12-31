/**
 * MOBILE + ACCESSIBILITY AUDIT (story 28, tsk-upland-pamphlet-restricts):
 * every primary page and every Browse state, in BOTH themes, at the
 * phone widths 390 and 360 (mobile project) and at 1280 (desktop
 * project), must hold five facts:
 *
 *  1. no horizontal overflow (WCAG 1.4.10 reflow) — with LONG,
 *     unbroken titles in every list, because short fixture titles hid
 *     the +130 px search-row overflow the validator measured;
 *  2. axe-core (default rule set) reports zero serious/critical
 *     violations — contrast, names, landmarks, list structure…;
 *  3. exactly one <h1>, and it is the page's own title (not the brand);
 *  4. a page-specific document.title ("<page> · FMD Web");
 *  5. a skip link is the first tab stop and moves focus into <main>.
 *
 * A separate case pins prefers-reduced-motion: with the preference
 * set, an animated overlay (the command palette dialog, on every
 * viewport) runs no animation or transition.
 *
 * Fully offline: the fixture mock API plus the long-title overrides
 * below.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page, type Route } from '@playwright/test';
import {
  MODULE_ID,
  entries,
  info as infoFixture,
  installMockApi,
  job as jobFixture,
  module as moduleFixture,
  settingsFixture,
  starWrapModules,
} from './fixtures';
import type { FavoriteT } from '../src/api/hooks';

/** The validator's real overflow culprit, plus one unbroken token
 * (a URL-ish slug) that only wraps with overflow-wrap:anywhere. */
const LONG_TITLE =
  'One Piece - Johnny & Yosaku Become Pirate Hunters Again (Doujinshi) Extended Edition Volume Collection';
const LONG_TOKEN = 'Supercalifragilisticexpialidocious_Unbroken_Title_Without_Any_Spaces_At_All';

function json(body: unknown, status = 200): { status: number; contentType: string; body: string } {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

const NOW = '2026-11-13T00:00:00Z';

/*
 * REALISTIC data (round 2, PR #23 review): never sanitized to make axe
 * pass. The registry carries every row state the UI renders — known
 * broken (dimmed, with the destructive badge), unreachable and blocked
 * (dimmed), catalog missing (Install), disabled, a same-name mirror
 * pair, and every capability badge. Lists carry long titles, unbroken
 * tokens and every status/state/chip variant.
 */
const CAPS = moduleFixture.capabilities;
/** The browsable site the entries / manga routes open (the fixture site itself is known broken). */
const SITE_ID = 'c'.repeat(32);
const MODULES = [
  // FixtureSite: known broken (cloudflare-loop) + needs browser + account.
  { ...moduleFixture },
  {
    ...moduleFixture,
    id: SITE_ID,
    name: 'CleanReader',
    category: 'English',
    preferred: true,
    availability: { status: 'reachable', checkedAt: NOW, reason: null },
    capabilities: { ...CAPS, known_broken_flags: [], requires_browser: false, requires_subprocess: true, bypass_python_gated: true, live_scrape_fallback: true },
  },
  { ...moduleFixture, id: 'd'.repeat(32), name: 'MissingCatalog', category: 'English', catalogInstalled: false, capabilities: { ...CAPS, known_broken_flags: [] } },
  {
    ...moduleFixture,
    id: 'e'.repeat(32),
    name: 'DeadSite',
    category: 'Raw',
    availability: { status: 'unreachable', checkedAt: NOW, reason: 'connect ECONNREFUSED 203.0.113.9:443' },
    capabilities: { ...CAPS, known_broken_flags: [] },
  },
  {
    ...moduleFixture,
    id: 'b'.repeat(32),
    name: 'ShieldedSite',
    category: 'Spanish',
    availability: { status: 'blocked', checkedAt: NOW, reason: 'HTTP 403 cf-mitigated: challenge' },
    capabilities: { ...CAPS, known_broken_flags: [] },
  },
  { ...moduleFixture, id: '9'.repeat(32), name: 'SwitchedOff', category: 'English', enabled: false, capabilities: { ...CAPS, known_broken_flags: [] } },
  { ...moduleFixture, id: 'a'.repeat(32), name: 'MangaPark', category: 'English', capabilities: { ...CAPS, known_broken_flags: [] } },
  { ...moduleFixture, id: '8'.repeat(32), name: 'MangaPark', category: 'English', rootURL: 'https://mangapark-mirror.example', catalogInstalled: false, capabilities: { ...CAPS, known_broken_flags: ['madara.run_html_load'] } },
  ...starWrapModules,
];

const ENTRIES = [
  { ...entries[0], title: LONG_TITLE, authors: 'An Author With A Very Long Pen Name Indeed', status: 'Ongoing', jdn: 99_999_999 },
  { ...entries[1], title: LONG_TOKEN, status: 'Completed' },
  { ...entries[0], link: '/manga/empty', title: 'Zero Chapter Placeholder', numChapter: 0, status: 'Updating', authors: '' },
];

const UNION = [
  { ...ENTRIES[0], site: SITE_ID, siteName: 'CleanReader', relevance: { tier: 'exact', deprioritized: false } },
  { ...ENTRIES[1], site: MODULE_ID, siteName: 'FixtureSite', relevance: { tier: 'prefix', deprioritized: false }, cover: 'https://cdn.example/c.jpg' },
  { ...ENTRIES[2], site: 'e'.repeat(32), siteName: 'DeadSite', relevance: { tier: 'substring', deprioritized: true } },
];

const FAVORITE: FavoriteT = {
  id: `${MODULE_ID}/manga/alpha`,
  moduleId: MODULE_ID,
  url: '/manga/alpha',
  title: LONG_TITLE,
  status: 'Ongoing',
  enabled: true,
  autoDownload: true,
  currentChapter: 12,
  saveTo: `custom/${LONG_TOKEN}`,
  dateAdded: '2026-11-12T00:00:00Z',
  coverLink: null,
  lastCheck: NOW,
  lastUpdated: NOW,
  newChapterCount: 3,
  unseenCount: 0,
};
const FAVORITES: FavoriteT[] = [
  FAVORITE,
  { ...FAVORITE, id: `${SITE_ID}/manga/b`, moduleId: SITE_ID, url: '/manga/b', title: LONG_TOKEN, enabled: false, autoDownload: false, status: 'Completed', newChapterCount: 0 },
  { ...FAVORITE, id: `${SITE_ID}/manga/c`, moduleId: SITE_ID, url: '/manga/c', title: null, status: null, currentChapter: null, lastCheck: null, saveTo: null, newChapterCount: 0 },
];

const JOBS = [
  { ...jobFixture, state: 'running', progress: { stage: 'download', done: 3, total: 40 }, payload: { mangaTitle: LONG_TITLE, chapterName: `Chapter 1: ${LONG_TOKEN}` } },
  { ...jobFixture, id: 'f'.repeat(32), state: 'failed', failureKind: 'net', error: `GetPageNumber produced no pages for https://fixtures.example/${LONG_TOKEN}`, payload: { mangaTitle: LONG_TOKEN, chapterName: 'Chapter 2' } },
  { ...jobFixture, id: '1'.repeat(32), state: 'queued', paused: true, payload: { mangaTitle: 'Held Series', chapterName: 'Chapter 3' } },
  { ...jobFixture, id: '2'.repeat(32), state: 'retry', payload: { mangaTitle: 'Retrying Series', chapterName: 'Chapter 4' } },
  { ...jobFixture, id: '3'.repeat(32), state: 'done', progress: { stage: 'finalize', done: 2, total: 2, libraryPath: '/library/x/0001.cbz' }, payload: { mangaTitle: 'Done Series', chapterName: 'Chapter 5' } },
  { ...jobFixture, id: '4'.repeat(32), state: 'cancelled', payload: { mangaTitle: 'Stopped Series', chapterName: 'Chapter 6' } },
  { ...jobFixture, id: '5'.repeat(32), state: 'queued', payload: { mangaTitle: 'Waiting Series', chapterName: 'Chapter 7' } },
];

const INBOX = [
  { chapterKey: 'k1', moduleId: MODULE_ID, mangaKey: FAVORITE.id, mangaUrl: '/manga/alpha', mangaTitle: LONG_TITLE, coverLink: null, chapterLink: '/manga/alpha/ch-9', chapterLabel: `Ch. 9 ${LONG_TOKEN}`, detectedAt: NOW, seenAt: null },
  { chapterKey: 'k2', moduleId: SITE_ID, mangaKey: 'm2', mangaUrl: '/manga/b', mangaTitle: null, coverLink: null, chapterLink: '/manga/b/ch-1', chapterLabel: '', detectedAt: NOW, seenAt: null },
];

function triage(): unknown {
  const job = (id: string, error: string, kind: string): unknown => ({ id, mangaTitle: LONG_TITLE, chapterName: LONG_TOKEN, error, failureKind: kind, updatedAt: NOW });
  return {
    failedTotal: 4,
    generatedAt: NOW,
    groups: [
      { cause: 'site_dead', count: 1, sites: [{ moduleId: 'e'.repeat(32), siteName: 'DeadSite', availability: MODULES[3]?.availability, jobs: [job('11', 'connect ECONNREFUSED', 'net')] }] },
      { cause: 'antibot', count: 1, sites: [{ moduleId: 'b'.repeat(32), siteName: 'ShieldedSite', availability: MODULES[4]?.availability, jobs: [job('12', 'HTTP 403 challenge', 'net')] }] },
      { cause: 'throttled', count: 0, sites: [] },
      { cause: 'module_broken', count: 1, sites: [{ moduleId: MODULE_ID, siteName: 'FixtureSite', availability: { status: 'unknown', checkedAt: null, reason: null }, jobs: [job('13', `GetPageNumber produced no pages for https://fixtures.example/${LONG_TOKEN}`, 'net')] }] },
      { cause: 'engine_fault', count: 0, sites: [] },
      { cause: 'other', count: 1, sites: [{ moduleId: SITE_ID, siteName: null, availability: { status: 'unknown', checkedAt: null, reason: null }, jobs: [job('14', 'unknown failure', 'net')] }] },
    ],
  };
}

async function installRealisticApi(page: Page): Promise<void> {
  await page.route(/^https?:\/\/[^/]+\/api\/readyz$/, (route: Route): void => {
    void route.fulfill(json({ ready: true, reason: 'ready' }));
  });
  await page.routeWebSocket(/^ws:\/\/[^/]+\/ws$/, (ws): void => {
    ws.onMessage((): void => {});
  });
  await page.route(/^https?:\/\/[^/]+\/api\/modules$/, (route: Route): void => {
    void route.fulfill(json({ modules: MODULES, count: MODULES.length }));
  });
  await page.route(/^https?:\/\/[^/]+\/api\/preferred-sites$/, (route: Route): void => {
    void route.fulfill(json({ sites: [SITE_ID, 'e'.repeat(32)] }));
  });
  await page.route(/^https?:\/\/[^/]+\/api\/search/, (route: Route): void => {
    void route.fulfill(
      json({
        entries: UNION,
        facets: [
          { siteId: SITE_ID, siteName: 'CleanReader', count: 1 },
          { siteId: MODULE_ID, siteName: 'FixtureSite', count: 1 },
          { siteId: 'e'.repeat(32), siteName: 'DeadSite', count: 1 },
        ],
        warnings: [{ siteId: 'b'.repeat(32), siteName: 'ShieldedSite', code: 'antibot', message: 'blocked by an anti-bot challenge' }],
        excluded: [],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/catalog\/[^/]+\/latest/, (route: Route): void => {
    void route.fulfill(json({ entries: ENTRIES, total: ENTRIES.length, source: 'catalog' }));
  });
  await page.route(/^https?:\/\/[^/]+\/api\/info$/, (route: Route): void => {
    void route.fulfill(
      json({
        ...infoFixture,
        moduleId: SITE_ID,
        title: LONG_TITLE,
        chapterNames: [`Chapter 1: ${LONG_TOKEN}`, 'Chapter 2: The Middle', 'Chapter 3'],
        chapterLinks: ['/manga/alpha/ch-1', '/manga/alpha/ch-2', '/manga/alpha/ch-3'],
        numChapter: 3,
        // Every badge state the manga page renders (v0.7.0 audit GAP 1,
        // PR #46 review): chapter rows ch-1 none, ch-2 downloaded, ch-3
        // missing (the FMD2-history-import case: ledger says downloaded,
        // no file) — both badges on the downloaded row's own tint — and,
        // in the Files section below, downloaded / missing / orphan.
        downloaded: ['/manga/alpha/ch-2', '/manga/alpha/ch-3'],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/library\/title-files/, (route: Route): void => {
    void route.fulfill(
      json({
        moduleId: SITE_ID,
        url: 'https://fixtures.example/manga/alpha',
        verifiedAt: NOW,
        files: [
          { id: '9', chapterLink: '/manga/alpha/ch-2', fileName: 'Chapter 2.cbz', path: `library/${LONG_TOKEN}/0002.cbz`, bytes: 2048, state: 'downloaded', verifiedAt: NOW },
          { id: '10', chapterLink: '/manga/alpha/ch-3', fileName: 'Chapter 3.cbz', path: `library/${LONG_TOKEN}/0003.cbz`, state: 'missing', verifiedAt: NOW },
        ],
        orphans: [{ path: `library/${LONG_TOKEN}/untracked-legacy.cbz`, absolutePath: `/srv/fmd/library/${LONG_TOKEN}/untracked-legacy.cbz`, bytes: 512, mtime: NOW }],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/jobs\?/, (route: Route): void => {
    void route.fulfill(json({ jobs: JOBS }));
  });
  await page.route(/^https?:\/\/[^/]+\/api\/favorites(\?|$)/, (route: Route): void => {
    if (route.request().method() === 'GET') {
      void route.fulfill(json({ favorites: FAVORITES }));
      return;
    }
    void route.fallback();
  });
  await page.route(/^https?:\/\/[^/]+\/api\/inbox/, (route: Route): void => {
    const view = new URL(route.request().url()).searchParams.get('view') ?? 'new';
    void route.fulfill(json({ view, newCount: INBOX.length, entries: INBOX }));
  });
  await page.route(/^https?:\/\/[^/]+\/api\/library(\?|$)/, (route: Route): void => {
    void route.fulfill(
      json({
        files: [
          { id: '7', moduleId: MODULE_ID, manga: LONG_TITLE, fileName: `${LONG_TOKEN} Chapter 1 The Beginning.zip`, bytes: 1258291, createdAt: NOW, state: 'downloaded', verifiedAt: NOW, path: `library/${LONG_TOKEN}/0001.zip` },
          { id: '8', moduleId: SITE_ID, manga: 'Missing File Series', fileName: 'Chapter 2.cbz', bytes: 1024, createdAt: NOW, state: 'missing', verifiedAt: NOW, path: 'library/Missing/0002.cbz' },
        ],
        // served under ?filter=orphans (the orphan badge, PR #46 review)
        orphans: [{ path: 'library/Legacy/untracked-legacy.cbz', absolutePath: '/srv/fmd/library/Legacy/untracked-legacy.cbz', bytes: 512, mtime: NOW }],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/triage$/, (route: Route): void => {
    void route.fulfill(json(triage()));
  });
}

const MANGA_ROUTE = `/#/manga?catalog=${SITE_ID}&module=${SITE_ID}&url=${encodeURIComponent(
  'https://fixtures.example/manga/alpha',
)}&title=${encodeURIComponent(LONG_TITLE)}`;

interface PageCase {
  readonly name: string;
  readonly route: string;
  /** The page's own title: the text of its single <h1>. */
  readonly h1: string;
  /** The tab title's page part ("<page> · FMD Web"); defaults to `h1`. */
  readonly tab?: string;
  readonly ready: (page: Page) => Promise<void>;
  /**
   * Non-text state indicators on the page (WCAG 1.4.11, 3:1), which axe
   * does not measure: each is checked at rest and hovered.
   */
  readonly nonText?: readonly { readonly name: string; readonly selector: string }[];
}

/** The site picker's pressed "preferred" toggle (the fixture prefers SITE_ID and DeadSite). */
const PREFERRED_STAR = `[data-testid="prefer-toggle-${SITE_ID}"][aria-pressed="true"]`;

const PAGES: readonly PageCase[] = [
  {
    name: 'inbox',
    route: '/#/inbox',
    h1: 'Inbox',
    ready: async (page): Promise<void> => {
      await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
    },
  },
  {
    name: 'search home (union results)',
    route: '/#/browse?q=one',
    h1: 'Browse',
    ready: async (page): Promise<void> => {
      await expect(page.getByRole('button', { name: new RegExp(`^${LONG_TITLE.slice(0, 20)}`) }).first()).toBeVisible();
    },
  },
  {
    name: 'browse home (recents, no query)',
    route: '/#/browse',
    h1: 'Browse',
    ready: async (page): Promise<void> => {
      await expect(page.getByLabel('Add by URL')).toBeVisible();
    },
  },
  {
    name: 'all-sites union (covers, exact + de-prioritized rows)',
    route: '/#/browse?allsites=1&q=one',
    h1: 'Search',
    ready: async (page): Promise<void> => {
      await expect(page.locator('[data-deprioritized="true"]').first()).toBeVisible();
    },
  },
  {
    name: 'site picker',
    route: '/#/browse?sites=1',
    h1: 'Browse sites',
    ready: async (page): Promise<void> => {
      await expect(page.getByText('FixtureSite').first()).toBeVisible();
      await expect(page.locator(PREFERRED_STAR).first()).toBeVisible();
    },
    // v0.7.0 audit GAP 11: the pressed star measured 2.05:1 in light.
    nonText: [{ name: 'pressed "preferred site" star', selector: PREFERRED_STAR }],
  },
  {
    name: 'site entries',
    route: `/#/browse?site=${SITE_ID}`,
    h1: 'Browse',
    tab: 'CleanReader · Browse',
    ready: async (page): Promise<void> => {
      await expect(page.getByRole('button', { name: new RegExp(`^${LONG_TITLE.slice(0, 20)}`) }).first()).toBeVisible();
    },
  },
  {
    // Round 3 (PR #23 review): an ACTIVE filter — an excluded genre — so
    // the Filters toggle carries its count and the chip row its
    // line-through excluded chip. The toggle's old aria-label ("Filters,
    // 1 active") failed label-in-name against the visible "Filters 1".
    name: 'site entries with an active (excluded-genre) filter',
    route: `/#/browse?site=${SITE_ID}&cgenres=-Action`,
    h1: 'Browse',
    tab: 'CleanReader · Browse',
    ready: async (page): Promise<void> => {
      await expect(page.locator('[data-excluded="true"]').first()).toBeVisible();
    },
  },
  {
    name: 'manga',
    route: MANGA_ROUTE,
    h1: LONG_TITLE,
    ready: async (page): Promise<void> => {
      await expect(page.getByText(/Chapters \(3\)/)).toBeVisible();
      await expect(page.locator('.chapter-list [data-state="downloaded"]')).toBeVisible();
      await expect(page.locator('.chapter-list [data-state="missing"]')).toBeVisible();
      for (const state of ['downloaded', 'missing', 'orphan']) {
        await expect(page.locator(`.files-row .file-state-badge[data-state="${state}"]`)).toBeVisible();
      }
    },
  },
  {
    name: 'favorites',
    route: '/#/favorites',
    h1: 'Favorites',
    ready: async (page): Promise<void> => {
      await expect(page.getByText(LONG_TITLE).first()).toBeVisible();
    },
  },
  {
    name: 'downloads',
    route: '/#/downloads',
    h1: 'Downloads',
    ready: async (page): Promise<void> => {
      await expect(page.getByText(LONG_TOKEN).first()).toBeVisible();
    },
  },
  {
    name: 'library',
    route: '/#/library',
    h1: 'Library',
    ready: async (page): Promise<void> => {
      await expect(page.getByText(LONG_TITLE).first()).toBeVisible();
      await expect(page.locator('.library-row .file-state-badge[data-state="missing"]')).toBeVisible();
    },
  },
  {
    name: 'library orphans',
    route: '/#/library?filter=orphans',
    h1: 'Library',
    ready: async (page): Promise<void> => {
      await expect(page.locator('.library-row .file-state-badge[data-state="orphan"]')).toBeVisible();
    },
  },
  {
    name: 'attention',
    route: '/#/attention',
    h1: 'Attention',
    ready: async (page): Promise<void> => {
      await expect(page.getByText(LONG_TITLE).first()).toBeVisible();
    },
  },
  {
    name: 'settings',
    route: '/#/settings',
    h1: 'Settings',
    ready: async (page): Promise<void> => {
      const sites = page.getByRole('list', { name: 'Sites' });
      await expect(sites.getByText('FixtureSite', { exact: true })).toBeVisible();
      // The dimmed state is ON the page: the known-broken badge renders.
      await expect(sites.getByText('not working', { exact: true }).first()).toBeVisible();
    },
  },
];

test.beforeEach(async ({ page }: { page: Page }): Promise<void> => {
  await installMockApi(page);
  await installRealisticApi(page);
  await page.addInitScript(
    ([siteId, title]): void => {
      window.localStorage.setItem('fmd.recent-sites', JSON.stringify([{ id: siteId, name: 'CleanReader' }]));
      window.localStorage.setItem(
        'fmd.recent-manga',
        JSON.stringify([{ moduleId: siteId, url: 'https://fixtures.example/manga/alpha', title }]),
      );
    },
    [SITE_ID, LONG_TITLE] as const,
  );
});

/** axe's default rule set (WCAG 2.0/2.1 A/AA plus best practices) PLUS
 * WCAG 2.2 AA target-size (2.5.8), reduced to the serious/critical
 * findings with enough context to act on. axe ships target-size off by
 * default: without it here no case could see an undersized control
 * (the palette's 16 px close button passed every overlay case — PR #57
 * review). The run fails if target-size did not actually run. */
/** Resolves once the page has stopped scrolling (scrollY unchanged for
 * 12 frames, about 200 ms; gives up after 5 s). A ?section= deep link
 * smooth-scrolls about 2,800 px once the module list is ready, and that
 * scroll is still running when the case's fixed 300 ms wait ends. axe
 * target-size counts the sticky section nav as an obscuring target, so
 * a mid-scroll sample flags whatever field is passing under the nav at
 * that instant: #output-unicode-char at 64x19.7 on main's run
 * 52856656041 (theme=light only, by timing). Every axe run here samples
 * the settled page. */
async function settleScroll(page: Page): Promise<void> {
  await page.evaluate(async (): Promise<void> => {
    const frame = (): Promise<void> =>
      new Promise<void>((resolve): void => {
        requestAnimationFrame((): void => {
          resolve();
        });
      });
    const deadline: number = performance.now() + 5_000;
    let last = Number.NaN;
    let still = 0;
    while (still < 12 && performance.now() < deadline) {
      await frame();
      still = window.scrollY === last ? still + 1 : 0;
      last = window.scrollY;
    }
  });
}

async function axeBlocking(page: Page): Promise<string[]> {
  await settleScroll(page);
  const results = await new AxeBuilder({ page }).options({ rules: { 'target-size': { enabled: true } } }).analyze();
  const ran = [...results.passes, ...results.violations, ...results.incomplete, ...results.inapplicable].some(
    (r): boolean => r.id === 'target-size',
  );
  if (!ran) {
    return ['target-size (critical): the rule did not run — the axe options no longer enable it'];
  }
  return results.violations
    .filter((v): boolean => v.impact === 'serious' || v.impact === 'critical')
    .map(
      (v): string =>
        `${v.id} (${v.impact ?? ''}): ${v.nodes
          .slice(0, 4)
          .map((n): string => `${n.target.join(' ')} → ${n.html.slice(0, 160)} [${(n.failureSummary ?? '').replace(/\s+/g, ' ').slice(0, 200)}]`)
          .join(' ;; ')}`,
    );
}

/** Width of the widest element that sticks out past the viewport, for a
 * readable failure message (the assertion itself is scrollWidth). */
async function overflowReport(page: Page, viewportWidth: number): Promise<{ scrollWidth: number; innerWidth: number; culprits: string[] }> {
  // The EMULATED width, not clientWidth: on a mobile (meta-viewport)
  // page Chromium widens the layout viewport to fit overflowing
  // content, so clientWidth would grow with the very overflow we hunt.
  return await page.evaluate((innerWidth: number): { scrollWidth: number; innerWidth: number; culprits: string[] } => {
    // Content clipped by an in-viewport scroller or overflow:hidden box
    // (a truncating title, a horizontal chip scroller) is not overflow.
    const clippedInside = (el: Element, limit: number): boolean => {
      for (let parent = el.parentElement; parent !== null && parent !== document.body; parent = parent.parentElement) {
        if (window.getComputedStyle(parent).overflowX !== 'visible' && parent.getBoundingClientRect().right <= limit + 1) {
          return true;
        }
      }
      return false;
    };
    const culprits: string[] = [];
    for (const el of Array.from(document.body.querySelectorAll<HTMLElement>('*'))) {
      const rect = el.getBoundingClientRect();
      if (rect.right > innerWidth + 1 && rect.width > 0 && !clippedInside(el, innerWidth)) {
        const cls = typeof el.className === 'string' ? el.className.split(' ').slice(0, 4).join('.') : '';
        culprits.push(`${el.tagName.toLowerCase()}.${cls} right=${Math.round(rect.right)}`);
      }
    }
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth, culprits: culprits.slice(0, 8) };
  }, viewportWidth);
}

/**
 * Contrast of an element's `color` against what is painted behind it:
 * every ancestor's background composited bottom-up onto white (the
 * canvas does the color-space conversion and alpha blending, so oklch
 * tokens and `/NN` tints resolve exactly as the browser paints them).
 */
async function nonTextContrast(page: Page, selector: string): Promise<number> {
  return await page.locator(selector).first().evaluate((el: Element): number => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (ctx === null) {
      throw new Error('no 2d canvas');
    }
    const paint = (colors: readonly string[]): [number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 1, 1);
      for (const c of colors) {
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
      }
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0];
    };
    const layers: string[] = [];
    for (let node: Element | null = el; node !== null; node = node.parentElement) {
      layers.unshift(window.getComputedStyle(node).backgroundColor);
    }
    const lum = (rgb: readonly number[]): number => {
      const [r = 0, g = 0, b = 0] = rgb.map((v): number => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const bg = lum(paint(layers));
    const fg = lum(paint([...layers, window.getComputedStyle(el).color]));
    return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  });
}

/** Every page fact is reported, not just the first one that fails. */
const check = expect.configure({ soft: true, timeout: 3_000 });

function widthsFor(projectName: string): readonly number[] {
  return projectName === 'mobile' ? [390, 360] : [1280];
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`theme=${theme}`, (): void => {
    for (const pageCase of PAGES) {
      test(`${pageCase.name}: no overflow, axe clean, one h1, own title, skip link`, async ({ page }, testInfo): Promise<void> => {
        await page.addInitScript((t): void => {
          window.localStorage.setItem('fmd-web-theme', t);
        }, theme);
        for (const width of widthsFor(testInfo.project.name)) {
          await page.setViewportSize({ width, height: 800 });
          // A fresh document per width: a same-URL goto is a hash-only
          // navigation that would keep the previous width's focus.
          await page.goto('about:blank');
          await page.goto(pageCase.route);
          await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
          await pageCase.ready(page);
          // Let fonts, virtual rows and enter transitions settle.
          await page.waitForTimeout(300);
          const at = `${pageCase.name} @${String(width)}px ${theme}`;

          const report = await overflowReport(page, width);
          check(report.scrollWidth, `${at}: horizontal overflow — ${report.culprits.join(' | ')}`).toBeLessThanOrEqual(
            report.innerWidth,
          );

          const h1 = page.locator('h1');
          await check(h1, `${at}: exactly one h1`).toHaveCount(1);
          await check(h1, `${at}: the h1 is the page title`).toBeVisible();
          await check(h1).toHaveText(pageCase.h1);
          await check(page, `${at}: page-specific document title`).toHaveTitle(`${pageCase.tab ?? pageCase.h1} · FMD Web`);

          const blocking = await axeBlocking(page);
          check(blocking, `${at}: axe serious/critical violations`).toEqual([]);

          for (const indicator of pageCase.nonText ?? []) {
            check(await nonTextContrast(page, indicator.selector), `${at}: ${indicator.name} (WCAG 1.4.11)`).toBeGreaterThanOrEqual(3);
            await page.locator(indicator.selector).first().hover();
            await page.waitForTimeout(200);
            check(await nonTextContrast(page, indicator.selector), `${at}: ${indicator.name}, hovered (WCAG 1.4.11)`).toBeGreaterThanOrEqual(3);
            await page.mouse.move(0, 0);
          }

          // Skip link: the FIRST tab stop, visible when focused, and it
          // moves focus into <main> without touching the hash route.
          const hashBefore = await page.evaluate((): string => location.hash);
          await page.locator('body').focus();
          await page.keyboard.press('Tab');
          const skip = page.getByRole('link', { name: 'Skip to content' });
          await check(skip, `${at}: skip link is the first tab stop`).toBeFocused();
          await check(skip).toBeInViewport();
          await page.keyboard.press('Enter');
          await expect
            .poll(async (): Promise<boolean> => await page.evaluate((): boolean => document.activeElement?.closest('main') !== null))
            .toBe(true);
          check(await page.evaluate((): string => location.hash)).toBe(hashBefore);
        }
      });
    }
  });
}

/**
 * v1.0.0-rc1 audit GAP 1: on catalog-required rows the Install button
 * pushed the "preferred" star onto a flex line of its own, 44 x 16 px
 * (axe target-size, serious). The page scan above samples only the first
 * screen and these rows sit below it, so each star is scrolled into
 * view, measured, and axe runs with it on screen. Two registries: the
 * short fixture list, and one over VIRTUALIZE_THRESHOLD (the real
 * 454-site registry), where rows abut and axe sees the 16 px star with
 * the next row's button 1 px below it.
 */
const FILLER_MODULES = Array.from({ length: 110 }, (_, i) => ({
  ...moduleFixture,
  id: (i + 1).toString(16).padStart(4, '0').repeat(8),
  name: `Filler ${String(i + 1).padStart(3, '0')}`,
  category: 'Filler',
  rootURL: `https://filler-${String(i + 1)}.example`,
  capabilities: { ...CAPS, known_broken_flags: [] },
}));

for (const theme of ['dark', 'light'] as const) {
  for (const registry of ['short', 'virtualized'] as const) {
    test(`site picker (${registry} list) theme=${theme}: every "preferred" star is a full-size target, axe clean`, async ({ page, isMobile }, testInfo): Promise<void> => {
      await page.addInitScript((t): void => {
        window.localStorage.setItem('fmd-web-theme', t);
      }, theme);
      if (registry === 'virtualized') {
        const modules = [...MODULES, ...FILLER_MODULES];
        await page.route(/^https?:\/\/[^/]+\/api\/modules(\?.*)?$/, (route: Route): void => {
          void route.fulfill(json({ modules, count: modules.length }));
        });
      }
      const floor = isMobile ? 44 : 24;
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await page.goto('/#/browse?sites=1');
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
        await expect(page.locator('[data-testid^="prefer-toggle-"]').first()).toBeVisible();
        await expect(page.locator('[data-virtualized="true"]')).toHaveCount(registry === 'virtualized' ? 1 : 0);
        const ids =
          registry === 'short'
            ? await page
                .locator('[data-testid^="prefer-toggle-"]')
                .evaluateAll((els): string[] => els.map((el): string => (el.getAttribute('data-testid') ?? '').replace('prefer-toggle-', '')))
            : starWrapModules.map((m): string => m.id);
        check(ids.length, `@${String(width)}px: the stars rendered`).toBeGreaterThanOrEqual(starWrapModules.length);
        for (const id of ids) {
          const star = page.getByTestId(`prefer-toggle-${id}`);
          if (registry === 'virtualized') {
            // Scroll the panel until the virtualizer renders the row.
            await expect
              .poll(async (): Promise<number> => {
                if ((await star.count()) === 0) {
                  await page.locator('[data-virtualized="true"]').evaluate((panel): void => {
                    panel.scrollTop += panel.clientHeight / 2;
                  });
                }
                return await star.count();
              })
              .toBe(1);
          }
          // The virtualized list scrolls inside its own panel; the page
          // stays at the top so the sticky header obscures nothing.
          await star.evaluate((el): void => {
            const panel = el.closest('[data-virtualized="true"]');
            if (panel === null) {
              el.scrollIntoView({ block: 'center' });
              return;
            }
            panel.scrollTop += el.getBoundingClientRect().top - panel.getBoundingClientRect().top - panel.clientHeight / 2;
            window.scrollTo(0, 0);
          });
          await page.waitForTimeout(150);
          const box = await star.boundingBox();
          const at = `${(await star.getAttribute('aria-label')) ?? id} @${String(width)}px ${theme}`;
          check(box?.width ?? 0, `${at}: star width`).toBeGreaterThanOrEqual(floor);
          check(box?.height ?? 0, `${at}: star height`).toBeGreaterThanOrEqual(floor);
          if (registry === 'virtualized') {
            await check(star, `${at}: on screen for axe`).toBeInViewport();
            check(await axeBlocking(page), `${at}, on screen: axe serious/critical`).toEqual([]);
          }
        }
      }
    });
  }
}

/**
 * OVERLAYS (round 2, PR #23 review): every dialog, menu, sheet and
 * popover the app opens, axe-checked WHILE OPEN, in both themes, at the
 * project's first width (390 touch / 1280 desktop). The live review found
 * a critical violation in the palette and a label-in-name failure in the
 * Favorites menu that page-at-rest scans never see.
 */
interface OverlayCase {
  readonly name: string;
  readonly route: string;
  /** Touch-only or hover-only surfaces. */
  readonly only?: 'mobile' | 'desktop';
  readonly open: (page: Page) => Promise<void>;
  readonly content: (page: Page) => ReturnType<Page['getByRole']>;
}

const SITE_ROUTE = `/#/browse?site=${SITE_ID}`;
const DONE_JOB = JOBS[4]?.id ?? '';
const FAILED_JOB = JOBS[1]?.id ?? '';

const OVERLAYS: readonly OverlayCase[] = [
  {
    name: 'command palette (recents + site hits + actions)',
    route: '/#/browse',
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: /open command palette/i }).click();
      await page.getByTestId('palette-input').fill('e');
    },
    content: (page) => page.getByRole('dialog'),
  },
  {
    name: 'favorites row menu',
    route: '/#/favorites',
    open: async (page): Promise<void> => {
      await page.getByTestId(`favorite-menu-${FAVORITE.id}`).click();
    },
    content: (page) => page.getByTestId(`favorite-menu-content-${FAVORITE.id}`),
  },
  {
    name: 'favorites check-scope menu',
    route: '/#/favorites',
    open: async (page): Promise<void> => {
      await page.getByTestId('check-scope-trigger').click();
    },
    content: (page) => page.getByTestId('check-scope-menu'),
  },
  {
    name: 'Transfer site dialog',
    route: '/#/favorites',
    open: async (page): Promise<void> => {
      await page.getByTestId(`favorite-menu-${FAVORITE.id}`).click();
      await page.getByTestId(`favorite-menu-transfer-${FAVORITE.id}`).click();
    },
    content: (page) => page.getByRole('dialog').filter({ hasText: 'Transfer site' }),
  },
  {
    name: 'Change save-to dialog',
    route: '/#/favorites',
    open: async (page): Promise<void> => {
      await page.getByTestId(`favorite-menu-${FAVORITE.id}`).click();
      await page.getByTestId(`favorite-menu-saveto-${FAVORITE.id}`).click();
    },
    content: (page) => page.getByRole('dialog').filter({ hasText: 'Change save-to' }),
  },
  {
    name: 'Unfollow confirm dialog',
    route: '/#/favorites',
    open: async (page): Promise<void> => {
      await page.getByTestId(`favorite-menu-${FAVORITE.id}`).click();
      await page.getByTestId(`favorite-menu-delete-${FAVORITE.id}`).click();
    },
    content: (page) => page.getByRole('alertdialog').or(page.getByRole('dialog')),
  },
  {
    name: 'Import list dialog',
    route: '/#/favorites',
    open: async (page): Promise<void> => {
      await page.getByTestId('import-list-button').click();
    },
    content: (page) => page.getByRole('dialog'),
  },
  {
    name: 'catalog row menu',
    route: SITE_ROUTE,
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: `Actions for ${LONG_TITLE}` }).click();
    },
    content: (page) => page.getByTestId('entry-row-menu'),
  },
  {
    name: 'metadata popover (touch: row menu → Details)',
    route: SITE_ROUTE,
    only: 'mobile',
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: `Actions for ${LONG_TITLE}` }).tap();
      await page.getByTestId('menu-show-details').tap();
    },
    content: (page) => page.getByTestId('entry-metadata'),
  },
  {
    name: 'metadata hover card (desktop: row hover)',
    route: SITE_ROUTE,
    only: 'desktop',
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: new RegExp(`^${LONG_TITLE.slice(0, 20)}`) }).first().hover();
    },
    content: (page) => page.getByTestId('entry-metadata'),
  },
  {
    name: 'site picker Filters sheet',
    route: '/#/browse?sites=1',
    only: 'mobile',
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: 'Filters' }).tap();
    },
    content: (page) => page.getByRole('dialog'),
  },
  {
    name: 'catalog Filters sheet',
    route: SITE_ROUTE,
    only: 'mobile',
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: 'Filters' }).tap();
    },
    content: (page) => page.getByRole('dialog'),
  },
  {
    name: 'job row menu (done job)',
    route: '/#/downloads',
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: `Actions for job ${DONE_JOB}` }).click();
    },
    content: (page) => page.getByTestId(`job-menu-${DONE_JOB}`),
  },
  {
    name: 'job row menu (failed job)',
    route: '/#/downloads',
    open: async (page): Promise<void> => {
      await page.getByRole('button', { name: `Actions for job ${FAILED_JOB}` }).click();
    },
    content: (page) => page.getByTestId(`job-menu-${FAILED_JOB}`),
  },
  {
    name: 'delete-completed confirm dialog',
    route: '/#/downloads',
    open: async (page): Promise<void> => {
      // Story 56: on a phone the toolbar folds behind one toggle.
      const fold = page.getByTestId('downloads-controls-toggle');
      if (await fold.isVisible()) {
        await fold.click();
      }
      await page.getByTestId('delete-completed').click();
    },
    content: (page) => page.getByTestId('delete-completed-dialog'),
  },
];

for (const theme of ['dark', 'light'] as const) {
  test.describe(`overlays theme=${theme}`, (): void => {
    for (const overlay of OVERLAYS) {
      test(`${overlay.name}: axe clean while open`, async ({ page, isMobile }): Promise<void> => {
        test.skip(overlay.only === 'mobile' && !isMobile, 'touch-only surface');
        test.skip(overlay.only === 'desktop' && isMobile, 'hover-only surface');
        await page.addInitScript((t): void => {
          window.localStorage.setItem('fmd-web-theme', t);
        }, theme);
        await page.goto(overlay.route);
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
        await expect(page.locator('h1')).toBeVisible();
        await overlay.open(page);
        await expect(overlay.content(page).first()).toBeVisible();
        await page.waitForTimeout(450); // enter animations settle
        expect(await axeBlocking(page), `${overlay.name} (${theme}): axe serious/critical violations`).toEqual([]);
      });
    }
  });
}

test('prefers-reduced-motion: overlays open without animation or transition', async ({ page }): Promise<void> => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/#/browse');
  await page.getByRole('button', { name: /open command palette/i }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toBeVisible();
  const timing = await sheet.evaluate((el): { animation: number; transition: number } => {
    const seconds = (value: string): number =>
      Math.max(...value.split(',').map((part): number => (part.trim().endsWith('ms') ? parseFloat(part) / 1000 : parseFloat(part))));
    const style = window.getComputedStyle(el);
    return { animation: seconds(style.animationDuration), transition: seconds(style.transitionDuration) };
  });
  expect(timing.animation).toBeLessThanOrEqual(0.001);
  expect(timing.transition).toBeLessThanOrEqual(0.001);
});

test('without the preference the same sheet still animates (the rule is scoped to reduce)', async ({ page }): Promise<void> => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/#/browse');
  await page.getByRole('button', { name: /open command palette/i }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toBeVisible();
  const animation = await sheet.evaluate((el): string => window.getComputedStyle(el).animationDuration);
  expect(parseFloat(animation)).toBeGreaterThan(0.01);
});

/**
 * Touch findings (validated report, re-checked on main): each one is a
 * phone-only defect, so these run in the mobile project only.
 */
test.describe('touch: one tap, reachable actions, full-width fields', (): void => {
  test.skip(({ isMobile }): boolean => !isMobile, 'touch findings are phone-only');

  test('one tap on a search result opens the manga page (F05: no preview tap first)', async ({ page }): Promise<void> => {
    await page.goto('/#/browse?q=one');
    const row = page.getByRole('button', { name: new RegExp(`^${LONG_TITLE.slice(0, 20)}`) }).first();
    await row.tap();
    await expect(page).toHaveURL(/#\/manga\?/);
    await expect(page.getByTestId('entry-metadata')).toHaveCount(0);
  });

  test('tapping a favorite opens its manga page (F07: the row was dead)', async ({ page }): Promise<void> => {
    await page.goto('/#/favorites');
    await page.getByText(LONG_TITLE).first().tap();
    await expect(page).toHaveURL(/#\/manga\?/);
    await expect(page).toHaveURL(new RegExp(`title=${encodeURIComponent(LONG_TITLE.slice(0, 9)).replaceAll('%20', '\\+')}`));
  });

  test('a long row menu stays above the bottom nav at 360x740 (F07)', async ({ page }): Promise<void> => {
    // Twelve favorites so the list scrolls; the probe row is parked
    // where its 10-item menu fits the VIEWPORT but not the band above
    // the fixed nav — the validator's "Delete at y=803" geometry.
    const rows = Array.from({ length: 12 }, (_, i): FavoriteT => ({
      ...FAVORITE,
      id: `${FAVORITE.id}-${String(i)}`,
      url: `/manga/alpha-${String(i)}`,
      title: `Favorite ${String(i)}`,
    }));
    await page.route(/^https?:\/\/[^/]+\/api\/favorites(\?|$)/, (route: Route): void => {
      void route.fulfill(json({ favorites: rows }));
    });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/#/favorites');
    const probe = rows[5]?.id ?? '';
    const trigger = page.getByTestId(`favorite-menu-${probe}`);
    const menu = page.getByTestId(`favorite-menu-content-${probe}`);
    await trigger.tap();
    await expect(menu).toBeVisible();
    await page.waitForTimeout(450); // zoom-in-95 enter animation
    const menuHeight = (await menu.boundingBox())?.height ?? 0;
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    const navTop = (await page.getByTestId('bottom-nav').boundingBox())?.y ?? 0;
    const triggerBottom = await trigger.evaluate((el): number => el.getBoundingClientRect().bottom);
    // Menu bottom lands midway between the nav top and the viewport edge.
    const wantBottom = (navTop + 740) / 2 - menuHeight - 4;
    await page.evaluate((dy: number): void => {
      window.scrollBy(0, dy);
    }, triggerBottom - wantBottom);
    await trigger.tap();
    await expect(menu).toBeVisible();
    await page.waitForTimeout(450);
    const box = await menu.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(navTop + 0.5);
  });

  test('the Download button stays on screen over a long chapter list; chapter rows are 44px targets (F06)', async ({ page }): Promise<void> => {
    const names = Array.from({ length: 40 }, (_, i): string => `Chapter ${String(i + 1)}`);
    await page.route(/^https?:\/\/[^/]+\/api\/info$/, (route: Route): void => {
      void route.fulfill(
        json({
          ...infoFixture,
          chapterNames: names,
          chapterLinks: names.map((_, i): string => `/manga/alpha/ch-${String(i + 1)}`),
          numChapter: names.length,
        }),
      );
    });
    await page.goto(MANGA_ROUTE);
    await expect(page.getByText(/Chapters \(40\)/)).toBeVisible();
    await page.getByText('Chapter 40', { exact: true }).tap();
    await page.getByText('Chapter 40', { exact: true }).scrollIntoViewIfNeeded();
    const download = page.getByRole('button', { name: /Download 1 chapter/ });
    await expect(download).toBeInViewport();
    const heights = await page
      .locator('.chapter-list label')
      .evaluateAll((labels): number[] => labels.map((label): number => label.getBoundingClientRect().height));
    expect(heights.length).toBe(40);
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(43.5);
  });

  for (const width of [390, 360]) {
    test(`the Add-by-URL field spans the column at ${String(width)} px (F13: it was 95 px)`, async ({ page }): Promise<void> => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/#/browse');
      const field = page.getByLabel('Add by URL');
      await expect(field).toBeVisible();
      const box = await field.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(width - 2 * 16 - 1);
    });
  }
});

/**
 * PR #40 review (story 56): the Settings states a phone reaches only by
 * a tap — the one-line Accounts rows and the opened Configure editor —
 * under the reviewer's WCAG tag set (wcag2a/aa, 21a/aa, 22aa). That set
 * includes label-content-name-mismatch (WCAG 2.5.3), which axe's default
 * run leaves out: it is how the "Add account" rows named "Add an account
 * for …" got through.
 */
async function axeWcagBlocking(page: Page): Promise<string[]> {
  // withTags and withRules cannot be combined (the later one replaces
  // runOnly): the tag set runs, and the label-in-name rule is switched on
  // explicitly in case the installed axe still ships it disabled.
  await settleScroll(page);
  const results = await new AxeBuilder({ page })
    .options({
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      rules: { 'label-content-name-mismatch': { enabled: true } },
    })
    .analyze();
  return results.violations
    .filter((v): boolean => v.impact === 'serious' || v.impact === 'critical')
    .map((v): string => `${v.id} (${v.impact ?? ''}): ${v.nodes.slice(0, 3).map((n): string => n.html.slice(0, 140)).join(' ;; ')}`);
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`settings tap-only states theme=${theme}`, (): void => {
    test('Accounts (one-line rows on a phone) and Sites → Configure: axe clean incl. label-in-name', async ({ page, isMobile }): Promise<void> => {
      await page.addInitScript((t): void => {
        window.localStorage.setItem('fmd-web-theme', t);
      }, theme);
      for (const width of isMobile ? [390, 360] : [1280]) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await page.goto('/#/settings?section=accounts');
        const section = page.getByTestId('accounts-section');
        await expect(section).toBeVisible();
        if (isMobile) {
          // The collapsed row's name starts with its visible words.
          await expect(section.getByRole('button', { name: /^Add account for / }).first()).toBeVisible();
        }
        await page.waitForTimeout(300);
        expect(await axeWcagBlocking(page), `accounts @${String(width)} ${theme}`).toEqual([]);

        await page.goto('about:blank');
        await page.goto('/#/settings?section=websites');
        const row = page.locator('div.module-row').first();
        await row.getByRole('button', { name: 'Configure' }).click();
        await expect(row.getByText(/Site proxy override/)).toBeVisible();
        await page.waitForTimeout(300);
        expect(await axeWcagBlocking(page), `configure @${String(width)} ${theme}`).toEqual([]);
      }
    });
  });
}

/**
 * STORY 71 (1.0 a11y lens, GAP-B — tsk-robust-engine-tasks): the two
 * axe findings the PR #39/#40 reviews deferred, plus the same classes
 * everywhere else, at every width (390/360 phone, 1280 desktop) in both
 * themes.
 *
 *  - cmdk empty state: the shadcn recipe rendered the "no results" text
 *    INSIDE cmdk's role="listbox", which axe reports as
 *    aria-required-children (critical). Reachable today in the Transfer
 *    site picker; the palette's own Search-all row (D-29) keeps it from
 *    ever emptying, so its case pins the structure instead.
 *  - toggle targets (WCAG 2.5.8): the webhook-event switches and the
 *    other STACKED toggles were 16 px boxes on a 24 px pitch, passing
 *    the spacing exception by exactly 0.00 px (any sub-pixel layout
 *    change, e.g. another font, turned it into axe target-size, serious).
 *    Stacked toggles are now 24 px targets of their own; a lone 16 px
 *    box must clear the spacing exception with real slack.
 */
const WEBHOOK_SETTINGS = {
  ...settingsFixture,
  // A stored secret: the "Remove the stored secret" checkbox renders too.
  webhook: {
    url: 'https://hooks.example/fmd',
    secretSet: true,
    secretState: 'sealed',
    events: { chapterNew: true, chapterDownloaded: true, favoritesDigest: false, failureDigest: true, jobFailed: false },
  },
};

async function installWebhookSettings(page: Page): Promise<void> {
  await page.route(/^https?:\/\/[^/]+\/api\/settings$/, (route: Route): void => {
    void route.fulfill(json(WEBHOOK_SETTINGS));
  });
}

const FMD2_PREVIEW = {
  files: ['favorites.db', 'settings.json', 'accounts.db'],
  ignored: [],
  favorites: { total: 1, importable: 1, bySite: [{ moduleId: SITE_ID, siteName: 'CleanReader', count: 1, mapped: true }], unmappedSiteIds: [] },
  downloadedLedger: { rows: 0, matched: 0 },
  settings: {
    mappable: [
      { key: 'favorites-scheduler', label: 'Favorites check schedule', source: 'settings.json [update]', preview: 'every 45 min', requiresCredentials: false },
      { key: 'proxy', label: 'Global proxy', source: 'settings.json [connections]', preview: 'http proxy.lan:3128', requiresCredentials: true },
    ],
    notImportable: [],
  },
  credentials: { sites: [{ moduleId: SITE_ID, siteName: 'CleanReader', fields: ['username', 'password'] }], globalProxyAuth: true },
  analyzeToken: 'a11y-token',
};

interface ToggleTarget {
  readonly name: string;
  readonly w: number;
  readonly h: number;
  /** Height of the toggle's <label> (its touch row). */
  readonly labelH: number;
  /**
   * WCAG 2.5.8 spacing slack for an undersized (< 24 px) target: how far
   * its 24 px circle stays clear of every other target (the nearest
   * target's box, or an undersized neighbour's own circle). Infinity for
   * a target that is 24 px or larger.
   */
  readonly slack: number;
  /** The target that sets `slack`. */
  readonly nearest: string;
}

/** Every visible checkbox / switch / radio inside `scope`, measured. */
async function toggleTargets(page: Page, scope: string): Promise<ToggleTarget[]> {
  return await page.evaluate((root: string): ToggleTarget[] => {
    const visible = (el: Element): boolean => {
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && el.closest('[hidden],[aria-hidden="true"],[inert]') === null;
    };
    // Page chrome that floats over scrolled content (the skip link, the
    // sticky section nav, the bottom tab bar): how close it comes to a
    // toggle depends on the scroll position, not on the layout under test.
    const floating = (el: Element): boolean => {
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        const position = window.getComputedStyle(node).position;
        if (position === 'fixed' || position === 'sticky') {
          return true;
        }
      }
      return false;
    };
    const targets = Array.from(
      document.querySelectorAll<HTMLElement>(
        'a[href],button,input:not([type="hidden"]),select,textarea,[role="switch"],[role="checkbox"],[role="radio"],[tabindex]:not([tabindex="-1"])',
      ),
    ).filter(visible);
    const boxes = targets.map((el): DOMRect => el.getBoundingClientRect());
    const small = (b: DOMRect): boolean => b.width < 24 || b.height < 24;
    const out: ToggleTarget[] = [];
    targets.forEach((el, i): void => {
      const kind = `${el.getAttribute('type') ?? ''} ${el.getAttribute('role') ?? ''}`;
      if (!/checkbox|radio|switch/.test(kind) || el.closest(root) === null) {
        return;
      }
      const b = boxes[i] as DOMRect;
      let slack = Number.POSITIVE_INFINITY;
      let nearest = '';
      if (small(b)) {
        const cx = b.x + b.width / 2;
        const cy = b.y + b.height / 2;
        boxes.forEach((o, j): void => {
          const other = targets[j] as HTMLElement;
          if (j === i || other.contains(el) || el.contains(other) || (floating(other) && !floating(el))) {
            return;
          }
          const reach = small(o)
            ? Math.hypot(o.x + o.width / 2 - cx, o.y + o.height / 2 - cy) / 2
            : Math.hypot(Math.max(o.x - cx, 0, cx - o.right), Math.max(o.y - cy, 0, cy - o.bottom));
          if (reach - 12 < slack) {
            slack = reach - 12;
            nearest = other.outerHTML.slice(0, 100);
          }
        });
      }
      const label = el.closest('label') ?? (el.id !== '' ? document.querySelector(`label[for="${el.id}"]`) : null);
      out.push({
        name: el.id !== '' ? el.id : (el.getAttribute('data-testid') ?? el.outerHTML.slice(0, 80)),
        w: Math.round(b.width * 100) / 100,
        h: Math.round(b.height * 100) / 100,
        labelH: Math.round((label?.getBoundingClientRect().height ?? 0) * 100) / 100,
        slack: Math.round(slack * 100) / 100,
        nearest,
      });
    });
    return out;
  }, scope);
}

/** Text a listbox shows outside its options (axe aria-required-children). */
async function listboxStrays(page: Page): Promise<string[]> {
  return await page.locator('[role="listbox"]').evaluateAll((lists): string[] =>
    lists.flatMap((list): string[] => {
      const strays: string[] = [];
      const walker = document.createTreeWalker(list, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (
          parent !== null &&
          (node.textContent ?? '').trim() !== '' &&
          parent.closest('[role="option"],[aria-hidden="true"],[hidden]') === null &&
          parent.getClientRects().length > 0
        ) {
          strays.push((node.textContent ?? '').trim());
        }
      }
      return strays;
    }),
  );
}

/** Stacked toggles: a 24 px target of their own, and a 44 px row on a phone. */
function expectToggleTargets(targets: readonly ToggleTarget[], at: string, isMobile: boolean, min: number): void {
  check(targets.length, `${at}: the audit must see the toggles`).toBeGreaterThanOrEqual(min);
  for (const t of targets) {
    check(Math.min(t.w, t.h), `${at}: ${t.name} is a ${String(t.w)}x${String(t.h)} target (WCAG 2.5.8 wants 24)`).toBeGreaterThanOrEqual(23.5);
    if (isMobile) {
      check(t.labelH, `${at}: ${t.name}'s label row on a phone`).toBeGreaterThanOrEqual(43.5);
    }
  }
}

const SETTINGS_SECTIONS = [
  'websites', 'proxy', 'api-token', 'performance', 'retention', 'filename-policy',
  'output', 'favorites', 'webhook', 'accounts', 'diagnostics', 'about', 'import',
] as const;

for (const theme of ['dark', 'light'] as const) {
  test.describe(`story 71: empty states and toggle targets theme=${theme}`, (): void => {
    test.beforeEach(async ({ page }): Promise<void> => {
      await page.addInitScript((t): void => {
        window.localStorage.setItem('fmd-web-theme', t);
      }, theme);
    });

    test('Transfer site picker with no matching site: the empty state is outside the listbox, axe clean', async ({ page }, testInfo): Promise<void> => {
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await page.goto('/#/favorites');
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
        await page.getByTestId(`favorite-menu-${FAVORITE.id}`).click();
        await page.getByTestId(`favorite-menu-transfer-${FAVORITE.id}`).click();
        await page.getByTestId('transfer-target-search').fill('zzzz-no-such-site');
        const at = `transfer picker, no match @${String(width)}px ${theme}`;
        await expect(page.getByText('No site matches “zzzz-no-such-site”.')).toBeVisible();
        await page.waitForTimeout(450);
        check(await listboxStrays(page), `${at}: text inside the listbox outside any option`).toEqual([]);
        check(await axeBlocking(page), `${at}: axe serious/critical violations`).toEqual([]);
        check(await axeWcagBlocking(page), `${at}: axe WCAG 2.2 AA serious/critical`).toEqual([]);
        // Announced: a polite live region, not text inside the listbox.
        await check(page.getByRole('status').filter({ hasText: 'No site matches “zzzz-no-such-site”.' }), `${at}: announced`).toBeVisible();
      }
    });

    test('command palette with a query nothing matches: only options in the listbox, axe clean', async ({ page }, testInfo): Promise<void> => {
      for (const width of widthsFor(testInfo.project.name)) {
        for (const query of ['zzzz-nothing-matches', 'https://unknown-site.example/manga/x']) {
          await page.setViewportSize({ width, height: 800 });
          await page.goto('about:blank');
          await page.goto('/#/browse');
          await expect(page.locator('h1')).toBeVisible();
          await page.getByRole('button', { name: /open command palette/i }).click();
          await page.getByTestId('palette-input').fill(query);
          await page.waitForTimeout(450);
          const at = `palette "${query}" @${String(width)}px ${theme}`;
          check(await listboxStrays(page), `${at}: text inside the listbox outside any option`).toEqual([]);
          check(await axeBlocking(page), `${at}: axe serious/critical violations`).toEqual([]);
          check(await axeWcagBlocking(page), `${at}: axe WCAG 2.2 AA serious/critical`).toEqual([]);
        }
      }
    });

    test('Settings → Webhook (secret stored): every switch and checkbox is a 24 px target, axe clean', async ({ page, isMobile }, testInfo): Promise<void> => {
      await installWebhookSettings(page);
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await page.goto('/#/settings?section=webhook');
        await expect(page.getByTestId('settings-webhook-secret-clear')).toBeVisible();
        await expect(page.getByTestId('settings-webhook-event-jobFailed')).toBeVisible();
        await page.waitForTimeout(300);
        const at = `settings webhook @${String(width)}px ${theme}`;
        // 5 event switches + the "remove the stored secret" checkbox.
        expectToggleTargets(await toggleTargets(page, '#settings-section-webhook'), at, isMobile, 6);
        check(await axeBlocking(page), `${at}: axe serious/critical violations`).toEqual([]);
        check(await axeWcagBlocking(page), `${at}: axe WCAG 2.2 AA serious/critical`).toEqual([]);
      }
    });

    test('first-run Notify step (secret stored): the webhook form toggles are 24 px targets, axe clean', async ({ page, isMobile }, testInfo): Promise<void> => {
      await installWebhookSettings(page);
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await page.goto('/#/inbox?welcome=1&step=notify');
        await expect(page.getByTestId('onboarding-webhook-form')).toBeVisible();
        await expect(page.getByTestId('onboarding-webhook-secret-clear')).toBeVisible();
        await page.waitForTimeout(300);
        const at = `onboarding notify @${String(width)}px ${theme}`;
        expectToggleTargets(await toggleTargets(page, '[data-testid="onboarding-webhook-form"]'), at, isMobile, 1);
        check(await axeBlocking(page), `${at}: axe serious/critical violations`).toEqual([]);
        check(await axeWcagBlocking(page), `${at}: axe WCAG 2.2 AA serious/critical`).toEqual([]);
      }
    });

    test('Settings → Import from FMD2 preview: every opt-in checkbox is a 24 px target, axe clean', async ({ page, isMobile }, testInfo): Promise<void> => {
      await page.route(/^https?:\/\/[^/]+\/api\/import\/fmd2\/analyze$/, (route: Route): void => {
        void route.fulfill(json(FMD2_PREVIEW));
      });
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await page.goto('/#/settings?section=import');
        const section = page.getByTestId('fmd2-import-section');
        await section.getByTestId('fmd2-file-input').setInputFiles({
          name: 'favorites.db',
          mimeType: 'application/octet-stream',
          buffer: Buffer.from('SQLite format 3\0-a11y-fixture'),
        });
        await expect(section.getByTestId('fmd2-credential-proxy')).toBeVisible();
        await page.waitForTimeout(300);
        const at = `fmd2 import preview @${String(width)}px ${theme}`;
        // favorites + 2 settings + 1 site login + the proxy login.
        expectToggleTargets(await toggleTargets(page, '[data-testid="fmd2-preview"]'), at, isMobile, 5);
        check(await axeBlocking(page), `${at}: axe serious/critical violations`).toEqual([]);
        check(await axeWcagBlocking(page), `${at}: axe WCAG 2.2 AA serious/critical`).toEqual([]);
      }
    });

    test('Settings → Import from FMD2 preview deep link: axe samples the settled scroll, not the smooth scroll in flight', async ({ page }, testInfo): Promise<void> => {
      test.skip(testInfo.project.name !== 'desktop', 'a phone shows one section; the deep link does not scroll past the others');
      await page.route(/^https?:\/\/[^/]+\/api\/import\/fmd2\/analyze$/, (route: Route): void => {
        void route.fulfill(json(FMD2_PREVIEW));
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto('/#/settings?section=import');
      const section = page.getByTestId('fmd2-import-section');
      await section.getByTestId('fmd2-file-input').setInputFiles({
        name: 'favorites.db',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('SQLite format 3\0-a11y-fixture'),
      });
      await expect(section.getByTestId('fmd2-credential-proxy')).toBeVisible();
      await settleScroll(page);
      const settled: number = await page.evaluate((): number => window.scrollY);
      await page.waitForTimeout(1_000);
      expect(await page.evaluate((): number => window.scrollY), 'scrollY 1 s after settleScroll').toBe(settled);
      expect(settled, 'the deep link scrolled down to Import').toBeGreaterThan(1_000);
    });

    test('Settings, every section: text fields, number boxes and selects are >= 24 px at 1280 and 44 px tall on a phone', async ({ page, isMobile }, testInfo): Promise<void> => {
      test.setTimeout(120_000);
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        for (const section of isMobile ? SETTINGS_SECTIONS : (['all'] as const)) {
          await page.goto('about:blank');
          await page.goto(section === 'all' ? '/#/settings' : `/#/settings?section=${section}`);
          await expect(page.locator(section === 'all' ? '#output-unicode-char' : `#settings-section-${section}`)).toBeVisible();
          const at = `settings ${section} @${String(width)}px ${theme}`;
          const fields = await page.evaluate((): { name: string; w: number; h: number }[] =>
            Array.from(
              document.querySelectorAll<HTMLElement>(
                'main input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="file"]),main select,main textarea',
              ),
            )
              .filter((el): boolean => el.getClientRects().length > 0 && el.closest('[hidden],[inert]') === null)
              .map((el): { name: string; w: number; h: number } => {
                const b = el.getBoundingClientRect();
                return { name: el.id !== '' ? el.id : el.outerHTML.slice(0, 80), w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 };
              }),
          );
          // Several sections hold only buttons and toggles; Output always
          // holds the narrowest field (the maxlength-1 replacement char).
          if (section === 'all' || section === 'output') {
            check(fields.map((f): string => f.name), `${at}: the one-character Output field is measured`).toContain('output-unicode-char');
          }
          for (const f of fields) {
            check(Math.min(f.w, f.h), `${at}: ${f.name} is a ${String(f.w)}x${String(f.h)} target (WCAG 2.5.8 wants 24)`).toBeGreaterThanOrEqual(24);
            if (isMobile) {
              check(f.h, `${at}: ${f.name} sits on the 44 px touch token`).toBeGreaterThanOrEqual(43.5);
            }
          }
        }
      }
    });

    test('Settings → Sites → Configure (options + site proxy override on): toggles keep a square box and 2.5.8 slack, axe clean', async ({ page }, testInfo): Promise<void> => {
      // A real module's option label (Comix, PR #57 review) wraps on a phone.
      const longOption = { name: 'deduplicatechapters', caption: 'Deduplicate chapters that share a number across scanlation groups', kind: 'checkbox', defaultValue: false };
      await page.route(/^https?:\/\/[^/]+\/api\/modules$/, (route: Route): void => {
        const modules = MODULES.map((m) => ({ ...m, options: [longOption, ...m.options] }));
        void route.fulfill(json({ modules, count: modules.length }));
      });
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await page.goto('/#/settings?section=websites');
        const row = page.locator('div.module-row').first();
        await row.getByRole('button', { name: 'Configure' }).click();
        const override = row.getByText(/Site proxy override/);
        await expect(override).toBeVisible();
        await override.click();
        await expect(row.getByText('Host', { exact: true })).toBeVisible();
        await page.waitForTimeout(300);
        const at = `settings configure @${String(width)}px ${theme}`;
        const targets = await toggleTargets(page, 'div.module-row');
        check(targets.length, `${at}: the audit must see the option + override toggles`).toBeGreaterThanOrEqual(2);
        for (const t of targets) {
          // A wrapping label used to flex-shrink the box to 13 px wide.
          check(t.w, `${at}: ${t.name} is ${String(t.w)}x${String(t.h)} (squeezed by its label)`).toBe(t.h);
          check(t.slack, `${at}: ${t.name} 2.5.8 spacing slack (nearest: ${t.nearest})`).toBeGreaterThanOrEqual(2);
        }
        check(await axeBlocking(page), `${at}: axe serious/critical violations`).toEqual([]);
        check(await axeWcagBlocking(page), `${at}: axe WCAG 2.2 AA serious/critical`).toEqual([]);
      }
    });

    test('Settings, every section: a toggle under 24 px clears the WCAG 2.5.8 spacing exception with slack', async ({ page, isMobile }, testInfo): Promise<void> => {
      test.setTimeout(120_000); // a phone walks 13 sections at two widths
      await installWebhookSettings(page);
      for (const width of widthsFor(testInfo.project.name)) {
        await page.setViewportSize({ width, height: 800 });
        // Desktop renders every section on one page; a phone shows one.
        for (const section of isMobile ? SETTINGS_SECTIONS : (['all'] as const)) {
          await page.goto('about:blank');
          await page.goto(section === 'all' ? '/#/settings' : `/#/settings?section=${section}`);
          await expect(
            section === 'all' ? page.getByTestId('settings-webhook-event-jobFailed') : page.locator(`#settings-section-${section}`),
          ).toBeVisible();
          await page.waitForTimeout(300);
          const at = `settings ${section} @${String(width)}px ${theme}`;
          for (const t of await toggleTargets(page, 'main')) {
            // 2 px of slack: a 0.00 px pass is one sub-pixel away from axe target-size.
            check(t.slack, `${at}: ${t.name} (${String(t.w)}x${String(t.h)}) 2.5.8 spacing slack (nearest: ${t.nearest})`).toBeGreaterThanOrEqual(2);
          }
        }
      }
    });
  });
}

/**
 * Story 77 (MA-01, 1.0 audit): cmdk sets `aria-activedescendant` on the
 * listbox as well as the combobox. A query typed KEY BY KEY moves the
 * selection while the filter removes the old option, and the listbox
 * kept naming that removed option (axe aria-valid-attr-value, critical).
 * A one-shot `fill` never reaches that state, so this test types and
 * arrows, and checks both references plus axe after every step.
 */
interface ActiveDescendantState {
  readonly combobox: string | null;
  readonly listbox: string | null;
  readonly selected: string | null;
  readonly problems: readonly string[];
}

async function activeDescendantState(page: Page): Promise<ActiveDescendantState> {
  return page.evaluate((): ActiveDescendantState => {
    const problems: string[] = [];
    const combobox = document.querySelector('[data-testid="palette-input"]');
    const listbox = document.querySelector('[data-testid="palette-list"]');
    const selected = listbox?.querySelector('[role="option"][aria-selected="true"]') ?? null;
    const selectedId = selected?.id ?? null;
    for (const [name, el] of [['combobox', combobox], ['listbox', listbox]] as const) {
      const id = el?.getAttribute('aria-activedescendant') ?? null;
      if (id === null) {
        if (selectedId !== null) problems.push(`${name}: no aria-activedescendant while "${selectedId}" is selected`);
        continue;
      }
      const target = document.getElementById(id);
      if (target === null) problems.push(`${name}: aria-activedescendant="${id}" names no element`);
      else if (target.getAttribute('role') !== 'option') problems.push(`${name}: aria-activedescendant="${id}" is not an option`);
      else if (id !== selectedId) problems.push(`${name}: aria-activedescendant="${id}" but "${selectedId ?? ''}" is selected`);
    }
    return {
      combobox: combobox?.getAttribute('aria-activedescendant') ?? null,
      listbox: listbox?.getAttribute('aria-activedescendant') ?? null,
      selected: selected?.textContent?.trim() ?? null,
      problems,
    };
  });
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`story 77: palette typed query theme=${theme}`, (): void => {
    test.beforeEach(async ({ page }): Promise<void> => {
      await page.addInitScript((t): void => {
        window.localStorage.setItem('fmd-web-theme', t);
      }, theme);
    });

    test('a query typed key by key, then arrowed through: the active option stays real, axe WCAG 2.2 AA clean', async ({ page }, testInfo): Promise<void> => {
      test.setTimeout(180_000); // axe after every key and every arrow
      for (const width of testInfo.project.name === 'mobile' ? [390] : [1280]) {
        for (const query of ['one', 'sett']) {
          await page.setViewportSize({ width, height: 800 });
          await page.goto('about:blank');
          await page.goto('/#/browse');
          await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
          await expect(page.locator('h1')).toBeVisible();
          await page.getByRole('button', { name: /open command palette/i }).click();
          const input = page.getByTestId('palette-input');
          await expect(input).toBeFocused();
          await page.waitForTimeout(450); // enter animation settles
          const steps: string[] = [...query].map((_, i): string => `typed "${query.slice(0, i + 1)}"`);
          steps.push('ArrowDown', 'ArrowDown', 'ArrowUp');
          const visited: (string | null)[] = [];
          for (const [i, step] of steps.entries()) {
            if (i < query.length) await page.keyboard.type(query.charAt(i));
            else await page.keyboard.press(step);
            await page.waitForTimeout(150);
            const at = `palette ${step} (query "${query}") @${String(width)}px ${theme}`;
            const state = await activeDescendantState(page);
            if (i >= query.length - 1) visited.push(state.combobox);
            check(state.problems, `${at}: aria-activedescendant`).toEqual([]);
            check(await axeWcagBlocking(page), `${at}: axe WCAG 2.2 AA serious/critical`).toEqual([]);
            check(await axeBlocking(page), `${at}: axe serious/critical violations`).toEqual([]);
          }
          // Keyboard navigation still works: focus never left the combobox,
          // and the arrows moved the selection the combobox announces.
          await expect(input).toBeFocused();
          await expect(input).toHaveValue(query);
          // visited = [typed, Down, Down, Up]: Down moves, Up comes back.
          const nav = `query "${query}" @${String(width)}px ${theme}: arrows`;
          check(visited[0], `${nav}: an option is active after typing`).not.toBeNull();
          check(visited[1], `${nav}: ArrowDown moves the active option`).not.toBe(visited[0]);
          check(visited[3], `${nav}: ArrowUp returns to the previous option`).toBe(visited[1]);
        }
      }
    });
  });
}

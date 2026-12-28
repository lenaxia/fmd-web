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
  CATALOG_ID,
  MODULE_ID,
  entries,
  info as infoFixture,
  installMockApi,
  job as jobFixture,
  module as moduleFixture,
} from './fixtures';
import type { FavoriteT } from '../src/api/hooks';

/** The validator's real overflow culprit, plus one unbroken token
 * (a URL-ish slug) that only wraps with overflow-wrap:anywhere. */
const LONG_TITLE =
  'One Piece - Johnny & Yosaku Become Pirate Hunters Again (Doujinshi) Extended Edition Volume Collection';
const LONG_TOKEN = 'Supercalifragilisticexpialidocious_Unbroken_Title_Without_Any_Spaces_At_All';

const longEntries = [
  { ...entries[0], title: LONG_TITLE, authors: 'An Author With A Very Long Pen Name Indeed' },
  { ...entries[1], title: LONG_TOKEN },
];

function json(body: unknown, status = 200): { status: number; contentType: string; body: string } {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

const CLEAN_MODULE = { ...moduleFixture, capabilities: { ...moduleFixture.capabilities, known_broken_flags: [] } };

const FAVORITE: FavoriteT = {
  id: `${MODULE_ID}/manga/alpha`,
  moduleId: MODULE_ID,
  url: '/manga/alpha',
  title: LONG_TITLE,
  status: 'Ongoing',
  enabled: true,
  autoDownload: false,
  currentChapter: null,
  saveTo: '',
  dateAdded: '2026-11-12T00:00:00Z',
  coverLink: null,
  lastCheck: null,
  lastUpdated: null,
  newChapterCount: 0,
};

const NOW = '2026-11-13T00:00:00Z';

async function installLongTitleApi(page: Page): Promise<void> {
  await page.route(/^https?:\/\/[^/]+\/api\/readyz$/, (route: Route): void => {
    void route.fulfill(json({ ready: true, reason: 'ready' }));
  });
  await page.routeWebSocket(/^ws:\/\/[^/]+\/ws$/, (ws): void => {
    ws.onMessage((): void => {});
  });
  await page.route(/^https?:\/\/[^/]+\/api\/modules$/, (route: Route): void => {
    void route.fulfill(json({ modules: [CLEAN_MODULE], count: 1 }));
  });
  await page.route(/^https?:\/\/[^/]+\/api\/search/, (route: Route): void => {
    const matched = longEntries.map((entry): unknown => ({ ...entry, site: MODULE_ID, siteName: 'FixtureSite' }));
    void route.fulfill(
      json({
        entries: matched,
        facets: [{ siteId: MODULE_ID, siteName: 'FixtureSite', count: matched.length }],
        warnings: [],
        excluded: [],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/catalog\/[^/]+\/latest/, (route: Route): void => {
    void route.fulfill(json({ entries: longEntries, total: 2 }));
  });
  await page.route(/^https?:\/\/[^/]+\/api\/info$/, (route: Route): void => {
    void route.fulfill(
      json({
        ...infoFixture,
        title: LONG_TITLE,
        chapterNames: [`Chapter 1: ${LONG_TOKEN}`, 'Chapter 2: The Middle'],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/jobs\?/, (route: Route): void => {
    void route.fulfill(
      json({
        jobs: [
          { ...jobFixture, payload: { mangaTitle: LONG_TITLE, chapterName: `Chapter 1: ${LONG_TOKEN}` } },
          {
            ...jobFixture,
            id: 'f'.repeat(32),
            state: 'failed',
            error: `GetPageNumber produced no pages for https://fixtures.example/${LONG_TOKEN}`,
            payload: { mangaTitle: LONG_TOKEN, chapterName: 'Chapter 2' },
          },
        ],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/favorites(\?|$)/, (route: Route): void => {
    if (route.request().method() === 'GET') {
      void route.fulfill(json({ favorites: [FAVORITE] }));
      return;
    }
    void route.fallback();
  });
  await page.route(/^https?:\/\/[^/]+\/api\/library(\?|$)/, (route: Route): void => {
    void route.fulfill(
      json({
        files: [
          {
            id: '7',
            moduleId: MODULE_ID,
            manga: LONG_TITLE,
            fileName: `${LONG_TOKEN} Chapter 1 The Beginning.zip`,
            bytes: 1258291,
            createdAt: NOW,
          },
        ],
      }),
    );
  });
  await page.route(/^https?:\/\/[^/]+\/api\/triage$/, (route: Route): void => {
    void route.fulfill(
      json({
        failedTotal: 1,
        generatedAt: NOW,
        groups: [
          { cause: 'site_dead', count: 0, sites: [] },
          { cause: 'antibot', count: 0, sites: [] },
          { cause: 'throttled', count: 0, sites: [] },
          {
            cause: 'module_broken',
            count: 1,
            sites: [
              {
                moduleId: MODULE_ID,
                siteName: 'FixtureSite',
                availability: { status: 'unknown', checkedAt: null, reason: null },
                jobs: [
                  {
                    id: '11',
                    mangaTitle: LONG_TITLE,
                    chapterName: LONG_TOKEN,
                    error: `GetPageNumber produced no pages for https://fixtures.example/${LONG_TOKEN}`,
                    failureKind: 'net',
                    updatedAt: NOW,
                  },
                ],
              },
            ],
          },
          { cause: 'engine_fault', count: 0, sites: [] },
          { cause: 'other', count: 0, sites: [] },
        ],
      }),
    );
  });
}

const MANGA_ROUTE = `/#/manga?catalog=${CATALOG_ID}&module=${MODULE_ID}&url=${encodeURIComponent(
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
}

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
    name: 'site picker',
    route: '/#/browse?sites=1',
    h1: 'Browse sites',
    ready: async (page): Promise<void> => {
      await expect(page.getByText('FixtureSite').first()).toBeVisible();
    },
  },
  {
    name: 'site entries',
    route: `/#/browse?site=${MODULE_ID}`,
    h1: 'Browse',
    tab: 'FixtureSite · Browse',
    ready: async (page): Promise<void> => {
      await expect(page.getByRole('button', { name: new RegExp(`^${LONG_TITLE.slice(0, 20)}`) }).first()).toBeVisible();
    },
  },
  {
    name: 'manga',
    route: MANGA_ROUTE,
    h1: LONG_TITLE,
    ready: async (page): Promise<void> => {
      await expect(page.getByText(/Chapters \(2\)/)).toBeVisible();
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
      await expect(page.getByRole('list', { name: 'Sites' }).getByText('FixtureSite', { exact: true })).toBeVisible();
    },
  },
];

test.beforeEach(async ({ page }: { page: Page }): Promise<void> => {
  await installMockApi(page);
  await installLongTitleApi(page);
});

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

          // axe's default rule set: every WCAG 2.0–2.2 A/AA rule plus best
          // practices (experimental rules stay off, as axe ships them).
          const results = await new AxeBuilder({ page }).analyze();
          const blocking = results.violations
            .filter((v): boolean => v.impact === 'serious' || v.impact === 'critical')
            .map(
              (v): string =>
                `${v.id} (${v.impact ?? ''}): ${v.nodes
                  .slice(0, 4)
                  .map((n): string => `${n.target.join(' ')} → ${n.html.slice(0, 160)} [${(n.failureSummary ?? '').replace(/\s+/g, ' ').slice(0, 200)}]`)
                  .join(' ;; ')}`,
            );
          check(blocking, `${at}: axe serious/critical violations`).toEqual([]);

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

/**
 * Shared mock API for the dialog specs (dialog-viewport, MA-03;
 * dialog-focus, story 80): one favorite with a long title, a Transfer
 * target whose preview maps to a long URL, and a counted transfer POST.
 */
import type { Page } from '@playwright/test';
import { MODULE_ID, entries, installMockApi, module as moduleFixture, starWrapModules } from './fixtures';
import type { FavoriteT, ModuleSummaryT } from '../src/api/hooks';

export const FAVORITE_ID = `${MODULE_ID}${entries[0]?.link ?? ''}`.toLowerCase();
export const FAVORITE: FavoriteT = {
  id: FAVORITE_ID,
  moduleId: MODULE_ID,
  url: entries[0]?.link ?? '',
  title: 'One Piece - Johnny & Yosaku Become Pirate Hunters Again (Doujinshi) Extended Edition',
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
  unseenCount: 0,
};
export const TARGET = starWrapModules[2] ?? moduleFixture;
export const TARGET_URL =
  'https://reader.tenshi-scans.example/manga/one-piece-johnny-and-yosaku-become-pirate-hunters-again-doujinshi-extended-edition';

export interface Transfers {
  posts: number;
}

export interface FixtureOptions {
  /** More target sites (after the fixture targets A→Z), so the target
   * list fills its max height the way a real 450-site list does. */
  readonly fillerSites?: number;
  /** The favorite's title and the preview's target URL (default: the
   * long ones above). */
  readonly title?: string;
  readonly targetUrl?: string;
}

export async function installFixtures(page: Page, transfers: Transfers, options: FixtureOptions = {}): Promise<void> {
  await installMockApi(page);
  const { fillerSites = 0, targetUrl = TARGET_URL } = options;
  const favorite: FavoriteT = { ...FAVORITE, title: options.title ?? FAVORITE.title };
  const filler = Array.from({ length: fillerSites }, (_, index): ModuleSummaryT => {
    const name = `Zeta Scans ${String(index + 1).padStart(2, '0')}`;
    return {
      ...TARGET,
      id: `f111${String(index).padStart(28, '0')}`,
      name,
      rootURL: `https://zeta-${String(index + 1)}.example`,
      file: `modules/${name.replace(/ /g, '')}.lua`,
    };
  });
  const modules = [moduleFixture, ...starWrapModules, ...filler];
  await page.route(/\/api\/modules/, (route): void => {
    void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ modules, count: modules.length }) });
  });
  await page.route(/\/api\/favorites(\?|$)/, (route): void => {
    if (route.request().method() === 'GET') {
      void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ favorites: [favorite] }) });
    } else {
      void route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ favorite }) });
    }
  });
  await page.route(/\/api\/favorites\/[^/]+\/transfer\/preview$/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ valid: true, targetModuleId: TARGET.id, targetUrl, matchedTitle: favorite.title }),
    });
  });
  await page.route(/\/api\/favorites\/[^/]+\/transfer$/, (route): void => {
    transfers.posts += 1;
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ favorite: { ...favorite, moduleId: TARGET.id, url: targetUrl }, reloadedFromServer: false }),
    });
  });
}

/**
 * DIALOGS FIT THE PHONE (MA-03, story 78, tsk-retro-harvest-types —
 * mobile project, touch emulation): a dialog is never taller than the
 * viewport and its actions are always on screen and tappable.
 *
 * The v1.0 mobile/a11y validator measured the Transfer site dialog at
 * 844×390 landscape at top −131 / bottom 522 with no scroll container:
 * Close, Cancel and Transfer could not be reached by touch. In portrait
 * the mapping preview grew it off-screen (390×844: Close and Cancel
 * gone; 360×740: 25 px of Transfer left).
 *
 * At 320×568, 360×740, 390×844 and 844×390, for Transfer site (opened,
 * then after a valid mapping preview with a long target URL), Change
 * save-to and Import list (with a long loaded list), every action must
 * be:
 *  - fully inside the viewport AND inside the dialog's visible box;
 *  - the element a tap at its centre hits (nothing covers it);
 *  - at least 44 × 44 px (the touch token), landscape included;
 * at both ends of the dialog's own scroll. The footer actions must hold
 * at every scroll position; Close sits at the top. Then a real tap on
 * Transfer must POST the transfer.
 *
 * Add account (Settings → Accounts) is an inline form in a scrolling
 * page, not a dialog: its Save must scroll into reach and take a tap.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { MODULE_ID, entries, installMockApi, module as moduleFixture, starWrapModules } from './fixtures';
import type { FavoriteT } from '../src/api/hooks';

const VIEWPORTS = [
  { width: 320, height: 568 },
  { width: 360, height: 740 },
  { width: 390, height: 844 },
  { width: 844, height: 390 },
] as const;

/** The touch token (--spacing-touch-target, 2.75rem) with 0.5 px rendering tolerance. */
const TOUCH_MIN = 43.5;

const FAVORITE_ID = `${MODULE_ID}${entries[0]?.link ?? ''}`.toLowerCase();
const FAVORITE: FavoriteT = {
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
const TARGET = starWrapModules[2] ?? moduleFixture;
const TARGET_URL =
  'https://reader.tenshi-scans.example/manga/one-piece-johnny-and-yosaku-become-pirate-hunters-again-doujinshi-extended-edition';

interface Transfers {
  posts: number;
}

async function installFixtures(page: Page, transfers: Transfers): Promise<void> {
  await installMockApi(page);
  const modules = [moduleFixture, ...starWrapModules];
  await page.route(/\/api\/modules/, (route): void => {
    void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ modules, count: modules.length }) });
  });
  await page.route(/\/api\/favorites(\?|$)/, (route): void => {
    if (route.request().method() === 'GET') {
      void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ favorites: [FAVORITE] }) });
    } else {
      void route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ favorite: FAVORITE }) });
    }
  });
  await page.route(/\/api\/favorites\/[^/]+\/transfer\/preview$/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ valid: true, targetModuleId: TARGET.id, targetUrl: TARGET_URL, matchedTitle: FAVORITE.title }),
    });
  });
  await page.route(/\/api\/favorites\/[^/]+\/transfer$/, (route): void => {
    transfers.posts += 1;
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ favorite: { ...FAVORITE, moduleId: TARGET.id, url: TARGET_URL }, reloadedFromServer: false }),
    });
  });
}

interface Reach {
  readonly box: { x: number; y: number; width: number; height: number };
  readonly inViewport: boolean;
  readonly inDialog: boolean;
  readonly hit: boolean;
}

/** Where an action is, whether it is inside the viewport and the
 * dialog's visible box, and whether a tap at its centre lands on it. */
async function reach(action: Locator): Promise<Reach> {
  return action.evaluate((el): Reach => {
    const r = el.getBoundingClientRect();
    const box = { x: r.x, y: r.y, width: r.width, height: r.height };
    const inViewport = r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth;
    const dialog = el.closest('[role="dialog"]');
    let inDialog = true;
    if (dialog !== null) {
      const d = dialog.getBoundingClientRect();
      inDialog = r.top >= d.top - 0.5 && r.bottom <= d.bottom + 0.5 && r.left >= d.left - 0.5 && r.right <= d.right + 0.5;
    }
    // A disabled Button is pointer-events:none (Transfer before a valid
    // preview): hit-test the box it occupies, not its event handling.
    const html = el as HTMLElement;
    const pointerEvents = html.style.pointerEvents;
    html.style.pointerEvents = 'auto';
    const target = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    html.style.pointerEvents = pointerEvents;
    const hit = target !== null && (target === el || el.contains(target));
    return { box, inViewport, inDialog, hit };
  });
}

async function expectTappable(action: Locator, at: string): Promise<void> {
  await expect(action, `${at}: visible`).toBeVisible();
  const r = await reach(action);
  const where = `${at} ${JSON.stringify(r.box)}`;
  expect.soft(r.inViewport, `${where}: inside the viewport`).toBe(true);
  expect.soft(r.inDialog, `${where}: inside the dialog's visible box`).toBe(true);
  expect.soft(r.hit, `${where}: a tap at its centre lands on it`).toBe(true);
  expect.soft(r.box.width, `${where}: width >= 44`).toBeGreaterThanOrEqual(TOUCH_MIN);
  expect.soft(r.box.height, `${where}: height >= 44`).toBeGreaterThanOrEqual(TOUCH_MIN);
}

async function scrollDialog(dialog: Locator, to: 'top' | 'bottom'): Promise<void> {
  await dialog.evaluate((el, where): void => {
    el.scrollTop = where === 'top' ? 0 : el.scrollHeight;
  }, to);
}

/** The dialog fits the viewport; the footer actions are reachable at
 * both ends of its scroll; Close is reachable at the top. */
async function expectActionsReachable(
  page: Page,
  dialog: Locator,
  footer: readonly Locator[],
  at: string,
): Promise<void> {
  const viewport = page.viewportSize();
  const box = await dialog.boundingBox();
  expect.soft(box !== null && box.y >= 0 && box.y + box.height <= (viewport?.height ?? 0) + 0.5, `${at}: dialog ${JSON.stringify(box)} inside the viewport`).toBe(true);
  const close = dialog.getByRole('button', { name: 'Close', exact: true }).last();
  for (const end of ['bottom', 'top'] as const) {
    await scrollDialog(dialog, end);
    for (const [index, action] of footer.entries()) {
      await expectTappable(action, `${at} scrolled to ${end}: footer action ${String(index)}`);
    }
  }
  await expectTappable(close, `${at} scrolled to top: Close`);
}

async function openRowMenuItem(page: Page, item: 'transfer' | 'saveto'): Promise<void> {
  await page.goto('/#/favorites');
  await page.getByTestId(`favorite-menu-${FAVORITE_ID}`).tap();
  await page.getByTestId(`favorite-menu-${item}-${FAVORITE_ID}`).tap();
}

for (const viewport of VIEWPORTS) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`MA-03 dialogs fit ${size}`, (): void => {
    test.use({ viewport });

    test(`Transfer site @${size}: actions on screen and 44 px, before and after a mapping preview; Transfer taps through`, async ({ page }): Promise<void> => {
      const transfers: Transfers = { posts: 0 };
      await installFixtures(page, transfers);
      await openRowMenuItem(page, 'transfer');
      const dialog = page.getByTestId('transfer-dialog');
      await expect(dialog).toBeVisible();
      await page.waitForTimeout(300); // the zoom-in enter animation settles
      const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
      const apply = dialog.getByTestId('transfer-apply');
      await expectActionsReachable(page, dialog, [cancel, apply], `transfer @${size} opened`);

      await dialog.getByTestId(`transfer-target-option-${TARGET.id}`).tap();
      await expect(dialog.getByTestId('transfer-preview-valid')).toBeVisible();
      await expect(apply).toBeEnabled();
      await expectActionsReachable(page, dialog, [cancel, apply], `transfer @${size} after preview`);

      // The dialog is scrolled to the top here (Close was the last
      // check): the sticky footer still takes a real tap.
      await apply.tap();
      await expect.poll((): number => transfers.posts).toBe(1);
      await expect(dialog).toBeHidden();
    });

    test(`Change save-to @${size}: actions on screen and 44 px`, async ({ page }): Promise<void> => {
      await installFixtures(page, { posts: 0 });
      await openRowMenuItem(page, 'saveto');
      const dialog = page.getByTestId('saveto-dialog');
      await expect(dialog).toBeVisible();
      await page.waitForTimeout(300);
      await expectActionsReachable(
        page,
        dialog,
        [dialog.getByRole('button', { name: 'Cancel', exact: true }), dialog.getByTestId('saveto-save')],
        `save-to @${size}`,
      );
    });

    test(`Import list @${size}: actions on screen and 44 px with a long list loaded`, async ({ page }): Promise<void> => {
      await installFixtures(page, { posts: 0 });
      await page.goto('/#/favorites');
      await page.getByTestId('import-list-button').tap();
      const dialog = page.getByTestId('import-favorites-dialog');
      await expect(dialog).toBeVisible();
      await page.waitForTimeout(300);
      const list = Array.from({ length: 30 }, (_, index): object => ({
        moduleid: MODULE_ID,
        link: `/manga/import-${String(index)}`,
        title: `Imported title number ${String(index)} with a long enough name to truncate`,
      }));
      await dialog.getByTestId('import-file-input').setInputFiles({
        name: 'favorites-export-with-a-long-file-name.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(list)),
      });
      await expect(dialog.getByTestId('import-summary')).toContainText('30 pending');
      const footer = [dialog.getByRole('button', { name: 'Close', exact: true }).first(), dialog.getByTestId('import-run')];
      await expectActionsReachable(page, dialog, footer, `import @${size}`);
    });

    test(`Add account @${size}: the inline form's Save scrolls into reach and takes a tap`, async ({ page }): Promise<void> => {
      await installFixtures(page, { posts: 0 });
      let upserts = 0;
      await page.route(/\/api\/accounts\/[^/]+$/, (route): void => {
        upserts += 1;
        void route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ account: { moduleId: MODULE_ID, username: 'reader', status: 'asUnknown' } }),
        });
      });
      await page.goto('/#/settings?section=accounts');
      const card = page.getByRole('form', { name: `Account for ${moduleFixture.name}` })
        .or(page.getByRole('group', { name: `Account for ${moduleFixture.name}` }));
      const add = card.getByRole('button', { name: `Add account for ${moduleFixture.name}` });
      if (viewport.width < 768) {
        // Story 56: on a phone a site with no stored account is one line.
        await expect(add).toBeVisible();
        await add.tap();
        await expect(page.locator(`#account-username-${MODULE_ID}`)).toBeFocused();
      }
      await page.locator(`#account-username-${MODULE_ID}`).fill('reader');
      const save = page.getByRole('form', { name: `Account for ${moduleFixture.name}` }).getByRole('button', { name: 'Save', exact: true });
      await save.scrollIntoViewIfNeeded();
      const r = await reach(save);
      expect.soft(r.inViewport, `add account @${size} ${JSON.stringify(r.box)}: Save inside the viewport`).toBe(true);
      expect.soft(r.hit, `add account @${size} ${JSON.stringify(r.box)}: a tap at its centre lands on Save`).toBe(true);
      await save.tap();
      await expect.poll((): number => upserts).toBe(1);
    });
  });
}

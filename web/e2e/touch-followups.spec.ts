/**
 * TOUCH FOLLOW-UPS TO STORY 82 (tsk-rainy-kitchen-feels; PR #76 review
 * non-blocking items 1 and 2, both present on main before this fix):
 *  1. Settings → Accounts is an inline form on the page, not a dialog,
 *     so #76's dialog-scoped coarse-pointer floor never reached it. On a
 *     phone held sideways (844×390, at or above md, pointer coarse) the
 *     width-keyed `max-md:` floor is off and the opened form had desktop
 *     sizes: username/password 176×36, Show password 36×36, Save 58×32,
 *     Check login 126×32, Cookies… 95×28. Every control in the account
 *     form must be at least 44 × 44 on a coarse pointer there (740×360,
 *     below md, guards that the width-keyed floor still holds), and with
 *     a fine pointer at 844×390 and 1280×800 the desktop sizes stay.
 *     The whole section counts, not only the per-site form: with more
 *     than UNSTORED_ACCOUNT_CAP (24) sites without an account, the "Show
 *     all N sites" expander (the only way to reach the rest; production
 *     lists hundreds) was 209×32 at 844×390, 932×430 and 1024×768.
 *  2. The Import list report (the focusable, scrolling list of rows) is
 *     max-h-56 (224 px); at 740×360 the dialog body that holds it is
 *     shorter than that, so the focused report could never be fully in
 *     view: its bottom (or top) sat cut off by the body (at 568×320,
 *     an iPhone SE held sideways, too). The focused report must fit
 *     whole inside the body, clear of the Close and the footer, and its
 *     last row must be reachable by scrolling it.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { MODULE_ID, module as moduleFixture } from './fixtures';
import type { ModuleSummaryT } from '../src/api/hooks';
import { installFixtures } from './dialog-fixtures';

/** The touch token (--spacing-touch-target, 2.75rem) with 0.5 px rendering tolerance. */
const TOUCH_MIN = 43.5;

interface Control {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

/** Every rendered control under `root` (the account form, or the whole
 * Accounts section) (disabled ones included:
 * they are drawn and become targets once enabled) and its size. */
async function controls(scope: Locator): Promise<readonly Control[]> {
  return scope.evaluate((root): Control[] => {
    const selector = 'button, a[href], input:not([type=hidden]), select, textarea, [role=checkbox], [role=switch]';
    return Array.from(root.querySelectorAll<HTMLElement>(selector))
      .filter((el): boolean => {
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      })
      .map((el): Control => {
        const r = el.getBoundingClientRect();
        const name = el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? (el.textContent ?? '').trim().slice(0, 30);
        return { name: `${el.tagName.toLowerCase()} ${name}`, width: Math.round(r.width), height: Math.round(r.height) };
      });
  });
}

type AccountState = 'stored' | 'new';

/** Settings → Accounts with the fixture site's account form open: a
 * stored account (every action enabled) or a new one (Add account). */
async function openAccountForm(page: Page, state: AccountState): Promise<Locator> {
  await installFixtures(page, { posts: 0 });
  if (state === 'stored') {
    await page.route(/^https?:\/\/[^/]+\/api\/accounts(\?|$)/, (route): void => {
      void route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ accounts: [{ moduleId: MODULE_ID, username: 'reader', enabled: true, status: 'asValid' }], count: 1 }),
      });
    });
  }
  await page.goto('/#/settings?section=accounts');
  const form = page.getByRole('form', { name: `Account for ${moduleFixture.name}` });
  const add = page.getByRole('button', { name: `Add account for ${moduleFixture.name}` });
  if (state === 'stored') {
    await expect(form.getByLabel(/^Username for /)).toHaveValue('reader');
  } else if (await page.evaluate((): boolean => matchMedia('(max-width: 767px)').matches)) {
    // Story 56: below md a site with no stored account is one line.
    await add.tap();
  }
  await expect(form).toBeVisible();
  await form.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  return form;
}

for (const viewport of [{ width: 844, height: 390 }, { width: 740, height: 360 }] as const) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`Add account on a landscape phone ${size} (coarse pointer)`, (): void => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    for (const state of ['stored', 'new'] as const) {
      test(`${state} account @${size}: every control is at least 44 x 44; axe clean`, async ({ page }): Promise<void> => {
        const form = await openAccountForm(page, state);
        expect(await page.evaluate((): boolean => matchMedia('(pointer: coarse)').matches), 'landscape phone: coarse pointer').toBe(true);
        const all = await controls(form);
        expect(all.length, 'the form has its inputs and actions').toBeGreaterThanOrEqual(7);
        const small = all.filter((c): boolean => c.width < TOUCH_MIN || c.height < TOUCH_MIN);
        expect(small, `account form @${size}: controls under 44 px`).toEqual([]);
        // The Show password toggle sits inside the password field: the
        // typed text must stop short of it.
        const inset = await page.locator(`#account-password-${MODULE_ID}`).evaluate((el): number => parseFloat(getComputedStyle(el).paddingRight));
        expect(inset, 'password padding clears the 44 px toggle').toBeGreaterThanOrEqual(TOUCH_MIN);
        const results = await new AxeBuilder({ page })
          .include('[data-testid=accounts-section]')
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze();
        const serious = results.violations
          .filter((v): boolean => v.impact === 'serious' || v.impact === 'critical')
          .map((v): string => `${v.id}: ${v.nodes.map((n): string => n.target.join(' ')).join(' ;; ')}`);
        expect(serious, `accounts @${size}: axe serious/critical`).toEqual([]);
      });
    }
  });
}

for (const viewport of [{ width: 844, height: 390 }, { width: 1280, height: 800 }] as const) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`Add account desktop density unchanged with a fine pointer ${size}`, (): void => {
    test.use({ viewport, isMobile: false, hasTouch: false });

    test(`stored account @${size}: desktop control sizes`, async ({ page }): Promise<void> => {
      const form = await openAccountForm(page, 'stored');
      expect(await page.evaluate((): boolean => matchMedia('(pointer: fine)').matches)).toBe(true);
      const height = async (target: Locator): Promise<number> => Math.round((await target.boundingBox())?.height ?? 0);
      expect(await height(page.locator(`#account-username-${MODULE_ID}`)), 'username (h-9)').toBe(36);
      expect(await height(page.locator(`#account-password-${MODULE_ID}`)), 'password (h-9)').toBe(36);
      expect(await form.getByRole('button', { name: /^Show password for / }).boundingBox(), 'Show password (w-9)').toMatchObject({ width: 36, height: 36 });
      expect(await height(form.getByRole('button', { name: 'Save', exact: true })), 'Save (h-8)').toBe(32);
      expect(await height(form.getByRole('button', { name: 'Check login' })), 'Check login (h-8)').toBe(32);
      expect(await height(form.getByRole('button', { name: 'Cookies…' })), 'Cookies… (h-7)').toBe(28);
      expect(await height(form.getByRole('button', { name: 'Remove' })), 'Remove (h-8)').toBe(32);
    });
  });
}

/** More account-capable sites than UNSTORED_ACCOUNT_CAP (24), none with
 * an account, so the section renders its "Show all" expander. */
const EXTRA_ACCOUNT_SITES = 30;

/** Settings → Accounts with the fixture site's account stored and
 * EXTRA_ACCOUNT_SITES more sites without one. */
async function openCappedAccounts(page: Page): Promise<{ section: Locator; showAll: Locator }> {
  await installFixtures(page, { posts: 0 });
  const extra = Array.from({ length: EXTRA_ACCOUNT_SITES }, (_, index): ModuleSummaryT => ({
    ...moduleFixture,
    id: `a222${String(index).padStart(28, '0')}`,
    name: `Account Site ${String(index + 1).padStart(2, '0')}`,
    rootURL: `https://account-${String(index + 1)}.example`,
    file: `modules/AccountSite${String(index + 1)}.lua`,
  }));
  const modules = [moduleFixture, ...extra];
  await page.route(/\/api\/modules/, (route): void => {
    void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ modules, count: modules.length }) });
  });
  await page.route(/^https?:\/\/[^/]+\/api\/accounts(\?|$)/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ accounts: [{ moduleId: MODULE_ID, username: 'reader', enabled: true, status: 'asValid' }], count: 1 }),
    });
  });
  await page.goto('/#/settings?section=accounts');
  const section = page.getByTestId('accounts-section');
  await expect(section.getByLabel(/^Username for /).first()).toHaveValue('reader');
  const showAll = section.getByRole('button', { name: /^Show all \d+ sites/ });
  await expect(showAll).toBeVisible();
  await showAll.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  return { section, showAll };
}

for (const viewport of [
  { width: 844, height: 390 },
  { width: 932, height: 430 },
  { width: 1024, height: 768 },
  { width: 740, height: 360 },
] as const) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`the whole Accounts section on a coarse pointer ${size}`, (): void => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    test(`more than 24 sites @${size}: every control in the section, "Show all" included, is at least 44 x 44`, async ({ page }): Promise<void> => {
      const { section } = await openCappedAccounts(page);
      expect(await page.evaluate((): boolean => matchMedia('(pointer: coarse)').matches), 'coarse pointer').toBe(true);
      const small = (await controls(section)).filter((c): boolean => c.width < TOUCH_MIN || c.height < TOUCH_MIN);
      expect(small, `accounts section @${size}: controls under 44 px`).toEqual([]);
    });
  });
}

for (const viewport of [{ width: 844, height: 390 }, { width: 1280, height: 800 }] as const) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`"Show all" keeps desktop density with a fine pointer ${size}`, (): void => {
    test.use({ viewport, isMobile: false, hasTouch: false });

    test(`more than 24 sites @${size}: "Show all" is h-8`, async ({ page }): Promise<void> => {
      const { showAll } = await openCappedAccounts(page);
      expect(await page.evaluate((): boolean => matchMedia('(pointer: fine)').matches)).toBe(true);
      expect(Math.round((await showAll.boundingBox())?.height ?? 0), 'Show all (h-8)').toBe(32);
    });
  });
}

/** Open Import list with `count` rows loaded. */
async function openImport(page: Page, count: number): Promise<Locator> {
  await installFixtures(page, { posts: 0 });
  await page.goto('/#/favorites');
  const button = page.getByTestId('import-list-button');
  if (await page.evaluate((): boolean => matchMedia('(pointer: coarse)').matches)) {
    await button.tap();
  } else {
    await button.click();
  }
  const dialog = page.getByTestId('import-favorites-dialog');
  await expect(dialog).toBeVisible();
  const list = Array.from({ length: count }, (_, index): object => ({
    moduleid: MODULE_ID,
    link: `/manga/import-${String(index)}`,
    title: `Imported title number ${String(index)}`,
  }));
  await dialog.getByTestId('import-file-input').setInputFiles({
    name: 'favorites.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(list)),
  });
  await expect(dialog.getByTestId('import-summary')).toContainText(`${String(count)} pending`);
  await page.waitForTimeout(300); // the zoom-in enter animation settles
  return dialog;
}

interface Fit {
  readonly report: { top: number; bottom: number; height: number };
  readonly body: { top: number; bottom: number };
  readonly inBody: boolean;
  readonly inViewport: boolean;
  /** Points on the report's edges that another element (Close, footer) covers. */
  readonly covered: readonly string[];
}

/** Whether the report's whole box is in view inside the dialog body and
 * nothing is drawn over its corners and edge midpoints. */
async function reportFit(report: Locator): Promise<Fit> {
  return report.evaluate((el): Fit => {
    const body = el.closest('[data-slot=dialog-body]');
    if (body === null) throw new Error('report outside the dialog body');
    const r = el.getBoundingClientRect();
    const b = body.getBoundingClientRect();
    // Inside the rounded-md (6 px) corners, which the parent shows through.
    const inset = 8;
    const points: [string, number, number][] = [
      ['top-left', r.left + inset, r.top + inset],
      ['top-right', r.right - inset, r.top + inset],
      ['top-middle', (r.left + r.right) / 2, r.top + inset],
      ['bottom-left', r.left + inset, r.bottom - inset],
      ['bottom-right', r.right - inset, r.bottom - inset],
      ['bottom-middle', (r.left + r.right) / 2, r.bottom - inset],
    ];
    const covered = points
      .filter(([, x, y]): boolean => {
        const hit = document.elementFromPoint(x, y);
        return hit === null || !el.contains(hit);
      })
      .map(([name]): string => name);
    return {
      report: { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) },
      body: { top: Math.round(b.top), bottom: Math.round(b.bottom) },
      inBody: r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5,
      inViewport: r.top >= 0 && r.bottom <= window.innerHeight,
      covered,
    };
  });
}

const IMPORT_VIEWPORTS = [
  { viewport: { width: 740, height: 360 }, touch: true },
  { viewport: { width: 568, height: 320 }, touch: true },
  { viewport: { width: 844, height: 390 }, touch: true },
  { viewport: { width: 844, height: 390 }, touch: false },
  { viewport: { width: 360, height: 740 }, touch: true },
  { viewport: { width: 1280, height: 800 }, touch: false },
] as const;

for (const { viewport, touch } of IMPORT_VIEWPORTS) {
  const size = `${String(viewport.width)}x${String(viewport.height)}${touch ? '' : ' fine'}`;
  test.describe(`Import report fits the dialog body ${size}`, (): void => {
    test.use({ viewport, isMobile: touch, hasTouch: touch });

    for (const count of [8, 30]) {
      test(`${String(count)} rows @${size}: the focused report is whole in view; its last row is reachable`, async ({ page }): Promise<void> => {
        const dialog = await openImport(page, count);
        const report = dialog.getByTestId('import-report');
        // Reach the report by keyboard, as the review did: Tab from Choose file.
        await dialog.getByTestId('import-choose-file').focus();
        await page.keyboard.press('Tab');
        await expect(report).toBeFocused();
        await page.waitForTimeout(150);
        const fit = await reportFit(report);
        expect(fit.inBody, `report @${size} ${JSON.stringify(fit)}: whole inside the body`).toBe(true);
        expect(fit.inViewport, `report @${size} ${JSON.stringify(fit)}: whole inside the viewport`).toBe(true);
        expect(fit.covered, `report @${size} ${JSON.stringify(fit)}: edges covered`).toEqual([]);
        // The list still scrolls, at a usable height (the 5rem floor:
        // two rows or more at 568x320, three or more from 360 px high).
        const rows = viewport.height < 360 ? 2 : 3;
        expect(fit.report.height, `report @${size}: at least ${String(rows)} rows tall`).toBeGreaterThanOrEqual(rows * 32);
        await page.keyboard.press('End');
        const last = report.locator('li').last();
        await expect(last).toContainText(`Imported title number ${String(count - 1)}`);
        // Keyboard scrolling is smooth: poll until it lands.
        await expect.poll(async (): Promise<boolean> => last.evaluate((li): boolean => {
          const region = li.closest('[data-testid=import-report]');
          if (region === null) return false;
          const l = li.getBoundingClientRect();
          const r = region.getBoundingClientRect();
          const hit = document.elementFromPoint((l.left + l.right) / 2, (l.top + l.bottom) / 2);
          return l.top >= r.top - 0.5 && l.bottom <= r.bottom + 0.5 && hit !== null && li.contains(hit);
        }), { message: `report @${size}: the last row scrolls fully into view` }).toBe(true);
      });
    }
  });
}

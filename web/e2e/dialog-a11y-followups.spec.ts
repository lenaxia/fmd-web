/**
 * DIALOG A11Y FOLLOW-UPS FROM THE #72 REVIEW (story 81,
 * tsk-spurious-wardrobe-picnics; all three were present on main before
 * this fix):
 *  1. axe scrollable-region-focusable (serious) on `.import-report`, the
 *     scrolling list of a 30-row Import list, at every size in both
 *     themes: the report must be a labelled scroll region a keyboard can
 *     focus, and axe wcag22aa must report no serious/critical result in
 *     the dialog;
 *  2. the palette's Close (44×44 on touch, 24×24 from md up) sat over the
 *     right end of the search input: the two boxes must not intersect at
 *     320, 360, 390 and 1280 px;
 *  3. a very long file name widened the Import body's grid track past the
 *     body, which then scrolled sideways (about 16 px at 320 px): neither
 *     the dialog nor its body may overflow horizontally.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { MODULE_ID } from './fixtures';
import { installFixtures } from './dialog-fixtures';

const LONG_FILE_NAME =
  'favorites-export-from-the-old-desktop-install-with-a-very-long-file-name-that-never-wraps-2026-12-31.json';

async function useTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.addInitScript((t): void => {
    window.localStorage.setItem('fmd-web-theme', t);
  }, theme);
}

/** Open Import list and load a 30-row list from a file with a long name. */
async function openImportList(page: Page, theme: 'light' | 'dark'): Promise<Locator> {
  await useTheme(page, theme);
  await installFixtures(page, { posts: 0 });
  await page.goto('/#/favorites');
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`));
  await page.getByTestId('import-list-button').click();
  const dialog = page.getByTestId('import-favorites-dialog');
  await expect(dialog).toBeVisible();
  const list = Array.from({ length: 30 }, (_, index): object => ({
    moduleid: MODULE_ID,
    link: `/manga/import-${String(index)}`,
    title: `Imported title number ${String(index)} with a long enough name to truncate`,
  }));
  await dialog.getByTestId('import-file-input').setInputFiles({
    name: LONG_FILE_NAME,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(list)),
  });
  await expect(dialog.getByTestId('import-summary')).toContainText('30 pending');
  await page.waitForTimeout(300); // the zoom-in enter animation settles
  return dialog;
}

async function axeSeriousInDialog(page: Page, selector: string): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .include(selector)
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  return results.violations
    .filter((v): boolean => v.impact === 'serious' || v.impact === 'critical')
    .map((v): string => `${v.id} (${v.impact ?? ''}): ${v.nodes.map((n): string => n.target.join(' ')).join(' ;; ')}`);
}

interface Overflow {
  readonly name: string;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}

/** The dialog and every scroller inside it, with their widths. */
async function horizontalOverflow(dialog: Locator): Promise<readonly Overflow[]> {
  return dialog.evaluate((root): Overflow[] => {
    const boxes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))].filter((el): boolean => {
      const style = getComputedStyle(el);
      return el === root || style.overflowX === 'auto' || style.overflowX === 'scroll';
    });
    return boxes.map((el): Overflow => ({
      name: el.getAttribute('data-testid') ?? el.getAttribute('data-slot') ?? el.className.toString().slice(0, 40),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
  });
}

interface Size {
  readonly width: number;
  readonly height: number;
  readonly touch: boolean;
}

const SIZES: readonly Size[] = [
  { width: 320, height: 640, touch: true },
  { width: 360, height: 740, touch: true },
  { width: 390, height: 844, touch: true },
  { width: 1280, height: 800, touch: false },
];

for (const size of SIZES) {
  const at = `@${String(size.width)}x${String(size.height)}${size.touch ? ' (touch)' : ''}`;
  test.describe(`story 81 ${at}`, (): void => {
    test.use({
      viewport: { width: size.width, height: size.height },
      isMobile: size.touch,
      hasTouch: size.touch,
      deviceScaleFactor: size.touch ? 3 : 1,
    });

    for (const theme of ['light', 'dark'] as const) {
      test(`Import list (30 rows, ${theme}): the report is a focusable, labelled scroll region; axe wcag22aa has no serious/critical`, async ({ page }): Promise<void> => {
        const dialog = await openImportList(page, theme);
        const report = dialog.getByTestId('import-report');
        expect.soft(await axeSeriousInDialog(page, '[data-testid="import-favorites-dialog"]'), `${at} ${theme}: axe serious/critical in Import list`).toEqual([]);
        await expect(report).toHaveAttribute('tabindex', '0');
        await expect(report).toHaveAttribute('role', 'region');
        await expect(report).toHaveAccessibleName('Import report');
        // It really scrolls (else the rule would not apply at all).
        expect(await report.evaluate((el): boolean => el.scrollHeight > el.clientHeight), `${at}: the report scrolls`).toBe(true);
        // Keyboard order: Choose file, then the report, then the actions.
        await dialog.getByTestId('import-choose-file').focus();
        await page.keyboard.press('Tab');
        await expect(report).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(dialog.getByRole('button', { name: 'Close', exact: true }).first()).toBeFocused();
      });
    }

    test('Import list: a very long file name truncates; nothing scrolls sideways', async ({ page }): Promise<void> => {
      const dialog = await openImportList(page, 'light');
      await expect(dialog.getByTestId('import-choose-file')).toContainText(LONG_FILE_NAME);
      for (const box of await horizontalOverflow(dialog)) {
        expect.soft(box.scrollWidth, `${at}: ${box.name} scrollWidth ≤ clientWidth ${String(box.clientWidth)}`).toBeLessThanOrEqual(box.clientWidth);
      }
      const button = await dialog.getByTestId('import-choose-file').boundingBox();
      const body = await dialog.locator('[data-slot="dialog-body"]').boundingBox();
      expect(button, 'the Choose file button is drawn').not.toBeNull();
      expect(body, 'the dialog body is drawn').not.toBeNull();
      if (button !== null && body !== null) {
        expect(button.x + button.width, `${at}: Choose file ends inside the body`).toBeLessThanOrEqual(body.x + body.width + 0.5);
      }
    });

    test("Command palette: Close never overlaps the search input", async ({ page }): Promise<void> => {
      await installFixtures(page, { posts: 0 });
      await page.goto('/#/');
      await page.getByRole('button', { name: 'Open command palette' }).click();
      const input = page.getByTestId('palette-input');
      await expect(input).toBeVisible();
      await page.waitForTimeout(300);
      const dialog = page.getByRole('dialog');
      const close = dialog.locator('[data-slot="dialog-close"]');
      const a = await input.boundingBox();
      const b = await close.boundingBox();
      expect(a, 'the input is drawn').not.toBeNull();
      expect(b, 'Close is drawn').not.toBeNull();
      if (a !== null && b !== null) {
        const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        expect(
          overlapX > 0 && overlapY > 0 ? `${String(Math.round(overlapX))}x${String(Math.round(overlapY))}` : 'none',
          `${at}: Close ${JSON.stringify(b)} over the input ${JSON.stringify(a)}`,
        ).toBe('none');
        if (size.touch) {
          expect(b.width, `${at}: Close stays a 44 px target`).toBeGreaterThanOrEqual(44);
        }
      }
      // And the input's right end is what a tap there hits.
      if (a !== null) {
        const hit = await page.evaluate(
          ([x, y]): string | null => document.elementFromPoint(x, y)?.getAttribute('data-testid') ?? null,
          [a.x + a.width - 2, a.y + a.height / 2] as const,
        );
        expect(hit, `${at}: the input's right end is not under Close`).toBe('palette-input');
      }
    });
  });
}

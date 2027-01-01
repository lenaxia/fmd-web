/**
 * DIALOG TOUCH TARGETS IN PHONE LANDSCAPE, AND THE CLOSE (X) CLEAR OF
 * THE TITLE (story 82, tsk-vibrant-sweater-restricts; v1.0.0-rc2 axe
 * NEW-2 and the title half of NEW-3, both present on main before this
 * fix):
 *  1. NEW-2: the 44 px touch floor was keyed on width (`max-md:`), so a
 *     phone held sideways at or above md (844×390, pointer coarse) got
 *     desktop sizes inside every dialog (740×360 is below md and is the
 *     guard that the width-keyed floor still holds): 'Check mapping'
 *     153×32, the target-site options 32 px, 'Choose file' 36 px, the
 *     'Clear downloaded chapter list' label 20 px. Every enabled control
 *     in Transfer site (after a preview), Import list (a list loaded),
 *     Change save-to and Unfollow must be at least 44 × 44 on a coarse
 *     pointer there. A 16 px checkbox counts as covered when the label
 *     around it is a 44 px target. axe wcag22aa must stay clean;
 *  2. desktop density is unchanged: with a fine pointer at 844×390 and
 *     1280×800 the same controls keep their desktop heights;
 *  3. the Close (44×44 below md, 12 px from the corner) sat over the
 *     title's right end at 320 and 360 px (the title text ran under the
 *     X). The X must not intersect the dialog header's content box, nor any line
 *     of the title or description text, at 320, 360, 390, 844×390 and
 *     1280 px (fine pointer at 1280).
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { MODULE_ID } from './fixtures';
import { FAVORITE_ID, TARGET, installFixtures } from './dialog-fixtures';

/** The touch token (--spacing-touch-target, 2.75rem) with 0.5 px rendering tolerance. */
const TOUCH_MIN = 43.5;

type DialogName = 'transfer' | 'import' | 'saveto' | 'unfollow';
const DIALOGS: readonly DialogName[] = ['transfer', 'import', 'saveto', 'unfollow'];

async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(300); // the zoom-in enter animation settles
}

async function activate(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  const touch = await page.evaluate((): boolean => matchMedia('(pointer: coarse)').matches);
  if (touch) {
    await target.tap();
  } else {
    await target.click();
  }
}

/** Open one dialog in the state the finding was measured in. */
async function openDialog(page: Page, name: DialogName): Promise<Locator> {
  await installFixtures(page, { posts: 0 });
  await page.goto('/#/favorites');
  if (name === 'import') {
    await activate(page, page.getByTestId('import-list-button'));
    const dialog = page.getByTestId('import-favorites-dialog');
    await expect(dialog).toBeVisible();
    const list = Array.from({ length: 8 }, (_, index): object => ({
      moduleid: MODULE_ID,
      link: `/manga/import-${String(index)}`,
      title: `Imported title number ${String(index)}`,
    }));
    await dialog.getByTestId('import-file-input').setInputFiles({
      name: 'favorites.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(list)),
    });
    await expect(dialog.getByTestId('import-summary')).toContainText('8 pending');
    await settle(page);
    return dialog;
  }
  const item = name === 'unfollow' ? 'delete' : name;
  await activate(page, page.getByTestId(`favorite-menu-${FAVORITE_ID}`));
  await activate(page, page.getByTestId(`favorite-menu-${item}-${FAVORITE_ID}`));
  const testId = { transfer: 'transfer-dialog', saveto: 'saveto-dialog', unfollow: 'delete-favorite-dialog' }[name];
  const dialog = page.getByTestId(testId);
  await expect(dialog).toBeVisible();
  await settle(page);
  if (name === 'transfer') {
    await activate(page, dialog.getByTestId(`transfer-target-option-${TARGET.id}`));
    await expect(dialog.getByTestId('transfer-preview-valid')).toBeVisible();
  }
  return dialog;
}

interface Control {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

/** Every enabled, rendered control in the dialog that is smaller than
 * the touch token in either dimension. */
async function smallControls(dialog: Locator, min: number): Promise<readonly Control[]> {
  return dialog.evaluate((root, floor): Control[] => {
    const selector = 'button, a[href], input:not([type=hidden]), select, textarea, [role=checkbox], [role=radio], [role=switch], [role=option], [role=combobox], [role=menuitem], label';
    const controls = Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((el): boolean => {
      if ((el as HTMLButtonElement).disabled || el.closest('[aria-hidden=true]') !== null) return false;
      const r = el.getBoundingClientRect();
      // sr-only (1×1, clipped) and display:none are not targets.
      if (r.width <= 1 || r.height <= 1) return false;
      // A label is a target only when it wraps a control.
      if (el.tagName === 'LABEL') return el.querySelector('input, button, [role=checkbox], [role=radio], [role=switch]') !== null;
      // A native file input behind a Button is not drawn.
      if (el instanceof HTMLInputElement && el.type === 'file' && el.classList.contains('hidden')) return false;
      return true;
    });
    const big = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      return r.width >= floor && r.height >= floor;
    };
    return controls
      .filter((el): boolean => !big(el))
      // A small checkbox inside a label that is itself a 44 px target.
      .filter((el): boolean => {
        const label = el.closest('label');
        return label === null || label === el || !big(label);
      })
      .map((el): Control => {
        const r = el.getBoundingClientRect();
        const name = el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().slice(0, 30);
        return { name: `${el.tagName.toLowerCase()} ${name}`, width: Math.round(r.width), height: Math.round(r.height) };
      });
  }, min);
}

async function axeSeriousInDialog(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .include('[role=dialog]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  return results.violations
    .filter((v): boolean => v.impact === 'serious' || v.impact === 'critical')
    .map((v): string => `${v.id} (${v.impact ?? ''}): ${v.nodes.map((n): string => n.target.join(' ')).join(' ;; ')}`);
}

const LANDSCAPE = [
  { width: 844, height: 390 },
  { width: 740, height: 360 },
] as const;

for (const viewport of LANDSCAPE) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`NEW-2 dialog targets on a landscape phone ${size} (coarse pointer)`, (): void => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    for (const name of DIALOGS) {
      test(`${name} @${size}: every control is at least 44 x 44; axe clean`, async ({ page }): Promise<void> => {
        const dialog = await openDialog(page, name);
        expect(await page.evaluate((): boolean => matchMedia('(pointer: coarse)').matches), 'landscape phone: coarse pointer').toBe(true);
        expect(await smallControls(dialog, TOUCH_MIN), `${name} @${size}: controls under 44 px`).toEqual([]);
        expect(await axeSeriousInDialog(page), `${name} @${size}: axe serious/critical`).toEqual([]);
      });
    }
  });
}

for (const viewport of [{ width: 844, height: 390 }, { width: 1280, height: 800 }] as const) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`desktop density unchanged with a fine pointer ${size}`, (): void => {
    test.use({ viewport, isMobile: false, hasTouch: false });

    test(`transfer @${size}: desktop control heights`, async ({ page }): Promise<void> => {
      const dialog = await openDialog(page, 'transfer');
      expect(await page.evaluate((): boolean => matchMedia('(pointer: fine)').matches)).toBe(true);
      const height = async (target: Locator): Promise<number> => Math.round((await target.boundingBox())?.height ?? 0);
      expect(await height(dialog.getByRole('button', { name: 'Cancel', exact: true })), 'Cancel (h-9)').toBe(36);
      expect(await height(dialog.getByTestId('transfer-apply')), 'Transfer (h-9)').toBe(36);
      expect(await height(dialog.getByTestId('transfer-preview-button')), 'Check mapping (h-8)').toBe(32);
      expect(await height(dialog.getByTestId(`transfer-target-option-${TARGET.id}`)), 'target option').toBeLessThan(TOUCH_MIN);
      const close = dialog.locator('[data-slot=dialog-close]');
      expect(await close.boundingBox(), 'Close (24 x 24)').toMatchObject({ width: 24, height: 24 });
    });
  });
}

interface Overlap {
  readonly close: { left: number; top: number; right: number; bottom: number };
  readonly header: boolean;
  readonly textLines: number;
}

/** Whether the Close box intersects the header's content box or any rendered
 * line of the title and description text. */
async function closeOverHeader(dialog: Locator): Promise<Overlap> {
  return dialog.evaluate((root): Overlap => {
    const close = root.querySelector(':scope > [data-slot=dialog-close]');
    const header = root.querySelector('[data-slot=dialog-header]');
    if (close === null || header === null) throw new Error('dialog without Close or header');
    const x = close.getBoundingClientRect();
    const hits = (r: DOMRect): boolean => r.width > 0 && r.right > x.left && r.left < x.right && r.bottom > x.top && r.top < x.bottom;
    let textLines = 0;
    for (const part of header.querySelectorAll('[data-slot=dialog-title], [data-slot=dialog-description]')) {
      const range = document.createRange();
      range.selectNodeContents(part);
      textLines += Array.from(range.getClientRects()).filter(hits).length;
    }
    // The header's content box: the space its text may use.
    const h = header.getBoundingClientRect();
    const style = getComputedStyle(header);
    const content = new DOMRect(
      h.left + parseFloat(style.paddingLeft),
      h.top + parseFloat(style.paddingTop),
      h.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      h.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    );
    return {
      close: { left: Math.round(x.left), top: Math.round(x.top), right: Math.round(x.right), bottom: Math.round(x.bottom) },
      header: hits(content),
      textLines,
    };
  });
}

const NARROW = [
  { viewport: { width: 320, height: 640 }, touch: true },
  { viewport: { width: 360, height: 740 }, touch: true },
  { viewport: { width: 390, height: 844 }, touch: true },
  { viewport: { width: 844, height: 390 }, touch: true },
  { viewport: { width: 1280, height: 800 }, touch: false },
] as const;

for (const { viewport, touch } of NARROW) {
  const size = `${String(viewport.width)}x${String(viewport.height)}`;
  test.describe(`NEW-3 Close never over the title ${size}`, (): void => {
    test.use({ viewport, isMobile: touch, hasTouch: touch });

    for (const name of DIALOGS) {
      test(`${name} @${size}: the X is clear of the header and its text`, async ({ page }): Promise<void> => {
        const dialog = await openDialog(page, name);
        const overlap = await closeOverHeader(dialog);
        expect(overlap.textLines, `${name} @${size}: title/description lines under the X ${JSON.stringify(overlap.close)}`).toBe(0);
        expect(overlap.header, `${name} @${size}: header content box under the X ${JSON.stringify(overlap.close)}`).toBe(false);
      });
    }
  });
}

/**
 * FOCUS IS NEVER HIDDEN UNDER THE DIALOG FOOTER (story 80,
 * tsk-usable-tabby-prosper; v1.0.0-rc2 axe NEW-1, a regression from the
 * MA-03 fix #66).
 *
 * #66 made DialogContent the scroller with a sticky opaque DialogFooter
 * inside it, so content could rest UNDER the actions:
 *  - (a) WCAG 2.2 AA 2.4.11 Focus Not Obscured: Tab to 'Clear downloaded
 *    chapter list' left the checkbox entirely under the footer at
 *    320×640, at 360×740 after a mapping preview and at 640×400 (a
 *    1280×800 desktop at 200 % zoom) after a preview. Chrome scrolls a
 *    focused control only into the scroller's box, and the footer sat
 *    inside that box;
 *  - (b) axe target-size (serious): at 320×640 after tapping a target
 *    the footer covered 'Check mapping' down to a sliver.
 *
 * Every control a real Tab (and Shift+Tab) lands on, in the Transfer
 * dialog (opened, and after a preview) and the Import list dialog (a
 * long list loaded), must be FULLY visible: inside the viewport, inside
 * every clipping scroller, and the control itself at its centre and at
 * all four corners (nothing, the footer included, drawn over it). At
 * 320×640 after picking a target, axe wcag22aa target-size must pass.
 * The MA-03 guarantees (actions on screen, 44 px on touch) stay covered
 * by dialog-viewport.spec.ts.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { MODULE_ID } from './fixtures';
import { FAVORITE_ID, TARGET, installFixtures, type FixtureOptions } from './dialog-fixtures';

interface FocusView {
  readonly name: string;
  readonly box: { x: number; y: number; width: number; height: number };
  /** Why the focused control is not fully visible; null when it is. */
  readonly problem: string | null;
}

/** Where the focused control is and whether all of it can be seen. */
async function focusView(page: Page): Promise<FocusView> {
  // Let the focus scroll and any layout settle.
  await page.evaluate(
    (): Promise<void> => new Promise((resolve): void => {
      requestAnimationFrame((): void => {
        requestAnimationFrame((): void => {
          resolve();
        });
      });
    }),
  );
  return page.evaluate((): FocusView => {
    const el = document.activeElement as HTMLElement | null;
    if (el === null || el === document.body) {
      return { name: '<none>', box: { x: 0, y: 0, width: 0, height: 0 }, problem: 'nothing focused' };
    }
    const name =
      el.getAttribute('data-testid') ??
      el.getAttribute('aria-label') ??
      (el.textContent ?? '').trim().slice(0, 40) ??
      el.tagName;
    const r = el.getBoundingClientRect();
    const box = { x: r.x, y: r.y, width: r.width, height: r.height };
    const view = (problem: string | null): FocusView => ({ name, box, problem });
    if (el.closest('[role="dialog"]') === null) {
      return view('focus left the dialog');
    }
    const tol = 0.5;
    if (r.top < -tol || r.left < -tol || r.bottom > window.innerHeight + tol || r.right > window.innerWidth + tol) {
      return view('outside the viewport');
    }
    for (let a = el.parentElement; a !== null; a = a.parentElement) {
      const style = getComputedStyle(a);
      if (style.overflowY === 'visible' && style.overflowX === 'visible') {
        continue;
      }
      const c = a.getBoundingClientRect();
      const top = c.top + a.clientTop;
      const left = c.left + a.clientLeft;
      const bottom = top + a.clientHeight;
      const right = left + a.clientWidth;
      if (r.top < top - tol || r.left < left - tol || r.bottom > bottom + tol || r.right > right + tol) {
        return view(`clipped by its scroller ${a.getAttribute('data-slot') ?? a.tagName} [${String(Math.round(top))},${String(Math.round(bottom))}]`);
      }
    }
    // Hit-testing honours border-radius, so the corner samples sit
    // inside a rounded corner (8 px in, or a quarter of a small box).
    const inset = Math.min(8, r.width / 4, r.height / 4);
    const points: readonly (readonly [string, number, number])[] = [
      ['centre', r.left + r.width / 2, r.top + r.height / 2],
      ['top-left', r.left + inset, r.top + inset],
      ['top-right', r.right - inset, r.top + inset],
      ['bottom-left', r.left + inset, r.bottom - inset],
      ['bottom-right', r.right - inset, r.bottom - inset],
    ];
    for (const [where, x, y] of points) {
      const hit = document.elementFromPoint(x, y);
      if (hit === null || (hit !== el && !el.contains(hit))) {
        const by = hit === null
          ? 'nothing'
          : (hit.closest('[data-slot]')?.getAttribute('data-slot') ?? hit.getAttribute('data-testid') ?? hit.tagName);
        return view(`covered at its ${where} by ${by}`);
      }
    }
    return view(null);
  });
}

/** Tab (then Shift+Tab) through the whole focus cycle of the open
 * dialog; every stop must be fully visible. Returns the stops visited. */
async function sweepFocus(page: Page, dialog: Locator, at: string): Promise<readonly string[]> {
  await expect(dialog).toBeVisible();
  const stops: string[] = [];
  for (const key of ['Tab', 'Shift+Tab'] as const) {
    // The first stop the key reaches marks the cycle; the sweep ends when
    // focus comes back to it (the focus trap loops).
    for (let step = 0; step < 40; step += 1) {
      await page.keyboard.press(key);
      const back = await page.evaluate((first: boolean): boolean => {
        const active = document.activeElement;
        if (first) {
          active?.setAttribute('data-focus-sweep-start', '');
          return false;
        }
        return active?.hasAttribute('data-focus-sweep-start') ?? false;
      }, step === 0);
      if (back) {
        break;
      }
      const v = await focusView(page);
      expect.soft(v.problem, `${at} ${key} #${String(step + 1)} '${v.name}' ${JSON.stringify(v.box)}: fully visible`).toBeNull();
      if (key === 'Tab') {
        stops.push(v.name);
      }
    }
    await page.evaluate((): void => {
      document.querySelector('[data-focus-sweep-start]')?.removeAttribute('data-focus-sweep-start');
    });
  }
  return stops;
}

/** The dialog's content shapes: where a control rests depends on how
 * tall the title, the target list and the preview are, so each size runs
 * a long favorite (long title and target URL) and the validated
 * real-world one (One Piece), both with a full target list (a real
 * install lists 450 sites). */
const SHAPES: readonly (FixtureOptions & { readonly label: string })[] = [
  { label: 'long title', fillerSites: 12 },
  { label: 'short title', fillerSites: 12, title: 'One Piece', targetUrl: 'https://reader.tenshi-scans.example/manga/one-piece' },
];

async function openTransfer(page: Page, shape: FixtureOptions = SHAPES[0] ?? {}): Promise<Locator> {
  await installFixtures(page, { posts: 0 }, shape);
  await page.goto('/#/favorites');
  await page.getByTestId(`favorite-menu-${FAVORITE_ID}`).click();
  await page.getByTestId(`favorite-menu-transfer-${FAVORITE_ID}`).click();
  const dialog = page.getByTestId('transfer-dialog');
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(300); // the zoom-in enter animation settles
  return dialog;
}

/** Pick the target the way a user does (a real tap / click on the
 * drawn option, no programmatic scroll) and wait for the valid preview. */
async function pickTarget(page: Page, dialog: Locator, touch: boolean): Promise<void> {
  const option = dialog.getByTestId(`transfer-target-option-${TARGET.id}`);
  if (touch) {
    await option.tap();
  } else {
    await option.click();
  }
  await expect(dialog.getByTestId('transfer-preview-valid')).toBeVisible();
  await expect(dialog.getByTestId('transfer-apply')).toBeEnabled();
  await page.waitForTimeout(100);
}

/** The controls the sweep must reach (the validator's NEW-1 targets);
 * 'Check mapping' is enabled once a target is picked. */
function expectStops(stops: readonly string[], at: string, picked: boolean): void {
  for (const name of ['transfer-target-search', 'transfer-clear-checkbox', 'Cancel', 'Close']) {
    expect.soft(stops, `${at}: Tab reaches ${name}`).toContain(name);
  }
  if (picked) {
    expect.soft(stops, `${at}: Tab reaches Check mapping`).toContain('transfer-preview-button');
    expect.soft(stops, `${at}: Tab reaches Transfer`).toContain('transfer-apply');
  }
}

const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 3 } as const;

test.describe('story 80 focus not obscured @320x640 (touch)', (): void => {
  test.use({ ...PHONE, viewport: { width: 320, height: 640 } });

  for (const shape of SHAPES) {
    test(`Transfer site (${shape.label}): every Tab stop fully visible, opened and after a preview`, async ({ page }): Promise<void> => {
      const at = `transfer @320x640 ${shape.label}`;
      const dialog = await openTransfer(page, shape);
      expectStops(await sweepFocus(page, dialog, `${at} opened`), `${at} opened`, false);
      await pickTarget(page, dialog, true);
      expectStops(await sweepFocus(page, dialog, `${at} after preview`), `${at} after preview`, true);
    });
  }

  test("Transfer site: axe target-size passes on 'Check mapping' after picking a target", async ({ page }): Promise<void> => {
    const dialog = await openTransfer(page);
    await pickTarget(page, dialog, true);
    const check = dialog.getByTestId('transfer-preview-button');
    const results = await new AxeBuilder({ page })
      .include('[data-testid="transfer-dialog"]')
      .withTags(['wcag22aa'])
      .withRules(['target-size'])
      .analyze();
    const failing = results.violations.flatMap((v): string[] => v.nodes.map((n): string => `${v.id}: ${n.target.join(' ')} ${n.failureSummary ?? ''}`));
    expect(failing, 'axe target-size in the Transfer dialog @320x640 after picking a target').toEqual([]);
    const checked = results.passes
      .filter((v): boolean => v.id === 'target-size')
      .flatMap((v): string[] => v.nodes.map((n): string => n.target.join(' ')));
    expect(checked.some((t): boolean => t.includes('transfer-preview-button')), "axe target-size checked 'Check mapping'").toBe(true);
    // And nothing rests over it: the part of it the body shows is the
    // button itself (a resting state may leave it partly scrolled out
    // of the body, never under the footer).
    const hit = await check.evaluate((el): string => {
      const r = el.getBoundingClientRect();
      let top = r.top;
      let bottom = r.bottom;
      for (let a = el.parentElement; a !== null; a = a.parentElement) {
        if (getComputedStyle(a).overflowY !== 'visible') {
          const c = a.getBoundingClientRect();
          top = Math.max(top, c.top + a.clientTop);
          bottom = Math.min(bottom, c.top + a.clientTop + a.clientHeight);
        }
      }
      if (bottom <= top) {
        return 'ok'; // scrolled out of the body's view, not covered
      }
      const target = document.elementFromPoint(r.left + r.width / 2, (top + bottom) / 2);
      return target !== null && (target === el || el.contains(target))
        ? 'ok'
        : `${JSON.stringify(r)} shown ${String(top)}..${String(bottom)} is under ${target?.closest('[data-slot]')?.getAttribute('data-slot') ?? target?.tagName ?? 'nothing'}`;
    });
    expect(hit, "'Check mapping' is not under the footer").toBe('ok');
  });

  test('Import list: every Tab stop fully visible with a long list loaded', async ({ page }): Promise<void> => {
    await installFixtures(page, { posts: 0 });
    await page.goto('/#/favorites');
    await page.getByTestId('import-list-button').click();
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
    await dialog.getByTestId('import-choose-file').focus();
    const stops = await sweepFocus(page, dialog, 'import @320x640');
    expect.soft(stops, 'import @320x640: Tab reaches the Import action').toContain('import-run');
  });
});

test.describe('story 80 focus not obscured @360x740 (touch)', (): void => {
  test.use({ ...PHONE, viewport: { width: 360, height: 740 } });

  for (const shape of SHAPES) {
    test(`Transfer site (${shape.label}): every Tab stop fully visible after a mapping preview`, async ({ page }): Promise<void> => {
      const at = `transfer @360x740 ${shape.label}`;
      const dialog = await openTransfer(page, shape);
      await pickTarget(page, dialog, true);
      expectStops(await sweepFocus(page, dialog, `${at} after preview`), `${at} after preview`, true);
    });
  }
});

test.describe('story 80 focus not obscured @1280x800 at 200% zoom (640x400 CSS px, keyboard)', (): void => {
  test.use({ isMobile: false, hasTouch: false, viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 });

  for (const shape of SHAPES) {
    test(`Transfer site (${shape.label}): every Tab stop fully visible, opened and after a preview`, async ({ page }): Promise<void> => {
      const at = `transfer @200% ${shape.label}`;
      const dialog = await openTransfer(page, shape);
      expectStops(await sweepFocus(page, dialog, `${at} opened`), `${at} opened`, false);
      await pickTarget(page, dialog, false);
      expectStops(await sweepFocus(page, dialog, `${at} after preview`), `${at} after preview`, true);
    });
  }
});

/**
 * Shared virtualization-perf harness (perf.spec.ts desktop +
 * perf-mobile.spec.ts mobile — R3: the scroll-jank contract holds at
 * BOTH viewports). Frame recorder, reveal/wheel helpers and the
 * fixture generators live here so the two projects run byte-identical
 * assertions against their own viewport.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { module as moduleFixture } from './fixtures';
import type { CatalogEntryT, ModuleSummaryT } from '../src/api/hooks';

export const CATALOG_ROWS = 1_200;
export const MODULE_ROWS = 1_000;

export function catalogEntry(i: number): CatalogEntryT {
  return {
    link: `/manga/perf-${i}`,
    title: `Perf Entry ${i}`,
    alttitles: '',
    authors: `Author ${i % 40}`,
    artists: '',
    genres: 'Action',
    status: 'Ongoing',
    summary: '',
    numChapter: i % 50,
    jdn: CATALOG_ROWS - i,
  };
}

export function siteModule(i: number): ModuleSummaryT {
  return {
    ...moduleFixture,
    id: `perfmod${String(i).padStart(6, '0')}`,
    name: `PerfSite ${i}`,
    rootURL: `https://perf-${i}.example`,
    category: `Cat ${i % 12}`,
  };
}

/** Start a rAF gap recorder in the page; returns a stop() that yields the gaps. */
export async function startFrameRecorder(page: Page): Promise<() => Promise<number[]>> {
  await page.evaluate((): void => {
    const w = window as typeof window & { __fmdGaps: number[]; __fmdLast: number };
    w.__fmdGaps = [];
    w.__fmdLast = 0;
    const tick = (t: number): void => {
      const gaps = (window as typeof window & { __fmdGaps: number[] }).__fmdGaps;
      const last = (window as typeof window & { __fmdLast: number }).__fmdLast;
      if (last > 0) {
        gaps.push(t - last);
      }
      (window as typeof window & { __fmdLast: number }).__fmdLast = t;
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  });
  return async (): Promise<number[]> =>
    page.evaluate((): number[] => [...((window as typeof window & { __fmdGaps?: number[] }).__fmdGaps ?? [])]);
}

/** Bring the list fully into the viewport and hover it (BELOW the
 * recorded window — the page-jump itself must not count as jank).
 * Centers the container in the WINDOW (not the page bottom): the
 * settings page's content below the registry has grown with every
 * lane (sections, accounts cards, install rows) — a window.scrollTo
 * (bottom) now overshoots the registry by thousands of px, leaving
 * the hover point off-screen and every wheel a no-op. Centering is
 * layout-independent and keeps the container clear of the sticky
 * header/section-nav bands. */
export async function revealContainer(page: Page, selector: string): Promise<void> {
  await page.locator(selector).evaluate((el: Element): void => {
    el.scrollIntoView({ block: 'center' });
  });
  await page.waitForTimeout(50);
  const box = await page.locator(selector).boundingBox();
  expect(box).not.toBeNull();
  const y = (box?.y ?? 0) + Math.min(60, (box?.height ?? 120) / 2);
  await page.mouse.move((box?.x ?? 0) + 40, y);
}

/** Frame-gap summary of a recorded window (median / worst, ms). */
export interface FrameStats {
  readonly frames: number;
  readonly median: number;
  readonly worst: number;
}

export function frameStats(gaps: readonly number[]): FrameStats {
  const sorted = [...gaps].sort((a, b): number => a - b);
  return {
    frames: sorted.length,
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    worst: sorted[sorted.length - 1] ?? 0,
  };
}

/**
 * Wait until the virtualized container is SETTLED: its scroll offset,
 * height and rendered index window are unchanged for `frames`
 * consecutive animation frames. Counted in FRAMES, never in
 * milliseconds — a loaded runner just takes longer to produce them, it
 * cannot make the wait end early or late relative to the app's work
 * (the virtualizer's measure → re-range → re-render loop settles in a
 * bounded number of frames regardless of how long each frame takes).
 * Resolves false only if the list never settles within `maxFrames`
 * (a real feedback loop — e.g. measurement oscillation — which the
 * caller asserts against).
 */
export async function waitForListSettled(page: Page, frames = 5, maxFrames = 600): Promise<boolean> {
  return await page.evaluate(
    async ({ need, cap }: { need: number; cap: number }): Promise<boolean> =>
      await new Promise<boolean>((resolve): void => {
        let last = '';
        let stable = 0;
        let seen = 0;
        const tick = (): void => {
          const el = document.querySelector('[data-virtualized="true"]');
          const rows = el?.querySelectorAll('li[data-index]') ?? [];
          const first = rows[0]?.getAttribute('data-index') ?? '';
          const tail = rows[rows.length - 1]?.getAttribute('data-index') ?? '';
          const sig = `${String(el?.scrollTop ?? -1)}|${String(el?.scrollHeight ?? -1)}|${first}|${tail}|${String(rows.length)}`;
          stable = sig === last ? stable + 1 : 0;
          last = sig;
          seen += 1;
          if (stable >= need) {
            resolve(true);
          } else if (seen >= cap) {
            resolve(false);
          } else {
            window.requestAnimationFrame(tick);
          }
        };
        window.requestAnimationFrame(tick);
      }),
    { need: frames, cap: maxFrames },
  );
}

/** The rendered window of a settled virtualized list (DOM facts only). */
export interface RenderedWindow {
  readonly rows: number;
  readonly firstIndex: number;
  readonly lastIndex: number;
  /** Every rendered data-index is consecutive (no hole in the window). */
  readonly contiguous: boolean;
  /** The rendered rows cover the container's visible band edge to edge
   * (no blank strip — the user-visible symptom of a virtualizer that
   * fell behind the scroll). */
  readonly coversViewport: boolean;
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly atBottom: boolean;
}

export async function readRenderedWindow(page: Page): Promise<RenderedWindow> {
  return await page.evaluate((): RenderedWindow => {
    const el = document.querySelector('[data-virtualized="true"]');
    if (el === null) {
      return {
        rows: 0, firstIndex: -1, lastIndex: -1, contiguous: false, coversViewport: false,
        scrollTop: -1, scrollHeight: -1, atBottom: false,
      };
    }
    const lis = [...el.querySelectorAll('li[data-index]')];
    const idx = lis.map((li): number => Number(li.getAttribute('data-index'))).sort((a, b): number => a - b);
    const contiguous = idx.every((v, i): boolean => i === 0 || v === (idx[i - 1] ?? -2) + 1);
    const band = el.getBoundingClientRect();
    // The band the rows must fill: the container's client box, clamped
    // to the list's own extent (a list shorter than its container — or
    // the tail — legitimately ends before the container's bottom).
    const ul = el.querySelector('ul');
    const ulBox = ul?.getBoundingClientRect();
    const bandTop = Math.max(band.top + el.clientTop, ulBox?.top ?? band.top);
    const bandBottom = Math.min(band.top + el.clientTop + el.clientHeight, ulBox?.bottom ?? band.bottom);
    let top = Number.POSITIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const li of lis) {
      const r = li.getBoundingClientRect();
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
    }
    return {
      rows: lis.length,
      firstIndex: idx[0] ?? -1,
      lastIndex: idx[idx.length - 1] ?? -1,
      contiguous,
      coversViewport: lis.length > 0 && top <= bandTop + 1 && bottom >= bandBottom - 1,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 2,
    };
  });
}

/** Rows the virtualizer may keep mounted: viewport + 2×overscan(12)
 * with headroom — anything near the item count means virtualization
 * collapsed. */
const MAX_RENDERED_ROWS = 100;

/** Settle, then assert the rendered-window invariants. */
async function assertSettledWindow(page: Page, where: string): Promise<RenderedWindow> {
  expect(await waitForListSettled(page), `${where}: the list settles (no measure/scroll feedback loop)`).toBe(true);
  const w = await readRenderedWindow(page);
  expect(w.rows, `${where}: rows rendered`).toBeGreaterThan(4);
  expect(w.rows, `${where}: DOM stays bounded`).toBeLessThan(MAX_RENDERED_ROWS);
  expect(w.contiguous, `${where}: rendered indices are contiguous`).toBe(true);
  expect(w.coversViewport, `${where}: rendered rows cover the visible band (no blank strip)`).toBe(true);
  return w;
}

/**
 * The virtualization contract shared by both viewport projects (it is
 * viewport-blind), asserted on DOM FACTS AFTER THE LIST SETTLES — never
 * on wall-clock timing:
 *   - bounded DOM (a handful of rows of a 1000+ item list) at the top,
 *     at every checkpoint while wheel-scrolling, and at the tail;
 *   - after every settled checkpoint the rendered window is contiguous
 *     and fills the visible band (no blank strip), and it has MOVED
 *     forward with the scroll;
 *   - the tail is reachable and the last item renders;
 *   - bounded mount churn: each item enters the DOM a bounded number of
 *     times over the whole scroll (key-unstable rows that remount on
 *     every render — the cost class a jank budget was a proxy for —
 *     blow this up deterministically).
 *
 * Why not a frame-time budget (the pre-tsk-daring-hurdle-kicks gate:
 * median rAF gap < 34 ms, worst < 300 ms): rAF gaps on a shared runner
 * measure the RUNNER, not the list — frames are quantized to 16.7 ms
 * and the Browse desktop median sat at 33.3 ms (one quantum under the
 * bar) on an ordinarily loaded box, so any extra scheduler latency
 * flips it; that is why the Settings pair needed a permanent release
 * exemption. The gaps are still RECORDED and attached to the test
 * result (annotation 'frame-gaps') for humans to read — they no longer
 * decide red/green.
 */
export async function assertVirtualizedScroll(
  page: Page,
  opts: {
    readonly list: Locator;
    readonly wheelSteps: number;
    readonly lastIndexMin: number;
  },
): Promise<void> {
  const domRows = await opts.list.locator('li').count();
  expect(domRows).toBeGreaterThan(4);
  expect(domRows).toBeLessThan(MAX_RENDERED_ROWS);

  await revealContainer(page, '[data-virtualized="true"]');
  let prev = await assertSettledWindow(page, 'top');

  // Mount-churn counter: every li[data-index] the virtualizer inserts.
  await page.evaluate((): void => {
    const w = window as typeof window & { __fmdInserted: number; __fmdIndices: Set<string> };
    w.__fmdInserted = 0;
    w.__fmdIndices = new Set<string>();
    const el = document.querySelector('[data-virtualized="true"] ul');
    if (el === null) return;
    new MutationObserver((records): void => {
      for (const rec of records) {
        rec.addedNodes.forEach((n): void => {
          if (n instanceof HTMLLIElement && n.dataset.index !== undefined) {
            w.__fmdInserted += 1;
            w.__fmdIndices.add(n.dataset.index);
          }
        });
      }
    }).observe(el, { childList: true });
  });

  const stop = await startFrameRecorder(page);
  const CHECK_EVERY = 10;
  for (let i = 0; i < opts.wheelSteps; i += 1) {
    await page.mouse.wheel(0, 1_200);
    await page.waitForTimeout(60);
    if (i % CHECK_EVERY === CHECK_EVERY - 1) {
      const w = await assertSettledWindow(page, `wheel step ${String(i + 1)}`);
      if (!prev.atBottom) {
        expect(w.scrollTop, `wheel step ${String(i + 1)}: the scroll advanced`).toBeGreaterThan(prev.scrollTop);
        expect(w.firstIndex, `wheel step ${String(i + 1)}: the rendered window followed the scroll`).toBeGreaterThan(prev.firstIndex);
      }
      prev = w;
    }
  }
  const stats = frameStats(await stop());
  test.info().annotations.push({
    type: 'frame-gaps',
    description: `frames=${String(stats.frames)} median=${stats.median.toFixed(1)}ms worst=${stats.worst.toFixed(1)}ms (report-only)`,
  });

  // Wheel to the END: dynamic row measurement grows the list while
  // scrolling, so a fixed page count can land short of the tail. Each
  // hop settles before the bottom check, so the hop count is a pure
  // function of the list height (≤ height / 4000 px), not of load.
  for (let i = 0; i < 200 && !prev.atBottom; i += 1) {
    await page.mouse.wheel(0, 4_000);
    expect(await waitForListSettled(page), `tail hop ${String(i + 1)}: the list settles`).toBe(true);
    prev = await readRenderedWindow(page);
  }
  const tail = await assertSettledWindow(page, 'tail');
  expect(tail.atBottom).toBe(true);
  expect(tail.lastIndex).toBeGreaterThanOrEqual(opts.lastIndexMin);
  expect(tail.scrollHeight - tail.scrollTop).toBeLessThan(2_000);

  const churn = await page.evaluate((): { inserted: number; distinct: number } => {
    const w = window as typeof window & { __fmdInserted?: number; __fmdIndices?: Set<string> };
    return { inserted: w.__fmdInserted ?? 0, distinct: w.__fmdIndices?.size ?? 0 };
  });
  test.info().annotations.push({
    type: 'mount-churn',
    description: `inserted=${String(churn.inserted)} distinct=${String(churn.distinct)}`,
  });
  // A forward-only scroll mounts each index about once; the virtualizer's
  // measure-and-correct pass may drop and re-add a few at the window's
  // edges. 2× is generous for that and still far below a remount-per-
  // render regression (≥ one full window per frame).
  expect(churn.distinct, 'the churn counter observed the scroll').toBeGreaterThan(MAX_RENDERED_ROWS);
  expect(churn.inserted).toBeLessThan(churn.distinct * 2);
}

/** The shell routes perf pages need (unrouted from installMockApi first):
 * readyz + an EMPTY module registry keeps the browse gate quiet while
 * the catalog route answers the big page. */
export async function installPerfShellRoutes(page: Page, modulesBody: unknown): Promise<void> {
  await page.route(/^https?:\/\/[^/]+\/api\/modules/, (route): void => {
    void route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(modulesBody),
    });
  });
  await page.route(/^https?:\/\/[^/]+\/api\/readyz/, (route): void => {
    void route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ready: true, reason: 'ready' }) });
  });
}

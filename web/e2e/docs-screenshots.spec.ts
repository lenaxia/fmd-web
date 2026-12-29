/**
 * README screenshots (story 30, docs tell the truth). The README's
 * "Screenshots" table shows these PNGs from docs/screenshots/. They are
 * taken from the e2e FIXTURE app only — the real SPA on the vite dev
 * server, every /api call answered by e2e/fixtures.ts (no live-site
 * content, no real server) — so a capture is reproducible and shows
 * nothing a site owns.
 *
 * Captured on amd64 CI only (.github/workflows/screenshots.yml uploads
 * them as an artifact), the same rule as the visual baselines: the dev
 * sandbox is arm64 and rasterizes differently. Run locally only to
 * check the script works; never commit those PNGs.
 *
 * This is not a regression gate (no comparison): each test asserts the
 * screen reached its documented state, then writes the file.
 */
import { fileURLToPath } from 'node:url';
import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { CATALOG_ID, MODULE_ID, installMockApi, job, module as fixtureModule, type ModuleSummaryT } from './fixtures';
import type { JobT } from '../src/api/hooks';

const OUT_DIR: string = fileURLToPath(new URL('../../docs/screenshots/', import.meta.url));

const API = (suffix: string): RegExp => new RegExp(`^https?://[^/]+/api/${suffix}`);

function json(body: unknown): { status: number; contentType: string; body: string } {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) };
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${OUT_DIR}${name}.png`, animations: 'disabled', caret: 'hide' });
}

test.beforeEach(async ({ page }: { page: Page }): Promise<void> => {
  await page.addInitScript((): void => {
    window.localStorage.setItem('fmd-web-theme', 'dark');
  });
  await installMockApi(page);
  // A booted instance: /readyz green, so no bootstrap banner.
  await page.route(/^https?:\/\/[^/]+\/readyz$/, (route): void => {
    void route.fulfill(json({ ready: true, reason: 'ready' }));
  });
  await page.routeWebSocket(/^ws:\/\/[^/]+\/ws$/, (ws: WebSocketRoute): void => {
    ws.onMessage((): void => {});
  });
});

test('inbox: chapters that arrived since the last look', async ({ page }: { page: Page }): Promise<void> => {
  const now = Date.now();
  const entry = (n: number, title: string, minutesAgo: number): Record<string, unknown> => ({
    chapterKey: `${MODULE_ID}|/manga/${title.toLowerCase().replace(/\s+/g, '-')}/ch-${String(n)}`,
    moduleId: MODULE_ID,
    mangaKey: `${MODULE_ID}|https://fixtures.example/manga/${title.toLowerCase().replace(/\s+/g, '-')}`,
    mangaUrl: `https://fixtures.example/manga/${title.toLowerCase().replace(/\s+/g, '-')}`,
    mangaTitle: title,
    coverLink: null,
    chapterLink: `/manga/${title.toLowerCase().replace(/\s+/g, '-')}/ch-${String(n)}`,
    chapterLabel: `Chapter ${String(n)}`,
    detectedAt: new Date(now - minutesAgo * 60_000).toISOString(),
    seenAt: null,
  });
  const entries = [entry(12, 'Alpha Quest', 5), entry(11, 'Alpha Quest', 5), entry(7, 'Beta Trails', 50)];
  await page.route(API('inbox'), (route): void => {
    const view = new URL(route.request().url()).searchParams.get('view') ?? 'new';
    void route.fulfill(json(view === 'new' ? { view, newCount: entries.length, entries } : { view, newCount: entries.length, entries: [] }));
  });
  await page.goto('/#/inbox', { waitUntil: 'networkidle' });
  await expect(page.getByText('Beta Trails').first()).toBeVisible();
  await shoot(page, 'inbox');
});

test('browse: a site catalog', async ({ page }: { page: Page }): Promise<void> => {
  const titles: readonly (readonly [string, string, string, string, number])[] = [
    ['Alpha Quest', 'Author A', 'Action', 'Ongoing', 12],
    ['Beta Trails', 'Author B', 'Drama', 'Complete', 5],
    ['Gamma Harbor', 'Author C', 'Slice of Life', 'Ongoing', 48],
    ['Delta Signal', 'Author D', 'Sci-Fi', 'Ongoing', 31],
    ['Epsilon Garden', 'Author E', 'Fantasy', 'Complete', 90],
    ['Zeta Run', 'Author F', 'Sports', 'Ongoing', 17],
    ['Eta Lantern', 'Author G', 'Mystery', 'Hiatus', 22],
    ['Theta Bloom', 'Author H', 'Romance', 'Ongoing', 64],
  ];
  const entries = titles.map(([title, authors, genres, status, numChapter], i) => ({
    link: `/manga/${title.toLowerCase().replace(/\s+/g, '-')}`,
    title,
    alttitles: '',
    authors,
    artists: '',
    genres,
    status,
    summary: '',
    numChapter,
    jdn: titles.length - i,
  }));
  await page.route(API('catalog/[^/]+/latest'), (route): void => {
    void route.fulfill(json({ entries, total: entries.length }));
  });
  await page.goto(`/#/browse?catalog=${CATALOG_ID}`, { waitUntil: 'networkidle' });
  await expect(page.getByText('Theta Bloom').first()).toBeVisible();
  await shoot(page, 'browse');
});

test('manga: info + chapter list', async ({ page }: { page: Page }): Promise<void> => {
  const url = encodeURIComponent('https://fixtures.example/manga/alpha');
  await page.goto(`/#/manga?catalog=${CATALOG_ID}&module=${MODULE_ID}&url=${url}&title=${encodeURIComponent('Alpha Quest')}`, {
    waitUntil: 'networkidle',
  });
  await expect(page.getByText('Chapter 2: The Middle')).toBeVisible();
  await shoot(page, 'manga');
});

test('downloads: the queue with live progress', async ({ page }: { page: Page }): Promise<void> => {
  const row = (id: string, chapter: string, overrides: Partial<JobT>): JobT => ({
    ...job,
    id,
    payload: { mangaTitle: 'Alpha Quest', chapterName: chapter },
    ...overrides,
  });
  const jobs: JobT[] = [
    row('4', 'Chapter 4: The Climb', { state: 'running', progress: { stage: 'download', done: 14, total: 32, rate: 524288 } }),
    row('5', 'Chapter 5: The Summit', { state: 'queued' }),
    row('6', 'Chapter 6: The Descent', { state: 'queued' }),
    row('3', 'Chapter 3: The Crossing', { state: 'done', progress: { stage: 'finalize', done: 28, total: 28 } }),
    row('2', 'Chapter 2: The Middle', { state: 'done', progress: { stage: 'finalize', done: 30, total: 30 } }),
  ];
  await page.route(API('jobs\\?'), (route): void => {
    void route.fulfill(json({ jobs }));
  });
  await page.goto('/#/downloads', { waitUntil: 'networkidle' });
  await expect(page.getByTestId('job-progress-count').first()).toHaveText('14/32');
  await shoot(page, 'downloads');
});

test('settings: the sites registry', async ({ page }: { page: Page }): Promise<void> => {
  const clean = { ...fixtureModule, capabilities: { ...fixtureModule.capabilities, known_broken_flags: [], requires_browser: false } };
  const modules: ModuleSummaryT[] = [
    { ...clean, id: 'a'.repeat(32), name: 'AlphaReader', category: 'English', rootURL: 'https://alpha-reader.example' },
    { ...clean, id: 'b'.repeat(32), name: 'BetaComics', category: 'English', rootURL: 'https://beta-comics.example', catalogInstalled: false },
    { ...clean, id: 'c'.repeat(32), name: 'GammaScans', category: 'English', rootURL: 'https://gamma-scans.example', enabled: false },
    { ...clean, id: 'd'.repeat(32), name: 'DeltaRaw', category: 'Raw', rootURL: 'https://delta-raw.example' },
    { ...fixtureModule },
  ];
  await page.route(/^https?:\/\/[^/]+\/api\/modules$/, (route): void => {
    void route.fulfill(json({ modules, count: modules.length }));
  });
  await page.goto('/#/settings?section=websites', { waitUntil: 'networkidle' });
  await expect(page.getByText('BetaComics').first()).toBeVisible();
  await shoot(page, 'settings-sites');
});

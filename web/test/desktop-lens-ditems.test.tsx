// @vitest-environment jsdom
/**
 * Desktop dry-run carried-over D-items (story 54) — each test fails on
 * main:
 *
 * - D-14: a site whose catalog install answers "no list available"
 *   stops offering Install catalog and points to opening titles by URL;
 * - D-22: FMD2 status codes read as words in the rows (and the manga
 *   page), uBaseUnit.pas:230-233;
 * - D-23: the manga page shows the summary once, the back link has one
 *   arrow, and the request preview is a collapsed developer aid;
 * - D-24: Shift-click checks a range; the sort order is remembered
 *   (FMD2 SortChapterListAscending);
 * - D-26: the Orphans view with orphans is not "No chapters downloaded
 *   yet"; a missing file offers no browser download;
 * - D-27: Send test says why it is disabled; Diagnostics no longer
 *   promises a v0.4 log viewer; the sidecar "off" pill is not an error;
 *   account forms list adult sites last;
 * - D-29: the palette finds followed series, offers "Search all sites
 *   for …" and pauses/resumes the queue.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SitePickerPage } from '../src/pages/SitePickerPage';
import { MangaPage } from '../src/pages/MangaPage';
import { LibraryPage } from '../src/pages/LibraryPage';
import { CommandPalette } from '../src/components/palette/CommandPalette';
import { ProxySettingsSection } from '../src/components/ProxySettings';
import { AccountsSection } from '../src/components/AccountsSection';
import { WebhookNotifyForm } from '../src/components/onboarding/WebhookNotifyForm';
import { DiagnosticsSection } from '../src/components/settings/ParitySweepSections';
import { mangaStatusLabel } from '../src/state/manga-status';
import { CatalogEntryRow } from '../src/components/catalog/CatalogEntryRow';
import { parseHash } from '../src/router';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { CATALOG_ID, MODULE_ID, favoriteFixture, infoFixture, moduleFixture } from './fixtures';

autoCleanup();

function settingsRoute(): MockRoute {
  return { method: 'GET', match: (url): boolean => url.pathname === '/api/settings', respond: (): { body: object } => ({ body: FULL_SETTINGS }) };
}

describe('D-14: a site with no published list stops offering Install catalog', (): void => {
  it('after a no-catalog answer the row shows the open-by-URL hint instead of Install', async (): Promise<void> => {
    const site = moduleFixture({ id: 'c'.repeat(32), name: 'MangaPill', category: 'English', catalogInstalled: false });
    const { fetch } = mockFetch([
      { method: 'GET', match: (url): boolean => url.pathname === '/api/modules', respond: (): { body: object } => ({ body: { modules: [site], count: 1 } }) },
      { method: 'GET', match: (url): boolean => url.pathname === '/api/preferred-sites', respond: (): { body: object } => ({ body: { sites: [] } }) },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === `/api/sync/catalog/${site.id}`,
        respond: (): { status: number; body: object } => ({
          status: 404,
          body: {
            error: {
              code: 'not_found',
              message: 'no-catalog',
              details: { reason: 'no_catalog', result: { state: 'failed', id: site.id, error: 'no-catalog: FMD2-DB has no catalog archive for this site (HTTP 404)' } },
            },
          },
        }),
      },
    ]);
    renderWithProviders(<SitePickerPage route={parseHash('#/browse?sites=1')} onPick={(): void => {}} />, { fetch });
    await userEvent.click(await screen.findByTestId(`install-catalog-${site.id}`));
    expect(await screen.findByTestId(`no-catalog-hint-${site.id}`)).toHaveTextContent('open titles by URL');
    expect(screen.queryByTestId(`install-catalog-${site.id}`)).toBeNull();
  });
});

describe('D-22: status codes read as words', (): void => {
  it('maps FMD2 codes 0..3; other text passes through (frmMain.pas:5742-5751)', (): void => {
    expect(['0', '1', '2', '3'].map(mangaStatusLabel)).toEqual(['Completed', 'Ongoing', 'Hiatus', 'Cancelled']);
    expect(mangaStatusLabel('Ongoing')).toBe('Ongoing');
    expect(mangaStatusLabel('')).toBe('');
  });

  it('a catalog row reads "· Ongoing ·", never "· 1 ·"', (): void => {
    renderWithProviders(
      <ul>
        <CatalogEntryRow
          siteId={MODULE_ID}
          highlightNew={false}
          entry={{ link: '/op', title: 'One Piece', authors: 'Oda Eiichiro', status: '1', numChapter: 1175, jdn: 0 } as never}
        />
      </ul>,
    );
    expect(screen.getByText(/Oda Eiichiro · Ongoing · 1175 chapters/)).toBeInTheDocument();
  });
});

describe('D-23 / D-24: the manga page', (): void => {
  const HASH = `#/manga?catalog=${CATALOG_ID}&module=${MODULE_ID}&url=${encodeURIComponent(infoFixture().url)}&title=${encodeURIComponent(infoFixture().title)}`;
  function routes(summary = 'A long summary.'): MockRoute[] {
    return [
      { method: 'GET', match: (url): boolean => url.pathname === '/api/favorites', respond: (): { body: object } => ({ body: { favorites: [] } }) },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/info',
        respond: (): { body: object } => ({
          body: {
            ...infoFixture(),
            summary,
            chapterNames: ['Ch 1', 'Ch 2', 'Ch 3', 'Ch 4', 'Ch 5'],
            chapterLinks: ['/c1', '/c2', '/c3', '/c4', '/c5'],
            numChapter: 5,
          },
        }),
      },
    ];
  }

  it('D-23: summary once, one arrow on the back link, the request preview collapsed', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await screen.findByText('Chapters (5)');
    expect(screen.getAllByText('A long summary.')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Back to browse' })).not.toHaveTextContent('←');
    const preview = screen.getByTestId('download-request-preview');
    expect(preview.tagName).toBe('DETAILS');
    expect(preview).not.toHaveAttribute('open');
  });

  it('D-24: Shift-click checks every visible chapter between the two clicks', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await screen.findByText('Chapters (5)');
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Ch 1'));
    await user.keyboard('{Shift>}');
    await user.click(screen.getByLabelText('Ch 4'));
    await user.keyboard('{/Shift}');
    expect(['Ch 1', 'Ch 2', 'Ch 3', 'Ch 4'].map((n) => (screen.getByLabelText(n) as HTMLInputElement).checked)).toEqual([true, true, true, true]);
    expect((screen.getByLabelText('Ch 5') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole('button', { name: /^Download 4 chapters$/ })).toBeEnabled();
  });

  it('D-24: the Descending choice is remembered (FMD2 SortChapterListAscending)', async (): Promise<void> => {
    globalThis.localStorage.setItem('fmd.chapter-list-ascending', 'false');
    const { fetch } = mockFetch(routes());
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await screen.findByText('Chapters (5)');
    const labels = [...document.querySelectorAll('.chapter-list input[type="checkbox"]')].map(
      (input) => document.querySelector(`label[for="${input.id}"]`)?.textContent?.trim(),
    );
    expect(labels[0]).toBe('Ch 5');
  });
});

describe('D-26: the Library views', (): void => {
  const ORPHAN = { path: 'stray/orphan.cbz', absolutePath: '/srv/fmd/library/stray/orphan.cbz', bytes: 2048, mtime: '2026-11-17T10:00:00.000Z' };
  const MISSING = {
    id: '8',
    moduleId: MODULE_ID,
    manga: 'Fixture Manga',
    fileName: 'Chapter 2.zip',
    bytes: 10,
    createdAt: '2026-11-18T17:34:02.117Z',
    state: 'missing',
    verifiedAt: '2026-11-19T00:00:00.000Z',
  };
  function routes(): MockRoute[] {
    return [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/library',
        respond: (url): { body: object } =>
          url.searchParams.get('filter') === 'orphans' ? { body: { files: [], orphans: [ORPHAN] } } : { body: { files: [MISSING] } },
      },
      { method: 'GET', match: (url): boolean => url.pathname === '/api/library/rescan', respond: (): { body: object } => ({ body: { report: null } }) },
    ];
  }

  it('Orphans with an orphan listed does not also say "No chapters downloaded yet"', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<LibraryPage />, { fetch, hash: '#/library?filter=orphans' });
    expect(await screen.findByText('stray/orphan.cbz')).toBeInTheDocument();
    expect(screen.queryByText('No chapters downloaded yet')).toBeNull();
  });

  it('a missing file offers the re-download pointer, not a browser download that can only fail', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<LibraryPage />, { fetch });
    expect(await screen.findByTestId('library-missing-hint-8')).toHaveTextContent(/re-download/i);
    expect(document.querySelector('a[href="/api/library/8/file"]')).toBeNull();
  });

  // 1.0 battery DSK-02: the remedy was plain text; it is a link now.
  it('a missing file of a followed series links to its manga page', async (): Promise<void> => {
    const favorite = favoriteFixture({ moduleId: MODULE_ID, title: 'Fixture Manga', url: 'https://ex.org/manga/fixture' });
    const { fetch } = mockFetch([
      ...routes(),
      { method: 'GET', match: (url): boolean => url.pathname === '/api/favorites', respond: (): { body: object } => ({ body: { favorites: [favorite] } }) },
    ]);
    renderWithProviders(<LibraryPage />, { fetch });
    const link = await screen.findByRole('link', { name: 'Re-download it from the manga page' });
    const route = parseHash(link.getAttribute('href') ?? '');
    expect(route.name).toBe('manga');
    expect(route.query).toEqual({ module: MODULE_ID, url: 'https://ex.org/manga/fixture', title: 'Fixture Manga' });
  });

  it('a missing file of a series not followed links to a search for its title', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<LibraryPage />, { fetch });
    const link = await screen.findByRole('link', { name: 'Find it to re-download' });
    expect(parseHash(link.getAttribute('href') ?? '')).toEqual({ name: 'browse', query: { q: 'Fixture Manga' } });
  });

  // 1.0 battery DSK-13: the rescan summary read "1 orphans".
  it('the rescan summary counts one orphan in the singular', async (): Promise<void> => {
    const report = {
      startedAt: '2026-11-19T00:00:00.000Z',
      finishedAt: '2026-11-19T00:00:01.000Z',
      durationMs: 1000,
      scope: 'library',
      counts: { scanned: 1, present: 0, relinked: 0, missing: 1, orphans: 1, outsideRoot: 0 },
      relinked: [],
      missing: [],
      orphans: [ORPHAN],
    };
    const { fetch } = mockFetch([
      { method: 'GET', match: (url): boolean => url.pathname === '/api/library/rescan', respond: (): { body: object } => ({ body: { report } }) },
      ...routes(),
    ]);
    renderWithProviders(<LibraryPage />, { fetch, hash: '#/library?filter=orphans' });
    expect(await screen.findByTestId('rescan-counts')).toHaveTextContent('0 present, 1 missing, 1 orphan.');
  });
});

describe('D-27: Settings', (): void => {
  it('Send test says why it is disabled, visibly', async (): Promise<void> => {
    const { fetch } = mockFetch([settingsRoute()]);
    renderWithProviders(<WebhookNotifyForm />, { fetch });
    expect(await screen.findByText('Save a webhook URL to send a test.')).toBeVisible();
  });

  it('Diagnostics no longer promises a v0.4 log viewer', async (): Promise<void> => {
    const { fetch } = mockFetch([settingsRoute()]);
    renderWithProviders(<DiagnosticsSection />, { fetch });
    const section = await screen.findByTestId('diagnostics-settings');
    expect(section).not.toHaveTextContent(/planned for v0\.4/);
    expect(section).toHaveTextContent(/standard output/);
  });

  it('the browser sidecar "off" pill is neutral, not the destructive variant', async (): Promise<void> => {
    const { fetch } = mockFetch([settingsRoute()]);
    renderWithProviders(<ProxySettingsSection />, { fetch });
    const pill = await screen.findByText('browser sidecar: off');
    expect(pill.className).not.toMatch(/bg-destructive/);
  });

  it('account forms list adult sites after the rest (SFW first)', async (): Promise<void> => {
    const modules = [
      moduleFixture({ id: '1'.repeat(32), name: 'AllHentai', category: 'H-Sites', accountSupport: true }),
      moduleFixture({ id: '2'.repeat(32), name: 'MangaDex', category: 'English', accountSupport: true }),
    ];
    const { fetch } = mockFetch([
      { method: 'GET', match: (url): boolean => url.pathname === '/api/accounts', respond: (): { body: object } => ({ body: { accounts: [] } }) },
    ]);
    renderWithProviders(<AccountsSection modules={modules} onOpenCookies={(): void => {}} />, { fetch });
    const section = await screen.findByTestId('accounts-section');
    await waitFor((): void => {
      const text = section.textContent ?? '';
      expect(text.indexOf('MangaDex')).toBeGreaterThanOrEqual(0);
      expect(text.indexOf('MangaDex')).toBeLessThan(text.indexOf('AllHentai'));
    });
  });
});

describe('D-29: the command palette', (): void => {
  it('finds a followed series, offers "Search all sites for …", and pauses the queue', async (): Promise<void> => {
    const fav = favoriteFixture({ title: 'One Piece' });
    const { fetch, requests } = mockFetch([
      { method: 'GET', match: (url): boolean => url.pathname === '/api/modules', respond: (): { body: object } => ({ body: { modules: [], count: 0 } }) },
      { method: 'GET', match: (url): boolean => url.pathname === '/api/favorites', respond: (): { body: object } => ({ body: { favorites: [fav] } }) },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/jobs/bulk-action',
        respond: (): { body: object } => ({ body: { action: 'pause', scope: 'all', affected: 3 } }),
      },
    ]);
    const view = renderWithProviders(<CommandPalette open onOpenChange={(): void => {}} />, { fetch });
    await userEvent.type(await screen.findByTestId('palette-input'), 'one piece');
    const list = screen.getByTestId('palette-list');
    expect(await within(list).findByTestId('palette-favorite')).toHaveTextContent('One Piece');
    expect(within(list).getByTestId('palette-search-all')).toHaveTextContent('Search all sites for “one piece”');
    await userEvent.click(within(list).getByTestId('palette-search-all'));
    expect(globalThis.location.hash).toBe('#/browse?q=one+piece');

    view.unmount();
    renderWithProviders(<CommandPalette open onOpenChange={(): void => {}} />, { fetch });
    await userEvent.type(await screen.findByTestId('palette-input'), 'pause');
    await userEvent.click(await screen.findByTestId('palette-action-pause-all'));
    await waitFor((): void => {
      expect(requests.find((r) => r.path === '/api/jobs/bulk-action')?.body).toEqual({ action: 'pause', scope: 'all' });
    });
  });

  // 1.0 battery DSK-01: "one piece" selected the fuzzy SITE "Read One
  // Piece" first, so Enter opened (and auto-installed) a site instead of
  // the followed series the user typed.
  it('a followed series that matches the query outranks a site whose name merely contains it', async (): Promise<void> => {
    const fav = favoriteFixture({ title: 'One Piece' });
    const { fetch } = mockFetch([
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/modules',
        respond: (): { body: object } => ({
          body: { modules: [moduleFixture({ id: '7'.repeat(32), name: 'Read One Piece', category: 'English' })], count: 1 },
        }),
      },
      { method: 'GET', match: (url): boolean => url.pathname === '/api/favorites', respond: (): { body: object } => ({ body: { favorites: [fav] } }) },
    ]);
    renderWithProviders(<CommandPalette open onOpenChange={(): void => {}} />, { fetch });
    const input = await screen.findByTestId('palette-input');
    const list = screen.getByTestId('palette-list');
    await userEvent.type(input, 'one piece');
    await within(list).findByTestId('palette-site');
    await within(list).findByTestId('palette-favorite');
    await waitFor((): void => {
      expect(list.querySelector('[cmdk-item][aria-selected="true"]')).toHaveAttribute('data-testid', 'palette-favorite');
    });
  });
});

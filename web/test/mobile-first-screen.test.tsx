// @vitest-environment jsdom

/**
 * Story 56 (mobile/API lens P2-1, P2-3) — the touch-surface contract of
 * the first screen and of Settings, at the component level (the
 * Playwright twins in e2e/first-screen.spec.ts and touch-audit.spec.ts
 * measure the real layout):
 *
 *  - Downloads: on a phone the search box, bulk actions and filter chips
 *    sit behind ONE "Search and filters" toggle (collapsed by default);
 *    desktop renders them inline as before;
 *  - Browse with a query: the helper line goes, the scope controls fold
 *    behind "Search options", and the paste-URL box moves BELOW the
 *    results;
 *  - Settings: a phone shows ONE section (Sites by default, else the
 *    ?section= one); the chip nav switches it; desktop keeps the single
 *    long page;
 *  - Accounts: on a phone a site with no stored account is one line
 *    ("Add account") until tapped.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, stubTouchMedia, type MockRoute } from './helpers';
import { entryFixture, jobFixture, MODULE_ID, moduleFixture } from './fixtures';
import { DownloadsPage } from '../src/pages/DownloadsPage';
import { SettingsPage } from '../src/pages/SettingsPage';
import { BrowsePage } from '../src/pages/BrowsePage';
import { AccountsSection } from '../src/components/AccountsSection';
import { parseHash } from '../src/router';

autoCleanup();

const desktopMatchMedia: (query: string) => MediaQueryList = globalThis.matchMedia.bind(globalThis);

afterEach((): void => {
  globalThis.matchMedia = desktopMatchMedia;
});

/** Let useMediaQuery's effect settle onto the touch branch. */
async function settle(): Promise<void> {
  await new Promise((resolve): void => {
    setTimeout(resolve, 20);
  });
}

const jobsRoute: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/jobs',
  respond: (): { body: object } => ({ body: { jobs: [jobFixture('1', { state: 'queued' })] } }),
};

const modulesRoute: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/modules',
  respond: (): { body: object } => ({
    body: { modules: [moduleFixture({ accountSupport: true, capabilities: { ...moduleFixture().capabilities, known_broken_flags: [] } })], count: 1 },
  }),
};

const settingsRoute: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/settings',
  respond: (): { body: object } => ({ body: { ...FULL_SETTINGS } }),
};

describe('Downloads first screen', (): void => {
  it('phone: search, bulk actions and filters fold behind one toggle', async (): Promise<void> => {
    stubTouchMedia();
    const { fetch } = mockFetch([jobsRoute]);
    renderWithProviders(<DownloadsPage />, { fetch, hash: '#/downloads' });
    await settle();
    const toggle = await screen.findByTestId('downloads-controls-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('jobs-toolbar').closest('[hidden]')).not.toBeNull();
    expect(screen.getByTestId('job-filters').closest('[hidden]')).not.toBeNull();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('jobs-toolbar').closest('[hidden]')).toBeNull();
  });

  it('desktop: the toolbar and filters render inline, no toggle', async (): Promise<void> => {
    const { fetch } = mockFetch([jobsRoute]);
    renderWithProviders(<DownloadsPage />, { fetch, hash: '#/downloads' });
    expect(await screen.findByTestId('jobs-toolbar')).toBeVisible();
    expect(screen.queryByTestId('downloads-controls-toggle')).toBeNull();
    expect(screen.getByTestId('jobs-toolbar').closest('[hidden]')).toBeNull();
  });

  it('the live-updates line speaks plain words', async (): Promise<void> => {
    const { fetch } = mockFetch([jobsRoute]);
    renderWithProviders(<DownloadsPage />, { fetch, hash: '#/downloads' });
    expect(await screen.findByText(/Live updates:/)).toBeInTheDocument();
    expect(screen.queryByText(/event stream/i)).toBeNull();
    expect(screen.getByText('Your downloads, with live progress.')).toBeInTheDocument();
  });
});

describe('Browse results first screen', (): void => {
  const searchRoute: MockRoute = {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/search',
    respond: (): { body: object } => ({
      body: {
        entries: [{ ...entryFixture('/manga/alpha', 'Alpha Quest'), site: MODULE_ID, siteName: 'FixtureSite' }],
        facets: [{ siteId: MODULE_ID, siteName: 'FixtureSite', count: 1 }],
        warnings: [],
        excluded: [],
      },
    }),
  };

  it('phone + query: scope folds, helper line goes, the paste box moves below the results', async (): Promise<void> => {
    stubTouchMedia();
    const { fetch } = mockFetch([modulesRoute, settingsRoute, searchRoute]);
    renderWithProviders(<BrowsePage route={parseHash('#/browse?q=alpha')} />, { fetch, hash: '#/browse?q=alpha' });
    await settle();
    const results = await screen.findByRole('list', { name: 'Search results' });
    expect(within(results).getByText('Alpha Quest')).toBeInTheDocument();
    expect(screen.getByTestId('search-options-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: /Browse sites/, hidden: true }).closest('[hidden]')).not.toBeNull();
    expect(screen.queryByText('Search every installed site at once, or browse sites by name.')).toBeNull();
    const paste = screen.getByTestId('paste-url-add');
    // DOCUMENT_POSITION_FOLLOWING: the paste box comes after the list.
    expect(results.compareDocumentPosition(paste) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('phone, no query: the search home stays as it was (scope and paste box up top)', async (): Promise<void> => {
    stubTouchMedia();
    const { fetch } = mockFetch([modulesRoute, settingsRoute, searchRoute]);
    renderWithProviders(<BrowsePage route={parseHash('#/browse')} />, { fetch, hash: '#/browse' });
    await settle();
    expect(await screen.findByTestId('paste-url-add')).toBeInTheDocument();
    expect(screen.queryByTestId('search-options-toggle')).toBeNull();
    expect(screen.getByText('Search every installed site at once, or browse sites by name.')).toBeInTheDocument();
  });
});

describe('Settings: one section at a time on a phone', (): void => {
  const visibleSections = (): string[] =>
    Array.from(document.querySelectorAll<HTMLElement>('[id^="settings-section-"]'))
      .filter((el): boolean => el.closest('[hidden]') === null)
      .map((el): string => el.id.replace('settings-section-', ''));

  it('phone: Sites by default, the chip switches the section, ?section= deep links', async (): Promise<void> => {
    stubTouchMedia();
    const { fetch } = mockFetch([modulesRoute, settingsRoute]);
    renderWithProviders(<SettingsPage />, { fetch, hash: '#/settings' });
    await screen.findByTestId('settings-section-nav');
    await settle();
    expect(visibleSections()).toEqual(['websites']);
    expect(screen.getByTestId('settings-section-link-websites')).toHaveAttribute('aria-current', 'true');
    await userEvent.click(screen.getByTestId('settings-section-link-accounts'));
    await waitFor((): void => {
      expect(visibleSections()).toEqual(['accounts']);
    });
    expect(globalThis.location.hash).toContain('section=accounts');
  });

  it('desktop: every section stays on the one long page', async (): Promise<void> => {
    const { fetch } = mockFetch([modulesRoute, settingsRoute]);
    renderWithProviders(<SettingsPage />, { fetch, hash: '#/settings' });
    await screen.findByTestId('settings-section-nav');
    expect(visibleSections().length).toBeGreaterThanOrEqual(12);
  });
});

describe('Accounts: progressive disclosure on a phone', (): void => {
  const accountsRoute: MockRoute = {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/accounts',
    respond: (): { body: object } => ({ body: { accounts: [], count: 0 } }),
  };
  const modules = [moduleFixture({ accountSupport: true, enabled: true, name: 'FixtureSite' })];

  it('phone: a site without a stored account is one line until "Add account"', async (): Promise<void> => {
    stubTouchMedia();
    const { fetch } = mockFetch([accountsRoute]);
    renderWithProviders(<AccountsSection modules={modules} onOpenCookies={(): void => undefined} />, { fetch });
    await settle();
    const add = await screen.findByRole('button', { name: 'Add an account for FixtureSite' });
    expect(screen.queryByLabelText('Username for FixtureSite')).toBeNull();
    await userEvent.click(add);
    const username = await screen.findByLabelText('Username for FixtureSite');
    // Focus lands on the opened form, never on <body>.
    expect(document.activeElement).toBe(username);
  });

  it('desktop: the full form, as before', async (): Promise<void> => {
    const { fetch } = mockFetch([accountsRoute]);
    renderWithProviders(<AccountsSection modules={modules} onOpenCookies={(): void => undefined} />, { fetch });
    expect(await screen.findByLabelText('Username for FixtureSite')).toBeInTheDocument();
  });
});

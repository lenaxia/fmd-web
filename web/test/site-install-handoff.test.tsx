// @vitest-environment jsdom
/**
 * Site-install hand-off pins ([cozy-piano-verifies] R1/R4/R5 — the
 * v0.4.1 owner-reported dead end):
 *
 * - R1: the search excluded chips are a REMEDY, never a dead end —
 *   per-site chips link to the install view pre-searched to the
 *   site's name, the row carries the labeled 'Install site catalogs'
 *   action, and the collapsed wall (12+ unique names) keeps the
 *   summary + the SAME action + the name-deduped disclosure.
 * - R4/R5: the Settings registry (the canonical site-management
 *   surface, catalog=missing filtered view) renders the row-level
 *   'Install catalog' action; a hand-off visit (`from`) states its
 *   job, and once every started install settles OK the user is
 *   RETURNED TO THE ORIGIN with the site installed — a failed install
 *   stays, the manual Return link always works.
 * - R2: the scope selector's 'Manage sites' affordance links to the
 *   canonical surface.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowsePage } from '../src/pages/BrowsePage';
import { SearchHomePage } from '../src/pages/SearchHomePage';
import { SettingsPage } from '../src/pages/SettingsPage';
import { ScopeSelector } from '../src/components/catalog/ScopeSelector';
import { parseHash } from '../src/router';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { moduleFixture } from './fixtures';

autoCleanup();

const SITE_A = 'a'.repeat(32); // catalog installed
const SITE_C = 'c'.repeat(32); // enabled, NO catalog (the excluded one)

const modulesRoute: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/modules',
  respond: (): { body: object } => ({
    body: {
      modules: [
        moduleFixture({ id: SITE_A, name: 'SiteA Manga' }),
        moduleFixture({ id: SITE_C, name: 'SiteC NoCatalog', catalogInstalled: false }),
      ],
      count: 2,
    },
  }),
};

/** GET /api/search — SiteA answers, SiteC is excluded (no catalog). */
const searchRoute: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/search',
  respond: (): { body: object } => ({
    body: {
      entries: [],
      facets: [],
      warnings: [],
      excluded: [{ siteId: SITE_C, siteName: 'SiteC NoCatalog', reason: 'no-catalog' }],
    },
  }),
};

/** POST /api/sync/catalog/:id — records the install; fails on demand. */
function installRoute(requests: string[], fail = false): MockRoute {
  return {
    method: 'POST',
    match: (url): boolean => /^\/api\/sync\/catalog\/[0-9a-f]{32}$/.test(url.pathname),
    respond: (url): { status?: number; body: object } => {
      requests.push(`POST ${url.pathname}`);
      return fail
        ? { status: 500, body: { error: { code: 'internal_error', message: 'boom' } } }
        : { body: { result: { id: SITE_C, state: 'updated' } } };
    },
  };
}

function settingsRoutes(extra: readonly MockRoute[]): MockRoute[] {
  return [
    modulesRoute,
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { body: object } => ({ body: { ...FULL_SETTINGS } }),
    },
    ...extra,
  ];
}

describe('R1: the excluded chips carry the remedy (no dead end)', (): void => {
  it('a per-site chip links to the install view pre-searched to the site, origin riding as from', async (): Promise<void> => {
    const { fetch } = mockFetch([modulesRoute, searchRoute]);
    renderWithProviders(<BrowsePage route={{ name: 'browse', query: { q: 'union' } }} />, {
      fetch,
      hash: '#/browse?q=union',
    });
    const chip = await screen.findByRole('button', { name: /SiteC NoCatalog: no catalog installed/ });
    await userEvent.click(chip);
    await waitFor((): void => {
      expect(globalThis.location.hash).toContain('section=websites');
      expect(globalThis.location.hash).toContain('catalog=missing');
      expect(globalThis.location.hash).toContain(encodeURIComponent('#/browse?q=union'));
      // Parsed (URLSearchParams decodes the '+'-encoded space —
      // decodeURIComponent alone does not).
      expect(parseHash(globalThis.location.hash).query['q']).toBe('SiteC NoCatalog');
    });
  });

  it('the row-level hand-off button is labeled in human terms and lands on the install view', async (): Promise<void> => {
    const { fetch } = mockFetch([modulesRoute, searchRoute]);
    renderWithProviders(<BrowsePage route={{ name: 'browse', query: { q: 'union' } }} />, {
      fetch,
      hash: '#/browse?q=union',
    });
    await screen.findByTestId('search-excluded');
    await userEvent.click(screen.getByTestId('install-catalogs-handoff'));
    await waitFor((): void => {
      expect(decodeURIComponent(globalThis.location.hash)).toBe(
        '#/settings?section=websites&catalog=missing&from=#/browse?q=union',
      );
    });
  });

  it('the no-results empty state names the install action (I2 on the empty state too)', async (): Promise<void> => {
    const { fetch } = mockFetch([modulesRoute, searchRoute]);
    renderWithProviders(<SearchHomePage route={{ name: 'browse', query: { q: 'nothing' } }} />, {
      fetch,
      hash: '#/browse?q=nothing',
    });
    expect(await screen.findByTestId('install-catalogs-handoff')).toBeVisible();
    expect(screen.getByText('No installed site catalog matched this query.')).toBeVisible();
  });
});

describe('R4/R5: the install view returns the user to their origin', (): void => {
  const fromHash = '#/browse?q=union';
  const handoffHash = `#/settings?section=websites&catalog=missing&from=${encodeURIComponent(fromHash)}`;

  it('the hand-off visit states its job, filters to installable, installs, and RETURNS', async (): Promise<void> => {
    const requests: string[] = [];
    const { fetch } = mockFetch(settingsRoutes([installRoute(requests)]));
    renderWithProviders(<SettingsPage />, { fetch, hash: handoffHash });

    // The banner states the job (I6) + the manual return affordance.
    expect(await screen.findByTestId('install-handoff-banner')).toBeVisible();
    expect(screen.getByTestId('install-handoff-return')).toBeVisible();
    expect(screen.getByText(/Install site catalogs/)).toBeVisible();

    // Filtered view: ONLY the catalog-less site renders (SiteA is
    // installed → filtered out by catalog=missing).
    expect(screen.queryByLabelText('SiteA Manga: enable this site')).not.toBeInTheDocument();
    expect(screen.getByLabelText('SiteC NoCatalog: enable this site')).toBeInTheDocument();

    // R4: the row carries the Install catalog action.
    const install = screen.getByTestId(`install-catalog-${SITE_C}`);
    await userEvent.click(install);

    // The install fired; on settle, the user is RETURNED TO THE
    // ORIGIN (R5) — with the site now installed (registry refetch
    // invalidated by the action).
    await waitFor((): void => {
      expect(requests).toEqual([`POST /api/sync/catalog/${SITE_C}`]);
    });
    await waitFor((): void => {
      expect(globalThis.location.hash).toBe(fromHash);
    });
  }, 15000);

  it('a FAILED install stays on the surface (the failure is surfaced; the manual link is the exit)', async (): Promise<void> => {
    const requests: string[] = [];
    const { fetch } = mockFetch(settingsRoutes([installRoute(requests, true)]));
    renderWithProviders(<SettingsPage />, { fetch, hash: handoffHash });
    expect(await screen.findByTestId('install-handoff-banner')).toBeVisible();

    await userEvent.click(screen.getByTestId(`install-catalog-${SITE_C}`));
    await waitFor((): void => {
      expect(requests).toHaveLength(1);
    });
    // No auto-return: the hash stays on the install view (raw
    // comparison — the encoded `from` rides untouched).
    await new Promise((resolve): void => {
      setTimeout(resolve, 50);
    });
    expect(globalThis.location.hash).toBe(handoffHash);

    // The manual Return link works.
    await userEvent.click(screen.getByTestId('install-handoff-return'));
    await waitFor((): void => {
      expect(globalThis.location.hash).toBe(fromHash);
    });
  }, 15000);

  it('M-P1-1: the hand-off lands with the banner scrolled into view and focused (not the section below it)', async (): Promise<void> => {
    // Mobile dry run: section=websites scrolled the Websites heading to
    // the top, which put the banner (above the section nav) at y=-83.
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element): void {
      scrolled.push(this.getAttribute('data-testid') ?? this.id);
    };
    try {
      const { fetch } = mockFetch(settingsRoutes([]));
      renderWithProviders(<SettingsPage />, { fetch, hash: handoffHash });
      const banner = await screen.findByTestId('install-handoff-banner');
      await screen.findByLabelText('SiteC NoCatalog: enable this site');
      await waitFor((): void => {
        expect(document.activeElement).toBe(banner);
      });
      expect(scrolled).toContain('install-handoff-banner');
      // the LAST scroll is the banner: nothing scrolls it away after
      expect(scrolled.at(-1)).toBe('install-handoff-banner');
      expect(banner).toHaveAccessibleName(/Install site catalogs/);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('a plain settings visit (no from) renders the registry without the banner', async (): Promise<void> => {
    const { fetch } = mockFetch(settingsRoutes([]));
    renderWithProviders(<SettingsPage />, { fetch, hash: '#/settings' });
    expect(await screen.findByLabelText('SiteA Manga: enable this site')).toBeInTheDocument();
    expect(screen.queryByTestId('install-handoff-banner')).not.toBeInTheDocument();
  });
});

describe('R2: the scope selector links to the canonical surface', (): void => {
  it('the Manage sites affordance navigates to the registry carrying the origin', async (): Promise<void> => {
    const { fetch } = mockFetch([]);
    renderWithProviders(
      <ScopeSelector
        scope="all"
        picks={[]}
        preferred={[]}
        registry={[moduleFixture({ id: SITE_A, name: 'SiteA Manga' })]}
        onChange={(): void => undefined}
      />,
      { fetch, hash: '#/browse?q=union' },
    );
    await userEvent.click(screen.getByTestId('scope-manage-sites'));
    await waitFor((): void => {
      expect(decodeURIComponent(globalThis.location.hash)).toBe(
        '#/settings?section=websites&from=#/browse?q=union',
      );
    });
  });

  it('the specific-pick list renders the shared row chips + install action for catalog-less sites', async (): Promise<void> => {
    const registry = [
      moduleFixture({ id: SITE_A, name: 'SiteA Manga' }),
      moduleFixture({ id: SITE_C, name: 'SiteC NoCatalog', catalogInstalled: false }),
    ];
    const requests: string[] = [];
    const { fetch } = mockFetch([installRoute(requests)]);
    renderWithProviders(
      <ScopeSelector
        scope="specific"
        picks={[SITE_A]}
        preferred={[]}
        registry={registry}
        onChange={(): void => undefined}
      />,
      { fetch, hash: '#/browse?scope=specific' },
    );
    // Click 'Choose sites…' to open the picker panel.
    await userEvent.click(screen.getByTestId('scope-specific'));
    const list = await screen.findByTestId('specific-pick-list');
    // The catalog-state chip reports 'needs setup' on the catalog-less
    // row (R3: the same chips as every surface)…
    expect(within(list).getByText('needs setup')).toBeVisible();
    expect(within(list).getByText('ready')).toBeVisible();
    // …and the row carries the remedy (R4).
    await userEvent.click(within(list).getByTestId(`install-catalog-${SITE_C}`));
    await waitFor((): void => {
      expect(requests).toEqual([`POST /api/sync/catalog/${SITE_C}`]);
    });
  });
});

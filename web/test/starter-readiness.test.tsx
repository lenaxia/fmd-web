// @vitest-environment jsdom

/**
 * First-run starter readiness (story 56, mobile/API lens P2-12): the
 * welcome flow's starter rows said 'ready' for all three starters while
 * only one answered from the lens's host — 'ready' was the CATALOG chip
 * (list installed), read as a site fact.
 *
 * Contract pinned here:
 *  - each never-checked starter is checked ONCE through the single-site
 *    check (POST /api/modules/{id}/check) while the sites step is open;
 *    starters with a known last check are not re-checked;
 *  - a row reads 'ready' only when the catalog is installed AND the site
 *    answered; 'blocked by anti-bot' / 'unreachable' say so (the same
 *    classification the Settings registry shows);
 *  - the intro no longer claims every starter is ready when one failed.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders, autoCleanup, mockFetch, FULL_SETTINGS, type MockRoute } from './helpers';
import { InboxPage } from '../src/pages/InboxPage';
import { parseHash } from '../src/router';
import { ONBOARDING_STARTER_SITE_IDS } from '../src/components/onboarding/example-filename';
import { starterReadiness } from '../src/components/onboarding/starter-check';
import type { ModuleSummaryT } from '../src/api/hooks';

autoCleanup();

const [KATANA, KAKALOT, NATO] = ONBOARDING_STARTER_SITE_IDS as readonly [string, string, string];

type Status = 'unknown' | 'reachable' | 'unreachable' | 'blocked';

function starter(id: string, name: string, status: Status): ModuleSummaryT {
  return {
    id,
    name,
    rootURL: `https://${name.toLowerCase()}.example`,
    category: 'English',
    accountSupport: false,
    file: `modules/${name}.lua`,
    enabled: true,
    proxy: null,
    catalogInstalled: true,
    preferred: false,
    availability: {
      status,
      checkedAt: status === 'unknown' ? null : '2026-12-29T00:00:00Z',
      reason: status === 'blocked' ? 'HTTP 403 cloudflare challenge' : status === 'unreachable' ? 'connect ETIMEDOUT' : null,
    },
    options: [],
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: [],
      known_broken_flags: [],
      live_scrape_fallback: false,
    },
  } as unknown as ModuleSummaryT;
}

/**
 * A stateful registry: every starter starts never-checked; a check
 * writes the verdict the lens observed (Katana answers, Kakalot is
 * behind a Cloudflare challenge, Nato is unreachable).
 */
function lensRegistry(): { routes: MockRoute[]; checks: () => string[] } {
  const verdicts: Record<string, Status> = { [KATANA]: 'reachable', [KAKALOT]: 'blocked', [NATO]: 'unreachable' };
  const status: Record<string, Status> = { [KATANA]: 'unknown', [KAKALOT]: 'unknown', [NATO]: 'unknown' };
  const checked: string[] = [];
  const modules = (): ModuleSummaryT[] => [
    starter(KATANA, 'MangaKatana', status[KATANA] ?? 'unknown'),
    starter(KAKALOT, 'MangaKakalot', status[KAKALOT] ?? 'unknown'),
    starter(NATO, 'MangaNato', status[NATO] ?? 'unknown'),
  ];
  const routes: MockRoute[] = [
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/inbox',
      respond: (): { body: object } => ({ body: { view: 'new', newCount: 0, entries: [] } }),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/modules',
      respond: (): { body: object } => ({ body: { modules: modules(), count: 3 } }),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { body: object } => ({ body: { ...FULL_SETTINGS, onboarding: { completed: false } } }),
    },
    {
      method: 'POST',
      match: (url): boolean => /^\/api\/modules\/[0-9a-f]{32}\/check$/.test(url.pathname),
      respond: (url): { body: object } => {
        const id = url.pathname.split('/')[3] ?? '';
        checked.push(id);
        status[id] = verdicts[id] ?? 'reachable';
        const row = modules().find((m): boolean => m.id === id);
        return {
          body: { moduleId: id, verdict: status[id], detail: `${id} checked`, availability: row?.availability },
        };
      },
    },
  ];
  return { routes, checks: (): string[] => checked };
}

describe('first-run starters show real reachability', (): void => {
  it("checks each never-checked starter once and labels only the reachable one 'ready'", async (): Promise<void> => {
    const registry = lensRegistry();
    const { fetch } = mockFetch(registry.routes);
    renderWithProviders(<InboxPage route={parseHash('#/inbox?welcome=1&step=sites')} />, {
      fetch,
      hash: '#/inbox?welcome=1&step=sites',
    });

    const list = await screen.findByTestId('onboarding-starter-list');
    await waitFor((): void => {
      expect(within(list).getByTestId(`onboarding-site-${KATANA}`)).toHaveAttribute('data-readiness', 'ready');
      expect(within(list).getByTestId(`onboarding-site-${KAKALOT}`)).toHaveAttribute('data-readiness', 'blocked');
      expect(within(list).getByTestId(`onboarding-site-${NATO}`)).toHaveAttribute('data-readiness', 'unreachable');
    });
    const labels = within(list).getAllByTestId('starter-readiness').map((chip): string => chip.textContent ?? '');
    expect(labels).toEqual(['ready', 'blocked by anti-bot', 'unreachable']);
    // The catalog-only chip is not on the starter rows.
    expect(within(list).queryByText('ready', { selector: '.catalog-chip-installed' })).toBeNull();
    // ONE check per starter, never a loop.
    expect([...registry.checks()].sort()).toEqual([KATANA, KAKALOT, NATO].sort());
    // The intro tells the truth.
    expect(screen.getByTestId('onboarding-sites-intro')).toHaveTextContent('1 of 3 starters answered a check');
    expect(screen.getByTestId('onboarding-sites-intro')).not.toHaveTextContent('are ready to search');
  });

  it('a starter with a known last check is not re-checked', async (): Promise<void> => {
    const checks: string[] = [];
    const modules = [
      starter(KATANA, 'MangaKatana', 'reachable'),
      starter(KAKALOT, 'MangaKakalot', 'blocked'),
      starter(NATO, 'MangaNato', 'reachable'),
    ];
    const { fetch } = mockFetch([
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/inbox',
        respond: (): { body: object } => ({ body: { view: 'new', newCount: 0, entries: [] } }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/modules',
        respond: (): { body: object } => ({ body: { modules, count: 3 } }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/settings',
        respond: (): { body: object } => ({ body: { ...FULL_SETTINGS, onboarding: { completed: false } } }),
      },
      {
        method: 'POST',
        match: (url): boolean => url.pathname.endsWith('/check'),
        respond: (url): { body: object } => {
          checks.push(url.pathname);
          return { body: {} };
        },
      },
    ]);
    renderWithProviders(<InboxPage route={parseHash('#/inbox?welcome=1&step=sites')} />, {
      fetch,
      hash: '#/inbox?welcome=1&step=sites',
    });
    const list = await screen.findByTestId('onboarding-starter-list');
    expect(within(list).getByTestId(`onboarding-site-${KAKALOT}`)).toHaveAttribute('data-readiness', 'blocked');
    await new Promise((resolve): void => {
      setTimeout(resolve, 30);
    });
    expect(checks).toEqual([]);
  });
});

describe('starterReadiness (pure)', (): void => {
  it("'ready' needs an installed catalog AND a reachable last check", (): void => {
    expect(starterReadiness(starter(KATANA, 'A', 'reachable'), false)).toBe('ready');
    expect(starterReadiness(starter(KATANA, 'A', 'unknown'), false)).toBe('not-checked');
    expect(starterReadiness(starter(KATANA, 'A', 'unknown'), true)).toBe('checking');
    expect(starterReadiness(starter(KATANA, 'A', 'blocked'), false)).toBe('blocked');
    expect(starterReadiness(starter(KATANA, 'A', 'unreachable'), true)).toBe('unreachable');
    expect(starterReadiness({ ...starter(KATANA, 'A', 'reachable'), catalogInstalled: false }, false)).toBe('needs-catalog');
  });
});

// @vitest-environment jsdom
/**
 * Workflow polish (story 29 — ux-desktop D-05/D-07/D-10/D-16/D-17,
 * ux-mobile-a11y F08/F16/F24): the actionable inbox/attention surfaces
 * and the honest first run, each pinned by the behavior the audit
 * found missing —
 *
 * - the Attention tab carries a badge (the triage failedTotal) on both
 *   nav surfaces, and none when nothing failed;
 * - an Inbox row offers Download (one job carrying the series title +
 *   chapter name) and opens the manga page with the title in the link;
 * - Caught up clears the Favorites "N new" badge too (ONE new counter);
 * - search during the first-run bootstrap says "still setting up",
 *   never "No entries", and re-runs itself when the server is ready;
 * - the onboarding starters are SFW, and an adult catalog stays
 *   installable from the Settings → Sites registry.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App';
import { BrowsePage } from '../src/pages/BrowsePage';
import { FavoritesPage } from '../src/pages/FavoritesPage';
import { InboxPage } from '../src/pages/InboxPage';
import { SettingsPage } from '../src/pages/SettingsPage';
import { OnboardingFlow } from '../src/components/onboarding/OnboardingFlow';
import { ONBOARDING_STARTER_SITE_IDS } from '../src/components/onboarding/example-filename';
import { parseHash } from '../src/router';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { entryFixture, favoriteFixture, moduleFixture } from './fixtures';

autoCleanup();

const NOW = new Date().toISOString();
const SITE = 'a'.repeat(32);
const FAV = favoriteFixture({ id: `${SITE}https://ex.org/manga/fav`, newChapterCount: 1219, title: 'One Piece' });

function inboxEntry(n: number): Record<string, unknown> {
  return {
    chapterKey: `${SITE}|https://ex.org/ch/${String(n)}`,
    moduleId: SITE,
    mangaKey: FAV.id,
    mangaUrl: FAV.url,
    mangaTitle: 'One Piece',
    coverLink: null,
    chapterLink: `https://ex.org/ch/${String(n)}`,
    chapterLabel: `Chapter ${String(n)}`,
    detectedAt: NOW,
    seenAt: null,
  };
}

const json = (body: unknown, status = 200): { status: number; body: unknown } => ({ status, body });

describe('Attention badge (D-07: the badge-driven hop exists)', (): void => {
  function shellRoutes(failedTotal: number, checkFailures: readonly object[] = []): MockRoute[] {
    return [
      { method: 'GET', match: (url): boolean => url.pathname === '/readyz', respond: () => json({ ready: true }) },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/triage',
        respond: () => json({ groups: [], failedTotal, checkFailures, generatedAt: NOW }),
      },
    ];
  }

  it('both nav surfaces badge the Attention tab with the triage failedTotal', async (): Promise<void> => {
    const { fetch } = mockFetch(shellRoutes(6));
    renderWithProviders(<App />, { fetch, hash: '#/inbox' });
    const badge = await screen.findByTestId('nav-attention-badge');
    expect(badge).toHaveTextContent('6');
    expect(badge).toHaveAttribute('aria-label', '6 need attention');
    expect(screen.getByTestId('bottom-nav-attention-badge')).toHaveTextContent('6');
    // Label-in-name (WCAG 2.5.3): the count is hidden text after the
    // visible label, so the name still starts with "Attention".
    expect(screen.getByTestId('bottom-nav-attention')).toHaveAccessibleName('Attention (6 need attention)');
    expect(screen.getByTestId('bottom-nav-attention')).not.toHaveAttribute('aria-label');
  });

  it('a failing favorite check counts without being called a failed download (story 61, PR #38 review)', async (): Promise<void> => {
    const checkFailure = {
      favoriteId: FAV.id,
      title: 'One Piece',
      moduleId: SITE,
      siteName: 'MangaKakalot',
      failedAt: NOW,
      cause: 'proxy',
      error: 'proxy request failed',
      lastCheck: NOW,
    };
    const { fetch } = mockFetch(shellRoutes(0, [checkFailure]));
    renderWithProviders(<App />, { fetch, hash: '#/inbox' });
    const badge = await screen.findByTestId('nav-attention-badge');
    expect(badge).toHaveTextContent('1');
    expect(badge).toHaveAttribute('aria-label', '1 need attention');
  });

  it('no failures → no badge', async (): Promise<void> => {
    const { fetch, requests } = mockFetch(shellRoutes(0));
    renderWithProviders(<App />, { fetch, hash: '#/inbox' });
    await waitFor((): void => {
      expect(requests.some((r): boolean => r.path === '/api/triage')).toBe(true);
    });
    expect(screen.queryByTestId('nav-attention-badge')).toBeNull();
    expect(screen.queryByTestId('bottom-nav-attention-badge')).toBeNull();
  });
});

describe('Inbox row actions (D-16: more than Seen)', (): void => {
  const feed: MockRoute = {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/inbox',
    respond: () => json({ view: 'new', newCount: 1, entries: [inboxEntry(1)] }),
  };

  it('Download creates ONE job carrying the series title + chapter name; the title opens the manga page with &title=', async (): Promise<void> => {
    const created: MockRoute = {
      method: 'POST',
      match: (url): boolean => url.pathname === '/api/jobs/download',
      respond: (_url, body) =>
        json({ job: { id: '7', state: 'queued', payload: body, moduleId: SITE, type: 'download' } }, 201),
    };
    const mock = mockFetch([feed, created]);
    renderWithProviders(<InboxPage route={parseHash('#/inbox')} />, { fetch: mock.fetch });
    const key = `${SITE}|https://ex.org/ch/1`;
    const download = await screen.findByTestId(`inbox-download-${key}`);
    expect(download).toHaveAccessibleName('Download One Piece — Chapter 1');
    // the row's chapter link and the series header both carry the title (L-07 grouping)
    expect(screen.getByTestId(`inbox-chapter-${key}`).getAttribute('href')).toContain('title=One+Piece');

    await userEvent.click(download);
    await waitFor((): void => {
      expect(mock.requests.filter((r): boolean => r.method === 'POST' && r.path === '/api/jobs/download')).toHaveLength(1);
    });
    const post = mock.requests.find((r): boolean => r.method === 'POST' && r.path === '/api/jobs/download');
    expect(post?.body).toEqual({
      moduleId: SITE,
      mangaUrl: FAV.url,
      chapterLink: 'https://ex.org/ch/1',
      mangaTitle: 'One Piece',
      chapterName: 'Chapter 1',
    });
  });

  it('the archive view keeps Download (no Seen)', async (): Promise<void> => {
    const archive: MockRoute = {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/inbox',
      respond: () => json({ view: 'archive', newCount: 0, entries: [{ ...inboxEntry(1), seenAt: NOW }] }),
    };
    const { fetch } = mockFetch([archive]);
    renderWithProviders(<InboxPage route={parseHash('#/inbox?view=archive')} />, { fetch });
    const key = `${SITE}|https://ex.org/ch/1`;
    expect(await screen.findByTestId(`inbox-download-${key}`)).toBeVisible();
    expect(screen.queryByTestId(`inbox-ack-${key}`)).toBeNull();
  });
});

describe('Caught up is ONE state (D-17: Favorites no longer says "1219 new" after Caught up)', (): void => {
  it('the Favorites badge is the server unseenCount, and Caught up refetches it to 0', async (): Promise<void> => {
    let caughtUp = false;
    let favoritesFetches = 0;
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/favorites',
        respond: () => {
          favoritesFetches += 1;
          // Story 49: the server derives unseenCount from the inbox rows.
          return json({ favorites: [{ ...FAV, unseenCount: caughtUp ? 0 : 2 }] });
        },
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/modules',
        respond: () => json({ modules: [moduleFixture({ id: SITE, name: 'FixtureSite' })], count: 1 }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/inbox',
        respond: () =>
          json(
            caughtUp
              ? { view: 'new', newCount: 0, entries: [] }
              : { view: 'new', newCount: 2, entries: [inboxEntry(1), inboxEntry(2)] },
          ),
      },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/inbox/caught-up',
        respond: () => {
          caughtUp = true;
          return json({ acknowledged: 2 });
        },
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(
      <>
        <InboxPage route={parseHash('#/inbox')} />
        <FavoritesPage />
      </>,
      { fetch },
    );
    // the badge is the unseen-arrivals count (2), not the check's 1219
    const badge = await screen.findByTestId('new-chapter-badge');
    expect(badge).toHaveTextContent('2 new');
    expect(screen.queryByText('1219 new')).toBeNull();

    const fetchesBefore = favoritesFetches;
    await userEvent.click(screen.getByTestId('inbox-caught-up'));
    await waitFor((): void => {
      expect(screen.queryByTestId('new-chapter-badge')).toBeNull();
    });
    // the caught-up mutation invalidated the favorites list (no stale badge)
    expect(favoritesFetches).toBeGreaterThan(fetchesBefore);
    expect(await screen.findByTestId('inbox-empty')).toBeInTheDocument();
  });
});

describe('bootstrap-aware search (D-10: no false "No entries" on first run)', (): void => {
  it('says "still setting up" while bootstrapping and re-runs the search itself once ready', async (): Promise<void> => {
    let ready = false;
    let readyzCalls = 0;
    const routes: MockRoute[] = [
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/readyz',
        respond: () => {
          readyzCalls += 1;
          // the second poll reports ready (the bootstrap finished)
          ready = readyzCalls >= 2;
          return ready ? json({ ready: true }) : json({ ready: false, reason: 'bootstrap: catalogs…' }, 503);
        },
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/modules',
        respond: () => json({ modules: [moduleFixture({ id: SITE, name: 'FixtureSite' })], count: 1 }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/search',
        respond: () =>
          json({
            entries: ready ? [{ ...entryFixture('/m/one-piece', 'One Piece'), site: SITE, siteName: 'FixtureSite' }] : [],
            facets: ready ? [{ siteId: SITE, siteName: 'FixtureSite', count: 1 }] : [],
            warnings: [],
            excluded: [],
          }),
      },
    ];
    const { fetch } = mockFetch(routes);
    renderWithProviders(<BrowsePage route={{ name: 'browse', query: { q: 'one piece' } }} />, {
      fetch,
      hash: '#/browse?q=one%20piece',
    });

    const pending = await screen.findByTestId('search-bootstrap-pending');
    expect(pending).toHaveTextContent('setting up the starter catalogs');
    expect(screen.queryByText('No entries')).toBeNull();

    // no user action: the ready flip invalidates the cache and the search re-runs
    await waitFor(
      (): void => {
        expect(screen.getByText('One Piece')).toBeInTheDocument();
      },
      { timeout: 5000 },
    );
    expect(screen.queryByTestId('search-bootstrap-pending')).toBeNull();
  });
});

describe('SFW first run (owner decision: SFW starters, adult catalogs opt-in)', (): void => {
  const HENTAI2READ = '053da85062184626a0a1ff6d57c3c955';
  const adult = moduleFixture({ id: HENTAI2READ, name: 'Hentai2Read', category: 'H-Sites', catalogInstalled: false });
  const starters = ONBOARDING_STARTER_SITE_IDS.map((id, i) =>
    moduleFixture({ id, name: `Starter ${String(i + 1)}`, category: 'English', catalogInstalled: false }),
  );
  const modules: MockRoute = {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/modules',
    respond: () => json({ modules: [adult, ...starters], count: 1 + starters.length }),
  };

  it('the onboarding starter list carries no adult catalog', async (): Promise<void> => {
    expect(ONBOARDING_STARTER_SITE_IDS).not.toContain(HENTAI2READ);
    const { fetch } = mockFetch([modules]);
    renderWithProviders(<OnboardingFlow route={parseHash('#/inbox?welcome=1&step=sites')} />, {
      fetch,
      hash: '#/inbox?welcome=1&step=sites',
    });
    const list = await screen.findByTestId('onboarding-starter-list');
    await waitFor((): void => {
      expect(list).toHaveTextContent('Starter 1');
    });
    expect(list).not.toHaveTextContent('Hentai2Read');
    expect(list).not.toHaveTextContent('Adult');
  });

  it('the intro copy matches the rows: pre-installed starters read "installed during first-run setup", with no Install promise (D-11)', async (): Promise<void> => {
    const installed = starters.map((m) => ({ ...m, catalogInstalled: true }));
    const { fetch } = mockFetch([
      { method: 'GET', match: (url): boolean => url.pathname === '/api/modules', respond: () => json({ modules: installed, count: installed.length }) },
    ]);
    renderWithProviders(<OnboardingFlow route={parseHash('#/inbox?welcome=1&step=sites')} />, {
      fetch,
      hash: '#/inbox?welcome=1&step=sites',
    });
    const list = await screen.findByTestId('onboarding-starter-list');
    await waitFor((): void => {
      expect(list).toHaveTextContent('Starter 1');
    });
    const intro = screen.getByTestId('onboarding-sites-intro');
    // Story 56: 'ready' only once a starter ANSWERED a check (this mock
    // has no check route, so the rows stay 'not checked' — and the intro
    // claims installation, not readiness).
    expect(intro).toHaveTextContent('installed during first-run setup');
    expect(intro).not.toHaveTextContent('ready to search');
    expect(intro).not.toHaveTextContent('each row');
    for (const module of installed) {
      expect(screen.queryByTestId(`install-catalog-${module.id}`)).toBeNull();
    }
  });

  it('with a starter still missing its catalog, the intro names the Install catalog button the row shows', async (): Promise<void> => {
    const { fetch } = mockFetch([modules]);
    renderWithProviders(<OnboardingFlow route={parseHash('#/inbox?welcome=1&step=sites')} />, {
      fetch,
      hash: '#/inbox?welcome=1&step=sites',
    });
    const first = ONBOARDING_STARTER_SITE_IDS[0] ?? '';
    expect(await screen.findByTestId(`install-catalog-${first}`)).toBeVisible();
    expect(screen.getByTestId('onboarding-sites-intro')).toHaveTextContent('show an Install catalog button');
  });

  it('an adult catalog stays installable from the Settings → Sites registry (shown as Adult, never H-Sites)', async (): Promise<void> => {
    const { fetch } = mockFetch([modules]);
    renderWithProviders(<SettingsPage />, { fetch, hash: '#/settings?section=websites' });
    const install = await screen.findByTestId(`install-catalog-${HENTAI2READ}`);
    expect(install).toBeEnabled();
    const headers = screen.getAllByTestId('module-category-header');
    expect(headers.some((h): boolean => within(h).queryByText('Adult') !== null)).toBe(true);
    expect(screen.queryByText('H-Sites')).toBeNull();
  });
});

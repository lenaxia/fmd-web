// @vitest-environment jsdom
/**
 * PR #14 review (non-blocking a): when the first-run bootstrap finishes,
 * every catalog query is invalidated and re-runs — but the cached answer
 * is still the EMPTY page from the half-installed instance, so "No
 * entries" flashed for ~1 s until the re-run landed. The same happens
 * on any re-fetch of an empty list (an install, a refresh). An empty
 * list that is re-fetching shows the loading state instead; a settled
 * empty answer still shows "No entries".
 */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { ApiClientProvider } from '../src/api/context';
import { createApiClient } from '../src/api/client';
import { JobsActivityProvider } from '../src/state/jobs-activity';
import { AllSitesSearchPage } from '../src/pages/AllSitesSearchPage';
import { BrowsePage } from '../src/pages/BrowsePage';
import { SearchHomePage } from '../src/pages/SearchHomePage';
import { autoCleanup, mockFetch, type MockRoute } from './helpers';
import { CATALOG_ID, entryFixture, moduleFixture } from './fixtures';

autoCleanup();

const modulesRoute: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/modules',
  respond: (): { body: object } => ({
    body: { modules: [moduleFixture({ id: CATALOG_ID, name: 'FixtureSite' })], count: 1 },
  }),
};

/** First answer immediate (`first`), every later one held until release(). */
function heldAfterFirst(method: string, pathname: string, first: object): {
  route: MockRoute;
  release: (body: object) => void;
} {
  let calls = 0;
  const pending: Array<(out: { body: object }) => void> = [];
  return {
    route: {
      method,
      match: (url): boolean => url.pathname === pathname,
      respond: (): { body: object } | Promise<{ body: object }> => {
        calls += 1;
        if (calls === 1) {
          return { body: first };
        }
        return new Promise((resolve): void => {
          pending.push(resolve);
        });
      },
    },
    release: (body: object): void => {
      for (const resolve of pending.splice(0)) {
        resolve({ body });
      }
    },
  };
}

function renderWithClient(ui: ReactElement, fetchFn: typeof fetch, hash: string): QueryClient {
  globalThis.location.hash = hash;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ApiClientProvider client={createApiClient(fetchFn)}>
        <JobsActivityProvider>{ui}</JobsActivityProvider>
      </ApiClientProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

const emptyUnion = { entries: [], facets: [], warnings: [], excluded: [] };
const oneUnion = {
  entries: [{ ...entryFixture('/a/one', 'Arrived Alpha'), site: CATALOG_ID, siteName: 'FixtureSite' }],
  facets: [{ siteId: CATALOG_ID, siteName: 'FixtureSite', count: 1 }],
  warnings: [],
  excluded: [],
};

async function expectNoFlash(
  queryClient: QueryClient,
  release: () => void,
  loading: () => HTMLElement | null,
  arrived: string,
): Promise<void> {
  // the settled empty answer is honest
  expect(await screen.findByText('No entries')).toBeInTheDocument();
  // the bootstrap flip (or an install) invalidates the catalog queries
  void queryClient.invalidateQueries({ predicate: (query): boolean => query.queryKey[0] !== 'readyz' });
  await waitFor((): void => {
    expect(loading()).not.toBeNull();
  });
  expect(screen.queryByText('No entries')).not.toBeInTheDocument();
  release();
  expect(await screen.findByText(arrived)).toBeInTheDocument();
  expect(screen.queryByText('No entries')).not.toBeInTheDocument();
}

describe('a re-fetching empty list shows loading, not "No entries"', (): void => {
  it('search home', async (): Promise<void> => {
    const search = heldAfterFirst('GET', '/api/search', emptyUnion);
    const { fetch } = mockFetch([modulesRoute, search.route]);
    const queryClient = renderWithClient(
      <SearchHomePage route={{ name: 'browse', query: { q: 'alpha' } }} />,
      fetch,
      '#/browse?q=alpha',
    );
    await expectNoFlash(queryClient, (): void => search.release(oneUnion), () => screen.queryByTestId('search-skeleton'), 'Arrived Alpha');
  });

  it('all-sites search', async (): Promise<void> => {
    const search = heldAfterFirst('GET', '/api/search', emptyUnion);
    const { fetch } = mockFetch([modulesRoute, search.route]);
    const queryClient = renderWithClient(
      <AllSitesSearchPage route={{ name: 'browse', query: { allsites: '1', q: 'alpha' } }} />,
      fetch,
      '#/browse?allsites=1&q=alpha',
    );
    await expectNoFlash(
      queryClient,
      (): void => search.release(oneUnion),
      () => screen.queryByText('Searching every installed catalog…'),
      'Arrived Alpha',
    );
  });

  it('site browse', async (): Promise<void> => {
    const catalog = heldAfterFirst('GET', `/api/catalog/${CATALOG_ID}/latest`, { entries: [], total: 0, source: 'catalog' });
    const { fetch } = mockFetch([modulesRoute, catalog.route]);
    const queryClient = renderWithClient(
      <BrowsePage route={{ name: 'browse', query: { site: CATALOG_ID } }} />,
      fetch,
      `#/browse?site=${CATALOG_ID}`,
    );
    await expectNoFlash(
      queryClient,
      (): void => catalog.release({ entries: [entryFixture('/a/one', 'Arrived Row')], total: 1, source: 'catalog' }),
      () => screen.queryByTestId('catalog-skeleton'),
      'Arrived Row',
    );
  });
});

// @vitest-environment jsdom
/**
 * A-P1-1 review (story 55): the union search cursor names a walk position
 * the server keeps for 30 minutes; an expired position, or a site catalog
 * re-installed mid-walk, answers 409 `restart_search`. "Load more" then
 * starts the search over from its first page instead of stopping on an
 * error with a list that no longer lines up.
 */
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAllSitesSearch } from '../src/api/hooks';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';

autoCleanup();

const SITE = 'a'.repeat(32);

function row(n: number): object {
  return {
    link: `/m/${String(n)}`,
    title: `Title ${String(n)}`,
    alttitles: '',
    authors: '',
    artists: '',
    genres: '',
    status: '',
    summary: '',
    numChapter: 1,
    jdn: 2460000,
    site: SITE,
    siteName: 'SiteA',
    relevance: { tier: 'prefix', deprioritized: false },
  };
}

function Probe(): ReactElement {
  const pages = useAllSitesSearch({ q: 'title', limit: 2, enabled: true });
  const entries = pages.data?.pages.flatMap((p) => p.entries) ?? [];
  return (
    <div>
      <p data-testid="count">{entries.map((e) => e.link).join(',')}</p>
      {pages.hasNextPage ? (
        <button type="button" onClick={(): void => void pages.fetchNextPage()}>
          Load more
        </button>
      ) : null}
    </div>
  );
}

describe('union search restart signal', () => {
  it('a 409 restart_search on "Load more" refetches the search from its first page', async () => {
    const calls: string[] = [];
    let stale = true;
    const route: MockRoute = {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/search',
      respond: (url): { status?: number; body: object } => {
        const cursor = url.searchParams.get('cursor');
        calls.push(cursor ?? 'first');
        if (cursor === null) {
          return { body: { entries: [row(1), row(2)], nextCursor: 'w1.aaaaaaaaaaaaaaaaaaaaaa', facets: [], warnings: [], excluded: [], scope: 'all' } };
        }
        if (stale) {
          stale = false;
          return {
            status: 409,
            body: { error: { code: 'conflict', message: 'start again', details: { reason: 'restart_search', cause: 'catalog_changed' } } },
          };
        }
        return { body: { entries: [row(3)], facets: [], warnings: [], excluded: [], scope: 'all' } };
      },
    };
    const { fetch } = mockFetch([route]);
    renderWithProviders(<Probe />, { fetch });
    await waitFor((): void => {
      expect(screen.getByTestId('count')).toHaveTextContent('/m/1,/m/2');
    });
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor((): void => {
      expect(calls).toEqual(['first', 'w1.aaaaaaaaaaaaaaaaaaaaaa', 'first']);
    });
    await waitFor((): void => {
      expect(screen.getByTestId('count')).toHaveTextContent('/m/1,/m/2');
    });
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor((): void => {
      expect(screen.getByTestId('count')).toHaveTextContent('/m/1,/m/2,/m/3');
    });
  });
});

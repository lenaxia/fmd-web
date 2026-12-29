// @vitest-environment jsdom
/**
 * Story 45: GetInfo's empty-title placeholder 'N/A' (uData.pas:137) is
 * what a MangaBox module returns when its HTML info page is a Cloudflare
 * challenge while the chapters come from an API. The heading then shows
 * the catalog title the page was opened with; with no such title the
 * site's value is all there is and stays.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { MangaPage } from '../src/pages/MangaPage';
import { parseHash } from '../src/router';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { CATALOG_ID, MODULE_ID, infoFixture } from './fixtures';

autoCleanup();

const routes: MockRoute[] = [
  {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/favorites',
    respond: (): { body: object } => ({ body: { favorites: [] } }),
  },
  {
    method: 'POST',
    match: (url): boolean => url.pathname === '/api/info',
    respond: (): { body: object } => ({ body: { ...infoFixture(), title: 'N/A' } }),
  },
];

function hash(title: string | undefined): string {
  const query: Record<string, string> = { catalog: CATALOG_ID, module: MODULE_ID, url: infoFixture().url };
  if (title !== undefined) {
    query['title'] = title;
  }
  return `#/manga?${new URLSearchParams(query).toString()}`;
}

describe('MangaPage: GetInfo title N/A', (): void => {
  it('shows the catalog title the page was opened with', async (): Promise<void> => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<MangaPage route={parseHash(hash('Solo Leveling'))} />, { fetch });

    expect(await screen.findByRole('heading', { name: 'Solo Leveling' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'N/A' })).toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(document.title).toBe('Solo Leveling · FMD Web');
    expect(screen.getByRole('img', { name: 'Solo Leveling cover' })).toBeInTheDocument();
  });

  it('keeps the site value when the page was opened without a title', async (): Promise<void> => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<MangaPage route={parseHash(hash(undefined))} />, { fetch });

    expect(await screen.findByRole('heading', { name: 'N/A' })).toBeInTheDocument();
  });
});

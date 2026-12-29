// @vitest-environment jsdom
/**
 * Story 43 follow-up (PR #26 review): the search "Still setting up"
 * state during a RESTART (/readyz reason `startup: …`) must never say
 * "First-run" — a restart installs nothing. A first run (`bootstrap: …`)
 * keeps its first-run wording (workflow-polish.test.tsx covers that path
 * end to end).
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { BrowsePage } from '../src/pages/BrowsePage';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { moduleFixture } from './fixtures';

autoCleanup();

const SITE = 'a'.repeat(32);

function json(body: unknown, status = 200): { status: number; body: unknown } {
  return { status, body };
}

function routesFor(reason: string): MockRoute[] {
  return [
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/readyz',
      respond: () => json({ ready: false, reason }, 503),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/modules',
      respond: () => json({ modules: [moduleFixture({ id: SITE, name: 'FixtureSite' })], count: 1 }),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/search',
      respond: () => json({ entries: [], facets: [], warnings: [], excluded: [] }),
    },
  ];
}

async function pendingText(reason: string): Promise<HTMLElement> {
  const { fetch } = mockFetch(routesFor(reason));
  renderWithProviders(<BrowsePage route={{ name: 'browse', query: { q: 'one piece' } }} />, {
    fetch,
    hash: '#/browse?q=one%20piece',
  });
  return screen.findByTestId('search-bootstrap-pending');
}

describe('search while the server restarts (`startup: …`) never says "First-run"', (): void => {
  it.each([
    ['startup: catalogs…', 'The server is starting up (checking the installed catalogs)'],
    ['startup: modules…', 'The server is starting up (checking the installed sites)'],
    ['startup: registry…', 'The server is starting up, so there is nothing to search yet'],
  ])('%s', async (reason, expected): Promise<void> => {
    const pending = await pendingText(reason);
    expect(pending).toHaveTextContent('Still setting up');
    expect(pending).toHaveTextContent(expected);
    expect(pending).not.toHaveTextContent('First-run');
    expect(pending).not.toHaveTextContent('starter');
    expect(screen.queryByText('No entries')).toBeNull();
  });

  it('a first run (`bootstrap: catalogs…`) keeps the first-run wording', async (): Promise<void> => {
    const pending = await pendingText('bootstrap: catalogs…');
    expect(pending).toHaveTextContent('First-run setup is setting up the starter catalogs');
  });
});

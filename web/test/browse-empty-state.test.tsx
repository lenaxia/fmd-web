// @vitest-environment jsdom

/**
 * R7 (tsk-remote-papaya-folds): the Browse per-site 'No entries'
 * empty state names its next workflow ACTION — exactly one, adapted
 * to what was narrowing:
 *
 *   - a typed query    → 'Search all sites' (widen scope: the
 *                        all-sites union search CARRYING the query —
 *                        FMD2 cbSearchFromAllSites parity, the same
 *                        target as the All sites toggle);
 *   - filters, no query→ 'Clear filters' (reset the filter state);
 *   - nothing narrowing → 'Choose another site' (back to the picker —
 *                        the site-first workflow's continuation).
 *
 * The no-list and caught-up states' actions are pinned in
 * browse-provision.test.tsx and inbox-page.test.tsx; the family-wide
 * gate is web/test/empty-state-action-gate.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowsePage } from '../src/pages/BrowsePage';
import { parseHash } from '../src/router';
import { MODULE_ID, moduleFixture } from './fixtures';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';

autoCleanup();

/** The installed-site catalog routes: every mode answers ZERO entries. */
function zeroEntriesRoutes(): MockRoute[] {
  return [
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/modules',
      respond: (): { body: object } => ({
        body: { modules: [moduleFixture()], count: 1 },
      }),
    },
    {
      method: 'GET',
      match: (url): boolean => /^\/api\/catalog\/[0-9a-f]{32}\/(latest|title|search)$/.test(url.pathname),
      respond: (): { body: object } => ({ body: { entries: [], total: 0, source: 'catalog' } }),
    },
    {
      // The widen-scope destination (the union view mounts after the
      // action's navigation) — kept mocked so the post-click DOM stays
      // deterministic.
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/search',
      respond: (): { body: object } => ({ body: { entries: [], facets: [], warnings: [], excluded: [] } }),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/favorites',
      respond: (): { body: object } => ({ body: { favorites: [] } }),
    },
  ];
}

async function renderZeroEntries(hash: string): Promise<void> {
  const { fetch } = mockFetch(zeroEntriesRoutes());
  renderWithProviders(<BrowsePage route={parseHash(hash)} />, { fetch, hash });
  await screen.findByText('No entries');
}

describe('BrowsePage — the zero-entries empty state names its next action (R7)', (): void => {
  it('with a typed query: Search all sites carries the query to the union view', async (): Promise<void> => {
    await renderZeroEntries(`#/browse?site=${MODULE_ID}&q=nomatch`);

    const widen = screen.getByRole('button', { name: 'Search all sites' });
    expect(widen).toBeVisible();
    // The OTHER branches' actions are absent — exactly one action.
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Choose another site' })).toBeNull();

    await userEvent.click(widen);
    expect(globalThis.location.hash).toBe(`#/browse?allsites=1&q=nomatch`);
  });

  it('with filters and no query: Clear filters resets the narrowing', async (): Promise<void> => {
    await renderZeroEntries(`#/browse?site=${MODULE_ID}&status=Completed`);

    const clear = screen.getByRole('button', { name: 'Clear filters' });
    expect(clear).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Search all sites' })).toBeNull();

    await userEvent.click(clear);
    // The site context survives; the narrowing is gone.
    expect(globalThis.location.hash).toBe(`#/browse?site=${MODULE_ID}`);
  });

  it('bare zero: Choose another site routes back to the picker', async (): Promise<void> => {
    await renderZeroEntries(`#/browse?site=${MODULE_ID}`);

    const choose = screen.getByRole('button', { name: 'Choose another site' });
    expect(choose).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Search all sites' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

    await userEvent.click(choose);
    expect(globalThis.location.hash).toBe('#/browse?sites=1');
  });
});

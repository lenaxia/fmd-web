// @vitest-environment jsdom
/**
 * All-sites union search — ranked result-row rendering (visual
 * disambiguation) + the accumulated-walk family dedup:
 *
 * - cover thumbnails render through the SAME-ORIGIN coverSrc proxy
 *   (the raw CDN url never reaches the DOM); rows without a cover
 *   keep the shared No-cover placeholder (never an empty box);
 * - the exact-match tier badge marks the row the user meant;
 * - de-prioritized rows (zero-chapter / "Updating") render MUTED with
 *   data-deprioritized — sunk, NEVER hidden;
 * - the accumulated render collapses any (site, canonical-title)
 *   family the walk re-served from beyond the server ledger's bounded
 *   memory (a far-apart catalog-internal duplicate): one row per
 *   series per site, always.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AllSitesSearchPage } from '../src/pages/AllSitesSearchPage';
import { parseHash } from '../src/router';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { MODULE_ID, entryFixture } from './fixtures';

autoCleanup();

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

const SITE_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

interface UnionEntry {
  readonly link: string;
  readonly title: string;
  readonly site: string;
  readonly siteName: string;
  readonly cover?: string;
  readonly relevance: { tier: string; deprioritized: boolean };
}

function unionEntry(
  link: string,
  title: string,
  relevance: { tier: string; deprioritized: boolean },
  cover?: string,
  site: string = MODULE_ID,
  siteName: string = 'FixtureSite',
): UnionEntry {
  return {
    ...entryFixture(link, title),
    site,
    siteName,
    ...(cover !== undefined ? { cover } : {}),
    relevance,
  };
}

async function settleHoverTimers(): Promise<void> {
  await userEvent.keyboard('{Escape}');
}

function searchRoutes(pages: { entries: UnionEntry[]; cursor?: string }[]): {
  routes: MockRoute[];
} {
  let call = 0;
  const routes: MockRoute[] = [
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/search',
      respond: (url): { body: object } => {
        // Walk contract: the first call carries no cursor (page 1);
        // every later call carries the cursor page 1 issued.
        const hasCursor: boolean = url.searchParams.has('cursor');
        if (call === 0) {
          expect(hasCursor).toBe(false);
        }
        call += 1;
        const page = pages[Math.min(call - 1, pages.length - 1)] as {
          entries: UnionEntry[];
          cursor?: string;
        };
        return {
          body: {
            entries: page.entries,
            ...(page.cursor !== undefined ? { nextCursor: page.cursor } : {}),
            facets: [],
            warnings: [],
            excluded: [],
          },
        };
      },
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/favorites',
      respond: (): { body: object } => ({ body: { favorites: [] } }),
    },
  ];
  return { routes };
}

async function renderUnion(pages: { entries: UnionEntry[]; cursor?: string }[]): Promise<void> {
  const { routes } = searchRoutes(pages);
  const { fetch } = mockFetch(routes);
  const hash = '#/browse?allsites=1&q=tower%20dungeon';
  renderWithProviders(<AllSitesSearchPage route={parseHash(hash)} />, { fetch, hash });
  expect((await screen.findAllByText('Tower Dungeon')).length).toBeGreaterThan(0);
}

describe('all-sites union row rendering — visual disambiguation', () => {
  it('renders the cover through the same-origin coverSrc proxy; absent covers keep the placeholder', async (): Promise<void> => {
    await renderUnion([
      {
        entries: [
          unionEntry('/dex/tower', 'Tower Dungeon', { tier: 'exact', deprioritized: false }, 'http://cdn.example.org/covers/tower.jpg'),
          unionEntry('/dex/rising', 'Tower Dungeon Rising', { tier: 'prefix', deprioritized: false }),
        ],
      },
    ]);
    // The proxied src: same-origin /api/cover?moduleId=…&url=… — the
    // raw CDN url NEVER reaches the DOM.
    const img = screen.queryByTestId('search-cover--dex-tower');
    expect(img).not.toBeNull();
    const src: string | null = img ? img.querySelector('img')?.getAttribute('src') ?? null : null;
    expect(src).toContain('/api/cover?moduleId=');
    expect(src).toContain(encodeURIComponent('http://cdn.example.org/covers/tower.jpg'));
    // No cover url → the shared placeholder, never an empty box.
    const placeholder = screen.getByTestId('search-cover--dex-rising');
    expect(within(placeholder).getByText('No cover')).toBeInTheDocument();

    await settleHoverTimers();
  });

  it('badges exact-match rows (the row the user meant) and marks de-prioritized rows MUTED, never hidden', async (): Promise<void> => {
    await renderUnion([
      {
        entries: [
          unionEntry('/dex/tower', 'Tower Dungeon', { tier: 'exact', deprioritized: false }),
          unionEntry('/dex/mirror', 'Tower Dungeon Mirror', { tier: 'prefix', deprioritized: true }),
        ],
      },
    ]);
    // The exact tier badge renders ONLY on the exact row.
    const exactRow = screen.getByText('Tower Dungeon').closest('[data-entry-link]');
    expect(exactRow).not.toBeNull();
    expect(exactRow?.getAttribute('data-match-tier')).toBe('exact');
    expect(within(exactRow as HTMLElement).getByText('exact match')).toBeInTheDocument();
    // The de-prioritized row is STILL rendered (never hidden), muted,
    // with its data hook for the e2e contract.
    const mirror = screen.getByText('Tower Dungeon Mirror').closest('[data-entry-link]');
    expect(mirror).not.toBeNull();
    expect(mirror?.getAttribute('data-deprioritized')).toBe('true');
    expect(mirror?.getAttribute('data-match-tier')).toBe('prefix');
    expect(within(mirror as HTMLElement).queryByText('exact match')).toBeNull();

    await settleHoverTimers();
  });

  it('collapses a re-served far-apart family sibling across the walk (one row per series per site)', async (): Promise<void> => {
    await renderUnion([
      {
        entries: [
          unionEntry('/dex/tower', 'Tower Dungeon', { tier: 'exact', deprioritized: false }),
          unionEntry('/kat/tower', 'Tower Dungeon', { tier: 'exact', deprioritized: false }, undefined, SITE_B, 'SiteB'),
        ],
        cursor: 'next',
      },
      {
        // Page 2 re-serves a FAR-apart duplicate of the SAME (site,
        // canonical title) family plus one fresh row — the render
        // keeps the first (highest-ranked) occurrence only.
        entries: [
          unionEntry('/dex/tower-far-mirror', 'Tower  Dungeon', { tier: 'exact', deprioritized: true }),
          unionEntry('/kat/rising', 'Tower Dungeon Rising', { tier: 'prefix', deprioritized: false }, undefined, SITE_B, 'SiteB'),
        ],
      },
    ]);
    // The "Load more" click walks the second page.
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByText('Tower Dungeon Rising');
    // Exactly ONE row per (site, canonical title): the two FixtureSite
    // rows (original + far mirror with spacing-variant title) collapse
    // to the first; the SiteB family is distinct (different site).
    const towerRows = await screen.findAllByText(/^Tower\s+Dungeon$/);
    expect(towerRows.length).toBe(2);
    const rowSites = towerRows.map((el) => el.closest('[data-entry-link]')?.getAttribute('data-entry-link'));
    expect(new Set(rowSites).size).toBe(2);
    // The collapsed far-sibling never renders.
    expect(screen.queryByTestId('search-cover--dex-tower-far-mirror')).toBeNull();
    const farRow = document.querySelector('[data-entry-link="/dex/tower-far-mirror"]');
    expect(farRow).toBeNull();

    await settleHoverTimers();
  });
});

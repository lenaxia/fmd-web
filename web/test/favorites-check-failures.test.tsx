// @vitest-environment jsdom
/**
 * Lens L-02 (desktop dry run, P1) + L-03 (P2), the UI half:
 *
 * L-02 — a failed favorite check showed NOTHING: the manual "Check for
 * new chapters" returned `{checked: 0, failed: 1}` and the page stayed
 * silent; a scheduled failure left no trace on the row or in Attention.
 * Pinned: the row carries the failure (when + cause in plain words +
 * the server's text + Retry check), the manual checks toast the failure
 * with its cause, and Attention lists the failing favorites (with a
 * retry) and counts them — never the healthy "Nothing needs you".
 *
 * L-03 — Pause → Resume and Retry start a fresh attempt (new job id),
 * and the old stopped/failed row stayed listed beside it with a live
 * Resume/Retry button. Pinned: one row per chapter (the newest attempt).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { FavoritesPage } from '../src/pages/FavoritesPage';
import { AttentionPage } from '../src/pages/AttentionPage';
import { DownloadsPage } from '../src/pages/DownloadsPage';
import { collapseSupersededAttempts } from '../src/state/jobs-order';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { favoriteFixture, jobFixture } from './fixtures';
import type { FavoriteT, JobT } from '../src/api/hooks';

vi.mock('sonner', (): { toast: object; Toaster: () => null } => ({
  toast: { message: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
  Toaster: (): null => null,
}));

autoCleanup();

beforeEach((): void => {
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

const FAILURE = {
  at: '2026-12-29T10:00:00.000Z',
  cause: 'proxy' as const,
  message: 'GetInfo returned net_problem for https://ex.org/manga/fav (proxy unreachable (HTTP 127.0.0.1:3522): connect ECONNREFUSED 127.0.0.1:3522)',
};
const FAILED: FavoriteT = favoriteFixture({ lastCheckFailure: FAILURE });
const ENC_ID = encodeURIComponent(FAILED.id);

function listRoute(rows: FavoriteT[]): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/favorites',
    respond: (): { body: object } => ({ body: { favorites: rows } }),
  };
}

describe('L-02: a failed favorite check is visible on the row', (): void => {
  it('the row shows when, the cause in plain words, the text, and Retry check re-runs the check', async (): Promise<void> => {
    const { fetch, requests } = mockFetch([
      listRoute([FAILED]),
      {
        method: 'POST',
        match: (url): boolean => url.pathname === `/api/favorites/${ENC_ID}/check`,
        respond: (): { status: number; body: object } => ({
          status: 502,
          body: { error: { code: 'upstream_error', message: FAILURE.message, details: { cause: 'proxy' } } },
        }),
      },
    ]);
    renderWithProviders(<FavoritesPage />, { fetch });

    const line = await screen.findByTestId(`favorite-check-failed-${FAILED.id}`);
    expect(line).toHaveTextContent('Check failed 2026-12-29 10:00');
    expect(line).toHaveTextContent(/proxy is not answering/i);
    expect(line).toHaveTextContent('connect ECONNREFUSED');
    await userEvent.click(within(line).getByRole('button', { name: `Retry check: ${FAILED.title ?? ''}` }));
    await waitFor((): void => {
      expect(requests.some((r) => r.method === 'POST' && r.path === `/api/favorites/${ENC_ID}/check`)).toBe(true);
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Checking Fixture Favorite failed: The proxy is not answering/u));
    });
  });

  it('a healthy row has no failure line', async (): Promise<void> => {
    const { fetch } = mockFetch([listRoute([favoriteFixture()])]);
    renderWithProviders(<FavoritesPage />, { fetch });
    await screen.findByText('Fixture Favorite');
    expect(screen.queryByTestId(/^favorite-check-failed-/u)).toBeNull();
  });

  it('the manual "Check for new chapters" toasts {checked: 0, failed: 1} with the cause', async (): Promise<void> => {
    const { fetch } = mockFetch([
      listRoute([favoriteFixture()]),
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/favorites/check',
        respond: (): { body: object } => ({
          body: {
            scope: 'all',
            cancelled: false,
            checked: 0,
            failed: 1,
            queuedDownloads: 0,
            results: [{ favorite: FAILED, status: 'failed', newChapters: [], queuedDownloads: 0, error: FAILURE.message }],
          },
        }),
      },
    ]);
    renderWithProviders(<FavoritesPage />, { fetch });
    await screen.findByText('Fixture Favorite');
    await userEvent.click(screen.getByTestId('check-scope-trigger'));
    await userEvent.click(screen.getByTestId('check-scope-all'));
    await waitFor((): void => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringMatching(/^1 of 1 check failed — Fixture Favorite: The proxy is not answering/u),
        expect.anything(),
      );
    });
  });

  it('a clean batch with nothing new says so (no silent outcome)', async (): Promise<void> => {
    const fav = favoriteFixture();
    const { fetch } = mockFetch([
      listRoute([fav]),
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/favorites/check',
        respond: (): { body: object } => ({
          body: {
            scope: 'all',
            cancelled: false,
            checked: 1,
            failed: 0,
            queuedDownloads: 0,
            results: [{ favorite: fav, status: 'checked', newChapters: [], queuedDownloads: 0 }],
          },
        }),
      },
    ]);
    renderWithProviders(<FavoritesPage />, { fetch });
    await screen.findByText('Fixture Favorite');
    await userEvent.click(screen.getByTestId('check-scope-trigger'));
    await userEvent.click(screen.getByTestId('check-scope-all'));
    await waitFor((): void => {
      expect(toast.success).toHaveBeenCalledWith('Checked 1 favorite — no new chapters.', expect.anything());
    });
  });
});

describe('L-02: Attention lists failing favorite checks', (): void => {
  const GROUPS = ['proxy', 'site_dead', 'antibot', 'throttled', 'module_broken', 'engine_fault', 'other'].map(
    (cause): object => ({ cause, count: 0, sites: [] }),
  );

  it('a check failure is not "Nothing needs you": it is listed with its cause and a retry', async (): Promise<void> => {
    const { fetch, requests } = mockFetch([
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/triage',
        respond: (): { body: object } => ({
          body: {
            failedTotal: 0,
            generatedAt: new Date().toISOString(),
            groups: GROUPS,
            checkFailures: [
              {
                favoriteId: FAILED.id,
                title: 'Fixture Favorite',
                moduleId: FAILED.moduleId,
                siteName: 'MangaKakalot',
                failedAt: new Date().toISOString(),
                cause: 'proxy',
                error: FAILURE.message,
                lastCheck: '2026-12-28T10:00:00.000Z',
              },
            ],
          },
        }),
      },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === `/api/favorites/${ENC_ID}/check`,
        respond: (): { body: object } => ({ body: { favorite: favoriteFixture(), queuedDownloads: 0, newChapters: [] } }),
      },
    ]);
    renderWithProviders(<AttentionPage />, { fetch });
    const group = await screen.findByTestId('attention-check-failures');
    expect(screen.queryByTestId('attention-empty')).toBeNull();
    const row = within(group).getByTestId(`attention-check-failure-${FAILED.id}`);
    expect(row).toHaveTextContent('Fixture Favorite');
    expect(row).toHaveTextContent('MangaKakalot');
    expect(row).toHaveTextContent(/proxy is not answering/i);
    await userEvent.click(within(row).getByTestId(`attention-check-retry-${FAILED.id}`));
    await waitFor((): void => {
      expect(requests.some((r) => r.method === 'POST' && r.path === `/api/favorites/${ENC_ID}/check`)).toBe(true);
      expect(toast.success).toHaveBeenCalledWith('Fixture Favorite: checked — no new chapters.');
    });
  });
});

describe('L-03: one row per chapter in Downloads', (): void => {
  const LINK = 'https://ex.org/manga/fav/ch-1';
  const stopped = jobFixture('1', { state: 'cancelled', payload: { mangaTitle: 'Fixture Manga', chapterName: 'Chapter 1', chapterLink: LINK } });
  const resumed = jobFixture('2', { state: 'running', payload: { mangaTitle: 'Fixture Manga', chapterName: 'Chapter 1', chapterLink: LINK } });
  const failedOld = jobFixture('3', { state: 'failed', payload: { mangaTitle: 'Other', chapterName: 'Chapter 9', chapterLink: `${LINK}9` } });
  const failedNew = jobFixture('4', { state: 'failed', payload: { mangaTitle: 'Other', chapterName: 'Chapter 9', chapterLink: `${LINK}9` } });
  const unrelated = jobFixture('5', { state: 'done' });

  it('collapses a superseded terminal attempt; keeps the newest and rows without a chapter link', (): void => {
    const ids = collapseSupersededAttempts([stopped, resumed, failedOld, failedNew, unrelated]).map((j): string => j.id);
    expect(ids).toEqual(['2', '4', '5']);
  });

  it('the page renders the resumed copy only — no ghost row with a live Resume button', async (): Promise<void> => {
    const jobs: JobT[] = [resumed, stopped];
    const { fetch } = mockFetch([
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/jobs' && url.searchParams.get('states') === 'queued,running',
        respond: (): { body: object } => ({ body: { jobs: [] } }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/jobs' && url.searchParams.get('states') === null,
        respond: (): { body: object } => ({ body: { jobs } }),
      },
    ]);
    renderWithProviders(<DownloadsPage />, { fetch });
    await screen.findAllByText('Fixture Manga · Chapter 1');
    const list = screen.getByRole('list', { name: 'Download jobs' });
    const rows = within(list).getAllByRole('listitem').map((li): string => (li as HTMLElement).dataset.jobId ?? '');
    expect(rows).toEqual(['2']);
  });
});

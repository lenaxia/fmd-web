// @vitest-environment jsdom
/**
 * L-10 (desktop dry-run): actions that used to finish silently.
 *
 * - (the Favorites check-result toasts belong to story 53 / PR #38, L-02);
 * - Attention "Retry all" confirms even when the retried group leaves
 *   the snapshot before the POST answers (the group unmounted and its
 *   mutate() callbacks never ran);
 * - the manga page's Follow confirms, offers auto-download (D-21), and
 *   Unfollow asks first and confirms (FMD2 confirms a favorite delete);
 * - a download queued from the manga page links to Downloads.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { AttentionPage } from '../src/pages/AttentionPage';
import { MangaPage } from '../src/pages/MangaPage';
import { parseHash } from '../src/router';
import type { FavoriteT } from '../src/api/hooks';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { CATALOG_ID, MODULE_ID, favoriteFixture, infoFixture, jobFixture } from './fixtures';

vi.mock('sonner', (): { toast: object } => ({
  toast: { message: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

autoCleanup();

beforeEach((): void => {
  vi.mocked(toast.message).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

const NOW = new Date().toISOString();

function favoritesList(rows: FavoriteT[]): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/favorites',
    respond: (): { body: object } => ({ body: { favorites: rows } }),
  };
}

describe('L-10: Attention Retry all confirms even when the group is gone first', (): void => {
  it('the retried group leaves the snapshot before the POST answers → the toast still shows', async (): Promise<void> => {
    let snapshot: object = {
      failedTotal: 1,
      generatedAt: NOW,
      groups: [
        {
          cause: 'throttled',
          count: 1,
          sites: [
            {
              moduleId: 't'.repeat(32),
              siteName: 'ThrottledSource',
              availability: { status: 'unknown', checkedAt: null, reason: null },
              jobs: [{ id: '21', mangaTitle: 'Paced', chapterName: 'Ch. 1', error: 'HTTP 429', failureKind: 'net', updatedAt: NOW }],
            },
          ],
        },
      ],
    };
    const harness: { refetchTriage?: () => Promise<void> } = {};
    const { fetch } = mockFetch([
      { method: 'GET', match: (url): boolean => url.pathname === '/api/triage', respond: (): { body: object } => ({ body: snapshot }) },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/triage/retry',
        respond: async (): Promise<{ body: object }> => {
          // the retried jobs' events refetch the snapshot while the POST
          // is still in flight: the group is gone before the answer
          snapshot = { failedTotal: 0, generatedAt: NOW, groups: [{ cause: 'throttled', count: 0, sites: [] }] };
          await harness.refetchTriage?.();
          // let React commit the re-render (the group unmounts)
          await new Promise((resolve): void => {
            setTimeout(resolve, 50);
          });
          return { body: { cause: 'throttled', affected: 1 } };
        },
      },
    ]);
    const view = renderWithProviders(<AttentionPage />, { fetch });
    harness.refetchTriage = (): Promise<void> => view.queryClient.refetchQueries({ queryKey: ['triage'] });
    await userEvent.click(await screen.findByTestId('attention-retry-throttled'));
    await waitFor((): void => {
      expect(screen.getByTestId('attention-empty')).toBeInTheDocument();
    });
    await waitFor((): void => {
      expect(toast.success).toHaveBeenCalledWith('Retry-all queued 1 chapter — the pipe paces them per host.');
    });
  });
});

describe('L-10 / D-21: Follow and Unfollow on the manga page', (): void => {
  function mangaRoutes(): { rows: FavoriteT[]; routes: MockRoute[]; posted: unknown[] } {
    const rows: FavoriteT[] = [];
    const posted: unknown[] = [];
    const routes: MockRoute[] = [
      favoritesList(rows),
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/favorites',
        respond: (_url, body): { status: number; body: object } => {
          posted.push(body);
          const input = body as { moduleId: string; url: string; title?: string; autoDownload?: boolean };
          const favorite = favoriteFixture({
            id: `${input.moduleId}${input.url}`.toLowerCase(),
            moduleId: input.moduleId,
            url: input.url,
            title: input.title ?? null,
            autoDownload: input.autoDownload ?? false,
          });
          rows.push(favorite);
          return { status: 201, body: { favorite } };
        },
      },
      {
        method: 'DELETE',
        match: (url): boolean => url.pathname.startsWith('/api/favorites/'),
        respond: (): { body: object } => {
          rows.splice(0, rows.length);
          return { body: { ok: true } };
        },
      },
      { method: 'POST', match: (url): boolean => url.pathname === '/api/info', respond: (): { body: object } => ({ body: infoFixture() }) },
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/jobs/download',
        respond: (): { status: number; body: object } => ({ status: 201, body: { job: jobFixture('job-1') } }),
      },
    ];
    return { rows, routes, posted };
  }
  const HASH = `#/manga?catalog=${CATALOG_ID}&module=${MODULE_ID}&url=${encodeURIComponent(infoFixture().url)}&title=${encodeURIComponent(infoFixture().title)}`;

  it('Follow + auto-download follows with autoDownload and confirms', async (): Promise<void> => {
    const { routes, posted } = mangaRoutes();
    const { fetch } = mockFetch(routes);
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await userEvent.click(await screen.findByRole('button', { name: 'Follow + auto-download' }));
    await waitFor((): void => {
      expect(toast.success).toHaveBeenCalledWith('Followed with auto-download. New chapters download by themselves.');
    });
    expect(posted[0]).toMatchObject({ autoDownload: true, title: 'Fixture Manga' });
    expect(await screen.findByRole('button', { name: /^Following$/ })).toBeInTheDocument();
  });

  it('Following → Unfollow asks first; Cancel keeps it; Unfollow confirms with a toast', async (): Promise<void> => {
    const { rows, routes } = mangaRoutes();
    const { fetch, requests } = mockFetch(routes);
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await userEvent.click(await screen.findByRole('button', { name: /^Follow$/ }));
    await waitFor((): void => {
      expect(toast.success).toHaveBeenCalledWith('Followed. New chapters land in your Inbox.');
    });
    await userEvent.click(await screen.findByRole('button', { name: /^Following$/ }));
    expect(await screen.findByTestId('delete-favorite-dialog')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
    expect(rows).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: /^Following$/ }));
    await userEvent.click(await screen.findByTestId('delete-favorite-confirm'));
    await waitFor((): void => {
      expect(toast.success).toHaveBeenCalledWith('Unfollowed Fixture Manga. Downloaded chapters are kept.');
    });
    expect(await screen.findByRole('button', { name: /^Follow$/ })).toBeInTheDocument();
  });

  it('a queued download links to Downloads', async (): Promise<void> => {
    const { routes } = mangaRoutes();
    const { fetch } = mockFetch(routes);
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await userEvent.click(await screen.findByLabelText('Chapter 2'));
    await userEvent.click(screen.getByRole('button', { name: /^Download 1 chapter$/ }));
    const link = await screen.findByTestId('manga-enqueue-downloads-link');
    expect(link).toHaveAttribute('href', '#/downloads');
  });
});

// @vitest-environment jsdom
/**
 * Inbox Download feedback (story 46, PR #14 review round-1 items 6/7):
 * - only a 409 whose `details.reason` is `already_downloaded` reads as
 *   "already downloaded"; any other 409 (an idempotency-key clash) is
 *   an error toast naming the server's reason;
 * - a replayed HELD job (`paused: true`) says it is paused in the
 *   queue, never "Downloading … follow it on Downloads".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { InboxPage } from '../src/pages/InboxPage';
import { parseHash } from '../src/router';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';

vi.mock('sonner', (): { toast: object } => ({
  toast: { message: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

autoCleanup();

const SITE = 'a'.repeat(32);
const KEY = `${SITE}|https://ex.org/ch/1`;
const feed: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/inbox',
  respond: () => ({
    body: {
      view: 'new',
      newCount: 1,
      entries: [
        {
          chapterKey: KEY,
          moduleId: SITE,
          mangaKey: `${SITE}https://ex.org/manga/fav`,
          mangaUrl: 'https://ex.org/manga/fav',
          mangaTitle: 'One Piece',
          coverLink: null,
          chapterLink: 'https://ex.org/ch/1',
          chapterLabel: 'Chapter 1',
          detectedAt: new Date().toISOString(),
          seenAt: null,
        },
      ],
    },
  }),
};

function createRoute(status: number, body: unknown): MockRoute {
  return {
    method: 'POST',
    match: (url): boolean => url.pathname === '/api/jobs/download',
    respond: () => ({ status, body }),
  };
}

async function clickDownload(route: MockRoute): Promise<void> {
  const { fetch } = mockFetch([feed, route]);
  renderWithProviders(<InboxPage route={parseHash('#/inbox')} />, { fetch });
  await userEvent.click(await screen.findByTestId(`inbox-download-${KEY}`));
}

beforeEach((): void => {
  vi.mocked(toast.message).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe('Inbox Download feedback', (): void => {
  it('a 409 already_downloaded reads as "already downloaded"', async (): Promise<void> => {
    await clickDownload(
      createRoute(409, {
        error: { code: 'conflict', message: 'chapter already downloaded', details: { reason: 'already_downloaded' } },
      }),
    );
    await waitFor((): void => {
      expect(toast.message).toHaveBeenCalledWith('Chapter 1 is already downloaded.');
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('any other 409 is an error naming the reason, never "already downloaded"', async (): Promise<void> => {
    await clickDownload(
      createRoute(409, { error: { code: 'conflict', message: 'idempotency key reused with a different payload' } }),
    );
    await waitFor((): void => {
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('idempotency key reused with a different payload'));
    });
    expect(toast.message).not.toHaveBeenCalled();
  });

  it('a replayed held (paused) job says it is paused, not "Downloading"', async (): Promise<void> => {
    await clickDownload(
      createRoute(200, { job: { id: '7', state: 'queued', paused: true, payload: {}, moduleId: SITE, type: 'download' } }),
    );
    await waitFor((): void => {
      expect(toast.message).toHaveBeenCalledWith(expect.stringContaining('paused'));
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('a live, unheld job still says "Downloading … follow it on Downloads"', async (): Promise<void> => {
    await clickDownload(
      createRoute(201, { job: { id: '8', state: 'queued', payload: {}, moduleId: SITE, type: 'download' } }),
    );
    await waitFor((): void => {
      expect(toast.success).toHaveBeenCalledWith('Downloading Chapter 1 of One Piece — follow it on Downloads.');
    });
  });
});

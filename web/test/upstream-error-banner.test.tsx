// @vitest-environment jsdom
/**
 * [error-mapping] A site failure is not a server outage: POST /api/info
 * answering 502 with the app's `upstream_error` envelope (GetInfo lost
 * to an anti-bot page, TLS failure, module error) renders the
 * envelope's message on the manga page — never the proxy-outage
 * 'could not be reached' copy. A bare 502 (a real proxy, no envelope)
 * still renders the unreachable class.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { MangaPage } from '../src/pages/MangaPage';
import { parseHash } from '../src/router';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { CATALOG_ID, MODULE_ID, infoFixture } from './fixtures';

autoCleanup();

const HASH = `#/manga?${new URLSearchParams({ catalog: CATALOG_ID, module: MODULE_ID, url: infoFixture().url }).toString()}`;

const UPSTREAM_MESSAGE =
  'GetInfo returned net_problem for https://site.example/m/1 (HTTP 403) — blocked by anti-bot challenge (HTTP 403, Server: cloudflare)';

function infoAnswering(respond: MockRoute['respond']): MockRoute[] {
  return [{ method: 'POST', match: (url): boolean => url.pathname === '/api/info', respond }];
}

describe('MangaPage: /api/info 502 error mapping', (): void => {
  it('a 502 upstream_error envelope renders the site message, never "server could not be reached"', async (): Promise<void> => {
    const { fetch } = mockFetch(
      infoAnswering((): { status: number; body: object } => ({
        status: 502,
        body: { error: { code: 'upstream_error', message: UPSTREAM_MESSAGE } },
      })),
    );
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(UPSTREAM_MESSAGE);
    expect(banner).toHaveTextContent('upstream_error');
    expect(banner).not.toHaveTextContent(/could not be reached/i);
    expect(banner).not.toHaveTextContent(/server unreachable/i);
  });

  it('a bare 502 (proxy answer, no envelope) still renders the server-unreachable copy', async (): Promise<void> => {
    const { fetch } = mockFetch(
      infoAnswering((): { status: number; body: string } => ({ status: 502, body: '<html>502 Bad Gateway</html>' })),
    );
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(/could not be reached/i);
  });
});

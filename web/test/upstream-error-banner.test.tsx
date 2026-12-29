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
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
    expect(banner).not.toHaveTextContent(/could not be reached/i);
    expect(banner).not.toHaveTextContent(/server unreachable/i);
  });

  // [plain-errors] lens L-08: the raw code is gone, the cause reads in
  // plain words, the status shown is the REAL one (none for a DNS
  // failure — never the pipeline's synthetic 500), and Retry re-fetches.
  it('upstream_error reads in plain words with the real status and a working Retry', async (): Promise<void> => {
    let calls = 0;
    const { fetch } = mockFetch(
      infoAnswering((): { status: number; body: object } => {
        calls += 1;
        return calls === 1
          ? {
              status: 502,
              body: {
                error: {
                  code: 'upstream_error',
                  message: 'GetInfo returned net_problem for https://site.example/m/1 (getaddrinfo EAI_AGAIN site.example)',
                  details: { cause: 'network' },
                },
              },
            }
          : { status: 200, body: infoFixture() };
      }),
    );
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });

    const banner = await screen.findByRole('alert');
    expect(banner).not.toHaveTextContent('upstream_error');
    expect(banner).not.toHaveTextContent(/HTTP 500/);
    expect(screen.getByTestId('error-banner-title')).toHaveTextContent('The site could not be reached.');
    expect(screen.queryByTestId('error-banner-status')).toBeNull();
    expect(screen.getByTestId('error-banner-detail')).toHaveTextContent('getaddrinfo EAI_AGAIN site.example');
    await userEvent.click(screen.getByTestId('error-banner-retry'));
    await waitFor((): void => {
      expect(calls).toBe(2);
      expect(screen.queryByText('The site could not be reached.')).toBeNull();
    });
  });

  it('the proxy cause names the proxy (not the site); a real site status is shown as such', async (): Promise<void> => {
    const { fetch } = mockFetch(
      infoAnswering((): { status: number; body: object } => ({
        status: 502,
        body: {
          error: {
            code: 'upstream_error',
            message: 'GetInfo returned net_problem for https://site.example/m/1 (proxy unreachable (HTTP 127.0.0.1:3522): connect ECONNREFUSED 127.0.0.1:3522)',
            details: { cause: 'proxy' },
          },
        },
      })),
    );
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await screen.findByRole('alert');
    expect(screen.getByTestId('error-banner-title')).toHaveTextContent(/proxy is not answering/i);
    expect(screen.getByTestId('error-banner-hint')).toHaveTextContent('Settings → Proxy');
    expect(screen.queryByTestId('error-banner-status')).toBeNull();
  });

  it('a real error answer from the site shows its real status', async (): Promise<void> => {
    const { fetch } = mockFetch(
      infoAnswering((): { status: number; body: object } => ({
        status: 502,
        body: {
          error: {
            code: 'upstream_error',
            message: 'GetInfo found no title and no chapters for https://site.example/m/1 (HTTP 404 Not Found)',
            details: { cause: 'network', httpStatus: 404 },
          },
        },
      })),
    );
    renderWithProviders(<MangaPage route={parseHash(HASH)} />, { fetch });
    await screen.findByRole('alert');
    expect(screen.getByTestId('error-banner-status')).toHaveTextContent('(HTTP 404)');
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

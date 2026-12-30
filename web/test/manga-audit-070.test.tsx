// @vitest-environment jsdom
/**
 * v0.7.0 audit P3s on the manga page (story 63):
 *
 * GAP 2 — a chapter in the downloaded ledger that fmd-web never recorded
 * a file for (an FMD2 history import, a transfer, a queued chapter) read
 * as a red "missing" ("the file is not at its recorded path" — it never
 * had one). FMD2 paints such a chapter downloaded from the ledger alone
 * (uDownloadsManager.pas:1747-1767 GetDownloadedChaptersState; no disk
 * check), so it keeps the downloaded row and reads "no file recorded";
 * a recorded file that is gone stays "missing".
 *
 * GAP 3 — the error state (site unreachable) had no h1 and left the tab
 * title at the bare "FMD Web".
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { MangaPage } from '../src/pages/MangaPage';
import { parseHash } from '../src/router';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { CATALOG_ID, MODULE_ID, infoFixture } from './fixtures';

autoCleanup();

function hash(title?: string): string {
  const query: Record<string, string> = { catalog: CATALOG_ID, module: MODULE_ID, url: infoFixture().url };
  if (title !== undefined) {
    query['title'] = title;
  }
  return `#/manga?${new URLSearchParams(query).toString()}`;
}

const favorites: MockRoute = {
  method: 'GET',
  match: (url): boolean => url.pathname === '/api/favorites',
  respond: (): { body: object } => ({ body: { favorites: [] } }),
};

describe('manga page: a ledger-only chapter is not "missing" (audit GAP 2)', (): void => {
  it('imported history reads "no file recorded"; a recorded file that is gone stays "missing"', async (): Promise<void> => {
    const { fetch } = mockFetch([
      favorites,
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/info',
        respond: (): { body: object } => ({
          body: infoFixture({ downloaded: ['/manga/fixture/ch-1', '/manga/fixture/ch-2'] }),
        }),
      },
      {
        method: 'GET',
        match: (url): boolean => url.pathname === '/api/library/title-files',
        respond: (): { body: object } => ({
          body: {
            moduleId: MODULE_ID,
            url: infoFixture().url,
            verifiedAt: new Date().toISOString(),
            files: [
              // ch-1: imported from FMD2's history, no file ever written here
              { chapterLink: '/manga/fixture/ch-1', state: 'ledger_only' },
              // ch-2: downloaded here, then deleted from disk
              {
                id: '7',
                chapterLink: '/manga/fixture/ch-2',
                fileName: '0002 Chapter 2.cbz',
                path: 'Fixture Manga/0002 Chapter 2.cbz',
                state: 'missing',
              },
            ],
            orphans: [],
          },
        }),
      },
    ]);
    renderWithProviders(<MangaPage route={parseHash(hash('Fixture Manga'))} />, { fetch });

    await screen.findByRole('heading', { level: 1, name: 'Fixture Manga' });
    const list = document.querySelector<HTMLElement>('.chapter-list');
    if (list === null) throw new Error('no chapter list');
    const imported = (await within(list).findByText('Chapter 1')).closest('[data-file-state]');
    expect(imported?.getAttribute('data-file-state')).toBe('ledger_only');
    // FMD2's downloaded row (the ledger says so) …
    expect(imported?.getAttribute('data-downloaded')).toBe('true');
    // … with an honest badge, not the lost-file alarm
    const importedBadge = imported?.querySelector('[data-state]');
    expect(importedBadge?.textContent).toBe('no file recorded');
    expect(importedBadge?.getAttribute('title')).toMatch(/FMD2 history import/);
    expect(importedBadge?.className).not.toMatch(/destructive/);

    const gone = within(list).getByText('Chapter 2').closest('[data-file-state]');
    expect(gone?.getAttribute('data-file-state')).toBe('missing');
    expect(gone?.querySelector('[data-state]')?.textContent).toBe('missing');

    // the Files section says the same
    expect(await screen.findAllByText('no file recorded')).toHaveLength(2);
  });
});

describe('manga page error state keeps its h1 (audit GAP 3)', (): void => {
  const unreachable: MockRoute = {
    method: 'POST',
    match: (url): boolean => url.pathname === '/api/info',
    respond: (): { status: number; body: object } => ({
      status: 502,
      body: {
        error: {
          code: 'upstream_error',
          message: 'proxy unreachable (HTTP 127.0.0.1:3625): connect ECONNREFUSED',
          details: { cause: 'proxy' },
        },
      },
    }),
  };

  it('names the title it was opened with, as the one h1 and the tab title', async (): Promise<void> => {
    const { fetch } = mockFetch([favorites, unreachable]);
    renderWithProviders(<MangaPage route={parseHash(hash('One Piece'))} />, { fetch });

    await screen.findByRole('alert');
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['One Piece']);
    expect(document.title).toBe('One Piece · FMD Web');
  });

  it('falls back to "Manga" when it was opened without a title', async (): Promise<void> => {
    const { fetch } = mockFetch([favorites, unreachable]);
    renderWithProviders(<MangaPage route={parseHash(hash())} />, { fetch });

    await screen.findByRole('alert');
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Manga']);
    expect(document.title).toBe('Manga · FMD Web');
  });
});

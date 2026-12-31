// @vitest-environment jsdom
/**
 * Post-1.0 sweep (story 79): phone-width residuals that jsdom can pin by
 * the classes that decide them (jsdom has no layout engine; the
 * measured repros are in reports/1.0/validated/mobile-a11y.validated.md
 * and evidence/pr-66.review.md).
 *
 * - PR #66 review: a long file name in Import list made the dialog
 *   scroll sideways at 320–390 px (the button never truncated).
 * - PR #66 review: the confirm dialogs' own `max-w-sm` overrode the base
 *   `max-w-[calc(100%-2rem)]`, so they ran edge to edge at 320/360.
 * - DSK-07: the ledger-only hint now names a Library deletion.
 * - MA-04: the manga page's Save-to row overflowed 320 px by 18 px (the
 *   label kept its content width, so the input could not shrink).
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { ImportFavoritesDialog } from '../src/components/favorites/ImportFavoritesDialog';
import { DeleteFavoriteDialog } from '../src/components/favorites/DeleteFavoriteDialog';
import { EnqueueOptions } from '../src/components/manga/EnqueueOptions';
import { autoCleanup, mockFetch, renderWithProviders } from './helpers';
import { favoriteFixture } from './fixtures';
import { LEDGER_ONLY_HINT } from '../src/components/library/FileStateBadge';

autoCleanup();

describe('dialogs and rows at phone width', (): void => {
  it('Import list: a long file name truncates inside the dialog instead of widening it', async (): Promise<void> => {
    const { fetch } = mockFetch([]);
    renderWithProviders(<ImportFavoritesDialog open onClose={(): void => {}} modules={[]} onImported={(): void => {}} />, { fetch });
    const name = 'favorites-export-with-a-long-file-name.json';
    fireEvent.change(await screen.findByTestId('import-file-input'), {
      target: { files: [new File(['[]'], name, { type: 'application/json' })] },
    });
    const button = await screen.findByTestId('import-choose-file');
    expect(button).toHaveClass('max-w-full', 'min-w-0');
    expect(button).toHaveAttribute('title', name);
    const label = [...button.querySelectorAll('span')].find((span): boolean => span.textContent === name);
    expect(label).toHaveClass('truncate');
  });

  it('a confirm dialog keeps the 16 px phone margin (no bare max-w-sm override)', async (): Promise<void> => {
    const { fetch } = mockFetch([]);
    renderWithProviders(<DeleteFavoriteDialog favorite={favoriteFixture()} onClose={(): void => {}} />, { fetch });
    const dialog = await screen.findByTestId('delete-favorite-dialog');
    expect(dialog).toHaveClass('max-w-[calc(100%-2rem)]', 'sm:max-w-sm');
    expect(dialog).not.toHaveClass('max-w-sm');
  });

  it('MA-04: the Save-to label may shrink to the row, so its input never pushes past 320 px', (): void => {
    renderWithProviders(
      <EnqueueOptions moduleId="m" url="https://ex.org/m" extras={{ paused: false, saveTo: '' }} onExtrasChange={(): void => {}} />,
    );
    const label = screen.getByLabelText('Save to directory').closest('label');
    expect(label).toHaveClass('min-w-0', 'max-w-full');
  });
});

// 1.0 battery DSK-07: after "Delete file…" the chapter reads "no file
// recorded", and the hover text listed every cause but that one.
describe('the ledger-only hint', (): void => {
  it('names a file deleted from the Library among its causes', (): void => {
    expect(LEDGER_ONLY_HINT).toMatch(/deleted from the Library/);
  });
});

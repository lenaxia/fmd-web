// @vitest-environment jsdom
/**
 * [correctness-sweep] Save-to copy: a save-to is a folder RELATIVE TO the
 * library root (the server refuses absolute or escaping values and
 * resolves the rest under library/). Both save-to inputs used to show
 * `library/<site>/<manga>` as the placeholder — a layout the server does
 * not use (the default is library/<manga>) that also read as if the
 * value should start with library/.
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SaveToDialog } from '../src/components/favorites/SaveToDialog';
import { DEFAULT_ENQUEUE_EXTRAS, EnqueueOptions } from '../src/components/manga/EnqueueOptions';
import { autoCleanup, mockFetch, renderWithProviders } from './helpers';
import { favoriteFixture } from './fixtures';

autoCleanup();

describe('save-to inputs say the value is relative to the library root', (): void => {
  it('favorite Change save-to dialog: placeholder and help text', (): void => {
    renderWithProviders(
      <SaveToDialog open favorite={favoriteFixture()} onClose={(): void => undefined} />,
      { fetch: mockFetch([]).fetch },
    );
    const input = screen.getByTestId('saveto-input');
    expect(input.getAttribute('placeholder')).toMatch(/^relative to library\//);
    expect(input.getAttribute('placeholder')).not.toContain('<site>');
    const help = screen.getByTestId('saveto-dialog').textContent ?? '';
    expect(help).toContain('relative to the library root (library/)');
    expect(help).toContain('library/<manga>');
  });

  it('manga page Save to input: placeholder and tooltip', (): void => {
    render(
      <EnqueueOptions
        moduleId="m"
        url="https://ex.org/manga/1"
        extras={DEFAULT_ENQUEUE_EXTRAS}
        onExtrasChange={(): void => undefined}
      />,
    );
    const input = screen.getByLabelText('Save to directory');
    expect(input.getAttribute('placeholder')).toMatch(/^relative to library\//);
    expect(input.getAttribute('placeholder')).not.toContain('<site>');
    expect(input.getAttribute('title')).toContain('relative to the library root (library/)');
  });
});

describe('v0.5.0 audit GAP 8: a refused save-to shows the server\'s reason, not the body name', (): void => {
  it('absolute path → the dialog alert carries the saveTo rule from details.issues', async (): Promise<void> => {
    const reason = 'saveTo must be a folder RELATIVE to the library root that stays inside it (no absolute path, no escaping "..")';
    const { fetch } = mockFetch([
      {
        method: 'PUT',
        match: (url): boolean => url.pathname.startsWith('/api/favorites/'),
        respond: () => ({
          status: 400,
          body: {
            error: {
              code: 'validation_error',
              message: 'invalid favorite update body',
              details: { issues: [{ path: 'saveTo', code: 'custom', message: reason }] },
            },
          },
        }),
      },
    ]);
    renderWithProviders(<SaveToDialog open favorite={favoriteFixture()} onClose={(): void => undefined} />, { fetch });
    await userEvent.clear(screen.getByTestId('saveto-input'));
    await userEvent.type(screen.getByTestId('saveto-input'), '/etc');
    await userEvent.click(screen.getByTestId('saveto-save'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(reason);
    expect(alert.textContent).not.toContain('invalid favorite update body');
  });
});

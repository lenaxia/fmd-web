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

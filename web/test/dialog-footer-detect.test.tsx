// @vitest-environment jsdom
/**
 * Post-1.0 P3 follow-ups from the v1.0.0-rc3 pre-tag audit (GAPs 1-2).
 *
 * 1. DialogContent lifts its DialogFooter out of the scrolling body
 *    (story 80), but it found the footer only among its DIRECT children.
 *    A footer inside a fragment, or a conditional that renders a
 *    fragment, silently went back to scrolling inside the body, under
 *    which content could again rest. Fragments are flattened now, and a
 *    footer from a custom component (which cannot be lifted) is reported
 *    in dev instead of failing silently.
 * 2. The Import list file name truncates; the full name must still be
 *    available (title tooltip; accessible name = full text).
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../src/components/ui/dialog';
import { Button } from '../src/components/ui/button';
import { ImportFavoritesDialog } from '../src/components/favorites/ImportFavoritesDialog';
import { autoCleanup, mockFetch, renderWithProviders } from './helpers';

autoCleanup();

afterEach((): void => {
  vi.restoreAllMocks();
});

function Header(): ReactElement {
  return (
    <DialogHeader>
      <DialogTitle>Title</DialogTitle>
      <DialogDescription>Description</DialogDescription>
    </DialogHeader>
  );
}

/** The footer is a direct child of Content, a sibling after the body. */
function expectFooterOutsideBody(): void {
  const content = screen.getByRole('dialog');
  const body = content.querySelector('[data-slot="dialog-body"]');
  const footer = content.querySelector('[data-slot="dialog-footer"]');
  expect(body).not.toBeNull();
  expect(footer).not.toBeNull();
  expect(body?.contains(footer ?? null)).toBe(false);
  expect(footer?.parentElement).toBe(content);
  expect(body?.nextElementSibling).toBe(footer);
  expect(within(footer as HTMLElement).getByRole('button', { name: 'Save' })).toBeInTheDocument();
  // The body knows it has a footer below it (its bottom padding shrinks).
  expect(body?.className).toContain('pb-4');
}

describe('DialogContent footer detection', (): void => {
  it('lifts a direct-child footer out of the body (baseline)', (): void => {
    render(
      <Dialog open>
        <DialogContent>
          <Header />
          <p>Body</p>
          <DialogFooter>
            <Button>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>,
    );
    expectFooterOutsideBody();
  });

  it('lifts a fragment-wrapped footer out of the body', (): void => {
    render(
      <Dialog open>
        <DialogContent>
          <Header />
          <>
            <p>Body</p>
            <DialogFooter>
              <Button>Save</Button>
            </DialogFooter>
          </>
        </DialogContent>
      </Dialog>,
    );
    expectFooterOutsideBody();
    // The rest of the fragment stays in the body, in order.
    const body = screen.getByRole('dialog').querySelector('[data-slot="dialog-body"]');
    expect(within(body as HTMLElement).getByText('Body')).toBeInTheDocument();
  });

  it('lifts a footer nested in fragments inside a conditional', (): void => {
    const ready = true as boolean;
    render(
      <Dialog open>
        <DialogContent>
          <Header />
          {ready ? (
            <>
              <p>Ready</p>
              <>
                <DialogFooter>
                  <Button>Save</Button>
                </DialogFooter>
              </>
            </>
          ) : (
            <p>Loading</p>
          )}
        </DialogContent>
      </Dialog>,
    );
    expectFooterOutsideBody();
  });

  it('lifts a conditionally rendered footer (&&) and omits it when false', async (): Promise<void> => {
    function Toggle(props: { readonly show: boolean }): ReactElement {
      return (
        <Dialog open>
          <DialogContent>
            <Header />
            <p>Body</p>
            {props.show && (
              <DialogFooter>
                <Button>Save</Button>
              </DialogFooter>
            )}
          </DialogContent>
        </Dialog>
      );
    }
    const { rerender } = render(<Toggle show={false} />);
    expect(screen.getByRole('dialog').querySelector('[data-slot="dialog-footer"]')).toBeNull();
    rerender(<Toggle show />);
    expectFooterOutsideBody();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  });

  it('reports (dev) a footer a custom component renders inside the body', (): void => {
    const error = vi.spyOn(console, 'error').mockImplementation((): void => undefined);
    function WrappedFooter(): ReactElement {
      return (
        <DialogFooter>
          <Button>Save</Button>
        </DialogFooter>
      );
    }
    render(
      <Dialog open>
        <DialogContent>
          <Header />
          <WrappedFooter />
        </DialogContent>
      </Dialog>,
    );
    expect(
      error.mock.calls.some((call): boolean =>
        String(call[0]).includes('DialogFooter rendered inside the scrolling body'),
      ),
    ).toBe(true);
  });

  it('does not report a correctly placed footer', (): void => {
    const error = vi.spyOn(console, 'error');
    render(
      <Dialog open>
        <DialogContent>
          <Header />
          <>
            <DialogFooter>
              <Button>Save</Button>
            </DialogFooter>
          </>
        </DialogContent>
      </Dialog>,
    );
    expect(
      error.mock.calls.some((call): boolean =>
        String(call[0]).includes('DialogFooter rendered inside the scrolling body'),
      ),
    ).toBe(false);
  });
});

describe('Import list: the truncated file name', (): void => {
  it('exposes the full file name as a tooltip and as the accessible name', async (): Promise<void> => {
    const { fetch } = mockFetch([]);
    renderWithProviders(
      <ImportFavoritesDialog open onClose={(): void => undefined} modules={[]} onImported={(): void => undefined} />,
      { fetch },
    );
    const choose = screen.getByTestId('import-choose-file');
    expect(choose).not.toHaveAttribute('title');

    const longName =
      'favorites-export-from-the-old-desktop-install-with-a-very-long-file-name-that-never-wraps-2026-12-31.json';
    const file = new File(['[]'], longName, { type: 'application/json' });
    await userEvent.upload(screen.getByTestId('import-file-input'), file);

    expect(choose).toHaveAttribute('title', longName);
    expect(screen.getByRole('button', { name: longName })).toBe(choose);
  });
});

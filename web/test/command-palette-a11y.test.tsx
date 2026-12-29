// @vitest-environment jsdom
/**
 * P2-4 (mobile/API dry run, story 55): the command palette and focus.
 *
 * - axe `aria-valid-attr-value` (critical, WCAG 4.1.2): the palette
 *   input's `aria-activedescendant` named an id no element carried, so
 *   screen readers announced no active option. Whatever the query does
 *   to the item list, the attribute must point at a rendered option.
 * - WCAG 2.4.3: closing the palette — or a dialog opened from a row
 *   menu (Transfer, Unfollow) — with Esc left focus on <body>; it must
 *   return to the control that opened it (for a menu item: the menu's
 *   trigger, the item itself is gone).
 */
import { useState, type ReactElement } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CommandPalette } from '../src/components/palette/CommandPalette';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../src/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../src/components/ui/dropdown-menu';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { moduleFixture } from './fixtures';

autoCleanup();

beforeAll((): void => {
  // cmdk scrolls the selected option into view; jsdom has no layout.
  Element.prototype.scrollIntoView ??= (): void => undefined;
});

const modules = [
  moduleFixture({ id: '1'.repeat(32), name: 'One Comic', category: 'Indonesian', enabled: false }),
  moduleFixture({ id: '2'.repeat(32), name: 'OnePunch Reader', category: 'English' }),
  moduleFixture({ id: '3'.repeat(32), name: 'MangaKatana', category: 'English' }),
  moduleFixture({ id: '4'.repeat(32), name: 'Komik One', category: 'Indonesian' }),
];

const routes: MockRoute[] = [
  {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/modules',
    respond: (): { body: object } => ({ body: { modules, count: modules.length } }),
  },
  {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/favorites',
    respond: (): { body: object } => ({ body: { favorites: [] } }),
  },
];

function Harness(): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={(): void => setOpen(true)}>
        Open command palette
      </button>
      <CommandPalette open={open} onOpenChange={setOpen} />
    </>
  );
}

function expectActiveDescendantRendered(): void {
  const input = screen.getByTestId('palette-input');
  const id = input.getAttribute('aria-activedescendant');
  if (id === null || id === '') {
    return;
  }
  const target = document.getElementById(id);
  expect(target, `aria-activedescendant="${id}" names no element`).not.toBeNull();
  expect(target?.getAttribute('role')).toBe('option');
}

describe('command palette ARIA + focus (P2-4)', () => {
  it('aria-activedescendant always names a rendered option while the query reshapes the list', async () => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<Harness />, { fetch });
    await userEvent.click(screen.getByRole('button', { name: 'Open command palette' }));
    await screen.findByTestId('palette-input');
    await waitFor(expectActiveDescendantRendered);
    for (const text of ['o', 'n', 'e']) {
      await userEvent.type(screen.getByTestId('palette-input'), text);
      await waitFor(expectActiveDescendantRendered);
    }
    await userEvent.clear(screen.getByTestId('palette-input'));
    await waitFor(expectActiveDescendantRendered);
    await userEvent.type(screen.getByTestId('palette-input'), 'zzzz-no-match');
    await waitFor(expectActiveDescendantRendered);
  });

  it('Esc closes the palette and puts focus back on the control that opened it', async () => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<Harness />, { fetch });
    const opener = screen.getByRole('button', { name: 'Open command palette' });
    await userEvent.click(opener);
    await screen.findByTestId('palette-input');
    await userEvent.keyboard('{Escape}');
    await waitFor((): void => {
      expect(screen.queryByTestId('palette-input')).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(opener);
  });

  it('a dialog opened from a row menu item returns focus to the menu trigger on Esc', async () => {
    function RowMenu(): ReactElement {
      const [dialog, setDialog] = useState(false);
      return (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger aria-label="Row actions">⋯</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={(): void => setDialog(true)}>Transfer site…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Dialog open={dialog} onOpenChange={setDialog}>
            <DialogContent>
              <DialogTitle>Transfer</DialogTitle>
              <DialogDescription>Pick a site.</DialogDescription>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    renderWithProviders(<RowMenu />);
    const trigger = screen.getByRole('button', { name: 'Row actions' });
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Transfer site…' }));
    await screen.findByRole('dialog');
    await userEvent.keyboard('{Escape}');
    await waitFor((): void => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    await waitFor((): void => {
      expect(document.activeElement).toBe(trigger);
    });
  });
});

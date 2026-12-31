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
import { TargetSitePicker } from '../src/components/favorites/TargetSitePicker';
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

// Story 77 (MA-01): cmdk puts the reference on the listbox too.
function expectActiveDescendantRendered(): void {
  const selected = document.querySelector('[cmdk-item][aria-selected="true"]');
  for (const testId of ['palette-input', 'palette-list']) {
    const id = screen.getByTestId(testId).getAttribute('aria-activedescendant');
    if (id === null || id === '') {
      expect(selected, `${testId}: no aria-activedescendant while an option is selected`).toBeNull();
      continue;
    }
    const target = document.getElementById(id);
    expect(target, `${testId}: aria-activedescendant="${id}" names no element`).not.toBeNull();
    expect(target?.getAttribute('role')).toBe('option');
    expect(target, `${testId}: aria-activedescendant names the selected option`).toBe(selected);
  }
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
    for (const key of ['{ArrowDown}', '{ArrowDown}', '{ArrowUp}']) {
      await userEvent.keyboard(key);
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

/**
 * Story 71 (axe aria-required-children, critical): a cmdk list is a
 * role="listbox", so its "no results" text must not live inside it. The
 * Transfer site picker is the cmdk list a user can actually empty.
 */
describe('cmdk empty state sits outside the listbox (story 71)', () => {
  it('the Transfer site picker announces "no site matches" from a live region after the listbox', async () => {
    renderWithProviders(
      <TargetSitePicker modules={modules} excludeModuleId={undefined} value="" onChange={(): void => undefined} />,
    );
    await userEvent.type(screen.getByTestId('transfer-target-search'), 'zzzz-no-such-site');
    const message = await screen.findByText('No site matches “zzzz-no-such-site”.');
    const listbox = screen.getByRole('listbox');
    expect(listbox.contains(message)).toBe(false);
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    const status = message.closest('[role="status"]');
    expect(status).not.toBeNull();
    // After the listbox, inside the same cmdk root (the empty state reads cmdk's filtered count).
    expect(listbox.compareDocumentPosition(status as Element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(status?.closest('[cmdk-root]')).toBe(listbox.closest('[cmdk-root]'));
    await userEvent.clear(screen.getByTestId('transfer-target-search'));
    await waitFor((): void => {
      expect(screen.queryByText(/No site matches/)).not.toBeInTheDocument();
    });
    expect(screen.getAllByRole('option').length).toBeGreaterThan(0);
  });

  it('the palette keeps the same structure: the listbox never owns the empty message', async () => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<Harness />, { fetch });
    await userEvent.click(screen.getByRole('button', { name: 'Open command palette' }));
    const listbox = await screen.findByTestId('palette-list');
    expect(listbox.querySelector('[cmdk-empty]')).toBeNull();
    expect(listbox.parentElement?.querySelector(':scope > [role="status"]')).not.toBeNull();
  });
});

// 1.0 battery MA-10: CommandDialog rendered its sr-only header OUTSIDE
// the dialog content, so a title + description sat in the page, outside
// every landmark, while the palette was closed (axe best-practice
// `region` in 95/149 scans).
describe('the closed palette leaves nothing in the page', (): void => {
  it('mounts its sr-only title only with the dialog', async (): Promise<void> => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<Harness />, { fetch });
    expect(document.querySelector('[data-slot="dialog-header"]')).toBeNull();
    expect(screen.queryByText('Command palette')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Open command palette' }));
    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(dialog.querySelector('[data-slot="dialog-header"]')).not.toBeNull();
  });
});

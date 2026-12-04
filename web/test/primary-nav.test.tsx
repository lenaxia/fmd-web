// @vitest-environment jsdom
/**
 * Primary destination pin (I4 — tsk-surging-deckhand-recants): the
 * nav mirrors the workflows. SIX primary destinations and no silent
 * seventh/eighth tab — the bottom bar, the desktop tab row and the
 * command palette agree on ONE set (W1–W8 stay one hop deep; library
 * is the Downloads destination's segment, manga the detail route).
 *
 * Importing App.tsx also fires the shell's module-level invariants
 * (NAV_TABS ≤ 6, nav ⊂ ROUTE_NAMES, secondary routes declared) — the
 * import itself is part of the pin.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { BOTTOM_NAV_DESTINATIONS, NAV_TABS } from '../src/App';
import { NAV_ITEMS } from '../src/components/palette/CommandPalette';
import { BottomTabNav } from '../src/components/patterns/BottomTabNav';
import { DownloadsViewTabs } from '../src/components/downloads/DownloadsViewTabs';
import { ROUTE_NAMES } from '../src/router';
import { autoCleanup, renderWithProviders } from './helpers';

autoCleanup();

/** The one product set (I4 decision: Library folded under Downloads). */
const EXPECTED: readonly string[] = ['inbox', 'browse', 'favorites', 'downloads', 'attention', 'settings'];

describe('I4: the primary nav mirrors the workflows (≤6 destinations)', (): void => {
  it('NAV_TABS carries exactly the six canonical destinations, in product order', (): void => {
    expect(NAV_TABS.length).toBeLessThanOrEqual(6);
    expect(NAV_TABS.map((tab): string => tab.name)).toEqual(EXPECTED);
  });

  it('the command palette Navigate group is the SAME destination set as the shell tabs', (): void => {
    expect(NAV_ITEMS.map((item): string => item.name)).toEqual(NAV_TABS.map((tab): string => tab.name));
  });

  it('every route stays reachable: the only non-nav routes are the declared secondary surfaces (manga detail, library segment)', (): void => {
    const navRoutes = NAV_TABS.map((tab): string => tab.name);
    expect(ROUTE_NAMES.filter((name): boolean => !navRoutes.includes(name))).toEqual(['manga', 'library']);
  });

  it('the bottom tab bar renders the six destinations against the same routes', (): void => {
    renderWithProviders(<BottomTabNav destinations={BOTTOM_NAV_DESTINATIONS} current="downloads" />);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(6);
    expect(links.map((a): string => a.getAttribute('href') ?? '')).toEqual(
      EXPECTED.map((name): string => `#/${name}`),
    );
    // The library is NOT a bottom destination — it is the Downloads
    // destination's segment (W6 one hop deep).
    expect(screen.queryByTestId('bottom-nav-library')).toBeNull();
  });

  it('the Downloads destination segment links Queue and Library (W5/W6 one hop, deep links stable)', (): void => {
    renderWithProviders(<DownloadsViewTabs view="queue" />);
    expect(screen.getByTestId('downloads-tab-queue')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('downloads-tab-queue')).toHaveAttribute('href', '#/downloads');
    expect(screen.getByTestId('downloads-tab-library')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('downloads-tab-library')).toHaveAttribute('href', '#/library');
  });

  it('the Library segment is the active view on the library route', (): void => {
    renderWithProviders(<DownloadsViewTabs view="library" />);
    expect(screen.getByTestId('downloads-tab-library')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('downloads-tab-queue')).not.toHaveAttribute('aria-current');
  });
});

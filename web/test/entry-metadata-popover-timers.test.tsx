// @vitest-environment jsdom
/**
 * EntryMetadataPopover hover-card timers (story 39): a row click is a
 * pointer-enter AND a focus, so Radix HoverCard's onOpen ran twice and
 * stored only the second open-delay timer id. The first timer was then
 * cleared by nothing — not by the pointer-leave, not by the unmount —
 * so the card opened after the pointer had left, and in the suite it
 * fired after web/test/all-sites-search.test.tsx's jsdom teardown
 * ("ReferenceError: window is not defined", hover-card.tsx:77). One
 * pending open per hover/focus stretch keeps exactly one timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EntryMetadataPopover, type EntryMetadata } from '../src/components/catalog/EntryMetadataPopover';

const ENTRY: EntryMetadata = {
  link: '/m/one',
  title: 'Hover Row',
  alttitles: '',
  authors: 'Someone',
  artists: '',
  genres: '',
  status: '',
  summary: '',
};

function renderRow(): HTMLElement {
  render(
    <EntryMetadataPopover entry={ENTRY}>
      <button type="button">Hover Row</button>
    </EntryMetadataPopover>,
  );
  return screen.getByRole('button', { name: 'Hover Row' });
}

describe('EntryMetadataPopover — one open-delay timer per hover/focus stretch', (): void => {
  beforeEach((): void => {
    vi.useFakeTimers();
  });

  afterEach((): void => {
    cleanup();
    vi.useRealTimers();
  });

  it('pointer-enter + focus (a click), then leave + blur: the card never opens afterwards', (): void => {
    const row = renderRow();
    fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    fireEvent.focus(row);
    fireEvent.pointerLeave(row, { pointerType: 'mouse' });
    fireEvent.blur(row);
    act((): void => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByTestId('entry-metadata')).toBeNull();
  });

  it('unmounting mid-delay leaves no timer behind (nothing fires after teardown)', (): void => {
    const row = renderRow();
    fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    fireEvent.focus(row);
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a plain hover still opens the card after the delay, and keyboard focus alone does too', (): void => {
    const row = renderRow();
    fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    act((): void => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByTestId('entry-metadata')).toBeTruthy();
    fireEvent.pointerLeave(row, { pointerType: 'mouse' });
    act((): void => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByTestId('entry-metadata')).toBeNull();

    fireEvent.focus(row);
    act((): void => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByTestId('entry-metadata')).toBeTruthy();
  });
});

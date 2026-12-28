// @vitest-environment jsdom
/**
 * HoverCard open-timer leak (the all-sites-search.test.tsx CI flake).
 *
 * Radix's HoverCard (@radix-ui/react-hover-card 1.2.x) starts a fresh
 * open timer on every trigger pointerenter AND focus without clearing
 * the pending one, so a click on a hovered row (pointerenter, then
 * focus) orphans the first timer: pointerleave/blur and the unmount
 * cleanup only clear the latest one. The orphan fires anyway: the card
 * opens after the pointer left, and in CI it fired after the jsdom
 * teardown (`ReferenceError: window is not defined`, hover-card.tsx:77).
 * The vendored wrapper (src/components/ui/hover-card.tsx) forwards one
 * open request per approach. Fake timers make every case deterministic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../src/components/ui/hover-card';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

function Card(props: { readonly open?: boolean; readonly onOpenChange?: (open: boolean) => void }): React.ReactElement {
  return (
    <HoverCard
      openDelay={200}
      closeDelay={100}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.onOpenChange !== undefined ? { onOpenChange: props.onOpenChange } : {})}
    >
      <HoverCardTrigger asChild>
        <button type="button">Row</button>
      </HoverCardTrigger>
      <HoverCardContent data-testid="card">Details</HoverCardContent>
    </HoverCard>
  );
}

const advance = (ms: number): void => {
  act((): void => {
    vi.advanceTimersByTime(ms);
  });
};

describe('HoverCard: one open timer per approach (no orphaned Radix timer)', (): void => {
  beforeEach((): void => {
    vi.useFakeTimers();
  });
  afterEach((): void => {
    cleanup();
    vi.useRealTimers();
  });

  it('hover + click-focus, then leave + blur: the card never opens afterwards', (): void => {
    render(<Card />);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerEnter(row);
    fireEvent.focus(row);
    fireEvent.pointerLeave(row);
    fireEvent.blur(row);
    advance(1000);
    // Before the fix the orphaned pointerenter timer opened it at 200 ms.
    expect(screen.queryByTestId('card')).toBeNull();
  });

  it('no open request fires after unmount (the post-teardown timer of the CI flake)', (): void => {
    const onOpenChange = vi.fn();
    const view = render(<Card open={false} onOpenChange={onOpenChange} />);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerEnter(row);
    fireEvent.focus(row);
    view.unmount();
    advance(1000);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('still opens on hover after the delay, closes on leave, and re-opens on the next hover', (): void => {
    render(<Card />);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.pointerEnter(row);
    advance(150);
    expect(screen.queryByTestId('card')).toBeNull();
    advance(100);
    expect(screen.getByTestId('card')).toBeTruthy();
    fireEvent.pointerLeave(row);
    advance(500);
    expect(screen.queryByTestId('card')).toBeNull();
    fireEvent.pointerEnter(row);
    advance(250);
    expect(screen.getByTestId('card')).toBeTruthy();
  });

  it('keyboard focus alone opens it; hover + focus opens it once', (): void => {
    const onOpenChange = vi.fn();
    render(<Card onOpenChange={onOpenChange} />);
    const row = screen.getByRole('button', { name: 'Row' });
    fireEvent.focus(row);
    advance(250);
    expect(screen.getByTestId('card')).toBeTruthy();
    fireEvent.blur(row);
    advance(500);
    expect(screen.queryByTestId('card')).toBeNull();
    onOpenChange.mockClear();
    fireEvent.pointerEnter(row);
    fireEvent.focus(row);
    advance(250);
    expect(screen.getByTestId('card')).toBeTruthy();
    expect(onOpenChange.mock.calls).toEqual([[true]]);
  });
});

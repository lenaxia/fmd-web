/**
 * BottomTabNav (design system shell pattern, R3 mobile parity): the
 * fixed thumb-reach tab bar the app shell mounts BELOW md (768px) —
 * the top tab nav keeps the >=md surface, and BOTH render the exact
 * same destinations (identical routes on mobile and desktop; layout
 * adapts, capability does not).
 *
 * Pattern contract: icon + label each, every target >= the 44px touch
 * token, and the bar respects the notched-device home-indicator inset
 * via the safe-area token — the shell pads the content flow by the
 * same band so nothing scrolls under the bar unreachable. The grid is
 * COUNT-AWARE (one column per destination, 5–8): a hardcoded
 * grid-cols-5 silently wrapped the 6th+ tab onto a second row — the
 * latent mobile defect the inbox story (7 destinations) fixed.
 */
import type { ReactElement, ReactNode } from 'react';
import { cn } from 'cn';

/** One destination: route name (hash `#/name`), label, icon. */
export interface BottomTabDestination {
  readonly name: string;
  readonly label: string;
  readonly icon: ReactNode;
}

/**
 * R5 arrival: per-destination nav badge (keyed by destination name) —
 * the Downloads tab's live queue count and/or completion dot.
 */
export interface BottomTabBadge {
  readonly count?: number;
  readonly dot?: boolean;
  /** What the count counts, for the tab's accessible name ('active' default). */
  readonly noun?: string;
}

/** Tailwind needs literal class names — the count → grid map (5–8). */
const GRID_COLUMNS: Readonly<Record<number, string>> = {
  5: 'grid-cols-5',
  6: 'grid-cols-6',
  7: 'grid-cols-7',
  8: 'grid-cols-8',
};

export function BottomTabNav(props: {
  readonly destinations: readonly BottomTabDestination[];
  readonly current: string;
  /** R5 arrival: optional per-destination badge (e.g. downloads queue). */
  readonly badges?: Readonly<Record<string, BottomTabBadge | undefined>>;
}): ReactElement {
  const columns = GRID_COLUMNS[props.destinations.length] ?? 'grid-cols-8';
  return (
    <nav
      aria-label="Primary"
      data-testid="bottom-nav"
      className="fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 backdrop-blur-sm md:hidden"
    >
      <div className={cn('mx-auto grid w-full max-w-page pb-[var(--spacing-safe-bottom)]', columns)}>
        {props.destinations.map(
          (destination): ReactElement => {
            const badge = props.badges?.[destination.name];
            const showCount = badge !== undefined && (badge.count ?? 0) > 0;
            const showDot = badge?.dot === true;
            return (
              <a
                key={destination.name}
                href={`#/${destination.name}`}
                data-testid={`bottom-nav-${destination.name}`}
                aria-current={props.current === destination.name ? 'page' : undefined}
                className={cn(
                  // Story 56: the label owns the whole column (px-0,
                  // tight tracking) — "Downloads" was truncated to
                  // "Downlo…" at 360 and 390 px; below 380 px the label
                  // steps down to 10 px so the full word always fits.
                  'flex min-h-touch-target min-w-0 flex-col items-center justify-center gap-0.5 px-0 py-1.5',
                  'text-[11px] font-medium tracking-tight text-muted-foreground transition-colors max-[379px]:text-[10px]',
                  'aria-[current=page]:text-primary',
                )}
              >
                <span aria-hidden="true" className="relative [&_svg]:size-5">
                  {destination.icon}
                  {showCount ? (
                    <span
                      data-testid={`bottom-nav-${destination.name}-badge`}
                      className="absolute -top-1.5 -right-2 inline-flex min-w-4 items-center justify-center rounded-full bg-primary px-1 py-px text-[11px] leading-none font-semibold text-primary-foreground"
                    >
                      {(badge?.count ?? 0) > 99 ? '99+' : String(badge?.count ?? 0)}
                    </span>
                  ) : null}
                  {showDot && !showCount ? (
                    <span
                      data-testid={`bottom-nav-${destination.name}-dot`}
                      aria-hidden="true"
                      className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-primary"
                    />
                  ) : null}
                </span>
                <span className="max-w-full truncate" data-testid="bottom-nav-label">{destination.label}</span>
                {/* The count rides the name as hidden text AFTER the
                 * visible label (WCAG 2.5.3 label-in-name), not as an
                 * aria-label that would replace it. */}
                {showCount ? (
                  <span className="sr-only">{` (${String(badge?.count ?? 0)} ${badge?.noun ?? 'active'})`}</span>
                ) : null}
              </a>
            );
          },
        )}
      </div>
    </nav>
  );
}

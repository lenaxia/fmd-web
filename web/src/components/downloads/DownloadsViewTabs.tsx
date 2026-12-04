/**
 * DownloadsViewTabs (I4 consolidation A — tsk-surging-deckhand-recants):
 * the ONE Downloads destination's segmented view control — the pipe's
 * two oversight surfaces as segments, what is moving (Queue, #/downloads)
 * and what landed (Library, #/library). Library stops being a primary
 * nav destination and becomes this segment: W6 stays one hop deep
 * (Downloads tab → Library segment) with `#/library` deep links
 * unchanged.
 *
 * Same shape as the Inbox's ViewTabs (the in-repo precedent for a
 * destination carrying segmented views): plain links so the URL stays
 * the truth — every view shareable, reloadable and back-navigable, no
 * component state to drift; every target on the touch token.
 */
import type { ReactElement } from 'react';
import { Clock, LibraryBig } from 'lucide-react';
import { routeToHash, type RouteName } from '../../router';
import { cn } from 'cn';

export type DownloadsView = 'queue' | 'library';

const VIEWS: readonly {
  readonly view: DownloadsView;
  readonly route: RouteName;
  readonly label: string;
}[] = [
  { view: 'queue', route: 'downloads', label: 'Queue' },
  { view: 'library', route: 'library', label: 'Library' },
];

export function DownloadsViewTabs(props: { readonly view: DownloadsView }): ReactElement {
  return (
    <nav aria-label="Downloads view" className="flex w-fit gap-1 rounded-lg border border-border bg-surface p-1">
      {VIEWS.map((tab): ReactElement => {
        const active = props.view === tab.view;
        return (
          <a
            key={tab.view}
            href={routeToHash(tab.route)}
            data-testid={`downloads-tab-${tab.view}`}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'inline-flex min-h-touch-target items-center gap-1.5 rounded-md px-3 text-sm font-medium',
              'text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground',
              active && 'bg-surface text-foreground',
            )}
          >
            {tab.view === 'queue' ? (
              <Clock aria-hidden="true" className="size-4" />
            ) : (
              <LibraryBig aria-hidden="true" className="size-4" />
            )}
            {tab.label}
          </a>
        );
      })}
    </nav>
  );
}

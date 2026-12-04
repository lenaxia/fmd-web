/**
 * InstallCatalogsHandoff (UX-WORKFLOWS R1): the ONE action that ends
 * the exclusion dead end — 'Install site catalogs' links DIRECTLY to
 * the canonical site-management surface filtered to installable
 * sites (Settings → Websites, catalog=missing), carrying the current
 * hash as `from` so a completed install returns the user to their
 * search with the site now participating (R5).
 *
 * Rendered by every surface that reports exclusion: the search
 * excluded chips row, the no-results empty states, and (via
 * siteManagementQuery) the scope selector's 'manage sites' affordance
 * is its unfiltered sibling.
 */
import type { ReactElement } from 'react';
import { ArrowDownToLine } from 'lucide-react';
import { navigate } from '../../router';
import { siteManagementQuery } from '../../state/site-management';
import { Button } from '@/components/ui/button';
import { cn } from 'cn';

export function installCatalogsHandoffQuery(): Record<string, string> {
  // The origin is captured at CLICK time (never render time) so the
  // return lands on the live search URL, query included.
  return siteManagementQuery({ catalog: 'missing', from: globalThis.location.hash });
}

export function InstallCatalogsHandoff(props: {
  readonly variant?: 'outline' | 'ghost' | 'default';
  readonly className?: string;
  readonly label?: string;
}): ReactElement {
  return (
    <Button
      type="button"
      variant={props.variant ?? 'outline'}
      size="sm"
      className={cn('gap-1.5 max-md:min-h-touch-target', props.className)}
      aria-label="Install site catalogs: open the sites that can be installed"
      data-testid="install-catalogs-handoff"
      onClick={(): void => {
        navigate('settings', installCatalogsHandoffQuery());
      }}
    >
      <ArrowDownToLine aria-hidden="true" />
      {props.label ?? 'Install site catalogs'}
    </Button>
  );
}

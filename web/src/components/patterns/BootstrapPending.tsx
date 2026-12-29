/**
 * Bootstrap-aware search empty state (ux-desktop D-10): during the D20
 * first-run bootstrap the catalogs a search reads are still being
 * installed, so "No entries" is a false negative. While /readyz says
 * the server is NOT ready, the search surfaces show this state instead
 * ("still setting up"), and the moment readiness flips the whole query
 * cache is invalidated so the visible search re-runs on its own — the
 * user never has to retype or reload.
 *
 * Only an explicit `ready: false` from the server counts as pending: an
 * unreachable or unknown /readyz is not a bootstrap (the ordinary
 * error/empty states own that case).
 */
import { useEffect, useRef, type ReactElement } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Hourglass } from 'lucide-react';
import { useBootstrapStatus } from '../../api/hooks';

export interface BootstrapPending {
  readonly pending: boolean;
  /** The server's stage, in user words ('' when unknown). */
  readonly stage: string;
}

/** The readyz stage (`bootstrap: catalogs…`) in user words. */
export function bootstrapStageText(reason: string | undefined): string {
  const stage: string = reason ?? '';
  if (/catalog/i.test(stage)) {
    // A restart (`startup: catalogs…`) installs no starter (story 43).
    return stage.startsWith('startup') ? 'checking the installed catalogs' : 'setting up the starter catalogs';
  }
  if (/module/i.test(stage)) {
    return 'fetching the list of sites';
  }
  return '';
}

export function useBootstrapPending(): BootstrapPending {
  const status = useBootstrapStatus();
  const queryClient = useQueryClient();
  const pending: boolean = status.data?.ready === false;
  const sawPending = useRef(false);
  useEffect((): void => {
    if (pending) {
      sawPending.current = true;
      return;
    }
    if (sawPending.current && status.data?.ready === true) {
      sawPending.current = false;
      // every catalog-backed query (search, union, browse, the site
      // registry) was answered against a half-installed instance
      void queryClient.invalidateQueries({
        predicate: (query): boolean => query.queryKey[0] !== 'readyz',
      });
    }
  }, [pending, status.data?.ready, queryClient]);
  return { pending, stage: bootstrapStageText(status.data?.reason) };
}

/** The empty state a search shows while the first-run setup runs. */
export function BootstrapPendingEmpty(props: { readonly stage: string }): ReactElement {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="search-bootstrap-pending"
      className="flex flex-col items-center gap-2 rounded-lg border border-border bg-surface px-6 py-10 text-center"
    >
      <Hourglass aria-hidden="true" className="size-8 text-muted-foreground" />
      <h3 className="text-base font-semibold">Still setting up</h3>
      <p className="max-w-md text-sm text-muted-foreground">
        First-run setup is {props.stage !== '' ? props.stage : 'still running'}, so there is nothing to
        search yet. Results appear here on their own as soon as it finishes.
      </p>
    </div>
  );
}

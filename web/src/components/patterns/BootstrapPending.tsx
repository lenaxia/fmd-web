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
  /**
   * A restart or upgrade, not the data dir's first run: the server's
   * /readyz reason starts with `startup` (story 43; only a first run's
   * reasons start with `bootstrap`) — the same signal the banner uses.
   */
  readonly restart: boolean;
}

/** Is this /readyz reason a restart's (`startup…`), not a first run's? */
export function isRestartReason(reason: string | undefined): boolean {
  return (reason ?? '').startsWith('startup');
}

/**
 * The readyz stage (`bootstrap: catalogs…`) in user words. Only the
 * stage word right after the prefix counts, so a retry's "last failure:
 * catalog …" tail never renames the module stage; a failure or cancel
 * reason has no stage word and reads as ''.
 */
export function bootstrapStageText(reason: string | undefined): string {
  const match = /^(bootstrap|startup): (\w+)/.exec(reason ?? '');
  const restart = match?.[1] === 'startup';
  const word: string = match?.[2] ?? '';
  if (/^catalog/i.test(word)) {
    // A restart installs no starter catalog (story 43).
    return restart ? 'checking the installed catalogs' : 'setting up the starter catalogs';
  }
  if (/^module/i.test(word)) {
    return restart ? 'checking the installed sites' : 'fetching the list of sites';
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
  return {
    pending,
    stage: bootstrapStageText(status.data?.reason),
    restart: isRestartReason(status.data?.reason),
  };
}

/** The empty state a search shows while the server is not ready yet
 * (the first-run setup, or a restart's startup). */
export function BootstrapPendingEmpty(props: { readonly stage: string; readonly restart: boolean }): ReactElement {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="search-bootstrap-pending"
      className="flex flex-col items-center gap-2 rounded-lg border border-border bg-surface px-6 py-10 text-center"
    >
      <Hourglass aria-hidden="true" className="size-8 text-muted-foreground" />
      <h3 className="text-base font-semibold">Still setting up</h3>
      {props.restart ? (
        <p className="max-w-md text-sm text-muted-foreground">
          The server is starting up{props.stage !== '' ? ` (${props.stage})` : ''}, so there is nothing to
          search yet. Results appear here on their own as soon as it is ready.
        </p>
      ) : (
        <p className="max-w-md text-sm text-muted-foreground">
          First-run setup is {props.stage !== '' ? props.stage : 'still running'}, so there is nothing to
          search yet. Results appear here on their own as soon as it finishes.
        </p>
      )}
    </div>
  );
}

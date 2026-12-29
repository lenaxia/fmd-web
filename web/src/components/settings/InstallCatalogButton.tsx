/**
 * InstallCatalogButton (UX-WORKFLOWS R4 + R6): the ONE row-level 'Install
 * catalog' action rendered on every surface that reports a site's
 * catalog state — the Settings registry, the Browse site picker, the
 * scope selector's specific list, the onboarding installer. Same
 * machinery everywhere: the existing per-site POST /api/sync/catalog/:id
 * behind the ONE install progress experience (install-progress.tsx —
 * R6): the same "Installing the <site> site catalog…" opener, the same
 * WS-driven phase progress, the same terminal states on every surface.
 *
 * R5 hook: `onSettled` reports the terminal outcome so a hand-off
 * surface (settings carrying `from`) can return the user to their
 * origin once the installs settle — installing from ANY surface
 * returns you to where you were, with the site now searchable.
 *
 * Perf shape (the CheckSiteButton precedent): the mutation is ONE
 * page-level `useProvisionCatalog` on surfaces that render the whole
 * registry (~454 rows — a per-row useMutation churns a thousand
 * MutationObservers on virtualized mount/unmount) and per-button on
 * small surfaces (pickers). The core component is hooks-light
 * (useQueryClient is a context read; useRef is free) so the settings
 * registry can render it per row cheaply; the WS-phase watcher is a
 * CHILD that mounts only while this row's install is in flight (zero
 * subscription cost across a virtualized registry at rest).
 */
import { useRef, useState, type ReactElement } from 'react';
import { ArrowDownToLine, Loader2 } from 'lucide-react';
import { useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type { ModuleSummaryT, CatalogSyncOneT } from '../../api/hooks';
import { useProvisionCatalog, type ProvisionCatalogInput } from '../../api/hooks';
import type { ApiError } from '../../api/errors';
import { type ProgressToastHandle } from '@/components/patterns/ProgressToast';
import { markNoCatalog } from '../../state/no-catalog-sites';
import {
  catalogSyncOneTerminal,
  InstallProgressWatch,
  settleInstallToast,
  failInstallToast,
  startInstallToast,
} from '../catalog/install-progress';
import { Button } from '@/components/ui/button';

export type ProvisionMutation = UseMutationResult<CatalogSyncOneT, ApiError, ProvisionCatalogInput>;

/**
 * Hooks-light core: renders the action and drives the GIVEN mutation.
 * `useQueryClient` is a context read and `useRef` is free — no
 * MutationObserver is created here, so whole-registry surfaces can
 * render one per row.
 */
export function InstallCatalogCore(props: {
  readonly module: ModuleSummaryT;
  readonly provision: ProvisionMutation;
  /** Click-time report: the R5 coordinator marks the install pending. */
  readonly onStarted?: (() => void) | undefined;
  readonly onSettled?: ((outcome: 'ok' | 'failed') => void) | undefined;
  readonly className?: string | undefined;
}): ReactElement {
  const queryClient = useQueryClient();
  const toast = useRef<ProgressToastHandle | null>(null);
  // The WS-phase watcher mounts only while THIS row's install is in
  // flight (carrying the toast handle it advances).
  const [watching, setWatching] = useState<ProgressToastHandle | null>(null);
  const pending: boolean =
    props.provision.isPending && props.provision.variables?.moduleId === props.module.id;

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={props.className ?? 'h-7 max-md:min-h-touch-target'}
        disabled={pending}
        aria-label={`Install catalog for ${props.module.name}`}
        data-testid={`install-catalog-${props.module.id}`}
        onClick={(): void => {
          props.onStarted?.();
          toast.current = startInstallToast(props.module.name);
          setWatching(toast.current);
          props.provision.mutate(
            { moduleId: props.module.id },
            {
              onSuccess: (data): void => {
                // The registry join flips (catalogInstalled) so every
                // chip updates on refetch — and the ORIGIN's data goes
                // stale with it (R5): the union search's participation
                // set and the site's catalog pages are invalidated so
                // the return visit (auto or manual) sees the site
                // ANSWERING, not a 15s-fresh cache still reporting it
                // excluded.
                void queryClient.invalidateQueries({ queryKey: ['modules'] });
                void queryClient.invalidateQueries({ queryKey: ['search-all'] });
                void queryClient.invalidateQueries({ queryKey: ['catalog'] });
                if (catalogSyncOneTerminal(data.result) === 'no-catalog') {
                  markNoCatalog(props.module.id);
                }
                const outcome = settleInstallToast(toast.current, props.module.name, data.result);
                toast.current = null;
                setWatching(null);
                props.onSettled?.(outcome);
              },
              onError: (): void => {
                failInstallToast(toast.current, props.module.name);
                toast.current = null;
                setWatching(null);
                props.onSettled?.('failed');
              },
            },
          );
        }}
      >
        {pending ? (
          <Loader2 aria-hidden="true" className="animate-spin" />
        ) : (
          <ArrowDownToLine aria-hidden="true" />
        )}
        {pending ? 'Installing…' : 'Install catalog'}
      </Button>
      {watching !== null ? (
        <InstallProgressWatch
          moduleId={props.module.id}
          siteName={props.module.name}
          toast={watching}
          active
        />
      ) : null}
    </>
  );
}

/**
 * The owning wrapper for small surfaces (pickers, scope lists, the
 * onboarding installer): one mutation per BUTTON (few rows — no
 * observer pressure), the modules registry invalidated on success so
 * every chip flips.
 */
export function InstallCatalogButton(props: {
  readonly module: ModuleSummaryT;
  readonly onStarted?: (() => void) | undefined;
  readonly onSettled?: ((outcome: 'ok' | 'failed') => void) | undefined;
  readonly className?: string | undefined;
}): ReactElement {
  const provision = useProvisionCatalog();
  return (
    <InstallCatalogCore
      module={props.module}
      provision={provision}
      onStarted={props.onStarted}
      onSettled={props.onSettled}
      className={props.className}
    />
  );
}

/**
 * InstallCatalogButton (UX-WORKFLOWS R4): the ONE row-level 'Install
 * catalog' action rendered on every surface that reports a site's
 * catalog state — the Settings registry, the Browse site picker, the
 * scope selector's specific list. Same machinery everywhere: the
 * existing per-site POST /api/sync/catalog/:id behind the SAME
 * progress toast the resync action uses (R6's full unification is a
 * filed follow-up; the baseline feedback is identical wiring).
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
 * registry can render it per row cheaply.
 */
import { useRef, type ReactElement } from 'react';
import { ArrowDownToLine, Loader2 } from 'lucide-react';
import { useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type { ModuleSummaryT, CatalogSyncOneT } from '../../api/hooks';
import { useProvisionCatalog, type ProvisionCatalogInput } from '../../api/hooks';
import type { ApiError } from '../../api/errors';
import { progressToast, type ProgressToastHandle } from '@/components/patterns/ProgressToast';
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
  const pending: boolean =
    props.provision.isPending && props.provision.variables?.moduleId === props.module.id;

  return (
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
        toast.current = progressToast.start(`Installing the ${props.module.name} site catalog…`);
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
              const state: string = data.result.state;
              if (toast.current !== null) {
                progressToast.done(
                  toast.current,
                  state === 'failed'
                    ? `${props.module.name} catalog install FAILED`
                    : `${props.module.name} catalog ${state === 'updated' ? 'installed' : 'ready'}`,
                );
              }
              props.onSettled?.(state === 'failed' ? 'failed' : 'ok');
            },
            onError: (): void => {
              if (toast.current !== null) {
                progressToast.fail(toast.current, `${props.module.name} catalog install failed`);
              }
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
  );
}

/**
 * The owning wrapper for small surfaces (pickers, scope lists): one
 * mutation per BUTTON (few rows — no observer pressure), the modules
 * registry invalidated on success so every chip flips.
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

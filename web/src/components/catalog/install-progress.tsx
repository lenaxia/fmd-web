/**
 * install-progress (UX-WORKFLOWS R6): the ONE catalog-install progress
 * experience. Every surface that starts a catalog install — the shared
 * row action (`InstallCatalogCore`: the Settings registry, the Browse
 * site picker, the scope selector's specific list, the onboarding
 * installer), the Settings registry's resync sibling, and the
 * site-browse auto-provision — renders the SAME toast copy, the SAME
 * WS-driven phase progress, and the SAME terminal states from THIS
 * module. No surface carries its own install-progress copy (pinned by
 * `web/test/install-progress-gate.test.ts`, the grep gate).
 *
 * The experience, end to end:
 *
 *   start    → "Installing the <site> site catalog…" (the one opener,
 *              everywhere — the row action, the resync sibling, the
 *              auto-provision)
 *   phases   → WS `sync` frames (`catalog-sync:<moduleId>`) advance
 *              the toast through the §6.1–§6.3 phase vocabulary with a
 *              determinate bar — rendered by <InstallProgressWatch>,
 *              the single WS subscriber every consumer mounts while
 *              its install is in flight
 *   terminal → the REST resolution (POST /api/sync/catalog/:id) is the
 *              authoritative settle: "<site> catalog installed" |
 *              "<site> catalog ready" | "<site> catalog install FAILED"
 *              (the no-catalog wire taxonomy keeps its honest copy)
 *
 * The WS terminal frame and the REST outcome describe the SAME event
 * (the server publishes the frame inside the promise that produces the
 * REST response), so the toast settles from the REST resolution alone —
 * the WS stream is progress detail, never a second terminal source.
 * Cancel (the browse auto-provision's abort) dismisses the toast
 * without a verdict.
 */
import { useEffect, useRef } from 'react';
import type { CatalogSyncOutcomeT, CatalogSyncPhaseT } from '@fmd/contract';
import type { CatalogSyncOneT } from '../../api/hooks';
import { progressToast, type ProgressToastHandle } from '@/components/patterns/ProgressToast';
import { useSyncCatalogProgress, type ProvisionMachine } from '../../state/use-sync-catalog-progress';
import { catalogSyncJobId } from '../../state/ws-protocol';

/** The wire's no-catalog error prefix (FMD2-DB 404 taxonomy). */
const NO_CATALOG_ERROR_PREFIX = 'no-catalog:';

/** The one opener — identical on every surface (R6). */
export function installStartMessage(siteName: string): string {
  return `Installing the ${siteName} site catalog…`;
}

/**
 * The in-flight phase vocabulary (the contract's `CatalogSyncPhaseT`
 * also carries the `done`/`failed` TERMINAL phases — those belong to
 * the settle helpers, never to the progress text).
 */
export type InstallPhaseT = Exclude<CatalogSyncPhaseT, 'done' | 'failed'>;

/** Phase → copy (§6.1–§6.3 ordinal vocabulary, shared everywhere). */
export const INSTALL_PHASE_TEXT: Readonly<Record<InstallPhaseT, string>> = {
  checking: 'Looking for the site’s list…',
  downloading: 'Downloading the site’s list…',
  extracting: 'Unpacking the site’s list…',
  installing: 'Finishing up…',
};

/** Phase → coarse determinate measure (§6.1–§6.3 ordinal order). */
export const INSTALL_PHASE_PERCENT: Readonly<Partial<Record<InstallPhaseT, number>>> = {
  checking: 10,
  downloading: 40,
  extracting: 70,
  installing: 90,
};

/**
 * One in-flight phase update: the same `<site>: <phase>` shape on every
 * surface, with the determinate measure when the phase carries one.
 */
export function installPhaseMessage(
  siteName: string,
  phase: InstallPhaseT,
): { message: string; progress?: number | undefined } {
  const progress: number | undefined = INSTALL_PHASE_PERCENT[phase];
  return {
    message: `${siteName}: ${INSTALL_PHASE_TEXT[phase]}`,
    ...(progress !== undefined ? { progress } : {}),
  };
}

/**
 * REST outcome (POST /api/sync/catalog/:id `result`) → the terminal
 * taxonomy — the contract's own `CatalogSyncOutcome` vocabulary, with
 * the no-catalog error prefix mapped onto its wire-mates.
 */
export function catalogSyncOneTerminal(result: CatalogSyncOneT['result']): CatalogSyncOutcomeT {
  if (result.state !== 'failed') return result.state;
  return result.error !== undefined && result.error.startsWith(NO_CATALOG_ERROR_PREFIX)
    ? 'no-catalog'
    : 'failed';
}

/** Terminal copy — the same settle text on every surface (R6). */
export function installTerminalMessage(siteName: string, terminal: CatalogSyncOutcomeT): string {
  switch (terminal) {
    case 'updated':
      return `${siteName} catalog installed`;
    case 'unchanged':
      return `${siteName} catalog ready`;
    case 'no-catalog':
      return `${siteName}: no list is available for this site yet. Paste a title’s URL to open it.`;
    default:
      return `${siteName} catalog install FAILED`;
  }
}

/** The request itself failed (network/5xx — no wire verdict arrived). */
export function installRequestFailedMessage(siteName: string): string {
  return `${siteName} catalog install failed`;
}

// ── the toast lifecycle (one helper per transition, shared) ─────────

/** Open the loading toast — the R6 opener. */
export function startInstallToast(siteName: string): ProgressToastHandle {
  return progressToast.start(installStartMessage(siteName));
}

/**
 * Settle from the REST outcome: done for the wire's success taxonomy
 * (installed/ready), fail for its failure taxonomy (FAILED/no-catalog).
 * A null handle means the toast was already withdrawn (cancel/unmount)
 * — the settle is a no-op, never a second verdict. Returns the R5
 * settle report for the caller's coordinator.
 */
export function settleInstallToast(
  handle: ProgressToastHandle | null,
  siteName: string,
  result: CatalogSyncOneT['result'],
): 'ok' | 'failed' {
  const terminal: CatalogSyncOutcomeT = catalogSyncOneTerminal(result);
  if (handle !== null) {
    if (terminal === 'updated' || terminal === 'unchanged') {
      progressToast.done(handle, installTerminalMessage(siteName, terminal));
    } else {
      progressToast.fail(handle, installTerminalMessage(siteName, terminal));
    }
  }
  return terminal === 'updated' || terminal === 'unchanged' ? 'ok' : 'failed';
}

/** Settle from a failed REQUEST (no wire verdict arrived). */
export function failInstallToast(handle: ProgressToastHandle | null, siteName: string): void {
  if (handle !== null) {
    progressToast.fail(handle, installRequestFailedMessage(siteName));
  }
}

/** Withdraw the toast without a verdict (the cancel path). */
export function dismissInstallToast(handle: ProgressToastHandle | null): void {
  if (handle !== null) {
    progressToast.dismiss(handle);
  }
}

/**
 * <InstallProgressWatch> — the ONE WS subscriber that renders the
 * install's phase progress: mounts while its surface's install is in
 * flight (per-row buttons mount it on click; the auto-provision mounts
 * it while preparing), subscribes to the job's `sync` frames, and
 * advances the GIVEN toast through the shared phase copy. It never
 * resolves terminals — the REST resolution owns the settle — and its
 * unmount never dismisses the toast (the toast lives in sonner's
 * global space; the REST closure settles it even if this watcher's row
 * scrolled out of a virtualized list mid-install).
 *
 * A surface that ALREADY subscribes to the job's frames for its own
 * view state (the site-browse auto-provision: the panel machine) can
 * pass `machine` — the watcher then mirrors THAT machine through the
 * same shared effect instead of opening a second socket.
 */
export function InstallProgressWatch(props: {
  readonly moduleId: string;
  readonly siteName: string;
  readonly toast: ProgressToastHandle | null;
  /** Mount-and-subscribe switch (defaults true — the row actions). */
  readonly active?: boolean;
  /** Externally-owned machine (the auto-provision's page-level feed). */
  readonly machine?: ProvisionMachine;
}): null {
  const progress = useSyncCatalogProgress({
    jobId: catalogSyncJobId(props.moduleId),
    enabled: (props.active ?? true) && props.machine === undefined,
  });
  const machine: ProvisionMachine = props.machine ?? progress.machine;
  // Dedup on phase identity: the machine object changes per frame, the
  // toast only needs one body per distinct phase.
  const lastPhase = useRef<CatalogSyncPhaseT | null>(null);
  const siteNameRef = useRef(props.siteName);
  siteNameRef.current = props.siteName;
  const toastRef = useRef(props.toast);
  toastRef.current = props.toast;

  useEffect((): void => {
    // Only in-flight phases update the toast; terminal states are the
    // REST resolution's job (the settle helpers above).
    if (
      machine.state !== 'installing' ||
      machine.phase === 'done' ||
      machine.phase === 'failed' ||
      machine.phase === lastPhase.current
    ) {
      return;
    }
    lastPhase.current = machine.phase;
    if (toastRef.current === null) {
      return;
    }
    const { message, progress: percent } = installPhaseMessage(siteNameRef.current, machine.phase);
    progressToast.update(toastRef.current, message, percent);
  }, [machine]);

  return null;
}

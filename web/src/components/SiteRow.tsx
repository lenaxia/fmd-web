/**
 * SiteRow (UX-WORKFLOWS R3 — the ONE shared site row): every surface
 * that lists sites renders its rows through this component — the
 * Browse site picker, the scope selector's specific list and the
 * Settings → Websites registry (the canonical site-management
 * surface). The IDENTITY BLOCK is identical everywhere: site NAME
 * (primary identity — hex module ids ride the URL, never the UI),
 * category · host, the SAME chips (CatalogStateChip for catalog
 * state, AvailabilityChip for last-check reachability, capability
 * badges, known-broken), and — R4 — the row-level 'Install catalog'
 * action wherever the catalog is not installed: any surface that
 * reports a site's catalog state carries its remedy on the row.
 *
 * Surface composition is slots, never copies: `leading` (the Settings
 * enable checkbox), `trailing` (the Settings resync/check/configure
 * controls), `onPick` (picker/browse surfaces make the identity block
 * the row button — one big touch target), the preferred star (surfaces
 * offering the allowlist affordance). A known-broken module (D3 flags)
 * is disabled with its reason surfaced; an unreachable last check
 * dims the row as a HINT, never a gate.
 */
import type { ReactElement, MouseEventHandler } from 'react';
import type { UseMutationResult } from '@tanstack/react-query';
import { Star } from 'lucide-react';
import type { ModuleSummaryT } from '../api/hooks';
import type { CatalogSyncOneT } from '../api/hooks';
import type { ProvisionCatalogInput } from '../api/hooks';
import type { ApiError } from '../api/errors';
import { availabilityTitle, AvailabilityChip } from './AvailabilityChip';
import { CapabilityBadges } from './CapabilityBadges';
import { CatalogStateChip } from './CatalogStateChip';
import { categoryLabel } from '../state/module-facets';
import { InstallCatalogButton, InstallCatalogCore } from './settings/InstallCatalogButton';
import { cn } from 'cn';
import { DIMMED } from '@/components/patterns/dim';
import { useNoCatalogSites } from '../state/no-catalog-sites';

export function siteRowDisabledReason(module: ModuleSummaryT): string | undefined {
  if (module.capabilities.known_broken_flags.length === 0) return undefined;
  return (
    `Known broken upstream (${module.capabilities.known_broken_flags.join(', ')}); ` +
    'the site adapter fails against the live site until an upstream fix lands.'
  );
}

/** Dead-site discovery: an unreachable — or (story 25) anti-bot
 * blocked — LAST CHECK dims the row as a HINT (never a gate, never
 * hidden — the row stays fully clickable; the site may be back, or the
 * bypass may be configured). The chip + tooltip explain which. */
export function siteRowUnavailable(module: ModuleSummaryT): boolean {
  return module.availability.status === 'unreachable' || module.availability.status === 'blocked';
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export function SiteRow(props: {
  module: ModuleSummaryT;
  /**
   * Picker/browse surfaces: the identity block becomes the row button
   * (pick = open this site's list).
   */
  onPick?: (module: ModuleSummaryT) => void;
  /**
   * [fuzzy-javelin-pearls] Preferred-sites star: present when the
   * embedding surface offers the allowlist affordance.
   */
  isPreferred?: boolean;
  /** Pending mutation → the star disables (one decision in flight). */
  onTogglePreferred?: (module: ModuleSummaryT) => void;
  /** R4: rendered wherever the catalog is not installed. Terminal
   * outcome reports to the surface's R5 return-to-origin coordinator. */
  onInstallSettled?: ((outcome: 'ok' | 'failed') => void) | undefined;
  /** Click-time report (the R5 coordinator's pending mark). */
  onInstallStart?: (() => void) | undefined;
  /** Page-level install mutation (perf: the Settings registry — the
   * CheckSiteButton precedent, keyed per-row by variables). */
  installProvision?: UseMutationResult<CatalogSyncOneT, ApiError, ProvisionCatalogInput> | undefined;
  /** Leading control slot (Settings: the enable checkbox). */
  leading?: ReactElement | undefined;
  /** Trailing actions slot (Settings: resync / check / configure). */
  trailing?: ReactElement | undefined;
  /** Mirror-count annotation for name-deduped lists (R3, ×N). */
  mirrors?: number | undefined;
  /** Replaces the catalog chip (story 56: the first-run starters show
   * real reachability, not the catalog-only 'ready'). */
  stateChip?: ReactElement | undefined;
}): ReactElement {
  const { module } = props;
  const brokenReason = siteRowDisabledReason(module);
  const disabled = brokenReason !== undefined;
  const unavailable = !disabled && siteRowUnavailable(module);
  const unavailableTitle = unavailable ? availabilityTitle(module.availability) : undefined;
  const host = safeHost(module.rootURL);
  const installable: boolean = !module.catalogInstalled && !disabled;
  const noCatalog: boolean = useNoCatalogSites().has(module.id);
  const onClick: MouseEventHandler<HTMLButtonElement> | undefined =
    props.onPick !== undefined
      ? (): void => {
          props.onPick?.(module);
        }
      : undefined;

  const identity = (
    <span className="flex w-full flex-col items-start gap-1">
      <span className="flex w-full flex-wrap items-center gap-2">
        {props.leading}
        <span className="site-name min-w-0 flex-1 truncate text-sm font-medium">{module.name}</span>
        {props.mirrors !== undefined && props.mirrors > 1 ? (
          <span
            className="shrink-0 text-xs text-muted-foreground"
            title={`${String(props.mirrors)} mirror sites share this name`}
          >
            ×{String(props.mirrors)}
          </span>
        ) : null}
        {props.stateChip ?? <CatalogStateChip module={module} />}
        <AvailabilityChip
          availability={module.availability}
          testId={`availability-${module.id}`}
        />
      </span>
      <span className="site-meta text-xs text-muted-foreground">
        {categoryLabel(module.category)}
        {host !== '' ? ` · ${host}` : ''}
      </span>
      <CapabilityBadges module={module} />
    </span>
  );

  const install: ReactElement | null =
    installable && noCatalog ? (
      <span
        className="flex shrink-0 items-center py-2 pr-2 text-xs text-muted-foreground"
        data-testid={`no-catalog-hint-${module.id}`}
      >
        No published list — open titles by URL
      </span>
    ) : installable ? (
      <span className="flex shrink-0 items-center py-2 pr-1">
        {props.installProvision !== undefined ? (
          <InstallCatalogCore
            module={module}
            provision={props.installProvision}
            onStarted={props.onInstallStart}
            onSettled={props.onInstallSettled}
          />
        ) : (
          <InstallCatalogButton
            module={module}
            onStarted={props.onInstallStart}
            onSettled={props.onInstallSettled}
          />
        )}
      </span>
    ) : null;
  const preferredToggle: ReactElement | null =
    props.onTogglePreferred !== undefined ? (
      <button
        type="button"
        onClick={(): void => {
          props.onTogglePreferred?.(module);
        }}
        disabled={disabled}
        title={
          props.isPreferred === true
            ? `Remove ${module.name} from preferred sites`
            : `Add ${module.name} to preferred sites (searches prefer it)`
        }
        aria-label={
          props.isPreferred === true
            ? `${module.name}: remove from preferred sites`
            : `${module.name}: add to preferred sites`
        }
        aria-pressed={props.isPreferred === true}
        data-testid={`prefer-toggle-${module.id}`}
        className={cn(
          'flex min-h-11 w-11 shrink-0 items-center justify-center rounded-md',
          'transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
          props.isPreferred === true ? 'text-preferred' : 'text-muted-foreground',
        )}
      >
        <Star
          aria-hidden="true"
          className={cn('size-4', props.isPreferred === true ? 'fill-current' : '')}
        />
      </button>
    ) : null;

  return (
    <div
      data-site-id={module.id}
      data-unavailable={unavailable ? 'true' : undefined}
      data-preferred={props.isPreferred === true ? 'true' : undefined}
      data-catalog={module.catalogInstalled ? 'installed' : 'missing'}
      className={cn(
        // [R6 en-passant, perf-mobile @390] flex-wrap + the identity's
        // min-width floor: the trailing action cluster (resync/check/
        // configure — or install + star) can no longer squeeze the
        // identity to width 0 (the w:0 site-name defect the mobile
        // perf gate caught). At fit widths NOTHING wraps — desktop
        // layout is byte-identical; only overflowing rows wrap the
        // cluster below the identity.
        'site-row flex w-full flex-wrap items-stretch gap-1',
        // Dimmed by COLOR, never opacity (patterns/dim.ts): the name goes
        // muted, the badges keep full contrast. The dashed rule marks the
        // row as dimmed beyond color alone.
        disabled || unavailable ? cn(DIMMED, 'site-row-dimmed rounded-md border border-dashed') : '',
        unavailable ? 'site-row-unavailable' : '',
      )}
    >
      {props.onPick !== undefined ? (
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          title={brokenReason ?? unavailableTitle}
          className={cn(
            'flex min-w-[10rem] flex-1 flex-col items-start gap-1 rounded-md px-3 py-2 text-left',
            'transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
            disabled ? 'cursor-not-allowed' : 'cursor-pointer',
          )}
        >
          {identity}
          {/* Name from content (WCAG 2.5.3 label-in-name: an aria-label
           * that dropped the chips' visible text failed axe). The state
           * the chips cannot say rides as hidden text after it. */}
          {disabled || unavailable ? (
            <span className="sr-only">
              {disabled
                ? ' (unavailable: known broken upstream)'
                : module.availability.status === 'blocked'
                  ? ' (blocked by an anti-bot challenge at last check — picking it still works)'
                  : ' (last check failed — the site may be back, picking it still works)'}
            </span>
          ) : null}
        </button>
      ) : (
        <div className="flex min-w-[10rem] flex-1 flex-col items-start gap-1 px-3 py-2 text-left">
          {identity}
        </div>
      )}
      {preferredToggle !== null ? (
        // v1.0.0-rc1 audit GAP 1: Install and the star wrap as ONE
        // cluster. As separate flex items, a 390 px row fitted the
        // identity + Install and pushed the star onto a line of its own,
        // a 44 x 16 px target (min-h-11 keeps it 44 px tall regardless).
        <span className="flex shrink-0 items-stretch gap-1">
          {install}
          {props.trailing}
          {preferredToggle}
        </span>
      ) : (
        <>
          {install}
          {props.trailing}
        </>
      )}
    </div>
  );
}

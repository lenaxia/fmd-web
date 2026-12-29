/**
 * UnionSearchChips — the all-sites search meta rows (FMD2 parity:
 * every union row carries its website; sites that could not answer are
 * named, never silently dropped):
 *
 * - FACET chips: per-site result counts. Clicking one routes into that
 *   site's browse context with the current query (site-scoped search).
 * - WARNING chips: catalogs that failed — the typed partial state from
 *   GET /api/search (a broken site yields the rest of the union).
 * - EXCLUDED chips: enabled sites without an installed catalog — the
 *   union is over INSTALLED catalogs only (FMD2 unions installed DBs).
 *
 * [sought-keystone] SCALE COLLAPSE (both warning and excluded rows):
 * the live 454-module registry ships ~350 catalog-less mirror modules
 * (MangaPark ×15, XBatCat ×8 …), so per-site chips stop being a hint
 * and become a wall. At MORE than SUMMARY_CHIP_THRESHOLD unique site
 * NAMES the row collapses to ONE summary chip (icon + count, the full
 * explanation as its title) plus a keyboard-reachable disclosure
 * listing the full set deduped by name — mirror module ids collapse to
 * one entry with the mirror count annotated. At or below the threshold
 * today's per-site chips render unchanged (the small list is exactly
 * the scannable hint it was designed to be).
 *
 * [cozy-piano-verifies] I2 — NO DEAD END (the owner-reported v0.4.1
 * pain): the excluded row always carries its REMEDY as an action — the
 * 'Install site catalogs' hand-off (R1) linking directly to the
 * canonical site-management surface filtered to installable sites,
 * with the current hash riding as `from` (R5: installing returns the
 * user to this search, the site then searchable). Per-site chips in
 * the small list link the same way, pre-searched to the site's name.
 */
import { useId, useState, type ReactElement, type ReactNode } from 'react';
import { AlertTriangle, ChevronDown, FolderX } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { ExcludedSiteT, SearchFacetT, SiteSearchFailureT } from '../../api/hooks';
import { navigate } from '../../router';
import { siteManagementQuery } from '../../state/site-management';
import { InstallCatalogsHandoff } from './InstallCatalogsHandoff';

/**
 * Unique-site-NAME count at which the per-site chip row collapses to
 * the summary chip + disclosure. Names, not module ids — fifteen
 * MangaPark mirrors are one entry, not fifteen.
 */
export const SUMMARY_CHIP_THRESHOLD = 10;

/** One site-name group (mirror module ids sharing a name collapse here). */
interface NameGroup<T> {
  readonly name: string;
  /** How many modules (mirror ids) share this name. */
  readonly count: number;
  /** The first-seen member (e.g. a mirror group's representative error). */
  readonly first: T;
}

/** Group union-report rows by site NAME, first-seen order preserved. */
function groupBySiteName<T extends { readonly siteName: string }>(items: readonly T[]): readonly NameGroup<T>[] {
  const byName = new Map<string, { count: number; first: T }>();
  for (const item of items) {
    const bucket = byName.get(item.siteName);
    if (bucket === undefined) {
      byName.set(item.siteName, { count: 1, first: item });
    } else {
      bucket.count += 1;
    }
  }
  return [...byName.entries()].map(([name, grouped]): NameGroup<T> => ({ name, ...grouped }));
}

/**
 * The disclosure half of the collapsed row: a native-button toggle
 * (keyboard-reachable, aria-expanded/aria-controls — the app's
 * filters-toggle idiom) and the full list rendered only while open,
 * height-capped and scrollable so even a 300-name set stays one panel
 * on mobile instead of a page-length wall.
 */
function SummaryDisclosure(props: {
  readonly listId: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly toggleLabel: string;
  readonly listLabel: string;
  readonly testId: string;
  readonly rows: readonly ReactNode[];
}): ReactElement {
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="shrink-0 rounded-full px-2 font-medium"
        aria-expanded={props.expanded}
        aria-controls={props.listId}
        data-testid={`${props.testId}-toggle`}
        onClick={(): void => {
          props.onToggle();
        }}
      >
        <ChevronDown
          aria-hidden="true"
          className={props.expanded ? 'size-3 rotate-180 transition-transform' : 'size-3 transition-transform'}
        />
        {props.expanded ? 'Hide' : props.toggleLabel}
      </Button>
      {props.expanded ? (
        <div
          id={props.listId}
          role="list"
          aria-label={props.listLabel}
          data-testid={`${props.testId}-list`}
          className="mt-1.5 max-h-64 w-full overflow-y-auto rounded-md border bg-popover p-2 text-popover-foreground"
        >
          {props.rows.map((row, index): ReactElement => (
            <div key={index} role="listitem" className="flex items-baseline justify-between gap-2 px-1 py-0.5">
              {row}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** The excluded row's tooltip (unchanged per-chip explanation). */
const EXCLUDED_EXPLANATION =
  "The all-sites search uses each site's installed local catalog; a site without one is skipped, not fetched from the site. Install its catalog to make it searchable.";

export function FacetChips(props: {
  facets: readonly SearchFacetT[];
  onPickSite: (siteId: string) => void;
}): ReactElement | null {
  if (props.facets.length === 0) {
    return null;
  }
  return (
    // Story 56 (first screen): on phones the per-site chips are ONE
    // swipeable row, never a wall of wrapped rows above the results.
    <div
      className="mb-2 flex flex-wrap items-center gap-1.5 max-md:-mx-4 max-md:flex-nowrap max-md:overflow-x-auto max-md:px-4"
      aria-label="Per-site result counts"
      data-testid="search-facets"
    >
      {props.facets.map((facet): ReactElement => (
        <Button
          key={facet.siteId}
          type="button"
          variant="outline"
          size="sm"
          className="facet-chip h-6 max-md:min-h-touch-target rounded-full px-2 text-xs"
          title={`Search only ${facet.siteName}`}
          onClick={(): void => {
            props.onPickSite(facet.siteId);
          }}
        >
          {facet.siteName}
          {facet.count !== undefined ? (
            <span className="ml-1 text-muted-foreground">{facet.count}</span>
          ) : null}
        </Button>
      ))}
    </div>
  );
}

export function UnionWarningChips(props: {
  warnings: readonly SiteSearchFailureT[];
}): ReactElement | null {
  // Hooks before the empty early-return (rules of hooks — the empty
  // list renders null on later renders too).
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (props.warnings.length === 0) {
    return null;
  }
  const groups = groupBySiteName(props.warnings);
  if (groups.length <= SUMMARY_CHIP_THRESHOLD) {
    return (
      <div
        className="mb-2 flex flex-wrap items-center gap-1.5"
        aria-label="Sites that failed to answer"
        data-testid="search-warnings"
      >
        {props.warnings.map((warning): ReactElement => (
          <Badge
            key={warning.siteId}
            variant="destructive"
            className="warning-chip gap-1"
            title={warning.error}
          >
            <AlertTriangle aria-hidden="true" className="size-3" />
            {warning.siteName} didn’t answer
          </Badge>
        ))}
      </div>
    );
  }
  return (
    <div
      className="mb-2 flex flex-wrap items-center gap-1.5"
      aria-label="Sites that failed to answer"
      data-testid="search-warnings"
    >
      <Badge
        variant="destructive"
        className="warning-chip min-w-0 shrink gap-1"
        title="Their installed catalogs failed to answer; every site that could answer is still shown."
      >
        <AlertTriangle aria-hidden="true" className="size-3 shrink-0" />
        <span className="truncate">
          {String(groups.length)} sites didn’t answer — results below are the sites that could
        </span>
      </Badge>
      <SummaryDisclosure
        listId={listId}
        expanded={expanded}
        onToggle={(): void => {
          setExpanded((open): boolean => !open);
        }}
        toggleLabel="Show all"
        listLabel="Sites that failed to answer"
        testId="search-warnings"
        rows={groups.map(
          (group): ReactNode => (
            <>
              <span className="min-w-0 truncate">{group.name}</span>
              {group.count > 1 ? (
                <span className="shrink-0 text-muted-foreground">×{String(group.count)}</span>
              ) : null}
              <span className="shrink-0 truncate text-muted-foreground" title={group.first.error}>
                {group.first.error}
              </span>
            </>
          ),
        )}
      />
    </div>
  );
}

export function UnionExcludedChips(props: {
  excluded: readonly ExcludedSiteT[];
}): ReactElement | null {
  // Hooks before the empty early-return (rules of hooks — the empty
  // list renders null on later renders too).
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (props.excluded.length === 0) {
    return null;
  }
  const groups = groupBySiteName(props.excluded);
  if (groups.length <= SUMMARY_CHIP_THRESHOLD) {
    return (
      <div
        className="mb-2 flex min-w-0 flex-wrap items-center gap-1.5"
        aria-label="Sites excluded from the all-sites search"
        data-testid="search-excluded"
      >
        {props.excluded.map((site): ReactElement => (
          <Button
            key={site.siteId}
            type="button"
            variant="outline"
            size="sm"
            className="excluded-chip h-6 max-md:min-h-touch-target gap-1 rounded-full px-2 text-xs"
            title={`${EXCLUDED_EXPLANATION} Opens the install view searched to this site.`}
            onClick={(): void => {
              // The per-site chip IS the remedy link: the install view
              // filtered to installable sites, pre-searched to the
              // site's name, origin riding as `from`.
              navigate('settings', {
                ...siteManagementQuery({
                  catalog: 'missing',
                  from: globalThis.location.hash,
                }),
                q: site.siteName,
              });
            }}
          >
            <FolderX aria-hidden="true" className="size-3" />
            {site.siteName}: no catalog installed
          </Button>
        ))}
        <InstallCatalogsHandoff className="h-6 rounded-full px-2 text-xs" />
      </div>
    );
  }
  // Collapse mode: one summary chip that keeps the transparency (the
  // explanation stays as the tooltip) — and the row's REMEDY rides
  // beside it as the labeled action (R1: 'Install site catalogs'). The
  // full name-deduped set sits behind the disclosure; the row
  // truncates rather than wrapping on mobile.
  return (
    <div
      className="mb-2 flex min-w-0 flex-wrap items-center gap-1.5"
      aria-label="Sites excluded from the all-sites search"
      data-testid="search-excluded"
    >
      <Badge
        variant="secondary"
        className="excluded-chip min-w-0 shrink gap-1"
        title={EXCLUDED_EXPLANATION}
      >
        <FolderX aria-hidden="true" className="size-3 shrink-0" />
        <span className="truncate">
          {String(groups.length)} sites skipped — no local catalog installed
        </span>
      </Badge>
      <InstallCatalogsHandoff className="h-6 rounded-full px-2 text-xs" />
      <SummaryDisclosure
        listId={listId}
        expanded={expanded}
        onToggle={(): void => {
          setExpanded((open): boolean => !open);
        }}
        toggleLabel="Show all"
        listLabel="Skipped sites without an installed catalog"
        testId="search-excluded"
        rows={groups.map(
          (group): ReactNode => (
            <>
              <span className="min-w-0 truncate">{group.name}</span>
              {group.count > 1 ? (
                <span
                  className="shrink-0 text-muted-foreground"
                  title={`${String(group.count)} mirror sites share this name`}
                >
                  ×{String(group.count)}
                </span>
              ) : null}
            </>
          ),
        )}
      />
    </div>
  );
}

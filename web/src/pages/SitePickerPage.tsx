/**
 * SitePickerPage (site-first browse, FMD2 parity): the Browse default
 * state — a searchable, category-grouped list of ENABLED site modules
 * BY NAME (cbSelectManga parity, frmMain.pas:6186; the hex module id
 * rides the URL, never the UI). The category facet filter
 * (SiteFilterChips — the Options→Websites language groupings,
 * frmMain.pas:6400-6470) narrows the list and is URL-synced via
 * `?cats=<csv>` ('All' default, multi-select, AND-composed with the
 * search box). Each row carries the capability badges + the
 * catalog-state chip (`catalogInstalled` join); picking a site routes
 * to `browse?site=<id>` where an installed catalog opens instantly,
 * a missing one provisions automatically, and a catalog-less site
 * opens from the site itself — one behavior, no mode vocabulary.
 *
 * Composed ONLY from design-system patterns: PageHeader + FilterBar +
 * SiteFilterChips + ListPanel (virtualized above the threshold — the
 * 454-site registry scrolls at 60fps) + EntryRow rows. Group headers
 * are plain list items in the same virtualized list.
 */
import { useMemo, useState, type FormEvent, type ReactElement } from 'react';
import { Settings2 } from 'lucide-react';
import type { ModuleSummaryT } from '../api/hooks';
import { useModules, usePreferredSites, useSetPreferredSites } from '../api/hooks';
import { SiteRow } from '@/components/SiteRow';
import { OpenByUrlInput } from '@/components/catalog/OpenByUrlInput';
import { EmptyState } from '@/components/patterns/EmptyState';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';
import { FilterBar } from '@/components/patterns/FilterBar';
import { ListPanel } from '@/components/patterns/ListPanel';
import { PageHeader } from '@/components/patterns/PageHeader';
import { SiteFilterChips, type CategoryFacet } from '@/components/patterns/SiteFilterChips';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { navigate, type Route } from '../router';
import { useRoute } from '../state/use-route';
import { dedupeModulesByName, siteManagementQuery, type SiteNameGroup } from '../state/site-management';
import { categoryLabel, compareCategoryLabels } from '../state/module-facets';

/** One flattened list item: a category group header or a site row. */
type PickerItem =
  | { readonly kind: 'header'; readonly category: string; readonly count: number }
  | { readonly kind: 'site'; readonly group: SiteNameGroup };

function matchSite(module: ModuleSummaryT, needle: string): boolean {
  if (needle === '') return true;
  return (
    module.name.toLowerCase().includes(needle) ||
    categoryLabel(module.category).toLowerCase().includes(needle) ||
    module.category.toLowerCase().includes(needle)
  );
}

/** The preferred group's pinned header label ([fuzzy-javelin-pearls]). */
export const PREFERRED_GROUP_LABEL = 'Preferred';

// ── ?cats= codec (category facet, URL-synced) ───────────────────────

/**
 * Parse `?cats=` (comma-separated) into the selected category set.
 * Unknown categories are dropped (a shared URL never filters to an
 * empty registry); empty/absent = All (the default).
 */
export function parseCatsParam(query: Record<string, string>, valid: readonly string[]): readonly string[] {
  const raw = query['cats'];
  if (raw === undefined || raw === '') return [];
  const allowed = new Set(valid);
  // Facets are keyed by display label, so a raw FMD2 id from an older
  // link (`cats=H-Sites`) maps to its label ('Adult') instead of being dropped.
  return [
    ...new Set(
      raw
        .split(',')
        .map((part): string => part.trim())
        .filter((part): boolean => part !== '')
        .map((part): string => categoryLabel(part)),
    ),
  ].filter((category): boolean => allowed.has(category));
}

/** Serialize the selection back to `?cats=` (omitted when All). */
export function serializeCats(cats: readonly string[]): Record<string, string> {
  if (cats.length === 0) return {};
  return { cats: [...cats].sort().join(',') };
}

/**
 * ENABLED modules, search+category-filtered, NAME-DEDUPED (R3 — mirror
 * ids sharing a name collapse to one row with a ×N annotation; a
 * preferred member wins the representative slot), grouped by category
 * (A→Z with Adult last — L-09, SFW first; sites A→Z) — with the PREFERRED sites floated into a pinned
 * first group in CANONICAL allowlist order ([fuzzy-javelin-pearls],
 * D1 §3: the list order is the presentation order; a dead preferred
 * site stays visible — dimmed by SiteRow's availability hint, never
 * hidden).
 */
export function buildPickerItems(
  modules: readonly ModuleSummaryT[],
  needle: string,
  cats: readonly string[] = [],
  preferredOrder: readonly string[] = [],
): readonly PickerItem[] {
  const enabled = modules.filter(
    (m): boolean =>
      m.enabled &&
      matchSite(m, needle) &&
      (cats.length === 0 || cats.includes(categoryLabel(m.category))),
  );
  const preferredSet = new Set(preferredOrder);
  const deduped: readonly SiteNameGroup[] = dedupeModulesByName(enabled, (m): boolean =>
    preferredSet.has(m.id),
  );
  const items: PickerItem[] = [];
  const preferredGroups = preferredOrder
    .map((id): SiteNameGroup | undefined => deduped.find((g): boolean => g.module.id === id))
    .filter((g): g is SiteNameGroup => g !== undefined);
  const preferredIds = new Set(preferredGroups.map((g): string => g.module.id));
  if (preferredGroups.length > 0) {
    items.push({ kind: 'header', category: PREFERRED_GROUP_LABEL, count: preferredGroups.length });
    for (const group of preferredGroups) {
      items.push({ kind: 'site', group });
    }
  }
  const rest = deduped.filter((g): boolean => !preferredIds.has(g.module.id));
  const byCategory = new Map<string, SiteNameGroup[]>();
  for (const group of rest) {
    const label = categoryLabel(group.module.category);
    const bucket = byCategory.get(label) ?? [];
    bucket.push(group);
    byCategory.set(label, bucket);
  }
  const categories = [...byCategory.keys()].sort(compareCategoryLabels);
  for (const category of categories) {
    const sites = (byCategory.get(category) ?? []).sort((a, b): number =>
      a.module.name < b.module.name ? -1 : a.module.name > b.module.name ? 1 : 0,
    );
    items.push({ kind: 'header', category, count: sites.length });
    for (const group of sites) {
      items.push({ kind: 'site', group });
    }
  }
  return items;
}

/** Category facet totals over the ENABLED registry (stable counts —
 * the facet mirrors the registry, not the current search). */
export function categoryFacets(modules: readonly ModuleSummaryT[]): readonly CategoryFacet[] {
  const counts = new Map<string, number>();
  for (const module of modules) {
    if (!module.enabled) continue;
    const label = categoryLabel(module.category);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b): number => compareCategoryLabels(a[0], b[0]))
    .map(([category, count]): CategoryFacet => ({ category, count }));
}

export function SitePickerPage(props: {
  route: Route;
  onPick: (module: ModuleSummaryT) => void;
}): ReactElement {
  // The live hash is the truth (App owns routing; this subscription
  // keeps ?cats= pure under back/forward navigation).
  const route: Route = useRoute(props.route);
  const modules = useModules();
  const preferred = usePreferredSites();
  const setPreferred = useSetPreferredSites();
  const [searchText, setSearchText] = useState('');
  const needle = searchText.trim().toLowerCase();
  // [dead-site discovery] 'Hide unavailable' is CLIENT-LOCAL view state
  // (plain useState — no URL param, no server preference machinery):
  // dimmed rows are hints, and hiding them entirely is a personal
  // per-visit choice, not shareable filter truth like ?cats=.
  const [hideUnavailable, setHideUnavailable] = useState(false);

  const registry: readonly ModuleSummaryT[] = modules.data?.modules ?? [];
  const facets = useMemo((): readonly CategoryFacet[] => categoryFacets(registry), [registry]);
  const cats = useMemo(
    (): readonly string[] => parseCatsParam(route.query, facets.map((f): string => f.category)),
    [route.query, facets],
  );

  // The toggle only narrows the LIST (facet counts keep mirroring the
  // registry — the same stance as the search box: chips never offer a
  // dead end).
  const pickable: readonly ModuleSummaryT[] = useMemo(
    (): readonly ModuleSummaryT[] =>
      hideUnavailable
        ? registry.filter((m): boolean => m.availability.status !== 'unreachable')
        : registry,
    [registry, hideUnavailable],
  );

  const items = useMemo(
    (): readonly PickerItem[] => buildPickerItems(pickable, needle, cats, preferred.data?.sites ?? []),
    [pickable, needle, cats, preferred.data],
  );

  // [fuzzy-javelin-pearls] the one-decision star: append at the END
  // of the allowlist (canonical order = insertion order; reordering
  // is a later affordance, not this story's), remove on un-star. Sent
  // as the next FULL list (the PUT replacement contract).
  const onTogglePreferred = (module: ModuleSummaryT): void => {
    const current = preferred.data?.sites ?? [];
    const next =
      current.includes(module.id) === false
        ? [...current, module.id]
        : current.filter((id): boolean => id !== module.id);
    setPreferred.mutate(next);
  };

  const onCatsChange = (next: readonly string[]): void => {
    // Discrete facet change → PUSH (back/forward restore the chips).
    // The picker PRESERVES its own address (`?sites=1`, the site-first
    // secondary mode) — only the category facet changes in the URL.
    navigate('browse', { sites: '1', ...serializeCats(next) });
  };

  const onSearchSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault(); // live filtering; submit only keeps focus stable
  };

  return (
    <section aria-label="Browse sites" className="site-picker">
      <PageHeader
        title="Browse sites"
        description="Pick a site by name; its list opens instantly when synced, or is prepared automatically when not."
      />

      <FilterBar ariaLabel="Site filters">
        <form
          className="flex flex-wrap items-center gap-2"
          aria-label="Site search"
          onSubmit={onSearchSubmit}
        >
          <label htmlFor="site-search" className="text-sm font-medium">
            Search sites
          </label>
          <Input
            id="site-search"
            name="site"
            type="search"
            className="w-64"
            placeholder="Name or category"
            value={searchText}
            onChange={(e): void => {
              setSearchText(e.target.value);
            }}
          />
          {/* [UX-AUDIT SP-2] No submit button: filtering is live per
            * keystroke (type="search" carries its own clear affordance)
            * — a no-op primary button breaks “buttons do what they
            * say”. The form stays for Enter-key focus stability. */}
        </form>
        {/* [parity-sweep] M14 — FMD2 edURL paste-and-go parity */}
        <OpenByUrlInput />
        {/* [cozy-piano-verifies] I3: this picker is a SCOPED site list —
         * it LINKS to the one canonical site-management surface
         * (Settings → Websites), never duplicates it. */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-touch-target"
          aria-label="Manage sites: open the site management surface"
          data-testid="picker-manage-sites"
          onClick={(): void => {
            navigate('settings', siteManagementQuery({ from: globalThis.location.hash }));
          }}
        >
          <Settings2 aria-hidden="true" />
          Manage sites
        </Button>
        {/* [dead-site discovery] client-local view toggle (never URL- or
          * server-persisted): hide the DIMMED unreachable rows outright.
          * Unknown renders as a normal row and is never hidden here. */}
        <label
          htmlFor="hide-unavailable"
          className="flex items-center gap-2 text-sm font-medium max-md:min-h-touch-target"
        >
          <input
            id="hide-unavailable"
            type="checkbox"
            className="size-4 accent-(--primary)"
            data-testid="hide-unavailable-toggle"
            checked={hideUnavailable}
            onChange={(e): void => {
              setHideUnavailable(e.target.checked);
            }}
          />{' '}
          Hide unavailable
        </label>
      </FilterBar>

      {modules.data !== undefined ? (
        <SiteFilterChips categories={facets} selected={cats} onChange={onCatsChange} />
      ) : null}

      {modules.isError ? <ErrorBanner error={modules.error} /> : null}
      {modules.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading sites…
        </p>
      ) : null}

      {modules.data !== undefined && modules.data.count === 0 ? (
        <EmptyState
          title="No sites registered yet"
          action={
            <Button
              type="button"
              variant="outline"
              onClick={(): void => {
                navigate('settings', {});
              }}
            >
              Open Settings
            </Button>
          }
        >
          <p>
            The first-run site sync populates this list; Settings shows its progress and has a
            manual trigger.
          </p>
        </EmptyState>
      ) : null}

      {items.length > 0 ? (
        <ListPanel
          className="site-list"
          ariaLabel="Sites by category"
          items={items}
          itemKey={(item): string =>
            item.kind === 'header' ? `header-${item.category}` : `site-${item.group.module.id}`
          }
          estimateSize={(): number => (items.length > 100 ? 52 : 48)}
          renderItem={(item): ReactElement =>
            item.kind === 'header' ? (
              <div
                role="presentation"
                className="flex items-baseline justify-between pt-3 pb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
              >
                <span className="site-category">{categoryLabel(item.category)}</span>
                <span className="font-normal normal-case">
                  {item.count === 1 ? '1 site' : `${String(item.count)} sites`}
                </span>
              </div>
            ) : (
              <SiteRow
                module={item.group.module}
                mirrors={item.group.count}
                onPick={props.onPick}
                isPreferred={(preferred.data?.sites ?? []).includes(item.group.module.id)}
                {...(setPreferred.isPending ? {} : { onTogglePreferred })}
              />
            )
          }
        />
      ) : null}

      {!modules.isPending && items.length === 0 && modules.data !== undefined && modules.data.count > 0 ? (
        <EmptyState
          title="No matching sites"
          action={
            <Button
              type="button"
              variant="outline"
              data-testid="site-picker-clear-filters"
              onClick={(): void => {
                setSearchText('');
                navigate('browse', { sites: '1' });
              }}
            >
              Clear filters
            </Button>
          }
        >
          <p>
            {cats.length > 0 && needle === ''
              ? `No sites in the selected categories (${cats.join(', ')}).`
              : cats.length > 0
                ? `No sites match “${searchText.trim()}” in the selected categories.`
                : `No sites match “${searchText.trim()}”.`}
          </p>
        </EmptyState>
      ) : null}
    </section>
  );
}

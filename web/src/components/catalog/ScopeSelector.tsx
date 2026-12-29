/**
 * ScopeSelector ([fuzzy-javelin-pearls], D1 §2 ENTER — search-with-
 * scope): the three-way scope control on the search home —
 *
 *   All sites      the default union (zero network, local index)
 *   Preferred (n)  the persisted user-ordered allowlist
 *   Choose sites   the explicit multi-select (the tightest scope)
 *
 * [cozy-piano-verifies] R2: the selector exposes a 'Manage sites'
 * affordance linking to the canonical site-management surface
 * (Settings → Websites — the ONE registry every picker links to, I3),
 * carrying the current hash as `from` (R5: managing/installing sites
 * returns you to this search).
 *
 * [cozy-piano-verifies] R3/R4: the specific multi-select renders the
 * SAME shared SiteRow as every other site list — name-deduped (mirror
 * ids collapse, a selected mirror promotes itself to the
 * representative so a persisted pick never strands unchecked), with
 * the same chips (catalog state + availability) and the row-level
 * 'Install catalog' action wherever the catalog is missing — picking
 * a catalog-less site searches it live, installing its catalog makes
 * it part of the local union.
 *
 * Composes with availability dimming everywhere a site renders: a
 * DEAD preferred row or pick dims (opacity + 'unreachable' note) but
 * stays visible and selectable — a hint, never a gate (D1 §3; dead
 * preferred sites surface in triage later, they are never hidden
 * here). The parent owns routing (a scope change PUSHES — back/forward
 * restore the selector); this component only reports the next state.
 */
import { useMemo, useState, type ReactElement } from 'react';
import { Settings2, Star, X } from 'lucide-react';
import type { ModuleSummaryT } from '../../api/hooks';
import type { SearchScope, SearchScopeState } from '../../state/search-scope-state';
import { dedupeModulesByName } from '../../state/site-management';
import { siteManagementQuery } from '../../state/site-management';
import { navigate } from '../../router';
import { SiteRow } from '../SiteRow';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from 'cn';
import { DIMMED } from '@/components/patterns/dim';

/** Max checkbox rows rendered in the specific-picker panel (454-site
 * registry: type-to-narrow keeps the DOM bounded). */
const MAX_RENDERED_PICKS = 60;

/** One preferred row joined against the registry (name + hint state). */
export interface PreferredRow {
  readonly id: string;
  readonly name: string;
  readonly unreachable: boolean;
  /** Story 25: anti-bot blocked at last check — dims + explains, still searched. */
  readonly blocked?: boolean;
}

export function ScopeSelector(props: {
  readonly scope: SearchScope;
  readonly picks: readonly string[];
  readonly preferred: readonly PreferredRow[];
  readonly registry: readonly ModuleSummaryT[];
  readonly onChange: (next: SearchScopeState) => void;
}): ReactElement {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState('');

  const scopeButton = (
    label: string,
    value: SearchScope,
    testId: string,
    count?: number,
  ): ReactElement => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn(
        'scope-option h-8 max-md:min-h-touch-target rounded-full px-3 text-sm',
        props.scope === value ? 'border-primary bg-primary/10 font-medium' : '',
      )}
      aria-pressed={props.scope === value}
      data-testid={testId}
      onClick={(): void => {
        if (value === 'specific') {
          setPickerOpen((open): boolean => !open || props.scope !== 'specific');
          if (props.scope !== 'specific') {
            props.onChange({ scope: 'specific', picks: props.picks });
          }
          return;
        }
        setPickerOpen(false);
        props.onChange({ scope: value, picks: [] });
      }}
    >
      {value === 'preferred' ? <Star aria-hidden="true" className="mr-1 size-3.5" /> : null}
      {label}
      {count !== undefined ? (
        <span className="ml-1 text-muted-foreground">{String(count)}</span>
      ) : null}
    </Button>
  );

  return (
    <div className="scope-selector" data-testid="scope-selector" data-scope={props.scope}>
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Search scope"
      >
        {scopeButton('All sites', 'all', 'scope-all')}
        {scopeButton('Preferred', 'preferred', 'scope-preferred', props.preferred.length)}
        {scopeButton('Choose sites…', 'specific', 'scope-specific', props.picks.length > 0 ? props.picks.length : undefined)}
        {/* R2: the 'manage sites' affordance — the ONE canonical
         * site-management surface, one tap from the scope control (I3:
         * this selector is a picker; it LINKS to the registry, never
         * duplicates it). */}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 max-md:min-h-touch-target rounded-full px-3 text-sm text-muted-foreground"
          aria-label="Manage sites: open the site management surface"
          data-testid="scope-manage-sites"
          onClick={(): void => {
            navigate('settings', siteManagementQuery({ from: globalThis.location.hash }));
          }}
        >
          <Settings2 aria-hidden="true" className="size-3.5" />
          Manage sites
        </Button>
      </div>

      {props.scope === 'preferred' ? (
        props.preferred.length > 0 ? (
          <ul
            className="mt-2 m-0 flex list-none flex-wrap gap-1.5 p-0"
            aria-label="Preferred sites (canonical order)"
            data-testid="preferred-chips"
          >
            {props.preferred.map(
              (row): ReactElement => (
                <li key={row.id}>
                  <Badge
                    variant="secondary"
                    className={cn(
                      'preferred-chip h-6 gap-1 rounded-full px-2 text-xs',
                      row.unreachable || row.blocked === true ? cn(DIMMED, 'border-dashed border-border') : '',
                    )}
                    data-testid={`preferred-chip-${row.id}`}
                    data-unavailable={row.unreachable || row.blocked === true ? 'true' : undefined}
                    title={
                      row.unreachable
                        ? `${row.name}: last check failed — the site may be back (still searched)`
                        : row.blocked === true
                          ? `${row.name}: blocked by an anti-bot challenge at last check — needs a bypass (still searched)`
                          : row.name
                    }
                  >
                    {row.name}
                  </Badge>
                </li>
              ),
            )}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground" data-testid="preferred-empty-hint">
            No preferred sites yet — star sites in the site picker to build your list.
          </p>
        )
      ) : null}

      {props.scope === 'specific' && pickerOpen ? (
        <div
          className="mt-2 rounded-lg border bg-surface/40 p-3"
          data-testid="specific-picker"
        >
          <label htmlFor="scope-site-filter" className="mb-1.5 block text-sm font-medium">
            Filter sites
          </label>
          <Input
            id="scope-site-filter"
            type="search"
            className="mb-2 w-64"
            placeholder="Name or category"
            value={pickerFilter}
            onChange={(e): void => {
              setPickerFilter(e.target.value);
            }}
          />
          <SpecificPickList
            registry={props.registry}
            selected={props.picks}
            filter={pickerFilter.trim().toLowerCase()}
            onChange={props.onChange}
            onDone={(): void => {
              setPickerOpen(false);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The specific multi-select list: registry rows ordered preferred-
 * first (allowlist order) then A→Z by name, NAME-DEDUPED (R3 — mirror
 * ids collapse to one row; a currently-selected mirror promotes
 * itself to the representative so persisted picks stay visible),
 * rendered through the shared SiteRow (same chips as every site
 * list + the row-level Install catalog action, R4), capped at
 * {@link MAX_RENDERED_PICKS} rendered groups.
 */
function SpecificPickList(props: {
  readonly registry: readonly ModuleSummaryT[];
  readonly selected: readonly string[];
  readonly filter: string;
  readonly onChange: (next: SearchScopeState) => void;
  readonly onDone: () => void;
}): ReactElement {
  const rows = useMemo((): readonly ModuleSummaryT[] => {
    const needle = props.filter;
    const matched = props.registry.filter(
      (m): boolean =>
        m.enabled &&
        (needle === '' ||
          m.name.toLowerCase().includes(needle) ||
          m.category.toLowerCase().includes(needle)),
    );
    const preferredRank = new Map(
      props.registry
        .filter((m): boolean => m.preferred)
        .map((m): readonly [string, number] => [m.id, props.registry.indexOf(m)]),
    );
    return [...matched].sort((a, b): number => {
      const pa = preferredRank.has(a.id) ? 0 : 1;
      const pb = preferredRank.has(b.id) ? 0 : 1;
      if (pa !== pb) {
        return pa - pb;
      }
      if (pa === 0) {
        const ra = preferredRank.get(a.id) ?? 0;
        const rb = preferredRank.get(b.id) ?? 0;
        if (ra !== rb) {
          return ra < rb ? -1 : 1;
        }
      }
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  }, [props.registry, props.filter]);

  const selectedSet = useMemo((): Set<string> => new Set(props.selected), [props.selected]);

  /**
   * Group-level pick semantics: checking a name group selects the
   * representative (clearing any other mirrors of that name);
   * unchecking clears every mirror of the group. The deduped row is
   * the unit of choice (R3) — mirror-level selection is the Settings
   * registry's job, not a picker's.
   */
  const setGroup = (group: ReturnType<typeof dedupeModulesByName>[number], checked: boolean): void => {
    const groupIds: ReadonlySet<string> = new Set(group.mirrors.map((m): string => m.id));
    const others: readonly string[] = props.selected.filter((id): boolean => !groupIds.has(id));
    props.onChange({
      scope: 'specific',
      picks: checked ? [...others, group.module.id] : others,
    });
  };

  // Name-dedup over the ordered matches: a selected mirror promotes
  // itself (persisted picks stay checked), then preferred, then
  // first-seen.
  const groups = useMemo(
    (): ReturnType<typeof dedupeModulesByName> =>
      dedupeModulesByName(rows, (m): boolean => selectedSet.has(m.id)),
    [rows, selectedSet],
  );

  const capped = groups.slice(0, MAX_RENDERED_PICKS);

  return (
    <div>
      <ul
        className="m-0 max-h-72 list-none overflow-y-auto p-0"
        aria-label="Sites to search"
        data-testid="specific-pick-list"
      >
        {capped.map(
          (group): ReactElement => {
            const groupChecked: boolean = group.mirrors.some((m): boolean => selectedSet.has(m.id));
            return (
              <li key={group.module.id} className="flex items-stretch gap-1 px-1 py-1">
                <label
                  className="flex max-md:min-h-touch-target shrink-0 items-center"
                  title={`Include ${group.module.name} in this search`}
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-(--primary)"
                    data-testid={`specific-pick-${group.module.id}`}
                    checked={groupChecked}
                    onChange={(): void => {
                      setGroup(group, !groupChecked);
                    }}
                  />
                  <span className="sr-only">{group.module.name}</span>
                </label>
                <SiteRow
                  module={group.module}
                  mirrors={group.count}
                  onPick={(): void => {
                    // The row body mirrors the checkbox (the pre-R3
                    // one-gesture behavior: tap anywhere on the row to
                    // toggle the pick).
                    setGroup(group, !groupChecked);
                  }}
                />
              </li>
            );
          },
        )}
      </ul>
      {groups.length > capped.length ? (
        <p className="mt-1.5 text-xs text-muted-foreground" role="note">
          Showing {String(capped.length)} of {String(groups.length)} matches — type to narrow.
        </p>
      ) : null}
      {groups.length === 0 ? (
        <p className="mt-1.5 text-xs text-muted-foreground">No enabled site matches.</p>
      ) : null}
      {props.selected.length > 0 ? (
        <div className="mt-2 flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={(): void => {
              props.onChange({ scope: 'specific', picks: [] });
            }}
          >
            <X aria-hidden="true" />
            Clear picks
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-3 text-xs"
            data-testid="specific-done"
            onClick={(): void => {
              /* picks are live (URL-as-truth); Done simply closes */
              props.onDone();
            }}
          >
            Done
          </Button>
        </div>
      ) : null}
    </div>
  );
}

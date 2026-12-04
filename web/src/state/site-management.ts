/**
 * Site management surface (UX-WORKFLOWS I3/R1–R5): the ONE canonical
 * place where sites are managed is the Settings → Websites registry
 * (the registry PROMOTED to the canonical surface — every other site
 * list is a scoped picker that LINKS here, never a second management
 * UI). This module owns the shared vocabulary every surface uses to
 * point at it:
 *
 * - `installableSitesUrl(from)` — the R1 hand-off target: the registry
 *   FILTERED to catalog-less sites ("installable"), carrying the
 *   ORIGIN hash so a completed install returns the user where they
 *   came from (R5 — search → install → back, site now searchable).
 * - `siteManagementUrl(from)` — the unfiltered surface (R2's 'Manage
 *   sites' affordance; the pickers' link).
 * - `dedupeModulesByName` — mirror-id collapse by site NAME (R3): the
 *   registry ships real mirror modules (same name, several ids); a
 *   picker list presents ONE row per name with the mirror count, the
 *   representative being the preferred member when one exists, else
 *   the first registry row.
 *
 * Pure functions only (no React, no router dependency at module scope
 * beyond the hash type): callers pass the origin hash they captured
 * at interaction time.
 */
import type { ModuleSummaryT } from '../api/hooks';

/** The Settings section id hosting the canonical registry surface. */
export const SITE_MANAGEMENT_SECTION = 'websites';

/** The `catalog` facet values on the settings registry URL. */
export type CatalogFacetValue = 'installed' | 'missing';

/**
 * Query params for the canonical surface. `catalog=missing` is the
 * installable filter (R1); `from` carries the full origin hash (R5).
 */
export function siteManagementQuery(
  options: {
    readonly catalog?: CatalogFacetValue | undefined;
    readonly from?: string | undefined;
  } = {},
): Record<string, string> {
  const query: Record<string, string> = { section: SITE_MANAGEMENT_SECTION };
  if (options.catalog !== undefined) {
    query['catalog'] = options.catalog;
  }
  if (options.from !== undefined && options.from !== '') {
    query['from'] = options.from;
  }
  return query;
}

/** The install view: registry filtered to catalog-less sites. */
export function installableSitesUrl(from?: string): string {
  return `#/settings?${new URLSearchParams(siteManagementQuery({ catalog: 'missing', from })).toString()}`;
}

/** The full management surface (no filter). */
export function siteManagementUrl(from?: string): string {
  return `#/settings?${new URLSearchParams(siteManagementQuery({ from })).toString()}`;
}

/**
 * The hand-off intent behind an `from` param: which surface the user
 * came FROM, for the return banner's label (I6 — the surface states
 * its job; the return affordance states where it goes).
 */
export function originLabel(from: string | undefined): string {
  const raw: string = (from ?? '').replace(/^#/, '').replace(/^\/+/, '');
  const [path = ''] = raw.split('?');
  const name: string = path === '' ? 'home' : path;
  const LABELS: Readonly<Record<string, string>> = {
    inbox: 'the inbox',
    browse: 'search',
    manga: 'the manga page',
    attention: 'attention',
    downloads: 'downloads',
    favorites: 'favorites',
    library: 'the library',
    settings: 'settings',
  };
  return LABELS[name] ?? 'where you were';
}

/** One name-deduped site row (R3): the representative + mirror count. */
export interface SiteNameGroup {
  /** The representative module (preferred member when one is preferred). */
  readonly module: ModuleSummaryT;
  /** How many modules share this name (1 = unique). */
  readonly count: number;
  /** Every module sharing the name (representative first). */
  readonly mirrors: readonly ModuleSummaryT[];
}

/**
 * Collapse modules by NAME (first-seen order; a preferred member wins
 * the representative slot — the allowlist order is canonical, D1 §3 —
 * and `prefer` can promote any member: the scope list promotes a
 * currently-SELECTED mirror so a persisted pick never strands
 * unchecked). Fifteen MangaPark mirrors present as ONE picker row
 * with a ×15 annotation instead of fifteen visually identical rows.
 */
export function dedupeModulesByName(
  modules: readonly ModuleSummaryT[],
  prefer?: (module: ModuleSummaryT) => boolean,
): readonly SiteNameGroup[] {
  // Rank: a preferred member (the canonical allowlist) or a
  // `prefer`-promoted member (the scope list: a currently-SELECTED
  // mirror) outranks a plain first-seen member; ties keep first-seen.
  const rankOf = (m: ModuleSummaryT): number =>
    (m.preferred ? 1 : 0) + (prefer !== undefined && prefer(m) ? 1 : 0);
  const groups = new Map<string, SiteNameGroup>();
  for (const module of modules) {
    const existing = groups.get(module.name);
    if (existing === undefined) {
      groups.set(module.name, { module, count: 1, mirrors: [module] });
      continue;
    }
    // A preferred/promoted member becomes the representative;
    // otherwise first-seen stays.
    const promoted: boolean = rankOf(module) > rankOf(existing.module);
    const representative: ModuleSummaryT = promoted ? module : existing.module;
    const others: readonly ModuleSummaryT[] = existing.mirrors.filter(
      (m): boolean => m.id !== representative.id,
    );
    groups.set(module.name, {
      module: representative,
      count: existing.count + 1,
      mirrors: [representative, ...others, ...(promoted ? [] : [module])].filter(
        (m, index, all): boolean => all.findIndex((x): boolean => x.id === m.id) === index,
      ),
    });
  }
  return [...groups.values()];
}

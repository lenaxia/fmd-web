/**
 * Module facets (Settings→Websites rebuild, tsk-skilled-tabby-blooms):
 * the FMD2 module headers (category + AccountSupport) turned into a
 * faceted filter model — LANGUAGE (category names with the scanlation
 * suffix collapsed: English + English-Scanlation → English; the raw
 * registry serves BOTH, 74 + 61 sites, and the old UI showed them as
 * two interleaved half-groups which read as "1 english site"), H-STATUS
 * (the H-Sites/Adult categories) and NEEDS SETUP (AccountSupport —
 * "only websites that don't need setup" is a first-class facet).
 *
 * Pure functions only: the SettingsPage owns the URL-synced state; this
 * module derives facet values, filters, computes LIVE counts (proper
 * faceted search semantics — each group's counts reflect the OTHER
 * groups' constraints, so a chip never offers a dead end) and
 * encodes/decodes the query params (`q`, `lang`, `h`, `setup`).
 */
import type { ModuleSummaryT } from '../api/hooks';

/** H-STATUS facet values (derived from the H-Sites/Adult categories). */
export type HFacetValue = 'h' | 'safe';

/** NEEDS SETUP facet values (derived from AccountSupport). */
export type SetupFacetValue = 'creds' | 'no-setup';

/**
 * CATALOG STATE facet values ([cozy-piano-verifies] R1/R3): the
 * registry's per-site catalog chip turned into a first-class facet —
 * `missing` is the INSTALLABLE filter the search-excluded hand-off
 * deep-links into (`?catalog=missing`, the site-install surface).
 */
export type CatalogFacetValue = 'installed' | 'missing';

/**
 * LAST CHECK facet values (site availability): 'all' is the unfiltered
 * default; the concrete values are single-select (an availability
 * status is mutually exclusive by nature). 'unknown' = never checked;
 * 'blocked' = an anti-bot challenge answered (alive, needs a bypass).
 */
export type AvailabilityFacetValue = 'reachable' | 'unreachable' | 'blocked' | 'unknown';

export interface ModuleFilterState {
  /** Free-text search over name/id/category (contains, case-insensitive). */
  readonly q: string;
  /** Selected LANGUAGE facet values (collapsed names). */
  readonly lang: readonly string[];
  /** Selected H-STATUS values. */
  readonly h: readonly HFacetValue[];
  /** Selected NEEDS SETUP values. */
  readonly setup: readonly SetupFacetValue[];
  /** Selected CATALOG STATE values (R1's installable filter = missing). */
  readonly catalog: readonly CatalogFacetValue[];
  /** Selected LAST CHECK value ('all' = no availability constraint). */
  readonly avail: AvailabilityFacetValue | 'all';
}

export const EMPTY_MODULE_FILTER: ModuleFilterState = { q: '', lang: [], h: [], setup: [], catalog: [], avail: 'all' };

/**
 * The LANGUAGE facet value derived from a module category: empty →
 * 'Unknown' (27 raw sites ship categoryless); a trailing '-Scanlation'
 * is collapsed ('English-Scanlation' → 'English', 'Spanish-Scanlation'
 * → 'Spanish'); everything else (Raw, H-Sites, Webcomics, …) is the
 * FMD2 tree grouping verbatim.
 */
export function languageOf(category: string): string {
  const trimmed: string = categoryLabel(category);
  if (trimmed.toLowerCase().endsWith('-scanlation')) {
    return trimmed.slice(0, -'-scanlation'.length);
  }
  return trimmed;
}

/** H-STATUS: the FMD2 adult categories (H-Sites, Adult). */
export function isAdultCategory(category: string): boolean {
  const lowered: string = category.trim().toLowerCase();
  return lowered === 'h-sites' || lowered === 'adult' || lowered === 'hentai';
}

/**
 * The ONE display name of an FMD2 category (I1: one concept one word):
 * every adult category id (FMD2 ships both 'H-Sites' and 'Adult') reads
 * 'Adult', an empty category reads 'Unknown', everything else is the
 * FMD2 tree grouping verbatim. Idempotent, so a label can be fed back
 * in (the picker facets are keyed by label — the two adult ids are ONE
 * chip, not two chips with the same name).
 */
export function categoryLabel(category: string): string {
  const trimmed: string = category.trim();
  if (trimmed === '') {
    return 'Unknown';
  }
  return isAdultCategory(trimmed) ? 'Adult' : trimmed;
}

/**
 * L-09 (SFW first): adult content is opt-in (story 29 — no adult
 * starter), so no site list LEADS with it. A→Z put 'Adult' right below
 * Preferred. This rank sorts the Adult group after every other
 * category; callers break ties with their own A→Z compare.
 */
export function adultLastRank(category: string): number {
  return isAdultCategory(category) ? 1 : 0;
}

/** Category display labels A→Z (code-unit order) with Adult last. */
export function compareCategoryLabels(a: string, b: string): number {
  const byRank = adultLastRank(a) - adultLastRank(b);
  if (byRank !== 0) return byRank;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function hFacetOf(module: ModuleSummaryT): HFacetValue {
  return isAdultCategory(module.category) ? 'h' : 'safe';
}

export function setupFacetOf(module: ModuleSummaryT): SetupFacetValue {
  return module.accountSupport ? 'creds' : 'no-setup';
}

/** CATALOG STATE: the CatalogStore receipt join (R3's chip, as a facet). */
export function catalogFacetOf(module: ModuleSummaryT): CatalogFacetValue {
  return module.catalogInstalled ? 'installed' : 'missing';
}

/** LAST CHECK: the module's availability status (unknown = never checked). */
export function availabilityFacetOf(module: ModuleSummaryT): AvailabilityFacetValue {
  return module.availability.status;
}

function matchesText(module: ModuleSummaryT, needle: string): boolean {
  if (needle === '') {
    return true;
  }
  return (
    module.name.toLowerCase().includes(needle) ||
    module.id.toLowerCase().includes(needle) ||
    module.category.toLowerCase().includes(needle)
  );
}

/**
 * AND across facet groups, OR within a group, text search composed by
 * AND — the standard faceted-filter semantics (same shape as the site
 * picker's ?cats= + search).
 */
export function moduleMatches(
  module: ModuleSummaryT,
  filter: ModuleFilterState,
  /** Skip one facet group when computing that group's live counts. */
  skip?: 'lang' | 'h' | 'setup' | 'catalog' | 'avail',
): boolean {
  const needle: string = filter.q.trim().toLowerCase();
  if (!matchesText(module, needle)) {
    return false;
  }
  if (skip !== 'lang' && filter.lang.length > 0 && !filter.lang.includes(languageOf(module.category))) {
    return false;
  }
  if (skip !== 'h' && filter.h.length > 0 && !filter.h.includes(hFacetOf(module))) {
    return false;
  }
  if (skip !== 'setup' && filter.setup.length > 0 && !filter.setup.includes(setupFacetOf(module))) {
    return false;
  }
  if (skip !== 'catalog' && filter.catalog.length > 0 && !filter.catalog.includes(catalogFacetOf(module))) {
    return false;
  }
  if (skip !== 'avail' && filter.avail !== 'all' && availabilityFacetOf(module) !== filter.avail) {
    return false;
  }
  return true;
}

export function filterModules(
  modules: readonly ModuleSummaryT[],
  filter: ModuleFilterState,
): readonly ModuleSummaryT[] {
  return modules.filter((m): boolean => moduleMatches(m, filter));
}

export interface FacetValueCount {
  readonly value: string;
  readonly count: number;
}

export interface FacetGroups {
  /** LANGUAGE values A→Z with live counts. */
  readonly lang: readonly FacetValueCount[];
  readonly h: readonly FacetValueCount[];
  readonly setup: readonly FacetValueCount[];
  /** CATALOG STATE values with live counts (R1's installable view). */
  readonly catalog: readonly FacetValueCount[];
  /** LAST CHECK values with live counts ('all' = every module). */
  readonly avail: readonly FacetValueCount[];
}

/**
 * LIVE facet counts: every group is counted over the modules matching
 * the text search + the OTHER groups' selections (`skip`), so selecting
 * LANGUAGE:English still shows how many of those need credentials.
 */
export function facetCounts(modules: readonly ModuleSummaryT[], filter: ModuleFilterState): FacetGroups {
  const lang = new Map<string, number>();
  const h = new Map<string, number>();
  const setup = new Map<string, number>();
  const catalog = new Map<string, number>();
  const avail = new Map<string, number>();
  for (const module of modules) {
    if (moduleMatches(module, filter, 'lang')) {
      const key: string = languageOf(module.category);
      lang.set(key, (lang.get(key) ?? 0) + 1);
    }
    if (moduleMatches(module, filter, 'h')) {
      const key: HFacetValue = hFacetOf(module);
      h.set(key, (h.get(key) ?? 0) + 1);
    }
    if (moduleMatches(module, filter, 'setup')) {
      const key: SetupFacetValue = setupFacetOf(module);
      setup.set(key, (setup.get(key) ?? 0) + 1);
    }
    if (moduleMatches(module, filter, 'catalog')) {
      const key: CatalogFacetValue = catalogFacetOf(module);
      catalog.set(key, (catalog.get(key) ?? 0) + 1);
    }
    if (moduleMatches(module, filter, 'avail')) {
      const key: AvailabilityFacetValue = availabilityFacetOf(module);
      avail.set(key, (avail.get(key) ?? 0) + 1);
    }
  }
  const byValue = (a: FacetValueCount, b: FacetValueCount): number =>
    a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  const entries = (map: Map<string, number>): readonly FacetValueCount[] =>
    [...map.entries()].map(([value, count]): FacetValueCount => ({ value, count })).sort(byValue);
  // SFW first (L-09): 'safe' (Standard) before 'h' (Adult), and the
  // Adult language chip after every real language
  const hEntries = [...entries(h)].sort((a, b): number => Number(a.value === 'h') - Number(b.value === 'h'));
  const langEntries = [...entries(lang)].sort((a, b): number => adultLastRank(a.value) - adultLastRank(b.value));
  return { lang: langEntries, h: hEntries, setup: entries(setup), catalog: entries(catalog), avail: entries(avail) };
}

export const H_FACET_LABELS: Readonly<Record<HFacetValue, string>> = {
  h: 'Adult',
  safe: 'Standard',
};

export const SETUP_FACET_LABELS: Readonly<Record<SetupFacetValue, string>> = {
  'no-setup': 'No setup needed',
  creds: 'Needs credentials',
};

export const CATALOG_FACET_LABELS: Readonly<Record<CatalogFacetValue, string>> = {
  installed: 'Catalog ready',
  missing: 'No catalog yet',
};

export const AVAILABILITY_FACET_LABELS: Readonly<Record<AvailabilityFacetValue, string>> = {
  reachable: 'Reachable',
  unreachable: 'Unreachable',
  blocked: 'Blocked (anti-bot)',
  unknown: 'Unknown',
};

// ── URL codec (?q=&lang=&h=&setup=&filter= on #/settings) ────────────

const H_VALUES: readonly HFacetValue[] = ['h', 'safe'];
const SETUP_VALUES: readonly SetupFacetValue[] = ['creds', 'no-setup'];
const CATALOG_VALUES: readonly CatalogFacetValue[] = ['installed', 'missing'];
const AVAIL_VALUES: readonly AvailabilityFacetValue[] = ['reachable', 'unreachable', 'blocked', 'unknown'];

function parseCsv(raw: string | undefined, allowed?: readonly string[]): readonly string[] {
  if (raw === undefined || raw === '') {
    return [];
  }
  const parts = raw
    .split(',')
    .map((part): string => part.trim())
    .filter((part): boolean => part !== '');
  const filtered = allowed === undefined ? parts : parts.filter((p): boolean => allowed.includes(p));
  return [...new Set(filtered)];
}

/**
 * Decode the query params. Unknown values are dropped (a shared URL
 * never filters to a mismatched registry) — same posture as the site
 * picker's parseCatsParam. `validLang` bounds the language set; the
 * LAST CHECK facet rides `?filter=` (single-select, 'all' default).
 */
export function parseModuleFilter(
  query: Record<string, string>,
  validLang: readonly string[],
): ModuleFilterState {
  const rawFilter = query['filter'];
  return {
    q: query['q'] ?? '',
    lang: parseCsv(query['lang'], validLang),
    h: parseCsv(query['h'], H_VALUES) as readonly HFacetValue[],
    setup: parseCsv(query['setup'], SETUP_VALUES) as readonly SetupFacetValue[],
    catalog: parseCsv(query['catalog'], CATALOG_VALUES) as readonly CatalogFacetValue[],
    avail:
      rawFilter !== undefined && (AVAIL_VALUES as readonly string[]).includes(rawFilter)
        ? (rawFilter as AvailabilityFacetValue)
        : 'all',
  };
}

/** Serialize back to query params (omitted when empty — clean URLs). */
export function serializeModuleFilter(filter: ModuleFilterState): Record<string, string> {
  const out: Record<string, string> = {};
  if (filter.q !== '') {
    out['q'] = filter.q;
  }
  if (filter.lang.length > 0) {
    out['lang'] = [...filter.lang].sort().join(',');
  }
  if (filter.h.length > 0) {
    out['h'] = [...filter.h].sort().join(',');
  }
  if (filter.setup.length > 0) {
    out['setup'] = [...filter.setup].sort().join(',');
  }
  if (filter.catalog.length > 0) {
    out['catalog'] = [...filter.catalog].sort().join(',');
  }
  if (filter.avail !== 'all') {
    out['filter'] = filter.avail;
  }
  return out;
}

export function isFilterActive(filter: ModuleFilterState, total: number, shown: number): boolean {
  return (
    filter.q !== '' ||
    filter.lang.length > 0 ||
    filter.h.length > 0 ||
    filter.setup.length > 0 ||
    filter.catalog.length > 0 ||
    filter.avail !== 'all' ||
    shown !== total
  );
}

/**
 * AllSitesSearchPage (FMD2 cbSearchFromAllSites parity): the union
 * search view behind `#/browse?allsites=1` — queries every INSTALLED
 * catalog simultaneously (GET /api/search), shows a Website badge on
 * every row (frmMain.pas:5170), per-site count facet chips, typed
 * warning chips for catalogs that failed, and no-catalog chips for
 * excluded sites. Row clicks deep-link into that site's manga context
 * (unchanged from the site-scoped flow). A LOCAL catalog union —
 * never live scraping (FMD2 parity).
 *
 * The filter state is URL-synced like the site view: typing REPLACES
 * (shareable, no history spam), the toggle PUSHES.
 */
import { BootstrapPendingEmpty, useBootstrapPending } from '../components/patterns/BootstrapPending';
import { useMemo, type ReactElement } from 'react';
import type { Route } from '../router';
import { navigate, replaceRoute } from '../router';
import { useRoute } from '../state/use-route';
import { useAllSitesSearch, type SearchEntryT } from '../api/hooks';
import { SEARCH_DEBOUNCE_MS, useDebouncedValue } from '../state/use-catalog-query';
import { EmptyState } from '@/components/patterns/EmptyState';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';
import { FilterBar } from '@/components/patterns/FilterBar';
import { ListPanel } from '@/components/patterns/ListPanel';
import { PageHeader } from '@/components/patterns/PageHeader';
import { StatPill } from '@/components/patterns/StatPill';
import { AllSitesToggle } from '@/components/catalog/AllSitesToggle';
import { CatalogEntryRow } from '@/components/catalog/CatalogEntryRow';
import { SearchBar } from '@/components/catalog/SearchBar';
import { WebsiteBadge } from '@/components/catalog/WebsiteBadge';
import { useHighlightNew } from '../state/highlight-new';
import { FacetChips, UnionExcludedChips, UnionWarningChips } from '@/components/catalog/UnionSearchChips';
import { InstallCatalogsHandoff } from '@/components/catalog/InstallCatalogsHandoff';
import { Button } from '@/components/ui/button';
import { awaitingEntries } from '../state/awaiting-entries';

const PAGE_LIMIT = 20;

/**
 * Client-side (site, canonical-title) key — the SAME family key the
 * server dedups the union on. The server walk collapses in-window and
 * ledger-zone families; the accumulated RENDER also collapses any
 * family the walk re-served from beyond the ledger's bounded memory
 * (a far-apart catalog-internal duplicate), so the visible list never
 * shows two rows for one series per site, whatever the walk serves.
 */
function familyKey(entry: SearchEntryT): string {
  const canonical: string = entry.title
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `${entry.site}\x1f${canonical}`;
}

function UnionRow(props: { entry: SearchEntryT; highlightNew: boolean }): ReactElement {
  const { entry } = props;
  return (
    <CatalogEntryRow
      entry={entry}
      siteId={entry.site}
      highlightNew={props.highlightNew}
      badges={<WebsiteBadge siteName={entry.siteName} siteId={entry.site} />}
      website={entry.siteName}
      {...(entry.cover !== undefined ? { cover: entry.cover } : {})}
      relevance={entry.relevance}
    />
  );
}

export function AllSitesSearchPage(props: { route: Route }): ReactElement {
  const bootstrap = useBootstrapPending();
  const route: Route = useRoute(props.route);
  const q: string = route.query['q'] ?? '';

  const debouncedQ: string = useDebouncedValue(q, SEARCH_DEBOUNCE_MS);
  const pages = useAllSitesSearch({ q: debouncedQ, limit: PAGE_LIMIT, enabled: true });
  // The same persisted global toggle gates the union rows' accents
  // (FMD2's setting is global across the manga list).
  const [highlightNew] = useHighlightNew();

  const entries: SearchEntryT[] = useMemo((): SearchEntryT[] => {
    const seen = new Set<string>();
    const rows: SearchEntryT[] = [];
    for (const page of pages.data?.pages ?? []) {
      for (const entry of page.entries) {
        const key: string = familyKey(entry);
        if (seen.has(key)) {
          continue; // a re-served far-apart family sibling — collapsed
        }
        seen.add(key);
        rows.push(entry);
      }
    }
    return rows;
  }, [pages.data]);
  const lastPage = pages.data?.pages.at(-1);
  const facets = lastPage?.facets ?? [];
  const warnings = lastPage?.warnings ?? [];
  const excluded = lastPage?.excluded ?? [];
  const total: number | undefined = useMemo((): number | undefined => {
    const counts = facets.map((f): number => f.count ?? 0);
    return counts.length > 0 ? counts.reduce((a, b): number => a + b, 0) : undefined;
  }, [facets]);

  const writeQ = (text: string, replace: boolean): void => {
    const query: Record<string, string> = { allsites: '1' };
    if (text !== '') {
      query['q'] = text;
    }
    if (replace) {
      replaceRoute('browse', query);
    } else {
      navigate('browse', query);
    }
  };

  return (
    <section aria-label="All-sites search" data-all-sites-search={q !== '' ? 'results' : 'idle'}>
      <PageHeader
        title="Search"
        description={
          <>
            <span className="site-title">All installed sites</span>
            <p className="mt-1 text-xs text-muted-foreground">
              Searches every installed site catalog at once; a local catalog union, exactly like
              FMD2’s “search from all sites”. Sites without an installed catalog are skipped
              (shown below).
            </p>
          </>
        }
      />

      <FilterBar ariaLabel="All-sites search filters">
        <SearchBar
          id="all-sites-search"
          value={q}
          onChange={(text): void => {
            writeQ(text, true);
          }}
          mode="all"
          total={total}
          fetching={pages.isFetching}
        />
        <AllSitesToggle
          checked
          onChange={(): void => {
            // Toggle-off leaves union mode back to the site picker
            // (site-first secondary mode — the pre-search-home target
            // of this control, preserved).
            navigate('browse', { sites: '1' });
          }}
        />
      </FilterBar>

      {pages.isError ? <ErrorBanner error={pages.error} /> : null}
      {awaitingEntries(pages, entries.length) && q !== '' ? (
        <p role="status" className="text-sm text-muted-foreground">
          Searching every installed catalog…
        </p>
      ) : null}

      <UnionWarningChips warnings={warnings} />
      <UnionExcludedChips excluded={excluded} />
      <FacetChips
        facets={facets}
        onPickSite={(siteId): void => {
          // Chip click routes into that site's browse context carrying
          // the query (site-scoped search).
          navigate('browse', siteId === '' ? { allsites: '1' } : { site: siteId, ...(q !== '' ? { q } : {}) });
        }}
      />

      {entries.length > 0 ? (
        <>
          <p role="status" className="mb-2">
            <StatPill>
              Showing {entries.length}
              {total !== undefined ? ` of ${total}` : ''} entries across {facets.length} site
              {facets.length === 1 ? '' : 's'}
            </StatPill>
          </p>
          <ListPanel
            className="catalog-list"
            ariaLabel="All-sites search results"
            items={entries}
            itemKey={(entry): string => `${entry.site}-${entry.link}`}
            renderItem={(entry): ReactElement => <UnionRow entry={entry} highlightNew={highlightNew} />}
          />
          {pages.hasNextPage ? (
            <Button
              type="button"
              variant="outline"
              className="mt-4"
              onClick={(): void => {
                pages.fetchNextPage();
              }}
              disabled={pages.isFetchingNextPage}
            >
              {pages.isFetchingNextPage ? 'Loading…' : 'Load more'}
            </Button>
          ) : null}
        </>
      ) : null}

      {!awaitingEntries(pages, entries.length) && entries.length === 0 && !pages.isError && q !== '' && bootstrap.pending ? (
        <BootstrapPendingEmpty stage={bootstrap.stage} restart={bootstrap.restart} />
      ) : null}
      {!awaitingEntries(pages, entries.length) && entries.length === 0 && !pages.isError && q !== '' && !bootstrap.pending ? (
        <EmptyState title="No entries">
          <p>No installed site catalog matched this query.</p>
          {/* I2/R7: the empty state names its next workflow action.
           * When the excluded chips row is present it owns the remedy
           * (its 'Install site catalogs' action rides above); with no
           * exclusions reported the empty state carries it itself —
           * exactly one remedy action on screen, never two, never
           * none. */}
          {excluded.length === 0 ? (
            <div className="mt-2 flex flex-wrap justify-center gap-2">
              <InstallCatalogsHandoff variant="ghost" />
            </div>
          ) : null}
        </EmptyState>
      ) : null}

      {/* [UX-AUDIT AS-2] the idle state no longer repeats the header's
       * explanation in a second card — the PageHeader description above
       * the search bar is the single teacher. */}
    </section>
  );
}

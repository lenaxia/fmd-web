/**
 * Whether a list query has no answer to show yet. An EMPTY list whose
 * query is re-fetching (the invalidation when the first-run bootstrap
 * finishes, or after a catalog install) still holds the stale empty
 * page: the surface shows its loading state, never a ~1 s "No entries"
 * for it (PR #14 review). Loading the next page is not a re-fetch.
 */
export function awaitingEntries(
  query: { readonly isPending: boolean; readonly isFetching: boolean; readonly isFetchingNextPage: boolean },
  count: number,
): boolean {
  return query.isPending || (count === 0 && query.isFetching && !query.isFetchingNextPage);
}

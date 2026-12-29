import type { LibraryStore } from '../jobs/library/store.js';

/**
 * The ONE canonical manga url: catalog links (and favorites created from
 * them) are stored HOST-RELATIVE (§5.8 RemoveHostFromURLsPair parity);
 * the downloaded ledger, the library provenance and the engine use the
 * absolute url joined against the module's RootURL (FMD2 MaybeFillHost).
 * POST /api/info and the favorites transfer both go through here, so a
 * ledger row written by one is the row the other reads.
 */
export function absoluteMangaUrl(rootUrl: string | undefined, url: string): string {
  if (/^https?:\/\//iu.test(url) || rootUrl === undefined || rootUrl === '') {
    return url;
  }
  try {
    return new URL(url, rootUrl).toString();
  } catch {
    return url; // malformed join — the caller surfaces the typed failure
  }
}

/**
 * [transfer-seed] The favorites engine's transfer ports, as the assembly
 * wires them (exported so the regression tests run the SAME wiring):
 * the /api/info RootURL join, and the series' recorded library files
 * (provenance chapter link + file name; files verified missing skipped).
 */
export function transferSeedPorts(
  store: Pick<LibraryStore, 'listLibraryRowsForTitle'>,
  rootUrlOf: (moduleId: string) => string | undefined,
): {
  readonly canonicalUrl: (moduleId: string, url: string) => string;
  readonly libraryChapters: (
    moduleId: string,
    url: string,
  ) => ReadonlyArray<{ readonly chapterLink: string | null; readonly fileName: string }>;
} {
  return {
    canonicalUrl: (moduleId, url): string => absoluteMangaUrl(rootUrlOf(moduleId), url),
    libraryChapters: (moduleId, url) =>
      store
        .listLibraryRowsForTitle(moduleId, url, [])
        .filter((row): boolean => row.state !== 'missing')
        .map((row) => ({ chapterLink: row.chapterLink, fileName: row.fileName })),
  };
}

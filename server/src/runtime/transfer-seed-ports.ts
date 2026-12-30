import type { LibraryStore } from '../jobs/library/store.js';
import { absoluteMangaUrl } from '../jobs/links.js';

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

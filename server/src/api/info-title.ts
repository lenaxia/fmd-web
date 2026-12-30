/**
 * Catalog title fallback for GetInfo (P2-2, story 55).
 *
 * GetInfo turns an empty title into the 'N/A' placeholder
 * (uData.pas:136-137). That happens on a page that answers with a
 * challenge while its chapter list still comes through (the blocked-page
 * rule only fires on 0 chapters, module-info.ts), and a paste-URL Follow
 * then saved the series as "N/A".
 *
 * FMD2 seeds MangaInfo.Title from the manga-list row before GetInfo runs
 * (uGetMangaInfosThread.pas:71-77: `if FInfo.MangaInfo.Title = '' then
 * FInfo.MangaInfo.Title := data^.Title`). The installed catalog is that
 * list here, so when the site gave no title the catalog row for the same
 * link supplies it. Catalog links are host-relative
 * (RemoveHostFromURL, uBaseUnit.pas:969), so the lookup tries the path
 * form first, then the URL as given.
 */
import { MANGAINFO_TITLE_PLACEHOLDER, type CatalogStore, type NormalizedInfo } from '@fmd/contract';
import { hostRelativeUrl } from '../engine/facade.js';
import type { InfoService } from './services.js';

export function catalogTitleFor(
  catalogs: CatalogStore,
  moduleId: string,
  url: string,
): string | undefined {
  if (catalogs.titleForLink === undefined) {
    return undefined;
  }
  const candidates = [hostRelativeUrl(url), url].filter(
    (link, i, all): boolean => link !== '' && all.indexOf(link) === i,
  );
  for (const link of candidates) {
    try {
      const title = catalogs.titleForLink(moduleId, link);
      if (title !== undefined && title.trim() !== '' && title.trim() !== MANGAINFO_TITLE_PLACEHOLDER) {
        return title;
      }
    } catch {
      // a broken catalog never fails the info request
    }
  }
  return undefined;
}

/** The info service with the catalog title filling a placeholder title. */
export function withCatalogTitleFallback(info: InfoService, catalogs: CatalogStore): InfoService {
  return {
    getInfo: async (moduleId: string, url: string): Promise<NormalizedInfo> => {
      const result = await info.getInfo(moduleId, url);
      if (result.title.trim() !== '' && result.title.trim() !== MANGAINFO_TITLE_PLACEHOLDER) {
        return result;
      }
      const title = catalogTitleFor(catalogs, moduleId, url);
      return title === undefined ? result : { ...result, title };
    },
  };
}

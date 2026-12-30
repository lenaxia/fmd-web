/**
 * The ONE pair of link forms fmd-web stores (A-P1-2; shared with the
 * favorites transfer, story 53): chapter links HOST-RELATIVE, manga URLs
 * ABSOLUTE.
 *
 * FMD2 keeps chapter links host-relative: GetInfo runs
 * RemoveHostFromURLsPair over every chapter link (uData.pas:175-179;
 * `isRemoveHostFromChapterLinks` defaults True at uData.pas:64 and no
 * module turns it off). RemoveHostFromURL (uBaseUnit.pas:969-972) is
 * SplitURL's path part: scheme, host (any host — `www.`, another case, a
 * mirror) and port all go, the path + query stay. The engine port of
 * that function is what /api/info's chapter links went through, so a
 * script's `http://www.site/…/c3`, `https://SITE:443/…/c3` and the UI's
 * `/…/c3` are one key for the finished-chapter guard, the ledger, the
 * library provenance and the idempotency fingerprint. The download runner
 * fills the host back in from the manga URL (FMD2 MaybeFillHost).
 */
import { hostRelativeUrl } from '../engine/facade.js';

/** RemoveHostFromURL: the stored form of a chapter link (any input form). */
export function storedChapterLink(chapterLink: string): string {
  const relative = hostRelativeUrl(chapterLink);
  // FMD2 drops a link that reduces to '' (RemoveHostFromURLsPair); an
  // enqueue keeps what it was given instead (a bare host is no chapter
  // key either way, and the request schema needs a non-empty link).
  return relative === '' ? chapterLink : relative;
}

/**
 * RemoveHostFromURL over a manga URL: the host-relative form a catalog
 * link, a favorite or a transfer target is stored in ('' for a bare host).
 */
export function hostRelativeMangaUrl(url: string): string {
  return hostRelativeUrl(url);
}

/**
 * The absolute manga URL: a host-relative catalog/favorite link joined
 * against the module RootURL (FMD2 MaybeFillHost); absolute URLs pass.
 * The downloaded ledger, library provenance and the engine key on it.
 */
export function absoluteMangaUrl(rootUrl: string | undefined, url: string): string {
  if (/^https?:\/\//iu.test(url) || rootUrl === undefined || rootUrl === '') {
    return url;
  }
  try {
    return new URL(url, rootUrl).toString();
  } catch {
    return url; // malformed join — the engine surfaces the typed failure
  }
}

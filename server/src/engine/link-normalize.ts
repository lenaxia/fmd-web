/**
 * The ONE chapter/manga link normalisation (stories 53 + 55 share it):
 * FMD2's own link identity, `RemoveHostFromURL` (uBaseUnit.pas:969-972 =
 * SplitURL's path part, ported verbatim in lua/pascal-strings.ts), which
 * GetInfo applies to every chapter link (RemoveHostFromURLsPair,
 * uData.pas:175-179) — so the ledger, job payloads and library
 * provenance store `/manga/x/c1`, not `https://site/manga/x/c1`.
 *
 * - {@link hostRelativeUrl}: the stored form (scheme, host and port off).
 * - {@link chapterLinkKey}: the comparison key — the stored form,
 *   ASCII-case-folded like every ledger line (FMD2 `AnsiCompareText`).
 *   Relative vs absolute, http vs https, `www.` vs bare host, host case
 *   and port variants of one link all give the same key.
 * - {@link linkOriginKey}: "same site?" for callers that must not strip a
 *   link from ANOTHER site (a CDN / mirror chapter): scheme, `www.`, host
 *   case and default/explicit port variants compare equal; undefined for
 *   a relative link.
 */
import { pascalLowerCase, removeHostFromURL } from './normalize/fmdstrings.js';

/** FMD2 RemoveHostFromURL: the host-relative stored form of `url`. */
export function hostRelativeUrl(url: string): string {
  return removeHostFromURL(url);
}

/** The case-folded host-relative identity key of a chapter (or manga) link. */
export function chapterLinkKey(link: string): string {
  return pascalLowerCase(removeHostFromURL(link));
}

/** The site identity of an absolute (or protocol-relative) url. */
export function linkOriginKey(url: string): string | undefined {
  const trimmed = url.trim();
  const absolute = /^\/\//u.test(trimmed) ? `https:${trimmed}` : trimmed;
  if (!/^https?:\/\//iu.test(absolute)) {
    return undefined;
  }
  try {
    const host = new URL(absolute).hostname.toLowerCase().replace(/^www\./u, '');
    return host === '' ? undefined : host;
  } catch {
    return undefined;
  }
}

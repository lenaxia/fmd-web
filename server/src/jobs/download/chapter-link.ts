/**
 * The STORED form of a chapter link (A-P1-2).
 *
 * FMD2 keeps chapter links host-relative: GetInfo runs
 * RemoveHostFromURLsPair over every chapter link (uData.pas:175-179,
 * `isRemoveHostFromChapterLinks` defaults True at uData.pas:64 and no
 * module turns it off; RemoveHostFromURL is uBaseUnit.pas:969), so
 * /api/info, the downloaded-chapters ledger, job payloads and library
 * provenance all carry `/manga/x/c1`. A script that sends the absolute
 * `https://site/manga/x/c1` must land on the SAME key, or the
 * "no re-downloads" guard and the ledger miss it and the chapter is
 * fetched again into a second file.
 *
 * Narrower than FMD2 on purpose: the host is removed only when the link
 * shares the manga URL's origin. The download runner resolves a relative
 * link against the manga URL, so stripping is then lossless; a chapter on
 * another origin (a CDN, a mirror) stays absolute and still downloads
 * from where it lives.
 */
import { hostRelativeUrl } from '../../engine/facade.js';

function originOf(url: string): string | undefined {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? undefined : origin.toLowerCase();
  } catch {
    return undefined;
  }
}

export function storedChapterLink(chapterLink: string, mangaUrl: string): string {
  if (!/^https?:\/\//i.test(chapterLink)) {
    return chapterLink;
  }
  const chapterOrigin = originOf(chapterLink);
  if (chapterOrigin === undefined || chapterOrigin !== originOf(mangaUrl)) {
    return chapterLink;
  }
  const relative = hostRelativeUrl(chapterLink);
  return relative.startsWith('/') ? relative : chapterLink;
}

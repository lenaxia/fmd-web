/**
 * [transfer-seed] Carrying "already downloaded" across a site transfer
 * (lens L-01) WITHOUT reading anything out of a chapter title (D1 §5/§7:
 * numbering is the per-site list ordinal; chapter-number parsing and
 * cross-site number alignment are killed ideas). Two identities only:
 *
 * 1. the chapter LINK with its host removed — FMD2's own link identity
 *    (`RemoveHostFromURL` = SplitURL's path part, uBaseUnit.pas:969-972;
 *    §5.8 stores catalog/chapter links host-relative the same way),
 *    compared ASCII-case-insensitively like every ledger line
 *    (`AnsiCompareText`) — the ONE shared helper pair, jobs/links.ts
 *    (storedChapterLink = the engine's RemoveHostFromURL port).
 *    This is what a mirror / domain move keeps;
 * 2. the chapter TITLE as data: exact equality after case, punctuation
 *    and whitespace folding (library file names are sanitized renderings
 *    of the title). Nothing is extracted from it.
 *
 * The list ordinal is NOT used: it is positional PER SITE (§7) — two
 * sites with a different number of extras/volumes would silently mark
 * the wrong chapters downloaded. A chapter neither link nor title
 * identifies stays not-downloaded on the new site (honest, and its file
 * stays on disk).
 */
import { asciiLowerCase } from '../library/merge.js';
import { storedChapterLink } from '../links.js';

/**
 * The comparison key of a chapter link: its STORED form (jobs/links.ts
 * storedChapterLink — FMD2 RemoveHostFromURL), ASCII-folded like every
 * ledger line. Not a second normaliser: a fold over the shared one.
 */
export function chapterLinkKey(link: string): string {
  return asciiLowerCase(storedChapterLink(link));
}

/** Title fold: lowercase, every run of non-letters/digits → one space. */
export function chapterTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * A library file name back to the title it renders: the archive
 * extension and OUR default `%NUMBERING% ` prefix (D1 §7, "0001 Chapter
 * 1.cbz") come off — the inverse of our own formatting, not a parse of
 * the title (no digit is read or compared).
 */
export function titleOfLibraryFileName(fileName: string): string {
  const base = fileName.replace(/\.(?:cbz|zip|cbr|rar|cb7|7z|pdf|epub)$/iu, '');
  const stripped = base.replace(/^\d{1,6}\s+(?=\S)/u, '');
  return stripped === '' ? base : stripped;
}

/** What the old site says is downloaded. */
export interface DownloadedOnOldSite {
  /** Chapter links (ledger lines, library provenance) — any URL form. */
  readonly links: readonly string[];
  /** Chapter titles (library file names reduced by titleOfLibraryFileName). */
  readonly titles: readonly string[];
}

/**
 * The target-site chapter links that are the same chapter as one the
 * old site downloaded — by host-less link, else by folded title. Live
 * order preserved; each link at most once.
 */
export function matchDownloadedChapters(
  downloaded: DownloadedOnOldSite,
  live: { readonly chapterLinks: readonly string[]; readonly chapterNames: readonly string[] },
): string[] {
  const links = new Set(downloaded.links.filter((l): boolean => l.trim() !== '').map(chapterLinkKey));
  const titles = new Set(downloaded.titles.map(chapterTitleKey).filter((t): boolean => t !== ''));
  if (links.size === 0 && titles.size === 0) {
    return [];
  }
  const matched: string[] = [];
  const seen = new Set<string>();
  live.chapterLinks.forEach((link, index): void => {
    if (link === '' || seen.has(link)) {
      return;
    }
    const title = chapterTitleKey(live.chapterNames[index] ?? '');
    if (links.has(chapterLinkKey(link)) || (title !== '' && titles.has(title))) {
      seen.add(link);
      matched.push(link);
    }
  });
  return matched;
}

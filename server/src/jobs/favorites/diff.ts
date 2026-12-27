/**
 * New-chapter diff — `TFavoriteThread.DoCheck` parity
 * (uFavoritesManager.pas:364-370, §7.2/D8).
 *
 * Ground truth: the stored `DownloadedChapterList` text is loaded into a
 * `TStringList` with `Sorted := True` (default `CaseSensitive := False`)
 * and every live `ChapterLinks[i]` is membership-tested with `IndexOf`,
 * whose binary search compares with `AnsiCompareText` — ASCII-only
 * case-insensitive equality. A live chapter NOT found in the stored
 * list yields its live-list INDEX in `NewMangaInfoChaptersPos`, so the
 * new-chapter set is the ordered set-difference (live order preserved,
 * duplicates in the live list stay distinct positions).
 */

import { asciiLowerCase, splitTextLines } from '../library/merge.js';

/** One new chapter: its live-list position plus the projected name. */
export interface NewChapter {
  /** Index into the live `chapterLinks` (ascending, order preserved). */
  readonly position: number;
  /** The post-§5.8-normalized live link. */
  readonly link: string;
  /** The live chapter name at the same position ('' when absent). */
  readonly name: string;
}

/**
 * `NewMangaInfoChaptersPos` parity — the positions of live chapters the
 * stored list does not contain (case-insensitive `IndexOf` membership,
 * :364-370). Positions ascend; live order is preserved verbatim.
 *
 * `ledgerList` (the `downloaded_chapters` text of the SAME key) is
 * excluded too: in FMD2 every ledger write also merges into the
 * favorite's list (`AddToDownloadedChaptersList`,
 * uFavoritesManager.pas:1356-1372, called at frmMain.pas:2782-2783 and
 * uSilentThread.pas:393-396), so a downloaded chapter is never in the
 * new set. Same ASCII-case-insensitive link equality as the stored list.
 */
export function newChapterPositions(
  liveChapterLinks: readonly string[],
  storedDownloadedList: string,
  ledgerList = '',
): number[] {
  // `compareLegacyText === 0` ≡ equal `asciiLowerCase` keys (the same
  // equivalence `missingChapters` relies on), so membership is a key-set
  // lookup — linear in list size, not quadratic (a 1219-chapter series
  // is checked against a 1219-line list on every sweep).
  const known = new Set<string>();
  for (const line of splitTextLines(storedDownloadedList)) known.add(asciiLowerCase(line));
  for (const line of splitTextLines(ledgerList)) known.add(asciiLowerCase(line));
  const positions: number[] = [];
  for (let i = 0; i < liveChapterLinks.length; i += 1) {
    const link = liveChapterLinks[i] ?? '';
    if (!known.has(asciiLowerCase(link))) {
      positions.push(i);
    }
  }
  return positions;
}

/** The diff projected onto {position, link, name} records. */
export function newChapters(
  liveChapterLinks: readonly string[],
  liveChapterNames: readonly string[],
  storedDownloadedList: string,
  ledgerList = '',
): NewChapter[] {
  return newChapterPositions(liveChapterLinks, storedDownloadedList, ledgerList).map((position) => ({
    position,
    link: liveChapterLinks[position] ?? '',
    name: liveChapterNames[position] ?? '',
  }));
}

/**
 * [pipe-health] The missing-chapter REVERSE diff (the FCheckMissing
 * analog for the link-keyed world, DESIGN-NORTHSTAR §3 "a chapter =
 * its link"): stored-downloaded links the LIVE site list no longer
 * contains — chapters the site REMOVED since they were recorded.
 * The exact set-complement of `newChapterPositions`:
 *
 *   new chapters  = live   NOT IN stored
 *   missing chaps = stored NOT IN live
 *
 * Same ASCII-case-insensitive link equality as the forward diff
 * (`compareLegacyText === 0` ≡ `asciiLowerCase` set keys — verified
 * against engine/lua/tstrings.ts foldAscii). Stored order preserved
 * verbatim; duplicate stored lines stay distinct entries. REPORT
 * ONLY — the caller surfaces the list per favorite; nothing is ever
 * deleted from any list by this diff (the charter's no-auto-action).
 */
export function missingChapters(
  liveChapterLinks: readonly string[],
  storedDownloadedList: string,
): string[] {
  const liveKeys = new Set(liveChapterLinks.map((link): string => asciiLowerCase(link)));
  const missing: string[] = [];
  for (const stored of splitTextLines(storedDownloadedList)) {
    if (stored === '') {
      continue;
    }
    if (!liveKeys.has(asciiLowerCase(stored))) {
      missing.push(stored);
    }
  }
  return missing;
}

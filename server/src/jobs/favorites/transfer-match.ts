/**
 * [transfer-seed] Matching the chapters already downloaded from a
 * favorite's OLD site onto the chapter list of the site it is
 * transferred to (lens L-01). Two sites never share chapter links, so
 * the link-keyed ledger cannot carry a download across a transfer; the
 * chapter itself can: its title, or its chapter number.
 *
 * FMD2 has no equivalent — frmTransferFavorites.pas:238-244 carries the
 * old site's links verbatim, so on the new site every chapter, including
 * the ones on disk, reads as not downloaded. This is the web-side
 * addition that keeps "Chapter 1 is downloaded" true after the move.
 *
 * Matching is conservative: an exact title match (case, punctuation and
 * whitespace folded — library file names are sanitized), else the
 * chapter number taken after a chapter keyword ("Chapter 12.5",
 * "Ch.12", "Episode 3"), else a label that IS a number. A label with no
 * readable number and no title twin matches nothing.
 */

/** Title fold: lowercase, every run of non-alphanumerics → one space. */
export function chapterTitleKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const KEYWORD_NUMBER = /(?<![\p{L}])(?:chapter|chap|ch|episode|ep)(?![\p{L}])[\s.\-_:#]*(\d+(?:[.,]\d+)?)/iu;
const BARE_NUMBER = /^#?\s*(\d+(?:[.,]\d+)?)$/u;

function canonicalNumber(text: string): string {
  const [whole = '0', fraction] = text.replace(',', '.').split('.');
  const integer = String(Number.parseInt(whole, 10));
  const frac = fraction?.replace(/0+$/u, '') ?? '';
  return frac === '' ? integer : `${integer}.${frac}`;
}

/** The chapter number a label names ("Chapter 012.50" → "12.5"), if any. */
export function chapterNumberOf(name: string): string | undefined {
  const keyword = KEYWORD_NUMBER.exec(name);
  if (keyword?.[1] !== undefined) {
    return canonicalNumber(keyword[1]);
  }
  const bare = BARE_NUMBER.exec(name.trim());
  return bare?.[1] !== undefined ? canonicalNumber(bare[1]) : undefined;
}

/**
 * A library file name back to its chapter label: the extension and the
 * default `%NUMBERING% ` prefix (D1 §7 "0001 Chapter 1.cbz") come off.
 * The numbering is the OLD site's list position, meaningless on the new
 * site, so it never takes part in the match.
 */
export function chapterLabelOfFileName(fileName: string): string {
  const base = fileName.replace(/\.(?:cbz|zip|cbr|rar|cb7|7z|pdf|epub)$/iu, '');
  const stripped = base.replace(/^\d{1,6}\s+(?=\S)/u, '');
  return stripped === '' ? base : stripped;
}

/**
 * The target-site chapter links that are the same chapter as one of
 * `downloadedLabels` (the old site's downloaded chapters, as labels).
 * Live order preserved; each link at most once.
 */
export function matchDownloadedChapters(
  downloadedLabels: readonly string[],
  live: { readonly chapterLinks: readonly string[]; readonly chapterNames: readonly string[] },
): string[] {
  const titles = new Set<string>();
  const numbers = new Set<string>();
  for (const label of downloadedLabels) {
    const title = chapterTitleKey(label);
    if (title !== '') {
      titles.add(title);
    }
    const number = chapterNumberOf(label);
    if (number !== undefined) {
      numbers.add(number);
    }
  }
  if (titles.size === 0 && numbers.size === 0) {
    return [];
  }
  const matched: string[] = [];
  const seen = new Set<string>();
  live.chapterLinks.forEach((link, index): void => {
    if (link === '' || seen.has(link)) {
      return;
    }
    const name = live.chapterNames[index] ?? '';
    const number = chapterNumberOf(name);
    if (titles.has(chapterTitleKey(name)) || (number !== undefined && numbers.has(number))) {
      seen.add(link);
      matched.push(link);
    }
  });
  return matched;
}

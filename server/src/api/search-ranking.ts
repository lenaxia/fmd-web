/**
 * Relevance ranking for the all-sites union search (server-side,
 * catalog-only — no network, deterministic and testable).
 *
 * The defect this module exists for: the union previously emitted its
 * merged rows in raw normalized-title order, so an alphabetical
 * accident ("Admission is a Waste of Time", matched only through its
 * summary) sat ABOVE the series the user actually searched for. The
 * ladder below replaces that accident with a documented order:
 *
 *   1. exact title match  (case/punctuation-normalized equality)
 *   2. prefix match       (canonical title starts with canonical query)
 *   3. word-boundary contains (the query appears delimited by spaces
 *                              in the canonical title)
 *   4. substring contains (the query appears anywhere in the title)
 *   5. filter             (matched through summary/genres/alttitles —
 *                          FTS matched the row, the title did not; or
 *                          the query is filter-only with no free text)
 *
 * Within a tier: healthy rows (≥1 chapter, not "Updating") above
 * de-prioritized rows — de-prioritized rows are NEVER hidden, they
 * sink — then chapter count DESC (the "the real series" proxy: the
 * long-running entry outranks the stalled mirror), then site NAME,
 * then site id, then canonical title, then link (a total order, so
 * the output is a deterministic function of the input rows under any
 * fan-out permutation).
 */

/** Relevance tier of a row's title under the issued free-text query. */
export const MATCH_TIERS = ['exact', 'prefix', 'word-boundary', 'substring', 'filter'] as const;
export type MatchTier = (typeof MATCH_TIERS)[number];

const TIER_ORDER: Readonly<Record<MatchTier, number>> = {
  exact: 0,
  prefix: 1,
  'word-boundary': 2,
  substring: 3,
  filter: 4,
};

/** Zero-chapter / updating rows sink within their tier (never hidden). */
export const DEPRIORITIZED_STATUSES: ReadonlySet<string> = new Set(['updating']);

/**
 * Canonical title form: casefolded, punctuation/symbol-stripped,
 * whitespace-collapsed. "Tower Dungeon!", "tower   dungeon" and
 * "Tower-Dungeon" all canonicalize to "tower dungeon" — this is BOTH
 * the exact/prefix/boundary/substring matching basis and the union
 * dedup key (siteId + canonicalTitle).
 */
export function canonicalTitle(title: string): string {
  const lowered: string = title.trim().toLowerCase();
  // Strip punctuation (\p{P}) and symbols (\p{S}) — keeps letters,
  // marks and numbers; em-dashes, apostrophes, "!" etc. vanish.
  const stripped: string = lowered.replaceAll(/[\p{P}\p{S}]+/gu, ' ');
  return stripped.replaceAll(/\s+/g, ' ').trim();
}

/** Canonical query form (same normalization as {@link canonicalTitle}). */
function canonicalQuery(q: string): string {
  return canonicalTitle(q);
}

/** The row fields the ranking ladder reads (entry + site tag + tier). */
export interface RankableEntry {
  readonly title: string;
  readonly numChapter: number;
  readonly status: string;
  readonly site: string;
  readonly siteName: string;
  readonly link: string;
  /** Precomputed tier (see {@link titleMatchTier}). */
  readonly tier: MatchTier;
  /** Optional precomputed {@link canonicalTitle} of `title` (a sort of
   * thousands of rows canonicalizes each title once, not per compare). */
  readonly canonical?: string;
}

/**
 * The tier of `title` under free-text query `q` (the tier ladder's
 * first key). `q` empty/blank → `'filter'` (filter-only search: every
 * row is the same tier, the intra-tier keys order the page).
 */
export function titleMatchTier(q: string, title: string): MatchTier {
  const needle: string = canonicalQuery(q);
  if (needle === '') {
    return 'filter';
  }
  const hay: string = canonicalTitle(title);
  if (hay === '') {
    return 'filter';
  }
  if (hay === needle) {
    return 'exact';
  }
  if (hay.startsWith(needle)) {
    return 'prefix';
  }
  // Word-boundary: the needle occupies whole space-delimited words
  // ("tower dungeon rises" contains it; "towertower dungeonry" does
  // not — that one falls to substring).
  const boundary: RegExp = new RegExp(`(?:^| )${escapeRegExp(needle)}(?:$| )`);
  if (boundary.test(hay)) {
    return 'word-boundary';
  }
  if (hay.includes(needle)) {
    return 'substring';
  }
  return 'filter';
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The de-prioritization flag: zero-chapter rows and "Updating" rows
 * sink within their tier (chapter-count 0 already sorts last among
 * healthy rows, but a nonzero-chapter "Updating" row must sink too —
 * the flag is ranked ABOVE the chapter tiebreak so both classes land
 * below every healthy row of the same tier).
 */
export function isDeprioritized(entry: Pick<RankableEntry, 'numChapter' | 'status'>): boolean {
  return entry.numChapter <= 0 || DEPRIORITIZED_STATUSES.has(entry.status.trim().toLowerCase());
}

/**
 * The deterministic ranked comparator (the union take order):
 * tier ASC (exact first) → de-prioritized FALSE-first → chapter count
 * DESC → siteName ASC → siteId ASC → canonicalTitle ASC → link ASC.
 * Total order; 0 only for identical (site, link) rows.
 */
export function compareRankedEntries(a: RankableEntry, b: RankableEntry): number {
  const ta: MatchTier = a.tier;
  const tb: MatchTier = b.tier;
  if (ta !== tb) {
    return TIER_ORDER[ta] < TIER_ORDER[tb] ? -1 : 1;
  }
  const da: boolean = isDeprioritized(a);
  const db: boolean = isDeprioritized(b);
  if (da !== db) {
    return da ? 1 : -1;
  }
  if (a.numChapter !== b.numChapter) {
    return a.numChapter > b.numChapter ? -1 : 1;
  }
  if (a.siteName !== b.siteName) {
    return a.siteName < b.siteName ? -1 : 1;
  }
  if (a.site !== b.site) {
    return a.site < b.site ? -1 : 1;
  }
  const ca: string = a.canonical ?? canonicalTitle(a.title);
  const cb: string = b.canonical ?? canonicalTitle(b.title);
  if (ca !== cb) {
    return ca < cb ? -1 : 1;
  }
  if (a.link === b.link) {
    return 0;
  }
  return a.link < b.link ? -1 : 1;
}

/**
 * 64-bit FNV-1a digest of the canonical title, base36-encoded — the
 * union dedup ledger's compact key. 64 bits over a cursor lifetime's
 * worth of titles makes a collision (~1e-14 at a thousand keys)
 * negligible; the ledger guards RE-EMISSION, so a collision would drop
 * one lookalike row, never emit a duplicate (the honest cost of a
 * cursor that must stay small).
 */
export function titleDigest(title: string): string {
  const canonical: string = canonicalTitle(title);
  // FNV-1a 64-bit over UTF-16 code units (BigInt arithmetic, the
  // deterministic hash — never Math.random, never platform seeds).
  let hash: bigint = 0xcbf29ce484222325n;
  for (let i: number = 0; i < canonical.length; i += 1) {
    hash ^= BigInt(canonical.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(36);
}

/**
 * Unit tests for the union search relevance ladder
 * (server/src/api/search-ranking.ts) — the deterministic ranking the
 * all-sites union takes its pages in. Every tier and every intra-tier
 * key is pinned; the ladder must be a TOTAL order (no two distinct
 * rows compare 0) and a pure function of the rows (no fan-out order,
 * no clock, no randomness).
 */
import { describe, expect, it } from 'vitest';
import {
  canonicalTitle,
  compareRankedEntries,
  isDeprioritized,
  titleDigest,
  titleMatchTier,
  type MatchTier,
  type RankableEntry,
} from '../../src/api/search-ranking.js';

interface RowSpec {
  readonly title: string;
  readonly numChapter?: number;
  readonly status?: string;
  readonly site?: string;
  readonly siteName?: string;
  readonly link?: string;
  readonly tier?: MatchTier;
}

function row(spec: RowSpec): RankableEntry {
  return {
    title: spec.title,
    numChapter: spec.numChapter ?? 10,
    status: spec.status ?? 'Ongoing',
    site: spec.site ?? 'a'.repeat(32),
    siteName: spec.siteName ?? 'SiteA',
    link: spec.link ?? '/a/1',
    tier: spec.tier ?? titleMatchTier('tower dungeon', spec.title),
  };
}

describe('canonicalTitle — case/punctuation-normalized form', () => {
  it('folds case, strips punctuation/symbols, collapses whitespace', () => {
    expect(canonicalTitle('  Tower   Dungeon! ')).toBe('tower dungeon');
    expect(canonicalTitle('Tower-Dungeon')).toBe('tower dungeon');
    expect(canonicalTitle('TOWER, DUNGEON??')).toBe('tower dungeon');
    expect(canonicalTitle('「Tower Dungeon」')).toBe('tower dungeon');
    expect(canonicalTitle('Boukensha Party o Tsuihou shita')).toBe(
      'boukensha party o tsuihou shita',
    );
  });

  it('is the dedup key basis: same family canonicalizes equal', () => {
    expect(canonicalTitle('Necromancer Survival')).toBe(canonicalTitle('necromancer  survival'));
    expect(titleDigest('Necromancer Survival')).toBe(titleDigest('necromancer  survival'));
    // Different families digest differently (99.999…% — pinned for the
    // fixture strings; collisions are the documented negligible risk).
    expect(titleDigest('Necromancer Survival')).not.toBe(titleDigest('Tower Dungeon'));
  });
});

describe('titleMatchTier — the tier ladder', () => {
  const q = 'tower dungeon';

  it('exact: canonical equality', () => {
    expect(titleMatchTier(q, 'Tower Dungeon')).toBe('exact');
    expect(titleMatchTier(q, 'tower   dungeon')).toBe('exact');
    expect(titleMatchTier(q, 'Tower-Dungeon!')).toBe('exact');
  });

  it('prefix: canonical title starts with the canonical query', () => {
    expect(titleMatchTier(q, 'Tower Dungeon Rising')).toBe('prefix');
    expect(titleMatchTier(q, 'Tower Dungeon of the End')).toBe('prefix');
  });

  it('word-boundary: the query occupies whole delimited words', () => {
    expect(titleMatchTier(q, 'Climbing the Tower Dungeon')).toBe('word-boundary');
    expect(titleMatchTier(q, 'A Tower, A Dungeon')).not.toBe('word-boundary');
  });

  it('substring: the query appears mid-word', () => {
    expect(titleMatchTier(q, 'Sometower Dungeon')).toBe('substring');
    expect(titleMatchTier(q, 'ATower Dungeon')).toBe('substring');
    expect(titleMatchTier(q, 'The Tower Dungeon Chronicle')).toBe('word-boundary');
  });

  it('filter: the title has no relation to the query', () => {
    expect(titleMatchTier(q, 'Admission is a Waste of Time')).toBe('filter');
    expect(titleMatchTier('', 'Anything')).toBe('filter');
  });

  it('every tier strictly outranks the next in the comparator', () => {
    const tiers: MatchTier[] = ['exact', 'prefix', 'word-boundary', 'substring', 'filter'];
    for (let i = 0; i < tiers.length - 1; i += 1) {
      const better = row({ title: 'x', tier: tiers[i] as MatchTier, link: '/a/better' });
      const worse = row({ title: 'y', tier: tiers[i + 1] as MatchTier, link: '/a/worse' });
      expect(compareRankedEntries(better, worse)).toBeLessThan(0);
      expect(compareRankedEntries(worse, better)).toBeGreaterThan(0);
    }
  });
});

describe('isDeprioritized — zero-chapter / "Updating" rows', () => {
  it('flags zero chapters and Updating status (case/spacing-tolerant)', () => {
    expect(isDeprioritized({ numChapter: 0, status: 'Ongoing' })).toBe(true);
    expect(isDeprioritized({ numChapter: 5, status: 'Updating' })).toBe(true);
    expect(isDeprioritized({ numChapter: 5, status: ' updating ' })).toBe(true);
    expect(isDeprioritized({ numChapter: 5, status: 'UPDATING' })).toBe(true);
    expect(isDeprioritized({ numChapter: 5, status: 'Ongoing' })).toBe(false);
  });

  it('sinks de-prioritized rows below every healthy row of the same tier', () => {
    const healthy = row({ title: 'Tower Dungeon', numChapter: 2, status: 'Ongoing' });
    const updating = row({ title: 'Tower Dungeon Mirror', numChapter: 900, status: 'Updating' });
    const zeroChapter = row({ title: 'Tower Dungeon Another', numChapter: 0 });
    expect(compareRankedEntries(updating, healthy)).toBeGreaterThan(0);
    expect(compareRankedEntries(zeroChapter, healthy)).toBeGreaterThan(0);
    // Among the de-prioritized themselves the chapter tiebreak still
    // orders (they are never hidden, just sunk).
    expect(compareRankedEntries(zeroChapter, updating)).toBeGreaterThan(0);
  });
});

describe('compareRankedEntries — intra-tier keys (the total order)', () => {
  it('chapter count DESC breaks tier ties (the "real series" proxy)', () => {
    const big = row({ title: 'Tower Dungeon', numChapter: 120, siteName: 'SiteB', site: 'b'.repeat(32) });
    const small = row({ title: 'Tower Dungeon Rising', numChapter: 3, siteName: 'SiteA' });
    expect(compareRankedEntries(big, small)).toBeLessThan(0);
    expect(compareRankedEntries(small, big)).toBeGreaterThan(0);
  });

  it('site NAME is the next tiebreak (then site id)', () => {
    const a = row({ title: 'Tower Dungeon', siteName: 'MangaA', site: 'a'.repeat(32) });
    const b = row({ title: 'Tower Dungeon', siteName: 'MangaB', site: 'b'.repeat(32) });
    expect(compareRankedEntries(a, b)).toBeLessThan(0);
    // Same name → site id.
    const a2 = row({ title: 'Tower Dungeon', siteName: 'MangaA', site: 'b'.repeat(32) });
    expect(compareRankedEntries(a, a2)).toBeLessThan(0);
  });

  it('canonical title, then link, complete the total order', () => {
    const x = row({ title: 'Tower Dungeon', link: '/a/1' });
    const y = row({ title: 'Tower Dungeon', link: '/a/2' });
    expect(compareRankedEntries(x, y)).toBeLessThan(0);
    expect(compareRankedEntries(x, x)).toBe(0);
  });

  it('is a strict total order over a seeded fixture permutation sweep', () => {
    const rows: RankableEntry[] = [
      row({ title: 'Tower Dungeon', numChapter: 120, siteName: 'MangaDex', site: 'd'.repeat(32), link: '/d/1' }),
      row({ title: 'Tower Dungeon', numChapter: 90, siteName: 'MangaKatana', site: 'k'.repeat(32), link: '/k/1' }),
      row({ title: 'Tower Dungeon Rising', numChapter: 40, siteName: 'MangaDex', site: 'd'.repeat(32), link: '/d/2' }),
      row({ title: 'Climbing the Tower Dungeon', numChapter: 12, siteName: 'MangaA', site: 'a'.repeat(32), link: '/a/1' }),
      row({ title: 'Sometower Dungeon', numChapter: 9, siteName: 'MangaB', site: 'b'.repeat(32), link: '/b/1' }),
      row({ title: 'Admission is a Waste of Time', numChapter: 200, siteName: 'MangaC', site: 'c'.repeat(32), link: '/c/1' }),
      row({ title: 'Tower Dungeon Zero', numChapter: 0, siteName: 'MangaA', site: 'a'.repeat(32), link: '/a/2' }),
      row({ title: 'Tower Dungeon Upd', numChapter: 55, status: 'Updating', siteName: 'MangaB', site: 'b'.repeat(32), link: '/b/2' }),
    ];
    // The concrete ladder for a richer fixture is asserted by the
    // union test (search-all-sites-ranked.test.ts); here the property
    // is the strict total order itself.
    const sorted = [...rows].sort(compareRankedEntries);
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        expect(compareRankedEntries(sorted[i] as RankableEntry, sorted[j] as RankableEntry)).toBeLessThan(0);
      }
    }
    // Deterministic under input permutation.
    const lcg = (seed: number): (() => number) => {
      let s = seed;
      return (): number => {
        s = (s * 1664525 + 1013904223) % 4294967296;
        return s / 4294967296;
      };
    };
    const rand = lcg(20261205);
    for (let sweep = 0; sweep < 25; sweep += 1) {
      const shuffled = [...rows];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = shuffled[i] as RankableEntry;
        shuffled[i] = shuffled[j] as RankableEntry;
        shuffled[j] = tmp;
      }
      expect(shuffled.sort(compareRankedEntries).map((r) => r.link)).toEqual(
        sorted.map((r) => r.link),
      );
    }
  });
});

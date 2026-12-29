import { describe, expect, it } from 'vitest';
import { chapterLinkKey, hostRelativeUrl, linkOriginKey } from '../../src/engine/facade.js';

/**
 * The ONE chapter/manga link normalisation (engine/link-normalize.ts —
 * FMD2 RemoveHostFromURL, uBaseUnit.pas:969-972 over the verbatim SplitURL
 * port). Shared by the favorites transfer (story 53) and the stored
 * chapter-link form (story 55): every URL variant of one link collapses.
 */
describe('link-normalize', () => {
  const VARIANTS = [
    '/manga/one-piece/c1',
    'https://mangakatana.com/manga/one-piece/c1',
    'http://mangakatana.com/manga/one-piece/c1',
    'https://www.mangakatana.com/manga/one-piece/c1',
    'https://MangaKatana.COM/manga/one-piece/c1',
    'https://mangakatana.com:443/manga/one-piece/c1',
    'http://www.mangakatana.com:8080/manga/one-piece/c1',
    '//mangakatana.com/manga/one-piece/c1',
    '  https://mangakatana.com/Manga/One-Piece/C1  ',
  ];

  it('relative vs absolute, http vs https, www, host case, port: one chapterLinkKey', () => {
    expect(new Set(VARIANTS.map(chapterLinkKey))).toEqual(new Set(['/manga/one-piece/c1']));
  });

  it('hostRelativeUrl is the stored form: host off, path case and query kept', () => {
    expect(hostRelativeUrl('https://www.site.example:443/Manga/X/c1?page=2')).toBe('/Manga/X/c1?page=2');
    expect(hostRelativeUrl('/Manga/X/c1')).toBe('/Manga/X/c1');
  });

  it('linkOriginKey: same site across scheme / www / case / port; undefined for a relative link; other sites differ', () => {
    const keys = new Set(VARIANTS.slice(1).map(linkOriginKey));
    expect(keys).toEqual(new Set(['mangakatana.com']));
    expect(linkOriginKey('/manga/one-piece/c1')).toBeUndefined();
    expect(linkOriginKey('https://cdn.mangakatana.com/x')).toBe('cdn.mangakatana.com');
    expect(linkOriginKey('https://mirror.example/manga/one-piece/c1')).not.toBe('mangakatana.com');
  });
});

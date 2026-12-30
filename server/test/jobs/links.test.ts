/**
 * The shared link forms (A-P1-2, PR #39 review; story 53's transfer
 * matching uses the same pair): chapter links stored host-relative with
 * FMD2's exact RemoveHostFromURL semantics (uBaseUnit.pas:969-972 —
 * SplitURL's path part), manga URLs absolute (MaybeFillHost).
 */
import { describe, expect, it } from 'vitest';
import { absoluteMangaUrl, storedChapterLink } from '../../src/jobs/links.js';

describe('storedChapterLink — RemoveHostFromURL', () => {
  it.each([
    ['https://mangakatana.com/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['http://mangakatana.com/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['https://www.mangakatana.com/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['https://MangaKatana.COM/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['https://mangakatana.com:443/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['http://mirror.example:8080/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['//mangakatana.com/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['/manga/one-piece.49/c3', '/manga/one-piece.49/c3'],
    ['https://site.example/read?id=7&ch=3', '/read?id=7&ch=3'],
  ])('%s → %s', (input, expected) => {
    expect(storedChapterLink(input)).toBe(expected);
  });

  it('is idempotent (stored links stay as they are)', () => {
    const once = storedChapterLink('http://www.Site.example:81/a/b?c=1');
    expect(storedChapterLink(once)).toBe(once);
  });

  it('a link that is only a host keeps its input (FMD2 would drop it; an enqueue needs a link)', () => {
    expect(storedChapterLink('https://site.example')).toBe('https://site.example');
  });
});

describe('absoluteMangaUrl — MaybeFillHost', () => {
  it('joins a host-relative url to the module RootURL and passes absolute ones', () => {
    expect(absoluteMangaUrl('https://site.example', '/manga/x')).toBe('https://site.example/manga/x');
    expect(absoluteMangaUrl('https://site.example', 'https://other.example/m')).toBe('https://other.example/m');
    expect(absoluteMangaUrl(undefined, '/manga/x')).toBe('/manga/x');
  });
});

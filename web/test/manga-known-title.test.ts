/**
 * The follow title on the manga page (tsk-basic-spiral-tramps): GetInfo's
 * empty-title placeholder 'N/A' (uData.pas:137) must not beat the title
 * the page was opened with (MangaPage used `info.title ?? routeTitle`).
 */
import { describe, expect, it } from 'vitest';
import { knownTitle } from '../src/pages/MangaPage';

describe('knownTitle', () => {
  it('prefers the site title, falls back to the route title for the N/A placeholder', () => {
    expect(knownTitle('One Piece', 'One Piece Party')).toBe('One Piece');
    expect(knownTitle('N/A', 'One Piece Party')).toBe('One Piece Party');
    expect(knownTitle(undefined, 'One Piece Party')).toBe('One Piece Party');
    expect(knownTitle('N/A', '')).toBe('');
  });
});

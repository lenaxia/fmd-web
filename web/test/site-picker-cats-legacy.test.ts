/**
 * Story 46 (PR #14 review round-1 item 9): the picker's category facets
 * are keyed by display label since story 29 ('H-Sites' and 'Adult' are
 * one 'Adult' chip), so an older `?cats=H-Sites` deep link must map to
 * that label rather than silently drop its filter.
 */
import { describe, expect, it } from 'vitest';
import { parseCatsParam } from '../src/pages/SitePickerPage';

describe('parseCatsParam: old raw-category deep links', (): void => {
  const valid = ['Adult', 'English', 'Unknown'];

  it('cats=H-Sites selects the Adult chip', (): void => {
    expect(parseCatsParam({ cats: 'H-Sites' }, valid)).toEqual(['Adult']);
  });

  it('both adult ids collapse to one selection; labels still pass through', (): void => {
    expect(parseCatsParam({ cats: 'English,H-Sites,Adult' }, valid)).toEqual(['English', 'Adult']);
  });

  it('unknown categories are still dropped', (): void => {
    expect(parseCatsParam({ cats: 'Klingon' }, valid)).toEqual([]);
  });
});

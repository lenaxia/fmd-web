/**
 * Site-management surface units ([cozy-piano-verifies] R1/R3/R5):
 * the shared URL vocabulary (the canonical surface =
 * Settings → Websites; the install view = catalog=missing with the
 * origin riding as `from`) and the NAME-DEDUP collapse over mirror
 * module ids (the representative rules: preferred member, then a
 * `prefer`-promoted member — the scope list's currently-selected
 * mirror — then first-seen).
 */
import { describe, expect, it } from 'vitest';
import {
  dedupeModulesByName,
  installableSitesUrl,
  originLabel,
  siteManagementQuery,
  siteManagementUrl,
} from '../src/state/site-management';
import { moduleFixture } from './fixtures';

describe('site-management URL vocabulary', (): void => {
  it('the install view is the registry filtered to installable, carrying the origin', (): void => {
    const from = '#/browse?q=quest';
    expect(siteManagementQuery({ catalog: 'missing', from })).toEqual({
      section: 'websites',
      catalog: 'missing',
      from,
    });
    expect(installableSitesUrl(from)).toBe(
      `#/settings?${new URLSearchParams({ section: 'websites', catalog: 'missing', from }).toString()}`,
    );
  });

  it('the manage view is the unfiltered registry; from is optional and dropped when empty', (): void => {
    expect(siteManagementQuery({})).toEqual({ section: 'websites' });
    expect(siteManagementQuery({ from: '' })).toEqual({ section: 'websites' });
    expect(siteManagementUrl()).toBe('#/settings?section=websites');
    expect(siteManagementUrl('#/browse')).toBe(
      `#/settings?${new URLSearchParams({ section: 'websites', from: '#/browse' }).toString()}`,
    );
  });

  it('originLabel names the surface the return goes to', (): void => {
    expect(originLabel('#/browse?q=quest')).toBe('search');
    expect(originLabel('#/inbox')).toBe('the inbox');
    expect(originLabel('#/favorites')).toBe('favorites');
    expect(originLabel(undefined)).toBe('where you were');
    expect(originLabel('#/manga?module=x')).toBe('the manga page');
  });
});

describe('dedupeModulesByName (R3 mirror collapse)', (): void => {
  const mirrors = [
    moduleFixture({ id: 'a'.repeat(32), name: 'MangaPark' }),
    moduleFixture({ id: 'b'.repeat(32), name: 'MangaPark' }),
    moduleFixture({ id: 'c'.repeat(32), name: 'MangaPark' }),
    moduleFixture({ id: 'd'.repeat(32), name: 'UniqueSite' }),
  ];

  it('collapses mirror ids to one group with the count; unique names stay 1', (): void => {
    const groups = dedupeModulesByName(mirrors);
    expect(groups.map((g): readonly [string, number] => [g.module.name, g.count])).toEqual([
      ['MangaPark', 3],
      ['UniqueSite', 1],
    ]);
    const [mangaPark] = groups;
    expect(mangaPark?.mirrors).toHaveLength(3);
  });

  it('a preferred member becomes the representative (canonical order wins)', (): void => {
    const withPreferred = [
      moduleFixture({ id: 'a'.repeat(32), name: 'MangaPark' }),
      moduleFixture({ id: 'b'.repeat(32), name: 'MangaPark', preferred: true }),
    ];
    const [group] = dedupeModulesByName(withPreferred);
    expect(group?.module.id).toBe('b'.repeat(32));
  });

  it('the prefer callback promotes any member (the scope list: a SELECTED mirror)', (): void => {
    const groups = dedupeModulesByName(mirrors, (m): boolean => m.id === 'c'.repeat(32));
    const [group] = groups;
    expect(group?.module.id).toBe('c'.repeat(32));
    expect(group?.count).toBe(3);
  });

  it('an empty list dedupes to empty', (): void => {
    expect(dedupeModulesByName([])).toEqual([]);
  });
});

// @vitest-environment jsdom
/**
 * L-09 (desktop dry-run): adult sites no longer lead the site lists, and
 * Transfer site picks its target from a searchable list.
 *
 * - Browse → sites (`buildPickerItems` / `categoryFacets`): the Adult
 *   group sorts after every other category (A→Z put it right below
 *   Preferred);
 * - Settings → Sites facets: Standard before Adult, the Adult language
 *   chip after the real languages (the grouped list is covered in
 *   settings-websites-facets.test.tsx);
 * - Transfer site: a search box narrows the 454 sites by name; sites
 *   with an installed catalog (the ones a mapping can match) rank first,
 *   Adult sites last; picking one runs the mapping preview.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildPickerItems, categoryFacets } from '../src/pages/SitePickerPage';
import { EMPTY_MODULE_FILTER, facetCounts } from '../src/state/module-facets';
import { TransferDialog } from '../src/components/favorites/TransferDialog';
import { rankTransferTargets } from '../src/components/favorites/TargetSitePicker';
import type { FavoriteT, ModuleSummaryT } from '../src/api/hooks';
import { moduleFixture } from './fixtures';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { SettingsPage } from '../src/pages/SettingsPage';
import { SearchHomePage } from '../src/pages/SearchHomePage';

autoCleanup();

function site(id: string, name: string, category: string, catalogInstalled = false): ModuleSummaryT {
  return moduleFixture({ id: id.repeat(32).slice(0, 32), name, category, catalogInstalled });
}

const REGISTRY: readonly ModuleSummaryT[] = [
  site('1', '18Kami', 'H-Sites'),
  site('2', 'AllPornComic', 'Adult', true),
  site('3', 'MangaKatana', 'English', true),
  site('4', 'MangaKakalot', 'English'),
  site('5', 'Asura Scans', 'English-Scanlation'),
  site('6', 'RawDex', 'Raw'),
  site('7', '9hentai', 'H-Sites'),
];

describe('L-09: SFW first in the site lists', (): void => {
  it('Browse → sites: the Adult group is the last group, below every other category', (): void => {
    const headers = buildPickerItems(REGISTRY, '')
      .filter((item) => item.kind === 'header')
      .map((item) => (item.kind === 'header' ? item.category : ''));
    expect(headers).toEqual(['English', 'English-Scanlation', 'Raw', 'Adult']);
    // with preferred sites pinned, Adult still comes last
    const pinned = buildPickerItems(REGISTRY, '', [], [REGISTRY[2]!.id])
      .filter((item) => item.kind === 'header')
      .map((item) => (item.kind === 'header' ? item.category : ''));
    expect(pinned).toEqual(['Preferred', 'English', 'English-Scanlation', 'Raw', 'Adult']);
  });

  it('Browse → sites: the category chips list Adult last', (): void => {
    expect(categoryFacets(REGISTRY).map((facet) => facet.category)).toEqual(['English', 'English-Scanlation', 'Raw', 'Adult']);
  });

  it('Settings → Sites facets: Standard before Adult; the Adult language chip after the languages', (): void => {
    const groups = facetCounts(REGISTRY, EMPTY_MODULE_FILTER);
    expect(groups.h.map((value) => value.value)).toEqual(['safe', 'h']);
    expect(groups.lang.map((value) => value.value).at(-1)).toBe('Adult');
  });
});

describe('L-09: Transfer site picks from a searchable, ranked list', (): void => {
  it('ranks catalog-ready sites first, then the rest, Adult last; excludes the current site; filters by name', (): void => {
    const groups = rankTransferTargets(REGISTRY, REGISTRY[3]!.id, '');
    expect(groups.map((group) => [group.label, group.sites.map((module) => module.name)])).toEqual([
      ['Catalog ready', ['MangaKatana']],
      ['No catalog yet', ['Asura Scans', 'RawDex']],
      ['Adult', ['AllPornComic', '18Kami', '9hentai']],
    ]);
    expect(rankTransferTargets(REGISTRY, undefined, 'manga').flatMap((group) => group.sites.map((m) => m.name))).toEqual([
      'MangaKatana',
      'MangaKakalot',
    ]);
  });

  it('the dialog has a search box (no 454-option select); typing narrows, picking runs the preview', async (): Promise<void> => {
    const big: ModuleSummaryT[] = [...REGISTRY];
    for (let i = 0; i < 450; i += 1) {
      big.push(moduleFixture({ id: `f${String(i).padStart(31, '0')}`, name: `Filler ${String(i)}`, category: 'English', catalogInstalled: false }));
    }
    const favorite = {
      id: 'fav-1',
      moduleId: REGISTRY[3]!.id,
      url: 'https://mangakakalot.example/one-piece',
      title: 'One Piece',
    } as unknown as FavoriteT;
    const { fetch, requests } = mockFetch([
      {
        method: 'POST',
        match: (url): boolean => url.pathname === '/api/favorites/fav-1/transfer/preview',
        respond: (): { body: object } => ({
          body: { targetModuleId: REGISTRY[2]!.id, valid: true, targetUrl: 'https://katana.example/op', matchedTitle: 'One Piece' },
        }),
      },
    ]);
    renderWithProviders(
      <TransferDialog open favorite={favorite} modules={big} onClose={(): void => {}} onTransferred={(): void => {}} />,
      { fetch },
    );
    const dialog = await screen.findByTestId('transfer-dialog');
    expect(within(dialog).queryByRole('combobox', { name: 'Target site' })).toBeInTheDocument();
    expect(dialog.querySelector('select')).toBeNull();
    // the first option is a catalog-ready SFW site, never an adult one
    expect(within(dialog).getAllByRole('option')[0]).toHaveTextContent('MangaKatana');
    await userEvent.type(within(dialog).getByTestId('transfer-target-search'), 'katana');
    await waitFor((): void => {
      expect(within(dialog).getAllByRole('option').map((option) => option.textContent)).toEqual(['MangaKatana']);
    });
    await userEvent.click(within(dialog).getByRole('option', { name: 'MangaKatana' }));
    expect(await within(dialog).findByTestId('transfer-preview-valid')).toBeInTheDocument();
    expect(within(dialog).getByTestId('transfer-target-selected')).toHaveTextContent('MangaKatana');
    expect(requests.find((r) => r.path.endsWith('/transfer/preview'))?.body).toEqual({ targetModuleId: REGISTRY[2]!.id });
  });
});

describe('L-09: the rendered lists lead with SFW sites (review round 1)', (): void => {
  // Production-shaped counts: Adult is the 2nd-largest category (63 of 454).
  const BIG_REGISTRY: ModuleSummaryT[] = [];
  for (let i = 0; i < 40; i += 1) BIG_REGISTRY.push(site(`e${String(i)}`, `English ${String(i)}`, 'English'));
  for (let i = 0; i < 20; i += 1) BIG_REGISTRY.push(site(`a${String(i)}`, `Adult ${String(i)}`, i % 2 === 0 ? 'H-Sites' : 'Adult'));
  for (let i = 0; i < 5; i += 1) BIG_REGISTRY.push(site(`r${String(i)}`, `Raw ${String(i)}`, 'Raw'));
  for (let i = 0; i < 3; i += 1) BIG_REGISTRY.push(site(`s${String(i)}`, `Spanish ${String(i)}`, 'Spanish'));
  const routes: MockRoute[] = [
    { method: 'GET', match: (url): boolean => url.pathname === '/api/modules', respond: (): { body: object } => ({ body: { modules: BIG_REGISTRY, count: BIG_REGISTRY.length } }) },
    { method: 'GET', match: (url): boolean => url.pathname === '/api/settings', respond: (): { body: object } => ({ body: FULL_SETTINGS }) },
    { method: 'GET', match: (url): boolean => url.pathname === '/api/preferred-sites', respond: (): { body: object } => ({ body: { sites: [] } }) },
  ];

  it('Settings → Sites "H status" renders Standard before Adult', async (): Promise<void> => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<SettingsPage />, { fetch });
    const facets = await screen.findByTestId('module-facets');
    const group = within(facets).getByRole('group', { name: 'H status' });
    await waitFor((): void => {
      expect(within(group).getAllByRole('button').map((b) => b.textContent ?? '').filter((t) => /Standard|Adult/.test(t))[0]).toMatch(/^Standard/);
    });
  });

  it('Browse home "Start from a category" chips never suggest Adult (opt-in, story 29)', async (): Promise<void> => {
    const { fetch } = mockFetch(routes);
    renderWithProviders(<SearchHomePage route={{ name: 'browse', query: {} }} />, { fetch });
    const chips = await screen.findByTestId('category-quick-chips');
    await waitFor((): void => {
      expect(within(chips).getAllByRole('button').length).toBeGreaterThan(0);
    });
    const labels = within(chips).getAllByRole('button').map((b) => b.textContent);
    expect(labels[0]).toBe('English');
    expect(labels).not.toContain('Adult');
  });
});

// @vitest-environment jsdom
/**
 * Registry mirror-group signal pins ([tsk-verdant-henna-pearls] — the
 * UX-WORKFLOWS I3/R3 residual): the Settings registry keeps one row
 * PER MODULE id (enable/configure/resync are per-mirror actions), and
 * every same-name row carries the pickers' ×N annotation computed over
 * the FULL registry — fifteen MangaPark rows read as ONE site's
 * mirrors, not fifteen unrelated rows. The signal must compose with
 * the existing facets (catalog=missing, language) without touching
 * URL vocabulary, and the per-row controls must still address
 * individual module ids.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsPage } from '../src/pages/SettingsPage';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { moduleFixture } from './fixtures';

autoCleanup();

/**
 * Production shape in miniature: the fifteen-MangaPark problem — three
 * same-name mirror ids (mixed catalog state, distinct hosts), one
 * unique English site, one Raw site. Two of the three mirrors lack a
 * catalog (the production skew: ~350 of 454 rows are catalog-less
 * mirror modules).
 */
const MIRROR_A = 'a'.repeat(32);
const MIRROR_B = 'b'.repeat(32);
const MIRROR_C = 'c'.repeat(32);
const UNIQUE = 'd'.repeat(32);
const RAW = 'e'.repeat(32);
const REGISTRY = [
  moduleFixture({
    id: MIRROR_A,
    name: 'MangaPark',
    category: 'English',
    rootURL: 'https://mangapark.example',
    catalogInstalled: true,
  }),
  moduleFixture({
    id: MIRROR_B,
    name: 'MangaPark',
    category: 'English',
    rootURL: 'https://mangapark-mirror.example',
    catalogInstalled: false,
  }),
  moduleFixture({
    id: MIRROR_C,
    name: 'MangaPark',
    category: 'English',
    rootURL: 'https://mangapark-alt.example',
    catalogInstalled: false,
  }),
  moduleFixture({ id: UNIQUE, name: 'UniqueReader', category: 'English', catalogInstalled: true }),
  moduleFixture({ id: RAW, name: 'RawDex', category: 'Raw', catalogInstalled: true }),
];

function routes(extra: readonly MockRoute[] = []): MockRoute[] {
  return [
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/modules',
      respond: (): { body: object } => ({ body: { modules: REGISTRY, count: REGISTRY.length } }),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { body: object } => ({ body: { ...FULL_SETTINGS } }),
    },
    {
      method: 'PUT',
      match: (url): boolean => url.pathname === `/api/modules/${MIRROR_B}`,
      respond: (_url, body): { body: object } => ({
        body: { ...moduleFixture(), ...(body as object) },
      }),
    },
    ...extra,
  ];
}

describe('Settings registry mirror-group signal (×N, R3 registry affordance)', (): void => {
  it('every same-name row carries the ×N annotation; unique names carry none', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<SettingsPage />, { fetch });
    expect(await screen.findAllByLabelText('MangaPark: enable this site')).toHaveLength(3);
    // THREE rows, each wearing the group signal (×3 — the registry's
    // mirror count for the shared name; the tooltip wording is the
    // I1 vocabulary sweep's, the ×N glyph is the signal).
    const annotations = screen.getAllByText('×3');
    expect(annotations).toHaveLength(3);
    // Each signal sits on its own per-module row (per-id anchors).
    for (const id of [MIRROR_A, MIRROR_B, MIRROR_C]) {
      const row = document.getElementById(`module-row-${id}`);
      expect(row).not.toBeNull();
      expect(within(row as HTMLElement).getByText('×3')).toBeVisible();
    }
    // Unique names render NO signal (a lone ×1 would be noise).
    const uniqueRow = document.getElementById(`module-row-${UNIQUE}`) as HTMLElement;
    expect(within(uniqueRow).queryByText(/^×\d+$/)).not.toBeInTheDocument();
  });

  it('per-row controls still address individual module ids (enable checkbox PUTs one id)', async (): Promise<void> => {
    const { fetch, requests } = mockFetch(routes());
    renderWithProviders(<SettingsPage />, { fetch });
    expect(await screen.findAllByLabelText('MangaPark: enable this site')).toHaveLength(3);
    // The registry-level per-id control anchors: enable checkbox,
    // resync (installed mirrors only), install (missing mirrors only).
    expect(document.getElementById(`enabled-${MIRROR_A}`)).not.toBeNull();
    expect(document.getElementById(`enabled-${MIRROR_B}`)).not.toBeNull();
    expect(document.getElementById(`enabled-${MIRROR_C}`)).not.toBeNull();
    expect(screen.getByTestId(`resync-catalog-${MIRROR_A}`)).toBeVisible();
    expect(screen.queryByTestId(`resync-catalog-${MIRROR_B}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`install-catalog-${MIRROR_B}`)).toBeVisible();
    expect(screen.getByTestId(`install-catalog-${MIRROR_C}`)).toBeVisible();

    // Toggling ONE mirror's checkbox addresses that module id only —
    // the group signal never collapses the management granularity.
    const mirrorB = document.getElementById(`enabled-${MIRROR_B}`) as HTMLInputElement;
    await userEvent.click(mirrorB);
    await waitFor((): void => {
      expect(requests.filter((r): boolean => r.method === 'PUT')).toHaveLength(1);
    });
    const put = requests.find((r): boolean => r.method === 'PUT');
    expect(put?.path).toBe(`/api/modules/${MIRROR_B}`);
    expect(put?.body).toEqual({ enabled: false });
  });

  it('the signal survives the catalog=missing facet with the FULL registry count (registry truth, not view truth)', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<SettingsPage />, { fetch, hash: '#/settings?catalog=missing' });
    // The R1 installable view: only the two catalog-less mirrors show.
    expect(await screen.findByTestId(`install-catalog-${MIRROR_B}`)).toBeVisible();
    expect(screen.queryByTestId(`module-row-${MIRROR_A}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`module-row-${UNIQUE}`)).not.toBeInTheDocument();
    // ...but the ×N stays ×3 — the site's TRUE mirror count, not the
    // filtered row count (a ×2 would claim the site lost a mirror).
    expect(screen.getAllByText('×3')).toHaveLength(2);
  });

  it('a language facet keeps the signal and the URL vocabulary untouched', async (): Promise<void> => {
    const { fetch } = mockFetch(routes());
    renderWithProviders(<SettingsPage />, { fetch });
    const facets = await screen.findByTestId('module-facets');
    await userEvent.click(within(facets).getByRole('button', { name: /English 4/ }));
    await waitFor((): void => {
      expect(globalThis.location.hash).toBe('#/settings?lang=English');
    });
    // The English view still carries all three same-name rows, each ×3.
    expect(screen.getAllByText('×3')).toHaveLength(3);
    expect(screen.queryByTestId(`module-row-${RAW}`)).not.toBeInTheDocument();
  });
});

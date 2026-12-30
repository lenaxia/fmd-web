/**
 * P2-2 (story 55): a paste-URL Follow on a site whose series page is
 * challenged (GetInfo title 'N/A', chapters still listed) saved the
 * series as "N/A". FMD2 seeds MangaInfo.Title from the manga-list row
 * (uGetMangaInfosThread.pas:71-77); here the installed catalog's row for
 * the link supplies the title the site did not.
 *
 * The REAL CatalogFileStore over a REAL SQLite catalog (masterlist
 * PRIMARY KEY lookup), the decorator the runtime wraps its info service
 * with, and POST /api/info + POST /api/jobs/download through buildApp.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NormalizedInfo } from '@fmd/contract';
import { CatalogFileStore } from '../../src/sync/db/catalog-store.js';
import { withCatalogTitleFallback } from '../../src/api/info-title.js';
import { createCatalogDb } from '../sync/db/fixtures.js';
import { buildHarness, FakeInfoService, MODULE_A_ID } from './helpers.js';

const MANGA_URL = 'https://ex.org/manga/pirate-recipes';

function challenged(title: string): FakeInfoService {
  return new (class extends FakeInfoService {
    public override async getInfo(moduleId: string, url: string): Promise<NormalizedInfo> {
      return { ...(await super.getInfo(moduleId, url)), title };
    }
  })([MODULE_A_ID]);
}

describe('GetInfo title fallback from the installed catalog (P2-2)', () => {
  let tmp: string;
  let store: CatalogFileStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync('/tmp/opencode/info-title-');
    createCatalogDb(path.join(tmp, 'catalogs', `${MODULE_A_ID}.db`), [
      { link: '/manga/pirate-recipes', title: 'One Piece: Pirate Recipes', jdn: 2460000 },
      { link: '/manga/other', title: 'Other', jdn: 2460000 },
    ]);
    store = new CatalogFileStore({ dataDir: tmp });
  });

  afterEach(() => {
    store.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('the store finds a row by its host-relative link (and nothing for an unknown link or catalog)', () => {
    expect(store.titleForLink(MODULE_A_ID, '/manga/pirate-recipes')).toBe('One Piece: Pirate Recipes');
    expect(store.titleForLink(MODULE_A_ID, '/manga/nope')).toBeUndefined();
    expect(store.titleForLink('f'.repeat(32), '/manga/pirate-recipes')).toBeUndefined();
  });

  it("an 'N/A' title takes the catalog row's title; a real site title is kept", async () => {
    const fallback = withCatalogTitleFallback(challenged('N/A'), store);
    expect((await fallback.getInfo(MODULE_A_ID, MANGA_URL)).title).toBe('One Piece: Pirate Recipes');
    const real = withCatalogTitleFallback(challenged('Site Title'), store);
    expect((await real.getInfo(MODULE_A_ID, MANGA_URL)).title).toBe('Site Title');
    // no catalog row → the placeholder stays (the UI and the favorites
    // route already treat it as "no title")
    expect((await fallback.getInfo(MODULE_A_ID, 'https://ex.org/manga/unlisted')).title).toBe('N/A');
  });

  it('POST /api/info (the paste preview) and a title-less job show the catalog title', async () => {
    const h = buildHarness({ info: withCatalogTitleFallback(challenged('N/A'), store) as FakeInfoService });
    const info = await h.app.inject({
      method: 'POST',
      url: '/api/info',
      payload: { moduleId: MODULE_A_ID, url: MANGA_URL },
    });
    expect(info.statusCode).toBe(200);
    expect(info.json().title).toBe('One Piece: Pirate Recipes');
    const job = await h.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: { moduleId: MODULE_A_ID, mangaUrl: MANGA_URL, chapterLink: '/ch/1' },
    });
    expect(job.statusCode).toBe(201);
    expect(job.json().job.payload.mangaTitle).toBe('One Piece: Pirate Recipes');
  });
});

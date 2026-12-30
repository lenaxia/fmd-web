import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NormalizedInfo } from '@fmd/contract';
import { bootScriptedRuntime, pageHooks, SCRIPTED_MODULE_ID, type ScriptedBoot } from './scripted-runtime.js';
import { startCountingOrigin, type CountingOrigin } from '../engine/shims/outbound-fixtures.js';

/**
 * Story 61 (the MangaPill covers P3 from the 0.5.0 rc audits onward):
 * MangaPill's GetInfo returns covers on cdn.readdetectiveconan.com, a
 * different registrable domain from its RootURL, and /api/cover refused
 * every one with 400 "cover url host … is not permitted". FMD2 fetches
 * whatever CoverLink the module returned (uGetMangaInfosThread.pas:143-147).
 *
 * The cover proxy now admits a url the addressed module itself returned:
 * from any GetInfo since boot, or stored on a favorite. By exact
 * (token-free) url, never by host, so it is still no open proxy.
 *
 * The scripted module has an empty RootURL, so the loopback origin is
 * off-domain for it, exactly like MangaPill's CDN.
 */

const MANGA_URL = 'https://site.test/manga/1';
let origin: CountingOrigin;
let coverLink = '';
/** What GetInfo answers as the cover (boot 2 answers none, so nothing re-vouches it). */
let infoCover = '';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-cover-vouched-'));

function info(_moduleId: string, url: string): Promise<NormalizedInfo> {
  return Promise.resolve({
    title: 'Vouched Manga',
    altTitles: '',
    authors: '',
    artists: '',
    genres: '',
    status: '',
    summary: '',
    coverLink: infoCover,
    url,
    link: '/manga/1',
    chapterLinks: ['/manga/1/c1'],
    chapterNames: ['Chapter 1'],
    numChapter: 1,
  });
}

function coverPath(url: string, moduleId = SCRIPTED_MODULE_ID): string {
  return `/api/cover?moduleId=${moduleId}&url=${encodeURIComponent(url)}`;
}

async function boot(): Promise<ScriptedBoot> {
  return bootScriptedRuntime(async () => pageHooks(origin.base), { dataDir, info });
}

beforeAll(async (): Promise<void> => {
  origin = await startCountingOrigin();
  coverLink = `${origin.base}/img/cover.webp?h=0197`;
  infoCover = coverLink;
});

afterAll(async (): Promise<void> => {
  await origin.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('the cover proxy admits covers the module returned (story 61)', (): void => {
  it('refuses an off-domain cover before GetInfo returned it, serves it after, and keeps refusing other urls on that host', async (): Promise<void> => {
    const app = await boot();
    try {
      const before = await app.runtime.app.inject({ method: 'GET', url: coverPath(coverLink) });
      expect(before.statusCode).toBe(400);
      expect(before.json()).toMatchObject({ error: { code: 'bad_request' } });
      expect(origin.paths()).not.toContain('/img/cover.webp?h=0197');

      const preview = await app.runtime.app.inject({
        method: 'POST',
        url: '/api/info',
        payload: { moduleId: SCRIPTED_MODULE_ID, url: MANGA_URL },
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ coverLink });

      const after = await app.runtime.app.inject({ method: 'GET', url: coverPath(coverLink) });
      expect(after.statusCode).toBe(200);
      expect(after.headers['content-type']).toBe('image/png');
      expect(origin.paths()).toContain('/img/cover.webp?h=0197');

      // Exact url, not the host: another image on the same CDN stays refused.
      const sibling = await app.runtime.app.inject({ method: 'GET', url: coverPath(`${origin.base}/img/other.png`) });
      expect(sibling.statusCode).toBe(400);
      expect(origin.paths()).not.toContain('/img/other.png');
      // And it is bound to the module that returned it.
      const otherModule = await app.runtime.app.inject({ method: 'GET', url: coverPath(coverLink, 'b'.repeat(32)) });
      expect(otherModule.statusCode).toBe(404);

      // Follow: the favorite stores the cover for the next boot.
      const follow = await app.runtime.app.inject({
        method: 'POST',
        url: '/api/favorites',
        payload: { moduleId: SCRIPTED_MODULE_ID, url: MANGA_URL, title: 'Vouched Manga' },
      });
      expect(follow.statusCode).toBe(201);
    } finally {
      await app.dispose();
    }
  }, 30_000);

  it('after a restart, a favorite\'s stored cover is served before any GetInfo ran', async (): Promise<void> => {
    // Any GetInfo in this process (the startup favorites check) answers
    // no cover, and an empty live cover never replaces the stored one.
    infoCover = '';
    const app = await boot();
    try {
      const list = await app.runtime.app.inject({ method: 'GET', url: '/api/favorites' });
      expect(list.json()).toMatchObject({ favorites: [{ coverLink }] });
      const res = await app.runtime.app.inject({ method: 'GET', url: coverPath(coverLink) });
      expect(res.statusCode).toBe(200);
      const sibling = await app.runtime.app.inject({ method: 'GET', url: coverPath(`${origin.base}/img/other.png`) });
      expect(sibling.statusCode).toBe(400);
    } finally {
      await app.dispose();
    }
  }, 30_000);
});

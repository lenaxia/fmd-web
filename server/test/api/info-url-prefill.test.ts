/**
 * Paste-URL follow end-to-end over the REAL engine (tsk-basic-spiral-tramps):
 * POST /api/info {url} (host resolution) → POST /api/favorites with the
 * info's url/title, exactly what PasteUrlAdd does. Before the GetInfo URL
 * prefill (uData.pas:105) MangaPill answered `url: ""` and the follow
 * died as 400 'invalid favorite body'. Also pins: an anti-bot 403 is a
 * 502 upstream_error that is NOT cached as a success, and the 'N/A'
 * placeholder title never lands in a favorite.
 *
 * Offline: FakeInfoService's seam delegates to EngineInfoService running
 * the real MangaPill.lua over recorded fixtures.
 */
import type { NormalizedInfo } from '@fmd/contract';
import { describe, expect, it } from 'vitest';
import type { EngineInfoService } from '../../src/engine/services/module-info.js';
import type { RegistrationRecord } from '../../src/engine/registry/capabilities.js';
import type { RecordedResponse } from '../../src/engine/shims/http-shim.js';
import {
  cloudflare403,
  fmd2InfoService,
  MANGAPILL_ID,
  MANGAPILL_PAGE,
  MANGAPILL_URL,
  mangaPillRegistration,
  mangaPillService,
  MANGATOWN_URL,
  mangaTownRegistration,
} from '../engine/services/mangapill-fixture.js';
import { buildHarness, expectEnvelope, FakeInfoService, type Harness } from './helpers.js';

class EngineBackedInfo extends FakeInfoService {
  constructor(private readonly engine: EngineInfoService, moduleId: string = MANGAPILL_ID) {
    super([moduleId]);
  }

  override async getInfo(moduleId: string, url: string): Promise<NormalizedInfo> {
    this.calls.push({ moduleId, url });
    return this.engine.getInfo(moduleId, url);
  }
}

async function withHarness(
  responses: RecordedResponse[],
  run: (h: Harness, info: EngineBackedInfo) => Promise<void>,
  registration: RegistrationRecord = mangaPillRegistration(),
): Promise<void> {
  const engine = registration.id === MANGAPILL_ID ? mangaPillService(responses) : fmd2InfoService(registration, responses);
  const info = new EngineBackedInfo(engine, registration.id);
  const h = buildHarness({ info, infoTtlMs: 60_000, extraRegistrations: [registration] });
  try {
    await run(h, info);
  } finally {
    await h.app.close();
    await engine.dispose();
  }
}

describe('paste-URL follow against a module that does not set MANGAINFO.URL', () => {
  it('POST /api/info returns the requested URL; the follow succeeds; a second follow is the 409 duplicate', async () => {
    await withHarness([{ url: MANGAPILL_URL, status: 200, body: MANGAPILL_PAGE }], async (h) => {
      const infoRes = await h.app.inject({ method: 'POST', url: '/api/info', payload: { url: MANGAPILL_URL } });
      expect(infoRes.statusCode).toBe(200);
      const info = infoRes.json() as { moduleId: string; url: string; link: string; title: string; numChapter: number };
      expect(info).toMatchObject({
        moduleId: MANGAPILL_ID,
        url: MANGAPILL_URL,
        link: '/manga/2/one-piece',
        title: 'One Piece',
        numChapter: 2,
      });

      const follow = { moduleId: info.moduleId, url: info.url, title: info.title };
      const created = await h.app.inject({ method: 'POST', url: '/api/favorites', payload: follow });
      expect(created.statusCode).toBe(201);
      expect((created.json() as { favorite: { url: string; title: string } }).favorite).toMatchObject({
        url: MANGAPILL_URL,
        title: 'One Piece',
      });

      const again = await h.app.inject({ method: 'POST', url: '/api/favorites', payload: follow });
      expect(again.statusCode).toBe(409);
      expectEnvelope(again.body, 'conflict');
    });
  }, 60_000);
});

describe('anti-bot 403 through /api/info', () => {
  it('is a typed 502 upstream_error naming the cause, and is not cached (the retry reaches the site again)', async () => {
    await withHarness([cloudflare403(MANGAPILL_URL)], async (h, info) => {
      const first = await h.app.inject({ method: 'POST', url: '/api/info', payload: { url: MANGAPILL_URL } });
      expect(first.statusCode).toBe(502);
      const err = expectEnvelope(first.body, 'upstream_error');
      expect(err.message).toContain('anti-bot challenge (HTTP 403, Server: cloudflare)');

      const retry = await h.app.inject({ method: 'POST', url: '/api/info', payload: { url: MANGAPILL_URL } });
      expect(retry.statusCode).toBe(502);
      expect(info.calls).toHaveLength(2);
    });
  }, 60_000);
});

describe('anti-bot page with a matching title XPath (MangaTown //h1 → "Attention Required!")', () => {
  it('is a 502 upstream_error, not cached, and leaves nothing to follow', async () => {
    await withHarness(
      [cloudflare403(MANGATOWN_URL)],
      async (h, info) => {
        const first = await h.app.inject({ method: 'POST', url: '/api/info', payload: { url: MANGATOWN_URL } });
        expect(first.statusCode).toBe(502);
        const err = expectEnvelope(first.body, 'upstream_error');
        expect(err.message).toContain('anti-bot challenge (HTTP 403, Server: cloudflare)');
        expect(first.body).not.toContain('Attention Required!');

        const retry = await h.app.inject({ method: 'POST', url: '/api/info', payload: { url: MANGATOWN_URL } });
        expect(retry.statusCode).toBe(502);
        expect(info.calls).toHaveLength(2);

        // PasteUrlAdd/MangaPage follow only from a fetched preview: no info,
        // no favorite — the store stays empty.
        const list = await h.app.inject({ method: 'GET', url: '/api/favorites' });
        expect((list.json() as { favorites: unknown[] }).favorites).toEqual([]);
      },
      mangaTownRegistration(),
    );
  }, 60_000);
});

describe("favorites never store the 'N/A' placeholder title", () => {
  it('a follow carrying the placeholder stores no title (lists fall back to the URL)', async () => {
    await withHarness([], async (h) => {
      const created = await h.app.inject({
        method: 'POST',
        url: '/api/favorites',
        payload: { moduleId: MANGAPILL_ID, url: MANGAPILL_URL, title: 'N/A' },
      });
      expect(created.statusCode).toBe(201);
      expect((created.json() as { favorite: { title: string | null } }).favorite.title).toBeNull();
      const list = await h.app.inject({ method: 'GET', url: '/api/favorites' });
      const favorites = (list.json() as { favorites: Array<{ title: string | null }> }).favorites;
      expect(favorites.map((f) => f.title)).toEqual([null]);
    });
  }, 60_000);
});

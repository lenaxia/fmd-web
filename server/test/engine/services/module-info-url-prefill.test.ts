/**
 * GetInfo URL prefill + blocked-page failures (tsk-basic-spiral-tramps).
 *
 * (a) FMD2 seeds `MANGAINFO.URL := FillHost(Module.RootURL, AURL)` before
 *     OnGetInfo (uData.pas:103-106); only 32/417 modules assign URL
 *     themselves. MangaPill.lua (the REAL FMD2 module, GetInfo :48-68)
 *     never does — before the fix /api/info answered `url: ""` and
 *     `link: ""` for it, which broke paste-URL Follow.
 * (b) A Cloudflare 403 challenge body makes HTTP.GET succeed (Size>0,
 *     httpsendthread.pas:717), every XPath swallows, and the empty title
 *     became an 'N/A' 0-chapter SUCCESS. That is now a typed 502
 *     upstream_error naming the anti-bot page, and the site's
 *     availability records it (it stayed 'unknown' before). MangaPill
 *     also calls HTTP.Reset() after its GET (:64), which wipes the
 *     response headers — the hard case for detection.
 *
 * Offline: real engine + §5.4 shims over a RecordedHttpTransport; the
 * challenge page is the committed corpus fixture
 * (corpus/fixtures/antibot/challenge-block.html).
 */
import { describe, expect, it } from 'vitest';
import type { SiteAvailabilityOutcome } from '../../../src/engine/services/availability.js';
import { fillHost } from '../../../src/engine/lua/pascal-strings.js';
import { cloudflare403, MANGAPILL_ID, MANGAPILL_PAGE, MANGAPILL_URL, mangaPillService } from './mangapill-fixture.js';

describe('FillHost (uBaseUnit.pas:926-932)', () => {
  it('replaces the URL host with the module RootURL and keeps path + query', () => {
    expect(fillHost('https://mangapill.com', 'https://mangapill.com/manga/2/one-piece')).toBe(MANGAPILL_URL);
    expect(fillHost('https://mangapill.com/', 'https://www.mangapill.com/manga/2/x?a=1')).toBe(
      'https://mangapill.com/manga/2/x?a=1',
    );
    expect(fillHost('https://mangapill.com', '/manga/2/one-piece')).toBe(MANGAPILL_URL);
  });
});

describe('GetInfo prefills MANGAINFO.URL (uData.pas:105)', () => {
  it('a module that never assigns URL reports the requested URL (and the derived Link)', async () => {
    const service = mangaPillService([{ url: MANGAPILL_URL, status: 200, body: MANGAPILL_PAGE }]);
    try {
      const info = await service.getInfo(MANGAPILL_ID, MANGAPILL_URL);
      expect(info.title).toBe('One Piece');
      expect(info.numChapter).toBe(2);
      expect(info.url).toBe(MANGAPILL_URL);
      // uData.pas:110-111 Link := RemoveHostFromURL(URL) — empty before the fix
      expect(info.link).toBe('/manga/2/one-piece');
    } finally {
      await service.dispose();
    }
  }, 60_000);
});

describe('blocked pages are failures, not N/A series', () => {
  it('Cloudflare 403 challenge → 502 upstream_error naming the anti-bot page + availability recorded', async () => {
    const outcomes: SiteAvailabilityOutcome[] = [];
    const service = mangaPillService([cloudflare403(MANGAPILL_URL)], outcomes);
    try {
      await expect(service.getInfo(MANGAPILL_ID, MANGAPILL_URL)).rejects.toMatchObject({
        status: 502,
        code: 'upstream_error',
        message:
          `GetInfo found no title and no chapters for ${MANGAPILL_URL} (HTTP 403: Forbidden)` +
          ' — blocked by anti-bot challenge (HTTP 403, Server: cloudflare)',
      });
    } finally {
      await service.dispose();
    }
    expect(outcomes).toEqual([
      { verdict: 'unreachable', reason: 'anti-bot challenge (HTTP 403, Server: cloudflare)' },
    ]);
  }, 60_000);

  it('a plain HTTP 404 page that parses to nothing → 502 naming the status, no availability verdict', async () => {
    const outcomes: SiteAvailabilityOutcome[] = [];
    const service = mangaPillService(
      [{ url: MANGAPILL_URL, status: 404, statusText: 'Not Found', body: '<html><body>gone</body></html>' }],
      outcomes,
    );
    try {
      await expect(service.getInfo(MANGAPILL_ID, MANGAPILL_URL)).rejects.toMatchObject({
        status: 502,
        code: 'upstream_error',
        message: `GetInfo found no title and no chapters for ${MANGAPILL_URL} (HTTP 404: Not Found)`,
      });
    } finally {
      await service.dispose();
    }
    expect(outcomes).toEqual([]);
  }, 60_000);

  it('a clean 200 that parses to nothing keeps FMD2 parity (N/A, 0 chapters, success)', async () => {
    const service = mangaPillService([
      { url: MANGAPILL_URL, status: 200, body: '<html><body><p>layout changed</p></body></html>' },
    ]);
    try {
      const info = await service.getInfo(MANGAPILL_ID, MANGAPILL_URL);
      expect(info.title).toBe('N/A');
      expect(info.numChapter).toBe(0);
      expect(info.url).toBe(MANGAPILL_URL);
    } finally {
      await service.dispose();
    }
  }, 60_000);
});

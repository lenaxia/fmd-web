/**
 * Shared offline MangaPill fixture (tsk-basic-spiral-tramps): the REAL
 * FMD2 MangaPill.lua (GetInfo :48-68 never assigns MANGAINFO.URL) run
 * through EngineInfoService over a RecordedHttpTransport, plus the
 * committed Cloudflare challenge page (corpus/fixtures/antibot).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { EngineInfoService } from '../../../src/engine/services/module-info.js';
import type { SiteAvailabilityOutcome } from '../../../src/engine/services/availability.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { FMD2_LUA_ROOT } from '../../../src/engine/shims/install.js';
import { RecordedResponseResolver, type RecordedResponse } from '../../../src/engine/shims/http-shim.js';
import { RecordedHttpTransport } from '../../../src/engine/shims/http-transport.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';

export const MANGAPILL_ID = '889f027efe74448883db0f3fecf3d279';
export const MANGAPILL_URL = 'https://mangapill.com/manga/2/one-piece';

/** MangaPill series page, shaped to the module's XPaths (MangaPill.lua:54-61). */
export const MANGAPILL_PAGE =
  '<html><body><div class="container">' +
  '<div class="mb-3"><h1>One Piece</h1><div>ワンピース</div></div>' +
  '<img data-src="https://cdn.readdetectiveconan.com/file/mangapill/i/2.jpeg">' +
  '<div class="mb-3"><label>Type</label><div>manga</div></div>' +
  '<div class="mb-3"><label>Status</label><div>publishing</div></div>' +
  '<div class="mb-3"><p>Gol D. Roger…</p></div>' +
  '<div class="mb-3"><label>Genres</label><a>Action</a><a>Adventure</a></div>' +
  '</div><div id="chapters">' +
  '<a href="/chapters/2-11002000/one-piece-chapter-1002">Chapter 1002</a>' +
  '<a href="/chapters/2-11001000/one-piece-chapter-1001">Chapter 1001</a>' +
  '</div></body></html>';

export const CHALLENGE_BLOCK = readFileSync(
  fileURLToPath(new URL('../../../../corpus/fixtures/antibot/challenge-block.html', import.meta.url)),
  'utf8',
);

/** Cloudflare "Attention Required" answer (checkantibot.lua:5-12 signature). */
export function cloudflare403(url: string): RecordedResponse {
  return {
    url,
    status: 403,
    statusText: 'Forbidden',
    headers: { 'Content-Type': 'text/html; charset=UTF-8', Server: 'cloudflare', 'cf-mitigated': 'challenge' },
    body: CHALLENGE_BLOCK,
  };
}

/** A registration row for one REAL FMD2 module file (GetInfo-capable). */
export function fmd2Registration(id: string, name: string, rootURL: string): RegistrationRecord {
  return {
    id,
    name,
    rootURL,
    category: 'English',
    accountSupport: false,
    options: [],
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: ['GetNameAndLink', 'GetInfo', 'GetPageNumber'],
      known_broken_flags: [],
      live_scrape_fallback: false,
    },
    file: `${name}.lua`,
  };
}

export function mangaPillRegistration(): RegistrationRecord {
  return fmd2Registration(MANGAPILL_ID, 'MangaPill', 'https://mangapill.com');
}

/**
 * MangaTown.lua (GetInfo :38-63) takes Title from `//h1` — on the
 * Cloudflare block page that is "Attention Required!" (one of 56 FMD2
 * modules whose title XPath matches challenge markup).
 */
export const MANGATOWN_ID = '4b5f8afd9a174af7b386a6de8ed83a2f';
export const MANGATOWN_URL = 'https://www.mangatown.com/manga/one_piece/';

export function mangaTownRegistration(): RegistrationRecord {
  return fmd2Registration(MANGATOWN_ID, 'MangaTown', 'https://www.mangatown.com');
}

/** MangaHome.lua:37 assigns MANGAINFO.URL itself (MaybeFillHost). */
export const MANGAHOME_ID = 'ef797713f63b4032a23bd049019cd350';

export function mangaHomeRegistration(): RegistrationRecord {
  return fmd2Registration(MANGAHOME_ID, 'MangaHome', 'http://www.mangahome.com');
}

/** EngineInfoService over the real FMD2 tree + recorded responses. */
export function fmd2InfoService(
  registration: RegistrationRecord,
  responses: RecordedResponse[],
  outcomes?: SiteAvailabilityOutcome[],
): EngineInfoService {
  const resolver = new RecordedResponseResolver(responses);
  return new EngineInfoService({
    luaRoot: FMD2_LUA_ROOT,
    modules: () => [registration],
    transport: new RecordedHttpTransport((m, u, b, mt, h) => resolver.resolve(m, u, b, mt, h)),
    egress: new EgressPolicy({ allow: ['*'] }),
    ...(outcomes !== undefined
      ? {
          availabilitySink: (moduleId: string, outcome: SiteAvailabilityOutcome): void => {
            expect(moduleId).toBe(registration.id);
            outcomes.push(outcome);
          },
        }
      : {}),
    hostFactory: createLuaHostFactory(),
  });
}

export function mangaPillService(
  responses: RecordedResponse[],
  outcomes?: SiteAvailabilityOutcome[],
): EngineInfoService {
  return fmd2InfoService(mangaPillRegistration(), responses, outcomes);
}

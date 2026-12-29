/**
 * Stored module options reach MODULE.GetOption (FMD2 parity,
 * LuaWebsiteModules.pas:921-950: GetOption returns the option's CURRENT
 * value, the one the user set in the website options). Before the fix
 * PUT /api/modules/:id stored the value and every engine path still saw
 * the AddOption* default, so MangaKatana's server switch
 * (MangaKatana.lua GetPageNumber: `svrpref = {'', '?sv=mk', '?sv=3'}`)
 * could never leave Server 1.
 *
 * Offline: the REAL MangaKatana.lua + the recorded chapter page through
 * EngineDownloadHooks over a RecordedHttpTransport.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LuaModuleDescriptor } from '../../../src/engine/contract.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { withOptionValues } from '../../../src/engine/lua/module-facade.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import { EngineDownloadHooks } from '../../../src/engine/services/download-hooks.js';
import { EngineThread, offloadEngineSubstrate } from '../../../src/engine/services/engine-thread.js';
import type { ModuleRuntime } from '../../../src/engine/services/module-runtime.js';
import type { TaskWriter } from '../../../src/engine/services/download-ports.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { RecordedResponseResolver } from '../../../src/engine/shims/http-shim.js';
import { RecordedHttpTransport } from '../../../src/engine/shims/http-transport.js';
import { FMD2_LUA_ROOT } from '../../../src/engine/shims/install.js';
import { fmd2Registration } from './mangapill-fixture.js';

const MANGAKATANA_ID = '29826228ef9e4d1bad17f4c22e8d9951';
const SEED_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'corpus', 'fixtures', 'seed', 'MangaKatana');
const CHAPTER_PATH = '/manga/haunted-peak.27846/c27';
const CHAPTER_URL = `https://mangakatana.com${CHAPTER_PATH}`;
const CHAPTER_PAGE = readFileSync(join(SEED_DIR, 'chapter.html'), 'utf8');

function registration(): RegistrationRecord {
  return {
    ...fmd2Registration(MANGAKATANA_ID, 'MangaKatana', 'https://mangakatana.com'),
    options: [{ name: 'svrpref', caption: 'Server preference:', kind: 'combobox', defaultValue: 0, items: ['Server 1', 'Server 2', 'Server 3'] }],
  };
}

function task(): TaskWriter {
  return { pageLinks: [], pageContainerLinks: [], fileNames: [], pageNumber: 0, link: CHAPTER_PATH };
}

async function pageListRequest(
  optionValues: Readonly<Record<string, boolean | string | number>> | undefined,
): Promise<{ requested: string[]; pages: number }> {
  const resolver = new RecordedResponseResolver(
    ['', '?sv=mk', '?sv=3'].map((suffix) => ({
      url: `${CHAPTER_URL}${suffix}`,
      status: 200,
      mimeType: 'text/html; charset=UTF-8',
      body: CHAPTER_PAGE,
    })),
  );
  const hooks = await EngineDownloadHooks.create(MANGAKATANA_ID, {
    luaRoot: FMD2_LUA_ROOT,
    modules: () => [registration()],
    transport: new RecordedHttpTransport((m, u, b, mt, h) => resolver.resolve(m, u, b, mt, h)),
    egress: new EgressPolicy({ allow: ['*'] }),
    hostFactory: createLuaHostFactory(),
    ...(optionValues !== undefined ? { optionValuesFor: () => optionValues } : {}),
  });
  try {
    const t = task();
    expect(await hooks.getPageNumber(t, CHAPTER_PATH)).toBe(true);
    return { requested: resolver.requests.map((r) => r.url), pages: t.pageLinks.length };
  } finally {
    await hooks.dispose();
  }
}

describe('MODULE.GetOption returns the stored option value (LuaWebsiteModules.pas:921)', () => {
  it('MangaKatana Server 2 (svrpref = 1) requests the ?sv=mk page list', async () => {
    const { requested, pages } = await pageListRequest({ svrpref: 1 });
    expect(requested).toEqual([`${CHAPTER_URL}?sv=mk`]);
    expect(pages).toBe(20);
  }, 60_000);

  it('Server 3 (svrpref = 2) requests ?sv=3', async () => {
    expect((await pageListRequest({ svrpref: 2 })).requested).toEqual([`${CHAPTER_URL}?sv=3`]);
  }, 60_000);

  it('no stored value keeps the AddOptionComboBox default (Server 1)', async () => {
    expect((await pageListRequest(undefined)).requested).toEqual([CHAPTER_URL]);
    expect((await pageListRequest({})).requested).toEqual([CHAPTER_URL]);
  }, 60_000);

  it('a stale out-of-range index falls back to the default instead of indexing past the list', async () => {
    expect((await pageListRequest({ svrpref: 7 })).requested).toEqual([CHAPTER_URL]);
  }, 60_000);
});

describe('the stored option crosses the engine thread (the production substrate)', () => {
  let origin: Server;
  let base = '';
  let thread: EngineThread;
  const seen: string[] = [];

  beforeAll(async () => {
    origin = createServer((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
      res.end(CHAPTER_PAGE);
    });
    await new Promise<void>((resolve) => {
      origin.listen(0, '127.0.0.1', resolve);
    });
    const address = origin.address();
    if (address === null || typeof address === 'string') {
      throw new Error('origin did not bind');
    }
    base = `http://127.0.0.1:${String(address.port)}`;
    thread = new EngineThread({ allowedHosts: [], egressAllow: ['*', '127.0.0.1'] });
  }, 30_000);

  afterAll(async () => {
    thread.dispose();
    await new Promise<void>((resolve) => {
      origin.close(() => {
        resolve();
      });
    });
  });

  it('svrpref = 1 reaches GetPageNumber on the worker', async () => {
    const substrate = offloadEngineSubstrate({} as ModuleRuntime, thread);
    const hooks = await substrate.createDownloadHooks(MANGAKATANA_ID, {
      luaRoot: FMD2_LUA_ROOT,
      modules: () => [registration()],
      transport: { send: (): never => { throw new Error('main-thread transport must not be used'); } },
      egress: new EgressPolicy({ allow: ['*'] }),
      hostFactory: createLuaHostFactory(),
      optionValuesFor: () => ({ svrpref: 1 }),
    });
    try {
      const t = { ...task(), link: `${base}${CHAPTER_PATH}` };
      await expect(hooks.getPageNumber(t, t.link)).resolves.toBe(true);
      expect(seen).toEqual([`${CHAPTER_PATH}?sv=mk`]);
      expect(t.pageLinks).toHaveLength(20);
    } finally {
      await hooks.dispose();
    }
  }, 60_000);
});

describe('withOptionValues', () => {
  const descriptor: LuaModuleDescriptor = {
    id: 'aaaa1111bbbb2222cccc3333dddd4444',
    name: 'OptionsShowcase',
    rootURL: 'https://showcase.example',
    category: 'English',
    accountSupport: false,
    options: [
      { name: 'dark_mode', caption: '', kind: 'checkbox', defaultValue: true },
      { name: 'session', caption: '', kind: 'edit', defaultValue: 'abc123' },
      { name: 'concurrency', caption: '', kind: 'spinedit', defaultValue: 3 },
      { name: 'quality', caption: '', kind: 'combobox', defaultValue: 2, items: ['Low', 'Medium', 'High'] },
    ],
    eventHandlers: {},
  } as unknown as LuaModuleDescriptor;

  const values = (d: LuaModuleDescriptor): Record<string, unknown> =>
    Object.fromEntries(d.options.map((o) => [o.name, o.defaultValue]));

  it('overlays stored values that fit each kind', () => {
    const next = withOptionValues(descriptor, { dark_mode: false, session: 'xyz', concurrency: 5, quality: 0 });
    expect(values(next)).toEqual({ dark_mode: false, session: 'xyz', concurrency: 5, quality: 0 });
    // items and the input descriptor are untouched
    expect(next.options[3]?.items).toEqual(['Low', 'Medium', 'High']);
    expect(values(descriptor)).toEqual({ dark_mode: true, session: 'abc123', concurrency: 3, quality: 2 });
  });

  it('ignores mistyped, out-of-range and unknown values', () => {
    const next = withOptionValues(descriptor, {
      dark_mode: 'yes',
      session: 1,
      concurrency: 2.5,
      quality: 3,
      unknown: true,
    });
    expect(next).toBe(descriptor);
    expect(withOptionValues(descriptor, { quality: -1 })).toBe(descriptor);
  });
});

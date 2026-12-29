/**
 * [settings-persistence] operator.validated F3 / NEW-1 / NEW-2: the global
 * proxy, the output defaults and the per-module enable flag / option
 * values / proxy override survive a process restart (dispose + boot again
 * on the SAME data dir) and a module re-sync (RefreshableModuleService
 * .refresh — the swap POST /api/sync/modules and the bootstrap perform).
 *
 * Boots on a no-wasmoon stub substrate (the stub-substrate.test.ts shape):
 * the substrate vouches for its registry rows, nothing is fetched.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildRuntime, RefreshableModuleService, type RuntimeConfig } from '../../src/runtime/assembly.js';
import type {
  DirectoryWalkPort,
  ModuleDownloadHooks,
  ModuleHostFactory,
  ModuleInfoPort,
  ModuleLoginPort,
  ModuleRuntime,
  ModuleTreeSweepPort,
  RegistrationRecord,
} from '../../src/engine/facade.js';
import type { NormalizedInfo } from '@fmd/contract';

const MODULE_A = 'a'.repeat(32);
const MODULE_B = 'b'.repeat(32);

function registration(id: string, name: string): RegistrationRecord {
  return {
    id,
    name,
    rootURL: `https://${name.toLowerCase()}.example`,
    category: 'Manga',
    accountSupport: false,
    options: [
      { name: 'showscangroup', caption: '', kind: 'checkbox', defaultValue: false },
      { name: 'suffix', caption: '', kind: 'edit', defaultValue: '' },
      { name: 'pages', caption: '', kind: 'spinedit', defaultValue: 1 },
      { name: 'lang', caption: '', kind: 'combobox', defaultValue: 0, items: ['en', 'ja', 'fr'] },
    ],
    file: `${name}.lua`,
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: ['GetInfo'],
      known_broken_flags: [],
      live_scrape_fallback: true,
    },
  };
}

class StubRuntime implements ModuleRuntime {
  constructor(public readonly initialModules: readonly RegistrationRecord[]) {}

  createHostFactory(): ModuleHostFactory {
    return {
      createHost: (): never => {
        throw new Error('stub: no module host');
      },
      createChunkCache: (): never => {
        throw new Error('stub: no chunk cache');
      },
    };
  }

  createSweep(): ModuleTreeSweepPort {
    const registrations = this.initialModules;
    return {
      discoverFiles: (): string[] => [],
      treeSha: (): string => '0'.repeat(64),
      sweep: async () => ({
        files: [],
        summary: {
          luaRoot: '(stub)',
          treeSha: '0'.repeat(64),
          totalFiles: 0,
          registeredFiles: 0,
          failedFiles: 0,
          totalModules: registrations.length,
          failures: [],
          knownBroken: {},
          eventCoverage: {},
          withinTolerance: true,
        },
        registrations,
      }),
    };
  }

  createInfoService(): ModuleInfoPort {
    return {
      getInfo: async (): Promise<NormalizedInfo> => {
        throw new Error('stub: no info');
      },
      dispose: async (): Promise<void> => undefined,
    };
  }

  createDirectoryWalker(): DirectoryWalkPort {
    return { walk: async () => [] };
  }

  async createDownloadHooks(): Promise<ModuleDownloadHooks> {
    throw new Error('stub: no download hooks');
  }

  createLoginSession(): ModuleLoginPort {
    return {
      login: async () => ({ status: 0, cookies: '' }),
      dispose: async (): Promise<void> => undefined,
    };
  }
}

function configOf(dataDir: string): RuntimeConfig {
  return {
    dataDir,
    port: 0,
    staticDir: undefined,
    moduleSync: {
      repo: 'dazedcat19/fmd2',
      sha: '0'.repeat(40),
      codeloadBaseUrl: 'https://stub.invalid',
      tarballApiBaseUrl: 'https://stub.invalid',
      dataDir,
      luaDirOverride: undefined,
      autoBump: false,
    },
    dbUrl: undefined,
    dbApiBase: undefined,
    bootstrapCatalogIds: [],
    httpAllowedHosts: [],
    bootstrapStageDelayMs: 0,
    bootstrapDisabled: true,
    favoriteMaxConcurrent: 1,
    favoriteIntervalMs: 60 * 60 * 1000,
    favoriteJitterMs: 0,
    browserSidecarUrl: '',
    liveScrapeTtlMs: 6 * 60 * 60 * 1000,
    liveScrapeConcurrency: 1,
    liveScrapeHostLimit: 4,
    apiTokenEnv: undefined,
  };
}

async function boot(dataDir: string): Promise<Awaited<ReturnType<typeof buildRuntime>>> {
  return buildRuntime({
    config: configOf(dataDir),
    log: (): void => undefined,
    version: '0.0.0-settings-persistence',
    substrate: new StubRuntime([registration(MODULE_A, 'Alpha'), registration(MODULE_B, 'Beta')]),
  });
}

const dirs: string[] = [];
afterEach((): void => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const GLOBAL_PROXY = { type: 'SOCKS5', host: '10.0.0.9', port: '1080', user: 'op', pass: 's3cret' } as const;
const OUTPUT = {
  format: 'zip',
  chapterNameTemplate: '%MANGA% - %CHAPTER%',
  unicodeReplacement: true,
  unicodeReplacementChar: '-',
  digitPadding: 3,
  removeMangaName: true,
} as const;
const MODULE_PROXY = { type: 'HTTP', host: 'proxy.lan', port: '3128', user: '', pass: '' } as const;
/** The wire projection (story 20: the password is write-only — `passSet`). */
const MODULE_PROXY_VIEW = { type: 'HTTP', host: 'proxy.lan', port: '3128', user: '', passSet: false, passState: 'unset' } as const;
const GLOBAL_PROXY_VIEW = { type: 'SOCKS5', host: '10.0.0.9', port: '1080', user: 'op', passSet: true, passState: 'set' } as const;
const MODULE_OPTIONS = { showscangroup: true, suffix: 'x', pages: 4, lang: 2 } as const;
const MODULE_COOKIES = 'cf_clearance=abc;session=xyz';

describe('settings survive dispose + reboot on the same data dir (F3, NEW-2)', (): void => {
  it('global proxy, output defaults, module enabled/options/proxy equal their PUT values', async (): Promise<void> => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-settings-persist-'));
    dirs.push(dataDir);

    const first = await boot(dataDir);
    try {
      const puts = [
        await first.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: GLOBAL_PROXY }),
        await first.app.inject({ method: 'PUT', url: '/api/settings/output', payload: OUTPUT }),
        await first.app.inject({ method: 'PUT', url: `/api/modules/${MODULE_A}`, payload: { enabled: false } }),
        await first.app.inject({ method: 'PUT', url: `/api/modules/${MODULE_A}`, payload: { options: MODULE_OPTIONS } }),
        await first.app.inject({ method: 'PUT', url: `/api/modules/${MODULE_B}`, payload: { proxy: MODULE_PROXY } }),
        await first.app.inject({ method: 'PUT', url: `/api/modules/${MODULE_B}`, payload: { cookies: MODULE_COOKIES } }),
      ];
      expect(puts.map((r): number => r.statusCode)).toEqual([200, 200, 200, 200, 200, 200]);
      // NEW-2: the PUT response already carries the stored values (not discarded).
      expect((puts[3]?.json() as { optionValues?: unknown }).optionValues).toEqual(MODULE_OPTIONS);
    } finally {
      await first.dispose();
    }

    const second = await boot(dataDir);
    try {
      const settings = (await second.app.inject({ method: 'GET', url: '/api/settings' })).json() as {
        proxy: unknown;
        output: unknown;
      };
      expect(settings.proxy).toEqual(GLOBAL_PROXY_VIEW);
      // The password itself survived the reboot (internal seam only — never on the wire).
      expect(second.services.settings?.get().proxy).toEqual(GLOBAL_PROXY);
      expect(settings.output).toEqual(OUTPUT);

      const modules = (await second.app.inject({ method: 'GET', url: '/api/modules' })).json().modules as {
        id: string;
        enabled: boolean;
        optionValues?: unknown;
        proxy: unknown;
      }[];
      const a = modules.find((m): boolean => m.id === MODULE_A);
      const b = modules.find((m): boolean => m.id === MODULE_B);
      expect(a?.enabled).toBe(false);
      expect(a?.optionValues).toEqual(MODULE_OPTIONS);
      expect(a?.proxy).toBeNull();
      expect(b?.enabled).toBe(true);
      expect(b?.optionValues).toBeUndefined();
      expect(b?.proxy).toEqual(MODULE_PROXY_VIEW);
      // The PUT cookie string is not on the wire projection; read it at the service seam.
      expect(second.services.modules).toBeInstanceOf(RefreshableModuleService);
      const registry = second.services.modules as RefreshableModuleService;
      expect(registry.getCookies(MODULE_B)).toBe(MODULE_COOKIES);
      expect(registry.getCookies(MODULE_A)).toBeUndefined();
    } finally {
      await second.dispose();
    }
  });

  it('clearing a module proxy override (null) also persists', async (): Promise<void> => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-settings-persist-'));
    dirs.push(dataDir);
    const first = await boot(dataDir);
    try {
      await first.app.inject({ method: 'PUT', url: `/api/modules/${MODULE_B}`, payload: { proxy: MODULE_PROXY } });
      const cleared = await first.app.inject({ method: 'PUT', url: `/api/modules/${MODULE_B}`, payload: { proxy: null } });
      expect(cleared.statusCode).toBe(200);
    } finally {
      await first.dispose();
    }
    const second = await boot(dataDir);
    try {
      const b = (await second.app.inject({ method: 'GET', url: `/api/modules` })).json().modules.find(
        (m: { id: string }): boolean => m.id === MODULE_B,
      ) as { proxy: unknown };
      expect(b.proxy).toBeNull();
    } finally {
      await second.dispose();
    }
  });
});

describe('a module re-sync does not reset per-module settings (NEW-1)', (): void => {
  it('RefreshableModuleService.refresh keeps enabled/options/proxy; stale option values stay stored but hidden', (): void => {
    const service = new RefreshableModuleService([registration(MODULE_A, 'Alpha'), registration(MODULE_B, 'Beta')]);
    const writes: unknown[] = [];
    service.settingsState.bind({}, (all): void => {
      writes.push(all);
    });
    service.update(MODULE_A, { enabled: false, options: MODULE_OPTIONS });
    service.update(MODULE_B, { proxy: MODULE_PROXY, cookies: MODULE_COOKIES });
    expect(writes).toHaveLength(2);

    // The exact swap POST /api/sync/modules performs (assembly syncModules).
    service.refresh([registration(MODULE_A, 'Alpha'), registration(MODULE_B, 'Beta')]);
    expect(service.get(MODULE_A)).toMatchObject({ enabled: false, optionValues: MODULE_OPTIONS, proxy: null });
    expect(service.get(MODULE_B)).toMatchObject({ enabled: true, proxy: MODULE_PROXY_VIEW });
    expect(service.getProxyOverride(MODULE_B)).toEqual(MODULE_PROXY);
    expect(service.getCookies(MODULE_B)).toBe(MODULE_COOKIES);

    // A tree where module B vanished and A's combobox lost items: the
    // out-of-range index is not projected, the rest still is…
    const shrunk = registration(MODULE_A, 'Alpha');
    service.refresh([
      {
        ...shrunk,
        options: shrunk.options.map((o) => (o.name === 'lang' ? { ...o, items: ['en'] } : o)),
      },
    ]);
    expect(service.get(MODULE_A)?.optionValues).toEqual({ showscangroup: true, suffix: 'x', pages: 4 });
    expect(service.get(MODULE_B)).toBeUndefined();
    // …and a later tree that brings both back restores every value.
    service.refresh([registration(MODULE_A, 'Alpha'), registration(MODULE_B, 'Beta')]);
    expect(service.get(MODULE_A)?.optionValues).toEqual(MODULE_OPTIONS);
    expect(service.get(MODULE_B)?.proxy).toEqual(MODULE_PROXY_VIEW);
    expect(service.getCookies(MODULE_B)).toBe(MODULE_COOKIES);
    // refresh itself never writes (nothing changed).
    expect(writes).toHaveLength(2);
  });

  it('options merge per name across PUTs and invalid values are rejected without a write', (): void => {
    const service = new RefreshableModuleService([registration(MODULE_A, 'Alpha')]);
    let writes = 0;
    service.settingsState.bind({}, (): void => {
      writes += 1;
    });
    service.update(MODULE_A, { options: { lang: 1 } });
    service.update(MODULE_A, { options: { suffix: 'y' } });
    expect(service.get(MODULE_A)?.optionValues).toEqual({ lang: 1, suffix: 'y' });
    expect((): unknown => service.update(MODULE_A, { enabled: false, options: { lang: 9 } })).toThrow(/INDEX/);
    expect(service.get(MODULE_A)?.enabled).toBe(true);
    expect(writes).toBe(2);
  });
});

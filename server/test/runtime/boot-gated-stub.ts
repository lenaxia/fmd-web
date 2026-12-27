/**
 * [check-races] A booted-on-demand stub runtime for the F10 / save-to
 * drills: the REAL assembly (queue, lane, favorites engine + service,
 * library store) on a wasmoon-free substrate whose registry only appears
 * when the D20 bootstrap's registry sweep is released — exactly the
 * production order (`moduleRows` stays empty until `bootRegistry`).
 * The download hooks resolve the module through the registry the
 * assembly hands them, so a pre-boot claim fails with the production
 * message (`unknown module: <id>`, engine/services/download-hooks.ts),
 * and pages come from the loopback fixture site (offline).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildRuntime, type RuntimeConfig } from '../../src/runtime/assembly.js';
import type {
  DirectoryWalkPort,
  EngineDownloadOptions,
  EngineInfoOptions,
  EngineLoginSessionOptions,
  ModuleDownloadHooks,
  ModuleHostFactory,
  ModuleInfoPort,
  ModuleLoginPort,
  ModuleRuntime,
  ModuleTreeSweepPort,
  RegistrationRecord,
} from '../../src/engine/facade.js';
import type { CatalogEntry, NormalizedInfo } from '@fmd/contract';

export const STUB_MODULE_ID = '6'.repeat(32);
export const STUB_MANGA_URL = 'https://boot-gate.example/manga/1';

export function stubChapter(n: number): string {
  return `https://boot-gate.example/manga/1/ch/${String(n)}`;
}

function registration(): RegistrationRecord {
  return {
    id: STUB_MODULE_ID,
    name: 'BootGateSite',
    // '' = unparseable RootURL → the host pacer never spaces this module
    // (the drills measure the gate, not the 3 s pacing).
    rootURL: '',
    category: 'Manga',
    accountSupport: false,
    options: [],
    file: 'BootGateSite.lua',
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: ['GetInfo', 'GetPageNumber'],
      known_broken_flags: [],
      live_scrape_fallback: false,
    },
  };
}

/** The substrate: registry behind a release gate, scripted info + pages. */
export class BootGatedStub implements ModuleRuntime {
  /** The live chapter list the scripted GetInfo returns. */
  public chapters: string[] = [stubChapter(1)];
  /** Download-hook creations refused because the registry lacked the module. */
  public unknownModuleRefusals = 0;
  private releaseSweep: (() => void) | undefined;
  private readonly sweepGate: Promise<void>;

  constructor(
    private readonly fixtureBase: () => string,
    opts: { readonly registryReleased?: boolean } = {},
  ) {
    this.sweepGate = new Promise<void>((resolve) => {
      this.releaseSweep = resolve;
    });
    if (opts.registryReleased === true) {
      this.release();
    }
  }

  /** Let the bootstrap's registry sweep finish. */
  release(): void {
    this.releaseSweep?.();
  }

  createHostFactory(): ModuleHostFactory {
    return {
      createHost: (): never => {
        throw new Error('boot-gate stub: no module host');
      },
      createChunkCache: (): never => {
        throw new Error('boot-gate stub: no chunk cache');
      },
    };
  }

  createSweep(): ModuleTreeSweepPort {
    const registrations = [registration()];
    return {
      discoverFiles: (): string[] => ['BootGateSite.lua'],
      treeSha: (): string => '1'.repeat(64),
      sweep: async () => {
        await this.sweepGate;
        return {
          files: [{ file: 'BootGateSite.lua', ok: true, registrations }],
          summary: {
            luaRoot: '(stub)',
            treeSha: '1'.repeat(64),
            totalFiles: 1,
            registeredFiles: 1,
            failedFiles: 0,
            totalModules: 1,
            failures: [],
            knownBroken: {},
            eventCoverage: { GetInfo: 1 },
            withinTolerance: true,
          },
          registrations,
        };
      },
    };
  }

  createInfoService(_options: EngineInfoOptions): ModuleInfoPort {
    return {
      getInfo: async (_moduleId: string, url: string): Promise<NormalizedInfo> => ({
        title: 'Boot Gate Manga',
        altTitles: '',
        authors: '',
        artists: '',
        genres: '',
        status: 'Ongoing',
        summary: '',
        coverLink: '',
        url,
        link: url,
        chapterLinks: [...this.chapters],
        chapterNames: this.chapters.map((_, i): string => `Chapter ${String(i + 1)}`),
        numChapter: this.chapters.length,
      }),
      dispose: async (): Promise<void> => undefined,
    };
  }

  createDirectoryWalker(): DirectoryWalkPort {
    return { walk: async (): Promise<readonly CatalogEntry[]> => [] };
  }

  async createDownloadHooks(moduleId: string, options: EngineDownloadOptions): Promise<ModuleDownloadHooks> {
    if (!options.modules().some((module): boolean => module.id === moduleId)) {
      this.unknownModuleRefusals += 1;
      throw new Error(`unknown module: ${moduleId}`);
    }
    const base = this.fixtureBase();
    return {
      taskStart: async (): Promise<boolean> => true,
      getPageNumber: async (task): Promise<boolean> => {
        task.pageNumber = 2;
        task.pageLinks[0] = `${base}/img/p0`;
        task.pageLinks[1] = `${base}/img/p1`;
        return true;
      },
      getImageURL: async (): Promise<boolean> => true,
      dispose: async (): Promise<void> => undefined,
    };
  }

  createLoginSession(_options: EngineLoginSessionOptions): ModuleLoginPort {
    return {
      login: async () => ({ status: 2, cookies: '' }),
      dispose: async (): Promise<void> => undefined,
    };
  }
}

/**
 * Config for a data dir whose lua tree is "already installed" (the
 * bootstrap skips the network module sync and goes straight to the
 * registry sweep) with no catalogs — fully offline.
 */
export function bootGateConfig(dataDir: string): RuntimeConfig {
  fs.mkdirSync(path.join(dataDir, 'lua', 'modules'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'sync-state.json'), '{}');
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
    bootstrapDisabled: false,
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

export type StubRuntime = Awaited<ReturnType<typeof buildRuntime>>;

export async function bootStubRuntime(
  dataDir: string,
  stub: BootGatedStub,
  overrides: Partial<RuntimeConfig> = {},
): Promise<StubRuntime> {
  return buildRuntime({
    config: { ...bootGateConfig(dataDir), ...overrides },
    log: (): void => undefined,
    version: '0.0.0-boot-gate',
    substrate: stub,
  });
}

/** Poll until `probe` holds (real timers; the lane polls every 250 ms). */
export async function waitFor(probe: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor: timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

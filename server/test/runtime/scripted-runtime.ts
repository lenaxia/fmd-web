/**
 * Scripted-substrate runtime harness for job-lifecycle regression tests:
 * the REAL `buildRuntime` assembly (SQLite queue, PublishingJobQueue,
 * InstrumentedJobQueue, LaneRunner, RuntimeJobService, library store,
 * HTTP app) booted on a wasmoon-free substrate whose download hooks the
 * test scripts per call (gates, loopback fixture pages). The registry
 * row has an EMPTY RootURL, so the host pacer never gates (tests that
 * need the pacer window drive the lane directly with an injected pacer).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildRuntime, type RuntimeConfig } from '../../src/runtime/assembly.js';
import type {
  DirectoryWalkPort,
  ModuleDownloadHooks,
  ModuleHostFactory,
  ModuleInfoPort,
  ModuleLoginPort,
  ModuleRuntime,
  ModuleTreeSweepPort,
  RegistrationRecord,
  TaskWriter,
} from '../../src/engine/facade.js';
import type { NormalizedInfo } from '@fmd/contract';

export const SCRIPTED_MODULE_ID = '7'.repeat(32);

export type Runtime = Awaited<ReturnType<typeof buildRuntime>>;

function registration(): RegistrationRecord {
  return {
    id: SCRIPTED_MODULE_ID,
    name: 'ScriptedSite',
    rootURL: '',
    category: 'Manga',
    accountSupport: false,
    options: [],
    file: 'ScriptedSite.lua',
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: ['GetInfo', 'GetPageNumber', 'GetImageURL'],
      known_broken_flags: [],
      live_scrape_fallback: false,
    },
  };
}

/** Hooks whose GetPageNumber lists `pages` loopback images (optionally gated). */
export function pageHooks(
  base: string,
  opts: { readonly pages?: number; readonly beforePages?: () => Promise<void> } = {},
): ModuleDownloadHooks {
  const pages = opts.pages ?? 2;
  return {
    getPageNumber: async (task: TaskWriter): Promise<boolean> => {
      await opts.beforePages?.();
      task.pageNumber = pages;
      for (let i = 0; i < pages; i += 1) {
        task.pageLinks[i] = `${base}/img/p${String(i)}`;
      }
      return true;
    },
    getImageURL: async (): Promise<boolean> => true,
    dispose: async (): Promise<void> => undefined,
  } as unknown as ModuleDownloadHooks;
}

class ScriptedRuntime implements ModuleRuntime {
  readonly initialModules: readonly RegistrationRecord[] = [registration()];

  constructor(
    private readonly hooks: (moduleId: string) => Promise<ModuleDownloadHooks>,
    private readonly info?: (moduleId: string, url: string) => Promise<NormalizedInfo>,
  ) {}

  createHostFactory(): ModuleHostFactory {
    return {
      createHost: (): never => {
        throw new Error('scripted substrate: no module host');
      },
      createChunkCache: (): never => {
        throw new Error('scripted substrate: no chunk cache');
      },
    };
  }

  createSweep(): ModuleTreeSweepPort {
    const registrations = this.initialModules;
    return {
      discoverFiles: (): string[] => ['ScriptedSite.lua'],
      treeSha: (): string => '0'.repeat(64),
      sweep: async () => ({
        files: [{ file: 'ScriptedSite.lua', ok: true, registrations }],
        summary: {
          luaRoot: '(scripted)',
          treeSha: '0'.repeat(64),
          totalFiles: 1,
          registeredFiles: 1,
          failedFiles: 0,
          totalModules: registrations.length,
          failures: [],
          knownBroken: {},
          eventCoverage: { GetInfo: registrations.length },
          withinTolerance: true,
        },
        registrations,
      }),
    };
  }

  createInfoService(): ModuleInfoPort {
    const info = this.info;
    return {
      getInfo: async (moduleId: string, url: string): Promise<NormalizedInfo> => {
        if (info === undefined) {
          throw new Error('scripted substrate: no info');
        }
        return info(moduleId, url);
      },
      dispose: async (): Promise<void> => undefined,
    };
  }

  createDirectoryWalker(): DirectoryWalkPort {
    return { walk: async () => [] };
  }

  createDownloadHooks(moduleId: string): Promise<ModuleDownloadHooks> {
    return this.hooks(moduleId);
  }

  createLoginSession(): ModuleLoginPort {
    return {
      login: async () => ({ status: 0, cookies: '' }),
      dispose: async (): Promise<void> => undefined,
    };
  }
}

function config(dataDir: string): RuntimeConfig {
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

export interface ScriptedBoot {
  readonly runtime: Runtime;
  readonly dataDir: string;
  readonly logs: string[];
  dispose(): Promise<void>;
}

export async function bootScriptedRuntime(
  hooks: (moduleId: string) => Promise<ModuleDownloadHooks>,
  opts: {
    readonly dataDir?: string;
    /** Scripted GetInfo (default: every info call fails). */
    readonly info?: (moduleId: string, url: string) => Promise<NormalizedInfo>;
  } = {},
): Promise<ScriptedBoot> {
  const dataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-joblife-rt-'));
  const logs: string[] = [];
  const runtime = await buildRuntime({
    config: config(dataDir),
    log: (message): void => {
      logs.push(message);
    },
    version: '0.0.0-joblife',
    substrate: new ScriptedRuntime(hooks, opts.info),
  });
  await runtime.bootstrap.run();
  return {
    runtime,
    dataDir,
    logs,
    dispose: async (): Promise<void> => {
      await runtime.dispose();
    },
  };
}

export function gate(): { readonly wait: Promise<void>; open: () => void } {
  let open: () => void = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

export async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) {
      throw new Error('timeout waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
} from '../../src/engine/facade.js';
import {
  deadPort,
  startCountingOrigin,
  type CountingOrigin,
} from '../engine/shims/outbound-fixtures.js';

/**
 * Operator review NEW-3 on the PRODUCTION download lane: page images
 * used to be fetched with Node's global fetch — no proxy, no
 * FMD_HTTP_ALLOW_HOSTS. A scripted substrate hands the lane a page-image
 * URL (no Lua; module hooks do no HTTP), so what these tests observe is
 * exactly the lane's image hop under the assembly's outbound policy.
 */

const MODULE_ID = '7'.repeat(32);
const ALLOWED_HOST = 'mangapill.test';

let imageUrl = '';

function registration(): RegistrationRecord {
  return {
    id: MODULE_ID,
    name: 'OutboundImageSite',
    rootURL: `https://${ALLOWED_HOST}`,
    category: 'Manga',
    accountSupport: false,
    options: [],
    file: 'OutboundImageSite.lua',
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

class ScriptedRuntime implements ModuleRuntime {
  public readonly initialModules = [registration()];

  createHostFactory(): ModuleHostFactory {
    return {
      createHost: (): never => {
        throw new Error('no host');
      },
      createChunkCache: (): never => {
        throw new Error('no chunk cache');
      },
    };
  }

  createSweep(): ModuleTreeSweepPort {
    const registrations = this.initialModules;
    return {
      discoverFiles: (): string[] => ['OutboundImageSite.lua'],
      treeSha: (): string => '0'.repeat(64),
      sweep: async () => ({
        files: [{ file: 'OutboundImageSite.lua', ok: true, registrations }],
        summary: {
          luaRoot: '(scripted)',
          treeSha: '0'.repeat(64),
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
      }),
    };
  }

  createInfoService(): ModuleInfoPort {
    return {
      getInfo: async (): Promise<never> => {
        throw new Error('not used');
      },
      dispose: async (): Promise<void> => undefined,
    };
  }

  createDirectoryWalker(): DirectoryWalkPort {
    return { walk: async () => [] };
  }

  async createDownloadHooks(): Promise<ModuleDownloadHooks> {
    return {
      getPageNumber: async (task): Promise<boolean> => {
        task.pageNumber = 1;
        task.pageLinks[0] = imageUrl;
        return true;
      },
      getImageURL: async (): Promise<boolean> => true,
      dispose: async (): Promise<void> => undefined,
    };
  }

  createLoginSession(): ModuleLoginPort {
    return {
      login: async () => ({ status: 0, cookies: '' }),
      dispose: async (): Promise<void> => undefined,
    };
  }
}

let origin: CountingOrigin;
let dataDir: string;
let runtime: Awaited<ReturnType<typeof buildRuntime>>;
let deadProxyPort: number;
let chapter = 0;

function config(dir: string): RuntimeConfig {
  return {
    dataDir: dir,
    port: 0,
    staticDir: undefined,
    moduleSync: {
      repo: 'dazedcat19/fmd2',
      sha: '0'.repeat(40),
      codeloadBaseUrl: 'https://stub.invalid',
      tarballApiBaseUrl: 'https://stub.invalid',
      dataDir: dir,
      luaDirOverride: undefined,
      autoBump: false,
    },
    dbUrl: undefined,
    dbApiBase: undefined,
    bootstrapCatalogIds: [],
    // The operator narrowed egress to the module's own site.
    httpAllowedHosts: [ALLOWED_HOST],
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

async function setProxy(body: Record<string, string>): Promise<void> {
  const res = await runtime.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: body });
  expect(res.statusCode).toBe(200);
}

/** Enqueue one chapter, wait for its first outcome (done, or an error). */
async function runChapter(): Promise<{ state: string; error?: string }> {
  chapter += 1;
  const create = await runtime.app.inject({
    method: 'POST',
    url: '/api/jobs/download',
    payload: {
      moduleId: MODULE_ID,
      mangaUrl: `https://${ALLOWED_HOST}/manga/1`,
      mangaTitle: 'Outbound Manga',
      chapterLink: `https://${ALLOWED_HOST}/manga/1/ch/${String(chapter)}`,
      chapterName: `Chapter ${String(chapter)}`,
    },
  });
  expect(create.statusCode).toBe(201);
  const id = (create.json().job as { id: string }).id;
  let job: { state: string; error?: string } = { state: 'queued' };
  for (let i = 0; i < 300 && job.state !== 'done' && job.error === undefined; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    job = (await runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` })).json().job as typeof job;
  }
  if (job.state !== 'done') {
    await runtime.app.inject({ method: 'POST', url: `/api/jobs/${id}/cancel` });
  }
  return job;
}

beforeAll(async (): Promise<void> => {
  origin = await startCountingOrigin();
  deadProxyPort = await deadPort();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-outbound-images-'));
  runtime = await buildRuntime({
    config: config(dataDir),
    log: (): void => undefined,
    version: '0.1.0-test',
    substrate: new ScriptedRuntime(),
  });
  await runtime.bootstrap.run();
}, 60_000);

afterAll(async (): Promise<void> => {
  await runtime.dispose();
  await origin.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('page images obey the outbound policy (NEW-3)', (): void => {
  it('control: no proxy, loopback image → the chapter downloads', async (): Promise<void> => {
    await setProxy({ type: '', host: '', port: '', user: '', pass: '' });
    imageUrl = `${origin.base}/img/control.png`;
    const job = await runChapter();
    expect(job).toMatchObject({ state: 'done' });
    expect(origin.paths()).toContain('/img/control.png');
  }, 30_000);

  it('dead SOCKS5 proxy: the image fetch fails with the proxy error; no direct connection reaches the origin', async (): Promise<void> => {
    await setProxy({ type: 'SOCKS5', host: '127.0.0.1', port: String(deadProxyPort), user: '', pass: '' });
    imageUrl = `${origin.base}/img/behind-proxy.png`;
    const before = origin.connections();
    const job = await runChapter();
    expect(job.state).not.toBe('done');
    expect(job.error ?? '').toContain(`proxy request failed via SOCKS5 proxy 127.0.0.1:${String(deadProxyPort)}`);
    expect(origin.connections()).toBe(before);
    expect(origin.paths()).not.toContain('/img/behind-proxy.png');
  }, 30_000);

  it('an image host outside FMD_HTTP_ALLOW_HOSTS is refused', async (): Promise<void> => {
    await setProxy({ type: '', host: '', port: '', user: '', pass: '' });
    // The live repro: allow-list = the module site, pages on another CDN.
    imageUrl = 'https://cdn.readdetectiveconan.test/file/mangap/1/1.jpeg';
    const job = await runChapter();
    expect(job.state).not.toBe('done');
    expect(job.error ?? '').toContain(
      'outbound refused: host cdn.readdetectiveconan.test is outside the module HTTP allow-list (FMD_HTTP_ALLOW_HOSTS)',
    );
  }, 30_000);
});

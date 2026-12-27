import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildRuntime, type RuntimeConfig } from '../../src/runtime/assembly.js';
import { e2eConstants, buildUpstreamTree, startMock, type MockUpstream, type UpstreamTree } from './fixtures.js';
import { deadPort } from '../engine/shims/outbound-fixtures.js';

/**
 * Operator review F4, end to end on the PRODUCTION assembly (real engine
 * thread, real E2ESeed module, the real e2e mock upstream as a separate
 * loopback process): with a configured proxy that is unreachable,
 * POST /api/info and a real chapter download FAIL with the proxy error
 * and the mock origin logs no request for them. Pre-fix, install.ts
 * dropped the proxy and both went direct (info answered 200).
 */

let mock: MockUpstream;
let upstream: UpstreamTree;
let upstreamRoot: string;
let dataDir: string;
let runtime: Awaited<ReturnType<typeof buildRuntime>>;
let deadProxyPort: number;

function config(dir: string, mockBase: string): RuntimeConfig {
  const e2e = e2eConstants();
  return {
    dataDir: dir,
    port: 0,
    staticDir: undefined,
    apiTokenEnv: undefined,
    moduleSync: {
      repo: e2e.repo,
      sha: e2e.luaSha,
      codeloadBaseUrl: `${mockBase}/codeload`,
      tarballApiBaseUrl: `${mockBase}/api-github`,
      dataDir: dir,
      luaDirOverride: undefined,
      autoBump: false,
    },
    dbUrl: `${mockBase}/FMD2-DB/master`,
    dbApiBase: `${mockBase}/api-github`,
    bootstrapCatalogIds: [e2e.catalogId],
    httpAllowedHosts: [],
    bootstrapStageDelayMs: 0,
    bootstrapDisabled: false,
    favoriteMaxConcurrent: 1,
    favoriteIntervalMs: 60 * 60 * 1_000,
    browserSidecarUrl: '',
    favoriteJitterMs: 0,
    liveScrapeTtlMs: 6 * 60 * 60 * 1_000,
    liveScrapeConcurrency: 1,
    liveScrapeHostLimit: 4,
  };
}

async function mockPaths(): Promise<string[]> {
  const log = (await (await fetch(`${mock.base}/_requests`)).json()) as { requests: { path: string }[] };
  return log.requests.map((r) => r.path);
}

async function setProxy(body: Record<string, string>): Promise<void> {
  const res = await runtime.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: body });
  expect(res.statusCode).toBe(200);
}

beforeAll(async (): Promise<void> => {
  upstreamRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-outbound-upstream-'));
  const started = await startMock(upstreamRoot);
  mock = started.mock;
  upstream = buildUpstreamTree({ mockBase: started.base, outDir: upstreamRoot });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-outbound-data-'));
  deadProxyPort = await deadPort();
  runtime = await buildRuntime({ config: config(dataDir, mock.base), log: (): void => undefined, version: '0.1.0-test' });
  await runtime.bootstrap.run();
}, 120_000);

afterAll(async (): Promise<void> => {
  await runtime.dispose();
  mock.stop();
  upstream.cleanup();
  fs.rmSync(upstreamRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('outbound fails closed on the production assembly (F4)', (): void => {
  it('dead SOCKS5 proxy: /api/info fails with the proxy error; the origin never sees the request', async (): Promise<void> => {
    const e2e = e2eConstants();
    await setProxy({ type: 'SOCKS5', host: '127.0.0.1', port: String(deadProxyPort), user: '', pass: '' });
    const res = await runtime.app.inject({
      method: 'POST',
      url: '/api/info',
      payload: { moduleId: e2e.catalogId, url: `${mock.base}/manga/alpha-quest` },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'upstream_error' } });
    expect(JSON.stringify(res.json())).toContain(`proxy connect failed: connect ECONNREFUSED 127.0.0.1:${String(deadProxyPort)}`);
    expect(await mockPaths()).not.toContain('/manga/alpha-quest');
  }, 60_000);

  it('dead proxy: a real chapter download fails at its first module hop; no chapter/image request reaches the origin', async (): Promise<void> => {
    const e2e = e2eConstants();
    await setProxy({ type: 'SOCKS5', host: '127.0.0.1', port: String(deadProxyPort), user: '', pass: '' });
    const create = await runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: {
        moduleId: e2e.catalogId,
        mangaUrl: `${mock.base}/manga/alpha-quest`,
        mangaTitle: 'Alpha Quest',
        chapterLink: '/manga/alpha-quest/ch/1',
        chapterName: 'Chapter 1: The Beginning',
      },
    });
    expect(create.statusCode).toBe(201);
    const id = (create.json().job as { id: string }).id;
    let job: { state: string; error?: string } = { state: 'queued' };
    for (let i = 0; i < 200 && job.error === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      job = (await runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` })).json().job as typeof job;
    }
    // The chapter's first module hop (GetPageNumber) dies at the proxy;
    // the job error names the failed event (the transport line names the
    // proxy). Nothing reached the origin directly.
    expect(job.error ?? '').toContain('GetPageNumber failed');
    await runtime.app.inject({ method: 'POST', url: `/api/jobs/${id}/cancel` });
    expect((await mockPaths()).filter((p) => p.startsWith('/manga/alpha-quest/ch/1'))).toEqual([]);
  }, 60_000);

  it('control: with the proxy cleared the same /api/info call reaches the origin', async (): Promise<void> => {
    const e2e = e2eConstants();
    await setProxy({ type: '', host: '', port: '', user: '', pass: '' });
    const res = await runtime.app.inject({
      method: 'POST',
      url: '/api/info',
      payload: { moduleId: e2e.catalogId, url: `${mock.base}/manga/alpha-quest` },
    });
    expect(res.statusCode).toBe(200);
    expect(await mockPaths()).toContain('/manga/alpha-quest');
  }, 60_000);
});

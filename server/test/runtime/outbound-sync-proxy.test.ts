import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildRuntime, type RuntimeConfig } from '../../src/runtime/assembly.js';
import { e2eConstants, buildUpstreamTree, startMock, type MockUpstream, type UpstreamTree } from './fixtures.js';
import { deadPort } from '../engine/shims/outbound-fixtures.js';

/**
 * Outbound hardening II (story 07 follow-up), end to end on the
 * PRODUCTION assembly: the platform sync traffic — the GitHub module
 * tree (codeload zipball → api tarball fallback) and the FMD2-DB catalog
 * (commits API + blob) — rides the operator's global proxy. With a dead
 * proxy configured, POST /api/sync/modules and POST /api/sync/catalog/:id
 * FAIL with the proxy error and the mock GitHub logs no request for
 * them. Pre-fix both went out on Node's global fetch, direct.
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
  upstreamRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-syncproxy-upstream-'));
  const started = await startMock(upstreamRoot);
  mock = started.mock;
  upstream = buildUpstreamTree({ mockBase: started.base, outDir: upstreamRoot });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-syncproxy-data-'));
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

/** Requests logged since `since`, minus the log probe's own GETs. */
async function newPaths(since: number): Promise<string[]> {
  return (await mockPaths()).slice(since).filter((p) => p !== '/_requests');
}

describe('platform sync rides the global proxy, fail closed', (): void => {
  it('dead SOCKS5 proxy: module sync fails with the proxy error; GitHub (mock) sees no request', async (): Promise<void> => {
    await setProxy({ type: 'SOCKS5', host: '127.0.0.1', port: String(deadProxyPort), user: '', pass: '' });
    const since = (await mockPaths()).length;
    const res = await runtime.app.inject({ method: 'POST', url: '/api/sync/modules' });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    const text = JSON.stringify(res.json());
    expect(text).toContain(`proxy request failed via SOCKS5 proxy 127.0.0.1:${String(deadProxyPort)}`);
    expect(await newPaths(since)).toEqual([]);
  }, 60_000);

  it('dead HTTP proxy: catalog sync fails with the proxy error; GitHub (mock) sees no request', async (): Promise<void> => {
    const e2e = e2eConstants();
    await setProxy({ type: 'HTTP', host: '127.0.0.1', port: String(deadProxyPort), user: '', pass: '' });
    const since = (await mockPaths()).length;
    const res = await runtime.app.inject({ method: 'POST', url: `/api/sync/catalog/${e2e.catalogId}` });
    const text = JSON.stringify(res.json());
    expect(text).toContain(`proxy request failed via HTTP proxy 127.0.0.1:${String(deadProxyPort)}`);
    expect(res.statusCode === 200 ? (res.json() as { result: { status: string } }).result.status : 'error').not.toBe(
      'installed',
    );
    expect(await newPaths(since)).toEqual([]);
  }, 60_000);

  it('control: with the proxy cleared the same catalog sync reaches the mock directly', async (): Promise<void> => {
    const e2e = e2eConstants();
    await setProxy({ type: '', host: '', port: '', user: '', pass: '' });
    const since = (await mockPaths()).length;
    await runtime.app.inject({ method: 'POST', url: `/api/sync/catalog/${e2e.catalogId}` });
    expect((await newPaths(since)).some((p) => p.includes('api-github') || p.includes('FMD2-DB'))).toBe(true);
  }, 60_000);
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRuntime, type RuntimeConfig } from '../../src/runtime/assembly.js';
import { e2eConstants, buildUpstreamTree, startMock, type MockUpstream, type UpstreamTree } from './fixtures.js';

/**
 * Story 29 (PR #14 review, blocking 1 — ux-desktop D-10): the
 * /api/search response cache must not outlive the data it answered
 * over. PRODUCTION runtime assembly, offline (the loopback mock
 * upstream the compose e2e runs):
 *
 * - a search made DURING the first-run bootstrap (nothing installed —
 *   0 entries) is not served again after the bootstrap installs the
 *   catalogs: the same query right after the ready flip returns rows;
 * - after ready, installing a catalog (POST /api/sync/catalog/:id —
 *   the Install catalog action) makes the very next identical search
 *   include it, inside the 30 s TTL.
 *
 * Both failed before the fix: the cache kept the empty answer for its
 * whole TTL (only the preferred-sites PUT ever invalidated it).
 */

let mock: MockUpstream;
let upstream: UpstreamTree;
let upstreamRoot: string;

beforeAll(async (): Promise<void> => {
  upstreamRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-search-boot-upstream-'));
  const started = await startMock(upstreamRoot);
  mock = started.mock;
  upstream = buildUpstreamTree({ mockBase: started.base, outDir: upstreamRoot });
}, 60_000);

afterAll((): void => {
  mock.stop();
  upstream.cleanup();
  fs.rmSync(upstreamRoot, { recursive: true, force: true });
});

function config(dataDir: string, bootstrapCatalogIds: readonly string[]): RuntimeConfig {
  const e2e = e2eConstants();
  return {
    dataDir,
    port: 0,
    staticDir: undefined,
    apiTokenEnv: undefined,
    moduleSync: {
      repo: e2e.repo,
      sha: e2e.luaSha,
      codeloadBaseUrl: `${mock.base}/codeload`,
      tarballApiBaseUrl: `${mock.base}/api-github`,
      dataDir,
      luaDirOverride: undefined,
      autoBump: false,
    },
    dbUrl: `${mock.base}/FMD2-DB/master`,
    dbApiBase: `${mock.base}/api-github`,
    bootstrapCatalogIds: [...bootstrapCatalogIds],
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

interface SearchPage {
  readonly entries: readonly { readonly title: string; readonly site: string }[];
  readonly excluded: readonly { readonly siteId: string }[];
}

describe('/api/search after the first-run bootstrap and after an install (no stale cached empty answer)', (): void => {
  it('a search made during bootstrap is answered fresh once the bootstrap installed the catalogs', async (): Promise<void> => {
    const e2e = e2eConstants();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-search-boot-'));
    const runtime = await buildRuntime({ config: config(dataDir, [e2e.catalogId]), log: (): void => undefined, version: '0.1.0-test' });
    try {
      expect((await runtime.app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503);
      const during = await runtime.app.inject({ method: 'GET', url: '/api/search?q=alpha' });
      expect(during.statusCode).toBe(200);
      expect((during.json() as SearchPage).entries).toHaveLength(0);

      await runtime.bootstrap.run();
      expect((await runtime.app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);

      const after = await runtime.app.inject({ method: 'GET', url: '/api/search?q=alpha' });
      expect(after.statusCode).toBe(200);
      const body = after.json() as SearchPage;
      expect(body.entries.length).toBeGreaterThan(0);
      expect(body.entries.some((entry): boolean => entry.site === e2e.catalogId)).toBe(true);
    } finally {
      await runtime.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('an Install catalog after ready shows up in the very next identical search (inside the TTL)', async (): Promise<void> => {
    const e2e = e2eConstants();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-search-install-'));
    // the bootstrap installs NO catalog: the fixture site is registered but excluded
    const runtime = await buildRuntime({ config: config(dataDir, []), log: (): void => undefined, version: '0.1.0-test' });
    try {
      await runtime.bootstrap.run();
      expect((await runtime.app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);

      const before = (await runtime.app.inject({ method: 'GET', url: '/api/search?q=alpha' })).json() as SearchPage;
      expect(before.entries).toHaveLength(0);
      expect(before.excluded.some((site): boolean => site.siteId === e2e.catalogId)).toBe(true);

      const install = await runtime.app.inject({ method: 'POST', url: `/api/sync/catalog/${e2e.catalogId}`, payload: {} });
      expect(install.statusCode).toBe(200);

      const after = (await runtime.app.inject({ method: 'GET', url: '/api/search?q=alpha' })).json() as SearchPage;
      expect(after.entries.some((entry): boolean => entry.site === e2e.catalogId)).toBe(true);
      expect(after.excluded.some((site): boolean => site.siteId === e2e.catalogId)).toBe(false);
    } finally {
      await runtime.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }, 120_000);
});

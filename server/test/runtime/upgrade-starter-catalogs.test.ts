import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildRuntime, type RuntimeAssembly, type RuntimeConfig } from '../../src/runtime/assembly.js';
import {
  buildUpstreamTree,
  e2eConstants,
  freePort,
  startMock,
  type MockUpstream,
  type UpstreamTree,
} from './fixtures.js';

/**
 * Story 43 (v0.6.0 pre-tag audit GAP 1, P2): starter catalogs install on
 * a data dir's FIRST run only. On e041dc7 every boot synced each
 * configured id without a receipt, so the story-29 default-list change
 * made the first 0.6.0 boot on a 0.5.0 data dir download the new
 * starters, and with FMD2-DB unreachable /readyz stayed 503 forever.
 *
 * Offline: the REAL e2e mock upstream on loopback. "FMD2-DB unreachable"
 * = FMD_DB_URL / FMD_DB_API_BASE on a closed loopback port.
 *
 * OLD = the starter list the data dir was bootstrapped with (the e2e
 * fixture catalog); NEW = a starter added by a later release (served by
 * the mock, so any install of it would succeed and be visible).
 */

const NEW_ID = 'feedfacefeedfacefeedfacefeedface';
/** bootstrap.ts BOOTSTRAP_STATE_FILE (literal, so the test runs against e041dc7 too). */
const BOOTSTRAP_STATE_FILE = 'bootstrap-state.json';

let mock: MockUpstream;
let upstream: UpstreamTree;
let upstreamRoot: string;
let deadBase: string;
const dirs: string[] = [];

beforeAll(async (): Promise<void> => {
  upstreamRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-upgrade-upstream-'));
  const started = await startMock(upstreamRoot);
  mock = started.mock;
  upstream = buildUpstreamTree({ mockBase: started.base, outDir: upstreamRoot, extraCatalogIds: [NEW_ID] });
  // A port nothing listens on: every FMD2-DB request fails "fetch failed".
  deadBase = `http://127.0.0.1:${String(await freePort())}`;
}, 60_000);

afterAll((): void => {
  mock.stop();
  upstream.cleanup();
  fs.rmSync(upstreamRoot, { recursive: true, force: true });
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function newDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-upgrade-data-'));
  dirs.push(dir);
  return dir;
}

function config(dataDir: string, catalogIds: readonly string[], dbBase: string): RuntimeConfig {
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
    dbUrl: `${dbBase}/FMD2-DB/master`,
    dbApiBase: `${dbBase}/api-github`,
    bootstrapCatalogIds: catalogIds,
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

async function boot(cfg: RuntimeConfig): Promise<{ runtime: RuntimeAssembly; logs: string[] }> {
  const logs: string[] = [];
  const runtime = await buildRuntime({
    config: cfg,
    log: (message): void => {
      logs.push(message);
    },
    version: '0.6.0-test',
  });
  return { runtime, logs };
}

async function requestPaths(): Promise<string[]> {
  const log = (await (await fetch(`${mock.base}/_requests`)).json()) as { requests: { path: string }[] };
  return log.requests.map((r) => r.path);
}

function installed(dataDir: string, id: string): boolean {
  return fs.existsSync(path.join(dataDir, 'catalogs', `${id}.db`));
}

function marker(dataDir: string): { state?: string; adopted?: boolean } | undefined {
  const file = path.join(dataDir, BOOTSTRAP_STATE_FILE);
  return fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { state?: string; adopted?: boolean })
    : undefined;
}

/** A data dir bootstrapped by 0.5.0: lua tree, sync state, its starters, NO marker. */
async function legacyDataDir(): Promise<string> {
  const e2e = e2eConstants();
  const dataDir = newDataDir();
  const { runtime } = await boot(config(dataDir, [e2e.catalogId], mock.base));
  await runtime.bootstrap.run();
  expect(runtime.bootstrap.isDone).toBe(true);
  await runtime.dispose();
  // 0.5.0 never wrote the marker: this is exactly the shape it leaves.
  fs.rmSync(path.join(dataDir, BOOTSTRAP_STATE_FILE), { force: true });
  expect(installed(dataDir, e2e.catalogId)).toBe(true);
  expect(fs.existsSync(path.join(dataDir, 'lua', 'modules'))).toBe(true);
  return dataDir;
}

describe('story 43: starter catalogs install on the first run only', (): void => {
  it('(a) a 0.5.0-shaped data dir with FMD2-DB unreachable is ready at once and downloads nothing', async (): Promise<void> => {
    const e2e = e2eConstants();
    const dataDir = await legacyDataDir();

    // The first boot of the new version: the default list grew (story 29)
    // and FMD2-DB is unreachable.
    const { runtime, logs } = await boot(config(dataDir, [e2e.catalogId, NEW_ID], deadBase));
    const before = await runtime.app.inject({ method: 'GET', url: '/readyz' });
    expect(before.statusCode).toBe(503);
    const beforeReason = (before.json() as { reason: string }).reason;

    await runtime.bootstrap.run();
    expect(runtime.bootstrap.isDone).toBe(true);
    const after = await runtime.app.inject({ method: 'GET', url: '/readyz' });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ ready: true });

    expect(installed(dataDir, NEW_ID)).toBe(false);
    expect(logs.some((l) => l.includes(`syncing catalog ${NEW_ID}`))).toBe(false);
    expect(logs.some((l) => l.includes('catalog update check'))).toBe(false);
    // Not a first run: the SPA banner keys "Starting up" off this prefix.
    expect(beforeReason).toMatch(/^startup: /);
    expect(logs).toContainEqual(expect.stringContaining('existing data dir (bootstrapped before this version)'));
    expect(logs).toContainEqual(expect.stringContaining(`not installed on this data dir (${NEW_ID})`));
    // Operator dry run P3-10: an adopted dir's missing starters are informational, not a fault.
    expect(logs).toContainEqual(expect.stringContaining('optional starter catalog(s) not installed'));
    expect(logs).toContainEqual(expect.stringContaining('— not an error:'));
    expect(marker(dataDir)).toMatchObject({ state: 'complete', adopted: true });
    await runtime.dispose();
  }, 120_000);

  it('(b) a fresh data dir still installs every starter, then records the first run as complete', async (): Promise<void> => {
    const e2e = e2eConstants();
    const dataDir = newDataDir();
    const { runtime } = await boot(config(dataDir, [e2e.catalogId, NEW_ID], mock.base));
    const before = await runtime.app.inject({ method: 'GET', url: '/readyz' });
    expect((before.json() as { reason: string }).reason).toMatch(/^bootstrap: /);
    expect(runtime.bootstrap.isFirstRun).toBe(true);

    await runtime.bootstrap.run();
    expect(runtime.bootstrap.isDone).toBe(true);
    expect(installed(dataDir, e2e.catalogId)).toBe(true);
    expect(installed(dataDir, NEW_ID)).toBe(true);
    expect(marker(dataDir)).toMatchObject({ state: 'complete' });
    expect(marker(dataDir)?.adopted).toBeUndefined();
    await runtime.dispose();

    // A restart is not a first run.
    const restart = await boot(config(dataDir, [e2e.catalogId, NEW_ID], deadBase));
    expect(restart.runtime.bootstrap.isFirstRun).toBe(false);
    await restart.runtime.bootstrap.run();
    expect(restart.runtime.bootstrap.isDone).toBe(true);
    await restart.runtime.dispose();
  }, 120_000);

  it('(c) an interrupted first bootstrap (modules installed, catalogs not) retries the starters on the next boot', async (): Promise<void> => {
    const e2e = e2eConstants();
    const dataDir = newDataDir();
    // Attempt 1: module sync lands, FMD2-DB is down → the catalogs stage fails.
    const first = await boot(config(dataDir, [e2e.catalogId, NEW_ID], deadBase));
    await first.runtime.bootstrap.run();
    expect(first.runtime.bootstrap.isDone).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'lua', 'modules'))).toBe(true);
    expect(installed(dataDir, e2e.catalogId)).toBe(false);
    // The populated-looking dir stays a first run: the marker was written
    // before any sync.
    expect(marker(dataDir)).toMatchObject({ state: 'pending' });
    await first.runtime.dispose();

    // Next boot, FMD2-DB back: still a first run, every starter installs.
    const second = await boot(config(dataDir, [e2e.catalogId, NEW_ID], mock.base));
    expect(second.runtime.bootstrap.isFirstRun).toBe(true);
    const before = await second.runtime.app.inject({ method: 'GET', url: '/readyz' });
    expect((before.json() as { reason: string }).reason).toMatch(/^bootstrap: /);
    await second.runtime.bootstrap.run();
    expect(second.runtime.bootstrap.isDone).toBe(true);
    expect(installed(dataDir, e2e.catalogId)).toBe(true);
    expect(installed(dataDir, NEW_ID)).toBe(true);
    expect(marker(dataDir)).toMatchObject({ state: 'complete' });
    await second.runtime.dispose();
  }, 120_000);

  it('(d) a defaults-list change never auto-installs on an existing dir — FMD2-DB reachable — and Settings → Sites still installs it', async (): Promise<void> => {
    const e2e = e2eConstants();
    const dataDir = await legacyDataDir();
    // Adopt (first new-version boot), then boot AGAIN with FMD2-DB reachable.
    const adopt = await boot(config(dataDir, [e2e.catalogId, NEW_ID], deadBase));
    await adopt.runtime.bootstrap.run();
    await adopt.runtime.dispose();

    const newBlob = `/FMD2-DB/master/7z/${NEW_ID}.7z`;
    const seenBefore = (await requestPaths()).filter((p) => p.startsWith(newBlob)).length;
    const { runtime, logs } = await boot(config(dataDir, [e2e.catalogId, NEW_ID], mock.base));
    await runtime.bootstrap.run();
    expect(runtime.bootstrap.isDone).toBe(true);
    expect(installed(dataDir, NEW_ID)).toBe(false);
    expect(logs.some((l) => l.includes(`syncing catalog ${NEW_ID}`))).toBe(false);

    // "Sync all" refreshes what is installed; it does not install a starter.
    const all = await runtime.app.inject({ method: 'POST', url: '/api/sync/catalog/all' });
    expect(all.statusCode).toBe(200);
    expect(installed(dataDir, NEW_ID)).toBe(false);
    expect((await requestPaths()).filter((p) => p.startsWith(newBlob)).length).toBe(seenBefore);

    // Settings → Sites "Install catalog" (POST /api/sync/catalog/:id) installs it.
    const install = await runtime.app.inject({ method: 'POST', url: `/api/sync/catalog/${NEW_ID}` });
    expect(install.statusCode).toBe(200);
    expect(install.json()).toMatchObject({ ok: true, result: { id: NEW_ID, state: 'updated' } });
    expect(installed(dataDir, NEW_ID)).toBe(true);
    await runtime.dispose();
  }, 120_000);
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { buildRuntime, type RuntimeAssembly, type RuntimeConfig } from '../../src/runtime/assembly.js';
import { buildUpstreamTree, e2eConstants, freePort, startMock, type MockUpstream, type UpstreamTree } from './fixtures.js';

/**
 * Story 44 (PR #27 review): a FRESH data dir starts with MangaKatana's
 * "Server preference" = Server 2 (`svrpref` 1) — the default Server 1
 * CDN answers 403 (nginx Referer check; FMD2 sends no Referer). It is a
 * stored user setting in the same `modules.settings` store the Settings
 * editor writes, seeded on the first run; a value the user stored is kept.
 *
 * Story 73: a data dir upgraded from 0.5.x (bootstrapped before the seed
 * existed) gets the same value ONCE from the module-option migration —
 * only when no value is stored (the user never chose one); a stored
 * value of any kind is kept, and the applied migration is recorded so a
 * later change is never revisited.
 *
 * Offline: the real e2e mock upstream on loopback; the store is read
 * from app.db (`app_settings.modules.settings`) after each boot.
 */

const MANGAKATANA_ID = '29826228ef9e4d1bad17f4c22e8d9951';
const BOOTSTRAP_STATE_FILE = 'bootstrap-state.json';

let mock: MockUpstream;
let upstream: UpstreamTree;
let upstreamRoot: string;
let deadBase: string;
const dirs: string[] = [];

beforeAll(async (): Promise<void> => {
  upstreamRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-seed-upstream-'));
  const started = await startMock(upstreamRoot);
  mock = started.mock;
  upstream = buildUpstreamTree({ mockBase: started.base, outDir: upstreamRoot });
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-seed-data-'));
  dirs.push(dir);
  return dir;
}

function config(dataDir: string, dbBase: string): RuntimeConfig {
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

async function bootAndRun(dataDir: string, dbBase: string = mock.base): Promise<RuntimeAssembly> {
  const runtime = await buildRuntime({ config: config(dataDir, dbBase), log: (): void => undefined, version: '0.6.0-test' });
  await runtime.bootstrap.run();
  return runtime;
}

type StoredSettings = Record<string, { options?: Record<string, unknown> }>;

function storedSettings(dataDir: string): StoredSettings | undefined {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'modules.settings'").get() as
      | { value: string }
      | undefined;
    return row === undefined ? undefined : (JSON.parse(row.value) as StoredSettings);
  } finally {
    db.close();
  }
}

function svrpref(dataDir: string): unknown {
  return storedSettings(dataDir)?.[MANGAKATANA_ID]?.options?.['svrpref'];
}

const MIGRATIONS_SETTING = 'modules.option-migrations';

function readSetting(dataDir: string, key: string): string | undefined {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}

function writeSetting(dataDir: string, key: string, value: string | undefined): void {
  const db = new Database(path.join(dataDir, 'app.db'));
  try {
    if (value === undefined) {
      db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
    } else {
      db.prepare(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(key, value);
    }
  } finally {
    db.close();
  }
}

/** Write the store as the Settings editor would have left it (or drop it: `undefined`). */
function writeSettings(dataDir: string, settings: StoredSettings | undefined): void {
  const db = new Database(path.join(dataDir, 'app.db'));
  try {
    if (settings === undefined) {
      db.prepare("DELETE FROM app_settings WHERE key = 'modules.settings'").run();
    } else {
      db.prepare(
        "INSERT INTO app_settings (key, value) VALUES ('modules.settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(JSON.stringify(settings));
    }
  } finally {
    db.close();
  }
}

describe('story 44: a fresh data dir defaults MangaKatana to Server 2', (): void => {
  it('the first run seeds svrpref = 1 into the settings store, and it persists across a restart', async (): Promise<void> => {
    const dataDir = newDataDir();
    const first = await bootAndRun(dataDir);
    expect(first.bootstrap.isDone).toBe(true);
    await first.dispose();
    expect(svrpref(dataDir)).toBe(1);

    // v1.0.0-rc1 audit GAP 2: the seed IS the migration, so the first run
    // records it — the second boot used to log "already stored (1); kept".
    expect(readSetting(dataDir, MIGRATIONS_SETTING)).toBe(JSON.stringify(['mangakatana-svrpref-server2']));

    const restart = await bootAndRun(dataDir, deadBase);
    expect(restart.bootstrap.isFirstRun).toBe(false);
    await restart.dispose();
    expect(svrpref(dataDir)).toBe(1);
  }, 120_000);

  it('story 73: a 0.5.x-shaped data dir is migrated to Server 2 once, through the same store', async (): Promise<void> => {
    const dataDir = newDataDir();
    const first = await bootAndRun(dataDir);
    await first.dispose();
    // positive control: the fresh run seeded it
    expect(svrpref(dataDir)).toBe(1);
    // Reshape into what 0.5.x leaves: no first-run marker, no seeded
    // setting, no migration record.
    fs.rmSync(path.join(dataDir, BOOTSTRAP_STATE_FILE), { force: true });
    writeSettings(dataDir, undefined);
    writeSetting(dataDir, MIGRATIONS_SETTING, undefined);

    const upgraded = await bootAndRun(dataDir, deadBase);
    expect(upgraded.bootstrap.isDone).toBe(true);
    expect(upgraded.bootstrap.isFirstRun).toBe(false);
    await upgraded.dispose();
    expect(svrpref(dataDir)).toBe(1);
    expect(readSetting(dataDir, MIGRATIONS_SETTING)).toBe(JSON.stringify(['mangakatana-svrpref-server2']));

    // one-time: the user then picks Server 1 again (stored 0), or the
    // value is gone entirely — a later boot never re-applies the migration
    writeSettings(dataDir, { [MANGAKATANA_ID]: { options: { svrpref: 0 } } });
    const again = await bootAndRun(dataDir, deadBase);
    await again.dispose();
    expect(svrpref(dataDir)).toBe(0);
    writeSettings(dataDir, undefined);
    const third = await bootAndRun(dataDir, deadBase);
    await third.dispose();
    expect(svrpref(dataDir)).toBeUndefined();
  }, 180_000);

  it('story 73: a value the user stored before the upgrade is kept (and the migration is recorded)', async (): Promise<void> => {
    const dataDir = newDataDir();
    const first = await bootAndRun(dataDir);
    await first.dispose();
    fs.rmSync(path.join(dataDir, BOOTSTRAP_STATE_FILE), { force: true });
    writeSetting(dataDir, MIGRATIONS_SETTING, undefined);
    // 0.5.x user who explicitly chose Server 1 (and another module's options)
    writeSettings(dataDir, {
      [MANGAKATANA_ID]: { options: { svrpref: 0 } },
      other: { options: { foo: true } },
    });

    const upgraded = await bootAndRun(dataDir, deadBase);
    await upgraded.dispose();
    expect(svrpref(dataDir)).toBe(0);
    expect(storedSettings(dataDir)?.['other']?.options).toEqual({ foo: true });
    expect(readSetting(dataDir, MIGRATIONS_SETTING)).toBe(JSON.stringify(['mangakatana-svrpref-server2']));
  }, 120_000);

  it('a value the user stored is kept: after the first run, and across a retried first run', async (): Promise<void> => {
    // (1) completed first run, then the user switches back to Server 1
    const done = newDataDir();
    const first = await bootAndRun(done);
    await first.dispose();
    expect(svrpref(done)).toBe(1);
    writeSettings(done, { [MANGAKATANA_ID]: { options: { svrpref: 0 } } });
    const restart = await bootAndRun(done);
    await restart.dispose();
    expect(svrpref(done)).toBe(0);

    // (2) interrupted first run (FMD2-DB down), the user picks Server 3,
    // and the retried first run does not overwrite it
    const interrupted = newDataDir();
    const attempt1 = await bootAndRun(interrupted, deadBase);
    expect(attempt1.bootstrap.isDone).toBe(false);
    await attempt1.dispose();
    expect(svrpref(interrupted)).toBe(1);
    writeSettings(interrupted, { [MANGAKATANA_ID]: { options: { svrpref: 2 } } });
    const attempt2 = await bootAndRun(interrupted);
    expect(attempt2.bootstrap.isFirstRun).toBe(true);
    expect(attempt2.bootstrap.isDone).toBe(true);
    await attempt2.dispose();
    expect(svrpref(interrupted)).toBe(2);
  }, 180_000);
});

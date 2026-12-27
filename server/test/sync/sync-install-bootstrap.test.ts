/**
 * TLA+ SyncInstall findings on the D20 bootstrap (tla/SyncInstall/README.md)
 * + operator F12 — FIXED (story 15):
 *
 * F7  — SIGTERM's bootstrap.cancel() during the catalogs stage was
 *       overwritten by `stage = 'done'`; cancellation now sticks.
 * F9  — the catalogs stage trusted the install RECEIPT, not the db: a
 *       receipt whose catalog db is gone is now NOT installed (re-synced).
 * F12 — a bumped module pin (FMD2_LUA_SHA) on a populated data dir was
 *       skipped ("lua tree present"); the installed tree's recorded sha is
 *       now compared with the configured pin and a mismatch re-syncs
 *       (refusals keep the installed tree, loudly).
 * F3  — a lua/ lost between the swap's two renames is restored from its
 *       backup before the module stage decides anything.
 * Offline: every dependency is a fake.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BootstrapRunner, type BootstrapDeps } from '../../src/runtime/bootstrap.js';

const ID = '0123456789abcdef0123456789abcdef';
const PIN_OLD = 'a'.repeat(40);
const PIN_NEW = 'b'.repeat(40);

describe('TLA SyncInstall bootstrap findings', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function dataDir(): string {
    mkdirSync('/tmp/opencode', { recursive: true });
    const d = mkdtempSync('/tmp/opencode/tla-boot-');
    dirs.push(d);
    return d;
  }

  /** A populated data dir: lua tree + sync_state recorded at `sha`. */
  function populated(sha: string): string {
    const dir = dataDir();
    mkdirSync(join(dir, 'lua', 'modules'), { recursive: true });
    writeFileSync(join(dir, 'lua', 'modules', 'Alpha.lua'), 'installed');
    writeFileSync(join(dir, 'sync-state.json'), JSON.stringify({ repos: { 'dazedcat19/FMD2': { sha } } }));
    return dir;
  }

  function runnerFor(
    dir: string,
    overrides: Partial<BootstrapDeps> & { configured?: string },
  ): { runner: BootstrapRunner; logs: string[]; moduleSyncs: () => number } {
    const logs: string[] = [];
    let moduleSyncs = 0;
    const runner = new BootstrapRunner({
      dataDir: dir,
      syncModules: async () => {
        moduleSyncs += 1;
        return { sha: overrides.configured ?? PIN_NEW, report: { modules: 1 } };
      },
      bootRegistry: async () => ({ source: 'sweep', modules: 1 }),
      checkCatalogUpdates: async () => ({ changed: false, headSha: 'c'.repeat(40) }),
      syncCatalog: async () => ({ state: 'updated' }),
      catalogIds: [],
      log: (m) => logs.push(m),
      modulePin: {
        configured: overrides.configured ?? PIN_NEW,
        installed: async () =>
          (JSON.parse(readFileSync(join(dir, 'sync-state.json'), 'utf8')) as { repos: Record<string, { sha: string }> })
            .repos['dazedcat19/FMD2']?.sha,
      },
      ...overrides,
    });
    return { runner, logs, moduleSyncs: () => moduleSyncs };
  }

  it('F7: cancel() during the catalogs stage stays cancelled (never overwritten by done)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => undefined;
    const inCatalog = new Promise<void>((r) => {
      entered = r;
    });
    const runner = new BootstrapRunner({
      dataDir: dataDir(),
      syncModules: async () => ({ sha: 'a'.repeat(40), report: { modules: 1 } }),
      bootRegistry: async () => ({ source: 'sweep', modules: 1 }),
      checkCatalogUpdates: async () => ({ changed: true, headSha: 'b'.repeat(40) }),
      syncCatalog: async () => {
        entered();
        await gate;
        return { state: 'updated' };
      },
      catalogIds: [ID],
      log: () => undefined,
    });
    const run = runner.run();
    await inCatalog;
    runner.cancel(); // SIGTERM drain (runtime-entry.ts:61)
    expect(runner.readiness().reason).toMatch(/cancelled/);
    release();
    await run;
    expect(runner.isDone).toBe(false);
    expect(runner.readiness()).toEqual({ ready: false, reason: 'bootstrap cancelled (shutdown)' });
  });

  it('F9: a receipt without its db is NOT installed — the catalog is re-synced', async () => {
    const dir = dataDir();
    mkdirSync(join(dir, 'catalogs'), { recursive: true });
    writeFileSync(join(dir, 'catalogs', `${ID}.meta.json`), JSON.stringify({ dbSha: 'x', fetchedAt: '' }));
    // (no catalogs/<ID>.db — deleted by the operator / lost)
    const synced: string[] = [];
    const runner = new BootstrapRunner({
      dataDir: dir,
      syncModules: async () => ({ sha: 'a'.repeat(40), report: { modules: 1 } }),
      bootRegistry: async () => ({ source: 'sweep', modules: 1 }),
      checkCatalogUpdates: async () => ({ changed: false, headSha: 'b'.repeat(40) }),
      syncCatalog: async (id) => {
        synced.push(id);
        return { state: 'updated' };
      },
      catalogIds: [ID],
      log: () => undefined,
    });
    await runner.run();
    expect(runner.isDone).toBe(true);
    expect(synced).toEqual([ID]);
  });

  it('F9: the injected verifier decides — a corrupt db with a receipt is re-synced', async () => {
    const dir = dataDir();
    mkdirSync(join(dir, 'catalogs'), { recursive: true });
    writeFileSync(join(dir, 'catalogs', `${ID}.meta.json`), JSON.stringify({ dbSha: 'x', fetchedAt: '' }));
    writeFileSync(join(dir, 'catalogs', `${ID}.db`), '');
    const synced: string[] = [];
    const { runner } = runnerFor(dir, {
      catalogIds: [ID],
      catalogInstalled: () => false,
      syncCatalog: async (id) => {
        synced.push(id);
        return { state: 'updated' };
      },
    });
    await runner.run();
    expect(synced).toEqual([ID]);
  });

  it('F12: a changed module pin on a populated data dir runs module sync at boot', async () => {
    const dir = populated(PIN_OLD);
    const { runner, logs, moduleSyncs } = runnerFor(dir, { configured: PIN_NEW });
    await runner.run();
    expect(moduleSyncs()).toBe(1);
    expect(runner.isDone).toBe(true);
    expect(logs).toContainEqual(expect.stringContaining('module pin changed (installed aaaaaaaaaa → configured bbbbbbbbbb)'));
    expect(logs.some((l) => l.includes('module sync skipped'))).toBe(false);
  });

  it('F12: the configured pin already installed → module sync skipped (zero upstream traffic)', async () => {
    const { runner, logs, moduleSyncs } = runnerFor(populated(PIN_NEW), { configured: PIN_NEW });
    await runner.run();
    expect(moduleSyncs()).toBe(0);
    expect(logs).toContainEqual(expect.stringContaining('lua tree already installed — module sync skipped'));
  });

  it('F12: a refused pin-bump sync keeps the installed tree and the instance boots, loudly', async () => {
    const dir = populated(PIN_OLD);
    const { runner, logs } = runnerFor(dir, {
      configured: PIN_NEW,
      syncModules: async () => {
        throw new Error('refusing to install: staged tree failed Init-pass validation — over threshold');
      },
    });
    await runner.run();
    expect(runner.isDone).toBe(true);
    expect(readFileSync(join(dir, 'lua', 'modules', 'Alpha.lua'), 'utf8')).toBe('installed');
    expect(logs).toContainEqual(expect.stringContaining('WARNING — module sync to the configured pin failed; keeping the installed tree'));
    expect(logs).toContainEqual(expect.stringContaining('over threshold'));
  });

  it('F3: a missing lua/ with the swap backup present is restored at boot (no re-sync at the same pin)', async () => {
    const dir = populated(PIN_NEW);
    renameSync(join(dir, 'lua'), join(dir, '.lua.previous-4651778ed54a'));
    const { runner, logs, moduleSyncs } = runnerFor(dir, { configured: PIN_NEW });
    await runner.run();
    expect(existsSync(join(dir, 'lua', 'modules', 'Alpha.lua'))).toBe(true);
    expect(existsSync(join(dir, '.lua.previous-4651778ed54a'))).toBe(false);
    expect(moduleSyncs()).toBe(0);
    expect(runner.isDone).toBe(true);
    expect(logs).toContainEqual(expect.stringContaining("restored the interrupted swap's backup"));
  });
});

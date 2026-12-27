/**
 * TLA+ SyncInstall findings on the module tree (tla/SyncInstall/README.md) —
 * FIXED (story 15):
 *
 * F4 — the registry sweep (engine/registry/module-sync.ts) reads the file
 *      list + treeSha ONCE, then each file's source after an await; a tree
 *      swap between those reads yielded a MIXED registry. The runtime now
 *      routes every whole-tree operation (module sync incl. its swap, the
 *      registry boot sweep) through one ModuleTreeGuard (assembly.ts): the
 *      swap waits for the sweep, the sweep sees exactly one tree.
 * F5 — installStagedTree's final rmSync(backup) used to throw AFTER the new
 *      tree was in place, failing a successful sync. The delete is now
 *      best-effort (reported as `backupLeft`) and the boot-time
 *      recoverModuleTree sweep removes the orphan.
 * F3 — a crash between the swap's two renames left no lua/ and an orphan
 *      backup nothing restored: recoverModuleTree puts it back.
 * Offline: real wasmoon host on tiny local module files.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    rmSync: (p: import('node:fs').PathLike, opts?: import('node:fs').RmOptions): void => {
      if (String(p).includes('.previous-') && (globalThis as { __failBackupRm?: boolean }).__failBackupRm === true) {
        const err = new Error(`EACCES: permission denied, rm '${String(p)}'`) as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      actual.rmSync(p, opts);
    },
  };
});

const { ModuleSyncService } = await import('../../../src/engine/registry/module-sync.js');
const { createLuaHostFactory } = await import('../../../src/engine/lua/host.js');
const { installStagedTree, recoverModuleTree } = await import('../../../src/sync/modules/swap.js');
const { ModuleTreeGuard } = await import('../../../src/sync/modules/tree-guard.js');

function moduleSource(id: string, name: string): string {
  return `
function Init()
  local m = NewWebsiteModule()
  m.ID = '${id}'
  m.Name = '${name}'
  m.RootURL = 'https://${name.toLowerCase()}.example'
end
`;
}

function writeTree(root: string, files: Record<string, string>): void {
  mkdirSync(join(root, 'modules'), { recursive: true });
  for (const [f, src] of Object.entries(files)) {
    writeFileSync(join(root, 'modules', f), src);
  }
}

describe('TLA SyncInstall module-tree findings', () => {
  const dirs: string[] = [];
  afterEach(() => {
    (globalThis as { __failBackupRm?: boolean }).__failBackupRm = false;
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });
  function tmp(): string {
    mkdirSync('/tmp/opencode', { recursive: true });
    const d = mkdtempSync('/tmp/opencode/tla-mod-');
    dirs.push(d);
    return d;
  }

  it('F4: a tree swap queued behind a running sweep never mixes trees', async () => {
    const data = tmp();
    const lua = join(data, 'lua');
    const oldTree = {
      'Alpha.lua': moduleSource('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Alpha'),
      'Beta.lua': moduleSource('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'Beta'),
    };
    writeTree(lua, oldTree);
    const sweeper = new ModuleSyncService({ luaRoot: lua, hostFactory: createLuaHostFactory() });
    const oldSha = sweeper.treeSha();

    // new pin: Alpha renamed its module, Beta removed, Gamma added
    const staged = join(data, '.sync-x', 'lua');
    writeTree(staged, {
      'Alpha.lua': moduleSource('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'AlphaV2'),
      'Gamma.lua': moduleSource('cccccccccccccccccccccccccccccccc', 'Gamma'),
    });

    const guard = new ModuleTreeGuard();
    const sweeping = guard.exclusive(() => sweeper.sweep()); // registry boot
    const swapping = guard.exclusive(async () => installStagedTree(staged, lua)); // API sync's swap
    const result = await sweeping;
    await swapping;

    // the sweep saw exactly the OLD tree, consistently
    expect(result.summary.treeSha).toBe(oldSha);
    expect(result.registrations.map((r) => r.name).sort()).toEqual(['Alpha', 'Beta']);
    expect(result.files.every((f) => f.ok)).toBe(true);

    // the next sweep sees exactly the NEW tree
    const next = await guard.exclusive(() => sweeper.sweep());
    expect(next.summary.treeSha).not.toBe(oldSha);
    expect(next.registrations.map((r) => r.name).sort()).toEqual(['AlphaV2', 'Gamma']);
  }, 60_000);

  it('F5: a failed backup delete after a good swap is not a failed sync; boot cleanup removes the orphan', () => {
    const data = tmp();
    const lua = join(data, 'lua');
    writeTree(lua, { 'Alpha.lua': 'old' });
    const staged = join(data, '.sync-y', 'lua');
    writeTree(staged, { 'Alpha.lua': 'new' });
    (globalThis as { __failBackupRm?: boolean }).__failBackupRm = true;
    const swap = installStagedTree(staged, lua);
    expect(swap.backupLeft).toMatch(/\.lua\.previous-/);
    expect(readFileSync(join(lua, 'modules', 'Alpha.lua'), 'utf8')).toBe('new');
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(swap.backupLeft as string)).toBe(true);

    (globalThis as { __failBackupRm?: boolean }).__failBackupRm = false;
    const recovery = recoverModuleTree(data, { sweepLeftovers: true });
    expect(recovery.restored).toBeUndefined();
    expect(readdirSync(data).filter((n) => n.startsWith('.lua.previous-') || n.startsWith('.sync-'))).toEqual([]);
    expect(readFileSync(join(lua, 'modules', 'Alpha.lua'), 'utf8')).toBe('new');
  });

  it('F3: a crash between the two swap renames (no lua/, backup present) is restored at boot', () => {
    const data = tmp();
    const lua = join(data, 'lua');
    writeTree(lua, { 'Alpha.lua': 'last-good' });
    // the post-crash shape from /tmp/opencode/vsync/f3-run.sh: lua/ renamed
    // aside, staged tree never landed, a crashed staging dir left behind
    renameSync(lua, join(data, '.lua.previous-4651778ed54a'));
    writeTree(join(data, '.sync-deadbeef-x', 'lua'), { 'Alpha.lua': 'never-installed' });

    // the restore half alone is what the bootstrap runs (always safe)
    const restoreOnly = recoverModuleTree(data, { sweepLeftovers: false });
    expect(restoreOnly.restored).toContain('.lua.previous-4651778ed54a');
    expect(readFileSync(join(lua, 'modules', 'Alpha.lua'), 'utf8')).toBe('last-good');
    expect(existsSync(join(data, '.sync-deadbeef-x'))).toBe(true);

    // process start (before the listener) also sweeps crash leftovers
    const full = recoverModuleTree(data, { sweepLeftovers: true });
    expect(full.removed).toEqual([join(data, '.sync-deadbeef-x')]);
    expect(readdirSync(data).sort()).toEqual(['lua']);
  });
});

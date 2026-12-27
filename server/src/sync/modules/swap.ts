import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Atomic tree install (DESIGN.md §6): the validated staging dir is renamed
 * onto `data/lua/` — same-filesystem renames are atomic, so consumers never
 * observe a partially-written tree. The previous tree (if any) is moved
 * aside first and only deleted after the new tree is in place; any rename
 * failure rolls the previous tree back. Staging therefore happens on the
 * same volume as the data dir.
 *
 * Crash residue (TLA SyncInstall F3/F5/NEW-4): a hard kill between the two
 * renames leaves no `lua/` and an orphaned `.lua.previous-*` backup; a
 * failed backup delete after a good swap leaves an orphan next to the new
 * tree. `recoverModuleTree` repairs both at boot.
 */

export interface SwapResult {
  readonly targetDir: string;
  readonly previousExisted: boolean;
  /** The old tree's backup could not be deleted (left for boot cleanup). */
  readonly backupLeft?: string;
}

function backupPrefix(targetDir: string): string {
  return `.${basename(targetDir)}.previous-`;
}

export function installStagedTree(stagedDir: string, targetDir: string): SwapResult {
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const previousExisted = existsSync(targetDir);

  if (!previousExisted) {
    renameSync(stagedDir, targetDir);
    return { targetDir, previousExisted };
  }

  const backup = join(parent, `${backupPrefix(targetDir)}${randomBytes(6).toString('hex')}`);
  renameSync(targetDir, backup);
  try {
    renameSync(stagedDir, targetDir);
  } catch (error) {
    // roll the previous tree back — the swap must never leave a gap
    renameSync(backup, targetDir);
    throw error;
  }
  // The new tree IS installed: failing to delete the old one must not
  // turn a successful swap into a failed sync (F5) — boot cleanup
  // (recoverModuleTree) removes the orphan.
  try {
    rmSync(backup, { recursive: true, force: true });
  } catch {
    return { targetDir, previousExisted, backupLeft: backup };
  }
  return { targetDir, previousExisted };
}

export interface TreeRecovery {
  /** The backup restored onto a missing target (F3), if any. */
  readonly restored?: string;
  /** Orphan backups / staging work dirs removed. */
  readonly removed: readonly string[];
}

export interface TreeRecoveryOptions {
  /**
   * Also delete orphan backups and `.sync-*` staging dirs. Only safe
   * while no module sync can be in flight (process start, before the
   * HTTP listener); the restore half is always safe — the swap is
   * synchronous, so no in-process observer ever sees the gap.
   */
  readonly sweepLeftovers: boolean;
}

/**
 * Boot-time module-tree recovery: if `<dataDir>/lua` is missing and a
 * `.lua.previous-*` backup exists, the crash landed between the swap's
 * two renames — the backup IS the last good tree, rename it back (the
 * newest by mtime when several exist; sync-state.json still names its
 * sha, because the record happens after the swap).
 */
export function recoverModuleTree(dataDir: string, options: TreeRecoveryOptions): TreeRecovery {
  const target = join(dataDir, 'lua');
  const prefix = backupPrefix(target);
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch {
    return { removed: [] };
  }
  const backups = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => {
      const full = join(dataDir, name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        // vanished — sorts last
      }
      return { full, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  let restored: string | undefined;
  if (!existsSync(target)) {
    const newest = backups.shift();
    if (newest !== undefined) {
      renameSync(newest.full, target);
      restored = newest.full;
    }
  }

  const removed: string[] = [];
  if (options.sweepLeftovers) {
    const leftovers = [
      ...backups.map((b) => b.full),
      ...names.filter((name) => name.startsWith('.sync-')).map((name) => join(dataDir, name)),
    ];
    for (const leftover of leftovers) {
      try {
        rmSync(leftover, { recursive: true, force: true });
        removed.push(leftover);
      } catch {
        // best effort — retried next boot
      }
    }
  }
  return { ...(restored !== undefined ? { restored } : {}), removed };
}

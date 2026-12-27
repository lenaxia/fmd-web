/**
 * One-time library layout migration (library-layout story): moves every
 * ledger-recorded file still on the OLD `<module>/<manga>/<file>`
 * layout onto the new flat `<manga>/<file>` convention (module suffix
 * on the FOLDER only for duplicates — layout.ts rule 2), updates the
 * recorded ledger rows (path + effective folder), and logs a summary.
 *
 * IDEMPOTENT by detection: a row is old-layout only when its recorded
 * root-relative path is exactly `<row.moduleId>/<row.manga>/<row.fileName>`
 * — the depth-3 shape the pre-change finalizer wrote, segment-matched
 * against the row's own recorded components. saveTo rows live wherever
 * the override resolved (any depth, user-chosen segments) and are left
 * untouched; the one documented edge is a saveTo that literally
 * resolved to `<sanitized module>/<sanitized manga>/<file>` —
 * shape-identical to a default row, migrated with it.
 *
 * FIRST WRITER KEEPS THE CLEAN NAME: rows process in ascending id
 * order, and the clean folder is claimed by the first module to reach
 * it (seeded from rows ALREADY on the new layout — a partial earlier
 * run — and from folders existing on disk with no ledger attribution:
 * an unknown claim, conservative → the newcomer suffixes). No
 * retroactive renames: an already-suffixed folder never collapses back
 * onto a freed clean name.
 *
 * Files not in the ledger are not adopted (no extra logic — the
 * existing rescan/orphan machinery owns them). A file missing at its
 * recorded old path still gets its ledger row re-pointed (the row was
 * missing before; it stays missing at the new location until a rescan
 * re-links). A target already occupied by a stray file is a COLLISION:
 * nothing moves, the row keeps its old-layout path (retried next boot)
 * and the stray stays rescan truth.
 *
 * CRASH-SAFE (TLA+ LayoutMigration FIX_MIG_JOURNAL; validated F8/F10):
 *   - the folder a series (module, old manga segment) migrates into is
 *     JOURNALED (`library_layout_series`) the first time one of its rows
 *     is decided, and every later row of that series — this boot or a
 *     retry boot — reuses it: a collision, a failure or a crash never
 *     splits a series across two folders;
 *   - each move writes its target (`library_layout_move`) BEFORE the
 *     rename and re-points its ledger row in the SAME transaction that
 *     clears the intent, right after the rename — a crash in between is
 *     recovered on the next boot (source gone + journaled target present
 *     = the rename happened), never re-decided onto another folder.
 *
 * PRUNES ONLY WHAT IT EMPTIED (validated F9): after the moves, the old
 * `<module>/<manga>` directories a row was moved out of — and their
 * `<module>` parents — are removed when empty. No other directory under
 * the root is ever touched (an operator's empty folder stays).
 */
import { existsSync, mkdirSync, renameSync, rmdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LibraryLedgerRow } from './reconcile.js';
import { suffixedMangaFolder } from './layout.js';
import { layoutSeriesKey, type SqliteLibraryStore } from './store.js';
import { lexicalRelFromRoot } from '../../fs-walk.js';

export interface LayoutMigrationSummary {
  /** Files moved on disk (and their rows re-pointed). */
  readonly moved: number;
  /** Rows re-pointed whose file was already gone (stays missing). */
  readonly repointed: number;
  /** Rows moved into a suffixed duplicate folder. */
  readonly suffixed: number;
  /** Rows left untouched (already new-layout / outside root / saveTo). */
  readonly skipped: number;
  /** Targets occupied by a stray file — nothing moved, retried next boot. */
  readonly collisions: number;
  /** Unexpected per-row errors (logged; the row keeps its old path). */
  readonly failures: number;
  /** Empty directory shells pruned after the moves (old layout trees). */
  readonly pruned: number;
}

export interface LayoutMigrationDeps {
  readonly store: SqliteLibraryStore;
  /** Absolute library root (the migration is a no-op without rows). */
  readonly root: string;
  readonly log?: (message: string) => void;
}

/** Is this recorded path the OLD depth-3 layout this row itself wrote? */
export function isOldLayoutRow(root: string, row: LibraryLedgerRow): boolean {
  const rel = lexicalRelFromRoot(root, row.path);
  if (rel === undefined) {
    return false;
  }
  const segments = rel.split('/');
  return (
    segments.length === 3 &&
    segments[0] === row.moduleId &&
    segments[1] === row.manga &&
    segments[2] === row.fileName
  );
}

/**
 * Run the one-time migration (idempotent — re-running over a migrated
 * tree finds only new-layout rows and skips them all).
 */
export function migrateLibraryLayout(deps: LayoutMigrationDeps): LayoutMigrationSummary {
  const { store, root, log } = deps;
  const rows = store.allLibraryLedgerRows(); // ascending id — first writer wins
  const journal = store.layoutMigrationJournal();
  const seriesFolder = new Map<string, string>(journal.series);

  // Clean-folder claims: sanitized module segment per folder name —
  // rows already on the new layout, then the journaled series folders
  // (a crashed or partial earlier run keeps what it decided).
  const claims = new Map<string, string>();
  for (const row of rows) {
    const rel = lexicalRelFromRoot(root, row.path);
    if (rel === undefined) {
      continue;
    }
    const segments = rel.split('/');
    if (segments.length === 2 && segments[0] === row.manga && !claims.has(row.manga)) {
      claims.set(row.manga, row.moduleId);
    }
  }
  for (const [key, folder] of seriesFolder) {
    if (!claims.has(folder)) {
      claims.set(folder, key.slice(0, key.indexOf('\u0000')));
    }
  }
  // Folders on disk with no ledger attribution: unknown claims.
  const diskFolders = new Set<string>();
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        diskFolders.add(entry.name);
      }
    }
  } catch {
    // root does not exist yet (fresh deployment) — nothing to claim
  }

  let moved = 0;
  let repointed = 0;
  let suffixed = 0;
  let skipped = 0;
  let collisions = 0;
  let failures = 0;
  /** Old `<root>/<module>/<manga>` dirs a file was moved out of. */
  const emptiedDirs = new Set<string>();
  const recordedPaths = new Set(rows.map((row): string => row.path));

  for (const row of rows) {
    if (!isOldLayoutRow(root, row)) {
      skipped += 1;
      continue;
    }
    try {
      const clean = row.manga;
      const seriesKey = layoutSeriesKey(row.moduleId, row.manga);
      const plannedTarget = journal.moves.get(row.id);
      let folder = seriesFolder.get(seriesKey);
      if (folder === undefined) {
        const claimant = claims.get(clean);
        // Suffix when a DIFFERENT module holds the clean name, or when an
        // unattributed on-disk folder occupies it (unknown claim).
        const foreign =
          (claimant !== undefined && claimant !== row.moduleId) ||
          (claimant === undefined && diskFolders.has(clean));
        folder = foreign ? suffixedMangaFolder(clean, row.moduleId) : clean;
      }
      const targetPath = plannedTarget ?? join(root, folder, row.fileName);
      const sourceExists = existsSync(row.path);
      if (plannedTarget !== undefined && !sourceExists && existsSync(targetPath)) {
        // Journal recovery: the rename landed, the re-point did not.
        const st = statSync(targetPath);
        store.commitLayoutMove({ id: row.id, path: targetPath, manga: folder, bytes: st.size, mtimeMs: st.mtimeMs });
        emptiedDirs.add(dirname(row.path));
        moved += 1;
        if (folder !== clean) {
          suffixed += 1;
        }
        continue;
      }
      // Upgrade recovery: a pre-journal migration (≤ v0.4.4) that died
      // between a rename and its one-transaction persist left the file
      // at the row's own convention slot `<manga>/<file>`, unrecorded.
      // That exact slot is the app's own output convention (the
      // [file-state] "unique convention match" — rescan rule 1), so the
      // row adopts it instead of being re-pointed into a suffixed
      // folder with no file (validated F8).
      const conventionPath = join(root, clean, row.fileName);
      if (
        !sourceExists &&
        plannedTarget === undefined &&
        (folder === clean || !seriesFolder.has(seriesKey)) &&
        !recordedPaths.has(conventionPath) &&
        existsSync(conventionPath)
      ) {
        const st = statSync(conventionPath);
        store.journalLayoutIntent({ moduleId: row.moduleId, manga: row.manga, folder: clean });
        store.commitLayoutMove({ id: row.id, path: conventionPath, manga: clean, bytes: st.size, mtimeMs: st.mtimeMs });
        seriesFolder.set(seriesKey, clean);
        if (!claims.has(clean)) {
          claims.set(clean, row.moduleId);
        }
        recordedPaths.add(conventionPath);
        emptiedDirs.add(dirname(row.path));
        moved += 1;
        continue;
      }
      if (sourceExists && existsSync(targetPath) && row.path !== targetPath) {
        collisions += 1;
        log?.(
          `[library-layout-migration] collision: ${row.path} → ${targetPath} occupied — left in place (rescan truth)`,
        );
        continue;
      }
      if (folder !== clean) {
        suffixed += 1;
      }
      // Register the claim: the module owns the folder it actually
      // took (a suffixed row never claims the clean name), and the
      // series remembers it durably before anything moves.
      if (!claims.has(folder)) {
        claims.set(folder, row.moduleId);
      }
      seriesFolder.set(seriesKey, folder);
      if (sourceExists) {
        store.journalLayoutIntent({
          moduleId: row.moduleId,
          manga: row.manga,
          folder,
          move: { rowId: row.id, target: targetPath },
        });
        mkdirSync(dirname(targetPath), { recursive: true });
        renameSync(row.path, targetPath);
        emptiedDirs.add(dirname(row.path));
        const st = statSync(targetPath);
        store.commitLayoutMove({ id: row.id, path: targetPath, manga: folder, bytes: st.size, mtimeMs: st.mtimeMs });
        moved += 1;
      } else {
        store.journalLayoutIntent({ moduleId: row.moduleId, manga: row.manga, folder });
        store.commitLayoutMove({ id: row.id, path: targetPath, manga: folder });
        repointed += 1;
      }
    } catch (error: unknown) {
      failures += 1;
      log?.(
        `[library-layout-migration] failure on row ${String(row.id)} (${row.path}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // Post-move hygiene: the old `<module>/<manga>` shells this run moved
  // files out of are empty once their files moved — remove them (and
  // then their `<module>` parents) when empty. NEVER any other
  // directory: a dir still holding anything (a non-ledger stray), an
  // operator's empty folder, and the root itself all stay.
  const pruned = pruneEmptiedShells(root, emptiedDirs);
  const summary: LayoutMigrationSummary = { moved, repointed, suffixed, skipped, collisions, failures, pruned };
  log?.(
    `[library-layout-migration] done: moved=${String(moved)} repointed=${String(repointed)} ` +
      `suffixed=${String(suffixed)} skipped=${String(skipped)} collisions=${String(collisions)} ` +
      `failures=${String(failures)} prunedDirs=${String(pruned)}`,
  );
  return summary;
}

/** rmdir each emptied `<module>/<manga>` shell, then its `<module>` parent (never recursive). */
function pruneEmptiedShells(root: string, emptiedDirs: ReadonlySet<string>): number {
  let removed = 0;
  const parents = new Set<string>();
  const tryRmdir = (dir: string): void => {
    if (lexicalRelFromRoot(root, dir) === undefined || dir === root) {
      return;
    }
    try {
      // rmdir only succeeds on an EMPTY dir — a dir still holding a
      // stray file (orphan-machinery truth) refuses and stays.
      rmdirSync(dir);
      removed += 1;
    } catch {
      // not empty (or already gone) — keep it
    }
  };
  for (const dir of emptiedDirs) {
    tryRmdir(dir);
    parents.add(dirname(dir));
  }
  for (const dir of parents) {
    tryRmdir(dir);
  }
  return removed;
}

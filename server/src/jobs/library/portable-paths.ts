/**
 * Portable library paths (validated operator F11 / NEW-4): the ledger
 * stores every path UNDER the library root RELATIVE to it
 * (`<manga>/<file>`, POSIX separators), so a data dir copied to another
 * absolute path — `cp -a` to a new mount, process mode → Docker — keeps
 * serving its files, rescans clean, and keeps every series in its own
 * folder. Only a path outside the root (an operator-era escape the
 * clamp now refuses) stays absolute; readers re-anchor relative paths
 * on the CURRENT root and pass absolute ones through unchanged.
 *
 * The one-time conversion of an existing (≤ v0.5) ledger —
 * {@link migrateLibraryPathsToRelative} — is a pure row rewrite: no file
 * is ever moved or renamed (NORTHSTAR §3). It runs in ONE IMMEDIATE
 * transaction that also writes its completion marker (the journal of
 * this migration is the transaction itself: a crash before COMMIT
 * leaves the db byte-identical, after COMMIT the marker records that
 * the previous-root inference already ran). Idempotent: a row already
 * relative is never touched, and a re-run over a converted ledger finds
 * nothing absolute under either root. Every boot still converts an
 * absolute row under the CURRENT root (one an older binary wrote after
 * a downgrade), so the stored form never mixes for one location.
 *
 * A v0.5 db first booted at a NEW path (restore + upgrade in one step)
 * recorded the OLD root, which the db never stored. It is inferred from
 * the rows themselves: a default-layout row's path is exactly
 * `<old root>/<manga>/<file>` (pre-relayout `<old root>/<module>/<manga>/<file>`)
 * against its own recorded components, and the old root has the same
 * basename as the current one (both are `<dataDir>/library` in
 * production — assembly.ts). The most frequent such prefix wins; rows
 * under neither root keep their absolute path (rescan reports them as
 * outside the root, as before).
 */
import { posix } from 'node:path';
import type Database from 'better-sqlite3';
import { lexicalRelFromRoot } from '../../fs-walk.js';

/** app_settings marker: the ledger stores root-relative paths. */
export const LIBRARY_PATHS_MARKER_KEY = 'library.pathsRelative';

/** Stored form of an absolute path: root-relative when under `root`. */
export function toStoredLibraryPath(root: string | undefined, absPath: string): string {
  if (root === undefined) {
    return absPath;
  }
  return lexicalRelFromRoot(root, absPath) ?? absPath;
}

/** Absolute form of a stored path (relative ones re-anchor on `root`). */
export function fromStoredLibraryPath(root: string | undefined, stored: string): string {
  if (root === undefined || posix.isAbsolute(stored)) {
    return stored;
  }
  return posix.join(posix.resolve(root), stored);
}

export interface LibraryPathMigrationSummary {
  /** true when an earlier boot already ran the conversion (no root inference). */
  readonly alreadyMigrated: boolean;
  /** Ledger rows rewritten to root-relative. */
  readonly converted: number;
  /** Pending-commit / layout-journal paths rewritten. */
  readonly journalConverted: number;
  /** Absolute rows under neither root (left as recorded). */
  readonly leftAbsolute: number;
  /** Rows whose relative form another row already holds (left as recorded). */
  readonly conflicts: number;
  /** The previous root inferred from the rows (a restore to a new path). */
  readonly inferredRoot?: string;
}

interface AbsoluteRow {
  readonly id: number;
  readonly path: string;
  readonly module_id: string;
  readonly manga: string;
  readonly file: string;
}

/** The old root a row's own recorded components imply (undefined = none). */
function impliedRoot(row: AbsoluteRow): string | undefined {
  for (const tail of [
    `/${row.manga}/${row.file}`,
    `/${row.module_id}/${row.manga}/${row.file}`,
  ]) {
    if (row.path.length > tail.length && row.path.endsWith(tail)) {
      return row.path.slice(0, row.path.length - tail.length);
    }
  }
  return undefined;
}

/** The most frequent implied root sharing the current root's basename. */
export function inferPreviousLibraryRoot(rows: readonly AbsoluteRow[], root: string): string | undefined {
  const current = posix.resolve(root);
  const counts = new Map<string, number>();
  for (const row of rows) {
    const candidate = impliedRoot(row);
    if (
      candidate === undefined ||
      candidate === current ||
      !posix.isAbsolute(candidate) ||
      posix.basename(candidate) !== posix.basename(current)
    ) {
      continue;
    }
    counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [candidate, count] of counts) {
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Rewrite every absolute ledger path under the current (or the inferred
 * previous) library root to its root-relative form — rows, pending
 * commit intents and layout-move journal targets — and stamp the
 * marker, all in one transaction. See the module doc.
 */
export function migrateLibraryPathsToRelative(db: Database.Database, root: string): LibraryPathMigrationSummary {
  const run = db.transaction((): LibraryPathMigrationSummary => {
    const alreadyMigrated =
      db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(LIBRARY_PATHS_MARKER_KEY) !== undefined;
    const rows = db
      .prepare("SELECT id, path, module_id, manga, file FROM library_files WHERE substr(path, 1, 1) = '/' ORDER BY id ASC")
      .all() as AbsoluteRow[];
    // The previous root is inferred ONCE (the first boot of a pre-portable
    // db); after that only the current root converts — a row an older
    // binary wrote absolute after a downgrade, never an outside-root row
    // re-interpreted as a restore.
    const inferredRoot = alreadyMigrated ? undefined : inferPreviousLibraryRoot(rows, root);
    const roots = [posix.resolve(root), ...(inferredRoot !== undefined ? [inferredRoot] : [])];
    const relativeOf = (absPath: string): string | undefined => {
      for (const candidate of roots) {
        const rel = lexicalRelFromRoot(candidate, absPath);
        if (rel !== undefined) {
          return rel;
        }
      }
      return undefined;
    };

    let converted = 0;
    let leftAbsolute = 0;
    let conflicts = 0;
    const taken = db.prepare('SELECT 1 FROM library_files WHERE path = ? LIMIT 1');
    const update = db.prepare('UPDATE library_files SET path = ? WHERE id = ?');
    for (const row of rows) {
      const rel = relativeOf(row.path);
      if (rel === undefined) {
        leftAbsolute += 1;
        continue;
      }
      if (taken.get(rel) !== undefined) {
        conflicts += 1;
        continue;
      }
      update.run(rel, row.id);
      converted += 1;
    }

    let journalConverted = 0;
    const pending = db
      .prepare("SELECT path FROM library_pending_commit WHERE substr(path, 1, 1) = '/'")
      .all() as Array<{ readonly path: string }>;
    for (const intent of pending) {
      const rel = relativeOf(intent.path);
      if (rel === undefined) {
        continue;
      }
      // A relative intent for the same target supersedes nothing: drop
      // the duplicate absolute one rather than violate the primary key.
      if (db.prepare('SELECT 1 FROM library_pending_commit WHERE path = ?').get(rel) !== undefined) {
        db.prepare('DELETE FROM library_pending_commit WHERE path = ?').run(intent.path);
      } else {
        db.prepare('UPDATE library_pending_commit SET path = ? WHERE path = ?').run(rel, intent.path);
      }
      journalConverted += 1;
    }
    const moves = db
      .prepare("SELECT row_id, target FROM library_layout_move WHERE substr(target, 1, 1) = '/'")
      .all() as Array<{ readonly row_id: number; readonly target: string }>;
    for (const move of moves) {
      const rel = relativeOf(move.target);
      if (rel === undefined) {
        continue;
      }
      db.prepare('UPDATE library_layout_move SET target = ? WHERE row_id = ?').run(rel, move.row_id);
      journalConverted += 1;
    }

    db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)').run(
      LIBRARY_PATHS_MARKER_KEY,
      JSON.stringify({ at: Date.now(), converted, ...(inferredRoot !== undefined ? { inferredRoot } : {}) }),
    );
    return {
      alreadyMigrated,
      converted,
      journalConverted,
      leftAbsolute,
      conflicts,
      ...(inferredRoot !== undefined ? { inferredRoot } : {}),
    };
  });
  return run.immediate();
}

/**
 * Portable library paths (validated operator F11 / NEW-4): the ledger
 * stores every path UNDER the library root RELATIVE to it
 * (`<manga>/<file>`, POSIX separators), so a data dir copied to another
 * absolute path — `cp -a` to a new mount, process mode → Docker — keeps
 * serving its files, rescans clean, and keeps every series in its own
 * folder. Only a path outside the root stays absolute; readers re-anchor
 * relative paths on the CURRENT root and pass absolute ones through.
 *
 * The conversion of an existing (≤ v0.5) ledger —
 * {@link migrateLibraryPathsToRelative}, run at every store open — is a
 * pure row rewrite: no file is ever moved or renamed (NORTHSTAR §3). It
 * runs in ONE IMMEDIATE transaction together with its marker (the
 * journal of this migration is the transaction itself: a crash before
 * COMMIT leaves the db byte-identical). Idempotent: a relative row is
 * never touched.
 *
 * Two ways a row converts, and nothing else ever does:
 *   1. its absolute path is under the CURRENT root — plain
 *      relativization (same file, same location);
 *   2. it is a RELOCATED row: its path is under a previous root and the
 *      disk confirms the move for THIS row — the recorded absolute path
 *      is gone, the re-anchored file exists under the current root, and
 *      its size equals the recorded bytes. A previous root is one an
 *      earlier open confirmed (persisted in `library.previousRoots`), the
 *      root this db was last opened on (`library.root`, written by every
 *      open), or inferred now from the rows: a default-layout row's path is
 *      exactly `<old root>/<manga>/<file>` (pre-relayout
 *      `<old root>/<module>/<manga>/<file>`) against its own recorded
 *      components, with the current root's basename (both are
 *      `<dataDir>/library` in production — assembly.ts). An inferred
 *      root is used only when it is the ONE candidate with confirmed
 *      rows; two confirmed candidates are ambiguous and convert nothing.
 * Every other row keeps its absolute path — ambiguity resolves to the
 * rescan's missing/outside-root truth, never a guess (NORTHSTAR §3
 * conservative reconcile). mtime is not part of the evidence: v0.5
 * recorded the record time, not the file's mtime, until a verify ran.
 */
import { statSync } from 'node:fs';
import { posix } from 'node:path';
import type Database from 'better-sqlite3';
import { lexicalRelFromRoot } from '../../fs-walk.js';

/** app_settings marker: the ledger stores root-relative paths. */
export const LIBRARY_PATHS_MARKER_KEY = 'library.pathsRelative';
/** app_settings: previous library roots a relocation was confirmed from (JSON array). */
export const LIBRARY_PREVIOUS_ROOTS_KEY = 'library.previousRoots';
/** app_settings: the library root this db was last opened on. */
export const LIBRARY_ROOT_KEY = 'library.root';

/** A stored value that is absolute on any platform (never re-anchored). */
function isAbsoluteStored(stored: string): boolean {
  return posix.isAbsolute(stored) || /^[A-Za-z]:[\\/]/.test(stored) || stored.startsWith('\\\\');
}

/** Stored form of an absolute path: root-relative when under `root`. */
export function toStoredLibraryPath(root: string | undefined, absPath: string): string {
  if (root === undefined) {
    return absPath;
  }
  return lexicalRelFromRoot(root, absPath) ?? absPath;
}

/** Absolute form of a stored path (relative ones re-anchor on `root`). */
export function fromStoredLibraryPath(root: string | undefined, stored: string): string {
  if (root === undefined || isAbsoluteStored(stored)) {
    return stored;
  }
  return posix.join(posix.resolve(root), stored);
}

/** The previous roots an earlier conversion confirmed (persisted setting). */
export function readPreviousLibraryRoots(db: Database.Database): string[] {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(LIBRARY_PREVIOUS_ROOTS_KEY) as
    | { readonly value: string }
    | undefined;
  if (row === undefined) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed.filter((root): root is string => typeof root === 'string') : [];
  } catch {
    return [];
  }
}

export interface LibraryPathMigrationSummary {
  /** true when an earlier boot already ran the conversion. */
  readonly alreadyMigrated: boolean;
  /** Ledger rows rewritten to root-relative. */
  readonly converted: number;
  /** Pending-commit / layout-journal paths rewritten. */
  readonly journalConverted: number;
  /** Absolute rows left as recorded (outside every root, or unconfirmed). */
  readonly leftAbsolute: number;
  /** Of those: rows under a previous-root candidate the disk did not confirm. */
  readonly unconfirmed: number;
  /** Rows whose relative form another row already holds (left as recorded). */
  readonly conflicts: number;
  /** The previous root rows were relocated from this open (confirmed by disk). */
  readonly inferredRoot?: string;
  /** Two or more candidates each confirmed by disk — nothing relocated. */
  readonly ambiguousRoots?: readonly string[];
}

interface AbsoluteRow {
  readonly id: number;
  readonly path: string;
  readonly module_id: string;
  readonly manga: string;
  readonly file: string;
  readonly bytes: number;
}

/** The old root a row's own recorded components imply (undefined = none). */
function impliedRoot(row: Pick<AbsoluteRow, 'path' | 'module_id' | 'manga' | 'file'>): string | undefined {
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

/**
 * The previous-root candidates the rows imply: absolute, not the current
 * root, same basename as the current root. Candidates only — a root is
 * used solely through {@link migrateLibraryPathsToRelative}'s disk proof.
 */
export function previousRootCandidates(
  rows: ReadonlyArray<Pick<AbsoluteRow, 'path' | 'module_id' | 'manga' | 'file'>>,
  root: string,
): string[] {
  const current = posix.resolve(root);
  const out = new Set<string>();
  for (const row of rows) {
    const candidate = impliedRoot(row);
    if (
      candidate !== undefined &&
      candidate !== current &&
      posix.isAbsolute(candidate) &&
      posix.basename(candidate) === posix.basename(current) &&
      lexicalRelFromRoot(current, candidate) === undefined
    ) {
      out.add(candidate);
    }
  }
  return [...out];
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Regular-file size at `path` (undefined = absent / not a file). */
function fileSize(path: string): number | undefined {
  try {
    const st = statSync(path);
    return st.isFile() ? st.size : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The disk proof that `absPath` (recorded under `previousRoot`) moved
 * with the data dir: the old location is gone and the same-size file
 * sits at the re-anchored location. Returns the relative form, or
 * undefined when not proven.
 */
function confirmedRelocation(
  current: string,
  previousRoot: string,
  absPath: string,
  bytes: number | undefined,
): string | undefined {
  const rel = lexicalRelFromRoot(previousRoot, absPath);
  if (rel === undefined || exists(absPath)) {
    return undefined;
  }
  const size = fileSize(posix.join(current, rel));
  if (size === undefined || (bytes !== undefined && size !== bytes)) {
    return undefined;
  }
  return rel;
}

/**
 * Rewrite absolute ledger paths to root-relative (rows, pending commit
 * intents, layout-move journal targets) under the two rules of the
 * module doc, and stamp the marker — one transaction.
 */
export function migrateLibraryPathsToRelative(db: Database.Database, root: string): LibraryPathMigrationSummary {
  const current = posix.resolve(root);
  const run = db.transaction((): LibraryPathMigrationSummary => {
    const alreadyMigrated =
      db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(LIBRARY_PATHS_MARKER_KEY) !== undefined;
    const rows = db
      .prepare(
        "SELECT id, path, module_id, manga, file, bytes FROM library_files WHERE substr(path, 1, 1) = '/' ORDER BY id ASC",
      )
      .all() as AbsoluteRow[];
    const taken = db.prepare('SELECT 1 FROM library_files WHERE path = ? LIMIT 1');
    const update = db.prepare('UPDATE library_files SET path = ? WHERE id = ?');

    let converted = 0;
    let conflicts = 0;
    const convert = (row: AbsoluteRow, rel: string): boolean => {
      if (taken.get(rel) !== undefined) {
        conflicts += 1;
        return false;
      }
      update.run(rel, row.id);
      converted += 1;
      return true;
    };

    // Rule 1 — under the current root: plain relativization.
    const rest: AbsoluteRow[] = [];
    for (const row of rows) {
      const rel = lexicalRelFromRoot(current, row.path);
      if (rel !== undefined) {
        convert(row, rel);
      } else {
        rest.push(row);
      }
    }

    // Rule 2 — relocated rows, each proven by the disk. Known previous
    // roots: those an earlier open confirmed, plus the root this db was
    // last opened on when it differs (the data dir itself moved — the
    // job rows' recorded artifact paths resolve through it).
    const lastRoot = (
      db.prepare('SELECT value FROM app_settings WHERE key = ?').get(LIBRARY_ROOT_KEY) as { value: string } | undefined
    )?.value;
    const known = [
      ...new Set([...readPreviousLibraryRoots(db), ...(lastRoot !== undefined ? [lastRoot] : [])]),
    ].filter((prev): boolean => prev !== current);
    const proofs = new Map<string, string>(); // row id:root → rel
    const confirmedBy = new Map<string, number>();
    for (const candidate of previousRootCandidates(rest, current)) {
      if (known.includes(candidate)) {
        continue;
      }
      for (const row of rest) {
        const rel = confirmedRelocation(current, candidate, row.path, row.bytes);
        if (rel !== undefined) {
          proofs.set(`${String(row.id)}:${candidate}`, rel);
          confirmedBy.set(candidate, (confirmedBy.get(candidate) ?? 0) + 1);
        }
      }
    }
    const confirmedCandidates = [...confirmedBy.keys()].sort();
    const inferredRoot = confirmedCandidates.length === 1 ? confirmedCandidates[0] : undefined;
    const ambiguousRoots = confirmedCandidates.length > 1 ? confirmedCandidates : undefined;
    const roots = [...known, ...(inferredRoot !== undefined ? [inferredRoot] : [])];

    let leftAbsolute = 0;
    let unconfirmed = 0;
    let relocated = false;
    for (const row of rest) {
      let rel: string | undefined;
      let underPrevious = false;
      for (const prev of roots) {
        if (lexicalRelFromRoot(prev, row.path) === undefined) {
          continue;
        }
        underPrevious = true;
        rel = proofs.get(`${String(row.id)}:${prev}`) ?? confirmedRelocation(current, prev, row.path, row.bytes);
        if (rel !== undefined) {
          break;
        }
      }
      if (rel !== undefined && convert(row, rel)) {
        relocated = true;
        continue;
      }
      leftAbsolute += 1;
      if (underPrevious || previousRootCandidates([row], current).length > 0) {
        unconfirmed += 1;
      }
    }

    // The journals: same two rules (a relocated intent needs the file at
    // its re-anchored location and none at the recorded one).
    const journalRel = (absPath: string): string | undefined => {
      const rel = lexicalRelFromRoot(current, absPath);
      if (rel !== undefined) {
        return rel;
      }
      for (const prev of roots) {
        const proven = confirmedRelocation(current, prev, absPath, undefined);
        if (proven !== undefined) {
          return proven;
        }
      }
      return undefined;
    };
    let journalConverted = 0;
    const pending = db
      .prepare("SELECT path FROM library_pending_commit WHERE substr(path, 1, 1) = '/'")
      .all() as Array<{ readonly path: string }>;
    for (const intent of pending) {
      const rel = journalRel(intent.path);
      if (rel === undefined) {
        continue;
      }
      // A relative intent for the same target already stands: drop the
      // duplicate absolute one rather than violate the primary key.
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
      const rel = journalRel(move.target);
      if (rel === undefined) {
        continue;
      }
      db.prepare('UPDATE library_layout_move SET target = ? WHERE row_id = ?').run(rel, move.row_id);
      journalConverted += 1;
    }

    const upsert = db.prepare(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const previousRoots = [...known, ...(inferredRoot !== undefined && relocated ? [inferredRoot] : [])];
    if (previousRoots.length > 0) {
      upsert.run(LIBRARY_PREVIOUS_ROOTS_KEY, JSON.stringify(previousRoots));
    }
    if (lastRoot !== current) {
      upsert.run(LIBRARY_ROOT_KEY, current);
    }
    db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)').run(
      LIBRARY_PATHS_MARKER_KEY,
      JSON.stringify({ at: Date.now(), converted }),
    );
    return {
      alreadyMigrated,
      converted,
      journalConverted,
      leftAbsolute,
      unconfirmed,
      conflicts,
      ...(inferredRoot !== undefined ? { inferredRoot } : {}),
      ...(ambiguousRoots !== undefined ? { ambiguousRoots } : {}),
    };
  });
  return run.immediate();
}

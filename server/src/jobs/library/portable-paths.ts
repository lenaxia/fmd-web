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
 *   2. it is a RELOCATED row, decided PER ROW: exactly ONE candidate
 *      location of THIS row is proven on disk — the recorded absolute
 *      path is gone, and a regular file with the recorded size AND
 *      mtime (± 5 s; v0.5 recorded the record time until a verify) sits
 *      at the re-anchored location under the current root. Candidate
 *      previous roots: those an earlier open proved (persisted in
 *      `library.previousRoots`), the root this db was last opened on
 *      (`library.root`, written by every open), and every root the rows'
 *      own components imply: a default-layout row's path is exactly
 *      `<old root>/<manga>/<file>` (pre-relayout
 *      `<old root>/<module>/<manga>/<file>`), with the current root's
 *      basename (both are `<dataDir>/library` in production —
 *      assembly.ts). A dir moved twice under v0.5 holds rows of BOTH
 *      earlier roots; each row proves against its own.
 * Every other row — no proof, or proofs at two locations (nested
 * candidate roots) — keeps its absolute path: ambiguity resolves to the
 * rescan's missing/outside-root truth, never a guess (NORTHSTAR §3
 * conservative reconcile). Deletes never follow such a row outside the
 * current root (store.ts realpath clamp).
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
  /** Of those: rows under a previous-root candidate the disk did not prove. */
  readonly unconfirmed: number;
  /** Of those: rows proven at MORE than one candidate location (nested roots). */
  readonly ambiguous: number;
  /** Rows whose relative form another row already holds (left as recorded). */
  readonly conflicts: number;
  /** The previous roots rows were relocated from this open (each row proven on disk). */
  readonly relocatedFrom?: readonly string[];
}

interface AbsoluteRow {
  readonly id: number;
  readonly path: string;
  readonly module_id: string;
  readonly manga: string;
  readonly file: string;
  readonly bytes: number;
  /** Recorded mtime, else the record time (v0.5 rows before a verify). */
  readonly mtime: number;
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

/** Regular-file stat at `path` (undefined = absent / not a file). */
function fileStat(path: string): { readonly size: number; readonly mtimeMs: number } | undefined {
  try {
    const st = statSync(path);
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * mtime tolerance of the relocation proof: v0.5 recorded the RECORD
 * time (milliseconds after the commit) until a verify stamped the real
 * mtime; `cp -a`/tar keep the mtime (tar and FAT/SMB to 1-2 s).
 */
export const RELOCATION_MTIME_TOLERANCE_MS = 5_000;

/** What a relocated row's proof checks: recorded size + mtime (record time before a verify). */
export interface RelocationEvidence {
  readonly bytes: number;
  readonly mtimeMs: number;
}

/**
 * The disk proof that `absPath` (recorded under `previousRoot`) moved
 * with the data dir: the old location is gone and a regular file with
 * the recorded size AND mtime (± {@link RELOCATION_MTIME_TOLERANCE_MS})
 * sits at the re-anchored location under `current`. Without evidence
 * (a journal intent) only presence is checked. Returns the relative
 * form, or undefined when not proven.
 */
function provenRelocation(
  current: string,
  previousRoot: string,
  absPath: string,
  evidence: RelocationEvidence | undefined,
): string | undefined {
  const rel = lexicalRelFromRoot(previousRoot, absPath);
  if (rel === undefined || exists(absPath)) {
    return undefined;
  }
  const st = fileStat(posix.join(current, rel));
  if (st === undefined) {
    return undefined;
  }
  if (
    evidence !== undefined &&
    (st.size !== evidence.bytes || Math.abs(st.mtimeMs - evidence.mtimeMs) > RELOCATION_MTIME_TOLERANCE_MS)
  ) {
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
        `SELECT id, path, module_id, manga, file, bytes, COALESCE(mtime, created_at) AS mtime
           FROM library_files WHERE substr(path, 1, 1) = '/' ORDER BY id ASC`,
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

    // Rule 2 — relocated rows, decided PER ROW. The candidate previous
    // roots: those an earlier open confirmed, the root this db was last
    // opened on (the data dir itself moved), and every root the rows'
    // own components imply (a dir moved twice under v0.5 holds rows of
    // BOTH earlier roots). A row converts iff exactly ONE candidate
    // location of THAT row is proven on disk; zero or several (nested
    // candidate roots both proving) leave it absolute.
    const lastRoot = (
      db.prepare('SELECT value FROM app_settings WHERE key = ?').get(LIBRARY_ROOT_KEY) as { value: string } | undefined
    )?.value;
    const known = [
      ...new Set([...readPreviousLibraryRoots(db), ...(lastRoot !== undefined ? [lastRoot] : [])]),
    ].filter((prev): boolean => prev !== current);
    const candidates = [...new Set([...known, ...previousRootCandidates(rest, current)])];

    let leftAbsolute = 0;
    let unconfirmed = 0;
    let ambiguous = 0;
    const relocatedFrom = new Set<string>();
    for (const row of rest) {
      const under = candidates.filter((prev): boolean => lexicalRelFromRoot(prev, row.path) !== undefined);
      const proven = new Map<string, string>(); // rel → root
      for (const prev of under) {
        const rel = provenRelocation(current, prev, row.path, { bytes: row.bytes, mtimeMs: row.mtime });
        if (rel !== undefined && !proven.has(rel)) {
          proven.set(rel, prev);
        }
      }
      if (proven.size === 1) {
        const [[rel, prev]] = [...proven] as [[string, string]];
        if (convert(row, rel)) {
          relocatedFrom.add(prev);
          continue;
        }
      }
      leftAbsolute += 1;
      if (proven.size > 1) {
        ambiguous += 1;
      } else if (under.length > 0) {
        unconfirmed += 1;
      }
    }
    const roots = [...new Set([...known, ...relocatedFrom])];

    // The journals: same two rules (a relocated intent needs the file at
    // its re-anchored location and none at the recorded one).
    const journalRel = (absPath: string): string | undefined => {
      const rel = lexicalRelFromRoot(current, absPath);
      if (rel !== undefined) {
        return rel;
      }
      for (const prev of roots) {
        const proven = provenRelocation(current, prev, absPath, undefined);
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
    const previousRoots = roots;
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
      ambiguous,
      conflicts,
      ...(relocatedFrom.size > 0 ? { relocatedFrom: [...relocatedFrom].sort() } : {}),
    };
  });
  return run.immediate();
}

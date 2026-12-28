/**
 * [portable-data-dir] The root-relative ledger conversion
 * (portable-paths.ts) over a v0.5-shaped app.db whose library rows hold
 * ABSOLUTE paths (validated operator F11 / NEW-4): same-path upgrade,
 * restore to a new path (previous root inferred from the rows), the
 * journals, outside-root rows, idempotence, crash safety (a failure
 * mid-rewrite leaves the db exactly as it was), and the folder claim a
 * restored pre-claim series resolves (its own folder — never the
 * `<title> [<module>]` duplicate).
 */
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteLibraryStore, ensureLibrarySchema } from '../../../src/jobs/library/store.js';
import { downloadedChaptersKey } from '../../../src/jobs/library/merge.js';
import {
  LIBRARY_PATHS_MARKER_KEY,
  LIBRARY_PREVIOUS_ROOTS_KEY,
  fromStoredLibraryPath,
  migrateLibraryPathsToRelative,
  previousRootCandidates,
  readPreviousLibraryRoots,
  toStoredLibraryPath,
} from '../../../src/jobs/library/portable-paths.js';
import { removeJobArtifact, type ArtifactDeleteOutcome } from '../../../src/api/services.js';

const MODULE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const URL = 'https://ex.org/manga/naruto';

let dir = '';

afterEach((): void => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function tmp(): string {
  dir = join(tmpdir(), `fmd-portable-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A v0.5 app.db: the library schema, rows written with absolute paths, no marker. */
function v05Db(file: string, rows: ReadonlyArray<{ path: string; manga: string; file: string; moduleId?: string; url?: string | null }>): Database.Database {
  const db = new Database(file);
  ensureLibrarySchema(db);
  const insert = db.prepare(
    `INSERT INTO library_files (module_id, manga, file, path, bytes, created_at, manga_url, state, mtime)
     VALUES (?, ?, ?, ?, 3, ?, ?, 'downloaded', ?)`,
  );
  // v0.5 recorded mtime = the record time (the file's commit, ms before).
  const now = Date.now();
  for (const row of rows) {
    insert.run(row.moduleId ?? MODULE, row.manga, row.file, row.path, now, row.url === undefined ? URL : row.url, now);
  }
  return db;
}

function storedPaths(db: Database.Database): string[] {
  return (db.prepare('SELECT path FROM library_files ORDER BY id').all() as Array<{ path: string }>).map(
    (row): string => row.path,
  );
}

function dump(db: Database.Database): unknown {
  return {
    files: db.prepare('SELECT * FROM library_files ORDER BY id').all(),
    pending: db.prepare('SELECT * FROM library_pending_commit ORDER BY path').all(),
    moves: db.prepare('SELECT * FROM library_layout_move ORDER BY row_id').all(),
    settings: db.prepare('SELECT * FROM app_settings ORDER BY key').all(),
  };
}

function touch(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'cbz');
}

describe('stored-path helpers', (): void => {
  it('under the root → relative; outside → absolute; relative re-anchors on the current root', (): void => {
    expect(toStoredLibraryPath('/data/library', '/data/library/Naruto/0001.cbz')).toBe('Naruto/0001.cbz');
    expect(toStoredLibraryPath('/data/library', '/elsewhere/0001.cbz')).toBe('/elsewhere/0001.cbz');
    expect(toStoredLibraryPath('/data/library', '/data/library')).toBe('/data/library');
    expect(toStoredLibraryPath(undefined, '/data/library/Naruto/0001.cbz')).toBe('/data/library/Naruto/0001.cbz');
    expect(fromStoredLibraryPath('/new/library', 'Naruto/0001.cbz')).toBe('/new/library/Naruto/0001.cbz');
    expect(fromStoredLibraryPath('/new/library', '/elsewhere/0001.cbz')).toBe('/elsewhere/0001.cbz');
  });

  it('Windows-style stored values are absolute — never re-anchored inside the root', (): void => {
    expect(fromStoredLibraryPath('/new/library', 'C:\\lib\\x.cbz')).toBe('C:\\lib\\x.cbz');
    expect(fromStoredLibraryPath('/new/library', '\\\\nas\\share\\x.cbz')).toBe('\\\\nas\\share\\x.cbz');
  });

  it("previous-root candidates: implied by the rows' own components, same basename, never the current root", (): void => {
    const row = (path: string, manga: string, file: string): { path: string; module_id: string; manga: string; file: string } => ({
      path, module_id: MODULE, manga, file,
    });
    expect(
      previousRootCandidates(
        [
          row('/old/data/library/Naruto/1.cbz', 'Naruto', '1.cbz'),
          row(`/old/data/library/${MODULE}/Bleach/2.cbz`, 'Bleach', '2.cbz'),
          row('/mnt/x/library/One/3.cbz', 'One', '3.cbz'),
          row('/tmp/escape/Two/4.cbz', 'Two', '4.cbz'),
          row('/old/data/library/custom/deep/5.cbz', 'Five', '5.cbz'),
          row('/new/data/library/Six/6.cbz', 'Six', '6.cbz'),
        ],
        '/new/data/library',
      ).sort(),
    ).toEqual(['/mnt/x/library', '/old/data/library']);
  });

  it('removeJobArtifact never answers a silent false', (): void => {
    const yes = (): ArtifactDeleteOutcome => ({ deleted: true });
    expect(removeJobArtifact(undefined, yes)).toEqual({ dataDeleted: false, dataNotDeletedReason: 'no_artifact' });
    expect(removeJobArtifact({ stage: 'pages' }, yes)).toEqual({ dataDeleted: false, dataNotDeletedReason: 'no_artifact' });
    expect(
      removeJobArtifact({ libraryPath: '/x/1.cbz' }, (): ArtifactDeleteOutcome => ({ deleted: false, reason: 'outside_library_root' })),
    ).toEqual({ dataDeleted: false, dataNotDeletedReason: 'outside_library_root' });
    expect(
      removeJobArtifact({ libraryPath: '/x/1.cbz' }, (): ArtifactDeleteOutcome => ({ deleted: false, reason: 'not_in_library' })),
    ).toEqual({
      dataDeleted: false,
      dataNotDeletedReason: 'not_in_library',
    });
    expect(removeJobArtifact({ libraryPath: '/x/1.cbz' }, yes)).toEqual({ dataDeleted: true });
  });
});

describe('migrateLibraryPathsToRelative — a v0.5 db with absolute paths', (): void => {
  it('same-path upgrade: every row under the root becomes relative; the store still hands out the same absolute paths', (): void => {
    const base = tmp();
    const root = join(base, 'library');
    const a = join(root, 'Naruto', '0001 Chapter 1.cbz');
    const b = join(root, 'Naruto', '0002 Chapter 2.cbz');
    touch(a);
    touch(b);
    const db = v05Db(join(base, 'app.db'), [
      { path: a, manga: 'Naruto', file: '0001 Chapter 1.cbz' },
      { path: b, manga: 'Naruto', file: '0002 Chapter 2.cbz' },
    ]);
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toMatchObject({ alreadyMigrated: false, converted: 2, leftAbsolute: 0, conflicts: 0 });
    expect(store.pathMigration?.relocatedFrom).toBeUndefined();
    expect(storedPaths(db)).toEqual(['Naruto/0001 Chapter 1.cbz', 'Naruto/0002 Chapter 2.cbz']);
    expect(store.allLibraryLedgerRows().map((row): string => row.path)).toEqual([a, b]);
    expect(store.getLibraryFile('1')?.path).toBe(a);
    expect(db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(LIBRARY_PATHS_MARKER_KEY)).toBeDefined();
  });

  it('idempotent: a second open (and a direct re-run) changes nothing', (): void => {
    const base = tmp();
    const root = join(base, 'library');
    const db = v05Db(join(base, 'app.db'), [
      { path: join(root, 'Naruto', '1.cbz'), manga: 'Naruto', file: '1.cbz' },
      { path: '/elsewhere/escape/2.cbz', manga: 'Naruto', file: '2.cbz' },
    ]);
    const first = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(first.pathMigration).toMatchObject({ converted: 1, leftAbsolute: 1 });
    const after = dump(db);
    const second = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(second.pathMigration).toMatchObject({ alreadyMigrated: true, converted: 0, journalConverted: 0 });
    expect(migrateLibraryPathsToRelative(db, root)).toMatchObject({ alreadyMigrated: true, converted: 0 });
    expect(dump(db)).toEqual(after);
  });

  it('restore to a NEW path: the old root is inferred, rows + journals convert, an outside-root row stays absolute', (): void => {
    const base = tmp();
    const oldRoot = '/srv/old-host/fmd/data/library';
    const root = join(base, 'data', 'library');
    // The restored copy: files exist under the NEW root only.
    touch(join(root, 'Naruto', '0001 Chapter 1.cbz'));
    touch(join(root, MODULE, 'Bleach', '0001 Chapter 1.cbz'));
    touch(join(root, 'custom', 'deep', 'Special.cbz'));
    touch(join(root, 'Naruto', '0003 Chapter 3.cbz'));
    touch(join(root, 'Bleach', '0001 Chapter 1.cbz'));
    const db = v05Db(join(base, 'app.db'), [
      { path: `${oldRoot}/Naruto/0001 Chapter 1.cbz`, manga: 'Naruto', file: '0001 Chapter 1.cbz' },
      { path: `${oldRoot}/${MODULE}/Bleach/0001 Chapter 1.cbz`, manga: 'Bleach', file: '0001 Chapter 1.cbz', url: null },
      { path: `${oldRoot}/custom/deep/Special.cbz`, manga: 'Naruto', file: 'Special.cbz' },
      { path: '/tmp/outside-root/0002 Chapter 2.cbz', manga: 'Naruto', file: '0002 Chapter 2.cbz' },
    ]);
    db.prepare('INSERT INTO library_pending_commit (path, module_id, manga_url, created_at) VALUES (?, ?, ?, 1)').run(
      `${oldRoot}/Naruto/0003 Chapter 3.cbz`,
      MODULE,
      URL,
    );
    db.prepare('INSERT INTO library_layout_move (row_id, target) VALUES (2, ?)').run(`${oldRoot}/Bleach/0001 Chapter 1.cbz`);

    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toEqual({
      alreadyMigrated: false,
      converted: 3,
      journalConverted: 2,
      leftAbsolute: 1,
      unconfirmed: 0,
      ambiguous: 0,
      conflicts: 0,
      relocatedFrom: [oldRoot],
    });
    expect(readPreviousLibraryRoots(db)).toEqual([oldRoot]);
    expect(storedPaths(db)).toEqual([
      'Naruto/0001 Chapter 1.cbz',
      `${MODULE}/Bleach/0001 Chapter 1.cbz`,
      'custom/deep/Special.cbz',
      '/tmp/outside-root/0002 Chapter 2.cbz',
    ]);
    expect(store.getLibraryFile('1')?.path).toBe(join(root, 'Naruto', '0001 Chapter 1.cbz'));
    expect(store.getLibraryFile('4')?.path).toBe('/tmp/outside-root/0002 Chapter 2.cbz');
    expect(db.prepare('SELECT path FROM library_pending_commit').all()).toEqual([{ path: 'Naruto/0003 Chapter 3.cbz' }]);
    expect(store.layoutMigrationJournal().moves.get(2)).toBe(join(root, 'Bleach', '0001 Chapter 1.cbz'));
  });

  it('NEW-4: a restored pre-claim series resolves its OWN folder (on disk, rows under it) — never the [module] duplicate', (): void => {
    const base = tmp();
    const oldRoot = '/srv/old-host/fmd/data/library';
    const root = join(base, 'data', 'library');
    touch(join(root, 'Naruto', '0001 Chapter 1.cbz'));
    const db = v05Db(join(base, 'app.db'), [
      { path: `${oldRoot}/Naruto/0001 Chapter 1.cbz`, manga: 'Naruto', file: '0001 Chapter 1.cbz' },
    ]);
    const key = downloadedChaptersKey(MODULE, URL);
    db.prepare('INSERT INTO favorite (manga_key, module_id, url, title) VALUES (?, ?, ?, ?)').run(key, MODULE, URL, 'Naruto');
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.resolveMangaFolder({ moduleId: MODULE, mangaUrl: URL, segment: 'Naruto', title: 'Naruto' })).toBe('Naruto');
    expect(store.getFavorite(key)?.libraryFolder).toBe('Naruto');
    expect(store.getSeriesFolder(MODULE, URL)).toBe('Naruto');
    // Another module's series of the same title still sees the folder as taken.
    expect(
      store.resolveMangaFolder({ moduleId: 'b'.repeat(32), mangaUrl: 'https://other.org/naruto', segment: 'Naruto' }),
    ).toBe(`Naruto [${'b'.repeat(32)}]`);
    expect(store.distinctModuleIdsUnderPath(join(root, 'Naruto'))).toEqual([MODULE]);
  });

  it('crash-safe: a failure mid-rewrite rolls the WHOLE conversion back (no marker, every path as recorded); the next boot converts', (): void => {
    const base = tmp();
    const root = join(base, 'library');
    const db = v05Db(join(base, 'app.db'), [
      { path: join(root, 'Naruto', '1.cbz'), manga: 'Naruto', file: '1.cbz' },
      { path: join(root, 'Naruto', '2.cbz'), manga: 'Naruto', file: '2.cbz' },
      { path: join(root, 'Naruto', '3.cbz'), manga: 'Naruto', file: '3.cbz' },
    ]);
    const before = dump(db);
    // The process "dies" on the second row's rewrite.
    db.exec(
      "CREATE TRIGGER crash BEFORE UPDATE OF path ON library_files WHEN NEW.id = 2 BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;",
    );
    expect((): SqliteLibraryStore => new SqliteLibraryStore({ db, libraryRoot: root })).toThrow(/simulated crash/);
    expect(dump(db)).toEqual(before);
    db.exec('DROP TRIGGER crash');
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toMatchObject({ alreadyMigrated: false, converted: 3 });
    expect(storedPaths(db)).toEqual(['Naruto/1.cbz', 'Naruto/2.cbz', 'Naruto/3.cbz']);
  });

  it('after the marker: a row an older binary wrote absolute under the root converts; an unproven outside-root row stays', (): void => {
    const base = tmp();
    const root = join(base, 'library');
    const db = v05Db(join(base, 'app.db'), []);
    expect(new SqliteLibraryStore({ db, libraryRoot: root }).pathMigration).toMatchObject({ converted: 0 });
    const insert = db.prepare(
      "INSERT INTO library_files (module_id, manga, file, path, bytes, created_at) VALUES (?, 'Naruto', ?, ?, 3, 1)",
    );
    insert.run(MODULE, '1.cbz', join(root, 'Naruto', '1.cbz'));
    insert.run(MODULE, '2.cbz', '/mnt/other/library/Naruto/2.cbz');
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toMatchObject({ alreadyMigrated: true, converted: 1, leftAbsolute: 1, unconfirmed: 1 });
    expect(storedPaths(db)).toEqual(['Naruto/1.cbz', '/mnt/other/library/Naruto/2.cbz']);
  });

  it('a relative form another row already holds is a conflict: left as recorded, nothing lost', (): void => {
    const base = tmp();
    const root = join(base, 'library');
    const db = v05Db(join(base, 'app.db'), [{ path: join(root, 'Naruto', '1.cbz'), manga: 'Naruto', file: '1.cbz' }]);
    new SqliteLibraryStore({ db, libraryRoot: root });
    db.prepare(
      "INSERT INTO library_files (module_id, manga, file, path, bytes, created_at) VALUES (?, 'Naruto', '1.cbz', ?, 3, 1)",
    ).run(MODULE, join(root, 'Naruto', '1.cbz'));
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toMatchObject({ converted: 0, conflicts: 1 });
    expect(storedPaths(db)).toEqual(['Naruto/1.cbz', join(root, 'Naruto', '1.cbz')]);
  });

  it('new writes store relative; recordLibraryFile, relink and delete round-trip through the absolute API', (): void => {
    const base = tmp();
    const root = join(base, 'library');
    const db = v05Db(join(base, 'app.db'), []);
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    const file = join(root, 'Naruto', '1.cbz');
    touch(file);
    const row = store.recordLibraryFile({ moduleId: MODULE, manga: 'Naruto', fileName: '1.cbz', path: file, bytes: 3, mangaUrl: URL });
    expect(storedPaths(db)).toEqual(['Naruto/1.cbz']);
    const moved = join(root, 'Naruto', 'moved.cbz');
    store.relinkLibraryFile(Number(row.id), moved, 3, 1, 1);
    expect(storedPaths(db)).toEqual(['Naruto/moved.cbz']);
    expect(store.getLibraryFile(row.id)?.path).toBe(moved);
    touch(moved);
    expect(store.deleteLibraryFileByPath(moved)).toEqual({ deleted: true });
    expect(storedPaths(db)).toEqual([]);
  });

  it('review F1 — same-path upgrade with a saveTo row on a NAS `…/library/<manga>/<file>` + an unrelated same-named operator file: nothing is repointed, served or deleted', (): void => {
    const base = tmp();
    const root = join(base, 'data', 'library');
    const nas = join(base, 'nas', 'library', 'Naruto', '0001 Chapter 1.cbz');
    const operator = join(root, 'Naruto', '0001 Chapter 1.cbz');
    const own = join(root, 'Bleach', '0001 Chapter 1.cbz');
    touch(nas);
    touch(own);
    touch(operator); // same name AND same size as the NAS file
    const db = v05Db(join(base, 'app.db'), [
      { path: own, manga: 'Bleach', file: '0001 Chapter 1.cbz', url: 'https://ex.org/manga/bleach' },
      { path: nas, manga: 'Naruto', file: '0001 Chapter 1.cbz' },
    ]);
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toMatchObject({ converted: 1, leftAbsolute: 1, unconfirmed: 1 });
    expect(store.pathMigration?.relocatedFrom).toBeUndefined();
    expect(storedPaths(db)).toEqual(['Bleach/0001 Chapter 1.cbz', nas]);
    expect(readPreviousLibraryRoots(db)).toEqual([]);
    // The NAS row still names the NAS file — never the operator's file.
    expect(store.getLibraryFile('2')?.path).toBe(nas);
    expect(store.findLibraryFileByRecordedPath(operator)).toBeUndefined();
    expect(store.deleteLibraryFileByPath(operator)).toEqual({ deleted: false, reason: 'not_in_library' });
    expect(existsSync(operator)).toBe(true);
    // Deleting the NAS row itself never reaches outside the current root.
    expect(store.deleteLibraryFileByPath(nas)).toEqual({ deleted: false, reason: 'outside_library_root' });
    expect(existsSync(nas)).toBe(true);

    // The NAS unmounted at a later boot (its file gone): still no guess
    // when the library file there is not the recorded size.
    rmSync(nas);
    writeFileSync(operator, 'an operator file of another size');
    const again = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(again.pathMigration).toMatchObject({ converted: 0, leftAbsolute: 1, unconfirmed: 1 });
    expect(storedPaths(db)).toEqual(['Bleach/0001 Chapter 1.cbz', nas]);

    // Same name AND same size, but not the recorded mtime (the round-2
    // size-only gap): still no proof.
    writeFileSync(operator, 'cbz');
    utimesSync(operator, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
    const third = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(third.pathMigration).toMatchObject({ converted: 0, leftAbsolute: 1, unconfirmed: 1 });
    expect(storedPaths(db)).toEqual(['Bleach/0001 Chapter 1.cbz', nas]);
  });

  it('round 2 F1 — rows of two previous roots, each proven under its OWN root, all convert (whatever the row order)', (): void => {
    for (const order of [['a', 'b'], ['b', 'a']] as const) {
      const base = tmp();
      const root = join(base, 'data', 'library');
      touch(join(root, 'Naruto', '1.cbz'));
      touch(join(root, 'Bleach', '2.cbz'));
      const rowFor = (host: 'a' | 'b'): { path: string; manga: string; file: string } =>
        host === 'a'
          ? { path: `/srv/a/library/Naruto/1.cbz`, manga: 'Naruto', file: '1.cbz' }
          : { path: `/srv/b/library/Bleach/2.cbz`, manga: 'Bleach', file: '2.cbz' };
      const db = v05Db(join(base, 'app.db'), order.map(rowFor));
      const store = new SqliteLibraryStore({ db, libraryRoot: root });
      expect(store.pathMigration).toMatchObject({
        converted: 2,
        leftAbsolute: 0,
        unconfirmed: 0,
        ambiguous: 0,
        relocatedFrom: ['/srv/a/library', '/srv/b/library'],
      });
      expect(storedPaths(db).sort()).toEqual(['Bleach/2.cbz', 'Naruto/1.cbz']);
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('per-row tie: a row proven at TWO candidate locations (nested previous roots) stays absolute', (): void => {
    const base = tmp();
    const root = join(base, 'data', 'library');
    // Candidate roots /srv/a/library (implied by row 2) and
    // /srv/a/library/x/library (implied by row 1). Row 1 lies under
    // both; a matching file sits at BOTH re-anchored locations.
    touch(join(root, 'Naruto', '1.cbz'));
    touch(join(root, 'x', 'library', 'Naruto', '1.cbz'));
    touch(join(root, 'Bleach', '2.cbz'));
    const db = v05Db(join(base, 'app.db'), [
      { path: '/srv/a/library/x/library/Naruto/1.cbz', manga: 'Naruto', file: '1.cbz' },
      { path: '/srv/a/library/Bleach/2.cbz', manga: 'Bleach', file: '2.cbz' },
    ]);
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toMatchObject({ converted: 1, leftAbsolute: 1, ambiguous: 1 });
    expect(storedPaths(db)).toEqual(['/srv/a/library/x/library/Naruto/1.cbz', 'Bleach/2.cbz']);
  });

  it('round 2 F2 — a copy booted BESIDE its original: rows stay on the original and no delete ever touches it', (): void => {
    const base = tmp();
    const original = join(base, 'K1', 'library');
    const root = join(base, 'K2', 'library');
    const files = ['1.cbz', '2.cbz'];
    for (const file of files) {
      touch(join(original, 'Naruto', file));
      touch(join(root, 'Naruto', file));
    }
    const db = v05Db(
      join(base, 'app.db'),
      files.map((file) => ({ path: join(original, 'Naruto', file), manga: 'Naruto', file })),
    );
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(store.pathMigration).toMatchObject({ converted: 0, leftAbsolute: 2, unconfirmed: 2 });
    // The job-data path and the library-row path both refuse.
    expect(store.deleteLibraryFileByPath(join(original, 'Naruto', '1.cbz'))).toEqual({
      deleted: false,
      reason: 'outside_library_root',
    });
    expect(store.deleteLibraryFileByPath(store.getLibraryFile('2')!.path)).toEqual({
      deleted: false,
      reason: 'outside_library_root',
    });
    for (const file of files) {
      expect(existsSync(join(original, 'Naruto', file))).toBe(true);
      expect(existsSync(join(root, 'Naruto', file))).toBe(true);
    }
    expect(storedPaths(db)).toHaveLength(2);
  });

  it('round 4 — an outside-root row whose file is already GONE can be removed: the row goes, no file is touched', (): void => {
    const base = tmp();
    const root = join(base, 'data', 'library');
    const gone = join(base, 'old', 'library', 'Naruto', '1.cbz'); // never created
    const dangling = join(base, 'old', 'library', 'Naruto', '2.cbz');
    const copied = join(root, 'Naruto', '1.cbz');
    touch(copied);
    writeFileSync(copied, 'copied, mtime lost'); // not provable → the row stays absolute
    mkdirSync(join(base, 'old', 'library', 'Naruto'), { recursive: true });
    symlinkSync(join(base, 'nowhere.cbz'), dangling); // a dangling symlink IS something
    const db = v05Db(join(base, 'app.db'), [
      { path: gone, manga: 'Naruto', file: '1.cbz' },
      { path: dangling, manga: 'Naruto', file: '2.cbz' },
    ]);
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(storedPaths(db)).toEqual([gone, dangling]);
    expect(store.deleteLibraryFileByPath(gone)).toEqual({ deleted: true });
    expect(storedPaths(db)).toEqual([dangling]);
    expect(existsSync(copied)).toBe(true);
    // Something (even a dangling link) at the outside path: refused, untouched.
    expect(store.deleteLibraryFileByPath(dangling)).toEqual({ deleted: false, reason: 'outside_library_root' });
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(storedPaths(db)).toEqual([dangling]);
  });

  it('round 2 F2 — a row inside the root whose file is a symlink out of it is refused (realpath clamp)', (): void => {
    const base = tmp();
    const root = join(base, 'data', 'library');
    const victim = join(base, 'elsewhere', 'victim.cbz');
    touch(victim);
    mkdirSync(join(root, 'Naruto'), { recursive: true });
    symlinkSync(victim, join(root, 'Naruto', '1.cbz'));
    const db = v05Db(join(base, 'app.db'), []);
    const store = new SqliteLibraryStore({ db, libraryRoot: root });
    store.recordLibraryFile({ moduleId: MODULE, manga: 'Naruto', fileName: '1.cbz', path: join(root, 'Naruto', '1.cbz'), bytes: 3 });
    expect(store.deleteLibraryFileByPath(join(root, 'Naruto', '1.cbz'))).toEqual({
      deleted: false,
      reason: 'outside_library_root',
    });
    expect(existsSync(victim)).toBe(true);
    expect(storedPaths(db)).toEqual(['Naruto/1.cbz']);
  });

  it('a relocated row converts only with disk proof: a size mismatch stays absolute; an original still present stays until it is gone', (): void => {
    const base = tmp();
    const oldRoot = join(base, 'old', 'library');
    const root = join(base, 'data', 'library');
    touch(join(oldRoot, 'Naruto', '1.cbz')); // the original still exists (a copy, not a move)
    touch(join(root, 'Naruto', '1.cbz'));
    mkdirSync(join(root, 'Naruto'), { recursive: true });
    writeFileSync(join(root, 'Naruto', '2.cbz'), 'not the recorded size');
    const db = v05Db(join(base, 'app.db'), [
      { path: join(oldRoot, 'Naruto', '1.cbz'), manga: 'Naruto', file: '1.cbz' },
      { path: join(oldRoot, 'Naruto', '2.cbz'), manga: 'Naruto', file: '2.cbz' },
    ]);
    const first = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(first.pathMigration).toMatchObject({ converted: 0, leftAbsolute: 2, unconfirmed: 2 });
    // The original goes away: the next open proves and converts row 1;
    // row 2's size still differs, so it stays absolute (rescan truth).
    rmSync(join(base, 'old'), { recursive: true, force: true });
    const second = new SqliteLibraryStore({ db, libraryRoot: root });
    expect(second.pathMigration).toMatchObject({ converted: 1, leftAbsolute: 1, unconfirmed: 1, relocatedFrom: [oldRoot] });
    expect(storedPaths(db)).toEqual(['Naruto/1.cbz', join(oldRoot, 'Naruto', '2.cbz')]);
    expect(readPreviousLibraryRoots(db)).toEqual([oldRoot]);
  });

  it('a data dir that moved after conversion: the last-opened root resolves paths recorded before the move (job delete-with-data)', (): void => {
    const base = tmp();
    const rootA = join(base, 'a', 'library');
    const rootB = join(base, 'b', 'library');
    const db = v05Db(join(base, 'app.db'), []);
    const atA = new SqliteLibraryStore({ db, libraryRoot: rootA });
    const fileA = join(rootA, 'Naruto', '1.cbz');
    touch(fileA);
    atA.recordLibraryFile({ moduleId: MODULE, manga: 'Naruto', fileName: '1.cbz', path: fileA, bytes: 3, mangaUrl: URL });
    // Move the library (rows are relative already) and reopen at B.
    touch(join(rootB, 'Naruto', '1.cbz'));
    rmSync(join(base, 'a'), { recursive: true, force: true });
    const atB = new SqliteLibraryStore({ db, libraryRoot: rootB });
    expect(readPreviousLibraryRoots(db)).toEqual([rootA]);
    expect(atB.findLibraryFileByRecordedPath(fileA)?.path).toBe(join(rootB, 'Naruto', '1.cbz'));
    expect(atB.deleteLibraryFileByPath(fileA)).toEqual({ deleted: true });
    expect(existsSync(join(rootB, 'Naruto', '1.cbz'))).toBe(false);
    expect(storedPaths(db)).toEqual([]);
    expect(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(LIBRARY_PREVIOUS_ROOTS_KEY)).toEqual({
      value: JSON.stringify([rootA]),
    });
  });
});

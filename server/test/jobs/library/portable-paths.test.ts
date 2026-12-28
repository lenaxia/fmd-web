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
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteLibraryStore, ensureLibrarySchema } from '../../../src/jobs/library/store.js';
import { downloadedChaptersKey } from '../../../src/jobs/library/merge.js';
import {
  LIBRARY_PATHS_MARKER_KEY,
  fromStoredLibraryPath,
  inferPreviousLibraryRoot,
  migrateLibraryPathsToRelative,
  toStoredLibraryPath,
} from '../../../src/jobs/library/portable-paths.js';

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
    `INSERT INTO library_files (module_id, manga, file, path, bytes, created_at, manga_url, state)
     VALUES (?, ?, ?, ?, 3, 1, ?, 'downloaded')`,
  );
  for (const row of rows) {
    insert.run(row.moduleId ?? MODULE, row.manga, row.file, row.path, row.url === undefined ? URL : row.url);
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

  it('infers the previous root from rows matching their own components (same basename, majority)', (): void => {
    const row = (id: number, path: string, manga: string, file: string): { id: number; path: string; module_id: string; manga: string; file: string } => ({
      id, path, module_id: MODULE, manga, file,
    });
    expect(
      inferPreviousLibraryRoot(
        [
          row(1, '/old/data/library/Naruto/1.cbz', 'Naruto', '1.cbz'),
          row(2, `/old/data/library/${MODULE}/Bleach/2.cbz`, 'Bleach', '2.cbz'),
          row(3, '/mnt/x/library/One/3.cbz', 'One', '3.cbz'),
          row(4, '/tmp/escape/Two/4.cbz', 'Two', '4.cbz'),
          row(5, '/old/data/library/custom/deep/5.cbz', 'Five', '5.cbz'),
        ],
        '/new/data/library',
      ),
    ).toBe('/old/data/library');
    expect(inferPreviousLibraryRoot([row(1, '/tmp/escape/Two/4.cbz', 'Two', '4.cbz')], '/new/data/library')).toBeUndefined();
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
    expect(store.pathMigration?.inferredRoot).toBeUndefined();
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
    touch(join(root, 'custom', 'deep', 'Special.cbz'));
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
      conflicts: 0,
      inferredRoot: oldRoot,
    });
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

  it('after the marker: a row an older binary wrote absolute under the root converts; an outside-root row is never re-read as a restore', (): void => {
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
    expect(store.pathMigration).toMatchObject({ alreadyMigrated: true, converted: 1, leftAbsolute: 1 });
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
    expect(store.deleteLibraryFileByPath(moved)).toBe(true);
    expect(storedPaths(db)).toEqual([]);
  });
});

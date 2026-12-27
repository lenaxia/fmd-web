/**
 * [library-integrity] The TLA+ LibraryLayout repro suite, FLIPPED. This is
 * server/test/tla-repro/library-layout-findings.test.ts (owned by this
 * story): the same scenarios, step for step, with every assertion that
 * pinned the buggy behaviour replaced by the correct one. Against the
 * v0.4.4 code each test here fails (the repro file passed 10/10 there —
 * reports/validated/tla-library-layout.validated.md); finding IDs match
 * tla/LibraryLayout/README.md. Deeper coverage of each fix lives in
 * layout-integrity.test.ts and server/test/runtime/library-integrity-lane.test.ts.
 * Offline: tmpdir + better-sqlite3 only.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteLibraryStore } from '../../../src/jobs/library/store.js';
import { downloadedChaptersKey } from '../../../src/jobs/library/merge.js';
import { seriesFolderName } from '../../../src/jobs/library/layout.js';
import { LibraryFinalizer, UntrackedFileExistsError, finalizeLeftovers } from '../../../src/jobs/library/finalize.js';
import { migrateLibraryLayout } from '../../../src/jobs/library/migrate.js';
import { reconcileLibrary } from '../../../src/jobs/library/reconcile.js';
import { finalizeStagingRoot, recoverLibraryStaging } from '../../../src/jobs/library/staging.js';
import { walkTree } from '../../../src/fs-walk.js';

const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const URL_A = 'https://a.example/manga/naruto';
const URL_B = 'https://b.example/series/naruto';
const FILE = '0001 Chapter 1';

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function open(): { store: SqliteLibraryStore; root: string; src: (tag: string) => string } {
  dir = join(tmpdir(), `fmd-layout-findings-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const root = join(dir, 'library');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  // No explicit stagingRoot: the default (<parent of root>/staging/finalize)
  // is the production layout (<dataDir>/library vs <dataDir>/staging).
  const store = new SqliteLibraryStore({ db: new Database(join(dir, 'app.db')), libraryRoot: root });
  const src = (tag: string): string => {
    const p = join(dir, 'work', `${tag}-${Math.random().toString(36).slice(2)}.cbz`);
    writeFileSync(p, tag);
    return p;
  };
  return { store, root, src };
}

/** The lane's synchronous finalize block (download-lane.ts finalize → record; the lane passes `owner`). */
function finalizeAndRecord(
  h: ReturnType<typeof open>,
  moduleId: string,
  url: string,
  folder: string,
  tag: string,
  fileName = FILE,
): string {
  const finalized = h.store.finalize({
    manga: folder,
    fileName,
    ext: 'cbz',
    sourcePath: h.src(tag),
    owner: { moduleId, mangaUrl: url },
  });
  h.store.recordLibraryFile({
    moduleId,
    manga: folder,
    fileName: `${fileName}.cbz`,
    path: finalized.path,
    bytes: finalized.bytes,
    mangaUrl: url,
    chapterLink: `${url}/1`,
  });
  return finalized.path;
}

describe('LibraryLayout TLA+ counterexamples (fixed)', (): void => {
  it('F1: two modules resolving during the pack await get different folders; both files and both ledger rows survive', (): void => {
    const h = open();
    // both jobs pass resolveMangaFolder before either finalizes (the pack await)
    const fa = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' });
    const fb = h.store.resolveMangaFolder({ moduleId: B, mangaUrl: URL_B, segment: 'Naruto' });
    expect(fa).toBe('Naruto');
    expect(fb).toBe(`Naruto [${B}]`);
    const pa = finalizeAndRecord(h, A, URL_A, fa, 'A-bytes');
    const pb = finalizeAndRecord(h, B, URL_B, fb, 'B-bytes');
    expect(pa).not.toBe(pb);
    expect(readFileSync(pa, 'utf8')).toBe('A-bytes');
    expect(readFileSync(pb, 'utf8')).toBe('B-bytes');
    const rows = h.store.allLibraryLedgerRows();
    expect(rows.map((r) => r.moduleId).sort()).toEqual([A, B]);
  });

  it('F2: same module, two different series ("Fate/Zero", "Re/Zero") never share one folder', (): void => {
    const h = open();
    // the whole title, not its last '/'-segment
    const segFate = seriesFolderName('Fate/Zero', 'https://a.example/m/fate-zero');
    const segRe = seriesFolderName('Re/Zero', 'https://a.example/m/re-zero');
    expect(segFate).toBe('FateZero');
    expect(segRe).toBe('ReZero');
    const f1 = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: 'https://a.example/m/fate-zero', segment: segFate });
    finalizeAndRecord(h, A, 'https://a.example/m/fate-zero', f1, 'fate');
    const f2 = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: 'https://a.example/m/re-zero', segment: segRe });
    expect(f2).not.toBe(f1);
    finalizeAndRecord(h, A, 'https://a.example/m/re-zero', f2, 're');
    expect(h.store.allLibraryLedgerRows()).toHaveLength(2);
    // and even when two same-site titles DO sanitize identically, the
    // claim is per series (module, url), not per module
    const g1 = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: 'https://a.example/m/x1', segment: 'Zero' });
    const g2 = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: 'https://a.example/m/x2', segment: 'Zero' });
    expect(g1).toBe('Zero');
    expect(g2).toBe(`Zero [${A}]`);
  });

  it("F2/NEW-3: 'Ranma 1/2' and '#'-prefixed titles keep recognisable, distinct folders", (): void => {
    expect(seriesFolderName('Ranma 1/2', 'https://a.example/m/ranma')).toBe('Ranma 12');
    const drcl = seriesFolderName('#DRCL midnight children', 'https://a.example/m/drcl');
    const other = seriesFolderName('#Hashtag Love', 'https://a.example/m/hashtag');
    expect(drcl).toBe('#DRCL midnight children');
    expect(other).toBe('#Hashtag Love');
    expect(drcl).not.toBe('manga');
  });

  it('F3: a favorite-persisted claim (no dir/row yet, e.g. pack failed) is visible to another module', (): void => {
    const h = open();
    h.store.upsertFavorite({ mangaKey: downloadedChaptersKey(A, URL_A), moduleId: A, url: URL_A, title: 'Naruto' });
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
    // A's pack throws -> nothing on disk, nothing in library_files
    expect(h.store.resolveMangaFolder({ moduleId: B, mangaUrl: URL_B, segment: 'Naruto' })).toBe(`Naruto [${B}]`);
    // A's retry keeps its claim; the two series stay apart
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
  });

  it('F4: a non-favorite whose first finalize committed but did not record keeps its clean folder on retry', (): void => {
    const h = open();
    const first = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' });
    expect(first).toBe('Naruto');
    h.store.finalize({
      manga: first,
      fileName: FILE,
      ext: 'cbz',
      sourcePath: h.src('A'),
      owner: { moduleId: A, mangaUrl: URL_A },
    }); // record never ran (crash / SQLITE_FULL)
    const retry = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' });
    expect(retry).toBe('Naruto');
    // the retry re-commits over its OWN unrecorded file (the pending-commit intent)
    expect(finalizeAndRecord(h, A, URL_A, retry, 'A-retry')).toBe(join(h.root, 'Naruto', `${FILE}.cbz`));
    expect(h.store.allLibraryLedgerRows()).toHaveLength(1);
  });

  it('F5: finalize stages OUTSIDE the library; a crash leaves no .tmp- in it and the boot sweep clears the outside stage', (): void => {
    const h = open();
    const finalizer = new LibraryFinalizer({
      libraryRoot: h.root,
      crash: (p): void => {
        if (p === 'after-stage') throw new Error('SIGKILL');
      },
    });
    expect(() => finalizer.finalize({ manga: 'Naruto', fileName: FILE, ext: 'cbz', sourcePath: h.src('A') })).toThrow();
    expect(finalizeLeftovers(join(h.root, 'Naruto'))).toEqual([]);
    expect((readdirSync(h.root, { recursive: true }) as string[]).filter((n) => n.includes('.tmp-'))).toEqual([]);
    expect(readdirSync(finalizeStagingRoot(dir))).toHaveLength(1); // the dead commit's stage, outside the library
    // the production boot path now runs the staging recovery after the migration
    migrateLibraryLayout({ store: h.store, root: h.root });
    recoverLibraryStaging({ dataDir: dir, libraryRoot: h.root, keepWorkKeys: new Set() });
    expect(readdirSync(finalizeStagingRoot(dir))).toEqual([]);
    // and the retry still gets the clean name (no residue folder to suffix away from)
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
  });

  it('F6: rescan never re-points a missing row onto an unrelated same-named file in another series folder', (): void => {
    const h = open();
    const f = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' });
    const p = finalizeAndRecord(h, A, URL_A, f, 'naruto-ch1');
    rmSync(p); // operator deletes the chapter
    mkdirSync(join(h.root, 'Bleach'), { recursive: true });
    writeFileSync(join(h.root, 'Bleach', `${FILE}.cbz`), 'bleach-ch1'); // operator's own file
    const result = reconcileLibrary({
      root: h.root,
      rows: h.store.allLibraryLedgerRows(),
      disk: walkTree(h.root, { skipDotfiles: true }),
    });
    expect(result.relinked).toHaveLength(0);
    expect(result.missing).toHaveLength(1); // the orphan+missing pair, never a guess
    expect(result.orphans.map((o) => o.relPath)).toEqual([`Bleach/${FILE}.cbz`]);
  });

  it('F7: finalize refuses to replace an operator file sitting at the target name', (): void => {
    const h = open();
    mkdirSync(join(h.root, 'Naruto'), { recursive: true });
    writeFileSync(join(h.root, 'Naruto', `${FILE}.cbz`), 'operator-better-scan');
    expect(() => h.store.finalize({ manga: 'Naruto', fileName: FILE, ext: 'cbz', sourcePath: h.src('app') })).toThrow(
      UntrackedFileExistsError,
    );
    expect(readFileSync(join(h.root, 'Naruto', `${FILE}.cbz`), 'utf8')).toBe('operator-better-scan');
    expect(readdirSync(join(h.root, 'Naruto'))).toEqual([`${FILE}.cbz`]);
  });

  function oldRow(h: ReturnType<typeof open>, moduleId: string, manga: string, file: string, onDisk = true): string {
    const abs = join(h.root, moduleId, manga, file);
    if (onDisk) {
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, `${moduleId}-${file}`);
    }
    h.store.recordLibraryFile({ moduleId, manga, fileName: file, path: abs, bytes: 10 });
    return abs;
  }

  it('F8: a migration crash after a rename but before the persist no longer strands the file', (): void => {
    const h = open();
    const old = oldRow(h, A, 'Naruto', 'ch-001.cbz');
    // the state a crashed (pre-journal) run leaves: rename done, persist not reached
    mkdirSync(join(h.root, 'Naruto'), { recursive: true });
    renameSync(old, join(h.root, 'Naruto', 'ch-001.cbz'));
    migrateLibraryLayout({ store: h.store, root: h.root }); // reboot
    const row = h.store.allLibraryLedgerRows()[0];
    expect(row?.path).toBe(join(h.root, 'Naruto', 'ch-001.cbz'));
    expect(existsSync(row?.path ?? '')).toBe(true);
    expect(existsSync(join(h.root, `Naruto [${A}]`))).toBe(false);
  });

  it('F9: the migration prune keeps empty operator folders', (): void => {
    const h = open();
    oldRow(h, A, 'Naruto', 'ch-001.cbz');
    mkdirSync(join(h.root, 'To Read Later'), { recursive: true });
    migrateLibraryLayout({ store: h.store, root: h.root });
    expect(existsSync(join(h.root, 'To Read Later'))).toBe(true);
    expect(existsSync(join(h.root, A))).toBe(false); // the old <module>/ shell IS pruned
  });

  it('F10: a row retried on a later boot reuses its series folder (no split)', (): void => {
    const h = open();
    mkdirSync(join(h.root, 'Naruto'), { recursive: true }); // unattributed (empty) clean folder
    oldRow(h, A, 'Naruto', 'ch-001.cbz');
    oldRow(h, A, 'Naruto', 'ch-002.cbz');
    // stray at ch-002's target -> collision, row left old (retried next boot)
    mkdirSync(join(h.root, `Naruto [${A}]`), { recursive: true });
    writeFileSync(join(h.root, `Naruto [${A}]`, 'ch-002.cbz'), 'stray');
    migrateLibraryLayout({ store: h.store, root: h.root }); // boot 1: ch-001 -> 'Naruto [A]'
    expect(existsSync(join(h.root, 'Naruto'))).toBe(true); // the operator's folder is not pruned
    rmSync(join(h.root, `Naruto [${A}]`, 'ch-002.cbz')); // operator clears the stray
    migrateLibraryLayout({ store: h.store, root: h.root }); // boot 2
    const folders = h.store.allLibraryLedgerRows().map((r) => r.manga).sort();
    expect(folders).toEqual([`Naruto [${A}]`, `Naruto [${A}]`]); // one series, one folder
  });
});

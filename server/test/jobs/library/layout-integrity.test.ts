/**
 * [library-integrity] Regression tests for the TLA+ LibraryLayout /
 * LayoutMigration findings (tla/LibraryLayout/README.md, validated in
 * reports/validated/tla-library-layout.validated.md). Each test started
 * life in server/test/tla-repro/library-layout-findings.test.ts pinning
 * the BUGGY behaviour; here it pins the fixed one (the FIX flags of the
 * model: FIX_CLAIM, FIX_STAGE_OUTSIDE, FIX_NO_NAME_RELINK (restricted to
 * the own series folder), FIX_NO_REPLACE_UNTRACKED, FIX_MIG_JOURNAL,
 * FIX_PRUNE_OWN_ONLY). Offline: tmpdir + better-sqlite3 only.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteLibraryStore } from '../../../src/jobs/library/store.js';
import { downloadedChaptersKey } from '../../../src/jobs/library/merge.js';
import { seriesFolderName } from '../../../src/jobs/library/layout.js';
import { LibraryFinalizer, UntrackedFileExistsError } from '../../../src/jobs/library/finalize.js';
import { migrateLibraryLayout } from '../../../src/jobs/library/migrate.js';
import { reconcileLibrary } from '../../../src/jobs/library/reconcile.js';
import {
  chapterWorkDir,
  chapterWorkKey,
  finalizeStagingRoot,
  liveWorkKeys,
  recoverLibraryStaging,
} from '../../../src/jobs/library/staging.js';
import { walkTree } from '../../../src/fs-walk.js';
import { SqliteLibraryService } from '../../../src/runtime/library-service.js';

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

interface Harness {
  readonly store: SqliteLibraryStore;
  readonly root: string;
  readonly dataDir: string;
  readonly db: Database.Database;
  readonly src: (tag: string) => string;
}

function open(): Harness {
  dir = join(tmpdir(), `fmd-layout-integrity-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const root = join(dir, 'library');
  mkdirSync(root, { recursive: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  const db = new Database(join(dir, 'app.db'));
  const store = new SqliteLibraryStore({ db, libraryRoot: root, stagingRoot: finalizeStagingRoot(dir) });
  const src = (tag: string): string => {
    const p = join(dir, 'work', `${tag}-${Math.random().toString(36).slice(2)}.cbz`);
    writeFileSync(p, tag);
    return p;
  };
  return { store, root, dataDir: dir, db, src };
}

/** The lane's synchronous finalize block (download-lane.ts finalize → record). */
function finalizeAndRecord(h: Harness, moduleId: string, url: string, folder: string, tag: string, fileName = FILE): string {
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

/** Every entry under `root` (recursive, dotfiles included). */
function tree(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[]).sort();
}

describe('series folder names (validated F2/NEW-3): the whole title, FMD2 %MANGA% parity', (): void => {
  it("real title families stay distinct and recognisable: DanMachi + its spin-off, 'Ranma 1/2', '#'-prefixed titles", (): void => {
    const main = seriesFolderName('Is It Wrong to Try to Pick Up Girls in a Dungeon?', 'https://x/m/1');
    const spinOff = seriesFolderName(
      'Is It Wrong to Try to Pick Up Girls in a Dungeon? On the Side: Sword Oratoria',
      'https://x/m/2',
    );
    expect(main).toBe('Is It Wrong to Try to Pick Up Girls in a Dungeon');
    expect(spinOff).toBe('Is It Wrong to Try to Pick Up Girls in a Dungeon On the Side Sword Oratoria');
    expect(seriesFolderName('Ranma 1/2', 'https://x/m/ranma')).toBe('Ranma 12');
    expect(seriesFolderName('Fate/stay night', 'https://x/m/fsn')).toBe('Fatestay night');
    expect(seriesFolderName('#DRCL midnight children', 'https://x/m/drcl')).toBe('#DRCL midnight children');
    expect(seriesFolderName('#Hashtag', 'https://x/m/h')).not.toBe(seriesFolderName('#DRCL midnight children', 'https://x/m/drcl'));
  });

  it('never a dot folder or a traversal: leading dots drop, a symbols-only title falls back to the url tail', (): void => {
    expect(seriesFolderName('.hack//Sign', 'https://x/m/hack')).toBe('hackSign');
    expect(seriesFolderName('..', 'https://x/m/dots')).toBe('dots');
    expect(seriesFolderName('???', 'https://x/m/qq')).toBe('qq');
    expect(seriesFolderName(undefined, 'https://x/manga/alpha-quest?x=1')).toBe('alpha-quest');
  });

  it('a long CJK title is head-kept within the filesystem byte limit with room for a suffix', (): void => {
    const name = seriesFolderName('転'.repeat(200), 'https://x/m/long');
    expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(200);
    expect(name.startsWith('転転')).toBe(true);
  });
});

describe('LibraryLayout findings — fixed', (): void => {
  it('F1: two modules resolving during the pack await get DIFFERENT folders; both files and both rows survive', (): void => {
    const h = open();
    // both jobs pass resolveMangaFolder before either finalizes (the
    // order two lane slots produce across the pack await)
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

  it('F2: same module, two different series whose titles used to segment identically never share a folder', (): void => {
    const h = open();
    // The old derivation: urlSegment('Fate/Zero') = urlSegment('Re/Zero') = 'Zero'.
    // Even when the clean names collide outright, the claim is per SERIES.
    const f1 = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: 'https://a.example/m/fate-zero', segment: 'Zero' });
    finalizeAndRecord(h, A, 'https://a.example/m/fate-zero', f1, 'fate');
    const f2 = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: 'https://a.example/m/re-zero', segment: 'Zero' });
    expect(f1).toBe('Zero');
    expect(f2).not.toBe(f1);
    finalizeAndRecord(h, A, 'https://a.example/m/re-zero', f2, 're');
    expect(h.store.allLibraryLedgerRows()).toHaveLength(2);
    // …and a third same-titled series of the same module walks on.
    const f3 = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: 'https://a.example/m/zero-3', segment: 'Zero' });
    expect(new Set([f1, f2, f3]).size).toBe(3);
  });

  it('F3: a persisted claim (no dir/row yet, e.g. the pack failed) is visible to every other series', (): void => {
    const h = open();
    h.store.upsertFavorite({ mangaKey: downloadedChaptersKey(A, URL_A), moduleId: A, url: URL_A, title: 'Naruto' });
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
    // A's pack throws -> nothing on disk, nothing in library_files
    expect(h.store.resolveMangaFolder({ moduleId: B, mangaUrl: URL_B, segment: 'Naruto' })).toBe(`Naruto [${B}]`);
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
    // non-favorites claim too
    const C = 'cccccccccccccccccccccccccccccccc';
    expect(h.store.resolveMangaFolder({ moduleId: C, mangaUrl: 'https://c.example/n', segment: 'Naruto' })).toBe(
      `Naruto [${C}]`,
    );
  });

  it('F4: a non-favorite whose first commit was never recorded (SIGKILL) keeps its CLEAN folder and re-commits over its own file', (): void => {
    const h = open();
    const first = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' });
    expect(first).toBe('Naruto');
    // commit landed, the record never ran (process killed in between)
    h.store.finalize({ manga: first, fileName: FILE, ext: 'cbz', sourcePath: h.src('A1'), owner: { moduleId: A, mangaUrl: URL_A } });
    const retry = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' });
    expect(retry).toBe('Naruto');
    const path = finalizeAndRecord(h, A, URL_A, retry, 'A2');
    expect(readFileSync(path, 'utf8')).toBe('A2');
    expect(h.store.allLibraryLedgerRows()).toHaveLength(1);
  });

  it('F4: a storage failure while staging leaves no folder and no residue; the retry keeps the clean name', (): void => {
    const h = open();
    const folder = h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' });
    // ENOENT on the copy stands in for ENOSPC/EIO/EFBIG mid-stage
    expect(() =>
      h.store.finalize({
        manga: folder,
        fileName: FILE,
        ext: 'cbz',
        sourcePath: join(dir, 'vanished.cbz'),
        owner: { moduleId: A, mangaUrl: URL_A },
      }),
    ).toThrow(/ENOENT/);
    expect(tree(h.root)).toEqual([]);
    expect(readdirSync(finalizeStagingRoot(dir))).toEqual([]);
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
  });

  it('F5: a crash mid-finalize leaves no .tmp- inside the library; the boot sweep clears the outside stage', (): void => {
    const h = open();
    const finalizer = new LibraryFinalizer({
      libraryRoot: h.root,
      stagingRoot: finalizeStagingRoot(dir),
      crash: (p): void => {
        if (p === 'after-stage') throw new Error('SIGKILL');
      },
    });
    expect(() => finalizer.finalize({ manga: 'Naruto', fileName: FILE, ext: 'cbz', sourcePath: h.src('A') })).toThrow();
    expect(tree(h.root).filter((n) => n.includes('.tmp-'))).toEqual([]);
    expect(readdirSync(finalizeStagingRoot(dir))).toHaveLength(1);
    // the production boot path: migration, then staging recovery
    migrateLibraryLayout({ store: h.store, root: h.root });
    const summary = recoverLibraryStaging({ dataDir: dir, libraryRoot: h.root, keepWorkKeys: new Set() });
    expect(summary.finalizeStages).toBe(1);
    expect(readdirSync(finalizeStagingRoot(dir))).toEqual([]);
  });

  it('F5 (legacy residue): the boot sweep removes the .tmp- litter older versions left in series folders, and a folder that held only litter', (): void => {
    const h = open();
    // ≤ v0.4.4 finalizer litter: a stage dir and a pending file
    mkdirSync(join(h.root, 'Naruto', '.tmp-51758-243186b08db041bb-stage'), { recursive: true });
    writeFileSync(join(h.root, 'Naruto', '.tmp-51758-243186b08db041bb-stage', 'artifact.cbz'), 'x');
    mkdirSync(join(h.root, 'Bleach'), { recursive: true });
    writeFileSync(join(h.root, 'Bleach', '.tmp-1-0123456789abcdef-0001 Chapter 1.cbz'), 'y');
    writeFileSync(join(h.root, 'Bleach', '0002 Chapter 2.cbz'), 'operator');
    writeFileSync(join(h.root, 'Bleach', '.tmp-notes'), 'operator dotfile, not litter');
    const summary = recoverLibraryStaging({ dataDir: dir, libraryRoot: h.root, keepWorkKeys: new Set() });
    expect(summary.libraryResidue).toBe(2);
    expect(summary.residueFolders).toBe(1);
    expect(existsSync(join(h.root, 'Naruto'))).toBe(false); // held only litter → unattributed-claim trap gone
    expect(tree(join(h.root, 'Bleach'))).toEqual(['.tmp-notes', '0002 Chapter 2.cbz']);
    // the retry of the F4 series now takes the clean name
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
  });

  it('F6: rescan never re-points a missing row onto a same-named file in ANOTHER series folder (and Delete never erases it)', (): void => {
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
    expect(result.missing).toHaveLength(1);
    expect(result.orphans.map((o) => o.relPath)).toEqual([`Bleach/${FILE}.cbz`]);
    // the operator's "Delete file…" on the Naruto row cannot reach Bleach
    const service = new SqliteLibraryService(h.store, h.root);
    const row = h.store.allLibraryLedgerRows()[0];
    service.remove(String(row?.id ?? ''));
    expect(readFileSync(join(h.root, 'Bleach', `${FILE}.cbz`), 'utf8')).toBe('bleach-ch1');
  });

  it('F7: finalize refuses to replace an operator file at the target name (the file stays, the job fails loudly)', (): void => {
    const h = open();
    mkdirSync(join(h.root, 'Naruto'), { recursive: true });
    writeFileSync(join(h.root, 'Naruto', `${FILE}.cbz`), 'operator-better-scan');
    expect(() =>
      h.store.finalize({ manga: 'Naruto', fileName: FILE, ext: 'cbz', sourcePath: h.src('app'), owner: { moduleId: A, mangaUrl: URL_A } }),
    ).toThrow(UntrackedFileExistsError);
    expect(readFileSync(join(h.root, 'Naruto', `${FILE}.cbz`), 'utf8')).toBe('operator-better-scan');
    expect(tree(h.root)).toEqual(['Naruto', `Naruto/${FILE}.cbz`]);
  });

  it("F7: a re-download replaces the series' OWN recorded file — never another series' file at the same path", (): void => {
    const h = open();
    const pathA = finalizeAndRecord(h, A, URL_A, 'Naruto', 'first');
    expect(finalizeAndRecord(h, A, URL_A, 'Naruto', 'second')).toBe(pathA);
    expect(readFileSync(pathA, 'utf8')).toBe('second');
    // a legacy shared folder: B's commit at A's recorded path is refused
    expect(() =>
      h.store.finalize({ manga: 'Naruto', fileName: FILE, ext: 'cbz', sourcePath: h.src('B'), owner: { moduleId: B, mangaUrl: URL_B } }),
    ).toThrow(UntrackedFileExistsError);
    expect(readFileSync(pathA, 'utf8')).toBe('second');
    expect(h.store.allLibraryLedgerRows().map((r) => r.moduleId)).toEqual([A]);
  });

  it('FolderStable: the claim survives a title change, an unfavorite and a removed folder', (): void => {
    const h = open();
    const key = downloadedChaptersKey(A, URL_A);
    h.store.upsertFavorite({ mangaKey: key, moduleId: A, url: URL_A, title: 'Naruto' });
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe('Naruto');
    h.store.deleteFavorite(key);
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto Shippuden' })).toBe('Naruto');
    expect(h.store.getSeriesFolder(A, URL_A)).toBe('Naruto');
  });

  it('UnattributedRespected: an operator folder at the clean name is never written into (the newcomer suffixes)', (): void => {
    const h = open();
    mkdirSync(join(h.root, 'Naruto'), { recursive: true });
    expect(h.store.resolveMangaFolder({ moduleId: A, mangaUrl: URL_A, segment: 'Naruto' })).toBe(`Naruto [${A}]`);
  });

  it('existing series keep the folder they already use (adopted as their claim — never moved)', (): void => {
    const h = open();
    // A pre-fix download of "Fate/Zero" recorded under the old 'Zero' segment.
    mkdirSync(join(h.root, 'Zero'), { recursive: true });
    writeFileSync(join(h.root, 'Zero', 'ch-001.cbz'), 'old');
    h.store.recordLibraryFile({
      moduleId: A,
      manga: 'Zero',
      fileName: 'ch-001.cbz',
      path: join(h.root, 'Zero', 'ch-001.cbz'),
      bytes: 3,
      mangaUrl: 'https://a.example/m/fate-zero',
      chapterLink: 'https://a.example/m/fate-zero/1',
    });
    expect(
      h.store.resolveMangaFolder({
        moduleId: A,
        mangaUrl: 'https://a.example/m/fate-zero',
        segment: seriesFolderName('Fate/Zero', 'https://a.example/m/fate-zero'),
        title: 'Fate/Zero',
      }),
    ).toBe('Zero');
    expect(h.store.getSeriesFolder(A, 'https://a.example/m/fate-zero')).toBe('Zero');
  });
});

describe('staging (validated NEW-1/NEW-2)', (): void => {
  it('work dirs are keyed by the chapter identity: two series with colliding titles and chapter-link tails never share one', (): void => {
    const a = chapterWorkDir('/d', A, 'https://x/danmachi', 'https://x/danmachi/chapter-1');
    const b = chapterWorkDir('/d', A, 'https://x/sword-oratoria', 'https://x/sword-oratoria/chapter-1');
    expect(a).not.toBe(b);
    expect(a.startsWith(join('/d', 'staging', 'work'))).toBe(true);
    expect(chapterWorkKey(A, 'u', 'c')).toBe(chapterWorkKey(A, 'u', 'c'));
  });

  it('the boot sweep keeps work dirs a live/resumable job needs and removes done/orphaned ones + legacy downloads/ work dirs', (): void => {
    const h = open();
    const live = { state: 'cancelled', payload: { type: 'download' as const, moduleId: A, mangaUrl: URL_A, chapterLink: `${URL_A}/1` } };
    const done = { state: 'done', payload: { type: 'download' as const, moduleId: A, mangaUrl: URL_A, chapterLink: `${URL_A}/2` } };
    const liveDir = chapterWorkDir(dir, A, URL_A, `${URL_A}/1`);
    const doneDir = chapterWorkDir(dir, A, URL_A, `${URL_A}/2`);
    for (const d of [liveDir, doneDir]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'markers.json'), '[]');
      writeFileSync(join(d, '001.jpg'), 'img');
    }
    const legacy = join(dir, 'downloads', A, 'Naruto', 'chapter-1');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'markers.json'), '[]');
    writeFileSync(join(legacy, 'pack-cbz-1.cbz'), 'archive');
    const notOurs = join(dir, 'downloads', 'keep-me');
    mkdirSync(notOurs, { recursive: true });
    writeFileSync(join(notOurs, 'note.txt'), 'operator');
    const summary = recoverLibraryStaging({ dataDir: dir, libraryRoot: h.root, keepWorkKeys: liveWorkKeys([live, done]) });
    expect(summary.workDirs).toBe(1);
    expect(summary.legacyWorkDirs).toBe(1);
    expect(existsSync(liveDir)).toBe(true);
    expect(existsSync(doneDir)).toBe(false);
    expect(existsSync(join(dir, 'downloads', A))).toBe(false);
    expect(existsSync(join(notOurs, 'note.txt'))).toBe(true);
  });
});

describe('LayoutMigration findings — fixed', (): void => {
  function oldRow(h: Harness, moduleId: string, manga: string, file: string, onDisk = true): string {
    const abs = join(h.root, moduleId, manga, file);
    if (onDisk) {
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, `${moduleId}-${file}`);
    }
    h.store.recordLibraryFile({ moduleId, manga, fileName: file, path: abs, bytes: 10 });
    return abs;
  }

  it('F8: a crash after a rename but before its row was re-pointed is recovered from the journal (no orphan, no split)', (): void => {
    const h = open();
    const old1 = oldRow(h, A, 'Naruto', 'ch-001.cbz');
    oldRow(h, A, 'Naruto', 'ch-002.cbz');
    // The state a crashed run leaves with the journal: intent written,
    // rename done, row update never committed.
    h.store.journalLayoutIntent({
      moduleId: A,
      manga: 'Naruto',
      folder: 'Naruto',
      move: { rowId: h.store.allLibraryLedgerRows()[0]?.id ?? 0, target: join(h.root, 'Naruto', 'ch-001.cbz') },
    });
    mkdirSync(join(h.root, 'Naruto'), { recursive: true });
    renameSync(old1, join(h.root, 'Naruto', 'ch-001.cbz'));
    migrateLibraryLayout({ store: h.store, root: h.root }); // reboot
    const rows = h.store.allLibraryLedgerRows();
    expect(rows.map((r) => r.path)).toEqual([join(h.root, 'Naruto', 'ch-001.cbz'), join(h.root, 'Naruto', 'ch-002.cbz')]);
    expect(rows.every((r) => existsSync(r.path))).toBe(true);
    expect(h.store.layoutMigrationJournal().moves.size).toBe(0);
  });

  it('F8 (upgrade): the exact state a crashed PRE-journal migration left — file at its convention slot, row still old — is adopted, not re-pointed to an empty suffixed path', (): void => {
    const h = open();
    const old = oldRow(h, A, 'Naruto', 'ch-001.cbz');
    // state a crashed ≤ v0.4.4 run leaves (rename done, persist not reached)
    mkdirSync(join(h.root, 'Naruto'), { recursive: true });
    renameSync(old, join(h.root, 'Naruto', 'ch-001.cbz'));
    migrateLibraryLayout({ store: h.store, root: h.root }); // reboot
    const row = h.store.allLibraryLedgerRows()[0];
    expect(row?.path).toBe(join(h.root, 'Naruto', 'ch-001.cbz'));
    expect(existsSync(row?.path ?? '')).toBe(true);
    expect(existsSync(join(h.root, `Naruto [${A}]`))).toBe(false);
  });

  it('F8: a persist failure no longer strands moved files — each row is re-pointed right after its own rename', (): void => {
    const h = open();
    oldRow(h, A, 'Naruto', 'ch-001.cbz');
    oldRow(h, A, 'Naruto', 'ch-002.cbz');
    const realCommit = h.store.commitLayoutMove.bind(h.store);
    let calls = 0;
    h.store.commitLayoutMove = (row): void => {
      calls += 1;
      if (calls === 2) throw new Error('SQLITE_FULL');
      realCommit(row);
    };
    const first = migrateLibraryLayout({ store: h.store, root: h.root });
    expect(first.failures).toBe(1);
    h.store.commitLayoutMove = realCommit;
    migrateLibraryLayout({ store: h.store, root: h.root }); // reboot: journal recovery
    const rows = h.store.allLibraryLedgerRows();
    expect(rows.map((r) => r.manga)).toEqual(['Naruto', 'Naruto']);
    expect(rows.every((r) => existsSync(r.path))).toBe(true);
  });

  it('F9: the migration prune never deletes empty operator folders (only the old <module>/<manga> shells it emptied)', (): void => {
    const h = open();
    oldRow(h, A, 'Naruto', 'ch-001.cbz');
    mkdirSync(join(h.root, 'To Read Later'), { recursive: true });
    mkdirSync(join(h.root, '.operator-hidden'), { recursive: true });
    const summary = migrateLibraryLayout({ store: h.store, root: h.root });
    expect(existsSync(join(h.root, 'To Read Later'))).toBe(true);
    expect(existsSync(join(h.root, '.operator-hidden'))).toBe(true);
    expect(existsSync(join(h.root, A))).toBe(false);
    expect(summary.pruned).toBe(2);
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
    expect(existsSync(join(h.root, 'Naruto'))).toBe(true); // F9: the operator's folder stays
    rmSync(join(h.root, `Naruto [${A}]`, 'ch-002.cbz')); // operator clears the stray
    migrateLibraryLayout({ store: h.store, root: h.root }); // boot 2
    const folders = h.store.allLibraryLedgerRows().map((r) => r.manga);
    expect(folders).toEqual([`Naruto [${A}]`, `Naruto [${A}]`]); // one series, one folder
  });

  it('F10b: running twice equals running once (a completed migration re-runs as a no-op)', (): void => {
    const h = open();
    oldRow(h, A, 'Naruto', 'ch-001.cbz');
    oldRow(h, B, 'Naruto', 'ch-001.cbz');
    migrateLibraryLayout({ store: h.store, root: h.root });
    const once = { rows: h.store.allLibraryLedgerRows().map((r) => r.path), disk: tree(h.root) };
    const again = migrateLibraryLayout({ store: h.store, root: h.root });
    expect(again.moved + again.repointed).toBe(0);
    expect({ rows: h.store.allLibraryLedgerRows().map((r) => r.path), disk: tree(h.root) }).toEqual(once);
  });
});

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LibraryFinalizer,
  UntrackedFileExistsError,
  finalizeLeftovers,
  type FinalizeFaultPoint,
  type FinalizeRequest,
} from '../../../src/jobs/library/finalize.js';
import { mkTmpDir, rmDir } from '../helpers.js';

/**
 * Atomicity drill (DESIGN §7.1 step 5, §13.4 chaos): a fault-injected
 * crash at EVERY finalize boundary must never leave a partial file at
 * the library path — the target is absent-or-complete (temp-dir + rename
 * at every boundary; `.tmp-` litter is sweepable, never referenced).
 * [library-integrity] the stage lives OUTSIDE the library
 * (`<dataDir>/staging/finalize/`): no `.tmp-` entry ever appears in a
 * series folder, a thrown error leaves no residue at all, and only a
 * simulated death leaves a stage dir — outside the scan surface.
 */

/** Every entry under the library tree (recursive, dotfiles included). */
function libraryEntries(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[]).map((p) => p.split(path.sep).join('/')).sort();
}

const FAULT_POINTS: readonly FinalizeFaultPoint[] = [
  'begin',
  'before-stage',
  'after-stage',
  'before-relocate',
  'after-relocate',
  'before-commit',
];

function request(
  sourcePath: string,
  fileName = 'Chapter 5',
  ext = 'cbz',
  maxLength?: number,
): FinalizeRequest {
  return {
    // [library-layout] the module is NOT a path segment — the folder is
    // the (already-effective, sanitized) manga component.
    manga: 'My/Manga: Title?',
    fileName,
    ext,
    sourcePath,
    ...(maxLength !== undefined ? { maxLength } : {}),
  };
}

function makeSource(dir: string, bytes: Uint8Array): string {
  const file = path.join(dir, 'packed-artifact.bin');
  fs.writeFileSync(file, bytes);
  return file;
}

let dir = '';

afterEach(() => {
  if (dir !== '') rmDir(dir);
  dir = '';
});

describe('LibraryFinalizer — happy path', () => {
  it('commits the artifact at library/<manga>/<name>.<ext> with a sanitized folder (no module segment)', () => {
    dir = mkTmpDir('lib-finalize-ok');
    const root = path.join(dir, 'library');
    const source = makeSource(dir, new Uint8Array([1, 2, 3, 4, 5]));
    const finalizer = new LibraryFinalizer({ libraryRoot: root });
    const result = finalizer.finalize(request(source));
    const expectedPath = path.join(root, 'MyManga Title', 'Chapter 5.cbz');
    expect(result.path).toBe(expectedPath);
    expect(result.bytes).toBe(5);
    expect(result.replaced).toBe(false);
    expect(fs.readFileSync(expectedPath)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
    // no litter anywhere (the stage dir outside the library is removed on success)
    expect(finalizeLeftovers(path.join(root, 'MyManga Title'))).toEqual([]);
    expect(libraryEntries(root)).toEqual(['MyManga Title', 'MyManga Title/Chapter 5.cbz']);
    expect(fs.readdirSync(finalizer.stageRoot)).toEqual([]);
  });

  it('replacing an OWN entry (replaceExisting) swaps the file atomically (replaced=true, new bytes)', () => {
    dir = mkTmpDir('lib-finalize-replace');
    const root = path.join(dir, 'library');
    const finalizer = new LibraryFinalizer({ libraryRoot: root });
    const first = finalizer.finalize(request(makeSource(dir, new Uint8Array([1]))));
    const second = finalizer.finalize({
      ...request(makeSource(dir, new Uint8Array([9, 9, 9])), 'Chapter 5'),
      replaceExisting: true,
    });
    expect(second.path).toBe(first.path);
    expect(second.replaced).toBe(true);
    expect(fs.readFileSync(first.path)).toEqual(Buffer.from([9, 9, 9]));
  });

  it('[library-integrity] F7: never replaces a file it was not told it owns — refuses, keeps the file, leaves no residue', () => {
    dir = mkTmpDir('lib-finalize-noreplace');
    const root = path.join(dir, 'library');
    fs.mkdirSync(path.join(root, 'MyManga Title'), { recursive: true });
    fs.writeFileSync(path.join(root, 'MyManga Title', 'Chapter 5.cbz'), 'operator-better-scan');
    const finalizer = new LibraryFinalizer({ libraryRoot: root });
    expect(() => finalizer.finalize(request(makeSource(dir, new Uint8Array([9]))))).toThrow(UntrackedFileExistsError);
    expect(fs.readFileSync(path.join(root, 'MyManga Title', 'Chapter 5.cbz'), 'utf8')).toBe('operator-better-scan');
    expect(libraryEntries(root)).toEqual(['MyManga Title', 'MyManga Title/Chapter 5.cbz']);
    expect(fs.readdirSync(finalizer.stageRoot)).toEqual([]);
  });

  it('[library-integrity] F4/F5: a storage error during the stage leaves NOTHING in the library (no folder, no .tmp-)', () => {
    dir = mkTmpDir('lib-finalize-stagefail');
    const root = path.join(dir, 'library');
    fs.mkdirSync(root, { recursive: true });
    const finalizer = new LibraryFinalizer({ libraryRoot: root });
    // ENOENT on the copy stands in for ENOSPC/EIO/EFBIG mid-stage.
    expect(() => finalizer.finalize(request(path.join(dir, 'vanished.cbz')))).toThrow(/ENOENT/);
    expect(libraryEntries(root)).toEqual([]);
    expect(fs.readdirSync(finalizer.stageRoot)).toEqual([]);
  });

  it('rejects unknown extensions and unsanitizable components', () => {
    dir = mkTmpDir('lib-finalize-guard');
    const finalizer = new LibraryFinalizer({ libraryRoot: path.join(dir, 'library') });
    const source = makeSource(dir, new Uint8Array([1]));
    expect(() => finalizer.finalize(request(source, 'X', 'rar'))).toThrow(/unknown chapter format/);
    expect(() => finalizer.finalize(request(source, '???*|'))).toThrow(/empty after sanitization/);
    expect(() =>
      finalizer.finalize({ ...request(source), manga: '???*|' }),
    ).toThrow(/manga/);
  });

  it('tail-truncates the final name when over maxLength (D5)', () => {
    dir = mkTmpDir('lib-finalize-trunc');
    const root = path.join(dir, 'library');
    const finalizer = new LibraryFinalizer({ libraryRoot: root });
    const result = finalizer.finalize(
      request(makeSource(dir, new Uint8Array([1])), 'an-extraordinarily-long-name', 'cbz', 25),
    );
    expect(path.basename(result.path)).toBe('extraordinarily-long-name.cbz');
  });
});

describe('LibraryFinalizer — fault-injected crash drill (absent-or-complete invariant)', () => {
  for (const point of FAULT_POINTS) {
    it(`crash at ${point} leaves the target absent, never partial`, () => {
      dir = mkTmpDir(`lib-finalize-crash-${point}`);
      const root = path.join(dir, 'library');
      const source = makeSource(dir, new Uint8Array([1, 2, 3]));
      const finalizer = new LibraryFinalizer({
        libraryRoot: root,
        token: () => 'fixed-token',
        crash: (hit) => {
          if (hit === point) {
            throw new Error(`simulated crash at ${point}`);
          }
        },
      });
      const target = finalizer.targetPath(request(source)).path;
      expect(() => finalizer.finalize(request(source))).toThrow(`simulated crash at ${point}`);
      // the invariant: no partial file at the library path
      expect(fs.existsSync(target)).toBe(false);
      // …and never any litter inside the library (the scan surface)
      expect(libraryEntries(root).filter((p) => p.includes('.tmp-') || p.includes('.fmd-staging'))).toEqual([]);
      // a dead process's stage (outside the library) is swept at boot
      finalizer.sweepStaging();
      expect(fs.existsSync(finalizer.stageRoot) ? fs.readdirSync(finalizer.stageRoot) : []).toEqual([]);
    });
  }

  it('crash at before-commit during a REPLACE keeps the OLD complete file', () => {
    dir = mkTmpDir('lib-finalize-crash-replace');
    const root = path.join(dir, 'library');
    const finalizer = new LibraryFinalizer({ libraryRoot: root });
    const first = finalizer.finalize(request(makeSource(dir, new Uint8Array([1, 1]))));

    const crasher = new LibraryFinalizer({
      libraryRoot: root,
      crash: (hit) => {
        if (hit === 'before-commit') {
          throw new Error('simulated crash mid-replace');
        }
      },
    });
    const target = first.path;
    expect(() =>
      crasher.finalize({
        ...request(makeSource(dir, new Uint8Array([7, 7, 7])), 'Chapter 5'),
        replaceExisting: true,
      }),
    ).toThrow('simulated crash mid-replace');
    // old entry still complete and intact
    expect(fs.readFileSync(target)).toEqual(Buffer.from([1, 1]));
    // the staged new bytes sit OUTSIDE the library, never at the target
    const targetDir = path.dirname(target);
    expect(finalizeLeftovers(targetDir)).toEqual([]);
    const stages = fs.readdirSync(crasher.stageRoot);
    expect(stages.length).toBe(1);
    expect(fs.readFileSync(path.join(crasher.stageRoot, stages[0] ?? '', 'artifact.cbz'))).toEqual(
      Buffer.from([7, 7, 7]),
    );
    expect(crasher.sweepStaging()).toBe(1);
    expect(fs.readdirSync(crasher.stageRoot)).toEqual([]);
    expect(fs.readFileSync(target)).toEqual(Buffer.from([1, 1]));
  });

  it('a crash after staging leaves nothing in the library — the stage residue sits outside it', () => {
    dir = mkTmpDir('lib-finalize-crash-stage');
    const root = path.join(dir, 'library');
    const finalizer = new LibraryFinalizer({
      libraryRoot: root,
      crash: (hit) => {
        if (hit === 'after-stage') {
          throw new Error('boom');
        }
      },
    });
    const target = finalizer.targetPath(request(makeSource(dir, new Uint8Array([1])))).path;
    expect(() =>
      finalizer.finalize(request(makeSource(dir, new Uint8Array([1])))),
    ).toThrow('boom');
    // the series folder was never even created (it is made at commit
    // time), so nothing — no folder, no `.tmp-` — is in the library
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(path.dirname(target))).toBe(false);
    expect(fs.readdirSync(finalizer.stageRoot).length).toBe(1);
    expect(finalizer.sweepStaging()).toBe(1);
    expect(fs.readdirSync(finalizer.stageRoot)).toEqual([]);
  });
});

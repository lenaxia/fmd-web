/**
 * Save-to containment (NORTHSTAR §3 "realpath clamp on every path that
 * reaches the disk from stored state"): the write-time lexical rule and
 * the use-time realpath clamp, plus the finalizer writing nothing outside
 * the library root (story 16 round 2 — review blocking item).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LibraryFinalizer } from '../../../src/jobs/library/finalize.js';
import { SaveToEscapeError, resolveSaveToDir, saveToProblem } from '../../../src/jobs/library/save-to.js';
import { mkTmpDir, rmDir } from '../helpers.js';

describe('saveToProblem (write-time, lexical)', (): void => {
  it.each([
    ['', undefined],
    ['Shelf', undefined],
    ['Shelf/Custom Place', undefined],
    ['a/../b', undefined],
    ['./x/./y', undefined],
  ])('accepts %j', (value, expected): void => {
    expect(saveToProblem(value)).toBe(expected);
  });

  it.each([
    ['..'],
    ['../ESCAPED'],
    ['a/../../b'],
    ['a\\..\\..\\b'],
    ['/tmp/opencode/abs'],
    ['C:\\Manga'],
    ['C:relative'],
    ['\\\\server\\share'],
    ['x\0y'],
  ])('refuses %j', (value): void => {
    expect(saveToProblem(value)).toBeDefined();
  });
});

describe('resolveSaveToDir + LibraryFinalizer (use-time realpath clamp)', (): void => {
  let dir = '';
  let root = '';
  let outside = '';

  beforeEach((): void => {
    dir = mkTmpDir('save-to-clamp');
    root = path.join(dir, 'library');
    outside = path.join(dir, 'outside');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
  });

  afterEach((): void => {
    rmDir(dir);
  });

  function finalizeWith(saveTo: string): () => unknown {
    const source = path.join(dir, `packed-${String(Math.random()).slice(2)}.zip`);
    fs.writeFileSync(source, 'bytes');
    const finalizer = new LibraryFinalizer({ libraryRoot: root });
    return () => finalizer.finalize({ manga: 'M', fileName: 'Chapter 1', ext: 'zip', sourcePath: source, saveTo });
  }

  /** Every file under `p` (recursive). */
  function filesUnder(p: string): string[] {
    return fs.readdirSync(p, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
  }

  it("'..' traversal is refused and nothing is written outside the root", (): void => {
    expect(() => resolveSaveToDir(root, '../outside')).toThrow(SaveToEscapeError);
    expect(finalizeWith('../outside')).toThrow(/refused: resolves outside the library root/);
    expect(filesUnder(outside)).toEqual([]);
  });

  it('an absolute path is refused (outside the root and even inside it)', (): void => {
    expect(finalizeWith(outside)).toThrow(/not an absolute path/);
    expect(() => resolveSaveToDir(root, path.join(root, 'inside'))).toThrow(SaveToEscapeError);
    expect(filesUnder(outside)).toEqual([]);
  });

  it('a symlink INSIDE the library pointing outside is refused (realpath of the existing prefix)', (): void => {
    fs.symlinkSync(outside, path.join(root, 'link'));
    expect(saveToProblem('link/sub')).toBeUndefined(); // lexically fine …
    expect(() => resolveSaveToDir(root, 'link/sub')).toThrow(/through a symlink/); // … realpath is not
    expect(finalizeWith('link')).toThrow(SaveToEscapeError);
    expect(filesUnder(outside)).toEqual([]);
  });

  it('a symlink inside the library pointing INSIDE it is fine', (): void => {
    fs.mkdirSync(path.join(root, 'real'), { recursive: true });
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));
    expect(resolveSaveToDir(root, 'alias/x')).toBe(path.join(root, 'alias', 'x'));
  });

  it('a legitimate nested relative path still works (created on demand)', (): void => {
    const result = finalizeWith('Shelf/Custom Place/Deep')() as { path: string };
    expect(result.path).toBe(path.join(root, 'Shelf', 'Custom Place', 'Deep', 'Chapter 1.zip'));
    expect(fs.existsSync(result.path)).toBe(true);
  });

  it('works when the library root itself does not exist yet (fresh data dir)', (): void => {
    const fresh = path.join(dir, 'fresh', 'library');
    expect(resolveSaveToDir(fresh, 'a/b')).toBe(path.join(fresh, 'a', 'b'));
    expect(() => resolveSaveToDir(fresh, '../x')).toThrow(SaveToEscapeError);
  });
});

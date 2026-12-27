/**
 * 7z extractor resolution (DESIGN.md §6.3, §11 sync/db resolution
 * order FMD_CATALOG_7ZZ → 7zz → 7za → 7zip-bin).
 *
 * Pins the two defects behind catalog installs failing outside the
 * amd64 image: the bundled fallback was hardcoded to linux/x64 (every
 * arm64 host handed a foreign ELF to /bin/sh), and the 7zip-bin tarball
 * ships its binaries mode 644 (a plain `npm ci` tree — CI runners, the
 * site-liveness workflow — got EACCES; only the Dockerfile chmod'd).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundledSevenZipPath, resolveSevenZipBinary } from '../../../src/sync/db/extract.js';

describe('bundled 7zip-bin resolution', (): void => {
  let savedPath: string | undefined;
  let savedEnv: string | undefined;

  beforeEach((): void => {
    savedPath = process.env['PATH'];
    savedEnv = process.env['FMD_CATALOG_7ZZ'];
    // No 7zz/7za on PATH and no env pin: the bundled fallback decides.
    process.env['PATH'] = '';
    delete process.env['FMD_CATALOG_7ZZ'];
  });

  afterEach((): void => {
    if (savedPath === undefined) {
      delete process.env['PATH'];
    } else {
      process.env['PATH'] = savedPath;
    }
    if (savedEnv === undefined) {
      delete process.env['FMD_CATALOG_7ZZ'];
    } else {
      process.env['FMD_CATALOG_7ZZ'] = savedEnv;
    }
  });

  it('picks the binary for the HOST architecture, not a hardcoded x64', (): void => {
    const resolved = resolveSevenZipBinary();
    expect(resolved.split(path.sep)).toEqual(
      expect.arrayContaining(['7zip-bin', 'linux', process.arch, '7za']),
    );
  });

  it('resolves every architecture 7zip-bin ships, and none it does not', (): void => {
    for (const arch of ['x64', 'arm64', 'arm', 'ia32']) {
      expect(bundledSevenZipPath(arch)).toMatch(new RegExp(`linux[\\\\/]${arch}[\\\\/]7za$`));
    }
    expect(bundledSevenZipPath('riscv64-not-shipped')).toBeUndefined();
  });

  it('restores the exec bit the registry tarball omits (mode 644 → executable)', (): void => {
    const bin = bundledSevenZipPath();
    expect(bin).toBeDefined();
    const file = bin as string;
    const original = fs.statSync(file).mode & 0o777;
    try {
      fs.chmodSync(file, 0o644);
      expect((): void => fs.accessSync(file, fs.constants.X_OK)).toThrow();
      expect(bundledSevenZipPath()).toBe(file);
      expect((): void => fs.accessSync(file, fs.constants.X_OK)).not.toThrow();
    } finally {
      fs.chmodSync(file, original | 0o111);
    }
  });

  it('an explicit path and the env pin still win over the bundled binary', (): void => {
    expect(resolveSevenZipBinary('/opt/explicit/7zz')).toBe('/opt/explicit/7zz');
    process.env['FMD_CATALOG_7ZZ'] = '/opt/env/7zz';
    expect(resolveSevenZipBinary()).toBe('/opt/env/7zz');
  });
});

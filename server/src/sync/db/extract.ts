/**
 * 7z extraction (DESIGN.md §6.3): `7zz x` into a temp dir — the extract
 * target is always fresh, never the live catalogs dir; the caller moves
 * the extracted db into place with an atomic rename.
 *
 * The extractor binary is docker-shipped (Dockerfile installs it next to
 * the runtime tree). Resolution order: explicit path → `FMD_CATALOG_7ZZ`
 * env → `7zz` → `7za` on PATH → the 7zip-bin dev/runtime binary. Tests
 * inject an explicit path (or a fake) so extraction runs offline.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface Extractor {
  /** Extract `archivePath` into `destDir` (created, must be empty/fresh). */
  extract(archivePath: string, destDir: string): Promise<void>;
}

/** Locate the docker-shipped 7z binary (7zz preferred, 7za compatible). */
export function resolveSevenZipBinary(explicit?: string): string {
  if (explicit !== undefined && explicit !== '') {
    return explicit;
  }
  const env: string | undefined = process.env['FMD_CATALOG_7ZZ'];
  if (env !== undefined && env !== '') {
    return env;
  }
  for (const bin of ['7zz', '7za'] as const) {
    const found: string | undefined = which(bin);
    if (found !== undefined) {
      return found;
    }
  }
  const bundled: string | undefined = bundledSevenZipPath();
  if (bundled !== undefined) {
    return bundled;
  }
  throw new Error('no 7z extractor binary found (FMD_CATALOG_7ZZ, 7zz, 7za, 7zip-bin)');
}

/**
 * The 7zip-bin binary for THIS host's architecture (linux/<arch>/7za —
 * x64, arm64, arm, ia32 all ship), or undefined when the package has no
 * build for it. A hardcoded linux/x64 path broke catalog installs on
 * every arm64 host ("Syntax error: \"(\" unexpected" — the kernel hands
 * the foreign ELF to /bin/sh).
 *
 * 7zip-bin@5.2.0's registry tarball ships every 7za WITHOUT the exec
 * bit (mode 644). The Dockerfile chmods the image's copy; a plain
 * `npm ci` tree (CI runners, dev checkouts) does not, and extraction
 * then fails with EACCES. When the file is ours to fix we set the bit
 * here; a read-only tree (the image's root-owned node_modules) is left
 * alone and the spawn error stays the diagnostic.
 */
export function bundledSevenZipPath(arch: string = process.arch): string | undefined {
  let bundled: string;
  try {
    const require: NodeRequire = createRequire(import.meta.url);
    bundled = require.resolve(`7zip-bin/linux/${arch}/7za`);
  } catch {
    return undefined;
  }
  if (!fs.existsSync(bundled)) {
    return undefined;
  }
  try {
    fs.accessSync(bundled, fs.constants.X_OK);
  } catch {
    try {
      fs.chmodSync(bundled, 0o755);
    } catch {
      // not ours to fix (read-only / foreign-owned tree)
    }
  }
  return bundled;
}

function which(bin: string): string | undefined {
  const dirs: readonly string[] = (process.env['PATH'] ?? '').split(':');
  for (const dir of dirs) {
    if (dir === '') {
      continue;
    }
    const candidate: string = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep scanning
    }
  }
  return undefined;
}

/** Spawn-based extractor over a real 7z binary (default `7zz`). */
export class SevenZipExtractor implements Extractor {
  constructor(
    private readonly binary: string = resolveSevenZipBinary(),
    private readonly timeoutMs: number = 120_000,
  ) {}

  extract(archivePath: string, destDir: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      fs.mkdirSync(destDir, { recursive: true });
      // `x` keeps the archive's stored paths; -y overwrite-all; -o dest.
      const child = spawn(this.binary, ['x', '-y', '-aoa', `-o${destDir}`, archivePath], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr: string = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      const timer: NodeJS.Timeout = setTimeout(() => {
        child.kill('SIGKILL');
      }, this.timeoutMs);
      child.on('error', (err: Error) => {
        clearTimeout(timer);
        reject(new Error(`7z spawn failed (${this.binary}): ${err.message}`));
      });
      child.on('close', (code: number | null, signal: string | null) => {
        clearTimeout(timer);
        if (signal !== null) {
          reject(new Error(`7z killed by ${signal}: ${stderr.slice(-400)}`));
        } else if (code !== 0) {
          reject(new Error(`7z exit ${String(code)}: ${stderr.slice(-400)}`));
        } else {
          resolve();
        }
      });
    });
  }
}

/** Recursively list files under `dir` (relative paths, '/'-normalized). */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const rel: string = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(path.join(d, entry.name), rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(dir, '');
  return out.sort();
}

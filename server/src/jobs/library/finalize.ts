/**
 * Chapter finalize — the atomic move into
 * `library/<manga>/<chapter>.<ext>` (DESIGN §7.1 step 5 as re-ruled by
 * the library-layout story: the module is NOT a path segment — the
 * flat series folder is the effective folder computed in store.ts /
 * layout.ts; §4 "finish atomic renames"):
 *
 *   1. STAGE  — copy the packed artifact into a per-commit stage dir
 *               OUTSIDE the library (`<dataDir>/staging/finalize/<tok>/`,
 *               NORTHSTAR §2/§3 "temp-stage outside the scan surface";
 *               TLA+ LibraryLayout FIX_STAGE_OUTSIDE) and fsync it. Only
 *               when that root sits on a different filesystem than the
 *               target (a bind-mounted library) does the stage fall back
 *               to `<libraryRoot>/.fmd-staging/` (one root-level dot dir,
 *               swept at boot), and for a saveTo target on yet another
 *               filesystem to a `.tmp-` stage dir inside the target dir
 *               (the pre-fix behaviour) — a rename never crosses devices.
 *   2. COMMIT — create the target dir, then make the file APPEAR at its
 *               final name in one atomic step. A fresh chapter commits
 *               with link(2) — it fails with EEXIST instead of replacing
 *               whatever sits there (TLA+ FIX_NO_REPLACE_UNTRACKED,
 *               validated F7: "nothing auto-deletes user files"); only a
 *               request that says the existing file is this series' own
 *               recorded artifact (`replaceExisting`, decided by the
 *               store from the ledger) swaps it with rename(2).
 *
 * The stage dir is removed on success AND on every thrown error (ENOSPC,
 * EACCES, EIO, the untracked-file refusal), so a failure leaves no
 * residue anywhere (validated F4/F5). Only a dead process leaves a stage
 * dir behind — outside the library — and the boot sweep
 * (staging.ts `recoverLibraryStaging`) removes it. `crash` is the
 * fault-injection hook (chaos drill, §13.4): a throw from it simulates
 * the process DYING at that point, so no cleanup runs after it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { normalizeChapterExtension, sanitizeFileName, truncateKeepTail } from './filenames.js';
import { resolveSaveToDir } from './save-to.js';
import { LIBRARY_FALLBACK_STAGE_DIR } from './staging.js';

/** Named fault-injection points (§13.4 chaos drill). */
export type FinalizeFaultPoint =
  | 'begin'
  | 'before-stage'
  | 'after-stage'
  | 'before-relocate'
  | 'after-relocate'
  | 'before-commit';

export interface FinalizeRequest {
  /**
   * The effective manga FOLDER component (layout.ts: the clean
   * sanitized title, or the suffixed `<manga> [<module>]` duplicate
   * form) — `<libraryRoot>/<this>/<file>`.
   */
  readonly manga: string;
  /** Resolved chapter base name (resolution order §7.1). */
  readonly fileName: string;
  /** Packer output format: zip | cbz | pdf | epub. */
  readonly ext: string;
  /** The packed artifact produced by the pack stage (§7.3). */
  readonly sourcePath: string;
  /** CurrentMaxFileNameLength for the final name (0 = no limit, D5). */
  readonly maxLength?: number;
  /**
   * FMD2 edSaveTo parity (frmMain.pas:5613): custom save directory —
   * when present it REPLACES the `<libraryRoot>/<manga>` prefix
   * entirely. Relative paths resolve against the library root; the
   * file name keeps §7.1 sanitization either way.
   */
  readonly saveTo?: string;
  /**
   * The file already at the target (if any) is THIS series' own
   * recorded artifact and may be swapped (a re-download). Default false:
   * an existing file is never replaced ({@link UntrackedFileExistsError}).
   */
  readonly replaceExisting?: boolean;
}

export interface FinalizeResult {
  /** The committed library path (complete or absent — never partial). */
  readonly path: string;
  readonly bytes: number;
  /** true when an existing entry was replaced. */
  readonly replaced: boolean;
}

export interface FinalizerOptions {
  readonly libraryRoot: string;
  /**
   * Stage root OUTSIDE the library (default: `<parent of
   * libraryRoot>/staging/finalize` — `<dataDir>/staging/finalize` in
   * production, where the library is `<dataDir>/library`).
   */
  readonly stagingRoot?: string;
  /** Deterministic randomness for tests (default crypto.randomBytes). */
  readonly token?: () => string;
  /** Fault injection (chaos drill); throw to simulate a crash. */
  readonly crash?: (point: FinalizeFaultPoint) => void;
  /** fsync staged bytes before the renames (default true). */
  readonly durable?: boolean;
}

/**
 * The commit target holds a file this series does not own (an operator
 * file, or a file the ledger attributes elsewhere): the finalize refuses
 * instead of replacing it (validated F7). The job fails with this
 * message; nothing was written to the library.
 */
export class UntrackedFileExistsError extends Error {
  public readonly code = 'untracked_file_exists';

  public constructor(public readonly path: string) {
    super(
      `library target already holds a file this series does not own: ${path} — ` +
        'it was left untouched; move or remove it, then retry the download',
    );
    this.name = 'UntrackedFileExistsError';
  }
}

/** A throw from the fault hook = the process died there (no cleanup runs). */
class SimulatedDeath extends Error {
  public constructor(public readonly inner: unknown) {
    super(inner instanceof Error ? inner.message : String(inner));
  }
}

function safeComponent(component: string, what: string): string {
  const sanitized = sanitizeFileName(component);
  if (sanitized === '') {
    throw new Error(`library path component ${what} is empty after sanitization`);
  }
  return truncateKeepTail(sanitized, 255);
}

function fsyncFile(file: string): void {
  const fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Best-effort directory fsync (power-loss hygiene; no-op when unsupported). */
function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // directories are not fsync-able everywhere — best effort only
  }
}

/** Device id of `dir` or of its nearest existing ancestor. */
function deviceOf(dir: string): number | bigint | undefined {
  let current = path.resolve(dir);
  for (;;) {
    try {
      return fs.statSync(current).dev;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return undefined;
      }
      current = parent;
    }
  }
}

function errnoOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** link(2) is unavailable on this filesystem (FUSE/SMB/some overlays). */
const NO_HARDLINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EXDEV']);

/**
 * Make `staged` appear at `target` WITHOUT replacing anything: link(2)
 * fails with EEXIST when the target exists (atomic — no check-then-act
 * window). Where hard links are unsupported, an existence check guards
 * the rename (a narrower, documented window).
 */
function commitNoReplace(staged: string, target: string): void {
  try {
    fs.linkSync(staged, target);
  } catch (error: unknown) {
    const code = errnoOf(error);
    if (code === 'EEXIST') {
      throw new UntrackedFileExistsError(target);
    }
    if (code === undefined || !NO_HARDLINK.has(code)) {
      throw error;
    }
    if (fs.existsSync(target)) {
      throw new UntrackedFileExistsError(target);
    }
    fs.renameSync(staged, target);
    return;
  }
  fs.rmSync(staged, { force: true });
}

/** Leftover `.tmp-` entries in a finalize target dir (drain before verify). */
export function finalizeLeftovers(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith('.tmp-'));
  } catch {
    return [];
  }
}

export class LibraryFinalizer {
  private readonly token: () => string;
  private readonly stagingRoot: string;

  public constructor(private readonly options: FinalizerOptions) {
    this.token = options.token ?? (() => randomBytes(8).toString('hex'));
    this.stagingRoot =
      options.stagingRoot ?? path.join(path.dirname(path.resolve(options.libraryRoot)), 'staging', 'finalize');
  }

  /** The stage root this finalizer uses when it shares the target's filesystem. */
  public get stageRoot(): string {
    return this.stagingRoot;
  }

  /** The final library path for a request (components sanitized). */
  public targetPath(request: FinalizeRequest): { dir: string; file: string; path: string } {
    const baseName = sanitizeFileName(request.fileName);
    if (baseName === '') {
      throw new Error('chapter fileName is empty after sanitization');
    }
    const ext = normalizeChapterExtension(request.ext);
    const name = truncateKeepTail(baseName, request.maxLength ?? 0);
    // edSaveTo parity: a custom save directory replaces the manga
    // folder prefix (relative values resolve against the library root),
    // realpath-clamped under the root (NORTHSTAR §3) — an escaping value
    // throws SaveToEscapeError and nothing is written.
    const dir =
      request.saveTo !== undefined
        ? resolveSaveToDir(this.options.libraryRoot, request.saveTo)
        : path.join(this.options.libraryRoot, safeComponent(request.manga, 'manga'));
    const file = `${name}.${ext}`;
    return { dir, file, path: path.join(dir, file) };
  }

  /**
   * The stage dir for one commit: the first candidate on the TARGET's
   * filesystem (rename/link never cross devices) — the staging root
   * outside the library, else the library's root-level fallback, else
   * (a saveTo target on a third filesystem) a `.tmp-` dir in the target.
   */
  private stageDirFor(targetDir: string, token: string): string {
    const targetDev = deviceOf(targetDir);
    fs.mkdirSync(this.stagingRoot, { recursive: true });
    if (deviceOf(this.stagingRoot) === targetDev) {
      return path.join(this.stagingRoot, token);
    }
    const fallback = path.join(this.options.libraryRoot, LIBRARY_FALLBACK_STAGE_DIR);
    if (deviceOf(this.options.libraryRoot) === targetDev) {
      return path.join(fallback, token);
    }
    return path.join(targetDir, `.tmp-${token}-stage`);
  }

  private fault(point: FinalizeFaultPoint): void {
    try {
      this.options.crash?.(point);
    } catch (error: unknown) {
      throw new SimulatedDeath(error);
    }
  }

  /**
   * Atomic finalize: stage (outside the library) → commit. On any throw
   * the target path is unchanged (absent-or-complete invariant) and no
   * stage residue remains.
   */
  public finalize(request: FinalizeRequest): FinalizeResult {
    try {
      return this.finalizeOnce(request);
    } catch (error: unknown) {
      throw error instanceof SimulatedDeath ? error.inner : error;
    }
  }

  private finalizeOnce(request: FinalizeRequest): FinalizeResult {
    this.fault('begin');
    const target = this.targetPath(request);
    const ext = normalizeChapterExtension(request.ext);
    const token = `${String(process.pid)}-${this.token()}`;
    const stageDir = this.stageDirFor(target.dir, token);
    let died = false;
    try {
      // 1. STAGE — outside the scan surface; fsync the bytes (§4).
      fs.mkdirSync(stageDir, { recursive: true });
      this.fault('before-stage');
      const stagedPath = path.join(stageDir, `artifact.${ext}`);
      fs.copyFileSync(request.sourcePath, stagedPath);
      if (this.options.durable !== false) {
        fsyncFile(stagedPath);
      }
      this.fault('after-stage');

      // 2. COMMIT — the series folder is created only now, so a stage
      //    failure never leaves an empty folder behind (validated F4).
      this.fault('before-relocate');
      fs.mkdirSync(target.dir, { recursive: true });
      this.fault('after-relocate');
      this.fault('before-commit');
      const replaced = request.replaceExisting === true && fs.existsSync(target.path);
      if (request.replaceExisting === true) {
        fs.renameSync(stagedPath, target.path);
      } else {
        commitNoReplace(stagedPath, target.path);
      }
      fsyncDir(target.dir);
      return { path: target.path, bytes: fs.statSync(target.path).size, replaced };
    } catch (error: unknown) {
      died = error instanceof SimulatedDeath;
      throw error;
    } finally {
      if (!died) {
        fs.rmSync(stageDir, { recursive: true, force: true });
        if (path.basename(path.dirname(stageDir)) === LIBRARY_FALLBACK_STAGE_DIR) {
          try {
            fs.rmdirSync(path.dirname(stageDir));
          } catch {
            // another commit is staging there — it removes the dir
          }
        }
      }
    }
  }

  /**
   * Recovery sweep: remove `.tmp-` litter (files or stage dirs) from a
   * finalize target dir — what finalizers up to v0.4.4 left INSIDE the
   * series folder (crash leftovers are never referenced — the commit is
   * the only writer of the final name).
   */
  public sweepLeftovers(dir: string): number {
    let removed = 0;
    for (const name of finalizeLeftovers(dir)) {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }

  /** Remove every stage dir under this finalizer's stage root (boot: nothing is in flight). */
  public sweepStaging(): number {
    let removed = 0;
    for (const root of [this.stagingRoot, path.join(this.options.libraryRoot, LIBRARY_FALLBACK_STAGE_DIR)]) {
      let names: string[];
      try {
        names = fs.readdirSync(root);
      } catch {
        continue;
      }
      for (const name of names) {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
        removed += 1;
      }
    }
    return removed;
  }
}

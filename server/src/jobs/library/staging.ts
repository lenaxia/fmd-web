/**
 * Download staging — every byte the app writes BEFORE a chapter is final
 * lives under `<dataDir>/staging/`, OUTSIDE the library scan surface
 * (NORTHSTAR §2/§3 "temp-stage outside the scan surface; no dotfiles or
 * residue in the tree"; TLA+ LibraryLayout FIX_STAGE_OUTSIDE):
 *
 *   staging/work/<key>/      one chapter's images + resume markers + the
 *                            packed archive (the download runner's work
 *                            dir). `<key>` = sha256(module, manga url,
 *                            chapter link) — collision-free by
 *                            construction (validated NEW-1: the old
 *                            `downloads/<module>/<title tail>/<link tail>`
 *                            key let two series share a work dir, and the
 *                            second was packed from the first one's
 *                            images without a single request).
 *   staging/finalize/<tok>/  the finalizer's per-commit stage (finalize.ts).
 *
 * Lifecycle (validated NEW-2: work dirs were never removed):
 *   - a chapter's work dir is removed once its file is committed AND
 *     recorded and the last in-process holder lets go
 *     ({@link workDirLeases}, used by the lane);
 *   - a failed/cancelled chapter keeps its work dir (resume markers —
 *     "files on disk are the truth" for the next attempt) while a job
 *     row can still resume from it; once the row is deleted or pruned by
 *     retention, {@link WorkDirSweeper} removes it (no restart needed);
 *   - at boot, before any lane runs, {@link recoverLibraryStaging}
 *     removes every finalize stage (no finalize survives a restart),
 *     every work dir no live job row still needs, the legacy
 *     `downloads/` work dirs (never read again: their key changed), and
 *     the `.tmp-` residue older finalizers left INSIDE series folders
 *     (validated F4/F5).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MARKERS_FILE } from '../download/marker-store.js';
import type { JobPayload } from '../queue/payloads.js';

/** `<dataDir>/staging` — the staging root (sibling of `<dataDir>/library`). */
export function stagingRoot(dataDir: string): string {
  return path.join(dataDir, 'staging');
}

/** `<dataDir>/staging/finalize` — the finalizer's stage root. */
export function finalizeStagingRoot(dataDir: string): string {
  return path.join(stagingRoot(dataDir), 'finalize');
}

/** `<dataDir>/staging/work` — per-chapter download work dirs. */
export function workStagingRoot(dataDir: string): string {
  return path.join(stagingRoot(dataDir), 'work');
}

/**
 * The collision-free work-dir key of one chapter: the chapter identity
 * (module, manga url, chapter link — NORTHSTAR §3) hashed, so no two
 * chapters of different series can ever share images.
 */
export function chapterWorkKey(moduleId: string, mangaUrl: string, chapterLink: string): string {
  return createHash('sha256').update(`${moduleId}\u0000${mangaUrl}\u0000${chapterLink}`).digest('hex').slice(0, 40);
}

/** The work dir of one chapter (`<dataDir>/staging/work/<key>`). */
export function chapterWorkDir(dataDir: string, moduleId: string, mangaUrl: string, chapterLink: string): string {
  return path.join(workStagingRoot(dataDir), chapterWorkKey(moduleId, mangaUrl, chapterLink));
}

/**
 * Remove a completed chapter's work dir (images, markers, packed
 * archive). Best effort: a failure is reported, never thrown — the
 * chapter is already final, and the boot sweep retries the removal.
 */
export function removeChapterWorkDir(workDir: string): string | undefined {
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
    return undefined;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One handler's hold on a chapter work dir (see {@link WorkDirLeases}). */
export interface WorkDirLease {
  /** The chapter is final and recorded: the work dir is spent. */
  complete(): void;
  /**
   * Drop the hold; the LAST holder of a completed work dir removes it.
   * Returns the removal error (undefined = removed or still needed).
   */
  release(): string | undefined;
}

/**
 * In-process holders per work dir. Two jobs of the SAME chapter (a
 * double-submit, a retry-all racing a live row) legitimately share one
 * work dir — the same images; removing it under the other holder made
 * that one's pack vanish mid-finalize. Removal waits for the last one.
 */
export class WorkDirLeases {
  private readonly holders = new Map<string, { count: number; complete: boolean }>();

  public acquire(workDir: string): WorkDirLease {
    const entry = this.holders.get(workDir) ?? { count: 0, complete: false };
    entry.count += 1;
    this.holders.set(workDir, entry);
    let released = false;
    return {
      complete: (): void => {
        entry.complete = true;
      },
      release: (): string | undefined => {
        if (released) {
          return undefined;
        }
        released = true;
        entry.count -= 1;
        if (entry.count > 0) {
          return undefined;
        }
        this.holders.delete(workDir);
        return entry.complete ? removeChapterWorkDir(workDir) : undefined;
      },
    };
  }

  /** Whether an in-process handler still holds this work dir. */
  public held(workDir: string): boolean {
    return this.holders.has(workDir);
  }
}

/** The process-wide lease table the download lane uses. */
export const workDirLeases = new WorkDirLeases();

/** The job-row view the boot sweep needs (a QueueJob satisfies it). */
export interface StagingJobView {
  readonly state: string;
  readonly payload: JobPayload;
}

/**
 * Work keys a job row may still resume from: every non-`done` download
 * row (queued/running/retry are live; failed/cancelled are resumable by
 * retry/resume until retention prunes them).
 */
export function liveWorkKeys(jobs: readonly StagingJobView[]): Set<string> {
  const keys = new Set<string>();
  for (const job of jobs) {
    const { payload } = job;
    if (job.state === 'done' || payload.type !== 'download') {
      continue;
    }
    keys.add(chapterWorkKey(payload.moduleId, payload.mangaUrl, payload.chapterLink));
  }
  return keys;
}

/**
 * Remove every work dir no job row can resume from and no in-process
 * handler holds. Synchronous end to end: the row list, the lease check
 * and the removal see one consistent moment (a handler acquires its
 * lease synchronously when it starts, and a row exists before that).
 * Returns how many dirs were removed.
 */
export function sweepUnneededWorkDirs(deps: {
  readonly dataDir: string;
  readonly keepWorkKeys: ReadonlySet<string>;
  readonly leases?: WorkDirLeases;
  readonly log?: (message: string) => void;
}): number {
  const workRoot = workStagingRoot(deps.dataDir);
  let removed = 0;
  for (const entry of listDir(workRoot)) {
    const dir = path.join(workRoot, entry.name);
    if (deps.keepWorkKeys.has(entry.name) || deps.leases?.held(dir) === true) {
      continue;
    }
    if (removeAll(dir, deps.log)) {
      removed += 1;
    }
  }
  return removed;
}

/**
 * The running server's work-dir sweep (validated NEW-3 re-check, story
 * 57). Without it only the boot sweep removed the work dir of a row
 * that was deleted or pruned by retention, so a long-running server
 * kept every such chapter's images until the next restart — and a row
 * pruned at boot (the first prune runs after the boot sweep) until the
 * restart after that. `schedule()` coalesces bursts (a bulk delete) into
 * one sweep on the next macrotask.
 */
export class WorkDirSweeper {
  private pending: NodeJS.Immediate | undefined;

  constructor(
    private readonly deps: {
      readonly dataDir: string;
      /** The download rows (every state); throws once the queue is closed. */
      readonly rows: () => readonly StagingJobView[];
      readonly leases: WorkDirLeases;
      readonly log?: (message: string) => void;
    },
  ) {}

  public schedule(): void {
    if (this.pending !== undefined) {
      return;
    }
    this.pending = setImmediate((): void => {
      this.pending = undefined;
      this.runNow();
    });
    this.pending.unref();
  }

  public runNow(): number {
    let keepWorkKeys: Set<string>;
    try {
      keepWorkKeys = liveWorkKeys(this.deps.rows());
    } catch {
      return 0; // queue closed (shutdown) — the boot sweep owns it
    }
    const removed = sweepUnneededWorkDirs({
      dataDir: this.deps.dataDir,
      keepWorkKeys,
      leases: this.deps.leases,
      ...(this.deps.log !== undefined ? { log: this.deps.log } : {}),
    });
    if (removed > 0) {
      this.deps.log?.(`[library-staging] removed ${String(removed)} work dir(s) no job row needs`);
    }
    return removed;
  }

  public dispose(): void {
    if (this.pending !== undefined) {
      clearImmediate(this.pending);
      this.pending = undefined;
    }
  }
}

/** The exact litter names `LibraryFinalizer` (≤ v0.4.4) wrote inside series folders. */
const LEGACY_FINALIZE_LITTER = /^\.tmp-\d+-[0-9a-f]{16}-/u;

/** Root-level fallback stage dir (staging root on another filesystem). */
export const LIBRARY_FALLBACK_STAGE_DIR = '.fmd-staging';

export interface StagingRecoverySummary {
  /** Finalize stage dirs removed (dead process's in-flight commits). */
  readonly finalizeStages: number;
  /** Work dirs removed because no live job row needs them. */
  readonly workDirs: number;
  /** Legacy `downloads/<module>/<title>/<chapter>` work dirs removed. */
  readonly legacyWorkDirs: number;
  /** `.tmp-` finalize litter removed from inside the library tree. */
  readonly libraryResidue: number;
  /** Series folders removed because they held ONLY that litter. */
  readonly residueFolders: number;
}

export interface StagingRecoveryDeps {
  readonly dataDir: string;
  readonly libraryRoot: string;
  /** Work keys still needed (see {@link liveWorkKeys}). */
  readonly keepWorkKeys: ReadonlySet<string>;
  readonly log?: (message: string) => void;
}

function listDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function removeAll(target: string, log: ((message: string) => void) | undefined): boolean {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch (error: unknown) {
    log?.(`[library-staging] could not remove ${target}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Sweep `.tmp-` finalize litter out of one library directory. When the
 * directory held NOTHING but that litter it is removed too: the app
 * created it for a commit that never happened (validated F4 — the empty
 * folder read as an unattributed claim and pushed the retry to
 * `<manga> [<own module>]`). A directory with anything else in it stays.
 */
function sweepLitter(dir: string, log: ((message: string) => void) | undefined): { removed: number; folder: boolean } {
  const entries = listDir(dir);
  const litter = entries.filter((entry): boolean => LEGACY_FINALIZE_LITTER.test(entry.name));
  let removed = 0;
  for (const entry of litter) {
    if (removeAll(path.join(dir, entry.name), log)) {
      removed += 1;
    }
  }
  let folder = false;
  if (removed > 0 && removed === entries.length) {
    try {
      fs.rmdirSync(dir);
      folder = true;
    } catch {
      // something appeared meanwhile — keep the folder
    }
  }
  return { removed, folder };
}

/** A legacy work dir: holds the resume markers and only plain files. */
function isLegacyWorkDir(dir: string): boolean {
  const entries = listDir(dir);
  return entries.some((entry): boolean => entry.name === MARKERS_FILE) && entries.every((entry): boolean => entry.isFile());
}

/**
 * Boot-time recovery (runs before the download lane starts, so no
 * finalize or download is in flight). Never touches a file the library
 * ledger records, an operator file, or any directory it did not create:
 * every removal is either under `<dataDir>/staging/`, the
 * `<library>/.fmd-staging` fallback, an exact legacy finalizer litter
 * name, or a legacy work dir recognised by its markers file.
 */
export function recoverLibraryStaging(deps: StagingRecoveryDeps): StagingRecoverySummary {
  const { dataDir, libraryRoot, keepWorkKeys, log } = deps;
  let finalizeStages = 0;
  let legacyWorkDirs = 0;
  let libraryResidue = 0;
  let residueFolders = 0;

  for (const root of [finalizeStagingRoot(dataDir), path.join(libraryRoot, LIBRARY_FALLBACK_STAGE_DIR)]) {
    for (const entry of listDir(root)) {
      if (removeAll(path.join(root, entry.name), log)) {
        finalizeStages += 1;
      }
    }
  }
  try {
    fs.rmdirSync(path.join(libraryRoot, LIBRARY_FALLBACK_STAGE_DIR));
  } catch {
    // absent (the usual case) or not empty
  }

  const workDirs = sweepUnneededWorkDirs({ dataDir, keepWorkKeys, ...(log !== undefined ? { log } : {}) });

  // Legacy work dirs: downloads/<module>/<title>/<chapter>/ (≤ v0.4.4).
  const legacyRoot = path.join(dataDir, 'downloads');
  for (const moduleEntry of listDir(legacyRoot)) {
    if (!moduleEntry.isDirectory()) {
      continue;
    }
    const moduleDir = path.join(legacyRoot, moduleEntry.name);
    for (const titleEntry of listDir(moduleDir)) {
      if (!titleEntry.isDirectory()) {
        continue;
      }
      const titleDir = path.join(moduleDir, titleEntry.name);
      let emptied = false;
      for (const chapterEntry of listDir(titleDir)) {
        const chapterDir = path.join(titleDir, chapterEntry.name);
        if (chapterEntry.isDirectory() && isLegacyWorkDir(chapterDir) && removeAll(chapterDir, log)) {
          legacyWorkDirs += 1;
          emptied = true;
        }
      }
      if (emptied) {
        try {
          fs.rmdirSync(titleDir);
        } catch {
          // still holds something we did not recognise — keep it
        }
      }
    }
    try {
      fs.rmdirSync(moduleDir);
    } catch {
      // not empty — keep it
    }
  }
  try {
    fs.rmdirSync(legacyRoot);
  } catch {
    // absent or not empty
  }

  // Legacy finalize litter inside the library: `<series>/.tmp-*` (flat
  // layout) and `<module>/<manga>/.tmp-*` (the pre-flat layout).
  for (const top of listDir(libraryRoot)) {
    if (!top.isDirectory() || top.name.startsWith('.')) {
      continue;
    }
    const topDir = path.join(libraryRoot, top.name);
    for (const nested of listDir(topDir)) {
      if (nested.isDirectory() && !nested.name.startsWith('.')) {
        const swept = sweepLitter(path.join(topDir, nested.name), log);
        libraryResidue += swept.removed;
        residueFolders += swept.folder ? 1 : 0;
      }
    }
    const swept = sweepLitter(topDir, log);
    libraryResidue += swept.removed;
    residueFolders += swept.folder ? 1 : 0;
  }

  const summary: StagingRecoverySummary = { finalizeStages, workDirs, legacyWorkDirs, libraryResidue, residueFolders };
  if (finalizeStages + workDirs + legacyWorkDirs + libraryResidue + residueFolders > 0) {
    log?.(
      `[library-staging] boot recovery: finalizeStages=${String(finalizeStages)} workDirs=${String(workDirs)} ` +
        `legacyWorkDirs=${String(legacyWorkDirs)} libraryResidue=${String(libraryResidue)} ` +
        `residueFolders=${String(residueFolders)}`,
    );
  }
  return summary;
}

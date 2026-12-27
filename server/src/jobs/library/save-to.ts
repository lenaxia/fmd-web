/**
 * Save-to containment (DESIGN-NORTHSTAR §3: "realpath clamp on every path
 * that reaches the disk from stored state — a path resolving outside the
 * library root never serves, walks, or lists").
 *
 * A save-to (FMD2 edSaveTo, the per-favorite or per-job output folder) is
 * a path RELATIVE to the library root. Two layers enforce that:
 *
 * 1. Write time (`saveToProblem`, lexical, root-independent): the API
 *    rejects an absolute value (POSIX `/…`, a Windows drive `C:\…` or
 *    UNC `\\…`), a NUL byte, and any value whose `..` segments climb out
 *    of the root. Both `/` and `\` count as separators here, so a value
 *    that would escape on either platform is refused.
 * 2. Use time (`resolveSaveToDir`, realpath): the resolved folder's
 *    nearest EXISTING ancestor is realpath'd (symlinks followed) and must
 *    stay inside `realpath(libraryRoot)`. That catches a symlink inside
 *    the library pointing outside, and any stored value written before
 *    the API check existed. A violation throws {@link SaveToEscapeError};
 *    nothing is ever rewritten silently.
 *
 * An absolute path INSIDE the root is still refused at write time (the
 * value is defined as relative; relative values are portable across
 * data-dir moves).
 */
import { existsSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

/** Thrown when a save-to folder would land outside the library root. */
export class SaveToEscapeError extends Error {
  public constructor(
    public readonly saveTo: string,
    reason: string,
  ) {
    super(`save-to "${saveTo}" refused: ${reason}`);
    this.name = 'SaveToEscapeError';
  }
}

/**
 * Why a save-to value is not acceptable as written, or undefined when it
 * is. '' (= default layout) is acceptable.
 */
export function saveToProblem(saveTo: string): string | undefined {
  if (saveTo === '') {
    return undefined;
  }
  if (saveTo.includes('\0')) {
    return 'contains a NUL byte';
  }
  if (path.posix.isAbsolute(saveTo) || path.win32.isAbsolute(saveTo) || /^[A-Za-z]:/.test(saveTo)) {
    return 'must be a path relative to the library root, not an absolute path';
  }
  let depth = 0;
  for (const segment of saveTo.split(/[\\/]/)) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) {
        return 'resolves outside the library root';
      }
    } else {
      depth += 1;
    }
  }
  return undefined;
}

/** Shared zod refinement message (API schemas). */
export const SAVE_TO_RULE =
  'a folder RELATIVE to the library root that stays inside it (no absolute path, no escaping "..")';

/** realpath of `p`'s nearest existing ancestor + the not-yet-existing tail. */
function realpathOfExistingPrefix(p: string): string {
  let existing = p;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      break;
    }
    tail.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync(existing), ...tail);
}

function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The directory a save-to resolves to, clamped under the library root
 * (both checks above). Throws {@link SaveToEscapeError} otherwise.
 */
export function resolveSaveToDir(libraryRoot: string, saveTo: string): string {
  const problem = saveToProblem(saveTo);
  if (problem !== undefined) {
    throw new SaveToEscapeError(saveTo, problem);
  }
  const root = path.resolve(libraryRoot);
  const dir = path.resolve(root, saveTo);
  if (!isWithin(root, dir)) {
    throw new SaveToEscapeError(saveTo, 'resolves outside the library root');
  }
  if (!isWithin(realpathOfExistingPrefix(root), realpathOfExistingPrefix(dir))) {
    throw new SaveToEscapeError(saveTo, 'resolves outside the library root through a symlink');
  }
  return dir;
}

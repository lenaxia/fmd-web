/**
 * Library layout — the owner-approved flat series convention
 * (`library/<manga>/<chapter>.<ext>`, DESIGN §7.1 as re-ruled by the
 * library-layout story): the module is NOT a path segment; hundreds of
 * per-site folders were hostile to browsing by series. Duplicates
 * (the same series followed from two sites — e.g. different
 * scanlation groups) get a module suffix on the FOLDER name, never a
 * module tree:
 *
 *   first writer    → `<libraryRoot>/<sanitized manga>/`
 *   different site  → `<libraryRoot>/<sanitized manga> [<module>]/`
 *
 * FIRST WRITER KEEPS THE CLEAN NAME — no retroactive renames, ever.
 * The effective folder is COMPUTED ONCE at the title's first download
 * and PERSISTED (the favorite's `library_folder` column — the same
 * additive-column seam the edSaveTo override rides — plus every
 * recorded ledger row's path/manga columns); it is never recomputed:
 * adding/deleting other favorites must never re-point an existing
 * folder. A same-name-different-actual-series across sites follows
 * the identical rule (accepted).
 *
 * `saveTo` (FMD2 edSaveTo) precedence is unchanged: when present it
 * REPLACES the computed `<libraryRoot>/<manga>` prefix entirely and no
 * effective folder is computed or persisted for that download.
 *
 * [library-integrity] (TLA+ LibraryLayout FIX_CLAIM): the series
 * identity is (module, canonical url) — NORTHSTAR §3 — so a folder is
 * claimed per SERIES, not per module: two different series never share
 * a folder, whether they come from two sites (the `[<module>]` suffix)
 * or from one site (the `(<n>)` ordinal after it). The clean name is
 * the WHOLE sanitized title ({@link seriesFolderName}), never a URL
 * tail of it.
 */
import { sanitizeFileName, truncateKeepTail, urlSegment } from './filenames.js';

/** Path-component cap shared with the finalizer (safeComponent). */
const COMPONENT_MAX = 255;

/**
 * Byte cap for the clean series name: NAME_MAX is 255 BYTES on ext4/xfs/
 * btrfs, and a duplicate suffix (` [<32-hex module>] (<n>)`, ≤ 41 bytes)
 * must still fit after it.
 */
const SERIES_NAME_MAX_BYTES = 200;

/** Keep the HEAD of `name` within `maxBytes` UTF-8 bytes (code-point safe). */
function truncateHeadUtf8(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) {
    return name;
  }
  let out = '';
  let bytes = 0;
  for (const ch of name) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) {
      break;
    }
    out += ch;
    bytes += size;
  }
  return out.replace(/[\s.]+$/u, '');
}

/**
 * The clean series folder name for a title — FMD2 parity: the manga
 * folder is `CustomRename('%MANGA%', …, title)` (frmMain.pas:2812-2821,
 * DEFAULT_MANGA_CUSTOMRENAME = '%MANGA%' FMDOptions.pas:24), i.e. the
 * WHOLE title through RemoveSymbols (uBaseUnit.pas:1804-1813) — so
 * "Ranma 1/2" → "Ranma 12" and "Fate/Zero" → "FateZero", never the
 * last `/`-segment ("2", "Zero"). Two fmd-web additions keep the tree
 * scanner-safe: leading dots are dropped (a ".hack//Sign" folder would
 * be a dotfile — NORTHSTAR §3 "no dotfiles in the tree") together with
 * trailing dots/spaces (unreadable on SMB/Windows shares), and the head
 * is kept within {@link SERIES_NAME_MAX_BYTES}. A title that sanitizes
 * away (or none at all) falls back to the URL tail (the pre-title
 * derivation).
 */
export function seriesFolderName(title: string | undefined, mangaUrl: string): string {
  const cleaned = sanitizeFileName(title ?? '')
    .replace(/^[.\s]+/u, '')
    .replace(/[.\s]+$/u, '');
  if (cleaned !== '') {
    return truncateHeadUtf8(cleaned, SERIES_NAME_MAX_BYTES);
  }
  const fromUrl = urlSegment(mangaUrl, 'manga').replace(/^\.+/u, '');
  return fromUrl === '' ? 'manga' : fromUrl;
}

/**
 * The PRE-FIX series segment (`urlSegment(title ?? url)`) — only used to
 * find legacy (pre-provenance) ledger rows a title already wrote under
 * it. Never a fresh folder name.
 */
export function legacySeriesSegment(title: string | undefined, mangaUrl: string): string {
  return urlSegment(title ?? mangaUrl, 'manga');
}

/**
 * The folder-name ladder a NEW series walks (first free wins, layout
 * rule 2 + FIX_CLAIM "further suffixes are tried in turn"): the clean
 * name, the duplicate form `<clean> [<module>]`, then `<clean>
 * [<module>] (2)`, `(3)`, … for further series of the same title. The
 * suffix appears ONLY on a real collision (NORTHSTAR §2).
 */
export function* seriesFolderCandidates(clean: string, moduleId: string, max = 99): Generator<string> {
  const base = safeFolderComponent(clean);
  yield base;
  const suffixed = suffixedMangaFolder(base, moduleId);
  if (suffixed !== base) {
    yield suffixed;
  }
  for (let n = 2; n <= max; n += 1) {
    yield safeFolderComponent(`${suffixed} (${String(n)})`);
  }
}

/** Sanitize + tail-truncate one layout folder component (non-empty). */
export function safeFolderComponent(component: string): string {
  const sanitized = sanitizeFileName(component);
  if (sanitized === '') {
    throw new Error(`library folder component is empty after sanitization: ${JSON.stringify(component)}`);
  }
  return truncateKeepTail(sanitized, COMPONENT_MAX);
}

/**
 * The duplicate-collision folder form `<manga> [<module>]` — both parts
 * sanitized, the WHOLE component tail-truncated so the suffix (the
 * discriminating tail) always survives the cap.
 */
export function suffixedMangaFolder(mangaFolder: string, moduleId: string): string {
  const suffix = sanitizeFileName(moduleId);
  const combined = suffix === '' ? mangaFolder : `${mangaFolder} [${suffix}]`;
  return safeFolderComponent(combined);
}

/**
 * The foreign-claim decision (rule 2): does the clean folder name
 * belong to a DIFFERENT module?
 *
 * `claimants` are the distinct sanitized module segments recorded (in
 * the ledger) under the clean folder; `diskClaim` is the folder's
 * on-disk existence — a folder present with NO ledger claimant is an
 * UNKNOWN claim (conservative: the newcomer suffixes rather than
 * merges into a tree it cannot attribute).
 */
export function isForeignClaim(
  claimants: readonly string[],
  ownModuleSegment: string,
  diskClaim: boolean,
): boolean {
  if (claimants.length === 0) {
    // Unattributed folder on disk: claimed by an unknown writer.
    return diskClaim;
  }
  return claimants.some((claimant): boolean => claimant !== ownModuleSegment);
}

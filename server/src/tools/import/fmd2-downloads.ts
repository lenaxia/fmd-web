import Database from 'better-sqlite3';
import { asciiLowerCase, downloadedChaptersKey, hasChapter, linesToText, splitTextLines } from '../../jobs/library/merge.js';
import { absoluteMangaUrl, storedChapterLink } from '../../jobs/links.js';

/**
 * fmd2-downloads — the FMD2 `downloadedchapters.db` → downloaded_chapters
 * import (D4, one-shot migration). The source schema is FMD2's
 * `TDownloadedChaptersDB` (DownloadedChaptersDB.pas:44-50):
 *   CREATE TABLE "downloadedchapters" (
 *     "id" VARCHAR(3000) NOT NULL PRIMARY KEY,
 *     "chapters" TEXT)
 * where `id = LowerCase(ModuleID+Link)` (:55, :78) and `chapters` the
 * merged case-insensitive list text. fmd-web keys its ledger the same
 * way, but on the forms it stores (jobs/links.ts): the manga URL
 * ABSOLUTE and chapter links HOST-RELATIVE. FMD2 keeps most manga links
 * host-relative, so a row is mapped (`mapFmd2LedgerRows`, the ONE
 * mapping the CLI and the web import share) before it is written:
 * the 32-hex module id is split off, the link joined against the
 * module's RootURL, every chapter line reduced by RemoveHostFromURL.
 *
 * Idempotency: each row lands through the store's SetChapters semantics
 * (merge-or-insert, DownloadedChaptersDB.pas:62-90) — a re-run merges
 * the same lines (dupIgnore) and the row count never grows.
 */

/** Import format failure — the CLI reports it and exits nonzero. */
export class ImportSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportSourceError';
  }
}

/** One source row (id already LowerCase(ModuleID+Link)). */
export interface DownloadedSourceRow {
  readonly key: string;
  readonly chapters: string;
}

/** Read the FMD2 downloadedchapters.db (read-only, must exist). */
export function readFmd2DownloadedDb(path: string): DownloadedSourceRow[] {
  let db: Database.Database;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
  } catch (err: unknown) {
    throw new ImportSourceError(
      `cannot open downloadedchapters.db at ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    const table = (
      db.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'downloadedchapters'`,
      ).all() as { name: string }[]
    ).at(0);
    if (table === undefined) {
      throw new ImportSourceError(`${path} has no "downloadedchapters" table (not an FMD2 downloadedchapters.db?)`);
    }
    const rows = db
      .prepare(`SELECT "id" AS id, "chapters" AS chapters FROM "downloadedchapters"`)
      .all() as { id: unknown; chapters: unknown }[];
    const out: DownloadedSourceRow[] = [];
    for (const row of rows) {
      if (typeof row.id !== 'string' || row.id === '') {
        continue; // a keyless row cannot map onto the §9 key — skipped
      }
      out.push({ key: asciiLowerCase(row.id), chapters: typeof row.chapters === 'string' ? row.chapters : '' });
    }
    return out;
  } finally {
    db.close();
  }
}

/** Where a module stands on this server (RootURL '' = no host to join). */
export interface LedgerModule {
  readonly id: string;
  readonly rootURL: string;
}

/** One row the mapping could not place, with the reason (report surface). */
export interface LedgerRowSkip {
  readonly source: string;
  readonly reason: string;
}

export interface LedgerRowMapping {
  /** Rows on fmd-web's key: LowerCase(module id + absolute manga URL). */
  readonly rows: DownloadedSourceRow[];
  /** Rows mapped through `known` (a favorite of the same upload). */
  readonly matched: number;
  readonly skipped: LedgerRowSkip[];
}

const HEX32 = /^[0-9a-f]{32}$/u;

/**
 * Map FMD2 ledger rows onto the fmd-web ledger key. `moduleOf` resolves
 * an installed module by id (undefined = not installed). `known` maps a
 * row id to an already-resolved (module, absolute URL) — the web import
 * passes its favorites, whose module may have been matched by a legacy
 * website name. Anything else is split into the 32-hex module id and
 * the link; FMD2 lowercased the id, and the fmd-web key is lowercase
 * too, so the lost case never matters.
 */
export function mapFmd2LedgerRows(
  source: readonly DownloadedSourceRow[],
  moduleOf: (moduleId: string) => LedgerModule | undefined,
  known?: (key: string) => { readonly moduleId: string; readonly url: string } | undefined,
): LedgerRowMapping {
  const rows: DownloadedSourceRow[] = [];
  const skipped: LedgerRowSkip[] = [];
  let matched = 0;
  for (const row of source) {
    // FPC LowerCase is ASCII-only: 'É' stays 'É' in FMD2's id, so the
    // join below percent-encodes the original letter, as the app does.
    const id = asciiLowerCase(row.key);
    const label = `downloadedchapters.db ${row.key}`;
    const chapters = linesToText(
      splitTextLines(row.chapters)
        .filter((line): boolean => line !== '')
        .map((line): string => storedChapterLink(line)),
    );
    const favorite = known?.(id);
    if (favorite !== undefined) {
      matched += 1;
      rows.push({ key: downloadedChaptersKey(favorite.moduleId, favorite.url), chapters });
      continue;
    }
    const moduleRef = id.slice(0, 32);
    const link = id.slice(32);
    if (!HEX32.test(moduleRef) || link === '') {
      skipped.push({ source: label, reason: 'no catalog module id in the row key (legacy website-name key)' });
      continue;
    }
    const module = moduleOf(moduleRef);
    if (/^https?:\/\//iu.test(link)) {
      // An absolute link needs no RootURL: the key is complete as is,
      // installed or not (a site installed later finds its history).
      rows.push({ key: downloadedChaptersKey(module?.id ?? moduleRef, link), chapters });
      continue;
    }
    if (module === undefined) {
      skipped.push({ source: label, reason: 'site not installed (unknown catalog id) — a host-relative link needs its root URL' });
      continue;
    }
    const url = absoluteMangaUrl(module.rootURL, link);
    if (!/^https?:\/\//iu.test(url)) {
      skipped.push({ source: label, reason: 'host-relative link and the site has no root URL to join it to' });
      continue;
    }
    rows.push({ key: downloadedChaptersKey(module.id, url), chapters });
  }
  return { rows, matched, skipped };
}

/** The import write seam — `SqliteLibraryStore.setDownloadedChapters`
 * satisfies it structurally (the CLI passes `('', key)`; the store
 * recomputes `LowerCase('' + key)` = the identical FMD2 key). */
export interface DownloadImportTarget {
  setDownloadedChapters(moduleId: string, link: string, chapters: string): void;
  getDownloadedChapters(moduleId: string, link: string): string;
}

export interface ImportDownloadsSummary {
  /** Rows in the source db. */
  readonly total: number;
  /** Rows written (merge-or-insert). */
  readonly imported: number;
  /** Rows whose chapter list already contained every line (no-op merge). */
  readonly unchanged: number;
}

/**
 * Import source rows through the target's SetChapters semantics. An empty
 * `chapters` text mirrors FMD2's SetChapters('') no-op (:65). Idempotent:
 * re-running imports the same rows — every merge is a dupIgnore union, so
 * row counts and lists stay stable (the `unchanged` count captures that).
 */
export function importFmd2Downloads(
  rows: readonly DownloadedSourceRow[],
  target: DownloadImportTarget,
): ImportDownloadsSummary {
  let imported = 0;
  let unchanged = 0;
  for (const row of rows) {
    const stored = target.getDownloadedChapters('', row.key);
    if (row.chapters === '') {
      unchanged += 1; // SetChapters('') exits — nothing to write (:65)
      continue;
    }
    // Already fully present? then the merge changes nothing (re-run).
    const lines = row.chapters.length > 0;
    const allPresent = lines && everyLinePresent(stored, row.chapters);
    target.setDownloadedChapters('', row.key, row.chapters);
    if (allPresent) {
      unchanged += 1;
    } else {
      imported += 1;
    }
  }
  return { total: rows.length, imported, unchanged };
}

/** Every source line already stored (case-insensitive, dupIgnore union). */
function everyLinePresent(stored: string, chapters: string): boolean {
  for (const line of chapters.split(/\r\n|\r|\n/)) {
    if (line === '') {
      continue;
    }
    if (!hasChapter(stored, line)) {
      return false;
    }
  }
  return true;
}

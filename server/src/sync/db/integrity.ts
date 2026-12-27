/**
 * Catalog file integrity (DESIGN.md §6.3 "atomic install, never partial"
 * — extended to "never INVALID"): the probe every catalog passes before
 * it may replace the installed copy, and the check that decides whether
 * an installed copy can be trusted (and its batch ETag with it).
 *
 * The atomic rename only guarantees one writer lands a complete file; it
 * says nothing about the payload. A zero-byte or garbage db from upstream
 * (or a truncated 7z output) used to replace a good catalog, and the ETag
 * recorded with it made every later re-sync a 304 — no in-product repair
 * (TLA SyncInstall F8 + NEW-1). The probe below is what closes that.
 */
import * as fs from 'node:fs';
import Database from 'better-sqlite3';

/** SQLite 3 file header (https://sqlite.org/fileformat.html §1.3). */
const SQLITE_HEADER: Buffer = Buffer.from('SQLite format 3\0', 'latin1');

/** The FMD2-DB catalog shape (`DBDataProcess.pas:137-153`): the read
 * side's PAGE_SQL selects exactly these columns from `masterlist`. */
const MASTERLIST_PROBE_SQL =
  'SELECT "link","title","alttitles","authors","artists","genres","status","summary","numchapter","jdn" FROM masterlist LIMIT 1';

export type CatalogIntegrityReason = 'missing' | 'empty' | 'not-sqlite' | 'corrupt' | 'schema';

/** Stable error prefix of an integrity failure (the `no-catalog:`
 * pattern): callers key on it, the REST/WS surface carries it verbatim. */
export const INVALID_CATALOG_ERROR_PREFIX = 'invalid-catalog:';

/** Typed refusal: the extracted catalog failed the probe, the previous
 * installed copy (if any) was kept. */
export class CatalogIntegrityError extends Error {
  constructor(
    readonly reason: CatalogIntegrityReason,
    detail: string,
  ) {
    super(`${INVALID_CATALOG_ERROR_PREFIX} ${reason} — ${detail} (previous catalog kept)`);
    this.name = 'CatalogIntegrityError';
  }
}

export type CatalogProbe = { readonly ok: true } | { readonly ok: false; readonly reason: CatalogIntegrityReason; readonly detail: string };

export interface CatalogProbeOptions {
  /** Run `PRAGMA quick_check` (O(pages)) — the pre-install gate does;
   * the cheap installed-copy check before a conditional GET does not. */
  readonly deep: boolean;
}

/**
 * Probe one catalog file: non-empty, SQLite header, opens READ-ONLY
 * (§6.4 — never creates a journal), optional `quick_check`, and the
 * `masterlist` table answers the read side's column list.
 */
export function probeCatalogFile(file: string, options: CatalogProbeOptions): CatalogProbe {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { ok: false, reason: 'missing', detail: 'file does not exist' };
  }
  if (size === 0) {
    return { ok: false, reason: 'empty', detail: 'zero-byte database' };
  }
  const header: Buffer = Buffer.alloc(SQLITE_HEADER.length);
  const fd: number = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!header.equals(SQLITE_HEADER)) {
    return { ok: false, reason: 'not-sqlite', detail: `not a SQLite database (${String(size)} bytes)` };
  }
  let db: Database.Database | undefined;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    if (options.deep) {
      const rows = db.pragma('quick_check(1)') as { quick_check?: unknown }[];
      const verdict: unknown = rows[0]?.quick_check;
      if (verdict !== 'ok') {
        return { ok: false, reason: 'corrupt', detail: `quick_check: ${String(verdict)}` };
      }
    }
    try {
      db.prepare(MASTERLIST_PROBE_SQL).get();
    } catch (error: unknown) {
      return { ok: false, reason: 'schema', detail: `masterlist probe failed: ${errorMessage(error)}` };
    }
    return { ok: true };
  } catch (error: unknown) {
    return { ok: false, reason: 'corrupt', detail: errorMessage(error) };
  } finally {
    db?.close();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

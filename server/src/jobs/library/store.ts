/**
 * Library store (DESIGN §7.1/§9) — the persistence + finalize facade a
 * download job completes through. `LibraryStore` is the exported
 * interface; `SqliteLibraryStore` is the app.db implementation.
 *
 * Dedupe parity — FMD2 `TDownloadedChaptersDB`
 * (DownloadedChaptersDB.pas): one row per `LowerCase(ModuleID+Link)`
 * (:55, :78) holding the chapter list; an existing row merges
 * case-insensitively (`MergeCaseInsensitive([stored, value])`, :73),
 * a new row stores the value AS-IS (:78-79), an empty value is a
 * no-op (:65); delete by the same key (:154-168). Table `§9`:
 * `downloaded_chapters(id PK, chapters TEXT, updated_at)`.
 *
 * Dual-write contract (§7.2, uFavoritesManager.pas:1131-1133): on
 * chapter completion BOTH sides update —
 *   - global: `DownloadedChapters.Chapters[ModuleID, Link] :=
 *     chapterLinks.Text` (SetChapters merge semantics, :1133);
 *   - favorite-side (only when the favorite exists):
 *     `downloadedChapterList := MergeCaseInsensitive([stored,
 *     chapterLinks.Text])` (:1131).
 * fmd-web runs both writes in ONE SQLite transaction — the dual-write
 * is atomic (stronger than FMD2's two independent writes; the file
 * finalize precedes the ledger write so the ledger never cites a
 * missing artifact).
 */
import { existsSync, lstatSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { downloadedChaptersKey, linesToText, mergeCaseInsensitive } from './merge.js';
import { sanitizeFileName } from './filenames.js';
import { legacySeriesSegment, seriesFolderCandidates } from './layout.js';
import { isUnderRoot, lexicalRelFromRoot, rootAnchor } from '../../fs-walk.js';
import { hostRelativeMangaUrl } from '../links.js';
import type { LibraryLedgerRow } from './reconcile.js';
import type { FinalizeRequest, FinalizeResult } from './finalize.js';
import { LibraryFinalizer } from './finalize.js';
import { resolveSaveToDir } from './save-to.js';
import {
  fromStoredLibraryPath,
  migrateLibraryPathsToRelative,
  readPreviousLibraryRoots,
  toStoredLibraryPath,
  type LibraryPathMigrationSummary,
} from './portable-paths.js';

/** §9 `downloaded_chapters` — set/read/delete + key (TDownloadedChaptersDB parity). */
export interface DownloadedChaptersAccess {
  /** `Chapters[ModuleID, Link]` get — '' when the row is absent (:47-60). */
  getDownloadedChapters(moduleId: string, link: string): string;
  /** `Chapters[ModuleID, Link]` set — merge-or-insert, '' no-op (:62-90). */
  setDownloadedChapters(moduleId: string, link: string, chapters: string): void;
  /** `Delete(ModuleID, Link)` (:154-168). */
  deleteDownloadedChapters(moduleId: string, link: string): void;
}

/** §9 `favorite` row (Phase-4 favorites engine reads/writes through here). */
export interface FavoriteRow {
  readonly mangaKey: string;
  readonly moduleId: string;
  readonly url: string;
  readonly title?: string;
  readonly status?: string;
  readonly currentChapter?: number;
  readonly lastCheck?: number;
  /** §7.2 `DateLastUpdated` parity — stamped when new chapters appear. */
  readonly lastUpdated?: number;
  /** Auto-download eligible new chapters through the Phase-3 pipeline. */
  readonly autoDownload?: boolean;
  /** New-chapter count at the last check (Favorites page badge). */
  readonly newChapterCount?: number;
  /** Case-insensitive merged list (M2) — trailing-LF text or ''. */
  readonly downloadedChapterList?: string;
  /** Per-favorite download directory override ('' = default layout). */
  readonly saveTo?: string;
  /**
   * [library-layout] The effective library folder for the favorite's
   * chapters — the clean sanitized title, or the suffixed
   * `<manga> [<module>]` duplicate form. COMPUTED ONCE at the first
   * default-layout download and persisted (the same additive-column
   * seam saveTo rides); never recomputed — adding/deleting other
   * favorites must never re-point an existing folder. Absent while no
   * default-layout download has run (and forever for saveTo-only
   * favorites — an overridden prefix has no effective folder).
   */
  readonly libraryFolder?: string;
  /** Disabled favorites are skipped by the scheduler (FMD2 `Enabled`). */
  readonly enabled?: boolean;
  /** Creation stamp (FMD2 `DateAdded`, epoch ms). */
  readonly dateAdded?: number;
  /**
   * Covers live-defect: the §5.8 coverLink captured at the last
   * successful check — favorites rows render covers through the
   * same-origin proxy without a per-row GetInfo fan-out.
   */
  readonly coverLink?: string;
  /**
   * [upgrade-seed] A favorite carried over from a pre-0.5 data dir with
   * an EMPTY known-chapter list (0.4.x added favorites unseeded): its
   * next successful check stores the live chapter list as known instead
   * of diffing it (FMD2 seeds every add, uFavoritesManager.pas:1213-1232).
   * Set only by the one-time schema step; engine-owned (written through
   * {@link FavoriteCheckUpdate}, never by the whole-row upsert).
   */
  readonly knownSeedPending?: boolean;
  /**
   * [upgrade-seed] TLA+ FavoritesPipe F18: how many seed checks (with a
   * non-empty listing) this pending seed has had. Only set while
   * {@link knownSeedPending} holds (column `known_seed_checks`).
   */
  readonly knownSeedChecks?: number;
  /**
   * [check-failure] (lens L-02) The LAST check of this favorite failed:
   * when, why (the typed cause the info path set, when it set one) and
   * the error text. Cleared by the next successful check. Engine-owned
   * (written through {@link FavoriteCheckUpdate}, never by the whole-row
   * upsert), so a user edit neither clears nor fakes it.
   */
  readonly checkFailure?: FavoriteCheckFailure;
  /**
   * [transfer-seed] The sites this favorite was transferred AWAY from
   * (newest first, canonical absolute urls, capped) — a later transfer
   * still finds the chapters downloaded there (A → B → C keeps
   * "downloaded"). Engine-owned like {@link checkFailure}.
   */
  readonly priorSites?: readonly FavoritePriorSite[];
}

/** [transfer-seed] One site a favorite was transferred away from. */
export interface FavoritePriorSite {
  readonly moduleId: string;
  readonly url: string;
}

/** [check-failure] One failed favorites check, as stored. */
export interface FavoriteCheckFailure {
  /** Epoch ms of the failed check. */
  readonly at: number;
  /** The typed failure cause (JobFailureCause vocabulary), when known. */
  readonly cause?: string;
  /** The error text (capped). */
  readonly message: string;
}

/**
 * The columns a favorites check owns (TLA+ FavoritesPipe FixFreshRow):
 * written by an UPDATE that never re-creates a deleted row and never
 * touches the user-owned columns (title, autoDownload, saveTo, enabled).
 * Absent fields are left as stored.
 */
export interface FavoriteCheckUpdate {
  readonly status?: string;
  readonly currentChapter?: number;
  readonly lastCheck?: number;
  readonly lastUpdated?: number;
  readonly newChapterCount?: number;
  readonly coverLink?: string;
  /** Replace the stored list (the tag-100 transfer and upgrade-seed branches). */
  readonly downloadedChapterList?: string;
  /** [transfer-seed] Replace the prior-sites list (a transfer). */
  readonly priorSites?: readonly FavoritePriorSite[];
  /** [check-failure] Record a failed check, or `null` to clear it (a check succeeded). */
  readonly checkFailure?: FavoriteCheckFailure | null;
  /** [upgrade-seed] Set (transfer carry-over) or clear (seeded) the marker. */
  readonly knownSeedPending?: boolean;
  /**
   * [upgrade-seed] The seed-check count of a pending seed (F18).
   * Only written together with `knownSeedPending: true` (absent = 0);
   * ignored otherwise.
   */
  readonly knownSeedChecks?: number;
}

export interface ChapterCompletionRequest {
  readonly moduleId: string;
  /** The manga link — the global dedupe key component. */
  readonly url: string;
  /** The chapter links downloaded (post-§5.8 normalization). */
  readonly chapterLinks: readonly string[];
  /** Favorite row to dual-write when it exists (§7.2). */
  readonly mangaKey?: string;
}

export interface ChapterCompletionResult {
  /** LowerCase(ModuleID+Link) — the global row key. */
  readonly key: string;
  /** false when there was nothing to write (empty link list). */
  readonly globalUpdated: boolean;
  /** true when the favorite-side list was merged (favorite existed). */
  readonly favoriteUpdated: boolean;
}

/**
 * The library facade (§7.1/§9): dedupe ledger + dual-write completion +
 * atomic finalize + the listing/download rows. Implemented by
 * {@link SqliteLibraryStore}.
 */
export interface LibraryStore extends DownloadedChaptersAccess {
  /** Favorite-side stored list ('' when the favorite is absent). */
  getFavoriteDownloadedList(mangaKey: string): string;
  /** Favorites engine hook (Phase 4) — insert-or-replace a favorite. */
  upsertFavorite(favorite: FavoriteRow): void;
  /** One favorite by key (undefined when absent). */
  getFavorite(mangaKey: string): FavoriteRow | undefined;
  /** All favorites, insertion order (Favorites page listing). */
  listFavorites(): FavoriteRow[];
  /** Delete a favorite (its downloaded_chapters row is NOT touched). */
  deleteFavorite(mangaKey: string): void;
  /**
   * Persist a check's own columns onto an EXISTING favorite (UPDATE
   * only). Returns false when the row is gone (deleted mid-check).
   */
  recordFavoriteCheck(mangaKey: string, update: FavoriteCheckUpdate): boolean;
  /**
   * Merge links into an EXISTING favorite's stored downloaded list
   * (case-insensitive, UPDATE only — a no-op for an absent row).
   */
  mergeFavoriteDownloadedList(mangaKey: string, chapters: string): void;
  /**
   * The links this favorite already fed to the Home inbox — kept on the
   * favorite row, so the 30-day purge of acknowledged inbox rows never
   * makes them new again ('' when absent).
   */
  getFavoriteAnnouncedList(mangaKey: string): string;
  /** Merge links into an EXISTING favorite's announced list (UPDATE only). */
  mergeFavoriteAnnouncedList(mangaKey: string, chapters: string): void;
  /** §7.2 dual-write chapter completion (see module doc). */
  completeChapter(request: ChapterCompletionRequest): ChapterCompletionResult;
  /** §7.1 step 5 — atomic move into library/<manga>/ (see {@link LibraryFinalizeRequest}). */
  finalize(request: LibraryFinalizeRequest): FinalizeResult;
  /**
   * [library-layout] The effective folder for a series' next
   * default-layout download — COMPUTED ONCE and PERSISTED per series
   * (module, canonical url) in `library_series_folder` in the same
   * synchronous transaction (TLA+ LibraryLayout FIX_CLAIM): the
   * persisted claim; else (series that predate the claim table) the
   * favorite's `library_folder`, else the folder this series' own
   * recorded rows use; else the first FREE name of the
   * {@link seriesFolderCandidates} ladder. Free = no other series
   * claims it (claim table or favorite column), it is not on disk, and
   * no other series' ledger rows sit under it.
   */
  resolveMangaFolder(input: {
    readonly moduleId: string;
    readonly mangaUrl: string;
    /** The clean series folder name (layout.ts seriesFolderName). */
    readonly segment: string;
    /** The payload title — only to find pre-provenance legacy rows. */
    readonly title?: string;
  }): string;
  /** The persisted folder claim of a series (undefined = never resolved). */
  getSeriesFolder(moduleId: string, mangaUrl: string): string | undefined;
  /**
   * Every folder name recorded for ONE series (either url form): its
   * folder claims and the folder its favorite uses — the rescan's
   * same-series re-link scope (story 63, the split-series hand merge).
   */
  seriesFolderNames(moduleId: string, mangaUrl: string): string[];
  /**
   * [library-layout] Persist the effective folder onto a favorite row
   * (UPDATE-only — never creates a row; a no-op when the favorite is
   * absent or already records the value).
   */
  setFavoriteLibraryFolder(mangaKey: string, folder: string): void;
  /**
   * [library-layout] Distinct sanitized module segments with ledger
   * rows recorded under `dirAbs` (the claim check input for rule 2).
   */
  distinctModuleIdsUnderPath(dirAbs: string): string[];
  /**
   * [library-layout] One-transaction layout-migration persist: per row
   * the new path + effective folder, with fresh stat metadata
   * (bytes/mtime → verified 'downloaded') when the file was moved on
   * disk, path-only otherwise (the file was already gone — the row
   * keeps its missing posture at the new recorded location).
   */
  applyLayoutMigration(rows: readonly {
    id: number;
    path: string;
    manga: string;
    bytes?: number;
    mtimeMs?: number;
  }[]): void;
  /** Record a finalized artifact (insert-or-update by absolute path). */
  recordLibraryFile(entry: {
    moduleId: string;
    manga: string;
    fileName: string;
    path: string;
    bytes: number;
    createdAt?: number;
    /** Download-lane provenance (file-state story): the manga URL key. */
    mangaUrl?: string;
    /** Download-lane provenance (file-state story): the chapter link. */
    chapterLink?: string;
  }): LibraryFileRow;
  /** Listing rows newest-first, `beforeId` exclusive (keyset cursor). */
  listLibraryFiles(opts?: { limit?: number; beforeId?: number }): LibraryFileRow[];
  /**
   * Full ledger rows (path + provenance + verified stamps) newest-first
   * — the file-state service projection (reconcile + lazy verify).
   */
  listLibraryLedgerRows(opts?: { limit?: number; beforeId?: number }): LibraryLedgerRow[];
  /**
   * Ledger rows for ONE title: provenance-keyed rows (module + manga
   * url) plus legacy rows matching any of the sanitized segment
   * fallbacks (pre-provenance rows recorded only the layout segment).
   */
  listLibraryRowsForTitle(moduleId: string, url: string, legacySegments: readonly string[]): LibraryLedgerRow[];
  /** Every ledger row (rescan reconcile input), ascending id. */
  allLibraryLedgerRows(): LibraryLedgerRow[];
  /**
   * Persist a verification batch (lazy verify / rescan outcome): per
   * row the verdict, the stamp, and (when present on disk) fresh
   * bytes/mtime metadata. One transaction.
   */
  applyVerification(rows: readonly {
    id: number;
    at: number;
    state: 'downloaded' | 'missing';
    bytes?: number;
    mtimeMs?: number;
  }[]): void;
  /** Persist a rescan re-link: row re-points at the moved file. */
  relinkLibraryFile(id: number, path: string, bytes: number, verifiedAt: number, mtimeMs: number): void;
  /** One listing row (with its absolute path for the download route). */
  getLibraryFile(id: string): (LibraryFileRow & { readonly path: string }) | undefined;
  /**
   * Downloads parity (delete task + data): remove the artifact recorded
   * at `path` — the file on disk (when present) plus its `library_files`
   * row — only inside the CURRENT library root (realpath clamp);
   * otherwise nothing is touched and the outcome says why. A path
   * recorded before a restore to a new location resolves through the
   * confirmed previous root (portable-paths.ts).
   */
  deleteLibraryFileByPath(path: string): LibraryDeleteOutcome;
  /** app_settings kv read (undefined when the key is absent). */
  getSetting(key: string): string | undefined;
  /** app_settings kv write (insert-or-replace). */
  setSetting(key: string, value: string): void;
}

/**
 * A library delete's verdict: removed, or why nothing was touched —
 * `not_in_library` (no ledger row matches) / `outside_library_root`
 * (the row's file is not inside the current library root).
 */
export type LibraryDeleteOutcome =
  | { readonly deleted: true }
  | { readonly deleted: false; readonly reason: 'not_in_library' | 'outside_library_root' };

/** One §7.1 finalized artifact as the listing API projects it. */
export interface LibraryFileRow {
  readonly id: string;
  readonly moduleId: string;
  readonly manga: string;
  readonly fileName: string;
  readonly bytes: number;
  /** RFC 3339 UTC (ISO string of the stored epoch ms). */
  readonly createdAt: string;
}

/**
 * A finalize request from the download lane: `owner` names the series
 * (the ledger's sanitized module segment + manga url) so the store can
 * decide whether a file already at the target is that series' own
 * recorded artifact (swap it — a re-download) or anything else (refuse
 * — validated F7, TLA+ FIX_NO_REPLACE_UNTRACKED). Without an owner an
 * existing file is never replaced.
 */
export interface LibraryFinalizeRequest extends Omit<FinalizeRequest, 'replaceExisting'> {
  readonly owner?: { readonly moduleId: string; readonly mangaUrl: string };
}

export interface SqliteLibraryStoreOptions {
  readonly db: Database.Database;
  /** Library root for finalize; omit to disable finalize support. */
  readonly libraryRoot?: string;
  /**
   * Finalize stage root OUTSIDE the library (default
   * `<parent of libraryRoot>/staging/finalize` = staging.ts
   * finalizeStagingRoot(dataDir) in production).
   */
  readonly stagingRoot?: string;
  /** Deterministic finalize token (tests). */
  readonly finalizeToken?: () => string;
}

/** §9 tables this store owns (migrations land with the db story). */
export function ensureLibrarySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS downloaded_chapters (
      id         TEXT PRIMARY KEY,
      chapters   TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS favorite (
      manga_key              TEXT PRIMARY KEY,
      module_id              TEXT NOT NULL,
      url                    TEXT NOT NULL,
      title                  TEXT,
      status                 TEXT,
      current_chapter        INTEGER,
      last_check             INTEGER,
      last_updated           INTEGER,
      auto_download          INTEGER NOT NULL DEFAULT 1,
      new_chapter_count      INTEGER NOT NULL DEFAULT 0,
      downloaded_chapter_list TEXT
    );
    CREATE TABLE IF NOT EXISTS library_files (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      module_id  TEXT NOT NULL,
      manga      TEXT NOT NULL,
      file       TEXT NOT NULL,
      path       TEXT NOT NULL UNIQUE,
      bytes      INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Additive favorites-parity columns: CREATE IF NOT EXISTS does not
  // extend an existing table, so each new column lands via an idempotent
  // ALTER guarded by PRAGMA table_info (old data keeps its defaults).
  const favoriteColumns = new Set(
    (db.prepare('PRAGMA table_info(favorite)').all() as Array<{ name: string }>).map(
      (column): string => column.name,
    ),
  );
  if (!favoriteColumns.has('save_to')) {
    db.exec('ALTER TABLE favorite ADD COLUMN save_to TEXT');
  }
  if (!favoriteColumns.has('enabled')) {
    db.exec('ALTER TABLE favorite ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!favoriteColumns.has('date_added')) {
    db.exec('ALTER TABLE favorite ADD COLUMN date_added INTEGER');
  }
  if (!favoriteColumns.has('cover_link')) {
    db.exec('ALTER TABLE favorite ADD COLUMN cover_link TEXT');
  }
  // [library-layout] computed-once effective folder (the saveTo seam's
  // additive-column pattern): set at the first default-layout download,
  // read forever after — never recomputed.
  if (!favoriteColumns.has('library_folder')) {
    db.exec('ALTER TABLE favorite ADD COLUMN library_folder TEXT');
  }
  // Inbox-announced links (FixAnnounce): engine-owned, never part of the
  // whole-row upsert, so user edits and re-imports cannot reset it.
  if (!favoriteColumns.has('announced_chapter_list')) {
    db.exec('ALTER TABLE favorite ADD COLUMN announced_chapter_list TEXT');
  }
  // [upgrade-seed] One-time upgrade step (v0.5.0 release audit GAP 1):
  // pre-0.5 add paths stored an EMPTY known list, so a carried-over
  // favorite's first check reported its whole backlog as new (inbox
  // flood, digest, one download per chapter with auto-download on).
  // Every row that is empty at the moment this column appears is marked;
  // its next successful check seeds the live list as known. The column's
  // existence is the migration record: later boots never mark again, so
  // a favorite seeded (or created) on 0.5+ is never silenced. Same
  // transaction as the ALTER — a crash cannot add the column unmarked.
  // [check-failure] the last failed check (lens L-02), engine-owned.
  if (!favoriteColumns.has('check_failed_at')) {
    db.exec('ALTER TABLE favorite ADD COLUMN check_failed_at INTEGER');
    db.exec('ALTER TABLE favorite ADD COLUMN check_error TEXT');
    db.exec('ALTER TABLE favorite ADD COLUMN check_error_cause TEXT');
  }
  if (!favoriteColumns.has('known_seed_pending')) {
    db.transaction((): void => {
      db.exec('ALTER TABLE favorite ADD COLUMN known_seed_pending INTEGER NOT NULL DEFAULT 0');
      db.exec(
        `UPDATE favorite SET known_seed_pending = 1, new_chapter_count = 0
          WHERE TRIM(COALESCE(downloaded_chapter_list, ''), char(10) || char(13) || ' ') = ''`,
      );
    })();
  }
  // [upgrade-seed] TLA+ FavoritesPipe F18: the seed-check count of a
  // pending seed (additive; only read while known_seed_pending = 1).
  // [transfer-seed] the sites a favorite was transferred away from (JSON)
  if (!favoriteColumns.has('prior_sites')) {
    db.exec('ALTER TABLE favorite ADD COLUMN prior_sites TEXT');
  }
  if (!favoriteColumns.has('known_seed_checks')) {
    db.exec('ALTER TABLE favorite ADD COLUMN known_seed_checks INTEGER NOT NULL DEFAULT 0');
  }
  // Library file-state story (additive, same guarded-ALTER pattern):
  // verified_at = the stat-verified truth stamp (lazy verify); manga_url
  // + chapter_link = the download-lane provenance that keys per-title
  // file listings to the ONE downloaded-chapters ledger truth.
  const libraryColumns = new Set(
    (db.prepare('PRAGMA table_info(library_files)').all() as Array<{ name: string }>).map(
      (column): string => column.name,
    ),
  );
  if (!libraryColumns.has('verified_at')) {
    db.exec('ALTER TABLE library_files ADD COLUMN verified_at INTEGER');
  }
  if (!libraryColumns.has('manga_url')) {
    db.exec('ALTER TABLE library_files ADD COLUMN manga_url TEXT');
  }
  if (!libraryColumns.has('chapter_link')) {
    db.exec('ALTER TABLE library_files ADD COLUMN chapter_link TEXT');
  }
  if (!libraryColumns.has('state')) {
    db.exec("ALTER TABLE library_files ADD COLUMN state TEXT");
  }
  if (!libraryColumns.has('mtime')) {
    db.exec('ALTER TABLE library_files ADD COLUMN mtime INTEGER');
  }
  // [library-integrity] TLA+ LibraryLayout FIX_CLAIM: the persisted
  // series → folder claim (NORTHSTAR §3 "computed once and persisted"),
  // one row per series (module, canonical url), favorite or not —
  // written at resolve time, never updated, never deleted. NOCASE
  // index: "Naruto" and "naruto" are one folder on case-insensitive
  // filesystems (bind-mounted SMB/APFS volumes), so they never both
  // count as free.
  // LayoutMigration FIX_MIG_JOURNAL: the per-series folder memory and
  // the per-row move intent of the one-time layout migration.
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_series_folder (
      series_key TEXT PRIMARY KEY,
      module_id  TEXT NOT NULL,
      manga_url  TEXT NOT NULL,
      folder     TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS library_series_folder_by_folder
      ON library_series_folder (folder COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS library_layout_series (
      module_id TEXT NOT NULL,
      manga     TEXT NOT NULL,
      folder    TEXT NOT NULL,
      PRIMARY KEY (module_id, manga)
    );
    CREATE TABLE IF NOT EXISTS library_layout_move (
      row_id INTEGER PRIMARY KEY,
      target TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS library_pending_commit (
      path       TEXT PRIMARY KEY,
      module_id  TEXT NOT NULL,
      manga_url  TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

export class SqliteLibraryStore implements LibraryStore {
  private readonly finalizer: LibraryFinalizer | undefined;
  /**
   * [portable-data-dir] The one-time root-relative path conversion this
   * open ran (portable-paths.ts) — undefined without a libraryRoot.
   * Every path the store hands out stays ABSOLUTE (re-anchored on the
   * current root); only the stored form is relative.
   */
  public readonly pathMigration: LibraryPathMigrationSummary | undefined;

  public constructor(private readonly options: SqliteLibraryStoreOptions) {
    ensureLibrarySchema(options.db);
    this.pathMigration =
      options.libraryRoot !== undefined ? migrateLibraryPathsToRelative(options.db, options.libraryRoot) : undefined;
    this.finalizer =
      options.libraryRoot !== undefined
        ? new LibraryFinalizer({
            libraryRoot: options.libraryRoot,
            ...(options.stagingRoot !== undefined ? { stagingRoot: options.stagingRoot } : {}),
            ...(options.finalizeToken !== undefined ? { token: options.finalizeToken } : {}),
          })
        : undefined;
  }

  /** The ledger's stored form of an absolute path (portable-paths.ts). */
  private stored(absPath: string): string {
    return toStoredLibraryPath(this.options.libraryRoot, absPath);
  }

  /** The absolute form of a stored ledger path, on the CURRENT root. */
  private resolved(storedPath: string): string {
    return fromStoredLibraryPath(this.options.libraryRoot, storedPath);
  }

  public getDownloadedChapters(moduleId: string, link: string): string {
    const key = downloadedChaptersKey(moduleId, link);
    const row = this.options.db
      .prepare('SELECT chapters FROM downloaded_chapters WHERE id = ?')
      .get(key) as { chapters: string | null } | undefined;
    return row?.chapters ?? '';
  }

  public setDownloadedChapters(moduleId: string, link: string, chapters: string): void {
    // :65 — an empty value is a no-op
    if (chapters === '') {
      return;
    }
    const key = downloadedChaptersKey(moduleId, link);
    const now = Date.now();
    const insert = this.options.db.transaction((): void => {
      const existing = this.options.db
        .prepare('SELECT chapters FROM downloaded_chapters WHERE id = ?')
        .get(key) as { chapters: string | null } | undefined;
      if (existing === undefined) {
        // :77-79 — a NEW row stores the value as-is (no merge, no sort)
        this.options.db
          .prepare('INSERT INTO downloaded_chapters (id, chapters, updated_at) VALUES (?, ?, ?)')
          .run(key, chapters, now);
      } else {
        // :70-74 — an existing row merges case-insensitively
        const merged = mergeCaseInsensitive(existing.chapters ?? '', chapters);
        this.options.db
          .prepare('UPDATE downloaded_chapters SET chapters = ?, updated_at = ? WHERE id = ?')
          .run(merged, now, key);
      }
    });
    insert();
  }

  public deleteDownloadedChapters(moduleId: string, link: string): void {
    this.options.db
      .prepare('DELETE FROM downloaded_chapters WHERE id = ?')
      .run(downloadedChaptersKey(moduleId, link));
  }

  public getFavoriteDownloadedList(mangaKey: string): string {
    const row = this.options.db
      .prepare('SELECT downloaded_chapter_list FROM favorite WHERE manga_key = ?')
      .get(mangaKey) as { downloaded_chapter_list: string | null } | undefined;
    return row?.downloaded_chapter_list ?? '';
  }

  public upsertFavorite(favorite: FavoriteRow): void {
    this.options.db
      .prepare(
        `INSERT INTO favorite
            (manga_key, module_id, url, title, status, current_chapter, last_check,
             last_updated, auto_download, new_chapter_count, downloaded_chapter_list,
             save_to, enabled, date_added, cover_link, library_folder)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(manga_key) DO UPDATE SET
            module_id = excluded.module_id,
            url = excluded.url,
            title = excluded.title,
            status = excluded.status,
            current_chapter = excluded.current_chapter,
            last_check = excluded.last_check,
            last_updated = excluded.last_updated,
            auto_download = excluded.auto_download,
            new_chapter_count = excluded.new_chapter_count,
            downloaded_chapter_list = excluded.downloaded_chapter_list,
            save_to = excluded.save_to,
            enabled = excluded.enabled,
            date_added = excluded.date_added,
            cover_link = excluded.cover_link,
            library_folder = COALESCE(excluded.library_folder, favorite.library_folder)`,
      )
      .run(
        favorite.mangaKey,
        favorite.moduleId,
        favorite.url,
        favorite.title ?? null,
        favorite.status ?? null,
        favorite.currentChapter ?? null,
        favorite.lastCheck ?? null,
        favorite.lastUpdated ?? null,
        favorite.autoDownload === false ? 0 : 1,
        favorite.newChapterCount ?? 0,
        favorite.downloadedChapterList ?? null,
        favorite.saveTo ?? null,
        favorite.enabled === false ? 0 : 1,
        favorite.dateAdded ?? null,
        favorite.coverLink ?? null,
        favorite.libraryFolder ?? null,
      );
  }

  public getFavorite(mangaKey: string): FavoriteRow | undefined {
    const row = this.options.db
      .prepare(
        `SELECT manga_key, module_id, url, title, status, current_chapter, last_check,
                last_updated, auto_download, new_chapter_count, downloaded_chapter_list,
                save_to, enabled, date_added, cover_link, library_folder, known_seed_pending,
                known_seed_checks,
                check_failed_at, check_error, check_error_cause, prior_sites
           FROM favorite WHERE manga_key = ?`,
      )
      .get(mangaKey) as FavoriteDbRow | undefined;
    return row === undefined ? undefined : toFavoriteRow(row);
  }

  public listFavorites(): FavoriteRow[] {
    const rows = this.options.db
      .prepare(
        `SELECT manga_key, module_id, url, title, status, current_chapter, last_check,
                last_updated, auto_download, new_chapter_count, downloaded_chapter_list,
                save_to, enabled, date_added, cover_link, library_folder, known_seed_pending,
                known_seed_checks,
                check_failed_at, check_error, check_error_cause, prior_sites
           FROM favorite ORDER BY rowid`,
      )
      .all() as FavoriteDbRow[];
    return rows.map(toFavoriteRow);
  }

  public deleteFavorite(mangaKey: string): void {
    this.options.db.prepare('DELETE FROM favorite WHERE manga_key = ?').run(mangaKey);
  }

  public recordFavoriteCheck(mangaKey: string, update: FavoriteCheckUpdate): boolean {
    const columns: Array<[string, string | number | null]> = [];
    if (update.status !== undefined) columns.push(['status', update.status]);
    if (update.currentChapter !== undefined) columns.push(['current_chapter', update.currentChapter]);
    if (update.lastCheck !== undefined) columns.push(['last_check', update.lastCheck]);
    if (update.lastUpdated !== undefined) columns.push(['last_updated', update.lastUpdated]);
    if (update.newChapterCount !== undefined) columns.push(['new_chapter_count', update.newChapterCount]);
    if (update.coverLink !== undefined) columns.push(['cover_link', update.coverLink]);
    if (update.downloadedChapterList !== undefined) {
      columns.push(['downloaded_chapter_list', update.downloadedChapterList]);
    }
    if (update.knownSeedPending !== undefined) {
      columns.push(['known_seed_pending', update.knownSeedPending ? 1 : 0]);
      columns.push([
        'known_seed_checks',
        update.knownSeedPending ? Math.max(0, Math.trunc(update.knownSeedChecks ?? 0)) : 0,
      ]);
    }
    if (update.priorSites !== undefined) {
      columns.push(['prior_sites', update.priorSites.length === 0 ? null : JSON.stringify(update.priorSites)]);
    }
    if (update.checkFailure !== undefined) {
      const failure = update.checkFailure;
      columns.push(['check_failed_at', failure === null ? null : failure.at]);
      columns.push(['check_error', failure === null ? null : failure.message]);
      columns.push(['check_error_cause', failure?.cause ?? null]);
    }
    if (columns.length === 0) {
      return this.getFavorite(mangaKey) !== undefined;
    }
    const result = this.options.db
      .prepare(`UPDATE favorite SET ${columns.map(([name]) => `${name} = ?`).join(', ')} WHERE manga_key = ?`)
      .run(...columns.map(([, value]) => value), mangaKey);
    return result.changes > 0;
  }

  public mergeFavoriteDownloadedList(mangaKey: string, chapters: string): void {
    this.mergeFavoriteListColumn('downloaded_chapter_list', mangaKey, chapters);
  }

  public getFavoriteAnnouncedList(mangaKey: string): string {
    const row = this.options.db
      .prepare('SELECT announced_chapter_list FROM favorite WHERE manga_key = ?')
      .get(mangaKey) as { announced_chapter_list: string | null } | undefined;
    return row?.announced_chapter_list ?? '';
  }

  public mergeFavoriteAnnouncedList(mangaKey: string, chapters: string): void {
    this.mergeFavoriteListColumn('announced_chapter_list', mangaKey, chapters);
  }

  private mergeFavoriteListColumn(
    column: 'downloaded_chapter_list' | 'announced_chapter_list',
    mangaKey: string,
    chapters: string,
  ): void {
    if (chapters === '') {
      return;
    }
    const merge = this.options.db.transaction((): void => {
      const row = this.options.db
        .prepare(`SELECT ${column} AS list FROM favorite WHERE manga_key = ?`)
        .get(mangaKey) as { list: string | null } | undefined;
      if (row === undefined) {
        return;
      }
      this.options.db
        .prepare(`UPDATE favorite SET ${column} = ? WHERE manga_key = ?`)
        .run(mergeCaseInsensitive(row.list ?? '', chapters), mangaKey);
    });
    merge();
  }

  public completeChapter(request: ChapterCompletionRequest): ChapterCompletionResult {
    const key = downloadedChaptersKey(request.moduleId, request.url);
    const chaptersText = linesToText(request.chapterLinks);
    if (chaptersText === '') {
      // SetChapters('') is a no-op (:65) and merging '' into the
      // favorite list adds nothing — nothing to write on either side.
      return { key, globalUpdated: false, favoriteUpdated: false };
    }
    const now = Date.now();
    const write = this.options.db.transaction((): boolean => {
      // global side (:1133 → SetChapters merge semantics)
      const existing = this.options.db
        .prepare('SELECT chapters FROM downloaded_chapters WHERE id = ?')
        .get(key) as { chapters: string | null } | undefined;
      if (existing === undefined) {
        this.options.db
          .prepare('INSERT INTO downloaded_chapters (id, chapters, updated_at) VALUES (?, ?, ?)')
          .run(key, chaptersText, now);
      } else {
        this.options.db
          .prepare('UPDATE downloaded_chapters SET chapters = ?, updated_at = ? WHERE id = ?')
          .run(mergeCaseInsensitive(existing.chapters ?? '', chaptersText), now, key);
      }
      // favorite side (:1131 — only when the favorite exists)
      if (request.mangaKey === undefined) {
        return false;
      }
      const favorite = this.options.db
        .prepare('SELECT downloaded_chapter_list FROM favorite WHERE manga_key = ?')
        .get(request.mangaKey) as { downloaded_chapter_list: string | null } | undefined;
      if (favorite === undefined) {
        return false;
      }
      const merged = mergeCaseInsensitive(favorite.downloaded_chapter_list ?? '', chaptersText);
      this.options.db
        .prepare('UPDATE favorite SET downloaded_chapter_list = ?, last_check = ? WHERE manga_key = ?')
        .run(merged, now, request.mangaKey);
      return true;
    });
    const favoriteUpdated: boolean = write();
    return { key, globalUpdated: true, favoriteUpdated };
  }

  /**
   * The clamped folder a save-to resolves to (save-to.ts): throws
   * SaveToEscapeError when it would land outside the library root.
   */
  public saveToDir(saveTo: string): string {
    if (this.options.libraryRoot === undefined) {
      throw new Error('SqliteLibraryStore was opened without a libraryRoot — save-to unavailable');
    }
    return resolveSaveToDir(this.options.libraryRoot, saveTo);
  }

  public finalize(request: LibraryFinalizeRequest): FinalizeResult {
    if (this.finalizer === undefined) {
      throw new Error('SqliteLibraryStore was opened without a libraryRoot — finalize unavailable');
    }
    const { owner, ...rest } = request;
    if (owner === undefined) {
      return this.finalizer.finalize(rest);
    }
    // Swap an existing target ONLY when it is this series' own artifact
    // (a re-download, or its own commit whose record never ran);
    // anything else at the target — an operator file, another series'
    // file — is refused by the finalizer (validated F7).
    const target = this.finalizer.targetPath(rest).path;
    const replaceExisting = this.isOwnFile(target, owner.moduleId, owner.mangaUrl);
    // The commit intent, written BEFORE the commit and cleared by
    // recordLibraryFile: a process killed between the commit and the
    // record (validated F4) leaves it behind, so the retry recognises
    // the unrecorded file at its own target as its own and re-commits
    // over it instead of failing on an "untracked" file forever.
    this.options.db
      .prepare(
        `INSERT INTO library_pending_commit (path, module_id, manga_url, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET module_id = excluded.module_id, manga_url = excluded.manga_url,
           created_at = excluded.created_at`,
      )
      .run(this.stored(target), owner.moduleId, owner.mangaUrl, Date.now());
    try {
      return this.finalizer.finalize({ ...rest, replaceExisting });
    } catch (error: unknown) {
      // Nothing was committed (the commit is the finalizer's last
      // fallible step): the intent must not outlive the attempt, or a
      // later retry could claim an operator file dropped there.
      this.options.db.prepare('DELETE FROM library_pending_commit WHERE path = ?').run(this.stored(target));
      throw error;
    }
  }

  /**
   * Is the file at `path` the series' (module segment, url) own: its
   * recorded ledger row, or its own pending commit intent?
   */
  private isOwnFile(absPath: string, moduleSegment: string, mangaUrl: string): boolean {
    const moduleKeys = new Set([moduleSegment, sanitizeFileName(moduleSegment)]);
    const path = this.stored(absPath);
    const row = this.options.db
      .prepare('SELECT module_id, manga_url FROM library_files WHERE path = ?')
      .get(path) as { readonly module_id: string; readonly manga_url: string | null } | undefined;
    if (row !== undefined) {
      // A pre-provenance row (no url) of the same module is the app's own
      // earlier write of this chapter path — the legacy re-download case.
      return moduleKeys.has(row.module_id) && (row.manga_url === null || row.manga_url === mangaUrl);
    }
    const pending = this.options.db
      .prepare('SELECT module_id, manga_url FROM library_pending_commit WHERE path = ?')
      .get(path) as { readonly module_id: string; readonly manga_url: string } | undefined;
    return pending !== undefined && moduleKeys.has(pending.module_id) && pending.manga_url === mangaUrl;
  }

  public getSeriesFolder(moduleId: string, mangaUrl: string): string | undefined {
    const row = this.options.db
      .prepare('SELECT folder FROM library_series_folder WHERE series_key = ?')
      .get(downloadedChaptersKey(moduleId, mangaUrl)) as { readonly folder: string } | undefined;
    return row?.folder;
  }

  public seriesFolderNames(moduleId: string, mangaUrl: string): string[] {
    const relative = hostRelativeMangaUrl(mangaUrl);
    const names = [this.getSeriesFolder(moduleId, mangaUrl)];
    if (relative !== '' && relative !== mangaUrl) {
      names.push(this.getSeriesFolder(moduleId, relative));
    }
    const { favorite } = this.favoriteOfSeries(moduleId, mangaUrl);
    if (favorite !== undefined) {
      names.push(this.favoriteFolder(favorite));
    }
    return [...new Set(names.filter((name): name is string => name !== undefined && name !== ''))];
  }

  public resolveMangaFolder(input: {
    readonly moduleId: string;
    readonly mangaUrl: string;
    readonly segment: string;
    readonly title?: string;
  }): string {
    // ONE synchronous IMMEDIATE transaction: the read of every claim and
    // the write of this series' claim cannot interleave with another
    // resolve (validated F1: two series resolving across the pack await
    // both saw a free folder — the claim was only visible once a ledger
    // row existed).
    const resolve = this.options.db.transaction((): string => {
      const key = downloadedChaptersKey(input.moduleId, input.mangaUrl);
      const { favorite, otherUrlForm } = this.favoriteOfSeries(input.moduleId, input.mangaUrl);
      const persisted = this.getSeriesFolder(input.moduleId, input.mangaUrl);
      // 0. A series v0.7.0 already SPLIT (audit GAP 4): its favorite is
      //    stored in the OTHER url form, so the claim under this form was
      //    made by a lookup that never saw the favorite. The folder the
      //    favorite already uses (its own column, else the claim of the
      //    site it was transferred from) stays the series' folder: the
      //    favorite is not re-pointed at the duplicate and the split claim
      //    is left as it is — nothing is moved or deleted (runbook
      //    § "Library: a series split into two folders").
      if (persisted !== undefined && favorite !== undefined && otherUrlForm) {
        const original = this.favoriteFolder(favorite);
        if (original !== undefined && original.toLowerCase() !== persisted.toLowerCase()) {
          return original;
        }
      }
      // 1. The persisted claim — never recomputed (title change, a
      //    collision discovered later, an unfavorite: NORTHSTAR §3).
      if (persisted !== undefined) {
        if (favorite !== undefined) {
          this.setFavoriteLibraryFolder(favorite.mangaKey, persisted);
        }
        return persisted;
      }
      const folder =
        this.legacyFolder(input, favorite) ?? this.firstFreeFolder(key, input.moduleId, input.mangaUrl, input.segment);
      this.options.db
        .prepare(
          'INSERT INTO library_series_folder (series_key, module_id, manga_url, folder, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(key, input.moduleId, input.mangaUrl, folder, Date.now());
      if (favorite !== undefined) {
        this.setFavoriteLibraryFolder(favorite.mangaKey, folder);
      }
      return folder;
    });
    return resolve.immediate();
  }

  /**
   * Series that predate the claim table keep the folder they already
   * use (adopted as their claim): 2. the favorite's computed-once
   * `library_folder`; 3. the folder of this series' newest own recorded
   * flat-layout row (provenance by url, or a pre-provenance row under
   * the title's legacy segment).
   */
  private legacyFolder(
    input: { readonly moduleId: string; readonly mangaUrl: string; readonly segment: string; readonly title?: string },
    favorite: FavoriteRow | undefined,
  ): string | undefined {
    const kept = favorite === undefined ? undefined : this.favoriteFolder(favorite);
    if (kept !== undefined) {
      return kept;
    }
    const root = this.options.libraryRoot;
    if (root === undefined) {
      return undefined;
    }
    let recorded: string | undefined;
    const legacy = [...new Set([input.segment, legacySeriesSegment(input.title, input.mangaUrl)])];
    for (const row of this.listLibraryRowsForTitle(input.moduleId, input.mangaUrl, legacy)) {
      const rel = lexicalRelFromRoot(root, row.path);
      if (rel === undefined) {
        continue;
      }
      const segments = rel.split('/');
      if (segments.length === 2 && segments[0] === row.manga) {
        recorded = row.manga; // rows ascend by id — the last is newest
      }
    }
    return recorded;
  }

  /**
   * The favorite of a series, whichever form its url was stored in: a
   * favorite made from a catalog link or a transfer target is stored
   * HOST-RELATIVE, while a manga-page download records the ABSOLUTE
   * url (links.ts) — the same series either way (v0.7.0 audit GAP 4: a
   * transferred favorite's manga-page download missed the favorite and
   * opened a suffixed folder beside its `library_folder`).
   */
  private favoriteOfSeries(
    moduleId: string,
    mangaUrl: string,
  ): { readonly favorite: FavoriteRow | undefined; readonly otherUrlForm: boolean } {
    const exact = this.getFavorite(downloadedChaptersKey(moduleId, mangaUrl));
    if (exact !== undefined) {
      return { favorite: exact, otherUrlForm: false };
    }
    const relative = hostRelativeMangaUrl(mangaUrl);
    const other =
      relative === '' || relative === mangaUrl ? undefined : this.getFavorite(downloadedChaptersKey(moduleId, relative));
    return { favorite: other, otherUrlForm: other !== undefined };
  }

  /**
   * The folder a favorite already uses: 2. its computed-once
   * `library_folder`; 2b. for a transferred favorite whose column was
   * never filled, the folder the site it left claimed (FMD2's transfer
   * carries the favorite's SaveTo over: frmTransferFavorites.pas:249-268).
   */
  private favoriteFolder(favorite: FavoriteRow): string | undefined {
    if (favorite.libraryFolder !== undefined && favorite.libraryFolder !== '') {
      return favorite.libraryFolder;
    }
    for (const site of favorite.priorSites ?? []) {
      const claimed =
        this.getSeriesFolder(site.moduleId, site.url) ?? this.getSeriesFolder(site.moduleId, hostRelativeMangaUrl(site.url));
      if (claimed !== undefined) {
        return claimed;
      }
    }
    return undefined;
  }

  /** 4. The first free name of the candidate ladder (layout.ts). */
  private firstFreeFolder(key: string, moduleId: string, mangaUrl: string, segment: string): string {
    for (const candidate of seriesFolderCandidates(segment, sanitizeFileName(moduleId))) {
      if (this.isFolderFree(candidate, key, moduleId, mangaUrl)) {
        return candidate;
      }
    }
    throw new Error(`no free library folder for ${JSON.stringify(segment)} (every suffix is taken)`);
  }

  /**
   * TLA+ FixFolder `Free(f)`: no OTHER series claims `folder` (claim
   * table, or another favorite's computed-once column — validated F3),
   * it does not exist on disk (an unattributed folder is an operator's —
   * UnattributedRespected), and no other series' ledger rows sit under
   * it (rows of the same MODULE but another url count as another series
   * — validated F2).
   */
  private isFolderFree(folder: string, key: string, moduleId: string, mangaUrl: string): boolean {
    const claimed = this.options.db
      .prepare('SELECT 1 FROM library_series_folder WHERE folder = ? COLLATE NOCASE AND series_key != ? LIMIT 1')
      .get(folder, key);
    if (claimed !== undefined) {
      return false;
    }
    const favorite = this.options.db
      .prepare('SELECT 1 FROM favorite WHERE library_folder = ? COLLATE NOCASE AND manga_key != ? LIMIT 1')
      .get(folder, key);
    if (favorite !== undefined) {
      return false;
    }
    const root = this.options.libraryRoot;
    if (root === undefined) {
      return true;
    }
    const dirAbs = join(root, folder);
    if (existsSync(dirAbs)) {
      return false;
    }
    const prefix = `${this.stored(dirAbs)}/`;
    const foreignRow = this.options.db
      .prepare(
        `SELECT 1 FROM library_files
          WHERE substr(path, 1, ?) = ?
            AND NOT (module_id IN (?, ?) AND manga_url IS NOT NULL AND manga_url = ?)
          LIMIT 1`,
      )
      .get(prefix.length, prefix, moduleId, sanitizeFileName(moduleId), mangaUrl);
    return foreignRow === undefined;
  }

  public setFavoriteLibraryFolder(mangaKey: string, folder: string): void {
    if (folder === '') {
      return;
    }
    this.options.db
      .prepare('UPDATE favorite SET library_folder = ? WHERE manga_key = ? AND (library_folder IS NULL OR library_folder != ?)')
      .run(folder, mangaKey, folder);
  }

  public distinctModuleIdsUnderPath(dirAbs: string): string[] {
    // substr equality, not LIKE — folder names legitimately contain %
    // and _ after sanitization and must never act as wildcards.
    const storedDir = this.stored(dirAbs);
    const prefix = storedDir.endsWith('/') ? storedDir : `${storedDir}/`;
    const rows = this.options.db
      .prepare('SELECT DISTINCT module_id FROM library_files WHERE substr(path, 1, ?) = ?')
      .all(prefix.length, prefix) as Array<{ readonly module_id: string }>;
    return rows.map((row): string => row.module_id);
  }

  public applyLayoutMigration(rows: readonly {
    id: number;
    path: string;
    manga: string;
    bytes?: number;
    mtimeMs?: number;
  }[]): void {
    if (rows.length === 0) {
      return;
    }
    const now = Date.now();
    const write = this.options.db.transaction((): void => {
      const moved = this.options.db.prepare(
        "UPDATE library_files SET path = ?, manga = ?, bytes = ?, verified_at = ?, state = 'downloaded', mtime = ? WHERE id = ?",
      );
      const repointed = this.options.db.prepare('UPDATE library_files SET path = ?, manga = ? WHERE id = ?');
      for (const row of rows) {
        if (row.bytes !== undefined && row.mtimeMs !== undefined) {
          moved.run(this.stored(row.path), row.manga, row.bytes, now, row.mtimeMs, row.id);
        } else {
          repointed.run(this.stored(row.path), row.manga, row.id);
        }
      }
    });
    write();
  }

  public layoutMigrationJournal(): {
    readonly series: ReadonlyMap<string, string>;
    readonly moves: ReadonlyMap<number, string>;
  } {
    const series = new Map<string, string>();
    for (const row of this.options.db
      .prepare('SELECT module_id, manga, folder FROM library_layout_series')
      .all() as Array<{ module_id: string; manga: string; folder: string }>) {
      series.set(layoutSeriesKey(row.module_id, row.manga), row.folder);
    }
    const moves = new Map<number, string>();
    for (const row of this.options.db.prepare('SELECT row_id, target FROM library_layout_move').all() as Array<{
      row_id: number;
      target: string;
    }>) {
      moves.set(row.row_id, this.resolved(row.target));
    }
    return { series, moves };
  }

  public journalLayoutIntent(intent: {
    readonly moduleId: string;
    readonly manga: string;
    readonly folder: string;
    readonly move?: { readonly rowId: number; readonly target: string };
  }): void {
    const write = this.options.db.transaction((): void => {
      this.options.db
        .prepare('INSERT OR IGNORE INTO library_layout_series (module_id, manga, folder) VALUES (?, ?, ?)')
        .run(intent.moduleId, intent.manga, intent.folder);
      if (intent.move !== undefined) {
        this.options.db
          .prepare('INSERT OR REPLACE INTO library_layout_move (row_id, target) VALUES (?, ?)')
          .run(intent.move.rowId, this.stored(intent.move.target));
      }
    });
    write();
  }

  public commitLayoutMove(row: {
    readonly id: number;
    readonly path: string;
    readonly manga: string;
    readonly bytes?: number;
    readonly mtimeMs?: number;
  }): void {
    const write = this.options.db.transaction((): void => {
      this.applyLayoutMigration([row]);
      this.options.db.prepare('DELETE FROM library_layout_move WHERE row_id = ?').run(row.id);
    });
    write();
  }

  public recordLibraryFile(entry: {
    moduleId: string;
    manga: string;
    fileName: string;
    path: string;
    bytes: number;
    createdAt?: number;
    mangaUrl?: string;
    chapterLink?: string;
  }): LibraryFileRow {
    const now = entry.createdAt ?? Date.now();
    const storedPath = this.stored(entry.path);
    // The commit is recorded: its pending intent is spent.
    this.options.db.prepare('DELETE FROM library_pending_commit WHERE path = ?').run(storedPath);
    // A recorded artifact was just committed by finalize — it is
    // stat-verified truth on arrival (state/verified_at/mtime seeded,
    // so lazy verification starts warm rather than null).
    this.options.db
      .prepare(
        `INSERT INTO library_files (module_id, manga, file, path, bytes, created_at, manga_url, chapter_link, verified_at, state, mtime)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'downloaded', ?)
         ON CONFLICT(path) DO UPDATE SET
           module_id = excluded.module_id,
           manga = excluded.manga,
           file = excluded.file,
           bytes = excluded.bytes,
           created_at = excluded.created_at,
           manga_url = COALESCE(excluded.manga_url, library_files.manga_url),
           chapter_link = COALESCE(excluded.chapter_link, library_files.chapter_link),
           verified_at = excluded.verified_at,
           state = excluded.state,
           mtime = excluded.mtime`,
      )
      .run(
        entry.moduleId,
        entry.manga,
        entry.fileName,
        storedPath,
        entry.bytes,
        now,
        entry.mangaUrl ?? null,
        entry.chapterLink ?? null,
        now,
        now,
      );
    const row = this.options.db
      .prepare('SELECT id, module_id, manga, file, bytes, created_at FROM library_files WHERE path = ?')
      .get(storedPath) as {
      id: number;
      module_id: string;
      manga: string;
      file: string;
      bytes: number;
      created_at: number;
    };
    return toLibraryFileRow(row);
  }

  /** The full ledger-row projection shared by every query below. */
  private ledgerRows(where: string, ...params: readonly unknown[]): LibraryLedgerRow[] {
    return (
      this.options.db
        .prepare(
          `SELECT id, module_id, manga, file, path, bytes, created_at, verified_at, manga_url, chapter_link, state, mtime
             FROM library_files ${where}`,
        )
        .all(...params) as LibraryLedgerDbRow[]
    ).map((row): LibraryLedgerRow => toLibraryLedgerRow({ ...row, path: this.resolved(row.path) }));
  }

  public listLibraryLedgerRows(opts?: { limit?: number; beforeId?: number }): LibraryLedgerRow[] {
    const limit = Math.max(1, Math.trunc(opts?.limit ?? 50));
    const beforeId = opts?.beforeId;
    return beforeId === undefined
      ? this.ledgerRows('ORDER BY id DESC LIMIT ?', limit)
      : this.ledgerRows('WHERE id < ? ORDER BY id DESC LIMIT ?', beforeId, limit);
  }

  public listLibraryRowsForTitle(
    moduleId: string,
    url: string,
    legacySegments: readonly string[],
  ): LibraryLedgerRow[] {
    // library_files.module_id stores the SANITIZED layout segment (the
    // finalize component) — match BOTH spellings so hex ids (identity
    // under sanitization) and separator-bearing ids resolve alike.
    const moduleKeys = [moduleId, sanitizeFileName(moduleId)];
    const modulePlaceholders = moduleKeys.map((): string => '?').join(', ');
    // Provenance rows first (module + manga url — the ONE ledger key);
    // legacy rows join on the module segment + any of the candidate
    // manga segments (title- or url-derived).
    const provenance = this.ledgerRows(
      `WHERE module_id IN (${modulePlaceholders}) AND manga_url = ? ORDER BY id ASC`,
      ...moduleKeys,
      url,
    );
    const segments = new Set(legacySegments.filter((segment): boolean => segment !== ''));
    if (segments.size === 0) {
      return provenance;
    }
    const placeholders = [...segments].map((): string => '?').join(', ');
    const legacy = this.ledgerRows(
      `WHERE manga_url IS NULL AND module_id IN (${modulePlaceholders}) AND manga IN (${placeholders}) ORDER BY id ASC`,
      ...moduleKeys,
      ...segments,
    );
    return [...provenance, ...legacy];
  }

  public allLibraryLedgerRows(): LibraryLedgerRow[] {
    return this.ledgerRows('ORDER BY id ASC');
  }

  public applyVerification(rows: readonly {
    id: number;
    at: number;
    state: 'downloaded' | 'missing';
    bytes?: number;
    mtimeMs?: number;
  }[]): void {
    if (rows.length === 0) {
      return;
    }
    const write = this.options.db.transaction((): void => {
      const update = this.options.db.prepare(
        'UPDATE library_files SET verified_at = ?, state = ?, bytes = COALESCE(?, bytes), mtime = COALESCE(?, mtime) WHERE id = ?',
      );
      for (const row of rows) {
        update.run(row.at, row.state, row.bytes ?? null, row.mtimeMs ?? null, row.id);
      }
    });
    write();
  }

  public relinkLibraryFile(id: number, path: string, bytes: number, verifiedAt: number, mtimeMs: number): void {
    this.options.db
      .prepare(
        "UPDATE library_files SET path = ?, bytes = ?, verified_at = ?, state = 'downloaded', mtime = ? WHERE id = ?",
      )
      .run(this.stored(path), bytes, verifiedAt, mtimeMs, id);
  }

  public listLibraryFiles(opts?: { limit?: number; beforeId?: number }): LibraryFileRow[] {
    const limit = Math.max(1, Math.trunc(opts?.limit ?? 50));
    const beforeId = opts?.beforeId;
    const rows = (
      beforeId === undefined
        ? this.options.db
            .prepare('SELECT id, module_id, manga, file, bytes, created_at FROM library_files ORDER BY id DESC LIMIT ?')
            .all(limit) as LibraryFileDbRow[]
        : this.options.db
            .prepare(
              'SELECT id, module_id, manga, file, bytes, created_at FROM library_files WHERE id < ? ORDER BY id DESC LIMIT ?',
            )
            .all(beforeId, limit) as LibraryFileDbRow[]
    );
    return rows.map(toLibraryFileRow);
  }

  public getLibraryFile(id: string): (LibraryFileRow & { readonly path: string }) | undefined {
    const row = this.options.db
      .prepare('SELECT id, module_id, manga, file, path, bytes, created_at FROM library_files WHERE id = ?')
      .get(Number(id)) as
      | (LibraryFileDbRow & { readonly path: string })
      | undefined;
    if (row === undefined) {
      return undefined;
    }
    return { ...toLibraryFileRow(row), path: this.resolved(row.path) };
  }

  /** Downloads parity (delete task + data): file + row at `path`. */
  /**
   * Whether a finalized library file for (module, manga url, chapter
   * link) is on record — a download-lane provenance row the verifier has
   * not marked missing, recorded strictly AFTER `sinceMs` when given. The
   * chapter link compares case-insensitively (FMD2 CompareText, the
   * ledger's line match); module_id matches the raw id or its sanitized
   * layout segment (what finalize stores). The job lane's "already
   * downloaded" probe — the finished state, not the enqueue-time ledger.
   */
  public hasLibraryFileForChapter(moduleId: string, mangaUrl: string, chapterLink: string, sinceMs?: number): boolean {
    return this.libraryFilePathForChapter(moduleId, mangaUrl, chapterLink, sinceMs) !== undefined;
  }

  /**
   * The ABSOLUTE path (on the current root, portable-data-dir) of the
   * newest library file `hasLibraryFileForChapter` would count, or
   * undefined.
   */
  public libraryFilePathForChapter(
    moduleId: string,
    mangaUrl: string,
    chapterLink: string,
    sinceMs?: number,
  ): string | undefined {
    const row = this.options.db
      .prepare(
        `SELECT path FROM library_files
          WHERE module_id IN (?, ?) AND manga_url = ? AND lower(chapter_link) = lower(?)
            AND (state IS NULL OR state <> 'missing') AND created_at > ?
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
      )
      .get(moduleId, sanitizeFileName(moduleId), mangaUrl, chapterLink, sinceMs ?? Number.NEGATIVE_INFINITY) as
      | { path: string }
      | undefined;
    return row === undefined ? undefined : this.resolved(row.path);
  }

  /**
   * [portable-data-dir] The ledger row a recorded absolute path names —
   * also one recorded BEFORE a restore to a new path (a job's
   * `progress.libraryPath` keeps the old absolute path): the path's
   * stored form on the current root, the literal (an outside-root row),
   * else its relative form under a previous root the path conversion
   * confirmed by disk (`library.previousRoots`). Only an existing ledger
   * row is ever returned — never a guess onto an unrecorded file.
   */
  public findLibraryFileByRecordedPath(path: string): { readonly id: number; readonly path: string } | undefined {
    const lookup = this.options.db.prepare('SELECT id, path FROM library_files WHERE path = ?');
    const candidates = [this.stored(path), path];
    for (const previous of readPreviousLibraryRoots(this.options.db)) {
      const rel = lexicalRelFromRoot(previous, path);
      if (rel !== undefined) {
        candidates.push(rel);
      }
    }
    for (const candidate of candidates) {
      const row = lookup.get(candidate) as { readonly id: number; readonly path: string } | undefined;
      if (row !== undefined) {
        return { id: row.id, path: this.resolved(row.path) };
      }
    }
    return undefined;
  }

  public deleteLibraryFileByPath(path: string): LibraryDeleteOutcome {
    const row = this.findLibraryFileByRecordedPath(path);
    if (row === undefined) {
      return { deleted: false, reason: 'not_in_library' };
    }
    // NORTHSTAR §3 realpath clamp: a delete only ever touches files in
    // the CURRENT library root. A row still recording another location
    // (an unconverted path of the ORIGINAL data dir a copy booted beside,
    // an outside-root saveTo) or resolving out through a symlink is
    // refused — no unlink, the row stays — while anything is at that
    // path. When nothing is there at all, there is nothing to delete:
    // the ROW alone goes, no file is touched.
    if (!this.insideCurrentRoot(row.path)) {
      if (!nothingAt(row.path)) {
        return { deleted: false, reason: 'outside_library_root' };
      }
      this.options.db.prepare('DELETE FROM library_files WHERE id = ?').run(row.id);
      return { deleted: true };
    }
    // Remove the artifact when it is still on disk (a re-download may
    // have replaced it; a wiped dir is not an error). Regular files
    // only — never follow a path that mutated into something else. The
    // ROW's path (re-anchored on the current root), not the caller's.
    try {
      if (statSync(row.path).isFile()) {
        rmSync(row.path);
      }
    } catch {
      // Missing file (or unreachable) — the row removal still stands.
    }
    this.options.db.prepare('DELETE FROM library_files WHERE id = ?').run(row.id);
    return { deleted: true };
  }

  /**
   * Lexically under the current root AND — when it exists on disk —
   * realpath-under the root's realpath (no symlink escape). No root
   * configured = nothing is inside.
   */
  private insideCurrentRoot(absPath: string): boolean {
    const root = this.options.libraryRoot;
    if (root === undefined || lexicalRelFromRoot(root, absPath) === undefined) {
      return false;
    }
    if (!existsSync(absPath)) {
      return true;
    }
    try {
      return isUnderRoot(rootAnchor(root), absPath);
    } catch {
      return false;
    }
  }

  public getSetting(key: string): string | undefined {
    const row = this.options.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(key) as { readonly value: string } | undefined;
    return row?.value;
  }

  public setSetting(key: string, value: string): void {
    this.options.db
      .prepare(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }
}

/**
 * Nothing at all at `path` (not even a dangling symlink): lstat says
 * ENOENT/ENOTDIR. Any other answer (present, EACCES, EIO) is "maybe
 * something" — a delete outside the root then refuses.
 */
function nothingAt(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

interface LibraryFileDbRow {
  readonly id: number;
  readonly module_id: string;
  readonly manga: string;
  readonly file: string;
  readonly bytes: number;
  readonly created_at: number;
}

interface LibraryLedgerDbRow {
  readonly id: number;
  readonly module_id: string;
  readonly manga: string;
  readonly file: string;
  readonly path: string;
  readonly bytes: number;
  readonly created_at: number;
  readonly verified_at: number | null;
  readonly manga_url: string | null;
  readonly chapter_link: string | null;
  readonly state: string | null;
  readonly mtime: number | null;
}

function toLibraryLedgerRow(row: LibraryLedgerDbRow): LibraryLedgerRow {
  return {
    id: row.id,
    moduleId: row.module_id,
    manga: row.manga,
    fileName: row.file,
    path: row.path,
    bytes: row.bytes,
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
    mangaUrl: row.manga_url,
    chapterLink: row.chapter_link,
    state: row.state === 'downloaded' || row.state === 'missing' ? row.state : null,
    mtimeMs: row.mtime,
  };
}

interface FavoriteDbRow {
  readonly manga_key: string;
  readonly module_id: string;
  readonly url: string;
  readonly title: string | null;
  readonly status: string | null;
  readonly current_chapter: number | null;
  readonly last_check: number | null;
  readonly last_updated: number | null;
  readonly auto_download: number | null;
  readonly new_chapter_count: number | null;
  readonly downloaded_chapter_list: string | null;
  readonly save_to: string | null;
  readonly enabled: number | null;
  readonly date_added: number | null;
  readonly cover_link: string | null;
  readonly library_folder: string | null;
  readonly known_seed_pending: number | null;
  readonly known_seed_checks: number | null;
  readonly check_failed_at: number | null;
  readonly check_error: string | null;
  readonly check_error_cause: string | null;
  readonly prior_sites: string | null;
}

function toFavoriteRow(row: FavoriteDbRow): FavoriteRow {
  return {
    mangaKey: row.manga_key,
    moduleId: row.module_id,
    url: row.url,
    ...(row.title !== null ? { title: row.title } : {}),
    ...(row.status !== null ? { status: row.status } : {}),
    ...(row.current_chapter !== null ? { currentChapter: row.current_chapter } : {}),
    ...(row.last_check !== null ? { lastCheck: row.last_check } : {}),
    ...(row.last_updated !== null ? { lastUpdated: row.last_updated } : {}),
    autoDownload: row.auto_download !== 0,
    newChapterCount: row.new_chapter_count ?? 0,
    ...(row.downloaded_chapter_list !== null
      ? { downloadedChapterList: row.downloaded_chapter_list }
      : {}),
    ...(row.save_to !== null ? { saveTo: row.save_to } : {}),
    enabled: row.enabled !== 0,
    ...(row.date_added !== null ? { dateAdded: row.date_added } : {}),
    ...(row.cover_link !== null ? { coverLink: row.cover_link } : {}),
    ...(row.library_folder !== null ? { libraryFolder: row.library_folder } : {}),
    ...(row.known_seed_pending === 1
      ? {
          knownSeedPending: true,
          ...(row.known_seed_checks !== null && row.known_seed_checks > 0
            ? { knownSeedChecks: row.known_seed_checks }
            : {}),
        }
      : {}),
    ...(row.check_failed_at !== null
      ? {
          checkFailure: {
            at: row.check_failed_at,
            message: row.check_error ?? '',
            ...(row.check_error_cause !== null ? { cause: row.check_error_cause } : {}),
          },
        }
      : {}),
    ...priorSitesOf(row.prior_sites),
  };
}

/** [transfer-seed] The stored prior-sites JSON (malformed entries dropped). */
function priorSitesOf(raw: string | null): { priorSites?: readonly FavoritePriorSite[] } {
  if (raw === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const sites = Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is FavoritePriorSite =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as { moduleId?: unknown }).moduleId === 'string' &&
            typeof (entry as { url?: unknown }).url === 'string',
        )
      : [];
    return sites.length > 0 ? { priorSites: sites.map((site) => ({ moduleId: site.moduleId, url: site.url })) } : {};
  } catch {
    return {};
  }
}

function toLibraryFileRow(row: LibraryFileDbRow): LibraryFileRow {
  return {
    id: String(row.id),
    moduleId: row.module_id,
    manga: row.manga,
    fileName: row.file,
    bytes: row.bytes,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** The layout-migration series identity: (sanitized module segment, old manga segment). */
export function layoutSeriesKey(moduleId: string, manga: string): string {
  return `${moduleId}\u0000${manga}`;
}

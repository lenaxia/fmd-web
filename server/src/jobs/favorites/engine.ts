/**
 * Favorites engine (DESIGN §7.2/D8) — the `uFavoritesManager` parity
 * loop, NOT `uUpdateThread`: per favorite a LIVE `GetInfoFromURL` (the
 * §5 engine info path, §5.8-normalized), then `doCheck` semantics
 * (uFavoritesManager.pas:329-395), then — when the favorite is
 * auto-download enabled and the diff found new chapters — every new
 * chapter enqueues through the Phase-3 download pipeline and the merged
 * chapter list is DUAL-WRITTEN to both the favorite's stored list and
 * the global `downloaded_chapters` (:1131-1133). The dual-write marks
 * the queued chapters as seen, so a later check (mid-download or after)
 * does not re-detect them — exact FMD2 timing (the merge happens when
 * the downloads are queued, not when they finish).
 *
 * The tag-100 "transfer favorite" bulk-ingest (D4/D15) ships here as
 * `importFavorite`: the created favorite immediately runs the transfer
 * branch of DoCheck (:356-361) — the whole live chapter list becomes its
 * stored downloaded list.
 *
 * [seed-known] A new favorite never treats its backlog as new: every
 * FMD2 add path hands `TFavoriteManager.Add` the CURRENT chapter list as
 * the downloaded list (uFavoritesManager.pas:1213-1232) — `addFavorite`
 * is that path here (live fetch first, then the seeded insert) — and the
 * new-chapter diff also skips every link already in the
 * `downloaded_chapters` ledger row of the same key (see `diff.ts`).
 */

import type { InfoService, JobCreateInput } from '../../api/services.js';
import { ApiError } from '../../api/errors.js';
import {
  downloadedChaptersKey,
  linesToText,
  mergeCaseInsensitive,
} from '../library/merge.js';
import type { FavoriteRow, LibraryStore } from '../library/store.js';
import type { HostPacerPort } from '../host-pacing.js';
import { doCheck } from './do-check.js';
import { missingChapters, newChapters } from './diff.js';

/** The Phase-3 pipeline port the engine auto-downloads through. */
export interface FavoriteDownloadQueue {
  /** Enqueue one chapter download (queue idempotency NOT used — the
   * dual-write below is the re-detection guard, FMD2 parity). */
  createDownload(input: JobCreateInput): { jobId: string };
}

export interface FavoritesEngineDeps {
  readonly store: Pick<
    LibraryStore,
    | 'getFavorite'
    | 'listFavorites'
    | 'upsertFavorite'
    | 'setDownloadedChapters'
    | 'getDownloadedChapters'
    | 'getFavoriteDownloadedList'
    | 'deleteFavorite'
  >;
  readonly info: InfoService;
  readonly downloads: FavoriteDownloadQueue;
  /**
   * [pipe-health] Per-host pacing (DESIGN-NORTHSTAR §2 PIPE): awaited
   * before EVERY live module fetch this engine issues — scheduler
   * sweeps, manual check-now, batch checks AND the missing-chapter
   * check all space their requests per RootURL host (no bursts that
   * trip anti-bot; different hosts proceed in parallel). Absent =
   * unpaced (hermetic tests; the pacing unit tests pin the spacing).
   */
  readonly pacer?: HostPacerPort;
  /**
   * [inbox] The Home feed's recording seam (D1 §2 INBOX — the feed IS
   * the check engine's new-chapter events; there is no second
   * detection path). Called with exactly the diff's new-chapter set
   * on every check that finds one, wherever that check came from
   * (scheduler sweep, manual check-now, batch check). Absent = no
   * feed rows (hermetic tests). Must never throw into the check —
   * the engine guards the call fire-and-forget style.
   */
  readonly inbox?: {
    recordNewChapters(
      favorite: FavoriteRow,
      chapters: ReadonlyArray<{ readonly link: string; readonly name: string }>,
      at: number,
    ): void;
  };
  /** Wall/fake clock (epoch ms). */
  readonly now?: () => number;
}

export interface FavoriteCheckResult {
  /** The favorite row as persisted by this check. */
  readonly favorite: FavoriteRow;
  /** 'skipped' = empty link or vanished row (parity :332-334). */
  readonly outcome: 'checked' | 'skipped';
  /** New chapters in live order ({position, link, name}). */
  readonly newChapters: ReadonlyArray<{ position: number; link: string; name: string }>;
  /** Download jobs enqueued through the pipeline (auto-download). */
  readonly queuedDownloads: number;
  /** true when the tag-100 transfer branch ran (:356-361). */
  readonly transferIngest: boolean;
}

/** [pipe-health] One manual missing-chapter check cycle's outcome. */
export interface FavoriteMissingCheckResult {
  /** The favorite row as persisted by this check (status/count/lastCheck). */
  readonly favorite: FavoriteRow;
  /** 'skipped' = empty link (DoCheckMissing :397-399 parity). */
  readonly outcome: 'checked' | 'skipped';
  /**
   * Stored-downloaded links the live site list no longer contains
   * (reverse link-diff, stored order) — REPORT ONLY, never acted on.
   */
  readonly missingChapters: readonly string[];
}

export class FavoritesEngine {
  public constructor(private readonly deps: FavoritesEngineDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * One DoCheck cycle for one favorite (by key): live info → immediate
   * CurrentChapter/Status persist → diff → optional auto-download +
   * dual-write. Throws on live-info failure (the scheduler logs and
   * continues; the API maps it to a typed 502).
   */
  public async checkFavorite(mangaKey: string): Promise<FavoriteCheckResult> {
    const favorite = this.deps.store.getFavorite(mangaKey);
    if (favorite === undefined) {
      throw new ApiError(404, 'not_found', `unknown favorite: ${mangaKey}`);
    }
    if (favorite.url === '') {
      // :332-334 — a link-less favorite exits before anything happens.
      return { favorite, outcome: 'skipped', newChapters: [], queuedDownloads: 0, transferIngest: false };
    }
    // [pipe-health] per-host pacing before the live fetch (§2 PIPE).
    if (this.deps.pacer !== undefined) {
      await this.deps.pacer.acquire(favorite.moduleId);
    }
    const live = await this.deps.info.getInfo(favorite.moduleId, favorite.url);
    // [seed-known] The ledger is read AFTER the live fetch: a concurrent
    // check of the same favorite that enqueued (and dual-wrote) while
    // this one awaited is visible here, so its chapters are not
    // re-detected and re-enqueued.
    const ledgerChapterList = this.deps.store.getDownloadedChapters(favorite.moduleId, favorite.url);
    const outcome = doCheck({ ...favorite, ledgerChapterList }, live, this.now());
    const newChapterSet = newChapters(
      live.chapterLinks,
      live.chapterNames,
      favorite.downloadedChapterList ?? '',
      ledgerChapterList,
    );

    // Immediate favorite update (:346-348, :376-380) — BEFORE any
    // download bookkeeping, exactly FMD2's order. The §5.8 coverLink
    // rides along (covers live-defect): the favorites grid renders
    // covers through the same-origin proxy off the STORED url — an
    // empty live cover never clobbers a previously captured one.
    const updated: FavoriteRow = {
      ...favorite,
      currentChapter: outcome.currentChapter,
      status: outcome.status,
      lastCheck: outcome.lastCheck,
      ...(outcome.lastUpdated !== undefined ? { lastUpdated: outcome.lastUpdated } : {}),
      newChapterCount: outcome.newChapterPositions.length,
      downloadedChapterList: outcome.downloadedChapterList,
      ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
    };
    this.deps.store.upsertFavorite(updated);

    if (outcome.transferIngest) {
      // Tag-100 branch (:356-361): everything is marked downloaded, no
      // downloads run, the global ledger is untouched (parity).
      return { favorite: updated, outcome: 'checked', newChapters: [], queuedDownloads: 0, transferIngest: true };
    }

    // [inbox] The feed write (D1 §2 INBOX): the diff's new-chapter set
    // becomes feed rows — snapshots ride the updated favorite row so an
    // entry keeps rendering even after the favorite is later deleted.
    // Guarded: a feed sink must never take the check down (the same
    // posture as the availability sink).
    if (newChapterSet.length > 0 && this.deps.inbox !== undefined) {
      try {
        this.deps.inbox.recordNewChapters(updated, newChapterSet, this.now());
      } catch {
        // recorded nowhere — the check itself already persisted fine
      }
    }

    // Auto-download: queue every new chapter through the Phase-3
    // pipeline, then dual-write the merged list (:1131-1133). The
    // enqueue payload carries the favorite's mangaKey so the per-chapter
    // completion ledger write updates the favorite side too.
    if (favorite.autoDownload === true && newChapterSet.length > 0) {
      const newLinks = newChapterSet.map((chapter) => chapter.link);
      for (const chapter of newChapterSet) {
        this.deps.downloads.createDownload({
          moduleId: favorite.moduleId,
          mangaUrl: favorite.url,
          ...(favorite.title !== undefined ? { mangaTitle: favorite.title } : {}),
          chapterLink: chapter.link,
          ...(chapter.name !== '' ? { chapterName: chapter.name } : {}),
          // D1 §7: <numbering> = the 1-based ordinal in the live
          // chapter list — the diff already carries the position (the
          // live-list index), assigned at enqueue exactly like FMD2's
          // silent thread (uSilentThread.pas:338). Never parsed from
          // the chapter name.
          chapterPosition: chapter.position + 1,
          mangaKey: favorite.mangaKey,
        });
      }
      const merged = this.dualWriteNewChapters(updated, newLinks);
      return { favorite: merged, outcome: 'checked', newChapters: newChapterSet, queuedDownloads: newLinks.length, transferIngest: false };
    }

    return { favorite: updated, outcome: 'checked', newChapters: newChapterSet, queuedDownloads: 0, transferIngest: false };
  }

  /**
   * [pipe-health] Manual missing-chapter check (FMD2 uFavoritesManager
   * `FCheckMissing` parity, web-adapted per the north-star: the manual
   * check MODE is the parity; the MECHANISM is the reverse link-diff —
   * DESIGN-NORTHSTAR §6 "mechanisms are a strong prior, not a
   * contract"). One cycle for one favorite: live info → the stored
   * downloaded list diffed AGAINST the live chapter list → every
   * stored link the site no longer lists is reported as missing
   * (`missingChapters`, diff.ts).
   *
   * REPORT ONLY — no auto-action, ever: the downloaded list is NOT
   * rewritten (downloaded truth stays downloaded truth, §3), nothing
   * is enqueued, no file is touched ("nothing auto-deletes user
   * files"). What the check DOES persist is the DoCheckMissing
   * observational bookkeeping (uFavoritesManager.pas:421-422, :509):
   * CurrentChapter/Status update immediately and DateLastChecked
   * stamps now. DateLastUpdated is deliberately NOT set (our field
   * means "the chapter list grew"; FMD2 sets it here, but a missing
   * report is not an update — documented divergence).
   *
   * Throws on live-info failure (the API maps it to a typed 502).
   */
  public async checkMissing(mangaKey: string): Promise<FavoriteMissingCheckResult> {
    const favorite = this.deps.store.getFavorite(mangaKey);
    if (favorite === undefined) {
      throw new ApiError(404, 'not_found', `unknown favorite: ${mangaKey}`);
    }
    if (favorite.url === '') {
      // :397-399 parity — a link-less favorite exits before anything.
      return { favorite, outcome: 'skipped', missingChapters: [] };
    }
    // [pipe-health] per-host pacing before the live fetch (§2 PIPE) —
    // a manual missing check lands on the same host budget as every
    // other request to that site.
    if (this.deps.pacer !== undefined) {
      await this.deps.pacer.acquire(favorite.moduleId);
    }
    const live = await this.deps.info.getInfo(favorite.moduleId, favorite.url);
    const missing = missingChapters(live.chapterLinks, favorite.downloadedChapterList ?? '');
    const now = this.now();
    const updated: FavoriteRow = {
      ...favorite,
      // Immediate count/status update (DoCheckMissing :421-422).
      currentChapter: live.chapterLinks.length,
      status: live.status,
      // DateLastChecked := now (:509).
      lastCheck: now,
      ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
    };
    this.deps.store.upsertFavorite(updated);
    return { favorite: updated, outcome: 'checked', missingChapters: missing };
  }

  /**
   * :1131-1133 — the new-chapter set merges into BOTH the favorite's
   * stored list and the global `downloaded_chapters` row (merge
   * semantics per row age: an existing global row merges
   * case-insensitively, a new one stores as-is — SetChapters parity).
   */
  private dualWriteNewChapters(base: FavoriteRow, newLinks: readonly string[]): FavoriteRow {
    const newText = linesToText([...newLinks]);
    if (newText === '') {
      return base;
    }
    this.deps.store.setDownloadedChapters(base.moduleId, base.url, newText);
    const stored = this.deps.store.getFavoriteDownloadedList(base.mangaKey);
    const merged: FavoriteRow = {
      ...base,
      downloadedChapterList: mergeCaseInsensitive(stored, newText),
    };
    this.deps.store.upsertFavorite(merged);
    return merged;
  }

  /**
   * The user-facing add (POST /api/favorites — the manga page button,
   * the catalog row menu and paste-URL follow all land here). FMD2 adds
   * a favorite only from a fetched info: the info-panel button passes
   * the shown `mangaInfo.ChapterLinks.Text` (frmMain.pas:2829-2836) and
   * the silent add thread runs `GetInfoFromURL` and calls
   * `SyncAddToFavorite` only on NO_ERROR (uSilentThread.pas:500-506),
   * which hands `FInfo.MangaInfo.ChapterLinks.Text` to `Add`
   * (uSilentThread.pas:434-441) as `ADownloadedChapterList`
   * (uFavoritesManager.pas:1213-1232). So: paced live fetch FIRST, then
   * the row is inserted with the current chapter list as its known set —
   * the first check reports 0 new and only chapters appended upstream
   * later are new. A failed fetch throws and creates no row. An empty
   * title falls back to the live title (uSilentThread.pas:412-413).
   */
  public async addFavorite(input: {
    moduleId: string;
    url: string;
    title?: string;
    autoDownload?: boolean;
  }): Promise<FavoriteRow> {
    if (this.deps.pacer !== undefined) {
      await this.deps.pacer.acquire(input.moduleId);
    }
    const live = await this.deps.info.getInfo(input.moduleId, input.url);
    const mangaKey = downloadedChaptersKey(input.moduleId, input.url);
    if (this.deps.store.getFavorite(mangaKey) !== undefined) {
      // a concurrent add won the race while this one fetched
      throw new ApiError(409, 'conflict', `favorite already exists: ${mangaKey}`);
    }
    const title = input.title !== undefined && input.title !== '' ? input.title : live.title;
    return this.createFavorite({
      moduleId: input.moduleId,
      url: input.url,
      ...(title !== '' ? { title } : {}),
      ...(input.autoDownload !== undefined ? { autoDownload: input.autoDownload } : {}),
      known: {
        downloadedChapterList: linesToText([...live.chapterLinks]),
        currentChapter: live.chapterLinks.length,
        status: live.status,
        ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
      },
    });
  }

  /**
   * The row insert behind every add (`TFavoriteManager.Add`,
   * uFavoritesManager.pas:1213-1232): `known` is the
   * `ADownloadedChapterList`/status/current-chapter the add path
   * fetched. Without `known` the stored list starts empty — only the
   * low-level primitive does that (hermetic engine tests); a chapter
   * already in the `downloaded_chapters` ledger is still never new
   * (the diff excludes it), so even an unseeded re-add re-downloads
   * nothing.
   */
  public createFavorite(input: {
    moduleId: string;
    url: string;
    title?: string;
    autoDownload?: boolean;
    saveTo?: string;
    enabled?: boolean;
    known?: {
      downloadedChapterList: string;
      currentChapter?: number;
      status?: string;
      coverLink?: string;
    };
  }): FavoriteRow {
    const mangaKey = downloadedChaptersKey(input.moduleId, input.url);
    const known = input.known;
    const row: FavoriteRow = {
      mangaKey,
      moduleId: input.moduleId,
      url: input.url,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(known?.status !== undefined && known.status !== '' ? { status: known.status } : {}),
      ...(known?.currentChapter !== undefined ? { currentChapter: known.currentChapter } : {}),
      autoDownload: input.autoDownload ?? false,
      newChapterCount: 0,
      downloadedChapterList: known?.downloadedChapterList ?? '',
      ...(input.saveTo !== undefined && input.saveTo !== '' ? { saveTo: input.saveTo } : {}),
      enabled: input.enabled ?? true,
      dateAdded: this.now(),
      ...(known?.coverLink !== undefined ? { coverLink: known.coverLink } : {}),
    };
    this.deps.store.upsertFavorite(row);
    return row;
  }

  /**
   * Website transfer (frmTransferFavorites.btOKClick parity, ADAPT to
   * one favorite at a time): the row remaps onto the target module+link
   * under a NEW mangaKey — title/status/currentChapter/saveTo carry
   * over, the downloaded list carries over unless the caller asked for
   * the clear-and-reload (then the stored list resets and the tag-100
   * transfer branch re-ingests the LIVE chapter list from the target
   * site). The old row is deleted (its downloaded_chapters ledger row
   * is NOT touched, same as a plain delete).
   */
  public async transferFavorite(
    id: string,
    target: { moduleId: string; url: string; clearDownloadedList: boolean },
  ): Promise<FavoriteRow> {
    const favorite = this.deps.store.getFavorite(id);
    if (favorite === undefined) {
      throw new ApiError(404, 'not_found', `unknown favorite: ${id}`);
    }
    const seed: FavoriteRow = {
      ...favorite,
      mangaKey: downloadedChaptersKey(target.moduleId, target.url),
      moduleId: target.moduleId,
      url: target.url,
      newChapterCount: 0,
    };
    if (!target.clearDownloadedList) {
      // frmTransferFavorites.pas:241-244 — the old downloaded list
      // carries over verbatim (`dc := DownloadedChapterList`).
      this.deps.store.deleteFavorite(id);
      this.deps.store.upsertFavorite(seed);
      return seed;
    }
    // Clear-and-reload (frmTransferFavorites.pas:237-240 `dc := ''`,
    // then `Tag := 100` :282-285): the next DoCheck stores the LIVE
    // target-site chapter list as the downloaded list (:356-361). Run
    // that check now and BEFORE touching any row — a failed fetch
    // leaves the old favorite in place instead of an emptied target
    // row whose first check would flood the whole backlog as new.
    if (this.deps.pacer !== undefined) {
      await this.deps.pacer.acquire(target.moduleId);
    }
    const live = await this.deps.info.getInfo(target.moduleId, target.url);
    const outcome = doCheck({ ...seed, transferIngest: true }, live, this.now());
    const reloaded: FavoriteRow = {
      ...seed,
      currentChapter: outcome.currentChapter,
      status: outcome.status,
      lastCheck: outcome.lastCheck,
      downloadedChapterList: outcome.downloadedChapterList,
    };
    this.deps.store.deleteFavorite(id);
    this.deps.store.upsertFavorite(reloaded);
    return reloaded;
  }

  /**
   * Favorites-import path — the ONE import primitive both entry points
   * share (the JSON-list tag-100 route and the FMD2 file import):
   *
   * - WITHOUT `seed` (tag-100, D4): create and immediately run the
   *   transfer branch (:356-361) — every live chapter lands in the
   *   favorite's stored downloaded list. Re-adding an existing key
   *   re-ingests from the CURRENT live list (idempotent: the merge
   *   keeps one case-insensitive set).
   *
   * - WITH `seed` (FMD2 favorites.db import, MD_ImportToFavorites
   *   parity — uSilentThread.pas:507-513: NO live fetch): the row is
   *   seeded offline from the file's own fields (status, current
   *   chapter, downloaded list, enabled, date added) and the optional
   *   `ledgerChapters` merges into the global downloaded_chapters row
   *   (SetChapters merge parity). Idempotent by mangaKey: an existing
   *   row merges (lists union, file values win where present) and the
   *   result reports whether anything actually changed.
   */
  public async importFavorite(input: {
    moduleId: string;
    url: string;
    title?: string;
    autoDownload?: boolean;
    seed?: {
      status?: string;
      currentChapter?: number | null;
      downloadedChapterList?: string;
      enabled?: boolean;
      dateAdded?: number;
      /** Ledger text for downloaded_chapters (merged, never replaced). */
      ledgerChapters?: string;
    };
  }): Promise<FavoriteCheckResult & { readonly importOutcome: 'created' | 'updated' | 'unchanged' }> {
    const mangaKey = downloadedChaptersKey(input.moduleId, input.url);
    const existing = this.deps.store.getFavorite(mangaKey);
    const seed = input.seed;
    const seedList =
      seed?.downloadedChapterList !== undefined && seed.downloadedChapterList !== ''
        ? seed.downloadedChapterList
        : undefined;
    const mergedList =
      seedList !== undefined && existing?.downloadedChapterList !== undefined
        ? mergeCaseInsensitive(existing.downloadedChapterList, seedList)
        : seedList ?? existing?.downloadedChapterList ?? '';
    const candidate: FavoriteRow = {
      // Re-ingest keeps the stored row's shape (status/currentChapter/
      // saveTo/enabled/dateAdded — only the diff-relevant fields reset).
      ...(existing !== undefined ? existing : {}),
      mangaKey,
      moduleId: input.moduleId,
      url: input.url,
      ...(input.title !== undefined && input.title !== '' ? { title: input.title } : {}),
      autoDownload: input.autoDownload ?? existing?.autoDownload ?? false,
      newChapterCount: 0,
      downloadedChapterList: mergedList,
      ...(seed !== undefined
        ? {
            ...(seed.status !== '' ? { status: seed.status } : {}),
            ...(seed.currentChapter !== null && seed.currentChapter !== undefined
              ? { currentChapter: seed.currentChapter }
              : {}),
            ...(seed.enabled !== undefined ? { enabled: seed.enabled } : {}),
            ...(seed.dateAdded !== undefined && existing === undefined ? { dateAdded: seed.dateAdded } : {}),
          }
        : {}),
    };
    const before = existing;
    if (seed !== undefined) {
      this.deps.store.upsertFavorite(candidate);
      if (seed.ledgerChapters !== undefined && seed.ledgerChapters !== '') {
        // SetChapters parity: new row stores as-is, existing merges
        // case-insensitively (store-level semantics).
        this.deps.store.setDownloadedChapters(input.moduleId, input.url, seed.ledgerChapters);
      }
      const importOutcome: 'created' | 'updated' | 'unchanged' =
        before === undefined
          ? 'created'
          : favoriteRowsEqual(before, candidate)
            ? 'unchanged'
            : 'updated';
      return {
        favorite: candidate,
        outcome: 'checked',
        newChapters: [],
        queuedDownloads: 0,
        transferIngest: false,
        importOutcome,
      };
    }
    if (candidate.url === '') {
      this.deps.store.upsertFavorite(candidate);
      return { favorite: candidate, outcome: 'skipped', newChapters: [], queuedDownloads: 0, transferIngest: false, importOutcome: 'unchanged' };
    }
    // [pipe-health] the transfer re-ingest is a live fetch too — paced.
    // [seed-known] The fetch runs BEFORE the row is written: a failed
    // fetch leaves no unseeded row behind (that row's first check would
    // report the whole backlog as new — the flood this path exists to
    // prevent). The transfer branch reads the intent off the check
    // input; the persisted row never carries the flag (FMD2 resets Tag
    // to 0, :360).
    if (this.deps.pacer !== undefined) {
      await this.deps.pacer.acquire(candidate.moduleId);
    }
    const live = await this.deps.info.getInfo(candidate.moduleId, candidate.url);
    const outcome = doCheck({ ...candidate, transferIngest: true }, live, this.now());
    const updated: FavoriteRow = {
      ...candidate,
      currentChapter: outcome.currentChapter,
      status: outcome.status,
      lastCheck: outcome.lastCheck,
      newChapterCount: 0,
      downloadedChapterList: outcome.downloadedChapterList,
    };
    this.deps.store.upsertFavorite(updated);
    return {
      favorite: updated,
      outcome: 'checked',
      newChapters: [],
      queuedDownloads: 0,
      transferIngest: true,
      importOutcome: before === undefined ? 'created' : 'updated',
    };
  }

  /** All favorites (scheduler input / listing). */
  public listFavorites(): FavoriteRow[] {
    return this.deps.store.listFavorites();
  }

  /** The underlying store (service-layer CRUD needs direct row access). */
  public storeView(): FavoritesEngineDeps['store'] {
    return this.deps.store;
  }
}

/** Field-wise favorite equality (import idempotency: 'unchanged' verdict). */
function favoriteRowsEqual(a: FavoriteRow, b: FavoriteRow): boolean {
  return (
    a.mangaKey === b.mangaKey &&
    a.moduleId === b.moduleId &&
    a.url === b.url &&
    a.title === b.title &&
    a.status === b.status &&
    a.currentChapter === b.currentChapter &&
    a.lastCheck === b.lastCheck &&
    a.lastUpdated === b.lastUpdated &&
    a.autoDownload === b.autoDownload &&
    a.newChapterCount === b.newChapterCount &&
    (a.downloadedChapterList ?? '') === (b.downloadedChapterList ?? '') &&
    (a.saveTo ?? '') === (b.saveTo ?? '') &&
    a.enabled === b.enabled &&
    a.dateAdded === b.dateAdded
  );
}

/** The scheduler identity input for one favorite row. */
export function schedulerView(favorite: FavoriteRow): { mangaKey: string; intervalMs?: number } {
  return { mangaKey: favorite.mangaKey };
}

/** `LowerCase(ModuleID+Link)` — the favorites :id. */
export function favoriteId(moduleId: string, url: string): string {
  return downloadedChaptersKey(moduleId, url);
}

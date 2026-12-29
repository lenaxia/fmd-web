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

import type { InfoService, JobCreateInput, NormalizedInfo } from '../../api/services.js';
import { ApiError } from '../../api/errors.js';
import {
  asciiLowerCase,
  downloadedChaptersKey,
  linesToText,
  mergeCaseInsensitive,
  splitTextLines,
} from '../library/merge.js';
import type { FavoriteRow, LibraryStore } from '../library/store.js';
import type { HostPacerPort } from '../host-pacing.js';
import { doCheck } from './do-check.js';
import { missingChapters, newChapters } from './diff.js';

/**
 * [upgrade-seed] F18: quiet seed listings (marking nothing known) in a row that clear the
 * marker even when the merged seed stays below the 0.4.x count (a
 * series that really lost chapters). A truncation has to repeat this
 * many times in a row, identically, to leak part of the backlog.
 */
export const KNOWN_SEED_AGREEING_STREAK = 3;

/** [upgrade-seed] Why a seed check kept the marker (see `onKnownSeed`). */
export interface KnownSeedPending {
  readonly bar: number;
  readonly known: number;
  readonly agrees: boolean;
}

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
    | 'recordFavoriteCheck'
    | 'mergeFavoriteDownloadedList'
    | 'getFavoriteAnnouncedList'
    | 'mergeFavoriteAnnouncedList'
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
  /**
   * One auto-download enqueue failed (the remaining chapters still
   * enqueue; the failed one is not marked known, so the next check
   * retries it). Absent = silently skipped (hermetic tests).
   */
  readonly onEnqueueError?: (favorite: FavoriteRow, chapterLink: string, error: unknown) => void;
  /**
   * [upgrade-seed] A pre-0.5 favorite's first successful check stored
   * the live list as known (`chapters` links) instead of reporting it as
   * new. Absent = silent (hermetic tests); the assembly logs it.
   * `pending` is set when the links were merged but the marker stays
   * (TLA+ FavoritesPipe F17/F18): `bar` = the stored 0.4.x count,
   * `known` = distinct links seeded so far, `agrees` = this listing
   * added nothing to the seed.
   */
  readonly onKnownSeed?: (favorite: FavoriteRow, chapters: number, pending?: KnownSeedPending) => void;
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
  private readonly checksInFlight = new Map<string, Promise<FavoriteCheckResult>>();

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
  public checkFavorite(mangaKey: string): Promise<FavoriteCheckResult> {
    // [check-races] Single-flight per favorite (TLA+ FavoritesPipe
    // FixSingleFlight): the scheduler, check-now and the batch all land
    // here, and a request for a favorite whose check is in flight JOINS
    // that check instead of fetching (and enqueueing) a second time.
    // FMD2 gets the same exclusion from the item status: a favorite is
    // only queued for a check while STATUS_IDLE
    // (uFavoritesManager.pas:844-846, :866-868).
    const inFlight = this.checksInFlight.get(mangaKey);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const check = this.runCheck(mangaKey).finally((): void => {
      this.checksInFlight.delete(mangaKey);
    });
    this.checksInFlight.set(mangaKey, check);
    return check;
  }

  private async runCheck(mangaKey: string): Promise<FavoriteCheckResult> {
    const snapshot = this.deps.store.getFavorite(mangaKey);
    if (snapshot === undefined) {
      throw new ApiError(404, 'not_found', `unknown favorite: ${mangaKey}`);
    }
    if (snapshot.url === '') {
      // :332-334 — a link-less favorite exits before anything happens.
      return { favorite: snapshot, outcome: 'skipped', newChapters: [], queuedDownloads: 0, transferIngest: false };
    }
    // [pipe-health] per-host pacing before the live fetch (§2 PIPE).
    if (this.deps.pacer !== undefined) {
      await this.deps.pacer.acquire(snapshot.moduleId);
    }
    const live = await this.deps.info.getInfo(snapshot.moduleId, snapshot.url);
    // [check-races] FixFreshRow: everything after the awaits works off
    // the row as it is NOW. A favorite deleted (or transferred away)
    // mid-check stays gone; a mid-check edit (disable, auto-download
    // off, rename, save-to) is neither reverted nor ignored. Nothing
    // below awaits, so the row cannot change again before the writes.
    const favorite = this.deps.store.getFavorite(mangaKey);
    if (favorite === undefined) {
      return { favorite: snapshot, outcome: 'skipped', newChapters: [], queuedDownloads: 0, transferIngest: false };
    }
    // [upgrade-seed] A favorite carried over from a pre-0.5 data dir with
    // an empty known list (marked once by the schema step) is SEEDED by
    // its first check, not diffed: the live list becomes known, exactly
    // what FMD2's add stores (uFavoritesManager.pas:1213-1232) and what
    // 0.5's add path does — no inbox rows, no downloads. An empty live
    // list (a scrape that returned nothing) changes nothing.
    // While the marker is set, later checks seed by chapter POSITION
    // (story 48, TLA+ FavoritesPipe F17/F18), see seedPending().
    let diffed = favorite;
    let seedBar: number | undefined;
    if (favorite.knownSeedPending === true) {
      const seed = this.seedPending(mangaKey, favorite, live);
      if (seed.tailNew === 0) {
        return { favorite: seed.row, outcome: 'checked', newChapters: [], queuedDownloads: 0, transferIngest: false };
      }
      // chapters that appeared after the seed: a normal check of the rest
      diffed = seed.row;
      seedBar = seed.row.knownSeedPending === true ? seed.bar : undefined;
    }
    // [seed-known] The ledger is read AFTER the live fetch: a concurrent
    // check of the same favorite that enqueued (and dual-wrote) while
    // this one awaited is visible here, so its chapters are not
    // re-detected and re-enqueued.
    const ledgerChapterList = this.deps.store.getDownloadedChapters(favorite.moduleId, favorite.url);
    const outcome = doCheck({ ...diffed, ledgerChapterList }, live, this.now());
    const newChapterSet = newChapters(
      live.chapterLinks,
      live.chapterNames,
      diffed.downloadedChapterList ?? '',
      ledgerChapterList,
    );

    // Immediate favorite update (:346-348, :376-380) — BEFORE any
    // download bookkeeping, exactly FMD2's order. Only the columns the
    // check owns are written (never the whole row). The §5.8 coverLink
    // rides along (covers live-defect): the favorites grid renders
    // covers through the same-origin proxy off the STORED url — an
    // empty live cover never clobbers a previously captured one.
    this.deps.store.recordFavoriteCheck(mangaKey, {
      // a seed still pending keeps its 0.4.x bar (F18)
      ...(seedBar === undefined ? { currentChapter: outcome.currentChapter } : {}),
      status: outcome.status,
      lastCheck: outcome.lastCheck,
      ...(outcome.lastUpdated !== undefined ? { lastUpdated: outcome.lastUpdated } : {}),
      newChapterCount: outcome.newChapterPositions.length,
      ...(outcome.transferIngest ? { downloadedChapterList: outcome.downloadedChapterList } : {}),
      ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
    });
    const updated = this.deps.store.getFavorite(mangaKey) ?? favorite;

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
    // [check-races] FixAnnounce: a chapter is fed ONCE per favorite. The
    // favorite's own announced list is the truth, not the inbox rows —
    // the hourly purge drops acknowledged rows after 30 days, and a
    // not-downloaded chapter of a non-auto favorite stays in the diff
    // (FMD2's badge semantics), so without this it came back as new.
    if (newChapterSet.length > 0 && this.deps.inbox !== undefined) {
      const announced = new Set(
        splitTextLines(this.deps.store.getFavoriteAnnouncedList(mangaKey)).map(asciiLowerCase),
      );
      const toAnnounce = newChapterSet.filter((chapter) => !announced.has(asciiLowerCase(chapter.link)));
      if (toAnnounce.length > 0) {
        try {
          this.deps.inbox.recordNewChapters(updated, toAnnounce, this.now());
          this.deps.store.mergeFavoriteAnnouncedList(
            mangaKey,
            linesToText(toAnnounce.map((chapter) => chapter.link)),
          );
        } catch {
          // recorded nowhere — the check itself already persisted fine
          // (and the chapters stay un-announced, so the next check retries)
        }
      }
    }

    // Auto-download: queue every new chapter through the Phase-3
    // pipeline, then dual-write the merged list (:1131-1133). The
    // decision and every payload field come from the CURRENT row, so
    // turning auto-download off mid-check enqueues nothing. The enqueue
    // payload carries the favorite's mangaKey so the per-chapter
    // completion ledger write updates the favorite side too, and its
    // save-to: FMD2 copies `FavoriteInfo.SaveTo` into the task's
    // `DownloadInfo.SaveTo` (uFavoritesManager.pas:1100).
    if (favorite.autoDownload === true && newChapterSet.length > 0) {
      const queuedLinks: string[] = [];
      for (const chapter of newChapterSet) {
        // One failed enqueue never skips the rest. A chapter that did not
        // enqueue is not dual-written either, so the next check retries it.
        try {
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
            ...(favorite.saveTo !== undefined && favorite.saveTo !== '' ? { saveTo: favorite.saveTo } : {}),
          });
          queuedLinks.push(chapter.link);
        } catch (error: unknown) {
          this.deps.onEnqueueError?.(favorite, chapter.link, error);
        }
      }
      const merged = this.dualWriteNewChapters(updated, queuedLinks);
      return { favorite: merged, outcome: 'checked', newChapters: newChapterSet, queuedDownloads: queuedLinks.length, transferIngest: false };
    }

    return { favorite: updated, outcome: 'checked', newChapters: newChapterSet, queuedDownloads: 0, transferIngest: false };
  }

  /**
   * [upgrade-seed] One check of a favorite whose upgrade seed is pending
   * (story 48, TLA+ FavoritesPipe F17/F18 FixSeedSet). A pre-0.5 store
   * knows only the chapter COUNT its last check saw (`currentChapter`,
   * the bar — never lowered here or by checkMissing), not which
   * chapters. FMD2 lists are oldest-first: modules reverse newest-first
   * pages (e.g. `MANGAINFO.ChapterLinks.Reverse()`, 99 of 418 FMD2
   * modules) and the download numbering is the list ordinal
   * (uSilentThread.pas:338), so a new chapter appears AFTER every known
   * one. Per listing:
   * - the first seed (nothing known yet) marks the whole listing known;
   * - a link positioned before the last known link is an OLD chapter a
   *   truncated listing had dropped: marked known (F18b);
   * - a link after the last known link is NEW — except that, while the
   *   seed is still short of the bar, the first such links fill that
   *   shortfall (a first listing truncated at its tail, F17);
   * - the new ones are diffed normally by the caller (inbox, downloads):
   *   a chapter that appears after the first post-upgrade check is
   *   never absorbed while the seed holds the bar, even if the listing
   *   grows at every check.
   * The marker clears on a listing that marks nothing known while the
   * seed holds the bar, or after KNOWN_SEED_AGREEING_STREAK such
   * listings in a row (a series that really shrank below the bar).
   */
  private seedPending(
    mangaKey: string,
    favorite: FavoriteRow,
    live: NormalizedInfo,
  ): { readonly row: FavoriteRow; readonly tailNew: number; readonly bar: number } {
    const bar = favorite.currentChapter ?? 0;
    const links = live.chapterLinks;
    if (links.length === 0) {
      // keeps the list, the count, the marker and the streak
      this.deps.store.recordFavoriteCheck(mangaKey, {
        status: live.status,
        lastCheck: this.now(),
        newChapterCount: 0,
        ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
      });
      return { row: this.deps.store.getFavorite(mangaKey) ?? favorite, tailNew: 0, bar };
    }
    const knownList = favorite.downloadedChapterList ?? '';
    const known = new Set(splitTextLines(knownList).map(asciiLowerCase));
    let lastKnown = -1;
    links.forEach((link, i): void => {
      if (known.has(asciiLowerCase(link))) {
        lastKnown = i;
      }
    });
    // A listing that shares no link with a non-empty seed cannot be placed
    // (a page of only unseen chapters, a changed URL scheme): it seeds and
    // announces nothing, until KNOWN_SEED_AGREEING_STREAK of them in a row
    // re-seed from scratch (so a changed URL scheme cannot pin the marker).
    const unplaced = lastKnown === -1 && known.size > 0;
    const reseed = unplaced && (favorite.knownSeedStreak ?? 0) + 1 >= KNOWN_SEED_AGREEING_STREAK;
    if (unplaced && !reseed) {
      this.deps.store.recordFavoriteCheck(mangaKey, {
        status: live.status,
        lastCheck: this.now(),
        newChapterCount: 0,
        knownSeedPending: true,
        knownSeedStreak: (favorite.knownSeedStreak ?? 0) + 1,
        ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
      });
      return { row: this.deps.store.getFavorite(mangaKey) ?? favorite, tailNew: 0, bar };
    }
    const seen = new Set<string>();
    const absorbed: string[] = [];
    const tail: string[] = [];
    links.forEach((link, i): void => {
      const key = asciiLowerCase(link);
      if (known.has(key) || seen.has(key)) {
        return;
      }
      seen.add(key);
      if (lastKnown === -1 || i < lastKnown) {
        absorbed.push(link);
      } else {
        tail.push(link);
      }
    });
    const fill = Math.max(0, bar - (known.size + absorbed.length));
    absorbed.push(...tail.slice(0, fill));
    const tailNew = Math.max(0, tail.length - fill);
    const seeded = known.size + absorbed.length;
    const quiet = lastKnown !== -1 && absorbed.length === 0;
    // (a re-seed is not quiet: lastKnown is -1, so it resets the streak)
    const streak = quiet ? (favorite.knownSeedStreak ?? 0) + 1 : 0;
    const complete = quiet && (seeded >= bar || streak >= KNOWN_SEED_AGREEING_STREAK);
    this.deps.store.recordFavoriteCheck(mangaKey, {
      status: live.status,
      lastCheck: this.now(),
      newChapterCount: 0,
      // The real count once seeded. Until then the bar is never lowered,
      // and raised only by a seed that marked the whole listing (nothing
      // was known): a bar raised later would make growth fill it.
      ...(complete
        ? { currentChapter: links.length }
        : lastKnown === -1 && links.length > bar
          ? { currentChapter: links.length }
          : {}),
      ...(absorbed.length > 0
        ? { downloadedChapterList: mergeCaseInsensitive(knownList, linesToText(absorbed)) }
        : {}),
      ...(complete ? { knownSeedPending: false } : { knownSeedPending: true, knownSeedStreak: streak }),
      ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
    });
    const row = this.deps.store.getFavorite(mangaKey) ?? favorite;
    if (absorbed.length > 0 || !complete) {
      this.deps.onKnownSeed?.(row, absorbed.length, complete ? undefined : { bar, known: seeded, agrees: quiet });
    }
    return { row, tailNew, bar };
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
    // [check-races] FixFreshRow, as in checkFavorite: diff the row as it
    // is now, write only the check's columns, never resurrect a delete.
    const fresh = this.deps.store.getFavorite(mangaKey);
    if (fresh === undefined) {
      return { favorite, outcome: 'skipped', missingChapters: [] };
    }
    const missing = missingChapters(live.chapterLinks, fresh.downloadedChapterList ?? '');
    this.deps.store.recordFavoriteCheck(mangaKey, {
      // Immediate count/status update (DoCheckMissing :421-422). F18: while
      // the upgrade seed is pending the count is its bar and stays as is.
      ...(fresh.knownSeedPending === true ? {} : { currentChapter: live.chapterLinks.length }),
      status: live.status,
      // DateLastChecked := now (:509).
      lastCheck: this.now(),
      ...(live.coverLink !== '' ? { coverLink: live.coverLink } : {}),
    });
    const updated = this.deps.store.getFavorite(mangaKey) ?? fresh;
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
    // [check-races] merged into the STORED list in place (UPDATE only) —
    // never a whole-row write-back (F4b: a later-finishing check used to
    // overwrite the list with its own snapshot).
    this.deps.store.mergeFavoriteDownloadedList(base.mangaKey, newText);
    return this.deps.store.getFavorite(base.mangaKey) ?? base;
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
      if (favorite.knownSeedPending === true) {
        // [upgrade-seed] the carried-over list is still the unseeded
        // pre-0.5 one — the marker moves with it to the new key.
        this.deps.store.recordFavoriteCheck(seed.mangaKey, { knownSeedPending: true });
      }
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
    // FixFreshRow (as in checkFavorite): the row is re-read after the
    // await. A favorite deleted or transferred away meanwhile stays
    // gone; a mid-transfer edit (rename, save-to, disable, auto-download)
    // carries over instead of being reverted to the pre-fetch snapshot.
    const fresh = this.deps.store.getFavorite(id);
    if (fresh === undefined) {
      throw new ApiError(404, 'not_found', `favorite ${id} was removed during the transfer`);
    }
    const outcome = doCheck({ ...seed, transferIngest: true }, live, this.now());
    const reloaded: FavoriteRow = {
      ...fresh,
      mangaKey: seed.mangaKey,
      moduleId: target.moduleId,
      url: target.url,
      newChapterCount: 0,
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
      if (existing?.knownSeedPending === true && seedList !== undefined) {
        // [upgrade-seed] the FMD2 file's downloaded list IS the known set
        // (MD_ImportToFavorites parity) — the unseeded marker is moot.
        this.deps.store.recordFavoriteCheck(mangaKey, { knownSeedPending: false });
      }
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
    // FixFreshRow: the row is rebuilt from what is stored NOW, not from
    // the pre-fetch snapshot. Fields edited meanwhile (save-to, enabled,
    // a rename or auto-download the import does not set) are kept, and a
    // chapter merged into the stored list meanwhile (a completion
    // dual-write) stays in it. A chapter REMOVED from the stored list
    // meanwhile comes back: the transfer branch marks every live chapter.
    const current = this.deps.store.getFavorite(mangaKey);
    if (before !== undefined && current === undefined) {
      // Deleted, or transferred to another site, during the fetch: the
      // re-import writes nothing (no resurrected row, no second favorite
      // for a series that moved), like the transfer path above.
      throw new ApiError(409, 'conflict', `favorite ${mangaKey} was removed during the import — skipped`);
    }
    const concurrentLinks =
      current?.downloadedChapterList !== undefined
        ? subtractCaseInsensitive(current.downloadedChapterList, before?.downloadedChapterList ?? '')
        : '';
    const updated: FavoriteRow = {
      ...(current !== undefined ? current : {}),
      mangaKey,
      moduleId: input.moduleId,
      url: input.url,
      ...(input.title !== undefined && input.title !== '' ? { title: input.title } : {}),
      autoDownload: input.autoDownload ?? current?.autoDownload ?? false,
      currentChapter: outcome.currentChapter,
      status: outcome.status,
      lastCheck: outcome.lastCheck,
      newChapterCount: 0,
      downloadedChapterList:
        concurrentLinks !== ''
          ? mergeCaseInsensitive(outcome.downloadedChapterList, concurrentLinks)
          : outcome.downloadedChapterList,
    };
    this.deps.store.upsertFavorite(updated);
    if (current?.knownSeedPending === true) {
      // [upgrade-seed] the transfer branch just stored every live chapter.
      this.deps.store.recordFavoriteCheck(mangaKey, { knownSeedPending: false });
    }
    return {
      favorite: updated,
      outcome: 'checked',
      newChapters: [],
      queuedDownloads: 0,
      transferIngest: true,
      importOutcome: current === undefined ? 'created' : 'updated',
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

/** The lines of `text` that `base` lacks (ASCII case-insensitive), as text. */
function subtractCaseInsensitive(text: string, base: string): string {
  const known = new Set(splitTextLines(base).map(asciiLowerCase));
  return linesToText(splitTextLines(text).filter((line): boolean => line !== '' && !known.has(asciiLowerCase(line))));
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

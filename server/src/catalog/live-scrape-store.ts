import {
  CatalogFallbackError,
  type CatalogBrowseQuery,
  type CatalogEntry,
  type CatalogFallbackRequest,
  type CatalogFallbackStore,
  type CatalogPage,
  type CatalogSearchQuery,
  type ModuleId,
  type UpdateLaneGate,
} from '@fmd/contract';
import { fmdLowerCase } from '../engine/facade.js';
import type { RegistrationRecord } from '../engine/facade.js';
import { CATALOG_PAGE_DEFAULT, CATALOG_PAGE_MAX, jdnToday } from '../sync/db/catalog-store.js';
import type { DirectoryWalkPort } from '../engine/facade.js';

/**
 * §6.8 live-scrape fallback read side — the SAME page shapes as the
 * catalog store (§6.4–§6.6) served from a per-module directory-walk
 * snapshot:
 *
 * - TTL cache (default 6 h, configurable): one walk per module per
 *   TTL window; the walk runs under the update-lane gate (§4 — never a
 *   download-lane slot) with per-module single-flight (concurrent cold
 *   requests share ONE walk; a queued waiter re-checks the cache under
 *   the slot it finally gets).
 * - `latest` keeps the WALK order (site directories are newest-first);
 *   `title` sorts NOCASE + link tiebreak — the same ordering as §6.6.
 * - `search` is the in-memory LIKE index over the snapshot (q terms
 *   ANDed across title/alttitles/summary, exact `status`, substring
 *   `genre` — the §10 search params), cursor-paginated with the
 *   catalog endpoints' opaque base64url offset scheme, query-bound.
 * - A failed walk throws {@link CatalogFallbackError}('walk_failed')
 *   and leaves the previous cache entry untouched — a caller never
 *   sees a partial page. Catalog arrival invalidates via
 *   {@link LiveScrapeCatalogStore.invalidate} and the API's lookup
 *   order flips the module back to `catalog` on its next request.
 * - Walk cancellation: every read may carry its browsing client's
 *   `signal`. A walk is shared by every client waiting on it, so it is
 *   cancelled only when the LAST waiter's signal aborts (a waiter with
 *   no signal pins it). A cancelled walk stops issuing module HTTP
 *   (see DirectoryWalkRequest), caches nothing, and is forgotten at
 *   once — the next request starts a fresh walk. A walk still queued
 *   for its lane slot when it is cancelled never starts.
 */

/** §6.8 default cache TTL: 6 hours. */
export const DEFAULT_LIVE_SCRAPE_TTL_MS = 6 * 60 * 60 * 1000;

/** Cursor genre-list separator (never occurs in a genre name). */
const CURSOR_GENRE_SEP = '\x1f';

interface CacheEntry {
  readonly entries: readonly CatalogEntry[];
  readonly fetchedAt: number;
}

/** One single-flight walk and the clients waiting on it. */
interface InflightWalk {
  readonly task: Promise<CacheEntry>;
  readonly controller: AbortController;
  waiters: number;
}

function cancelledError(): CatalogFallbackError {
  return new CatalogFallbackError(
    'walk_cancelled',
    'the browsing client went away before the live directory walk finished',
  );
}

export interface FmdClock {
  now(): number;
}

export const systemClock: FmdClock = { now: (): number => Date.now() };

export interface LiveScrapeStoreOptions {
  /** The module-API walk (EngineDirectoryWalker; tests inject doubles). */
  readonly walk: DirectoryWalkPort;
  /** Registry rows provider (the §6.8 capability gate). */
  readonly modules: () => readonly RegistrationRecord[];
  /** §4 update-lane slot budget (scrapes NEVER take download slots). */
  readonly laneGate: UpdateLaneGate;
  /** Cache TTL (default {@link DEFAULT_LIVE_SCRAPE_TTL_MS}). */
  readonly ttlMs?: number;
  /** Clock injection (TTL tests). */
  readonly clock?: FmdClock;
}

function pageLimit(limit: number | undefined): number {
  return Math.min(CATALOG_PAGE_MAX, Math.max(1, Math.trunc(limit ?? CATALOG_PAGE_DEFAULT)));
}

/** SQLite COLLATE NOCASE parity: ASCII A-Z fold + link tiebreak. */
function byTitleOrder(a: CatalogEntry, b: CatalogEntry): number {
  const ta = fmdLowerCase(a.title);
  const tb = fmdLowerCase(b.title);
  if (ta !== tb) {
    return ta < tb ? -1 : 1;
  }
  if (a.link !== b.link) {
    return a.link < b.link ? -1 : 1;
  }
  return 0;
}

/** FPC Pos-parity LIKE probe: ASCII-folded substring containment. */
function likeContains(haystack: string, needle: string): boolean {
  if (needle === '') {
    return true;
  }
  return fmdLowerCase(haystack).includes(fmdLowerCase(needle));
}

// ── cursor encoding (the catalog endpoints' scheme: opaque base64url JSON) ──

interface OffsetCursor {
  o: number;
}

interface SearchCursor {
  q: string;
  o: number;
  g?: string;
  s?: string;
  /** FMD2 filter-panel bindings (parity with the catalog store's cursor). */
  a?: string;
  ar?: string;
  sm?: string;
  gs?: string;
  gm?: 'all' | 'any';
  nd?: number;
}

function encodeOffsetCursor(offset: number): string {
  const payload: OffsetCursor = { o: offset };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function encodeSearchCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeSearchCursor(cursor: string): SearchCursor {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new Error('malformed cursor');
  }
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('malformed cursor');
  }
  const record = payload as Partial<SearchCursor>;
  if (typeof record.o !== 'number' || !Number.isInteger(record.o) || record.o < 0) {
    throw new Error('malformed cursor');
  }
  if (typeof record.q !== 'string') {
    throw new Error('malformed cursor');
  }
  const out: SearchCursor = { q: record.q, o: record.o };
  if (typeof record.g === 'string') {
    out.g = record.g;
  }
  if (typeof record.s === 'string') {
    out.s = record.s;
  }
  return out;
}

export class LiveScrapeCatalogStore implements CatalogFallbackStore {
  private readonly walkFn: DirectoryWalkPort;
  private readonly modules: () => readonly RegistrationRecord[];
  private readonly laneGate: UpdateLaneGate;
  private readonly ttlMs: number;
  private readonly clock: FmdClock;
  private readonly cache = new Map<ModuleId, CacheEntry>();
  private readonly walking = new Map<ModuleId, InflightWalk>();

  constructor(options: LiveScrapeStoreOptions) {
    this.walkFn = options.walk;
    this.modules = options.modules;
    this.laneGate = options.laneGate;
    this.ttlMs = options.ttlMs ?? DEFAULT_LIVE_SCRAPE_TTL_MS;
    this.clock = options.clock ?? systemClock;
  }

  /** Cache diagnostics (observability/tests). */
  get cachedModules(): readonly ModuleId[] {
    return [...this.cache.keys()];
  }

  supports(catalogId: ModuleId): boolean {
    const row = this.modules().find((m) => m.id === catalogId);
    return row?.capabilities.live_scrape_fallback === true;
  }

  async latest(
    catalogId: ModuleId,
    query: CatalogBrowseQuery = {},
    request: CatalogFallbackRequest = {},
  ): Promise<CatalogPage> {
    const { entries } = await this.entriesFor(catalogId, request.signal);
    return this.paginateBrowse(entries, query);
  }

  async byTitle(
    catalogId: ModuleId,
    query: CatalogBrowseQuery = {},
    request: CatalogFallbackRequest = {},
  ): Promise<CatalogPage> {
    const { entries } = await this.entriesFor(catalogId, request.signal);
    return this.paginateBrowse([...entries].sort(byTitleOrder), query);
  }

  async search(
    catalogId: ModuleId,
    query: CatalogSearchQuery,
    request: CatalogFallbackRequest = {},
  ): Promise<CatalogPage> {
    const { entries } = await this.entriesFor(catalogId, request.signal);
    const rawQuery = query.query ?? '';
    const status = query.status;
    const genre = query.genre ?? '';
    const authors = query.authors ?? '';
    const artists = query.artists ?? '';
    const summary = query.summary ?? '';
    const genres = query.genres ?? [];
    const genresMode = query.genresMode ?? 'all';
    const newDays = query.newDays;
    const limit = pageLimit(query.limit);

    // Cursor binding mirrors the catalog FTS store: a cursor carries the
    // query (and FULL filter state) it was issued for — reuse against
    // another combination is a 400-class error, never a silent re-page.
    let offset = Math.max(0, (Math.max(1, Math.trunc(query.page ?? 1)) - 1) * limit);
    if (query.cursor !== undefined && query.cursor !== '') {
      const decoded = decodeSearchCursor(query.cursor);
      if (decoded.q !== rawQuery) {
        throw new Error('cursor does not match the issued query');
      }
      if (decoded.g !== undefined && decoded.g !== genre) {
        throw new Error('cursor does not match the issued genre filter');
      }
      if (decoded.s !== undefined && decoded.s !== (status ?? '')) {
        throw new Error('cursor does not match the issued status filter');
      }
      if (decoded.a !== undefined && decoded.a !== authors) {
        throw new Error('cursor does not match the issued authors filter');
      }
      if (decoded.ar !== undefined && decoded.ar !== artists) {
        throw new Error('cursor does not match the issued artists filter');
      }
      if (decoded.sm !== undefined && decoded.sm !== summary) {
        throw new Error('cursor does not match the issued summary filter');
      }
      if (decoded.gs !== undefined || decoded.gm !== undefined) {
        const wantKey = genres.length > 0 ? genres.join(CURSOR_GENRE_SEP) : '';
        if (decoded.gs !== wantKey || (decoded.gm ?? 'all') !== genresMode) {
          throw new Error('cursor does not match the issued genre filters');
        }
      }
      if (decoded.nd !== undefined && decoded.nd !== newDays) {
        throw new Error('cursor does not match the issued only-new window');
      }
      offset = decoded.o;
    }

    const terms = rawQuery
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t !== '');
    const newThreshold = newDays === undefined ? undefined : jdnToday() - newDays;
    const filtered = entries.filter((entry) => {
      const haystack = `${entry.title} ${entry.alttitles} ${entry.summary}`;
      if (!terms.every((term) => likeContains(haystack, term))) {
        return false;
      }
      if (status !== undefined && status !== '' && entry.status !== status) {
        return false;
      }
      if (authors !== '' && !likeContains(entry.authors, authors)) {
        return false;
      }
      if (artists !== '' && !likeContains(entry.artists, artists)) {
        return false;
      }
      if (summary !== '' && !likeContains(entry.summary, summary)) {
        return false;
      }
      // genres ANY → OR of contains, ALL → AND (FMD2 rbAny/rbAll).
      if (genres.length > 0) {
        const matches = genres.map((g): boolean => likeContains(entry.genres, g));
        const hit = genresMode === 'any' ? matches.some(Boolean) : matches.every(Boolean);
        if (!hit) {
          return false;
        }
      }
      if (newThreshold !== undefined && entry.jdn <= newThreshold) {
        return false;
      }
      return genre === '' || likeContains(entry.genres, genre);
    });
    // Deterministic order (the live index has no FTS rank): NOCASE title.
    const ordered = [...filtered].sort(byTitleOrder);

    const slice = ordered.slice(offset, offset + limit + 1);
    const hasMore = slice.length > limit;
    const page: CatalogPage = {
      entries: hasMore ? slice.slice(0, limit) : slice,
      total: ordered.length,
    };
    if (hasMore) {
      const cursor: SearchCursor = { q: rawQuery, o: offset + limit };
      if (genre !== '') {
        cursor.g = genre;
      }
      if (status !== undefined && status !== '') {
        cursor.s = status;
      }
      if (authors !== '') {
        cursor.a = authors;
      }
      if (artists !== '') {
        cursor.ar = artists;
      }
      if (summary !== '') {
        cursor.sm = summary;
      }
      if (genres.length > 0) {
        cursor.gs = genres.join(CURSOR_GENRE_SEP);
        cursor.gm = genresMode;
      }
      if (newDays !== undefined) {
        cursor.nd = newDays;
      }
      return { ...page, nextCursor: encodeSearchCursor(cursor) };
    }
    return page;
  }

  invalidate(catalogId: ModuleId): void {
    this.cache.delete(catalogId);
    this.walking.delete(catalogId);
  }

  /** Cache snapshot (single-flight shared): hit within TTL, else ONE
   * walk under the update-lane gate, joined by every concurrent waiter. */
  private async entriesFor(catalogId: ModuleId, signal: AbortSignal | undefined): Promise<CacheEntry> {
    if (signal?.aborted === true) {
      throw cancelledError();
    }
    const now = this.clock.now();
    const cached = this.cache.get(catalogId);
    if (cached !== undefined && now - cached.fetchedAt < this.ttlMs) {
      return cached;
    }
    let inflight = this.walking.get(catalogId);
    if (inflight === undefined) {
      const controller = new AbortController();
      const task = this.refresh(catalogId, controller.signal);
      const walk: InflightWalk = { task, controller, waiters: 0 };
      inflight = walk;
      this.walking.set(catalogId, walk);
      // Settled with nobody left waiting (cancelled) must not surface as
      // an unhandled rejection; each waiter observes the task itself.
      task.then(
        (): void => undefined,
        (): void => undefined,
      ).finally((): void => {
        if (this.walking.get(catalogId) === walk) {
          this.walking.delete(catalogId);
        }
      });
    }
    return this.waitOn(catalogId, inflight, signal);
  }

  /** Join a walk as one waiter; leaving (abort) cancels the walk only
   * when this was its last waiter. */
  private waitOn(catalogId: ModuleId, walk: InflightWalk, signal: AbortSignal | undefined): Promise<CacheEntry> {
    walk.waiters += 1;
    if (signal === undefined) {
      return walk.task;
    }
    return new Promise<CacheEntry>((resolve, reject): void => {
      const onAbort = (): void => {
        walk.waiters -= 1;
        if (walk.waiters === 0) {
          walk.controller.abort();
          // Forget it now: a new request starts a fresh walk instead of
          // joining one that is winding down.
          if (this.walking.get(catalogId) === walk) {
            this.walking.delete(catalogId);
          }
        }
        reject(cancelledError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      walk.task.then(
        (entry): void => {
          signal.removeEventListener('abort', onAbort);
          resolve(entry);
        },
        (cause: unknown): void => {
          signal.removeEventListener('abort', onAbort);
          reject(cause);
        },
      );
    });
  }

  /** One walk under an update-lane slot; the double-check under the
   * slot covers waiters whose cache was refreshed while they queued. */
  private async refresh(catalogId: ModuleId, signal: AbortSignal): Promise<CacheEntry> {
    const release = await this.laneGate.acquire();
    if (release === null) {
      throw new CatalogFallbackError(
        'lane_closed',
        'the live-scrape update lane is shutting down — browse request not served',
      );
    }
    try {
      // Every waiter left while this walk queued for its slot.
      if (signal.aborted) {
        throw cancelledError();
      }
      const now = this.clock.now();
      const cached = this.cache.get(catalogId);
      if (cached !== undefined && now - cached.fetchedAt < this.ttlMs) {
        return cached;
      }
      const entries = await this.walkFn.walk(catalogId, { signal });
      const fresh: CacheEntry = { entries, fetchedAt: this.clock.now() };
      this.cache.set(catalogId, fresh);
      return fresh;
    } finally {
      release();
    }
  }

  /** Offset paging identical to the §6.6 ordered pages (limit clamp +
   * `{o}` offset cursor + total). */
  private paginateBrowse(ordered: readonly CatalogEntry[], query: CatalogBrowseQuery): CatalogPage {
    const limit = pageLimit(query.limit);
    const offset =
      query.offset !== undefined
        ? Math.max(0, Math.trunc(query.offset))
        : (Math.max(1, Math.trunc(query.page ?? 1)) - 1) * limit;
    const slice = ordered.slice(offset, offset + limit + 1);
    const hasMore = slice.length > limit;
    const page: CatalogPage = { entries: hasMore ? slice.slice(0, limit) : slice, total: ordered.length };
    if (hasMore) {
      return { ...page, nextCursor: encodeOffsetCursor(offset + limit) };
    }
    return page;
  }
}

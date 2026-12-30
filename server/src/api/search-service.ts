/**
 * All-sites union search (FMD2 cbSearchFromAllSites parity).
 *
 * FMD2 ground truth (frmMain.pas:3411-3416): checking
 * `cbSearchFromAllSites` sets `dataProcess.FilterAllSites := True` and
 * assigns EVERY enabled site into `SitesList` — the filter then runs
 * as a UNION across all INSTALLED local catalog DBs (never live
 * scraping), and every result row carries its source website
 * (frmMain.pas:5170 vtMangaListGetHint prepends `RS_InfoWebsite` +
 * the module name when FilterAllSites).
 *
 * This service reproduces that union over the §6.4–§6.6 CatalogStore
 * read side, RANKED and DEDUPED:
 *
 * - Participation: every ENABLED module with an installed catalog
 *   (`CatalogStore.getMeta` receipt). Enabled sites without a catalog
 *   are EXCLUDED and surfaced as `excluded[]` (reason `no-catalog`) so
 *   the UI chip can explain why — parity: FMD2 unions installed DBs.
 * - Fan-out: `Promise.allSettled` over per-site FTS searches; a
 *   rejected site becomes a typed `SiteSearchFailure` (partial state:
 *   the rest of the union still returns, never silent, never a full
 *   failure).
 * - RANKING (see `search-ranking.ts`): each page's pool is ordered by
 *   the deterministic relevance ladder — exact title match, prefix,
 *   word-boundary, substring, then filter-only matches — with
 *   chapter-count and site-name tiebreaks, and zero-chapter /
 *   "Updating" rows de-prioritized (never hidden). Catalog-only: the
 *   scoring runs server-side over the local index, no network.
 * - DEDUP at the union boundary, keyed on (siteId, canonical title):
 *   the ladder-best row of a family is emitted, its siblings are
 *   consumed silently (duplicate entries INSIDE a catalog — the FMD2-DB
 *   masterlists carry the same series under multiple link rows). A
 *   bounded family-digest ledger extends the sibling suppression across
 *   pages; the web layer additionally dedups the accumulated walk on
 *   the same key.
 * - Per-site windows: each lane reads the fixed POSITION window
 *   [scanStart, scanStart + K) of its store stream (K = 2 × limit),
 *   through the store's PUBLIC cursor semantics (`nextCursor` +
 *   `limit`, never its private encoding): reads start at the lane's
 *   ANCHOR, a stream position less than a window behind scanStart plus
 *   the store cursor that resumes there (story 59 — the store's cursor
 *   is a keyset seek, so a page costs the same at any depth; `page: n`
 *   was an OFFSET read that got slower with every page). Catalogs are
 *   read-only after install (§6.4 invariant), so per-site orderings are
 *   stable and windowed reads never shift under a cursor.
 * - EXACT walk accounting (A-P1-1): every row is identified by its
 *   stream position. `scanStart` is the first position not yet
 *   emitted-or-consumed; the positions emitted or consumed AHEAD of it
 *   are carried explicitly. Because the window is position-bounded,
 *   those positions always lie inside [scanStart, scanStart + K), so
 *   the set is bounded by K and never has to forget anything (the v2
 *   walk bounded a DIGEST ledger instead and, behind a low-ranked head
 *   row that stayed deferred, forgot emitted rows and served them
 *   again — the live "Showing 260 of 159" loop). Consequences: no row
 *   is ever served twice, every page that issues a cursor emitted
 *   `limit` new rows (so the cursor strictly advances and the walk
 *   terminates after at most ⌈rows / limit⌉ + 1 pages), and every
 *   matching row surfaces exactly once (siblings excepted).
 * - Order (story 56): the whole walk is in ladder order, not just
 *   each page. Each site streams in the ladder order itself (`order:
 *   'relevance'` on the catalog store — FMD2's own all-sites list is
 *   site-APPENDED, so this is the web adaptation's own contract), and
 *   the take is bounded by the MERGE FRONTIER (mergeFrontierTake): a
 *   row is emitted only when it ranks at or before every live lane's
 *   last-served row, so no unseen row can outrank it. That is a k-way
 *   merge of sorted streams: concatenated pages are non-decreasing
 *   under compareRankedEntries, and the stream is a deterministic
 *   function of the per-site scan state. The cursor (below) owns
 *   exactly-once + termination; the order rides on it unchanged.
 * - Union cursor: a FIXED-SIZE opaque id (`w1.` + 22 base64url chars)
 *   naming walk state kept server-side ({@link UnionWalkStore}, 30 min
 *   TTL, bounded) — `{ k, s }` where `k` binds the FULL issued filter
 *   state and `s` is the per-lane state `[siteId, dbSha, scanStart,
 *   [offset, …], [titleDigest, …], anchor]` (sorted by siteId — the id is a
 *   digest of it, so bytes are canonical under permutation). The state
 *   grows with the number of catalogs; inline (v3) it reached HTTP 431
 *   at 4 catalogs × limit=100. `dbSha` binds each lane to the catalog
 *   its positions index into: a re-installed catalog (sync) is the
 *   typed restart signal, as is an expired position. `limit` is NOT
 *   bound: positions are page-size-independent. Inline v1–v3 cursors
 *   are a typed 400.
 */
import { createHash } from 'node:crypto';
import type { CatalogEntry, CatalogMeta, CatalogStore } from '@fmd/contract';
import type { ModuleService } from './services.js';
import { ApiError } from './errors.js';
import { isValidCatalogId } from '../sync/db/catalog-store.js';
import {
  canonicalTitle,
  compareRankedEntries,
  isDeprioritized,
  titleDigest,
  titleMatchTier,
  type MatchTier,
} from './search-ranking.js';
import type {
  AllSitesSearchResponseT,
  ExcludedSiteT,
  SearchEntryT,
  SearchFacetT,
  SiteSearchFailureT,
} from './schemas.js';

/** The typed partial-failure row (see {@link SiteSearchFailureSchema}). */
export type SiteSearchFailure = SiteSearchFailureT;

/** Union search input (route-normalized; schemas.ts owns the wire zod). */
export interface UnionSearchInput {
  readonly q?: string;
  readonly status?: string;
  readonly genres?: readonly string[];
  /** `!`-prefixed custom genres — NOT LIKE excludes (audit (b)2 fix). */
  readonly genresExclude?: readonly string[];
  readonly genresMode?: 'all' | 'any';
  readonly authors?: string;
  readonly artists?: string;
  readonly summary?: string;
  readonly newDays?: number;
  /**
   * [fuzzy-javelin-pearls] The scope selector (D1 §2 ENTER): `all`
   * (default — every enabled site with an installed catalog), or a
   * SCOPED query (`preferred` allowlist / `specific` multi-select)
   * where `sites` carries the ROUTE-RESOLVED ordered id list (the
   * allowlist order for preferred, the caller's order for specific —
   * the canonical order, D1 §3). The route validates membership; the
   * service treats `sites` as authoritative whenever scope ≠ all.
   */
  readonly scope?: 'all' | 'preferred' | 'specific';
  readonly sites?: readonly string[];
  readonly cursor?: string;
  readonly limit: number;
}

/** Union search page (the AllSitesSearchResponse wire shape). */
export type UnionSearchPage = AllSitesSearchResponseT;

/**
 * The internal ranked row: a catalog entry tagged with its source site
 * plus the server-computed ranking fields (the wire `relevance`
 * object is materialized once, at response assembly).
 */
export interface RankedSearchEntry extends CatalogEntry {
  readonly site: string;
  readonly siteName: string;
  /** Ladder tier of the row's TITLE under the issued free-text query. */
  readonly tier: MatchTier;
  /** True for zero-chapter / "Updating" rows (sunk, never hidden). */
  readonly deprioritized: boolean;
}

// ── union cursor (opaque, query-bound, server-side walk state) ──────

/**
 * One lane of the walk state: [siteId, catalog dbSha, scanStart,
 * consumed offsets, digests, anchor]. The offsets (ascending, relative
 * to scanStart, each < the window width) are the positions already
 * emitted or consumed ahead of the scan start; the digest ledger is the
 * FIFO of EMITTED families (most recent last), capped at the window
 * width per lane (sibling suppression only — never the duplicate
 * guard). The dbSha is the catalog the positions index into. The anchor
 * `[position, store cursor]` (null = position 0) is where the lane's
 * next read starts — at or before scanStart, see {@link LaneAnchor}.
 */
type WalkLane = readonly [
  string,
  string,
  number,
  readonly number[],
  readonly string[],
  readonly [number, string] | null,
];

/** The walk state a cursor names (kept server-side, see UnionWalkStore). */
interface WalkState {
  /** Canonical filter fingerprint the cursor was issued for. */
  readonly k: string;
  /** Per-lane state, sorted by siteId (canonical bytes). */
  readonly s: readonly WalkLane[];
}

/** Genres join separator (a char that never occurs in a genre name). */
const CURSOR_GENRE_SEP = '\x1f';

/** The canonical filter fingerprint: binds the FULL issued filter set
 * (scope included — a cursor issued under one scope is a typed 400
 * under another, the same class as a filter change). */
export function unionCursorKey(input: Omit<UnionSearchInput, 'cursor' | 'limit'>): string {
  return JSON.stringify([
    input.q ?? '',
    input.status ?? '',
    input.authors ?? '',
    input.artists ?? '',
    input.summary ?? '',
    (input.genres ?? []).join(CURSOR_GENRE_SEP),
    (input.genresExclude ?? []).join(CURSOR_GENRE_SEP),
    input.genresMode ?? 'all',
    input.newDays ?? null,
    input.scope ?? 'all',
    input.sites ?? [],
  ]);
}

/** The store's page-size cap — the widest window a lane ever reads. */
const MAX_WINDOW = 200;

/** Wire form of a union cursor: `w1.` + 22 base64url chars (fixed size). */
const WALK_CURSOR = /^w1\.([A-Za-z0-9_-]{22})$/;

/** How long a walk position stays resumable, and the store's bounds. */
export const UNION_WALK_TTL_MS = 30 * 60 * 1000;
export const UNION_WALK_MAX_ENTRIES = 2048;
export const UNION_WALK_MAX_BYTES = 32 * 1024 * 1024;

export interface UnionWalkStoreOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly now?: () => number;
}

/**
 * Server-side walk state behind the opaque cursor (A-P1-1 review): the
 * exact state grows with the number of catalogs (a v3 cursor carrying it
 * reached HTTP 431 at 4 catalogs × limit=100), so the cursor is a FIXED
 * 25-byte id and the state lives here — bounded by entries, bytes and a
 * TTL (oldest evicted first). The id is a digest of the state, so the
 * same position always has the same cursor (deterministic bytes; a
 * re-request of a page re-issues the same next cursor). A cursor whose
 * state expired, was evicted, or predates a restart answers the typed
 * restart signal (409 `restart_search`), never a wrong page.
 */
export class UnionWalkStore {
  private readonly entries = new Map<string, { readonly payload: string; expiresAt: number }>();
  private bytes = 0;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(options: UnionWalkStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? UNION_WALK_TTL_MS;
    this.maxEntries = options.maxEntries ?? UNION_WALK_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? UNION_WALK_MAX_BYTES;
    this.now = options.now ?? ((): number => Date.now());
  }

  put(payload: string): string {
    const id = createHash('sha256').update(payload).digest('base64url').slice(0, 22);
    this.remove(id);
    this.entries.set(id, { payload, expiresAt: this.now() + this.ttlMs });
    this.bytes += payload.length;
    this.evict();
    return `w1.${id}`;
  }

  get(cursor: string): string | undefined {
    const id = WALK_CURSOR.exec(cursor)?.[1];
    if (id === undefined) {
      return undefined;
    }
    const entry = this.entries.get(id);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAt <= this.now()) {
      this.remove(id);
      return undefined;
    }
    return entry.payload;
  }

  /** Entries currently held (tests, metrics). */
  get size(): number {
    return this.entries.size;
  }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (entry !== undefined) {
      this.bytes -= entry.payload.length;
      this.entries.delete(id);
    }
  }

  private evict(): void {
    // Every put re-inserts at the end with the same TTL, so insertion
    // order IS expiry order: the sweep stops at the first live entry.
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt > now) {
        break;
      }
      this.remove(id);
    }
    // Map iteration is insertion order: the first key is the oldest.
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.remove(oldest);
    }
  }
}

/** The typed "start the search again" signal (details.reason `restart_search`). */
function restartSearch(cause: 'cursor_expired' | 'catalog_changed', siteId?: string): ApiError {
  return new ApiError(
    409,
    'conflict',
    cause === 'catalog_changed'
      ? 'a site catalog changed since this search started; start the search again'
      : 'this search position expired; start the search again',
    { reason: 'restart_search', cause, ...(siteId !== undefined ? { siteId } : {}) },
  );
}

/**
 * A resumable read position on a lane's store stream (story 59): the
 * store's own `nextCursor` resumes exactly at `pos` (no cursor = the
 * stream's start). The store's cursor is a keyset seek, so reading from
 * an anchor costs the same at position 0 and at position 100,000 —
 * where `page: n` made the store sort and skip n × K rows (OFFSET) and
 * the walk got slower with every page. Whatever order the store streams
 * in, its cursor is the seek key for that order: the walk depends only
 * on the public `nextCursor` contract.
 */
interface LaneAnchor {
  readonly pos: number;
  readonly cursor?: string;
}

interface LaneScanState {
  /** The catalog (dbSha) the positions index into. */
  readonly dbSha: string;
  /** Monotone scan start: the first position not emitted-or-consumed. */
  readonly scanStart: number;
  /** Where the next read starts (at or before scanStart). */
  readonly anchor: LaneAnchor;
  /** Absolute positions ahead of scanStart already emitted or consumed. */
  readonly consumed: readonly number[];
  /**
   * FIFO of EMITTED family digests: rows whose family digest is in this
   * ledger are siblings of an emitted family (catalog-internal
   * duplicates) and are consumed SILENTLY.
   */
  readonly ledger: readonly string[];
}

function decodeUnionCursor(
  cursor: string,
  expectedKey: string,
  store: UnionWalkStore,
): Map<string, LaneScanState> {
  if (!WALK_CURSOR.test(cursor)) {
    // Pre-0.7 cursors carried the state inline (base64url JSON v1–v3).
    let legacy: unknown;
    try {
      legacy = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    } catch {
      legacy = undefined;
    }
    const v = typeof legacy === 'object' && legacy !== null ? (legacy as { v?: unknown }).v : undefined;
    if (v === 1 || v === 2 || v === 3) {
      throw new ApiError(
        400,
        'bad_request',
        'cursor predates the ranked union search; start the search again',
      );
    }
    throw new ApiError(400, 'bad_request', 'invalid all-sites search cursor');
  }
  const payload = store.get(cursor);
  if (payload === undefined) {
    throw restartSearch('cursor_expired');
  }
  const state = JSON.parse(payload) as WalkState;
  if (state.k !== expectedKey) {
    throw new ApiError(400, 'bad_request', 'cursor does not match the issued query');
  }
  const lanes = new Map<string, LaneScanState>();
  for (const [siteId, dbSha, scanStart, offsets, ledger, anchor] of state.s) {
    lanes.set(siteId, {
      dbSha,
      scanStart,
      anchor: anchor === null ? { pos: 0 } : { pos: anchor[0], cursor: anchor[1] },
      consumed: offsets.map((offset): number => scanStart + offset),
      ledger,
    });
  }
  return lanes;
}

// ── the fan-out service ──────────────────────────────────────────────

/** One window row on a lane's stream (position + the entry). */
interface WindowRow {
  /** Absolute position in the lane's store stream (0-based). */
  readonly pos: number;
  readonly entry: RankedSearchEntry;
}

/** Per-site fan-out state for one request. */
interface SiteLane {
  readonly siteId: string;
  readonly siteName: string;
  /** Monotone scan start — every row before it is emitted-or-consumed. */
  scanStart: number;
  /**
   * Read positions this lane can resume from (the arriving anchor plus
   * every store page end read this request), ascending. A window read
   * starts at the last one ≤ scanStart; the next cursor keeps that one.
   */
  anchors: LaneAnchor[];
  /**
   * Positions ≥ scanStart already emitted or consumed (the exact
   * duplicate guard). Always inside [scanStart, scanStart + K): the
   * window is position-bounded, so the set never exceeds K entries.
   */
  consumed: Set<number>;
  /**
   * FIFO of EMITTED family digests (sibling suppression): a scanned row
   * whose family digest is in this ledger is a sibling of an emitted
   * family (catalog-internal duplicates) and is consumed SILENTLY.
   * Capped at the window width per lane (bounded cursor bytes); beyond
   * the cap a far-apart sibling of a long-emitted family may surface on
   * a later page — a different link row, never the same row twice; the
   * render boundary dedups the accumulated walk on the family key.
   */
  ledger: string[];
  /**
   * Fetched-but-unconsumed window rows (positions ≥ scanStart, in
   * position order). The walk consumes from this set; unconsumed rows
   * are the DEFERRED candidates the next page re-scans.
   */
  window: WindowRow[];
  /** Position after the last row this lane's stream has served. */
  fetchedEnd: number;
  /** True when the store's stream is fully behind fetchedEnd. */
  streamEnded: boolean;
  /** True when this lane can produce no further rows. */
  exhausted: boolean;
  /** Set when the site's search rejected (typed partial failure). */
  failure?: SiteSearchFailure;
  /**
   * Story 56: the LAST row this lane's stream has served (consumed or
   * not). The relevance stream is sorted by the union's comparator, so
   * every row the lane has not served yet ranks at or after it — the
   * lane's merge frontier.
   */
  lastFetched?: RankedSearchEntry;
  /** Round-1 total for the facet chip (absent when the store omitted it). */
  total?: number;
}

/**
 * The frontier-bounded take (story 56): the top `room` rows of `ranked`
 * that rank at or before every live lane's last-served row. A lane whose
 * stream ended (or failed) holds back nothing. Never empty while
 * `ranked` is not: with ladder-sorted streams the frontier lane's own
 * window always qualifies, and a store that ignores the relevance order
 * still makes progress one row at a time (best-effort order, every row
 * still emitted exactly once by the walk's accounting).
 */
function mergeFrontierTake(
  ranked: readonly WindowRow[],
  lanes: readonly SiteLane[],
  room: number,
): WindowRow[] {
  let frontier: RankedSearchEntry | undefined;
  for (const lane of lanes) {
    if (lane.failure !== undefined || lane.streamEnded || lane.lastFetched === undefined) {
      continue;
    }
    if (frontier === undefined || compareRankedEntries(lane.lastFetched, frontier) < 0) {
      frontier = lane.lastFetched;
    }
  }
  const bound: RankedSearchEntry | undefined = frontier;
  const eligible: readonly WindowRow[] =
    bound === undefined
      ? ranked
      : ranked.filter((row): boolean => compareRankedEntries(row.entry, bound) <= 0);
  return (eligible.length > 0 ? eligible : ranked.slice(0, 1)).slice(0, room);
}

/**
 * The all-sites search service: fan-out FTS over every installed
 * catalog, merged by the deterministic relevance ladder with
 * (siteId, canonical-title) dedup at the union boundary. Depends ONLY
 * on the ModuleService + CatalogStore boundaries (the harness
 * in-memory doubles and the SQLite production store are
 * interchangeable).
 */
export class UnionSearchService {
  constructor(
    private readonly modules: ModuleService,
    private readonly catalogs: CatalogStore,
    private readonly walks: UnionWalkStore = new UnionWalkStore(),
  ) {}

  async search(input: UnionSearchInput): Promise<UnionSearchPage> {
    const limit: number = input.limit;
    // Per-site window width (HLD: K = 2 × limit, the store max). The
    // lane's materialized row count — and its heap footprint — stays
    // O(K) per site, the same bounded shape the v0.4.1 OOM fix pinned.
    const windowK: number = Math.min(2 * limit, MAX_WINDOW);
    const filterKey: string = unionCursorKey(input);
    const scanState: Map<string, LaneScanState> =
      input.cursor !== undefined && input.cursor !== ''
        ? decodeUnionCursor(input.cursor, filterKey, this.walks)
        : new Map<string, LaneScanState>();
    const queryText: string = input.q ?? '';

    // Participation (FMD2 :3411 parity — every ENABLED site; the union
    // runs over the INSTALLED subset, catalog-less sites are excluded
    // with a surfaced reason). Deterministic: lanes sorted by site id,
    // so fan-out order can never leak into the output.
    //
    // Non-32-hex module ids (upstream typos — ColorcitoScan.lua ships
    // '5450026642ecrrd48apotd81e57f8e40') can never have an installed
    // catalog and the store's path-safety assert would throw OUTSIDE
    // the per-lane try/catch, 500ing the whole union — the same guard
    // class as services.ts's catalogInstalled wrapper.
    //
    // [fuzzy-javelin-pearls] SCOPE: a scoped query (preferred /
    // specific) intersects the enabled registry with the route-
    // resolved ordered `sites` list — participation AND the
    // facets/excluded presentation follow the SCOPE order (the
    // canonical order, D1 §3) while the entry ranking keeps the
    // documented ladder (deterministic + cursor-stable). Known-
    // but-disabled scoped sites drop out entirely (invisible — union
    // parity with scope=all, where disabled sites never appear).
    const scope = input.scope ?? 'all';
    const scoped: boolean = scope !== 'all' && input.sites !== undefined;
    const scopeOrder: ReadonlyMap<string, number> = scoped
      ? new Map((input.sites as readonly string[]).map((id, i): readonly [string, number] => [id, i]))
      : new Map();
    const byScopeThenId = (a: { id: string }, b: { id: string }): number => {
      if (scoped) {
        const pa = scopeOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const pb = scopeOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        if (pa !== pb) {
          return pa < pb ? -1 : 1;
        }
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    };
    const enabled = this.modules
      .list()
      .filter((m): boolean => m.enabled && isValidCatalogId(m.id))
      .filter((m): boolean => !scoped || scopeOrder.has(m.id));
    const metaFor = (m: (typeof enabled)[number]): CatalogMeta | undefined =>
      this.catalogs.getMeta(m.id);
    const participating = enabled
      .filter((m): boolean => metaFor(m) !== undefined)
      .sort(byScopeThenId);
    const excluded: ExcludedSiteT[] = enabled
      .filter((m): boolean => metaFor(m) === undefined)
      .sort(byScopeThenId)
      .map((m): ExcludedSiteT => ({ siteId: m.id, siteName: m.name, reason: 'no-catalog' }));

    // A cursor's positions index into the catalogs it was issued over:
    // a re-installed catalog (sync) shifts them, so resuming would serve
    // rows twice and skip others — the typed restart signal instead.
    const dbShaOf = new Map<string, string>(
      participating.map((m): readonly [string, string] => [m.id, (metaFor(m) as CatalogMeta).dbSha]),
    );
    for (const [siteId, state] of scanState) {
      const current = dbShaOf.get(siteId);
      if (current !== undefined && current !== state.dbSha) {
        throw restartSearch('catalog_changed', siteId);
      }
    }

    const lanes: SiteLane[] = participating.map((m): SiteLane => {
      const state: LaneScanState | undefined = scanState.get(m.id);
      return {
        siteId: m.id,
        siteName: m.name,
        scanStart: state?.scanStart ?? 0,
        anchors: [state?.anchor ?? { pos: 0 }],
        consumed: new Set(state?.consumed ?? []),
        ledger: [...(state?.ledger ?? [])],
        window: [],
        fetchedEnd: state?.scanStart ?? 0,
        streamEnded: false,
        exhausted: false,
      };
    });

    const filters = {
      ...(input.q !== undefined && input.q !== '' ? { query: input.q } : {}),
      ...(input.status !== undefined && input.status !== '' ? { status: input.status } : {}),
      ...(input.authors !== undefined && input.authors !== '' ? { authors: input.authors } : {}),
      ...(input.artists !== undefined && input.artists !== '' ? { artists: input.artists } : {}),
      ...(input.summary !== undefined && input.summary !== '' ? { summary: input.summary } : {}),
      ...(input.genres !== undefined && input.genres.length > 0 ? { genres: [...input.genres] } : {}),
      ...(input.genresExclude !== undefined && input.genresExclude.length > 0
        ? { genresExclude: [...input.genresExclude] }
        : {}),
      genresMode: input.genresMode ?? 'all',
      ...(input.newDays !== undefined ? { newDays: input.newDays } : {}),
    };

    const toRanked = (entry: CatalogEntry, lane: SiteLane): RankedSearchEntry => ({
      ...entry,
      site: lane.siteId,
      siteName: lane.siteName,
      tier: titleMatchTier(queryText, entry.title),
      deprioritized: isDeprioritized(entry),
    });

    // ── window fetch ────────────────────────────────────────────────
    //
    // Reads the POSITION window [scanStart, scanStart + K) of the
    // lane's stream through the store's PUBLIC cursor semantics: from
    // the lane's anchor (the last known read position ≤ scanStart, less
    // than a window behind it), K rows per store call, following each
    // page's `nextCursor` (story 59: a keyset seek, so a read costs the
    // same at any depth). Read-only catalogs (§6.4) keep the stream
    // stable across pages; a re-installed catalog is the 409 above.
    //
    // Positions already emitted or consumed are skipped; a row whose
    // family digest is in the ledger is a sibling of an emitted family
    // and is consumed SILENTLY here. A window that yields nothing
    // usable advances the scan start past it and reads the next one,
    // so a lane only reports an empty window when its stream ended.
    const anchorFor = (lane: SiteLane): LaneAnchor => {
      let best: LaneAnchor = lane.anchors[0] as LaneAnchor;
      for (const anchor of lane.anchors) {
        if (anchor.pos <= lane.scanStart && anchor.pos >= best.pos) {
          best = anchor;
        }
      }
      return best;
    };

    const advanceScanStart = (lane: SiteLane): void => {
      lane.scanStart =
        lane.window.length > 0
          ? (lane.window[0] as WindowRow).pos
          : Math.max(lane.scanStart, lane.fetchedEnd);
      for (const pos of lane.consumed) {
        if (pos < lane.scanStart) {
          lane.consumed.delete(pos);
        }
      }
      while (lane.consumed.has(lane.scanStart) && lane.window.length === 0) {
        lane.consumed.delete(lane.scanStart);
        lane.scanStart += 1;
      }
    };

    const fetchLane = async (lane: SiteLane): Promise<void> => {
      try {
        for (;;) {
          const start: number = lane.scanStart;
          const end: number = start + windowK;
          const rows: WindowRow[] = [];
          const anchor: LaneAnchor = anchorFor(lane);
          let pos: number = anchor.pos;
          let cursor: string | undefined = anchor.cursor;
          let ended = false;
          while (pos < end) {
            const result = await this.catalogs.search(lane.siteId, {
              ...filters,
              // Story 56: each site streams in the union's own ladder
              // order, so the merge below is exact across pages.
              order: 'relevance',
              limit: windowK,
              ...(cursor !== undefined ? { cursor } : {}),
            });
            if (lane.total === undefined && result.total !== undefined) {
              lane.total = result.total;
            }
            const callStart: number = pos;
            result.entries.forEach((entry, i): void => {
              const at: number = callStart + i;
              if (at >= start && at < end) {
                rows.push({ pos: at, entry: toRanked(entry, lane) });
              }
            });
            const tail: WindowRow | undefined = rows[rows.length - 1];
            if (tail !== undefined) {
              lane.lastFetched = tail.entry;
            }
            pos = callStart + result.entries.length;
            // Hard termination: an empty page or a page without a next
            // cursor ends the stream (the walk must never spin) — unless
            // the window stops before that page's end, which then has
            // not been reached.
            if (result.entries.length === 0 || result.nextCursor === undefined) {
              ended = pos <= end;
              break;
            }
            cursor = result.nextCursor;
            if (!lane.anchors.some((a): boolean => a.pos === pos)) {
              lane.anchors.push({ pos, cursor });
            }
          }
          pos = Math.min(pos, end);
          lane.fetchedEnd = pos;
          lane.streamEnded = ended;
          const window: WindowRow[] = [];
          for (const row of rows) {
            if (lane.consumed.has(row.pos)) {
              continue;
            }
            if (lane.ledger.includes(titleDigest(row.entry.title))) {
              lane.consumed.add(row.pos);
              continue;
            }
            window.push(row);
          }
          lane.window = window;
          advanceScanStart(lane);
          if (lane.window.length > 0 || lane.streamEnded) {
            break;
          }
        }
      } catch (err: unknown) {
        // Typed partial state: one broken catalog never fails the union.
        lane.failure = {
          siteId: lane.siteId,
          siteName: lane.siteName,
          error: err instanceof Error ? err.message : String(err),
        };
        lane.window = [];
        lane.exhausted = true;
      }
    };

    // ── ranked take over the deduped pool ───────────────────────────
    //
    // The pool: each lane's unconsumed window rows, DEDUPED by
    // (siteId, canonicalTitle) keeping the ladder-best row per family
    // ("keep the first occurrence under the ranking rules"), then
    // ordered by the ladder. The take is the top `limit` — scattered
    // across lanes and stream positions, which the v2 accounting
    // handles by moving each lane's scan start to its first DEFERRED
    // row (never past an unconsumed row) and recording every emitted
    // family digest in the lane's ledger (the re-scan guard).
    const entries: RankedSearchEntry[] = [];
    // Round loop: fill `limit` ranked rows, refetching lanes whose
    // window drained (deeper windows = deeper relevance). Termination:
    // each iteration either takes ≥1 row, exhausts ≥1 lane, or fetches
    // fresh rows into an empty lane — with K = 2×limit the common case
    // settles in one iteration.
    while (entries.length < limit) {
      const needFetch: SiteLane[] = lanes.filter(
        (lane): boolean =>
          lane.failure === undefined &&
          lane.window.length === 0 &&
          !lane.exhausted &&
          !lane.streamEnded,
      );
      if (needFetch.length > 0) {
        await Promise.allSettled(needFetch.map(fetchLane));
      }
      const pool: WindowRow[] = lanes.flatMap((lane): WindowRow[] => [...lane.window]);
      if (pool.length === 0) {
        break;
      }
      // Union-boundary dedup: one row per (siteId, canonicalTitle) —
      // the ladder-best of the family.
      const byFamily = new Map<string, WindowRow>();
      for (const row of pool) {
        const key: string = `${row.entry.site}\x1f${canonicalTitle(row.entry.title)}`;
        const incumbent: WindowRow | undefined = byFamily.get(key);
        if (incumbent === undefined || compareRankedEntries(row.entry, incumbent.entry) < 0) {
          byFamily.set(key, row);
        }
      }
      const ranked: WindowRow[] = [...byFamily.values()].sort((a, b): number =>
        compareRankedEntries(a.entry, b.entry),
      );
      // Story 56 — the MERGE FRONTIER: a row may be emitted only when no
      // row a lane has NOT served yet could outrank it. Each lane streams
      // in ladder order, so its unseen rows all rank at or after the last
      // row it served; rows beyond the smallest such tail wait for the
      // next refetch. This turns "each page is ladder-ordered" into "the
      // whole walk is ladder-ordered": page N+1 never serves a row that
      // outranks one on page N (the lens saw MangaKatana's exact-title
      // "One Piece" first on page 7, behind summary-only matches).
      const take: WindowRow[] = mergeFrontierTake(ranked, lanes, limit - entries.length);
      entries.push(...take.map((row): RankedSearchEntry => row.entry));
      // Consume the take: remove it from the lane's window, mark its
      // position consumed, record the family digest in the ledger
      // (FIFO, bounded), and advance the scan start to the first
      // DEFERRED row (unconsumed window head) or the fetched end.
      for (const row of take) {
        const lane = lanes.find((l): boolean => l.siteId === row.entry.site);
        if (lane === undefined) {
          continue;
        }
        const digest: string = titleDigest(row.entry.title);
        if (!lane.ledger.includes(digest)) {
          lane.ledger.push(digest);
        }
        lane.consumed.add(row.pos);
        lane.window = lane.window.filter((r): boolean => r.pos !== row.pos);
      }
      for (const lane of lanes) {
        // Cap the ledger at the window width (sibling suppression only:
        // the consumed positions are the duplicate guard).
        while (lane.ledger.length > windowK) {
          lane.ledger.shift();
        }
        if (lane.failure !== undefined) {
          continue;
        }
        // Sibling suppression INSIDE the request: a family whose
        // representative was emitted leaves its catalog-internal
        // duplicates behind in the window — they are consumed silently
        // NOW, or the round loop would re-pool them as a fresh family.
        lane.window = lane.window.filter((r): boolean => {
          if (lane.ledger.includes(titleDigest(r.entry.title))) {
            lane.consumed.add(r.pos);
            return false;
          }
          return true;
        });
        advanceScanStart(lane);
        if (lane.window.length === 0 && lane.streamEnded) {
          lane.exhausted = true;
        }
      }
    }

    const more: boolean = lanes.some(
      (lane): boolean =>
        lane.failure === undefined &&
        (lane.window.length > 0 || (!lane.streamEnded && !lane.exhausted)),
    );
    // A lane that failed THIS request keeps the scan state it arrived
    // with — dropping it would restart that site at position 0 on the
    // next page and re-serve everything it already emitted.
    const wireAnchor = (anchor: LaneAnchor): readonly [number, string] | null =>
      anchor.cursor === undefined ? null : [anchor.pos, anchor.cursor];
    const laneState = (lane: SiteLane): WalkLane | undefined => {
      if (lane.failure !== undefined) {
        const prior: LaneScanState | undefined = scanState.get(lane.siteId);
        return prior === undefined
          ? undefined
          : [
              lane.siteId,
              prior.dbSha,
              prior.scanStart,
              prior.consumed.map((pos): number => pos - prior.scanStart),
              [...prior.ledger],
              wireAnchor(prior.anchor),
            ];
      }
      if (lane.scanStart === 0 && lane.consumed.size === 0 && lane.ledger.length === 0) {
        return undefined;
      }
      return [
        lane.siteId,
        dbShaOf.get(lane.siteId) ?? '',
        lane.scanStart,
        [...lane.consumed].sort((a, b): number => a - b).map((pos): number => pos - lane.scanStart),
        [...lane.ledger],
        wireAnchor(anchorFor(lane)),
      ];
    };
    const nextCursor: string | undefined =
      more && entries.length === limit
        ? this.walks.put(
            JSON.stringify({
              k: filterKey,
              s: [...lanes]
                .sort((a, b): number => (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0))
                .map(laneState)
                .filter((lane): lane is WalkLane => lane !== undefined),
            } satisfies WalkState),
          )
        : undefined;

    // Facets cover the sites that ANSWERED (a failed site is surfaced
    // by the typed warning chip instead — a count it could not report
    // would be a lie).
    const facets: SearchFacetT[] = lanes
      .filter((lane): boolean => lane.failure === undefined)
      .map((lane): SearchFacetT => ({
        siteId: lane.siteId,
        siteName: lane.siteName,
        ...(lane.total !== undefined ? { count: lane.total } : {}),
      }));
    const warnings: SiteSearchFailure[] = lanes
      .filter((lane): boolean => lane.failure !== undefined)
      .map((lane): SiteSearchFailure => lane.failure as SiteSearchFailure);

    const wireEntries: SearchEntryT[] = entries.map((entry): SearchEntryT => ({
      ...entry,
      relevance: { tier: entry.tier, deprioritized: entry.deprioritized },
    }));

    return {
      entries: wireEntries,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      facets,
      warnings,
      excluded,
      scope,
    };
  }
}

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
 *   consumed silently. This kills both duplication sources observed
 *   live: (a) duplicate entries INSIDE a catalog (the FMD2-DB
 *   masterlists carry the same series under multiple link rows —
 *   'Boukensha Party…' twice on one site), and (b) the PAGINATION
 *   OVERLAP the old offset accounting produced — it advanced each
 *   lane's consumed-count in COMPARATOR order while slicing pages in
 *   STORE order, so a page could re-serve rows an earlier page had
 *   already emitted (whole blocks re-listed, 'Necromancer Survival'
 *   twice). The v2 walk below scans each lane's stream monotonically
 *   (a scan start that only ever moves FORWARD), so no row is ever
 *   re-emitted, and an emitted-family DIGEST LEDGER (bounded by the
 *   window width) suppresses the exact overlap zone; the web layer
 *   additionally dedups the accumulated walk on the same key.
 * - Per-site windows: each site is read through the store's PUBLIC
 *   page semantics (`page` + `limit`) at `K = 2 × limit` rows — no
 *   dependence on the store's private cursor encoding. Catalogs are
 *   read-only after install (§6.4 invariant), so per-site orderings
 *   are stable and windowed reads never shift under a cursor.
 * - Cross-page GLOBAL order is a documented best-effort property of a
 *   windowed union (each site serves rows in its OWN store order —
 *   FTS rank / jdn — which cannot be assumed to agree with the
 *   ladder; FMD2's own all-sites list is site-APPENDED, i.e. even
 *   less ordered). What IS guaranteed: every matching row is scanned
 *   exactly once (monotone scan — no row re-served, pinned by the
 *   window-boundary pagination test), every row the walk defers stays
 *   ahead of its lane's scan start and eventually surfaces, each page
 *   is ladder-ordered, and the whole stream is a deterministic
 *   function of the per-site scan state.
 * - Union cursor v2: base64url JSON `{ v: 2, k, s }` where `k` binds
 *   the FULL issued filter state and `s` is the per-lane scan state —
 *   `[siteId, scanStart, [[streamPos, titleDigest], …]]` (sorted by
 *   siteId — canonical bytes under permutation). The digest ledger
 *   carries the EMITTED families whose stream positions sit at or
 *   ahead of the scan start (the re-scan overlap zone; bounded by the
 *   window width, never the walk length). `limit` is deliberately NOT
 *   bound: scan positions are page-size-independent, so a client may
 *   change `limit` between pages without invalidating its position.
 *   v1 cursors (the pre-ranking walk) are rejected with a typed 400 —
 *   the ordering contract changed, a stale walk position is a lie.
 */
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

// ── union cursor (opaque, query-bound) ───────────────────────────────

interface UnionCursor {
  v: 2;
  /** Canonical filter fingerprint the cursor was issued for. */
  k: string;
  /**
   * Per-lane scan state, sorted by siteId (canonical bytes):
   * [siteId, scanStart, [titleDigest, …]] — the digest ledger is the
   * FIFO of EMITTED families (most recent last), capped at twice the
   * window width per lane.
   */
  s: readonly (readonly [string, number, readonly string[]])[];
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

function encodeUnionCursor(cursor: UnionCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

interface LaneScanState {
  /** Monotone scan start: the stream position of the next candidate. */
  readonly scanStart: number;
  /**
   * FIFO of EMITTED family digests (the re-scan guard): rows whose
   * family digest is in this ledger are consumed SILENTLY — already
   * emitted (the v1 walk's overlap re-serve) or a sibling of an
   * emitted family (catalog-internal duplicates).
   */
  readonly ledger: readonly string[];
}

function decodeUnionCursor(cursor: string, expectedKey: string): Map<string, LaneScanState> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new ApiError(400, 'bad_request', 'invalid all-sites search cursor');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ApiError(400, 'bad_request', 'invalid all-sites search cursor');
  }
  const payload = parsed as { v?: unknown; k?: unknown; s?: unknown };
  if (payload.v === 1) {
    // The v1 walk (comparator order, count-based offsets) produced the
    // re-served-row duplication this lane fixes; a stale v1 position
    // cannot be honored under the ranked walk. Typed 400, restart.
    throw new ApiError(
      400,
      'bad_request',
      'cursor predates the ranked union search; start the search again',
    );
  }
  if (payload.v !== 2 || typeof payload.k !== 'string' || !Array.isArray(payload.s)) {
    throw new ApiError(400, 'bad_request', 'invalid all-sites search cursor');
  }
  if (payload.k !== expectedKey) {
    throw new ApiError(400, 'bad_request', 'cursor does not match the issued query');
  }
  const lanes = new Map<string, LaneScanState>();
  for (const lane of payload.s) {
    if (
      !Array.isArray(lane) ||
      lane.length !== 3 ||
      typeof lane[0] !== 'string' ||
      typeof lane[1] !== 'number' ||
      !Number.isInteger(lane[1]) ||
      lane[1] < 0 ||
      !Array.isArray(lane[2]) ||
      lane[2].some((digest): boolean => typeof digest !== 'string')
    ) {
      throw new ApiError(400, 'bad_request', 'invalid all-sites search cursor');
    }
    lanes.set(lane[0], { scanStart: lane[1], ledger: lane[2] });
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
   * FIFO of EMITTED family digests (the re-scan guard): a scanned row
   * whose family digest is in this ledger is consumed SILENTLY — it
   * was either emitted already (the v1 walk's overlap re-serve) or it
   * is a sibling of an emitted family (catalog-internal duplicates).
   * Capped at 2 × window width per lane (bounded cursor bytes); beyond
   * the cap the oldest digest drops out and a far-apart sibling of a
   * long-emitted family may re-surface on a later page — the render
   * boundary dedups the accumulated walk on the same key, so nothing
   * duplicate ever displays.
   */
  ledger: string[];
  /**
   * Fetched-but-unconsumed window rows (positions ≥ scanStart). The
   * walk consumes from this set; unconsumed rows are the DEFERRED
   * candidates the next page re-scans.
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
  /** Round-1 total for the facet chip (absent when the store omitted it). */
  total?: number;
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
  ) {}

  async search(input: UnionSearchInput): Promise<UnionSearchPage> {
    const limit: number = input.limit;
    // Per-site window width (HLD: K = 2 × limit, the store max). The
    // lane's materialized row count — and its heap footprint — stays
    // O(K) per site, the same bounded shape the v0.4.1 OOM fix pinned.
    const windowK: number = Math.min(2 * limit, 200);
    const filterKey: string = unionCursorKey(input);
    const scanState: Map<string, LaneScanState> =
      input.cursor !== undefined && input.cursor !== ''
        ? decodeUnionCursor(input.cursor, filterKey)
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

    const lanes: SiteLane[] = participating.map((m): SiteLane => {
      const state: LaneScanState | undefined = scanState.get(m.id);
      return {
        siteId: m.id,
        siteName: m.name,
        scanStart: state?.scanStart ?? 0,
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
    // Reads the lane's stream through the store's PUBLIC page
    // semantics at width K (the store pages are [n·K, (n+1)·K)), from
    // the lane's MONOTONE scan start. Read-only catalogs (§6.4) keep
    // the stream stable across pages — the scan start is the ONLY
    // position truth, which is exactly what makes the walk re-serve
    // nothing (the v1 bug: it advanced per-lane CONSUMED COUNTS while
    // slicing store PAGES, so comparator-scattered emission re-entered
    // later windows and re-served whole blocks).
    //
    // The fetch collects up to K USABLE rows: a row whose family
    // digest is already in the lane's ledger is consumed SILENTLY
    // (the scan advances past it — never re-emitted, never deferred),
    // so duplicate families inside a catalog and the re-scan overlap
    // zone both cost one pass, never a duplicate output row.
    const fetchLane = async (lane: SiteLane): Promise<void> => {
      try {
        const collected: WindowRow[] = [];
        let pos: number = lane.scanStart;
        let firstTotal: number | undefined;
        while (collected.length < windowK) {
          const page: number = 1 + Math.floor(pos / windowK);
          const result = await this.catalogs.search(lane.siteId, {
            ...filters,
            limit: windowK,
            page,
          });
          if (firstTotal === undefined && result.total !== undefined) {
            firstTotal = result.total;
          }
          const rows: readonly CatalogEntry[] = result.entries.slice(
            pos - (page - 1) * windowK,
          );
          const fresh: WindowRow[] = rows
            .map((entry, i): WindowRow => ({ pos: pos + i, entry: toRanked(entry, lane) }))
            .filter((row): boolean => !lane.ledger.includes(titleDigest(row.entry.title)));
          collected.push(...fresh);
          pos += rows.length;
          lane.streamEnded =
            firstTotal !== undefined ? pos >= firstTotal : rows.length < windowK;
          if (rows.length === 0 || lane.streamEnded) {
            break;
          }
        }
        lane.window = collected;
        lane.fetchedEnd = pos;
        lane.scanStart = collected.length > 0 ? (collected[0] as WindowRow).pos : pos;
        // Hard termination: a fetch that produced no usable rows ends
        // the lane whatever the store's total says (defensive against
        // total/page disagreement — the walk must never spin).
        if (collected.length === 0) {
          lane.streamEnded = true;
        }
        if (lane.total === undefined && firstTotal !== undefined) {
          lane.total = firstTotal;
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
      const take: WindowRow[] = ranked.slice(0, limit - entries.length);
      entries.push(...take.map((row): RankedSearchEntry => row.entry));
      // Consume the take: remove it from the lane's window, record the
      // family digest in the ledger (FIFO, bounded), advance the scan
      // start to the first DEFERRED row (unconsumed window head) or
      // the fetched end when the window drained.
      for (const row of take) {
        const lane = lanes.find((l): boolean => l.siteId === row.entry.site);
        if (lane === undefined) {
          continue;
        }
        const digest: string = titleDigest(row.entry.title);
        if (!lane.ledger.includes(digest)) {
          lane.ledger.push(digest);
        }
        lane.window = lane.window.filter((r): boolean => r.pos !== row.pos);
      }
      for (const lane of lanes) {
        // Cap the ledger at 2 × window width (the overlap zone is at
        // most one window deep, so the guard never starves).
        while (lane.ledger.length > 2 * windowK) {
          lane.ledger.shift();
        }
        if (lane.failure !== undefined) {
          continue;
        }
        // Sibling suppression INSIDE the request: a family whose
        // representative was emitted leaves its catalog-internal
        // duplicates behind in the window — they must be consumed
        // silently NOW (the ledger digest marks them), or the round
        // loop would re-pool them as a fresh family.
        lane.window = lane.window.filter(
          (r): boolean => !lane.ledger.includes(titleDigest(r.entry.title)),
        );
        lane.scanStart =
          lane.window.length > 0
            ? (lane.window[0] as WindowRow).pos
            : Math.max(lane.scanStart, lane.fetchedEnd);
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
    const nextCursor: string | undefined =
      more && entries.length === limit
        ? encodeUnionCursor({
            v: 2,
            k: filterKey,
            s: lanes
              .filter((lane): boolean => lane.scanStart > 0 || lane.ledger.length > 0)
              .sort((a, b): number => (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0))
              .map((lane): readonly [string, number, readonly string[]] => [
                lane.siteId,
                lane.scanStart,
                [...lane.ledger],
              ]),
          })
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

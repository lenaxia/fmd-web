/**
 * Catalog read side (DESIGN.md §6.4–§6.6).
 *
 * Read policy (§6.4): catalog files are rollback-journal SQLite written
 * by FMD2's desktop pipeline and NEVER written again after install.
 * Every catalog connection opens with SQLITE_OPEN_READONLY
 * (`readonly: true, fileMustExist: true` — better-sqlite3's mechanism
 * for the `file:...?mode=ro` URI invariant: the flag passes straight
 * to sqlite3_open_v2, so a read connection physically cannot write the
 * file, create a rollback journal, or create the db). A regression test
 * asserts a full search workload leaves zero `-journal`/`-wal`/`-shm`
 * sidecars next to the catalogs and the files byte-identical.
 *
 * FTS5 sidecar (§6.5): `data/fts/<ID>.db` keyed by the catalog
 * `db_sha`. Replacement is double-buffered: the fresh sidecar is built
 * complete at a temp path and moved in with an atomic rename — readers
 * holding the previous sidecar's open handle keep reading that (old)
 * buffer and finish deterministically; the next open sees the new one.
 *
 * Browsing (§6.6): `latest` (jdn DESC), `title` (title ASC) straight
 * off the read-only catalog; FTS search with cursor pagination.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, type Hash } from 'node:crypto';
import Database from 'better-sqlite3';
import type {
  CatalogBrowseQuery,
  CatalogEntry,
  CatalogMeta,
  CatalogPage,
  CatalogSearchQuery,
  CatalogStore,
  ModuleId,
} from '@fmd/contract';
import { probeCatalogFile, type CatalogProbe } from './integrity.js';
import { dateToJdn } from './jdn.js';
// The union's ranking ladder (pure functions): the relevance stream
// must sort by EXACTLY the comparator the union merges by.
import {
  canonicalTitle,
  compareRankedEntries,
  titleMatchTier,
  type RankableEntry,
} from '../../api/search-ranking.js';

/** Page bounds (§10 `page=` / FTS cursors). */
export const CATALOG_PAGE_DEFAULT = 20;
export const CATALOG_PAGE_MAX = 200;
/**
 * Relevance-order cache budget, in cached rowids across all entries (one
 * entry per catalog × query). A budget, not an entry count: a union over
 * hundreds of installed catalogs holds one small entry per lane, so a
 * "Show more" walk stays warm (PR #40 review); ~2M rowids is ~16 MB.
 */
const RELEVANCE_ORDER_BUDGET = 2_000_000;

/**
 * Sidecar schema version (meta `schema`). 2 = story 59: `entry.sk` (the
 * jdn-DESC key), `entry.ord` (the rowid tiebreak) and their seek index
 * `entry_latest`. A sidecar is a derived cache of the read-only
 * catalog, so a schema change migrates by REBUILDING it (double-buffered, see rebuildSidecar): a sidecar
 * whose `schema` differs is never reused.
 */
const SIDECAR_SCHEMA = '2';

/** `sk` for a row without a numeric jdn — after every dated row, as
 * NULL sorts under `jdn DESC`. */
const SK_UNDATED = Number.MAX_SAFE_INTEGER;

/** Match totals kept per (sidecar, query, filters) — a cursor walk
 * counts once, not once per page. */
const TOTALS_CACHE_MAX = 256;

/** Module IDs are 32-hex (§5); anything else is refused (path safety). */
export function isValidCatalogId(id: string): boolean {
  return /^[0-9a-f]{32}$/.test(id);
}

function assertValidId(id: string): void {
  if (!isValidCatalogId(id)) {
    throw new Error(`invalid catalog id: ${id}`);
  }
}

function catalogPath(dataDir: string, id: ModuleId): string {
  assertValidId(id);
  return path.join(dataDir, 'catalogs', `${id}.db`);
}

function metaPath(dataDir: string, id: ModuleId): string {
  assertValidId(id);
  return path.join(dataDir, 'catalogs', `${id}.meta.json`);
}

function ftsPath(dataDir: string, id: ModuleId): string {
  assertValidId(id);
  return path.join(dataDir, 'fts', `${id}.db`);
}

/** sha256 hex of a file's bytes (the `db_sha` key, §9).
 *
 * [v0.4.1 OOM incident] STREAMED in bounded chunks: the whole-file
 * readFileSync allocated a Buffer the size of every catalog (300 MB+
 * per real FMD2-DB file) on the FIRST union search (openCatalog /
 * getMeta self-heal) — a cgroup-RSS hazard under the 2 Gi limit. The
 * hash is identical; the allocation is now O(chunk), not O(file). */
const FILE_HASH_CHUNK_BYTES = 1024 * 1024;

export function fileSha256(file: string): string {
  const hash: Hash = createHash('sha256');
  const fd: number = fs.openSync(file, 'r');
  try {
    const chunk: Buffer = Buffer.allocUnsafe(FILE_HASH_CHUNK_BYTES);
    for (;;) {
      const read: number = fs.readSync(fd, chunk, 0, FILE_HASH_CHUNK_BYTES, null);
      if (read === 0) {
        break;
      }
      hash.update(read === FILE_HASH_CHUNK_BYTES ? chunk : chunk.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

interface CatalogHandle {
  readonly db: Database.Database;
  readonly dbSha: string;
  readonly identity: string;
}

interface SidecarHandle {
  readonly db: Database.Database;
  readonly dbSha: string;
  /** Meta `schema` of the open sidecar (`''` when absent: pre-story-59). */
  readonly schema: string;
}

/** A page row with its seek key: `rk` is the order key (bm25 rank with
 * a query, `sk` without), `rid` the rowid tiebreak (`ord` without). */
interface SeekRow extends CatalogRow {
  readonly rk: number;
  readonly rid: number;
}

interface InstallReceipt {
  dbSha?: string;
  fetchedAt?: string;
}

/** Catalog row exactly as stored (`DBDataProcess.pas:137-153`). */
interface CatalogRow {
  readonly link: string;
  readonly title: string | null;
  readonly alttitles: string | null;
  readonly authors: string | null;
  readonly artists: string | null;
  readonly genres: string | null;
  readonly status: string | null;
  readonly summary: string | null;
  readonly numchapter: number | null;
  readonly jdn: number | null;
}

function toEntry(row: CatalogRow): CatalogEntry {
  return {
    link: row.link,
    title: row.title ?? '',
    alttitles: row.alttitles ?? '',
    authors: row.authors ?? '',
    artists: row.artists ?? '',
    genres: row.genres ?? '',
    status: row.status ?? '',
    summary: row.summary ?? '',
    numChapter: row.numchapter ?? 0,
    jdn: row.jdn ?? 0,
  };
}

const PAGE_SQL =
  '"link","title","alttitles","authors","artists","genres","status","summary","numchapter","jdn"';

export class CatalogFileStore implements CatalogStore {
  private readonly dataDir: string;
  private readonly catalogHandles: Map<ModuleId, CatalogHandle> = new Map();
  private readonly sidecarHandles: Map<ModuleId, SidecarHandle> = new Map();
  /** Story 56: sorted relevance rowids per (catalog sha, query) — insertion-ordered LRU. */
  private readonly relevanceOrders: Map<string, readonly number[]> = new Map();
  private relevanceOrderIds = 0;
  private readonly verified: Map<ModuleId, string> = new Map();
  /** Match totals per (catalog, sidecar sha, match, filters) — insertion-ordered, bounded. */
  private readonly totals: Map<string, number> = new Map();
  /** Bumped on every install receipt and every invalidation (see revision()). */
  private installRevision = 0;

  constructor(paths: { readonly dataDir: string }) {
    this.dataDir = paths.dataDir;
  }

  // ── install receipts (§9 catalog_meta until app.db lands) ─────────

  /** Write the install receipt AFTER the catalog rename landed (atomic
   * temp+rename JSON write); a db without a receipt self-heals (sha
   * recomputed from the file). */
  writeInstallReceipt(id: ModuleId, dbSha: string, fetchedAt: string): void {
    this.installRevision += 1;
    const file: string = metaPath(this.dataDir, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp: string = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ dbSha, fetchedAt }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  }

  /**
   * Install revision: changes on every catalog install (receipt write)
   * and every invalidation (re-install / removal) through this store —
   * the bootstrap, Install catalog, Sync all and remove all write here.
   * The /api/search response cache keys on it, so a union computed
   * before a catalog landed is never served after.
   */
  revision(): number {
    return this.installRevision;
  }

  /** Install state; self-heals from the db file when the receipt is
   * missing (crash between rename and receipt write). */
  getMeta(catalogId: ModuleId): CatalogMeta | undefined {
    const file: string = catalogPath(this.dataDir, catalogId);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return undefined;
    }
    let receipt: InstallReceipt = {};
    try {
      receipt = JSON.parse(fs.readFileSync(metaPath(this.dataDir, catalogId), 'utf8')) as InstallReceipt;
    } catch {
      // absent receipt → derive everything from the file itself
    }
    const dbSha: string = receipt.dbSha ?? fileSha256(file);
    const fetchedAt: string = receipt.fetchedAt ?? new Date(st.mtimeMs).toISOString();
    return { id: catalogId, dbSha, fetchedAt, bytes: st.size };
  }

  /**
   * Can the installed copy be trusted? The db exists, opens read-only,
   * answers the `masterlist` probe, and — when a receipt is present —
   * its bytes hash to the receipt's `dbSha`. A receipt alone is NOT an
   * install (TLA SyncInstall F9). The verdict is memoized by file
   * identity (inode + size + mtime + receipt sha) so a re-sync does not re-hash
   * an unchanged 300 MB catalog.
   */
  verifyInstalled(catalogId: ModuleId): CatalogProbe {
    const file: string = catalogPath(this.dataDir, catalogId);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return { ok: false, reason: 'missing', detail: 'catalog db is not installed' };
    }
    const receiptSha: string | undefined = this.readReceipt(catalogId).dbSha;
    const identity: string = `${String(st.ino)}:${String(st.size)}:${String(st.mtimeMs)}:${receiptSha ?? ''}`;
    if (this.verified.get(catalogId) === identity) {
      return { ok: true };
    }
    const probe: CatalogProbe = probeCatalogFile(file, { deep: false });
    if (!probe.ok) {
      return probe;
    }
    if (receiptSha !== undefined && receiptSha !== fileSha256(file)) {
      return { ok: false, reason: 'corrupt', detail: 'installed bytes do not match the install receipt sha' };
    }
    this.verified.set(catalogId, identity);
    return { ok: true };
  }

  /** Seed the verification memo right after a probed install landed. */
  markVerified(catalogId: ModuleId, dbSha: string): void {
    const st: fs.Stats = fs.statSync(catalogPath(this.dataDir, catalogId));
    this.verified.set(catalogId, `${String(st.ino)}:${String(st.size)}:${String(st.mtimeMs)}:${dbSha}`);
  }

  /** Ids with an installed catalog db (`catalogs/<32-hex>.db`). */
  installedIds(): ModuleId[] {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(this.dataDir, 'catalogs'));
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith('.db'))
      .map((name) => name.slice(0, -'.db'.length))
      .filter((id) => isValidCatalogId(id))
      .sort();
  }

  private readReceipt(catalogId: ModuleId): InstallReceipt {
    try {
      return JSON.parse(fs.readFileSync(metaPath(this.dataDir, catalogId), 'utf8')) as InstallReceipt;
    } catch {
      return {};
    }
  }

  /** Drop cached handles for one catalog — called after a fresh install
   * (new db_sha) so NEW reads open the new file. Any in-flight reader
   * keeps its old handle (rename semantics) and stays deterministic. */
  invalidate(catalogId: ModuleId): void {
    this.installRevision += 1;
    this.verified.delete(catalogId);
    const handle: CatalogHandle | undefined = this.catalogHandles.get(catalogId);
    if (handle !== undefined) {
      this.catalogHandles.delete(catalogId);
      handle.db.close();
    }
    const sidecar: SidecarHandle | undefined = this.sidecarHandles.get(catalogId);
    if (sidecar !== undefined) {
      this.sidecarHandles.delete(catalogId);
      sidecar.db.close();
    }
    try {
      fs.rmSync(metaPath(this.dataDir, catalogId), { force: true });
    } catch {
      // best effort
    }
  }

  // ── read-only catalog access (§6.4) ────────────────────────────────

  /** Open (and cache) the catalog db strictly READ-ONLY. The cache key
   * is the file identity (size + mtime); a replaced catalog forces a
   * fresh open for new readers while the old handle stays valid for
   * whoever still holds it. */
  private openCatalog(catalogId: ModuleId): CatalogHandle {
    const file: string = catalogPath(this.dataDir, catalogId);
    const st: fs.Stats = fs.statSync(file);
    const identity: string = `${st.size}:${st.mtimeMs}`;
    const cached: CatalogHandle | undefined = this.catalogHandles.get(catalogId);
    if (cached !== undefined && cached.identity === identity) {
      return cached;
    }
    if (cached !== undefined) {
      this.catalogHandles.delete(catalogId);
      cached.db.close();
    }
    const db: Database.Database = new Database(file, {
      readonly: true,
      fileMustExist: true,
    });
    const handle: CatalogHandle = { db, dbSha: fileSha256(file), identity };
    this.catalogHandles.set(catalogId, handle);
    return handle;
  }

  /** Latest updates — `ORDER BY jdn DESC` (§6.6). */
  latest(catalogId: ModuleId, query: CatalogBrowseQuery = {}): CatalogPage {
    const handle: CatalogHandle = this.openCatalog(catalogId);
    const { limit, offset } = pageBounds(query);
    const rows: CatalogRow[] = handle.db
      .prepare(
        `SELECT ${PAGE_SQL} FROM masterlist
         ORDER BY "jdn" DESC, "title" COLLATE NOCASE ASC, "link" ASC
         LIMIT ? OFFSET ?`,
      )
      .all(limit + 1, offset) as CatalogRow[];
    return orderedPage(handle.db, rows, limit, offset);
  }

  /** The title of the row keyed `link` (masterlist PRIMARY KEY lookup). */
  titleForLink(catalogId: ModuleId, link: string): string | undefined {
    let handle: CatalogHandle;
    try {
      handle = this.openCatalog(catalogId);
    } catch {
      return undefined;
    }
    const row = handle.db.prepare(`SELECT "title" FROM masterlist WHERE "link" = ?`).get(link) as
      | { title: unknown }
      | undefined;
    return typeof row?.title === 'string' && row.title !== '' ? row.title : undefined;
  }

  /** By title (§6.6; NOCASE + link tiebreak for a deterministic order). */
  byTitle(catalogId: ModuleId, query: CatalogBrowseQuery = {}): CatalogPage {
    const handle: CatalogHandle = this.openCatalog(catalogId);
    const { limit, offset } = pageBounds(query);
    const rows: CatalogRow[] = handle.db
      .prepare(
        `SELECT ${PAGE_SQL} FROM masterlist
         ORDER BY "title" COLLATE NOCASE ASC, "link" ASC
         LIMIT ? OFFSET ?`,
      )
      .all(limit + 1, offset) as CatalogRow[];
    return orderedPage(handle.db, rows, limit, offset);
  }

  // ── FTS5 sidecar (§6.5) + search (§6.6/§10) ───────────────────────

  /** FTS search with cursor pagination. Sidecar rebuilds (db_sha
   * mismatch) are double-buffered: concurrent readers of the previous
   * sidecar keep their open handle and finish deterministically.
   *
   * FMD2 Filter-panel parity (additive): beside the legacy `genre`
   * FTS-phrase filter, row filters compose AFTER the MATCH clause —
   * status equality, authors LIKE-contains, genres[] multi with
   * ANY→OR / ALL→AND of LIKE-contains (DBDataProcess.pas:1416-1427),
   * and the only-new jdn window (:1382-1385). With `q` absent the
   * MATCH clause is skipped entirely and the page serves the filtered
   * `entry` table ordered by jdn DESC (latest parity). */
  search(catalogId: ModuleId, query: CatalogSearchQuery): CatalogPage {
    const sidecar: SidecarHandle = this.ensureSidecar(catalogId);
    const rawQ: string = query.query ?? '';
    const match: string | undefined = rawQ === '' ? undefined : buildMatchQuery(rawQ);
    const filters: SearchRowFilters = {
      ...(query.status !== undefined && query.status !== '' ? { status: query.status } : {}),
      ...(query.authors !== undefined && query.authors !== '' ? { authors: query.authors } : {}),
      ...(query.artists !== undefined && query.artists !== '' ? { artists: query.artists } : {}),
      ...(query.summary !== undefined && query.summary !== '' ? { summary: query.summary } : {}),
      ...(query.genres !== undefined && query.genres.length > 0 ? { genres: query.genres } : {}),
      ...(query.genresExclude !== undefined && query.genresExclude.length > 0
        ? { genresExclude: query.genresExclude }
        : {}),
      genresMode: query.genresMode ?? 'all',
      ...(query.newDays !== undefined ? { newDays: query.newDays } : {}),
    };
    const genre: string | undefined = query.genre;

    // Cursor binding: a cursor carries the query + FULL filter state it
    // was issued for — reusing it against any other combination is
    // rejected, never silently re-paged (pagination stays
    // deterministic).
    const { limit, offset, seek, relevanceSeek, cursor } = decodeSearchCursor(query);
    if (cursor !== undefined && !searchCursorMatches(cursor, match, genre, filters, query.order === 'relevance' ? 'relevance' : undefined)) {
      throw new Error('cursor does not match the issued query');
    }
    const genreFilter: string =
      genre === undefined || genre === '' ? '' : ` AND genres : "${escapeFtsPhrase(genre)}"`;
    const fullMatch: string | undefined =
      match === undefined ? undefined : `(${match})${genreFilter}`;

    const rowFilters: { sql: string; params: readonly (string | number)[] } =
      composeRowFilters(filters);
    const withMatch: boolean = fullMatch !== undefined;
    const relevance: boolean = query.order === 'relevance';
    if (relevance) {
      return this.searchByRelevance(catalogId, sidecar, {
        rawQ,
        fullMatch,
        rowFilters,
        limit,
        offset,
        ...(relevanceSeek !== undefined ? { seek: relevanceSeek } : {}),
        ...(cursor?.p !== undefined ? { seekHint: cursor.p } : {}),
        cursorFor: (last: RelevanceKey, at: number): string =>
          encodeSearchCursor(match ?? '', { r: last, p: at }, genre ?? '', filters, 'relevance'),
      });
    }
    // Keyset (seek) paging, story 59: the stable order is (bm25 rank,
    // rowid) with a query and (sk, ord) without one — `sk` is the
    // jdn-DESC key and `ord` a plain copy of the rowid, so that order is
    // exactly `jdn DESC, rowid`. (A row-value seek only uses BOTH index
    // columns when neither is the rowid: on (sk) alone, a seek deep into
    // a run of equal jdn — a bulk-imported catalog shares one date —
    // scans the run up to the key.)
    // A cursor carries the order key of its page's last row and the next
    // page starts strictly AFTER it: the cost of a page no longer grows
    // with its depth, as `LIMIT ? OFFSET ?` did (page N sorted and
    // materialized N × limit rows to throw them away). Without a query
    // the seek is an index range search on entry_latest. With one, FTS5
    // has to score every match to order by bm25 whatever the page (no
    // index can hold a per-query score), so a page costs O(matches) —
    // the same at page 1 and page 2,000. Pre-keyset `{o}` cursors still
    // resume by offset.
    const orderKey: string = withMatch ? 's.rank' : 'e."sk"';
    const orderRowid: string = withMatch ? 's.rowid' : 'e."ord"';
    const seekSql: string =
      seek === undefined
        ? ''
        : withMatch
          ? ` AND (s.rank > ? OR (s.rank = ? AND s.rowid > ?))`
          : ` AND (e."sk", e."ord") > (?, ?)`;
    const sql: string = `
      SELECT e."link" AS link, e."title" AS title, e."alttitles" AS alttitles,
             e."authors" AS authors, e."artists" AS artists, e."genres" AS genres,
             e."status" AS status, e."summary" AS summary,
             e."numchapter" AS numchapter, e."jdn" AS jdn,
             ${orderKey} AS rk, ${orderRowid} AS rid
      ${withMatch ? 'FROM search_index s JOIN entry e ON e.rowid = s.rowid' : 'FROM entry e'}
      ${withMatch ? 'WHERE search_index MATCH ?' : 'WHERE 1=1'}${rowFilters.sql}${seekSql}
      ORDER BY ${orderKey}, ${orderRowid}
      LIMIT ?${seek === undefined ? ' OFFSET ?' : ''}`;
    const params: (string | number)[] = withMatch ? [fullMatch as string] : [];
    params.push(...rowFilters.params);
    if (seek !== undefined) {
      params.push(...(withMatch ? [seek[0], seek[0], seek[1]] : [seek[0], seek[1]]), limit + 1);
    } else {
      params.push(limit + 1, offset);
    }
    const rows: SeekRow[] = sidecar.db.prepare(sql).all(...params) as SeekRow[];

    const hasMore: boolean = rows.length > limit;
    const pageRows: SeekRow[] = hasMore ? rows.slice(0, limit) : rows;
    const page: CatalogPage = {
      entries: pageRows.map(toEntry),
      total: this.cachedTotal(catalogId, sidecar, fullMatch, filters),
    };
    const last: SeekRow | undefined = pageRows[pageRows.length - 1];
    if (hasMore && last !== undefined) {
      return {
        ...page,
        nextCursor: encodeSearchCursor(match ?? '', { k: [last.rk, last.rid] }, genre ?? '', filters),
      };
    }
    return page;
  }

  /**
   * Story 56 — the RELEVANCE stream (`order: 'relevance'`): the matched
   * rows in the all-sites union's ladder order (search-ranking.ts —
   * tier, de-prioritized last, chapter count, canonical title, link),
   * so every site's stream agrees with the comparator the union merges
   * by. That agreement is what makes the union's cross-page order a
   * true merge: a row a later page serves can never outrank a row an
   * earlier page served (FTS bm25 rank, the default order, put an
   * exact-title "One Piece" behind pages of summary-only matches).
   *
   * The ladder is a JS comparator (Unicode punctuation stripping, the
   * same tier rules), so the order is computed here over the matched
   * rows' SORT FIELDS only — never their summaries — and the page's
   * full rows are then read by rowid. Bounded: O(matches) small tuples,
   * the sorted rowids cached per (catalog sha, query) so a cursor walk
   * sorts once, not once per page.
   */
  private searchByRelevance(
    catalogId: ModuleId,
    sidecar: SidecarHandle,
    req: {
      readonly rawQ: string;
      readonly fullMatch: string | undefined;
      readonly rowFilters: { sql: string; params: readonly (string | number)[] };
      readonly limit: number;
      readonly offset: number;
      /** Keyset cursor (story 59): start strictly after this ladder key. */
      readonly seek?: RelevanceKey;
      /** Where that key sat in the sorted stream when the cursor was issued. */
      readonly seekHint?: number;
      readonly cursorFor: (last: RelevanceKey, at: number) => string;
    },
  ): CatalogPage {
    const withMatch: boolean = req.fullMatch !== undefined;
    const params: (string | number)[] = withMatch ? [req.fullMatch as string] : [];
    params.push(...req.rowFilters.params);
    const key: string = JSON.stringify([catalogId, sidecar.dbSha, req.rawQ, req.fullMatch ?? null, req.rowFilters.sql, params]);
    const rankable = (row: RelevanceKey): RankableEntry & { readonly rid: number } => ({
      title: row[0],
      numChapter: row[1],
      status: row[2],
      link: row[3],
      rid: row[4],
      site: '',
      siteName: '',
      tier: titleMatchTier(req.rawQ, row[0]),
      canonical: canonicalTitle(row[0]),
    });
    // The ladder plus the rowid: a TOTAL order inside one catalog even if
    // two rows shared a link, so the seek below lands on exactly one place.
    const compare = (
      x: RankableEntry & { readonly rid: number },
      y: RankableEntry & { readonly rid: number },
    ): number => compareRankedEntries(x, y) || x.rid - y.rid;
    let order: readonly number[] | undefined = this.relevanceOrders.get(key);
    if (order !== undefined) {
      // LRU touch: re-insert as the newest entry.
      this.relevanceOrders.delete(key);
      this.relevanceOrders.set(key, order);
    } else {
      const keys = sidecar.db
        .prepare(
          `SELECT e.rowid AS rid, e."title" AS title, e."numchapter" AS numchapter,
                  e."status" AS status, e."link" AS link
           ${withMatch ? 'FROM search_index s JOIN entry e ON e.rowid = s.rowid' : 'FROM entry e'}
           ${withMatch ? 'WHERE search_index MATCH ?' : 'WHERE 1=1'}${req.rowFilters.sql}`,
        )
        .all(...params) as RelevanceRow[];
      const ranked = keys.map((row) => rankable(relevanceKeyOf(row)));
      ranked.sort(compare);
      order = ranked.map((row): number => row.rid);
      this.relevanceOrders.set(key, order);
      this.relevanceOrderIds += order.length;
      while (this.relevanceOrderIds > RELEVANCE_ORDER_BUDGET && this.relevanceOrders.size > 1) {
        const oldest: string | undefined = this.relevanceOrders.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.relevanceOrderIds -= this.relevanceOrders.get(oldest)?.length ?? 0;
        this.relevanceOrders.delete(oldest);
      }
    }
    // Keyset seek (story 59): the cursor carries the last row's ladder
    // key, and the page starts at the first row ranked strictly after it
    // — a binary search over the sorted rowids, reading each probe's sort
    // fields by rowid (O(log matches) primary-key lookups). The seek
    // never depends on the cached array's positions, so a cursor resumes
    // at the same row after the cache evicted and re-sorted the stream.
    // The cursor's position hint skips the search when the row is still
    // where it was (the common case: same sorted stream) — verified by
    // its rowid, never trusted blindly.
    let start: number = req.offset;
    const hint: number | undefined = req.seekHint;
    if (req.seek !== undefined && hint !== undefined && order[hint] === req.seek[4]) {
      start = hint + 1;
    } else if (req.seek !== undefined) {
      const after = rankable(req.seek);
      const probe: Database.Statement = sidecar.db.prepare(
        `SELECT e.rowid AS rid, e."title" AS title, e."numchapter" AS numchapter,
                e."status" AS status, e."link" AS link FROM entry e WHERE e.rowid = ?`,
      );
      let lo = 0;
      let hi: number = order.length;
      while (lo < hi) {
        const mid: number = (lo + hi) >>> 1;
        const row = probe.get(order[mid]) as RelevanceRow | undefined;
        if (row !== undefined && compare(rankable(relevanceKeyOf(row)), after) <= 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      start = lo;
    }
    const slice: readonly number[] = order.slice(start, start + req.limit);
    const rows: (CatalogRow & { rid: number })[] =
      slice.length === 0
        ? []
        : (sidecar.db
            .prepare(
              `SELECT e.rowid AS rid, e."link" AS link, e."title" AS title, e."alttitles" AS alttitles,
                      e."authors" AS authors, e."artists" AS artists, e."genres" AS genres,
                      e."status" AS status, e."summary" AS summary,
                      e."numchapter" AS numchapter, e."jdn" AS jdn
               FROM entry e WHERE e.rowid IN (${slice.map((): string => '?').join(',')})`,
            )
            .all(...slice) as (CatalogRow & { rid: number })[]);
    const byRowid = new Map<number, CatalogRow & { rid: number }>(
      rows.map((row): [number, CatalogRow & { rid: number }] => [row.rid, row]),
    );
    const pageRows: (CatalogRow & { rid: number })[] = slice
      .map((rid): (CatalogRow & { rid: number }) | undefined => byRowid.get(rid))
      .filter((row): row is CatalogRow & { rid: number } => row !== undefined);
    const page: CatalogPage = { entries: pageRows.map(toEntry), total: order.length };
    const last: (CatalogRow & { rid: number }) | undefined = pageRows[pageRows.length - 1];
    return start + req.limit < order.length && last !== undefined
      ? { ...page, nextCursor: req.cursorFor(relevanceKeyOf(last), start + slice.indexOf(last.rid)) }
      : page;
  }

  /** Match total for one (sidecar, query, filters): counted once, then
   * served from a bounded cache (the sidecar sha keys it, so a rebuilt
   * sidecar recounts; `newDays` keys by its resolved jdn bound). */
  private cachedTotal(
    catalogId: ModuleId,
    sidecar: SidecarHandle,
    fullMatch: string | undefined,
    filters: SearchRowFilters,
  ): number {
    const rowFilters: { sql: string; params: readonly (string | number)[] } =
      composeRowFilters(filters);
    const key: string = JSON.stringify([catalogId, sidecar.dbSha, fullMatch ?? null, rowFilters.sql, rowFilters.params]);
    const cached: number | undefined = this.totals.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const total: number = countMatches(sidecar.db, fullMatch, filters);
    this.totals.set(key, total);
    while (this.totals.size > TOTALS_CACHE_MAX) {
      const oldest: string | undefined = this.totals.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.totals.delete(oldest);
    }
    return total;
  }

  /** Open the FTS sidecar for `catalogId`, rebuilding it (atomically,
   * double-buffered) when its keyed db_sha no longer matches the
   * installed catalog. */
  ensureSidecar(catalogId: ModuleId): SidecarHandle {
    const catalog: CatalogHandle = this.openCatalog(catalogId);
    const cached: SidecarHandle | undefined = this.sidecarHandles.get(catalogId);
    if (cached !== undefined && cached.dbSha === catalog.dbSha && cached.schema === SIDECAR_SCHEMA) {
      return cached;
    }
    if (cached !== undefined) {
      this.sidecarHandles.delete(catalogId);
      cached.db.close();
    }
    const fresh: SidecarHandle = this.rebuildSidecar(catalogId, catalog.dbSha);
    this.sidecarHandles.set(catalogId, fresh);
    return fresh;
  }

  /**
   * Double-buffered sidecar build (§6.5): write a COMPLETE fresh
   * sidecar at a temp path, then rename it over the active path (same
   * directory → same fs → atomic). Any reader still on the previous
   * sidecar keeps the old inode — searches during replacement read the
   * previous buffer and return deterministic results; new opens see the
   * new buffer. If the process dies mid-build, the active sidecar and
   * the catalogs dir are untouched; the temp file is inert garbage.
   */
  private rebuildSidecar(catalogId: ModuleId, dbSha: string): SidecarHandle {
    const finalPath: string = ftsPath(this.dataDir, catalogId);
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    const tmpPath: string = `${finalPath}.build-${process.pid}-${Date.now()}`;
    try {
      const build: Database.Database = new Database(tmpPath);
      try {
        buildSidecar(build, catalogId, this.dataDir, dbSha);
      } finally {
        build.close();
      }
      fs.renameSync(tmpPath, finalPath);
    } finally {
      // No-op when the rename moved the temp file; cleans up on failure.
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // best effort
      }
    }
    const db: Database.Database = new Database(finalPath);
    return { db, dbSha: readSidecarSha(db), schema: readSidecarMeta(db, 'schema') };
  }

  /** Current sidecar db_sha (`''` when absent) — opens transiently, no
   * caching; used by tests and by `invalidate`. */
  sidecarSha(catalogId: ModuleId): string {
    const cached: SidecarHandle | undefined = this.sidecarHandles.get(catalogId);
    if (cached !== undefined) {
      return cached.dbSha;
    }
    try {
      const db: Database.Database = new Database(ftsPath(this.dataDir, catalogId), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        return readSidecarSha(db);
      } finally {
        db.close();
      }
    } catch {
      return '';
    }
  }

  /** Close every cached handle (shutdown). */
  closeAll(): void {
    for (const handle of this.catalogHandles.values()) {
      handle.db.close();
    }
    this.catalogHandles.clear();
    for (const handle of this.sidecarHandles.values()) {
      handle.db.close();
    }
    this.sidecarHandles.clear();
  }
}

// ── ordered (non-FTS) paging ─────────────────────────────────────────

function orderedPage(db: Database.Database, rows: CatalogRow[], limit: number, offset: number): CatalogPage {
  const hasMore: boolean = rows.length > limit;
  const entries: CatalogEntry[] = (hasMore ? rows.slice(0, limit) : rows).map(toEntry);
  const totalRow: { n: number } | undefined = db
    .prepare(`SELECT COUNT(*) AS n FROM masterlist`)
    .get() as { n: number } | undefined;
  const page: CatalogPage = { entries, total: totalRow === undefined ? entries.length : totalRow.n };
  if (hasMore) {
    return { ...page, nextCursor: encodeOffsetCursor(offset + limit) };
  }
  return page;
}

// ── sidecar schema + build ───────────────────────────────────────────

function buildSidecar(
  db: Database.Database,
  catalogId: ModuleId,
  dataDir: string,
  dbSha: string,
): void {
  db.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE entry (
      rowid INTEGER PRIMARY KEY,
      "link" TEXT NOT NULL,
      "title" TEXT,
      "alttitles" TEXT,
      "authors" TEXT,
      "artists" TEXT,
      "genres" TEXT,
      "status" TEXT,
      "summary" TEXT,
      "numchapter" INTEGER,
      "jdn" INTEGER,
      "sk" INTEGER GENERATED ALWAYS AS (
        CASE WHEN typeof("jdn") IN ('integer', 'real') THEN -"jdn" ELSE ${String(SK_UNDATED)} END
      ) STORED,
      "ord" INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE search_index USING fts5(
      title, summary, genres, alttitles,
      content='entry',
      content_rowid='rowid',
      tokenize='porter unicode61'
    );
  `);
  const insert: Database.Statement = db.prepare(
    `INSERT INTO entry (rowid, "link", "title", "alttitles", "authors", "artists",
                        "genres", "status", "summary", "numchapter", "jdn", "ord")
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const index: Database.Statement = db.prepare(
    `INSERT INTO search_index(rowid, title, summary, genres, alttitles)
     VALUES (?, ?, ?, ?, ?)`,
  );
  // Read the catalog through a SEPARATE strictly read-only connection —
  // the sidecar build never opens the catalog writable (§6.4).
  const src: Database.Database = new Database(catalogPath(dataDir, catalogId), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    // [v0.4.1 OOM incident] STREAMED row-by-row (.iterate), never
    // materialized: the old `.all()` built the ENTIRE masterlist as a
    // JS array of row objects on the old-space heap — 4 real catalogs
    // on the first union search after bootstrap (sidecars are built
    // lazily by the FIRST search; install never builds them) pushed
    // ~1 GB of live strings past V8's ceiling under the 2 Gi cgroup
    // and FATAL-crashed the process mid-request. The iteration keeps
    // exactly ONE row alive at a time: the build's peak heap is
    // O(1) rows, independent of catalog count and size.
    const select: Database.Statement = src.prepare(`SELECT ${PAGE_SQL} FROM masterlist`);
    db.transaction(() => {
      let rowid: number = 0;
      for (const row of select.iterate() as Iterable<CatalogRow>) {
        rowid += 1;
        insert.run(
          rowid,
          row.link,
          row.title,
          row.alttitles,
          row.authors,
          row.artists,
          row.genres,
          row.status,
          row.summary,
          row.numchapter,
          row.jdn,
          rowid,
        );
        index.run(rowid, row.title, row.summary, row.genres, row.alttitles);
      }
      db.prepare(`INSERT INTO meta (key, value) VALUES ('db_sha', ?)`).run(dbSha);
      db.prepare(`INSERT INTO meta (key, value) VALUES ('catalog_id', ?)`).run(catalogId);
      db.prepare(`INSERT INTO meta (key, value) VALUES ('schema', ?)`).run(SIDECAR_SCHEMA);
      // The filter-only seek index (story 59), built after the bulk load.
      db.exec(`CREATE INDEX entry_latest ON entry ("sk", "ord")`);
    })();
  } finally {
    src.close();
  }
}

function readSidecarSha(db: Database.Database): string {
  return readSidecarMeta(db, 'db_sha');
}

function readSidecarMeta(db: Database.Database, key: string): string {
  try {
    const row: { value: string } | undefined = db
      .prepare(`SELECT value FROM meta WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row === undefined ? '' : row.value;
  } catch {
    return '';
  }
}

function countMatches(
  db: Database.Database,
  match: string | undefined,
  filters: SearchRowFilters,
): number {
  const rowFilters: { sql: string; params: readonly (string | number)[] } =
    composeRowFilters(filters);
  const withMatch: boolean = match !== undefined;
  try {
    const row: { n: number } | undefined = db
      .prepare(
        `
        SELECT COUNT(*) AS n
        ${withMatch ? 'FROM search_index s JOIN entry e ON e.rowid = s.rowid' : 'FROM entry e'}
        ${withMatch ? 'WHERE search_index MATCH ?' : 'WHERE 1=1'}${rowFilters.sql}`,
      )
      .get(...(withMatch ? [match as string, ...rowFilters.params] : [...rowFilters.params])) as
      | { n: number }
      | undefined;
    return row === undefined ? 0 : row.n;
  } catch {
    return 0;
  }
}

// ── FMD2 Filter-panel row filters (WHERE composition) ───────────────

/** Row filters composed after the FTS MATCH clause (FMD2 parity). */
export interface SearchRowFilters {
  /** Exact `status` column equality (FMD2 stStatus, DBDataProcess:1404). */
  readonly status?: string;
  /** `authors` column LIKE-contains (DBDataProcess:1394). */
  readonly authors?: string;
  /** `artists` column LIKE-contains (FMD2 edFilterArtists, additive). */
  readonly artists?: string;
  /** `summary` column LIKE-contains (FMD2 edFilterSummary, additive). */
  readonly summary?: string;
  /** Each genre must appear in `genres` (LIKE-contains). */
  readonly genres?: readonly string[];
  /**
   * `!`-prefixed custom genres (audit (b)2 fix): each composes as a
   * `NOT LIKE` exclude — AND-composed among themselves and with the
   * include block (`genresMode` joins INCLUDES only). A genre listed
   * in BOTH lists resolves to exclude-only (the exclusion wins).
   */
  readonly genresExclude?: readonly string[];
  /** `'all'` (FMD2 rbAll default) ANDs the genre clauses; `'any'` ORs. */
  readonly genresMode: 'all' | 'any';
  /** Only-new window: `jdn > JDN(today) - newDays` (DBDataProcess:1382). */
  readonly newDays?: number;
}

/** JDN of today (UTC) — the only-new window anchor (FMD2 uses local
 * `Now`; UTC is the server-side deterministic default). */
export function jdnToday(): number {
  const now: Date = new Date();
  return dateToJdn({
    year: now.getUTCFullYear(),
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate(),
  });
}

/** Escape SQL LIKE wildcards in a user value (`%`/`_` are literal). */
export function escapeLikeValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * Compose the post-MATCH WHERE fragment (each clause starts with its
 * own ` AND`, so callers append it after `WHERE 1=1` / the MATCH).
 *
 * Genres: FMD2 parity is a LIKE-contains per genre joined by OR
 * (`rbAny`/one-of) or AND (`rbAll`/all — the FMD2 default). SQLite
 * LIKE is already case-insensitive for ASCII, matching FMD2's
 * LIKE-based AddSQLSimpleFilter. Note (documented fast-path): SQLite
 * can only use an index over a LIKE when the pattern is a literal
 * PREFIX (`LIKE 'x%'`) — contains-matching (`%x%`) scans; the catalogs
 * are read-only attached files where the FTS sidecar already carries
 * the hot path, so contains-parity is kept and the prefix fast-path
 * is deliberately NOT taken (it would change FMD2 semantics).
 *
 * Genre EXCLUDES (`!`/`-` custom genres, audit (b)2): composition
 * matrix — includes join by genresMode (OR for 'any', AND for 'all'),
 * excludes always AND among themselves, and the exclude block ANDs
 * onto whatever the include block produced:
 *   includes=[A,B] any  + excludes=[C]   → (A OR B) AND NOT C
 *   includes=[A,B] all  + excludes=[C,D] → (A AND B) AND NOT C AND NOT D
 *   includes=[]         + excludes=[C]   → NOT C (exclude-only filter)
 *   X in both lists     → exclude wins (X dropped from includes)
 */
export function composeRowFilters(filters: SearchRowFilters): {
  sql: string;
  params: readonly (string | number)[];
} {
  const parts: string[] = [];
  const params: (string | number)[] = [];
  if (filters.status !== undefined) {
    parts.push(` AND e."status" = ?`);
    params.push(filters.status);
  }
  if (filters.authors !== undefined) {
    parts.push(` AND e."authors" LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLikeValue(filters.authors)}%`);
  }
  if (filters.artists !== undefined) {
    parts.push(` AND e."artists" LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLikeValue(filters.artists)}%`);
  }
  if (filters.summary !== undefined) {
    parts.push(` AND e."summary" LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLikeValue(filters.summary)}%`);
  }
  const genres: readonly string[] = filters.genres ?? [];
  const excludes: readonly string[] = filters.genresExclude ?? [];
  // Exclusion wins on collision (FMD2 unchecking the box): a genre in
  // both lists drops out of the includes — the NOT LIKE always applies.
  const excluded: ReadonlySet<string> = new Set(excludes);
  const includes: readonly string[] = genres.filter((g): boolean => !excluded.has(g));
  if (includes.length > 0) {
    const clauses: string[] = includes.map((): string => `e."genres" LIKE ? ESCAPE '\\'`);
    const genreParams: string[] = includes.map((g): string => `%${escapeLikeValue(g)}%`);
    const join: string = filters.genresMode === 'any' ? ' OR ' : ' AND ';
    parts.push(` AND (${clauses.join(join)})`);
    params.push(...genreParams);
  }
  if (excludes.length > 0) {
    // Excludes AND among themselves regardless of genresMode — FMD2's
    // uncheck list composes additively-negatively (AddSQLSimpleFilter
    // appends each as its own AND NOT LIKE, DBDataProcess.pas:1425).
    for (const g of excludes) {
      parts.push(` AND e."genres" NOT LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLikeValue(g)}%`);
    }
  }
  if (filters.newDays !== undefined) {
    parts.push(` AND e."jdn" > ?`);
    params.push(jdnToday() - filters.newDays);
  }
  return { sql: parts.join(''), params };
}

// ── pagination + query plumbing ─────────────────────────────────────

function pageBounds(query: CatalogBrowseQuery): { limit: number; offset: number } {
  const limit: number = Math.min(
    CATALOG_PAGE_MAX,
    Math.max(1, Math.trunc(query.limit ?? CATALOG_PAGE_DEFAULT)),
  );
  if (query.offset !== undefined) {
    return { limit, offset: Math.max(0, Math.trunc(query.offset)) };
  }
  const page: number = Math.max(1, Math.trunc(query.page ?? 1));
  return { limit, offset: (page - 1) * limit };
}

/** User query → safe FTS5 MATCH: whitespace tokens ANDed as quoted
 * phrases; a trailing `*` becomes a prefix query. Throws on an empty
 * query (the API layer validates first). */
export function buildMatchQuery(raw: string): string {
  const tokens: string[] = raw
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    throw new Error('empty search query');
  }
  const parts: string[] = tokens.map((t) => {
    if (t.endsWith('*') && t.length > 1) {
      return `"${escapeFtsPhrase(t.slice(0, -1))}"*`;
    }
    return `"${escapeFtsPhrase(t)}"`;
  });
  return parts.join(' AND ');
}

function escapeFtsPhrase(phrase: string): string {
  return phrase.replaceAll('"', '""');
}

// ── cursor encoding (opaque, query-bound) ───────────────────────────

interface OffsetCursor {
  o: number;
}

/**
 * Search cursor payload — binds the FULL issued filter state (FMD2
 * filter fields + match expression + offset) so a cursor can never be
 * silently re-paged against a different filter combination. `g` is the
 * legacy single-genre FTS phrase filter.
 */
interface SearchCursor {
  q: string;
  /** Keyset: the order key + rowid of the last row served (story 59). */
  k?: SeekKey;
  /** Keyset on the relevance stream: the last row's ladder key (story 59). */
  r?: RelevanceKey;
  /** Its position in the sorted stream (a verified hint, see searchByRelevance). */
  p?: number;
  /** Pre-keyset cursors: the absolute offset of the next row. */
  o?: number;
  /** Story 56: the relevance stream (absent = the default FTS rank order). */
  or?: 'relevance';
  g?: string;
  st?: string;
  a?: string;
  ar?: string;
  sm?: string;
  gs?: string;
  ge?: string;
  gm?: 'all' | 'any';
  nd?: number;
}

/** [order key, rowid] — see CatalogFileStore.search. */
type SeekKey = readonly [number, number];

/**
 * The relevance stream's seek key (story 56's ladder, story 59's
 * keyset): the sort fields of the last row served — [title, numChapter,
 * status, link, rowid]; tier and canonical title derive from the title
 * and the query, exactly as the sort derives them.
 */
type RelevanceKey = readonly [string, number, string, string, number];

interface RelevanceRow {
  readonly rid: number;
  readonly title: string | null;
  readonly numchapter: number | null;
  readonly status: string | null;
  readonly link: string;
}

function relevanceKeyOf(row: RelevanceRow): RelevanceKey {
  return [row.title ?? '', row.numchapter ?? 0, row.status ?? '', row.link, row.rid];
}

function isRelevanceKey(value: unknown): value is RelevanceKey {
  return (
    Array.isArray(value) &&
    value.length === 5 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'number' &&
    typeof value[2] === 'string' &&
    typeof value[3] === 'string' &&
    typeof value[4] === 'number'
  );
}

/** Genres join separator (a char that never occurs in a genre name). */
const CURSOR_GENRE_SEP = '\x1f';

function cursorGenreKey(genres: readonly string[]): string {
  return genres.join(CURSOR_GENRE_SEP);
}

function encodeOffsetCursor(offset: number): string {
  const payload: OffsetCursor = { o: offset };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function encodeSearchCursor(
  match: string,
  seek: { readonly k: SeekKey } | { readonly r: RelevanceKey; readonly p: number },
  genre: string,
  filters: SearchRowFilters,
  order?: 'relevance',
): string {
  const payload: SearchCursor = { q: match, ...('r' in seek ? { r: seek.r, p: seek.p } : { k: seek.k }) };
  if (order !== undefined) {
    payload.or = order;
  }
  if (genre !== '') {
    payload.g = genre;
  }
  if (filters.status !== undefined) {
    payload.st = filters.status;
  }
  if (filters.authors !== undefined) {
    payload.a = filters.authors;
  }
  if (filters.artists !== undefined) {
    payload.ar = filters.artists;
  }
  if (filters.summary !== undefined) {
    payload.sm = filters.summary;
  }
  const genres: readonly string[] = filters.genres ?? [];
  if (genres.length > 0) {
    payload.gs = cursorGenreKey(genres);
    payload.gm = filters.genresMode;
  }
  const excludes: readonly string[] = filters.genresExclude ?? [];
  if (excludes.length > 0) {
    payload.ge = cursorGenreKey(excludes);
  }
  if (filters.newDays !== undefined) {
    payload.nd = filters.newDays;
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

interface DecodedSearchCursor {
  limit: number;
  offset: number;
  /** Set for a keyset cursor: the page starts strictly after this key. */
  seek?: SeekKey;
  /** The same on the relevance stream. */
  relevanceSeek?: RelevanceKey;
  cursor?: SearchCursor;
}

function isSeekKey(value: unknown): value is SeekKey {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((n: unknown): boolean => typeof n === 'number' && Number.isFinite(n))
  );
}

function decodeSearchCursor(query: CatalogSearchQuery): DecodedSearchCursor {
  const limit: number = Math.min(
    CATALOG_PAGE_MAX,
    Math.max(1, Math.trunc(query.limit ?? CATALOG_PAGE_DEFAULT)),
  );
  if (query.cursor !== undefined && query.cursor !== '') {
    let payload: SearchCursor;
    try {
      payload = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')) as SearchCursor;
    } catch {
      throw new Error('malformed cursor');
    }
    if (typeof payload !== 'object' || payload === null) {
      throw new Error('malformed cursor');
    }
    if (isSeekKey(payload.k)) {
      return { limit, offset: 0, seek: payload.k, cursor: payload };
    }
    if (isRelevanceKey(payload.r)) {
      return { limit, offset: 0, relevanceSeek: payload.r, cursor: payload };
    }
    if (typeof payload.o !== 'number' || payload.o < 0) {
      throw new Error('malformed cursor');
    }
    return { limit, offset: Math.trunc(payload.o), cursor: payload };
  }
  const page: number = Math.max(1, Math.trunc(query.page ?? 1));
  return { limit, offset: (page - 1) * limit };
}

/** A decoded cursor must match the issued match expression, legacy
 * genre filter, and every row filter — else the caller 400s. */
function searchCursorMatches(
  cursor: SearchCursor,
  match: string | undefined,
  genre: string | undefined,
  filters: SearchRowFilters,
  order: 'relevance' | undefined,
): boolean {
  if (cursor.q !== (match ?? '')) {
    return false;
  }
  if ((cursor.g ?? '') !== (genre ?? '')) {
    return false;
  }
  if ((cursor.st ?? '') !== (filters.status ?? '')) {
    return false;
  }
  if ((cursor.a ?? '') !== (filters.authors ?? '')) {
    return false;
  }
  if ((cursor.ar ?? '') !== (filters.artists ?? '')) {
    return false;
  }
  if ((cursor.sm ?? '') !== (filters.summary ?? '')) {
    return false;
  }
  const genres: readonly string[] = filters.genres ?? [];
  if (genres.length > 0) {
    if (cursor.gs !== cursorGenreKey(genres) || (cursor.gm ?? 'all') !== filters.genresMode) {
      return false;
    }
  } else if (cursor.gs !== undefined) {
    return false;
  }
  const excludes: readonly string[] = filters.genresExclude ?? [];
  if (excludes.length > 0) {
    if (cursor.ge !== cursorGenreKey(excludes)) {
      return false;
    }
  } else if (cursor.ge !== undefined) {
    return false;
  }
  if ((cursor.nd ?? undefined) !== filters.newDays) {
    return false;
  }
  if ((cursor.or ?? undefined) !== order) {
    return false;
  }
  return true;
}

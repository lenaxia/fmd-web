/**
 * Catalog sync service (DESIGN.md §6.1–§6.3) — the write side of the
 * FMD2-DB pipeline, parity with `GitHubRepoV3.pas` + `DBUpdater.pas`:
 *
 * 1. Update check: GitHub commits API, ONE call (`commits?sha=<ref>&
 *    per_page=1`, GitHubRepoV3.pas:178) → head SHA; a moved pin defines
 *    the changed set (pending carry-over + the module registry's catalog
 *    ids); per-file change detection rides the blob conditional GETs.
 * 2. Fetch: `<dbUrl>/7z/<ID>.7z`, conditional GET (ETag /
 *    If-None-Match), every request gated by the token-bucket budget
 *    (10 req/s, burst 50).
 * 3. Extract: 7zz → a fresh, uniquely named temp dir → PROBE the
 *    extracted db (SQLite header, read-only open, quick_check, the
 *    `masterlist` columns) → sha256 → ATOMIC RENAME into
 *    `data/catalogs/<ID>.db` (never in-place; a crash anywhere before
 *    the rename leaves the previous catalog — or no catalog — visible,
 *    never a partial one; a payload that fails the probe is refused
 *    with a typed `invalid-catalog:` failure and the previous copy stays).
 *    Syncs of one id are single-flight: a second request joins the one
 *    in flight instead of racing it into the same target.
 * 3b. Self-repair: the stored ETag is only sent when the installed copy
 *    verifies (exists, opens, receipt sha matches) — a missing/broken
 *    catalog drops its ETag and fetches unconditionally (no 304-forever).
 * 4. Batch state: pending set + per-file ETags persist atomically
 *    after every step; a crash mid-batch resumes exactly where it
 *    stopped (GitHubRepoV3.pas:69-113 work-file model, extended).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type {
  CatalogStore,
  CatalogSyncResult,
  CatalogSyncService,
  CatalogUpdateCheck,
  ModuleId,
} from '@fmd/contract';
import { BatchStateStore, type CatalogBatchState } from './batch-state.js';
import { CatalogFileStore, fileSha256, isValidCatalogId } from './catalog-store.js';
import { listFiles, SevenZipExtractor, type Extractor } from './extract.js';
import { CatalogIntegrityError, probeCatalogFile, type CatalogProbe } from './integrity.js';
import { RateLimitedError, RATE_LIMIT_MESSAGE_PREFIX, SyncHttpClient } from './http-client.js';
import {
  CATALOG_RATE_BUDGET,
  systemClock,
  TokenBucket,
  type SyncClock,
} from './rate-budget.js';

/** FMD2-DB repo pin (§6; FMDOptions DB_URL / GitHubRepoV3 config). */
export const FMD2_DB_REPO_DEFAULT = {
  owner: 'dazedcat19',
  name: 'FMD2-DB',
  ref: 'master',
} as const;

/**
 * Default catalog blob base — the LIVE FMD2-DB layout is
 * `<base>/7z/<ID>.7z` (FMD2 dist config.json db_url:
 * `https://raw.githubusercontent.com/dazedcat19/FMD2-DB/master/7z/
 * <website>.7z`). Launch defect (b): the historical default carried a
 * phantom `/db` segment (`.../master/db`) that 404s on every catalog
 * fetch — this constant is the corrected, live-verified default.
 */
export const DEFAULT_FMD2_DB_URL: string = `https://raw.githubusercontent.com/${FMD2_DB_REPO_DEFAULT.owner}/${FMD2_DB_REPO_DEFAULT.name}/${FMD2_DB_REPO_DEFAULT.ref}`;

/** Composed catalog blob URL (§6.2): `<dbUrl>/7z/<ID>.7z`. */
export function catalogBlobUrl(dbUrl: string, catalogId: ModuleId): string {
  return `${dbUrl.replace(/\/+$/, '')}/7z/${catalogId}.7z`;
}

export interface CatalogSyncOptions {
  /** Data root: catalogs/, fts/, tmp/ and the batch state live here. */
  readonly dataDir: string;
  /** Blob base (`<dbUrl>/7z/<ID>.7z`, §6.2). Defaults to the pinned
   * FMD2-DB raw URL; tests point it at the loopback mock server. */
  readonly dbUrl?: string;
  /** Commits API base (§6.1). Defaults to `https://api.github.com`. */
  readonly apiBase?: string;
  /** Repo pin. Defaults to `dazedcat19/FMD2-DB@master`. */
  readonly repo?: typeof FMD2_DB_REPO_DEFAULT;
  /** GitHub token (anonymous works, tightly rate-limited). */
  readonly token?: string;
  /** Catalog id universe hook (the module registry supplies it in
   * production; tests wire fixture ids). */
  readonly knownCatalogIds?: () => readonly ModuleId[];
  /** Clock — inject a fake in tests for deterministic budget pacing. */
  readonly clock?: SyncClock;
  /** Budget — defaults to the §6.1 10 r/s / burst-50 bucket. */
  readonly budget?: TokenBucket;
  /** Extractor — defaults to the docker-shipped 7zz/7za binary. */
  readonly extractor?: Extractor;
  /** Transport override for loopback integration tests. */
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  /** Batch state file (defaults `<dataDir>/sync/catalog-batch.json`). */
  readonly statePath?: string;
  /**
   * Fault-injection hook, called AFTER extraction, immediately before
   * the atomic rename lands the new catalog. A throw (or a hard exit)
   * here simulates the §6.3 crash window; the invariant under test is
   * that no partial catalog is ever visible at the target path.
   */
  readonly onBeforeInstall?: (catalogId: ModuleId) => void;
}

interface CommitRow {
  sha?: unknown;
}

export class CatalogSync implements CatalogSyncService {
  readonly store: CatalogStore;

  private readonly dataDir: string;
  private readonly dbUrl: string;
  private readonly apiBase: string;
  private readonly repo: typeof FMD2_DB_REPO_DEFAULT;
  private readonly knownCatalogIds: () => readonly ModuleId[];
  private readonly budget: TokenBucket;
  private readonly extractor: Extractor;
  private readonly http: SyncHttpClient;
  private readonly state: BatchStateStore;
  private readonly onBeforeInstall: ((catalogId: ModuleId) => void) | undefined;
  private readonly fileStore: CatalogFileStore;
  /** Per-id single-flight: concurrent syncs of one id join this promise. */
  private readonly inflight: Map<ModuleId, Promise<CatalogSyncResult>> = new Map();
  /** Per-id re-pend generation (bumped when an update check pends the
   * id); an install that started under an older generation keeps the id
   * pending (TLA SyncInstall F2). */
  private readonly pendGeneration: Map<ModuleId, number> = new Map();

  constructor(options: CatalogSyncOptions) {
    this.dataDir = options.dataDir;
    this.repo = options.repo ?? FMD2_DB_REPO_DEFAULT;
    this.dbUrl = options.dbUrl ?? DEFAULT_FMD2_DB_URL;
    this.apiBase = options.apiBase ?? 'https://api.github.com';
    const clock: SyncClock = options.clock ?? systemClock;
    this.budget =
      options.budget ?? new TokenBucket(CATALOG_RATE_BUDGET.burst, CATALOG_RATE_BUDGET.requestsPerSecond, clock);
    this.extractor = options.extractor ?? new SevenZipExtractor();
    this.http = new SyncHttpClient(
      this.budget,
      clock,
      options.token === undefined ? {} : { token: options.token },
      options.fetchImpl,
    );
    this.state = new BatchStateStore(
      options.statePath ?? path.join(this.dataDir, 'sync', 'catalog-batch.json'),
      `${this.repo.owner}/${this.repo.name}`,
    );
    this.knownCatalogIds = options.knownCatalogIds ?? (() => []);
    this.onBeforeInstall = options.onBeforeInstall;
    this.fileStore = new CatalogFileStore({ dataDir: this.dataDir });
    this.store = this.fileStore;
  }

  /** §6.1 — exactly one commits-API call; no blob traffic here. */
  async checkForUpdates(): Promise<CatalogUpdateCheck> {
    const url: string =
      `${this.apiBase}/repos/${this.repo.owner}/${this.repo.name}/commits` +
      `?sha=${this.repo.ref}&per_page=1`;
    const current: CatalogBatchState = this.state.load();
    const { data, etag, status } = await this.http.getJson(url, current.lastCommitEtag);
    if (status === 304 || data === null) {
      // Conditional re-check: the pin has not moved.
      return {
        repo: `${this.repo.owner}/${this.repo.name}`,
        headSha: current.lastCommitSha,
        changed: false,
        changedIds: [...current.pending],
      };
    }
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error('sync: commits API returned no commits');
    }
    const headSha: string = (data[0] as CommitRow).sha as string;
    if (typeof headSha !== 'string' || headSha === '') {
      throw new Error('sync: commits API returned no sha');
    }
    const changed: boolean = headSha !== current.lastCommitSha;
    const changedIds: ModuleId[] = [...current.pending];
    if (changed) {
      // New pin → re-verify every known catalog via its per-file ETag.
      for (const id of this.knownCatalogIds()) {
        if (!changedIds.includes(id)) {
          changedIds.push(id);
        }
      }
      const frozen: readonly ModuleId[] = changedIds;
      this.state.mutate((state) => {
        state.pending = [...frozen];
      });
      for (const id of frozen) {
        this.pendGeneration.set(id, (this.pendGeneration.get(id) ?? 0) + 1);
      }
    }
    this.state.markChecked(headSha, etag);
    return {
      repo: `${this.repo.owner}/${this.repo.name}`,
      headSha,
      changed,
      changedIds,
    };
  }

  /**
   * §6.2–§6.3 — fetch + extract + atomic install of one catalog.
   * `onProgress` receives the fine-grained phases (downloading →
   * extracting → installing) so the WS hub can stream provisioning
   * progress (site-first browse); it is optional and purely observative.
   */
  async syncCatalog(
    catalogId: ModuleId,
    onProgress?: (phase: 'downloading' | 'extracting' | 'installing') => void,
  ): Promise<CatalogSyncResult> {
    if (!isValidCatalogId(catalogId)) {
      return { id: catalogId, state: 'failed', error: `invalid catalog id: ${catalogId}` };
    }
    // Single-flight (TLA SyncInstall F1): a second sync of the same id
    // joins the in-flight one (its progress callback is not replayed —
    // the joiner receives the same terminal result).
    const running: Promise<CatalogSyncResult> | undefined = this.inflight.get(catalogId);
    if (running !== undefined) {
      return running;
    }
    const flight: Promise<CatalogSyncResult> = this.syncCatalogOnce(catalogId, onProgress).finally((): void => {
      this.inflight.delete(catalogId);
    });
    this.inflight.set(catalogId, flight);
    return flight;
  }

  /** Ids with an installed catalog db (user-installed ones included). */
  installedIds(): ModuleId[] {
    return this.fileStore.installedIds();
  }

  /** Is the installed copy of `catalogId` trustworthy (db exists, opens,
   * answers the masterlist probe, matches its receipt sha)? */
  verifyInstalled(catalogId: ModuleId): CatalogProbe {
    return this.fileStore.verifyInstalled(catalogId);
  }

  /**
   * Boot-time garbage collection (TLA SyncInstall NEW-4): `tmp/` only
   * ever holds in-flight archives/extract dirs, so anything present
   * before the first sync of this process is crash residue. Call before
   * any sync starts.
   */
  sweepTempDir(): number {
    const tmpDir: string = path.join(this.dataDir, 'tmp');
    let names: string[];
    try {
      names = fs.readdirSync(tmpDir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      try {
        fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
        removed += 1;
      } catch {
        // best effort — retried next boot
      }
    }
    return removed;
  }

  private async syncCatalogOnce(
    catalogId: ModuleId,
    onProgress?: (phase: 'downloading' | 'extracting' | 'installing') => void,
  ): Promise<CatalogSyncResult> {
    const url: string = catalogBlobUrl(this.dbUrl, catalogId);
    const generation: number = this.pendGeneration.get(catalogId) ?? 0;
    let etag: string = this.state.load().etags[catalogId] ?? '';
    if (etag !== '' && !this.fileStore.verifyInstalled(catalogId).ok) {
      // NEW-1/F9: an ETag vouches for bytes we no longer hold (deleted,
      // truncated, corrupt, receipt mismatch) — a conditional GET would
      // answer 304 forever. Drop it and fetch unconditionally.
      this.state.clearEtag(catalogId);
      etag = '';
    }
    onProgress?.('downloading');
    let response;
    try {
      response = await this.http.getBlob(url, etag);
    } catch (err: unknown) {
      // Pending keeps the id → resumable; the error string is surfaced.
      // CatalogBlobMissingError keeps its stable `no-catalog:` prefix —
      // the site-first browse taxonomy keys on it (no prebuilt catalog).
      return { id: catalogId, state: 'failed', error: String((err as Error).message) };
    }
    if (response.status === 304) {
      // Unchanged: drop from pending, keep the ETag (§6.1 conditional GET).
      this.state.markFetched(catalogId, etag, this.repended(catalogId, generation));
      return { id: catalogId, state: 'unchanged' };
    }
    try {
      onProgress?.('extracting');
      const meta: { dbSha: string; bytes: number } = await this.installBlob(
        catalogId,
        response.body,
        (): void => {
          onProgress?.('installing');
        },
      );
      this.state.markFetched(catalogId, response.etag, this.repended(catalogId, generation));
      return { id: catalogId, state: 'updated', dbSha: meta.dbSha, bytes: meta.bytes };
    } catch (err: unknown) {
      return { id: catalogId, state: 'failed', error: String((err as Error).message) };
    }
  }

  private repended(catalogId: ModuleId, startedAt: number): boolean {
    return (this.pendGeneration.get(catalogId) ?? 0) !== startedAt;
  }

  /**
   * Install pipeline: tmp 7z → extract into a FRESH temp dir → locate
   * the single .db → probe → sha256 → ATOMIC RENAME to
   * data/catalogs/<ID>.db. Never in-place: the rename either fully
   * lands the new file or (on a crash before it) leaves the previous
   * state untouched; a payload that fails the probe never reaches the
   * rename (CatalogIntegrityError, previous copy + receipt kept).
   */
  private async installBlob(
    catalogId: ModuleId,
    blob: Buffer,
    onInstalling?: () => void,
  ): Promise<{ dbSha: string; bytes: number }> {
    const tmpDir: string = path.join(this.dataDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    // Unique per install (not just per ms+pid: two same-ms syncs shared
    // one extract dir — TLA SyncInstall F1).
    const nonce: string = `${String(Date.now())}-${String(process.pid)}-${randomBytes(4).toString('hex')}`;
    const archivePath: string = path.join(tmpDir, `${catalogId}.${nonce}.7z`);
    const extractDir: string = path.join(tmpDir, `${catalogId}.${nonce}.x`);
    try {
      fs.writeFileSync(archivePath, blob);
      // The temp dir is only touched again AFTER extraction completed.
      await this.extractor.extract(archivePath, extractDir);

      // ── crash window under test: extraction done, rename next ──
      this.onBeforeInstall?.(catalogId);
      onInstalling?.();

      const dbs: string[] = listFiles(extractDir).filter((f) => f.endsWith('.db'));
      if (dbs.length !== 1) {
        throw new Error(`catalog archive must contain exactly one .db (got ${String(dbs.length)})`);
      }
      const extracted: string = path.join(extractDir, dbs[0] as string);
      // F8: validate BEFORE anything touches the installed copy.
      const probe: CatalogProbe = probeCatalogFile(extracted, { deep: true });
      if (!probe.ok) {
        throw new CatalogIntegrityError(probe.reason, probe.detail);
      }
      const dbSha: string = fileSha256(extracted);
      const bytes: number = fs.statSync(extracted).size;
      const catalogsDir: string = path.join(this.dataDir, 'catalogs');
      fs.mkdirSync(catalogsDir, { recursive: true });
      const target: string = path.join(catalogsDir, `${catalogId}.db`);
      // Atomic swap-in: fsync the file so the rename publishes complete
      // content, then rename (same dataDir tree → same filesystem).
      const fd: number = fs.openSync(extracted, 'r+');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.fileStore.invalidate(catalogId);
      fs.renameSync(extracted, target);
      this.fileStore.writeInstallReceipt(catalogId, dbSha, new Date().toISOString());
      this.fileStore.markVerified(catalogId, dbSha);
      // Fresh install → the sidecar rebuilds from the new db_sha on the
      // next search (§6.5 keyed-by-db_sha invalidation).
      return { dbSha, bytes };
    } finally {
      try {
        fs.rmSync(archivePath, { force: true });
      } catch {
        // best effort
      }
      try {
        fs.rmSync(extractDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }

  /**
   * Drain the changed set (pending carry-over + caller ids). Each
   * success drops the id from the persisted pending set immediately, so
   * a crash mid-batch resumes exactly at the remaining ids. A rate
   * limit stops the batch cleanly — remaining ids stay pending.
   */
  async syncChanged(ids?: readonly ModuleId[]): Promise<readonly CatalogSyncResult[]> {
    const queue: ModuleId[] = [];
    const push = (id: ModuleId): void => {
      if (!queue.includes(id)) {
        queue.push(id);
      }
    };
    if (ids !== undefined) {
      for (const id of ids) {
        push(id);
      }
    }
    for (const id of this.state.load().pending) {
      push(id);
    }
    const results: CatalogSyncResult[] = [];
    for (const id of queue) {
      const result: CatalogSyncResult = await this.syncCatalog(id);
      results.push(result);
      if (result.error !== undefined && result.error.startsWith(RATE_LIMIT_MESSAGE_PREFIX)) {
        break;
      }
    }
    return results;
  }

  /** Sidecar invalidation hook (contract): drop caches + receipt so the
   * next read re-derives state from the files (db_sha change → sidecar
   * rebuilds, §6.5). */
  invalidate(catalogId: ModuleId): void {
    this.fileStore.invalidate(catalogId);
  }
}

// RateLimitedError is exported for typed catching by callers; inside the
// batch it is recognized via its stable message prefix so the result
// type stays contract-only.
export { RateLimitedError };

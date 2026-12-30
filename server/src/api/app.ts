/**
 * The §10 Fastify application (DESIGN.md §10): one `buildApp(deps,
 * options)` used by BOTH the integration tests (`fastify.inject`, fully
 * offline) and the runtime entry (main.ts bridges raw http → app.inject).
 *
 * Wiring per route: zod parses at the boundary (`parseOr400`) and
 * handlers receive inferred, narrowed types; outgoing bodies are
 * re-validated through the same response schemas (parse before send —
 * the schemas stay the single source of truth both ways); failures map
 * onto the typed error envelope via the central error handler.
 * Services are ports (see services.ts) — SQLite adapters land with the
 * db story.
 */
import { createReadStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ServerResponse } from 'node:http';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import type {
  CatalogBrowseQuery,
  CatalogFallbackStore,
  CatalogPage,
  CatalogSearchQuery,
  HealthStatus,
  ReadinessStatus,
} from '@fmd/contract';
import { CatalogFallbackError, JobStateSchema, MANGAINFO_TITLE_PLACEHOLDER, type JobStateT } from '@fmd/contract';
import type { FmdMetrics } from '../observability/metrics.js';
import { ApiError, isAlreadyDownloaded, toErrorBody, notFound, validationError } from './errors.js';
import { decodeCursor } from './cursor.js';
import { generateOpenApiDocument, type OpenApiDocument } from './openapi.js';
import { NetworkGuard, SECURITY_HEADERS, refusalBody, wsAdmission, type GuardRefusal } from './network-guard.js';
import {
  AccountListResponseSchema,
  AccountLoginResponseSchema,
  AccountResponseSchema,
  AccountUpsertRequestSchema,
  AllSitesSearchQuerySchema,
  AllSitesSearchResponseSchema,
  PreferredSitesResponseSchema,
  PreferredSitesUpdateRequestSchema,
  ApiTokenResponseSchema,
  CatalogBrowseQuerySchema,
  CatalogPageResponseSchema,
  CatalogSearchQuerySchema,
  CatalogSyncAllResponseSchema,
  CatalogSyncResponseSchema,
  CatalogSyncResultSchema,
  type CatalogSyncResultT,
  normalizeGenresParam,
  HealthzResponseSchema,
  InfoRequestSchema,
  InfoResponseSchema,
  JobCreatedResponseSchema,
  JobCreateRequestSchema,
  JobBatchCreateRequestSchema,
  JobBatchCreatedResponseSchema,
  JobIdSchema,
  JobsListQuerySchema,
  JobsListResponseSchema,
  JobActionRequestSchema,
  JobActionResponseSchema,
  JobDeleteQuerySchema,
  JobDeletedResponseSchema,
  JobBulkActionRequestSchema,
  JobBulkActionResponseSchema,
  LibraryListQuerySchema,
  LastRescanResponseSchema,
  RescanQuerySchema,
  RescanResponseSchema,
  TitleFilesQuerySchema,
  TitleFilesResponseSchema,
  LibraryListResponseSchema,
  ModuleIdSchema,
  ModuleListResponseSchema,
  ModuleSummarySchema,
  ModuleUpdateRequestSchema,
  ModuleBulkUpdateRequestSchema,
  ModuleBulkUpdateResponseSchema,
  ModuleCheckResponseSchema,
  type ModuleCheckResponseT,
  TriageSnapshotResponseSchema,
  TriageRetryRequestSchema,
  TriageRetryResponseSchema,
  type TriageSnapshotResponseT,
  type TriageRetryResponseT,
  InboxAckRequestSchema,
  InboxAckResponseSchema,
  InboxCaughtUpResponseSchema,
  InboxListQuerySchema,
  InboxListResponseSchema,
  type InboxAckResponseT,
  type InboxCaughtUpResponseT,
  type InboxListResponseT,
  type InboxViewT,
  OutputDefaultsUpdateRequestSchema,
  PerformanceSettingsUpdateRequestSchema,
  RetentionSettingsUpdateRequestSchema,
  FilenamePolicySettingsUpdateRequestSchema,
  DiagnosticsSettingsUpdateRequestSchema,
  ProxyUpdateRequestSchema,
  ReadyzResponseSchema,
  toSettingsResponse,
  mergeProxyUpdate,
  proxyUpdateKeepsStoredPass,
  webhookUpdateKeepsStoredSecret,
  mergeWebhookUpdate,
  SyncModulesResponseSchema,
  FavoriteCheckBatchCancelResponseSchema,
  FavoriteCheckBatchRequestSchema,
  FavoriteCheckBatchResponseSchema,
  FavoriteCheckResponseSchema,
  FavoriteCreateRequestSchema,
  FavoriteIdSchema,
  FavoriteMissingCheckResponseSchema,
  FavoriteImportRequestSchema,
  FavoriteListQuerySchema,
  FavoriteListResponseSchema,
  FavoriteResponseSchema,
  FavoriteSchedulerSettingsUpdateRequestSchema,
  WebhookSettingsUpdateRequestSchema,
  WebhookTestSendResponseSchema,
  OnboardingCompleteRequestSchema,
  FavoriteTransferPreviewRequestSchema,
  FavoriteTransferPreviewResponseSchema,
  FavoriteTransferRequestSchema,
  FavoriteTransferResponseSchema,
  FavoriteUpdateRequestSchema,
  Fmd2ImportApplyReportSchema,
  Fmd2ImportApplyRequestSchema,
  Fmd2ImportPreviewSchema,
  CoverQuerySchema,
  parseOr400,
  type AccountListResponseT,
  type AccountLoginResponseT,
  type AccountResponseT,
  type CatalogPageResponseT,
  type AllSitesSearchResponseT,
  type PreferredSitesResponseT,
  type ApiTokenResponseT,
  type WebhookTestSendResponseT,
  type FavoriteCheckBatchCancelResponseT,
  type FavoriteCheckBatchResponseT,
  type FavoriteCheckResponseT,
  type FavoriteMissingCheckResponseT,
  type FavoriteResponseT,
  type FavoriteTransferPreviewResponseT,
  type FavoriteTransferResponseT,
  type FavoriteT,
  type FavoriteListResponseT,
  type Fmd2ImportApplyReportT,
  type Fmd2ImportApplyRequestT,
  type Fmd2ImportPreviewT,
  type InfoResponseT,
  type JobCreatedResponseT,
  type JobBatchCreatedResponseT,
  type JobActionResponseT,
  type JobBulkActionResponseT,
  type JobDeletedResponseT,
  type JobT,
  type JobsListResponseT,
  type LibraryListResponseT,
  type LastRescanResponseT,
  type RescanResponseT,
  type TitleFilesResponseT,
  type ModuleBulkUpdateResponseT,
  type ModuleListResponseT,
  type SettingsResponseT,
  type ModuleSummaryT,
  type ReadyzResponseT,
  type FavoriteCreateRequestT,
} from './schemas.js';
import { AuthService, type AuthConfig } from './auth.js';
import { attachWebSocketHub, type WsAttachment } from './ws/attach.js';
import type { WsHub } from './ws/hub.js';
import { CoverProxyService } from './cover-proxy.js';
import type { SqliteLibraryFileStateService } from '../runtime/library-file-state.js';
import type { SiteAvailabilityService } from '../runtime/site-availability.js';
import type { InboxService } from '../runtime/inbox.js';
import { TriageService } from '../runtime/triage.js';
import type { PreferredSitesService } from '../runtime/preferred-sites.js';
import { InMemoryAccountService, type AccountService } from '../accounts/account-service.js';
import { Fmd2ImportService, FMD2_IMPORT_MAX_BYTES, type Fmd2LedgerTarget, type UploadedPart } from '../import/fmd2/service.js';
import {
  InfoResponseCache,
  InMemorySettingsService,
  NO_CATALOG_ERROR_PREFIX,
  resolveModuleByHost,
  type CatalogService,
  type CatalogSyncOutcome,
  type FavoriteService,
  type InfoService,
  type JobRecord,
  type JobService,
  type LibraryService,
  type ModuleService,
  type NormalizedInfo,
  type SettingsService,
  type SyncModulesOutcome,
  type SyncService,
} from './services.js';
import { UnionSearchService, type UnionSearchInput } from './search-service.js';
import { SearchResponseCache } from './search-cache.js';
import { downloadedChaptersKey } from '../jobs/library/merge.js';
import { absoluteMangaUrl, storedChapterLink } from '../jobs/links.js';

/** Aggregate of the §10 domain seams (all required; tests pass fakes). */
export interface ApiServices {
  readonly modules: ModuleService;
  readonly catalogs: CatalogService;
  readonly info: InfoService;
  readonly jobs: JobService;
  readonly sync: SyncService;
  /** §7.1 library listing/download (finalized chapter artifacts). */
  readonly library: LibraryService;
  /** §7.2 favorites (DoCheck engine + scheduler). */
  readonly favorites: FavoriteService;
  /**
   * §9/§10 settings (global proxy + §5.11 browser profile). Optional
   * with an in-memory default so hosts without the settings story yet
   * keep compiling; the runtime assembly always wires the real one.
   */
  readonly settings?: SettingsService;
  /**
   * §8.6/D4 module accounts (CRUD + the OnLogin flow). Optional with an
   * in-memory default (login lands in asUnknown) so hosts without the
   * accounts assembly keep compiling; the runtime wires the SQLite
   * service + the engine login driver.
   */
  readonly accounts?: AccountService;
  /** The downloaded-chapters ledger the FMD2 import writes history into. */
  readonly downloadLedger?: Fmd2LedgerTarget;
  /**
   * §6.8 live-scrape fallback (browse without an FMD2-DB catalog).
   * Optional: absent → catalog-only lookups (404 for catalog-less ids);
   * present → catalog-first, live directory walk second, typed error
   * otherwise. Responses carry the `source` discriminator either way.
   */
  readonly catalogFallback?: CatalogFallbackStore;
  /**
   * Cover art proxy (covers live-defect): same-origin cover fetching —
   * module-bound url validation (never an open proxy), Referer
   * hotlink posture, https-upgrade, on-disk cache. Optional with the
   * metrics-route posture: absent → GET /api/cover is not mounted
   * (API-only test fakes stay minimal); the runtime assembly always
   * wires the real one under FMD_WEB_DATA_DIR/covers.
   */
  readonly covers?: CoverProxyService;
  /**
   * Site availability (dead-site discovery): the persisted per-module
   * reachability record + the manual per-row Check probe. Optional
   * with the covers posture — absent → POST /api/modules/:id/check is
   * not mounted and /api/modules rows read availability: unknown; the
   * runtime assembly always wires the real one (app.db + the engine
   * thread probe).
   */
  readonly availability?: SiteAvailabilityService;
  /**
   * Preferred sites (D1 §2 ENTER — [fuzzy-javelin-pearls]): the ONE
   * global user-ordered allowlist, persisted server-side (single
   * user per instance, R2). Optional with the covers posture: absent
   * → the /api/preferred-sites routes are not mounted, /api/modules
   * rows read preferred: false, and GET /api/search?scope=preferred
   * is a typed 400 (scope truth is unavailable, never silently all);
   * the runtime assembly always wires the real one (app_settings kv).
   */
  readonly preferredSites?: PreferredSitesService;
  /**
   * The ONE outbound webhook's test-send action (D1 §3 pipeline —
   * webhook story): awaiting sender of the `webhook.test` sample
   * event through the notifier's FULL retry cycle. Optional with the
   * covers posture: absent → POST /api/settings/webhook/test is not
   * mounted; the runtime assembly always wires the real notifier
   * (PUT/GET of the webhook SETTINGS ride the SettingsService like
   * every other group — this seam is only the action).
   */
  readonly webhookTestSend?: {
    sendTestEvent(): Promise<{
      readonly delivered: boolean;
      readonly attempts: number;
      readonly status?: number;
      readonly error?: string;
    }>;
  };
  /**
   * Library file-state (file-state story): the web window onto server
   * storage — lazy stat-verification, per-title file listings, manual
   * rescan with the persisted diff report, library-list enrichment.
   * Optional with the metrics-route posture: absent → the file-state
   * routes are not mounted and GET /api/library keeps its pre-shape
   * (filter param refused with a typed 400); the runtime assembly
   * always wires the real one.
   */
  readonly fileState?: SqliteLibraryFileStateService;
  /**
   * Inbox (D1 §2 INBOX — the Home feed): per-chapter seen rows over
   * the check engine's new-chapter events, the ack/caught-up writes
   * and the rolling 30-day archive view. Optional with the
   * covers/metrics posture: absent → the /api/inbox routes are not
   * mounted; the runtime assembly always wires the real one (app.db).
   */
  readonly inbox?: InboxService;
  /** Readiness probe input (default: always ready). */
  readonly readiness?: () => ReadinessStatus;
}

/**
 * R4 settings-audit event (structured log line; NEVER carries the
 * token value — the audit says WHAT changed, not the secret).
 */
export interface SettingsAuditEvent {
  readonly setting: string;
  readonly action: string;
}

export interface AppOptions {
  readonly version: string;
  /** When undefined, auth is disabled and every route is open. */
  readonly auth?: AuthConfig | undefined;
  /**
   * R4: pre-built auth service (runtime assembly) so this app shares
   * the SAME token provider/verification as the raw server entry.
   * Absent → built from `auth` above.
   */
  readonly authService?: AuthService;
  /**
   * R4 audit sink: settings-audit events (e.g. API token regeneration).
   * The runtime wires the structured logger; the event NEVER carries
   * the token value.
   */
  readonly onAudit?: (event: SettingsAuditEvent) => void;
  /** POST /api/info response cache TTL (default 60 s). */
  readonly infoCacheTtlMs?: number;
  /**
   * When present, `GET /ws` upgrades are answered by the D19 hub
   * (§10): hello → backfill/resync → live job events. Disposed on app
   * close. Callers serving behind their own raw http server (main.ts /
   * runtime-entry.ts) attach the SAME hub to that server instead —
   * `app.inject` never sees upgrades.
   */
  readonly wsHub?: WsHub;
  /**
   * §4/§15 observability: when present, `GET /api/metrics` serves the
   * Prometheus exposition and `/api/info` feeds the per-module request
   * latency/error series. Absent → the route is not mounted (API-only
   * test fakes stay minimal).
   */
  readonly metrics?: FmdMetrics;
  /**
   * Required-reverse-proxy enforcement (owner ruling 2026-12-27,
   * api/network-guard.ts): peer admission + Host + Origin checks on
   * every request and `/ws` upgrade. Absent → the STRICT default
   * (loopback only, no trusted proxies, loopback Host names) — never
   * an open app. The runtime builds it from FMD_TRUSTED_PROXIES /
   * FMD_PUBLIC_ORIGIN / FMD_ALLOW_DIRECT.
   */
  readonly networkGuard?: NetworkGuard;
  /** Called once per refused request (the runtime logs, rate-limited). */
  readonly onGuardRefusal?: (refusal: GuardRefusal) => void;
}

export const DEFAULT_INFO_CACHE_TTL_MS = 60_000;

/** Map a JobRecord onto the wire shape, omitting absent optionals. */
function toJobWire(job: JobRecord, modules: Pick<ModuleService, 'siteName'>): JobT {
  const siteName = modules.siteName(job.moduleId);
  return {
    id: job.id,
    type: job.type,
    moduleId: job.moduleId,
    // [error-mapping] the registry display name, joined at READ time so
    // a row never renders the raw module id (absent = not installed).
    // `siteName()` is the O(1) id → name map rebuilt on registry reload —
    // live (never a startup snapshot, ux-mobile-a11y NEW-2) and I/O-free.
    ...(siteName !== undefined ? { siteName } : {}),
    payload: job.payload,
    state: job.state,
    priority: job.priority,
    ...(job.progress !== undefined ? { progress: job.progress } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    ...(job.idempotencyKey !== undefined ? { idempotencyKey: job.idempotencyKey } : {}),
    ...(job.paused === true ? { paused: true } : {}),
    // §4/§7.3 typed classification — failed rows only (additive).
    ...(job.state === 'failed' && job.failureKind !== undefined ? { failureKind: job.failureKind } : {}),
    ...(job.state === 'failed' && job.failureCause !== undefined ? { failureCause: job.failureCause } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/** A page of rows onto the wire (the O(1) registry name map per row). */
function toJobsWire(jobs: readonly JobRecord[], modules: Pick<ModuleService, 'siteName'>): JobT[] {
  return jobs.map((job): JobT => toJobWire(job, modules));
}

/** The info wire body minus the addressing `moduleId` (added by the route). */
function toInfoWire(info: NormalizedInfo, downloaded: readonly string[]): Omit<InfoResponseT, 'moduleId'> {
  return {
    title: info.title,
    altTitles: info.altTitles,
    authors: info.authors,
    artists: info.artists,
    genres: info.genres,
    status: info.status,
    summary: info.summary,
    coverLink: info.coverLink,
    url: info.url,
    link: info.link,
    chapterLinks: [...info.chapterLinks],
    chapterNames: [...info.chapterNames],
    numChapter: info.numChapter,
    downloaded: [...downloaded],
  };
}

/** Catalog store failures other than the typed ones (db gone, cursor
 * rebinding) map onto the envelope: cursor complaints → 400, rest → 502. */
function catalogFailure(err: unknown): ApiError {
  if (err instanceof ApiError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.toLowerCase().includes('cursor')) {
    return new ApiError(400, 'bad_request', message);
  }
  return new ApiError(502, 'upstream_error', `catalog read failed: ${message}`);
}

/**
 * The browsing client's lifetime as an AbortSignal: aborted when the
 * response's connection closes before the response was written (the
 * client navigated away, closed the tab or aborted its fetch). A live-
 * scrape walk no client waits for any more is cancelled through it.
 */
export function clientGoneSignal(response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (response.destroyed && !response.writableFinished) {
    controller.abort();
    return controller.signal;
  }
  response.once('close', (): void => {
    if (!response.writableFinished) {
      controller.abort();
    }
  });
  return controller.signal;
}

/**
 * §6.8 fallback failures map onto the envelope: `walk_failed` → 502
 * (upstream module failed; NEVER a partial page leaks), `lane_closed`
 * and `walk_cancelled` (only ever seen by a client that already went
 * away) → 503, and cursor-scheme complaints (plain Errors carrying "cursor")
 * → 400 — the same mapping class as the catalog store's cursors.
 */
function fallbackFailure(err: unknown): ApiError {
  if (err instanceof ApiError) {
    return err;
  }
  if (err instanceof CatalogFallbackError) {
    if (err.kind === 'lane_closed' || err.kind === 'walk_cancelled') {
      return new ApiError(503, 'upstream_error', err.message);
    }
    return new ApiError(502, 'upstream_error', `live directory walk failed: ${err.message}`);
  }
  return catalogFailure(err);
}

function toCatalogPageWire(
  page: {
    entries: readonly {
      link: string;
      title: string;
      alttitles: string;
      authors: string;
      artists: string;
      genres: string;
      status: string;
      summary: string;
      numChapter: number;
      jdn: number;
    }[];
    nextCursor?: string;
    total?: number;
  },
  source: CatalogPageResponseT['source'],
): CatalogPageResponseT {
  return {
    entries: page.entries.map((entry) => ({ ...entry })),
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    ...(page.total !== undefined ? { total: page.total } : {}),
    source,
  };
}

/** A CatalogSyncOutcome as its wire record (absent optionals omitted). */
function toCatalogSyncWire(outcome: CatalogSyncOutcome): CatalogSyncResultT {
  return {
    id: outcome.id,
    state: outcome.state,
    ...(outcome.dbSha !== undefined ? { dbSha: outcome.dbSha } : {}),
    ...(outcome.bytes !== undefined ? { bytes: outcome.bytes } : {}),
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
  };
}

/** A thrown sync failure: typed errors pass through, anything else is the upstream fetch/validate failing (502). */
function syncFailure(err: unknown, what: string): ApiError {
  if (err instanceof ApiError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  return new ApiError(502, 'upstream_error', `${what} failed: ${message}`);
}

/**
 * Build the §10 application. Deterministic and side-effect free —
 * listening is the entry point's business (`startServer` in main.ts).
 */
export function buildApp(services: ApiServices, options: AppOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const infoCache: InfoResponseCache = new InfoResponseCache(
    options.infoCacheTtlMs ?? DEFAULT_INFO_CACHE_TTL_MS,
  );
  // §8.6/D4 accounts — optional seam, in-memory default (see ApiServices).
  const accounts: AccountService = services.accounts ?? new InMemoryAccountService();

  // Typed error envelope — the ONE non-2xx shape (§10).
  app.setErrorHandler((err, _req, reply): void => {
    const { status, body } = toErrorBody(err);
    void reply.code(status).send(body);
  });
  app.setNotFoundHandler((_req, reply): void => {
    void reply.code(404).send({ error: { code: 'not_found', message: 'route not found' } });
  });

  // ── required reverse proxy (owner ruling 2026-12-27) ──────────────
  // FIRST hook: nothing — static assets, the SPA shell, multipart
  // parsing — runs for a refused peer, a foreign Host or a
  // cross-origin write. The raw-http bridge (main.ts respondAsync)
  // hands the REAL socket peer to inject, so `req.raw.socket` is the
  // TCP peer here exactly as under app.listen().
  const networkGuard: NetworkGuard = options.networkGuard ?? new NetworkGuard();
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const verdict = await networkGuard.check({
      remoteAddress: req.raw.socket.remoteAddress,
      method: req.method,
      url: req.url,
      headers: req.headers,
    });
    if (!verdict.ok) {
      options.onGuardRefusal?.(verdict);
      await reply.code(verdict.status).header('cache-control', 'no-store').send(refusalBody(verdict));
    }
  });
  app.addHook('onSend', async (_req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      void reply.header(name, value);
    }
    return payload;
  });

  // ── multipart uploads (import-from-FMD2 only consumer) ───────────
  // buildApp stays sync; fastify queues plugin registration and loads
  // it at ready() — every consumer (inject, listen) triggers ready.
  // Per-file cap = the 100MB upload limit (DESIGN); the route ALSO
  // content-length pre-checks so oversize rejects before buffering.
  void app.register(multipart, {
    limits: {
      fileSize: FMD2_IMPORT_MAX_BYTES,
      files: 8,
      // The apply route carries a small `selections` JSON field too.
      fieldSize: 64 * 1024,
      fields: 4,
    },
  });

  // ── auth (R4 single API token — the only credential) ─────────────
  // The runtime assembly may hand in a pre-built service so the raw
  // server entry shares the SAME token provider as this app;
  // tests/buildApp-only hosts get a fresh one from the config. There
  // is NO request gate: the optional-password mode was removed (owner
  // decision 2026-11) — every route serves unauthenticated, and the
  // token only ever authenticates (accepted wherever presented).
  const auth: AuthService = options.authService ?? new AuthService(options.auth ?? {});

  // ── /ws (§10 + D19) — real-socket upgrades only; inject never sees them ──
  // No credential wall on upgrades (browser live tiles never demanded
  // a bearer; the R4 token is accepted wherever presented but never
  // gates) — but the network guard admits the peer, Host and Origin
  // first (cross-site WebSocket hijacking).
  let wsAttachment: WsAttachment | undefined;
  if (options.wsHub !== undefined) {
    wsAttachment = attachWebSocketHub(app.server, options.wsHub, {
      admit: wsAdmission(networkGuard, options.onGuardRefusal),
    });
    app.addHook('onClose', async (): Promise<void> => {
      wsAttachment?.dispose();
    });
  }

  // ── R4 observability: HTTP requests by auth mode (§4/§15) ────────
  if (options.metrics !== undefined) {
    const metrics = options.metrics;
    app.addHook(
      'onResponse',
      (req: FastifyRequest, reply: FastifyReply, done: () => void): void => {
        const route = typeof req.routeOptions?.url === 'string' ? req.routeOptions.url : 'unrouted';
        metrics.observeHttpRequest(auth.resolveRequestAuth(req), req.method.toUpperCase(), route, reply.statusCode);
        done();
      },
    );
  }

  // ── health (never gated) ──────────────────────────────────────────
  app.get('/healthz', async (): Promise<HealthStatus> => {
    return HealthzResponseSchema.parse({ status: 'ok', version: options.version });
  });

  app.get('/readyz', async (_req, reply): Promise<ReadyzResponseT> => {
    const probe = services.readiness ?? ((): ReadinessStatus => ({ ready: true }));
    const status = probe();
    const body = ReadyzResponseSchema.parse(status);
    // Readiness semantics (§10): NOT ready → 503 so probe tools
    // (wait-on, load balancers, the e2e healthcheck gate) key on the
    // status code, with the envelope carrying the human reason
    // (e.g. the D20 bootstrap stage for the SPA banner).
    if (!body.ready) {
      void reply.code(503);
    }
    return body;
  });

  // ── the OpenAPI document (R4: the contract, served) ───────────────
  // Generated from the same zod sources as the committed snapshot
  // (openapi.test.ts pins them byte-equal), built once on first use.
  let openApiDocument: OpenApiDocument | undefined;
  app.get('/api/openapi.json', async (): Promise<OpenApiDocument> => {
    openApiDocument ??= generateOpenApiDocument(options.version);
    return openApiDocument;
  });

  // ── metrics (§4/§15; mounted only with a registry bound) ─────────
  if (options.metrics !== undefined) {
    const metrics = options.metrics;
    app.get('/api/metrics', async (_req, reply): Promise<string> => {
      void reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8');
      return metrics.registry.render();
    });
  }

  // ── modules ───────────────────────────────────────────────────────
  const settings: SettingsService = services.settings ?? new InMemorySettingsService();

  // Import-from-FMD2 (two-phase API): favorites go through the ONE
  // import code path (services.favorites.import — offline seed mode),
  // settings through the SettingsService setters, credentials through
  // the account store when one is wired (the in-memory dev default is
  // NOT handed in — an ephemeral store would report false success).
  const fmd2Import = new Fmd2ImportService(
    services.modules,
    settings,
    services.favorites,
    services.accounts,
    services.downloadLedger,
  );

  app.get('/api/modules', async (): Promise<ModuleListResponseT> => {
    const modules: ModuleSummaryT[] = services.modules.list();
    return ModuleListResponseSchema.parse({ modules, count: modules.length });
  });

  app.put('/api/modules/:id', async (req): Promise<ModuleSummaryT> => {
    const id = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['id'], 'module id');
    const patch = parseOr400(ModuleUpdateRequestSchema, req.body, 'module update body');
    if (
      patch.enabled === undefined &&
      patch.options === undefined &&
      patch.cookies === undefined &&
      patch.proxy === undefined
    ) {
      throw new ApiError(400, 'validation_error', 'empty module update (nothing to change)');
    }
    return ModuleSummarySchema.parse(
      services.modules.update(id, {
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.options !== undefined ? { options: patch.options } : {}),
        ...(patch.cookies !== undefined ? { cookies: patch.cookies } : {}),
        ...(patch.proxy !== undefined
          ? {
              proxy:
                patch.proxy === null ? null : mergeProxyUpdate(patch.proxy, settings.moduleProxyOverride(id)),
              keepStoredProxyPass:
                patch.proxy !== null && proxyUpdateKeepsStoredPass(patch.proxy, settings.moduleProxyOverride(id)),
            }
          : {}),
      }),
    );
  });

  // Bulk enable/disable (FMD2 Websites-tree parity, pas:6400 Select
  // All/Unselect All + per-category checkboxes): one write over many
  // module_state rows via the SAME update seam (option/cookie/proxy
  // state is untouched; unknown ids/categories update nothing — the
  // response carries the resolved module set + count).
  app.post('/api/modules/bulk', async (req): Promise<ModuleBulkUpdateResponseT> => {
    const body = parseOr400(ModuleBulkUpdateRequestSchema, req.body, 'module bulk update body');
    const targets: ModuleSummaryT[] = services.modules
      .list()
      .filter((m): boolean =>
        body.ids !== undefined
          ? body.ids.includes(m.id)
          : body.category !== undefined
            ? m.category === body.category
            : true,
      );
    const updated: ModuleSummaryT[] = targets.map((m): ModuleSummaryT =>
      services.modules.update(m.id, { enabled: body.enabled }),
    );
    return ModuleBulkUpdateResponseSchema.parse({ modules: updated, updated: updated.length });
  });

  // ── site availability (dead-site discovery) ───────────────────────
  // Manual per-row Check (Settings registry): ONE probe of the module
  // RootURL through the module's own engine HTTP path (worker-isolated
  // in production). Deliberately SINGLE-site — batch check-all is a
  // documented deferral (anti-bot risk + low value; revisit when
  // cold-start friction is felt). Typed errors only, never a 500 from
  // the probe's own failure classification; a 4xx origin answer is NOT
  // an error — verdict 'none' reports the intentional no-write.
  if (services.availability !== undefined) {
    const availability = services.availability;
    app.post('/api/modules/:id/check', async (req): Promise<ModuleCheckResponseT> => {
      const id = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['id'], 'module id');
      const result = await availability.check(id);
      return ModuleCheckResponseSchema.parse(result);
    });
  }

  // ── accounts (§8.6/D4 CRUD + login) ───────────────────────────────
  app.get('/api/accounts', async (): Promise<AccountListResponseT> => {
    const rows = accounts.list();
    return AccountListResponseSchema.parse({ accounts: rows, count: rows.length });
  });

  app.put('/api/accounts/:moduleId', async (req, reply): Promise<AccountResponseT> => {
    const moduleId = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['moduleId'], 'module id');
    const body = parseOr400(AccountUpsertRequestSchema, req.body, 'account body');
    const account = accounts.upsert({
      moduleId,
      username: body.username,
      ...(body.password !== undefined ? { password: body.password } : {}),
      ...(body.cookies !== undefined ? { cookies: body.cookies } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
    });
    void reply.code(201);
    return AccountResponseSchema.parse({ account });
  });

  app.delete('/api/accounts/:moduleId', async (req, reply): Promise<{ ok: true }> => {
    const moduleId = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['moduleId'], 'module id');
    accounts.remove(moduleId);
    void reply.code(200);
    return { ok: true };
  });

  // §8.6/D4 login flow: the module's real OnLogin through the event
  // runtime (account-status constants bound); the handler-set
  // Account.Status + Account.Cookies are persisted (account row + §5.3
  // module_state). Live-fetch failures are upstream 502s.
  app.post('/api/accounts/:moduleId/login', async (req): Promise<AccountLoginResponseT> => {
    const moduleId = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['moduleId'], 'module id');
    let account;
    try {
      account = await accounts.login(moduleId);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      throw new ApiError(
        502,
        'upstream_error',
        `module OnLogin failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return AccountLoginResponseSchema.parse({ account, ok: true });
  });

  // ── settings (global proxy + §5.11 browser profile state) ────────
  app.get('/api/settings', async (): Promise<SettingsResponseT> => {
    return toSettingsResponse(settings.get(), settings.sealedUnreadable());
  });

  app.put('/api/settings/proxy', async (req): Promise<SettingsResponseT> => {
    const proxy = parseOr400(ProxyUpdateRequestSchema, req.body, 'proxy update body');
    const stored = settings.get().proxy;
    return toSettingsResponse(
      settings.setProxy(mergeProxyUpdate(proxy, stored), { keptStoredSecret: proxyUpdateKeepsStoredPass(proxy, stored) }),
      settings.sealedUnreadable(),
    );
  });

  // Output defaults (FMD2 Save-to options parity, additive): default
  // archive format + chapter filename template — honored by the
  // download lane on NEW jobs (packer selection + §7.1 finalize).
  app.put('/api/settings/output', async (req): Promise<SettingsResponseT> => {
    const output = parseOr400(OutputDefaultsUpdateRequestSchema, req.body, 'output defaults body');
    return toSettingsResponse(settings.setOutput(output), settings.sealedUnreadable());
  });

  // [parity-sweep] M10: Performance group (FMD2 Connections subset) —
  // request timeout (HTTP pipeline default), retry count (per-image
  // budget), parallel chapters (lane slots, restart to apply),
  // threads per chapter (image-worker width).
  app.put('/api/settings/performance', async (req): Promise<SettingsResponseT> => {
    const performance = parseOr400(PerformanceSettingsUpdateRequestSchema, req.body, 'performance settings body');
    return toSettingsResponse(settings.setPerformance(performance), settings.sealedUnreadable());
  });

  // [parity-sweep] M2: job-history retention — auto-delete finished
  // job history after N days (0 = keep forever); drives the prune sweep.
  app.put('/api/settings/retention', async (req): Promise<SettingsResponseT> => {
    const retention = parseOr400(RetentionSettingsUpdateRequestSchema, req.body, 'retention settings body');
    return toSettingsResponse(settings.setRetention(retention), settings.sealedUnreadable());
  });

  // [parity-sweep] M4: filename policy — Linux-normalized vs the
  // FMD2-desktop-parity default (precedence: env > setting > parity).
  app.put('/api/settings/filename-policy', async (req): Promise<SettingsResponseT> => {
    const policy = parseOr400(FilenamePolicySettingsUpdateRequestSchema, req.body, 'filename policy body');
    return toSettingsResponse(settings.setFilenamePolicy(policy), settings.sealedUnreadable());
  });

  // [parity-sweep] M13: diagnostics — structured-log enable + level.
  app.put('/api/settings/diagnostics', async (req): Promise<SettingsResponseT> => {
    const diagnostics = parseOr400(DiagnosticsSettingsUpdateRequestSchema, req.body, 'diagnostics settings body');
    return toSettingsResponse(settings.setDiagnostics(diagnostics), settings.sealedUnreadable());
  });

  // Favorites scheduler settings (Options → Updates parity, additive):
  // check interval minutes (0 = off) + check-at-startup — the interval
  // applies LIVE to the running scheduler (idle re-arm), the startup
  // toggle gates the next boot's initial sweep.
  app.put('/api/settings/favorites', async (req): Promise<SettingsResponseT> => {
    const body = parseOr400(
      FavoriteSchedulerSettingsUpdateRequestSchema,
      req.body,
      'favorites scheduler settings body',
    );
    return toSettingsResponse(settings.setFavoritesSettings(body), settings.sealedUnreadable());
  });

  // ── the ONE outbound webhook (D1 §3: at most one, zero adapters) ──
  // Full-group replacement like every settings PUT: url ('' = off) +
  // secret ('' = unsigned) + the per-event-class toggles. The url must
  // be http(s) when non-empty (typed 400 below). Delivery is
  // fire-and-forget, HMAC-SHA256-signed when a secret is set, 2
  // retries then drop — advisory by contract; the inbox stays the
  // source of truth.
  app.put('/api/settings/webhook', async (req): Promise<SettingsResponseT> => {
    const body = parseOr400(WebhookSettingsUpdateRequestSchema, req.body, 'webhook settings body');
    const stored = settings.getWebhookSettings();
    return toSettingsResponse(
      settings.setWebhookSettings(mergeWebhookUpdate(body, stored), {
        keptStoredSecret: webhookUpdateKeepsStoredSecret(body, stored),
      }),
      settings.sealedUnreadable(),
    );
  });

  // ── first-run onboarding flag ([salted-pintail-shines]) ───────────
  // The ONE write: complete. Deliberately one-way — `completed: true`
  // is the only legal body (a skip and a finish both land here; there
  // is no un-complete and no second "dismissed" dimension). The group
  // rides GET /api/settings like every other settings group.
  app.put('/api/settings/onboarding', async (req): Promise<SettingsResponseT> => {
    parseOr400(OnboardingCompleteRequestSchema, req.body, 'onboarding complete body');
    return toSettingsResponse(settings.completeOnboarding(), settings.sealedUnreadable());
  });

  // Test-send action: ONE awaited full delivery cycle (initial + up to
  // 2 retries) of a webhook.test sample event — the honest report back
  // (delivered/attempts/last error), the only place delivery is
  // awaited. Mounted only when the notifier seam is bound (the covers
  // posture; the runtime always binds it).
  if (services.webhookTestSend !== undefined) {
    const webhookTestSend = services.webhookTestSend;
    app.post('/api/settings/webhook/test', async (): Promise<WebhookTestSendResponseT> => {
      if (settings.getWebhookSettings().url === '') {
        throw new ApiError(
          409,
          'conflict',
          'webhook is not configured — set a url via PUT /api/settings/webhook first',
        );
      }
      const report = await webhookTestSend.sendTestEvent();
      return WebhookTestSendResponseSchema.parse(report);
    });
  }

  // ── R4 single app-wide API token (Settings → API) ─────────────────
  // The app is OPEN (*arr auth-None semantics: the SPA reads its own
  // key here — R4 "shown in Settings"); the value only travels here
  // and in the regenerate response. Put a reverse proxy in front when
  // that read must not be anonymous (docs/API.md).
  app.get('/api/settings/api-token', async (): Promise<ApiTokenResponseT> => {
    return ApiTokenResponseSchema.parse({
      token: auth.tokenEnvManaged ? null : (auth.effectiveApiToken() ?? null),
      envManaged: auth.tokenEnvManaged,
    });
  });

  // Regenerate rotates the ONE value in place (old key rejected on the
  // next request — the provider reads the store live). Env-pinned
  // deployments refuse: the secret lives in the environment, rotate it
  // there. Rotation is reachable unauthenticated: the token is an
  // *arr-style script key on an open deployment (the R4 flow is
  // unchanged — whoever reaches the app can rotate, exactly like
  // rotating on any other open settings route).
  app.post('/api/settings/api-token/regenerate', async (): Promise<ApiTokenResponseT> => {
    if (auth.tokenEnvManaged) {
      throw new ApiError(
        409,
        'conflict',
        'API token is pinned via FMD_WEB_API_TOKEN (managed environment) — rotate it in the deployment environment',
      );
    }
    const token = randomBytes(32).toString('hex');
    settings.setApiToken(token);
    options.onAudit?.({ setting: 'api_token', action: 'regenerate' });
    return ApiTokenResponseSchema.parse({ token, envManaged: false });
  });

  // ── sync ──────────────────────────────────────────────────────────
  // Truthful status: a 200 means the sync worked. A thrown fetch or
  // validate failure is 502 upstream_error; a catalog outcome of
  // `failed` is 404 not_found when FMD2-DB has no catalog for the id
  // (the `no-catalog:` taxonomy) and 502 upstream_error otherwise —
  // the outcome rides `details.result` / `details.results` so the
  // per-catalog report is never lost.
  app.post('/api/sync/modules', async (): Promise<unknown> => {
    let outcome: SyncModulesOutcome;
    try {
      outcome = await services.sync.syncModules();
    } catch (err: unknown) {
      throw syncFailure(err, 'module sync');
    }
    return SyncModulesResponseSchema.parse({
      ok: true,
      summary: {
        ...outcome.summary,
        failures: [...outcome.summary.failures],
        knownBroken: Object.fromEntries(
          Object.entries(outcome.summary.knownBroken).map(([k, v]) => [k, [...v]]),
        ),
        eventCoverage: { ...outcome.summary.eventCoverage },
      },
    });
  });

  app.post('/api/sync/catalog/:id', async (req): Promise<unknown> => {
    const id = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['id'], 'catalog id');
    let outcome: CatalogSyncOutcome;
    try {
      outcome = await services.sync.syncCatalog(id);
    } catch (err: unknown) {
      throw syncFailure(err, `catalog sync of ${id}`);
    }
    const result = CatalogSyncResultSchema.parse(toCatalogSyncWire(outcome));
    if (result.state === 'failed') {
      const noCatalog = result.error?.startsWith(NO_CATALOG_ERROR_PREFIX) === true;
      throw new ApiError(
        noCatalog ? 404 : 502,
        noCatalog ? 'not_found' : 'upstream_error',
        `catalog sync of ${id} failed: ${result.error ?? 'unknown error'}`,
        { ...(noCatalog ? { reason: 'no_catalog' } : {}), result },
      );
    }
    return CatalogSyncResponseSchema.parse({ ok: true, result });
  });

  app.post('/api/sync/catalog/all', async (): Promise<unknown> => {
    let outcomes: readonly CatalogSyncOutcome[];
    try {
      outcomes = await services.sync.syncAllCatalogs();
    } catch (err: unknown) {
      throw syncFailure(err, 'catalog sync');
    }
    const results = outcomes.map((outcome) => CatalogSyncResultSchema.parse(toCatalogSyncWire(outcome)));
    const failed = results.filter((result): boolean => result.state === 'failed');
    if (failed.length > 0) {
      const named = failed.map((result): string => `${result.id}: ${result.error ?? 'unknown error'}`).join('; ');
      throw new ApiError(
        502,
        'upstream_error',
        `${String(failed.length)} of ${String(results.length)} catalog(s) failed to sync — ${named}`,
        { results },
      );
    }
    return CatalogSyncAllResponseSchema.parse({ ok: true, results });
  });

  // ── catalog browse/search (§6.6 + §6.8 live fallback) ────────────
  // Lookup order: installed catalog first (§6.4), then the §6.8 live
  // directory walk (module declares both directory events), then the
  // typed 404 envelope. The `source` discriminator tells the UI which
  // channel served the page. Cursor/error mapping is identical for
  // both channels (cursor complaints → 400; upstream failures → 502).
  const resolveCatalogPage = async (
    id: string,
    fromCatalog: () => CatalogPage,
    fromLive: (fallback: CatalogFallbackStore) => Promise<CatalogPage>,
  ): Promise<CatalogPageResponseT> => {
    if (services.catalogs.getMeta(id) !== undefined) {
      try {
        return CatalogPageResponseSchema.parse(toCatalogPageWire(fromCatalog(), 'catalog'));
      } catch (err: unknown) {
        throw catalogFailure(err);
      }
    }
    const fallback = services.catalogFallback;
    if (fallback === undefined || !fallback.supports(id)) {
      throw new ApiError(
        404,
        'not_found',
        `no catalog installed for ${id} and the module cannot serve a live directory walk ` +
          '(live fallback requires OnGetDirectoryPageNumber + OnGetNameAndLink, §6.8)',
      );
    }
    try {
      return CatalogPageResponseSchema.parse(toCatalogPageWire(await fromLive(fallback), 'live'));
    } catch (err: unknown) {
      throw fallbackFailure(err);
    }
  };

  // `latest`/`title` page by offset: `nextCursor` carries `{o}` and is
  // fed back as `?cursor=` (it wins over `?page=`).
  const browseQuery = (raw: unknown): CatalogBrowseQuery => {
    const query = parseOr400(CatalogBrowseQuerySchema, raw, 'browse query');
    if (query.cursor === undefined) {
      return { page: query.page, limit: query.limit };
    }
    const offset = decodeCursor(query.cursor)['o'];
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      throw new ApiError(400, 'bad_request', 'invalid cursor');
    }
    return { offset, limit: query.limit };
  };

  app.get('/api/catalog/:id/latest', async (req, reply): Promise<CatalogPageResponseT> => {
    const id = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['id'], 'catalog id');
    const query = browseQuery(req.query);
    return resolveCatalogPage(
      id,
      (): CatalogPage => services.catalogs.latest(id, query),
      (fb): Promise<CatalogPage> => fb.latest(id, query, { signal: clientGoneSignal(reply.raw) }),
    );
  });

  app.get('/api/catalog/:id/title', async (req, reply): Promise<CatalogPageResponseT> => {
    const id = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['id'], 'catalog id');
    const query = browseQuery(req.query);
    return resolveCatalogPage(
      id,
      (): CatalogPage => services.catalogs.byTitle(id, query),
      (fb): Promise<CatalogPage> => fb.byTitle(id, query, { signal: clientGoneSignal(reply.raw) }),
    );
  });

  app.get('/api/catalog/:id/search', async (req, reply): Promise<CatalogPageResponseT> => {
    const id = parseOr400(ModuleIdSchema, (req.params as Record<string, unknown>)['id'], 'catalog id');
    // Boundary normalization: `genres` accepts repeated params or one
    // comma-separated param (FMD2 custom-genres semantics) — both
    // become the array wire form before zod parsing.
    const rawQuery: Record<string, unknown> = { ...(req.query as Record<string, unknown>) };
    const genres: unknown = normalizeGenresParam(rawQuery['genres']);
    if (Array.isArray(genres) && genres.length > 0) {
      rawQuery['genres'] = genres;
    } else {
      delete rawQuery['genres'];
    }
    const genresExclude: unknown = normalizeGenresParam(rawQuery['genresExclude']);
    if (Array.isArray(genresExclude) && genresExclude.length > 0) {
      rawQuery['genresExclude'] = genresExclude;
    } else {
      delete rawQuery['genresExclude'];
    }
    const query = parseOr400(CatalogSearchQuerySchema, rawQuery, 'search query');
    const searchInput: CatalogSearchQuery = {
      ...(query.q !== undefined && query.q !== '' ? { query: query.q } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      limit: query.limit,
      ...(query.status !== undefined && query.status !== '' ? { status: query.status } : {}),
      ...(query.genre !== undefined && query.genre !== '' ? { genre: query.genre } : {}),
      ...(query.authors !== undefined && query.authors !== '' ? { authors: query.authors } : {}),
      ...(query.artists !== undefined && query.artists !== '' ? { artists: query.artists } : {}),
      ...(query.summary !== undefined && query.summary !== '' ? { summary: query.summary } : {}),
      ...(query.genres !== undefined && query.genres.length > 0 ? { genres: query.genres } : {}),
      ...(query.genresExclude !== undefined && query.genresExclude.length > 0
        ? { genresExclude: query.genresExclude }
        : {}),
      genresMode: query.genresMode,
      ...(query.newDays !== undefined ? { newDays: query.newDays } : {}),
    };
    return resolveCatalogPage(
      id,
      (): CatalogPage => services.catalogs.search(id, searchInput),
      (fb): Promise<CatalogPage> => fb.search(id, searchInput, { signal: clientGoneSignal(reply.raw) }),
    );
  });

  // ── all-sites union search (FMD2 cbSearchFromAllSites parity) ────
  // GET /api/search fans out over every INSTALLED catalog (never the
  // §6.8 live fallback — the FMD2 union is over local DBs), merges by
  // the documented comparator, and surfaces typed partial state.
  const unionSearch = new UnionSearchService(services.modules, services.catalogs);
  const searchCache = new SearchResponseCache();

  app.get('/api/search', async (req): Promise<AllSitesSearchResponseT> => {
    // Boundary normalization: `genres` accepts repeated params or one
    // comma-separated param (same wire forms as the per-site search).
    const rawQuery: Record<string, unknown> = { ...(req.query as Record<string, unknown>) };
    const genres: unknown = normalizeGenresParam(rawQuery['genres']);
    if (Array.isArray(genres) && genres.length > 0) {
      rawQuery['genres'] = genres;
    } else {
      delete rawQuery['genres'];
    }
    const genresExclude: unknown = normalizeGenresParam(rawQuery['genresExclude']);
    if (Array.isArray(genresExclude) && genresExclude.length > 0) {
      rawQuery['genresExclude'] = genresExclude;
    } else {
      delete rawQuery['genresExclude'];
    }
    // `sites` rides the same comma-separated/repeated wire form.
    const sites: unknown = normalizeGenresParam(rawQuery['sites']);
    if (Array.isArray(sites) && sites.length > 0) {
      rawQuery['sites'] = sites;
    } else {
      delete rawQuery['sites'];
    }
    const query = parseOr400(AllSitesSearchQuerySchema, rawQuery, 'all-sites search query');

    // Scope resolution (route-side, so the service stays a pure
    // ordered-list consumer): explicit sites[] wins; scope=preferred
    // resolves the persisted allowlist (absent service → typed 400,
    // never a silent fall-back to all — scope truth is not guessable).
    let scope: UnionSearchInput['scope'] = 'all';
    let scopeSites: readonly string[] | undefined;
    if (query.sites !== undefined && query.sites.length > 0) {
      const registryIds = new Set(services.modules.list().map((m): string => m.id));
      const unknown = query.sites.filter((id): boolean => !registryIds.has(id));
      if (unknown.length > 0) {
        throw new ApiError(400, 'bad_request', `unknown site id(s) in sites: ${unknown.join(', ')}`);
      }
      scope = 'specific';
      scopeSites = query.sites;
    } else if (query.scope === 'preferred') {
      if (services.preferredSites === undefined) {
        throw new ApiError(400, 'bad_request', 'preferred-sites scope is not available (no allowlist service mounted)');
      }
      scope = 'preferred';
      scopeSites = services.preferredSites.list();
    }

    const input: UnionSearchInput = {
      ...(query.q !== undefined && query.q !== '' ? { q: query.q } : {}),
      ...(query.status !== undefined && query.status !== '' ? { status: query.status } : {}),
      ...(query.genres !== undefined && query.genres.length > 0 ? { genres: query.genres } : {}),
      ...(query.genresExclude !== undefined && query.genresExclude.length > 0
        ? { genresExclude: query.genresExclude }
        : {}),
      genresMode: query.genresMode,
      ...(query.authors !== undefined && query.authors !== '' ? { authors: query.authors } : {}),
      ...(query.artists !== undefined && query.artists !== '' ? { artists: query.artists } : {}),
      ...(query.summary !== undefined && query.summary !== '' ? { summary: query.summary } : {}),
      ...(query.newDays !== undefined ? { newDays: query.newDays } : {}),
      scope,
      ...(scopeSites !== undefined ? { sites: scopeSites } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      limit: query.limit,
    };

    // the cache answers only for the catalog + registry state it was
    // filled over, and never stores while the bootstrap is still
    // installing catalogs (a first-run empty answer must not outlive
    // the ready flip — ux-desktop D-10)
    searchCache.observeEpoch(
      `${String(services.catalogs.revision?.() ?? 0)}:${String(services.modules.revision?.() ?? 0)}`,
    );
    const cached: AllSitesSearchResponseT | undefined = searchCache.get(input);
    if (cached !== undefined) {
      return cached;
    }
    const parsed = AllSitesSearchResponseSchema.parse(await unionSearch.search(input));
    if (services.readiness?.().ready !== false) {
      searchCache.put(input, parsed);
    }
    return parsed;
  });

  // ── preferred sites (D1 §2 ENTER — the global allowlist) ─────────
  // Mounted only when the service is bound (the covers posture); the
  // runtime assembly always binds it. GET never mutates; PUT is the
  // ONE full-list replacement write (D1 §2 one-decision add) and
  // bumps the search cache generation so scoped pages never serve
  // against a stale allowlist.
  if (services.preferredSites !== undefined) {
    const preferredSites = services.preferredSites;
    app.get('/api/preferred-sites', async (): Promise<PreferredSitesResponseT> => {
      return PreferredSitesResponseSchema.parse({ sites: [...preferredSites.list()] });
    });
    app.put('/api/preferred-sites', async (req): Promise<PreferredSitesResponseT> => {
      const body = parseOr400(PreferredSitesUpdateRequestSchema, req.body, 'preferred sites body');
      // Registry membership gate (the search `sites=` posture): the
      // typed 400 names the offenders; the list is unchanged.
      const registryIds = new Set(services.modules.list().map((m): string => m.id));
      const unknown = body.sites.filter((id): boolean => !registryIds.has(id));
      if (unknown.length > 0) {
        throw new ApiError(400, 'bad_request', `unknown site id(s): ${unknown.join(', ')}`);
      }
      let sites: readonly string[];
      try {
        sites = preferredSites.set(body.sites);
      } catch (err: unknown) {
        throw new ApiError(400, 'bad_request', err instanceof Error ? err.message : String(err));
      }
      searchCache.bumpGeneration();
      return PreferredSitesResponseSchema.parse({ sites: [...sites] });
    });
  }

  // ── live info (§5.8, cached) ─────────────────────────────────────
  // §15 per-module series: every REAL module-engine call feeds the
  // request latency histogram + outcome counters (cache hits never
  // reach the engine and are not module requests).
  const instrumentInfo = async (
    moduleId: string,
    call: () => Promise<NormalizedInfo>,
  ): Promise<NormalizedInfo> => {
    if (options.metrics === undefined) {
      return call();
    }
    const started = performance.now();
    try {
      const info = await call();
      options.metrics.observeModuleRequest(moduleId, performance.now() - started, 'ok');
      return info;
    } catch (err: unknown) {
      options.metrics.observeModuleRequest(moduleId, performance.now() - started, 'error');
      throw err;
    }
  };

  app.post('/api/info', async (req): Promise<InfoResponseT> => {
    const body = parseOr400(InfoRequestSchema, req.body, 'info body');
    // [parity-sweep] M14 (FMD2 edURL parity): a url-only body resolves
    // the module by RootURL host; unknown/ambiguous hosts are TYPED
    // errors ('no site matches this URL').
    let moduleId: string = body.moduleId ?? '';
    if (moduleId === '') {
      const resolved = resolveModuleByHost(services.modules.list(), body.url);
      if ('moduleId' in resolved) {
        moduleId = resolved.moduleId;
      } else if ('ambiguous' in resolved) {
        throw new ApiError(
          400,
          'ambiguous_site',
          `multiple sites match this URL's host: ${resolved.candidates.join(', ')}`,
        );
      } else {
        throw new ApiError(400, 'no_site_match', 'no site matches this URL');
      }
    }
    // Catalog links are stored HOST-RELATIVE (§5.8 RemoveHostFromURLsPair
    // parity) — join against the addressed module's RootURL before any
    // downstream use (FMD2 MaybeFillHost parity). One canonical absolute
    // URL flows to the cache key, the downloaded ledger, and the engine.
    const url: string = absoluteMangaUrl(
      services.modules.list().find((m): boolean => m.id === moduleId)?.rootURL,
      body.url,
    );
    const key = infoCache.key(moduleId, url);
    // The downloaded set is computed at RESPONSE time (never cached with
    // the info snapshot) so a just-finished download flips the set on
    // the very next call, cache hit or not.
    const downloaded = services.library.downloadedChapters(moduleId, url);
    const cached = infoCache.get(key, Date.now());
    if (cached !== undefined) {
      return InfoResponseSchema.parse({ moduleId, ...toInfoWire(cached, downloaded) });
    }
    let info: NormalizedInfo;
    try {
      info = await instrumentInfo(moduleId, () => services.info.getInfo(moduleId, url));
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      throw new ApiError(
        502,
        'upstream_error',
        `module GetInfo failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    infoCache.set(key, info, Date.now());
    return InfoResponseSchema.parse({
      moduleId,
      ...toInfoWire(info, services.library.downloadedChapters(moduleId, url)),
    });
  });

  // ── cover art proxy (covers live-defect; mounted only when the
  // service is bound) ───────────────────────────────────────────────
  // Module GetInfo returns ABSOLUTE CDN cover urls the browser can
  // never load behind `img-src 'self' data: blob:` (+ mixed content on
  // the http:// forms) — this is the ONE same-origin seam. The service
  // validates the url against the ADDRESSED module's permitted hosts
  // (RootURL domain + curated image-CDN allowance; foreign hosts 400,
  // never an open proxy), fetches with the module HTTP posture
  // (Referer = RootURL for the fmcdn hotlink check) and serves the
  // upstream image/* bytes with cache-friendly headers backed by the
  // FMD_WEB_DATA_DIR/covers disk cache. A plain GET — never gated
  // (the *arr ordering; covers are not secrets).
  if (services.covers !== undefined) {
    const covers = services.covers;
    app.get('/api/cover', async (req, reply): Promise<Uint8Array> => {
      const query = parseOr400(CoverQuerySchema, req.query, 'cover query');
      const cover = await covers.get(query.moduleId, query.url);
      void reply
        .code(200)
        .header('content-type', cover.contentType)
        .header('cache-control', `public, max-age=${cover.maxAgeSeconds}`)
        .header('x-fmd-cover-cache', cover.fromCache ? 'hit' : 'miss')
        .send(cover.bytes);
      return cover.bytes;
    });
  }

  // ── jobs (§7.1, idempotent create) ───────────────────────────────
  // One canonical absolute manga URL (v0.3.1 /api/info principle): the
  // download settle cascade keys `downloaded_chapters` by job.mangaUrl —
  // joining host-relative links against the module RootURL here keeps
  // the ledger key identical to the /api/info lookup key.
  const canonicalMangaUrl = (moduleId: string, url: string): string =>
    absoluteMangaUrl(services.modules.list().find((m): boolean => m.id === moduleId)?.rootURL, url);

  // ── D1 §7 `<numbering>` source ───────────────────────────────────
  // The chapter's 1-based ordinal position in the site's chapter list,
  // resolved through the SAME cached §5.8 info path /api/info and the
  // batch endpoint use — the list IS the numbering authority (FMD2
  // assigns `Format('%.4d', [i + 1])` from MangaInfo at task-build
  // time, uSilentThread.pas:338). Best effort by contract: a fetch
  // failure or a link the live list does not carry leaves the position
  // absent and the filename degrades to the chapter name alone — the
  // enqueue itself is NEVER blocked or failed by numbering. NEVER
  // parsed from the chapter title (D1 §5 killed-ideas; the
  // no-chapter-number-parsing gate enforces it).
  // P2-8: a job created without `mangaTitle`/`chapterName` (the API
  // cookbook shape) takes them from the same cached info — the series
  // title (never the 'N/A' placeholder) and the chapter's list name —
  // so Downloads, Attention, webhooks and the file name carry real
  // names. Best effort like the position: a failed fetch leaves them out.
  const resolveChapterFacts = async (
    moduleId: string,
    mangaUrl: string,
    chapterLink: string,
  ): Promise<{ position?: number; mangaTitle?: string; chapterName?: string }> => {
    const key = infoCache.key(moduleId, mangaUrl);
    let info: NormalizedInfo | undefined = infoCache.get(key, Date.now());
    if (info === undefined) {
      try {
        info = await instrumentInfo(moduleId, () => services.info.getInfo(moduleId, mangaUrl));
      } catch {
        return {};
      }
      infoCache.set(key, info, Date.now());
    }
    const index = info.chapterLinks.findIndex(
      (link): boolean => storedChapterLink(link) === chapterLink,
    );
    const title = info.title.trim();
    const chapterName = index === -1 ? '' : (info.chapterNames[index] ?? '').trim();
    return {
      ...(index !== -1 ? { position: index + 1 } : {}),
      ...(title !== '' && title !== MANGAINFO_TITLE_PLACEHOLDER ? { mangaTitle: title } : {}),
      ...(chapterName !== '' ? { chapterName } : {}),
    };
  };

  app.post('/api/jobs/download', async (req, reply): Promise<JobCreatedResponseT> => {
    const body = parseOr400(JobCreateRequestSchema, req.body, 'download job body');
    const mangaUrl = canonicalMangaUrl(body.moduleId, body.mangaUrl);
    // A-P1-2: the stored (host-relative) link form, so the list lookup
    // below and the lane's finished-chapter guard see one key.
    const chapterLink = storedChapterLink(body.chapterLink);
    const facts =
      body.chapterPosition === undefined || body.mangaTitle === undefined || body.chapterName === undefined
        ? await resolveChapterFacts(body.moduleId, mangaUrl, chapterLink)
        : {};
    const chapterPosition = body.chapterPosition ?? facts.position;
    const mangaTitle = body.mangaTitle ?? facts.mangaTitle;
    const chapterName = body.chapterName ?? facts.chapterName;
    const { job, replayed } = services.jobs.createDownload(
      {
        moduleId: body.moduleId,
        mangaUrl,
        ...(mangaTitle !== undefined ? { mangaTitle } : {}),
        chapterLink,
        ...(chapterName !== undefined ? { chapterName } : {}),
        ...(chapterPosition !== undefined ? { chapterPosition } : {}),
        ...(body.paused !== undefined ? { paused: body.paused } : {}),
        ...(body.saveTo !== undefined ? { saveTo: body.saveTo } : {}),
        ...(body.redownload === true ? { redownload: true } : {}),
      },
      body.idempotencyKey,
    );
    const wire = toJobWire(job, services.modules);
    void reply.code(replayed ? 200 : 201);
    return JobCreatedResponseSchema.parse({ job: wire });
  });

  // ── batch download-all (browse row menu; FMD2 pmMangaList
  // miMangaListDownloadAll parity — one task per MANGA mental model).
  //
  // `chapters: 'all'` resolves the live chapter list through the SAME
  // cached §5.8 info path POST /api/info uses; an explicit selection
  // enqueues verbatim (no info fetch). Every per-chapter create reuses
  // the §10 idempotent createDownload with a derived key
  // `<batchKey>:<index>` — replay while live returns the SAME jobs, a
  // changed chapter sequence under the same key surfaces the per-chapter
  // 409 (different payload), and terminal originals chain re-downloads
  // exactly like the single-chapter endpoint.
  app.post('/api/jobs/download/batch', async (req, reply): Promise<JobBatchCreatedResponseT> => {
    const body = parseOr400(JobBatchCreateRequestSchema, req.body, 'download batch body');
    const mangaUrl = canonicalMangaUrl(body.moduleId, body.mangaUrl);
    let chapterLinks: string[];
    let chapterNames: ReadonlyMap<string, string>;
    if (Array.isArray(body.chapters)) {
      // A-P1-2: a script's explicit list in the stored (host-relative) form
      chapterLinks = body.chapters.map((link): string => storedChapterLink(link));
      chapterNames = new Map();
    } else {
      const key = infoCache.key(body.moduleId, mangaUrl);
      const cached = infoCache.get(key, Date.now());
      let info: NormalizedInfo | undefined = cached;
      if (info === undefined) {
        try {
          info = await instrumentInfo(body.moduleId, () =>
            services.info.getInfo(body.moduleId, mangaUrl),
          );
        } catch (err: unknown) {
          if (err instanceof ApiError) {
            throw err;
          }
          throw new ApiError(
            502,
            'upstream_error',
            `module GetInfo failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        infoCache.set(key, info, Date.now());
      }
      chapterLinks = [...info.chapterLinks];
      chapterNames = new Map(
        info.chapterNames
          .map((name, i): [string, string] | undefined =>
            info!.chapterLinks[i] !== undefined ? [info!.chapterLinks[i], name] : undefined,
          )
          .filter((pair): pair is [string, string] => pair !== undefined),
      );
    }
    // A finished chapter with no retained job row (its library file on
    // record) is SKIPPED (listed in `skipped`), never re-fetched —
    // download-all over a partly downloaded series enqueues only what is
    // missing. Ledger-only chapters (requested, never finished) enqueue.
    const createOne = (
      chapterLink: string,
      chapterName: string | undefined,
      index: number,
    ): { job: JobRecord; replayed: boolean } =>
      services.jobs.createDownload(
        {
          moduleId: body.moduleId,
          mangaUrl,
          ...(body.mangaTitle !== undefined ? { mangaTitle: body.mangaTitle } : {}),
          chapterLink,
          ...(chapterName !== undefined ? { chapterName } : {}),
          // D1 §7: the resolved/selected list IS the numbering
          // authority — 1-based list ordinal, assigned at enqueue.
          chapterPosition: index + 1,
          ...(body.paused !== undefined ? { paused: body.paused } : {}),
          ...(body.saveTo !== undefined ? { saveTo: body.saveTo } : {}),
        },
        `${body.idempotencyKey}:${String(index)}`,
      );
    const skipped: string[] = [];
    const results = chapterLinks.flatMap((chapterLink, index) => {
      const chapterName = chapterNames.get(chapterLink);
      try {
        return [createOne(chapterLink, chapterName, index)];
      } catch (err: unknown) {
        if (isAlreadyDownloaded(err)) {
          skipped.push(chapterLink);
          return [];
        }
        throw err;
      }
    });
    const allReplayed = results.length > 0 && results.every((r): boolean => r.replayed);
    void reply.code(allReplayed || results.length === 0 ? 200 : 201);
    return JobBatchCreatedResponseSchema.parse({
      jobs: toJobsWire(results.map((r): JobRecord => r.job), services.modules),
      replayed: allReplayed,
      ...(skipped.length > 0 ? { skipped } : {}),
    });
  });

  app.get('/api/jobs', async (req): Promise<JobsListResponseT> => {
    const query = parseOr400(JobsListQuerySchema, req.query, 'jobs query');
    // Downloads parity: `states` is a csv multi-select — validate every
    // member against the §7.1 enum (400 validation_error on a bad one).
    let states: JobStateT[] | undefined;
    if (query.states !== undefined) {
      const parsed = query.states.split(',').map((value): JobStateT => {
        const result = JobStateSchema.safeParse(value);
        if (!result.success) {
          throw validationError(`unknown job state in states filter: ${JSON.stringify(value)}`, result.error.issues);
        }
        return result.data;
      });
      if (parsed.length > 0) {
        states = parsed;
      }
    }
    const page = services.jobs.list({
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(states !== undefined ? { states } : {}),
      ...(query.q !== undefined ? { q: query.q } : {}),
      ...(query.addedFrom !== undefined ? { addedFrom: query.addedFrom } : {}),
      ...(query.addedTo !== undefined ? { addedTo: query.addedTo } : {}),
      ...(query.since !== undefined ? { since: query.since } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });
    return JobsListResponseSchema.parse({
      jobs: toJobsWire(page.jobs, services.modules),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    });
  });

  app.get('/api/jobs/:id', async (req): Promise<JobCreatedResponseT> => {
    const id = parseOr400(JobIdSchema, (req.params as Record<string, unknown>)['id'], 'job id');
    const job = services.jobs.get(id);
    if (job === undefined) {
      throw notFound('Job', id);
    }
    return JobCreatedResponseSchema.parse({ job: toJobWire(job, services.modules) });
  });

  // §7.1 user cancellation: queued/running/retry → cancelled; the lane
  // aborts in-flight images (§4) and the persisted markers keep the
  // resume contract for the next attempt.
  app.post('/api/jobs/:id/cancel', async (req): Promise<JobCreatedResponseT> => {
    const id = parseOr400(JobIdSchema, (req.params as Record<string, unknown>)['id'], 'job id');
    const job = services.jobs.cancel(id);
    return JobCreatedResponseSchema.parse({ job: toJobWire(job, services.modules) });
  });

  // cbAddAsStopped parity: lift the add-as-stopped hold on a live job —
  // the row was created queued+paused and becomes claimable; terminal
  // rows are 409 (nothing to resume), an unpaused row is a no-op replay.
  app.post('/api/jobs/:id/resume', async (req): Promise<JobCreatedResponseT> => {
    const id = parseOr400(JobIdSchema, (req.params as Record<string, unknown>)['id'], 'job id');
    const job = services.jobs.resume(id);
    return JobCreatedResponseSchema.parse({ job: toJobWire(job, services.modules) });
  });

  // ── downloads parity (FMD2 pmDownload, web-adapted) ────────────────
  // ONE typed-union action route (pause/resume/retry/redownload/enable/
  // disable); the legality matrix lives in the job services and illegal
  // applications surface the typed 409 envelope with {job, action}
  // details. Re-enqueue semantics (resume-of-cancelled, retry,
  // redownload) chain a FRESH attempt that resumes from markers.
  app.post('/api/jobs/:id/action', async (req): Promise<JobActionResponseT> => {
    const id = parseOr400(JobIdSchema, (req.params as Record<string, unknown>)['id'], 'job id');
    const body = parseOr400(JobActionRequestSchema, req.body, 'job action body');
    const job = services.jobs.action(id, body.type);
    return JobActionResponseSchema.parse({ job: toJobWire(job, services.modules) });
  });

  // Delete task (FMD2 miDownloadDeleteTask | miDownloadDeleteTaskData):
  // `?data=true` also removes the finalized artifact recorded by the
  // job (library file + row) — "job only" keeps the download on disk.
  app.delete('/api/jobs/:id', async (req): Promise<JobDeletedResponseT> => {
    const id = parseOr400(JobIdSchema, (req.params as Record<string, unknown>)['id'], 'job id');
    const query = parseOr400(JobDeleteQuerySchema, req.query, 'job delete query');
    const { job, dataDeleted, dataNotDeletedReason } = services.jobs.remove(id, {
      ...(query.data === true ? { data: true } : {}),
    });
    return JobDeletedResponseSchema.parse({
      job: toJobWire(job, services.modules),
      dataDeleted,
      ...(dataNotDeletedReason !== undefined ? { dataNotDeletedReason } : {}),
    });
  });

  // Toolbar bulk ops (FMD2 tsDownload toolbar): Resume all / Pause all
  // over scope `all`, Delete completed over scope `completed`
  // (RemoveAllFinishedTasks — done rows only). Idempotent: a settled
  // queue returns affected: 0.
  app.post('/api/jobs/bulk-action', async (req): Promise<JobBulkActionResponseT> => {
    const body = parseOr400(JobBulkActionRequestSchema, req.body, 'job bulk action body');
    const result = services.jobs.bulkAction(body);
    return JobBulkActionResponseSchema.parse({
      action: result.action,
      scope: result.scope,
      affected: result.affected,
      jobs: result.jobs,
    });
  });

  // ── inbox (D1 §2 INBOX — the Home feed) ────────────────────────────
  // The feed IS the check engine's new-chapter events: this service
  // holds the per-chapter seen rows (chapter_key, seen_at) those events
  // persist to. Reads never mutate (the 30-day archive window is a
  // WHERE clause; the physical purge is scheduled housekeeping in the
  // runtime assembly) — D1 §3 "GET never mutates".
  if (services.inbox !== undefined) {
    const inbox = services.inbox;
    app.get('/api/inbox', async (req): Promise<InboxListResponseT> => {
      const query = parseOr400(InboxListQuerySchema, req.query, 'inbox query');
      const view: InboxViewT = query.view ?? 'new';
      return InboxListResponseSchema.parse({
        view,
        ...inbox.list(view, Date.now(), {
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
          ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        }),
      });
    });
    // Per-chapter acknowledge: EXACTLY the named chapters flip (unknown
    // or already-seen keys are no-ops — a raced double-submit reports
    // 0, never errors).
    app.post('/api/inbox/ack', async (req): Promise<InboxAckResponseT> => {
      const body = parseOr400(InboxAckRequestSchema, req.body, 'inbox ack body');
      return InboxAckResponseSchema.parse({
        acknowledged: inbox.acknowledge(body.chapterKeys, Date.now()),
      });
    });
    // The shared caught-up bulk action ("I've seen everything up to
    // here"): stamps every unacknowledged row. Server-side state —
    // caught up once, caught up everywhere (single-user, D1 §4/R2).
    app.post('/api/inbox/caught-up', async (): Promise<InboxCaughtUpResponseT> =>
      InboxCaughtUpResponseSchema.parse({
        acknowledged: inbox.caughtUp(Date.now()),
      }),
    );
  }

  // ── triage (D1 §2 TRIAGE — the one attention surface) ─────────────
  // Built from seams that already exist in every deployment: the job
  // service (failed rows + the SAME per-job retry action the downloads
  // tab uses), the optional availability record (the [site-availability]
  // join — absent reads `unknown`, never blocks mounting), and the
  // module registry (site names). Read-side aggregation only: no new
  // state machine, no writes outside the existing action seams.
  // Site names are read LIVE per lookup from the registry's own id → name
  // map (swapped on every reload): a Map snapshotted here, at app build,
  // was taken before the registry populated and left every Attention
  // heading a raw module id (ux-mobile-a11y NEW-2).
  const triage = new TriageService({
    jobs: services.jobs,
    ...(services.availability !== undefined ? { availability: services.availability } : {}),
    moduleName: (id: string): string | undefined => services.modules.siteName(id),
    // a failed row whose create carried no title is named by the series it belongs to
    mangaTitle: (moduleId: string, mangaUrl: string): string | undefined =>
      services.favorites.get(downloadedChaptersKey(moduleId, mangaUrl))?.title ?? undefined,
    // [check-failure] (lens L-02) favorites whose last check failed
    favorites: (): readonly FavoriteT[] => services.favorites.list(),
  });
  app.get('/api/triage', async (): Promise<TriageSnapshotResponseT> =>
    TriageSnapshotResponseSchema.parse(triage.snapshot()),
  );
  // The paced retry-all for ONE cause group: every member re-enters the
  // download lane through the SAME per-job retry path, so per-host
  // pacing applies to these retries exactly as to fresh work (D1 §2
  // PIPE — never an instant fan-out). Availability is NEVER consulted
  // on the retry path: a site_dead group retries like any other (the
  // operator's explicit action wins, D1 §3 "hints never block").
  app.post('/api/triage/retry', async (req): Promise<TriageRetryResponseT> => {
    const body = parseOr400(TriageRetryRequestSchema, req.body, 'triage retry body');
    const result = triage.retryGroup(body.cause);
    return TriageRetryResponseSchema.parse({
      cause: result.cause,
      affected: result.affected,
      jobs: toJobsWire(result.jobs, services.modules),
    });
  });

  // ── library (§7.1 listing/download) ───────────────────────────────
  // [file-state] filter chips + stat-verified row enrichment ride the
  // optional fileState seam; without it the listing keeps its exact
  // pre-shape (filter= is refused — never silently ignored).
  app.get('/api/library', async (req): Promise<LibraryListResponseT> => {
    const query = parseOr400(LibraryListQuerySchema, req.query, 'library query');
    if (services.fileState !== undefined) {
      const page = services.fileState.listWithState({
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        limit: query.limit,
        ...(query.filter !== undefined ? { filter: query.filter } : {}),
      });
      return LibraryListResponseSchema.parse({
        files: page.files,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        ...(page.orphans !== undefined ? { orphans: page.orphans } : {}),
      });
    }
    if (query.filter !== undefined) {
      throw new ApiError(400, 'bad_request', 'library filter requires the file-state service (not mounted)');
    }
    const page = services.library.list({
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });
    return LibraryListResponseSchema.parse({
      files: page.files,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    });
  });

  // ── library file-state (metadata only — NO file bytes; every path
  // realpath-clamped to the library root, dotfiles skipped) ──────────
  if (services.fileState !== undefined) {
    const fileState = services.fileState;

    // Per-title Files section (manga detail + library drill-in): lazy
    // stat-verification (stale >15 min re-verified; ?refresh=1 forces),
    // ledger-first chapter files, scoped orphans under the title's
    // convention directory.
    app.get('/api/library/title-files', async (req): Promise<TitleFilesResponseT> => {
      const query = parseOr400(TitleFilesQuerySchema, req.query, 'title files query');
      const result = fileState.titleFiles({
        moduleId: query.moduleId,
        url: query.url,
        ...(query.manga !== undefined ? { manga: query.manga } : {}),
        ...(query.refresh === true ? { refresh: true } : {}),
      });
      return TitleFilesResponseSchema.parse(result);
    });

    // 'Rescan library' (Library page toolbar) + the per-title variant:
    // walks the root via the shared walker seam, reconciles ledger vs
    // disk, persists confident re-links + the diff report. Ambiguous
    // matches stay orphan+missing pairs (never auto-linked).
    app.post('/api/library/rescan', async (req): Promise<RescanResponseT> => {
      const query = parseOr400(RescanQuerySchema, req.query, 'rescan query');
      const report = fileState.rescan({
        ...(query.moduleId !== undefined ? { moduleId: query.moduleId } : {}),
        ...(query.url !== undefined ? { url: query.url } : {}),
        ...(query.manga !== undefined ? { manga: query.manga } : {}),
      });
      return RescanResponseSchema.parse({ report });
    });

    // The last persisted rescan report (null = none yet).
    app.get('/api/library/rescan', async (): Promise<LastRescanResponseT> => {
      const report = fileState.lastRescan();
      return LastRescanResponseSchema.parse({ report: report ?? null });
    });
  }

  app.get('/api/library/:id/file', async (req, reply): Promise<unknown> => {
    const id = parseOr400(JobIdSchema, (req.params as Record<string, unknown>)['id'], 'library file id');
    const record = services.library.get(id);
    const path = services.library.resolveFile(id);
    if (record === undefined || path === undefined) {
      throw notFound('Library file', id);
    }
    const stream = createReadStream(path);
    void reply
      .header('content-type', 'application/octet-stream')
      .header('content-length', record.bytes)
      .header('content-disposition', `attachment; filename="${record.fileName.replace(/"/g, '')}"`);
    return stream;
  });

  // [UX-AUDIT L-2] delete-one-artifact from the library row (the
  // finished-file management that previously lived only on the
  // Downloads job's delete+data action — a job deleted after
  // finalization left its file unreachable from the UI).
  app.delete('/api/library/:id', async (req): Promise<{ ok: true }> => {
    const id = parseOr400(JobIdSchema, (req.params as Record<string, unknown>)['id'], 'library file id');
    if (!services.library.remove(id)) {
      throw notFound('Library file', id);
    }
    return { ok: true };
  });

  // ── favorites (§7.2 DoCheck engine + scheduler) ───────────────────
  // R5 arrival (additive): `?since=<ISO>` switches each row's additive
  // `newsSince` flag on — "a check ran at/after `since` and found new
  // chapters" — the favorites half of the away summary. Without the
  // param the rows are exactly the pre-R5 shape (flag omitted).
  app.get('/api/favorites', async (req): Promise<FavoriteListResponseT> => {
    const query = parseOr400(FavoriteListQuerySchema, req.query, 'favorites query');
    const sinceMs = query.since !== undefined ? Date.parse(query.since) : undefined;
    const favorites: FavoriteT[] = services.favorites.list().map((favorite): FavoriteT => {
      if (
        sinceMs === undefined ||
        favorite.lastCheck === null ||
        favorite.newChapterCount <= 0 ||
        Date.parse(favorite.lastCheck) < sinceMs
      ) {
        return favorite;
      }
      return { ...favorite, newsSince: true };
    });
    return FavoriteListResponseSchema.parse({ favorites });
  });

  app.post('/api/favorites', async (req, reply): Promise<FavoriteResponseT> => {
    const parsed = parseOr400(FavoriteCreateRequestSchema, req.body, 'favorite body');
    // 'N/A' is GetInfo's empty-title placeholder (uData.pas:137), never
    // a series title: it is dropped here so the row stores no title
    // (lists fall back to the URL) and a later rename can fix it,
    // instead of persisting the placeholder as the name.
    const { title, ...rest } = parsed;
    const body: FavoriteCreateRequestT =
      title !== undefined && title.trim() !== MANGAINFO_TITLE_PLACEHOLDER ? { ...rest, title } : rest;
    const favorite = await services.favorites.create(body);
    void reply.code(201);
    return FavoriteResponseSchema.parse({ favorite });
  });

  // D4 import path — the tag-100 transfer-favorite bulk-ingest.
  app.post('/api/favorites/import', async (req, reply): Promise<FavoriteResponseT> => {
    const body = parseOr400(FavoriteImportRequestSchema, req.body, 'favorite import body');
    let favorite: FavoriteT;
    try {
      ({ favorite } = await services.favorites.import(body));
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      throw new ApiError(502, 'upstream_error', `module GetInfo failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    void reply.code(201);
    return FavoriteResponseSchema.parse({ favorite });
  });

  // Composite favorite ids are `<moduleId>/<url>` and the url is often
  // HOST-RELATIVE (catalog links, §5.8) — the id carries slashes and
  // the browser percent-encodes them (`%2F`). This app's `:id` routes
  // decode that form fine, but intermediary hops (reverse proxies, the
  // dev-preview tunnel) routinely decode `%2F` into literal path
  // slashes before the request arrives — find-my-way matches `:id` as
  // ONE segment and refuses mid-path wildcards, so the decoded shape
  // died as a routing 404 (the owner-reported auto-download toggle
  // failure on an existing favorite). BOTH wire shapes are now
  // accepted: the `:id` routes keep the encoded form; `*` routes catch
  // the decoded form and reassemble the tail into the composite id.
  // The POST family's id-suffixed routes (`/check`, `/transfer`,
  // `/transfer/preview`) dispatch by suffix inside the wildcard
  // handler — find-my-way orders static > param > wildcard, so
  // `/api/favorites/check`, `/check/cancel` and `/import` keep their
  // exact routes either way.
  const normalizeFavoriteId = (id: string): string => {
    // A double-encoding hop (`%252F`) leaves the separator literally
    // in the param. The verbatim key stays authoritative; the decoded
    // spelling is only tried when it alone resolves a stored row.
    if (!/%2[fF]/.test(id)) {
      return id;
    }
    const decoded = id.replace(/%2[fF]/g, '/');
    return services.favorites.get(decoded) !== undefined && services.favorites.get(id) === undefined
      ? decoded
      : id;
  };

  const favoriteId = (req: FastifyRequest): string => {
    const params = req.params as Record<string, unknown>;
    const raw = typeof params['*'] === 'string' ? params['*'] : params['id'];
    return parseOr400(FavoriteIdSchema, normalizeFavoriteId(typeof raw === 'string' ? raw : ''), 'favorite id');
  };

  const favoriteGet = async (id: string): Promise<FavoriteResponseT> => {
    const favorite = services.favorites.get(id);
    if (favorite === undefined) {
      throw notFound('Favorite', id);
    }
    return FavoriteResponseSchema.parse({ favorite });
  };

  // Title + the auto-download toggle + save-to + enable/disable
  // (§7.2 pipeline eligibility, pmFavorites parity).
  const favoriteUpdate = async (id: string, req: FastifyRequest): Promise<FavoriteResponseT> => {
    const patch = parseOr400(FavoriteUpdateRequestSchema, req.body, 'favorite update body');
    if (
      patch.title === undefined &&
      patch.autoDownload === undefined &&
      patch.saveTo === undefined &&
      patch.enabled === undefined
    ) {
      throw new ApiError(400, 'validation_error', 'empty favorite update (nothing to change)');
    }
    return FavoriteResponseSchema.parse({ favorite: services.favorites.update(id, patch) });
  };

  const favoriteRemove = (id: string): { ok: true } => {
    services.favorites.remove(id);
    return { ok: true };
  };

  // Manual check-now: the immediate DoCheck cycle for ONE favorite
  // (live info → immediate CurrentChapter/Status update → diff →
  // auto-download when enabled). Live-fetch failures are upstream 502s.
  const favoriteCheckNow = async (id: string): Promise<FavoriteCheckResponseT> => {
    try {
      const result = await services.favorites.checkNow(id);
      return FavoriteCheckResponseSchema.parse(result);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      throw new ApiError(502, 'upstream_error', `module GetInfo failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // [pipe-health] Manual missing-chapter check (FCheckMissing parity,
  // web-adapted): live info → REVERSE link-diff → per-favorite report
  // of chapters removed from the site's list. Report-only — the route
  // mutates nothing beyond the check's observational bookkeeping.
  const favoriteCheckMissing = async (id: string): Promise<FavoriteMissingCheckResponseT> => {
    try {
      const result = await services.favorites.checkMissing(id);
      return FavoriteMissingCheckResponseSchema.parse(result);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      throw new ApiError(502, 'upstream_error', `module GetInfo failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  app.get('/api/favorites/:id', async (req): Promise<FavoriteResponseT> => favoriteGet(favoriteId(req)));
  app.get('/api/favorites/*', async (req): Promise<FavoriteResponseT> => favoriteGet(favoriteId(req)));

  app.put('/api/favorites/:id', async (req): Promise<FavoriteResponseT> => favoriteUpdate(favoriteId(req), req));
  app.put('/api/favorites/*', async (req): Promise<FavoriteResponseT> => favoriteUpdate(favoriteId(req), req));

  app.delete('/api/favorites/:id', async (req, reply): Promise<{ ok: true }> => {
    void reply.code(200);
    return favoriteRemove(favoriteId(req));
  });
  app.delete('/api/favorites/*', async (req, reply): Promise<{ ok: true }> => {
    void reply.code(200);
    return favoriteRemove(favoriteId(req));
  });

  app.post('/api/favorites/:id/check', async (req): Promise<FavoriteCheckResponseT> => favoriteCheckNow(favoriteId(req)));
  app.post('/api/favorites/:id/check-missing', async (req): Promise<FavoriteMissingCheckResponseT> => favoriteCheckMissing(favoriteId(req)));

  // ── favorites batch check (btFavoritesCheckNewChapter + cancel) ──
  app.post('/api/favorites/check', async (req): Promise<FavoriteCheckBatchResponseT> => {
    const body = parseOr400(FavoriteCheckBatchRequestSchema, req.body ?? {}, 'favorite check batch body');
    return FavoriteCheckBatchResponseSchema.parse(await services.favorites.checkBatch(body.scope));
  });

  app.post('/api/favorites/check/cancel', async (): Promise<FavoriteCheckBatchCancelResponseT> => {
    return FavoriteCheckBatchCancelResponseSchema.parse({ cancelled: services.favorites.cancelBatch() });
  });

  // ── favorites website transfer (frmTransferFavorites parity) ─────
  const favoriteTransferPreview = async (
    id: string,
    req: FastifyRequest,
  ): Promise<FavoriteTransferPreviewResponseT> => {
    const body = parseOr400(
      FavoriteTransferPreviewRequestSchema,
      req.body,
      'favorite transfer preview body',
    );
    return FavoriteTransferPreviewResponseSchema.parse(
      await services.favorites.transferPreview(id, body.targetModuleId),
    );
  };

  const favoriteTransfer = async (id: string, req: FastifyRequest): Promise<FavoriteTransferResponseT> => {
    const body = parseOr400(FavoriteTransferRequestSchema, req.body, 'favorite transfer body');
    // Resolve the mapping first (the dry-run validation IS the gate —
    // an invalid target is a typed 409, never a silent remap).
    const preview = await services.favorites.transferPreview(id, body.targetModuleId);
    if (!preview.valid || preview.targetUrl === null) {
      throw new ApiError(
        409,
        'conflict',
        `transfer target invalid (${preview.reason ?? 'not-found'}): ${body.targetModuleId}`,
      );
    }
    const result = await services.favorites.transfer(id, {
      moduleId: body.targetModuleId,
      url: preview.targetUrl,
      clearDownloadedList: body.clearDownloadedList,
    });
    return FavoriteTransferResponseSchema.parse(result);
  };

  app.post('/api/favorites/:id/transfer/preview', async (req): Promise<FavoriteTransferPreviewResponseT> =>
    favoriteTransferPreview(favoriteId(req), req),
  );

  app.post('/api/favorites/:id/transfer', async (req): Promise<FavoriteTransferResponseT> =>
    favoriteTransfer(favoriteId(req), req),
  );

  // Decoded composite id + suffix dispatch (see the favorites id block
  // comment above): `POST /api/favorites/<id-with-slashes>/check` and
  // the transfer variants. A tail carrying none of the suffixes is NOT
  // a route (there is no bare `POST /api/favorites/:id`) — the typed
  // route-not-found envelope answers, exactly as before.
  app.post('/api/favorites/*', async (req): Promise<unknown> => {
    const tail = (req.params as Record<string, unknown>)['*'];
    if (typeof tail !== 'string') {
      throw new ApiError(404, 'not_found', 'route not found');
    }
    for (const suffix of ['/transfer/preview', '/transfer', '/check-missing', '/check']) {
      if (!tail.endsWith(suffix)) {
        continue;
      }
      const id = parseOr400(
        FavoriteIdSchema,
        normalizeFavoriteId(tail.slice(0, tail.length - suffix.length)),
        'favorite id',
      );
      if (suffix === '/transfer/preview') {
        return favoriteTransferPreview(id, req);
      }
      if (suffix === '/transfer') {
        return favoriteTransfer(id, req);
      }
      if (suffix === '/check-missing') {
        return favoriteCheckMissing(id);
      }
      return favoriteCheckNow(id);
    }
    throw new ApiError(404, 'not_found', 'route not found');
  });

  // ── import from FMD2 (two-phase: analyze → apply) ────────────────
  app.post('/api/import/fmd2/analyze', async (req): Promise<Fmd2ImportPreviewT> => {
    const upload = await collectMultipartUpload(req, 'FMD2 analyze');
    const preview = fmd2Import.analyze(upload.parts);
    return Fmd2ImportPreviewSchema.parse(preview);
  });

  app.post('/api/import/fmd2/apply', async (req): Promise<Fmd2ImportApplyReportT> => {
    let parts: readonly UploadedPart[];
    let selections: Fmd2ImportApplyRequestT;
    if (typeof req.isMultipart === 'function' && req.isMultipart()) {
      const upload = await collectMultipartUpload(req, 'FMD2 apply');
      parts = upload.parts;
      selections =
        upload.fields['selections'] === undefined
          ? {}
          : parseOr400(Fmd2ImportApplyRequestSchema, safeJson(upload.fields['selections']), 'FMD2 apply selections field');
    } else {
      const body = parseOr400(Fmd2ImportApplyRequestSchema, req.body, 'FMD2 apply body');
      if (body.token === undefined) {
        throw new ApiError(400, 'bad_request', 'FMD2 apply needs either the multipart upload or the analyze token');
      }
      parts = fmd2Import.stagedParts(body.token);
      selections = body;
    }
    const report = await fmd2Import.apply(parts, selections);
    return Fmd2ImportApplyReportSchema.parse(report);
  });

  return app;
}

// ── multipart upload collection (import-from-FMD2) ──────────────────

interface CollectedUpload {
  readonly parts: readonly UploadedPart[];
  readonly fields: Readonly<Record<string, string>>;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Collect one multipart request into file parts + form fields, mapping
 * every failure mode to a typed 400 (never a 500): wrong content type,
 * the 100MB cap (content-length pre-check AND the per-file stream
 * limit), malformed bodies. An upload with NO files lets the analyze
 * service render its own 'no recognizable FMD2 file' 400.
 */
async function collectMultipartUpload(req: FastifyRequest, what: string): Promise<CollectedUpload> {
  if (typeof req.isMultipart !== 'function' || !req.isMultipart()) {
    throw new ApiError(400, 'bad_request', `${what}: multipart/form-data with the FMD2 file(s) is required`);
  }
  const contentLength = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(contentLength) && contentLength > FMD2_IMPORT_MAX_BYTES + 1024 * 1024) {
    throw new ApiError(400, 'bad_request', `${what}: upload exceeds the 100 MB cap`);
  }
  const parts: UploadedPart[] = [];
  const fields: Record<string, string> = {};
  try {
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (part.filename === '') {
          continue; // empty file input (nothing chosen)
        }
        if (part.file.truncated) {
          throw new ApiError(400, 'bad_request', `${what}: ${part.filename} exceeds the 100 MB cap`);
        }
        const bytes = await part.toBuffer();
        if (bytes.length > FMD2_IMPORT_MAX_BYTES) {
          throw new ApiError(400, 'bad_request', `${what}: ${part.filename} exceeds the 100 MB cap`);
        }
        parts.push({ name: part.filename, bytes });
      } else {
        fields[part.fieldname] = typeof part.value === 'string' ? part.value : String(part.value ?? '');
      }
    }
  } catch (err: unknown) {
    if (err instanceof ApiError) {
      throw err;
    }
    // @fastify/multipart limit errors (RequestFileTooLargeError etc.)
    throw new ApiError(
      400,
      'bad_request',
      `${what}: unreadable multipart body (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return { parts, fields };
}

export type {
  JobRecord,
  JobService,
  ModuleService,
  InfoService,
  SyncService,
  CatalogService,
  InfoResponseCache,
  AuthConfig,
  HealthStatus,
  ReadinessStatus,
};
export type { JobT as ApiJobT };
export { WsHub } from './ws/hub.js';
export type { WsHubOptions, WsHubStats, HubSocket } from './ws/hub.js';
export { attachWebSocketHub, DEFAULT_WS_PATH } from './ws/attach.js';
export type { WsAttachOptions, WsAttachment } from './ws/attach.js';

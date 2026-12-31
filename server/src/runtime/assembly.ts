import { join, resolve } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import type Database from 'better-sqlite3';
import type { FileNamePolicyMode, ReadinessStatus } from '@fmd/contract';
import { buildApp, type ApiServices, type AppOptions, DEFAULT_INFO_CACHE_TTL_MS } from '../api/app.js';
import {
  NetworkGuard,
  STRICT_NETWORK_GUARD_CONFIG,
  loadNetworkGuardConfig,
  type GuardRefusal,
  type NetworkGuardConfig,
} from '../api/network-guard.js';
import {
  type CatalogSyncOutcome,
  type CatalogSyncPhaseCb,
  type InfoService,
  type JobService,
  type ModuleService,
  type NormalizedInfo,
  type SyncModulesOutcome,
  type SyncService,
  WsPublishingSyncService,
} from '../api/services.js';
import { ApiError, isAlreadyDownloaded } from '../api/errors.js';
import { CoverProxyService, CoverVouchers } from '../api/cover-proxy.js';
import { withCatalogTitleFallback } from '../api/info-title.js';
import { AuthService, resolveApiTokenBootstrap } from '../api/auth.js';
import { WsHub } from '../api/ws/hub.js';
import { SqliteAccountService } from '../accounts/account-service.js';
import { moduleStateSessionJar } from './account-session-jar.js';
import { SqliteAccountStore } from '../accounts/account-store.js';
import { SecretBoxError } from '../accounts/secret-box.js';
import {
  openSecretFields,
  sealSecretFields,
  SETTINGS_KEY_FILE,
  SettingsSecrets,
  type SecretFieldPath,
} from './settings-secrets.js';
import { BootstrapRunner } from './bootstrap.js';
import {
  FmdMetrics,
  InstrumentedJobQueue,
  InstrumentedSyncService,
  ReadinessProbe,
  StructuredLogger,
  composeReadiness,
  type CorpusPassRateEntry,
} from '../observability/index.js';
// ENGINE-BOUNDARY (tsk-linear-varnish-restricts): this assembly is the
// composition root and reaches the engine ONLY through the facade — the
// domain-shaped, wasmoon-free door. The substrate (host factory + the
// module services) is injected through the ModuleRuntime interface; the
// wasmoon-backed default is loaded LAZILY via the production door so a
// substituted runtime (the stub-substrate boot test) keeps wasmoon off
// its path entirely.
import {
  EgressPolicy,
  FlareSolverrBypassExecutor,
  InMemoryModuleRegistryPersistence,
  ALLOW_HOSTS_FIX_HINT,
  LoopbackHttpTransport,
  ModuleStateService,
  OutboundPolicies,
  SyncHostGate,
  createProxiedFetch,
  normalizeProxyConfig,
  setDefaultRequestTimeoutMs,
  type ModuleRuntime,
  type ModuleSharedState,
  type ProxyConfig,
  type RegistrationRecord,
  type ModuleTreeSweepPort as RegistrySweep,
  type BootResult,
} from '../engine/facade.js';
import type { ModuleSummaryT, OptionValueT, ProxySettingsT } from '../api/schemas.js';
import { DEFAULT_WEBHOOK_EVENT_TOGGLES, ProxySettingsSchema } from '../api/schemas.js';
import { createModuleSyncService } from '../sync/modules/service.js';
import { CodeloadArchiveFetcher } from '../sync/modules/fetch.js';
import { FileSyncStateStore } from '../sync/modules/state.js';
import { recoverModuleTree } from '../sync/modules/swap.js';
import { ModuleTreeGuard, singleFlight } from '../sync/modules/tree-guard.js';
import { loadModuleSyncConfig, type ModuleSyncConfig } from '../sync/modules/config.js';
import { CatalogSync } from '../sync/db/sync-service.js';
import { DEFAULT_BOOTSTRAP_CATALOGS, FIRST_RUN_MODULE_OPTIONS } from './catalog-defaults.js';
import { applyModuleOptionMigrations, recordModuleOptionMigrationsSeeded } from './module-option-migrations.js';
import { DEFAULT_LIVE_SCRAPE_TTL_MS, LiveScrapeCatalogStore } from '../catalog/live-scrape-store.js';
import { UpdateLaneScrapeGate } from '../catalog/update-lane-gate.js';
import type { CatalogFileStore } from '../sync/db/catalog-store.js';
import {
  InMemoryModuleService,
  InMemorySettingsService,
  ModuleSettingsState,
  type ModuleSettingsRecord,
} from '../api/services.js';
import type {
  DiagnosticsSettingsT,
  FilenamePolicySettingsT,
  OutputDefaultsT,
  PerformanceSettingsT,
  RetentionSettingsT,
  WebhookSettingsT,
} from '../api/schemas.js';
import { WebhookNotifier, proxiedWebhookPost, settingsParkedStore } from '../webhook/delivery.js';
import { SiteFailureCoalescer, settingsFailureWindowStore } from '../webhook/digest.js';
import { HealthAlerts, fileHealthEpisodeStore } from '../webhook/health.js';
import { SweepAccumulator, sweepLogLine } from '../webhook/sweep.js';
import { HeadlessNotices, settingsWindowStore } from '../webhook/headless.js';
import { openQueueDb, ensureJobSchema } from '../jobs/queue/connection.js';
import { SqliteJobQueue } from '../jobs/queue/queue.js';
import { EngineJarLedger, EngineThread, offloadEngineSubstrate, probeOnEngineThread } from '../engine/facade.js';
import type { RootUrlProbeOutcome } from '../engine/facade.js';
import { SqliteLibraryStore } from '../jobs/library/store.js';
import { ModuleHostPacer } from '../jobs/host-pacing.js';
import { migrateLibraryLayout } from '../jobs/library/migrate.js';
import {
  WorkDirSweeper,
  finalizeStagingRoot,
  liveWorkKeys,
  recoverLibraryStaging,
  workDirLeases,
} from '../jobs/library/staging.js';
import {
  ActiveDownloadRegistry,
  DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
  PublishingJobQueue,
  RuntimeJobService,
  startDownloadLane,
} from './download-lane.js';
import { PREBOOT_REQUEUE_SETTING, requeuePrebootBurnedJobs } from './preboot-requeue.js';
import { jobFramePublisher } from './job-frames.js';
import type { LaneRunner, QueueJob } from '../jobs/queue/queue.js';
import { SqliteLibraryService } from './library-service.js';
import { SqliteLibraryFileStateService } from './library-file-state.js';
import {
  SqliteSiteAvailabilityService,
  SqliteSiteAvailabilityStore,
  UNKNOWN_AVAILABILITY,
  type SiteAvailabilityRecord,
} from './site-availability.js';
import { SqlitePreferredSitesService, type PreferredSitesService } from './preferred-sites.js';
import { runRootUrlProbe, type AvailabilitySink } from '../engine/facade.js';
import { SqliteFavoritesService } from './favorites-service.js';
import { SqliteInboxService } from './inbox.js';
import { FavoritesEngine } from '../jobs/favorites/engine.js';
import { transferSeedPorts } from './transfer-seed-ports.js';
import {
  DEFAULT_INTERVAL_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_WATCHDOG_MS,
  FavoriteScheduler,
  LIST_RETRY_MS,
  STALL_INTERVALS,
  type FavoriteClock,
} from '../jobs/favorites/scheduler.js';

/** Global cap on concurrent live-scrape walks (the update-lane slots). */
export const MAX_CONCURRENT_LIVE_WALKS = 4;
/** The walk engine thread retires after this long without a walk. */
export const WALK_THREAD_IDLE_MS = 60_000;

/**
 * The PRODUCTION service assembly (DESIGN §4/§9/§10): the real module
 * sync, catalog sync, engine-backed live info and registry boot wired
 * into the §10 ports. Documented stand-ins (until their stories land):
 * the job queue is the in-memory §10 store (SQLite queue = jobs story)
 * and the registry persistence re-sweeps per boot (SQLite module_state
 * = db story). Everything else is the shipped Phase-2 pipeline.
 */

export interface RuntimeConfig {
  readonly dataDir: string;
  readonly port: number;
  /**
   * SPA dist dir served at `/` (undefined = API-only).
   *
   * [v0.4.1 incident] Resolution (see {@link resolveStaticDir}): an
   * explicit FMD_STATIC_DIR always wins (dev servers, compose builds,
   * tests); when unset, the published image's default
   * {@link IMAGE_DEFAULT_STATIC_DIR} (`/app/web/dist-web` — the
   * Dockerfile runtime layer COPYs the bundle there) applies WHEN the
   * path exists. Pre-fix the unset case left the entry API-only, so
   * the published image 404'd the SPA root unless the operator set an
   * env the image never needed.
   */
  readonly staticDir: string | undefined;
  readonly moduleSync: ModuleSyncConfig;
  /** Catalog blob base (`<dbUrl>/7z/<ID>.7z`); default = the pinned repo. */
  readonly dbUrl: string | undefined;
  /** Commits API base; default = api.github.com. */
  readonly dbApiBase: string | undefined;
  /** D20 bootstrap catalogs: FMD_BOOTSTRAP_CATALOGS csv override, else the curated defaults. */
  readonly bootstrapCatalogIds: readonly string[];
  /** Extra (non-loopback) hosts module HTTP may reach (compose mock). */
  readonly httpAllowedHosts: readonly string[];
  /** D20 stage pacing for demo/e2e observability (FMD_BOOTSTRAP_DELAY_MS). */
  readonly bootstrapStageDelayMs: number;
  /**
   * D20 disable switch (FMD_BOOTSTRAP_DISABLE=1): the first-run
   * module+catalog sync is skipped entirely — the bootstrap
   * short-circuits to done, the lua-tree readiness check is dropped
   * (the operator owns provisioning on an empty data dir) and /readyz
   * is green. Unset/false = the auto-bootstrap default.
   */
  readonly bootstrapDisabled: boolean;
  /** §7.2 favorites scheduler: max checks in flight (OptionMaxFavoriteThreads analog). */
  readonly favoriteMaxConcurrent: number;
  /** §7.2 favorites scheduler: per-favorite interval (OptionAutoCheckFavIntervalMinutes analog). */
  readonly favoriteIntervalMs: number;
  /** §7.2 favorites scheduler: random per-check extra delay. */
  readonly favoriteJitterMs: number;
  /**
   * §5.11 browser sidecar profile: non-empty = the compose `browser`
   * profile is active (FMD_WEB_BROWSER_SIDECAR_URL, e.g.
   * http://flaresolverr:8191) — the BypassExecutor adapter is wired,
   * the subprocess stub routes to it, and the satisfied §5.10
   * known-broken flags flip in /api/modules. Empty = known-broken stand.
   */
  readonly browserSidecarUrl: string;
  /** §6.8 live-scrape cache TTL (FMD_CATALOG_LIVE_TTL_MS, default 6 h). */
  readonly liveScrapeTtlMs: number;
  /** §6.8 update-lane scrape slot budget = the global concurrent-walk cap
   * (FMD_CATALOG_LIVE_CONCURRENCY, default 2, clamped to
   * MAX_CONCURRENT_LIVE_WALKS); one walk per module by single-flight. */
  readonly liveScrapeConcurrency: number;
  /** §6.8 per-host connection gate limit for scrape page fetches (FMD_CATALOG_LIVE_HOST_LIMIT, default 4). */
  readonly liveScrapeHostLimit: number;
  /**
   * TLA+ JobLifecycle F6: the download lane's no-progress bound
   * (FMD_DOWNLOAD_STALL_TIMEOUT_MS, default 10 min = DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS).
   */
  readonly downloadStallTimeoutMs?: number;
  /**
   * R4 single app-wide API token env pin: non-empty FMD_WEB_API_TOKEN
   * OVERRIDES the stored settings value (precedence env > settings,
   * runbook §API token) — headless/compose deployments keep the secret
   * out of the settings store.
   */
  readonly apiTokenEnv: string | undefined;
  /**
   * Required reverse proxy (owner ruling 2026-12-27): FMD_TRUSTED_PROXIES
   * + FMD_PUBLIC_ORIGIN + FMD_ALLOW_DIRECT (api/network-guard.ts).
   * Absent → the strict default (loopback only).
   */
  readonly networkGuard?: NetworkGuardConfig;
}

/**
 * Refusal log: one line per (peer, reason) per minute — an operator
 * who forgot FMD_TRUSTED_PROXIES sees exactly why, a scanner cannot
 * flood the log.
 */
export function refusalLogger(
  log: (message: string) => void,
  now: () => number = Date.now,
  windowMs = 60_000,
): (refusal: GuardRefusal) => void {
  const last = new Map<string, number>();
  return (refusal: GuardRefusal): void => {
    const key = `${refusal.peer}|${refusal.reason}`;
    const at = now();
    const previous = last.get(key);
    if (previous !== undefined && at - previous < windowMs) {
      return;
    }
    if (last.size > 1000) {
      last.clear();
    }
    last.set(key, at);
    log(`network guard: refused ${refusal.reason} from ${refusal.peer || 'unknown'} (${String(refusal.status)}) — ${refusal.message}`);
  };
}

function csvEnv(value: string | undefined): string[] {
  if (value === undefined || value.trim() === '') {
    return [];
  }
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/**
 * The published image's SPA bundle directory: docker/Dockerfile's
 * runtime layer COPYs the vite build here
 * (`COPY --from=build /app/web/dist-web ./web/dist-web`), and
 * docker/compose.yml never sets FMD_STATIC_DIR — the documented
 * published-image flow (README "Install from the published image")
 * relies on the server finding the bundle by itself.
 */
export const IMAGE_DEFAULT_STATIC_DIR = '/app/web/dist-web';

/**
 * [v0.4.1 incident] Static-dir resolution precedence:
 *
 * 1. an explicit, non-empty `FMD_STATIC_DIR` ALWAYS wins (dev
 *    servers, compose builds, tests) — even when the image default
 *    path also exists;
 * 2. unset falls back to {@link IMAGE_DEFAULT_STATIC_DIR} WHEN that
 *    path exists (the published image);
 * 3. otherwise `undefined` (API-only — a dev checkout without the
 *    env stays exactly as before).
 *
 * Pre-fix the unset case was ALWAYS API-only, so the published image
 * 404'd the SPA root unless an operator set an env the image never
 * needed (the deployment's papercut: the bundle shipped at
 * /app/web/dist-web but was never mounted).
 *
 * `imageDefaultDir` is the typed test seam for the container-
 * equivalent regression (a temp dist stands in for the image layer —
 * /app/web/dist-web does not exist on dev/CI machines).
 */
export function resolveStaticDir(
  env: Record<string, string | undefined>,
  options: { readonly imageDefaultDir?: string } = {},
): string | undefined {
  const explicit: string | undefined = env['FMD_STATIC_DIR'];
  if (explicit !== undefined && explicit !== '') {
    return resolve(explicit);
  }
  const imageDefault: string = options.imageDefaultDir ?? IMAGE_DEFAULT_STATIC_DIR;
  return existsSync(imageDefault) ? imageDefault : undefined;
}

/** Options for {@link loadRuntimeConfig} (typed seams for tests). */
export interface LoadRuntimeConfigOptions {
  /**
   * Stand-in for {@link IMAGE_DEFAULT_STATIC_DIR} (the container-
   * equivalent static-default regression points this at a seeded temp
   * dist tree; production/tests omit it and get the real path).
   */
  readonly imageDefaultStaticDir?: string;
}

export function loadRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
  options: LoadRuntimeConfigOptions = {},
): RuntimeConfig {
  const dataDir = resolve(
    env['FMD_WEB_DATA_DIR'] ?? env['FMD_DATA_DIR'] ?? join(process.cwd(), 'data'),
  );
  const portRaw = env['PORT'] ?? '';
  const parsedPort = portRaw !== '' ? Number.parseInt(portRaw, 10) : 3000;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3000;
  const staticDir = resolveStaticDir(env, {
    ...(options.imageDefaultStaticDir !== undefined
      ? { imageDefaultDir: options.imageDefaultStaticDir }
      : {}),
  });
  const delayRaw = env['FMD_BOOTSTRAP_DELAY_MS'] ?? '';
  const delayParsed = delayRaw !== '' ? Number.parseInt(delayRaw, 10) : 0;  const favThreadsRaw = env['FMD_FAVORITE_THREADS'] ?? '';
  const favThreadsParsed = favThreadsRaw !== '' ? Number.parseInt(favThreadsRaw, 10) : DEFAULT_MAX_CONCURRENT;
  const favIntervalRaw = env['FMD_FAVORITE_INTERVAL_MS'] ?? '';
  const favIntervalParsed = favIntervalRaw !== '' ? Number.parseInt(favIntervalRaw, 10) : DEFAULT_INTERVAL_MS;
  const favJitterRaw = env['FMD_FAVORITE_JITTER_MS'] ?? '';
  const favJitterParsed = favJitterRaw !== '' ? Number.parseInt(favJitterRaw, 10) : DEFAULT_JITTER_MS;
  // D20 catalogs: an explicit FMD_BOOTSTRAP_CATALOGS csv OVERRIDES the
  // curated defaults entirely (compose/e2e/dev stay override-driven);
  // unset/empty = the curated, live-verified DEFAULT_BOOTSTRAP_CATALOGS.
  const bootstrapCsv = csvEnv(env['FMD_BOOTSTRAP_CATALOGS']);
  return {
    dataDir,
    port,
    staticDir,
    moduleSync: loadModuleSyncConfig({ ...env, FMD_DATA_DIR: dataDir }),
    dbUrl: env['FMD_DB_URL'],
    dbApiBase: env['FMD_DB_API_BASE'],
    bootstrapCatalogIds: bootstrapCsv.length > 0 ? bootstrapCsv : [...DEFAULT_BOOTSTRAP_CATALOGS],
    httpAllowedHosts: csvEnv(env['FMD_HTTP_ALLOW_HOSTS']),
    bootstrapStageDelayMs: Number.isInteger(delayParsed) && delayParsed > 0 ? delayParsed : 0,
    // Exactly '1' disables (D20 disable switch); every other value keeps
    // the auto-bootstrap default.
    bootstrapDisabled: env['FMD_BOOTSTRAP_DISABLE'] === '1',
    favoriteMaxConcurrent:
      Number.isInteger(favThreadsParsed) && favThreadsParsed > 0 ? favThreadsParsed : DEFAULT_MAX_CONCURRENT,
    favoriteIntervalMs:
      Number.isInteger(favIntervalParsed) && favIntervalParsed > 0 ? favIntervalParsed : DEFAULT_INTERVAL_MS,
    favoriteJitterMs:
      Number.isInteger(favJitterParsed) && favJitterParsed > 0 ? favJitterParsed : DEFAULT_JITTER_MS,
    browserSidecarUrl: (env['FMD_WEB_BROWSER_SIDECAR_URL'] ?? '').trim(),
    liveScrapeTtlMs: positiveIntEnv(env['FMD_CATALOG_LIVE_TTL_MS'], DEFAULT_LIVE_SCRAPE_TTL_MS),
    liveScrapeConcurrency: Math.min(
      MAX_CONCURRENT_LIVE_WALKS,
      positiveIntEnv(env['FMD_CATALOG_LIVE_CONCURRENCY'], 2),
    ),
    liveScrapeHostLimit: positiveIntEnv(env['FMD_CATALOG_LIVE_HOST_LIMIT'], 4),
    downloadStallTimeoutMs: positiveIntEnv(env['FMD_DOWNLOAD_STALL_TIMEOUT_MS'], DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS),
    // R4 auth env: the token pin applies only when non-empty (compose
    // `env_file` blanks mean unset). The password env var is no longer
    // read — the optional-password mode was removed (owner decision
    // 2026-11).
    apiTokenEnv: env['FMD_WEB_API_TOKEN'] !== undefined && env['FMD_WEB_API_TOKEN'] !== ''
      ? env['FMD_WEB_API_TOKEN']
      : undefined,
    // Throws NetworkGuardConfigError on a malformed value: a typo must
    // stop the boot, never silently widen (or narrow) who reaches the app.
    networkGuard: loadNetworkGuardConfig(env),
  };
}

/** Integer env helper: absent/invalid → default (§6.8 knobs are loose —
 * a bad value must not break boot). */
function positiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export interface RuntimeAssembly {
  readonly app: ReturnType<typeof buildApp>;
  readonly services: ApiServices;
  readonly bootstrap: BootstrapRunner;
  readonly sweep: RegistrySweep;
  /**
   * §10/D19 job-event hub. The raw-http entry (runtime-entry.ts) must
   * `attachWebSocketHub(its server, this hub)` — upgrades bypass the
   * respondAsync bridge; job/progress publishers call `wsHub.publish`.
   */
  readonly wsHub: WsHub;
  /** The download lane runner (drain: stop claiming, in-flight settles). */
  readonly lane: LaneRunner;
  /** §7.2 favorites scheduler (bounded concurrency + interval + jitter). */
  readonly favoritesScheduler: FavoriteScheduler;
  /** Live chapter runs by job id (the cancel endpoint's reach-in). */
  readonly active: ActiveDownloadRegistry;
  /** §4/§15 metrics registry façade (rendered by GET /api/metrics). */
  readonly metrics: FmdMetrics;
  /** §4 structured JSON logger (module-id correlation, dedup bound). */
  readonly logger: StructuredLogger;
  /**
   * R4 auth service (the single API token — the app's only credential).
   * The raw-http entry shares this instance so upgrades and requests
   * verify against one token truth.
   */
  readonly auth: AuthService;
  /**
   * The required-reverse-proxy guard (api/network-guard.ts). The app's
   * onRequest hook uses it; the raw-http entry passes it to the `/ws`
   * upgrade (`wsAdmission`) so both paths share one posture.
   */
  readonly networkGuard: NetworkGuard;
  /** Rate-limited refusal logger shared by HTTP and WS refusals. */
  readonly onGuardRefusal: (refusal: GuardRefusal) => void;
  /** Drain: dispose engines + transport + catalog handles + the WS hub. */
  dispose(): Promise<void>;
}

export interface BuildRuntimeOptions {
  readonly config: RuntimeConfig;
  readonly log: (message: string) => void;
  readonly version: string;
  /**
   * ENGINE SUBSTRATE OVERRIDE (engine-boundary story): the module runtime
   * construction surface. Production boots the wasmoon-backed default
   * (lazily, via the engine production door); tests substitute a stub
   * (the stub-substrate swap proof — canned registry rows, scripted
   * results, no wasmoon anywhere on the path).
   */
  readonly substrate?: ModuleRuntime;
  /**
   * §15 corpus pass-rate provider (the nightly corpus run publishes
   * per-module rates; the runtime exports them at scrape). Optional —
   * without it the `fmd_corpus_pass_rate` family stays empty until a
   * corpus report lands.
   */
  readonly corpusPassRates?: () => readonly CorpusPassRateEntry[];
  /**
   * Favorites scheduler clock override (tests drive virtual time with a
   * FakeClock); production runs on the wall clock.
   */
  readonly favoritesClock?: FavoriteClock;
}

/**
 * Module registry that can be refreshed after a (re-)sync (swap-in).
 * The per-module operator settings (enable/options/cookies/proxy override) live
 * in ONE {@link ModuleSettingsState} shared by every swapped-in
 * projection, so a re-sync rebuilds the registry rows without resetting
 * them (operator.validated NEW-1).
 */
export class RefreshableModuleService implements ModuleService {
  private current: InMemoryModuleService;
  /** Shared across refresh(); the assembly binds it to app_settings `modules.settings`. */
  readonly settingsState = new ModuleSettingsState();

  constructor(
    rows: readonly RegistrationRecord[],
    private readonly browserProfileEnabled: boolean = false,
    private readonly catalogInstalled: (id: string) => boolean = (): boolean => false,
    private readonly availability: (id: string) => import('../runtime/site-availability.js').SiteAvailabilityRecord = (): import('../runtime/site-availability.js').SiteAvailabilityRecord =>
      UNKNOWN_AVAILABILITY,
    private readonly preferred: (id: string) => boolean = (): boolean => false,
  ) {
    this.current = new InMemoryModuleService(
      rows,
      browserProfileEnabled,
      catalogInstalled,
      availability,
      preferred,
      this.settingsState,
    );
  }

  /** Bumped on every registry reload and every patch (see revision()). */
  private registryRevision = 0;

  /**
   * Registry revision: changes whenever the set of sites, or a site's
   * enabled state, may have changed — a module sync reload or a patch.
   * The /api/search cache keys on it (a reload must not serve a union
   * computed over the previous registry).
   */
  revision(): number {
    return this.registryRevision;
  }

  refresh(rows: readonly RegistrationRecord[]): void {
    this.registryRevision += 1;
    this.current = new InMemoryModuleService(
      rows,
      this.browserProfileEnabled,
      this.catalogInstalled,
      this.availability,
      this.preferred,
      this.settingsState,
    );
  }

  list(): ModuleSummaryT[] {
    return this.current.list();
  }

  get(id: string): ModuleSummaryT | undefined {
    return this.current.get(id);
  }

  /** O(1) name lookup; the map swaps with `current` on every refresh(). */
  siteName(id: string): string | undefined {
    return this.current.siteName(id);
  }

  update(
    id: string,
    patch: {
      enabled?: boolean;
      options?: Record<string, OptionValueT>;
      cookies?: string;
      proxy?: import('../api/schemas.js').ProxySettingsT | null;
    },
  ): ModuleSummaryT {
    this.registryRevision += 1;
    return this.current.update(id, patch);
  }

  /** Settings seam: the per-module proxy override (§9/§10). */
  getProxyOverride(id: string): import('../api/schemas.js').ProxySettingsT | null {
    return this.current.getProxyOverride(id);
  }

  /** The stored PUT cookie string (settings-text form), if any. */
  getCookies(id: string): string | undefined {
    return this.current.getCookies(id);
  }
}

interface SweepOutcomeShape {
  readonly treeSha: string;
  readonly modules: readonly RegistrationRecord[];
}

/** Structural slice of StartupRegistryService the assembly uses (lazy). */
interface StartupRegistryServiceLike {
  boot(): Promise<BootResult>;
  knownBroken(): Readonly<Record<string, readonly string[]>>;
}

export async function buildRuntime(options: BuildRuntimeOptions): Promise<RuntimeAssembly> {
  const { config, log, version } = options;
  const luaRoot = join(config.dataDir, 'lua');
  // "first-run" only when this data dir has no installed lua tree yet
  // (bootstrap.ts luaTreePresent, read before the bootstrap runs): on an
  // ordinary restart the bootstrap only re-loads the installed registry.
  const bootstrapWaitText: string = existsSync(join(luaRoot, 'modules'))
    ? 'startup bootstrap still loading the installed modules'
    : 'first-run bootstrap still running';
  // The substrate seam: injected (stub/tests) or the wasmoon default,
  // loaded lazily so the substituted path never evaluates wasmoon.
  const baseSubstrate: ModuleRuntime =
    options.substrate ?? (await import('../engine/index.js')).createModuleRuntime();
  // [engine-thread] the wasmoon engine + its SYNCHRONOUS §5.4 HTTP
  // transport hop run on a dedicated worker thread, not the main event
  // loop: every module HTTP hop blocks its caller until the response or
  // timeout (a silent origin = the full 15 s request budget), and on the
  // main thread that froze the whole server — the Downloads-page lockup
  // (GET /api/jobs and /readyz stalled for the duration of a chapter's
  // GetPageNumber/GetImageURL dispatches). Injected substrates (tests)
  // keep the in-process behavior exactly as before.
  //
  // [engine-topology] TWO engine threads over ONE main-side jar ledger:
  // the interactive thread (info, download steps, logins, probes) and a
  // dedicated walk thread for §6.8 live-scrape walks — a walk is up to
  // 10,000 slow hops and must never sit in front of an info request or
  // a chapter's next page. The walk thread is spawned on the first walk
  // and retired after WALK_THREAD_IDLE_MS idle (its wasmoon heap is
  // freed; a browse-free server pays for one engine thread only).
  const engineThreadOptions = {
    allowedHosts: config.httpAllowedHosts,
    egressAllow: [...config.httpAllowedHosts, '127.0.0.1', 'localhost', '::1'],
    ...(config.browserSidecarUrl !== '' ? { bypassUrl: config.browserSidecarUrl } : {}),
  };
  const jarLedger = new EngineJarLedger();
  const engineThread = options.substrate === undefined
    ? new EngineThread({ ...engineThreadOptions, jarLedger, name: 'fmd-engine' })
    : undefined;
  const walkThread = options.substrate === undefined
    ? new EngineThread({
      ...engineThreadOptions,
      jarLedger,
      name: 'fmd-engine-walk',
      idleRetireMs: WALK_THREAD_IDLE_MS,
    })
    : undefined;
  const substrate: ModuleRuntime = engineThread === undefined
    ? baseSubstrate
    : offloadEngineSubstrate(baseSubstrate, engineThread, walkThread !== undefined ? { walkThread } : {});
  const luaHostFactory = substrate.createHostFactory();

  // ── observability (§4/§15) ─────────────────────────────────────────
  // Structured JSON logs (module-id correlation, expression-failure
  // WARN dedup: max 1 per (module, expression-template) per run) +
  // the Prometheus registry rendered by GET /api/metrics. The legacy
  // `fmd: …` plain lines stay (compose/e2e log assertions) alongside
  // the structured stream.
  const logger = new StructuredLogger();
  const metrics = new FmdMetrics();
  metrics.bindExpressionDedup(() => logger.dedupStats());
  metrics.bindProcessMemory();
  metrics.registry.onScrape(() => {
    const rates = options.corpusPassRates?.() ?? [];
    if (rates.length > 0) {
      metrics.setCorpusPassRates(rates);
    }
  });

  // ── live HTTP path (module engine) ─────────────────────────────────
  // Loopback hosts are always allowed (local mock servers, DESIGN §13);
  // FMD_HTTP_ALLOW_HOSTS admits external hosts for live module egress
  // (http AND https — TLS-verified with SNI; `*` = any host). The
  // transport re-asserts the host policy before opening any socket.
  const transport = new LoopbackHttpTransport({ allowedHosts: config.httpAllowedHosts });
  // Egress posture at boot (operator F1): the auth posture was logged,
  // the egress posture was not — an unset FMD_HTTP_ALLOW_HOSTS made
  // every live site call 502 with nothing in the log pointing at it.
  log(
    config.httpAllowedHosts.length === 0
      ? `egress: FMD_HTTP_ALLOW_HOSTS unset — module HTTP is loopback-only, every live site call will be refused; ${ALLOW_HOSTS_FIX_HINT}`
      : `egress: module HTTP allow-list FMD_HTTP_ALLOW_HOSTS=${config.httpAllowedHosts.join(',')}` +
          ' (private/link-local targets — IP literals and DNS answers — stay refused unless listed)',
  );
  const egress = new EgressPolicy({
    allow: [...config.httpAllowedHosts, '127.0.0.1', 'localhost', '::1'],
  });

  // ── §5.3 per-module shared state (audit F-2) ────────────────────────
  // ONE state service per process: the module cookie jar backs BOTH the
  // MODULE cookie methods (AddServerCookies/GetServerCookies/
  // RemoveCookies/ClearCookies) and every module HTTP object's
  // request-cookie injection, persisted to module_state (§9). The
  // in-memory adapter gives process-lifetime persistence; the app.db
  // adapter stays the db story's boundary (see the accounts comment).
  const moduleStateService = new ModuleStateService();
  const moduleState = (moduleId: string): Promise<ModuleSharedState> =>
    moduleStateService.forModule(moduleId);

  // ── sync services ──────────────────────────────────────────────────
  // Boot-time tree recovery (TLA SyncInstall F3/F5/NEW-4) — BEFORE the
  // listener exists, so no module sync can be staging: restore a lua/
  // lost between the swap's two renames, drop orphan backups and
  // crashed `.sync-*` staging dirs.
  const treeRecovery = recoverModuleTree(config.dataDir, { sweepLeftovers: true });
  if (treeRecovery.restored !== undefined) {
    log(`sync: lua tree missing at boot — restored the interrupted swap's backup (${treeRecovery.restored})`);
  }
  if (treeRecovery.removed.length > 0) {
    log(`sync: removed ${String(treeRecovery.removed.length)} module-sync leftover(s) from a previous run`);
  }
  // Every whole-tree operation (module sync swap, registry sweep) is
  // serialized (F4a), and concurrent module syncs join the in-flight
  // one (NEW-3) — the second caller gets the same result.
  const treeGuard = new ModuleTreeGuard();
  // [outbound-dns] platform sync traffic (GitHub module tree, FMD2-DB
  // catalogs) rides the operator's GLOBAL proxy when one is set — fail
  // closed, no direct fallback (story 07 follow-up: both used to go
  // direct). LATE-BOUND: the settings service is constructed further
  // down; the getter reads it at request time, so a proxy PUT applies to
  // the next sync request. Until bound (no sync can run before the
  // listener exists) it reads "no proxy".
  const platformProxy: { of: () => ProxyConfig | undefined } = { of: (): ProxyConfig | undefined => undefined };
  const platformFetch = createProxiedFetch((): ProxyConfig | undefined => platformProxy.of());
  const moduleSyncService = createModuleSyncService(config.moduleSync, {
    hostFactory: luaHostFactory,
    fetcher: new CodeloadArchiveFetcher({ fetchImpl: platformFetch.fetch }),
  });
  const moduleSync = {
    sync: singleFlight(() => treeGuard.exclusive(() => moduleSyncService.sync())),
  };
  const sweep: RegistrySweep = substrate.createSweep({ luaRoot, hostFactory: luaHostFactory });
  // A fresh startup service per boot: in-memory persistence means every
  // boot sweeps (§9 SHA-gated caching resumes with the SQLite
  // module_state story) — and a manual re-sync after a tree swap gets a
  // fresh sweep instead of the memoized registry.
  // The registry boot service is behind the production door (its module
  // transitively imports the shim installer): constructed lazily inside
  // bootRegistry() so a substituted substrate never evaluates it.
  let registry: StartupRegistryServiceLike | undefined;
  const catalogSync = new CatalogSync({
    dataDir: config.dataDir,
    ...(config.dbUrl !== undefined ? { dbUrl: config.dbUrl } : {}),
    ...(config.dbApiBase !== undefined ? { apiBase: config.dbApiBase } : {}),
    fetchImpl: platformFetch.fetch,
    // The update check re-verifies every catalog this instance holds —
    // bootstrap-installed AND user-installed ones (NEW-2).
    knownCatalogIds: (): readonly string[] => catalogIdsToRefresh(),
  });
  // INSTALLED ids only (story 43): a configured bootstrap id that is not
  // installed is no refresh target — "Sync all" and the update check
  // must not install a starter catalog on a data dir past its first run
  // (the first-run bootstrap installs its own list directly).
  const catalogIdsToRefresh = (): readonly string[] => catalogSync.installedIds();
  // NEW-4: tmp/ only holds in-flight archives — anything here now is
  // crash residue from a previous process.
  const tmpSwept = catalogSync.sweepTempDir();
  if (tmpSwept > 0) {
    log(`sync: removed ${String(tmpSwept)} catalog temp leftover(s) from a previous run`);
  }

  // ── registry state (empty until bootstrap's sweep lands) ───────────
  // A substrate that vouches for its own registry rows (the stub proof;
  // a future native-registry substrate) boots pre-seeded — no sweep.
  let moduleRows: readonly RegistrationRecord[] = [...(substrate.initialModules ?? [])];
  let booted = substrate.initialModules !== undefined;
  // [check-races] post-boot hooks (registered once the job service exists).
  const afterRegistryBoot: Array<() => void> = [];
  const bootRegistry = async (): Promise<{ source: string; modules: number; summary?: SweepOutcomeShape }> => {
    const { StartupRegistryService } = await import('../engine/index.js');
    const service = new StartupRegistryService(sweep, new InMemoryModuleRegistryPersistence());
    registry = service;
    const result = await treeGuard.exclusive(() => service.boot());
    moduleRows = result.modules;
    booted = true;
    for (const hook of afterRegistryBoot) {
      hook();
    }
    return {
      source: result.source,
      modules: result.modules.length,
      // SweepSummary counts are the fresh-sweep projection; cache boots
      // (SHA unchanged) get the coarse shape instead.
      ...(result.source === 'sweep'
        ? { summary: { treeSha: result.treeSha, modules: result.modules } }
        : {}),
    };
  };

  // ── §9/§10 settings + §5.11 browser sidecar profile ────────────────
  // Non-empty FMD_WEB_BROWSER_SIDECAR_URL = the compose `browser`
  // profile is active: wire the BypassExecutor adapter (bounded
  // concurrency 2, 60 s budget, health-gated), route the subprocess
  // stub to it, and flip the satisfied §5.10 known-broken flags in the
  // API projection. Without it the adapter is undefined and the denied
  // stub + known-broken flags stand.
  const browserProfileEnabled = config.browserSidecarUrl !== '';
  // [site-availability] LATE-BOUND joins: the store opens with app.db
  // further down, but the module service + the engine services are
  // constructed before it — until the store exists every site reads
  // `unknown` (the seeded, silent state) and the sink is a no-op.
  const lateAvailability: { store?: SqliteSiteAvailabilityStore } = {};
  const availabilityLookup = (id: string): SiteAvailabilityRecord =>
    lateAvailability.store === undefined ? UNKNOWN_AVAILABILITY : lateAvailability.store.read(id);
  let recordAvailability: AvailabilitySink = (): void => undefined;
  // [fuzzy-javelin-pearls] the preferred-sites allowlist opens with
  // app.db further down too — same late-bound posture: preferred:
  // false everywhere until the kv-backed service exists.
  const latePreferred: { service?: PreferredSitesService } = {};
  const preferredLookup = (id: string): boolean =>
    latePreferred.service === undefined ? false : latePreferred.service.includes(id);
  // Site-first browse join: /api/modules catalogInstalled is read LIVE
  // from the CatalogStore receipts — a finished provision flips the
  // chip on the next modules read, no cache invalidation needed.
  const moduleService = new RefreshableModuleService(
    [...moduleRows],
    browserProfileEnabled,
    // catalogInstalled join: the InMemoryModuleService constructor wraps
    // this with the non-32-hex id guard (single source, services.ts).
    (id: string): boolean => catalogSync.store.getMeta(id) !== undefined,
    // availability join (dead-site discovery): read LIVE so an
    // opportunistic write or a manual Check shows on the next read.
    availabilityLookup,
    // preferred-sites join ([fuzzy-javelin-pearls]): LATE-BOUND like
    // availability — the allowlist service opens with app.db further
    // down; until then every site reads preferred: false.
    preferredLookup,
  );
  const bypass = browserProfileEnabled
    ? new FlareSolverrBypassExecutor({ baseUrl: config.browserSidecarUrl, allowedHosts: config.httpAllowedHosts })
    : undefined;
  const settings = new InMemorySettingsService(moduleService, config.browserSidecarUrl);
  platformProxy.of = (): ProxyConfig | undefined => {
    const global = settings.get().proxy;
    return global.type === ''
      ? undefined
      : normalizeProxyConfig(global.type, global.host, global.port, global.user, global.pass);
  };
  const proxyFor = (moduleId: string): ProxyConfig | undefined => {
    const effective = settings.effectiveProxy(moduleId);
    return effective === undefined
      ? undefined
      : normalizeProxyConfig(effective.type, effective.host, effective.port, effective.user, effective.pass);
  };
  // Outbound policy for the async (non-engine) site hops — page images
  // and covers: the same allow-list as module HTTP plus the module's
  // effective proxy, fail closed (outbound-policy.ts). Engine HTTP gets
  // the proxy through proxyFor → installShims, pinned on the transport.
  const outboundPolicies = new OutboundPolicies({ allowedHosts: config.httpAllowedHosts, proxyFor });
  // The operator's stored module options reach MODULE.GetOption on every
  // engine path (info, live-scrape walk, download, login) — FMD2 reads
  // the user's current value, not the AddOption* default.
  const optionValuesFor = (moduleId: string): Readonly<Record<string, OptionValueT>> =>
    moduleService.settingsState.options(moduleId);

  const info = substrate.createInfoService({
    luaRoot,
    hostFactory: luaHostFactory,
    modules: (): readonly RegistrationRecord[] => moduleRows,
    transport,
    egress,
    moduleState,
    // §4/§5.6: the run's shared expression-failure deduper (max 1 WARN
    // per module+expression-template per run) + the structured-log tee
    // (module print routing + swallow WARNs land as JSON lines).
    swallowDeduper: logger.expressionDedup,
    logSink: (record): void => {
      const scoped = logger.forModule(record.moduleId === '' ? '(host)' : record.moduleId);
      if (record.level === 'warn') {
        scoped.warn(record.message, { event: 'engine_log' });
      } else if (record.level === 'error') {
        scoped.error(record.message, { event: 'engine_log' });
      } else {
        scoped.info(record.message, { event: 'engine_log' });
      }
    },
    proxyFor,
    optionValuesFor,
    // [site-availability] opportunistic writes ride the GetInfo path
    // (browse info, favorites checks, transfer previews).
    availabilitySink: (moduleId, outcome): void => recordAvailability(moduleId, outcome),
    ...(bypass !== undefined ? { bypass } : {}),
  });
  // P2-2: a placeholder 'N/A' title falls back to the installed
  // catalog's row for the link (FMD2 seeds the title from the list row,
  // uGetMangaInfosThread.pas:71-77) — /api/info, Follow and job titles.
  // Story 61: every GetInfo cover url is admitted by the cover proxy
  // even off the module's RootURL domain (MangaPill's image CDN).
  const coverVouchers = new CoverVouchers();
  const infoService: InfoService = withCatalogTitleFallback({
    getInfo: async (moduleId: string, url: string): Promise<NormalizedInfo> => {
      if (!booted) {
        throw new ApiError(
          503,
          'upstream_error',
          config.bootstrapDisabled
            ? 'module registry not provisioned (FMD_BOOTSTRAP_DISABLE=1) — run POST /api/sync/modules'
            : `${bootstrapWaitText} (registry not ready)`,
        );
      }
      const result = await info.getInfo(moduleId, url);
      coverVouchers.vouch(moduleId, result.coverLink);
      return result;
    },
  }, catalogSync.store);

  // ── §6.8 live-scrape fallback (browse without an FMD2-DB catalog) ──
  // The walker drives the real module directory events (§5.2) through
  // one engine per walk; every scrape acquires an UPDATE-lane slot
  // (never a download slot) and every page fetch passes the per-host
  // connection gate. Catalog arrival invalidates the cache and the
  // API's catalog-first lookup order flips the module back.
  const liveScrapeGate = new UpdateLaneScrapeGate(config.liveScrapeConcurrency);
  const liveScrapeWalker = substrate.createDirectoryWalker({
    luaRoot,
    hostFactory: luaHostFactory,
    modules: (): readonly RegistrationRecord[] => moduleRows,
    transport,
    egress,
    moduleState,
    hostGate: new SyncHostGate({ limit: config.liveScrapeHostLimit }),
    // [site-availability] the browse fallback walk feeds the record —
    // a dead mirror fails the walk with its transport error classified.
    availabilitySink: (moduleId, outcome): void => recordAvailability(moduleId, outcome),
    swallowDeduper: logger.expressionDedup,
    logSink: (record): void => {
      const scoped = logger.forModule(record.moduleId === '' ? '(host)' : record.moduleId);
      if (record.level === 'warn') {
        scoped.warn(record.message, { event: 'engine_log' });
      } else if (record.level === 'error') {
        scoped.error(record.message, { event: 'engine_log' });
      } else {
        scoped.info(record.message, { event: 'engine_log' });
      }
    },
    proxyFor,
    optionValuesFor,
    ...(bypass !== undefined ? { bypass } : {}),
  });
  const catalogFallback = new LiveScrapeCatalogStore({
    walk: liveScrapeWalker,
    modules: (): readonly RegistrationRecord[] => moduleRows,
    laneGate: liveScrapeGate,
    ttlMs: config.liveScrapeTtlMs,
  });

  // ── job queue + download lane (§4/§7.1, SQLite) ────────────────────
  // app.db holds BOTH the §9 `job` table (queue) and the library
  // tables (§7.1) — one writer connection each, WAL discipline from
  // openQueueDb. The PublishingJobQueue wrapper mirrors every mutation
  // into the §10 WS hub; RuntimeJobService layers the §10 idempotency
  // semantics (terminal re-enqueue chains) over the raw queue.
  const active = new ActiveDownloadRegistry();
  const wsHub = new WsHub();
  // The db opens BEFORE the D20 bootstrap creates its subdirs — make
  // sure the data dir exists (§4: writer connections create the file).
  mkdirSync(config.dataDir, { recursive: true });
  const db = openQueueDb(join(config.dataDir, 'app.db'));
  ensureJobSchema(db);
  const sqliteQueue = new SqliteJobQueue({
    file: join(config.dataDir, 'app.db'),
    recoverOnOpen: true,
    // [parity-sweep] M2: live retention window (0 days = keep forever).
    retentionMs: (): number => settings.retentionSettings().days * 86_400_000,
  });
  // [error-mapping] the WS frame carries the same registry display name
  // the REST rows do (a patch must not drop it) — O(1) map lookup only.
  const publishJobFrame = jobFramePublisher(wsHub, moduleService);
  // [headless-events] terminal failures → structured log + coalesced
  // job.failed; bound below once the notifier exists (no job can
  // fail before the lane starts, which is after the binding).
  const lateJobFailed: { sink: (job: QueueJob) => void } = { sink: (): void => undefined };
  // [library-staging] the running server's work-dir sweep: a row that is
  // deleted or pruned by retention no longer pins its work dir until the
  // next restart (validated NEW-3 re-check, story 57).
  const workDirSweeper = new WorkDirSweeper({
    dataDir: config.dataDir,
    rows: (): QueueJob[] => sqliteQueue.list({ lane: 'download', limit: Number.MAX_SAFE_INTEGER }),
    leases: workDirLeases,
    log: (message): void => {
      logger.info(message, { event: 'library_staging_sweep' });
    },
  });
  const publishingQueue = new PublishingJobQueue(
    sqliteQueue,
    (job): void => {
      // [job-lifecycle] The WS mirror must never fail a queue mutation:
      // the drain closes the hub BEFORE the lane settles (runtime-entry),
      // and a throw here used to fail the in-flight download with "hub is
      // closed" (operator F6). A closed hub means no live clients — the
      // snapshot is dropped; reconnecting clients backfill from the
      // durable rows.
      try {
        publishJobFrame(job);
      } catch {
        // hub closed (shutdown) — nothing to fan out to
      }
    },
    (removedJobIds): void => {
      // Rows left (delete, retention prune): their work dirs may be spent.
      workDirSweeper.schedule();
      // [ws-convergence] removals invalidate (same never-throw rule).
      try {
        wsHub.invalidate(removedJobIds);
      } catch {
        // hub closed (shutdown) — nothing to fan out to
      }
    },
    (job): void => {
      lateJobFailed.sink(job);
    },
  );
  // §4 job counters: the instrumented wrapper sits OUTSIDE the WS
  // publisher so every mutation (WS-mirrored or not) feeds the series,
  // and the depth/state gauges snapshot the LIVE queue at scrape.
  const queue = new InstrumentedJobQueue(publishingQueue, metrics);
  const libraryRoot = join(config.dataDir, 'library');
  const libraryStore = new SqliteLibraryStore({
    db,
    libraryRoot,
    stagingRoot: finalizeStagingRoot(config.dataDir),
  });
  // [portable-data-dir] the store's open converted the ledger to
  // root-relative paths (a restored copy at a new path re-anchors).
  const pathMigration = libraryStore.pathMigration;
  if (
    pathMigration !== undefined &&
    (pathMigration.converted > 0 ||
      pathMigration.journalConverted > 0 ||
      pathMigration.unconfirmed > 0 ||
      pathMigration.ambiguous > 0)
  ) {
    logger.info(
      `[library-paths] converted=${String(pathMigration.converted)} journal=${String(pathMigration.journalConverted)} ` +
        `leftAbsolute=${String(pathMigration.leftAbsolute)} unconfirmed=${String(pathMigration.unconfirmed)} ` +
        `ambiguous=${String(pathMigration.ambiguous)} conflicts=${String(pathMigration.conflicts)}` +
        (pathMigration.relocatedFrom !== undefined ? ` relocatedFrom=${pathMigration.relocatedFrom.join(',')}` : ''),
      { event: 'library_path_migration' },
    );
  }
  // [fuzzy-javelin-pearls] the preferred-sites allowlist: ONE global
  // user-ordered list persisted in the app_settings kv row
  // `search.preferredSites` (order-preserving JSON — the canonical
  // order, D1 §3). Registry validation rides the module service; the
  // /api/modules `preferred` join goes live from here on.
  const preferredSites = new SqlitePreferredSitesService(libraryStore);
  latePreferred.service = preferredSites;
  // [library-layout] one-time idempotent migration onto the flat
  // `<manga>/<file>` convention (module trees → series folders,
  // duplicate suffix per rule 2). Runs at startup post-upgrade; a
  // migrated tree re-runs as a no-op (old-layout detection only).
  migrateLibraryLayout({
    store: libraryStore,
    root: libraryRoot,
    log: (message): void => {
      logger.info(message, { event: 'library_layout_migration' });
    },
  });
  // [library-integrity] boot recovery BEFORE the lane starts: finalize
  // stages a dead process left (outside the library), work dirs no job
  // row can resume from, legacy downloads/ work dirs and the `.tmp-`
  // litter older finalizers left inside series folders (validated
  // F4/F5/NEW-2). Rows from every state but done keep their work dir.
  recoverLibraryStaging({
    dataDir: config.dataDir,
    libraryRoot,
    keepWorkKeys: liveWorkKeys(sqliteQueue.list({ lane: 'download', limit: Number.MAX_SAFE_INTEGER })),
    log: (message): void => {
      logger.info(message, { event: 'library_staging_recovery' });
    },
  });
  // [file-state] the download-route path resolver carries the realpath
  // clamp (out-of-root recorded paths 403, dotfiles never served); the
  // file-state service owns lazy verify, per-title listings, rescan.
  const libraryService = new SqliteLibraryService(libraryStore, libraryRoot);
  const libraryFileState = new SqliteLibraryFileStateService({ store: libraryStore, root: libraryRoot });
  // ── [site-availability] the persisted record + the Check probe ────
  // app.db table `site_availability` (one row per module, seeded
  // absent = unknown). The probe rides the engine worker thread when
  // the substrate is offloaded (a dead origin's 15 s hop never touches
  // the main loop); an injected substrate (tests) probes in-process
  // over the SAME §5.4 pipeline + transport. Classification stays in
  // the service — one seam for manual and opportunistic writes alike.
  const availabilityStoreHandle = new SqliteSiteAvailabilityStore(db);
  lateAvailability.store = availabilityStoreHandle;
  // ── [inbox] the Home feed's persisted truth (D1 §2 INBOX) ──────────
  // app.db table `inbox_event` — ONE row per detected new chapter
  // (`seen_at` NULL = the feed, a stamp = the archive). Written by the
  // check engine's ONE detection path (the favoritesEngine dep below),
  // read by GET /api/inbox. The rolling 30-day archive window rides
  // the archive query (a GET never mutates); the physical purge is
  // the SAME hourly-housekeeping posture as the job retention sweep
  // — unref'd interval + one pass at boot, never a read side effect.
  const inboxService = new SqliteInboxService(db);
  const inboxPurgeInterval = setInterval((): void => {
    try {
      inboxService.purge(Date.now());
    } catch {
      // db closing/closed — the drain path owns shutdown
    }
  }, 60 * 60 * 1000);
  inboxPurgeInterval.unref?.();
  try {
    inboxService.purge(Date.now());
  } catch {
    // first purge best-effort (schema just ensured — belt and braces)
  }
  const probeSite: (moduleId: string) => Promise<RootUrlProbeOutcome> =
    engineThread === undefined
      ? (moduleId: string): Promise<RootUrlProbeOutcome> => {
          const moduleProxy = proxyFor(moduleId);
          return Promise.resolve(
            runRootUrlProbe({
              transport,
              egress,
              modules: moduleRows,
              moduleId,
              ...(moduleProxy !== undefined ? { proxy: moduleProxy } : {}),
            }),
          );
        }
      : (moduleId: string): Promise<RootUrlProbeOutcome> => {
          const moduleProxy = proxyFor(moduleId);
          return probeOnEngineThread(
            engineThread,
            {
              luaRoot,
              modules: moduleRows,
              allowedHosts: engineThread.options.allowedHosts,
              egressAllow: engineThread.options.egressAllow,
              ...(engineThread.options.ca !== undefined ? { ca: engineThread.options.ca } : {}),
              ...(engineThread.options.tlsVerify !== undefined
                ? { tlsVerify: engineThread.options.tlsVerify }
                : {}),
              ...(moduleProxy !== undefined ? { proxy: moduleProxy ?? null } : {}),
            },
            moduleId,
          );
        };
  const siteAvailability = new SqliteSiteAvailabilityService(availabilityStoreHandle, probeSite);
  recordAvailability = (moduleId, outcome): void => {
    try {
      siteAvailability.record(moduleId, outcome);
    } catch {
      // fire-and-forget by contract — never take a traffic path down
    }
  };
  // Downloads parity: the delete(+data) seam — RuntimeJobService hands
  // the recorded artifact path to the store's file+row remover.
  const jobs: JobService = new RuntimeJobService(
    queue,
    (jobId): boolean => active.cancel(jobId),
    (path) => libraryStore.deleteLibraryFileByPath(path),
    // NORTHSTAR §3 "no re-downloads": a FINISHED chapter (its library
    // file on record; the service adds the retained done row) gates every
    // non-explicit enqueue. Not the downloaded_chapters ledger — FMD2
    // writes it at enqueue (frmMain.pas:2782), so it means "requested".
    (moduleId, mangaUrl, chapterLink, sinceMs): boolean =>
      libraryStore.hasLibraryFileForChapter(moduleId, mangaUrl, chapterLink, sinceMs),
    // A retried/resumed auto-download re-reads its favorite's save-to.
    (mangaKey): { readonly saveTo?: string } | undefined => {
      const favorite = libraryStore.getFavorite(mangaKey);
      if (favorite === undefined) {
        return undefined;
      }
      return favorite.saveTo !== undefined ? { saveTo: favorite.saveTo } : {};
    },
  );

  // ── [parity-sweep] settings seeds + live sinks (app_settings kv) ──
  // Read BEFORE the lane starts: parallelChapters is fixed at
  // LaneRunner start (M10 restart-to-apply note); everything else is
  // read per-job/per-sweep. Precedence (M4): FMD_NORMALIZE_PATHS env >
  // setting > windows-parity default.
  const envNormalize: FileNamePolicyMode | undefined =
    process.env['FMD_NORMALIZE_PATHS'] === '1' ? 'linux-normalized' : undefined;
  const readParitySweepSeeds = (): {
    performance: PerformanceSettingsT;
    retention: RetentionSettingsT;
    filenamePolicy: FilenamePolicySettingsT;
    diagnostics: DiagnosticsSettingsT;
    output: OutputDefaultsT;
  } => {
    const defaults = settings;
    const perf = readJsonSetting(libraryStore, 'performance.lanes');
    const ret = readJsonSetting(libraryStore, 'retention.jobs');
    const fp = readJsonSetting(libraryStore, 'filenamePolicy.d5');
    const diag = readJsonSetting(libraryStore, 'diagnostics.log');
    const out = readJsonSetting(libraryStore, 'output.defaults');
    return {
      performance: { ...defaults.performanceSettings(), ...(isObject(perf) ? coercePerformance(perf) : {}) },
      retention: { ...defaults.retentionSettings(), ...(isObject(ret) ? coerceRetention(ret) : {}) },
      filenamePolicy: { ...defaults.filenamePolicySettings(), ...(isObject(fp) ? coerceFilenamePolicy(fp) : {}) },
      diagnostics: { ...defaults.diagnosticsSettings(), ...(isObject(diag) ? coerceDiagnostics(diag) : {}) },
      output: { ...defaults.outputDefaults(), ...(isObject(out) ? coerceOutput(out) : {}) },
    };
  };
  const paritySeeds = readParitySweepSeeds();
  settings.setParitySweepSettingsLive(paritySeeds, {
    onPerformance: (next): void => {
      libraryStore.setSetting('performance.lanes', JSON.stringify(next));
      // M10: the HTTP pipeline default applies to NEW pipelines (per-run
      // module state) — live enough for new requests.
      setDefaultRequestTimeoutMs(next.requestTimeoutSeconds * 1000);
    },
    onRetention: (next): void => {
      libraryStore.setSetting('retention.jobs', JSON.stringify(next));
    },
    onFilenamePolicy: (next): void => {
      libraryStore.setSetting('filenamePolicy.d5', JSON.stringify(next));
    },
    onDiagnostics: (next): void => {
      libraryStore.setSetting('diagnostics.log', JSON.stringify(next));
      logger.applyDiagnostics(next);
    },
    // F3: the output defaults were seeded from this row but never
    // written — every PUT (and the FMD2 import) now lands here.
    onOutput: (next): void => {
      libraryStore.setSetting('output.defaults', JSON.stringify(next));
    },
  });
  // Boot-time apply (seeds): pipeline default timeout + log filter.
  setDefaultRequestTimeoutMs(paritySeeds.performance.requestTimeoutSeconds * 1000);
  logger.applyDiagnostics(paritySeeds.diagnostics);

  // ── [settings-persistence] global proxy + per-module settings ─────
  // operator.validated F3/NEW-1/NEW-2: the global proxy (`proxy.global`)
  // and the per-module enable flag / option values / proxy override
  // (`modules.settings`, one JSON map keyed by module id) persist like
  // the webhook group: seed here, write back on every PUT. The proxy
  // passwords and the module `cookies` string are sealed at rest (story
  // 49, settings-secrets.ts: FMD_WEB_SECRET, else <dataDir>/secret.key)
  // and opened here at boot; legacy plaintext is sealed in place. The PUT
  // module `cookies` string is NOT seeded into the §5.3 engine jar — that
  // jar is the engine module state's and stays unpersisted (its app.db
  // adapter is a separate story). The seeded values reach the HTTP path
  // through the unchanged settings.effectiveProxy(moduleId) merge point
  // (override → global → none) read by proxyFor above.
  // Story 49 review: (1) a boot that sealed legacy PLAINTEXT scrubs the
  // old bytes from app.db + WAL (secure_delete for the migration writes,
  // then VACUUM + wal_checkpoint(TRUNCATE)); a `secrets.scrubPending`
  // marker written BEFORE the first migrated row makes it crash-safe and
  // once-only. (2) Settings envelopes use their own HKDF purpose + AAD;
  // the shared accounts derivation of the pre-review head is accepted
  // only until `secrets.settingsFormat` is recorded. (3) A field no key
  // opens keeps its original envelope through every save that keeps the
  // stored secret (see InMemorySettingsService / ModuleSettingsState).
  const SECRETS_FORMAT_KEY = 'secrets.settingsFormat';
  const SECRETS_FORMAT = '2';
  const SECRETS_SCRUB_KEY = 'secrets.scrubPending';
  const secureDeleteBefore = db.pragma('secure_delete', { simple: true }) as number;
  db.pragma('secure_delete = ON');
  const settingsSecrets = new SettingsSecrets({
    dataDir: config.dataDir,
    envSecret: (): string | undefined => process.env['FMD_WEB_SECRET'],
    acceptSharedAccountKey: libraryStore.getSetting(SECRETS_FORMAT_KEY) !== SECRETS_FORMAT,
  });
  const preservedEnvelopes = new Map<string, string>();
  const fieldId = (key: string, path: SecretFieldPath): string => [key, ...path].join('\0');
  const readSealedSetting = (
    key: string,
    pathsOf: (row: Record<string, unknown>) => readonly SecretFieldPath[],
  ): { row: unknown; unreadable: readonly SecretFieldPath[] } => {
    const raw = readJsonSetting(libraryStore, key);
    if (!isObject(raw)) {
      return { row: raw, unreadable: [] };
    }
    const opened = openSecretFields(raw, key, pathsOf(raw), settingsSecrets);
    for (const field of opened.unreadable) {
      preservedEnvelopes.set(fieldId(key, field.path), field.envelope);
    }
    if (opened.unreadable.length > 0) {
      const fields = opened.unreadable.map((field): string => field.path.join('.'));
      logger.warn(
        `settings: ${key} has sealed secret(s) no key opens (${fields.join(', ')}) — wrong or rotated ` +
          `FMD_WEB_SECRET, or ${SETTINGS_KEY_FILE} missing or malformed in the data dir; the app runs without them, ` +
          'saves keep the sealed value, restore the key or enter a new value in Settings',
        { event: 'settings_secret_unreadable', key, fields },
      );
    }
    if (opened.sealError !== undefined) {
      logger.warn(`settings: ${key} legacy plaintext secret(s) left unsealed: ${opened.sealError}`, {
        event: 'settings_secret_seal_failed',
        key,
      });
    } else if (opened.migrated !== undefined) {
      if (opened.hadPlaintext && libraryStore.getSetting(SECRETS_SCRUB_KEY) === undefined) {
        libraryStore.setSetting(SECRETS_SCRUB_KEY, '1');
      }
      libraryStore.setSetting(key, JSON.stringify(opened.migrated));
      log(`settings: ${key} secret(s) sealed at rest (${settingsSecrets.activeSource() === 'env' ? 'FMD_WEB_SECRET' : SETTINGS_KEY_FILE})`);
    }
    return { row: opened.row, unreadable: opened.unreadable.map((field): SecretFieldPath => field.path) };
  };
  const writeSealedSetting = (
    key: string,
    value: object,
    pathsOf: (row: Record<string, unknown>) => readonly SecretFieldPath[],
    stillUnreadable: (path: SecretFieldPath) => boolean,
  ): void => {
    let sealed: unknown;
    try {
      sealed = sealSecretFields(value, key, pathsOf(value as Record<string, unknown>), settingsSecrets, (path) =>
        stillUnreadable(path) ? preservedEnvelopes.get(fieldId(key, path)) : undefined,
      );
    } catch (err: unknown) {
      if (err instanceof SecretBoxError) {
        throw new ApiError(500, 'internal_error', `cannot seal the ${key} secret(s) at rest: ${err.message}`);
      }
      throw err;
    }
    libraryStore.setSetting(key, JSON.stringify(sealed));
  };
  const proxySeed = readSealedSetting('proxy.global', PROXY_SECRET_PATHS);
  const proxySeedRaw = proxySeed.row;
  settings.setProxyLive(
    { ...settings.get().proxy, ...(isObject(proxySeedRaw) ? coerceProxy(proxySeedRaw) : {}) },
    (next): void => {
      writeSealedSetting('proxy.global', next, PROXY_SECRET_PATHS, (): boolean => settings.sealedUnreadable().proxy);
    },
  );
  if (proxySeed.unreadable.length > 0) {
    settings.markSealedUnreadable('proxy');
  }
  const moduleSettingsSeed = readSealedSetting('modules.settings', moduleSettingsSecretPaths);
  const moduleSettingsSeedRaw = moduleSettingsSeed.row;
  moduleService.settingsState.bind(
    isObject(moduleSettingsSeedRaw) ? coerceModuleSettings(moduleSettingsSeedRaw) : {},
    (all): void => {
      writeSealedSetting('modules.settings', all, moduleSettingsSecretPaths, (path): boolean => {
        const [id, field] = path;
        return (
          id !== undefined &&
          (field === 'proxy' || field === 'cookies') &&
          moduleService.settingsState.unreadable(id, field)
        );
      });
    },
  );
  for (const [id, field] of moduleSettingsSeed.unreadable) {
    if (id !== undefined && (field === 'proxy' || field === 'cookies')) {
      moduleService.settingsState.markUnreadable(id, field);
    }
  }

  // ── R4 single app-wide API token (env pin > settings store) ──────
  // Precedence: a non-empty FMD_WEB_API_TOKEN pin OVERRIDES the stored
  // app_settings `api.token` row (headless/compose deployments keep
  // the secret out of the settings store; the UI shows 'Managed via
  // environment' and regenerate refuses). First-run generation is
  // UNCONDITIONAL (no pin, nothing stored): the token is an *arr-style
  // API key — the app's ONLY credential since the optional-password
  // mode was removed (owner decision 2026-11; reverse-proxy deployments
  // front the UI with authelia/authentik/PocketID). The API is open to
  // the browser SPA and the token is accepted wherever presented. The
  // effective provider reads the settings store LIVE, so UI
  // regeneration applies to the very next request (old key rejected
  // immediately) and env precedence holds per-request.
  const storedApiTokenRaw = libraryStore.getSetting('api.token');
  const storedApiToken: string | null =
    typeof storedApiTokenRaw === 'string' && /^[0-9a-f]{64}$/.test(storedApiTokenRaw)
      ? storedApiTokenRaw
      : null;
  const apiTokenBootstrap = resolveApiTokenBootstrap({
    envPin: config.apiTokenEnv,
    stored: storedApiToken,
  });
  settings.bindApiTokenPersistence(apiTokenBootstrap.store, (token: string): void => {
    libraryStore.setSetting('api.token', token);
  });
  if (apiTokenBootstrap.store !== null && storedApiToken === null) {
    libraryStore.setSetting('api.token', apiTokenBootstrap.store);
  }
  const effectiveApiToken = (): string | undefined =>
    config.apiTokenEnv ?? (settings.getApiToken() ?? undefined);
  if (apiTokenBootstrap.generated) {
    log('auth: api token generated on first run — copy it from Settings → API');
  }

  // ── R4 auth service (the single API token — no gate to register) ─
  const authService = new AuthService({
    apiToken: effectiveApiToken,
    ...(config.apiTokenEnv !== undefined ? { apiTokenEnvPinned: true } : {}),
  });
  log(
    `auth: api key only (api token ${authService.tokenActive ? 'on' : 'off'}` +
      `${authService.tokenEnvManaged ? ', env-pinned' : ''}; no user auth — the required reverse proxy owns it, docs/REVERSE-PROXY.md)`,
  );

  // [parity-sweep] M2: the periodic retention sweep (hourly; §9 said
  // "prunes after 30d" but nothing scheduled it — the sweep IS the
  // honored-in-behavior half of the retention setting).
  const retentionSweepInterval = setInterval((): void => {
    try {
      queue.pruneRetention();
    } catch {
      // queue closing/closed — the drain path owns shutdown
    }
  }, 60 * 60 * 1000);
  retentionSweepInterval.unref?.();
  try {
    queue.pruneRetention();
  } catch {
    // first sweep best-effort
  }

  // ── [pipe-health] per-host pacing (DESIGN-NORTHSTAR §2 PIPE) ──────
  // ONE shared token-bucket pacer maps module → RootURL host (the
  // cover-proxy RootURL-reading knowledge) and spaces the favorites
  // checks AND the download jobs so concurrent work on one site never
  // bursts (different hosts proceed in parallel — one bucket per
  // host). Conservative fixed defaults, no user knobs in v1; unknown
  // modules are never gated (registry lag cannot stall the pipe).
  const hostPacer = new ModuleHostPacer({
    rootUrlOf: (moduleId): string | undefined =>
      moduleRows.find((module): boolean => module.id === moduleId)?.rootURL,
  });

  // ── the ONE outbound webhook (D1 §3: at most one, zero adapters) ──
  // app_settings `webhook.config` seeds the in-memory settings group;
  // every PUT writes back. The notifier reads the LIVE config per
  // event (a PUT applies to the very next delivery), signs with the
  // configured secret (HMAC-SHA256 over the exact body) and delivers
  // fire-and-forget with the 2-retries-then-drop budget. Failures
  // coalesce per site in 15-minute windows (SiteFailureCoalescer) and
  // sweeps summarize (SweepAccumulator) — both feed the notifier's
  // digest event classes; chapter.downloaded fires individually from
  // the download lane's finalize.
  const webhookSettingsSeed = readSealedSetting('webhook.config', WEBHOOK_SECRET_PATHS);
  const webhookSettingsSeedRaw = webhookSettingsSeed.row;
  settings.setWebhookSettingsLive(
    isObject(webhookSettingsSeedRaw)
      ? coerceWebhook(webhookSettingsSeedRaw)
      : { url: '', secret: '', events: { ...DEFAULT_WEBHOOK_EVENT_TOGGLES } },
    (next): void => {
      writeSealedSetting('webhook.config', next, WEBHOOK_SECRET_PATHS, (): boolean => settings.sealedUnreadable().webhook);
    },
  );
  if (webhookSettingsSeed.unreadable.length > 0) {
    settings.markSealedUnreadable('webhook');
  }
  // Every settings row is now in the current format: retire the
  // shared-accounts-key fallback for good.
  libraryStore.setSetting(SECRETS_FORMAT_KEY, SECRETS_FORMAT);
  if (libraryStore.getSetting(SECRETS_SCRUB_KEY) !== undefined) {
    const scrubbed = scrubPlaintextRemnants(db, (): void => {
      db.prepare('DELETE FROM app_settings WHERE key = ?').run(SECRETS_SCRUB_KEY);
    }, (message): void => {
      logger.warn(`settings: scrubbing the pre-seal plaintext from app.db failed (retried next boot): ${message}`, {
        event: 'settings_secret_scrub_failed',
      });
    });
    if (scrubbed) {
      log('settings: pre-seal plaintext scrubbed from app.db (VACUUM + WAL truncate)');
    }
  }
  db.pragma(`secure_delete = ${String(secureDeleteBefore)}`);
  const webhookNotifier = new WebhookNotifier({
    settings: (): WebhookSettingsT => settings.getWebhookSettings(),
    // Deliveries ride the operator's GLOBAL proxy (v0.5 known issue:
    // they went direct while every site hop honoured it).
    post: proxiedWebhookPost(platformFetch.fetch),
    onDrop: (line): void => {
      logger.warn(
        `webhook: dropped ${line.event} after ${String(line.attempts)} attempt(s): ${line.error}`,
        { event: 'webhook_drop', webhookEvent: line.event, attempts: line.attempts },
      );
    },
    // [proxy-blame] the parked queue survives a restart: app_settings
    // `webhook.parked` (whole queue, ≤ PARKED_MAX events, ≤ 24 h each),
    // redelivered at most once (delivery.ts).
    parkedStore: settingsParkedStore(libraryStore),
    // [proxy-blame] (lens L-05) a delivery that failed on the proxy waits
    // for it instead of being dropped.
    onPark: (line): void => {
      logger.warn(
        `webhook: ${line.event} held until the proxy answers (${String(line.parked)} waiting): ${line.error}`,
        { event: 'webhook_parked', webhookEvent: line.event, parked: line.parked },
      );
    },
  });
  // ── first-run onboarding flag ([salted-pintail-shines]) ───────────
  // app_settings `onboarding.completed` (a JSON boolean) seeds the
  // one-way completion flag; every PUT /api/settings/onboarding writes
  // it back. The seed does NOT fire the sink (the row already
  // reflects persisted state) — the webhook posture.
  settings.setOnboardingLive(
    readJsonSetting(libraryStore, 'onboarding.completed') === true,
    (): void => {
      libraryStore.setSetting('onboarding.completed', JSON.stringify(true));
    },
  );
  const failureCoalescer = new SiteFailureCoalescer({
    onDigest: (entry): void => {
      webhookNotifier.emit('failure.digest', entry);
    },
    // Story 72: an open window survives a restart like job.failed's —
    // restored and re-armed for its remaining time, delivered once.
    persist: settingsFailureWindowStore(libraryStore),
  });
  // Story 72: a stalled scheduler or an unreadable database reaches a
  // webhook-only operator — one health.degraded + one health.recovered
  // per episode. Open episodes live in a data-dir file, NOT in app.db:
  // the database may be what failed, and the restart after its repair
  // must still send the one health.recovered.
  const healthAlerts = new HealthAlerts({
    emit: (event, data): void => {
      webhookNotifier.emit(event, data);
    },
    persist: fileHealthEpisodeStore(config.dataDir),
  });
  const sweepTally = new SweepAccumulator();
  // ── [headless-events] chapter.new + job.failed (story 23) ─────────
  // The same payload goes to the ONE webhook (toggle-gated in the
  // notifier) and to the WS stream as a `notice` frame. job.failed
  // coalesces per site in the failure.digest window; every terminal
  // failure also logs one structured `job_failed` line with its cause.
  const headlessNotices = new HeadlessNotices({
    emit: (event, data): void => {
      webhookNotifier.emit(event, data);
    },
    publish: (notice): void => {
      wsHub.publishNotice(notice);
    },
    log: (moduleId, message, fields): void => {
      logger.forModule(moduleId).warn(message, fields);
    },
    siteName: (moduleId): string | undefined => moduleService.siteName(moduleId),
    // Open windows survive a restart (operator dry run P2-1): restored
    // and re-armed for their remaining time here, at construction.
    persist: settingsWindowStore(libraryStore),
  });
  lateJobFailed.sink = (job): void => {
    headlessNotices.jobFailed(job);
  };

  const lane = startDownloadLane(queue, {
    wsHub,
    onRowGone: (): void => {
      workDirSweeper.schedule();
    },
    ...(config.downloadStallTimeoutMs !== undefined ? { stallTimeoutMs: config.downloadStallTimeoutMs } : {}),
    library: libraryStore,
    dataDir: config.dataDir,
    // [pipe-health] the download lane consults the shared pacer.
    pacer: hostPacer,
    // The substrate's download-hooks factory (stub proof substitutes
    // scripted hooks; default = the wasmoon-backed EngineDownloadHooks).
    createHooks: (moduleId, engineOptions): Promise<import('../engine/facade.js').ModuleDownloadHooks> =>
      substrate.createDownloadHooks(moduleId, engineOptions),
    engine: {
      luaRoot,
      hostFactory: luaHostFactory,
      modules: (): readonly RegistrationRecord[] => moduleRows,
      transport,
      egress,
      moduleState,
      proxyFor,
      optionValuesFor,
      // [site-availability] download dispatches feed the record too —
      // a dead site's chapter run is the loudest traffic signal there is.
      availabilitySink: (moduleId, outcome): void => recordAvailability(moduleId, outcome),
      ...(bypass !== undefined ? { bypass } : {}),
      swallowDeduper: logger.expressionDedup,
      logSink: (record): void => {
        const scoped = logger.forModule(record.moduleId === '' ? '(host)' : record.moduleId);
        if (record.level === 'warn') {
          scoped.warn(record.message, { event: 'engine_log' });
        } else if (record.level === 'error') {
          scoped.error(record.message, { event: 'engine_log' });
        } else {
          scoped.info(record.message, { event: 'engine_log' });
        }
      },
    },
    active,
    // Page images ride the module's outbound policy (operator review
    // NEW-3: they used to go out on Node's global fetch — no proxy, no
    // allow-list).
    outbound: (moduleId) => outboundPolicies.forModule(moduleId),
    // Output defaults (FMD2 Save-to parity): read per-job so a
    // PUT /api/settings/output change applies to NEW jobs only.
    outputDefaults: (): OutputDefaultsT => settings.outputDefaults(),
    // [parity-sweep] M10: per-job Performance knobs + lane slot count
    // (slots are fixed at this start — restart to apply changes).
    performance: (): PerformanceSettingsT => settings.performanceSettings(),
    parallelChapters: settings.performanceSettings().parallelChapters,
    // [parity-sweep] M4: env > setting > parity default, resolved here.
    fileNamePolicy: (): FileNamePolicyMode | undefined =>
      envNormalize ?? (settings.filenamePolicySettings().normalizePaths ? 'linux-normalized' : 'windows-parity'),
    // Outbound webhook (D1 §3 pipeline): the individual
    // chapter.downloaded event — one per finalized chapter.
    onChapterDownloaded: (chapter): void => {
      webhookNotifier.emit('chapter.downloaded', chapter);
    },
    log,
  }, {
    // [check-races] F10 lane boot gate: no claim before the registry is
    // booted — queued jobs wait out the D20 bootstrap instead of failing
    // terminally with "unknown module" on every restart.
    ready: (): boolean => booted,
    onHold: (): void => {
      logger.warn(
        config.bootstrapDisabled
          ? 'download lane: waiting for the module registry (FMD_BOOTSTRAP_DISABLE=1 — run POST /api/sync/modules); queued jobs stay queued'
          : `download lane: waiting for the module registry (${bootstrapWaitText}); queued jobs stay queued`,
        { event: 'download_lane_waiting_registry' },
      );
    },
    onOpen: (): void => {
      logger.info('download lane: module registry ready — claiming queued jobs', { event: 'download_lane_open' });
    },
    onReadyError: (error): void => {
      logger.warn(
        `download lane: the registry readiness check failed: ${error instanceof Error ? error.message : String(error)} — still waiting (logged once per streak)`,
        { event: 'download_lane_ready_error' },
      );
    },
  });
  // [check-races] The one-time repair of rows earlier versions burned
  // that way (preboot-requeue.ts): runs at the first registry boot with
  // modules, then never again on this data dir.
  const requeuePrebootBurns = (): void => {
    if (moduleRows.length === 0 || libraryStore.getSetting(PREBOOT_REQUEUE_SETTING) !== undefined) {
      return;
    }
    try {
      const known = new Set(moduleRows.map((module): string => module.id));
      const requeued = requeuePrebootBurnedJobs({
        queue,
        retry: (jobId): void => {
          jobs.action(jobId, 'retry');
        },
        isKnownModule: (moduleId): boolean => known.has(moduleId),
      });
      libraryStore.setSetting(PREBOOT_REQUEUE_SETTING, JSON.stringify({ at: Date.now(), requeued }));
      if (requeued > 0) {
        log(`download lane: re-enqueued ${String(requeued)} job(s) an earlier restart failed with "unknown module"`);
      }
    } catch (error: unknown) {
      log(`download lane: pre-boot requeue skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  afterRegistryBoot.push(requeuePrebootBurns);
  if (booted) {
    requeuePrebootBurns();
  }

  // ── favorites engine + scheduler (§7.2/D8) ─────────────────────────
  // DoCheck parity over the app.db store; auto-download enqueues
  // through the SAME §10 job service the download route uses (Phase-3
  // pipeline). The scheduler enforces OptionMaxFavoriteThreads (bounded
  // slots), the per-favorite interval (OptionAutoCheckFavIntervalMinutes
  // analog) and per-check jitter; a slow check blocks only its slot.
  const favoritesEngine = new FavoritesEngine({
    store: libraryStore,
    info: infoService,
    downloads: {
      createDownload: (input): { jobId: string } => {
        try {
          return { jobId: jobs.createDownload(input).job.id };
        } catch (error: unknown) {
          // A chapter finished since the diff ran (a manual download
          // landed its file meanwhile) is not re-fetched and must not
          // fail the rest of the check's auto-downloads.
          if (isAlreadyDownloaded(error)) {
            return { jobId: '' };
          }
          throw error;
        }
      },
    },
    // [check-races] one failed auto-download enqueue is logged and the
    // rest of the check's chapters still enqueue.
    onEnqueueError: (favorite, chapterLink, error): void => {
      logger.forModule(favorite.moduleId).warn(
        `favorites: auto-download enqueue failed for ${chapterLink}: ${error instanceof Error ? error.message : String(error)}`,
        { event: 'favorite_enqueue_failed' },
      );
    },
    // [upgrade-seed] a pre-0.5 favorite's one-time seed is visible in the log.
    onKnownSeed: (favorite, chapters, pending): void => {
      log(
        pending === undefined
          ? `favorites: known-chapter seed for ${favorite.mangaKey} (favorite from before 0.5.0, or transferred while its new site was unreachable): ${String(chapters)} chapter(s) marked known, none reported as new`
          : `favorites: known-chapter seed for ${favorite.mangaKey} (favorite from before 0.5.0, or transferred while its new site was unreachable): ${String(chapters)} chapter(s) marked known (${String(pending.known)} seeded of the ${String(pending.bar)} stored${pending.agrees ? '' : ', the listing added chapters'}) — the next check seeds again`,
      );
    },
    // [transfer-seed] the /api/info RootURL join (one canonical absolute
    // url for the ledger) and the series' library files (provenance link
    // + file name) — a transfer carries "downloaded" by link or title.
    ...transferSeedPorts(
      libraryStore,
      (moduleId): string | undefined => moduleRows.find((module): boolean => module.id === moduleId)?.rootURL,
    ),
    onTransferSeed: (favorite, known, downloaded): void => {
      log(
        `favorites: transfer to ${favorite.mangaKey}: ${String(known)} chapter(s) on the new site marked known (none reported as new), ${String(downloaded)} matched to chapters already downloaded`,
      );
    },
    // [pipe-health] every live favorites fetch (scheduler sweep, manual
    // check-now, batch check, missing-chapter check) is paced per host.
    pacer: hostPacer,
    // [inbox] the feed write (D1 §2 INBOX): the diff's new-chapter set
    // becomes feed rows — snapshots ride the favorite row so entries
    // render even after a favorite is later deleted. Guarded
    // fire-and-forget inside the engine (a sink must never take a
    // check down).
    inbox: {
      recordNewChapters: (favorite, chapters, at): void => {
        inboxService.record({
          moduleId: favorite.moduleId,
          mangaKey: favorite.mangaKey,
          mangaUrl: favorite.url,
          ...(favorite.title !== undefined ? { mangaTitle: favorite.title } : {}),
          ...(favorite.coverLink !== undefined && favorite.coverLink !== ''
            ? { coverLink: favorite.coverLink }
            : {}),
          chapters: chapters.map((chapter): { readonly link: string; readonly name: string } => ({
            link: chapter.link,
            name: chapter.name,
          })),
          at,
        });
        // [headless-events] ONE chapter.new per check, after the inbox
        // write (a failed write is retried by the next check, unannounced).
        headlessNotices.chaptersFound({
          moduleId: favorite.moduleId,
          mangaKey: favorite.mangaKey,
          mangaUrl: favorite.url,
          ...(favorite.title !== undefined ? { mangaTitle: favorite.title } : {}),
          chapters,
          at,
        });
      },
    },
  });
  // Options → Updates parity: the persisted favorites scheduler settings
  // (app_settings kv) seed the interval + the startup-sweep gate; PUT
  // /api/settings/favorites applies live through the same sink.
  const FAVORITES_SETTINGS_KEY = 'favorites.scheduler';
  const favoritesSettingsSeed = readFavoritesSettings(libraryStore, config.favoriteIntervalMs, log);
  const favoritesScheduler = new FavoriteScheduler({
    // Disabled favorites are never auto-checked (FMD2 Enabled=False rows
    // stay untouched until re-enabled; manual check-now still works).
    list: (): readonly { mangaKey: string }[] =>
      favoritesEngine.listFavorites().filter((row): boolean => row.enabled !== false),
    check: async (favorite): Promise<void> => {
      healthAlerts.checksRunning();
      sweepTally.begin();
      const result = await favoritesEngine.checkFavorite(favorite.mangaKey);
      // favorites.digest tally (webhook story): per-check outcomes
      // accumulate; onSweepIdle hands back the ONE sweep summary.
      sweepTally.recordCheck(result);
    },
    onError: (favorite, error): void => {
      log(`favorites: check failed for ${favorite.mangaKey}: ${error instanceof Error ? error.message : String(error)}`);
      // failure.digest tally (webhook story): coalesce per SITE —
      // one entry per 15-minute window, never one per favorite.
      sweepTally.recordFailure();
      const row = favoritesEngine
        .listFavorites()
        .find((r): boolean => r.mangaKey === favorite.mangaKey);
      if (row !== undefined) {
        failureCoalescer.record(row.moduleId, favorite.mangaKey, error);
      }
    },
    // Sweep boundary (webhook story): the contiguous busy period ends —
    // ONE favorites.digest per completed check sweep.
    onSweepIdle: (): void => {
      const digest = sweepTally.take();
      if (digest !== null) {
        log(sweepLogLine(digest));
        webhookNotifier.emit('favorites.digest', digest);
      }
    },
    // Story 68: a favorites read that throws (SQLite busy/corrupt) is
    // retried every LIST_RETRY_MS; ONE line per failure streak, not per
    // retry tick, and one when the reads work again.
    onListError: (error): void => {
      log(
        `favorites: scheduler could not list the favorites: ${error instanceof Error ? error.message : String(error)} — retrying every ${String(LIST_RETRY_MS / 1000)} s (further failures in this streak are not logged)`,
      );
    },
    onListRecovered: ({ failedPasses }): void => {
      log(`favorites: scheduler lists the favorites again after ${String(failedPasses)} failed pass(es)`);
    },
    onListFailed: (info): void => {
      healthAlerts.listFailed(info);
    },
    onListed: (): void => {
      healthAlerts.listSucceeded();
      if (favoritesScheduler.health().thresholdMs === undefined) {
        healthAlerts.nothingScheduled();
      }
    },
    // Story 68: a stalled scheduler is never silent — one warning when
    // no scheduled check has started for 3 × the interval (+ jitter),
    // and the same state on GET /api/metrics (fmd_favorites_scheduler_*).
    watchdogMs: DEFAULT_WATCHDOG_MS,
    onStall: (health): void => {
      log(
        `favorites: warning: no scheduled check has run for ${String(Math.round((health.thresholdMs ?? 0) / 60_000))} min (${String(STALL_INTERVALS)} × the interval + jitter) — the favorites scheduler looks stalled` +
          (health.listFailures > 0 ? `; the last ${String(health.listFailures)} pass(es) could not list the favorites` : ''),
      );
      healthAlerts.stalled(health);
    },
    onStallCleared: (): void => {
      log('favorites: scheduled checks are running again');
      healthAlerts.checksRunning();
    },
    maxConcurrent: config.favoriteMaxConcurrent,
    intervalMs: favoritesSettingsSeed.intervalMinutes * 60_000,
    jitterMs: config.favoriteJitterMs,
    ...(options.favoritesClock !== undefined ? { clock: options.favoritesClock } : {}),
  });
  metrics.bindFavoritesScheduler(() => favoritesScheduler.health());
  const favoritesService = new SqliteFavoritesService(
    favoritesEngine,
    {
      catalogs: catalogSync.store,
      info: infoService,
    },
    // [favorites-scheduler] F2: a created / re-enabled / transferred /
    // imported favorite is scheduled without a restart, even when the
    // scheduler had nothing armed. The write already committed — a poke
    // failure must never fail the request.
    (): void => {
      try {
        favoritesScheduler.poke();
      } catch (error: unknown) {
        log(`favorites: scheduler poke failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    // Story 49: `unseenCount` = the favorite's unacknowledged Inbox arrivals.
    inboxService,
  );
  settings.setFavoritesSettingsLive(
    {
      intervalMinutes: favoritesSettingsSeed.intervalMinutes,
      checkAtStartup: favoritesSettingsSeed.checkAtStartup,
    },
    (next): void => {
      libraryStore.setSetting(FAVORITES_SETTINGS_KEY, JSON.stringify(next));
      favoritesScheduler.setDefaultIntervalMs(next.intervalMinutes * 60_000);
    },
  );
  // [favorites-scheduler] F1/F1b: the scheduler ALWAYS runs, and starts
  // only once the module registry is ready — the same `booted` signal
  // the download lane's boot gate reads (bootstrap done, or the registry
  // provisioned via POST /api/sync/modules when the bootstrap is
  // disabled). A pre-boot sweep would only collect 503 "registry not
  // ready" failures and a false failure digest on every boot. FMD2
  // keeps the startup check and the periodic timer independent
  // (FMDOptions.pas:152-154; frmMain.pas:2078-2081 vs :6335-6336):
  // checkAtStartup picks only whether the first sweep is immediate or
  // one interval out; intervalMinutes 0 is "periodic off". The live
  // setting is read at boot time (a change made while booting counts).
  const startFavoritesScheduler = (): void => {
    try {
      favoritesScheduler.start({ immediate: settings.getFavoritesSettings().checkAtStartup });
    } catch (error: unknown) {
      log(`favorites: scheduler start failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  afterRegistryBoot.push(startFavoritesScheduler);
  if (booted) {
    startFavoritesScheduler();
  }

  const syncService: SyncService = {
    syncModules: async (): Promise<SyncModulesOutcome> => {
      const result = await moduleSync.sync();
      const boot = await bootRegistry();
      moduleService.refresh(moduleRows);
      const summary = boot.summary;
      return {
        summary: {
          treeSha: summary?.treeSha ?? sweep.treeSha(),
          totalFiles: sweep.discoverFiles().length,
          registeredFiles: summary === undefined ? boot.modules : summary.modules.length,
          failedFiles: result.report.failures.length,
          totalModules: boot.modules,
          failures: result.report.failures.map((failure) => ({
            file: failure.file,
            error: failure.firstError,
          })),
          knownBroken: registry?.knownBroken() ?? {},
          eventCoverage: {},
        },
      };
    },
    syncCatalog: async (id: string, onProgress?: CatalogSyncPhaseCb): Promise<CatalogSyncOutcome> => {
      const result = await catalogSync.syncCatalog(
        id,
        onProgress === undefined
          ? undefined
          : (phase): void => {
              onProgress(phase);
            },
      );
      // §6.8: a fresh install flips the module back to the catalog read
      // side — drop the live-walk snapshot so the cache cannot outlive it.
      if (result.state === 'updated') {
        catalogFallback.invalidate(id);
      }
      return {
        id: result.id,
        state: result.state,
        ...(result.dbSha !== undefined ? { dbSha: result.dbSha } : {}),
        ...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    },
    syncAllCatalogs: async (): Promise<readonly CatalogSyncOutcome[]> => {
      // NEW-2: "Sync all" covers user-installed catalogs too, not only
      // FMD_BOOTSTRAP_CATALOGS.
      const results = await catalogSync.syncChanged(catalogIdsToRefresh());
      for (const result of results) {
        if (result.state === 'updated') {
          catalogFallback.invalidate(result.id);
        }
      }
      return results.map(toCatalogOutcome);
    },
  };

  const bootstrap = new BootstrapRunner({
    dataDir: config.dataDir,
    syncModules: async () => {
      const result = await moduleSync.sync();
      return {
        sha: result.sha,
        report: { modules: result.report.modules, failures: result.report.failures },
      };
    },
    bootRegistry: async () => {
      const boot = await bootRegistry();
      moduleService.refresh(moduleRows);
      return { source: boot.source, modules: boot.modules };
    },
    syncCatalog: (id) => syncService.syncCatalog(id),
    checkCatalogUpdates: async () => {
      const check = await catalogSync.checkForUpdates();
      return { changed: check.changed, headSha: check.headSha };
    },
    catalogIds: config.bootstrapCatalogIds,
    // F9: a receipt without a valid db is NOT installed.
    catalogInstalled: (id: string): boolean => catalogSync.verifyInstalled(id).ok,
    // F12: a bumped FMD2_LUA_SHA on a populated data dir re-syncs.
    modulePin: {
      configured: config.moduleSync.sha,
      installed: async (): Promise<string | undefined> =>
        (await new FileSyncStateStore(join(config.dataDir, 'sync-state.json')).get(config.moduleSync.repo))?.sha,
    },
    log,
    // Fresh data dir only: user-setting seeds (catalog-defaults.ts), kept
    // where the user already stored a value, persisted to app.db.
    seedFirstRunSettings: (): void => {
      for (const [moduleId, seeds] of Object.entries(FIRST_RUN_MODULE_OPTIONS)) {
        const stored = moduleService.settingsState.options(moduleId);
        const missing = Object.fromEntries(Object.entries(seeds).filter(([name]) => !Object.hasOwn(stored, name)));
        if (Object.keys(missing).length > 0) {
          moduleService.settingsState.apply(moduleId, { options: missing });
          log(`bootstrap: first run — seeded module ${moduleId} options ${JSON.stringify(missing)}`);
        }
      }
      recordModuleOptionMigrationsSeeded({
        getSetting: (key) => libraryStore.getSetting(key),
        setSetting: (key, value): void => {
          libraryStore.setSetting(key, value);
        },
      });
    },
    ...(config.bootstrapStageDelayMs > 0 ? { stageDelayMs: config.bootstrapStageDelayMs } : {}),
    ...(config.bootstrapDisabled ? { disabled: true } : {}),
  });

  // Existing data dir (an upgrade, a restart): one-time option
  // migrations for dirs that predate a first-run seed — only where the
  // user never stored a value (module-option-migrations.ts). A first run
  // gets the same values from seedFirstRunSettings above.
  if (!bootstrap.isFirstRun) {
    applyModuleOptionMigrations({
      storedOptions: (moduleId) => moduleService.settingsState.options(moduleId),
      storeOption: (moduleId, option, value): void => {
        moduleService.settingsState.apply(moduleId, { options: { [option]: value } });
      },
      getSetting: (key) => libraryStore.getSetting(key),
      setSetting: (key, value): void => {
        libraryStore.setSetting(key, value);
      },
      log,
    });
  }

  const readiness = composeReadiness(
    (): ReadinessStatus => bootstrap.readiness(),
    // §10 readiness semantics beyond the D20 gate: app db open, every
    // installed catalog attachable, lua tree present (fault-injected
    // by the observability tests). FMD_BOOTSTRAP_DISABLE=1 drops the
    // lua-tree check together with the bootstrap — an empty data dir
    // with the flag set is a valid (provisioning-owned) deployment.
    new ReadinessProbe({
      dataDir: config.dataDir,
      ...(!config.bootstrapDisabled ? {} : { requireLuaTree: false }),
    }).probe,
  );

  // ── §8.6/D4 accounts ─────────────────────────────────────────────
  // CRUD + the OnLogin flow over app.db `account`, sealed at rest with
  // FMD_WEB_SECRET (AES-256-GCM; an unset secret keeps accounts writes
  // failing cleanly until the deployment configures one). The engine
  // login driver runs the module's real OnLogin through the event
  // runtime (§5.2 account-status constants) OVER the module's shared
  // cookie jar (tla/EngineState F4): the session the site sets reaches
  // every later info/download request. The jar as it stands after the
  // login is sealed into the account row and re-seeded at boot (FMD2
  // restores module cookies at startup, WebsiteModules.pas:614-621).
  const accounts = new SqliteAccountService({
    store: new SqliteAccountStore(db),
    secret: (): string => process.env['FMD_WEB_SECRET'] ?? '',
    sessionJar: moduleStateSessionJar(moduleState),
    loginDriver: substrate.createLoginSession({
      luaRoot,
      hostFactory: luaHostFactory,
      modules: (): readonly RegistrationRecord[] => moduleRows,
      transport,
      egress,
      proxyFor,
      optionValuesFor,
      moduleState,
      swallowDeduper: logger.expressionDedup,
      logSink: (record): void => {
        const scoped = logger.forModule(record.moduleId === '' ? '(host)' : record.moduleId);
        if (record.level === 'warn') {
          scoped.warn(record.message, { event: 'engine_log' });
        } else if (record.level === 'error') {
          scoped.error(record.message, { event: 'engine_log' });
        } else {
          scoped.info(record.message, { event: 'engine_log' });
        }
      },
    }),
  });
  try {
    const restored = await accounts.restoreSessions();
    if (restored.length > 0) {
      log(`accounts: restored login cookies for ${String(restored.length)} module(s)`);
    }
  } catch (error: unknown) {
    log(`accounts: login cookie restore failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const services: ApiServices = {
    modules: moduleService,
    settings,
    catalogs: catalogSync.store,
    availability: siteAvailability,
    preferredSites,
    // The test-send action's awaited path (webhook story): ONE full
    // delivery cycle of the webhook.test sample through the REAL
    // signer + transport — the only awaited delivery (real events
    // stay fire-and-forget).
    webhookTestSend: {
      sendTestEvent: (): Promise<{
        readonly delivered: boolean;
        readonly attempts: number;
        readonly status?: number;
        readonly error?: string;
      }> =>
        webhookNotifier.sendNow('webhook.test', {
          note: 'fmd-web webhook test event — if you can read this, the pipe is wired',
        }),
    },
    catalogFallback,
    // Covers live-defect: the same-origin cover proxy — module-bound
    // url validation, Referer hotlink posture, token-free disk cache
    // under <dataDir>/covers, egress parity with the module HTTP
    // allow-list (FMD_HTTP_ALLOW_HOSTS).
    covers: new CoverProxyService(moduleService, {
      cacheDir: join(config.dataDir, 'covers'),
      allowedHosts: config.httpAllowedHosts,
      outbound: (moduleId) => outboundPolicies.forModule(moduleId),
      vouchers: coverVouchers,
      storedCovers: (moduleId): string[] =>
        libraryStore
          .listFavorites()
          .filter((f): boolean => f.moduleId.toLowerCase() === moduleId.toLowerCase())
          .flatMap((f): string[] => (f.coverLink !== undefined && f.coverLink !== '' ? [f.coverLink] : [])),
    }),
    info: infoService,
    accounts,
    downloadLedger: libraryStore,
    jobs,
    library: libraryService,
    fileState: libraryFileState,
    favorites: favoritesService,
    // [inbox] the Home feed service (D1 §2 INBOX) — per-chapter seen
    // rows over the check engine's new-chapter events + the ack /
    // caught-up writes + the 30-day archive view.
    inbox: inboxService,
    // Site-first browse: catalog provisions stream WS `sync` frames
    // (progress toast) keyed `catalog-sync:<moduleId>`; REST contract
    // unchanged (the decorator is pass-through on the wire).
    sync: new InstrumentedSyncService(
      new WsPublishingSyncService(syncService, (event): void => {
        wsHub.publishSync(event);
      }),
      metrics,
    ),
    readiness,
  };

  const networkGuard = new NetworkGuard(config.networkGuard ?? STRICT_NETWORK_GUARD_CONFIG);
  const onGuardRefusal = refusalLogger(log);
  const appOptions: AppOptions = {
    version,
    infoCacheTtlMs: DEFAULT_INFO_CACHE_TTL_MS,
    metrics,
    authService,
    networkGuard,
    onGuardRefusal,
    // R4 audit trail: settings changes (token rotation) become
    // structured log events — the audit NEVER carries the token value.
    onAudit: (event): void => {
      logger.info(`audit: settings ${event.setting} ${event.action}`, {
        event: 'audit',
        setting: event.setting,
        action: event.action,
      });
    },
  };
  const app = buildApp(services, appOptions);
  return {
    app,
    services,
    bootstrap,
    sweep,
    wsHub,
    lane,
    favoritesScheduler,
    active,
    metrics,
    logger,
    networkGuard,
    onGuardRefusal,
    auth: authService,    dispose: async (): Promise<void> => {
      favoritesScheduler.stop();
      await favoritesScheduler.drain();
      // Webhook story: pending windows stop WITHOUT emitting. Open
      // job.failed (operator dry run P2-1) and failure.digest (story 72)
      // windows stay persisted and the next boot delivers them.
      failureCoalescer.dispose();
      headlessNotices.dispose();
      webhookNotifier.dispose();
      // SIGTERM drain (operator F6): stop claiming, then interrupt every
      // in-flight download IN THE SAME TICK (no claim can slip between)
      // — each requeues its row resumable (running → retry, attempt
      // refunded, markers kept) instead of racing the closing stores.
      const laneStopped = lane.stop();
      const interrupted = active.interruptAll();
      if (interrupted > 0) {
        log(`drain: interrupted ${String(interrupted)} in-flight download(s) — requeued, they resume on restart`);
      }
      await laneStopped;
      workDirSweeper.dispose();
      wsHub.close();
      await info.dispose();
      bypass?.dispose();
      transport.dispose();
      await outboundPolicies.dispose();
      await platformFetch.close();
      engineThread?.dispose();
      walkThread?.dispose();
      (catalogSync.store as CatalogFileStore).closeAll();
      sqliteQueue.close();
      db.close();
    },
  };
}
function toCatalogOutcome(result: {
  id: string;
  state: 'unchanged' | 'updated' | 'failed';
  dbSha?: string;
  bytes?: number;
  error?: string;
}): CatalogSyncOutcome {
  return {
    id: result.id,
    state: result.state,
    ...(result.dbSha !== undefined ? { dbSha: result.dbSha } : {}),
    ...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

/**
 * Options → Updates parity: the persisted favorites scheduler settings
 * (app_settings kv `favorites.scheduler`, written by PUT
 * /api/settings/favorites). Absent/corrupt rows fall back to the env
 * config (FMD_FAVORITE_INTERVAL_MS) with the startup sweep on — the
 * pre-settings behavior.
 *
 * The env value is in ms but the setting is whole minutes: a value under
 * the 1-minute minimum is clamped to 1 minute with a startup warning. It
 * used to round to 0 below 30 s, which is "scheduled checks off".
 */
function readFavoritesSettings(
  store: { getSetting(key: string): string | undefined },
  envIntervalMs: number,
  log: (message: string) => void,
): { intervalMinutes: number; checkAtStartup: boolean } {
  const envMinutes = (): number => {
    if (envIntervalMs < 60_000) {
      log(
        `favorites: warning: FMD_FAVORITE_INTERVAL_MS=${String(envIntervalMs)} is below the 1 min minimum — using 1 min`,
      );
      return 1;
    }
    return Math.round(envIntervalMs / 60_000);
  };
  const raw = store.getSetting('favorites.scheduler');
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw) as { intervalMinutes?: unknown; checkAtStartup?: unknown };
      const intervalMinutes =
        typeof parsed.intervalMinutes === 'number' &&
        Number.isInteger(parsed.intervalMinutes) &&
        parsed.intervalMinutes >= 0 &&
        parsed.intervalMinutes <= 20160
          ? parsed.intervalMinutes
          : envMinutes();
      const checkAtStartup =
        typeof parsed.checkAtStartup === 'boolean' ? parsed.checkAtStartup : true;
      return { intervalMinutes, checkAtStartup };
    } catch {
      // corrupt row → env defaults
    }
  }
  return { intervalMinutes: envMinutes(), checkAtStartup: true };
}

// ── [parity-sweep] app_settings seed helpers ─────────────────────────

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonSetting(store: { getSetting(key: string): string | undefined }, key: string): unknown {
  const raw = store.getSetting(key);
  if (raw === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function coercePerformance(row: Record<string, unknown>): Partial<PerformanceSettingsT> {
  const out: Partial<PerformanceSettingsT> = {};
  if (typeof row.requestTimeoutSeconds === 'number') {
    out.requestTimeoutSeconds = row.requestTimeoutSeconds;
  }
  if (typeof row.retryCount === 'number') {
    out.retryCount = row.retryCount;
  }
  if (typeof row.parallelChapters === 'number') {
    out.parallelChapters = row.parallelChapters;
  }
  if (typeof row.threadsPerChapter === 'number') {
    out.threadsPerChapter = row.threadsPerChapter;
  }
  return out;
}

function coerceRetention(row: Record<string, unknown>): Partial<RetentionSettingsT> {
  return typeof row.days === 'number' ? { days: row.days } : {};
}

function coerceFilenamePolicy(row: Record<string, unknown>): Partial<FilenamePolicySettingsT> {
  return typeof row.normalizePaths === 'boolean' ? { normalizePaths: row.normalizePaths } : {};
}

function coerceDiagnostics(row: Record<string, unknown>): Partial<DiagnosticsSettingsT> {
  const out: Partial<DiagnosticsSettingsT> = {};
  if (typeof row.logEnabled === 'boolean') {
    out.logEnabled = row.logEnabled;
  }
  if (row.logLevel === 'debug' || row.logLevel === 'info' || row.logLevel === 'warn' || row.logLevel === 'error') {
    out.logLevel = row.logLevel;
  }
  return out;
}

function coerceOutput(row: Record<string, unknown>): Partial<OutputDefaultsT> {
  const out: Partial<OutputDefaultsT> = {};
  if (row.format === 'zip' || row.format === 'cbz' || row.format === 'pdf' || row.format === 'epub') {
    out.format = row.format;
  }
  if (typeof row.chapterNameTemplate === 'string') {
    out.chapterNameTemplate = row.chapterNameTemplate;
  }
  if (typeof row.unicodeReplacement === 'boolean') {
    out.unicodeReplacement = row.unicodeReplacement;
  }
  if (typeof row.unicodeReplacementChar === 'string' && row.unicodeReplacementChar.length === 1) {
    out.unicodeReplacementChar = row.unicodeReplacementChar;
  }
  if (typeof row.digitPadding === 'number') {
    out.digitPadding = row.digitPadding;
  }
  if (typeof row.removeMangaName === 'boolean') {
    out.removeMangaName = row.removeMangaName;
  }
  return out;
}

/**
 * Story 49 review: remove the bytes of legacy plaintext secrets that the
 * seal-in-place UPDATEs left behind (stale cell space, freed pages, WAL
 * frames). Runs with secure_delete ON; VACUUM rewrites every page of the
 * main file, the TRUNCATE checkpoints fold and empty the WAL. `done` drops
 * the pending marker only after the scrub succeeded (a crash or failure
 * leaves it, so the next boot retries).
 */
function scrubPlaintextRemnants(db: Database.Database, done: () => void, onError: (message: string) => void): boolean {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    done();
    db.pragma('wal_checkpoint(TRUNCATE)');
    return true;
  } catch (err: unknown) {
    onError(err instanceof Error ? err.message : String(err));
    return false;
  }
}

/** Story 49: the secret fields each sealed settings row carries. */
const PROXY_SECRET_PATHS = (): readonly SecretFieldPath[] => [['pass']];
const WEBHOOK_SECRET_PATHS = (): readonly SecretFieldPath[] => [['secret']];
const moduleSettingsSecretPaths = (row: Record<string, unknown>): readonly SecretFieldPath[] =>
  Object.keys(row).flatMap((id): SecretFieldPath[] => [
    [id, 'proxy', 'pass'],
    [id, 'cookies'],
  ]);

/** Webhook story: defensive decode of a stored `webhook.config` row. */
function coerceWebhook(row: Record<string, unknown>): WebhookSettingsT {
  const events = isObject(row.events) ? row.events : {};
  return {
    url: typeof row.url === 'string' ? row.url : '',
    secret: typeof row.secret === 'string' ? row.secret : '',
    events: {
      ...DEFAULT_WEBHOOK_EVENT_TOGGLES,
      ...(typeof events.chapterDownloaded === 'boolean' ? { chapterDownloaded: events.chapterDownloaded } : {}),
      ...(typeof events.favoritesDigest === 'boolean' ? { favoritesDigest: events.favoritesDigest } : {}),
      ...(typeof events.failureDigest === 'boolean' ? { failureDigest: events.failureDigest } : {}),
      ...(typeof events.chapterNew === 'boolean' ? { chapterNew: events.chapterNew } : {}),
      ...(typeof events.jobFailed === 'boolean' ? { jobFailed: events.jobFailed } : {}),
      ...(typeof events.health === 'boolean' ? { health: events.health } : {}),
    },
  };
}

/**
 * [settings-persistence] defensive decode of a stored proxy config
 * (`proxy.global` and each `modules.settings` override): the whole
 * five-string SetProxy shape or nothing (a half-decoded proxy would
 * route traffic somewhere the operator never configured).
 */
function decodeProxy(value: unknown): ProxySettingsT | undefined {
  const parsed = ProxySettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function coerceProxy(row: Record<string, unknown>): Partial<ProxySettingsT> {
  return decodeProxy(row) ?? {};
}

/** [settings-persistence] defensive decode of the stored `modules.settings` map. */
function coerceModuleSettings(row: Record<string, unknown>): Record<string, ModuleSettingsRecord> {
  const out: Record<string, ModuleSettingsRecord> = {};
  for (const [id, raw] of Object.entries(row)) {
    if (!isObject(raw)) {
      continue;
    }
    const record: ModuleSettingsRecord = {};
    if (typeof raw.enabled === 'boolean') {
      record.enabled = raw.enabled;
    }
    if (typeof raw.cookies === 'string') {
      record.cookies = raw.cookies;
    }
    if (isObject(raw.options)) {
      const options: Record<string, OptionValueT> = {};
      for (const [name, value] of Object.entries(raw.options)) {
        if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') {
          options[name] = value;
        }
      }
      record.options = options;
    }
    const proxy = decodeProxy(raw.proxy);
    if (proxy !== undefined) {
      record.proxy = proxy;
    }
    out[id] = record;
  }
  return out;
}

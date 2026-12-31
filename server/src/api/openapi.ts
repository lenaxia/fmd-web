/**
 * OpenAPI 3.1 generation from the §10 zod schemas (DESIGN.md §10,
 * contract-based API). The zod schemas in `schemas.ts` are the single
 * source of truth: this module converts them with zod's native JSON
 * Schema output (draft 2020-12), hoists shared definitions into
 * `components.schemas`, and assembles the document. The result is
 * committed as a snapshot (`openapi.snapshot.json`) and a test fails
 * on any unintended drift; regenerate intentionally with
 * `API_OPENAPI_SNAPSHOT=write npm test -- openapi`.
 */
import { z } from 'zod';
import {
  WEBHOOK_ENVELOPE_SCHEMAS,
  WsClientMessageSchema,
  WsServerMessageSchema,
  type WebhookEventClassT,
} from '@fmd/contract';
import {
  FavoriteIdSchema,
  JobIdSchema,
  ModuleIdSchema,
  ApiErrorEnvelopeSchema,
  AllSitesSearchQuerySchema,
  AllSitesSearchResponseSchema,
  PreferredSitesResponseSchema,
  PreferredSitesUpdateRequestSchema,
  ApiTokenResponseSchema,
  CatalogEntrySchema,
  HealthzResponseSchema,
  InfoRequestSchema,
  InfoResponseSchema,
  CoverQuerySchema,
  FavoriteCheckResponseSchema,
  FavoriteMissingCheckResponseSchema,
  FavoriteCheckBatchCancelResponseSchema,
  FavoriteCheckBatchRequestSchema,
  FavoriteCheckBatchResponseSchema,
  FavoriteCreateRequestSchema,
  FavoriteListQuerySchema,
  FavoriteListResponseSchema,
  FavoriteResponseSchema,
  FavoriteSchema,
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
  JobCreateRequestSchema,
  JobCreatedResponseSchema,
  JobBatchCreateRequestSchema,
  JobBatchCreatedResponseSchema,
  JobSchema,
  JobsListQuerySchema,
  JobsListResponseSchema,
  JobActionRequestSchema,
  JobActionResponseSchema,
  JobDeleteQuerySchema,
  JobDataNotDeletedReasonSchema,
  JobBulkActionRequestSchema,
  JobBulkActionResponseSchema,
  LibraryFileSchema,
  LibraryListQuerySchema,
  LibraryOrphanFileSchema,
  LastRescanResponseSchema,
  LibraryListResponseSchema,
  RescanQuerySchema,
  RescanResponseSchema,
  RescanReportSchema,
  TitleFileEntrySchema,
  TitleFilesQuerySchema,
  TitleFilesResponseSchema,
  ModuleCapabilitiesSchema,
  ModuleAvailabilitySchema,
  ModuleListResponseSchema,
  ModuleOptionDescriptorSchema,
  ModuleSummarySchema,
  ModuleUpdateRequestSchema,
  ModuleBulkUpdateRequestSchema,
  ModuleBulkUpdateResponseSchema,
  ModuleCheckResponseSchema,
  TriageSnapshotResponseSchema,
  TriageRetryRequestSchema,
  TriageRetryResponseSchema,
  TriageGroupSchema,
  TriageSiteSchema,
  TriageJobSchema,
  InboxAckRequestSchema,
  InboxAckResponseSchema,
  InboxCaughtUpResponseSchema,
  InboxEntrySchema,
  InboxListQuerySchema,
  InboxListResponseSchema,
  OutputDefaultsSchema,
  OutputDefaultsUpdateRequestSchema,
  PerformanceSettingsUpdateRequestSchema,
  RetentionSettingsUpdateRequestSchema,
  FilenamePolicySettingsUpdateRequestSchema,
  DiagnosticsSettingsUpdateRequestSchema,
  ProxySettingsViewSchema,
  ProxySettingsUpdateSchema,
  WebhookSettingsViewSchema,
  ProxyUpdateRequestSchema,
  ReadyzResponseSchema,
  SettingsResponseSchema,
  CatalogBrowseQuerySchema,
  CatalogPageResponseSchema,
  CatalogSearchQuerySchema,
  CatalogSyncResponseSchema,
  CatalogSyncAllResponseSchema,
  SyncModulesResponseSchema,
  TimestampSchema,
  AccountListResponseSchema,
  AccountLoginResponseSchema,
  AccountResponseSchema,
  AccountUpsertRequestSchema,
  AccountViewSchema,
} from './schemas.js';

/** One webhook event class as the spec's `webhooks` section names it. */
interface WebhookDoc {
  readonly event: WebhookEventClassT;
  readonly component: string;
  readonly summary: string;
  readonly description: string;
}

/** The documented webhook deliveries (docs/API.md "Webhooks"), stable order. */
const WEBHOOKS: readonly WebhookDoc[] = [
  {
    event: 'chapter.downloaded',
    component: 'WebhookChapterDownloaded',
    summary: 'A chapter finished downloading',
    description:
      'One delivery per finalized chapter artifact (scheduler → download → library → webhook): the ' +
      'series, the chapter link, the library path, bytes, archive format and the job id.',
  },
  {
    event: 'chapter.new',
    component: 'WebhookChapterNew',
    summary: 'A favorites check found new chapters',
    description:
      'One delivery per favorites check that found new chapters, listing them (capped; `chapterCount` ' +
      'is exact). The WS `notice` frame carries the same payload.',
  },
  {
    event: 'favorites.digest',
    component: 'WebhookFavoritesDigest',
    summary: 'A favorites check sweep finished',
    description: 'One delivery per completed check sweep: favorites checked, new chapters, downloads queued, failed checks.',
  },
  {
    event: 'failure.digest',
    component: 'WebhookFailureDigest',
    summary: 'Favorites checks failed on one site (coalesced)',
    description:
      'Per-site coalesced check failures: one delivery per site per 15-minute window, never one per favorite.',
  },
  {
    event: 'job.failed',
    component: 'WebhookJobFailed',
    summary: 'Downloads failed on one site (coalesced)',
    description:
      'Terminal download failures coalesced per site per window: counts per kind and cause and a capped ' +
      'sample of the failed jobs. The WS `notice` frame carries the same payload.',
  },
  {
    event: 'health.degraded',
    component: 'WebhookHealthDegraded',
    summary: 'Scheduled favorites checks stopped (scheduler stalled or database unreadable)',
    description:
      'ONE delivery when an episode opens: `cause` = `scheduler_stalled` (no scheduled check has ' +
      'started for 3 × the interval + jitter) or `db_unavailable` (3 scheduler passes in a row could ' +
      'not read the favorites — retried every 60 s — including a database that fails from boot). ' +
      'Never repeated while the episode lasts, also not after a restart inside it. Toggle: `events.health`.',
  },
  {
    event: 'health.recovered',
    component: 'WebhookHealthRecovered',
    summary: 'Scheduled favorites checks run again',
    description:
      'ONE delivery when an open episode closes (the first pass that lists again; the next scheduled ' +
      'check start), with the episode `since` and its `durationMs`. Toggle: `events.health`.',
  },
  {
    event: 'webhook.test',
    component: 'WebhookTest',
    summary: 'The test delivery',
    description: 'Sent by POST /api/settings/webhook/test; ignores the event toggles.',
  },
];

/**
 * Shared schemas, registered so cross-route references render as
 * `#/components/schemas/<name>` instead of duplicated subtrees.
 */
const REGISTRY: readonly [z.ZodType, string][] = [
  [ApiErrorEnvelopeSchema, 'ApiErrorEnvelope'],
  [ModuleOptionDescriptorSchema, 'ModuleOptionDescriptor'],
  [ModuleCapabilitiesSchema, 'ModuleCapabilities'],
  [ModuleAvailabilitySchema, 'ModuleAvailability'],
  [ModuleSummarySchema, 'ModuleSummary'],
  [TriageJobSchema, 'TriageJob'],
  [TriageSiteSchema, 'TriageSite'],
  [TriageGroupSchema, 'TriageGroup'],
  [InboxEntrySchema, 'InboxEntry'],
  [ProxySettingsViewSchema, 'ProxySettings'],
  [ProxySettingsUpdateSchema, 'ProxySettingsUpdate'],
  [WebhookSettingsViewSchema, 'WebhookSettings'],
  [OutputDefaultsSchema, 'OutputDefaults'],
  [SettingsResponseSchema, 'SettingsResponse'],
  [ApiTokenResponseSchema, 'ApiTokenResponse'],
  [CatalogEntrySchema, 'CatalogEntry'],
  [FavoriteSchema, 'Favorite'],
  [AccountViewSchema, 'AccountView'],
  [InfoRequestSchema, 'InfoRequest'],
  [InfoResponseSchema, 'InfoResponse'],
  [JobSchema, 'Job'],
  [LibraryFileSchema, 'LibraryFile'],
  [LibraryOrphanFileSchema, 'LibraryOrphanFile'],
  [TitleFileEntrySchema, 'TitleFileEntry'],
  [RescanReportSchema, 'RescanReport'],
  // The SAME instance schemas.ts uses — registering it here keeps
  // zod's internal datetime dedup from leaking a version-specific
  // anonymous name (`__schema0`) into the snapshot.
  [TimestampSchema, 'Timestamp'],
  // P2-10: the live surfaces scripts depend on — the `/ws` frames and
  // every webhook delivery body (see `x-websocket` and `webhooks`).
  [WsClientMessageSchema, 'WsClientMessage'],
  [WsServerMessageSchema, 'WsServerMessage'],
  ...WEBHOOKS.map((hook): [z.ZodType, string] => [WEBHOOK_ENVELOPE_SCHEMAS[hook.event], hook.component]),
];
for (const [schema, id] of REGISTRY) {
  z.globalRegistry.add(schema, { id });
}

/** The served document, typed loosely: its shape is OpenAPI 3.1 itself. */
const OpenApiDocumentSchema = z.looseObject({
  openapi: z.literal('3.1.0'),
  info: z.looseObject({ title: z.string(), version: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});

/** One documented operation. `query` is a zod object of query params. */
interface RouteOperation {
  readonly method: 'get' | 'post' | 'put' | 'delete';
  readonly path: string;
  readonly operationId: string;
  readonly summary: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly query?: z.ZodType;
  readonly body?: z.ZodType;
  /** False when the route accepts an absent body (sync triggers). */
  readonly bodyRequired?: boolean;
  /**
   * The route also takes a multipart/form-data upload (the FMD2 import:
   * any file fields, plus an optional `selections` JSON text field) —
   * 1.0 battery API-06: the spec used to declare no request body at all.
   */
  readonly multipartUpload?: boolean;
  readonly responses: Readonly<Record<string, ResponseEntry>>;
}

interface ResponseEntry {
  readonly description: string;
  readonly schema: z.ZodType;
  /** Response media type (default `application/json`; metrics = text). */
  readonly contentType?: string;
}

const errorResponse = (status: number, description: string): [string, ResponseEntry] => [
  String(status),
  { description, schema: ApiErrorEnvelopeSchema },
];

/** What every body-carrying refusal says (one 400 class, `details.reason` names it). */
const BODY_REFUSAL =
  'the body was malformed JSON, empty under `Content-Type: application/json`, sent with an unsupported ' +
  'Content-Type, or over the 1 MiB body limit (framework refusals: 400 `bad_request`, `details.reason` = ' +
  'the FST_* code)';
const validation = (): [string, ResponseEntry] =>
  errorResponse(400, `Request failed schema validation, or ${BODY_REFUSAL}`);
/** Methods whose requests Fastify parses a body for (and so can refuse). */
const BODY_METHODS: ReadonlySet<RouteOperation['method']> = new Set(['post', 'put', 'delete']);
const notFound = (what: string): [string, ResponseEntry] => errorResponse(404, `${what} not found`);
const upstream = (why: string): [string, ResponseEntry] => errorResponse(502, why);
const malformedCursor = (): [string, ResponseEntry] => errorResponse(400, 'Malformed cursor');
const internal = (): [string, ResponseEntry] => errorResponse(500, 'Unhandled server failure (typed error envelope)');

/** The FMD2 import upload: any number of file fields, plus `selections` (JSON text). */
const MULTIPART_UPLOAD_SCHEMA = {
  type: 'object',
  properties: {
    selections: { type: 'string', description: 'Optional JSON: the apply selections (apply only).' },
  },
  additionalProperties: { type: 'string', format: 'binary' },
} as const;

/** Merge error responses into a status-keyed record (stable order). */
function errors(...pairs: readonly [string, ResponseEntry][]): Record<string, ResponseEntry> {
  return Object.fromEntries(pairs);
}

/** The §10 surface, one row per operation (WS /ws is documented out —
 * it is an upgrade channel, not a JSON operation). */
const OPERATIONS: readonly RouteOperation[] = [
  {
    method: 'get',
    path: '/api/modules',
    operationId: 'listModules',
    summary: 'Module registry with capability + known-broken flags',
    description:
      'One row per registered module (§9 module_state registry columns): identity, §5.1 options ' +
      '(combobox options carry `items`; the STORED value is the item INDEX), and §5.10 capability ' +
      'detection incl. the D3 known-broken flag ids. `live_scrape_fallback` (§6.8) marks modules ' +
      'declaring both directory events — browsable without an FMD2-DB catalog via the live walk. ' +
      '`catalogInstalled` joins the CatalogStore receipts (§6.4 getMeta): the site-first Browse ' +
      'picker renders it as a per-site chip and drives auto-provisioning from it (additive).',
    tags: ['modules'],
    responses: {
      200: { description: 'Module list', schema: ModuleListResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/modules/{id}',
    operationId: 'updateModule',
    summary: 'Enable/disable a module, set options, cookies and the proxy override',
    description:
      'Option values are validated against the module descriptors: checkbox → boolean, edit → string, ' +
      'spinedit → integer, combobox → integer item INDEX within `items` range (§5.1). Unknown option ' +
      'names are rejected with 400. `proxy` sets the per-module proxy override (null clears it back ' +
      'to "inherit the global proxy"; §9/§10 settings, SetProxy field semantics).',
    tags: ['modules'],
    body: ModuleUpdateRequestSchema,
    responses: {
      200: { description: 'Updated module', schema: ModuleSummarySchema },
      ...errors(validation(), notFound('Module'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/modules/bulk',
    operationId: 'bulkUpdateModules',
    summary: 'Bulk enable/disable many modules at once',
    description:
      'FMD2 Websites-tree bulk parity (pas:6400 Select All/Unselect All + per-category ' +
      'checkboxes): one enable/disable write over many module_state rows through the SAME ' +
      'update seam (option/cookie/proxy state untouched). Targets: `ids` (explicit list), ' +
      'OR `category` (exact category match), OR neither (every registered module — the ' +
      'global select-all/none). Unknown ids/categories resolve to an empty target set ' +
      '(`updated: 0`, never a 404 — a sweep is idempotent).',
    tags: ['modules'],
    body: ModuleBulkUpdateRequestSchema,
    responses: {
      200: { description: 'The resolved module set after the write + count', schema: ModuleBulkUpdateResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/modules/{id}/check',
    operationId: 'checkModuleAvailability',
    summary: 'Manually probe one site\'s reachability (per-row Check)',
    description:
      '[site-availability] ONE probe of the module RootURL through the module\'s own ' +
      'engine HTTP path (worker-isolated in production, module-appropriate headers). ' +
      'Classification matches the opportunistic traffic seam: an anti-bot challenge page ' +
      '(403/429/503 + text/html + a cloudflare/ddos-guard Server header) writes `blocked` + ' +
      'an `anti-bot challenge` reason (the origin is alive, but content needs a bypass — a ' +
      'hint that dims and explains, never a gate); ' +
      'transport-class failures (DNS, connect refused, timeout, TLS) and the HTTP ' +
      '5xx/523 family write `unreachable` + a short reason; 2xx/3xx answers write ' +
      '`reachable` (a later success flips an unreachable record back — self-healing, ' +
      'no timers); any other HTTP 4xx (a plain 403, rate-limit) writes NOTHING — verdict ' +
      '`none`, the record stays unchanged (origin alive but possibly blocking). ' +
      'Deliberately single-site: batch check-all is a documented deferral (anti-bot ' +
      'risk + low value; revisit when cold-start friction is felt) and nothing is ' +
      'ever scheduled or re-probed in the background.',
    tags: ['modules'],
    responses: {
      200: { description: 'Probe verdict + the resulting (possibly unchanged) availability record', schema: ModuleCheckResponseSchema },
      ...errors(validation(), notFound('Module'), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/accounts',
    operationId: 'listAccounts',
    summary: 'Module accounts (§8.6/D4)',
    description:
      'One row per module account: username, enabled flag and the module AccountState ' +
      '(§5.2 account-status constants). The password is write-only — it is sealed at rest ' +
      '(FMD_WEB_SECRET, AES-256-GCM) and never returned.',
    tags: ['accounts'],
    responses: {
      200: { description: 'Account list', schema: AccountListResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'put',
    path: '/api/accounts/{moduleId}',
    operationId: 'upsertAccount',
    summary: 'Create/replace the account for one module',
    description:
      'Module-scoped account upsert (FMD2 keeps exactly one account per module). Omitted ' +
      '`password`/`cookies` KEEP the stored values — the credential never round-trips ' +
      'through the API. All three fields are sealed with FMD_WEB_SECRET before the write.',
    tags: ['accounts'],
    body: AccountUpsertRequestSchema,
    responses: {
      201: { description: 'Stored account projection', schema: AccountResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'delete',
    path: '/api/accounts/{moduleId}',
    operationId: 'deleteAccount',
    summary: 'Remove the account for one module',
    description: 'Deletes the sealed account row (§9 `account`). The module_state cookies are NOT touched.',
    tags: ['accounts'],
    responses: {
      200: { description: 'Removed', schema: z.object({ ok: z.literal(true) }) },
      ...errors(validation(), notFound('Account'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/accounts/{moduleId}/login',
    operationId: 'loginAccount',
    summary: 'Run the module OnLogin flow (event runtime)',
    description:
      'Dispatches the §5.2 `Login` event with the account-status constants bound and ' +
      'MODULE.Account seeded from the sealed row; the handler-set `MODULE.Account.Status` ' +
      'and `MODULE.Account.Cookies` are read back and persisted (account row + §5.3 ' +
      'module_state cookies). Engine/dispatch failures are 502 upstream_error.',
    tags: ['accounts'],
    responses: {
      200: { description: 'Login outcome', schema: AccountLoginResponseSchema },
      ...errors(
        validation(),
        notFound('Account'),
        errorResponse(409, 'Account disabled or the module binds no OnLogin handler'),
        errorResponse(502, 'The module OnLogin run failed (typed error envelope)'),
        internal(),
      ),
    },
  },
  {
    method: 'get',
    path: '/api/settings',
    operationId: 'getSettings',
    summary: 'Global proxy config + output defaults + browser sidecar profile state',
    description:
      'The §9/§10 settings projection: the global proxy (SetProxy five-string semantics, ' +
      'httpsendthread.pas:838-874 — type HTTP|SOCKS4|SOCKS5, the empty type is "no proxy"), ' +
      'the output defaults (FMD2 Save-to parity subset: default archive format zip/cbz/pdf/epub ' +
      '+ chapter filename template, honored on NEW download jobs) and the ' +
      '§5.11 browser profile state (enabled ⇒ the D2 sidecar is wired and the satisfied §5.10 ' +
      'known-broken flags are dropped from /api/modules). Secrets are write-only: the proxy password ' +
      'and the webhook signing secret are never returned — `proxy.passSet` / `webhook.secretSet` ' +
      'report whether one is stored; the API token is not part of this snapshot.',
    tags: ['settings'],
    responses: {
      200: { description: 'Settings snapshot', schema: SettingsResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/proxy',
    operationId: 'updateProxy',
    summary: 'Replace the global proxy config',
    description:
      'Full replacement with SetProxy semantics: a config with a non-empty type requires a host; the ' +
      'all-empty config is the SetNoProxy path. `pass` is write-only: omitted keeps the stored password ' +
      'when host and user are unchanged (otherwise it is cleared), `""` clears it. Per-module overrides (PUT /api/modules/{id} proxy) ' +
      'take precedence for their module.',
    tags: ['settings'],
    body: ProxyUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/output',
    operationId: 'updateOutputDefaults',
    summary: 'Replace the output defaults (format + chapter rename template)',
    description:
      'FMD2 Save-to options parity (additive, the server-supported subset): `format` picks ' +
      'the §7.3 packer for NEW download jobs (zip/cbz/pdf/epub — FMD2\'s None loose-images mode ' +
      'is deferred; the §7.1 library model is one packed artifact); its default is cbz — the ' +
      'Komga/Kavita scan-target convention (DESIGN-NORTHSTAR §2 EXIT/§3). `chapterNameTemplate` ' +
      'is the FMD2 custom rename (edOptionMangaCustomRename) with the %NUMBERING%/%CHAPTER%/' +
      '%WEBSITE%/%MANGA%/%AUTHOR%/%ARTIST%/%FILENAME% placeholder vocabulary — a pure settings ' +
      'change, no code edit; \'\' keeps the chapter-name fallback. The default template is the ' +
      'FROZEN `<numbering> <chapter>` decision (DESIGN-NORTHSTAR §7): `%NUMBERING% %CHAPTER%` — ' +
      'the zero-padded 1-based list ordinal plus the site\'s chapter label; the defaults are ' +
      'frozen after the scan-target story (later changes need a migration event). ' +
      '%NUMBERING% is NEVER a number parsed from the chapter title (the §5 killed-ideas ' +
      'ruling; the no-chapter-number-parsing gate enforces it). PDF quality and the ' +
      'unicode rename option details are deferred (D16 streaming packer is DCT passthrough ' +
      '— see docs/UX-PARITY.md).',
    tags: ['settings'],
    body: OutputDefaultsUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/performance',
    operationId: 'updatePerformanceSettings',
    summary: 'Replace the Performance group (FMD2 Connections subset, additive)',
    description:
      '[parity-sweep] M10: requestTimeoutSeconds seeds the HTTP pipeline default (module ' +
      'code may still override per request); retryCount is the per-image retry budget; ' +
      'threadsPerChapter is the per-chapter image-worker width (FMD2 ' +
      'MaxThreadPerTaskLimit); parallelChapters is the download-lane slot count and ' +
      'applies at SERVER START (lane slots are fixed at boot). Persisted in app.db ' +
      '(app_settings).',
    tags: ['settings'],
    body: PerformanceSettingsUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/retention',
    operationId: 'updateRetentionSettings',
    summary: 'Replace job-history retention (auto-delete after N days, additive)',
    description:
      '[parity-sweep] M2: auto-delete finished job history after N days; 0 = keep ' +
      'forever. Drives the periodic prune sweep (hourly; a change applies on the next ' +
      'sweep). Persisted in app.db (app_settings).',
    tags: ['settings'],
    body: RetentionSettingsUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/filename-policy',
    operationId: 'updateFilenamePolicySettings',
    summary: 'Replace the filename policy (D5 mode, additive)',
    description:
      '[parity-sweep] M4: true = Linux-normalized filenames; false = the FMD2-desktop ' +
      'parity default. Precedence: the FMD_NORMALIZE_PATHS env / --normalize-paths flag ' +
      'OVERRIDES the setting (env > setting > parity). Persisted in app.db (app_settings).',
    tags: ['settings'],
    body: FilenamePolicySettingsUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/diagnostics',
    operationId: 'updateDiagnosticsSettings',
    summary: 'Replace diagnostics settings (log enable + level, additive)',
    description:
      '[parity-sweep] M13: structured-log enable + minimum level, applied live to the ' +
      'running logger. The live log VIEWER is v0.4; /api/metrics + the runbook are linked ' +
      'from the Diagnostics section. Persisted in app.db (app_settings).',
    tags: ['settings'],
    body: DiagnosticsSettingsUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/favorites',
    operationId: 'updateFavoritesSettings',
    summary: 'Replace the favorites scheduler settings (interval + startup check)',
    description:
      'FMD2 Options → Updates parity (additive): `intervalMinutes` is the ' +
      'OptionAutoCheckFavIntervalMinutes analog — 0 disables scheduled checks, other values ' +
      'apply LIVE to the running scheduler (a CHANGED interval re-arms idle favorites due now, so a sweep ' +
      'starts right away under the new cadence; an unchanged interval re-arms nothing). ' +
      '`checkAtStartup` is OptionCheckFavoritesAtStart — it gates the next boot\'s initial ' +
      'sweep. Persisted in app.db (app_settings) so it survives restarts.',
    tags: ['settings'],
    body: FavoriteSchedulerSettingsUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/webhook',
    operationId: 'updateWebhookSettings',
    summary: 'Replace the outbound webhook config (url + secret + event toggles)',
    description:
      'THE outbound webhook (DESIGN-NORTHSTAR §3 Pipeline: "at most one webhook, zero channel ' +
      'adapters") — one generic JSON POST destination; translating events into any chat/push ' +
      'service is the receiving operator\'s business, never adapter code in this app. `url` is ' +
      'the OFF state when empty (default); a non-empty url must be http(s) (typed 400 otherwise). ' +
      '`secret` is write-only: omitted keeps the stored secret only while `url` is unchanged ' +
      '(a new url without a secret clears it, so the old key is never sent to a new receiver), ' +
      '`""` makes deliveries unsigned; ' +
      'responses report only `webhook.secretSet`. ' +
      'A non-empty `secret` HMAC-SHA256-signs every delivery: X-FMD-Signature: sha256=<hex> over ' +
      'the exact request body. `events` toggles the runtime classes independently: ' +
      'chapter.downloaded (individual, per finalized chapter), chapter.new (ONE per favorites ' +
      'check that found new chapters, listing them), favorites.digest (ONE summary per ' +
      'completed SCHEDULED check sweep — a manual check-now or batch check answers with its own ' +
      'results and never emits a digest), failure.digest (per-SITE coalesced failures of ' +
      'scheduled checks — a dead site ' +
      'with 50 favorites produces ONE entry per 15-minute digest window, never 50) and ' +
      'job.failed (terminal download failures, per-SITE coalesced in the same 15-minute window, ' +
      'counted per `failureKinds` and per typed source `failureCauses`, each sample carrying its ' +
      '`failureCause` — `policy` = fmd-web\'s own outbound policy refused the hop; ' +
      'each failure also writes one structured `job_failed` log line with the same `failureCause`); ' +
      '`health` gates health.degraded + health.recovered (ONE pair per episode of a stalled favorites ' +
      'scheduler or an unreadable database). Open failure.digest / job.failed windows and open health ' +
      'episodes survive a restart (app_settings) and are delivered once. chapter.new and ' +
      'job.failed are also published on /ws as `notice` frames (not toggle-gated). Delivery is ' +
      'fire-and-forget with 2 retries then drop (logged) — advisory and lossy-tolerated; the ' +
      'inbox remains the source of truth. The one exception: a delivery whose every attempt failed on the ' +
      'global proxy is parked (persisted in app_settings `webhook.parked`, at most 100 events, 24 h each) and ' +
      'redelivered at most once after the proxy answers. Persisted in app.db (app_settings `webhook.config`).',
    tags: ['settings'],
    body: WebhookSettingsUpdateRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/settings/webhook/test',
    operationId: 'testSendWebhook',
    summary: 'Deliver a webhook.test sample event through the real signer + transport',
    description:
      'The test-send action: ONE awaited full delivery cycle (initial attempt + up to 2 retries) ' +
      'of a `webhook.test` sample envelope — the only place webhook delivery is awaited (real ' +
      'events stay fire-and-forget). Returns the honest report: `delivered`, the POST `attempts` ' +
      'count, and the last HTTP `status` / `error` when not delivered. 409 when no url is ' +
      'configured. Mounted only when the notifier seam is bound (the runtime always binds it).',
    tags: ['settings'],
    body: z.object({}),
    bodyRequired: false,
    responses: {
      200: { description: 'Delivery report', schema: WebhookTestSendResponseSchema },
      ...errors(errorResponse(409, 'No webhook url configured — set one via PUT /api/settings/webhook first'), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/settings/onboarding',
    operationId: 'completeOnboarding',
    summary: 'Set the first-run onboarding completion flag (the one-way write)',
    description:
      'First-run onboarding ([salted-pintail-shines]): ONE server-side completion flag on the ' +
      'single-user instance. `{"completed": true}` is the ONLY legal body — the flag is ' +
      'deliberately one-way (no un-complete; re-running setup from Settings never resets it). ' +
      'Both finishing the welcome flow AND dismissing it land here: a skip is a decision, and the ' +
      'first-run card is a hint, never a gate. The status rides GET /api/settings as the ' +
      '`onboarding` group (`{completed: boolean}`, false until this PUT fires). Persisted in ' +
      'app.db (app_settings `onboarding.completed`).',
    tags: ['settings'],
    body: OnboardingCompleteRequestSchema,
    responses: {
      200: { description: 'Settings snapshot after the update', schema: SettingsResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/sync/modules',
    operationId: 'syncModules',
    summary: 'Sync the pinned FMD2 lua/ tree (SHA pin + D9 diff report)',
    description:
      'Runs the §2/§6 module syncer: fetch at the pinned commit, validate via the Init pass, ' +
      'atomically swap the tree, record sync_state, and return the deterministic sweep summary. ' +
      'Blocks until the sync settles (progress streams over /ws). Per-file failures are tolerated and ' +
      'listed in the summary; a failed fetch/validate is 502 `upstream_error`, never a 200.',
    tags: ['sync'],
    body: z.object({}),
    bodyRequired: false,
    responses: {
      200: { description: 'Sync outcome + sweep summary', schema: SyncModulesResponseSchema },
      ...errors(validation(), upstream('Sync failed (fetch/validate)'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/sync/catalog/{id}',
    operationId: 'syncCatalog',
    summary: 'Sync one FMD2-DB catalog (§6.1–§6.3)',
    description:
      'Conditional fetch with the ETag budget, 7z extract, atomic install. Blocks until the sync settles ' +
      '(progress streams over /ws as `sync` frames). 200 only for `updated` / `unchanged`; a `failed` ' +
      'outcome is never a 200: 404 `not_found` (details.reason `no_catalog`) when FMD2-DB has no catalog ' +
      'for the id, 502 `upstream_error` for any other failure — both carry the outcome in `details.result`.',
    tags: ['sync'],
    body: z.object({}),
    bodyRequired: false,
    responses: {
      200: { description: 'Catalog sync outcome (updated or unchanged)', schema: CatalogSyncResponseSchema },
      ...errors(
        validation(),
        errorResponse(404, 'FMD2-DB has no catalog for this id (details.reason no_catalog, details.result)'),
        upstream('Sync failed (details.result carries the failed outcome)'),
        internal(),
      ),
    },
  },
  {
    method: 'post',
    path: '/api/sync/catalog/all',
    operationId: 'syncAllCatalogs',
    summary: 'Re-sync every INSTALLED FMD2-DB catalog (§6.1–§6.3)',
    description:
      'Re-syncs only the catalogs already installed in the data dir (never installs new ones — use ' +
      '`/api/sync/catalog/{id}` for that). Resumable batch: per-catalog outcomes (unchanged/updated). ' +
      'Blocks until every catalog settles. ' +
      'When ANY catalog fails the response is 502 `upstream_error` whose `details.results` lists every ' +
      'outcome (the successful ones stay installed; failures stay pending).',
    tags: ['sync'],
    body: z.object({}),
    bodyRequired: false,
    responses: {
      200: { description: 'Per-catalog outcomes (none failed)', schema: CatalogSyncAllResponseSchema },
      ...errors(validation(), upstream('One or more catalogs failed (details.results carries every outcome)'), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/catalog/{id}/latest',
    operationId: 'catalogLatest',
    summary: 'Catalog rows ordered by jdn DESC (§6.6)',
    description:
      'Page-number browse over the read-only attached catalog. No popularity ordering exists (D14). ' +
      'Every non-last page carries `nextCursor`; send it back as `?cursor=` (it wins over `page`) to ' +
      'walk to the end — the last page has none. ' +
      '§6.8 fallback: with no catalog installed, modules declaring both directory events are served ' +
      'LIVE from their §5.8-normalized directory walk (TTL-cached, update-lane isolated) — every ' +
      'response carries `source: "catalog" | "live"` so the UI can badge it.',
    tags: ['catalog'],
    query: CatalogBrowseQuerySchema,
    responses: {
      200: { description: 'Page of catalog entries (source discriminator per §6.8)', schema: CatalogPageResponseSchema },
      ...errors(validation(), notFound('Catalog'), upstream('Live directory walk failed'), errorResponse(503, 'Live scrape update lane is shutting down'), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/catalog/{id}/title',
    operationId: 'catalogByTitle',
    summary: 'Catalog rows ordered by title (§6.6)',
    description:
      'Page-number browse over the read-only attached catalog; `nextCursor` → `?cursor=` walks to the ' +
      'end exactly like /latest. §6.8 fallback: catalog-less modules ' +
      'serve their §5.8-normalized directory walk live (title-ordered NOCASE); `source` discriminates.',
    tags: ['catalog'],
    query: CatalogBrowseQuerySchema,
    responses: {
      200: { description: 'Page of catalog entries (source discriminator per §6.8)', schema: CatalogPageResponseSchema },
      ...errors(validation(), notFound('Catalog'), upstream('Live directory walk failed'), errorResponse(503, 'Live scrape update lane is shutting down'), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/catalog/{id}/search',
    operationId: 'catalogSearch',
    summary: 'FTS5 search with cursor pagination (§6.5, §10) + FMD2 filter panel (additive)',
    description:
      'Sanitized FTS MATCH over the sidecar, ranked; `cursor` continues a previous page ' +
      '(opaque, query-bound — it carries the FULL filter state). Catalogs are read-only after ' +
      'install, so cursors stay stable. FMD2 Filter-panel parity (frmMain.pas:3400, additive): ' +
      '`q` is optional when any filter is set (filter-only pages skip the MATCH and order by ' +
      'jdn DESC); `authors` is a LIKE-contains over the authors column; `genres` (repeated ' +
      'params or one comma-separated value) joins per `genresMode` — `all` (FMD2 rbAll default) ' +
      'ANDs the LIKE clauses, `any` (rbAny) ORs them; `genresExclude` (same wire forms, the `!` ' +
      'custom-genre prefix) composes one AND-NOT-LIKE per excluded genre (audit (b)2 fix — ' +
      'excludes AND among themselves regardless of genresMode; a genre in both lists resolves ' +
      'to exclude-only); `newDays` is the only-new window ' +
      '(jdn > JDN(today) - newDays, FMD2 cbOnlyNew). Prefix-LIKE (`x%`) is a documented ' +
      'non-goal: FMD2 semantics are contains (`%x%`). ' +
      '§6.8 fallback: catalog-less modules search their §6.8-normalized directory-walk snapshot ' +
      'in memory (title/alttitles/summary terms, exact status, substring genre) with the SAME ' +
      'cursor scheme; `source` discriminates the channel.',
    tags: ['catalog'],
    query: CatalogSearchQuerySchema,
    responses: {
      200: { description: 'Ranked page of catalog entries (source discriminator per §6.8)', schema: CatalogPageResponseSchema },
      ...errors(validation(), malformedCursor(), notFound('Catalog'), upstream('Live directory walk failed'), errorResponse(503, 'Live scrape update lane is shutting down'), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/search',
    operationId: 'allSitesSearch',
    summary: 'Scoped union search over installed catalogs (FMD2 cbSearchFromAllSites parity + D1 §2 scope)',
    description:
      'FMD2 parity (frmMain.pas:3411-3416): the union runs simultaneously over every ' +
      'INSTALLED catalog of every enabled site — a LOCAL catalog union, never live scraping. ' +
      'RANKED (server-side, catalog-only): per-site FTS windows (width 2×limit) are merged ' +
      'by the deterministic relevance ladder — exact title match (case/punctuation-' +
      'normalized) > prefix > word-boundary > substring > filter-only (summary/genres/' +
      'alttitles) matches; within a tier chapter count DESC (the "the real series" proxy) ' +
      'then site name; zero-chapter and "Updating" rows are DE-PRIORITIZED (sunk within ' +
      'their tier, never hidden). Every row carries `relevance` (tier + de-prioritized) ' +
      'and its source `site` + `siteName` (FMD2 shows the Website on union rows, ' +
      'frmMain.pas:5170); `cover` carries a thumbnail url when the serving source has ' +
      'one (FMD2-parity catalogs do not — the masterlist schema has no cover column) — ' +
      'covers render through the same-origin cover proxy. DEDUP at the union boundary, ' +
      'keyed (siteId, canonical title): one row per family (the ladder-best occurrence) — ' +
      'duplicate catalog rows under different links collapse; the union walk NEVER ' +
      're-serves an emitted row and always TERMINATES: `nextCursor` is a fixed-size opaque ' +
      'id (`w1.` + 22 chars, whatever the number of catalogs) naming the exact walk state ' +
      'the server keeps for 30 minutes (per site: the first stream position not yet served, ' +
      'the positions already served ahead of it, and the catalog it indexes into). Every ' +
      'page that returns a `nextCursor` served `limit` new rows, so following `nextCursor` ' +
      'ends after at most ⌈matches / limit⌉ + 1 pages; page-size independent; bound to the ' +
      'issued filter state INCLUDING the scope (another filter is a typed 400). A cursor ' +
      'whose state expired (30 min, a restart, store eviction) or whose site catalog was ' +
      're-installed since is the RESTART signal: 409 `conflict` with `details.reason: ' +
      '"restart_search"` (`details.cause`: `cursor_expired` | `catalog_changed`) — run the ' +
      'search again from its first page. Inline pre-0.7 cursors are a typed 400. Each page ' +
      'is fully ladder-ordered; the cursor guarantees each row exactly once and termination, ' +
      'not an order across pages. Partial failure is TYPED, never ' +
      'silent: a broken catalog yields the rest of the union plus a `warnings[]` entry ' +
      'naming it; enabled sites without an installed catalog are excluded and surfaced ' +
      'in `excluded[]` (reason `no-catalog`) so the UI chip can explain why. `facets[]` ' +
      'carries per-site totals for the count chips. ' +
      '[fuzzy-javelin-pearls] SCOPE (D1 §2 ENTER): `scope=all` (the default — every enabled ' +
      'site with an installed catalog, answered from the local index with ZERO network) or ' +
      '`scope=preferred` (the persisted user-ordered allowlist filters the participation ' +
      'set; the allowlist order orders `facets[]`). An explicit `sites` list (the specific ' +
      'multi-select, comma-separated or repeated param) WINS over the named scope — the ' +
      'tightest scope; unknown registry ids are a typed 400 naming them, known-but-disabled ' +
      'sites drop out (invisible, union parity). The response echoes the effective `scope`. ' +
      'Repeated identical pages are served from a SHORT-TTL cache (30 s, bounded, ' +
      'generation-bumped by preferred-sites writes).',
    tags: ['catalog'],
    query: AllSitesSearchQuerySchema,
    responses: {
      200: { description: 'Ranked, deduped page of site-tagged entries (relevance contract on every row) + facets/warnings/excluded + scope echo', schema: AllSitesSearchResponseSchema },
      ...errors(
        validation(),
        malformedCursor(),
        errorResponse(409, 'Restart the search: the cursor expired or a site catalog changed (`details.reason: "restart_search"`)'),
        internal(),
      ),
    },
  },
  {
    method: 'get',
    path: '/api/preferred-sites',
    operationId: 'getPreferredSites',
    summary: 'The preferred-sites allowlist in canonical order (D1 §2 ENTER)',
    description:
      'ONE global, user-ordered list of site ids the operator actually uses (single user ' +
      'per instance, R2/D1 §4.1 — no per-user dimension exists). The ORDER is canonical ' +
      '(D1 §3): it fixes scope ordering, presentation order in the site picker, and ' +
      'duplicate-title resolution order. Site names are not carried — /api/modules is the ' +
      'name authority and consumers join it (rows read `preferred: true` for members). ' +
      'Never a gate: a dead preferred site dims wherever it renders (availability hint) ' +
      'and stays fully visible.',
    tags: ['modules'],
    responses: {
      200: { description: 'The ordered allowlist (empty when unset)', schema: PreferredSitesResponseSchema },
      ...errors(notFound('Route (preferred-sites service not mounted)'), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/preferred-sites',
    operationId: 'setPreferredSites',
    summary: 'Replace the preferred-sites allowlist (the one-decision add, D1 §2)',
    description:
      'Full-list REPLACEMENT — the submitted ordered list IS the next canonical order ' +
      '(a UI add/remove is one decision sent as the next full list). Unknown registry ' +
      'ids are a typed 400 naming them; duplicates keep their FIRST position (canonical). ' +
      'Bumps the /api/search cache generation so scoped pages never serve against a ' +
      'stale allowlist. GET never mutates; this PUT is the one write surface.',
    tags: ['modules'],
    body: PreferredSitesUpdateRequestSchema,
    responses: {
      200: { description: 'The persisted ordered allowlist', schema: PreferredSitesResponseSchema },
      ...errors(validation(), notFound('Route (preferred-sites service not mounted)'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/info',
    operationId: 'liveInfo',
    summary: 'Normalized live manga info + the downloaded-chapter set (§5.8, cached)',
    description:
      'Runs the module GetInfo event and applies the §5.8 post-processing pipeline ' +
      '(last-occurrence-wins dedup); responses are cached per (moduleId, url) for the configured TTL. ' +
      '`downloaded` (MangaPage parity — FMD2 downloaded-chapters tint/hide) carries the chapter LINKS ' +
      'already recorded in the `downloaded_chapters` ledger for this manga: it is computed at response ' +
      'time — never cached with the info snapshot — so a just-finished download flips the set on the ' +
      'next call, cache hit or not. ' +
      '[parity-sweep] M14 (FMD2 edURL parity): `moduleId` is OPTIONAL — a url-only ' +
      'body resolves the module by RootURL host match (registry lookup). Unknown host ' +
      '→ 400 `no_site_match` ("no site matches this URL"); multiple sites on one host → ' +
      '400 `ambiguous_site` naming the candidates. The response embeds the serving ' +
      '`moduleId` so the client can navigate to the manga page. [plain-errors] A failed GetInfo ' +
      'is a 502 `upstream_error` whose `details` are `{cause, httpStatus?}`: `cause` is why the ' +
      'site request failed (network | proxy | antibot | policy | module_error | engine | storage; ' +
      '`proxy` = the operator\'s global proxy failed, the site was not reached and is not marked ' +
      'down), `httpStatus` the REAL status the site answered with — absent when no HTTP exchange ' +
      'happened (DNS, connect, TLS, proxy, policy); the message never names a synthetic HTTP 500.',
    tags: ['info'],
    body: InfoRequestSchema,
    responses: {
      200: { description: 'Normalized MANGAINFO state + downloaded chapter links', schema: InfoResponseSchema },
      ...errors(validation(), notFound('Module'), upstream('Module GetInfo failed'), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/cover',
    operationId: 'proxyCover',
    summary: 'Same-origin cover art proxy (module-bound, cached)',
    description:
      'Streams one cover image for the ADDRESSED module: the url a module GetInfo returned ' +
      '(e.g. `http://fmcdn.mfcdn.net/store/manga/…/cover.jpg?token=…&ttl=…`) is validated against ' +
      "that module's permitted hosts (RootURL host + its registrable domain + a curated known " +
      'image-CDN allowance), or must be a cover url that module itself returned (from a GetInfo ' +
      'since boot, or stored on a favorite; matched by exact token-free url, never by host — ' +
      'MangaPill covers live on another domain). Foreign or malformed urls are 400; this is never ' +
      'an open proxy. The url is then ' +
      'fetched with the module HTTP posture (engine User-Agent, AcceptImage, Referer = module ' +
      'RootURL for hotlink-checked CDNs; http:// urls try https first with a deliberate http ' +
      'fallback for https-less origins) and the upstream image/* bytes are served with the upstream ' +
      'content-type. cache-control max-age derives from the url token ttl (1h floor, 24h cap); an ' +
      'on-disk cache under FMD_WEB_DATA_DIR/covers is keyed by the TOKEN-FREE normalized url so ' +
      're-issued tokens hit cache (total size capped, oldest entries pruned). Non-image content ' +
      'or failed origin hops are typed 502s; an unknown module is the typed 404 envelope. Plain ' +
      'GET — never credential-gated (the *arr ordering; covers are not secrets).',
    tags: ['info'],
    query: CoverQuerySchema,
    responses: {
      200: {
        description: 'The cover image bytes (upstream image/* content-type)',
        schema: z.string(),
        contentType: 'image/*',
      },
      ...errors(validation(), notFound('Module'), upstream('Cover origin failed or returned a non-image'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/jobs/download',
    operationId: 'createDownloadJob',
    summary: 'Create a download job (idempotent, §10)',
    description:
      'With `idempotencyKey`: an identical-key replay returns the ORIGINAL job with 200 while it is ' +
      'live (queued/running/retry); key reuse with a DIFFERENT payload returns 409. Re-enqueueing a ' +
      'TERMINAL failed/cancelled original starts a FRESH job chained under the same key ' +
      "(`<key>#<n>`, 201) that resumes from the persisted chapter markers ('D' slots skip their " +
      'images). At most ONE live job per chapter (module + chapter link): a create for a chapter ' +
      'that already has a live job — under any key or none — returns THAT job with 200 (the ' +
      'request key is not recorded). No re-downloads: a FINISHED chapter (a done job, or its library ' +
      'file on record) is fetched again only with `redownload: true` (downloaded_chapters ledger ' +
      'presence alone does not block — FMD2 writes the ledger at enqueue); otherwise the response is its live or ' +
      'newest done job with 200, or 409 `details.reason: "already_downloaded"` when no such job is ' +
      'retained. Fresh creates return 201. ' +
      'MangaPage parity options (additive): `paused` (FMD2 cbAddAsStopped, frmMain.lfm:1110) creates ' +
      'the job queued-but-held — the download lane will not claim it until POST /api/jobs/{id}/resume; ' +
      '`saveTo` (FMD2 edSaveTo, frmMain.pas:5613) is a custom save directory that REPLACES the ' +
      '`library/<manga>` prefix at finalize (relative paths resolve against the library root).',
    tags: ['jobs'],
    body: JobCreateRequestSchema,
    responses: {
      201: { description: 'Created job', schema: z.object({ job: JobSchema }) },
      200: {
        description:
          "Idempotent replay of the original job (the key's live job), or the chapter's live job, or (ledger chapter) its newest done job",
        schema: z.object({ job: JobSchema }),
      },
      ...errors(
        validation(),
        errorResponse(409, 'Idempotency key reused with a different payload, or chapter already downloaded (`already_downloaded`)'),
        internal(),
      ),
    },
  },
  {
    method: 'post',
    path: '/api/jobs/download/batch',
    operationId: 'createDownloadJobsBatch',
    summary: 'Batch download-all create (idempotent per manga, §10)',
    description:
      'The browse row-menu Download-all (FMD2 pmMangaList miMangaListDownloadAll, frmMain.lfm:5798) as ONE ' +
      'request per manga instead of one chatty request per chapter. `chapters: "all"` resolves the live ' +
      'chapter list through the SAME cached §5.8 info path POST /api/info uses; an explicit link array ' +
      'enqueues exactly that selection in the given order (no info fetch). `idempotencyKey` is REQUIRED: ' +
      'every per-chapter create derives `<key>:<index>` (index in the resolved chapter order), so the whole ' +
      'batch replays as one unit — identical replay while any original is live returns the SAME jobs with ' +
      '200 + `replayed: true` (the double-submit case); a shifted/different chapter sequence under the same ' +
      'key surfaces the per-chapter 409 different-payload conflict; TERMINAL failed/cancelled originals ' +
      'chain fresh attempts (`<key>:<index>#<n>`) exactly like the single create, under the same ' +
      'one-live-job-per-chapter and no-re-download rules: a FINISHED chapter (done job or library ' +
      'file on record) is returned as its live/newest done job, or — with no such job retained — listed in ' +
      '`skipped` and not enqueued. `paused`/`saveTo` apply to every chapter job.',
    tags: ['jobs'],
    body: JobBatchCreateRequestSchema,
    responses: {
      201: { description: 'Created batch (at least one fresh/chained job)', schema: JobBatchCreatedResponseSchema },
      200: {
        description: 'Full replay — every chapter returned an existing job (or was skipped as already downloaded)',
        schema: JobBatchCreatedResponseSchema,
      },
      ...errors(validation(), errorResponse(409, 'Batch key reused with a different chapter sequence'), upstream('Module GetInfo failed'), notFound('Module'), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/jobs',
    operationId: 'listJobs',
    summary: 'Job list with filters + keyset cursor (Downloads parity)',
    description:
      'Ordered by the v0.4.3 display ladder (the running download always surfaces first): ' +
      'running > failed > paused (held queued) > queued/retry > terminal (done/cancelled), ' +
      'newest transition (`updatedAt`) first within a tier, job id as the final tiebreak. ' +
      '`limit` ≤ 100. `cursor` is the keyset boundary (the previous page\'s last ladder key) ' +
      '— stable under concurrent inserts: newly created jobs never shift an in-flight walk. ' +
      'Downloads parity filters (FMD2 tsDownload filter tree + search box, web-adapted): `states` ' +
      '(csv multi-select of the §7.1 states), `q` (case-insensitive substring over the job\'s ' +
      'mangaTitle/chapterName) and `addedFrom`/`addedTo` (inclusive created-at calendar days, UTC ' +
      '— the client maps FMD2\'s History windows Today/7d/Month/Older and custom From/To into this ' +
      'range). `state` (single) predates the multi-select and stays for back-compat. ' +
      'R5 arrival adds `since` (ISO 8601 UTC timestamp): a floor on the row\'s LAST TRANSITION ' +
      '(`updatedAt`) — combined with `state=done` it selects chapters FINISHED since the ' +
      "timestamp, the 'While you were away' summary's download-news source. " +
      'One row per chapter (FMD2 keeps one task per chapter): when a later attempt of the same ' +
      'chapter exists (a redownload, a retry, a resume), only the NEWEST attempt is listed — so a ' +
      'chapter whose redownload was cancelled or failed lists as that attempt, not as `done`, ' +
      'even though its file is intact. The older rows are kept: `GET /api/jobs/{id}` still ' +
      'answers for them. To reconcile what is downloaded, read `GET /api/library`, not `state=done`.',
    tags: ['jobs'],
    query: JobsListQuerySchema,
    responses: {
      200: { description: 'Page of jobs', schema: JobsListResponseSchema },
      ...errors(validation(), malformedCursor(), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/jobs/{id}',
    operationId: 'getJob',
    summary: 'One job snapshot',
    description: 'The current §7.1 row (state, progress, error) — the polling fallback beside the WS stream.',
    tags: ['jobs'],
    responses: {
      200: { description: 'The job snapshot', schema: JobCreatedResponseSchema },
      ...errors(validation(), notFound('Job'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/jobs/{id}/cancel',
    operationId: 'cancelJob',
    summary: 'User-cancel a download job (§7.1)',
    description:
      "queued/running/retry → cancelled (200). A running chapter aborts its in-flight images and " +
      "persists the 'W'/'D' markers, so the next enqueue of the same chapter resumes (only the " +
      'remaining images are fetched). A terminal row is 409 — nothing to cancel.',
    tags: ['jobs'],
    body: z.object({}),
    bodyRequired: false,
    responses: {
      200: { description: 'The cancelled job snapshot', schema: JobCreatedResponseSchema },
      ...errors(validation(), notFound('Job'), errorResponse(409, 'Job is already terminal'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/jobs/{id}/resume',
    operationId: 'resumeJob',
    summary: 'Lift the add-as-stopped hold on a download job (cbAddAsStopped parity)',
    description:
      'A job created with `paused: true` sits in `queued` with the hold set — the download lane ' +
      'does not claim it. This endpoint clears the hold (200, `paused` absent thereafter); the ' +
      'lane picks the row up like any other queued job. Terminal rows are 409; resuming a job ' +
      'without the hold is an idempotent no-op returning the current snapshot.',
    tags: ['jobs'],
    body: z.object({}),
    bodyRequired: false,
    responses: {
      200: { description: 'The resumed job snapshot', schema: JobCreatedResponseSchema },
      ...errors(validation(), notFound('Job'), errorResponse(409, 'Job is already terminal'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/jobs/{id}/action',
    operationId: 'jobAction',
    summary: 'Apply one downloads-tab task action (FMD2 pmDownload parity, web-adapted)',
    description:
      'ONE typed-union route over the per-job task actions (FMD2 pmDownload menu, ' +
      'frmMain.lfm:5538-5617). `pause` — resume-able stop (miDownloadStop): a queued row gains ' +
      'the hold (`paused: true`, not claimable), a running/retry row user-cancels with markers ' +
      'persisted. `resume` — the inverse (miDownloadResume): a held queued row lifts the hold; a ' +
      'cancelled row re-enqueues a FRESH chained attempt that resumes from the persisted ' +
      'markers. `retry` — failed → fresh chained attempt. `redownload` — done → fresh chained ' +
      'attempt (miDownloadRedownload), the one explicit re-fetch of a downloaded chapter. Re-enqueues ' +
      'keep at most ONE live job per chapter (an existing live job is returned instead), and ' +
      'resume/retry of a chapter that is already downloaded return its done job instead of ' +
      'fetching it again (409 `already_downloaded` when none is retained). `disable` — hold a scheduled-but-not-running row ' +
      '(queued only). `enable` — lift that hold (queued+held only). Holding a held row / ' +
      'lifting an unheld one is an idempotent no-op. Every ILLEGAL application is 409 with the ' +
      'typed envelope carrying `{job: {id, state, paused}, action}` details.',
    tags: ['jobs'],
    body: JobActionRequestSchema,
    responses: {
      200: { description: 'The resulting job snapshot (fresh row for re-enqueue semantics)', schema: JobActionResponseSchema },
      ...errors(
        validation(),
        notFound('Job'),
        errorResponse(409, 'Action illegal in the job current state (state matrix)'),
        internal(),
      ),
    },
  },
  {
    method: 'delete',
    path: '/api/jobs/{id}',
    operationId: 'deleteJob',
    summary: 'Delete a download job row (FMD2 delete task | delete task + data)',
    description:
      'Removes the job row in ANY state (a running chapter aborts first). `?data=true` ' +
      '(miDownloadDeleteTaskData parity) ALSO removes the finalized artifact the job recorded ' +
      'at done — the library file and its `library_files` row; the default (miDownloadDeleteTask) ' +
      'keeps the download on disk. The response echoes the removed snapshot plus `dataDeleted`; when ' +
      '`?data=true` removed nothing, `dataNotDeletedReason` says why (`no_artifact`: the job never ' +
      'recorded a file; `not_in_library`: no library row matches it — already deleted, or unresolvable ' +
      'after the data dir moved; `outside_library_root`: the row\'s file is not inside the CURRENT library ' +
      'root and was not touched). A file recorded before a restore to a new path resolves to its library row.',
    tags: ['jobs'],
    query: JobDeleteQuerySchema,
    responses: {
      200: {
        description: 'The removed job snapshot + artifact outcome',
        schema: z.object({
          job: JobSchema,
          dataDeleted: z.boolean(),
          dataNotDeletedReason: JobDataNotDeletedReasonSchema.optional(),
        }),
      },
      ...errors(validation(), notFound('Job'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/jobs/bulk-action',
    operationId: 'jobBulkAction',
    summary: 'Toolbar bulk op: Resume all / Pause all / Delete completed (FMD2 tsDownload toolbar)',
    description:
      '`{action: "pause"|"resume", scope: "all"}` — Stop All / Resume All (frmMain.lfm:291-339): ' +
      'pause holds every queued row and cancels every running/retry row; resume lifts every hold ' +
      'and re-enqueues every cancelled row (markers resume) — never a chapter that already has a live ' +
      'job or is already downloaded, so a second Resume All reports `affected: 0`. ' +
      '`{action: "delete", scope: "completed"}` ' +
      '— Delete completed (miDownloadDeleteCompleted = RemoveAllFinishedTasks): removes every `done` ' +
      'row, artifacts KEPT (per-row delete+data is the explicit choice). Idempotent: a settled ' +
      'queue returns `affected: 0`. Other scope/action pairings are 400.',
    tags: ['jobs'],
    body: JobBulkActionRequestSchema,
    responses: {
      200: { description: 'Bulk outcome: count + touched snapshots', schema: JobBulkActionResponseSchema },
      ...errors(validation(), errorResponse(400, `Scope does not apply to this action, the request failed schema validation, or ${BODY_REFUSAL}`), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/triage',
    operationId: 'getTriageSnapshot',
    summary: 'The attention snapshot: failed downloads grouped by cause (D1 §2 TRIAGE)',
    description:
      '[triage] The one attention surface\'s data — a READ-SIDE aggregation over state that ' +
      'already exists (no new state machine): the §7.1 `failed` job rows, their typed failure ' +
      'kinds, their typed `failureCause` (module_error | network | antibot | engine | storage | ' +
      'policy, set at the source — when present it decides the family: module_error → ' +
      '`module_broken`, antibot → `antibot`, engine/storage/policy (fmd-web\'s own outbound ' +
      'allow-list or proxy refused the request — a configuration fix) → `engine_fault`, network → split below by the ' +
      'availability record and the HTTP status vocabulary; rows recorded before the cause ' +
      'existed are classified by their error text as described here), joined with the ' +
      '[site-availability] record. Groups (fixed order, all ' +
      'seven ALWAYS present so the shape is stable): `proxy` — [proxy-blame] the failure text ' +
      'names the operator\'s global proxy (`proxy unreachable …` / `proxy request failed via …`): ' +
      'nothing reached the site, the fix is Settings → Proxy, and the site is never filed as dead; ' +
      '`site_dead` — the module\'s availability ' +
      'record says unreachable for an origin-trouble reason (transport-class failures and 5xx ' +
      'answers, written by the ONE shared classifier, so this group is exactly "the pipe already ' +
      'observed origin trouble"; rows dim and cross-link to the registry availability column ' +
      'but NEVER gate their own retry — hints dim and explain, an explicit user action wins); ' +
      '`antibot` — the failure cause is antibot, or the module\'s availability record says ' +
      '`blocked` (an anti-bot page — 403/429/503 + text/html + cloudflare/ddos-guard — answered ' +
      'the site\'s traffic; such a site is blocked, not dead), or anti-bot / bypass-unavailable ' +
      'vocabulary in the failure text ' +
      '(any other HTTP 4xx writes no availability verdict); `throttled` ' +
      '— HTTP 429 vocabulary; `module_broken` — the site module itself failed (Lua runtime ' +
      'error, missing handler, a page list parsed as empty — NORTHSTAR TRIAGE "module ' +
      'breakage"); `engine_fault` — fmd-web\'s own side (typed pack / engine_oom / ' +
      'worker_stalled kinds, engine-thread or disk-write faults); `other` — everything else ' +
      '(unclassified net failures). Typed engine kinds, local-disk faults and modules that ' +
      'cannot load or bind are classified BEFORE the availability join, so they never read ' +
      'as `site_dead`; a Lua runtime error or an empty page list on a site recorded ' +
      'unreachable stays `site_dead` (a dead site\'s empty body causes those). Clients ' +
      'must tolerate cause values they do not know. Every row\'s site carries the ' +
      'registry display name (`siteName`, null only when the module is no longer installed). Failed rows superseded by a LIVE retry-chain successor ' +
      '(`<key>#<n>`) drop out — they are back in the pipe, not awaiting attention. ' +
      '`failedTotal: 0` is the healthy state the UI celebrates. [check-failure] `checkFailures` ' +
      '(additive) lists the favorites whose LAST check failed (newest first: favorite id, title, ' +
      'site, when, typed cause incl. `proxy`, the error text, the last successful check) — they ' +
      'are not jobs and do not count in `failedTotal`; the retry is POST /api/favorites/{id}/check.',
    tags: ['jobs'],
    responses: {
      200: { description: 'All six cause groups with counts, per-site buckets and availability joins', schema: TriageSnapshotResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'post',
    path: '/api/triage/retry',
    operationId: 'retryTriageGroup',
    summary: 'Paced retry-all for ONE cause group (never an instant fan-out)',
    description:
      '[triage] Re-enqueues EVERY failed job in the named cause group through the SAME per-job ' +
      'retry path the downloads tab uses (fresh chained attempt, markers resume). Per-host ' +
      'pacing applies to these retries exactly as to fresh work (D1 §2 PIPE): the re-enqueued ' +
      'rows re-enter the download lane, which awaits the shared per-host pacer before a job\'s ' +
      'first module hop — same-host retries space at least the pacing interval apart, never a ' +
      'burst. Availability is NEVER consulted on this path: a `site_dead` group retries like ' +
      'any other (no availability-gated blocking of a manual action, D1 §3). Best-effort like ' +
      'bulk-action: rows that raced away between snapshot and retry are skipped, not fatal.',
    tags: ['jobs'],
    body: TriageRetryRequestSchema,
    responses: {
      200: { description: 'The group\'s retry outcome: count + the re-enqueued snapshots', schema: TriageRetryResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/inbox',
    operationId: 'listInbox',
    summary: 'The Home feed: new-chapter arrivals with per-chapter seen state (D1 §2 INBOX)',
    description:
      '[inbox] The inbox IS the source of truth for what arrived (webhook notifications are ' +
      'advisory and complement it, never gate it). ONE row per detected new chapter, written ' +
      'by the ONE check-engine detection path (`FavoritesEngine.checkFavorite` — scheduler ' +
      'sweeps, manual check-now and batch checks all flow through it; no second detection ' +
      'path exists anywhere). `view=new` (default) serves the unacknowledged arrivals ' +
      'newest-first (the chapters of one check share a detection time and follow the ' +
      'site\'s chapter order, newest chapter first); `view=archive` serves the acknowledged entries inside the rolling ' +
      '30-day window, newest acknowledgment first (a feed, not a ledger — the ' +
      'downloaded-truth ledger is separate and permanent). Seen state is PER CHAPTER ' +
      '(`chapterKey` = lowercased `module|link`, D1 §3 "a chapter = its link") and ' +
      'SERVER-SIDE: caught up once, caught up everywhere — the documented multi-device ' +
      'posture of the single-user instance (D1 §4/R2). A GET never mutates (D1 §3): the ' +
      'archive window is a WHERE clause and the physical purge is scheduled housekeeping. ' +
      '`newCount` (the unacknowledged total) rides both views. Pagination (additive): `limit` ' +
      'pages the view and `nextCursor` (absent on the last page, as on every cursor listing) continues it — a keyset cursor ' +
      'over the view\'s sort order, stable under concurrent detections and acknowledgments (new ' +
      'rows sort ahead of it; nothing repeats or shifts), bound to its view (400 otherwise). ' +
      'Without `limit` the whole view is served (no `nextCursor`).',
    tags: ['favorites'],
    query: InboxListQuerySchema,
    responses: {
      200: { description: 'The requested feed view + the live newCount', schema: InboxListResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/inbox/ack',
    operationId: 'acknowledgeInboxChapters',
    summary: 'Acknowledge EXACTLY the named chapters (per-row seen)',
    description:
      '[inbox] The per-chapter seen action: the listed `chapterKeys` flip to acknowledged; ' +
      'unknown or already-acknowledged keys are no-ops and the response counts only the rows ' +
      'that actually flipped (a raced double-submit reports 0, never errors). Acknowledged ' +
      'entries move to the archive view for their rolling 30-day window.',
    tags: ['favorites'],
    body: InboxAckRequestSchema,
    responses: {
      200: { description: 'How many rows this call flipped', schema: InboxAckResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/inbox/caught-up',
    operationId: 'markInboxCaughtUp',
    summary: 'The shared caught-up action: acknowledge everything visible',
    description:
      '[inbox] "I\'ve seen everything up to here" — stamps EVERY unacknowledged row in one ' +
      'write. Server-side state shared across devices (single-user instance, D1 §4/R2): ' +
      'caught up once, caught up everywhere; marking read on one device never replays on ' +
      'another because no per-device state exists. Idempotent — an empty feed acknowledges 0.',
    tags: ['favorites'],
    responses: {
      200: { description: 'How many rows this call flipped', schema: InboxCaughtUpResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'get',
    path: '/api/library',
    operationId: 'listLibrary',
    summary: 'Finalized chapter artifacts (§7.1 library listing)',
    description:
      'Newest-first page over the library rows (one per packed chapter file, `library/<manga>/<file>` — the flat series layout; duplicates live under `<manga> [<module>]`). ' +
      '`cursor` is the keyset boundary like /api/jobs: every non-last page carries `nextCursor` (for every ' +
      '`filter` except `orphans`, which is one unpaged list) and the last page has none — keep following it ' +
      'until a page comes back without one. `filter=missing` stats at most 5000 rows per request, so one of ' +
      'its pages can be short or even empty while still carrying `nextCursor`. [file-state] Rows carry additive stat-verified fields ' +
      "(`state` downloaded|missing, `verifiedAt`, root-relative `path` + `absolutePath`, `mtime`) and the Library " +
      'page chips ride `filter`: `all` (default), `missing` (stat-verified missing rows, keyset-paginated) or ' +
      '`orphans` (serves the LAST RESCAN\'s persisted orphan list — orphan truth is rescan truth, never a live ' +
      'walk per listing).',
    tags: ['library'],
    query: LibraryListQuerySchema,
    responses: {
      200: { description: 'Page of library files', schema: LibraryListResponseSchema },
      ...errors(validation(), malformedCursor(), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/library/title-files',
    operationId: 'listTitleFiles',
    summary: 'Per-title chapter file listing (Files section — metadata only)',
    description:
      '[file-state] The server-storage window for one title: every tracked chapter file keyed off the ONE ' +
      'downloaded-chapters ledger, each entry `downloaded` (file at its recorded path), `missing` (fmd-web recorded ' +
      'the file but it is not at that path) or `ledger_only` (marked downloaded with no file recorded here — an FMD2 ' +
      "history import, a transfer carrying the old site's downloads, a new chapter a favorites check found, a " +
      'chapter still queued; FMD2 shows these as ' +
      'downloaded, it never checks the disk). Tracked files carry their recorded path (root-relative display form; the ' +
      'absolute path rides alongside for copy-path), size, mtime, and the verified_at stamp. Verification is LAZY: ' +
      'entries stale >15 min are re-stat-verified on open; `?refresh=1` forces re-verification. Orphans (files under ' +
      "the title's convention directory no ledger row claims) close the listing. METADATA ONLY — no endpoint on this " +
      'surface serves file bytes; every path is realpath-clamped to the downloads root and dotfiles are skipped.',
    tags: ['library'],
    query: TitleFilesQuerySchema,
    responses: {
      200: { description: 'Title file entries + scoped orphans', schema: TitleFilesResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/library/rescan',
    operationId: 'rescanLibrary',
    summary: 'Rescan library — reconcile the ledger against disk (persisted diff report)',
    description:
      'Walks the configured downloads root via the shared directory-walker seam (dotfiles skipped, symlink ' +
      'escapes clamped out) and reconciles the `library_files` ledger against what is actually on disk. ' +
      'CONSERVATIVE re-linking for moved-within-root files only: an exact-filename match at a different directory ' +
      'inside the row\'s own series folder (else, exactly one, inside another folder recorded for the SAME series — ' +
      'its folder claims or its favorite\'s folder: the hand merge of a series split into two folders), ' +
      'or the app\'s own output naming convention (`<manga>/<file>` — the effective folder, module-suffixed for duplicates) hitting exactly one candidate. ' +
      'Ambiguous matches (two+ same-name candidates) are NEVER auto-linked — they surface as an orphan+missing ' +
      'pair for the operator to resolve (v1: delete the ledger entry or ignore the orphan; interactive adoption is ' +
      'deferred). The diff report (re-linked with former paths, missing with former paths + candidates, orphans with ' +
      'path/size/mtime, counts) is persisted and re-served by GET /api/library/rescan. Optional `moduleId`+`url` ' +
      'scope the reconcile to one title (the per-title variant on the manga detail Files section).',
    tags: ['library'],
    query: RescanQuerySchema,
    responses: {
      200: { description: 'The persisted diff report', schema: RescanResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'get',
    path: '/api/library/rescan',
    operationId: 'lastRescanReport',
    summary: 'The last persisted rescan diff report',
    description:
      "Re-serves the report the last POST /api/library/rescan persisted (the Library page's orphan filter and " +
      'report surface read here). `report` is null until the first rescan runs.',
    tags: ['library'],
    responses: {
      200: { description: 'The persisted report (nullable)', schema: LastRescanResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'get',
    path: '/api/library/{id}/file',
    operationId: 'downloadLibraryFile',
    summary: 'Download one packed chapter artifact',
    description:
      'Streams the artifact bytes (application/octet-stream, attachment Content-Disposition). ' +
      'The ZIP/CBZ structure is client-validatable (central directory walk). [file-state guardrail] the recorded ' +
      'path is realpath-clamped to the downloads root — a path resolving outside it (tampered row, relocated ' +
      'symlink) is a typed 403 `path_outside_library_root`, dotfiles are never served; missing files stay the 404.',
    tags: ['library'],
    responses: {
      200: { description: 'The artifact bytes', schema: z.string(), contentType: 'application/octet-stream' },
      ...errors(validation(), notFound('Library file'), errorResponse(410, 'Artifact file missing on disk'), internal()),
    },
  },
  {
    method: 'delete',
    path: '/api/library/{id}',
    operationId: 'deleteLibraryFile',
    summary: 'Delete one library artifact (file + row)',
    description:
      'Removes the packed chapter file from disk and its library row. The originating download ' +
      'job (if still present) is not touched; the downloaded_chapters ledger keeps its links. ' +
      'Realpath-clamped to the CURRENT library root: a row whose file lies outside it (an unconverted ' +
      'path of the original data dir a copy booted beside, a symlink escape) is a typed 403 ' +
      '`path_outside_library_root` and nothing is touched — unless nothing exists at that path any more, ' +
      'in which case only the row is removed (no file is touched).',
    tags: ['library'],
    responses: {
      200: { description: 'Deleted', schema: z.object({ ok: z.literal(true) }) },
      ...errors(
        validation(),
        errorResponse(403, 'Recorded file outside the library root — nothing deleted'),
        notFound('Library file'),
        internal(),
      ),
    },
  },
  {
    method: 'get',
    path: '/api/favorites',
    operationId: 'listFavorites',
    summary: 'Favorites listing (§7.2 DoCheck engine)',
    description:
      'One row per favorite (`id` = LowerCase(ModuleID+Link)): `currentChapter`/`status` from the ' +
      'last successful check (immediate update parity), `newChapterCount` = new chapters found by the ' +
      'LAST check (the next check resets it; Inbox Seen / Caught up do not), `unseenCount` (additive) = ' +
      'the favorite\'s unacknowledged Inbox arrivals (Seen / Caught up clear them; the UI badge), and the ' +
      'auto-download flag gating pipeline enqueues. R5 arrival (additive): `?since=<ISO 8601 UTC>` ' +
      "switches each row's `newsSince` flag on — true when a check ran at/after `since` AND found " +
      'new chapters (`lastCheck >= since && newChapterCount > 0`) — the favorites half of the ' +
      "'While you were away' summary. Without the param the flag is omitted (pre-R5 shape).",
    tags: ['favorites'],
    query: FavoriteListQuerySchema,
    responses: {
      200: { description: 'Favorites list', schema: FavoriteListResponseSchema },
      ...errors(validation(), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/favorites',
    operationId: 'createFavorite',
    summary: 'Create a favorite seeded with its current chapter list',
    description:
      'Live GetInfoFromURL (§5.8-normalized), then the favorite is inserted with the CURRENT chapter ' +
      'list as already known (FMD2 Add parity) plus the live status and chapter count: its first check ' +
      'reports 0 new chapters and only chapters appended upstream later are new (and auto-downloaded ' +
      'when enabled). A failed fetch creates no favorite (502).',
    tags: ['favorites'],
    body: FavoriteCreateRequestSchema,
    responses: {
      201: { description: 'Created favorite', schema: FavoriteResponseSchema },
      ...errors(validation(), errorResponse(409, 'Favorite already exists'), errorResponse(502, 'Module GetInfo failed'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/favorites/import',
    operationId: 'importFavorite',
    summary: 'Tag-100 transfer-favorite bulk-ingest (D4)',
    description:
      'The favorites-import path: the created favorite immediately runs the transfer branch of ' +
      'DoCheck — every live chapter is marked downloaded in ITS stored list (global ' +
      'downloaded_chapters untouched), so nothing re-downloads.',
    tags: ['favorites'],
    body: FavoriteCreateRequestSchema,
    responses: {
      201: { description: 'Imported favorite', schema: FavoriteResponseSchema },
      ...errors(
        validation(),
        errorResponse(409, 'The favorite was deleted or transferred during the import — nothing was written'),
        errorResponse(502, 'Module GetInfo failed'),
        internal(),
      ),
    },
  },
  {
    method: 'get',
    path: '/api/favorites/{id}',
    operationId: 'getFavorite',
    summary: 'One favorite',
    description: 'The `id` is LowerCase(ModuleID+Link), URL-encoded in the path.',
    tags: ['favorites'],
    responses: {
      200: { description: 'The favorite', schema: FavoriteResponseSchema },
      ...errors(validation(), notFound('Favorite'), internal()),
    },
  },
  {
    method: 'put',
    path: '/api/favorites/{id}',
    operationId: 'updateFavorite',
    summary: 'Rename / auto-download toggle / save-to / enable-disable (pmFavorites parity)',
    description:
      'The favorite patch: `title` is the Rename action, `autoDownload` gates whether ' +
      'new-chapter diff results enqueue through the Phase-3 download pipeline ' +
      '(FMD2 OptionAutoCheckFavDownload, default off), `saveTo` is the per-favorite custom ' +
      'finalize directory (Change "Save to" — \'\' resets to the default layout) and `enabled` ' +
      'is Enable/Disable (disabled rows are skipped by the scheduler and the enabled-scope ' +
      'batch checks).',
    tags: ['favorites'],
    body: FavoriteUpdateRequestSchema,
    responses: {
      200: { description: 'Updated favorite', schema: FavoriteResponseSchema },
      ...errors(validation(), notFound('Favorite'), internal()),
    },
  },
  {
    method: 'delete',
    path: '/api/favorites/{id}',
    operationId: 'deleteFavorite',
    summary: 'Delete a favorite',
    description: 'Removes the favorite row; its downloaded_chapters ledger row is NOT touched.',
    tags: ['favorites'],
    responses: {
      200: { description: 'Deleted', schema: z.object({ ok: z.literal(true) }) },
      ...errors(validation(), notFound('Favorite'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/favorites/{id}/check',
    operationId: 'checkFavoriteNow',
    summary: 'Manual check-now (the immediate DoCheck cycle)',
    description:
      'Live info → immediate CurrentChapter/Status update → case-insensitive new-chapter diff → ' +
      'auto-download + the :1131-1133 dual-write when the toggle is on. Returns the updated ' +
      'favorite, the queued download count and the new-chapter set (live order).',
    tags: ['favorites'],
    responses: {
      200: { description: 'Check result', schema: FavoriteCheckResponseSchema },
      ...errors(validation(), notFound('Favorite'), errorResponse(502, 'Module GetInfo failed'), internal()),
    },
  },
  {
    // [pipe-health] FCheckMissing parity, web-adapted (reverse link-diff).
    method: 'post',
    path: '/api/favorites/{id}/check-missing',
    operationId: 'checkFavoriteMissing',
    summary: 'Manual missing-chapter check (report-only)',
    description:
      'FMD2 FCheckMissing parity, web-adapted per DESIGN-NORTHSTAR §6 (mechanisms are a strong ' +
      'prior, not a contract): ONE live GetInfo for the favorite (paced per RootURL host), then ' +
      'the REVERSE link-diff — every stored-downloaded link the live chapter list no longer ' +
      'contains is reported as a missing chapter (the site removed it since it was recorded). ' +
      'REPORT-ONLY by construction: the downloaded list is never rewritten, nothing is enqueued, ' +
      'no file is touched; the response carries the per-favorite report plus the favorite row ' +
      'with its refreshed status/count/lastCheck (DoCheckMissing observational bookkeeping). ' +
      'Live-fetch failures are typed 502s.',
    tags: ['favorites'],
    responses: {
      200: { description: 'Missing-chapter report', schema: FavoriteMissingCheckResponseSchema },
      ...errors(validation(), notFound('Favorite'), errorResponse(502, 'Module GetInfo failed'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/favorites/check',
    operationId: 'checkFavoritesBatch',
    summary: 'Batch check with scope (btFavoritesCheckNewChapter parity)',
    description:
      'FMD2 Check-for-new-chapter over a scope (all|enabled|disabled): every favorite in scope ' +
      'runs one sequential DoCheck cycle (auto-download honored per row); the response carries ' +
      'per-row results — favorites with new chapters feed the NewChaptersSheet decision UI. ' +
      'A second call while a batch is in flight is a 409; POST /api/favorites/check/cancel ' +
      'stops the sweep between rows (the response reports `cancelled`).',
    tags: ['favorites'],
    body: FavoriteCheckBatchRequestSchema,
    responses: {
      200: { description: 'Batch result summary', schema: FavoriteCheckBatchResponseSchema },
      ...errors(validation(), errorResponse(409, 'A batch is already running'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/favorites/check/cancel',
    operationId: 'cancelFavoritesCheckBatch',
    summary: 'Cancel the in-flight batch check',
    description:
      'miFavoritesStopCheckNewChapter parity: requests the running batch to stop before its ' +
      'next favorite (already-completed rows keep their results; the batch response reports ' +
      '`cancelled: true`). Idempotent — false when nothing is running.',
    tags: ['favorites'],
    responses: {
      200: { description: 'Cancel accepted', schema: FavoriteCheckBatchCancelResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'post',
    path: '/api/favorites/{id}/transfer/preview',
    operationId: 'previewFavoriteTransfer',
    summary: 'Website-transfer mapping preview (frmTransferFavorites parity)',
    description:
      'Resolves the favorite\'s title on the target site: catalog FTS search → exact ' +
      '(case-insensitive) title match → GetInfo dry-run on the hit. The response reports ' +
      'valid + targetUrl/matchedTitle, or invalid with a reason (no-catalog | not-found | ' +
      'get-info-failed) — the transfer dialog\'s valid/invalid mapping preview.',
    tags: ['favorites'],
    body: FavoriteTransferPreviewRequestSchema,
    responses: {
      200: { description: 'Mapping preview', schema: FavoriteTransferPreviewResponseSchema },
      ...errors(validation(), notFound('Favorite'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/favorites/{id}/transfer',
    operationId: 'transferFavorite',
    summary: 'Apply the website transfer',
    description:
      'Remaps the favorite onto the target module+link under a new id (title/saveTo/' +
      'auto-download carry over); the old row is deleted (its downloaded_chapters ' +
      'ledger row is NOT touched). [transfer-seed] The target site\'s live chapter list is ' +
      'fetched and seeded as KNOWN either way, so the next check reports 0 new and queues ' +
      'nothing; only chapters the target adds later are new. Chapters already downloaded from ' +
      'the old site are matched onto the target\'s list by host-less chapter link or exact (folded) ' +
      'title — never a number read from a title — and recorded under the target\'s canonical absolute url ' +
      'as downloaded. `clearDownloadedList: true` (the tag-100 reload) replaces ' +
      'the stored list with the target\'s list instead of merging, and fails (502, old favorite ' +
      'kept) when the target cannot be fetched; without it an unreachable target still moves ' +
      'the favorite, and its first successful check seeds the list instead of diffing it. ' +
      'A mapping is validated first (transfer/preview semantics); invalid targets are a 409.',
    tags: ['favorites'],
    body: FavoriteTransferRequestSchema,
    responses: {
      200: { description: 'The transferred favorite', schema: FavoriteTransferResponseSchema },
      ...errors(validation(), notFound('Favorite'), errorResponse(409, 'Transfer target invalid'), internal()),
    },
  },
  {
    method: 'post',
    path: '/api/import/fmd2/analyze',
    operationId: 'analyzeFmd2Import',
    summary: 'Import-from-FMD2 phase 1: parse + preview (writes nothing)',
    description:
      'multipart/form-data with the FMD2 data files (favorites.db and/or ' +
      'downloadedchapters.db and/or settings.json and/or modules.json and/or config.json, ' +
      'or a zip of the FMD2 data directory; per-file cap 100 MB). SQLite opens READ-ONLY. ' +
      'The response previews the import: favorites by site (mapped + unmapped catalog ids ' +
      'surfaced), the downloaded-chapters ledger match count, settings that map onto the ' +
      'server surface (with sanitized value previews), detected credential FIELDS (names ' +
      'only — secret values are never echoed), and an analyzeToken the apply call may ' +
      'present instead of re-uploading. Corrupt or oversize uploads are a typed 400.',
    tags: ['favorites'],
    multipartUpload: true,
    responses: {
      200: { description: 'The import preview (nothing written)', schema: Fmd2ImportPreviewSchema },
      ...errors(
        validation(),
        errorResponse(400, `Not multipart, no recognizable FMD2 file, corrupt archive/database, over the 100 MB per-file cap, or ${BODY_REFUSAL}`),
        internal(),
      ),
    },
  },
  {
    method: 'post',
    path: '/api/import/fmd2/apply',
    operationId: 'applyFmd2Import',
    summary: 'Import-from-FMD2 phase 2: perform the confirmed import',
    description:
      'Either multipart/form-data (the same upload + an optional `selections` JSON field) ' +
      'or application/json { token } for the server-held analyze staging. Selections: ' +
      'favorites (default true), settings keys from the preview, and credential opt-ins ' +
      '(module ids + `proxy` for the global proxy login — OFF by default). Favorites upsert ' +
      'idempotently keyed by module id + RootURL-canonicalized mangaUrl through the ONE ' +
      'favorites import path (offline seed: statuses, current chapter, downloaded lists, ' +
      'ledger rows merge — re-importing the same file creates no duplicates). Unmapped ' +
      'site ids are listed and skipped, never fatal. The report enumerates ' +
      'created/updated/unchanged/skipped with reasons and every setting not imported.',
    tags: ['favorites'],
    body: Fmd2ImportApplyRequestSchema,
    bodyRequired: false,
    multipartUpload: true,
    responses: {
      200: { description: 'The import report', schema: Fmd2ImportApplyReportSchema },
      ...errors(
        validation(),
        notFound('Analyze token'),
        errorResponse(400, `No upload or token, over the 100 MB per-file cap, corrupt file, or ${BODY_REFUSAL}`),
        internal(),
      ),
    },
  },
  {
    method: 'get',
    path: '/api/settings/api-token',
    operationId: 'getApiToken',
    summary: 'R4 single app-wide API token state (Settings → API)',
    description:
      'The ONE deployment-wide token (Sonarr/Radarr model — never lists, never per-user); ' +
      'the app\'s ONLY credential since the optional-password mode was removed. Returns the ' +
      'stored value (`null` when the FMD_WEB_API_TOKEN env pin owns the secret — read it ' +
      'from the deployment environment instead) and the envManaged flag (UI shows ' +
      "'Managed via environment', hides Regenerate). The app is open (*arr auth-None " +
      'semantics): this read is anonymous — front the app with a reverse proxy ' +
      '(Authelia/Authentik/PocketID) when it must not be.',
    tags: ['auth'],
    responses: {
      200: { description: 'Token state', schema: ApiTokenResponseSchema },
      ...errors(
        internal(),
      ),
    },
  },
  {
    method: 'post',
    path: '/api/settings/api-token/regenerate',
    operationId: 'regenerateApiToken',
    summary: 'Rotate the single API token in place (audit-logged)',
    description:
      'Generates a new 32-byte-hex value and replaces the old one IMMEDIATELY — the old ' +
      'key is rejected on the next request, so update your scripts right after rotating ' +
      '(docs/API.md key-rotation runbook). Audit-logged as a settings change (the log never ' +
      'carries the value). 409 when FMD_WEB_API_TOKEN pins the token (rotate the env ' +
      'instead). Reachable unauthenticated (*arr semantics: the token is a script key on ' +
      'an open deployment — runbook §API token).',
    tags: ['auth'],
    bodyRequired: false,
    responses: {
      200: { description: 'The new token state (value included, shown once)', schema: ApiTokenResponseSchema },
      ...errors(
        errorResponse(409, 'Env-pinned (FMD_WEB_API_TOKEN) — rotate the secret in the deployment environment'),
        internal(),
      ),
    },
  },
  {
    method: 'get',
    path: '/api/openapi.json',
    operationId: 'getOpenApiDocument',
    summary: 'This OpenAPI document',
    description:
      'The OpenAPI 3.1 document for the running server, generated from the same zod sources as the ' +
      'committed snapshot (server/src/api/openapi.snapshot.json); `info.version` is the server version.',
    tags: ['spec'],
    responses: {
      200: { description: 'The OpenAPI 3.1 document', schema: OpenApiDocumentSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'get',
    path: '/healthz',
    operationId: 'healthz',
    summary: 'Liveness',
    description: 'Process is up; version reported. Never gated.',
    tags: ['health'],
    responses: {
      200: { description: 'Liveness', schema: HealthzResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'get',
    path: '/readyz',
    operationId: 'readyz',
    summary: 'Readiness',
    description: 'Data dirs opened, registry restored, catalogs attached. 503 + the bootstrap stage while the D20 first-run bootstrap runs.',
    tags: ['health'],
    responses: {
      200: { description: 'Readiness', schema: ReadyzResponseSchema },
      503: { description: 'Bootstrap running / failed', schema: ReadyzResponseSchema },
      ...errors(internal()),
    },
  },
  {
    method: 'get',
    path: '/api/metrics',
    operationId: 'getMetrics',
    summary: 'Prometheus metrics exposition (§4/§15 observability)',
    description:
      'The §4/§15 series in Prometheus text format (version 0.0.4): queue depth per lane, job ' +
      'throughput/failure by state, per-module request latency + error counts, corpus pass rates, ' +
      'engine pool RSS + GC stats, sync progress, and the expression-failure WARN dedup counters. ' +
      'Mounted only when a metrics registry is bound (the production assembly always binds one).',
    tags: ['health'],
    responses: {
      200: {
        description: 'Metrics exposition (text/plain, Prometheus version 0.0.4)',
        schema: z.string(),
        contentType: 'text/plain; version=0.0.4; charset=utf-8',
      },
      ...errors(internal()),
    },
  },
];

/** `catalogSearch` → `CatalogSearch` (component-name prefix helper). */
function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

type MutableSchema = Record<string, unknown>;

/** Rewrite `#/$defs/X` refs to `#/components/schemas/X` (recursive). */
function rewriteRefs(node: unknown, seen: Set<object>): void {
  if (node === null || typeof node !== 'object' || seen.has(node)) {
    return;
  }
  seen.add(node);
  const record = node as MutableSchema;
  if (typeof record['$ref'] === 'string' && record['$ref'].startsWith('#/$defs/')) {
    record['$ref'] = `#/components/schemas/${record['$ref'].slice('#/$defs/'.length)}`;
  }
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === 'object') {
      rewriteRefs(value, seen);
    }
  }
}

/** Rewrite `#/$defs/<old>` refs per a rename map (recursive). */
function applyDefRenames(node: unknown, renames: ReadonlyMap<string, string>, seen: Set<object>): void {
  if (node === null || typeof node !== 'object' || seen.has(node)) {
    return;
  }
  seen.add(node);
  const record = node as MutableSchema;
  const ref: unknown = record['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/$defs/')) {
    const key: string = ref.slice('#/$defs/'.length);
    const renamed: string | undefined = renames.get(key);
    if (renamed !== undefined) {
      record['$ref'] = `#/$defs/${renamed}`;
    }
  }
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === 'object') {
      applyDefRenames(value, renames, seen);
    }
  }
}

/**
 * Rename zod's auto-generated `$defs` keys (`__schemaN`) to a stable
 * per-call-site prefix. zod names reused subschemas PER CONVERSION, so
 * one operation's `__schema0` is an unrelated schema to another's —
 * hoisting both into the shared `components.schemas` under the same
 * auto-name would corrupt one of them (first write wins). A prefix
 * derived from the operation makes every hoisted name unique.
 */
function prefixGeneratedDefs(converted: MutableSchema, defsPrefix: string | undefined): void {
  if (defsPrefix === undefined) {
    return;
  }
  const defs = converted['$defs'];
  if (defs === undefined || typeof defs !== 'object') {
    return;
  }
  const renames: Map<string, string> = new Map();
  for (const key of Object.keys(defs as Record<string, unknown>)) {
    const m: RegExpExecArray | null = /^__schema(\d+)$/.exec(key);
    if (m !== null) {
      renames.set(key, `${defsPrefix}${m[1] as string}`);
    }
  }
  if (renames.size === 0) {
    return;
  }
  const renamed: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(defs as Record<string, unknown>)) {
    renamed[renames.get(key) ?? key] = def;
  }
  converted['$defs'] = renamed;
  applyDefRenames(converted, renames, new Set<object>());
}

/**
 * Convert one zod schema, stripping `$schema`, renaming auto-generated
 * `$defs` keys to the per-call-site prefix, and rewriting `$defs` refs
 * to `#/components/schemas/…`.
 */
function convertSchema(
  schema: z.ZodType,
  io: 'input' | 'output',
  defsPrefix?: string,
): MutableSchema {
  const converted = z.toJSONSchema(schema, { io, reused: 'ref', unrepresentable: 'any' }) as MutableSchema;
  delete converted['$schema'];
  prefixGeneratedDefs(converted, defsPrefix);
  rewriteRefs(converted, new Set<object>());
  return converted;
}

/**
 * PATH PARAMETERS. Each id kind is declared with the SAME zod schema
 * the route parses it with (app.ts `parseOr400`), keyed by path prefix
 * — so a route added under a known prefix inherits the right id shape,
 * and a templated path under an unknown prefix fails generation instead
 * of silently borrowing another resource's id format.
 */
const PATH_ID_PARAMS: readonly {
  readonly prefix: string;
  readonly name: 'id' | 'moduleId';
  readonly schema: z.ZodType;
  readonly description: string;
}[] = [
  { prefix: '/api/modules/', name: 'id', schema: ModuleIdSchema, description: 'Module id (32 lowercase hex, §5)' },
  { prefix: '/api/catalog/', name: 'id', schema: ModuleIdSchema, description: 'Catalog id = its module id (32 lowercase hex, §5)' },
  { prefix: '/api/sync/catalog/', name: 'id', schema: ModuleIdSchema, description: 'Catalog id = its module id (32 lowercase hex, §5)' },
  { prefix: '/api/accounts/', name: 'moduleId', schema: ModuleIdSchema, description: 'Module id (32 lowercase hex, §5)' },
  { prefix: '/api/jobs/', name: 'id', schema: JobIdSchema, description: 'Job id (the queue row id, a decimal integer string such as "12")' },
  { prefix: '/api/library/', name: 'id', schema: JobIdSchema, description: 'Library file id (the library row id, a decimal integer string such as "7")' },
  {
    prefix: '/api/favorites/',
    name: 'id',
    schema: FavoriteIdSchema,
    description:
      'Favorite id = LowerCase(ModuleID + Link): the 32-hex module id followed by the ASCII-lowercased manga ' +
      'link, e.g. `0123…cdefhttps://example.org/manga/x`. Percent-encode the WHOLE id as one path segment ' +
      '(`/` → `%2F`); an unknown id is 404.',
  },
];

function pathParameters(path: string): unknown[] {
  const names: string[] = [...path.matchAll(/\{([A-Za-z]+)\}/g)].map((m): string => m[1] as string);
  return names.map((name): unknown => {
    const rule = PATH_ID_PARAMS.find((r): boolean => r.name === name && path.startsWith(r.prefix));
    if (rule === undefined) {
      throw new Error(`openapi: no path-parameter rule for {${name}} in ${path} — declare it in PATH_ID_PARAMS`);
    }
    return {
      name,
      in: 'path',
      required: true,
      schema: convertSchema(rule.schema, 'input'),
      description: rule.description,
    };
  });
}

/**
 * zod query object → OpenAPI `parameters` entries. The converted
 * schema's `$defs` (any reused subschema — e.g. when the zod object
 * carries a `.refine`, zod $defs EVERY property) are hoisted into the
 * document's components under the operation-unique prefix.
 */
function queryParameters(
  query: z.ZodType,
  defsPrefix: string,
  hoist: (converted: MutableSchema) => void,
): unknown[] {
  const json = convertSchema(query, 'input', defsPrefix);
  hoist(json);
  const properties = (json['properties'] ?? {}) as Record<string, MutableSchema>;
  const required = new Set((json['required'] as readonly string[] | undefined) ?? []);
  return Object.entries(properties).map(([name, schema]) => ({
    name,
    in: 'query',
    required: required.has(name),
    // Query values arrive as strings and are coerced by the zod schema.
    schema: { ...schema, description: schema['description'] ?? 'string-coerced on the wire' },
  }));
}

export interface OpenApiDocument {
  readonly openapi: '3.1.0';
  readonly info: {
    readonly title: string;
    readonly version: string;
    readonly description: string;
  };
  readonly servers: readonly { readonly url: string }[];
  readonly tags: readonly { readonly name: string; readonly description: string }[];
  readonly paths: Record<string, Record<string, unknown>>;
  readonly webhooks: Record<string, Record<string, unknown>>;
  /** The `/ws` event stream (OpenAPI has no WebSocket object). */
  readonly 'x-websocket': Record<string, unknown>;
  readonly components: {
    readonly schemas: Record<string, unknown>;
    readonly securitySchemes: Record<string, unknown>;
  };
}

/**
 * The OpenAPI 3.1 `webhooks` section: one POST per event class the ONE
 * configured webhook receives, its body the generated envelope component.
 */
function webhookDocs(): Record<string, Record<string, unknown>> {
  const docs: Record<string, Record<string, unknown>> = {};
  for (const hook of WEBHOOKS) {
    docs[hook.event] = {
      post: {
        operationId: `webhook${hook.component.slice('Webhook'.length)}`,
        summary: hook.summary,
        description:
          `${hook.description} Delivered as a JSON POST to the URL set in PUT /api/settings/webhook; ` +
          'fire-and-forget with up to 3 attempts (any non-2xx answer or a timeout is a failed attempt), ' +
          'then dropped — the inbox stays the source of truth.',
        tags: ['webhooks'],
        parameters: [
          {
            name: 'X-FMD-Signature',
            in: 'header',
            required: false,
            description:
              '`sha256=<hex>`: HMAC-SHA256 of the raw body bytes under the configured webhook secret; ' +
              'absent when no secret is set.',
            schema: { type: 'string', pattern: '^sha256=[0-9a-f]{64}$' },
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: `#/components/schemas/${hook.component}` } } },
        },
        responses: {
          '2XX': { description: 'Accepted by the receiver (the body is ignored)' },
        },
      },
    };
  }
  return docs;
}

/**
 * Deterministically assemble the document: stable operation order (the
 * OPERATIONS table), sorted component keys — the committed snapshot is
 * byte-stable across runs.
 */
export function generateOpenApiDocument(version: string): OpenApiDocument {
  const components: Record<string, unknown> = {};
  const paths: Record<string, Record<string, unknown>> = {};

  const hoist = (converted: MutableSchema): void => {
    const defs = converted['$defs'];
    if (defs !== undefined && typeof defs === 'object') {
      for (const [name, def] of Object.entries(defs as Record<string, unknown>)) {
        if (!(name in components)) {
          components[name] = def;
        }
      }
      delete converted['$defs'];
    }
  };

  for (const [schema, id] of REGISTRY) {
    if (!(id in components)) {
      // Converting a registry-registered schema at the root yields
      // `{ $ref: '#/$defs/<id>', $defs: { <id>: <definition> } }` —
      // the component IS the definition, not a self-pointer. Sibling
      // `$defs` entries (auto-named subschemas the definition
      // references, e.g. ProxySettings' property unions) are hoisted
      // too — under the registry id's prefix, never zod's colliding
      // `__schemaN` auto-names — or the refs inside the definition
      // would dangle.
      const converted = convertSchema(schema, 'input', id);
      const defs = converted['$defs'];
      const self =
        defs !== undefined && typeof defs === 'object' ? (defs as Record<string, unknown>)[id] : undefined;
      if (self !== undefined) {
        components[id] = self;
        if (defs !== undefined && typeof defs === 'object') {
          for (const [name, def] of Object.entries(defs as Record<string, unknown>)) {
            if (name !== id && !(name in components)) {
              components[name] = def;
            }
          }
        }
        delete converted['$defs'];
      } else {
        components[id] = converted;
      }
    }
  }

  for (const op of OPERATIONS) {
    // Any POST/PUT/DELETE can be refused by the body parser before its
    // handler runs — even one that reads no body — so each declares the
    // 400 (an operation's own 400 entry, when present, already says so).
    const opResponses: Readonly<Record<string, ResponseEntry>> =
      BODY_METHODS.has(op.method) && op.responses['400'] === undefined
        ? { ...op.responses, ...errors(errorResponse(400, `Unreadable request: ${BODY_REFUSAL}`)) }
        : op.responses;
    const responses: Record<string, unknown> = {};
    for (const status of Object.keys(opResponses).map(Number).sort((a, b) => a - b)) {
      const entry = opResponses[String(status)];
      if (entry === undefined) {
        continue;
      }
      const response: Record<string, unknown> = { description: entry.description };
      if (entry.schema !== undefined) {
        const converted = convertSchema(
          entry.schema,
          'output',
          `${capitalize(op.operationId)}${status}Response`,
        );
        hoist(converted);
        response['content'] = { [entry.contentType ?? 'application/json']: { schema: converted } };
      }
      responses[String(status)] = response;
    }

    const operation: Record<string, unknown> = {
      operationId: op.operationId,
      summary: op.summary,
      description: op.description,
      tags: [...op.tags],
      responses,
    };
    const parameters = [
      ...pathParameters(op.path),
      ...(op.query !== undefined
        ? queryParameters(op.query, `${capitalize(op.operationId)}Query`, hoist)
        : []),
    ];
    if (parameters.length > 0) {
      operation['parameters'] = parameters;
    }
    const content: Record<string, unknown> = {};
    if (op.body !== undefined) {
      const converted = convertSchema(op.body, 'input', `${capitalize(op.operationId)}Body`);
      hoist(converted);
      content['application/json'] = { schema: converted };
    }
    if (op.multipartUpload === true) {
      content['multipart/form-data'] = { schema: MULTIPART_UPLOAD_SCHEMA };
    }
    if (Object.keys(content).length > 0) {
      operation['requestBody'] = { required: op.bodyRequired ?? true, content };
    }
    // No operation carries `security`: the optional-password gate was
    // removed (owner decision 2026-11) — every route serves
    // unauthenticated (*arr auth-None semantics) and the R4 bearer
    // token is merely ACCEPTED wherever presented (securitySchemes
    // documents it for script authors).
    const pathEntry = paths[op.path] ?? {};
    paths[op.path] = pathEntry;
    pathEntry[op.method] = operation;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'fmd-web API',
      version,
      description:
        'fmd-web server API (DESIGN.md §10). Contract-based: every schema here is generated from ' +
        'the zod source of truth (server/src/api/schemas.ts); the committed snapshot ' +
        '(server/src/api/openapi.snapshot.json) fails CI on unintended drift. ' +
        'Errors use one typed envelope: { error: { code, message, details? } }. ' +
        'Every route sits behind the network guard (a reverse proxy is REQUIRED — docs/REVERSE-PROXY.md): ' +
        'a peer that is neither loopback nor in FMD_TRUSTED_PROXIES gets 403 `forbidden` ' +
        '(details.reason `untrusted_peer`), a Host / X-Forwarded-Host that is not FMD_PUBLIC_ORIGIN gets ' +
        '421 `misdirected_request`, and a state-changing request whose Origin is not the app\'s own gets ' +
        '403 `forbidden` (details.reason `cross_origin`). Scripts send no Origin header and are unaffected. ' +
        'GET/HEAD /healthz and /readyz are exempt.',
    },
    servers: [{ url: '/' }],
    tags: [
      { name: 'modules', description: 'Module registry + options (§5.1, §5.10)' },
      { name: 'sync', description: 'FMD2 lua/ tree + FMD2-DB catalog sync (§2, §6)' },
      { name: 'catalog', description: 'Catalog browse/search over read-only attached dbs (§6.4–§6.6) + the §6.8 live-scrape fallback' },
      { name: 'info', description: 'Live module info, normalized (§5.8)' },
      { name: 'jobs', description: 'Download job queue (§7.1) with idempotent create' },
      { name: 'auth', description: 'The R4 single app-wide API token — the app\'s only credential (no user auth: front with Authelia/Authentik/PocketID via reverse proxy)' },
      { name: 'health', description: 'Liveness/readiness probes' },
      { name: 'spec', description: 'The served OpenAPI document (GET /api/openapi.json)' },
      { name: 'webhooks', description: 'The outbound webhook deliveries (the `webhooks` section)' },
    ],
    paths,
    webhooks: webhookDocs(),
    'x-websocket': {
      path: '/ws',
      description:
        'The live event stream (docs/API.md "Polling vs WS subscribe"). Open `/ws` (token as `?token=` ' +
        'or `Authorization: Bearer`; a foreign Origin is 403) and send a `WsClientMessage` hello on every ' +
        'open — with `lastEventId` + `epoch` from the last frame seen to backfill what was missed. The ' +
        'server sends `WsServerMessage` frames: `event` (a Job snapshot), `sync` (catalog install ' +
        'progress), `notice` (the `chapter.new` / `job.failed` webhook payloads), `gap` and `resync` ' +
        '(refetch REST state). Every frame is one JSON text message.',
      clientMessage: { $ref: '#/components/schemas/WsClientMessage' },
      serverMessage: { $ref: '#/components/schemas/WsServerMessage' },
    },
    components: {
      schemas: components,
      securitySchemes: {
        bearerToken: {
          type: 'http',
          scheme: 'bearer',
          description:
            'R4 SINGLE app-wide API token (Sonarr/Radarr model): `Authorization: Bearer <token>`. ' +
            'One value per deployment — auto-generated on first start (an *arr-style script ' +
            'key), rotated in Settings → API (regenerate) or pinned via FMD_WEB_API_TOKEN ' +
            '(env > settings). The app\'s ONLY credential (the optional-password mode was ' +
            'removed): every route serves unauthenticated (*arr auth-None semantics — put ' +
            'Authelia/Authentik/PocketID via reverse proxy in front for user auth) and the ' +
            'token is ACCEPTED wherever presented. Constant-time verified; never ' +
            'multiple/per-user tokens.',
        },
      },
    },
  };
}

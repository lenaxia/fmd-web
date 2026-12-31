/**
 * Shared wire schemas (DESIGN.md §10 + D19) — THE single zod source for
 * every payload that crosses more than one package boundary:
 *
 * - REST/WS-shared payloads (`Job`, `Timestamp`, job states): the §10
 *   REST routes, the WS hub event frames and the SPA all validate
 *   against THIS module — server/src/api re-exports instead of
 *   redefining, so a REST change cannot drift away from the WS frames
 *   that carry the same job snapshots.
 * - The `/ws` client↔hub protocol (D19): `hello` (reconnect cursor),
 *   `event` (job snapshot, live or backfill), `gap` (slow-consumer
 *   drop-oldest marker, D21) and `resync` (requested replay window is
 *   outside the ring buffer). The hub routes are not expressible in the
 *   OpenAPI snapshot, so these schemas are the machine-readable contract
 *   for that surface.
 *
 * Types are always INFERRED (`z.infer`) — nothing is hand-duplicated.
 */
import { z } from 'zod';

// ── REST/WS-shared payload primitives (§9/§10) ───────────────────────

/** RFC 3339 UTC timestamp (ISO strings as produced by toISOString()). */
export const TimestampSchema = z.iso.datetime({ offset: false });
export type TimestampT = z.infer<typeof TimestampSchema>;

/** Job states (§7.1 persisted state machine). */
export const JobStateSchema = z.enum(['queued', 'running', 'retry', 'done', 'failed', 'cancelled']);
export type JobStateT = z.infer<typeof JobStateSchema>;

/**
 * Failure kinds carried by `state = failed` (§4/§7.3 — the typed
 * classification a `→ failed` transition REQUIRES, enforced by the
 * state machine). Surfaced on failed job rows so the triage surface
 * can group by cause without re-deriving it from error text.
 */
export const JobFailureKindSchema = z.enum(['worker_stalled', 'engine_oom', 'net', 'pack']);
export type JobFailureKindT = z.infer<typeof JobFailureKindSchema>;

/**
 * Where a failure came from, set at the source (module_error | network
 * | antibot | engine | storage | policy — see `JobFailureCause` in types.ts).
 */
export const JobFailureCauseSchema = z.enum(['module_error', 'network', 'antibot', 'engine', 'storage', 'policy']);
export type JobFailureCauseT = z.infer<typeof JobFailureCauseSchema>;

/** [plain-errors] `ErrorCause` (types.ts): the job vocabulary plus `proxy`. */
export const ErrorCauseSchema = z.enum(['module_error', 'network', 'antibot', 'engine', 'storage', 'policy', 'proxy']);
export type ErrorCauseT = z.infer<typeof ErrorCauseSchema>;

/**
 * A download job's `payload`: the fields the enqueue stored (1.0 battery
 * API-02 — the spec used to say only "an object", so scripts cast
 * `payload.chapterLink`). Every field is optional on the wire and the
 * object stays open: rows written by older builds keep parsing.
 */
export const JobPayloadSchema = z.looseObject({
  moduleId: z.string().optional(),
  /** Manga page URL the chapter belongs to. */
  mangaUrl: z.string().optional(),
  mangaTitle: z.string().optional(),
  chapterLink: z.string().optional(),
  chapterName: z.string().optional(),
  /** 1-based list position (FMD2 %NUMBERING%). */
  chapterPosition: z.number().optional(),
  mangaKey: z.string().optional(),
  /** Per-job save-to override (relative to the library root). */
  saveTo: z.string().optional(),
});
export type JobPayloadT = z.infer<typeof JobPayloadSchema>;

/**
 * A job's latest `progress` snapshot. `stage` is the pipeline step
 * (prepare | download | pack | finalize), `done`/`total` count pages,
 * `rate` is the recent image byte rate, and `libraryPath` is the
 * finished file (relative to the library root) once the job is done.
 * Open like the payload: an unknown key is never a parse failure.
 */
export const JobProgressSchema = z.looseObject({
  stage: z.string().optional(),
  done: z.number().optional(),
  total: z.number().optional(),
  rate: z.number().optional(),
  libraryPath: z.string().optional(),
});
export type JobProgressT = z.infer<typeof JobProgressSchema>;

/** The §9 `job` row projection shared by REST `/api/jobs*` and every WS event frame. */
export const JobSchema = z.object({
  id: z.string(),
  type: z.literal('download'),
  moduleId: z.string(),
  /**
   * The registry display name of `moduleId`, joined at read/publish
   * time so no surface renders the raw 32-hex module id. Additive:
   * absent when the module is no longer installed.
   */
  siteName: z.string().optional(),
  payload: JobPayloadSchema,
  state: JobStateSchema,
  priority: z.number().int(),
  progress: JobProgressSchema.optional(),
  error: z.string().optional(),
  idempotencyKey: z.string().optional(),
  /**
   * Add-as-stopped hold (FMD2 cbAddAsStopped parity): `true` while the
   * queued row must NOT be claimed by the download lane — the state
   * stays `queued` and the hold only lifts via the resume endpoint.
   */
  paused: z.boolean().optional(),
  /**
   * The typed §4/§7.3 failure classification — present on `failed`
   * rows only (the state machine requires it on `→ failed`). Additive:
   * absent on every other state, so older frames/clients keep parsing.
   */
  failureKind: JobFailureKindSchema.optional(),
  /**
   * Where the failure came from, set at the source (module_error |
   * network | antibot | engine | storage | policy) — `failed` rows only.
   * Additive: absent on rows recorded before it existed (triage then
   * falls back to the error text) and on every other state.
   */
  failureCause: JobFailureCauseSchema.optional(),
  createdAt: TimestampSchema,
  /**
   * Strictly increasing per job (every write advances it by at least
   * 1 ms): the row's version. Clients merging WS snapshots and REST
   * pages keep whichever is newer by it.
   */
  updatedAt: TimestampSchema,
});
export type JobT = z.infer<typeof JobSchema>;

// ── downloads queue display ladder (v0.4.3 ordering fix) ─────────────
//
// Owner pain: the download queue rendered in raw creation/id order, so a
// running download buried under newer queued/failed/done rows as the
// queue grew. THE fix is this ONE deterministic ladder, shared by every
// place a job list is assembled — the server's two `list()`
// implementations (page order) and the SPA's render (WS patches re-sort
// live between refetches) import it from here; nothing re-implements it
// locally (the §5 single-source rule).

/**
 * Structural input of the queue ladder: every job projection in the tree
 * satisfies it (the wire `Job`, the API-layer `JobRecord`, the SQLite
 * lane's internal rows with epoch-ms timestamps). `updatedAt` is the
 * row's LAST transition — the running row's start, the done row's
 * finish — so "newest first" reads as "most recently moved first".
 */
export interface JobDisplayRankInput {
  readonly state: JobStateT;
  readonly paused?: boolean | undefined;
  readonly id: string;
  readonly createdAt: string | number;
  readonly updatedAt: string | number;
}

/**
 * The ladder tiers (ascending = display order):
 *
 *   0 running          — what's moving NOW, always first
 *   1 failed           — needs attention (the triage instinct)
 *   2 queued + held    — paused, awaiting the user (`paused: true`)
 *   3 queued / retry   — will proceed on their own
 *   4 done, cancelled  — terminal history
 */
export function jobDisplayTier(job: Pick<JobDisplayRankInput, 'state' | 'paused'>): number {
  switch (job.state) {
    case 'running':
      return 0;
    case 'failed':
      return 1;
    case 'queued':
      return job.paused === true ? 2 : 3;
    case 'retry':
      return 3;
    default:
      return 4;
  }
}

function timestampMs(value: string | number): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * The within-tier newest-first key: `updatedAt` (falling back to
 * `createdAt` when unparseable, then 0). Used as the composite cursor's
 * timestamp component by the server's keyset pagination.
 */
export function jobDisplayTimestampMs(job: JobDisplayRankInput): number {
  return timestampMs(job.updatedAt) ?? timestampMs(job.createdAt) ?? 0;
}

/** Final tiebreak: descending id — numeric when both parse, else string. */
function compareIdDesc(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isInteger(na) && Number.isInteger(nb) && na !== nb) {
    return nb - na;
  }
  return a === b ? 0 : a < b ? 1 : -1;
}

/** One row's full position in the ladder: (tier, newest-first ts, id). */
export interface JobDisplayKey {
  readonly tier: number;
  readonly ts: number;
  readonly id: string;
}

export function jobDisplayKey(job: JobDisplayRankInput): JobDisplayKey {
  return { tier: jobDisplayTier(job), ts: jobDisplayTimestampMs(job), id: job.id };
}

/** Compare two ladder keys: tier asc, ts desc, id desc. Total order. */
export function compareJobDisplayKeys(a: JobDisplayKey, b: JobDisplayKey): number {
  if (a.tier !== b.tier) {
    return a.tier - b.tier;
  }
  if (a.ts !== b.ts) {
    return b.ts - a.ts;
  }
  return compareIdDesc(a.id, b.id);
}

/**
 * Sort comparator over job rows — running > failed > paused (held) >
 * queued/retry > terminal history, newest transition first within a
 * tier, id as the final tiebreak. Deterministic: no ties are left to
 * map insertion order.
 */
export function compareJobsByDisplayLadder(a: JobDisplayRankInput, b: JobDisplayRankInput): number {
  return compareJobDisplayKeys(jobDisplayKey(a), jobDisplayKey(b));
}

// ── downloads-tab task actions (FMD2 pmDownload parity, web-adapted) ──

/**
 * Per-job task actions (FMD2 pmDownload menu, frmMain.lfm:5538-5617 —
 * Stop/Resume/Redownload/Enable/Disable) as ONE typed union on a
 * single action route. Web adaptation of the FMD2 semantics:
 *
 * - `pause`   — resume-able stop (miDownloadStop): `queued` gains the
 *   hold (`paused: true`, DISABLED-analog — not claimable); `running`
 *   /`retry` user-cancels (STOP-analog — markers persist, resumable).
 * - `resume`  — the inverse (miDownloadResume): held `queued` lifts
 *   the hold; `cancelled` re-enqueues a FRESH chained attempt that
 *   resumes from the persisted markers.
 * - `retry`   — failed → fresh chained attempt (markers resume).
 * - `redownload` — done → fresh chained attempt (miDownloadRedownload).
 * - `disable` — hold a SCHEDULED-but-not-running row (queued only).
 * - `enable`  — lift that hold (queued+paused only).
 *
 * Every action validates against the state matrix; an illegal
 * application is 409 `conflict` with `{job, action}` details.
 */
export const JobActionTypeSchema = z.enum([
  'pause',
  'resume',
  'retry',
  'redownload',
  'enable',
  'disable',
]);
export type JobActionTypeT = z.infer<typeof JobActionTypeSchema>;

export const JobActionRequestSchema = z.object({ type: JobActionTypeSchema });
export type JobActionRequestT = z.infer<typeof JobActionRequestSchema>;

export const JobActionResponseSchema = z.object({ job: JobSchema });
export type JobActionResponseT = z.infer<typeof JobActionResponseSchema>;

/** DELETE /api/jobs/:id query — `data: true` also removes the artifact. */
export const JobDeleteQuerySchema = z.object({
  data: z.coerce.boolean().optional(),
});
export type JobDeleteQueryT = z.infer<typeof JobDeleteQuerySchema>;

/** Toolbar bulk actions (FMD2 tsDownload toolbar, frmMain.lfm:291-339). */
export const JobBulkActionSchema = z.enum(['pause', 'resume', 'delete']);
export type JobBulkActionT = z.infer<typeof JobBulkActionSchema>;

/**
 * `all` — every job the action legally applies to (pause/resume);
 * `completed` — terminal rows (delete: FMD2 miDownloadDeleteCompleted
 * = RemoveAllFinishedTasks).
 */
export const JobBulkScopeSchema = z.enum(['all', 'completed']);
export type JobBulkScopeT = z.infer<typeof JobBulkScopeSchema>;

export const JobBulkActionRequestSchema = z.object({
  action: JobBulkActionSchema,
  scope: JobBulkScopeSchema.default('all'),
});
export type JobBulkActionRequestT = z.infer<typeof JobBulkActionRequestSchema>;

export const JobBulkActionResponseSchema = z.object({
  action: JobBulkActionSchema,
  scope: JobBulkScopeSchema,
  /** Rows this pass touched (0 on an already-settled queue — idempotent). */
  affected: z.number().int().min(0),
  /** Snapshots: resulting rows for pause/resume, removed rows for delete. */
  jobs: z.array(JobSchema),
});
export type JobBulkActionResponseT = z.infer<typeof JobBulkActionResponseSchema>;

// ── /ws protocol (§10 reconnect + D19 backfill + D21 gap marker) ─────

/**
 * Monotonic event id (decimal string). Ids are assigned by the hub per
 * stream and increase strictly per publish — therefore per job too —
 * and double as the client's backfill cursor (D19).
 */
export const WsEventIdSchema = z.string().regex(/^\d+$/, 'expected a decimal event id');
export type WsEventIdT = z.infer<typeof WsEventIdSchema>;

/**
 * Hub epoch: an opaque token that is fresh for every hub instance (every
 * server start). Event ids restart at 1 with each epoch, so a cursor is
 * only meaningful together with the epoch it was issued in. Every
 * event/sync frame carries the epoch, and a reconnect hello echoes the
 * epoch of its cursor. A cursor without an epoch, or with any other
 * epoch than the hub's own, is never replayed: the hub answers `resync`.
 */
export const WsEpochSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'expected an opaque epoch token');
export type WsEpochT = z.infer<typeof WsEpochSchema>;

/**
 * D19 ring-buffer bounds, published here so server and clients agree
 * on the numbers the `resync` hint is derived from: the hub keeps the
 * LAST `WS_RING_CAPACITY` events per job and drops buffered events
 * older than `WS_RING_MAX_AGE_MS`; a reconnect whose cursor is behind
 * any evicted event cannot be reconstructed and receives `resync`.
 */
export const WS_RING_CAPACITY = 1000;
export const WS_RING_MAX_AGE_MS = 15 * 60 * 1000;

/** Client → hub, sent on EVERY open (D19 backfill cursor). */
export const WsHelloMessageSchema = z.object({
  type: z.literal('hello'),
  /**
   * Last seen event id; omit on a first connect. A hello without a
   * cursor is answered with `resync` followed by the full buffered tail
   * (the client cannot know what it missed, so it refetches).
   */
  lastEventId: WsEventIdSchema.optional(),
  /** The epoch `lastEventId` was issued in (from that event's frame). */
  epoch: WsEpochSchema.optional(),
});
export type WsHelloMessageT = z.infer<typeof WsHelloMessageSchema>;

/** Hub → client: one job-event snapshot (live stream or backfill). */
export const WsJobEventMessageSchema = z.object({
  type: z.literal('event'),
  /** Monotonic event id — the client's backfill cursor (D19). */
  id: WsEventIdSchema,
  /** Current snapshot of the affected job (same schema as REST). */
  job: JobSchema,
  /** The hub epoch the id belongs to (echo it in the next hello). */
  epoch: WsEpochSchema.optional(),
  /**
   * true when the frame is a backfill replay of an already-published
   * event (answering a hello), absent on live frames. Clients keep
   * transient reactions (completion toasts, nav dot) to live frames.
   */
  replay: z.boolean().optional(),
});
export type WsJobEventMessageT = z.infer<typeof WsJobEventMessageSchema>;

/**
 * Hub → client (D21 slow-consumer policy): this connection's outbound
 * queue overflowed and the oldest queued events were dropped (drop-
 * oldest). The client MUST refetch full state and reset its cursor —
 * `fromId`/`toId` bound (inclusive) the contiguous id range it never
 * received on this connection.
 */
export const WsGapMessageSchema = z.object({
  type: z.literal('gap'),
  fromId: WsEventIdSchema,
  toId: WsEventIdSchema,
});
export type WsGapMessageT = z.infer<typeof WsGapMessageSchema>;

/**
 * Hub → client (D19): the hello's cursor cannot be replayed exactly —
 * no cursor at all, a cursor without an epoch or from another hub epoch
 * (a server restart), a cursor ahead of the newest id, or a window
 * outside the ring buffer (last 1000 events per job, 15 min max age).
 * The client must refetch full state; the hub follows the resync with
 * the full buffered tail (`replay: true` frames), which re-seeds the
 * cursor, then live events flow. Also pushed to live connections when a
 * job row is deleted or pruned (no snapshot expresses a delete).
 */
export const WsResyncMessageSchema = z.object({ type: z.literal('resync') });
export type WsResyncMessageT = z.infer<typeof WsResyncMessageSchema>;

// ── catalog provisioning progress (site-first browse, §6.2–§6.3) ─────

/**
 * Fine-grained phases of one catalog provision (the DBUpdaterThread
 * parity surface). `checking` = update check/starting, `downloading` =
 * FMD2-DB 7z blob fetch, `extracting` = 7zz unpack, `installing` =
 * atomic rename imminent, `done`/`failed` = terminal.
 */
export const CatalogSyncPhaseSchema = z.enum([
  'checking',
  'downloading',
  'extracting',
  'installing',
  'done',
  'failed',
]);
export type CatalogSyncPhaseT = z.infer<typeof CatalogSyncPhaseSchema>;

/**
 * Terminal provision outcomes. `no-catalog` is the FMD2-DB 404 case:
 * no prebuilt catalog exists for the site (§6.8 live-scrape territory).
 * `cancelled` is client-side (fetch abort) and never crosses the wire.
 */
export const CatalogSyncOutcomeSchema = z.enum(['updated', 'unchanged', 'failed', 'no-catalog']);
export type CatalogSyncOutcomeT = z.infer<typeof CatalogSyncOutcomeSchema>;

/** One catalog-provision progress snapshot (WS `sync` frame payload). */
export const CatalogSyncProgressSchema = z.object({
  /**
   * Ring-buffer correlation key — `catalog-sync:<moduleId>` (see
   * `catalogSyncJobId`). The hub buffers sync frames under this key
   * exactly like job events, so D19 backfill covers them for free.
   */
  jobId: z.string().min(1),
  moduleId: z.string().min(1),
  phase: CatalogSyncPhaseSchema,
  outcome: CatalogSyncOutcomeSchema.optional(),
  detail: z.string().optional(),
  /** 0..100 when the current phase has a determinate measure. */
  percent: z.number().min(0).max(100).optional(),
});
export type CatalogSyncProgressT = z.infer<typeof CatalogSyncProgressSchema>;

/** The canonical sync-job ring key for one module's catalog provision. */
export const CATALOG_SYNC_JOB_PREFIX = 'catalog-sync:';
export function catalogSyncJobId(moduleId: string): string {
  return `${CATALOG_SYNC_JOB_PREFIX}${moduleId}`;
}

/** Hub → client: one catalog-provision progress snapshot. */
export const WsSyncEventMessageSchema = z.object({
  type: z.literal('sync'),
  /** Monotonic event id — the client's backfill cursor (D19). */
  id: WsEventIdSchema,
  sync: CatalogSyncProgressSchema,
  /** The hub epoch the id belongs to (see the job event frame). */
  epoch: WsEpochSchema.optional(),
  /** true on backfill replays (see the job event frame). */
  replay: z.boolean().optional(),
});
export type WsSyncEventMessageT = z.infer<typeof WsSyncEventMessageSchema>;

// ── headless operator notices (webhook `chapter.new` / `job.failed`) ──

/** Cap on the chapters listed by one `chapter.new` notice (`chapterCount` is exact). */
export const CHAPTER_NEW_LIST_CAP = 100;

/** Cap on the per-job sample riding one coalesced `job.failed` notice. */
export const JOB_FAILED_SAMPLE_CAP = 5;

/**
 * `chapter.new` payload — ONE per favorites check that found new
 * chapters (any check: scheduler sweep, manual check-now, batch), listing
 * them. Fired from the same seam that writes the inbox rows, so a
 * chapter is announced once per favorite — exactly when it enters the
 * inbox. The inbox stays the source of truth.
 */
export const ChapterNewDataSchema = z.object({
  moduleId: z.string().min(1),
  /** Site display name when the module is installed. */
  siteName: z.string().optional(),
  /** The favorite's identity key. */
  mangaKey: z.string().min(1),
  mangaUrl: z.string().min(1),
  /** Series title snapshot (absent when the favorite has none). */
  mangaTitle: z.string().optional(),
  /** When the check detected the chapters (RFC 3339 UTC). */
  detectedAt: TimestampSchema,
  /** Exact number of new chapters this check found. */
  chapterCount: z.number().int().positive(),
  /**
   * The new chapters in live-list order, capped at
   * `CHAPTER_NEW_LIST_CAP` (`chapterCount` > length means truncated).
   * `chapterKey` is the inbox seen identity (POST /api/inbox/ack).
   */
  chapters: z
    .array(z.object({ chapterKey: z.string().min(1), link: z.string().min(1), name: z.string() }))
    .min(1),
});
export type ChapterNewDataT = z.infer<typeof ChapterNewDataSchema>;

/** One failed job inside a coalesced `job.failed` notice. */
export const JobFailedSampleSchema = z.object({
  jobId: z.string().min(1),
  mangaUrl: z.string(),
  mangaTitle: z.string().optional(),
  chapterLink: z.string(),
  chapterName: z.string().optional(),
  failureKind: JobFailureKindSchema,
  /**
   * The typed source of the failure (the job row's `failureCause`);
   * absent when the row recorded none (a failure from before the column
   * existed, or a path that sets no cause).
   */
  failureCause: JobFailureCauseSchema.optional(),
  /** The terminal cause as the job row records it. */
  error: z.string(),
  failedAt: TimestampSchema,
});
export type JobFailedSampleT = z.infer<typeof JobFailedSampleSchema>;

/**
 * `job.failed` payload — terminal download failures coalesced per SITE
 * (module) per window: the window opens on the site's first terminal
 * failure and closes `windowMs` later, emitting ONE notice. A dead site
 * failing 50 chapters produces one notice per window, never 50
 * (DESIGN-NORTHSTAR §2 TRIAGE: grouped by cause, not per-chapter noise).
 */
export const JobFailedDataSchema = z.object({
  moduleId: z.string().min(1),
  siteName: z.string().optional(),
  windowStartedAt: TimestampSchema,
  windowEndedAt: TimestampSchema,
  /** Terminal failures coalesced in the window. */
  failureCount: z.number().int().positive(),
  /** Count per typed cause (the TRIAGE grouping key). */
  failureKinds: z.partialRecord(JobFailureKindSchema, z.number().int().positive()),
  /**
   * Count per typed failure SOURCE (`failureCause`) over the window's
   * failures that carry one — a `policy` count means fmd-web's own
   * outbound policy refused the hops (a configuration fix, not a site
   * outage). Failures without a cause are not counted here.
   */
  failureCauses: z.partialRecord(JobFailureCauseSchema, z.number().int().positive()),
  /** Distinct series affected in the window. */
  affectedSeriesCount: z.number().int().positive(),
  /** The first `JOB_FAILED_SAMPLE_CAP` failures, oldest first. */
  sample: z.array(JobFailedSampleSchema).min(1),
  firstError: z.string(),
  lastError: z.string(),
});
export type JobFailedDataT = z.infer<typeof JobFailedDataSchema>;

/** A headless notice: the same event + payload the webhook delivers. */
export const OperatorNoticeSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('chapter.new'), data: ChapterNewDataSchema }),
  z.object({ event: z.literal('job.failed'), data: JobFailedDataSchema }),
]);
export type OperatorNoticeT = z.infer<typeof OperatorNoticeSchema>;

/** Ring key of one notice class (`notice:chapter.new`, `notice:job.failed`). */
export const NOTICE_RING_PREFIX = 'notice:';

/**
 * Hub → client: one operator notice — the WS counterpart of the
 * `chapter.new` / `job.failed` webhooks, published at the same moment
 * with the same payload. Shares the event id space, the ring buffers
 * (key `notice:<event>`) and the D19 replay rules with job events.
 * Not gated by the webhook toggles: those choose what the ONE webhook
 * delivers; the WS stream is the app's own live feed.
 */
export const WsNoticeMessageSchema = z.object({
  type: z.literal('notice'),
  id: WsEventIdSchema,
  notice: OperatorNoticeSchema,
  epoch: WsEpochSchema.optional(),
  replay: z.boolean().optional(),
});
export type WsNoticeMessageT = z.infer<typeof WsNoticeMessageSchema>;

/** Every server → client frame (discriminated on `type`). */
export const WsServerMessageSchema = z.discriminatedUnion('type', [
  WsJobEventMessageSchema,
  WsSyncEventMessageSchema,
  WsNoticeMessageSchema,
  WsGapMessageSchema,
  WsResyncMessageSchema,
]);
export type WsServerMessageT = z.infer<typeof WsServerMessageSchema>;

/** Every client → hub frame (currently only the D19 hello). */
export const WsClientMessageSchema = z.discriminatedUnion('type', [WsHelloMessageSchema]);
export type WsClientMessageT = z.infer<typeof WsClientMessageSchema>;

// ── outbound webhook payloads (the JSON a receiver is POSTed) ──────────
//
// The zod source for every webhook `data` shape and the envelope around
// it, so the OpenAPI `webhooks` section is generated, never hand-written
// (types.ts aliases its payload types to these).

/** The event-class discriminator riding every envelope's `event` field. */
export const WebhookEventClassSchema = z.enum([
  'chapter.downloaded',
  'chapter.new',
  'favorites.digest',
  'failure.digest',
  'job.failed',
  'health.degraded',
  'health.recovered',
  'webhook.test',
]);
export type WebhookEventClassT = z.infer<typeof WebhookEventClassSchema>;

/**
 * `chapter.downloaded` payload — fires INDIVIDUALLY per finalized
 * chapter (scheduler → download → library → webhook, D1 §1): the
 * arrival feed's push half. The inbox remains the source of truth.
 */
export const ChapterDownloadedDataSchema = z.object({
  moduleId: z.string().min(1),
  /** Series title (or the derived segment when the job carried none). */
  mangaTitle: z.string(),
  /** The favorite-identity canonical URL of the series. */
  mangaUrl: z.string(),
  /** The chapter link — identity per D1 §3 (a chapter IS its link). */
  chapterLink: z.string(),
  /** Chapter label when the job carried one (never a parsed number). */
  chapterName: z.string().optional(),
  /** 1-based list-ordinal position when the job carried one (D1 §7). */
  chapterPosition: z.number().int().positive().optional(),
  /** Finalized artifact file name (basename at the final path). */
  fileName: z.string(),
  /** Absolute library path of the finalized artifact. */
  path: z.string(),
  /** Artifact size in bytes. */
  bytes: z.number().int().nonnegative(),
  /** Archive format extension (zip/cbz/pdf/epub). */
  format: z.string(),
  /** The download job that produced the artifact. */
  jobId: z.string().min(1),
});
export type ChapterDownloadedDataT = z.infer<typeof ChapterDownloadedDataSchema>;

/**
 * `favorites.digest` payload — ONE per completed check sweep (the
 * scheduler's contiguous busy period; a sweep ends when no favorite is
 * due at the current clock time and none is in flight).
 */
export const FavoritesDigestDataSchema = z.object({
  /** RFC 3339 stamp of the sweep's first completed check. */
  startedAt: TimestampSchema,
  /** RFC 3339 stamp of the sweep's last completed check. */
  endedAt: TimestampSchema,
  /** Favorites the sweep checked (skips excluded). */
  favoritesChecked: z.number().int().nonnegative(),
  /** New chapters the sweep found across all favorites. */
  newChaptersFound: z.number().int().nonnegative(),
  /** Chapters the sweep enqueued for auto-download. */
  downloadsQueued: z.number().int().nonnegative(),
  /** Checks that failed in this sweep (count only — the per-site
   * coalesced detail rides `failure.digest`). */
  checkFailures: z.number().int().nonnegative(),
});
export type FavoritesDigestDataT = z.infer<typeof FavoritesDigestDataSchema>;

/**
 * `failure.digest` payload — per-SITE coalesced check failures: a dead
 * site with 50 favorites produces ONE entry per digest window, never
 * 50. The digest window is 15 minutes per site, keyed on the FIRST
 * failure; the entry is emitted when the window closes.
 */
export const FailureDigestDataSchema = z.object({
  moduleId: z.string().min(1),
  /** RFC 3339 stamp of the window's first failure. */
  windowStartedAt: TimestampSchema,
  /** RFC 3339 stamp of the window close (digest emission). */
  windowEndedAt: TimestampSchema,
  /** Total coalesced check failures in the window. */
  failureCount: z.number().int().positive(),
  /** Distinct favorites that failed in the window. */
  affectedFavoritesCount: z.number().int().positive(),
  /** Capped sample of affected favorite keys (identity aid, ≤ 5). */
  affectedFavoritesSample: z.array(z.string()).max(5),
  /** The window's first failure message. */
  firstError: z.string(),
  /** The window's most recent failure message. */
  lastError: z.string(),
});
export type FailureDigestDataT = z.infer<typeof FailureDigestDataSchema>;

/**
 * What a `health.degraded` / `health.recovered` episode is about:
 * - `scheduler_stalled` — favorites are scheduled but no scheduled check
 *   has started for 3 × the shortest interval (+ jitter): the story-68
 *   stall watchdog;
 * - `db_unavailable` — the favorites scheduler could not read the
 *   favorites from the database for several passes in a row (it retries
 *   every 60 s), including a database that fails from boot.
 */
export const HealthCauseSchema = z.enum(['scheduler_stalled', 'db_unavailable']);
export type HealthCauseT = z.infer<typeof HealthCauseSchema>;

/**
 * `health.degraded` payload — ONE per episode: sent when the condition
 * is first detected, never again while it lasts (also not after a
 * restart inside the episode). Its `health.recovered` follows once.
 */
export const HealthDegradedDataSchema = z.object({
  cause: HealthCauseSchema,
  /** RFC 3339 stamp of when the condition began (the first failed pass; the last check start for a stall). */
  since: TimestampSchema,
  /** RFC 3339 stamp of when the condition was detected (this event). */
  detectedAt: TimestampSchema,
  /** Human-readable summary (the matching log line). */
  message: z.string(),
  /** Consecutive scheduler passes that could not list the favorites. */
  failedPasses: z.number().int().nonnegative(),
  /** RFC 3339 stamp of the last scheduled check start (absent = none in this process). */
  lastCheckAt: TimestampSchema.optional(),
  /** The stall threshold (ms) the watchdog applied (stall episodes only). */
  thresholdMs: z.number().int().positive().optional(),
});
export type HealthDegradedDataT = z.infer<typeof HealthDegradedDataSchema>;

/** `health.recovered` payload — ONE per episode, after its `health.degraded`. */
export const HealthRecoveredDataSchema = z.object({
  cause: HealthCauseSchema,
  /** The episode's `since` (same value as its `health.degraded`). */
  since: TimestampSchema,
  /** RFC 3339 stamp of the recovery (the first good pass / scheduled check start). */
  recoveredAt: TimestampSchema,
  /** recoveredAt − since, in ms. */
  durationMs: z.number().int().nonnegative(),
  message: z.string(),
});
export type HealthRecoveredDataT = z.infer<typeof HealthRecoveredDataSchema>;

/** `webhook.test` payload — the sample event the test-send action ships. */
export const WebhookTestDataSchema = z.object({ note: z.string() });
export type WebhookTestDataT = z.infer<typeof WebhookTestDataSchema>;

function webhookEnvelopeSchema<E extends WebhookEventClassT, D extends z.ZodType>(event: E, data: D) {
  return z.object({
    /** The event-class discriminator (consumers switch on this). */
    event: z.literal(event),
    /** RFC 3339 UTC stamp of when the envelope was built. */
    sentAt: TimestampSchema,
    /** The event-class-specific payload. */
    data,
  });
}

/** Every webhook delivery body, one envelope schema per event class. */
export const WEBHOOK_ENVELOPE_SCHEMAS = {
  'chapter.downloaded': webhookEnvelopeSchema('chapter.downloaded', ChapterDownloadedDataSchema),
  'chapter.new': webhookEnvelopeSchema('chapter.new', ChapterNewDataSchema),
  'favorites.digest': webhookEnvelopeSchema('favorites.digest', FavoritesDigestDataSchema),
  'failure.digest': webhookEnvelopeSchema('failure.digest', FailureDigestDataSchema),
  'job.failed': webhookEnvelopeSchema('job.failed', JobFailedDataSchema),
  'health.degraded': webhookEnvelopeSchema('health.degraded', HealthDegradedDataSchema),
  'health.recovered': webhookEnvelopeSchema('health.recovered', HealthRecoveredDataSchema),
  'webhook.test': webhookEnvelopeSchema('webhook.test', WebhookTestDataSchema),
} as const satisfies Record<WebhookEventClassT, z.ZodType>;

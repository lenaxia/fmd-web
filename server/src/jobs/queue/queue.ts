/**
 * SQLite-backed job queue (DESIGN.md §4/§9) — the production
 * `JobQueue` behind the four lanes (info/download/update/sync), each
 * with independent concurrency.
 *
 * §4 SQLite discipline honored end-to-end:
 * - one connection per thread (`openQueueDb`, §connection.ts); nothing
 *   crosses a `worker_threads` boundary;
 * - claiming is a single-writer transaction: `BEGIN IMMEDIATE` +
 *   `UPDATE ... WHERE id = (SELECT ... state IN ('queued','retry') ...)
 *   RETURNING` — a losing claimant waits on `busy_timeout=5000`, then
 *   re-evaluates against the NEW row states, so a job can never be
 *   claimed twice (the stress drill proves this under 16 threads);
 * - WAL auto-checkpoint sized (default 1000 pages, tunable);
 * - progress writes coalesced ≤1 flush/sec/job (`ProgressCoalescer`);
 * - retention prunes terminal jobs after 30 days (§9), injectable
 *   clock for deterministic tests;
 * - `updated_at` is strictly increasing PER ROW: every UPDATE writes
 *   `MAX(@now, updated_at + 1)`, so two writes in the same millisecond
 *   (claim then an instant failure) still order. `updatedAt` is the
 *   row's version — clients merging WS patches and REST pages keep the
 *   newer snapshot by it (TLA+ WsBackfill GuardFix, F1).
 *
 * §7.1: the persisted state machine is enforced by
 * {@link assertJobTransition} — invalid transitions THROW; jobs are
 * resumable across restarts (progress survives in `job.progress`,
 * orphaned `running` rows re-enter the pool as `retry` at recovery).
 */
import type { JobFailureCause, JobFailureKind, JobId, JobState, LaneId } from '@fmd/contract';
import type Database from 'better-sqlite3';
import { systemClock, type SyncClock } from '../../sync/db/rate-budget.js';
import {
  ensureJobSchema,
  openQueueDb,
  parseFailureCause,
  parseFailureKind,
  type OpenQueueDbOptions,
} from './connection.js';
import { ProgressCoalescer, type JobProgress, type CoalescerStats } from './coalesce.js';
import {
  assertJobTransition,
  InvalidJobTransitionError,
  type JobTransitionDetail,
} from './state-machine.js';
import { resolveRetryBackoffPolicy, retryBackoffMs, type RetryBackoffPolicy } from './backoff.js';
import {
  laneForPayload,
  parseJobPayload,
  payloadFingerprint,
  type JobPayload,
} from './payloads.js';

/** §9 retention: terminal job history pruned after 30 days. */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const JOB_STATES: readonly JobState[] = [
  'queued',
  'running',
  'retry',
  'done',
  'failed',
  'cancelled',
];

function isJobState(value: unknown): value is JobState {
  return typeof value === 'string' && (JOB_STATES as readonly unknown[]).includes(value);
}

/** The queue's typed view of one job row (§9 `job`). */
export interface QueueJob {
  readonly id: JobId;
  readonly lane: LaneId;
  readonly payload: JobPayload;
  readonly state: JobState;
  readonly priority: number;
  readonly progress: JobProgress | undefined;
  readonly failureKind: JobFailureKind | undefined;
  /** Where a `failed` row's failure came from (undefined on old rows). */
  readonly failureCause: JobFailureCause | undefined;
  readonly error: string | undefined;
  readonly attempts: number;
  /**
   * cbAddAsStopped parity: a live (queued/retry) row the claim
   * transaction must SKIP until the resume endpoint lifts the hold.
   */
  readonly paused: boolean;
  /**
   * The §10 idempotency key this row was enqueued under (the chained
   * re-enqueue paths — resume/retry/redownload — probe `<key>#<n>`
   * slots with it; undefined for keyless rows).
   */
  readonly idempotencyKey: string | undefined;
  /**
   * [pipe-health] Retry backoff due stamp (epoch ms): a `retry` row
   * with a future stamp is NOT claimable until then (the claim
   * transaction enforces it). Undefined = claimable immediately.
   */
  readonly nextAttemptAt: number | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface EnqueueOptions {
  /** §10 idempotency: same key + same payload ⇒ original job replayed. */
  readonly idempotencyKey?: string;
  /** Higher claims first (ORDER BY priority DESC, id ASC). Default 0. */
  readonly priority?: number;
  /** Add-as-stopped hold: the row is queued but not claimable until resume. */
  readonly paused?: boolean;
}

export interface EnqueueResult {
  readonly job: QueueJob;
  readonly replayed: boolean;
  /**
   * Why the result is a replay: `idempotency-key` = the §10 key already
   * names this row; `live-chapter` = the one-live-job-per-chapter guard
   * returned the chapter's existing live row instead of inserting a
   * duplicate (the request's key, if any, is NOT recorded).
   */
  readonly replayReason?: 'idempotency-key' | 'live-chapter';
}

export interface ClaimOptions {
  /** Claim bookkeeping (§4 watchdog input: `claimed_by`). */
  readonly workerId?: string;
}

export interface QueueListOptions {
  readonly state?: JobState;
  readonly lane?: LaneId;
  readonly limit?: number;
}

/** The lane-agnostic port. `SqliteJobQueue` is the §4 implementation. */
export interface JobQueue {
  enqueue(payload: JobPayload, opts?: EnqueueOptions): EnqueueResult;
  claim(lane: LaneId, opts?: ClaimOptions): QueueJob | undefined;
  transition(jobId: JobId, to: JobState, detail?: JobTransitionDetail): QueueJob;
  cancel(jobId: JobId): QueueJob;
  /**
   * Hand a RUNNING row back to the pool because THIS process is shutting
   * down (SIGTERM drain), not because the attempt failed: running →
   * retry, claimable immediately (no backoff), the claim's attempt
   * refunded, progress (and the work dir's markers) kept — the restart
   * resumes it. Unknown ids throw JobNotFoundError; a non-running row
   * throws InvalidJobTransitionError (both lost races for the lane).
   */
  requeue(jobId: JobId, reason?: string): QueueJob;
  /**
   * Lift the add-as-stopped hold (cbAddAsStopped parity): the paused
   * row becomes claimable again. Terminal rows and unknown ids throw
   * (the API service maps both onto the typed envelope).
   */
  resume(jobId: JobId): QueueJob;
  /**
   * Set the hold (downloads-parity pause/disable): the live row becomes
   * un-claimable (`paused = 1`). Terminal rows and unknown ids throw;
   * holding an already-held row returns it unchanged.
   */
  hold(jobId: JobId): QueueJob;
  /**
   * Delete the row (downloads-parity delete task): any state, returns
   * the pre-delete snapshot. Unknown ids throw. In-flight progress
   * buffers drop with the row.
   */
  remove(jobId: JobId): QueueJob;
  /** The job row last enqueued under `key`, or undefined (§10 lookup). */
  byIdempotencyKey(key: string): QueueJob | undefined;
  /**
   * The download row that best represents one chapter (module, chapter
   * link): its live row if any, else its newest `done` row, else its
   * newest row of any state; undefined when none is retained.
   */
  latestForChapter(moduleId: string, chapterLink: string): QueueJob | undefined;
  /** Coalesced progress (≤1 durable flush/sec/job, §4). */
  updateProgress(jobId: JobId, progress: JobProgress): void;
  /** Current progress: live in-memory snapshot, else the persisted one. */
  progressOf(jobId: JobId): JobProgress | undefined;
  get(jobId: JobId): QueueJob | undefined;
  list(opts?: QueueListOptions): QueueJob[];
  counts(lane?: LaneId): Record<JobState, number>;
  /** §9: prune terminal jobs older than 30 days. Returns rows removed. */
  pruneRetention(now?: number): number;
  /** Crash recovery (§7.1 "resumable across restarts"): orphaned
   * `running` rows (no live claim in THIS instance) → `retry`,
   * progress preserved. Returns rows recovered. */
  recoverOrphans(now?: number): number;
  /**
   * §4 watchdog input: `running` rows whose claim went quiet.
   * Deliberately NOT wired to any requeue (TLA+ JobLifecycle F6): a naive
   * running → retry watchdog double-claims a hung-but-alive handler
   * (MC_mutant_watchdog breaks S1 NoDoubleClaim). Wiring one needs
   * claim-epoch fencing (abort the old handler, fence its outcome) first.
   */
  staleRunningJobs(olderThanMs: number, now?: number): QueueJob[];
  /** Flush buffered progress, then close THIS thread's connection. */
  close(): void;
}

export interface SqliteJobQueueOptions {
  readonly file: string;
  readonly clock?: SyncClock;
  /** Progress flush cadence (default 1000 ms, §4 ≤1/sec/job). */
  readonly flushIntervalMs?: number;
  /** WAL auto-checkpoint pages (default 1000, §4 tunable). */
  readonly walAutocheckpointPages?: number;
  /** Run `recoverOrphans()` at construction (boot-time recovery). */
  readonly recoverOnOpen?: boolean;
  readonly openDbOptions?: OpenQueueDbOptions;
  /**
   * [parity-sweep] M2: terminal-job retention window, read LIVE at
   * every prune (PUT /api/settings/retention applies without restart).
   * Returning ≤ 0 disables pruning (keep forever); absent = the §9
   * fixed 30-day default.
   */
  readonly retentionMs?: () => number;
}

interface JobRow {
  readonly id: number;
  readonly type: JobPayload['type'];
  readonly payload: string;
  readonly state: JobState;
  readonly priority: number;
  readonly progress: string | null;
  readonly failure: string | null;
  readonly failure_cause: string | null;
  readonly error: string | null;
  readonly attempts: number;
  readonly paused: number;
  readonly idempotency_key: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly next_attempt_at: number | null;
}

/** Replay lookup also carries the fingerprint (§10 conflict check). */
type JobRowWithFp = JobRow & { readonly idempotency_fp: string | null };

/** The §10 key a row was enqueued under (undefined when keyless). */
function idempotencyKeyOf(row: JobRow): string | undefined {
  return row.idempotency_key ?? undefined;
}

function parseProgress(raw: string | null): JobProgress | undefined {
  if (raw === null) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('corrupt job row: progress is not a JSON object');
  }
  return parsed as JobProgress;
}

function toQueueJob(row: JobRow): QueueJob {
  if (!isJobState(row.state)) {
    throw new Error(`corrupt job row: unknown state ${JSON.stringify(row.state)}`);
  }
  return {
    id: String(row.id),
    lane: row.type,
    payload: parseJobPayload(row.payload),
    state: row.state,
    priority: row.priority,
    progress: parseProgress(row.progress),
    failureKind: parseFailureKind(row.failure),
    failureCause: parseFailureCause(row.failure_cause),
    error: row.error ?? undefined,
    attempts: row.attempts,
    paused: row.paused !== 0,
    idempotencyKey: idempotencyKeyOf(row),
    nextAttemptAt: row.next_attempt_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Thrown when an idempotency key is reused with a DIFFERENT payload (§10). */
export class IdempotencyConflictError extends Error {
  public readonly key: string;

  public constructor(key: string) {
    super(
      `idempotency key ${JSON.stringify(key)} was already used with a different payload`,
    );
    this.name = 'IdempotencyConflictError';
    this.key = key;
  }
}

/**
 * Thrown by `transition` when the row no longer exists. Rows may be
 * DELETEd in any state (downloads-parity delete task), so for the lane
 * runner this is a LOST RACE — the outcome of a handler whose row the
 * user removed mid-flight simply no longer applies (TLA+ JobLifecycle
 * F2/NEW-2, `MC_fixed`) — never a fatal error.
 */
export class JobNotFoundError extends Error {
  public readonly jobId: JobId;

  public constructor(jobId: JobId) {
    super(`transition target not found: job ${jobId}`);
    this.name = 'JobNotFoundError';
    this.jobId = jobId;
  }
}

function moduleIdOf(payload: JobPayload): string | null {
  if (payload.type === 'download' || payload.type === 'info') {
    return payload.moduleId;
  }
  if (payload.type === 'update' && payload.moduleId !== undefined) {
    return payload.moduleId;
  }
  return null;
}

/** Structural cross-checks zod cannot express per-member. */
function validatePayloadSemantics(payload: JobPayload): void {
  if (payload.type === 'sync' && payload.target === 'catalog' && payload.catalogId === undefined) {
    throw new Error("sync job with target 'catalog' requires catalogId");
  }
}

const SELECT_COLUMNS =
  'id, type, payload, state, priority, progress, failure, failure_cause, error, attempts, paused, idempotency_key, created_at, updated_at, next_attempt_at';

export class SqliteJobQueue implements JobQueue {
  private readonly db: Database.Database;
  private readonly clock: SyncClock;
  private readonly coalescer: ProgressCoalescer;
  /** [parity-sweep] M2: live retention window (≤ 0 = keep forever). */
  private readonly retentionMs?: () => number;
  private closed = false;

  private readonly stmtClaim: Database.Statement;
  private readonly stmtInsert: Database.Statement;
  private readonly stmtNextId: Database.Statement;
  private readonly stmtLiveChapter: Database.Statement;
  private readonly stmtLatestChapter: Database.Statement;
  private readonly stmtRequeue: Database.Statement;
  private readonly stmtByIdempotencyKey: Database.Statement;
  private readonly stmtTransition: Database.Statement;
  private readonly stmtResume: Database.Statement;
  private readonly stmtHold: Database.Statement;
  private readonly stmtRemove: Database.Statement;
  private readonly stmtRecover: Database.Statement;
  private readonly stmtPrune: Database.Statement;
  private readonly stmtGet: Database.Statement;
  private readonly stmtStale: Database.Statement;
  private readonly stmtCountsAll: Database.Statement;
  private readonly stmtCountsLane: Database.Statement;
  private readonly stmtProgress: Database.Statement;

  /** Single-writer claim: IMMEDIATE grabs the write lock up front, so
   * the subquery+UPDATE evaluate atomically against committed state. */
  private readonly claimTx: (lane: LaneId, workerId: string, now: number) => JobRow | undefined;
  private readonly enqueueTx: (input: {
    readonly payload: JobPayload;
    readonly moduleId: string | null;
    readonly fingerprint: string;
    readonly priority: number;
    readonly paused: number;
    readonly now: number;
    readonly idempotencyKey: string | null;
  }) => {
    readonly row: JobRow;
    readonly replayed: boolean;
    readonly replayReason?: 'idempotency-key' | 'live-chapter';
  };

  public constructor(opts: SqliteJobQueueOptions) {
    this.clock = opts.clock ?? systemClock;
    if (opts.retentionMs !== undefined) {
      this.retentionMs = opts.retentionMs;
    }
    this.db = openQueueDb(opts.file, opts.openDbOptions ?? {});
    ensureJobSchema(this.db);
    this.coalescer = new ProgressCoalescer({
      write: (jobId, progress): void => {
        this.db
          .prepare('UPDATE job SET progress = @progress, updated_at = MAX(@now, updated_at + 1) WHERE id = @id')
          .run({ progress: JSON.stringify(progress), now: this.clock.now(), id: Number(jobId) });
      },
      clock: this.clock,
      ...(opts.flushIntervalMs !== undefined
        ? { flushIntervalMs: opts.flushIntervalMs }
        : {}),
    });

    this.stmtClaim = this.db.prepare(
      `UPDATE job SET
         state = 'running',
         claimed_by = @worker,
         claimed_at = @now,
         attempts = attempts + 1,
         next_attempt_at = NULL,
         updated_at = MAX(@now, updated_at + 1)
       WHERE id = (
         SELECT id FROM job
         WHERE type = @lane AND state IN ('queued', 'retry') AND paused = 0
           AND (next_attempt_at IS NULL OR next_attempt_at <= @now)
         ORDER BY priority DESC, id ASC
         LIMIT 1
       )
       RETURNING ${SELECT_COLUMNS}`,
    );
    this.stmtInsert = this.db.prepare(
      `INSERT INTO job
         (id, type, module_id, payload, state, priority, idempotency_key, idempotency_fp, paused, created_at, updated_at)
       VALUES
         (@id, @type, @moduleId, @payload, 'queued', @priority, @key, @fp, @paused, @now, @now)
       RETURNING ${SELECT_COLUMNS}`,
    );
    // Never-reused ids (connection.ts job_id_seq): one WRITE statement
    // allocates the next id past BOTH the persisted high-water mark and
    // every live row (a pre-upgrade db seeds from MAX(id)).
    this.stmtNextId = this.db.prepare(
      `INSERT INTO job_id_seq (k, last)
         VALUES (1, (SELECT COALESCE(MAX(id), 0) FROM job) + 1)
       ON CONFLICT(k) DO UPDATE SET
         last = MAX(last, (SELECT COALESCE(MAX(id), 0) FROM job)) + 1
       RETURNING last`,
    );
    // One-live-job-per-chapter guard (TLA+ JobLifecycle F3/F4/F4b/F5):
    // the live (queued/running/retry) download row for (module, chapter
    // link), if any. The job_type_state index narrows to the live set.
    this.stmtLiveChapter = this.db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM job
       WHERE type = 'download' AND state IN ('queued', 'running', 'retry')
         AND module_id = @moduleId
         AND json_extract(payload, '$.chapterLink') = @chapterLink
       ORDER BY id ASC
       LIMIT 1`,
    );
    this.stmtLatestChapter = this.db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM job
       WHERE type = 'download' AND module_id = @moduleId
         AND json_extract(payload, '$.chapterLink') = @chapterLink
       ORDER BY CASE
                  WHEN state IN ('queued', 'running', 'retry') THEN 0
                  WHEN state = 'done' THEN 1
                  ELSE 2
                END,
                id DESC
       LIMIT 1`,
    );
    this.stmtRequeue = this.db.prepare(
      `UPDATE job SET
         state = 'retry',
         attempts = MAX(attempts - 1, 0),
         next_attempt_at = NULL,
         claimed_by = NULL,
         claimed_at = NULL,
         error = @error,
         progress = COALESCE(@progress, progress),
         updated_at = MAX(@now, updated_at + 1)
       WHERE id = @id AND state = 'running'`,
    );
    this.stmtResume = this.db.prepare(
      `UPDATE job SET paused = 0, updated_at = MAX(@now, updated_at + 1)
       WHERE id = @id AND paused = 1
       RETURNING ${SELECT_COLUMNS}`,
    );
    this.stmtHold = this.db.prepare(
      `UPDATE job SET paused = 1, updated_at = MAX(@now, updated_at + 1)
       WHERE id = @id AND paused = 0
       RETURNING ${SELECT_COLUMNS}`,
    );
    this.stmtRemove = this.db.prepare(`DELETE FROM job WHERE id = @id RETURNING ${SELECT_COLUMNS}`);
    this.stmtByIdempotencyKey = this.db.prepare(
      `SELECT ${SELECT_COLUMNS}, idempotency_fp FROM job WHERE idempotency_key = @key`,
    );
    this.stmtTransition = this.db.prepare(
      `UPDATE job SET
         state = @to,
         failure = @failure,
         failure_cause = @failureCause,
         error = @error,
         progress = COALESCE(@progress, progress),
         next_attempt_at = @nextAttempt,
         updated_at = MAX(@now, updated_at + 1)
       WHERE id = @id AND state = @from`,
    );
    this.stmtRecover = this.db.prepare(
      `UPDATE job SET state = 'retry', claimed_by = NULL, claimed_at = NULL, updated_at = MAX(@now, updated_at + 1)
       WHERE state = 'running'`,
    );
    this.stmtPrune = this.db.prepare(
      `DELETE FROM job
       WHERE state IN ('done', 'failed', 'cancelled') AND updated_at < @cutoff`,
    );
    this.stmtGet = this.db.prepare(`SELECT ${SELECT_COLUMNS} FROM job WHERE id = @id`);
    this.stmtStale = this.db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM job
       WHERE state = 'running' AND claimed_at IS NOT NULL AND claimed_at < @cutoff`,
    );
    this.stmtCountsAll = this.db.prepare('SELECT state, COUNT(*) AS n FROM job GROUP BY state');
    this.stmtCountsLane = this.db.prepare(
      "SELECT state, COUNT(*) AS n FROM job WHERE type = @lane GROUP BY state",
    );
    this.stmtProgress = this.db.prepare('SELECT progress FROM job WHERE id = @id');

    this.claimTx = this.db.transaction(
      (lane: LaneId, workerId: string, now: number): JobRow | undefined => {
        const row: JobRow | undefined = this.stmtClaim.get({
          worker: workerId,
          now,
          lane,
        }) as JobRow | undefined;
        return row;
      },
    );

    this.enqueueTx = this.db.transaction((input): {
      row: JobRow;
      replayed: boolean;
      replayReason?: 'idempotency-key' | 'live-chapter';
    } => {
      if (input.idempotencyKey !== null) {
        const existing = this.stmtByIdempotencyKey.get({ key: input.idempotencyKey }) as
          | JobRowWithFp
          | undefined;
        if (existing !== undefined) {
          if (existing.idempotency_fp !== input.fingerprint) {
            throw new IdempotencyConflictError(input.idempotencyKey);
          }
          return { row: existing, replayed: true, replayReason: 'idempotency-key' };
        }
      }
      // THE enforcement point of "at most one live job per chapter": a
      // download enqueue for a chapter that already has a live row
      // replays that row instead of inserting. It sits inside the insert
      // transaction, so every path that creates download rows (create,
      // batch, favorites auto-download, resume/retry/redownload chains,
      // Resume All, triage retry-all) is covered and none can race past
      // it. Chosen over a UNIQUE partial index because pre-existing dbs
      // may already hold duplicate live rows (index creation would fail
      // at boot); the guard lets those drain naturally.
      if (input.payload.type === 'download') {
        const live = this.stmtLiveChapter.get({
          moduleId: input.payload.moduleId,
          chapterLink: input.payload.chapterLink,
        }) as JobRow | undefined;
        if (live !== undefined) {
          return { row: live, replayed: true, replayReason: 'live-chapter' };
        }
      }
      const { last: id } = this.stmtNextId.get() as { last: number };
      const row: JobRow = this.stmtInsert.get({
        id,
        type: input.payload.type,
        moduleId: input.moduleId,
        payload: JSON.stringify(input.payload),
        priority: input.priority,
        key: input.idempotencyKey,
        fp: input.fingerprint,
        paused: input.paused,
        now: input.now,
      }) as JobRow;
      return { row, replayed: false };
    });

    if (opts.recoverOnOpen === true) {
      this.recoverOrphans();
    }
  }

  public enqueue(payload: JobPayload, opts?: EnqueueOptions): EnqueueResult {
    this.assertOpen();
    validatePayloadSemantics(payload);
    laneForPayload(payload); // discriminant ≡ lane; unreachable throw keeps routing honest
    const priority: number = opts?.priority ?? 0;
    if (!Number.isInteger(priority)) {
      throw new Error(`priority must be an integer, got ${String(priority)}`);
    }
    const { row, replayed, replayReason } = this.enqueueTx({
      payload,
      moduleId: moduleIdOf(payload),
      fingerprint: payloadFingerprint(payload),
      priority,
      paused: opts?.paused === true ? 1 : 0,
      now: this.clock.now(),
      idempotencyKey: opts?.idempotencyKey ?? null,
    });
    return { job: toQueueJob(row), replayed, ...(replayReason !== undefined ? { replayReason } : {}) };
  }

  /** cbAddAsStopped parity: clear the hold; unknown/terminal rows throw. */
  public resume(jobId: JobId): QueueJob {
    this.assertOpen();
    const current: QueueJob | undefined = this.get(jobId);
    if (current === undefined) {
      throw new Error(`resume target not found: job ${jobId}`);
    }
    if (current.state === 'done' || current.state === 'failed' || current.state === 'cancelled') {
      throw new Error(`job ${jobId} is ${current.state} — nothing to resume`);
    }
    if (!current.paused) {
      return current; // idempotent no-op: hold already lifted
    }
    const row = this.stmtResume.get({ id: Number(jobId), now: this.clock.now() }) as
      | JobRow
      | undefined;
    if (row === undefined) {
      // Raced a concurrent resume/cancel — surface the fresh row.
      const fresh: QueueJob | undefined = this.get(jobId);
      if (fresh === undefined) {
        throw new Error(`job ${jobId} vanished after resume (db corruption)`);
      }
      return fresh;
    }
    return toQueueJob(row);
  }

  /** Downloads-parity hold: live row → paused=1; unknown/terminal throw. */
  public hold(jobId: JobId): QueueJob {
    this.assertOpen();
    const current: QueueJob | undefined = this.get(jobId);
    if (current === undefined) {
      throw new Error(`hold target not found: job ${jobId}`);
    }
    if (current.state === 'done' || current.state === 'failed' || current.state === 'cancelled') {
      throw new Error(`job ${jobId} is ${current.state} — cannot hold a terminal row`);
    }
    if (current.paused) {
      return current; // idempotent no-op: hold already set
    }
    const row = this.stmtHold.get({ id: Number(jobId), now: this.clock.now() }) as
      | JobRow
      | undefined;
    if (row === undefined) {
      // Raced a concurrent hold/resume — surface the fresh row.
      const fresh: QueueJob | undefined = this.get(jobId);
      if (fresh === undefined) {
        throw new Error(`job ${jobId} vanished after hold (db corruption)`);
      }
      return fresh;
    }
    return toQueueJob(row);
  }

  /** Downloads-parity delete: any state; returns the pre-delete snapshot. */
  public remove(jobId: JobId): QueueJob {
    this.assertOpen();
    const row = this.stmtRemove.get({ id: Number(jobId) }) as JobRow | undefined;
    if (row === undefined) {
      throw new Error(`remove target not found: job ${jobId}`);
    }
    this.coalescer.take(jobId); // drop any buffered progress with the row
    return toQueueJob(row);
  }

  public claim(lane: LaneId, opts?: ClaimOptions): QueueJob | undefined {
    this.assertOpen();
    const row = this.claimTx(lane, opts?.workerId ?? 'worker', this.clock.now());
    return row === undefined ? undefined : toQueueJob(row);
  }

  public transition(jobId: JobId, to: JobState, detail?: JobTransitionDetail): QueueJob {
    this.assertOpen();
    const current: QueueJob | undefined = this.get(jobId);
    if (current === undefined) {
      throw new JobNotFoundError(jobId);
    }
    assertJobTransition(current.state, to, detail);
    // Terminal transitions carry the coalesced snapshot atomically
    // (single UPDATE), then the buffer drops it.
    const pendingProgress: JobProgress | undefined =
      to === 'done' || to === 'failed' || to === 'cancelled'
        ? this.coalescer.take(jobId)
        : undefined;
    const pendingProgressJson: string | null =
      pendingProgress === undefined ? null : JSON.stringify(pendingProgress);
    const result = this.stmtTransition.run({
      to,
      from: current.state,
      id: Number(jobId),
      failure: to === 'failed' ? (detail?.failureKind ?? null) : null,
      failureCause: to === 'failed' ? (detail?.failureCause ?? null) : null,
      error: detail?.error ?? null,
      progress: pendingProgressJson,
      // [pipe-health] retry rows carry the backoff due stamp; every
      // other transition clears it (claim clears it again as a belt-
      // and-braces for raw-SQL claim paths).
      nextAttempt: to === 'retry' ? (detail?.nextAttemptAt ?? null) : null,
      now: this.clock.now(),
    });
    if (result.changes !== 1) {
      // Raced: another thread moved the row between our read and write.
      const actual: QueueJob | undefined = this.get(jobId);
      if (actual === undefined) {
        throw new JobNotFoundError(jobId);
      }
      throw new InvalidJobTransitionError(actual.state, to);
    }
    const updated: QueueJob | undefined = this.get(jobId);
    if (updated === undefined) {
      throw new Error(`job ${jobId} vanished after transition (db corruption)`);
    }
    return updated;
  }

  public cancel(jobId: JobId): QueueJob {
    return this.transition(jobId, 'cancelled');
  }

  public requeue(jobId: JobId, reason?: string): QueueJob {
    this.assertOpen();
    const current: QueueJob | undefined = this.get(jobId);
    if (current === undefined) {
      throw new JobNotFoundError(jobId);
    }
    assertJobTransition(current.state, 'retry');
    const pending: JobProgress | undefined = this.coalescer.take(jobId);
    const result = this.stmtRequeue.run({
      id: Number(jobId),
      error: reason ?? null,
      progress: pending === undefined ? null : JSON.stringify(pending),
      now: this.clock.now(),
    });
    if (result.changes !== 1) {
      const actual: QueueJob | undefined = this.get(jobId);
      if (actual === undefined) {
        throw new JobNotFoundError(jobId);
      }
      throw new InvalidJobTransitionError(actual.state, 'retry');
    }
    const updated: QueueJob | undefined = this.get(jobId);
    if (updated === undefined) {
      throw new Error(`job ${jobId} vanished after requeue (db corruption)`);
    }
    return updated;
  }

  public updateProgress(jobId: JobId, progress: JobProgress): void {
    this.assertOpen();
    this.coalescer.update(jobId, progress);
  }

  public progressOf(jobId: JobId): JobProgress | undefined {
    this.assertOpen();
    const live: JobProgress | undefined = this.coalescer.peek(jobId);
    if (live !== undefined) {
      return live;
    }
    const row = this.stmtProgress.get({ id: Number(jobId) }) as
      | { progress: string | null }
      | undefined;
    if (row === undefined) {
      return undefined;
    }
    return parseProgress(row.progress);
  }

  public get(jobId: JobId): QueueJob | undefined {
    this.assertOpen();
    const row = this.stmtGet.get({ id: Number(jobId) }) as JobRow | undefined;
    return row === undefined ? undefined : toQueueJob(row);
  }

  /**
   * The newest job row holding `key` (§10 idempotent re-enqueue support:
   * a TERMINAL replay may be superseded by a fresh attempt whose key is
   * chained off the original — the API adapter probes this to pick the
   * chain slot). `undefined` when the key was never used.
   */
  public byIdempotencyKey(key: string): QueueJob | undefined {
    this.assertOpen();
    const row = this.stmtByIdempotencyKey.get({ key }) as JobRowWithFp | undefined;
    return row === undefined ? undefined : toQueueJob(row);
  }

  public latestForChapter(moduleId: string, chapterLink: string): QueueJob | undefined {
    this.assertOpen();
    const row = this.stmtLatestChapter.get({ moduleId, chapterLink }) as JobRow | undefined;
    return row === undefined ? undefined : toQueueJob(row);
  }

  public list(opts?: QueueListOptions): QueueJob[] {
    this.assertOpen();
    const fragments: string[] = [];
    const params: Record<string, string | number> = {};
    if (opts?.state !== undefined) {
      fragments.push('state = @state');
      params.state = opts.state;
    }
    if (opts?.lane !== undefined) {
      fragments.push('type = @lane');
      params.lane = opts.lane;
    }
    const where: string = fragments.length === 0 ? '' : ` WHERE ${fragments.join(' AND ')}`;
    const limit: number = opts?.limit ?? 200;
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM job${where} ORDER BY updated_at DESC, id DESC LIMIT @limit`,
      )
      .all({ ...params, limit }) as JobRow[];
    return rows.map(toQueueJob);
  }

  public counts(lane?: LaneId): Record<JobState, number> {
    this.assertOpen();
    const counts: Record<JobState, number> = {
      queued: 0,
      running: 0,
      retry: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    };
    const rows = (
      lane === undefined
        ? this.stmtCountsAll.all()
        : this.stmtCountsLane.all({ lane })
    ) as Array<{ state: string; n: number }>;
    for (const row of rows) {
      if (isJobState(row.state)) {
        counts[row.state] = row.n;
      }
    }
    return counts;
  }

  public pruneRetention(now: number = this.clock.now()): number {
    this.assertOpen();
    // [parity-sweep] M2: the live provider wins (PUT /api/settings/retention
    // applies on the NEXT sweep); ≤ 0 keeps every terminal row forever.
    const windowMs: number = this.retentionMs !== undefined ? this.retentionMs() : RETENTION_MS;
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      return 0;
    }
    const result = this.stmtPrune.run({ cutoff: now - windowMs });
    return result.changes;
  }

  public recoverOrphans(now: number = this.clock.now()): number {
    this.assertOpen();
    const result = this.stmtRecover.run({ now });
    return result.changes;
  }

  public staleRunningJobs(olderThanMs: number, now: number = this.clock.now()): QueueJob[] {
    this.assertOpen();
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error('olderThanMs must be ≥ 0');
    }
    const rows = this.stmtStale.all({ cutoff: now - olderThanMs }) as JobRow[];
    return rows.map(toQueueJob);
  }

  /** Coalescer observability (write-count assertions in the drill). */
  public coalescerStats(): CoalescerStats {
    return this.coalescer.stats();
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    // §4 shutdown order: flush coalesced progress, then close the
    // connection this thread owns.
    this.coalescer.flushAll();
    void this.coalescer.dispose();
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('job queue is closed');
    }
  }
}

// ── lane runner: independent per-lane concurrency (§4) ──────────────

/** What a lane handler decided for its job (typed — no throw-based flow). */
export type LaneHandlerOutcome =
  | { readonly type: 'done' }
  | {
      /** Request another attempt (§7.1 running → retry). */
      readonly type: 'retry';
      readonly error?: string;
      /** Failure kind if this was the last allowed attempt (default `net`). */
      readonly exhaustedKind?: JobFailureKind;
      /** Where this attempt's failure came from (recorded if it was the last). */
      readonly cause?: JobFailureCause;
    }
  | {
      readonly type: 'failed';
      readonly kind: JobFailureKind;
      readonly error?: string;
      /** Where the failure came from, set at the source (story 25). */
      readonly cause?: JobFailureCause;
    }
  | {
      /**
       * The handler was stopped by a process shutdown (SIGTERM drain),
       * not by a failure: the row goes back to the pool resumable
       * ({@link JobQueue.requeue}) — never `failed`, never an attempt.
       */
      readonly type: 'interrupted';
      readonly reason?: string;
    };

export interface LaneHandlerContext {
  /** Record progress; also resets the lane's stall watchdog. Dropped once the handler is fenced. */
  setProgress(progress: JobProgress): void;
  /**
   * Aborted by the lane's stall watchdog ({@link LaneRunnerLaneOptions.stallTimeoutMs}).
   * The handler must stop its work and skip every side effect left; its
   * outcome is ignored from then on. Absent when a handler is driven
   * directly (unit drills).
   */
  readonly signal?: AbortSignal;
}

export type LaneHandler = (job: QueueJob, ctx: LaneHandlerContext) => Promise<LaneHandlerOutcome>;

/** The reason a stall-watchdog abort carries (`ctx.signal.reason`). */
export class LaneStallError extends Error {
  public constructor(public readonly stallMs: number) {
    super(`no progress for ${String(Math.round(stallMs / 1000))} s (lane watchdog)`);
    this.name = 'LaneStallError';
  }
}

/** Default grace a stalled handler gets to unwind after its abort. */
export const DEFAULT_LANE_STALL_GRACE_MS = 30_000;

/** One armed lane-watchdog timer. */
export interface LaneTimer {
  /** Restart the countdown (a progress tick). */
  refresh(): void;
  clear(): void;
}

/**
 * The lane watchdog's timers: `stall` (no progress for `stallTimeoutMs`)
 * and `grace` (the aborted handler's unwind window). The default is an
 * unref'd `setTimeout`; tests inject manual timers so a stall fires on
 * an event, never on a wall-clock race with a loaded machine.
 */
export interface LaneTimers {
  start(kind: 'stall' | 'grace', ms: number, fire: () => void, job: QueueJob): LaneTimer;
}

const systemLaneTimers: LaneTimers = {
  start: (_kind, ms, fire): LaneTimer => {
    const timer = setTimeout(fire, ms);
    timer.unref();
    return {
      refresh: (): void => {
        timer.refresh();
      },
      clear: (): void => {
        clearTimeout(timer);
      },
    };
  },
};

export interface LaneRunnerLaneOptions {
  /** Concurrent in-flight jobs for THIS lane only (§4 independence). */
  readonly concurrency: number;
  readonly handler: LaneHandler;
  /** Backoff between empty-poll claims (default 250 ms). */
  readonly pollIntervalMs?: number;
  /**
   * TLA+ JobLifecycle F6 (FixLaneDeadline): the lane-level bound. A
   * handler that reports no progress (`ctx.setProgress`) for this long
   * is aborted (`ctx.signal`) and fenced: its later outcome and progress
   * are dropped, the runner applies a `retry` (failed `worker_stalled`
   * once attempts are spent) and the slot frees after at most
   * {@link stallGraceMs}. Absent/0 = no bound (the handler's own awaits
   * must all time out).
   */
  readonly stallTimeoutMs?: number;
  /** How long an aborted handler may take to unwind before the slot frees anyway (default 30 s). */
  readonly stallGraceMs?: number;
}

export interface LaneRunnerOptions {
  readonly clock?: SyncClock;
  /** The stall watchdog's timers (default: unref'd setTimeout). */
  readonly laneTimers?: LaneTimers;
  readonly lanes: Partial<Record<LaneId, LaneRunnerLaneOptions>>;
  /** Total claims allowed per job before `retry` exhausts (default 3). */
  readonly maxAttempts?: number;
  readonly workerIdPrefix?: string;
  /**
   * [pipe-health] Retry backoff policy (exponential + jitter, 24 h
   * cap — see `backoff.ts`): a retrying job's `next_attempt_at` is
   * stamped `now + backoff(attempts)`, the lane slot is freed
   * immediately, and the claim transaction holds the row out of the
   * pool until the stamp elapses. Partial overrides merge over the
   * conservative defaults; inject a deterministic `jitter` in tests
   * to pin the curve.
   */
  readonly retryBackoff?: Partial<RetryBackoffPolicy>;
  /**
   * Diagnostics sink for the lane's non-fatal events: lost outcome races
   * (row cancelled/deleted while the handler ran) and slot-level errors
   * the loop survives. Default: silent.
   */
  readonly log?: (message: string) => void;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Drives the four lanes with independent concurrency: each lane has
 * its own claim loop × `concurrency` slots; a busy download lane never
 * starves the info lane (they share only the queue's single-writer
 * claim discipline, which serializes the claim microseconds, not the
 * handler work). Default clock = wall clock; tests inject FakeClock.
 */
export class LaneRunner {
  private readonly queue: JobQueue;
  private readonly clock: SyncClock;
  private readonly laneTimers: LaneTimers;
  private readonly lanes: Partial<Record<LaneId, LaneRunnerLaneOptions>>;
  private readonly maxAttempts: number;
  private readonly retryBackoff: RetryBackoffPolicy;
  private readonly workerIdPrefix: string;
  private readonly log: (message: string) => void;
  private readonly active = new Map<LaneId, number>();
  private readonly loopPromises: Promise<void>[] = [];
  private stopping = false;
  private stopSignal: Promise<void> | undefined;
  private resolveStop: (() => void) | undefined;

  public constructor(queue: JobQueue, opts: LaneRunnerOptions) {
    this.queue = queue;
    this.clock = opts.clock ?? systemClock;
    this.laneTimers = opts.laneTimers ?? systemLaneTimers;
    this.lanes = opts.lanes;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.retryBackoff = resolveRetryBackoffPolicy(opts.retryBackoff);
    this.workerIdPrefix = opts.workerIdPrefix ?? 'lane';
    // Story 68: the log sink is called from the slot loop's error paths
    // (claim failed, outcome not applied, stall abort) — a sink that
    // throws there would reject the loop and the slot would never claim
    // again, so it is made total here.
    const sink = opts.log;
    this.log = sink === undefined
      ? (): void => undefined
      : (message: string): void => {
        try {
          sink(message);
        } catch {
          // a log sink never stops a lane
        }
      };
    for (const [lane, laneOpts] of Object.entries(this.lanes) as Array<[LaneId, LaneRunnerLaneOptions]>) {
      if (!Number.isInteger(laneOpts.concurrency) || laneOpts.concurrency < 1) {
        throw new Error(`lane ${lane}: concurrency must be an integer ≥ 1`);
      }
      this.active.set(lane, 0);
    }
  }

  /** Spawn every lane's slots (idempotent-free: call once). */
  public start(): void {
    if (this.stopSignal !== undefined) {
      throw new Error('LaneRunner already started');
    }
    let resolve: () => void = (): void => {
      /* rebound synchronously by the executor below */
    };
    const signal: Promise<void> = new Promise<void>((res) => {
      resolve = res;
    });
    this.stopSignal = signal;
    this.resolveStop = resolve;
    for (const [lane, laneOpts] of Object.entries(this.lanes) as Array<
      [LaneId, LaneRunnerLaneOptions]
    >) {
      for (let slot = 0; slot < laneOpts.concurrency; slot += 1) {
        this.loopPromises.push(this.runSlot(lane, laneOpts, slot, signal));
      }
    }
  }

  /** Concurrent in-flight handler count for one lane (watchdog/test input). */
  public activeCount(lane: LaneId): number {
    return this.active.get(lane) ?? 0;
  }

  /** Stop claiming; in-flight handlers run to completion, then loops exit. */
  public async stop(): Promise<void> {
    if (this.resolveStop === undefined) {
      return;
    }
    this.stopping = true;
    this.resolveStop();
    await Promise.all(this.loopPromises);
  }

  private async runSlot(
    lane: LaneId,
    laneOpts: LaneRunnerLaneOptions,
    slot: number,
    stopPromise: Promise<void>,
  ): Promise<void> {
    const workerId: string = `${this.workerIdPrefix}-${lane}-${String(slot)}`;
    const pollIntervalMs: number = laneOpts.pollIntervalMs ?? 250;
    while (!this.stopping) {
      let job: QueueJob | undefined;
      try {
        job = this.queue.claim(lane, { workerId });
      } catch (cause: unknown) {
        // A claim that throws (queue closing under a drain, SQLITE_BUSY
        // past busy_timeout) must not kill the slot loop: nothing awaits
        // it outside stop(), so a rejection would be an unhandled
        // rejection. Log, back off one poll interval, re-check stopping.
        this.log(`lane ${lane} slot ${String(slot)}: claim failed — ${messageOf(cause)}`);
        await Promise.race([this.clock.delay(pollIntervalMs), stopPromise]);
        continue;
      }
      if (job === undefined) {
        await Promise.race([this.clock.delay(pollIntervalMs), stopPromise]);
        continue;
      }
      this.active.set(lane, (this.active.get(lane) ?? 0) + 1);
      try {
        const outcome: LaneHandlerOutcome = await this.runHandler(lane, laneOpts, job);
        this.applyOutcome(job, outcome);
        // [pipe-health] No retry dwell: a retry outcome stamps
        // `next_attempt_at` (exponential backoff — applyOutcome) and
        // the slot frees immediately; the claim transaction holds the
        // row out until the stamp elapses, so the 'retry' state stays
        // observable on the API/WS surface the whole backoff long and
        // OTHER work (different jobs, different hosts) proceeds in
        // parallel instead of waiting out a held slot.
      } catch (cause: unknown) {
        // Handler escaped without an outcome (or its outcome could not
        // be applied): the worker misbehaved — §4 semantics classify
        // that as worker_stalled. Applying THAT must not throw out of
        // the slot either (TLA+ JobLifecycle F2: a rejected slot loop
        // is an unhandled rejection that takes the process down).
        try {
          this.applyOutcome(job, {
            type: 'failed',
            kind: 'worker_stalled',
            error: `unhandled handler error: ${messageOf(cause)}`,
            cause: 'engine',
          });
        } catch (secondary: unknown) {
          this.log(`lane ${lane}: job ${job.id}: outcome not applied — ${messageOf(secondary)}`);
        }
      } finally {
        this.active.set(lane, Math.max(0, (this.active.get(lane) ?? 0) - 1));
      }
    }
  }

  /**
   * Run one handler under the lane's stall watchdog (TLA+ JobLifecycle
   * F6 / FixLaneDeadline). Without a bound this is just the handler.
   * With one: every setProgress re-arms the timer; when it fires the
   * handler is aborted through `ctx.signal` and FENCED (a claim epoch
   * of one handler invocation: its progress and its outcome no longer
   * reach the row, so a later claim of the same job never sees them),
   * it gets `stallGraceMs` to unwind (the slot stays held so its
   * cleanup does not race a re-claim), and the runner's own outcome
   * applies: retry while attempts remain, else failed worker_stalled.
   * The slot is then free even if the handler never settles.
   */
  private async runHandler(lane: LaneId, laneOpts: LaneRunnerLaneOptions, job: QueueJob): Promise<LaneHandlerOutcome> {
    const stallMs = laneOpts.stallTimeoutMs ?? 0;
    const controller = new AbortController();
    let fenced = false;
    let timer: LaneTimer | undefined;
    let fireStall: () => void = (): void => undefined;
    const stalled = new Promise<'stalled'>((resolve) => {
      fireStall = (): void => resolve('stalled');
    });
    if (stallMs > 0) {
      timer = this.laneTimers.start('stall', stallMs, fireStall, job);
    }
    const ctx: LaneHandlerContext = {
      setProgress: (progress: JobProgress): void => {
        if (fenced) {
          return;
        }
        timer?.refresh();
        this.queue.updateProgress(job.id, progress);
      },
      signal: controller.signal,
    };
    let handlerRun: Promise<LaneHandlerOutcome>;
    try {
      handlerRun = laneOpts.handler(job, ctx);
    } catch (cause: unknown) {
      handlerRun = Promise.reject(cause instanceof Error ? cause : new Error(String(cause)));
    }
    if (timer === undefined) {
      return handlerRun;
    }
    const settled = handlerRun.then(
      (outcome): { readonly outcome: LaneHandlerOutcome } => ({ outcome }),
      (cause: unknown): { readonly error: unknown } => ({ error: cause }),
    );
    let first: { readonly outcome: LaneHandlerOutcome } | { readonly error: unknown } | 'stalled';
    try {
      first = await Promise.race([settled, stalled]);
    } finally {
      timer?.clear();
    }
    if (first !== 'stalled') {
      if ('error' in first) {
        throw first.error;
      }
      return first.outcome;
    }
    fenced = true;
    const reason = new LaneStallError(stallMs);
    this.log(`lane ${lane}: job ${job.id}: ${reason.message} — aborting the handler`);
    controller.abort(reason);
    let fireGrace: () => void = (): void => undefined;
    const graceOver = new Promise<'grace'>((resolve) => {
      fireGrace = (): void => resolve('grace');
    });
    const grace = this.laneTimers.start(
      'grace',
      laneOpts.stallGraceMs ?? DEFAULT_LANE_STALL_GRACE_MS,
      (): void => {
        fireGrace();
      },
      job,
    );
    const unwound = await Promise.race([settled.then((): 'unwound' => 'unwound'), graceOver]);
    grace.clear();
    if (unwound === 'grace') {
      this.log(`lane ${lane}: job ${job.id}: the aborted handler did not settle in time — slot freed, its outcome will be dropped`);
    }
    void settled.then((late): void => {
      this.log(
        `lane ${lane}: job ${job.id}: late ${'outcome' in late ? late.outcome.type : 'error'} from the aborted handler dropped (fenced)`,
      );
    });
    return {
      type: 'retry',
      error: `${reason.message}; the attempt was aborted`,
      exhaustedKind: 'worker_stalled',
      cause: 'engine',
    };
  }

  private applyOutcome(job: QueueJob, outcome: LaneHandlerOutcome): void {
    try {
      switch (outcome.type) {
        case 'done':
          this.queue.transition(job.id, 'done');
          break;
        case 'retry': {
          if (job.attempts < this.maxAttempts) {
            // [pipe-health] exponential+jitter backoff (24 h cap): the
            // row flips to 'retry' with a due stamp; the slot is freed
            // and the claim re-picks the job once the stamp elapses.
            this.queue.transition(
              job.id,
              'retry',
              outcome.error !== undefined
                ? {
                    error: outcome.error,
                    nextAttemptAt: this.clock.now() + retryBackoffMs(this.retryBackoff, job.attempts),
                  }
                : { nextAttemptAt: this.clock.now() + retryBackoffMs(this.retryBackoff, job.attempts) },
            );
          } else {
            this.queue.transition(job.id, 'failed', {
              failureKind: outcome.exhaustedKind ?? 'net',
              error: outcome.error ?? `retry attempts exhausted (${String(this.maxAttempts)})`,
              ...(outcome.cause !== undefined ? { failureCause: outcome.cause } : {}),
            });
          }
          break;
        }
        case 'failed':
          this.queue.transition(job.id, 'failed', {
            failureKind: outcome.kind,
            ...(outcome.error !== undefined ? { error: outcome.error } : {}),
            ...(outcome.cause !== undefined ? { failureCause: outcome.cause } : {}),
          });
          break;
        case 'interrupted':
          this.queue.requeue(job.id, outcome.reason);
          break;
      }
    } catch (cause: unknown) {
      if (cause instanceof JobNotFoundError) {
        // Lost race (TLA+ JobLifecycle F2/NEW-2): the row was DELETEd
        // while the handler ran (delete is legal in any state). There
        // is nothing left to transition — a no-op, never a throw.
        this.log(`job ${job.id}: row deleted while running — ${outcome.type} outcome dropped`);
        return;
      }
      if (!(cause instanceof InvalidJobTransitionError)) {
        throw cause;
      }
      // Benign race: the job was cancelled/terminal while the handler
      // ran — its outcome no longer applies (cooperative cancellation).
    }
  }
}


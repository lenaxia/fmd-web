import { existsSync, rmdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  JobActionTypeT,
  JobBulkActionRequestT,
  JobBulkActionResponseT,
  JobState,
  JobT,
  LaneId,
} from '@fmd/contract';
import {
  compareJobDisplayKeys,
  compareJobsByDisplayLadder,
  jobDisplayKey,
} from '@fmd/contract';
import { ApiError, alreadyDownloaded } from '../api/errors.js';
import { decodeCursor, encodeCursor } from '../api/cursor.js';
import {
  jobsDisplayCursorRecord,
  parseJobsDisplayCursorRecord,
  removeJobArtifact,
} from '../api/services.js';
import type {
  ArtifactDeleteOutcome,
  JobCreateInput,
  JobRecord,
  JobRemoveResult,
  JobService,
  JobsListOptions,
  JobsPage,
} from '../api/services.js';
import { IdempotencyConflictError, isTerminalJobState, type JobTransitionDetail } from '../jobs/queue/index.js';
import { payloadFingerprint } from '../jobs/queue/payloads.js';
import type { DownloadChapterJob } from '../jobs/queue/payloads.js';
import {
  LaneRunner,
  type JobQueue,
  type LaneHandler,
  type LaneHandlerOutcome,
  type LaneRunnerLaneOptions,
  type LaneRunnerOptions,
  type QueueJob,
} from '../jobs/queue/queue.js';
import { DownloadChapterRunner } from '../jobs/download/download-runner.js';
import { SaveToEscapeError } from '../jobs/library/save-to.js';
import type { OutboundPolicy } from '../engine/facade.js';
import { ConcurrentImageWorkerPool } from '../jobs/download/image-worker-pool.js';
import {
  currentMaxThread,
  ModuleConnectionSiteLimiter,
  PerHostSiteLimiter,
} from '../jobs/download/site-limiter.js';
import { failureCauseOf, isStorageError, moduleConnectionGate } from '../engine/facade.js';
import type { JobFailureCause } from '@fmd/contract';
import type { HostPacerPort } from '../jobs/host-pacing.js';
import { indexFileName } from '../jobs/download/filenames.js';
import { readMarkers, writeMarkers } from '../jobs/download/marker-store.js';
import { createPacker } from '../jobs/packers/index.js';
import {
  applyOutputRenameOptions,
  DEFAULT_CHAPTER_NAME_TEMPLATE,
  formatChapterNumbering,
  resolveChapterFileName,
  sanitizeFileName,
  truncateKeepTail,
  urlSegment,
} from '../jobs/library/filenames.js';
import { SqliteLibraryStore } from '../jobs/library/store.js';
import { seriesFolderName } from '../jobs/library/layout.js';
import { chapterWorkDir, workDirLeases } from '../jobs/library/staging.js';
import type { OutputDefaultsT, PerformanceSettingsT } from '../api/schemas.js';
import type { FileNamePolicyMode, ChapterDownloadedData } from '@fmd/contract';
import type { WsHub } from '../api/ws/hub.js';
import type {
  EngineDownloadOptions,
  ModuleDownloadHooks,
} from '../engine/facade.js';

/**
 * The production download path (DESIGN §4/§7.1): the §10 JobService port
 * drops onto the SQLite queue (download lane), a LaneRunner slot runs
 * the chapter through the REAL pipeline — engine hooks (GetPageNumber /
 * GetImageURL) → 'W'/'D' markers persisted in the work dir → image
 * downloads → ZIP pack → atomic library finalize — and every queue
 * mutation is published as a `/ws` job snapshot (D19 clients see
 * queued → running → retry → done/failed/cancelled live).
 *
 * Idempotency (§10): identical-key replay returns the ORIGINAL job
 * while it is live (queued/running/retry); a TERMINAL row is
 * superseded by a chained re-enqueue (`<key>#<n>`, first free slot) —
 * FMD2's re-download semantic: enqueueing a cancelled/failed chapter
 * again starts a fresh job that resumes from the persisted markers.
 * Two invariants bound that (TLA+ JobLifecycle F3/F4/NEW-1): at most ONE
 * live job per chapter (the queue's insert guard replays it), and a
 * FINISHED chapter (a done row, or its library file on record — not mere
 * downloaded_chapters ledger presence, which FMD2 writes at enqueue) is
 * fetched again only on an explicit redownload.
 */

/**
 * Map one queue row onto the §10/WS `Job` wire shape. The row's OWN §10
 * idempotency key rides every read (api-surface I2: it used to be
 * dropped on get/list/WS, which also blinded triage's live-successor
 * exclusion).
 */
export function toJobWire(job: QueueJob): JobT {
  const payload: Record<string, unknown> = { ...job.payload };
  const idempotencyKey = job.idempotencyKey;
  return {
    id: job.id,
    type: 'download',
    moduleId: typeof payload['moduleId'] === 'string' ? payload['moduleId'] : '',
    payload,
    state: job.state,
    priority: job.priority,
    ...(job.progress !== undefined ? { progress: { ...job.progress } } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(job.paused ? { paused: true } : {}),
    // §4/§7.3 typed failure classification — failed rows only (the
    // state machine requires it on `→ failed`); the triage surface
    // groups on it without re-deriving cause from text alone.
    ...(job.state === 'failed' && job.failureKind !== undefined ? { failureKind: job.failureKind } : {}),
    // [story 25] where it came from, set at the source (failed rows only).
    ...(job.state === 'failed' && job.failureCause !== undefined ? { failureCause: job.failureCause } : {}),
    createdAt: new Date(job.createdAt).toISOString(),
    updatedAt: new Date(job.updatedAt).toISOString(),
  };
}

/** [one-row] A download row's chapter identity (module + chapter link). */
function chapterOf(job: QueueJob): string | undefined {
  const payload = job.payload as Record<string, unknown>;
  const module = payload['moduleId'];
  const link = payload['chapterLink'];
  return typeof module === 'string' && typeof link === 'string' && link !== ''
    ? `${module}\u0000${link.toLowerCase()}`
    : undefined;
}

function toJobRecord(job: QueueJob): JobRecord {
  const wire = toJobWire(job);
  return {
    id: wire.id,
    type: 'download',
    moduleId: wire.moduleId,
    payload: wire.payload,
    state: wire.state,
    priority: wire.priority,
    ...(wire.progress !== undefined ? { progress: wire.progress } : {}),
    ...(wire.error !== undefined ? { error: wire.error } : {}),
    ...(wire.idempotencyKey !== undefined ? { idempotencyKey: wire.idempotencyKey } : {}),
    ...(wire.paused !== undefined ? { paused: wire.paused } : {}),
    ...(wire.failureKind !== undefined ? { failureKind: wire.failureKind } : {}),
    ...(wire.failureCause !== undefined ? { failureCause: wire.failureCause } : {}),
    createdAt: wire.createdAt,
    updatedAt: wire.updatedAt,
  };
}

/**
 * JobQueue decorator: every mutation that changes observable job state
 * (transition, cancel, progress) publishes the fresh row snapshot to
 * the §10 WS hub. The LaneRunner owns transitions through this wrapper,
 * so live clients see `running` on claim and the terminal state the
 * same instant the row flips.
 */
export class PublishingJobQueue implements JobQueue {
  constructor(
    private readonly inner: JobQueue,
    private readonly publish: (job: QueueJob) => void,
    /**
     * A state change no snapshot can express (delete, retention prune):
     * live clients must refetch (`WsHub.invalidate` → resync). Carries
     * the deleted job ids when known (a prune does not report them).
     */
    private readonly invalidate: (removedJobIds: readonly string[]) => void = (): void => {},
    /**
     * Told once per terminal failure (a transition that landed `failed`
     * — handler failures, exhausted retries, worker_stalled): the
     * headless observability seam (structured log + job.failed). Must
     * not throw; guarded anyway — the row has already flipped.
     */
    private readonly onFailed: (job: QueueJob) => void = (): void => {},
  ) {}

  enqueue(
    payload: Parameters<JobQueue['enqueue']>[0],
    opts?: Parameters<JobQueue['enqueue']>[1],
  ): ReturnType<JobQueue['enqueue']> {
    const result = this.inner.enqueue(payload, opts);
    this.publish(result.job);
    return result;
  }

  claim(lane: LaneId, opts?: { workerId?: string }): QueueJob | undefined {
    const job = this.inner.claim(lane, opts);
    if (job !== undefined) {
      this.publish(this.snapshot(job.id));
    }
    return job;
  }

  transition(jobId: string, to: JobState, detail?: JobTransitionDetail): QueueJob {
    const job = this.inner.transition(jobId, to, detail);
    this.publish(job);
    if (job.state === 'failed') {
      try {
        this.onFailed(job);
      } catch {
        // observability must never fail a queue mutation
      }
    }
    return job;
  }

  cancel(jobId: string): QueueJob {
    const job = this.inner.cancel(jobId);
    this.publish(job);
    return job;
  }

  requeue(jobId: string, reason?: string): QueueJob {
    const job = this.inner.requeue(jobId, reason);
    this.publish(job);
    return job;
  }

  resume(jobId: string): QueueJob {
    const job = this.inner.resume(jobId);
    this.publish(job);
    return job;
  }

  hold(jobId: string): QueueJob {
    const job = this.inner.hold(jobId);
    this.publish(job);
    return job;
  }

  /**
   * Delete the row. No snapshot is published (re-broadcasting the
   * pre-delete snapshot would resurrect a ghost in live caches); every
   * OTHER client still has to drop the row, so the hub is invalidated:
   * live subscribers get a `resync` and refetch (TLA+ WsBackfill F8).
   */
  remove(jobId: string): QueueJob {
    const job = this.inner.remove(jobId);
    this.invalidate([job.id]);
    return job;
  }

  byIdempotencyKey(key: string): QueueJob | undefined {
    return this.inner.byIdempotencyKey(key);
  }

  latestForChapter(moduleId: string, chapterLink: string): QueueJob | undefined {
    return this.inner.latestForChapter(moduleId, chapterLink);
  }

  updateProgress(jobId: string, progress: { readonly [key: string]: string | number | boolean | null }): void {
    this.inner.updateProgress(jobId, progress);
    // progress is COALESCED in-memory (§4 ≤1 durable flush/sec/job) — the
    // persisted row may lag; publish the LIVE snapshot instead.
    const row = this.inner.get(jobId);
    if (row === undefined) {
      // Deleted mid-flight (delete is legal in any state): nothing to
      // mirror — the handler learns of the delete through its own
      // liveness checks, never through a throw from a progress tick.
      return;
    }
    const live = this.inner.progressOf(jobId);
    this.publish(live !== undefined ? { ...row, progress: live } : row);
  }

  progressOf(jobId: string): ReturnType<JobQueue['progressOf']> {
    return this.inner.progressOf(jobId);
  }

  get(jobId: string): QueueJob | undefined {
    return this.inner.get(jobId);
  }

  list(opts?: { state?: JobState; lane?: LaneId; limit?: number }): QueueJob[] {
    return this.inner.list(opts);
  }

  counts(lane?: LaneId): Record<JobState, number> {
    return this.inner.counts(lane);
  }

  pruneRetention(now?: number): number {
    const removed = this.inner.pruneRetention(now);
    if (removed > 0) {
      // Silent deletes, same obligation as `remove` (F8). Pruned rows are
      // terminal for at least a day: their ring events aged out long ago.
      this.invalidate([]);
    }
    return removed;
  }

  recoverOrphans(now?: number): number {
    return this.inner.recoverOrphans(now);
  }

  staleRunningJobs(olderThanMs: number, now?: number): QueueJob[] {
    return this.inner.staleRunningJobs(olderThanMs, now);
  }

  close(): void {
    this.inner.close();
  }

  private snapshot(jobId: string): QueueJob {
    const job = this.inner.get(jobId);
    if (job === undefined) {
      throw new Error(`publish: job ${jobId} vanished`);
    }
    return job;
  }
}

/** The §10 JobService port over the SQLite download lane. */
export class RuntimeJobService implements JobService {
  constructor(
    private readonly queue: JobQueue,
    /** In-flight cancellation for RUNNING rows (the lane's registry). */
    private readonly cancelRunning: (jobId: string) => boolean,
    /**
     * Downloads-parity delete(+data) seam: removes the finalized
     * artifact (library file + `library_files` row) recorded at
     * `progress.libraryPath` by a finished job. Returns whether an
     * artifact existed and was removed.
     */
    private readonly deleteArtifact: (path: string) => ArtifactDeleteOutcome = (): ArtifactDeleteOutcome => ({
      deleted: false,
      reason: 'not_in_library',
    }),
    /**
     * The finished-artifact probe (module, manga url, chapter link,
     * recorded-at-or-after ms): whether a finalized library file for the
     * chapter is on record (a `library_files` provenance row not marked
     * missing), recorded strictly after `sinceMs` when given. This — with a retained `done` row — is what "already
     * downloaded" means. It is deliberately NOT the downloaded_chapters
     * ledger: FMD2 writes that ledger at ENQUEUE on every add path
     * (frmMain.pas:2782, uSilentThread.pas:393, uFavoritesManager.pas:1133),
     * so a ledger line means "requested", and an imported or
     * favorites-seeded ledger holds chapters that never finished.
     * Absent = no library (hermetic queue drills).
     */
    private readonly hasLibraryFile: (
      moduleId: string,
      mangaUrl: string,
      chapterLink: string,
      sinceMs?: number,
    ) => boolean = (): boolean => false,
    /**
     * The CURRENT save-to of the favorite an auto-download belongs to
     * (`payload.mangaKey`): `{}` = the default library layout, undefined
     * = no such favorite (deleted, transferred away). A retry or resume
     * re-reads it, so fixing a favorite's save-to applies to the next
     * attempt of its failed chapters instead of replaying the old value.
     * Absent = jobs keep their payload (hermetic queue drills).
     */
    private readonly favoriteSaveTo: (mangaKey: string) => { readonly saveTo?: string } | undefined = (): undefined =>
      undefined,
  ) {}

  createDownload(input: JobCreateInput, idempotencyKey?: string): { job: JobRecord; replayed: boolean } {
    const payload = {
      type: 'download',
      moduleId: input.moduleId,
      mangaUrl: input.mangaUrl,
      ...(input.mangaTitle !== undefined ? { mangaTitle: input.mangaTitle } : {}),
      chapterLink: input.chapterLink,
      ...(input.chapterName !== undefined ? { chapterName: input.chapterName } : {}),
      ...(input.chapterPosition !== undefined ? { chapterPosition: input.chapterPosition } : {}),
      // §7.2 favorites provenance: completion dual-writes the favorite's
      // own downloaded list only when the payload names it.
      ...(input.mangaKey !== undefined ? { mangaKey: input.mangaKey } : {}),
      ...(input.saveTo !== undefined ? { saveTo: input.saveTo } : {}),
    } as const;
    try {
      // NORTHSTAR §3 "no re-downloads": a FINISHED chapter (a retained
      // done row, or its library file on record) is only downloaded again
      // on an EXPLICIT redownload (the create flag, or the redownload
      // action on a done row) — never by a double-submit, a key replay or
      // a bulk path. A ledger-only chapter (requested, never finished) is
      // enqueued like any other.
      if (input.redownload !== true && this.isFinished(payload)) {
        return { job: toJobRecord(this.alreadyDownloaded(payload, idempotencyKey)), replayed: true };
      }
      const result = this.queue.enqueue(payload, {
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(input.paused === true ? { paused: true } : {}),
      });
      if (!result.replayed) {
        return { job: toJobRecord(result.job), replayed: false };
      }
      // §10 replay — a live row (by key, or THE chapter's live row by the
      // queue's one-live-job guard) returns the original; a TERMINAL key
      // original is superseded by a chained fresh attempt.
      if (result.replayReason === 'live-chapter' || !isTerminalJobState(result.job.state)) {
        return { job: toJobRecord(result.job), replayed: true };
      }
      const chained = this.enqueueChained(payload, idempotencyKey);
      return { job: toJobRecord(chained.job), replayed: chained.replayed };
    } catch (error: unknown) {
      if (error instanceof IdempotencyConflictError) {
        throw new ApiError(409, 'conflict', error.message);
      }
      throw error;
    }
  }

  /**
   * Whether `payload`'s chapter is finished — a retained `done` row or a
   * recorded library file. With `after` (retry/resume of that row) only
   * a finish LATER than `after` counts (NEW-1: a later job already
   * downloaded it); the row's own never-completed chapter — or the older
   * file a failed redownload was replacing — is the user's explicit ask.
   */
  private isFinished(payload: DownloadChapterJob, after?: QueueJob): boolean {
    const latest = this.queue.latestForChapter(payload.moduleId, payload.chapterLink);
    if (latest !== undefined && latest.state === 'done' && (after === undefined || Number(latest.id) > Number(after.id))) {
      return true;
    }
    return this.hasLibraryFile(payload.moduleId, payload.mangaUrl, payload.chapterLink, after?.createdAt);
  }

  /**
   * The row standing for an already-downloaded chapter (no new job): its
   * live row (an explicit redownload in flight) or its newest done row.
   * With no such row retained (pruned or deleted history, file on disk) the
   * typed 409 `already_downloaded` names the explicit way out. Key reuse
   * with a different payload keeps its §10 409.
   */
  private alreadyDownloaded(payload: DownloadChapterJob, idempotencyKey: string | undefined): QueueJob {
    if (idempotencyKey !== undefined) {
      const keyed = this.queue.byIdempotencyKey(idempotencyKey);
      if (keyed !== undefined && payloadFingerprint(keyed.payload) !== payloadFingerprint(payload)) {
        throw new IdempotencyConflictError(idempotencyKey);
      }
    }
    const latest = this.queue.latestForChapter(payload.moduleId, payload.chapterLink);
    if (latest !== undefined && (!isTerminalJobState(latest.state) || latest.state === 'done')) {
      return latest;
    }
    throw alreadyDownloaded(payload.moduleId, payload.chapterLink);
  }

  /** First free `<key>#<n>` slot (probe; bounded) → fresh queued row.
   * The queue's one-live-job guard may answer with the chapter's live
   * row instead (a different lineage, or keyless) — a replay. */
  private enqueueChained(
    payload: DownloadChapterJob,
    baseKey: string | undefined,
  ): { job: QueueJob; replayed: boolean } {
    if (baseKey === undefined) {
      const result = this.queue.enqueue(payload);
      return { job: result.job, replayed: result.replayed };
    }
    for (let n = 1; n <= 64; n += 1) {
      const chainKey = `${baseKey}#${String(n)}`;
      const existing = this.queue.byIdempotencyKey(chainKey);
      if (existing !== undefined) {
        // a LIVE chained row is the re-download in flight — replay it
        // (double-submit protection extends across the chain)
        if (!isTerminalJobState(existing.state)) {
          return { job: existing, replayed: true };
        }
        continue; // superseded terminal attempt — probe the next slot
      }
      const result = this.queue.enqueue(payload, { idempotencyKey: chainKey });
      if (!result.replayed) {
        return { job: result.job, replayed: false };
      }
      if (result.replayReason === 'live-chapter') {
        return { job: result.job, replayed: true };
      }
      // Lost a race for this slot — probe the next one.
    }
    throw new ApiError(409, 'conflict', `idempotency key chain exhausted for ${JSON.stringify(baseKey)}`);
  }

  get(id: string): JobRecord | undefined {
    const job = this.queue.get(id);
    return job === undefined || job.lane !== 'download' ? undefined : toJobRecord(this.withLiveProgress(job));
  }

  /**
   * REST reads serve the LIVE coalesced progress of a running row, the
   * same value its WS progress events carry (TLA+ WsBackfill F9): the
   * persisted row lags by up to the ≤1 s flush, so a resync refetch
   * would otherwise show older progress than the stream already did.
   * Terminal rows need no overlay (the transition flushes atomically).
   */
  private withLiveProgress(job: QueueJob): QueueJob {
    if (job.state !== 'running') {
      return job;
    }
    const live = this.queue.progressOf(job.id);
    return live !== undefined ? { ...job, progress: live } : job;
  }

  list(opts: JobsListOptions): JobsPage {
    // Keyset cursor over the v0.4.3 display ladder (tier asc, updatedAt
    // desc, id desc) — the SAME composite scheme as the in-memory
    // twin (api/services.ts): the boundary is "strictly after the last
    // row of the previous page" in ladder order, so a running download
    // always surfaces on page 1 however deep its creation id sits.
    let boundary: ReturnType<typeof jobDisplayKey> | undefined;
    if (opts.cursor !== undefined) {
      boundary = parseJobsDisplayCursorRecord(decodeCursor(opts.cursor));
    }
    // Downloads-parity filters (web multi-select / search / date-added
    // window): applied in-memory over the lane rows — the job table is
    // retention-bounded, so a JS filter pass is the honest scope.
    const needle = opts.q !== undefined && opts.q !== '' ? opts.q.toLowerCase() : undefined;
    const fromMs =
      opts.addedFrom !== undefined ? Date.parse(`${opts.addedFrom}T00:00:00.000Z`) : undefined;
    const toMs =
      opts.addedTo !== undefined ? Date.parse(`${opts.addedTo}T23:59:59.999Z`) : undefined;
    // R5 arrival: last-transition (updatedAt ms) floor — with
    // state=done the "finished since" set for the away summary.
    const sinceMs = opts.since !== undefined ? Date.parse(opts.since) : undefined;
    const superseded = this.supersededAttempts();
    const all = this.queue
      .list({ ...(opts.state !== undefined ? { state: opts.state } : {}), lane: 'download' })
      .filter((job): boolean => !superseded.has(job.id))
      .filter((job): boolean => boundary === undefined || compareJobDisplayKeys(jobDisplayKey(job), boundary) > 0)
      .filter((job): boolean => opts.states === undefined || opts.states.includes(job.state))
      .filter((job): boolean => {
        if (needle === undefined) {
          return true;
        }
        const payload = job.payload as Record<string, unknown>;
        const title = typeof payload['mangaTitle'] === 'string' ? payload['mangaTitle'] : '';
        const chapter = typeof payload['chapterName'] === 'string' ? payload['chapterName'] : '';
        return title.toLowerCase().includes(needle) || chapter.toLowerCase().includes(needle);
      })
      .filter((job): boolean => {
        if (fromMs === undefined && toMs === undefined) {
          return true;
        }
        if (Number.isNaN(job.createdAt)) {
          return false;
        }
        return (fromMs === undefined || job.createdAt >= fromMs) && (toMs === undefined || job.createdAt <= toMs);
      })
      .filter((job): boolean => sinceMs === undefined || job.updatedAt >= sinceMs)
      .sort(compareJobsByDisplayLadder);
    const page = all.slice(0, opts.limit);
    const last = page.at(-1);
    if (page.length < all.length && last !== undefined) {
      return {
        jobs: page.map((job): JobRecord => toJobRecord(this.withLiveProgress(job))),
        nextCursor: encodeCursor(jobsDisplayCursorRecord(jobDisplayKey(last))),
      };
    }
    return { jobs: page.map((job): JobRecord => toJobRecord(this.withLiveProgress(job))) };
  }

  /**
   * [one-row] (lens L-03) Terminal rows a LATER attempt of the same
   * chapter replaced: Pause → Resume and Retry re-enqueue a fresh chained
   * job (`<key>#<n>`), and the old stopped/failed row stayed listed with
   * a live Resume/Retry button beside its successor — every cycle added
   * a row. FMD2 keeps one task per chapter; so does the list: per
   * chapter (module + chapter link) only the newest attempt shows. The
   * rows stay in the table (history, triage, retention) — only the
   * listing hides them. GET /api/jobs/:id still answers for them.
   */
  private supersededAttempts(): ReadonlySet<string> {
    const newest = new Map<string, number>();
    const rows = this.queue.list({ lane: 'download', limit: 1_000_000 });
    for (const job of rows) {
      const chapter = chapterOf(job);
      if (chapter !== undefined) {
        newest.set(chapter, Math.max(newest.get(chapter) ?? Number.NEGATIVE_INFINITY, Number(job.id)));
      }
    }
    const out = new Set<string>();
    for (const job of rows) {
      const chapter = chapterOf(job);
      if (chapter !== undefined && isTerminalJobState(job.state) && (newest.get(chapter) ?? 0) > Number(job.id)) {
        out.add(job.id);
      }
    }
    return out;
  }

  cancel(id: string): JobRecord {
    const job = this.queue.get(id);
    if (job === undefined || job.lane !== 'download') {
      throw new ApiError(404, 'not_found', `unknown job: ${id}`);
    }
    if (isTerminalJobState(job.state)) {
      throw new ApiError(409, 'conflict', `job ${id} is ${job.state} — nothing to cancel`);
    }
    if (job.state === 'running') {
      this.cancelRunning(id);
    }
    return toJobRecord(this.queue.cancel(id));
  }

  /** cbAddAsStopped parity: lift the hold on a live row (queued+paused → claimable). */
  resume(id: string): JobRecord {
    const job = this.queue.get(id);
    if (job === undefined || job.lane !== 'download') {
      throw new ApiError(404, 'not_found', `unknown job: ${id}`);
    }
    if (isTerminalJobState(job.state)) {
      throw new ApiError(409, 'conflict', `job ${id} is ${job.state} — nothing to resume`);
    }
    return toJobRecord(this.queue.resume(id));
  }

  // ── downloads-tab task actions (FMD2 pmDownload parity, web-adapted) ──
  // State matrix (rows = §7.1 state × hold; ★ = the FMD2 origin menu):
  //
  //   state      | pause★   | resume★  | retry | redownload★ | disable★ | enable★
  //   queued     | hold     | lift/-op | 409   | 409         | hold     | lift/-op
  //   queued+held| -op      | lift     | 409   | 409         | -op      | lift
  //   running    | cancel   | 409      | 409   | 409         | 409      | 409
  //   retry      | cancel   | 409      | 409   | 409         | 409      | 409
  //   done       | 409      | 409      | 409   | re-enqueue  | 409      | 409
  //   failed     | 409      | 409      | re-enqueue | 409    | 409      | 409
  //   cancelled  | 409      | re-enqueue | 409 | 409         | 409      | 409
  //
  // (`-op` = idempotent no-op returning the row.) pause on a live row is
  // the FMD2 STOP analog (markers persist — resume re-enqueues and skips
  // already-downloaded images); disable/enable are the DISABLED analog
  // for scheduled-but-not-running rows. re-enqueue = fresh chained
  // attempt under `<key>#<n>` (createDownload's re-download semantic).

  /** The download-lane row for `id`, or undefined (404 mapping input). */
  private downloadRow(id: string): QueueJob | undefined {
    const job = this.queue.get(id);
    return job !== undefined && job.lane === 'download' ? job : undefined;
  }

  /** Typed 409 envelope for an action the row's state does not admit. */
  private illegalAction(id: string, action: JobActionTypeT, job: QueueJob): ApiError {
    return new ApiError(
      409,
      'conflict',
      `cannot ${action} job ${id} in state ${job.state}${job.paused ? ' (held)' : ''}`,
      { job: { id, state: job.state, paused: job.paused }, action },
    );
  }

  /** Fresh chained attempt for a terminal row (resumes from markers).
   * A LIVE row for the chapter replays (no duplicate) — `replayed: true`.
   * Only `explicit` (the redownload action) re-fetches a finished
   * chapter; resume/retry of a row whose chapter a LATER job finished
   * answer with that job instead (NEW-1). */
  private reenqueue(job: QueueJob, explicit: boolean): { job: JobRecord; replayed: boolean } {
    const stored: DownloadChapterJob =
      job.payload.type === 'download'
        ? job.payload
        : { type: 'download', moduleId: '', mangaUrl: '', chapterLink: '' };
    // Retry/resume of a favorite's auto-download takes the favorite's
    // CURRENT save-to; a redownload replaces the recorded file where it is.
    const payload = explicit ? stored : this.withCurrentSaveTo(stored);
    if (!explicit && this.isFinished(payload, job)) {
      return { job: toJobRecord(this.alreadyDownloaded(payload, undefined)), replayed: true };
    }
    const chained = this.enqueueChained(payload, job.idempotencyKey);
    return { job: toJobRecord(chained.job), replayed: chained.replayed };
  }

  /** `payload` with its favorite's current save-to (unchanged without a live favorite). */
  private withCurrentSaveTo(payload: DownloadChapterJob): DownloadChapterJob {
    const current = payload.mangaKey !== undefined ? this.favoriteSaveTo(payload.mangaKey) : undefined;
    if (current === undefined) {
      return payload;
    }
    const { saveTo: _previous, ...rest } = payload;
    return current.saveTo !== undefined && current.saveTo !== '' ? { ...rest, saveTo: current.saveTo } : rest;
  }

  action(id: string, type: JobActionTypeT): JobRecord {
    const job = this.downloadRow(id);
    if (job === undefined) {
      throw new ApiError(404, 'not_found', `unknown job: ${id}`);
    }
    switch (type) {
      case 'pause':
      case 'disable': {
        if (job.state === 'queued') {
          return job.paused ? toJobRecord(job) : toJobRecord(this.queue.hold(id));
        }
        if (type === 'pause' && (job.state === 'running' || job.state === 'retry')) {
          if (job.state === 'running') {
            this.cancelRunning(id);
          }
          return toJobRecord(this.queue.cancel(id));
        }
        break;
      }
      case 'resume':
      case 'enable': {
        if (job.state === 'queued') {
          return job.paused ? toJobRecord(this.queue.resume(id)) : toJobRecord(job);
        }
        if (type === 'resume' && job.state === 'cancelled') {
          return this.reenqueue(job, false).job;
        }
        break;
      }
      case 'retry': {
        if (job.state === 'failed') {
          return this.reenqueue(job, false).job;
        }
        break;
      }
      case 'redownload': {
        if (job.state === 'done') {
          return this.reenqueue(job, true).job;
        }
        break;
      }
    }
    throw this.illegalAction(id, type, job);
  }

  /** Delete the row (any state); `data: true` also removes the artifact. */
  remove(id: string, opts: { readonly data?: boolean } = {}): JobRemoveResult {
    const job = this.downloadRow(id);
    if (job === undefined) {
      throw new ApiError(404, 'not_found', `unknown job: ${id}`);
    }
    if (job.state === 'running') {
      this.cancelRunning(id);
    }
    const data =
      opts.data === true
        ? removeJobArtifact(this.queue.progressOf(id) ?? job.progress, this.deleteArtifact)
        : { dataDeleted: false };
    return { job: toJobRecord(this.queue.remove(id)), ...data };
  }

  /**
   * Toolbar bulk ops (FMD2 tsDownload toolbar, frmMain.lfm:291-339):
   * pause all (Stop All) / resume all (Resume All) over scope `all`;
   * delete over scope `completed` (Delete completed — FMD2
   * RemoveAllFinishedTasks removes STATUS_FINISH rows only). Idempotent:
   * a settled queue reports `affected: 0`.
   */
  bulkAction(request: JobBulkActionRequestT): JobBulkActionResponseT {
    const { action, scope } = request;
    if ((action === 'pause' || action === 'resume') && scope !== 'all') {
      throw new ApiError(400, 'bad_request', `scope "${scope}" does not apply to bulk ${action} — use "all"`);
    }
    if (action === 'delete' && scope !== 'completed') {
      throw new ApiError(400, 'bad_request', `scope "${scope}" does not apply to bulk delete — use "completed"`);
    }
    const rows = this.queue.list({ lane: 'download' });
    const touched: JobRecord[] = [];
    for (const job of rows) {
      try {
        if (action === 'pause') {
          if (job.state === 'queued' && !job.paused) {
            touched.push(toJobRecord(this.queue.hold(job.id)));
          } else if (job.state === 'running' || job.state === 'retry') {
            if (job.state === 'running') {
              this.cancelRunning(job.id);
            }
            touched.push(toJobRecord(this.queue.cancel(job.id)));
          }
        } else if (action === 'resume') {
          if (job.state === 'queued' && job.paused) {
            touched.push(toJobRecord(this.queue.resume(job.id)));
          } else if (job.state === 'cancelled') {
            // Chain-aware: a LIVE chained row replays — only FRESH
            // re-enqueues count (a settled queue reports affected: 0).
            const resumed = this.reenqueue(job, false);
            if (!resumed.replayed) {
              touched.push(resumed.job);
            }
          }
        } else if (job.state === 'done') {
          this.remove(job.id);
          touched.push(toJobRecord(job));
        }
      } catch {
        // Best-effort bulk: a row that raced away (retention prune,
        // concurrent delete) is skipped, not fatal — the count stays
        // truthful for what THIS pass touched.
      }
    }
    return { action, scope, affected: touched.length, jobs: touched };
  }
}

/** Why a live run is being stopped: the user (cancel/pause/delete) or a process shutdown. */
export type DownloadStopReason = 'user' | 'shutdown';

/** Live chapter runs by queue job id — the cancel endpoint's reach-in. */
export class ActiveDownloadRegistry {
  private readonly runs = new Map<string, (reason: DownloadStopReason) => void>();

  register(jobId: string, stop: (reason: DownloadStopReason) => void): void {
    this.runs.set(jobId, stop);
  }

  /**
   * Drop a run's hook — only if it is still THIS run's (`stop` as
   * registered): a run fenced by the lane watchdog unwinds after its job
   * was re-claimed, and must not unhook the new run.
   */
  unregister(jobId: string, stop?: (reason: DownloadStopReason) => void): void {
    if (stop === undefined || this.runs.get(jobId) === stop) {
      this.runs.delete(jobId);
    }
  }

  /** Returns false when no live run holds the id (queued row: nothing to abort). */
  cancel(jobId: string): boolean {
    const stop = this.runs.get(jobId);
    if (stop === undefined) {
      return false;
    }
    stop('user');
    return true;
  }

  /**
   * SIGTERM drain (operator F6): stop EVERY live run as a shutdown — each
   * handler aborts its in-flight work and reports `interrupted`, so its
   * row goes back to the pool resumable instead of finishing (or failing)
   * against a closing hub/db. Returns how many runs were interrupted.
   */
  interruptAll(): number {
    const stops = [...this.runs.values()];
    for (const stop of stops) {
      stop('shutdown');
    }
    return stops.length;
  }

  get size(): number {
    return this.runs.size;
  }
}

export interface DownloadLaneDeps {
  readonly queue: JobQueue;
  readonly wsHub: WsHub;
  readonly library: SqliteLibraryStore;
  /** `<dataDir>` — downloads work dirs + the library root live under it. */
  readonly dataDir: string;
  readonly engine: EngineDownloadOptions;
  /**
   * ENGINE SUBSTRATE SEAM (engine-boundary story): the §7.1 download-event
   * hooks factory. Defaults to the wasmoon-backed EngineDownloadHooks; the
   * assembly injects the ModuleRuntime substrate's factory (the
   * stub-substrate boot proof substitutes scripted hooks here).
   */
  readonly createHooks?: (
    moduleId: string,
    options: EngineDownloadOptions,
  ) => Promise<ModuleDownloadHooks>;
  readonly active: ActiveDownloadRegistry;
  readonly log: (message: string) => void;
  /**
   * Told when a handler lets go of the work dir of a row that was
   * deleted meanwhile: nothing resumes from it, so the assembly's
   * work-dir sweep can remove it (validated NEW-3 re-check, story 57).
   */
  readonly onRowGone?: () => void;
  /** Per-image retry budget (default 2 — FMD2 RetryCount analog). */
  readonly imageRetryBudget?: number;
  /**
   * Output defaults read seam (PUT /api/settings/output): consulted
   * per-job at pack/finalize time so a settings change applies to NEW
   * jobs only. Defaults to zip + no rename template.
   */
  readonly outputDefaults?: () => OutputDefaultsT;
  /**
   * [parity-sweep] M10: Performance knobs read per-job (PUT
   * /api/settings/performance): retryCount = the per-image budget,
   * threadsPerChapter = the image-worker width. Absent = the
   * pre-settings truth (2 / 1).
   */
  readonly performance?: () => PerformanceSettingsT;
  /**
   * [parity-sweep] M4: filename-policy mode provider — the ASSEMBLY
   * composes the precedence (env > setting > parity default) and hands
   * the lane a resolved mode; undefined keeps env resolution inside
   * the contract's applyFileNamePolicy.
   */
  readonly fileNamePolicy?: () => FileNamePolicyMode | undefined;
  /** [parity-sweep] M10: download-lane slot count (applies at start). */
  readonly parallelChapters?: number;
  /**
   * TLA+ JobLifecycle F6: the lane watchdog — a chapter run that reports
   * no progress for this long is aborted and retried (failed
   * `worker_stalled` once its attempts are spent). Default
   * {@link DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS}; FMD_DOWNLOAD_STALL_TIMEOUT_MS.
   */
  readonly stallTimeoutMs?: number;
  /**
   * [pipe-health] Per-host pacing (DESIGN-NORTHSTAR §2 PIPE): awaited
   * before a claimed job's first module hop — concurrent jobs whose
   * modules share a RootURL host are spaced (no bursts that trip
   * anti-bot) while different hosts proceed in parallel. Absent =
   * unpaced (hermetic tests; the pacing unit tests pin the spacing).
   */
  readonly pacer?: HostPacerPort;
  /**
   * Outbound-webhook seam (D1 §3 pipeline: scheduler → download →
   * library → webhook): invoked ONCE per finalized chapter with the
   * `chapter.downloaded` payload (individual — never coalesced). The
   * notifier's emit is fire-and-forget and never throws by contract;
   * the lane guards the call anyway (a notification must never take
   * the download path down). Absent = no webhook wired (hermetic
   * lane tests).
   */
  readonly onChapterDownloaded?: (data: ChapterDownloadedData) => void;
  /**
   * Page-image outbound policy per module (allow-list + effective proxy,
   * outbound-policy.ts), resolved per job so a proxy change applies to
   * the next job. Absent = loopback-only, direct (hermetic lane tests).
   */
  readonly outbound?: (moduleId: string) => OutboundPolicy;
}

/** Where the download handler is (the fallback failure-cause source). */
type LanePhase = 'prepare' | 'hooks' | 'download' | 'pack';

/**
 * The typed cause of an error that escaped to the handler's catch-all
 * (story 25): the cause the source attached wins (engine hooks, the
 * engine thread); a filesystem error is `storage`; a save-to outside
 * the library root is `storage` (the local layout refused it); in the
 * pack/finalize phase everything is local (`storage`); otherwise it is
 * the engine's own side (`engine`).
 */
function causeOfLaneError(error: unknown, phase: LanePhase): JobFailureCause {
  const typed = failureCauseOf(error);
  if (typed !== undefined) {
    return typed;
  }
  if (error instanceof SaveToEscapeError || isStorageError(error) || phase === 'pack') {
    return 'storage';
  }
  return 'engine';
}

/** Deterministic work-dir segment for a URL's tail (path-safe) — the
 * shared derivation now lives in jobs/library/filenames.ts (urlSegment). */

/**
 * TLA+ JobLifecycle F6: the default no-progress bound of a chapter run
 * (10 min). Progress is reported at every stage and after every image,
 * so the longest legitimate gap is one image under its own bounds — the
 * per-op engine deadline, the image fetch timeout with its retries, an
 * anti-bot solve (60 + 5 s) — or one pack (its own 120 s watchdog).
 * FMD2 has no task-level bound (only its connection timeout and retry
 * count), so this is a backstop for an await that never settles, set
 * far above every legitimate gap rather than tuned to one.
 * Not covered by the op deadline (it is armed when the op STARTS, review
 * S2): the wait in the interactive engine thread's serial queue and in
 * the module connection queue (MaxConnectionLimit). Ahead of a chapter
 * op the queue holds at most the favorites checks in flight
 * (FMD_FAVORITE_THREADS, default 1), the info/browse ops of open pages
 * and other chapters' ops, each under its own 60 s event deadline (plus
 * at most one 65 s solve per site); a few minutes in the worst common
 * case. A healthy download stuck behind an unusually long queue costs
 * one retry (the row goes back with its markers), never data — so the
 * bound stays at 10 min, raise it with the env var on hosts that queue
 * more.
 */
export const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 10 * 60_000;

const DOWNLOAD_STAGE = 'download';

/**
 * Downloads parity: sliding-window transfer-rate meter (FMD2 shows the
 * HTTP rate while a task is in DOWNLOAD). Cumulative byte ticks over
 * the last ~5s window → bytes/second; before two samples (or once the
 * window goes quiet) the rate is undefined and the progress payload
 * simply omits it.
 */
export class TransferRateMeter {
  private static readonly WINDOW_MS = 5000;

  private readonly samples: { at: number; totalBytes: number }[] = [];
  private totalBytes = 0;

  add(byteLength: number, now = Date.now()): void {
    this.totalBytes += byteLength;
    this.samples.push({ at: now, totalBytes: this.totalBytes });
    const cutoff = now - TransferRateMeter.WINDOW_MS;
    while (this.samples.length > 2 && (this.samples[0]?.at ?? now) < cutoff) {
      this.samples.shift();
    }
  }

  /** Windowed bytes/second (undefined until two samples / after quiet). */
  bytesPerSecond(now = Date.now()): number | undefined {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (first === undefined || last === undefined || this.samples.length < 2) {
      return undefined;
    }
    if (now - last.at > TransferRateMeter.WINDOW_MS) {
      return undefined; // window went quiet — no honest current rate
    }
    const elapsedSeconds = (last.at - first.at) / 1000;
    if (elapsedSeconds <= 0) {
      return undefined;
    }
    return Math.round((last.totalBytes - first.totalBytes) / elapsedSeconds);
  }
}

/**
 * The `download` lane: one slot runs one chapter end-to-end (claim →
 * download → pack → finalize → done). `concurrency: 1` — FMD2 serializes
 * a chapter's images; several chapters queue FIFO behind each other.
 */
export function downloadLane(deps: DownloadLaneDeps): LaneRunnerLaneOptions {
  const handler: LaneHandler = async (job, ctx): Promise<LaneHandlerOutcome> => {
    const payload = job.payload;
    if (payload.type !== 'download') {
      return { type: 'failed', kind: 'worker_stalled', cause: 'engine', error: `non-download payload on the download lane: ${payload.type}` };
    }
    // [library-integrity] the WHOLE sanitized title (FMD2 '%MANGA%'
    // parity), never its last '/'-segment; the work dir is keyed by the
    // chapter identity under <dataDir>/staging/work (validated NEW-1).
    const mangaSegment = seriesFolderName(payload.mangaTitle, payload.mangaUrl);
    const chapterSegment = urlSegment(payload.chapterLink, 'chapter');
    const moduleSegment = sanitizeFileName(payload.moduleId);
    const workDir = chapterWorkDir(deps.dataDir, payload.moduleId, payload.mangaUrl, payload.chapterLink);
    const workLease = workDirLeases.acquire(workDir);
    deps.log(`job ${job.id}: downloading ${payload.chapterLink} (work dir ${workDir})`);

    ctx.setProgress({ stage: 'prepare', done: 0, total: 0 });

    let hooks: ModuleDownloadHooks | undefined;
    let runner: DownloadChapterRunner | undefined;
    // Cancel wins (TLA+ JobLifecycle F1, MC_fixed): the cancel hook is
    // registered for the WHOLE handler — not just the run() window — so
    // a cancel/pause/delete landing while the job waits on the host
    // pacer, builds its hooks, or packs is seen. The hook aborts what is
    // abortable (the pacer wait, the image run); every side-effecting
    // step is additionally gated on the ROW still being `running`, which
    // is the durable truth the API wrote (cancel/pause → cancelled,
    // delete → gone) and the only check that also covers a cancel
    // landing after run() already returned.
    let abortRequested = false;
    // A shutdown stop (SIGTERM drain) is not a cancel: the row is still
    // `running` and must go back to the pool resumable (`interrupted`).
    let interrupted = false;
    let signalAbort: () => void = (): void => undefined;
    const aborted = new Promise<void>((resolve) => {
      signalAbort = resolve;
    });
    const stopRun = (reason: DownloadStopReason): void => {
      abortRequested = true;
      interrupted = interrupted || reason === 'shutdown';
      signalAbort();
      runner?.cancel(reason === 'shutdown' ? 'interrupted by shutdown' : 'cancelled by user');
    };
    deps.active.register(job.id, stopRun);
    // TLA+ JobLifecycle F6: the lane's stall watchdog aborted this run.
    // It is handled like a cancel — the image run stops, every
    // side-effecting step below sees stillRunning() false — and the
    // runner, not this handler, decides the row's outcome.
    const onStall = (): void => {
      abortRequested = true;
      signalAbort();
      runner?.cancel('stalled (lane watchdog)');
    };
    if (ctx.signal?.aborted === true) {
      onStall();
    } else {
      ctx.signal?.addEventListener('abort', onStall, { once: true });
    }
    const stillRunning = (): boolean => {
      if (abortRequested) {
        return false;
      }
      // Production rows are `running` here (claimed); "live, unheld and
      // not terminal" is the same predicate there and lets the lane's
      // unit drills hand the handler an unclaimed queued row.
      const row = deps.queue.get(job.id);
      return row !== undefined && !isTerminalJobState(row.state) && !row.paused;
    };
    const abandon = (where: string): LaneHandlerOutcome => {
      if (interrupted) {
        deps.log(`job ${job.id}: interrupted by shutdown during ${where} — requeued (markers kept, resumes on restart)`);
        return { type: 'interrupted', reason: `interrupted by shutdown during ${where} — resumes on restart` };
      }
      const row = deps.queue.get(job.id);
      deps.log(
        `job ${job.id}: ${row === undefined ? 'deleted' : row.state} during ${where} — abandoned (no library file, no ledger entry)`,
      );
      // Applied as a lost race (the row is cancelled or gone).
      return { type: 'failed', kind: 'net', error: `cancelled during ${where}` };
    };
    // [story 25] where the handler is — the fallback cause of an error
    // that carries none (set at the source wherever the source knows).
    let phase: LanePhase = 'prepare';
    try {
      if (!stillRunning()) {
        return abandon('start');
      }
      // TLA+ FavoritesPipe F9: a crash between finalize/record and the
      // `done` transition leaves this row live (recoverOrphans → retry)
      // although its chapter is already in the library. A library file
      // recorded AFTER this row was created is that finish (an explicit
      // redownload row predates no such file — the file it replaces is
      // older), so the row completes without fetching again. Never keyed
      // on the ledger: the engine writes the ledger at enqueue (F16).
      // Only a re-claim (attempts > 1) can be that row: the crash is
      // always followed by recoverOrphans → retry → claim again. A row
      // whose file is gone from disk (deleted in the crash window) is
      // not finished: the chapter downloads again.
      const recordedPath =
        job.attempts > 1
          ? deps.library.libraryFilePathForChapter(
              payload.moduleId,
              payload.mangaUrl,
              payload.chapterLink,
              job.createdAt,
            )
          : undefined;
      const finishedPath = recordedPath !== undefined && existsSync(recordedPath) ? recordedPath : undefined;
      if (finishedPath !== undefined) {
        // The crash may have landed between the record and the ledger
        // dual-write; the merge is idempotent.
        deps.library.completeChapter({
          moduleId: payload.moduleId,
          url: payload.mangaUrl,
          chapterLinks: [payload.chapterLink],
          ...(payload.mangaKey !== undefined ? { mangaKey: payload.mangaKey } : {}),
        });
        deps.log(`job ${job.id}: ${payload.chapterLink} already finalized at ${finishedPath} — marked done, not downloaded again`);
        workLease.complete();
        // Keep the pre-crash attempt's page count (as PR #19 does); only
        // the artifact path is authoritative here.
        const total = job.progress?.total ?? 0;
        ctx.setProgress({ stage: 'finalize', done: total, total, libraryPath: finishedPath });
        return { type: 'done' };
      }
      // [check-races] NORTHSTAR §3 clamp, BEFORE any traffic: a save-to
      // that resolves outside the library root (a stored value from
      // before the API check, or a symlink) fails the job with its
      // reason (kind 'pack' via the catch below — triage shows it); the
      // stored value is never rewritten.
      if (payload.saveTo !== undefined) {
        deps.library.saveToDir(payload.saveTo);
      }

      // [pipe-health] Per-host pacing (DESIGN-NORTHSTAR §2 PIPE): the
      // claimed job's FIRST module hop waits for its host's bucket —
      // concurrent download jobs (and favorites checks, which share the
      // ONE pacer) whose modules resolve to the same RootURL host are
      // spaced ≥ intervalMs apart, never a synchronized burst, while
      // DIFFERENT hosts proceed in parallel. Acquired once per job
      // attempt (ahead of the module session), not per image: the
      // §7.1 image-level cadence is the runner's own retry/threads
      // business. Awaiting before any engine state is built keeps the
      // wait cancellable-cheap (the handler-wide registry hook above
      // releases it, and the pacer's FIFO hands the token to the next
      // waiter — the slot is never lost).
      if (deps.pacer !== undefined) {
        // A cancel stops the wait (the pacer still hands the abandoned
        // token on in FIFO order — spacing only ever errs slower).
        await Promise.race([deps.pacer.acquire(payload.moduleId), aborted]);
        if (!stillRunning()) {
          return abandon('the host pacer wait');
        }
      }

      // Default = the wasmoon-backed hooks, loaded lazily through the
      // production door (keeps the lane's static graph wasmoon-free for
      // substituted substrates; the assembly always injects createHooks).
      const createHooks =
        deps.createHooks ??
        (async (moduleId: string, options: EngineDownloadOptions): Promise<ModuleDownloadHooks> =>
          (await import('../engine/index.js')).EngineDownloadHooks.create(moduleId, options));
      phase = 'hooks';
      hooks = await createHooks(payload.moduleId, deps.engine);
      if (!stillRunning()) {
        return abandon('hook creation');
      }
      // [story 25] F11: the module's MaxConnectionLimit (FMD2
      // ConnectionsQueue, WebsiteModules.pas:309,358) bounds EVERY
      // connection of the module — this job's images, the other running
      // chapters' images and the engine workers' module requests share
      // one queue; the thread count is clamped like
      // TTaskThread.GetCurrentLimit (uDownloadsManager.pas:869-880).
      const registration = deps.engine.modules().find((m): boolean => m.id === payload.moduleId);
      const connectionGate = moduleConnectionGate(payload.moduleId, registration?.maxConnectionLimit);
      const limiter = connectionGate !== undefined
        ? new ModuleConnectionSiteLimiter(connectionGate)
        : new PerHostSiteLimiter();
      phase = 'download';
      const resumeMarkers = readMarkers(workDir);
      // Downloads parity: FMD2 shows the HTTP transfer rate while a
      // task is in DOWNLOAD — the meter feeds the WS progress payload.
      const rateMeter = new TransferRateMeter();
      runner = new DownloadChapterRunner(
        { module: hooks, pool: new ConcurrentImageWorkerPool(), limiter },
        {
          moduleId: payload.moduleId,
          mangaUrl: payload.mangaUrl,
          chapterLink: payload.chapterLink,
          ...(payload.chapterName !== undefined ? { chapterName: payload.chapterName } : {}),
          workDir,
          // [parity-sweep] M10: threads-per-chapter (FMD2
          // MaxThreadPerTaskLimit) + retry count, read per-job.
          maxThreadPerTaskLimit: currentMaxThread(
            deps.performance?.().threadsPerChapter ?? 1,
            registration?.maxThreadPerTaskLimit,
            registration?.maxConnectionLimit,
          ),
          ...(resumeMarkers !== undefined ? { resumeMarkers } : {}),
          imageRetryBudget: deps.performance?.().retryCount ?? deps.imageRetryBudget ?? 2,
          ...(deps.outbound !== undefined ? { outbound: deps.outbound(payload.moduleId) } : {}),
          persistMarkers: (pageLinks): void => {
            writeMarkers(workDir, pageLinks);
            const done = pageLinks.filter((marker): boolean => marker === 'D').length;
            const rate = rateMeter.bytesPerSecond();
            ctx.setProgress({
              stage: DOWNLOAD_STAGE,
              done,
              total: pageLinks.length,
              ...(rate !== undefined ? { rate } : {}),
            });
          },
          onImageSaved: (_workId, byteLength): void => {
            rateMeter.add(byteLength);
          },
        },
      );
      const result = await runner.run();
      runner = undefined;

      if (result.state === 'cancelled' && interrupted) {
        return abandon('the image run');
      }
      if (result.state === 'cancelled') {
        deps.log(`job ${job.id}: cancelled (${result.done}/${result.total} images, markers persisted)`);
        // The row is already `cancelled` (the endpoint transitioned it);
        // this outcome is the benign no-op path.
        return { type: 'failed', kind: 'net', error: result.reason ?? 'cancelled' };
      }
      if (result.state === 'failed') {
        const detail = result.failures
          .slice(0, 3)
          .map((failure): string => `#${String(failure.workId)}: ${failure.reason}`)
          .join('; ');
        if (result.failures.length > 0) {
          // §7.1 running → retry: the next attempt resumes from the
          // persisted markers (files on disk are the truth).
          return {
            type: 'retry',
            error: `${String(result.failures.length)} image(s) failed — ${detail}`,
            ...(result.cause !== undefined ? { cause: result.cause } : {}),
          };
        }
        return {
          type: 'failed',
          kind: 'net',
          error: result.reason ?? 'chapter download failed',
          ...(result.cause !== undefined ? { cause: result.cause } : {}),
        };
      }
      // run() reports done when the last image landed even if a cancel
      // arrived meanwhile (it checks isFinished() first) — the row decides.
      if (!stillRunning()) {
        return abandon('the image run');
      }
      phase = 'pack';

      // ── pack (§7.3): savedFiles in WorkId order → archive in the work dir ──
      // Format comes from the output defaults (FMD2 Save-to parity,
      // PUT /api/settings/output): the §7.3 packer set zip/cbz/pdf/epub,
      // read per-job so a settings change applies to NEW jobs only.
      // The seam-absent fallback carries the FROZEN scan-target
      // defaults (D1 §2 EXIT): cbz + '%NUMBERING% %CHAPTER%'.
      // Downloads parity: the progress stage carries the FMD2 status
      // palette names — COMPRESS for the zip/cbz packers, CONVERT for
      // pdf/epub (uBaseUnit task states).
      const output: OutputDefaultsT =
        deps.outputDefaults?.() ?? {
          format: 'cbz',
          chapterNameTemplate: DEFAULT_CHAPTER_NAME_TEMPLATE,
          unicodeReplacement: false,
          unicodeReplacementChar: '_',
          digitPadding: 0,
          removeMangaName: false,
        };
      const packStage: 'compress' | 'convert' =
        output.format === 'pdf' || output.format === 'epub' ? 'convert' : 'compress';
      ctx.setProgress({ stage: packStage, done: result.done, total: result.total });
      // [parity-sweep] M6/M8: digitPadding (FMD2 lfm:4026) sets the
      // minimum page-number width inside the archive entry names.
      const pages = result.savedFiles
        .map((filePath, workId): { workId: number; filePath: string; fileName: string } | undefined => {
          if (filePath === '') {
            return undefined;
          }
          const dot = filePath.lastIndexOf('.');
          const ext = dot === -1 ? 'jpg' : filePath.slice(dot + 1);
          return {
            workId,
            filePath,
            fileName: `${indexFileName(workId, output.digitPadding)}.${ext}`,
          };
        })
        .filter((page): page is { workId: number; filePath: string; fileName: string } => page !== undefined);

      // ── filename + folder BEFORE the pack (D1 §2 EXIT): ComicInfo
      // Series must equal the FINAL series folder, so the effective
      // folder resolves before the archive is built and rides the pack
      // as metadata — the archive and its eventual library path can
      // never disagree about the series.
      // [library-layout] the module is NOT a path segment: the default
      // target is `<libraryRoot>/<effective manga folder>/<file>` where
      // the effective folder is the clean sanitized title, or the
      // suffixed `<manga> [<module>]` duplicate form when a DIFFERENT
      // module already claims the title (computed once, persisted on
      // the favorite/ledger — never recomputed). saveTo (edSaveTo)
      // still REPLACES the computed prefix entirely, and no effective
      // folder is derived for an overridden download.
      // Filename: the FMD2 custom-rename template when the output
      // defaults carry one (edOptionMangaCustomRename parity — the
      // FROZEN default is '%NUMBERING% %CHAPTER%', D1 §7; '' keeps the
      // chapter-name fallback — the previous behavior). `<numbering>`
      // is the payload's 1-based list ordinal zero-padded FMD2-style
      // (uSilentThread.pas:338) — NEVER a number parsed from the
      // chapter title (D1 §5).
      const chapterLabel: string = payload.chapterName ?? chapterSegment;
      const websiteLabel: string =
        deps.engine.modules().find((m): boolean => m.id === payload.moduleId)?.name ?? '';
      const rawFileName: string =
        output.chapterNameTemplate !== ''
          ? resolveChapterFileName({
              template: output.chapterNameTemplate,
              chapterName: chapterLabel,
              website: websiteLabel,
              manga: payload.mangaTitle ?? mangaSegment,
              numbering: formatChapterNumbering(payload.chapterPosition, output.digitPadding),
              // [parity-sweep] M4: assembly-resolved policy mode
              // (env > setting > parity default).
              ...(deps.fileNamePolicy !== undefined && deps.fileNamePolicy() !== undefined
                ? { mode: deps.fileNamePolicy() }
                : {}),
            })
          : sanitizeFileName(chapterLabel) === ''
            ? chapterSegment
            : sanitizeFileName(chapterLabel);
      const fileName = truncateKeepTail(
        applyOutputRenameOptions(rawFileName, output, payload.mangaTitle ?? mangaSegment),
        120,
            );
      // [library-layout] rule 2: the effective folder (clean, or the
      // suffixed duplicate form when a different module claims the
      // title) — resolved ONLY for default-layout downloads; a saveTo
      // override replaces the prefix and derives nothing.
      const effectiveManga: string =
        payload.saveTo !== undefined
          ? mangaSegment
          : deps.library.resolveMangaFolder({
              moduleId: payload.moduleId,
              mangaUrl: payload.mangaUrl,
              segment: mangaSegment,
              ...(payload.mangaTitle !== undefined ? { title: payload.mangaTitle } : {}),
            });
      // ComicInfo Series = the containing folder's name (D1 §3
      // "folder name = ComicInfo Series"): the effective folder for
      // default-layout downloads, the saveTo target's last path
      // segment for an overridden one.
      const seriesName: string =
        payload.saveTo !== undefined
          ? (payload.saveTo.split(/[\\/]/).filter((s) => s !== '').at(-1) ?? payload.saveTo)
          : effectiveManga;
      const packed = await createPacker(output.format).pack(pages, {
        outputDir: workDir,
        ...(output.format === 'zip' || output.format === 'cbz'
          ? {
              comicInfo: {
                series: seriesName,
                title: chapterLabel,
                web: payload.mangaUrl,
                notes: websiteLabel,
              },
            }
          : {}),
      });

      // ── finalize (§7.1 step 5): atomic move + ledger + listing row ──
      // Last gate: from here to `return done` the stretch is synchronous
      // (finalize → recordLibraryFile → completeChapter → progress), so
      // no cancel can interleave once this check passes.
      if (!stillRunning()) {
        rmSync(packed.filePath, { force: true });
        return abandon('packing');
      }
      const finalized = deps.library.finalize({
        manga: effectiveManga,
        fileName,
        ext: output.format,
        sourcePath: packed.filePath,
        ...(payload.saveTo !== undefined ? { saveTo: payload.saveTo } : {}),
        // never replaces a file the ledger does not record for this series (F7)
        owner: { moduleId: moduleSegment, mangaUrl: payload.mangaUrl },
      });
      try {
        deps.library.recordLibraryFile({
          moduleId: moduleSegment,
          manga: effectiveManga,
          fileName: `${fileName}.${output.format}`,
          path: finalized.path,
          bytes: finalized.bytes,
          // File-state provenance (one ledger truth): the row keys onto
          // the downloaded-chapters ledger identity (manga url + chapter
          // link) so per-title file listings never guess by path layout.
          mangaUrl: payload.mangaUrl,
          chapterLink: payload.chapterLink,
        });
        // §7.2 ledger dual-write (global row; favorite-side when the job
        // carries the favorites provenance key).
        deps.library.completeChapter({
          moduleId: payload.moduleId,
          url: payload.mangaUrl,
          chapterLinks: [payload.chapterLink],
          ...(payload.mangaKey !== undefined ? { mangaKey: payload.mangaKey } : {}),
        });
      } catch (error: unknown) {
        // TLA+ JobLifecycle F7: the file is already at its final path
        // but its library_files row / ledger write failed (SQLITE_FULL,
        // BUSY past the timeout). `failed` left an untracked file that
        // was never retried (and whose bare folder then read as a
        // foreign claim, suffixing the next attempt's folder). Instead:
        // roll a FRESH artifact back (unlink it, drop its folder if that
        // leaves it empty) and return `retry` — the next attempt resumes
        // from the markers, re-finalizes onto the same path and records
        // it once storage recovers. A REPLACED artifact (redownload onto
        // an existing, already-recorded file) stays where it is.
        const message = error instanceof Error ? error.message : String(error);
        if (!finalized.replaced) {
          try {
            rmSync(finalized.path, { force: true });
            rmdirSync(dirname(finalized.path));
          } catch {
            // folder not empty / already gone — nothing else to undo
          }
        }
        deps.log(
          `job ${job.id}: finalized ${finalized.path} but recording it failed — ${message} (${finalized.replaced ? 'kept the replaced file' : 'rolled back'}; will retry)`,
        );
        return { type: 'retry', error: `library record failed after finalize: ${message}`, cause: 'storage' };
      }
      deps.log(`job ${job.id}: done — ${finalized.path} (${String(finalized.bytes)}B, ${String(pages.length)} pages)`);
      // Final + recorded: the work dir (images, markers, archive) is spent (NEW-2).
      workLease.complete();
      // Downloads parity: the finalized artifact path rides the durable
      // progress snapshot — delete(+data) resolves it to remove the
      // library file alongside the job row.
      ctx.setProgress({
        stage: 'finalize',
        done: result.total,
        total: result.total,
        libraryPath: finalized.path,
      });
      // Outbound webhook (D1 §3): the individual chapter.downloaded
      // event — one per finalized chapter, fire-and-forget.
      if (deps.onChapterDownloaded !== undefined) {
        try {
          deps.onChapterDownloaded({
            moduleId: payload.moduleId,
            mangaTitle: payload.mangaTitle ?? mangaSegment,
            mangaUrl: payload.mangaUrl,
            chapterLink: payload.chapterLink,
            ...(payload.chapterName !== undefined && payload.chapterName !== ''
              ? { chapterName: payload.chapterName }
              : {}),
            ...(payload.chapterPosition !== undefined
              ? { chapterPosition: payload.chapterPosition }
              : {}),
            fileName: `${fileName}.${output.format}`,
            path: finalized.path,
            bytes: finalized.bytes,
            format: output.format,
            jobId: job.id,
          });
        } catch {
          // fire-and-forget by contract — never the download path's problem
        }
      }
      return { type: 'done' };
    } catch (error: unknown) {
      if (interrupted) {
        // An error raised by the shutdown itself (closing stores) is not
        // the chapter's failure.
        return abandon('shutdown');
      }
      return {
        type: 'failed',
        kind: error instanceof SaveToEscapeError ? 'pack' : 'net',
        error: error instanceof Error ? error.message : String(error),
        cause: causeOfLaneError(error, phase),
      };
    } finally {
      ctx.signal?.removeEventListener('abort', onStall);
      deps.active.unregister(job.id, stopRun);
      const workDirLeft = workLease.release();
      if (workDirLeft !== undefined) {
        deps.log(`job ${job.id}: work dir ${workDir} not removed (${workDirLeft}) — the boot sweep retries`);
      }
      if (deps.onRowGone !== undefined && deps.queue.get(job.id) === undefined) {
        deps.onRowGone();
      }
      if (hooks !== undefined) {
        await hooks.dispose();
      }
    }
  };

  // [parity-sweep] M10: parallelChapters (FMD2 simultaneous-chapter
  // parity) — the lane slot count is fixed at LaneRunner start, so the
  // value is read once at construction (server start); the UI documents
  // "applies on restart".
  return {
    concurrency: deps.parallelChapters ?? 1,
    handler,
    stallTimeoutMs: deps.stallTimeoutMs ?? DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
  };
}

/** Assemble the queue + lane runner pair (the runtime's download path). */
export function startDownloadLane(
  queue: JobQueue,
  deps: Omit<DownloadLaneDeps, 'queue'>,
  gate?: LaneBootGate,
): LaneRunner {
  const options: LaneRunnerOptions = {
    lanes: { download: downloadLane({ ...deps, queue }) },
    log: deps.log,
  };
  const runner = gate === undefined ? new LaneRunner(queue, options) : new BootGatedLaneRunner(queue, options, gate);
  runner.start();
  return runner;
}

/**
 * [check-races] TLA+ FavoritesPipe F10 / FixLaneBootGate: the download
 * lane must not CLAIM before the module registry is ready. The lane
 * starts inside buildRuntime while the D20 bootstrap is still sweeping,
 * and every job claimed then failed in milliseconds with a terminal
 * "unknown module" — so every ordinary restart burned the whole queue
 * (and the dual-written auto-download chapters were never re-detected).
 * Until `ready()` holds no slot is spawned: queued/retry rows simply
 * stay queued (non-terminal) and the lane starts the first poll after
 * the registry lands. Isolated to this file on purpose — no queue
 * internals change.
 */
export interface LaneBootGate {
  /** True once the module registry is booted (claims may begin). */
  readonly ready: () => boolean;
  /** Readiness poll cadence (default 250 ms — the lane's claim poll). */
  readonly pollMs?: number;
  /** Told once when a start is first held (so a held queue is never silent). */
  readonly onHold?: () => void;
  /** Told once when the gate opens after having held. */
  readonly onOpen?: () => void;
  /**
   * `ready()` threw: told once per streak of throwing polls (the gate
   * keeps polling as not-ready), so a gate that never opens says why.
   */
  readonly onReadyError?: (error: unknown) => void;
}

/** Exported for the gate's own tests; the runtime builds it via {@link startDownloadLane}. */
export class BootGatedLaneRunner extends LaneRunner {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private held = false;
  private readyFailing = false;

  public constructor(
    queue: JobQueue,
    options: LaneRunnerOptions,
    private readonly gate: LaneBootGate,
  ) {
    super(queue, options);
  }

  public override start(): void {
    if (this.stopped) {
      return;
    }
    // Story 68: a throwing gate seam (ready() or a log hook) must never
    // skip the re-poll below or the start — the lane would stay held
    // forever (from a timer tick the throw was an uncaught exception).
    let ready = false;
    try {
      ready = this.gate.ready();
      this.readyFailing = false;
    } catch (error: unknown) {
      ready = false;
      if (!this.readyFailing) {
        this.readyFailing = true;
        try {
          this.gate.onReadyError?.(error);
        } catch {
          // a log hook never blocks the lane
        }
      }
    }
    if (ready) {
      if (this.held) {
        try {
          this.gate.onOpen?.();
        } catch {
          // a log hook never blocks the lane
        }
      }
      super.start();
      return;
    }
    if (!this.held) {
      this.held = true;
      try {
        this.gate.onHold?.();
      } catch {
        // a log hook never blocks the lane
      }
    }
    this.timer = setTimeout((): void => {
      this.timer = undefined;
      this.start();
    }, this.gate.pollMs ?? 250);
    this.timer.unref();
  }

  public override async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await super.stop();
  }
}

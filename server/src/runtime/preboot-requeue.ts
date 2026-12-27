/**
 * [check-races] One-time repair for the queue rows the pre-boot claim
 * burned (TLA+ FavoritesPipe F10). Before the download lane's boot gate
 * (`LaneBootGate`, download-lane.ts) every ordinary restart claimed the
 * queued jobs while the module registry was still empty, and each one
 * ended terminal `failed` with exactly `unknown module: <moduleId>`.
 * Auto-download chapters among them were already dual-written as known,
 * so no favorites check ever re-detects them.
 *
 * Decision (documented in the story evidence): once, on the first boot
 * of a version with the gate, re-enqueue every such row whose module IS
 * registered now — through the same chained re-enqueue the triage Retry
 * button uses (a fresh row that resumes from the persisted markers).
 * Rows are left alone when:
 *   - the error is anything else (a real failure keeps its verdict);
 *   - the module is still unknown after boot (a genuinely removed module
 *     fails the same way again — retrying it would only churn);
 *   - a NEWER row exists for the same chapter (someone already retried
 *     or re-downloaded it).
 * A settings marker makes it run once per data dir; later boots cannot
 * produce such rows any more (the gate holds every claim until boot).
 */
import type { JobQueue, QueueJob } from '../jobs/queue/queue.js';

/** app_settings key: set once the repair has run on this data dir. */
export const PREBOOT_REQUEUE_SETTING = 'jobs.prebootUnknownModuleRequeue';

/** Upper bound on the rows inspected (the queue's list is paged). */
const SCAN_LIMIT = 100_000;

/** True for a row the pre-boot claim burned (see the module doc). */
export function isPrebootBurn(job: QueueJob): boolean {
  return (
    job.lane === 'download' &&
    job.state === 'failed' &&
    job.payload.type === 'download' &&
    job.error === `unknown module: ${job.payload.moduleId}`
  );
}

export interface PrebootRequeueDeps {
  readonly queue: Pick<JobQueue, 'list'>;
  /** The triage/Downloads Retry action (chained fresh attempt). */
  readonly retry: (jobId: string) => void;
  /** Whether the booted registry knows the module. */
  readonly isKnownModule: (moduleId: string) => boolean;
}

/** Re-enqueue the burned rows; returns how many were re-enqueued. */
export function requeuePrebootBurnedJobs(deps: PrebootRequeueDeps): number {
  const rows = deps.queue.list({ lane: 'download', limit: SCAN_LIMIT });
  // The newest row per chapter: only that one may be re-enqueued.
  const newest = new Map<string, QueueJob>();
  for (const row of rows) {
    if (row.payload.type !== 'download') {
      continue;
    }
    const key = chapterKey(row.payload.moduleId, row.payload.chapterLink);
    const seen = newest.get(key);
    if (seen === undefined || row.createdAt > seen.createdAt) {
      newest.set(key, row);
    }
  }
  let requeued = 0;
  for (const row of rows) {
    if (!isPrebootBurn(row) || row.payload.type !== 'download') {
      continue;
    }
    if (!deps.isKnownModule(row.payload.moduleId)) {
      continue;
    }
    if (newest.get(chapterKey(row.payload.moduleId, row.payload.chapterLink))?.id !== row.id) {
      continue;
    }
    try {
      deps.retry(row.id);
      requeued += 1;
    } catch {
      // the row changed under us (deleted, retried) — leave it
    }
  }
  return requeued;
}

function chapterKey(moduleId: string, chapterLink: string): string {
  return `${moduleId}\n${chapterLink}`;
}

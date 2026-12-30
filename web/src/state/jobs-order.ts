/**
 * Downloads queue display order (v0.4.3 owner pain: the queue rendered
 * in raw creation order — a running download buried under newer rows as
 * the queue grew). The ladder lives ONCE in @fmd/contract
 * (`compareJobsByDisplayLadder`): the server orders its list pages by
 * it, and this module mirrors the same order over the assembled rows so
 * WS events re-sort the list LIVE between refetches — a job finishing
 * or failing moves the moment the cache patch lands, no reload needed.
 */
import { compareJobsByDisplayLadder } from '@fmd/contract';
import type { JobT } from '../api/hooks';

/**
 * Sort rows by the shared display ladder (running > failed > paused >
 * queued/retry > terminal; newest transition first within a tier; id as
 * the final tiebreak). Never mutates the input.
 */
export function sortJobsForDisplay(jobs: readonly JobT[]): JobT[] {
  return [...jobs].sort(compareJobsByDisplayLadder);
}

/**
 * Keep the first occurrence per job id. Two assembly hazards make a
 * duplicate possible, and one render must show one row (React keys stay
 * unique):
 *
 * - a WS `queued` event PREPENDS the new job to every loaded page of
 *   the infinite query (patchJobsPage) — flatMapping the pages would
 *   repeat it once per page;
 * - a state flip can move a row across a page boundary mid-pagination
 *   (keyset cursors never repeat a row WITHIN a listing, but a row that
 *   re-tiers between page fetches can land on the next page again).
 */
export function dedupeJobsById(jobs: readonly JobT[]): JobT[] {
  const seen = new Set<string>();
  const rows: JobT[] = [];
  for (const job of jobs) {
    if (!seen.has(job.id)) {
      seen.add(job.id);
      rows.push(job);
    }
  }
  return rows;
}

const TERMINAL_STATES: ReadonlySet<JobT['state']> = new Set(['done', 'failed', 'cancelled']);

function chapterIdentity(job: JobT): string | undefined {
  const link: unknown = job.payload['chapterLink'];
  return typeof link === 'string' && link !== '' ? `${job.moduleId}\u0000${link.toLowerCase()}` : undefined;
}

/**
 * [one-row] (lens L-03) One row per chapter: Pause → Resume and Retry
 * start a fresh attempt (a new job id), and the WS feed prepends it
 * while the old stopped/failed row is still in the cache — two rows,
 * the old one with a live Resume/Retry button. A TERMINAL row is dropped
 * when a newer attempt (higher job id) of the same chapter (module +
 * chapter link) is loaded; the server's list hides the same rows.
 */
export function collapseSupersededAttempts(jobs: readonly JobT[]): JobT[] {
  const newest = new Map<string, number>();
  for (const job of jobs) {
    const chapter = chapterIdentity(job);
    if (chapter !== undefined) {
      newest.set(chapter, Math.max(newest.get(chapter) ?? Number.NEGATIVE_INFINITY, Number(job.id)));
    }
  }
  return jobs.filter((job): boolean => {
    const chapter = chapterIdentity(job);
    return chapter === undefined || !TERMINAL_STATES.has(job.state) || (newest.get(chapter) ?? 0) <= Number(job.id);
  });
}

/**
 * Jobs-cache convergence (TLA+ WsBackfill GuardFix — F1, F1b, F4): the
 * jobs caches are written by two independent paths, WS event patches
 * and REST fetch results, and React Query writes a fetch result as is.
 * A fetch served BEFORE a transition but delivered AFTER its WS event
 * would put the older row back, and a terminal job never publishes
 * again to correct it. So both write paths keep, per job, the newest
 * snapshot they have seen:
 *
 *   - a WS snapshot only replaces a cached row that is not newer
 *     (`patchJobsPage`);
 *   - a fetch result is MERGED, not replaced: each row it carries is
 *     swapped for the cached or WS-seen snapshot of the same job when
 *     that one is newer (`jobsStructuralSharing`, wired as the jobs
 *     queries' `structuralSharing`, i.e. at write time). Membership
 *     still comes from the fetch — a row it omits is gone.
 *
 * WS snapshots are also remembered per QueryClient (`knownJobs`), so an
 * event that lands before a query's first page (no cache to patch yet)
 * still wins over the older first page when it arrives.
 *
 * "Newer" is decided by the row's own version: a later `createdAt` is a
 * later incarnation (defensive against id reuse), then a later
 * `updatedAt` — the server makes `updatedAt` strictly increasing per
 * row (every write is `MAX(now, updated_at + 1)`, queue.ts), so it is a
 * per-job version even for same-millisecond transitions. An `updatedAt`
 * tie therefore means the same row version — or a live progress event,
 * which carries the persisted row's `updatedAt` with fresher progress —
 * and the incoming snapshot wins unless it would move the job back in
 * its lifecycle (queued → running → terminal; a fallback for servers
 * predating the per-row version).
 *
 * Deletes have no snapshot: the hub answers them with `resync` (every
 * client refetches), and a fetch result's membership is authoritative.
 */
import { replaceEqualDeep, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import type { JobT, JobsPageT } from '../api/hooks';

function lifecycleRank(state: JobT['state']): number {
  switch (state) {
    case 'queued':
    case 'retry':
      return 0;
    case 'running':
      return 1;
    default:
      return 2;
  }
}

function timeMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

/** True when `a` is a strictly newer snapshot of the job than `b`. */
export function supersedes(a: JobT, b: JobT): boolean {
  const created = timeMs(a.createdAt) - timeMs(b.createdAt);
  if (created !== 0) {
    return created > 0;
  }
  const updated = timeMs(a.updatedAt) - timeMs(b.updatedAt);
  if (updated !== 0) {
    return updated > 0;
  }
  return lifecycleRank(a.state) > lifecycleRank(b.state);
}

/** Apply one job snapshot to a cached jobs page (guarded replace, or
 * prepend for an unknown id). Returns `page` itself when nothing changes. */
export function patchJobsPage(page: JobsPageT, job: JobT): JobsPageT {
  const index = page.jobs.findIndex((j): boolean => j.id === job.id);
  if (index === -1) {
    // New job (queued) — prepend; cursor drift is healed by resync.
    return { ...page, jobs: [job, ...page.jobs] };
  }
  const current = page.jobs[index];
  if (current !== undefined && supersedes(current, job)) {
    return page;
  }
  const jobs = [...page.jobs];
  jobs[index] = job;
  return { ...page, jobs };
}

/** Patch every page; `data` itself when no page changed. */
export function patchJobsData(data: InfiniteData<JobsPageT>, job: JobT): InfiniteData<JobsPageT> {
  let changed = false;
  const pages = data.pages.map((page): JobsPageT => {
    const next = patchJobsPage(page, job);
    changed ||= next !== page;
    return next;
  });
  return changed ? { ...data, pages } : data;
}

/** Newest WS-seen snapshot per job id (bounded; oldest entries go first). */
export class KnownJobs {
  private readonly rows = new Map<string, JobT>();

  constructor(private readonly limit: number = 2000) {}

  observe(job: JobT): void {
    const current = this.rows.get(job.id);
    if (current !== undefined && supersedes(current, job)) {
      return;
    }
    this.rows.delete(job.id);
    this.rows.set(job.id, job);
    while (this.rows.size > this.limit) {
      const oldest = this.rows.keys().next();
      if (oldest.done === true) {
        break;
      }
      this.rows.delete(oldest.value);
    }
  }

  get(id: string): JobT | undefined {
    return this.rows.get(id);
  }
}

const knownByClient = new WeakMap<QueryClient, KnownJobs>();

/** The WS-seen snapshots of one QueryClient (one per app). */
export function knownJobs(queryClient: QueryClient): KnownJobs {
  let known = knownByClient.get(queryClient);
  if (known === undefined) {
    known = new KnownJobs();
    knownByClient.set(queryClient, known);
  }
  return known;
}

function isJobsData(value: unknown): value is InfiniteData<JobsPageT> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const pages = (value as { pages?: unknown }).pages;
  return (
    Array.isArray(pages) &&
    pages.every(
      (page: unknown): boolean =>
        typeof page === 'object' && page !== null && Array.isArray((page as { jobs?: unknown }).jobs),
    )
  );
}

/** Merge a jobs-cache write with the newer snapshots already seen. */
export function mergeJobsData(known: KnownJobs, prev: unknown, next: unknown): unknown {
  if (!isJobsData(next)) {
    return replaceEqualDeep(prev, next);
  }
  const cached = new Map<string, JobT>();
  if (isJobsData(prev)) {
    for (const page of prev.pages) {
      for (const row of page.jobs) {
        cached.set(row.id, row);
      }
    }
  }
  let changed = false;
  const pages = next.pages.map((page): JobsPageT => {
    let pageChanged = false;
    const jobs = page.jobs.map((row): JobT => {
      let best = row;
      const old = cached.get(row.id);
      if (old !== undefined && supersedes(old, best)) {
        best = old;
      }
      const seen = known.get(row.id);
      if (seen !== undefined && supersedes(seen, best)) {
        best = seen;
      }
      pageChanged ||= best !== row;
      return best;
    });
    changed ||= pageChanged;
    return pageChanged ? { ...page, jobs } : page;
  });
  return replaceEqualDeep(prev, changed ? { ...next, pages } : next);
}

/** The jobs queries' `structuralSharing`: every write is version-merged. */
export function jobsStructuralSharing(queryClient: QueryClient): (prev: unknown, next: unknown) => unknown {
  const known = knownJobs(queryClient);
  return (prev: unknown, next: unknown): unknown => mergeJobsData(known, prev, next);
}

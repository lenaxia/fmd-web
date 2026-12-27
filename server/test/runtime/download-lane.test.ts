/**
 * Runtime download lane — §10 semantics over the SQLite queue:
 * idempotent replay (live) vs chained re-enqueue (terminal), the §10
 * cancel transitions, and the WS publish mirroring (PublishingJobQueue).
 * The engine path (lua → pipeline → pack → library) is the phase-3
 * compose e2e's job (scripts/e2e.sh --phase3); these tests pin the
 * queue-semantics seams with the in-memory SQLite fixture queue.
 */
import { describe, expect, it } from 'vitest';
import { WsHub } from '../../src/api/ws/hub.js';
import {
  PublishingJobQueue,
  RuntimeJobService,
  ActiveDownloadRegistry,
  toJobWire,
} from '../../src/runtime/download-lane.js';
import { RETENTION_MS, type SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import { downloadPayload, mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';
import type { JobT } from '@fmd/contract';

const DOWNLOAD_PAYLOAD = downloadPayload('https://example.invalid/manga/x/1');

function makeService(): {
  service: RuntimeJobService;
  queue: PublishingJobQueue;
  active: ActiveDownloadRegistry;
  published: JobT[];
  /** How often the queue asked the hub to resync every client (F8). */
  invalidations: () => number;
  /** The deleted job ids each invalidation carried. */
  invalidated: string[][];
  /** The harness FakeClock — advance() it to stagger row timestamps. */
  clock: ReturnType<typeof openHarness>['clock'];
  dir: string;
  close(): void;
} {
  const dir: string = mkTmpDir('dl-lane-test');
  const harness = openHarness(dir);
  const sqlite: SqliteJobQueue = harness.queue;
  const published: JobT[] = [];
  const invalidated: string[][] = [];
  const queue = new PublishingJobQueue(
    sqlite,
    (job): void => {
      published.push(toJobWire(job));
    },
    (removedJobIds): void => {
      invalidated.push([...removedJobIds]);
    },
  );
  const active = new ActiveDownloadRegistry();
  const service = new RuntimeJobService(queue, (jobId): boolean => active.cancel(jobId));
  return {
    service,
    queue,
    active,
    published,
    invalidations: (): number => invalidated.length,
    invalidated,
    clock: harness.clock,
    dir,
    close(): void {
      sqlite.close();
      rmDir(dir);
    },
  };
}

describe('RuntimeJobService (§10 idempotency over the SQLite lane)', (): void => {
  it('creates a download job (201 path) with the payload projected', (): void => {
    const { service, close } = makeService();
    try {
      const { job, replayed } = service.createDownload(
        {
          moduleId: DOWNLOAD_PAYLOAD.moduleId,
          mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
          chapterLink: DOWNLOAD_PAYLOAD.chapterLink,
          chapterName: 'Chapter 1: The Beginning',
        },
        'dl-key-1',
      );
      expect(replayed).toBe(false);
      expect(job.state).toBe('queued');
      expect(job.type).toBe('download');
      expect(job.payload['chapterName']).toBe('Chapter 1: The Beginning');
      expect(job.createdAt).toMatch(/^\d{4}-/);
    } finally {
      close();
    }
  });

  it('R5 arrival: list `since` floors on the row last transition (updatedAt)', (): void => {
    const { service, queue, close } = makeService();
    try {
      const base = {
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
      };
      const a = service.createDownload(
        { ...base, chapterLink: DOWNLOAD_PAYLOAD.chapterLink },
        'since-key-1',
      );
      const b = service.createDownload(
        { ...base, chapterLink: 'https://example.invalid/manga/x/2' },
        'since-key-2',
      );
      // A terminal transition bumps updated_at (cancel → cancelled).
      // The harness clock is a FROZEN FakeClock — derive the floors from
      // the rows' own stamps instead of Date.now().
      queue.cancel(a.job.id);
      const stamp = Date.parse(b.job.updatedAt);
      const future = new Date(stamp + 60_000).toISOString();
      const past = new Date(stamp - 60_000).toISOString();
      // Nothing transitioned after `future` — the away-summary
      // 'nothing new' shape.
      expect(
        service.list({ since: future, limit: 10 }).jobs.map((job): string => job.id),
      ).toEqual([]);
      // Both rows transitioned (created) after `past`.
      const fresh = service.list({ since: past, limit: 10 }).jobs.map((job): string => job.id);
      expect(fresh).toContain(a.job.id);
      expect(fresh).toContain(b.job.id);
    } finally {
      close();
    }
  });

  it('replays the ORIGINAL live job on an identical key (200 path)', (): void => {
    const { service, close } = makeService();
    try {
      const input = {
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
        chapterLink: DOWNLOAD_PAYLOAD.chapterLink,
      };
      const first = service.createDownload(input, 'key');
      const second = service.createDownload(input, 'key');
      expect(second.replayed).toBe(true);
      expect(second.job.id).toBe(first.job.id);
    } finally {
      close();
    }
  });

  it('409s key reuse with a different payload', (): void => {
    const { service, close } = makeService();
    try {
      service.createDownload(
        { moduleId: DOWNLOAD_PAYLOAD.moduleId, mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl, chapterLink: DOWNLOAD_PAYLOAD.chapterLink },
        'key',
      );
      expect((): unknown =>
        service.createDownload(
          { moduleId: DOWNLOAD_PAYLOAD.moduleId, mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl, chapterLink: 'http://site/manga/ch/2' },
          'key',
        ),
      ).toThrow(/different payload/);
    } finally {
      close();
    }
  });

  it('a TERMINAL original is superseded by a chained fresh attempt (re-download)', (): void => {
    const { service, queue, close } = makeService();
    try {
      const input = {
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
        chapterLink: DOWNLOAD_PAYLOAD.chapterLink,
      };
      const first = service.createDownload(input, 'key');
      queue.cancel(first.job.id); // cancelled = terminal
      const again = service.createDownload(input, 'key');
      expect(again.replayed).toBe(false);
      expect(Number(again.job.id)).toBeGreaterThan(Number(first.job.id));
      expect(again.job.state).toBe('queued');
      // the third same-key create hits the LIVE chained row (replay) —
      // double-submit protection extends across the chain
      const third = service.createDownload(input, 'key');
      expect(third.replayed).toBe(true);
      expect(third.job.id).toBe(again.job.id);
    } finally {
      close();
    }
  });

  it('cancel: queued → cancelled; terminal → 409 conflict', (): void => {
    const { service, close } = makeService();
    try {
      const queued = service.createDownload({
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
        chapterLink: DOWNLOAD_PAYLOAD.chapterLink,
      });
      const cancelled = service.cancel(queued.job.id);
      expect(cancelled.state).toBe('cancelled');
      expect(() => service.cancel(queued.job.id)).toThrow(/nothing to cancel/);
    } finally {
      close();
    }
  });

  it('list: newest-first with a stable keyset cursor', (): void => {
    const { service, close } = makeService();
    try {
      for (let i = 0; i < 3; i += 1) {
        service.createDownload({
          moduleId: DOWNLOAD_PAYLOAD.moduleId,
          mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
          chapterLink: `http://site/manga/ch/${String(i)}`,
        });
      }
      const page1 = service.list({ limit: 2 });
      expect(page1.jobs.map((job) => job.payload['chapterLink'])).toEqual([
        'http://site/manga/ch/2',
        'http://site/manga/ch/1',
      ]);
      expect(page1.nextCursor).toBeDefined();
      const page2 = service.list({ limit: 2, ...(page1.nextCursor !== undefined ? { cursor: page1.nextCursor } : {}) });
      expect(page2.jobs.map((job) => job.payload['chapterLink'])).toEqual(['http://site/manga/ch/0']);
      expect(page2.nextCursor).toBeUndefined();
    } finally {
      close();
    }
  });

  // v0.4.3 owner pain: the queue rendered in raw creation order, so a
  // running download buried under newer rows as the queue grew. This is
  // the runtime-lane pin of the display ladder (the in-memory twin lives
  // in server/test/api/jobs.test.ts; the SPA mirrors it client-side —
  // web/test/downloads-order.test.tsx).
  it('v0.4.3 display ladder: running first however deep its creation id sits; cursor walks the ladder; ties break by id', async (): Promise<void> => {
    const { service, queue, clock, close } = makeService();
    try {
      const base = {
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
      };
      // Creation order: the RUNNING row is created FIRST (id '1' —
      // buried dead last under the old id-desc order).
      const running = service.createDownload({ ...base, chapterLink: 'http://site/manga/ch/r' }).job;
      await clock.advance(1_000);
      const doomed = service.createDownload({ ...base, chapterLink: 'http://site/manga/ch/f' }).job;
      await clock.advance(1_000);
      const finished = service.createDownload({ ...base, chapterLink: 'http://site/manga/ch/d' }).job;
      await clock.advance(1_000);
      const held = service.createDownload({ ...base, chapterLink: 'http://site/manga/ch/h', paused: true }).job;
      await clock.advance(1_000);
      const waiting = service.createDownload({ ...base, chapterLink: 'http://site/manga/ch/w' }).job;
      await clock.advance(1_000);
      // Real §7.1 transitions (the ladder reads each row's LAST
      // transition): running at t6, failed at t8, done at t10.
      queue.transition(running.id, 'running');
      await clock.advance(1_000);
      queue.transition(doomed.id, 'running');
      await clock.advance(1_000);
      queue.transition(doomed.id, 'failed', { failureKind: 'net' });
      await clock.advance(1_000);
      queue.transition(finished.id, 'running');
      await clock.advance(1_000);
      queue.transition(finished.id, 'done');
      await clock.advance(1_000);

      // running > failed > paused(held) > queued > terminal, newest
      // transition first within a tier: the OLDEST-created row (the
      // running one) is FIRST, not last.
      const ids = (job: { id: string }): string => job.id;
      expect(service.list({ limit: 10 }).jobs.map(ids)).toEqual([
        running.id,
        doomed.id,
        held.id,
        waiting.id,
        finished.id,
      ]);

      // Keyset pagination walks the SAME ladder (no row repeats, none
      // skips): limit 2 → [running, failed] | [held, queued] | [done].
      const page1 = service.list({ limit: 2 });
      expect(page1.jobs.map(ids)).toEqual([running.id, doomed.id]);
      const page2 = service.list({ limit: 2, ...(page1.nextCursor !== undefined ? { cursor: page1.nextCursor } : {}) });
      expect(page2.jobs.map(ids)).toEqual([held.id, waiting.id]);
      const page3 = service.list({ limit: 2, ...(page2.nextCursor !== undefined ? { cursor: page2.nextCursor } : {}) });
      expect(page3.jobs.map(ids)).toEqual([finished.id]);
      expect(page3.nextCursor).toBeUndefined();

      // Within-tier tiebreak: same tier + same transition timestamp →
      // id desc (deterministic, never map order). Two same-tick queued
      // rows (the frozen clock did NOT advance between the creates).
      const tieA = service.createDownload({ ...base, chapterLink: 'http://site/manga/ch/ta' }).job;
      const tieB = service.createDownload({ ...base, chapterLink: 'http://site/manga/ch/tb' }).job;
      const tail = service.list({ limit: 10 }).jobs.map(ids);
      expect(tail.indexOf(tieB.id)).toBeLessThan(tail.indexOf(tieA.id));
      expect(tail).toEqual([
        running.id,
        doomed.id,
        held.id,
        tieB.id,
        tieA.id,
        waiting.id,
        finished.id,
      ]);
    } finally {
      close();
    }
  });
});

describe('PublishingJobQueue (WS mirror)', (): void => {
  it('publishes a wire snapshot per mutation: enqueue, claim, progress, cancel', (): void => {
    const { service, queue, published, close } = makeService();
    try {
      const { job } = service.createDownload({
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
        chapterLink: DOWNLOAD_PAYLOAD.chapterLink,
      });
      expect(published.at(-1)?.state).toBe('queued');

      const claimed = queue.claim('download', { workerId: 'test' });
      expect(claimed?.id).toBe(job.id);
      expect(published.at(-1)?.state).toBe('running');

      queue.updateProgress(job.id, { done: 1, total: 3 });
      expect(published.at(-1)?.progress).toEqual({ done: 1, total: 3 });

      queue.cancel(job.id);
      expect(published.at(-1)?.state).toBe('cancelled');
      expect(published.length).toBeGreaterThanOrEqual(4);
    } finally {
      close();
    }
  });

  it('a delete and a retention prune invalidate the hub (other clients resync — TLA+ WsBackfill F8)', (): void => {
    const { service, queue, published, invalidations, invalidated, close } = makeService();
    try {
      const { job } = service.createDownload({
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
        chapterLink: DOWNLOAD_PAYLOAD.chapterLink,
      });
      const before = published.length;
      service.remove(job.id);
      // No ghost snapshot is broadcast, but every client is told to refetch.
      expect(published).toHaveLength(before);
      expect(invalidated).toEqual([[job.id]]); // its WS ring is dropped too

      const { job: other } = service.createDownload({
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
        chapterLink: '/other-chapter',
      });
      queue.cancel(other.id);
      expect(queue.pruneRetention()).toBe(0);
      expect(invalidations()).toBe(1); // nothing pruned: no resync storm
      expect(queue.pruneRetention(RETENTION_MS * 2)).toBe(1);
      expect(invalidations()).toBe(2);
      expect(invalidated[1]).toEqual([]);
    } finally {
      close();
    }
  });

  it('REST reads serve the live coalesced progress the WS events carry (TLA+ WsBackfill F9)', (): void => {
    const { service, queue, published, close } = makeService();
    try {
      const { job } = service.createDownload({
        moduleId: DOWNLOAD_PAYLOAD.moduleId,
        mangaUrl: DOWNLOAD_PAYLOAD.mangaUrl,
        chapterLink: DOWNLOAD_PAYLOAD.chapterLink,
      });
      queue.claim('download', { workerId: 'test' });
      // Several ticks inside one coalescing window: the persisted row
      // lags, the published snapshots do not.
      queue.updateProgress(job.id, { done: 1, total: 3 });
      queue.updateProgress(job.id, { done: 2, total: 3 });
      queue.updateProgress(job.id, { done: 3, total: 3 });
      expect(published.at(-1)?.progress).toEqual({ done: 3, total: 3 });
      expect(service.get(job.id)?.progress).toEqual({ done: 3, total: 3 });
      const listed = service.list({ limit: 20 }).jobs.find((j) => j.id === job.id);
      expect(listed?.progress).toEqual({ done: 3, total: 3 });
    } finally {
      close();
    }
  });

  it('publish() output validates against the §10 Job wire schema (hub-compatible)', (): void => {
    const dir: string = mkTmpDir('dl-lane-test');
    const sqlite = openHarness(dir).queue;
    const hub = new WsHub();
    const queue = new PublishingJobQueue(sqlite, (job): void => {
      expect(() => hub.publish(toJobWire(job))).not.toThrow();
    });
    queue.enqueue(DOWNLOAD_PAYLOAD);
    queue.claim('download', { workerId: 'test' });
    sqlite.close();
    rmDir(dir);
  });
});

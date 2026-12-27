// @vitest-environment node
/**
 * One live job per chapter; no re-download without an explicit ask
 * (TLA+ JobLifecycle F3/F4/NEW-1, api-surface I1/I2/L2, ux-desktop D-09
 * "Enqueue twice" / "Retry all 3→6"). Supersedes the tla-repro
 * job-lifecycle-duplicates pins (flipped to the correct behavior).
 *
 * Service level: the REAL RuntimeJobService over the REAL SQLite queue
 * (no hand-built state) with a ledger probe. HTTP level: the REAL
 * buildRuntime assembly (scripted substrate, loopback fixture site) —
 * the ledger is the real downloaded_chapters table the lane writes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { RuntimeJobService } from '../../src/runtime/download-lane.js';
import type { SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';
import {
  SCRIPTED_MODULE_ID,
  bootScriptedRuntime,
  gate,
  pageHooks,
  until,
  type ScriptedBoot,
} from './scripted-runtime.js';

const LIVE = new Set(['queued', 'running', 'retry']);

describe('job lifecycle (service): at most one live job per chapter', (): void => {
  const INPUT = {
    moduleId: 'a'.repeat(32),
    mangaUrl: 'https://example.invalid/manga/x',
    chapterLink: '/manga/x/ch-1',
  };
  let dir = '';
  let queue: SqliteJobQueue;
  let service: RuntimeJobService;
  const ledger = new Set<string>();

  const liveRowsForChapter = (link = INPUT.chapterLink): number =>
    queue
      .list({ lane: 'download' })
      .filter((job) => job.payload.type === 'download' && job.payload.chapterLink === link)
      .filter((job) => LIVE.has(job.state)).length;

  /** The lane's done path: row → done, chapter → ledger. */
  const finish = (id: string): void => {
    queue.transition(id, 'running');
    queue.transition(id, 'done');
    const job = queue.get(id)!;
    if (job.payload.type === 'download') {
      ledger.add(job.payload.chapterLink);
    }
  };

  beforeEach((): void => {
    dir = mkTmpDir('joblife-dup');
    queue = openHarness(dir).queue;
    ledger.clear();
    service = new RuntimeJobService(
      queue,
      (): boolean => false,
      (): boolean => false,
      (_m, _u, link): boolean => ledger.has(link),
    );
  });

  afterEach((): void => {
    queue.close();
    rmDir(dir);
  });

  it('F4: "Resume All" twice over a cancelled keyless row creates ONE live job (second pass affected 0)', (): void => {
    const { job } = service.createDownload(INPUT); // keyless — the favorites path
    service.cancel(job.id);
    const first = service.bulkAction({ action: 'resume', scope: 'all' });
    const second = service.bulkAction({ action: 'resume', scope: 'all' });
    expect(first.affected).toBe(1);
    expect(second.affected).toBe(0);
    expect(liveRowsForChapter()).toBe(1);
  });

  it('F4: repeated single-row resume of the same cancelled keyless row replays the live job', (): void => {
    const { job } = service.createDownload(INPUT);
    service.cancel(job.id);
    const a = service.action(job.id, 'resume');
    const b = service.action(job.id, 'resume');
    const c = service.action(job.id, 'resume');
    expect(b.id).toBe(a.id);
    expect(c.id).toBe(a.id);
    expect(liveRowsForChapter()).toBe(1);
  });

  it('F3: a keyed lineage never holds two live rows (resume of the base AND of K#1)', (): void => {
    const { job: base } = service.createDownload(INPUT, 'K');
    service.cancel(base.id);
    const k1 = service.action(base.id, 'resume'); // → K#1
    expect(k1.idempotencyKey).toBe('K#1');
    service.cancel(k1.id);
    const k2 = service.action(base.id, 'resume'); // → K#2
    expect(k2.idempotencyKey).toBe('K#2');
    const again = service.action(k1.id, 'resume'); // used to chain K#1#1 beside K#2
    expect(again.id).toBe(k2.id);
    expect(liveRowsForChapter()).toBe(1);
  });

  it('F3: Resume All over a two-row cancelled lineage creates ONE live job', (): void => {
    const { job: base } = service.createDownload(INPUT, 'K8');
    service.cancel(base.id);
    const k1 = service.createDownload(INPUT, 'K8').job; // terminal original → K8#1
    service.cancel(k1.id);
    const result = service.bulkAction({ action: 'resume', scope: 'all' });
    expect(result.affected).toBe(1);
    expect(liveRowsForChapter()).toBe(1);
  });

  it('F3: deleting the base row frees key K — the same-key create replays the live chained row', (): void => {
    const { job: base } = service.createDownload(INPUT, 'K');
    service.cancel(base.id);
    const live = service.action(base.id, 'resume'); // K#1 live
    service.remove(base.id);
    const again = service.createDownload(INPUT, 'K'); // client retries the original POST
    expect(again.replayed).toBe(true);
    expect(again.job.id).toBe(live.id);
    expect(liveRowsForChapter()).toBe(1);
  });

  it('Enqueue twice (keyless, different keys, mixed): one live job per chapter', (): void => {
    const a = service.createDownload(INPUT);
    const b = service.createDownload(INPUT);
    const c = service.createDownload(INPUT, 'other-key');
    expect(a.replayed).toBe(false);
    expect([b.replayed, c.replayed]).toEqual([true, true]);
    expect(new Set([a.job.id, b.job.id, c.job.id]).size).toBe(1);
    expect(liveRowsForChapter()).toBe(1);
  });

  it('Retry (and Retry again) of a failed row: one live successor', (): void => {
    const { job } = service.createDownload(INPUT);
    queue.transition(job.id, 'running');
    queue.transition(job.id, 'failed', { failureKind: 'net', error: 'x' });
    const first = service.action(job.id, 'retry');
    const second = service.action(job.id, 'retry');
    expect(second.id).toBe(first.id);
    expect(liveRowsForChapter()).toBe(1);
  });

  it('NEW-1: Resume All never re-enqueues a cancelled chapter a later job already finished (every press affected 0)', (): void => {
    const { job: base } = service.createDownload(INPUT, 'KX');
    service.cancel(base.id);
    const k1 = service.createDownload(INPUT, 'KX').job; // KX#1
    finish(k1.id); // KX#1 done → ledger
    const keyless = service.createDownload({ ...INPUT, chapterLink: '/manga/x/ch-2' }).job;
    service.cancel(keyless.id);
    finish(service.createDownload({ ...INPUT, chapterLink: '/manga/x/ch-2' }).job.id);
    const before = queue.list({ lane: 'download' }).length;
    expect(service.bulkAction({ action: 'resume', scope: 'all' }).affected).toBe(0);
    expect(service.bulkAction({ action: 'resume', scope: 'all' }).affected).toBe(0);
    expect(queue.list({ lane: 'download' }).length).toBe(before);
    // a single resume answers with the finished job instead of re-fetching
    expect(service.action(base.id, 'resume').id).toBe(k1.id);
  });

  it('a ledger chapter is not re-downloaded by create, retry or key replay — only by an explicit redownload', (): void => {
    const { job } = service.createDownload(INPUT, 'K');
    finish(job.id);
    const before = queue.list({ lane: 'download' }).length;
    // I1: terminal key replay used to chain a fresh K#1 download
    const replay = service.createDownload(INPUT, 'K');
    expect(replay).toMatchObject({ replayed: true, job: { id: job.id, state: 'done' } });
    expect(service.createDownload(INPUT).job.id).toBe(job.id);
    expect(queue.list({ lane: 'download' }).length).toBe(before);
    // explicit: the redownload action on the done row / the create flag
    const redo = service.action(job.id, 'redownload');
    expect(redo.state).toBe('queued');
    expect(service.createDownload({ ...INPUT, redownload: true }).job.id).toBe(redo.id); // still one live
    expect(liveRowsForChapter()).toBe(1);
  });

  it('a ledger chapter with NO retained job row is a typed 409 already_downloaded (no job created)', (): void => {
    ledger.add('/manga/x/imported');
    expect(() => service.createDownload({ ...INPUT, chapterLink: '/manga/x/imported' })).toThrow(
      expect.objectContaining({ status: 409, details: expect.objectContaining({ reason: 'already_downloaded' }) }),
    );
    expect(queue.list({ lane: 'download' })).toEqual([]);
    const redo = service.createDownload({ ...INPUT, chapterLink: '/manga/x/imported', redownload: true });
    expect(redo.replayed).toBe(false);
  });

  it('I2: job reads (get + list) carry the row\'s idempotencyKey', (): void => {
    const { job } = service.createDownload(INPUT, 'read-key');
    expect(service.get(job.id)?.idempotencyKey).toBe('read-key');
    expect(service.list({ limit: 10 }).jobs.find((row) => row.id === job.id)?.idempotencyKey).toBe('read-key');
  });
});

describe('job lifecycle (HTTP): Enqueue twice, Retry all, download-all, key on reads', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let boot: ScriptedBoot | undefined;
  let hooks: () => Promise<ModuleDownloadHooks>;
  let hookRuns = 0;
  const MANGA_URL = 'https://scripted.example/manga/dup';

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 1 });
    base = await site.start();
    hooks = async (): Promise<ModuleDownloadHooks> => pageHooks(base);
    hookRuns = 0;
    boot = await bootScriptedRuntime(() => {
      hookRuns += 1;
      return hooks();
    });
  });

  afterEach(async (): Promise<void> => {
    await boot?.dispose();
    if (boot !== undefined) {
      fs.rmSync(boot.dataDir, { recursive: true, force: true });
    }
    boot = undefined;
    await site.stop();
  });

  const link = (n: number): string => `${base}/manga/chapter-${String(n)}`;

  async function post(n: number, extra: Record<string, unknown> = {}): Promise<{ status: number; job: { id: string; state: string; idempotencyKey?: string } }> {
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: {
        moduleId: SCRIPTED_MODULE_ID,
        mangaUrl: MANGA_URL,
        mangaTitle: 'Dup Quest',
        chapterLink: link(n),
        chapterName: `Chapter ${String(n)}`,
        chapterPosition: n,
        ...extra,
      },
    });
    return { status: res.statusCode, job: res.json().job };
  }

  async function jobs(): Promise<Array<{ id: string; state: string; idempotencyKey?: string; payload: { chapterLink: string } }>> {
    const res = await boot!.runtime.app.inject({ method: 'GET', url: '/api/jobs?limit=100' });
    return res.json().jobs;
  }

  async function livePerChapter(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const job of await jobs()) {
      if (LIVE.has(job.state)) {
        counts.set(job.payload.chapterLink, (counts.get(job.payload.chapterLink) ?? 0) + 1);
      }
    }
    return counts;
  }

  it('D-09 Enqueue twice → one live job per chapter; the on-disk chapter is not fetched again; redownload is explicit', async (): Promise<void> => {
    const hold = gate();
    hooks = async (): Promise<ModuleDownloadHooks> => pageHooks(base, { beforePages: () => hold.wait });
    const first = [await post(1), await post(3)];
    const second = [await post(1), await post(3)];
    expect(first.map((r) => r.status)).toEqual([201, 201]);
    expect(second.map((r) => r.status)).toEqual([200, 200]);
    expect(second.map((r) => r.job.id)).toEqual(first.map((r) => r.job.id));
    expect([...(await livePerChapter()).values()].every((n) => n === 1)).toBe(true);

    hold.open();
    await until(async () => (await jobs()).every((job) => job.state === 'done'), 8000);
    const runsAfterFirst = hookRuns;

    // Ch 1 is on disk + in the ledger: a third press replays the done job.
    const third = await post(1);
    expect(third.status).toBe(200);
    expect(third.job).toMatchObject({ id: first[0]!.job.id, state: 'done' });
    expect((await jobs()).length).toBe(2);

    expect(hookRuns).toBe(runsAfterFirst); // no download attempt started

    // The explicit ask runs it again — exactly once.
    const redo = await post(1, { redownload: true });
    expect(redo.status).toBe(201);
    expect(redo.job.id).not.toBe(first[0]!.job.id);
    expect((await post(1, { redownload: true })).job.id).toBe(redo.job.id); // double-press: replay
    await until(async () => (await jobs()).every((job) => job.state === 'done'), 8000);
    expect((await jobs()).length).toBe(3);
  });

  it('L2 Retry all twice over 3 failed chapters → 3 live jobs (not 6); second press affected 0', async (): Promise<void> => {
    const failing: ModuleDownloadHooks = {
      ...pageHooks(base),
      getPageNumber: async (): Promise<boolean> => false,
    } as ModuleDownloadHooks;
    hooks = async (): Promise<ModuleDownloadHooks> => failing;
    const ids = [(await post(1)).job.id, (await post(2)).job.id, (await post(3)).job.id];
    await until(async () => (await jobs()).filter((job) => job.state === 'failed').length === 3, 8000);

    const hold = gate(); // the retried attempts stay live
    hooks = async (): Promise<ModuleDownloadHooks> => pageHooks(base, { beforePages: () => hold.wait });
    const retry = async (): Promise<number> => {
      const res = await boot!.runtime.app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause: 'other' } });
      expect(res.statusCode).toBe(200);
      return (res.json() as { affected: number }).affected;
    };
    expect(await retry()).toBe(3);
    expect(await retry()).toBe(0);
    const live = await livePerChapter();
    expect(live.size).toBe(3);
    expect([...live.values()]).toEqual([1, 1, 1]);
    expect(ids).toHaveLength(3);
    // the triage surface no longer counts the superseded failed rows
    const triage = await boot!.runtime.app.inject({ method: 'GET', url: '/api/triage' });
    expect((triage.json() as { failedTotal: number }).failedTotal).toBe(0);
    hold.open();
  });

  it('download-all skips a ledger chapter that has no job row (listed in skipped) and enqueues only the missing one', async (): Promise<void> => {
    const db = new Database(path.join(boot!.dataDir, 'app.db'));
    try {
      new SqliteLibraryStore({ db }).setDownloadedChapters(SCRIPTED_MODULE_ID, MANGA_URL, link(5));
    } finally {
      db.close();
    }
    const hold = gate();
    hooks = async (): Promise<ModuleDownloadHooks> => pageHooks(base, { beforePages: () => hold.wait });
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download/batch',
      payload: {
        moduleId: SCRIPTED_MODULE_ID,
        mangaUrl: MANGA_URL,
        chapters: [link(5), link(6)],
        idempotencyKey: 'batch-1',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { jobs: Array<{ payload: { chapterLink: string }; idempotencyKey?: string }>; skipped?: string[] };
    expect(body.skipped).toEqual([link(5)]);
    expect(body.jobs.map((job) => job.payload.chapterLink)).toEqual([link(6)]);
    expect(body.jobs[0]?.idempotencyKey).toBe('batch-1:1');
    hold.open();
  });

  it('I2: GET /api/jobs/:id and GET /api/jobs carry the idempotencyKey the job was created under', async (): Promise<void> => {
    const hold = gate();
    hooks = async (): Promise<ModuleDownloadHooks> => pageHooks(base, { beforePages: () => hold.wait });
    const created = await post(7, { idempotencyKey: 'val-k1' });
    expect(created.job.idempotencyKey).toBe('val-k1');
    const got = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${created.job.id}` });
    expect((got.json().job as { idempotencyKey?: string }).idempotencyKey).toBe('val-k1');
    expect((await jobs()).find((job) => job.id === created.job.id)?.idempotencyKey).toBe('val-k1');
    hold.open();
  });
});

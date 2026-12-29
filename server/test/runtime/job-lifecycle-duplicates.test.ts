// @vitest-environment node
/**
 * One live job per chapter; no re-download without an explicit ask
 * (TLA+ JobLifecycle F3/F4/NEW-1, api-surface I1/I2/L2, ux-desktop D-09
 * "Enqueue twice" / "Retry all 3→6"). Supersedes the tla-repro
 * job-lifecycle-duplicates pins (flipped to the correct behavior).
 *
 * Service level: the REAL RuntimeJobService over the REAL SQLite queue
 * (no hand-built state) wired to a REAL SqliteLibraryStore exactly as
 * assembly.ts wires it. HTTP level: the REAL buildRuntime assembly
 * (scripted substrate, loopback fixture site).
 *
 * "Finished" = a retained done row or a library_files provenance row —
 * NOT downloaded_chapters ledger presence: FMD2 writes the ledger at
 * ENQUEUE (frmMain.pas:2782, uSilentThread.pas:393, favorites
 * uFavoritesManager.pas:1133; here favorites/engine.ts dual-writes it
 * right after createDownload), so the drills below write the ledger at
 * enqueue like the real producers do.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { RuntimeJobService } from '../../src/runtime/download-lane.js';
import type { ArtifactDeleteOutcome } from '../../src/api/services.js';
import { TriageService } from '../../src/runtime/triage.js';
import type { SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';
import type { FakeClock } from '../../src/sync/db/rate-budget.js';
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
  let db: Database.Database;
  let store: SqliteLibraryStore;
  let clock: FakeClock;

  const liveRowsForChapter = (link = INPUT.chapterLink): number =>
    queue
      .list({ lane: 'download' })
      .filter((job) => job.payload.type === 'download' && job.payload.chapterLink === link)
      .filter((job) => LIVE.has(job.state)).length;

  /** A finalized artifact for `link` (the lane's finalize → recordLibraryFile). */
  const recordFile = (link: string, createdAt?: number): void => {
    store.recordLibraryFile({
      moduleId: INPUT.moduleId,
      manga: 'X',
      fileName: `${link.split('/').pop() ?? 'ch'}.cbz`,
      path: path.join(dir, 'library', `${link.replace(/\W/g, '_')}.cbz`),
      bytes: 1,
      mangaUrl: INPUT.mangaUrl,
      chapterLink: link,
      createdAt: createdAt ?? clock.now(),
    });
  };

  /** The lane's done path: row → done, its library file recorded. */
  const finish = (id: string): void => {
    queue.transition(id, 'running');
    queue.transition(id, 'done');
    const job = queue.get(id)!;
    if (job.payload.type === 'download') {
      recordFile(job.payload.chapterLink);
    }
  };

  /** FMD2 / favorites producers write the ledger at ENQUEUE. */
  const enqueueLikeFavorites = (link = INPUT.chapterLink): string => {
    const { job } = service.createDownload({ ...INPUT, chapterLink: link });
    store.setDownloadedChapters(INPUT.moduleId, INPUT.mangaUrl, link);
    return job.id;
  };

  const fail = (id: string): void => {
    queue.transition(id, 'running');
    queue.transition(id, 'failed', { failureKind: 'net', error: 'x' });
  };

  beforeEach((): void => {
    dir = mkTmpDir('joblife-dup');
    ({ queue, clock } = openHarness(dir));
    db = new Database(path.join(dir, 'lib.db'));
    store = new SqliteLibraryStore({ db });
    // assembly.ts wiring of the finished-artifact probe
    service = new RuntimeJobService(
      queue,
      (): boolean => false,
      (): ArtifactDeleteOutcome => ({ deleted: false, reason: 'not_in_library' }),
      (m, u, l, since): boolean => store.hasLibraryFileForChapter(m, u, l, since),
    );
  });

  afterEach((): void => {
    queue.close();
    db.close();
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
    finish(k1.id); // KX#1 done → library file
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

  it('a finished chapter is not re-downloaded by create or key replay — only by an explicit redownload', (): void => {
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

  it('a finished chapter with NO retained job row (file on record) is a typed 409 already_downloaded (no job created)', (): void => {
    recordFile('/manga/x/on-disk');
    expect(() => service.createDownload({ ...INPUT, chapterLink: '/manga/x/on-disk' })).toThrow(
      expect.objectContaining({ status: 409, details: expect.objectContaining({ reason: 'already_downloaded' }) }),
    );
    expect(queue.list({ lane: 'download' })).toEqual([]);
    const redo = service.createDownload({ ...INPUT, chapterLink: '/manga/x/on-disk', redownload: true });
    expect(redo.replayed).toBe(false);
  });

  it('a ledger-only chapter (imported FMD2 ledger: requested, never finished) is enqueued by a plain create', (): void => {
    store.setDownloadedChapters(INPUT.moduleId, INPUT.mangaUrl, '/manga/x/imported');
    const created = service.createDownload({ ...INPUT, chapterLink: '/manga/x/imported' });
    expect(created).toMatchObject({ replayed: false, job: { state: 'queued' } });
    expect(liveRowsForChapter('/manga/x/imported')).toBe(1);
  });

  it('favorites path (ledger written at enqueue): retry of the FAILED auto-download re-enqueues it', (): void => {
    const id = enqueueLikeFavorites();
    fail(id);
    const retried = service.action(id, 'retry');
    expect(retried.id).not.toBe(id);
    expect(retried.state).toBe('queued');
    expect(liveRowsForChapter()).toBe(1);
  });

  it('favorites path (ledger written at enqueue): resume of the CANCELLED auto-download re-enqueues it', (): void => {
    const id = enqueueLikeFavorites();
    service.cancel(id);
    const resumed = service.action(id, 'resume');
    expect(resumed.id).not.toBe(id);
    expect(resumed.state).toBe('queued');
    expect(liveRowsForChapter()).toBe(1);
  });

  it('favorites path (ledger written at enqueue): Resume All re-enqueues each cancelled chapter once', (): void => {
    const a = enqueueLikeFavorites('/manga/x/ch-1');
    const b = enqueueLikeFavorites('/manga/x/ch-2');
    service.cancel(a);
    service.cancel(b);
    expect(service.bulkAction({ action: 'resume', scope: 'all' }).affected).toBe(2);
    expect(service.bulkAction({ action: 'resume', scope: 'all' }).affected).toBe(0);
    expect(liveRowsForChapter('/manga/x/ch-1')).toBe(1);
    expect(liveRowsForChapter('/manga/x/ch-2')).toBe(1);
  });

  it('favorites path (ledger written at enqueue): triage Retry all retries every failed auto-download (not a silent no-op)', (): void => {
    const ids = ['/manga/x/ch-1', '/manga/x/ch-2', '/manga/x/ch-3'].map((link) => enqueueLikeFavorites(link));
    ids.forEach(fail);
    const triage = new TriageService({ jobs: service });
    const listed = triage.snapshot().groups.reduce((n, g) => n + g.count, 0);
    expect(listed).toBe(3);
    const res = triage.retryGroup('other');
    expect(res.affected).toBe(3);
    expect(triage.retryGroup('other').affected).toBe(0);
    for (const link of ['/manga/x/ch-1', '/manga/x/ch-2', '/manga/x/ch-3']) {
      expect(liveRowsForChapter(link)).toBe(1);
    }
  });

  it('retry of a FAILED redownload re-fetches it (the older file it was replacing does not block)', async (): Promise<void> => {
    const { job } = service.createDownload(INPUT);
    finish(job.id);
    await clock.advance(1000);
    const redo = service.action(job.id, 'redownload');
    fail(redo.id);
    const retried = service.action(redo.id, 'retry');
    expect(retried.state).toBe('queued');
    expect(retried.id).not.toBe(redo.id);
  });

  it('NEW-1 by file: retry of a failed row whose chapter a LATER job finished (its done row since deleted) is not re-fetched', async (): Promise<void> => {
    const { job } = service.createDownload(INPUT);
    fail(job.id);
    await clock.advance(1000);
    const later = service.createDownload(INPUT, 'later').job;
    finish(later.id);
    service.remove(later.id); // row deleted, file kept
    expect(() => service.action(job.id, 'retry')).toThrow(
      expect.objectContaining({ status: 409, details: expect.objectContaining({ reason: 'already_downloaded' }) }),
    );
    expect(liveRowsForChapter()).toBe(0);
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

  // The stored (host-relative) form the UI sends from /api/info; the
  // scripted page hooks serve the fixture site whatever the chapter host.
  const link = (n: number): string => `/manga/chapter-${String(n)}`;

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
    // 3 rows; the listing shows one per chapter ([one-row], lens L-03):
    // the redownload superseded ch-1's first done row
    expect((await jobs()).length).toBe(2);
    expect((await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${first[0]!.job.id}` })).statusCode).toBe(200);

    // The lane's finalize provenance is what the probe reads: with every
    // ch-1 row deleted (job only — the file stays), the chapter is still
    // finished and a plain create is the typed 409. (Deleting the listed
    // row lists the older attempt next — repeat until none is left.)
    for (let round = 0; round < 5; round += 1) {
      const rows = (await jobs()).filter((row) => row.payload.chapterLink === link(1));
      if (rows.length === 0) break;
      for (const job of rows) {
        expect((await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${job.id}` })).statusCode).toBe(200);
      }
    }
    const gone = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: { moduleId: SCRIPTED_MODULE_ID, mangaUrl: MANGA_URL, chapterLink: link(1) },
    });
    expect(gone.statusCode).toBe(409);
    expect((gone.json() as { error: { details?: { reason?: string } } }).error.details?.reason).toBe('already_downloaded');
  });

  it('A-P1-2: the API.md single-chapter example (absolute link, no names) meets the chapter the UI finished under its relative link', async (): Promise<void> => {
    // The UI sends the host-relative link /api/info lists (FMD2
    // RemoveHostFromURLsPair, uData.pas:175-179); the cookbook sends the
    // absolute one. Both must be ONE chapter: no second fetch, no
    // second file.
    const mangaUrl = `${base}/manga/dup`;
    const create = (chapterLink: string, extra: Record<string, unknown> = {}) =>
      boot!.runtime.app.inject({
        method: 'POST',
        url: '/api/jobs/download',
        payload: { moduleId: SCRIPTED_MODULE_ID, mangaUrl, chapterLink, ...extra },
      });
    const ui = await create('/manga/chapter-1', { mangaTitle: 'Dup Quest', chapterName: 'Chapter 1' });
    expect(ui.statusCode).toBe(201);
    await until(async () => (await jobs()).every((job) => job.state === 'done'), 8000);
    const runsAfterFirst = hookRuns;

    const cookbook = await create(`${base}/manga/chapter-1`);
    expect(cookbook.statusCode).toBe(200);
    expect(cookbook.json().job).toMatchObject({ id: ui.json().job.id, state: 'done' });
    expect(hookRuns).toBe(runsAfterFirst);
    expect((await jobs()).length).toBe(1);
    const library = await boot!.runtime.app.inject({ method: 'GET', url: '/api/library?limit=50' });
    expect((library.json() as { files: unknown[] }).files.length).toBe(1);

    // The other way round: an absolute create is stored host-relative,
    // so the UI's relative form of a cookbook-finished chapter replays it.
    const abs = await create(`${base}/manga/chapter-2`);
    expect(abs.statusCode).toBe(201);
    expect((abs.json() as { job: { payload: { chapterLink: string } } }).job.payload.chapterLink).toBe('/manga/chapter-2');
    await until(async () => (await jobs()).every((job) => job.state === 'done'), 8000);
    const rel = await create('/manga/chapter-2');
    expect(rel.statusCode).toBe(200);
    expect(rel.json().job.id).toBe(abs.json().job.id);
    expect((await jobs()).length).toBe(2);
  });

  it('A-P1-2: scheme, www, host case and port variants of a finished chapter are ONE chapter (FMD2 RemoveHostFromURL)', async (): Promise<void> => {
    const mangaUrl = `${base}/manga/dup`;
    const create = (chapterLink: string) =>
      boot!.runtime.app.inject({
        method: 'POST',
        url: '/api/jobs/download',
        payload: { moduleId: SCRIPTED_MODULE_ID, mangaUrl, chapterLink },
      });
    const first = await create('/manga/chapter-3');
    expect(first.statusCode).toBe(201);
    await until(async () => (await jobs()).every((job) => job.state === 'done'), 8000);
    const runs = hookRuns;
    for (const variant of [
      'http://scripted.example/manga/chapter-3',
      'https://www.scripted.example/manga/chapter-3',
      'https://SCRIPTED.Example/manga/chapter-3',
      'https://scripted.example:443/manga/chapter-3',
      'https://mirror.example:8443/manga/chapter-3',
      `${base}/manga/chapter-3`,
    ]) {
      const res = await create(variant);
      expect(res.statusCode, variant).toBe(200);
      expect(res.json().job.id, variant).toBe(first.json().job.id);
    }
    expect(hookRuns).toBe(runs);
    expect((await jobs()).length).toBe(1);
  });

  it('L2 Retry all twice over 3 failed chapters → 3 live jobs (not 6); second press affected 0', async (): Promise<void> => {
    const failing: ModuleDownloadHooks = {
      ...pageHooks(base),
      getPageNumber: async (): Promise<boolean> => false,
    } as ModuleDownloadHooks;
    hooks = async (): Promise<ModuleDownloadHooks> => failing;
    // story 25: GetPageNumber returning false over a clean hop is typed
    // `module_error` at the source → the module_broken group.
    const ids = [(await post(1)).job.id, (await post(2)).job.id, (await post(3)).job.id];
    await until(async () => (await jobs()).filter((job) => job.state === 'failed').length === 3, 8000);

    const hold = gate(); // the retried attempts stay live
    hooks = async (): Promise<ModuleDownloadHooks> => pageHooks(base, { beforePages: () => hold.wait });
    const retry = async (): Promise<number> => {
      const res = await boot!.runtime.app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause: 'module_broken' } });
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

  it('download-all: a ledger-only chapter (requested, never finished) enqueues; a finished chapter with no job row is skipped', async (): Promise<void> => {
    const db = new Database(path.join(boot!.dataDir, 'app.db'));
    try {
      const store = new SqliteLibraryStore({ db });
      // FMD2-imported / favorites-seeded ledger line: never finished
      store.setDownloadedChapters(SCRIPTED_MODULE_ID, MANGA_URL, link(5));
      // on disk (library file on record), its job row long gone
      store.recordLibraryFile({
        moduleId: SCRIPTED_MODULE_ID,
        manga: 'Dup Quest',
        fileName: 'Chapter 4.cbz',
        path: path.join(boot!.dataDir, 'Chapter 4.cbz'),
        bytes: 1,
        mangaUrl: MANGA_URL,
        chapterLink: link(4),
      });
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
        chapters: [link(4), link(5), link(6)],
        idempotencyKey: 'batch-1',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { jobs: Array<{ payload: { chapterLink: string }; idempotencyKey?: string }>; skipped?: string[] };
    expect(body.skipped).toEqual([link(4)]);
    expect(body.jobs.map((job) => job.payload.chapterLink)).toEqual([link(5), link(6)]);
    expect(body.jobs.map((job) => job.idempotencyKey)).toEqual(['batch-1:1', 'batch-1:2']);
    hold.open();
  });

  it('favorites path over HTTP: a failed download whose chapter the ledger already holds is retried (single + triage Retry all)', async (): Promise<void> => {
    const failing: ModuleDownloadHooks = {
      ...pageHooks(base),
      getPageNumber: async (): Promise<boolean> => false,
    } as ModuleDownloadHooks;
    hooks = async (): Promise<ModuleDownloadHooks> => failing;
    const a = (await post(1)).job.id;
    const b = (await post(2)).job.id;
    // the favorites engine dual-writes the ledger right after createDownload
    const db = new Database(path.join(boot!.dataDir, 'app.db'));
    try {
      const store = new SqliteLibraryStore({ db });
      store.setDownloadedChapters(SCRIPTED_MODULE_ID, MANGA_URL, `${link(1)}\n${link(2)}`);
    } finally {
      db.close();
    }
    await until(async () => (await jobs()).filter((job) => job.state === 'failed').length === 2, 8000);

    const hold = gate();
    hooks = async (): Promise<ModuleDownloadHooks> => pageHooks(base, { beforePages: () => hold.wait });
    const single = await boot!.runtime.app.inject({ method: 'POST', url: `/api/jobs/${a}/action`, payload: { type: 'retry' } });
    expect(single.statusCode).toBe(200);
    expect((single.json().job as { id: string }).id).not.toBe(a);
    const all = await boot!.runtime.app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause: 'module_broken' } });
    expect(all.statusCode).toBe(200);
    expect((all.json() as { affected: number }).affected).toBe(1); // b (a already live)
    const live = await livePerChapter();
    expect(live.get(link(1))).toBe(1);
    expect(live.get(link(2))).toBe(1);
    expect(b).not.toBe(a);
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

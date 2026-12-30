/**
 * [check-races] TLA+ FavoritesPipe F10 (P0): an ORDINARY restart used to
 * burn every queued download to a terminal `failed: unknown module` —
 * the lane started (and claimed) inside buildRuntime while the D20
 * bootstrap was still sweeping the registry. The lane boot gate holds
 * every claim until the registry is booted; the one-time repair
 * re-enqueues the rows earlier versions burned that way.
 *
 * Real assembly end-to-end (queue + lane + library) on the boot-gated
 * stub substrate; images from the loopback fixture site — offline.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { JobRecord } from '../../src/api/services.js';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import { SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import { PREBOOT_REQUEUE_SETTING } from '../../src/runtime/preboot-requeue.js';
import { buildRuntime } from '../../src/runtime/assembly.js';
import {
  BootGatedStub,
  bootGateConfig,
  STUB_MANGA_URL,
  STUB_MODULE_ID,
  bootStubRuntime,
  stubChapter,
  waitFor,
  type StubRuntime,
} from './boot-gated-stub.js';

function jobsOf(rt: StubRuntime): JobRecord[] {
  return rt.services.jobs.list({ limit: 100 }).jobs;
}

function states(rt: StubRuntime): string[] {
  return jobsOf(rt).map((job): string => job.state);
}

function readSetting(key: string): string | undefined {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let site: FixtureMangaSite;
let base = '';
let dataDir = '';
const runtimes: StubRuntime[] = [];

beforeEach(async (): Promise<void> => {
  site = new FixtureMangaSite({ minImageMs: 1 });
  base = await site.start();
  dataDir = mkTmpDir('boot-gate');
});

afterEach(async (): Promise<void> => {
  for (const rt of runtimes.splice(0)) {
    await rt.dispose();
  }
  await site.stop();
  rmDir(dataDir);
});

async function boot(stub: BootGatedStub, overrides: Parameters<typeof bootStubRuntime>[2] = {}): Promise<StubRuntime> {
  const rt = await bootStubRuntime(dataDir, stub, overrides);
  runtimes.push(rt);
  return rt;
}

async function enqueue(rt: StubRuntime, chapter: number): Promise<string> {
  const res = await rt.app.inject({
    method: 'POST',
    url: '/api/jobs/download',
    payload: {
      moduleId: STUB_MODULE_ID,
      mangaUrl: STUB_MANGA_URL,
      mangaTitle: 'Boot Gate Manga',
      chapterLink: stubChapter(chapter),
      chapterName: `Chapter ${String(chapter)}`,
    },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { job: { id: string } }).job.id;
}

describe('F10: queued downloads survive an ordinary restart (lane boot gate)', (): void => {
  it('jobs queued before a restart wait out the bootstrap on the next boot and complete — none fail "unknown module"', async (): Promise<void> => {
    // Boot 1: the user queues two chapters; then an ordinary restart
    // (SIGTERM → dispose) before they ran.
    const first = new BootGatedStub(() => base);
    const rt1 = await boot(first);
    const ids = [await enqueue(rt1, 1), await enqueue(rt1, 2)];
    await sleep(700); // ≥ 2 lane polls with the registry still empty
    expect(states(rt1)).toEqual(['queued', 'queued']);
    await rt1.dispose();
    runtimes.splice(runtimes.indexOf(rt1), 1);

    // Boot 2 on the same data dir: the D20 bootstrap is still running
    // (registry sweep parked) while the lane is up.
    const second = new BootGatedStub(() => base);
    const rt2 = await boot(second);
    const bootstrap = rt2.bootstrap.run();
    await sleep(700);
    expect(states(rt2)).toEqual(['queued', 'queued']);
    expect(second.unknownModuleRefusals).toBe(0);

    // The registry lands → the lane opens and both jobs complete.
    second.release();
    await bootstrap;
    await waitFor(() => states(rt2).every((state) => state === 'done' || state === 'failed'));
    const jobs = jobsOf(rt2);
    expect(jobs.map((job) => job.id).sort()).toEqual([...ids].sort());
    expect(jobs.map((job) => job.state)).toEqual(['done', 'done']);
    expect(jobs.some((job) => (job.error ?? '').includes('unknown module'))).toBe(false);
    expect(second.unknownModuleRefusals).toBe(0);
    expect(fs.readdirSync(path.join(dataDir, 'library', 'Boot Gate Manga')).length).toBe(2);
  });

  it('dispose before the registry ever boots stops cleanly (the gate never opens late)', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base);
    const rt = await boot(stub);
    await enqueue(rt, 1);
    await rt.dispose();
    runtimes.splice(runtimes.indexOf(rt), 1);
    stub.release();
    await sleep(600);
    expect(stub.unknownModuleRefusals).toBe(0);
    const queue = new SqliteJobQueue({ file: path.join(dataDir, 'app.db') });
    try {
      expect(queue.list({ lane: 'download' }).map((job) => job.state)).toEqual(['queued']);
    } finally {
      queue.close();
    }
  });
});

describe('F10: a held queue is never silent', (): void => {
  /** Structured log events written while `run` executes. */
  async function captureEvents(run: () => Promise<void>): Promise<Array<{ event?: string; msg: string }>> {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      lines.push(String(chunk));
      return true;
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return lines
      .flatMap((chunk) => chunk.split('\n'))
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { event?: string; msg: string });
  }

  it('the gate logs ONE "waiting for the module registry" warning while held and one line when it opens', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base);
    const events = await captureEvents(async (): Promise<void> => {
      const rt = await boot(stub);
      await enqueue(rt, 1);
      const bootstrap = rt.bootstrap.run();
      await sleep(700);
      stub.release();
      await bootstrap;
      await waitFor(() => states(rt).every((state) => state === 'done'));
    });
    const waiting = events.filter((e) => e.event === 'download_lane_waiting_registry');
    expect(waiting).toHaveLength(1);
    // bootGateConfig's data dir already holds a lua tree — an ordinary
    // restart, so the line must not claim a first run (rc1 postaudit P3)
    expect(waiting[0]?.msg).toContain('startup bootstrap still loading the installed modules');
    expect(waiting[0]?.msg).not.toContain('first-run');
    expect(events.filter((e) => e.event === 'download_lane_open')).toHaveLength(1);
  });

  it('only a data dir with no lua tree yet is called a first run (log line and the info 503)', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base);
    const config = bootGateConfig(dataDir);
    fs.rmSync(path.join(dataDir, 'lua'), { recursive: true, force: true });
    let infoMessage = '';
    const events = await captureEvents(async (): Promise<void> => {
      const rt = await buildRuntime({ config, log: (): void => undefined, version: '0.0.0-boot-gate', substrate: stub });
      runtimes.push(rt);
      const info = await rt.app.inject({ method: 'POST', url: '/api/info', payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL } });
      infoMessage = (info.json() as { error: { message: string } }).error.message;
    });
    const waiting = events.filter((e) => e.event === 'download_lane_waiting_registry');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.msg).toContain('first-run bootstrap still running');
    expect(infoMessage).toContain('first-run bootstrap still running');
  });

  it('a restart\'s info 503 does not claim a first run either', async (): Promise<void> => {
    const rt = await boot(new BootGatedStub(() => base));
    const info = await rt.app.inject({ method: 'POST', url: '/api/info', payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL } });
    expect(info.statusCode).toBe(503);
    const message = (info.json() as { error: { message: string } }).error.message;
    expect(message).toContain('startup bootstrap still loading the installed modules');
    expect(message).not.toContain('first-run');
  });

  it('bootstrap DISABLED and never provisioned: jobs stay queued (not burned) and the warning names the fix', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base);
    const events = await captureEvents(async (): Promise<void> => {
      const rt = await boot(stub, { bootstrapDisabled: true });
      await enqueue(rt, 1);
      await rt.bootstrap.run(); // short-circuits to done — no registry sweep
      await sleep(700);
      expect(states(rt)).toEqual(['queued']);
    });
    expect(stub.unknownModuleRefusals).toBe(0);
    const waiting = events.filter((e) => e.event === 'download_lane_waiting_registry');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.msg).toContain('POST /api/sync/modules');
  });
});

describe('F10 repair: rows an earlier version burned pre-boot are re-enqueued once', (): void => {
  /** Write a row the old pre-boot claim burned (or any failed row). */
  function burn(chapterLink: string, moduleId: string, error: string): string {
    const queue = new SqliteJobQueue({ file: path.join(dataDir, 'app.db') });
    try {
      const { job } = queue.enqueue({
        type: 'download',
        moduleId,
        mangaUrl: STUB_MANGA_URL,
        mangaTitle: 'Boot Gate Manga',
        chapterLink,
        chapterName: 'Chapter',
      });
      const claimed = queue.claim('download', { workerId: 'old-version' });
      expect(claimed?.id).toBe(job.id);
      queue.transition(job.id, 'failed', { failureKind: 'net', error });
      return job.id;
    } finally {
      queue.close();
    }
  }

  it('re-enqueues exactly the "unknown module" rows of registered modules, once per data dir', async (): Promise<void> => {
    fs.mkdirSync(dataDir, { recursive: true });
    // the schema exists once a runtime has opened the data dir
    const init = await boot(new BootGatedStub(() => base));
    await init.dispose();
    runtimes.splice(0);

    const burned = burn(stubChapter(1), STUB_MODULE_ID, `unknown module: ${STUB_MODULE_ID}`);
    const realFailure = burn(stubChapter(2), STUB_MODULE_ID, 'HTTP 404 on page 1');
    const gone = 'f'.repeat(32);
    const removedModule = burn(stubChapter(3), gone, `unknown module: ${gone}`);

    const stub = new BootGatedStub(() => base);
    const rt = await boot(stub);
    const bootstrap = rt.bootstrap.run();
    stub.release();
    await bootstrap;
    await waitFor(() => jobsOf(rt).some((job) => job.state === 'done'));
    const jobs = jobsOf(rt);
    // originals keep their verdicts; ONE fresh row for the burned chapter
    // (the listing shows one row per chapter — [one-row], lens L-03 — so
    // the superseded burned original is read by id)
    expect(rt.services.jobs.get(burned)?.state).toBe('failed');
    expect(jobs.some((job) => job.id === burned)).toBe(false);
    expect(rt.services.jobs.get(realFailure)?.state).toBe('failed');
    expect(rt.services.jobs.get(removedModule)?.state).toBe('failed');
    const fresh = jobs.filter((job) => ![burned, realFailure, removedModule].includes(job.id));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.state).toBe('done');
    expect(fresh[0]?.payload['chapterLink']).toBe(stubChapter(1));
    await rt.dispose();
    runtimes.splice(0);
    expect(JSON.parse(readSetting(PREBOOT_REQUEUE_SETTING) ?? '{}')).toMatchObject({ requeued: 1 });

    // A later boot never runs the repair again (marker set).
    const lateBurn = burn(stubChapter(4), STUB_MODULE_ID, `unknown module: ${STUB_MODULE_ID}`);
    const stub2 = new BootGatedStub(() => base);
    const rt2 = await boot(stub2);
    const bootstrap2 = rt2.bootstrap.run();
    stub2.release();
    await bootstrap2;
    await sleep(600);
    // 5 rows; the burned original is superseded by its fresh attempt (listed: 4)
    expect(jobsOf(rt2)).toHaveLength(4);
    expect(rt2.services.jobs.get(burned)?.state).toBe('failed');
    expect(jobsOf(rt2).find((job) => job.id === lateBurn)?.state).toBe('failed');
  });
});

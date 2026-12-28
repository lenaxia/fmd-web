/**
 * Story 25 — engine fidelity, through the REAL engine worker
 * (EngineThread + wasmoon + a Lua module + an out-of-process origin that
 * counts what arrives on the wire):
 *
 * - F11 / FMD2 parity: a module that declares `MaxConnectionLimit = N`
 *   never has more than N requests open at the origin — across two
 *   concurrent chapters, their main-side image downloads AND the engine
 *   worker's module requests (FMD2: one `THTTPQueue` per module handed to
 *   every HTTP object, WebsiteModules.pas:309,358; each request holds a
 *   slot for its duration, httpsendthread.pas:578-590). The control run
 *   without the limit proves the workload really exceeds N, so the bound
 *   is the queue's doing.
 * - F10: cancelling a running chapter stops worker-side requests within
 *   one request deadline — the in-flight hop may finish, nothing after it
 *   is sent, and the call returns promptly; a chapter op past its
 *   deadline is abandoned with cause `engine`.
 *
 * Old behaviour (each `it` failed on it): the limit was parsed and never
 * applied (peak = threads × chapters), and `DownloadChapterRunner.cancel`
 * never reached the worker, which kept looping through its requests.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineThread, offloadEngineSubstrate } from '../../../src/engine/services/engine-thread.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { moduleConnectionGate } from '../../../src/engine/state/connection-queue.js';
import type { ModuleRuntime } from '../../../src/engine/services/module-runtime.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import type { EngineDownloadOptions } from '../../../src/engine/services/download-hooks.js';
import type { TaskWriter } from '../../../src/engine/services/download-ports.js';
import { DownloadChapterRunner } from '../../../src/jobs/download/download-runner.js';
import { ConcurrentImageWorkerPool } from '../../../src/jobs/download/image-worker-pool.js';
import { ModuleConnectionSiteLimiter, PerHostSiteLimiter } from '../../../src/jobs/download/site-limiter.js';
import type { SiteLimiter } from '../../../src/jobs/download/types.js';
import { LIMIT_PROBE_ID, limitRegistration, startLimitOrigin, type LimitOrigin } from './engine-fidelity-fixture.js';

const LIMIT = 2;
const PAGES = 12;
const THREADS = 4;
const LOOP_MS = 250;

let origin: LimitOrigin;
let thread: EngineThread;
let workRoot: string;

beforeAll(async (): Promise<void> => {
  origin = await startLimitOrigin({ limit: LIMIT, pages: PAGES, slowMs: 120, loopMs: LOOP_MS });
  thread = new EngineThread({ allowedHosts: [], egressAllow: ['127.0.0.1'] });
  workRoot = mkdtempSync(join(tmpdir(), 'engine-fidelity-work-'));
}, 30_000);

afterAll((): void => {
  thread.dispose();
  origin.stop();
  rmSync(workRoot, { recursive: true, force: true });
});

function engineOptions(
  registration: RegistrationRecord,
  availabilitySink?: EngineDownloadOptions['availabilitySink'],
): EngineDownloadOptions {
  return {
    ...(availabilitySink !== undefined ? { availabilitySink } : {}),
    luaRoot: origin.luaRoot,
    modules: (): readonly RegistrationRecord[] => [registration],
    transport: { send: (): never => { throw new Error('main-thread transport must not be used'); } },
    egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
    hostFactory: createLuaHostFactory(),
  };
}

/** One chapter through the real runner over the real worker hooks. */
async function runChapter(
  n: number,
  registration: RegistrationRecord,
  limiter: SiteLimiter,
): Promise<{ state: string; done: number }> {
  const hooks = await offloadEngineSubstrate({} as ModuleRuntime, thread).createDownloadHooks(
    LIMIT_PROBE_ID,
    engineOptions(registration),
  );
  try {
    const runner = new DownloadChapterRunner(
      { module: hooks, pool: new ConcurrentImageWorkerPool(), limiter },
      {
        moduleId: LIMIT_PROBE_ID,
        mangaUrl: `${origin.base}/manga/x`,
        chapterLink: `${origin.base}/chapter/${String(n)}`,
        workDir: mkdtempSync(join(workRoot, `ch${String(n)}-`)),
        maxThreadPerTaskLimit: THREADS,
      },
    );
    const result = await runner.run();
    return { state: result.state, done: result.done };
  } finally {
    await hooks.dispose();
  }
}

/**
 * Chapter 1 starts; once its images are downloading on the main thread,
 * chapter 2 starts — so chapter 2's WORKER-side module requests
 * (GetPageNumber, GetImageURL) compete with chapter 1's image
 * connections for the same module queue.
 */
async function staggered(
  run: (n: number) => Promise<{ state: string; done: number }>,
): Promise<Array<{ state: string; done: number }>> {
  const first = run(1);
  const started = Date.now();
  while (!(await origin.stats()).seen.some((r) => r.path.startsWith('/img/1/'))) {
    expect(Date.now() - started).toBeLessThan(20_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const second = run(2);
  return Promise.all([first, second]);
}

describe('F11: MODULE.MaxConnectionLimit bounds every connection of the module (FMD2 THTTPQueue)', (): void => {
  it(`MaxConnectionLimit=${String(LIMIT)}: two concurrent chapters × ${String(THREADS)} threads never exceed ${String(LIMIT)} open requests`, async (): Promise<void> => {
    const registration = limitRegistration(origin.base, LIMIT);
    await origin.reset();
    // ONE module queue across both jobs (the lane builds a per-job limiter
    // over the same module gate) — and the worker's GetImageURL hops of
    // one chapter take slots of the same queue while the other chapter's
    // images download on the main thread.
    const gate = moduleConnectionGate(LIMIT_PROBE_ID, registration.maxConnectionLimit);
    expect(gate?.limit).toBe(LIMIT);
    const results = await staggered((n) =>
      runChapter(n, registration, new ModuleConnectionSiteLimiter(gate as NonNullable<typeof gate>)));
    expect(results).toEqual([{ state: 'done', done: PAGES }, { state: 'done', done: PAGES }]);
    const stats = await origin.stats();
    expect(stats.seen.filter((r) => r.path.startsWith('/img/'))).toHaveLength(2 * PAGES);
    expect(stats.peak).toBeLessThanOrEqual(LIMIT);
    expect(stats.peak).toBe(LIMIT); // the limit was reached — and held
    expect(gate?.active()).toBe(0); // every slot came back
  }, 60_000);

  it('control: the same workload WITHOUT a declared limit opens more than the limit (the bound above is the queue)', async (): Promise<void> => {
    const registration = limitRegistration(origin.base, undefined);
    await origin.reset();
    expect(moduleConnectionGate(LIMIT_PROBE_ID, registration.maxConnectionLimit)).toBeUndefined();
    const results = await staggered((n) => runChapter(n, registration, new PerHostSiteLimiter()));
    expect(results.map((r) => r.state)).toEqual(['done', 'done']);
    expect((await origin.stats()).peak).toBeGreaterThan(LIMIT);
  }, 60_000);
});

describe('F10: cancel reaches the engine worker; chapter ops have a deadline', (): void => {
  it('cancelling a running chapter stops worker-side requests within one request deadline', async (): Promise<void> => {
    const registration = limitRegistration(origin.base, undefined);
    const hooks = await offloadEngineSubstrate({} as ModuleRuntime, thread).createDownloadHooks(
      LIMIT_PROBE_ID,
      engineOptions(registration),
    );
    try {
      await origin.reset();
      const task: TaskWriter = { pageLinks: [], pageContainerLinks: [], fileNames: [], pageNumber: 0, link: '' };
      // GetPageNumber issues 60 sequential LOOP_MS requests (~15 s).
      const started = Date.now();
      const call = hooks.getPageNumber(task, `${origin.base}/loop`).then(
        (value): unknown => value,
        (error: unknown): unknown => error,
      );
      // let a few requests go out, then cancel mid-run
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if ((await origin.stats()).seen.length >= 3) {
          break;
        }
        expect(Date.now() - started).toBeLessThan(10_000);
      }
      const cancelledAt = Date.now();
      hooks.cancel?.('cancelled by user');
      await call;
      const returnedAfter = Date.now() - cancelledAt;
      const sent = (await origin.stats()).seen;
      // Within one request deadline: the hop in flight at cancel time may
      // still complete; NOTHING is sent after it (every request arrived no
      // later than one hop after the cancel), and the call returns.
      const afterCancel = sent.filter((r) => r.at > cancelledAt + 20);
      expect(afterCancel.length).toBeLessThanOrEqual(0);
      expect(sent.length).toBeLessThan(10);
      expect(returnedAfter).toBeLessThan(LOOP_MS + 1_000);
      // later calls never reach the worker
      await expect(hooks.getPageNumber(task, `${origin.base}/loop`)).rejects.toMatchObject({
        failureCause: 'engine',
      });
      expect((await origin.stats()).seen.length).toBe(sent.length);
    } finally {
      await hooks.dispose();
    }
  }, 60_000);

  it('a chapter op past its deadline is abandoned (cause engine) and the worker stops sending', async (): Promise<void> => {
    const registration = limitRegistration(origin.base, undefined);
    const hooks = await offloadEngineSubstrate({} as ModuleRuntime, thread, { chapterOpDeadlineMs: 900 })
      .createDownloadHooks(LIMIT_PROBE_ID, engineOptions(registration));
    try {
      await origin.reset();
      const task: TaskWriter = { pageLinks: [], pageContainerLinks: [], fileNames: [], pageNumber: 0, link: '' };
      const started = Date.now();
      await expect(hooks.getPageNumber(task, `${origin.base}/loop`)).rejects.toMatchObject({
        failureCause: 'engine',
        message: expect.stringContaining('deadline') as unknown as string,
      });
      expect(Date.now() - started).toBeLessThan(900 + LOOP_MS + 1_000);
      // the abandoned op's worker stops at its next request boundary
      await new Promise((resolve) => setTimeout(resolve, LOOP_MS * 3));
      const settled = (await origin.stats()).seen.length;
      await new Promise((resolve) => setTimeout(resolve, LOOP_MS * 3));
      expect((await origin.stats()).seen.length).toBe(settled);
      expect(settled).toBeLessThan(10);
    } finally {
      await hooks.dispose();
    }
  }, 60_000);
});

describe('F10: a chapter.create past its deadline leaves no session behind', (): void => {
  it('the worker disposes a session whose create the main side already abandoned (no VM leak until the worker retires)', async (): Promise<void> => {
    const registration = limitRegistration(origin.base, undefined);
    const before = (await thread.call('ping')).sessions;
    expect(before).toBe(0);
    // 1 ms: the main side gives up long before the module VM is built
    await expect(
      offloadEngineSubstrate({} as ModuleRuntime, thread, { chapterOpDeadlineMs: 1 })
        .createDownloadHooks(LIMIT_PROBE_ID, engineOptions(registration)),
    ).rejects.toMatchObject({ failureCause: 'engine' });
    // ping queues behind the abandoned create on the worker's FIFO
    expect((await thread.call('ping')).sessions).toBe(0);
  }, 60_000);
});

describe('story 25: an anti-bot page is typed at the source', (): void => {
  it('a chapter hop answered by a Cloudflare challenge records availability `blocked` and the failure cause `antibot`', async (): Promise<void> => {
    const registration = limitRegistration(origin.base, undefined);
    const outcomes: Array<{ moduleId: string; verdict: string; reason?: string }> = [];
    const hooks = await offloadEngineSubstrate({} as ModuleRuntime, thread).createDownloadHooks(
      LIMIT_PROBE_ID,
      engineOptions(registration, (moduleId, outcome): void => {
        outcomes.push({ moduleId, ...outcome });
      }),
    );
    try {
      // 403 + text/html + Server: cloudflare (checkantibot.lua:5-12)
      const runner = new DownloadChapterRunner(
        { module: hooks, pool: new ConcurrentImageWorkerPool(), limiter: new PerHostSiteLimiter() },
        {
          moduleId: LIMIT_PROBE_ID,
          mangaUrl: `${origin.base}/manga/x`,
          chapterLink: `${origin.base}/challenge`,
          workDir: mkdtempSync(join(workRoot, 'challenge-')),
        },
      );
      const result = await runner.run();
      expect(result).toMatchObject({ state: 'failed', cause: 'antibot' });
      expect(hooks.lastFailureCause?.()).toBe('antibot');
      expect(outcomes).toEqual([
        { moduleId: LIMIT_PROBE_ID, verdict: 'blocked', reason: 'anti-bot challenge (HTTP 403, Server: cloudflare)' },
      ]);
    } finally {
      await hooks.dispose();
    }
  }, 60_000);
});

describe('story 25: a hop refused by our own outbound policy is typed `policy` at the source', (): void => {
  it('a module hop to a host off the allow-list fails the chapter with cause `policy` (not module_error) and records no availability verdict', async (): Promise<void> => {
    const registration = limitRegistration(origin.base, undefined);
    const outcomes: Array<{ moduleId: string; verdict: string }> = [];
    const hooks = await offloadEngineSubstrate({} as ModuleRuntime, thread).createDownloadHooks(
      LIMIT_PROBE_ID,
      engineOptions(registration, (moduleId, outcome): void => {
        outcomes.push({ moduleId, verdict: outcome.verdict });
      }),
    );
    try {
      await origin.reset();
      // GetPageNumber's HTTP.GET(URL) targets a host the worker's
      // allow-list (FMD_HTTP_ALLOW_HOSTS, empty here) refuses: nothing
      // is sent, the module returns false.
      const runner = new DownloadChapterRunner(
        { module: hooks, pool: new ConcurrentImageWorkerPool(), limiter: new PerHostSiteLimiter() },
        {
          moduleId: LIMIT_PROBE_ID,
          mangaUrl: `${origin.base}/manga/x`,
          chapterLink: 'http://not-allowed.invalid/chapter/1',
          workDir: mkdtempSync(join(workRoot, 'refused-')),
        },
      );
      const result = await runner.run();
      expect(result).toMatchObject({ state: 'failed', cause: 'policy' });
      expect(hooks.lastFailureCause?.()).toBe('policy');
      // a refusal is ours, not the origin's: the site is not marked down
      expect(outcomes).toEqual([]);
      expect((await origin.stats()).seen).toHaveLength(0);
    } finally {
      await hooks.dispose();
    }
  }, 60_000);
});

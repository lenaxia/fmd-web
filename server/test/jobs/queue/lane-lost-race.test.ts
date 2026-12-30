// @vitest-environment node
/**
 * LaneRunner lost-race regressions (TLA+ JobLifecycle F2/NEW-2, formerly
 * pinned as buggy in server/test/tla-repro/job-lifecycle-cancel-delete
 * "F2"): a row DELETEd while its handler runs is a lost race — the
 * outcome is dropped (logged), the slot loop never rejects, and the
 * slot keeps claiming. Also pins the process-level safety-net policy
 * (runtime/process-safety.ts).
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeJobService } from '../../../src/runtime/download-lane.js';
import { JobNotFoundError, LaneRunner } from '../../../src/jobs/queue/queue.js';
import type { LaneHandlerOutcome, SqliteJobQueue } from '../../../src/jobs/queue/queue.js';
import { installProcessSafetyNet, type ProcessEventSource } from '../../../src/runtime/process-safety.js';
import { mkTmpDir, openHarness, rmDir } from '../helpers.js';

const MODULE = 'a'.repeat(32);
const MANGA_URL = 'https://a.example/manga/one';

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) {
      throw new Error('timeout waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('LaneRunner: a row deleted mid-flight is a lost race, not a crash', (): void => {
  let dir = '';
  let queue: SqliteJobQueue;

  beforeEach((): void => {
    dir = mkTmpDir('joblife-lane-race');
    queue = openHarness(dir).queue;
  });

  afterEach((): void => {
    queue.close();
    rmDir(dir);
  });

  it('transition on a deleted row throws the typed JobNotFoundError', (): void => {
    const service = new RuntimeJobService(queue, (): boolean => false);
    const { job } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/0' });
    queue.remove(job.id);
    expect(() => queue.transition(job.id, 'running')).toThrow(JobNotFoundError);
  });

  it('job ids are never reused after a delete — including across a reopen', (): void => {
    const service = new RuntimeJobService(queue, (): boolean => false);
    const a = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/a' }).job;
    const b = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/b' }).job;
    queue.remove(b.id); // the max id
    const c = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/c' }).job;
    expect(Number(c.id)).toBeGreaterThan(Number(b.id));
    queue.remove(c.id);
    queue.close();
    queue = openHarness(dir).queue;
    const d = queue.enqueue({ type: 'download', moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/d' }).job;
    expect(Number(d.id)).toBeGreaterThan(Number(c.id));
    expect(queue.get(a.id)?.state).toBe('queued');
  });

  for (const outcome of [
    { type: 'done' },
    { type: 'retry', error: 'x' },
    { type: 'failed', kind: 'net', error: 'cancelled by user' },
    'throw',
  ] as const) {
    const label = outcome === 'throw' ? 'a throwing handler' : `a '${outcome.type}' outcome`;
    it(`deleting the running row drops ${label}; the slot loop resolves and keeps claiming`, async (): Promise<void> => {
      const handlerGate = gate();
      const entered: string[] = [];
      const logs: string[] = [];
      const runner = new LaneRunner(queue, {
        log: (message): void => {
          logs.push(message);
        },
        lanes: {
          download: {
            concurrency: 1,
            pollIntervalMs: 1,
            handler: async (job): Promise<LaneHandlerOutcome> => {
              entered.push(job.id);
              if (entered.length === 1) {
                await handlerGate.wait; // any in-flight await: pacer, hooks, run, pack, dispose
                if (outcome === 'throw') {
                  throw new Error('handler blew up');
                }
                return outcome;
              }
              return { type: 'done' };
            },
          },
        },
      });
      const service = new RuntimeJobService(queue, (): boolean => false);
      const { job } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/1' });

      runner.start();
      await until(() => entered.length === 1);
      service.remove(job.id); // DELETE /api/jobs/:id on the running row
      handlerGate.open();

      // The same single slot survives and claims the next job.
      const { job: next } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/2' });
      await until(() => queue.get(next.id)?.state === 'done');
      await expect(runner.stop()).resolves.toBeUndefined();
      expect(queue.get(job.id)).toBeUndefined();
      expect(logs.some((line) => line.includes(`job ${job.id}: row deleted while running`))).toBe(true);
    });
  }

  it("an 'interrupted' outcome (shutdown) requeues the row resumable: retry, attempt refunded, no backoff", async (): Promise<void> => {
    const handlerGate = gate();
    let entered = false;
    const runner = new LaneRunner(queue, {
      lanes: {
        download: {
          concurrency: 1,
          pollIntervalMs: 1,
          handler: async (): Promise<LaneHandlerOutcome> => {
            entered = true;
            await handlerGate.wait;
            return { type: 'interrupted', reason: 'interrupted by shutdown' };
          },
        },
      },
    });
    const service = new RuntimeJobService(queue, (): boolean => false);
    const { job } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/int' });
    runner.start();
    await until(() => entered);
    expect(queue.get(job.id)?.attempts).toBe(1);
    const stopped = runner.stop();
    handlerGate.open();
    await stopped;
    const row = queue.get(job.id)!;
    expect(row).toMatchObject({ state: 'retry', attempts: 0, error: 'interrupted by shutdown' });
    expect(row.nextAttemptAt).toBeUndefined();
    // requeue is a running-only edge
    expect(() => queue.requeue(job.id)).toThrow(/invalid job transition/);
  });

  it('a claim that throws (queue closing) is logged and does not reject the slot loop', async (): Promise<void> => {
    const logs: string[] = [];
    let claims = 0;
    const flaky = new Proxy(queue, {
      get(target, prop, receiver): unknown {
        if (prop === 'claim') {
          return (): never => {
            claims += 1;
            throw new Error('job queue is closed');
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const runner = new LaneRunner(flaky, {
      log: (message): void => {
        logs.push(message);
      },
      lanes: { download: { concurrency: 1, pollIntervalMs: 1, handler: async () => ({ type: 'done' }) } },
    });
    runner.start();
    await until(() => claims >= 2);
    await expect(runner.stop()).resolves.toBeUndefined();
    expect(logs.some((line) => line.includes('claim failed — job queue is closed'))).toBe(true);
  });

  it('story 68: a log sink that throws on the claim-failed path does not kill the slot loop', async (): Promise<void> => {
    let claims = 0;
    const flaky = new Proxy(queue, {
      get(target, prop, receiver): unknown {
        if (prop === 'claim') {
          return (...args: Parameters<SqliteJobQueue['claim']>): ReturnType<SqliteJobQueue['claim']> => {
            claims += 1;
            if (claims <= 2) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
            return target.claim(...args);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const handled: string[] = [];
    const runner = new LaneRunner(flaky, {
      log: (): void => {
        throw new Error('log sink EPIPE');
      },
      lanes: {
        download: {
          concurrency: 1,
          pollIntervalMs: 1,
          handler: async (job): Promise<LaneHandlerOutcome> => {
            handled.push(job.id);
            return { type: 'done' };
          },
        },
      },
    });
    const service = new RuntimeJobService(queue, (): boolean => false);
    const { job } = service.createDownload({ moduleId: MODULE, mangaUrl: MANGA_URL, chapterLink: '/c/log' });
    runner.start();
    // on 528c1fd: the first claim failure's log call rejects the slot loop — nothing is ever handled
    await until(() => handled.length === 1);
    expect(handled).toEqual([job.id]);
    await expect(runner.stop()).resolves.toBeUndefined();
  });
});

describe('process safety net (runtime-entry)', (): void => {
  it('unhandledRejection is logged and the process keeps serving (no drain)', (): void => {
    const proc = new EventEmitter();
    const logs: string[] = [];
    const drains: Array<[string, number]> = [];
    installProcessSafetyNet(proc as unknown as ProcessEventSource, {
      log: (m): void => {
        logs.push(m);
      },
      drain: (reason, code): void => {
        drains.push([reason, code]);
      },
    });
    proc.emit('unhandledRejection', new Error('stray rejection'));
    expect(drains).toEqual([]);
    expect(logs.join('\n')).toMatch(/unhandled promise rejection \(process keeps serving\).*stray rejection/s);
  });

  it('uncaughtException is logged and enters the drain path with a non-zero exit code', (): void => {
    const proc = new EventEmitter();
    const logs: string[] = [];
    const drains: Array<[string, number]> = [];
    installProcessSafetyNet(proc as unknown as ProcessEventSource, {
      log: (m): void => {
        logs.push(m);
      },
      drain: (reason, code): void => {
        drains.push([reason, code]);
      },
    });
    proc.emit('uncaughtException', new Error('sync boom'));
    expect(drains).toEqual([['uncaughtException', 1]]);
    expect(logs.join('\n')).toMatch(/uncaught exception — draining and exiting 1.*sync boom/s);
  });
});

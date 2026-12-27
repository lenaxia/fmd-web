// @vitest-environment node
/**
 * Job lifecycle P0 regression (TLA+ JobLifecycle F2 + NEW-2; validated
 * P0 in reports/validated/tla-job-lifecycle.validated.md).
 *
 * `DELETE /api/jobs/:id` on a RUNNING row — or on a CANCELLED row whose
 * handler is still in flight — returned 200, then the lane's
 * applyOutcome hit "transition target not found" (a plain Error, not an
 * InvalidJobTransitionError), rethrew it out of the slot loop, and the
 * unhandled rejection terminated the server. Driven through the REAL
 * buildRuntime assembly and its HTTP app (scripted substrate, loopback
 * fixture site): delete returns success, the outcome of the vanished
 * row is dropped as a lost race, NO unhandled rejection is raised, and
 * the server keeps serving — a follow-up request succeeds and the SAME
 * lane slot claims and finishes the next job.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import type { ModuleDownloadHooks } from '../../src/engine/facade.js';
import {
  SCRIPTED_MODULE_ID,
  bootScriptedRuntime,
  gate,
  pageHooks,
  until,
  type ScriptedBoot,
} from './scripted-runtime.js';

const MANGA_URL = 'https://scripted.example/manga/one';

describe('job lifecycle: deleting an in-flight job never crashes the server', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let boot: ScriptedBoot | undefined;
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    rejections.push(reason);
  };
  /** Per-createHooks-call script: the head entry serves the next call. */
  let script: Array<() => Promise<ModuleDownloadHooks>> = [];

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ minImageMs: 1 });
    base = await site.start();
    rejections.length = 0;
    process.on('unhandledRejection', onRejection);
    script = [];
    boot = await bootScriptedRuntime(async (): Promise<ModuleDownloadHooks> => {
      const next = script.shift();
      return next !== undefined ? next() : pageHooks(base);
    });
  });

  afterEach(async (): Promise<void> => {
    process.off('unhandledRejection', onRejection);
    await boot?.dispose();
    if (boot !== undefined) {
      fs.rmSync(boot.dataDir, { recursive: true, force: true });
    }
    boot = undefined;
    await site.stop();
  });

  async function enqueue(chapter: number): Promise<string> {
    const res = await boot!.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: {
        moduleId: SCRIPTED_MODULE_ID,
        mangaUrl: MANGA_URL,
        mangaTitle: 'Delete Race',
        chapterLink: `${base}/manga/chapter-${String(chapter)}`,
        chapterName: `Chapter ${String(chapter)}`,
        chapterPosition: chapter,
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json().job as { id: string }).id;
  }

  async function stateOf(id: string): Promise<string | undefined> {
    const res = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` });
    return res.statusCode === 200 ? (res.json().job as { state: string }).state : undefined;
  }

  /** After the in-flight row is gone: the server answers and the lane still works. */
  async function assertStillServing(): Promise<void> {
    const health = await boot!.runtime.app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    const list = await boot!.runtime.app.inject({ method: 'GET', url: '/api/jobs' });
    expect(list.statusCode).toBe(200);
    // The SAME (single) download slot claims and finishes the next job —
    // its loop did not die with the dropped outcome.
    const next = await enqueue(9);
    await until(async (): Promise<boolean> => (await stateOf(next)) === 'done', 8000);
    expect(rejections).toEqual([]);
  }

  it('DELETE of a RUNNING job (handler mid-run) returns 200 and the server keeps serving', async (): Promise<void> => {
    const pages = gate();
    let entered = false;
    let disposed = false;
    script.push(async (): Promise<ModuleDownloadHooks> => {
      const hooks = pageHooks(base, {
        beforePages: async (): Promise<void> => {
          entered = true;
          await pages.wait;
        },
      });
      return {
        ...hooks,
        dispose: async (): Promise<void> => {
          disposed = true;
        },
      };
    });
    const id = await enqueue(1);
    await until((): boolean => entered);
    expect(await stateOf(id)).toBe('running');

    const del = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${id}` });
    expect(del.statusCode).toBe(200);
    expect(await stateOf(id)).toBeUndefined();

    pages.open(); // the handler resumes, finds its row gone, and settles
    await until((): boolean => disposed);
    await until((): boolean => boot!.runtime.lane.activeCount('download') === 0);
    expect(rejections).toEqual([]);
    await assertStillServing();
  });

  it('DELETE of a CANCELLED job whose handler is still in flight returns 200 and the server keeps serving', async (): Promise<void> => {
    const hooksGate = gate();
    let entered = false;
    script.push(async (): Promise<ModuleDownloadHooks> => {
      entered = true;
      await hooksGate.wait; // parked in createHooks — before the registry window
      return pageHooks(base);
    });
    const id = await enqueue(2);
    await until((): boolean => entered);

    const cancel = await boot!.runtime.app.inject({ method: 'POST', url: `/api/jobs/${id}/cancel` });
    expect(cancel.statusCode).toBe(200);
    expect((cancel.json().job as { state: string }).state).toBe('cancelled');
    const del = await boot!.runtime.app.inject({ method: 'DELETE', url: `/api/jobs/${id}` });
    expect(del.statusCode).toBe(200);

    hooksGate.open();
    await until((): boolean => boot!.runtime.lane.activeCount('download') === 0);
    expect(rejections).toEqual([]);
    await assertStillServing();
  });
});

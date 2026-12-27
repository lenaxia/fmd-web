// @vitest-environment node
/**
 * SIGTERM drain leaves an in-flight download RESUMABLE, never failed
 * (operator F6, validated P1: SIGTERM at `running download 7/28` left
 * `{state:'failed', error:'hub is closed'}` — runtime-entry closes the
 * WS hub before runtime.dispose() stops the lane, so the handler's next
 * progress publish threw and failed the job).
 *
 * Drives the REAL buildRuntime assembly in the drain's exact order
 * (runtime-entry.ts): WS hub closed first, then runtime.dispose(). The
 * row must come back `retry` (claimable, attempt refunded, no backoff),
 * the work dir keeps its markers, and a fresh boot on the same data dir
 * finishes the chapter.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import { workStagingRoot } from '../../src/jobs/library/staging.js';
import type { ModuleDownloadHooks, TaskWriter } from '../../src/engine/facade.js';
import { SCRIPTED_MODULE_ID, bootScriptedRuntime, until, type ScriptedBoot } from './scripted-runtime.js';

const PAGES = 12;

function slowHooks(base: string): ModuleDownloadHooks {
  return {
    getPageNumber: async (task: TaskWriter): Promise<boolean> => {
      task.pageNumber = PAGES;
      for (let i = 0; i < PAGES; i += 1) {
        task.pageLinks[i] = `${base}/img/slow${String(i)}`;
      }
      return true;
    },
    getImageURL: async (): Promise<boolean> => true,
    dispose: async (): Promise<void> => undefined,
  } as unknown as ModuleDownloadHooks;
}

describe('job lifecycle: a SIGTERM drain mid-download leaves the job resumable', (): void => {
  let site: FixtureMangaSite;
  let base = '';
  let boot: ScriptedBoot | undefined;
  let dataDir = '';

  beforeEach(async (): Promise<void> => {
    site = new FixtureMangaSite({ slowDelayMs: 500, minImageMs: 1 });
    base = await site.start();
  });

  afterEach(async (): Promise<void> => {
    await boot?.dispose();
    boot = undefined;
    if (dataDir !== '') {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
    await site.stop();
  });

  it('drain → row `retry` (not failed), attempt refunded, markers kept; the restart finishes the chapter', async (): Promise<void> => {
    boot = await bootScriptedRuntime(async () => slowHooks(base));
    dataDir = boot.dataDir;
    const res = await boot.runtime.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: {
        moduleId: SCRIPTED_MODULE_ID,
        mangaUrl: 'https://scripted.example/manga/drain',
        mangaTitle: 'Drain Quest',
        chapterLink: `${base}/manga/chapter-1`,
        chapterName: 'Chapter 1',
        chapterPosition: 1,
      },
    });
    const id = (res.json().job as { id: string }).id;
    // mid-download: some images saved, more in flight
    await until(async (): Promise<boolean> => {
      const got = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` });
      const progress = (got.json().job as { progress?: { stage?: string; done?: number } }).progress;
      return progress?.stage === 'download' && (progress.done ?? 0) >= 1;
    }, 8000);

    // runtime-entry's drain order: ws.dispose() closes the hub FIRST …
    boot.runtime.wsHub.close();
    // … then runtime.dispose() (favorites, lane, stores).
    const runtime = boot.runtime;
    boot = undefined;
    await runtime.dispose();

    const queue = new SqliteJobQueue({ file: path.join(dataDir, 'app.db') });
    try {
      const row = queue.get(id)!;
      expect(row.state).toBe('retry');
      expect(row.failureKind).toBeUndefined();
      expect(row.error ?? '').toMatch(/interrupted by shutdown/);
      expect(row.error ?? '').not.toMatch(/hub is closed/);
      expect(row.attempts).toBe(0); // the interrupted claim is refunded
      expect(row.nextAttemptAt).toBeUndefined(); // claimable at once on restart
    } finally {
      queue.close();
    }
    // [v0.5 integration] work dirs live under <dataDir>/staging/work since
    // tsk-dual-column-verifies (staging outside the library).
    const workRoot = workStagingRoot(dataDir);
    const markers = fs
      .readdirSync(workRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name === 'markers.json');
    expect(markers.length).toBe(1);

    // The restart resumes it to done.
    const savedBefore = site.countFor('/img/slow');
    boot = await bootScriptedRuntime(async () => slowHooks(base), { dataDir });
    await until(async (): Promise<boolean> => {
      const got = await boot!.runtime.app.inject({ method: 'GET', url: `/api/jobs/${id}` });
      return (got.json().job as { state: string }).state === 'done';
    }, 15000);
    // markers resumed: the restart fetched fewer than a full chapter again
    expect(site.countFor('/img/slow') - savedBefore).toBeLessThan(PAGES);
  }, 30_000);
});

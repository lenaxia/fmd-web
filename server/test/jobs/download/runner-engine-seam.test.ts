/**
 * Story 25 — the chapter runner at the engine seam:
 * - `cancel()` reaches the module hooks (F10: the job's cancel flows INTO
 *   the engine, not only into the main-side image fetches);
 * - image failures carry their typed cause, set where they happen: an
 *   anti-bot challenge page instead of the image → `antibot`; an origin
 *   error status → `network`.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DownloadChapterRunner } from '../../../src/jobs/download/download-runner.js';
import { ConcurrentImageWorkerPool } from '../../../src/jobs/download/image-worker-pool.js';
import { PerHostSiteLimiter } from '../../../src/jobs/download/site-limiter.js';
import type { ChapterModuleHooks, TaskWriter } from '../../../src/jobs/download/types.js';
import { mkTmpDir, rmDir } from '../helpers.js';

let server: Server;
let base = '';
let dir = '';

beforeAll(async (): Promise<void> => {
  server = createServer((req, res): void => {
    if ((req.url ?? '').startsWith('/challenge')) {
      res.writeHead(403, { 'content-type': 'text/html; charset=UTF-8', server: 'cloudflare' });
      res.end('<html><title>Just a moment...</title></html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  dir = mkTmpDir('runner-engine-seam-');
});

afterAll(async (): Promise<void> => {
  await new Promise((resolve) => server.close(resolve));
  rmDir(dir);
});

function runnerFor(hooks: ChapterModuleHooks): DownloadChapterRunner {
  return new DownloadChapterRunner(
    { module: hooks, pool: new ConcurrentImageWorkerPool(), limiter: new PerHostSiteLimiter() },
    { moduleId: 'm'.repeat(32), mangaUrl: `${base}/manga`, chapterLink: `${base}/chapter`, workDir: dir, imageRetryBudget: 0 },
  );
}

describe('DownloadChapterRunner × the engine seam (story 25)', (): void => {
  it('cancel() is propagated into the module hooks (F10)', async (): Promise<void> => {
    const cancels: Array<string | undefined> = [];
    let release: () => void = (): void => undefined;
    const hooks: ChapterModuleHooks = {
      getPageNumber: (): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          release = (): void => resolve(false);
        }),
      getImageURL: async (): Promise<boolean> => false,
      cancel: (reason?: string): void => {
        cancels.push(reason);
        release();
      },
    };
    const runner = runnerFor(hooks);
    const run = runner.run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    runner.cancel('cancelled by user');
    expect(cancels).toEqual(['cancelled by user']);
    await run;
  });

  it.each([
    ['/challenge/1.png', 'antibot'],
    ['/missing/1.png', 'network'],
  ])('an image answered at %s fails with cause %s', async (imagePath, cause): Promise<void> => {
    const hooks: ChapterModuleHooks = {
      getPageNumber: async (task: TaskWriter): Promise<boolean> => {
        task.pageNumber = 1;
        task.pageLinks[0] = `${base}${imagePath}`;
        return true;
      },
      getImageURL: async (): Promise<boolean> => true,
    };
    const result = await runnerFor(hooks).run();
    expect(result.state).toBe('failed');
    expect(result.failures[0]?.cause).toBe(cause);
    expect(result.cause).toBe(cause);
  });

  // 1.0 battery API-01 / DSK-03: a chapter page that answered 404 or an
  // anti-bot challenge used to fail as the bare "GetPageNumber produced
  // no pages" — the status the engine saw never reached the job's error.
  it.each([
    ['network', 'HTTP 404: Not Found', /produced no pages: the site answered HTTP 404: Not Found — the chapter may have been removed/],
    ['network', 'HTTP 500: Internal Server Error', /produced no pages: HTTP 500: Internal Server Error$/],
    ['antibot', 'HTTP 403: Forbidden', /produced no pages: the site answered with an anti-bot challenge page \(HTTP 403: Forbidden\), not the chapter/],
    ['module_error', undefined, /^GetPageNumber produced no pages$/],
  ] as const)('an empty page list after a %s hop (%s) names what the site answered', async (cause, detail, text): Promise<void> => {
    const hooks: ChapterModuleHooks = {
      getPageNumber: async (): Promise<boolean> => true,
      getImageURL: async (): Promise<boolean> => true,
      lastFailureCause: () => (cause === 'module_error' ? undefined : cause),
      lastFailureDetail: () => detail,
    };
    const result = await runnerFor(hooks).run();
    expect(result.state).toBe('failed');
    expect(result.cause).toBe(cause);
    expect(result.reason).toMatch(text);
  });
});

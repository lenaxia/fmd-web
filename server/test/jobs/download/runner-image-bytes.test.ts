/**
 * Story 44 round 3 — the chapter runner saves by the image BYTES and
 * never sits silent:
 * - a JPEG served as `application/octet-stream` (MangaKatana Server 2,
 *   i7.mangakatana.com) is saved as .jpg — FMD2 SaveImageStreamToFile →
 *   GetImageStreamExt (uBaseUnit.pas:2411, ImgInfos.pas); on main every
 *   such page failed "save failed";
 * - bytes that match no image format fail with a reason naming that;
 * - the page list is published (progress total) before the first image
 *   hop and every failed image moves the progress row, so a retried
 *   attempt whose images all fail never shows "prepare 0/0" while it
 *   works (the round-2 "stall").
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DownloadChapterRunner } from '../../../src/jobs/download/download-runner.js';
import { ConcurrentImageWorkerPool } from '../../../src/jobs/download/image-worker-pool.js';
import { PerHostSiteLimiter } from '../../../src/jobs/download/site-limiter.js';
import type { ChapterModuleHooks, TaskWriter } from '../../../src/jobs/download/types.js';
import { mkTmpDir, rmDir } from '../helpers.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
// libavif still-image head: ftyp box, major brand 'avif'
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypavif\0\0\0\0avifmif1miafMA1B', 'latin1')]);

let server: Server;
let base = '';
const imageHits: string[] = [];
const dirs: string[] = [];

beforeAll(async (): Promise<void> => {
  server = createServer((req, res): void => {
    const url = req.url ?? '';
    imageHits.push(url);
    if (url.startsWith('/octet/')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(url.endsWith('.png') ? PNG : JPEG);
      return;
    }
    if (url.startsWith('/avif/')) {
      res.writeHead(200, { 'content-type': url.endsWith('-octet') ? 'application/octet-stream' : 'image/avif' });
      res.end(AVIF);
      return;
    }
    if (url.startsWith('/html/')) {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end('<html><body>not an image</body></html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async (): Promise<void> => {
  await new Promise((resolve) => server.close(resolve));
  for (const d of dirs.splice(0)) rmDir(d);
});

function hooksFor(paths: string[]): ChapterModuleHooks {
  return {
    getPageNumber: async (task: TaskWriter): Promise<boolean> => {
      paths.forEach((p, i) => {
        task.pageLinks[i] = `${base}${p}`;
      });
      return true;
    },
    getImageURL: async (): Promise<boolean> => true,
  };
}

function run(paths: string[]): {
  dir: string;
  progress: Array<{ total: number; done: number; hitsSoFar: number }>;
  result: ReturnType<DownloadChapterRunner['run']>;
} {
  const dir = mkTmpDir('runner-image-bytes-');
  dirs.push(dir);
  imageHits.length = 0;
  const progress: Array<{ total: number; done: number; hitsSoFar: number }> = [];
  const runner = new DownloadChapterRunner(
    { module: hooksFor(paths), pool: new ConcurrentImageWorkerPool(), limiter: new PerHostSiteLimiter() },
    {
      moduleId: 'm'.repeat(32),
      mangaUrl: `${base}/manga`,
      chapterLink: `${base}/chapter`,
      workDir: dir,
      imageRetryBudget: 0,
      persistMarkers: (pageLinks): void => {
        progress.push({
          total: pageLinks.length,
          done: pageLinks.filter((m) => m === 'D').length,
          hitsSoFar: imageHits.length,
        });
      },
    },
  );
  return { dir, progress, result: runner.run() };
}

describe('DownloadChapterRunner saves by the image bytes (FMD2 GetImageStreamExt)', (): void => {
  it('JPEG and PNG pages served as application/octet-stream land as .jpg / .png and the chapter is done', async (): Promise<void> => {
    const { dir, result } = run(['/octet/1.jpg', '/octet/2.png', '/octet/3']);
    const outcome = await result;
    expect(outcome.state).toBe('done');
    expect(readdirSync(dir).filter((f) => !f.endsWith('.json')).sort()).toEqual(['001.jpg', '002.png', '003.jpg']);
  });

  it('AVIF pages (typed image/avif or octet-stream) land as .avif — fmd-web extension beyond FMD2, story 52', async (): Promise<void> => {
    const { dir, result } = run(['/avif/1', '/avif/2-octet', '/octet/3.jpg']);
    const outcome = await result;
    expect(outcome.state).toBe('done');
    expect(readdirSync(dir).filter((f) => !f.endsWith('.json')).sort()).toEqual(['001.avif', '002.avif', '003.jpg']);
  });

  it('bytes that are no image fail with a reason naming it, not "save failed"', async (): Promise<void> => {
    const outcome = await run(['/html/1']).result;
    expect(outcome.state).toBe('failed');
    expect(outcome.failures[0]?.reason).toMatch(/^not an image: the response \(image\/jpeg, \d+ bytes\) matches no image format/);
    expect(outcome.failures[0]?.cause).toBe('network');
  });

  it('publishes the page list before the first image hop and moves progress on every failed image', async (): Promise<void> => {
    const { progress, result } = run(['/html/1', '/html/2', '/html/3']);
    const outcome = await result;
    expect(outcome.state).toBe('failed');
    // first publish: the total is known and no image was requested yet
    expect(progress[0]).toEqual({ total: 3, done: 0, hitsSoFar: 0 });
    // one more publish per failed image (plus the end-of-phase one)
    expect(progress.length).toBeGreaterThanOrEqual(1 + 3);
  });
});

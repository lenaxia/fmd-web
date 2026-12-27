/**
 * [check-races] TLA+ FavoritesPipe validation NEW-1 (P1): a favorite's
 * save-to (the per-favorite output location, PUT /api/favorites/:id
 * `saveTo`) was never applied to its auto-download jobs — the engine
 * built the enqueue payload without it, so every auto-downloaded chapter
 * landed in the default `library/<manga>` folder. FMD2 copies the
 * favorite's SaveTo into the generated task
 * (uFavoritesManager.pas:1100 `DownloadInfo.SaveTo := FavoriteInfo.SaveTo`).
 *
 * Real assembly end-to-end over HTTP (favorites service → engine → job
 * service → queue → lane → finalize) on the stub substrate; images from
 * the loopback fixture site — offline.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import {
  BootGatedStub,
  STUB_MANGA_URL,
  STUB_MODULE_ID,
  bootStubRuntime,
  stubChapter,
  waitFor,
  type StubRuntime,
} from './boot-gated-stub.js';

let site: FixtureMangaSite;
let base = '';
let dataDir = '';
let rt: StubRuntime | undefined;

beforeEach(async (): Promise<void> => {
  site = new FixtureMangaSite({ minImageMs: 1 });
  base = await site.start();
  dataDir = mkTmpDir('fav-save-to');
});

afterEach(async (): Promise<void> => {
  await rt?.dispose();
  rt = undefined;
  await site.stop();
  rmDir(dataDir);
});

describe('favorite save-to applies to its auto-download jobs', (): void => {
  it('a new chapter auto-downloaded for a favorite with a save-to is written under that location', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();

    const created = await rt.app.inject({
      method: 'POST',
      url: '/api/favorites',
      payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL, autoDownload: true },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { favorite: { id: string } }).favorite.id;
    const patched = await rt.app.inject({
      method: 'PUT',
      url: `/api/favorites/${encodeURIComponent(id)}`,
      payload: { saveTo: 'Shelf/Custom Place' },
    });
    expect(patched.statusCode).toBe(200);

    stub.chapters = [stubChapter(1), stubChapter(2)];
    const check = await rt.app.inject({ method: 'POST', url: `/api/favorites/${encodeURIComponent(id)}/check` });
    expect(check.statusCode).toBe(200);
    expect((check.json() as { queuedDownloads: number }).queuedDownloads).toBe(1);

    const jobs = (): ReturnType<StubRuntime['services']['jobs']['list']>['jobs'] =>
      rt?.services.jobs.list({ limit: 10 }).jobs ?? [];
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]?.payload['saveTo']).toBe('Shelf/Custom Place');
    await waitFor(() => jobs()[0]?.state === 'done' || jobs()[0]?.state === 'failed');
    expect(jobs()[0]?.state).toBe('done');

    const target = path.join(dataDir, 'library', 'Shelf', 'Custom Place');
    const written = fs.readdirSync(target).filter((name) => !name.startsWith('.'));
    expect(written).toHaveLength(1);
    expect(fs.existsSync(path.join(dataDir, 'library', 'Boot Gate Manga'))).toBe(false);
  });

  it('control: an empty save-to (reset to default) keeps the default library layout', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const created = await rt.app.inject({
      method: 'POST',
      url: '/api/favorites',
      payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL, autoDownload: true },
    });
    const id = (created.json() as { favorite: { id: string } }).favorite.id;
    await rt.app.inject({ method: 'PUT', url: `/api/favorites/${encodeURIComponent(id)}`, payload: { saveTo: '' } });
    stub.chapters = [stubChapter(1), stubChapter(2)];
    await rt.app.inject({ method: 'POST', url: `/api/favorites/${encodeURIComponent(id)}/check` });
    const job = (): { state: string; payload: Record<string, unknown> } | undefined =>
      rt?.services.jobs.list({ limit: 10 }).jobs[0];
    expect(job()?.payload['saveTo']).toBeUndefined();
    await waitFor(() => job()?.state === 'done' || job()?.state === 'failed');
    expect(job()?.state).toBe('done');
    expect(fs.readdirSync(path.join(dataDir, 'library', 'Boot Gate Manga'))).toHaveLength(1);
  });

  /** Boot, create an auto-download favorite seeded with ch/1, return its id. */
  async function favoriteFixture(): Promise<{ stub: BootGatedStub; id: string; url: string }> {
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const created = await rt.app.inject({
      method: 'POST',
      url: '/api/favorites',
      payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL, autoDownload: true },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { favorite: { id: string } }).favorite.id;
    return { stub, id, url: `/api/favorites/${encodeURIComponent(id)}` };
  }

  /** Every file under `dir` (recursive; [] when absent). */
  function filesUnder(dir: string): string[] {
    if (!fs.existsSync(dir)) {
      return [];
    }
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
  }

  it('round 2: every write path rejects an absolute or escaping save-to with a typed 400', async (): Promise<void> => {
    const { url } = await favoriteFixture();
    const app = rt!.app;
    for (const bad of ['../ESCAPED', '/tmp/opencode/escape-abs', 'a/../../b', 'C:\\Manga']) {
      const put = await app.inject({ method: 'PUT', url, payload: { saveTo: bad } });
      expect(put.statusCode, bad).toBe(400);
      const body = put.json() as { error: { code: string; details?: { issues?: Array<{ path: string }> } } };
      expect(body.error.code).toBe('validation_error');
      expect(body.error.details?.issues?.[0]?.path).toBe('saveTo');

      const job = await app.inject({
        method: 'POST',
        url: '/api/jobs/download',
        payload: { moduleId: STUB_MODULE_ID, mangaUrl: STUB_MANGA_URL, chapterLink: stubChapter(9), saveTo: bad },
      });
      expect(job.statusCode, bad).toBe(400);
      const batch = await app.inject({
        method: 'POST',
        url: '/api/jobs/download/batch',
        payload: {
          moduleId: STUB_MODULE_ID,
          mangaUrl: STUB_MANGA_URL,
          chapters: [stubChapter(9)],
          idempotencyKey: `b-${bad}`,
          saveTo: bad,
        },
      });
      expect(batch.statusCode, bad).toBe(400);
    }
    // the stored value was never touched; a nested relative one is fine
    expect((await app.inject({ method: 'GET', url })).json()).toMatchObject({ favorite: { saveTo: null } });
    expect((await app.inject({ method: 'PUT', url, payload: { saveTo: 'Shelf/Nested/Deep' } })).statusCode).toBe(200);
    expect(rt!.services.jobs.list({ limit: 10 }).jobs).toHaveLength(0);
  });

  it('round 2: a STORED escaping save-to (pre-fix row) fails the job with its reason and writes nothing outside the library', async (): Promise<void> => {
    const { stub, id, url } = await favoriteFixture();
    // a row written before the API check existed — not rewritten by anything
    const db = new Database(path.join(dataDir, 'app.db'));
    db.prepare('UPDATE favorite SET save_to = ? WHERE manga_key = ?').run('../ESCAPED', id);
    db.close();
    stub.chapters = [stubChapter(1), stubChapter(2)];
    expect((await rt!.app.inject({ method: 'POST', url: `${url}/check` })).statusCode).toBe(200);
    const job = (): { state: string; error?: string; failureKind?: string } | undefined =>
      rt?.services.jobs.list({ limit: 10 }).jobs[0];
    await waitFor(() => job()?.state === 'done' || job()?.state === 'failed');
    expect(job()).toMatchObject({ state: 'failed', failureKind: 'pack' });
    expect(job()?.error).toBe('save-to "../ESCAPED" refused: resolves outside the library root');
    expect(filesUnder(path.join(dataDir, 'ESCAPED'))).toEqual([]);
    expect(filesUnder(path.join(dataDir, 'library'))).toEqual([]);
    // surfaced in triage, stored value untouched
    const triage = await rt!.app.inject({ method: 'GET', url: '/api/triage' });
    expect(triage.statusCode).toBe(200);
    expect(JSON.stringify(triage.json())).toContain('refused: resolves outside the library root');
    expect((await rt!.app.inject({ method: 'GET', url })).json()).toMatchObject({ favorite: { saveTo: '../ESCAPED' } });
  });

  it('round 2: a symlink inside the library pointing outside is refused at use time', async (): Promise<void> => {
    const { stub, url } = await favoriteFixture();
    const outside = path.join(dataDir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'library'), { recursive: true });
    fs.symlinkSync(outside, path.join(dataDir, 'library', 'link'));
    // lexically fine, so the API accepts it …
    expect((await rt!.app.inject({ method: 'PUT', url, payload: { saveTo: 'link/shelf' } })).statusCode).toBe(200);
    stub.chapters = [stubChapter(1), stubChapter(2)];
    await rt!.app.inject({ method: 'POST', url: `${url}/check` });
    const job = (): { state: string; error?: string } | undefined => rt?.services.jobs.list({ limit: 10 }).jobs[0];
    await waitFor(() => job()?.state === 'done' || job()?.state === 'failed');
    // … but the realpath clamp refuses it before any byte is written
    expect(job()?.state).toBe('failed');
    expect(job()?.error).toContain('through a symlink');
    expect(filesUnder(outside)).toEqual([]);
  });
});


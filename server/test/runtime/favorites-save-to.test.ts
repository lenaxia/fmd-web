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
});

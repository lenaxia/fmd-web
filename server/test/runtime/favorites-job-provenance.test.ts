/**
 * [correctness-sweep] Two favorites → job seams, end to end on the real
 * assembly (stub substrate, loopback fixture images — offline):
 *
 * 1. `RuntimeJobService.createDownload` dropped `input.mangaKey`, so an
 *    auto-download job never carried the favorites provenance key and
 *    its completion never wrote the favorite's own downloaded list (the
 *    §7.2 dual-write, store.completeChapter — FMD2 merges a finished or
 *    queued chapter into the favorite's list, uFavoritesManager.pas:1131).
 * 2. A Retry (job action or triage retry-all) replayed the failed job's
 *    stored payload, including the save-to that made it fail. Fixing the
 *    favorite's save-to had no effect on its failed chapters.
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
  dataDir = mkTmpDir('fav-job-provenance');
});

afterEach(async (): Promise<void> => {
  await rt?.dispose();
  rt = undefined;
  await site.stop();
  rmDir(dataDir);
});

type JobView = { id: string; state: string; error?: string; payload: Record<string, unknown> };

function jobs(): JobView[] {
  return (rt?.services.jobs.list({ limit: 20 }).jobs ?? []) as JobView[];
}

function job(id: string): JobView | undefined {
  return jobs().find((row) => row.id === id);
}

function settled(id: string): boolean {
  const state = job(id)?.state;
  return state === 'done' || state === 'failed';
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
}

/** Boot, create an auto-download favorite seeded with ch/1, return its id + url. */
async function favoriteFixture(): Promise<{ id: string; url: string }> {
  const created = await rt!.app.inject({
    method: 'POST',
    url: '/api/favorites',
    payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL, autoDownload: true },
  });
  expect(created.statusCode).toBe(201);
  const id = (created.json() as { favorite: { id: string } }).favorite.id;
  return { id, url: `/api/favorites/${encodeURIComponent(id)}` };
}

function favoriteList(id: string): string[] {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT downloaded_chapter_list AS list FROM favorite WHERE manga_key = ?').get(id) as
      | { list: string | null }
      | undefined;
    return (row?.list ?? '').split('\n').filter((line) => line !== '');
  } finally {
    db.close();
  }
}

describe('auto-download jobs carry the favorite provenance key', (): void => {
  it("the job payload names the favorite and its completion writes the favorite's own downloaded list", async (): Promise<void> => {
    // Slow images (1 s each): the job cannot finish before the list
    // edit below, which runs right after the check returns.
    await site.stop();
    site = new FixtureMangaSite({ minImageMs: 1000 });
    base = await site.start();
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const { id, url } = await favoriteFixture();

    stub.chapters = [stubChapter(1), stubChapter(2)];
    const check = await rt.app.inject({ method: 'POST', url: `${url}/check` });
    expect((check.json() as { queuedDownloads: number }).queuedDownloads).toBe(1);
    const [queued] = jobs();
    expect(queued?.payload['mangaKey']).toBe(id);

    // The enqueue-time merge put ch/2 in the list; take it out again
    // (as a list rewrite between enqueue and completion would) so only
    // the completion-side write can bring it back.
    const db = new Database(path.join(dataDir, 'app.db'));
    db.prepare('UPDATE favorite SET downloaded_chapter_list = ? WHERE manga_key = ?').run(`${stubChapter(1)}\n`, id);
    db.close();
    expect(favoriteList(id)).toEqual([stubChapter(1)]);
    expect(settled(queued!.id)).toBe(false);

    await waitFor(() => settled(queued!.id));
    expect(job(queued!.id)?.state).toBe('done');
    expect(favoriteList(id)).toEqual([stubChapter(1), stubChapter(2)]);
  });

  it('control: a manual download (no favorite key) leaves the favorite list alone', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const { id } = await favoriteFixture();
    const db = new Database(path.join(dataDir, 'app.db'));
    db.prepare('UPDATE favorite SET downloaded_chapter_list = ? WHERE manga_key = ?').run('', id);
    db.close();
    const created = await rt.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: { moduleId: STUB_MODULE_ID, mangaUrl: STUB_MANGA_URL, chapterLink: stubChapter(1) },
    });
    expect(created.statusCode).toBe(201);
    const jobId = (created.json() as { job: { id: string; payload: Record<string, unknown> } }).job.id;
    expect(job(jobId)?.payload['mangaKey']).toBeUndefined();
    await waitFor(() => settled(jobId));
    expect(job(jobId)?.state).toBe('done');
    expect(favoriteList(id)).toEqual([]);
  });
});

describe("Retry of a favorite's failed auto-download uses the favorite's CURRENT save-to", (): void => {
  /** A favorite with a stored escaping save-to (a pre-check row) whose ch/2 job failed on it. */
  async function failedOnBadSaveTo(): Promise<{ stub: BootGatedStub; id: string; url: string; failedId: string }> {
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const { id, url } = await favoriteFixture();
    const db = new Database(path.join(dataDir, 'app.db'));
    db.prepare('UPDATE favorite SET save_to = ? WHERE manga_key = ?').run('../ESCAPED', id);
    db.close();
    stub.chapters = [stubChapter(1), stubChapter(2)];
    await rt.app.inject({ method: 'POST', url: `${url}/check` });
    const failedId = jobs()[0]!.id;
    await waitFor(() => settled(failedId));
    expect(job(failedId)).toMatchObject({ state: 'failed', payload: { saveTo: '../ESCAPED' } });
    return { stub, id, url, failedId };
  }

  it('job action retry: the fixed save-to applies to the new attempt and the file lands there', async (): Promise<void> => {
    const { url, failedId } = await failedOnBadSaveTo();
    expect((await rt!.app.inject({ method: 'PUT', url, payload: { saveTo: 'Shelf/Fixed' } })).statusCode).toBe(200);

    const retried = await rt!.app.inject({
      method: 'POST',
      url: `/api/jobs/${failedId}/action`,
      payload: { type: 'retry' },
    });
    expect(retried.statusCode).toBe(200);
    const retryJob = (retried.json() as { job: { id: string; payload: Record<string, unknown> } }).job;
    expect(retryJob.id).not.toBe(failedId);
    expect(retryJob.payload['saveTo']).toBe('Shelf/Fixed');
    await waitFor(() => settled(retryJob.id));
    expect(job(retryJob.id)?.state).toBe('done');
    expect(filesUnder(path.join(dataDir, 'library', 'Shelf', 'Fixed'))).toHaveLength(1);
    expect(filesUnder(path.join(dataDir, 'ESCAPED'))).toEqual([]);
  });

  it('triage retry-all: a save-to reset to empty retries into the default library layout', async (): Promise<void> => {
    const { url, failedId } = await failedOnBadSaveTo();
    expect((await rt!.app.inject({ method: 'PUT', url, payload: { saveTo: '' } })).statusCode).toBe(200);
    const triage = await rt!.app.inject({ method: 'GET', url: '/api/triage' });
    const causes = JSON.stringify(triage.json());
    type Group = { cause: string; sites: Array<{ jobs: Array<{ id: string }> }> };
    const cause = (triage.json() as { groups: Group[] }).groups.find((group) =>
      group.sites.some((entry) => entry.jobs.some((row) => row.id === failedId)),
    )?.cause;
    expect(cause, causes).toBeDefined();

    const retried = await rt!.app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause } });
    expect(retried.statusCode).toBe(200);
    const [retryJob] = (retried.json() as { jobs: Array<{ id: string; payload: Record<string, unknown> }> }).jobs;
    expect(retryJob?.payload['saveTo']).toBeUndefined();
    await waitFor(() => settled(retryJob!.id));
    expect(job(retryJob!.id)?.state).toBe('done');
    expect(filesUnder(path.join(dataDir, 'library', 'Boot Gate Manga'))).toHaveLength(1);
  });

  it('a re-read save-to that escapes the library is still refused at use time (kind pack, nothing written)', async (): Promise<void> => {
    const { id, failedId } = await failedOnBadSaveTo();
    // a different stored bad value (pre-check row) — the retry takes it,
    // and the realpath clamp refuses it before any traffic
    const db = new Database(path.join(dataDir, 'app.db'));
    db.prepare('UPDATE favorite SET save_to = ? WHERE manga_key = ?').run('../OTHER', id);
    db.close();
    const retried = rt!.services.jobs.action(failedId, 'retry');
    expect(retried.payload['saveTo']).toBe('../OTHER');
    await waitFor(() => settled(retried.id));
    expect(job(retried.id)).toMatchObject({
      state: 'failed',
      error: 'save-to "../OTHER" refused: resolves outside the library root',
    });
    expect(rt!.services.jobs.get(retried.id)?.failureKind).toBe('pack');
    expect(filesUnder(path.join(dataDir, 'OTHER'))).toEqual([]);
    expect(filesUnder(path.join(dataDir, 'library'))).toEqual([]);
  });

  it('resume of a cancelled auto-download also takes the current save-to', async (): Promise<void> => {
    await site.stop();
    site = new FixtureMangaSite({ minImageMs: 1000 });
    base = await site.start();
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const { url } = await favoriteFixture();
    await rt.app.inject({ method: 'PUT', url, payload: { saveTo: 'Shelf/Old' } });
    stub.chapters = [stubChapter(1), stubChapter(2)];
    await rt.app.inject({ method: 'POST', url: `${url}/check` });
    const first = jobs()[0]!;
    expect(first.payload['saveTo']).toBe('Shelf/Old');
    await waitFor(() => job(first.id)?.state === 'running');
    expect(rt.services.jobs.action(first.id, 'pause').state).toBe('cancelled');

    await rt.app.inject({ method: 'PUT', url, payload: { saveTo: 'Shelf/New' } });
    const resumed = rt.services.jobs.action(first.id, 'resume');
    expect(resumed.id).not.toBe(first.id);
    expect(resumed.payload['saveTo']).toBe('Shelf/New');
    await waitFor(() => settled(resumed.id));
    expect(job(resumed.id)?.state).toBe('done');
    expect(filesUnder(path.join(dataDir, 'library', 'Shelf', 'New'))).toHaveLength(1);
  });

  it('control: redownload of a done auto-download keeps the save-to it was written under', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const { url } = await favoriteFixture();
    await rt.app.inject({ method: 'PUT', url, payload: { saveTo: 'Shelf/Written' } });
    stub.chapters = [stubChapter(1), stubChapter(2)];
    await rt.app.inject({ method: 'POST', url: `${url}/check` });
    const done = jobs()[0]!;
    await waitFor(() => settled(done.id));
    expect(job(done.id)?.state).toBe('done');

    await rt.app.inject({ method: 'PUT', url, payload: { saveTo: 'Shelf/Elsewhere' } });
    const again = rt.services.jobs.action(done.id, 'redownload');
    expect(again.payload['saveTo']).toBe('Shelf/Written');
    await waitFor(() => settled(again.id));
    expect(filesUnder(path.join(dataDir, 'library', 'Shelf', 'Elsewhere'))).toEqual([]);
  });

  it('control: a job without a favorite key keeps its own save-to on retry', async (): Promise<void> => {
    const stub = new BootGatedStub(() => base, { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const { url } = await favoriteFixture();
    await rt.app.inject({ method: 'PUT', url, payload: { saveTo: 'Shelf/Favorite' } });
    // a manual download of the same series whose own save-to fails it (the
    // service seam — HTTP would refuse the value up front)
    const manual = rt.services.jobs.createDownload({
      moduleId: STUB_MODULE_ID,
      mangaUrl: STUB_MANGA_URL,
      chapterLink: stubChapter(1),
      saveTo: '../MANUAL',
    }).job;
    await waitFor(() => settled(manual.id));
    expect(job(manual.id)?.state).toBe('failed');
    const retried = rt.services.jobs.action(manual.id, 'retry');
    expect(retried.payload['saveTo']).toBe('../MANUAL');
    expect(retried.payload['mangaKey']).toBeUndefined();
  });
});

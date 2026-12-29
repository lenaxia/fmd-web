/**
 * Story 49 (design note item 12 A, option 4 — release-0.6.0.audit #5):
 * `GET /api/favorites` keeps `newChapterCount` (the LAST check's new
 * chapters) and gains `unseenCount` — the favorite's unacknowledged Inbox
 * arrivals. The audit's repro: after Inbox "Caught up" the UI badge
 * cleared but the API still said `newChapterCount: 2`; `unseenCount` is
 * the count Seen / Caught up clear.
 *
 * The real assembly (queue, favorites engine, inbox) on the offline
 * boot-gated stub substrate.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BootGatedStub, STUB_MANGA_URL, STUB_MODULE_ID, bootStubRuntime, stubChapter, type StubRuntime } from './boot-gated-stub.js';
import { FavoriteSchema, type FavoriteT } from '../../src/api/schemas.js';

const dirs: string[] = [];
const runtimes: StubRuntime[] = [];

afterEach(async (): Promise<void> => {
  for (const rt of runtimes.splice(0)) {
    await rt.dispose();
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function boot(stub: BootGatedStub): Promise<StubRuntime> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-unseen-count-'));
  dirs.push(dataDir);
  const rt = await bootStubRuntime(dataDir, stub);
  runtimes.push(rt);
  await rt.bootstrap.run();
  return rt;
}

async function listed(rt: StubRuntime, id: string): Promise<FavoriteT> {
  const res = await rt.app.inject({ method: 'GET', url: '/api/favorites' });
  expect(res.statusCode).toBe(200);
  const favorite = (res.json() as { favorites: FavoriteT[] }).favorites.find((f): boolean => f.id === id);
  expect(favorite).toBeDefined();
  return FavoriteSchema.parse(favorite);
}

describe('favorites unseenCount (additive, story 49)', (): void => {
  it('counts unseen inbox arrivals: Seen decrements it, Caught up zeroes it, newChapterCount stays the last check', async (): Promise<void> => {
    const stub = new BootGatedStub((): string => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub);
    const created = await rt.app.inject({
      method: 'POST',
      url: '/api/favorites',
      payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { favorite: FavoriteT }).favorite.id;
    expect((created.json() as { favorite: FavoriteT }).favorite.unseenCount).toBe(0);

    stub.chapters = [stubChapter(1), stubChapter(2), stubChapter(3)];
    const check = await rt.app.inject({ method: 'POST', url: `/api/favorites/${encodeURIComponent(id)}/check` });
    expect(check.statusCode).toBe(200);
    const checked = (check.json() as { favorite: FavoriteT }).favorite;
    expect(checked.newChapterCount).toBe(2);
    expect(checked.unseenCount).toBe(2);
    expect(await listed(rt, id)).toMatchObject({ newChapterCount: 2, unseenCount: 2 });

    const inbox = (await rt.app.inject({ method: 'GET', url: '/api/inbox?view=new' })).json() as {
      entries: { chapterKey: string; mangaKey: string }[];
    };
    expect(inbox.entries.map((e): string => e.mangaKey)).toEqual([id, id]);
    const ack = await rt.app.inject({
      method: 'POST',
      url: '/api/inbox/ack',
      payload: { chapterKeys: [inbox.entries[0]?.chapterKey] },
    });
    expect(ack.statusCode).toBe(200);
    expect(await listed(rt, id)).toMatchObject({ newChapterCount: 2, unseenCount: 1 });

    const caughtUp = await rt.app.inject({ method: 'POST', url: '/api/inbox/caught-up' });
    expect(caughtUp.statusCode).toBe(200);
    // The audit repro: the last check's count is unchanged, the unseen count is 0.
    expect(await listed(rt, id)).toMatchObject({ newChapterCount: 2, unseenCount: 0 });
    const single = (await rt.app.inject({ method: 'GET', url: `/api/favorites/${encodeURIComponent(id)}` })).json() as {
      favorite: FavoriteT;
    };
    expect(single.favorite.unseenCount).toBe(0);
  });
});

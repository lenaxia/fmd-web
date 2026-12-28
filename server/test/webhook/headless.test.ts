// @vitest-environment node
/**
 * [headless-events] story 23 — failures and new chapters reach the
 * operator without the UI. Pinned over the PRODUCTION wiring shape
 * (runtime/assembly.ts, miniaturized):
 *
 * - a terminal download failure — through the REAL download lane, the
 *   LaneRunner and the PublishingJobQueue failure seam — writes exactly
 *   ONE structured `job_failed` log line with its cause, and the site's
 *   failures coalesce into ONE `job.failed` webhook per window (never
 *   one per chapter), with the same payload as a WS `notice` frame;
 * - a favorites check finding N new chapters emits ONE `chapter.new`
 *   webhook listing all N (plus its WS frame); a re-check finds nothing
 *   and emits nothing;
 * - the per-event toggles mute the webhook classes independently; the
 *   WS stream is the app's own feed and is not toggle-gated.
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  CHAPTER_NEW_LIST_CAP,
  JOB_FAILED_SAMPLE_CAP,
  WsServerMessageSchema,
  type ChapterNewData,
  JobFailedDataSchema,
  type JobFailedData,
  type WebhookEnvelope,
  type WsServerMessageT,
} from '@fmd/contract';
import { WsHub, type HubSocket } from '../../src/api/ws/hub.js';
import { ActiveDownloadRegistry, PublishingJobQueue, startDownloadLane } from '../../src/runtime/download-lane.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { FavoritesEngine, type FavoriteDownloadQueue } from '../../src/jobs/favorites/engine.js';
import { SqliteInboxService } from '../../src/runtime/inbox.js';
import type { NormalizedInfo } from '../../src/api/services.js';
import type { EngineDownloadOptions, ModuleDownloadHooks } from '../../src/engine/facade.js';
import type { QueueJob } from '../../src/jobs/queue/queue.js';
import { WebhookNotifier, type WebhookPostFn } from '../../src/webhook/delivery.js';
import type { ScheduleFlush } from '../../src/webhook/digest.js';
import { HeadlessNotices, JOB_FAILED_LOG_EVENT } from '../../src/webhook/headless.js';
import { DEFAULT_WEBHOOK_EVENT_TOGGLES, type WebhookSettingsT } from '../../src/api/schemas.js';
import { createCaptureLogger } from '../../src/observability/structured-log.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

const SITE_A = 'a'.repeat(32);
const SITE_B = 'b'.repeat(32);
const HOOK_URL = 'http://receiver.example/hook';

const dirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  for (const dir of dirs.splice(0)) rmDir(dir);
});

/** Counting fake transport: records every envelope. */
class RecordingPost {
  public readonly bodies: string[] = [];

  public readonly post: WebhookPostFn = async (_url, body): Promise<{ status: number }> => {
    this.bodies.push(body);
    return { status: 200 };
  };

  public events<D>(cls: string): WebhookEnvelope<D>[] {
    return this.bodies
      .map((body): WebhookEnvelope<D> => JSON.parse(body) as WebhookEnvelope<D>)
      .filter((env): boolean => env.event === cls);
  }
}

/** A live WS subscriber over a fake socket (parses every frame). */
function subscribe(hub: WsHub): WsServerMessageT[] {
  const frames: WsServerMessageT[] = [];
  const socket: HubSocket = {
    send: (data: string): void => {
      frames.push(WsServerMessageSchema.parse(JSON.parse(data)));
    },
    close: (): void => undefined,
    bufferedAmount: 0,
  };
  const sub = hub.connect(socket);
  hub.onMessage(sub, JSON.stringify({ type: 'hello' }));
  return frames;
}

function notices(frames: readonly WsServerMessageT[], event: string): unknown[] {
  return frames.flatMap((frame) => (frame.type === 'notice' && frame.notice.event === event ? [frame.notice.data] : []));
}

function settle(): Promise<void> {
  return new Promise((resolve): void => {
    setImmediate(resolve);
  });
}

async function until(predicate: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve): void => {
      setTimeout(resolve, 20);
    });
  }
  await settle();
}

interface Rig {
  readonly hub: WsHub;
  readonly frames: WsServerMessageT[];
  readonly post: RecordingPost;
  readonly notices: HeadlessNotices;
  readonly capture: ReturnType<typeof createCaptureLogger>['capture'];
  /** Fire every armed job.failed window (the 15-min timer, manually). */
  closeWindows(): void;
  armed(): number;
}

/** Notifier + hub + HeadlessNotices exactly as the assembly binds them. */
function openRig(webhook: Partial<WebhookSettingsT['events']> = {}): Rig {
  const settings: WebhookSettingsT = {
    url: HOOK_URL,
    secret: 's3cret',
    events: { ...DEFAULT_WEBHOOK_EVENT_TOGGLES, ...webhook },
  };
  const post = new RecordingPost();
  const notifier = new WebhookNotifier({ settings: () => settings, post: post.post, backoffMs: () => 0 });
  const hub = new WsHub({ tickIntervalMs: 0 });
  cleanups.push(() => hub.close());
  const frames = subscribe(hub);
  const { logger, capture } = createCaptureLogger();
  const armedWindows = new Set<() => void>();
  const schedule: ScheduleFlush = (fire) => {
    armedWindows.add(fire);
    return { cancel: (): void => void armedWindows.delete(fire) };
  };
  const headless = new HeadlessNotices({
    emit: (event, data): void => notifier.emit(event, data),
    publish: (notice): void => void hub.publishNotice(notice),
    log: (moduleId, message, fields): void => logger.forModule(moduleId).warn(message, fields),
    siteName: (moduleId) => (moduleId === SITE_A ? 'Site A' : undefined),
    schedule,
  });
  cleanups.push(() => headless.dispose());
  return {
    hub,
    frames,
    post,
    notices: headless,
    capture,
    closeWindows: (): void => {
      for (const fire of [...armedWindows]) fire();
    },
    armed: (): number => armedWindows.size,
  };
}

/** The real download lane over a SQLite queue whose failures feed the rig. */
function openLane(rig: Rig, createHooks: () => Promise<ModuleDownloadHooks>): { queue: PublishingJobQueue; stop(): Promise<void> } {
  const dir = mkTmpDir('headless-lane');
  dirs.push(dir);
  const harness = openHarness(dir);
  const queue = new PublishingJobQueue(
    harness.queue,
    () => undefined,
    () => undefined,
    (job: QueueJob): void => rig.notices.jobFailed(job),
  );
  const db = new Database(path.join(dir, 'lib.db'));
  const lane = startDownloadLane(queue, {
    wsHub: rig.hub,
    library: new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') }),
    dataDir: dir,
    engine: { modules: (): readonly unknown[] => [] } as unknown as EngineDownloadOptions,
    createHooks: (_moduleId: string, _options: EngineDownloadOptions) => createHooks(),
    active: new ActiveDownloadRegistry(),
    log: (): void => undefined,
  });
  const stop = async (): Promise<void> => {
    await lane.stop();
    db.close();
    harness.queue.close();
  };
  return { queue, stop };
}

function enqueue(queue: PublishingJobQueue, moduleId: string, n: number): string {
  return queue.enqueue({
    type: 'download',
    moduleId,
    mangaUrl: `https://${moduleId.slice(0, 1)}.example/manga/x`,
    mangaTitle: 'Failing Series',
    chapterLink: `https://${moduleId.slice(0, 1)}.example/manga/x/ch-${String(n)}`,
    chapterName: `Chapter ${String(n)}`,
  }).job.id;
}

describe('job.failed — terminal download failures (real lane → log + coalesced webhook + WS)', () => {
  it('a failed download emits ONE structured log line with its cause and ONE job.failed webhook', async () => {
    const rig = openRig();
    const lane = openLane(rig, () => Promise.reject(new Error('module session failed: HTTP 503')));
    cleanups.push(() => lane.stop());

    const jobId = enqueue(lane.queue, SITE_A, 1);
    await until(() => lane.queue.get(jobId)?.state === 'failed');

    const lines = rig.capture.byEvent(JOB_FAILED_LOG_EVENT);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'warn',
      module: SITE_A,
      jobId,
      failureKind: 'net',
      cause: 'module session failed: HTTP 503',
      chapterLink: 'https://a.example/manga/x/ch-1',
    });
    // Coalesced: nothing goes out until the site's window closes.
    expect(rig.post.events('job.failed')).toHaveLength(0);
    expect(rig.armed()).toBe(1);

    rig.closeWindows();
    await until(() => rig.post.events('job.failed').length === 1);
    const [envelope] = rig.post.events<JobFailedData>('job.failed');
    expect(envelope?.data).toMatchObject({
      moduleId: SITE_A,
      siteName: 'Site A',
      failureCount: 1,
      failureKinds: { net: 1 },
      affectedSeriesCount: 1,
      firstError: 'module session failed: HTTP 503',
      lastError: 'module session failed: HTTP 503',
    });
    expect(envelope?.data.sample.map((s) => s.jobId)).toEqual([jobId]);
    // WS counterpart: the same payload, once.
    expect(notices(rig.frames, 'job.failed')).toEqual([envelope?.data]);
  });

  it('N failures on one site inside a window → N log lines, ONE job.failed (never one per chapter)', async () => {
    const rig = openRig();
    const lane = openLane(rig, () => Promise.reject(new Error('connection refused')));
    cleanups.push(() => lane.stop());

    const ids = [1, 2, 3, 4, 5, 6, 7].map((n) => enqueue(lane.queue, SITE_A, n));
    const other = enqueue(lane.queue, SITE_B, 1);
    await until(() => [...ids, other].every((id) => lane.queue.get(id)?.state === 'failed'));

    expect(rig.capture.byEvent(JOB_FAILED_LOG_EVENT)).toHaveLength(8);
    rig.closeWindows();
    await until(() => rig.post.events('job.failed').length === 2);
    const bySite = new Map(rig.post.events<JobFailedData>('job.failed').map((env) => [env.data.moduleId, env.data]));
    expect(bySite.get(SITE_A)?.failureCount).toBe(7);
    expect(bySite.get(SITE_A)?.sample).toHaveLength(JOB_FAILED_SAMPLE_CAP);
    expect(bySite.get(SITE_B)?.failureCount).toBe(1);
    expect(notices(rig.frames, 'job.failed')).toHaveLength(2);

    // A failure after the close opens a FRESH window (next notice).
    const late = enqueue(lane.queue, SITE_A, 99);
    await until(() => lane.queue.get(late)?.state === 'failed');
    expect(rig.armed()).toBe(1);
    rig.closeWindows();
    await until(() => rig.post.events('job.failed').length === 3);
  });

  it('the typed failureCause rides the job_failed log line, each sample and the per-cause counts (integration of #7 × #10)', async () => {
    // Old behaviour: the log line and the payload carried only the coarse
    // failureKind (`net` for all three below), so a webhook receiver could
    // not tell our own outbound-policy refusal from a site outage.
    const rig = openRig();
    const causes: Array<'policy' | 'network'> = ['policy', 'policy', 'network'];
    const lane = openLane(rig, async () => {
      const cause = causes.shift() ?? 'network';
      return {
        getPageNumber: async (): Promise<boolean> => false,
        getImageURL: async (): Promise<boolean> => false,
        dispose: async (): Promise<void> => undefined,
        lastFailureCause: () => cause,
      } as ModuleDownloadHooks;
    });
    cleanups.push(() => lane.stop());

    const ids = [1, 2, 3].map((n) => enqueue(lane.queue, SITE_A, n));
    await until(() => ids.every((id) => lane.queue.get(id)?.state === 'failed'));
    const byJob = new Map(ids.map((id) => [id, lane.queue.get(id)?.failureCause]));
    expect([...byJob.values()].sort()).toEqual(['network', 'policy', 'policy']);

    const lines = rig.capture.byEvent(JOB_FAILED_LOG_EVENT);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line['failureCause']).toBe(byJob.get(String(line['jobId'])));
    }

    rig.closeWindows();
    await until(() => rig.post.events('job.failed').length === 1);
    const [envelope] = rig.post.events<JobFailedData>('job.failed');
    expect(envelope?.data.failureCauses).toEqual({ policy: 2, network: 1 });
    for (const sample of envelope?.data.sample ?? []) {
      expect(sample.failureCause).toBe(byJob.get(sample.jobId));
    }
    expect(JobFailedDataSchema.parse(envelope?.data)).toEqual(envelope?.data);
    expect(notices(rig.frames, 'job.failed')).toEqual([envelope?.data]);
  });

  it('a failed row without a recorded cause: no failureCause field, no per-cause count', async () => {
    const rig = openRig();
    const dir = mkTmpDir('headless-nocause');
    dirs.push(dir);
    const harness = openHarness(dir);
    const queue = new PublishingJobQueue(harness.queue, () => undefined, () => undefined, (job) => rig.notices.jobFailed(job));
    const c = queue.enqueue({ type: 'download', moduleId: SITE_A, mangaUrl: 'https://a.example/m', chapterLink: 'https://a.example/m/4' }).job.id;
    queue.claim('download');
    queue.transition(c, 'failed', { failureKind: 'worker_stalled', error: 'stalled' });
    const [line] = rig.capture.byEvent(JOB_FAILED_LOG_EVENT);
    expect(line).toBeDefined();
    expect(line).not.toHaveProperty('failureCause');
    rig.closeWindows();
    await until(() => rig.post.events('job.failed').length === 1);
    const [envelope] = rig.post.events<JobFailedData>('job.failed');
    expect(envelope?.data.failureCauses).toEqual({});
    expect(envelope?.data.sample[0]).not.toHaveProperty('failureCause');
    expect(JobFailedDataSchema.parse(envelope?.data)).toEqual(envelope?.data);
    harness.queue.close();
  });

  it('the queue seam fires only on transitions that land failed (cancel/done are not failures)', () => {
    const dir = mkTmpDir('headless-queue');
    dirs.push(dir);
    const harness = openHarness(dir);
    const seen: string[] = [];
    const queue = new PublishingJobQueue(harness.queue, () => undefined, () => undefined, (job) => void seen.push(job.id));
    const a = queue.enqueue({ type: 'download', moduleId: SITE_A, mangaUrl: 'https://a.example/m', chapterLink: 'https://a.example/m/2' }).job.id;
    const b = queue.enqueue({ type: 'download', moduleId: SITE_A, mangaUrl: 'https://a.example/m', chapterLink: 'https://a.example/m/3' }).job.id;
    const c = queue.enqueue({ type: 'download', moduleId: SITE_A, mangaUrl: 'https://a.example/m', chapterLink: 'https://a.example/m/4' }).job.id;
    queue.cancel(a);
    queue.claim('download');
    queue.transition(b, 'done');
    queue.claim('download');
    queue.transition(c, 'failed', { failureKind: 'worker_stalled', error: 'stalled' });
    expect(seen).toEqual([c]);
    harness.queue.close();
  });
});

/** Live site: chapters 1..total; chapter 1 already downloaded. */
class ScriptedInfo {
  public total = 4;

  async getInfo(_moduleId: string, url: string): Promise<NormalizedInfo> {
    const chapterLinks = Array.from({ length: this.total }, (_v, i) => `https://a.example/ch/${String(i + 1)}`);
    return {
      title: 'Live Series',
      altTitles: '',
      authors: '',
      artists: '',
      genres: '',
      status: 'Ongoing',
      summary: '',
      coverLink: '',
      url,
      link: url,
      chapterLinks,
      chapterNames: chapterLinks.map((_link, i) => `Chapter ${String(i + 1)}`),
      numChapter: chapterLinks.length,
    };
  }
}

const NO_DOWNLOADS: FavoriteDownloadQueue = { createDownload: () => ({ jobId: '' }) };

/** FavoritesEngine with the inbox seam bound like the assembly binds it. */
function openFavorites(rig: Rig): { engine: FavoritesEngine; info: ScriptedInfo; mangaKey: string; inbox: SqliteInboxService } {
  const dir = mkTmpDir('headless-favs');
  dirs.push(dir);
  const db = new Database(path.join(dir, 'app.db'));
  cleanups.push(() => void db.close());
  const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
  const inbox = new SqliteInboxService(db);
  const info = new ScriptedInfo();
  const engine = new FavoritesEngine({
    store,
    info,
    downloads: NO_DOWNLOADS,
    inbox: {
      recordNewChapters: (favorite, chapters, at): void => {
        inbox.record({
          moduleId: favorite.moduleId,
          mangaKey: favorite.mangaKey,
          mangaUrl: favorite.url,
          ...(favorite.title !== undefined ? { mangaTitle: favorite.title } : {}),
          chapters,
          at,
        });
        rig.notices.chaptersFound({
          moduleId: favorite.moduleId,
          mangaKey: favorite.mangaKey,
          mangaUrl: favorite.url,
          ...(favorite.title !== undefined ? { mangaTitle: favorite.title } : {}),
          chapters,
          at,
        });
      },
    },
  });
  const row = engine.createFavorite({ moduleId: SITE_A, url: 'https://a.example/manga/live', title: 'Live Series' });
  store.upsertFavorite({ ...row, downloadedChapterList: 'https://a.example/ch/1' });
  return { engine, info, mangaKey: row.mangaKey, inbox };
}

describe('chapter.new — one per favorites check, listing every new chapter', () => {
  it('a check finding N new chapters emits ONE chapter.new listing all N (+ its WS frame)', async () => {
    const rig = openRig();
    const fav = openFavorites(rig);

    const result = await fav.engine.checkFavorite(fav.mangaKey);
    expect(result.newChapters).toHaveLength(3);
    await until(() => rig.post.events('chapter.new').length === 1);
    const envelopes = rig.post.events<ChapterNewData>('chapter.new');
    expect(envelopes).toHaveLength(1);
    const data = envelopes[0]?.data;
    expect(data).toMatchObject({
      moduleId: SITE_A,
      siteName: 'Site A',
      mangaKey: fav.mangaKey,
      mangaTitle: 'Live Series',
      chapterCount: 3,
    });
    expect(data?.chapters.map((c) => c.link)).toEqual([
      'https://a.example/ch/2',
      'https://a.example/ch/3',
      'https://a.example/ch/4',
    ]);
    // The listed chapterKeys are the inbox's own seen identities.
    const inboxKeys = fav.inbox.list('new').entries.map((e) => e.chapterKey).sort();
    expect(data?.chapters.map((c) => c.chapterKey).sort()).toEqual(inboxKeys);
    expect(notices(rig.frames, 'chapter.new')).toEqual([data]);

    // Re-check: nothing new → nothing emitted (announced once).
    await fav.engine.checkFavorite(fav.mangaKey);
    await settle();
    expect(rig.post.events('chapter.new')).toHaveLength(1);
    expect(notices(rig.frames, 'chapter.new')).toHaveLength(1);

    // One more chapter appears → the next check announces just that one.
    fav.info.total = 5;
    await fav.engine.checkFavorite(fav.mangaKey);
    await until(() => rig.post.events('chapter.new').length === 2);
    const second = rig.post.events<ChapterNewData>('chapter.new')[1]?.data;
    expect(second?.chapterCount).toBe(1);
    expect(second?.chapters.map((c) => c.link)).toEqual(['https://a.example/ch/5']);
  });

  it('the chapter list is capped; chapterCount stays exact', async () => {
    const rig = openRig();
    rig.notices.chaptersFound({
      moduleId: SITE_B,
      mangaKey: 'k',
      mangaUrl: 'https://b.example/m',
      chapters: Array.from({ length: CHAPTER_NEW_LIST_CAP + 20 }, (_v, i) => ({ link: `https://b.example/c/${String(i)}`, name: '' })),
      at: 5_000,
    });
    await until(() => rig.post.events('chapter.new').length === 1);
    const data = rig.post.events<ChapterNewData>('chapter.new')[0]?.data;
    expect(data?.chapterCount).toBe(CHAPTER_NEW_LIST_CAP + 20);
    expect(data?.chapters).toHaveLength(CHAPTER_NEW_LIST_CAP);
    expect(data).not.toHaveProperty('siteName');
    expect(data?.detectedAt).toBe(new Date(5_000).toISOString());
  });
});

describe('per-event toggles', () => {
  it('chapterNew=false / jobFailed=false mute the webhook classes; the WS notices still flow', async () => {
    const rig = openRig({ chapterNew: false, jobFailed: false });
    const fav = openFavorites(rig);
    const lane = openLane(rig, () => Promise.reject(new Error('HTTP 500')));
    cleanups.push(() => lane.stop());

    await fav.engine.checkFavorite(fav.mangaKey);
    const id = enqueue(lane.queue, SITE_A, 1);
    await until(() => lane.queue.get(id)?.state === 'failed');
    rig.closeWindows();
    await settle();
    await settle();

    expect(rig.post.bodies).toHaveLength(0);
    expect(notices(rig.frames, 'chapter.new')).toHaveLength(1);
    expect(notices(rig.frames, 'job.failed')).toHaveLength(1);
    // The structured log line is never toggle-gated.
    expect(rig.capture.byEvent(JOB_FAILED_LOG_EVENT)).toHaveLength(1);
  });

  it('each toggle is independent (chapterNew off, jobFailed on)', async () => {
    const rig = openRig({ chapterNew: false });
    const fav = openFavorites(rig);
    await fav.engine.checkFavorite(fav.mangaKey);
    const lane = openLane(rig, () => Promise.reject(new Error('HTTP 500')));
    cleanups.push(() => lane.stop());
    const id = enqueue(lane.queue, SITE_A, 1);
    await until(() => lane.queue.get(id)?.state === 'failed');
    rig.closeWindows();
    await until(() => rig.post.events('job.failed').length === 1);
    expect(rig.post.events('chapter.new')).toHaveLength(0);
  });
});

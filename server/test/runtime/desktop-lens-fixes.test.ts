// @vitest-environment node
/**
 * Lens desktop dry run (main c672d1f), server half of:
 *
 * - L-02 (P1): a failed favorite check was invisible — the manual check
 *   answered 502 / `failed: 1`, the scheduled check only logged, and
 *   neither the favorite row nor Attention said anything. Pinned: the
 *   failure (when, typed cause, text) is stored on the row by the ONE
 *   check path every caller uses (FavoritesEngine.checkFavorite — the
 *   scheduler sweep, check-now and the batch), rides the favorite wire
 *   as `lastCheckFailure`, lists in the triage snapshot's
 *   `checkFailures`, and the next successful check clears it.
 * - L-03 (P2): Pause → Resume and Retry left the superseded row listed
 *   (with a live Resume/Retry) beside its successor. Pinned: the jobs
 *   list shows one row per chapter — the newest attempt.
 * - L-05 (P2): a dead proxy was blamed on the sites and webhooks through
 *   it were dropped. Pinned: triage files proxy failures under their own
 *   `proxy` group (never site_dead), and a webhook whose every attempt
 *   failed on the proxy is parked and redelivered, not dropped.
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { ApiError, type NormalizedInfo } from '@fmd/contract';
import { FavoritesEngine } from '../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { SqliteFavoritesService } from '../../src/runtime/favorites-service.js';
import { TriageService, classifyFailedJob } from '../../src/runtime/triage.js';
import { RuntimeJobService } from '../../src/runtime/download-lane.js';
import type { ArtifactDeleteOutcome, JobService } from '../../src/api/services.js';
import type { SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import { WEBHOOK_PARKED_SETTING, WebhookNotifier, settingsParkedStore, type WebhookPostFn } from '../../src/webhook/delivery.js';
import type { WebhookSettingsT } from '../../src/api/schemas.js';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

const MODULE = 'a1b2c3d4e5f6a7b8a1b2c3d4e5f6a7b8';
const URL_A = 'https://site.example/manga/a';
const PROXY_TEXT = 'proxy unreachable (HTTP 127.0.0.1:3522): connect ECONNREFUSED 127.0.0.1:3522';

function info(links: string[]): NormalizedInfo {
  return {
    title: 'Series A',
    altTitles: '',
    authors: '',
    artists: '',
    genres: '',
    status: 'Ongoing',
    summary: '',
    coverLink: '',
    url: URL_A,
    link: URL_A,
    chapterLinks: links,
    chapterNames: links.map((_, i) => `Chapter ${String(i + 1)}`),
    numChapter: links.length,
  };
}

/** The info port as the engine thread rehydrates a GetInfo failure. */
class SwitchableInfo {
  public down = false;
  async getInfo(): Promise<NormalizedInfo> {
    if (this.down) {
      throw new ApiError(502, 'upstream_error', `GetInfo returned net_problem for ${URL_A} (${PROXY_TEXT})`, { cause: 'proxy' });
    }
    return info([`${URL_A}/1`, `${URL_A}/2`]);
  }
}

const NO_JOBS: Pick<JobService, 'list' | 'action'> = {
  list: () => ({ jobs: [] }),
  action: () => {
    throw new Error('no jobs');
  },
};

describe('L-02: failed favorite checks are recorded and surfaced', (): void => {
  let dir = '';
  let db: Database.Database;
  let now = 1_767_000_000_000;

  beforeEach((): void => {
    dir = mkTmpDir('check-failure');
    db = new Database(path.join(dir, 'app.db'));
  });
  afterEach((): void => {
    db.close();
    rmDir(dir);
  });

  function open(): { service: SqliteFavoritesService; engine: FavoritesEngine; store: SqliteLibraryStore; info: SwitchableInfo; triage: TriageService } {
    const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    const infoPort = new SwitchableInfo();
    const engine = new FavoritesEngine({
      store,
      info: infoPort,
      downloads: { createDownload: (): { jobId: string } => ({ jobId: '1' }) },
      now: (): number => now,
    });
    const service = new SqliteFavoritesService(engine);
    const triage = new TriageService({
      jobs: NO_JOBS,
      favorites: () => service.list(),
      moduleName: (): string => 'MangaKakalot',
    });
    return { service, engine, store, info: infoPort, triage };
  }

  it('check-now failing: the row, the wire and Attention all carry the cause; a good check clears it', async (): Promise<void> => {
    const h = open();
    const created = await h.service.create({ moduleId: MODULE, url: URL_A, title: 'Series A' });
    expect(created.lastCheckFailure).toBeUndefined();

    h.info.down = true;
    now += 60_000;
    await expect(h.service.checkNow(created.id)).rejects.toMatchObject({ code: 'upstream_error' });
    const failed = h.service.get(created.id);
    expect(failed?.lastCheckFailure).toEqual({
      at: new Date(now).toISOString(),
      cause: 'proxy',
      message: `GetInfo returned net_problem for ${URL_A} (${PROXY_TEXT})`,
    });
    // lastCheck stays the last SUCCESSFUL check
    expect(failed?.lastCheck).toBe(created.lastCheck);
    const snapshot = h.triage.snapshot();
    expect(snapshot.checkFailures).toEqual([
      {
        favoriteId: created.id,
        title: 'Series A',
        moduleId: MODULE,
        siteName: 'MangaKakalot',
        failedAt: new Date(now).toISOString(),
        cause: 'proxy',
        error: `GetInfo returned net_problem for ${URL_A} (${PROXY_TEXT})`,
        lastCheck: created.lastCheck,
      },
    ]);

    h.info.down = false;
    await h.service.checkNow(created.id);
    expect(h.service.get(created.id)?.lastCheckFailure).toBeUndefined();
    expect(h.triage.snapshot().checkFailures).toEqual([]);
  });

  it('the batch check (manual "Check for new chapters") reports the failure on its result row', async (): Promise<void> => {
    const h = open();
    const created = await h.service.create({ moduleId: MODULE, url: URL_A, title: 'Series A' });
    h.info.down = true;
    const batch = await h.service.checkBatch('all');
    expect(batch).toMatchObject({ checked: 0, failed: 1 });
    expect(batch.results[0]).toMatchObject({ status: 'failed', favorite: { id: created.id, lastCheckFailure: { cause: 'proxy' } } });
  });

  it('the scheduler path (engine.checkFavorite — what every sweep calls) records it too; the row survives a reopen', async (): Promise<void> => {
    const h = open();
    const created = await h.service.create({ moduleId: MODULE, url: URL_A, title: 'Series A' });
    h.info.down = true;
    await expect(h.engine.checkFavorite(created.id)).rejects.toThrow(/proxy unreachable/);
    const reopened = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    expect(reopened.getFavorite(created.id)?.checkFailure).toMatchObject({ cause: 'proxy', at: now });
    // a whole-row user edit neither clears nor fakes it
    await h.service.update(created.id, { title: 'Renamed' });
    expect(h.service.get(created.id)?.lastCheckFailure?.cause).toBe('proxy');
  });
});

describe('L-03: one row per chapter in the jobs list', (): void => {
  const INPUT = { moduleId: 'a'.repeat(32), mangaUrl: 'https://example.invalid/manga/x', chapterLink: '/manga/x/ch-1' };
  let dir = '';
  let queue: SqliteJobQueue;
  let service: RuntimeJobService;

  beforeEach((): void => {
    dir = mkTmpDir('one-row');
    ({ queue } = openHarness(dir));
    service = new RuntimeJobService(
      queue,
      (): boolean => false,
      (): ArtifactDeleteOutcome => ({ deleted: false, reason: 'not_in_library' }),
      (): boolean => false,
    );
  });
  afterEach((): void => {
    queue.close();
    rmDir(dir);
  });

  const listedIds = (states?: Parameters<RuntimeJobService['list']>[0]['states']): string[] =>
    service.list({ limit: 50, ...(states !== undefined ? { states } : {}) }).jobs.map((job) => job.id);

  it('pause → resume: only the resumed attempt is listed (no ghost "stopped" row with a Resume)', (): void => {
    const { job } = service.createDownload(INPUT, 'k1');
    queue.transition(job.id, 'running'); // a running download: Pause = resume-able stop
    service.action(job.id, 'pause');
    const resumed = service.action(job.id, 'resume');
    expect(resumed.id).not.toBe(job.id);
    expect(listedIds()).toEqual([resumed.id]);
    // the old row still exists (history) — it is only not listed
    expect(service.get(job.id)?.state).toBe('cancelled');
  });

  it('retry: the failed filter shows ONE failed row per chapter after a retry that failed again', (): void => {
    const { job } = service.createDownload(INPUT, 'k2');
    queue.transition(job.id, 'running');
    queue.transition(job.id, 'failed', { failureKind: 'net', error: 'x' });
    const retried = service.action(job.id, 'retry');
    queue.transition(retried.id, 'running');
    queue.transition(retried.id, 'failed', { failureKind: 'net', error: 'y' });
    expect(listedIds(['failed'])).toEqual([retried.id]);
    // another chapter is untouched
    const other = service.createDownload({ ...INPUT, chapterLink: '/manga/x/ch-2' }).job;
    expect(listedIds().sort()).toEqual([retried.id, other.id].sort());
  });
});

describe('L-05: a dead proxy is the proxy\'s, not the sites\'', (): void => {
  it('triage files a proxy failure under `proxy`, even with the site recorded unreachable', (): void => {
    for (const availability of ['unknown', 'unreachable'] as const) {
      expect(
        classifyFailedJob({
          failureKind: 'net',
          failureCause: 'network',
          error: `GetPageNumber failed: ${PROXY_TEXT}`,
          availability,
        }),
      ).toBe('proxy');
    }
    // image fetches through the platform fetch word it differently
    expect(
      classifyFailedJob({
        failureKind: 'net',
        failureCause: 'network',
        error: 'image 3: proxy request failed via HTTP proxy 127.0.0.1:3522: connect ECONNREFUSED',
        availability: 'unknown',
      }),
    ).toBe('proxy');
    // a real dead site stays site_dead
    expect(
      classifyFailedJob({ failureKind: 'net', failureCause: 'network', error: 'GetPageNumber failed: getaddrinfo EAI_AGAIN x', availability: 'unreachable' }),
    ).toBe('site_dead');
  });

  function webhookSettings(): WebhookSettingsT {
    return {
      url: 'http://receiver.example/hook',
      secret: '',
      events: { chapterDownloaded: true, favoritesDigest: true, failureDigest: true, chapterNew: true, jobFailed: true, health: true },
    };
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 12; i += 1) {
      await new Promise((resolve): void => {
        setTimeout(resolve, 0);
      });
    }
  }

  it('a webhook whose every attempt failed on the proxy is parked, then delivered once the proxy answers', async (): Promise<void> => {
    let proxyUp = false;
    const delivered: string[] = [];
    const post: WebhookPostFn = async (_url, body): Promise<{ status: number }> => {
      if (!proxyUp) {
        throw new Error('proxy request failed via HTTP proxy 127.0.0.1:3522: connect ECONNREFUSED 127.0.0.1:3522');
      }
      delivered.push((JSON.parse(body) as { event: string }).event);
      return { status: 204 };
    };
    const drops: string[] = [];
    const parks: number[] = [];
    const notifier = new WebhookNotifier({
      settings: webhookSettings,
      post,
      backoffMs: (): number => 0,
      parkedRetryMs: (): number => 60_000,
      onDrop: (line): void => {
        drops.push(line.event);
      },
      onPark: (line): void => {
        parks.push(line.parked);
      },
    });
    try {
      notifier.emit('failure.digest', { failures: 1 });
      await settle();
      expect(drops).toEqual([]);
      expect(parks).toEqual([1]);
      expect(notifier.parkedCount()).toBe(1);

      // still down: a redelivery round keeps it
      await notifier.flushParked();
      expect(notifier.parkedCount()).toBe(1);
      expect(drops).toEqual([]);

      proxyUp = true;
      await notifier.flushParked();
      expect(delivered).toEqual(['failure.digest']);
      expect(notifier.parkedCount()).toBe(0);
      expect(drops).toEqual([]);
    } finally {
      notifier.dispose();
    }
  });

  // [proxy-blame] PR #38 review B3: parked deliveries survive a restart
  // (story 50's restart-safe job.failed must not be undone by a dead
  // proxy) — persisted in app_settings, redelivered at most once.
  describe('the parked queue is durable (app_settings `webhook.parked`)', (): void => {
    let dir = '';
    let db: Database.Database;
    let store: SqliteLibraryStore;
    beforeEach((): void => {
      dir = mkTmpDir('webhook-parked');
      db = new Database(path.join(dir, 'app.db'));
      store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
    });
    afterEach((): void => {
      db.close();
      rmDir(dir);
    });

    const proxyDown = (): Promise<{ status: number }> =>
      Promise.reject(new Error('proxy request failed via HTTP proxy 127.0.0.1:3522: connect ECONNREFUSED 127.0.0.1:3522'));

    function boot(post: WebhookPostFn, drops: string[] = []): WebhookNotifier {
      return new WebhookNotifier({
        settings: webhookSettings,
        post,
        backoffMs: (): number => 0,
        parkedRetryMs: (): number => 3_600_000,
        parkedStore: settingsParkedStore(store),
        onDrop: (line): void => {
          drops.push(line.event);
        },
      });
    }

    it('parked during an outage → restart → delivered exactly once with the original sentAt; a later boot sends nothing', async (): Promise<void> => {
      const first = boot(proxyDown);
      first.emit('job.failed', { jobId: '7', failureCause: 'network' });
      await settle();
      expect(first.parkedCount()).toBe(1);
      const stored = JSON.parse(store.getSetting(WEBHOOK_PARKED_SETTING) ?? '[]') as Array<{ event: string; sentAt: number }>;
      expect(stored.map((e) => e.event)).toEqual(['job.failed']);
      first.dispose(); // the restart (no flush, nothing delivered)

      const bodies: Array<{ event: string; sentAt: string }> = [];
      const up: WebhookPostFn = async (_url, body): Promise<{ status: number }> => {
        bodies.push(JSON.parse(body) as { event: string; sentAt: string });
        return { status: 204 };
      };
      const second = boot(up);
      expect(second.parkedCount()).toBe(1);
      await second.flushParked();
      expect(bodies.map((b) => b.event)).toEqual(['job.failed']);
      expect(bodies[0]?.sentAt).toBe(new Date(stored[0]?.sentAt ?? 0).toISOString());
      second.dispose();

      const third = boot(up);
      expect(third.parkedCount()).toBe(0);
      await third.flushParked();
      expect(bodies).toHaveLength(1);
      third.dispose();
    });

    it('at most once: the event is out of the durable queue while its redelivery is in flight, and back if the proxy is still down', async (): Promise<void> => {
      const first = boot(proxyDown);
      first.emit('failure.digest', { failures: 2 });
      await settle();
      first.dispose();

      let storedDuringAttempt: unknown[] | undefined;
      const second = boot(async (): Promise<{ status: number }> => {
        storedDuringAttempt = JSON.parse(store.getSetting(WEBHOOK_PARKED_SETTING) ?? '[]') as unknown[];
        return proxyDown();
      });
      await second.flushParked();
      expect(storedDuringAttempt).toEqual([]); // a crash here loses it, never doubles it
      expect(second.parkedCount()).toBe(1);
      expect(JSON.parse(store.getSetting(WEBHOOK_PARKED_SETTING) ?? '[]')).toHaveLength(1);
      second.dispose();
    });

    it('bounded retention: past 24 h a parked event is dropped with a log line, and a malformed stored value reads as empty', async (): Promise<void> => {
      store.setSetting(WEBHOOK_PARKED_SETTING, JSON.stringify([{ event: 'job.failed', data: {}, sentAt: Date.now() - 25 * 60 * 60 * 1000 }]));
      const drops: string[] = [];
      const notifier = boot(async (): Promise<{ status: number }> => ({ status: 204 }), drops);
      await notifier.flushParked();
      expect(drops).toEqual(['job.failed']);
      expect(JSON.parse(store.getSetting(WEBHOOK_PARKED_SETTING) ?? '[]')).toEqual([]);
      notifier.dispose();
      store.setSetting(WEBHOOK_PARKED_SETTING, '{not json');
      const again = boot(proxyDown);
      expect(again.parkedCount()).toBe(0);
      again.dispose();
    });
  });

  it('a non-proxy failure (the receiver answering 500) is still dropped after the budget', async (): Promise<void> => {
    const drops: string[] = [];
    const notifier = new WebhookNotifier({
      settings: webhookSettings,
      post: async (): Promise<{ status: number }> => ({ status: 500 }),
      backoffMs: (): number => 0,
      onDrop: (line): void => {
        drops.push(line.event);
      },
    });
    try {
      notifier.emit('failure.digest', { failures: 1 });
      await settle();
      expect(drops).toEqual(['failure.digest']);
      expect(notifier.parkedCount()).toBe(0);
    } finally {
      notifier.dispose();
    }
  });
});

// @vitest-environment node
/**
 * Operator dry run P2-1 (tsk-marshy-chalk-indicates): an open `job.failed`
 * window survives a restart. Old behaviour: the window lived only in
 * memory and `dispose()` (SIGTERM drain) dropped it unsent, so a restart,
 * upgrade or crash inside the 15-min window lost the alert — only the
 * `job_failed` log line remained.
 *
 * Pinned over the assembly's binding (`settingsWindowStore` on a real
 * SqliteLibraryStore, app_settings `headless.jobFailedWindows`), with a
 * restart = dispose + close the db + reopen it + a fresh HeadlessNotices.
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { JobFailedDataSchema, type JobFailedData } from '@fmd/contract';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import type { QueueJob } from '../../src/jobs/queue/queue.js';
import type { ScheduleFlush } from '../../src/webhook/digest.js';
import {
  HeadlessNotices,
  JOB_FAILED_WINDOWS_SETTING,
  settingsWindowStore,
} from '../../src/webhook/headless.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';

const SITE_A = 'a'.repeat(32);
const SITE_B = 'b'.repeat(32);
const WINDOW_MS = 15 * 60 * 1000;
const T0 = Date.parse('2026-12-29T20:36:59.000Z');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmDir(dir);
});

interface Armed {
  readonly fire: () => void;
  readonly ms: number;
}

/** One process lifetime over the data dir's app.db. */
interface Boot {
  readonly notices: HeadlessNotices;
  readonly emitted: Array<{ event: string; data: JobFailedData }>;
  readonly armed: Set<Armed>;
  readonly store: SqliteLibraryStore;
  /** SIGTERM drain: dispose the notices, close the db. */
  stop(): void;
}

function boot(dir: string, clock: { now: number }): Boot {
  const db = new Database(path.join(dir, 'app.db'));
  const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
  const emitted: Array<{ event: string; data: JobFailedData }> = [];
  const armed = new Set<Armed>();
  const schedule: ScheduleFlush = (fire, ms) => {
    const entry: Armed = { fire, ms };
    armed.add(entry);
    return { cancel: (): void => void armed.delete(entry) };
  };
  const notices = new HeadlessNotices({
    emit: (event, data): void => void emitted.push({ event, data: data as JobFailedData }),
    log: (): void => undefined,
    siteName: (moduleId) => (moduleId === SITE_A ? 'Site A' : undefined),
    now: () => clock.now,
    schedule,
    persist: settingsWindowStore(store),
  });
  return {
    notices,
    emitted,
    armed,
    store,
    stop: (): void => {
      notices.dispose();
      db.close();
    },
  };
}

function failed(id: string, moduleId: string, at: number, error = 'download failed (403)'): QueueJob {
  return {
    id,
    state: 'failed',
    attempts: 3,
    error,
    failureKind: 'net',
    failureCause: 'network',
    updatedAt: at,
    payload: {
      type: 'download',
      moduleId,
      mangaUrl: `https://${moduleId.slice(0, 1)}.example/manga/x`,
      mangaTitle: 'Failing Series',
      chapterLink: `/manga/x/ch-${id}`,
      chapterName: `Chapter ${id}`,
    },
  } as unknown as QueueJob;
}

function fireAll(b: Boot): void {
  for (const entry of [...b.armed]) entry.fire();
}

describe('job.failed windows are durable across a restart (operator dry run P2-1)', () => {
  it('restart mid-window → the window is re-armed for its REMAINING time and delivered exactly once', () => {
    const dir = mkTmpDir('headless-durable');
    dirs.push(dir);
    const clock = { now: T0 };

    const first = boot(dir, clock);
    first.notices.jobFailed(failed('1', SITE_A, clock.now));
    clock.now += 60_000;
    first.notices.jobFailed(failed('2', SITE_A, clock.now, 'download failed (502)'));
    expect(first.emitted).toHaveLength(0);
    expect(first.store.getSetting(JOB_FAILED_WINDOWS_SETTING)).toBeDefined();
    clock.now += 4 * 60_000; // 5 min into the window
    first.stop(); // SIGTERM inside the window: nothing is emitted

    expect(first.emitted).toHaveLength(0);

    const second = boot(dir, clock);
    expect(second.notices.openSites()).toEqual([SITE_A]);
    expect([...second.armed].map((a) => a.ms)).toEqual([WINDOW_MS - 5 * 60_000]);
    clock.now = T0 + WINDOW_MS;
    fireAll(second);

    expect(second.emitted).toHaveLength(1);
    const [notice] = second.emitted;
    expect(notice?.event).toBe('job.failed');
    expect(JobFailedDataSchema.parse(notice?.data)).toEqual(notice?.data);
    expect(notice?.data).toMatchObject({
      moduleId: SITE_A,
      siteName: 'Site A',
      windowStartedAt: new Date(T0).toISOString(),
      windowEndedAt: new Date(T0 + WINDOW_MS).toISOString(),
      failureCount: 2,
      failureKinds: { net: 2 },
      failureCauses: { network: 2 },
      affectedSeriesCount: 1,
      firstError: 'download failed (403)',
      lastError: 'download failed (502)',
    });
    expect(notice?.data.sample.map((s) => s.jobId)).toEqual(['1', '2']);
    second.stop();

    // A third boot after delivery restores nothing: exactly once.
    const third = boot(dir, clock);
    expect(third.notices.openSites()).toEqual([]);
    expect(third.armed.size).toBe(0);
    fireAll(third);
    expect(third.emitted).toHaveLength(0);
    third.stop();
  });

  it('a window that expired while the process was down is delivered right after boot (delay 0)', () => {
    const dir = mkTmpDir('headless-durable-expired');
    dirs.push(dir);
    const clock = { now: T0 };
    const first = boot(dir, clock);
    first.notices.jobFailed(failed('7', SITE_B, clock.now));
    first.stop();

    clock.now = T0 + 3 * WINDOW_MS; // down for 45 min
    const second = boot(dir, clock);
    expect([...second.armed].map((a) => a.ms)).toEqual([0]);
    fireAll(second);
    expect(second.emitted.map((e) => [e.event, e.data.moduleId, e.data.failureCount])).toEqual([['job.failed', SITE_B, 1]]);
    second.stop();
  });

  it('a failure after the restored window opens alongside it; each site keeps its own window', () => {
    const dir = mkTmpDir('headless-durable-mixed');
    dirs.push(dir);
    const clock = { now: T0 };
    const first = boot(dir, clock);
    first.notices.jobFailed(failed('1', SITE_A, clock.now));
    first.stop();

    clock.now += 2 * 60_000;
    const second = boot(dir, clock);
    second.notices.jobFailed(failed('2', SITE_A, clock.now)); // joins the restored window
    second.notices.jobFailed(failed('3', SITE_B, clock.now)); // fresh window
    expect(second.notices.openSites()).toEqual([SITE_A, SITE_B]);
    second.stop();

    const third = boot(dir, clock);
    expect(third.notices.openSites()).toEqual([SITE_A, SITE_B]);
    fireAll(third);
    const bySite = new Map(third.emitted.map((e) => [e.data.moduleId, e.data.failureCount]));
    expect(bySite).toEqual(new Map([[SITE_A, 2], [SITE_B, 1]]));
    third.stop();
  });

  it('an unreadable snapshot is ignored (boot never fails on it)', () => {
    const dir = mkTmpDir('headless-durable-corrupt');
    dirs.push(dir);
    const clock = { now: T0 };
    const seed = boot(dir, clock);
    seed.store.setSetting(JOB_FAILED_WINDOWS_SETTING, '{not json');
    seed.stop();
    const second = boot(dir, clock);
    expect(second.notices.openSites()).toEqual([]);
    second.store.setSetting(JOB_FAILED_WINDOWS_SETTING, JSON.stringify([{ moduleId: SITE_A, startedAt: 'x' }]));
    second.stop();
    const third = boot(dir, clock);
    expect(third.notices.openSites()).toEqual([]);
    third.stop();
  });
});

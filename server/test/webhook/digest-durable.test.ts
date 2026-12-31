// @vitest-environment node
/**
 * Story 72 (GAP-C): an open `failure.digest` window survives a restart,
 * like `job.failed` since story 50. Old behaviour: the window lived only
 * in memory and `dispose()` (SIGTERM drain) dropped it unsent — the 0.7.0
 * known issue "a failure.digest window still open at shutdown is dropped".
 *
 * Pinned over the assembly's binding (`settingsFailureWindowStore` on a
 * real SqliteLibraryStore, app_settings `webhook.failureDigestWindows`),
 * with a restart = dispose + close the db + reopen it + a fresh coalescer.
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { FailureDigestDataSchema, type FailureDigestData } from '@fmd/contract';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import {
  FAILURE_DIGEST_WINDOWS_SETTING,
  FAILURE_FLUSH_RETRY_MS,
  SiteFailureCoalescer,
  settingsFailureWindowStore,
  type ScheduleFlush,
} from '../../src/webhook/digest.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';

const SITE_A = 'a'.repeat(32);
const SITE_B = 'b'.repeat(32);
const WINDOW_MS = 15 * 60 * 1000;
const T0 = Date.parse('2026-12-30T10:00:00.000Z');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmDir(dir);
});

interface Armed {
  readonly fire: () => void;
  readonly ms: number;
}

interface Boot {
  readonly coalescer: SiteFailureCoalescer;
  readonly emitted: FailureDigestData[];
  readonly armed: Set<Armed>;
  readonly store: SqliteLibraryStore;
  stop(): void;
}

function boot(dir: string, clock: { now: number }, persist = true): Boot {
  const db = new Database(path.join(dir, 'app.db'));
  const store = new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') });
  const emitted: FailureDigestData[] = [];
  const armed = new Set<Armed>();
  const schedule: ScheduleFlush = (fire, ms) => {
    const entry: Armed = { fire, ms };
    armed.add(entry);
    return { cancel: (): void => void armed.delete(entry) };
  };
  const coalescer = new SiteFailureCoalescer({
    onDigest: (entry): void => void emitted.push(entry),
    now: () => clock.now,
    schedule,
    ...(persist ? { persist: settingsFailureWindowStore(store) } : {}),
  });
  return {
    coalescer,
    emitted,
    armed,
    store,
    stop: (): void => {
      coalescer.dispose();
      db.close();
    },
  };
}

function fireAll(b: Boot): void {
  for (const entry of [...b.armed]) entry.fire();
}

function newDir(): string {
  const dir = mkTmpDir('digest-durable');
  dirs.push(dir);
  return dir;
}

describe('failure.digest windows are durable across a restart (story 72)', () => {
  it('restart mid-window → re-armed for its REMAINING time and delivered exactly once', () => {
    const dir = newDir();
    const clock = { now: T0 };

    const first = boot(dir, clock);
    first.coalescer.record(SITE_A, 'fav-1', new Error('HTTP 503'));
    clock.now += 60_000;
    first.coalescer.record(SITE_A, 'fav-2', new Error('HTTP 502'));
    first.coalescer.record(SITE_A, 'fav-1', new Error('HTTP 504'));
    expect(first.store.getSetting(FAILURE_DIGEST_WINDOWS_SETTING)).toBeDefined();
    clock.now += 4 * 60_000; // 5 min into the window
    first.stop(); // SIGTERM inside the window: nothing is emitted
    expect(first.emitted).toHaveLength(0);

    const second = boot(dir, clock);
    expect(second.coalescer.openSites()).toEqual([SITE_A]);
    expect([...second.armed].map((a) => a.ms)).toEqual([WINDOW_MS - 5 * 60_000]);
    clock.now = T0 + WINDOW_MS;
    fireAll(second);

    expect(second.emitted).toHaveLength(1);
    const entry = second.emitted[0];
    expect(FailureDigestDataSchema.parse(entry)).toEqual(entry);
    expect(entry).toEqual({
      moduleId: SITE_A,
      windowStartedAt: new Date(T0).toISOString(),
      windowEndedAt: new Date(T0 + WINDOW_MS).toISOString(),
      failureCount: 3,
      affectedFavoritesCount: 2,
      affectedFavoritesSample: ['fav-1', 'fav-2'],
      firstError: 'HTTP 503',
      lastError: 'HTTP 504',
    });
    second.stop();

    // A third boot after the delivery restores nothing: exactly once.
    const third = boot(dir, clock);
    expect(third.coalescer.openSites()).toEqual([]);
    expect(third.armed.size).toBe(0);
    fireAll(third);
    expect(third.emitted).toHaveLength(0);
    third.stop();
  });

  it('a failure after the restart joins the restored window (no second entry for the site)', () => {
    const dir = newDir();
    const clock = { now: T0 };
    const first = boot(dir, clock);
    first.coalescer.record(SITE_A, 'fav-1', new Error('HTTP 503'));
    first.stop();

    clock.now += 2 * 60_000;
    const second = boot(dir, clock);
    second.coalescer.record(SITE_A, 'fav-3', new Error('HTTP 500'));
    second.coalescer.record(SITE_B, 'fav-9', new Error('timeout'));
    expect(second.armed.size).toBe(2);
    clock.now = T0 + WINDOW_MS;
    fireAll(second);
    const bySite = new Map(second.emitted.map((e) => [e.moduleId, e]));
    expect(second.emitted).toHaveLength(2);
    expect(bySite.get(SITE_A)).toMatchObject({ failureCount: 2, affectedFavoritesCount: 2, lastError: 'HTTP 500' });
    expect(bySite.get(SITE_B)).toMatchObject({ failureCount: 1 });
    second.stop();
  });

  it('down for longer than the window → delivered on the next tick after boot, once', () => {
    const dir = newDir();
    const clock = { now: T0 };
    const first = boot(dir, clock);
    first.coalescer.record(SITE_A, 'fav-1', new Error('HTTP 503'));
    first.stop();

    clock.now = T0 + 3 * WINDOW_MS;
    const second = boot(dir, clock);
    expect([...second.armed].map((a) => a.ms)).toEqual([0]);
    fireAll(second);
    expect(second.emitted).toHaveLength(1);
    expect(second.emitted[0]?.windowStartedAt).toBe(new Date(T0).toISOString());
    second.stop();
    const third = boot(dir, clock);
    expect(third.coalescer.openSites()).toEqual([]);
    third.stop();
  });

  it('app.db dead at the window close: NOT emitted then; the boot after the repair sends it once (PR #55 review round 2)', () => {
    const dir = newDir();
    const clock = { now: T0 };
    const first = boot(dir, clock);
    first.coalescer.record(SITE_A, 'fav-1', new Error('HTTP 503'));
    first.coalescer.record(SITE_A, 'fav-2', new Error('HTTP 503'));
    clock.now = T0 + WINDOW_MS;
    const dead = vi.spyOn(SqliteLibraryStore.prototype, 'setSetting').mockImplementation((): never => {
      throw new Error('SQLITE_PROTOCOL: locking protocol');
    });
    try {
      fireAll(first);
      expect(first.emitted).toEqual([]); // the store still holds it: sending now would repeat it
      expect([...first.armed].map((a) => a.ms)).toEqual([FAILURE_FLUSH_RETRY_MS]);
      clock.now += FAILURE_FLUSH_RETRY_MS;
      fireAll(first); // still dead: still held
      expect(first.emitted).toEqual([]);
    } finally {
      dead.mockRestore();
    }
    first.stop(); // SIGTERM while dead

    const second = boot(dir, clock); // repaired
    fireAll(second);
    expect(second.emitted).toHaveLength(1);
    expect(second.emitted[0]).toMatchObject({ moduleId: SITE_A, windowStartedAt: new Date(T0).toISOString(), failureCount: 2 });
    second.stop();
    const third = boot(dir, clock);
    fireAll(third);
    expect(third.emitted).toEqual([]);
    third.stop();
  });

  it('app.db back before the restart: the retried close sends it once and clears the row', () => {
    const dir = newDir();
    const clock = { now: T0 };
    const first = boot(dir, clock);
    first.coalescer.record(SITE_A, 'fav-1', new Error('HTTP 503'));
    clock.now = T0 + WINDOW_MS;
    const dead = vi.spyOn(SqliteLibraryStore.prototype, 'setSetting').mockImplementation((): never => {
      throw new Error('SQLITE_PROTOCOL: locking protocol');
    });
    try {
      fireAll(first);
    } finally {
      dead.mockRestore();
    }
    expect(first.emitted).toEqual([]);
    clock.now += FAILURE_FLUSH_RETRY_MS;
    fireAll(first);
    expect(first.emitted).toHaveLength(1);
    expect(first.store.getSetting(FAILURE_DIGEST_WINDOWS_SETTING)).toBe('[]');
    first.stop();
    const second = boot(dir, clock);
    fireAll(second);
    expect(second.emitted).toEqual([]);
    second.stop();
  });

  it('a malformed stored row is ignored (boot never throws)', () => {
    const dir = newDir();
    const clock = { now: T0 };
    const first = boot(dir, clock);
    first.store.setSetting(FAILURE_DIGEST_WINDOWS_SETTING, '{"not":"an array"');
    first.stop();
    const second = boot(dir, clock);
    expect(second.coalescer.openSites()).toEqual([]);
    second.store.setSetting(FAILURE_DIGEST_WINDOWS_SETTING, JSON.stringify([{ moduleId: SITE_A }]));
    second.stop();
    const third = boot(dir, clock);
    expect(third.coalescer.openSites()).toEqual([]);
    third.stop();
  });

  it('a throwing store never reaches the check; the window still delivers from memory', () => {
    const clock = { now: T0 };
    const emitted: FailureDigestData[] = [];
    let fire: (() => void) | undefined;
    const coalescer = new SiteFailureCoalescer({
      onDigest: (entry): void => void emitted.push(entry),
      now: () => clock.now,
      schedule: (f) => {
        fire = f;
        return { cancel: (): void => undefined };
      },
      persist: {
        load: (): unknown => {
          throw new Error('SQLITE_CORRUPT');
        },
        save: (): void => {
          throw new Error('SQLITE_BUSY');
        },
      },
    });
    expect(() => coalescer.record(SITE_A, 'fav-1', new Error('x'))).not.toThrow();
    fire?.();
    expect(emitted).toHaveLength(1);
  });
});

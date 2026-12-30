// @vitest-environment node
/**
 * Story 72 (GAP-C): a stalled favorites scheduler or an unreadable
 * database reaches a webhook-only operator. Each episode sends exactly
 * ONE `health.degraded` and ONE `health.recovered`, however long it
 * lasts — and a restart inside the episode sends no second
 * `health.degraded` (app_settings `webhook.healthEpisodes`).
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { HealthDegradedDataSchema, HealthRecoveredDataSchema } from '@fmd/contract';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import {
  DB_FAILURE_ALERT_PASSES,
  HEALTH_EPISODES_SETTING,
  HealthAlerts,
  settingsHealthEpisodeStore,
} from '../../src/webhook/health.js';
import { eventEnabled } from '../../src/webhook/delivery.js';
import { DEFAULT_WEBHOOK_EVENT_TOGGLES } from '../../src/api/schemas.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-30T10:00:00.000Z');
const BUSY = new Error('SQLITE_BUSY: database is locked');

interface Emitted {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

function alerts(clock: { now: number }, persist?: SqliteLibraryStore): {
  readonly health: HealthAlerts;
  readonly emitted: Emitted[];
} {
  const emitted: Emitted[] = [];
  const health = new HealthAlerts({
    emit: (event, data): void => void emitted.push({ event, data: data as Record<string, unknown> }),
    now: () => clock.now,
    ...(persist !== undefined ? { persist: settingsHealthEpisodeStore(persist) } : {}),
  });
  return { health, emitted };
}

/** n failed scheduler passes, one LIST_RETRY_MS apart. */
function failPasses(h: HealthAlerts, clock: { now: number }, from: number, to: number): void {
  for (let pass = from; pass <= to; pass += 1) {
    h.listFailed({ failedPasses: pass, error: BUSY });
    clock.now += MIN;
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmDir(dir);
});

describe('database failure streak → one health.degraded + one health.recovered', () => {
  it('a long outage: degraded once at the 3rd failed pass, recovered once on the first good pass', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    failPasses(health, clock, 1, DB_FAILURE_ALERT_PASSES - 1);
    expect(emitted).toEqual([]); // a short blip never alerts
    failPasses(health, clock, DB_FAILURE_ALERT_PASSES, 120); // two hours down
    health.stalled({ lastCheckAt: T0 - 5 * MIN, thresholdMs: 30 * MIN, listFailures: 40 });
    expect(emitted.map((e) => e.event)).toEqual(['health.degraded']);
    const degraded = HealthDegradedDataSchema.parse(emitted[0]?.data);
    expect(degraded).toMatchObject({
      cause: 'db_unavailable',
      since: new Date(T0).toISOString(),
      detectedAt: new Date(T0 + (DB_FAILURE_ALERT_PASSES - 1) * MIN).toISOString(),
      failedPasses: DB_FAILURE_ALERT_PASSES,
    });
    expect(degraded.message).toContain('SQLITE_BUSY');

    health.listSucceeded();
    health.listSucceeded();
    health.checksRunning();
    expect(emitted.map((e) => e.event)).toEqual(['health.degraded', 'health.recovered']);
    const recovered = HealthRecoveredDataSchema.parse(emitted[1]?.data);
    expect(recovered).toMatchObject({
      cause: 'db_unavailable',
      since: new Date(T0).toISOString(),
      recoveredAt: new Date(clock.now).toISOString(),
      durationMs: clock.now - T0,
    });
    expect(health.openCauses()).toEqual([]);
  });

  it('a second outage is a new episode (a new pair); a sub-threshold streak in between sends nothing', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    failPasses(health, clock, 1, 5);
    health.listSucceeded();
    failPasses(health, clock, 1, 2);
    health.listSucceeded();
    failPasses(health, clock, 1, 4);
    health.listSucceeded();
    expect(emitted.map((e) => [e.event, e.data.cause])).toEqual([
      ['health.degraded', 'db_unavailable'],
      ['health.recovered', 'db_unavailable'],
      ['health.degraded', 'db_unavailable'],
      ['health.recovered', 'db_unavailable'],
    ]);
  });

  it('a stall whose passes fail to list is the SAME episode (no extra scheduler_stalled pair)', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    failPasses(health, clock, 1, 2);
    health.stalled({ lastCheckAt: T0 - 28 * MIN, thresholdMs: 30 * MIN, listFailures: 2 });
    failPasses(health, clock, 3, 30);
    health.listSucceeded();
    health.checksRunning();
    expect(emitted.map((e) => [e.event, e.data.cause])).toEqual([
      ['health.degraded', 'db_unavailable'],
      ['health.recovered', 'db_unavailable'],
    ]);
    expect(emitted[0]?.data).toMatchObject({ since: new Date(T0).toISOString(), thresholdMs: 30 * MIN });
  });
});

describe('stalled scheduler → one health.degraded + one health.recovered', () => {
  it('the watchdog verdict opens it once; the next scheduled check start closes it once', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    const snapshot = { lastCheckAt: T0 - 31 * MIN, thresholdMs: 30 * MIN + 30_000, listFailures: 0 };
    health.stalled(snapshot);
    clock.now += 60 * MIN;
    health.stalled(snapshot);
    health.listSucceeded(); // passes that list fine do not end a stall
    expect(emitted.map((e) => e.event)).toEqual(['health.degraded']);
    expect(HealthDegradedDataSchema.parse(emitted[0]?.data)).toMatchObject({
      cause: 'scheduler_stalled',
      since: new Date(T0 - 31 * MIN).toISOString(),
      lastCheckAt: new Date(T0 - 31 * MIN).toISOString(),
      thresholdMs: 30 * MIN + 30_000,
      failedPasses: 0,
    });
    health.checksRunning();
    health.checksRunning();
    expect(emitted.map((e) => [e.event, e.data.cause])).toEqual([
      ['health.degraded', 'scheduler_stalled'],
      ['health.recovered', 'scheduler_stalled'],
    ]);
    expect(emitted[1]?.data).toMatchObject({ durationMs: 91 * MIN });
  });
});

describe('episodes are durable across a restart', () => {
  function bootStore(dir: string): { store: SqliteLibraryStore; close: () => void } {
    const db = new Database(path.join(dir, 'app.db'));
    return { store: new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') }), close: () => db.close() };
  }

  it('a restart inside a database episode sends no second degraded; the recovery after it sends one recovered', () => {
    const dir = mkTmpDir('health-durable');
    dirs.push(dir);
    const clock = { now: T0 };

    const one = bootStore(dir);
    const first = alerts(clock, one.store);
    failPasses(first.health, clock, 1, 10);
    expect(first.emitted.map((e) => e.event)).toEqual(['health.degraded']);
    expect(one.store.getSetting(HEALTH_EPISODES_SETTING)).toBeDefined();
    one.close(); // SIGTERM / crash mid-outage

    clock.now += 5 * MIN;
    const two = bootStore(dir);
    const second = alerts(clock, two.store);
    expect(second.health.openCauses()).toEqual(['db_unavailable']);
    failPasses(second.health, clock, 1, 10); // still down after the restart
    expect(second.emitted).toEqual([]);
    second.health.listSucceeded();
    expect(second.emitted.map((e) => e.event)).toEqual(['health.recovered']);
    expect(second.emitted[0]?.data).toMatchObject({ cause: 'db_unavailable', since: new Date(T0).toISOString() });
    two.close();

    const three = bootStore(dir);
    const third = alerts(clock, three.store);
    expect(third.health.openCauses()).toEqual([]);
    third.health.listSucceeded();
    third.health.checksRunning();
    expect(third.emitted).toEqual([]);
    three.close();
  });

  it('a restart inside a stall episode: the restarted scheduler\'s first check start sends the one recovered', () => {
    const dir = mkTmpDir('health-durable');
    dirs.push(dir);
    const clock = { now: T0 };
    const one = bootStore(dir);
    const first = alerts(clock, one.store);
    first.health.stalled({ lastCheckAt: T0 - 31 * MIN, thresholdMs: 30 * MIN, listFailures: 0 });
    one.close();

    const two = bootStore(dir);
    const second = alerts(clock, two.store);
    second.health.stalled({ lastCheckAt: undefined, thresholdMs: 30 * MIN, listFailures: 0 });
    second.health.checksRunning();
    expect(second.emitted.map((e) => [e.event, e.data.cause])).toEqual([['health.recovered', 'scheduler_stalled']]);
    two.close();
  });

  it('a throwing store keeps the episode in memory and never throws into the scheduler', () => {
    const clock = { now: T0 };
    const emitted: string[] = [];
    const health = new HealthAlerts({
      emit: (event): void => void emitted.push(event),
      now: () => clock.now,
      persist: {
        load: (): unknown => {
          throw new Error('SQLITE_CORRUPT');
        },
        save: (): void => {
          throw new Error('SQLITE_BUSY');
        },
      },
    });
    expect(() => failPasses(health, clock, 1, 5)).not.toThrow();
    expect(() => health.listSucceeded()).not.toThrow();
    expect(emitted).toEqual(['health.degraded', 'health.recovered']);
  });
});

describe('the `health` toggle gates both events', () => {
  it('default on; off mutes degraded and recovered', () => {
    const on = { url: 'https://hooks.example/x', secret: '', events: { ...DEFAULT_WEBHOOK_EVENT_TOGGLES } };
    expect(eventEnabled(on, 'health.degraded')).toBe(true);
    expect(eventEnabled(on, 'health.recovered')).toBe(true);
    const off = { ...on, events: { ...on.events, health: false } };
    expect(eventEnabled(off, 'health.degraded')).toBe(false);
    expect(eventEnabled(off, 'health.recovered')).toBe(false);
    expect(eventEnabled(off, 'job.failed')).toBe(true);
  });
});

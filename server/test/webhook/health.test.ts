// @vitest-environment node
/**
 * Story 72 (GAP-C): a stalled favorites scheduler or an unreadable
 * database reaches a webhook-only operator. Each episode sends exactly
 * ONE `health.degraded` and ONE `health.recovered`, however long it
 * lasts — and a restart inside the episode sends no second
 * `health.degraded` (app_settings `webhook.healthEpisodes`).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthDegradedDataSchema, HealthRecoveredDataSchema } from '@fmd/contract';
import {
  DB_FAILURE_ALERT_PASSES,
  HEALTH_EPISODES_FILE,
  HealthAlerts,
  fileHealthEpisodeStore,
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

function alerts(clock: { now: number }, dataDir?: string): {
  readonly health: HealthAlerts;
  readonly emitted: Emitted[];
} {
  const emitted: Emitted[] = [];
  const health = new HealthAlerts({
    emit: (event, data): void => void emitted.push({ event, data: data as Record<string, unknown> }),
    now: () => clock.now,
    ...(dataDir !== undefined ? { persist: fileHealthEpisodeStore(dataDir) } : {}),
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

  it('a stall during a long outage (3+ failed passes) is the SAME episode (no extra scheduler_stalled pair)', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    failPasses(health, clock, 1, 30);
    health.stalled({ lastCheckAt: T0 - 5 * MIN, thresholdMs: 30 * MIN, listFailures: 30 });
    failPasses(health, clock, 31, 40);
    health.listSucceeded();
    health.checksRunning();
    expect(emitted.map((e) => [e.event, e.data.cause])).toEqual([
      ['health.degraded', 'db_unavailable'],
      ['health.recovered', 'db_unavailable'],
    ]);
    expect(emitted[0]?.data).toMatchObject({ since: new Date(T0).toISOString() });
  });
});

describe('stalled scheduler → one health.degraded + one health.recovered', () => {
  it('a hung-check stall that saw ONE transient list error is still a stall; a good pass does not end it', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    health.listFailed({ failedPasses: 1, error: BUSY });
    health.stalled({ lastCheckAt: T0 - 31 * MIN, thresholdMs: 30 * MIN, listFailures: 1 });
    health.listSucceeded();
    expect(emitted.map((e) => [e.event, e.data.cause])).toEqual([['health.degraded', 'scheduler_stalled']]);
    health.checksRunning();
    expect(emitted.map((e) => [e.event, e.data.cause])).toEqual([
      ['health.degraded', 'scheduler_stalled'],
      ['health.recovered', 'scheduler_stalled'],
    ]);
  });

  it('a stall verdict after only 1–2 failed passes is held back and JOINS the database episode at the 3rd (one pair per outage)', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    failPasses(health, clock, 1, 2);
    health.stalled({ lastCheckAt: T0 - 3 * MIN, thresholdMs: 3 * MIN, listFailures: 2 });
    expect(emitted).toEqual([]);
    failPasses(health, clock, 3, 20);
    health.checksRunning(); // the repair: a check starts …
    health.listSucceeded(); // … and the pass listed
    expect(emitted.map((e) => [e.event, e.data.cause])).toEqual([
      ['health.degraded', 'db_unavailable'],
      ['health.recovered', 'db_unavailable'],
    ]);
  });

  it('a held-back stall verdict is dropped when checks run before the streak reaches the threshold', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    failPasses(health, clock, 1, 1);
    health.stalled({ lastCheckAt: T0 - 3 * MIN, thresholdMs: 3 * MIN, listFailures: 1 });
    health.checksRunning();
    health.listSucceeded();
    expect(emitted).toEqual([]);
  });

  it('nothing scheduled any more (all favorites disabled/removed) ends an open stall episode once', () => {
    const clock = { now: T0 };
    const { health, emitted } = alerts(clock);
    health.stalled({ lastCheckAt: T0 - 31 * MIN, thresholdMs: 30 * MIN, listFailures: 0 });
    health.nothingScheduled();
    health.nothingScheduled();
    health.checksRunning();
    expect(emitted.map((e) => e.event)).toEqual(['health.degraded', 'health.recovered']);
    expect(String(emitted[1]?.data.message)).toContain('no favorites are scheduled');
  });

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

describe('episodes are durable across a restart (data-dir file, never app.db)', () => {
  function newDir(): string {
    const dir = mkTmpDir('health-durable');
    dirs.push(dir);
    return dir;
  }

  it('a restart inside a database episode — still dead after the boot — sends no second degraded; the repair sends one recovered', () => {
    const dir = newDir();
    const clock = { now: T0 };

    const first = alerts(clock, dir);
    failPasses(first.health, clock, 1, 10);
    expect(first.emitted.map((e) => e.event)).toEqual(['health.degraded']);
    const stored = JSON.parse(readFileSync(path.join(dir, HEALTH_EPISODES_FILE), 'utf8')) as unknown;
    expect(stored).toEqual([{ cause: 'db_unavailable', since: T0 }]);
    // SIGTERM / crash mid-outage: nothing to dispose, the file is the state

    clock.now += 5 * MIN;
    const second = alerts(clock, dir);
    expect(second.health.openCauses()).toEqual(['db_unavailable']);
    failPasses(second.health, clock, 1, 10); // still down after the restart
    expect(second.emitted).toEqual([]);
    second.health.listSucceeded();
    expect(second.emitted.map((e) => e.event)).toEqual(['health.recovered']);
    expect(second.emitted[0]?.data).toMatchObject({ cause: 'db_unavailable', since: new Date(T0).toISOString() });

    const third = alerts(clock, dir);
    expect(third.health.openCauses()).toEqual([]);
    third.health.listSucceeded();
    third.health.checksRunning();
    expect(third.emitted).toEqual([]);
    // atomic replace: no temp file is left behind
    expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('a restart inside a stall episode: the restarted scheduler\'s first check start sends the one recovered', () => {
    const dir = newDir();
    const clock = { now: T0 };
    const first = alerts(clock, dir);
    first.health.stalled({ lastCheckAt: T0 - 31 * MIN, thresholdMs: 30 * MIN, listFailures: 0 });

    const second = alerts(clock, dir);
    second.health.stalled({ lastCheckAt: undefined, thresholdMs: 30 * MIN, listFailures: 0 });
    second.health.checksRunning();
    expect(second.emitted.map((e) => [e.event, e.data.cause])).toEqual([['health.recovered', 'scheduler_stalled']]);
  });

  it('a failed write throws to the caller and leaves no temp file behind', () => {
    const dir = newDir();
    mkdirSync(path.join(dir, HEALTH_EPISODES_FILE)); // rename over a directory fails
    expect(() => fileHealthEpisodeStore(dir).save([{ cause: 'db_unavailable', since: T0 }])).toThrow();
    expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('a missing, empty or corrupt file reads as no open episode', () => {
    const dir = newDir();
    const clock = { now: T0 };
    expect(existsSync(path.join(dir, HEALTH_EPISODES_FILE))).toBe(false);
    expect(alerts(clock, dir).health.openCauses()).toEqual([]);
    writeFileSync(path.join(dir, HEALTH_EPISODES_FILE), '[{"cause":"db_unav');
    expect(alerts(clock, dir).health.openCauses()).toEqual([]);
    writeFileSync(path.join(dir, HEALTH_EPISODES_FILE), '');
    expect(alerts(clock, dir).health.openCauses()).toEqual([]);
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

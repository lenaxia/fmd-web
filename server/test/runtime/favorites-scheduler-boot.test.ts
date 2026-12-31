/**
 * [favorites-scheduler] Story 03 (tsk-valiant-lobster-restricts) — the
 * favorites scheduler lifecycle on the REAL assembly (TLA+ FavoritesPipe
 * F1, F1b, F2; README §8 FixStartAfterBoot + FixPoke):
 *
 * - F1: checkAtStartup=false used to skip `start()` entirely, so NO
 *   periodic check ever ran. Now the scheduler always runs; the setting
 *   only defers the first sweep by one interval (FMD2 keeps the startup
 *   check and the periodic timer independent, FMDOptions.pas:152-154).
 * - F1b: `start()` ran inside buildRuntime, before the D20 bootstrap had
 *   booted the registry — every favorite's first check failed 503
 *   "registry not ready" and every boot sent a false failure digest. Now
 *   the scheduler starts on the same `booted` signal as the download
 *   lane's boot gate.
 * - F2: a favorite created (or re-enabled) while the scheduler had
 *   nothing armed was never checked until a restart. Now every favorites
 *   write pokes the scheduler.
 *
 * Boot-gated stub substrate (registry appears only when the bootstrap's
 * sweep is released); the scheduler runs on a FakeClock injected through
 * `BuildRuntimeOptions.favoritesClock`; webhook deliveries land on a
 * loopback receiver — fully offline.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { AddressInfo } from 'node:net';
import type { NormalizedInfo } from '@fmd/contract';
import { buildRuntime } from '../../src/runtime/assembly.js';
import { FavoritesEngine } from '../../src/jobs/favorites/engine.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import type { EngineInfoOptions, ModuleHostFactory, ModuleInfoPort } from '../../src/engine/facade.js';
import type { LuaChunkCache, LuaHost } from '../../src/engine/contract.js';
import type { FavoriteClock } from '../../src/jobs/favorites/scheduler.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import {
  BootGatedStub,
  STUB_MANGA_URL,
  STUB_MODULE_ID,
  bootGateConfig,
  waitFor,
  type StubRuntime,
} from './boot-gated-stub.js';

const HOUR = 60 * 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts every live GetInfo (create fetches + scheduled checks). */
class CountingStub extends BootGatedStub {
  public getInfoCalls = 0;

  override createInfoService(options: EngineInfoOptions): ModuleInfoPort {
    const inner = super.createInfoService(options);
    return {
      getInfo: async (moduleId: string, url: string): Promise<NormalizedInfo> => {
        this.getInfoCalls += 1;
        return inner.getInfo(moduleId, url);
      },
      dispose: (): Promise<void> => inner.dispose(),
    };
  }
}

/**
 * A CountingStub whose host factory survives the manual module sync's
 * staged Init-pass validation over an EMPTY local tree (no .lua files:
 * the validator creates a chunk cache and a host, compiles nothing and
 * disposes the host). Anything beyond that would need Lua — it throws.
 */
class EmptyTreeSyncStub extends CountingStub {
  override createHostFactory(): ModuleHostFactory {
    const noLua = (): never => {
      throw new Error('empty-tree stub: no Lua');
    };
    const chunkCache: LuaChunkCache = {
      get: noLua,
      peek: noLua,
      invalidate: noLua,
      size: 0,
      compileCount: 0,
    };
    return {
      // Only `dispose` is reachable for a tree with zero module files.
      createHost: (): LuaHost => ({ dispose: async (): Promise<void> => undefined }) as unknown as LuaHost,
      createChunkCache: (): LuaChunkCache => chunkCache,
    };
  }
}

/** Virtual time for the scheduler only (the rest of the runtime is real). */
class FakeClock implements FavoriteClock {
  private t = 1_000_000;
  private timers: Array<{ at: number; resolve: () => void }> = [];
  now(): number {
    return this.t;
  }
  delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timers.push({ at: this.t + ms, resolve });
      this.timers.sort((a, b) => a.at - b.at);
    });
  }
  /** Time spent inside a call (a slow SQLite error: the busy timeout). */
  bump(ms: number): void {
    this.t += ms;
  }
  /** Fire every timer due within `ms` (the scheduler's wake dispatches). */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const next = this.timers[0];
      if (next === undefined || next.at > target) break;
      this.t = Math.max(this.t, next.at);
      this.timers.shift();
      next.resolve();
      await sleep(20);
    }
    this.t = target;
    await sleep(20);
  }
}

interface Delivery {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

let dataDir = '';
let receiver: http.Server;
let receiverUrl = '';
let deliveries: Delivery[] = [];
let logs: string[] = [];
const runtimes: StubRuntime[] = [];

beforeEach(async (): Promise<void> => {
  dataDir = mkTmpDir('fav-sched-boot');
  deliveries = [];
  logs = [];
  receiver = http.createServer((req, res): void => {
    let body = '';
    req.on('data', (chunk: Buffer): void => {
      body += chunk.toString('utf8');
    });
    req.on('end', (): void => {
      const parsed = JSON.parse(body) as Delivery;
      deliveries.push({ event: parsed.event, data: parsed.data });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => {
    receiver.listen(0, '127.0.0.1', resolve);
  });
  receiverUrl = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/hook`;
});

afterEach(async (): Promise<void> => {
  for (const rt of runtimes.splice(0)) {
    await rt.dispose();
  }
  await new Promise<void>((resolve) => {
    receiver.close((): void => resolve());
  });
  rmDir(dataDir);
});

async function boot(stub: BootGatedStub, clock?: FavoriteClock): Promise<StubRuntime> {
  const rt = await buildRuntime({
    config: bootGateConfig(dataDir),
    log: (message: string): void => {
      logs.push(message);
    },
    version: '0.0.0-fav-sched',
    substrate: stub,
    ...(clock !== undefined ? { favoritesClock: clock } : {}),
  });
  runtimes.push(rt);
  return rt;
}

async function dispose(rt: StubRuntime): Promise<void> {
  runtimes.splice(runtimes.indexOf(rt), 1);
  await rt.dispose();
}

async function addFavorite(rt: StubRuntime): Promise<string> {
  const res = await rt.app.inject({
    method: 'POST',
    url: '/api/favorites',
    payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { favorite: { id: string } }).favorite.id;
}

async function putSettings(rt: StubRuntime, url: string, payload: unknown): Promise<void> {
  const res = await rt.app.inject({ method: 'PUT', url, payload: payload as Record<string, unknown> });
  expect(res.statusCode).toBe(200);
}

function lastCheck(rt: StubRuntime, id: string): string | null {
  return rt.services.favorites.get(id)?.lastCheck ?? null;
}

/**
 * Boot 1 (registry ready at once): one favorite, the webhook on, and the
 * given scheduler settings persisted — then an ordinary restart.
 */
async function seedDataDir(favorites: { intervalMinutes: number; checkAtStartup: boolean }): Promise<string> {
  const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
  const rt = await boot(stub);
  await rt.bootstrap.run();
  // Settings first: an interval change re-arms existing favorites due-now,
  // and this boot must not run a check (its digest would leak into boot 2).
  await putSettings(rt, '/api/settings/favorites', favorites);
  await putSettings(rt, '/api/settings/webhook', { url: receiverUrl, secret: '' });
  const id = await addFavorite(rt);
  expect(stub.getInfoCalls).toBe(1);
  await dispose(rt);
  deliveries = [];
  logs = [];
  return id;
}

describe('favorites scheduler starts only once the registry is ready (F1b)', (): void => {
  it('checkAtStartup=true: no check while the bootstrap runs; the first sweep runs right after boot and succeeds — no failure digest', async (): Promise<void> => {
    const id = await seedDataDir({ intervalMinutes: 60, checkAtStartup: true });

    // Boot 2: the D20 bootstrap is still sweeping the registry.
    const stub = new CountingStub(() => 'http://127.0.0.1:9');
    const rt = await boot(stub);
    const bootstrap = rt.bootstrap.run();
    await sleep(500);
    expect(stub.getInfoCalls).toBe(0);
    const before = lastCheck(rt, id);

    stub.release();
    await bootstrap;
    await waitFor(() => lastCheck(rt, id) !== before);
    expect(stub.getInfoCalls).toBe(1);

    // ONE favorites.digest for the boot sweep, zero failures in it, and
    // no check-failed line (the only failure.digest feed).
    await waitFor(() => deliveries.some((d) => d.event === 'favorites.digest'));
    const digests = deliveries.filter((d) => d.event === 'favorites.digest');
    expect(digests).toHaveLength(1);
    expect(digests[0]?.data).toMatchObject({ favoritesChecked: 1, checkFailures: 0 });
    expect(logs.filter((line) => line.includes('favorites: check failed'))).toEqual([]);
    expect(logs.some((line) => line.includes('registry not ready'))).toBe(false);
    expect(deliveries.some((d) => d.event === 'failure.digest')).toBe(false);
  });

  it('dispose before the registry ever boots: a late boot never starts the scheduler', async (): Promise<void> => {
    await seedDataDir({ intervalMinutes: 60, checkAtStartup: true });
    const stub = new CountingStub(() => 'http://127.0.0.1:9');
    const rt = await boot(stub);
    const bootstrap = rt.bootstrap.run();
    await sleep(200);
    await dispose(rt);
    stub.release();
    await bootstrap.catch((): void => undefined);
    await sleep(300);
    expect(stub.getInfoCalls).toBe(0);
  });
});

describe('checkAtStartup=false keeps periodic checks (F1)', (): void => {
  it('no sweep at boot; the first check lands one interval after the registry is ready, then every interval', async (): Promise<void> => {
    const id = await seedDataDir({ intervalMinutes: 60, checkAtStartup: false });
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9');
    const rt = await boot(stub, clock);
    const bootstrap = rt.bootstrap.run();
    // Virtual hours pass while the registry is still booting: nothing runs.
    await clock.advance(3 * HOUR);
    expect(stub.getInfoCalls).toBe(0);

    stub.release();
    await bootstrap;
    await sleep(100);
    expect(stub.getInfoCalls).toBe(0);
    await clock.advance(HOUR - 1);
    expect(stub.getInfoCalls).toBe(0);
    await clock.advance(1);
    await waitFor(() => stub.getInfoCalls === 1);
    await waitFor(() => lastCheck(rt, id) !== null);
    expect(lastCheck(rt, id)).not.toBeNull();
    await clock.advance(HOUR);
    await waitFor(() => stub.getInfoCalls === 2);
    expect(logs.filter((line) => line.includes('favorites: check failed'))).toEqual([]);
  });

  it('runtime settings apply live: interval 0 stops periodic checks, a new interval resumes them', async (): Promise<void> => {
    await seedDataDir({ intervalMinutes: 60, checkAtStartup: false });
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 0, checkAtStartup: false });
    await clock.advance(5 * HOUR);
    expect(stub.getInfoCalls).toBe(0);
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 30, checkAtStartup: false });
    await waitFor(() => stub.getInfoCalls === 1);
    await clock.advance(30 * 60 * 1000);
    await waitFor(() => stub.getInfoCalls === 2);
  });
});

describe('a favorite added or re-enabled while the scheduler runs is scheduled (F2)', (): void => {
  it('fresh install: the first favorite (empty scheduler) is checked one interval later, without a restart', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run(); // scheduler starts with zero favorites
    const id = await addFavorite(rt);
    expect(stub.getInfoCalls).toBe(1); // the Add fetch (seeds the list)
    expect(lastCheck(rt, id)).toBeNull();
    expect(rt.favoritesScheduler.stats().nextWakeAt).toBe(clock.now() + HOUR);

    await clock.advance(HOUR);
    await waitFor(() => lastCheck(rt, id) !== null);
    expect(stub.getInfoCalls).toBe(2);
  });

  it('every favorite disabled, then re-enabled: checked again without a restart', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    const id = await addFavorite(rt);
    const put = (enabled: boolean): Promise<void> =>
      putSettings(rt, `/api/favorites/${encodeURIComponent(id)}`, { enabled });

    await put(false);
    await clock.advance(3 * HOUR);
    expect(stub.getInfoCalls).toBe(1);
    expect(rt.favoritesScheduler.stats().nextWakeAt).toBeUndefined();

    await put(true);
    await clock.advance(HOUR);
    await waitFor(() => stub.getInfoCalls === 2);
    expect(lastCheck(rt, id)).not.toBeNull();
  });
});

describe('bootstrap disabled: the scheduler starts when POST /api/sync/modules provisions the registry', (): void => {
  it('no check while the registry is unprovisioned; the first sweep runs right after the manual module sync', async (): Promise<void> => {
    const id = await seedDataDir({ intervalMinutes: 60, checkAtStartup: true });
    const localLua = path.join(dataDir, 'local-lua');
    fs.mkdirSync(path.join(localLua, 'modules'), { recursive: true });
    const base = bootGateConfig(dataDir);
    // The manual sync records its report in the sync-state file.
    fs.writeFileSync(path.join(dataDir, 'sync-state.json'), '{"repos":{}}');
    const stub = new EmptyTreeSyncStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await buildRuntime({
      config: { ...base, bootstrapDisabled: true, moduleSync: { ...base.moduleSync, luaDirOverride: localLua } },
      log: (message: string): void => {
        logs.push(message);
      },
      version: '0.0.0-fav-sched',
      substrate: stub,
    });
    runtimes.push(rt);
    await rt.bootstrap.run(); // short-circuits: no registry sweep
    await sleep(500);
    expect(stub.getInfoCalls).toBe(0);
    expect(lastCheck(rt, id)).toBeNull();

    const res = await rt.app.inject({ method: 'POST', url: '/api/sync/modules' });
    expect(res.statusCode).toBe(200);
    await waitFor(() => lastCheck(rt, id) !== null);
    expect(stub.getInfoCalls).toBe(1);
    expect(logs.filter((line) => line.includes('favorites: check failed'))).toEqual([]);
  });
});

/**
 * Story 68 on the real assembly: the favorites read the scheduler does
 * (FavoritesEngine.listFavorites — SQLite) starts throwing. One log line
 * for the streak, the stall warning once no scheduled check has run for
 * 3 × the interval, the same state on GET /api/metrics — and the checks
 * resume by themselves once the database answers again.
 */
describe('a DB error while the scheduler lists favorites (story 68)', (): void => {
  function gauge(text: string, name: string): number {
    const line = text.split('\n').find((l) => l.startsWith(`${name} `));
    return Number(line?.split(' ')[1]);
  }

  it('logged once per streak, a stall warning + metrics after 3 × the interval, then the cadence resumes', async (): Promise<void> => {
    const MIN = 60 * 1000;
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 10, checkAtStartup: false });
    const id = await addFavorite(rt);
    await clock.advance(10 * MIN);
    await waitFor(() => lastCheck(rt, id) !== null);
    const checksBefore = stub.getInfoCalls;
    const metricsText = async (): Promise<string> =>
      (await rt.app.inject({ method: 'GET', url: '/api/metrics' })).body;
    expect(gauge(await metricsText(), 'fmd_favorites_scheduler_stalled')).toBe(0);
    expect(gauge(await metricsText(), 'fmd_favorites_scheduler_last_check_timestamp_seconds')).toBeGreaterThan(0);

    const spy = vi.spyOn(FavoritesEngine.prototype, 'listFavorites').mockImplementation((): never => {
      throw new Error('SQLITE_BUSY: database is locked');
    });
    try {
      await clock.advance(40 * MIN);
      expect(stub.getInfoCalls).toBe(checksBefore);
      expect(logs.filter((l) => l.includes('scheduler could not list the favorites'))).toHaveLength(1);
      expect(logs.filter((l) => l.includes('looks stalled'))).toHaveLength(1);
      const text = await metricsText();
      expect(gauge(text, 'fmd_favorites_scheduler_stalled')).toBe(1);
      expect(gauge(text, 'fmd_favorites_scheduler_list_failures')).toBeGreaterThan(10);
    } finally {
      spy.mockRestore();
    }
    await clock.advance(MIN);
    await waitFor(() => stub.getInfoCalls > checksBefore);
    await clock.advance(20 * MIN);
    await waitFor(() => stub.getInfoCalls >= checksBefore + 3);
    expect(logs.filter((l) => l.includes('scheduler lists the favorites again'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes('scheduled checks are running again'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes('scheduler could not list the favorites'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes('looks stalled'))).toHaveLength(1);
    const text = await metricsText();
    expect(gauge(text, 'fmd_favorites_scheduler_stalled')).toBe(0);
    expect(gauge(text, 'fmd_favorites_scheduler_list_failures')).toBe(0);
  });
});

describe('headless health alerts + durable failure.digest on the real assembly (story 72)', (): void => {
  const MIN = 60 * 1000;
  const events = (name: string): Delivery[] => deliveries.filter((d) => d.event === name);

  it('a DB outage sends ONE health.degraded and, after a restart inside it, ONE health.recovered', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 10, checkAtStartup: false });
    await putSettings(rt, '/api/settings/webhook', { url: receiverUrl, secret: '' });
    const id = await addFavorite(rt);
    await clock.advance(10 * MIN);
    await waitFor(() => lastCheck(rt, id) !== null);

    const spy = vi.spyOn(FavoritesEngine.prototype, 'listFavorites').mockImplementation((): never => {
      throw new Error('SQLITE_BUSY: database is locked');
    });
    try {
      await clock.advance(40 * MIN); // ~40 failed passes + the 3 × interval stall verdict
      await waitFor(() => events('health.degraded').length > 0);
      await sleep(200);
    } finally {
      spy.mockRestore();
    }
    // main: no health.* event class exists — only the log line and the metric
    expect(events('health.degraded')).toHaveLength(1);
    expect(events('health.degraded')[0]?.data).toMatchObject({ cause: 'db_unavailable', failedPasses: 3 });
    expect(String(events('health.degraded')[0]?.data.message)).toContain('SQLITE_BUSY');
    expect(events('health.recovered')).toHaveLength(0);
    const since = events('health.degraded')[0]?.data.since;

    // SIGTERM while the episode is open, then the database is back.
    await dispose(rt);
    const stub2 = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt2 = await boot(stub2, new FakeClock());
    await rt2.bootstrap.run();
    await waitFor(() => events('health.recovered').length > 0);
    await sleep(200);
    expect(events('health.degraded')).toHaveLength(1);
    expect(events('health.recovered')).toHaveLength(1);
    expect(events('health.recovered')[0]?.data).toMatchObject({ cause: 'db_unavailable', since });
    await dispose(rt2);

    // A third boot owes nothing.
    const rt3 = await boot(new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true }), new FakeClock());
    await rt3.bootstrap.run();
    await sleep(300);
    expect(events('health.degraded')).toHaveLength(1);
    expect(events('health.recovered')).toHaveLength(1);
  });

  it('app.db really dead (reads AND writes fail) → restart → app.db fine: ONE degraded, then ONE recovered', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 10, checkAtStartup: false });
    await putSettings(rt, '/api/settings/webhook', { url: receiverUrl, secret: '' });
    const id = await addFavorite(rt);
    await clock.advance(10 * MIN);
    await waitFor(() => lastCheck(rt, id) !== null);

    const dead = (): never => {
      throw new Error('SQLITE_IOERR: disk I/O error');
    };
    const spies = [
      vi.spyOn(FavoritesEngine.prototype, 'listFavorites').mockImplementation(dead),
      vi.spyOn(SqliteLibraryStore.prototype, 'setSetting').mockImplementation(dead),
      vi.spyOn(SqliteLibraryStore.prototype, 'getSetting').mockImplementation(dead),
    ];
    try {
      await clock.advance(20 * MIN); // the next due check finds app.db dead, then 60 s retries
      await waitFor(() => events('health.degraded').length > 0);
      await sleep(200);
      // SIGTERM while app.db is still dead (nothing could be written to it)
      await dispose(rt);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(events('health.degraded')).toHaveLength(1);
    const since = events('health.degraded')[0]?.data.since;

    // The operator repairs the volume and restarts: the one recovered is owed.
    // (b6ccdf5 kept the episode in app.db: the write had failed, so this boot sent nothing.)
    const rt2 = await boot(new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true }), new FakeClock());
    await rt2.bootstrap.run();
    await waitFor(() => events('health.recovered').length > 0);
    await sleep(200);
    expect(events('health.degraded')).toHaveLength(1);
    expect(events('health.recovered')).toHaveLength(1);
    expect(events('health.recovered')[0]?.data).toMatchObject({ cause: 'db_unavailable', since });
  });

  it('interval 1 min, slow DB errors: ONE outage = ONE db_unavailable pair, no scheduler_stalled episode (PR #55 review round 2)', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 1, checkAtStartup: false });
    await putSettings(rt, '/api/settings/webhook', { url: receiverUrl, secret: '' });
    const id = await addFavorite(rt);
    await clock.advance(MIN);
    await waitFor(() => lastCheck(rt, id) !== null);
    // Healthy for 20 min: the watchdog (15-min cap) settles onto the
    // 1-min cadence and wakes at each 3-min stall deadline.
    await clock.advance(20 * MIN);
    const checksBefore = stub.getInfoCalls;

    // Every failed read takes 30 s (SQLITE_BUSY after the busy timeout), so
    // the 3 × 1 min stall deadline arrives after only 2 failed passes.
    const spy = vi.spyOn(FavoritesEngine.prototype, 'listFavorites').mockImplementation((): never => {
      clock.bump(30_000);
      throw new Error('SQLITE_BUSY: database is locked');
    });
    try {
      await clock.advance(20 * MIN);
      await waitFor(() => events('health.degraded').length > 0);
      await sleep(200);
    } finally {
      spy.mockRestore();
    }
    expect(logs.filter((l) => l.includes('looks stalled'))).toHaveLength(1);
    await clock.advance(2 * MIN);
    await waitFor(() => stub.getInfoCalls > checksBefore);
    await waitFor(() => events('health.recovered').length > 0);
    await clock.advance(5 * MIN);
    await sleep(200);
    // b4ea1f3: scheduler_stalled degraded (stall after 2 failed passes) + db_unavailable degraded, then 2 recovered
    expect(events('health.degraded').map((d) => d.data.cause)).toEqual(['db_unavailable']);
    expect(events('health.recovered').map((d) => d.data.cause)).toEqual(['db_unavailable']);
  });

  it('a DB down from boot: story 75\'s from-boot stall verdict joins the db_unavailable episode — ONE degraded, ONE recovered (#55 × #59)', async (): Promise<void> => {
    await seedDataDir({ intervalMinutes: 10, checkAtStartup: true });
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const spy = vi.spyOn(FavoritesEngine.prototype, 'listFavorites').mockImplementation((): never => {
      throw new Error('SQLITE_IOERR: disk I/O error');
    });
    const rt = await boot(stub, clock).catch((error: unknown): never => {
      spy.mockRestore();
      throw error;
    });
    try {
      await rt.bootstrap.run();
      // never listed once: the stall window runs on the 10-min default
      // (3 × 10 min + jitter), and every 60 s retry fails meanwhile
      await clock.advance(60 * MIN);
      await waitFor(() => logs.some((l) => l.includes('looks stalled')));
      await waitFor(() => events('health.degraded').length > 0);
      await sleep(200);
    } finally {
      spy.mockRestore();
    }
    expect(stub.getInfoCalls).toBe(0);
    expect(logs.filter((l) => l.includes('looks stalled'))).toHaveLength(1);
    expect(events('health.degraded').map((d) => d.data.cause)).toEqual(['db_unavailable']);
    expect(events('health.degraded')[0]?.data).toMatchObject({ failedPasses: 3 });
    expect(events('health.recovered')).toHaveLength(0);
    const since = events('health.degraded')[0]?.data.since;

    // The DB is back: the next 60 s retry lists, runs the overdue check and
    // clears the stall from that pass (story 75) — still one pair in total.
    await clock.advance(MIN);
    await waitFor(() => stub.getInfoCalls > 0);
    await waitFor(() => events('health.recovered').length > 0);
    await clock.advance(60 * MIN);
    await sleep(200);
    expect(logs.filter((l) => l.includes('scheduled checks are running again'))).toHaveLength(1);
    expect(logs.filter((l) => l.includes('looks stalled'))).toHaveLength(1);
    expect(events('health.degraded').map((d) => d.data.cause)).toEqual(['db_unavailable']);
    expect(events('health.recovered').map((d) => d.data.cause)).toEqual(['db_unavailable']);
    expect(events('health.recovered')[0]?.data).toMatchObject({ since });
    await dispose(rt);
  });

  it('a hung check stalls the scheduler: ONE health.degraded (scheduler_stalled), ONE health.recovered when checks run again', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new FailingInfoStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 10, checkAtStartup: false });
    await putSettings(rt, '/api/settings/webhook', { url: receiverUrl, secret: '' });
    const id = await addFavorite(rt);
    stub.hang = true;
    await clock.advance(10 * MIN); // the check starts and never returns
    await waitFor(() => stub.hung.length === 1);
    await clock.advance(60 * MIN); // well past 3 × 10 min (+ jitter), several watchdog wakes
    await waitFor(() => events('health.degraded').length > 0);
    await sleep(200);
    expect(logs.filter((l) => l.includes('looks stalled'))).toHaveLength(1);
    expect(events('health.degraded')).toHaveLength(1);
    expect(events('health.degraded')[0]?.data).toMatchObject({ cause: 'scheduler_stalled', failedPasses: 0 });
    expect(events('health.recovered')).toHaveLength(0);

    stub.hang = false;
    const before = lastCheck(rt, id);
    for (const release of stub.hung.splice(0)) release();
    await waitFor(() => lastCheck(rt, id) !== before); // the hung check completes and re-arms
    await sleep(100);
    await clock.advance(15 * MIN); // the next scheduled check starts; the watchdog clears too
    await waitFor(() => events('health.recovered').length > 0);
    await clock.advance(30 * MIN);
    await sleep(200);
    expect(events('health.degraded')).toHaveLength(1);
    expect(events('health.recovered')).toHaveLength(1);
    expect(events('health.recovered')[0]?.data).toMatchObject({ cause: 'scheduler_stalled' });
    expect(logs.filter((l) => l.includes('scheduled checks are running again'))).toHaveLength(1);
  });

  it('the `health` toggle off: the same outage sends no health.* webhook', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 10, checkAtStartup: false });
    await putSettings(rt, '/api/settings/webhook', {
      url: receiverUrl,
      secret: '',
      events: { chapterDownloaded: true, favoritesDigest: true, failureDigest: true, chapterNew: true, jobFailed: true, health: false },
    });
    await addFavorite(rt);
    const spy = vi.spyOn(FavoritesEngine.prototype, 'listFavorites').mockImplementation((): never => {
      throw new Error('SQLITE_BUSY: database is locked');
    });
    try {
      await clock.advance(10 * MIN);
    } finally {
      spy.mockRestore();
    }
    await clock.advance(MIN);
    await sleep(300);
    expect(logs.filter((l) => l.includes('scheduler could not list the favorites'))).toHaveLength(1);
    expect(deliveries.filter((d) => d.event.startsWith('health.'))).toEqual([]);
  });

  it('a failure.digest window open at SIGTERM is delivered once by the next boot', async (): Promise<void> => {
    const clock = new FakeClock();
    const stub = new FailingInfoStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    const rt = await boot(stub, clock);
    await rt.bootstrap.run();
    await putSettings(rt, '/api/settings/favorites', { intervalMinutes: 10, checkAtStartup: false });
    await putSettings(rt, '/api/settings/webhook', { url: receiverUrl, secret: '' });
    await addFavorite(rt);
    stub.failing = true;
    await clock.advance(10 * MIN);
    await waitFor(() => logs.some((l) => l.includes('favorites: check failed')));
    const row = appSetting('webhook.failureDigestWindows');
    expect(row).toBeDefined();
    await dispose(rt); // inside the 15-min window: nothing sent
    expect(events('failure.digest')).toEqual([]);

    // The process stayed down past the window's end (shift the stored
    // start back 15 min instead of waiting): the next boot delivers it.
    const db = new Database(path.join(dataDir, 'app.db'));
    const stored = JSON.parse(String(row)) as Array<{ startedAt: number }>;
    const shifted = stored.map((w) => ({ ...w, startedAt: w.startedAt - 15 * MIN }));
    db.prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(JSON.stringify(shifted), 'webhook.failureDigestWindows');
    db.close();

    const rt2 = await boot(new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true }), new FakeClock());
    await waitFor(() => events('failure.digest').length > 0);
    await sleep(200);
    expect(events('failure.digest')).toHaveLength(1);
    expect(events('failure.digest')[0]?.data).toMatchObject({ moduleId: STUB_MODULE_ID, failureCount: 1, affectedFavoritesCount: 1 });
    await dispose(rt2);
    const rt3 = await boot(new CountingStub(() => 'http://127.0.0.1:9', { registryReleased: true }), new FakeClock());
    await sleep(300);
    expect(events('failure.digest')).toHaveLength(1);
    expect(appSetting('webhook.failureDigestWindows')).toBe('[]');
    await dispose(rt3);
  });
});

/** One app_settings value, read straight from the data dir's app.db. */
function appSetting(key: string): string | undefined {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}

/** Live info that fails on demand (a dead site) once the favorite exists. */
class FailingInfoStub extends CountingStub {
  public failing = false;
  /** Checks block until released (a hung site connection). */
  public hang = false;
  public readonly hung: Array<() => void> = [];

  override createInfoService(options: EngineInfoOptions): ModuleInfoPort {
    const inner = super.createInfoService(options);
    return {
      getInfo: async (moduleId: string, url: string): Promise<NormalizedInfo> => {
        if (this.failing) {
          throw new Error('HTTP 503 from the site');
        }
        if (this.hang) {
          await new Promise<void>((resolve) => {
            this.hung.push(resolve);
          });
        }
        return inner.getInfo(moduleId, url);
      },
      dispose: (): Promise<void> => inner.dispose(),
    };
  }
}

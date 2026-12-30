/**
 * [triage] API contract for the attention surface (D1 §2 TRIAGE,
 * tsk-granite-crown-orders): GET /api/triage (the grouped-by-cause
 * snapshot with the availability + registry-name joins) and POST
 * /api/triage/retry (the paced retry-all — pacing itself is pinned in
 * server/test/runtime/triage-retry-pacing.test.ts over the REAL lane;
 * this file pins the ROUTE contract: shape, grouping, the retry
 * action, typed 400 on an unknown cause, and the NEVER-gated posture
 * of a site_dead group).
 */
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/api/app.js';
import { createDefaultServices, type ApiServices } from '../../src/main.js';
import { InMemoryModuleService, InMemoryJobService, type ModuleService } from '../../src/api/services.js';
import type { SiteAvailabilityRecord, SiteAvailabilityService } from '../../src/runtime/site-availability.js';
import { makeRegistration, MODULE_A_ID, MODULE_B_ID } from './helpers.js';

/** The availability seam as the triage join reads it (record store
 * only; the probe is not exercised on this surface). */
class FakeAvailability implements SiteAvailabilityService {
  readonly records = new Map<string, SiteAvailabilityRecord>();

  record(): void {
    // not scripted on this surface
  }

  get(moduleId: string): SiteAvailabilityRecord {
    return this.records.get(moduleId) ?? { status: 'unknown', checkedAt: null, reason: null };
  }

  list(): ReadonlyMap<string, SiteAvailabilityRecord> {
    return this.records;
  }

  async check(): Promise<never> {
    throw new Error('check is not scripted in the triage API suite');
  }
}

interface TriageWire {
  readonly failedTotal: number;
  readonly groups: ReadonlyArray<{
    readonly cause: string;
    readonly count: number;
    readonly sites: ReadonlyArray<{
      readonly moduleId: string;
      readonly siteName: string | null;
      readonly availability: { readonly status: string };
      readonly jobs: ReadonlyArray<{ readonly id: string; readonly failureKind: string }>;
    }>;
  }>;
}

function appWith(jobs: InMemoryJobService, availability: FakeAvailability | undefined): ReturnType<typeof buildApp> {
  const modules = new InMemoryModuleService(
    [makeRegistration({ id: MODULE_A_ID, name: 'AlphaSource' }), makeRegistration({ id: MODULE_B_ID, name: 'BetaSource' })],
    false,
    (): boolean => false,
  );
  const services: ApiServices = {
    ...createDefaultServices({ modules, jobs }),
    ...(availability !== undefined ? { availability } : {}),
  };
  return buildApp(services, { version: '0.1.0-test' });
}

let keySeed = 0;

async function createFailed(
  app: ReturnType<typeof buildApp>,
  jobs: InMemoryJobService,
  moduleId: string,
  failure: { readonly failureKind: 'worker_stalled' | 'engine_oom' | 'net' | 'pack'; readonly error?: string },
): Promise<string> {
  keySeed += 1;
  const res = await app.inject({
    method: 'POST',
    url: '/api/jobs/download',
    payload: {
      moduleId,
      mangaUrl: 'https://ex.org/manga/x',
      mangaTitle: 'Fixture Manga',
      // [v0.5 integration] one chapter per failed row: since
      // tsk-fabled-myriad-hauls triage counts ONE entry per chapter (the
      // newest failed attempt; older attempts of the same chapter are
      // superseded history), so rows meant as separate failures must be
      // separate chapters.
      chapterLink: `https://ex.org/manga/x/${String(keySeed)}`,
      chapterName: `Ch. ${String(keySeed)}`,
      idempotencyKey: `triage-key-${String(keySeed)}`,
    },
  });
  expect(res.statusCode).toBe(201);
  const id = (res.json() as { job: { id: string } }).job.id;
  jobs.forceState(id, 'failed', undefined, undefined, failure);
  return id;
}

async function snapshot(app: ReturnType<typeof buildApp>): Promise<TriageWire> {
  const res = await app.inject({ method: 'GET', url: '/api/triage' });
  expect(res.statusCode).toBe(200);
  return res.json() as TriageWire;
}

describe('GET /api/triage — the attention snapshot', (): void => {
  it('healthy state: all seven groups present with count 0 + failedTotal 0', async (): Promise<void> => {
    const app = appWith(new InMemoryJobService(), new FakeAvailability());
    const snap = await snapshot(app);
    expect(snap.groups.map((group): string => group.cause)).toEqual(['proxy', 'site_dead', 'antibot', 'throttled', 'module_broken', 'engine_fault', 'other']);
    expect(snap.groups.every((group): boolean => group.count === 0 && group.sites.length === 0)).toBe(true);
    expect(snap.failedTotal).toBe(0);
  });

  it('groups by cause with counts, site buckets, registry-name + availability joins', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const availability = new FakeAvailability();
    availability.records.set(MODULE_A_ID, {
      status: 'unreachable',
      checkedAt: '2026-01-02T00:00:00.000Z',
      reason: 'connect ECONNREFUSED',
    });
    const app = appWith(jobs, availability);
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'net', error: 'connection reset' });
    await createFailed(app, jobs, MODULE_B_ID, { failureKind: 'net', error: '#0: HTTP 429 too many requests' });

    const snap = await snapshot(app);
    expect(snap.failedTotal).toBe(2);
    const byCause = new Map(snap.groups.map((group): [string, typeof group] => [group.cause, group]));
    // the [site-availability] join: MODULE_A's unreachable record → site_dead
    const dead = byCause.get('site_dead');
    expect(dead?.count).toBe(1);
    expect(dead?.sites[0]?.siteName).toBe('AlphaSource');
    expect(dead?.sites[0]?.availability.status).toBe('unreachable');
    expect(dead?.sites[0]?.jobs[0]?.failureKind).toBe('net');
    // 429 vocabulary → throttled, availability untouched (unknown)
    const throttled = byCause.get('throttled');
    expect(throttled?.count).toBe(1);
    expect(throttled?.sites[0]?.siteName).toBe('BetaSource');
    expect(throttled?.sites[0]?.availability.status).toBe('unknown');
  });

  it('no availability service bound: unknown everywhere, site_dead stays empty, nothing refuses', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const app = appWith(jobs, undefined);
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'net', error: 'connection reset' });
    const snap = await snapshot(app);
    expect(snap.groups.find((group): boolean => group.cause === 'site_dead')?.count).toBe(0);
    expect(snap.groups.find((group): boolean => group.cause === 'other')?.sites[0]?.availability.status).toBe('unknown');
  });

  it('failed rows carry the typed failureKind on the /api/jobs wire (additive §4/§7.3 seam)', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const app = appWith(jobs, new FakeAvailability());
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'pack', error: 'zip write failed' });
    const res = await app.inject({ method: 'GET', url: '/api/jobs?state=failed' });
    expect(res.statusCode).toBe(200);
    const wire = (res.json() as { jobs: ReadonlyArray<{ state: string; failureKind?: string }> }).jobs;
    expect(wire).toHaveLength(1);
    expect(wire[0]?.state).toBe('failed');
    expect(wire[0]?.failureKind).toBe('pack');
  });
});

describe('POST /api/triage/retry — the paced retry-all route', (): void => {
  it('retries exactly the named group through the per-job retry action; affected + queued rows', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const app = appWith(jobs, new FakeAvailability());
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'net', error: 'HTTP 429' });
    await createFailed(app, jobs, MODULE_B_ID, { failureKind: 'net', error: 'connection reset' });

    const res = await app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause: 'throttled' } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { cause: string; affected: number; jobs: ReadonlyArray<{ state: string }> };
    expect(body.cause).toBe('throttled');
    expect(body.affected).toBe(1);
    expect(body.jobs.map((job): string => job.state)).toEqual(['queued']);
    // the OTHER group is untouched
    const snap = await snapshot(app);
    expect(snap.groups.find((group): boolean => group.cause === 'other')?.count).toBe(1);
  });

  it('AVAILABILITY NEVER GATES: the site_dead group retries with an unreachable record bound (D1 §3)', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const availability = new FakeAvailability();
    availability.records.set(MODULE_A_ID, {
      status: 'unreachable',
      checkedAt: '2026-01-02T00:00:00.000Z',
      reason: 'connect ECONNREFUSED',
    });
    const app = appWith(jobs, availability);
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'net', error: 'connect ECONNREFUSED' });

    const res = await app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause: 'site_dead' } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { affected: number }).affected).toBe(1);
  });

  it('an unknown cause is a typed 400 (validation_error), not a silent anything', async (): Promise<void> => {
    const app = appWith(new InMemoryJobService(), new FakeAvailability());
    const res = await app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause: 'exploded' } });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe('validation_error');
  });

  it('an empty group is a clean no-op (affected 0)', async (): Promise<void> => {
    const app = appWith(new InMemoryJobService(), new FakeAvailability());
    const res = await app.inject({ method: 'POST', url: '/api/triage/retry', payload: { cause: 'antibot' } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { affected: number }).affected).toBe(0);
  });
});

/**
 * A registry that is EMPTY when the app is built and populated later —
 * the production order (the runtime refreshes the module service after
 * boot). ux-mobile-a11y NEW-2: the triage name join was snapshotted at
 * build time, so every Attention heading rendered the raw module id.
 */
class LateRegistry implements ModuleService {
  private current = new InMemoryModuleService([], false, (): boolean => false);

  populate(rows: Parameters<typeof makeRegistration>[0][]): void {
    this.current = new InMemoryModuleService(rows.map((row) => makeRegistration(row)), false, (): boolean => false);
  }

  list(): ReturnType<ModuleService['list']> {
    return this.current.list();
  }

  get(id: string): ReturnType<ModuleService['get']> {
    return this.current.get(id);
  }

  siteName(id: string): string | undefined {
    return this.current.siteName(id);
  }

  update(id: string, patch: Parameters<ModuleService['update']>[1]): ReturnType<ModuleService['update']> {
    return this.current.update(id, patch);
  }
}

describe('[error-mapping] site display names + fault groups on the wire', (): void => {
  function lateApp(jobs: InMemoryJobService, availability?: FakeAvailability): { app: ReturnType<typeof buildApp>; registry: LateRegistry } {
    const registry = new LateRegistry();
    const services: ApiServices = {
      ...createDefaultServices({ modules: registry, jobs }),
      ...(availability !== undefined ? { availability } : {}),
    };
    return { app: buildApp(services, { version: '0.1.0-test' }), registry };
  }

  it('triage siteName is the registry name even when the registry populated AFTER app build', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const { app, registry } = lateApp(jobs, new FakeAvailability());
    registry.populate([{ id: MODULE_A_ID, name: 'MangaKatana' }]);
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'net', error: 'GetPageNumber produced no pages' });

    const snap = await snapshot(app);
    const sites = snap.groups.flatMap((group) => group.sites);
    expect(sites).toHaveLength(1);
    expect(sites[0]?.siteName).toBe('MangaKatana');
    expect(sites[0]?.siteName).not.toBe(MODULE_A_ID);
  });

  it('/api/jobs rows (and create/action responses) carry siteName; an uninstalled module omits it', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const { app, registry } = lateApp(jobs);
    registry.populate([{ id: MODULE_A_ID, name: 'MangaKatana' }, { id: MODULE_B_ID, name: 'BetaSource' }]);
    const created = await app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: { moduleId: MODULE_A_ID, mangaUrl: 'https://ex.org/m/1', chapterLink: 'https://ex.org/m/1/c1', idempotencyKey: 'names-1' },
    });
    expect(created.statusCode).toBe(201);
    expect((created.json() as { job: { siteName?: string } }).job.siteName).toBe('MangaKatana');
    await createFailed(app, jobs, MODULE_B_ID, { failureKind: 'net', error: 'connection reset' });
    // the module is uninstalled afterwards: the row stays, the name goes
    registry.populate([{ id: MODULE_A_ID, name: 'MangaKatana' }]);

    const res = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(res.statusCode).toBe(200);
    const rows = (res.json() as { jobs: ReadonlyArray<{ moduleId: string; siteName?: string }> }).jobs;
    expect(rows.find((row) => row.moduleId === MODULE_A_ID)?.siteName).toBe('MangaKatana');
    expect(rows.find((row) => row.moduleId === MODULE_B_ID)).not.toHaveProperty('siteName');
  });

  it('REST job rows and triage buckets resolve names via the O(1) map, never ModuleService.get() (review R1)', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const { app, registry } = lateApp(jobs, new FakeAvailability());
    registry.populate([{ id: MODULE_A_ID, name: 'MangaKatana' }, { id: MODULE_B_ID, name: 'BetaSource' }]);
    for (let i = 0; i < 5; i += 1) {
      await createFailed(app, jobs, i % 2 === 0 ? MODULE_A_ID : MODULE_B_ID, { failureKind: 'net', error: 'connection reset' });
    }
    const get = vi.spyOn(registry, 'get');
    const names = vi.spyOn(registry, 'siteName');
    expect((await app.inject({ method: 'GET', url: '/api/jobs' })).statusCode).toBe(200);
    await snapshot(app);
    expect(get).not.toHaveBeenCalled();
    expect(names).toHaveBeenCalled();
  });

  it('a module/engine fault on an UNREACHABLE site lands in module_broken / engine_fault, never site_dead', async (): Promise<void> => {
    const jobs = new InMemoryJobService();
    const availability = new FakeAvailability();
    availability.records.set(MODULE_A_ID, { status: 'unreachable', checkedAt: '2026-01-02T00:00:00.000Z', reason: 'TLS handshake failed' });
    const { app, registry } = lateApp(jobs, availability);
    registry.populate([{ id: MODULE_A_ID, name: 'MangaKatana' }]);
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'net', error: 'event not bound: GetPageNumber (module x does not bind a handler)' });
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'pack', error: 'zip write failed' });
    await createFailed(app, jobs, MODULE_A_ID, { failureKind: 'net', error: 'connect ECONNREFUSED' });

    const snap = await snapshot(app);
    const count = (cause: string): number | undefined => snap.groups.find((group) => group.cause === cause)?.count;
    expect(count('module_broken')).toBe(1);
    expect(count('engine_fault')).toBe(1);
    expect(count('site_dead')).toBe(1); // only the genuine transport failure
  });
});

/**
 * tla/EngineState F5 regression (DESIGN-NORTHSTAR §3: the main loop
 * never blocks on module I/O). The live-scrape directory walker and the
 * OnLogin session used to run their module HTTP on the MAIN thread
 * through the synchronous transport (`Atomics.wait`): a 4-request walk
 * at 700 ms/request froze the event loop for 3.6 s in one piece, and a
 * plain browse of a site without an installed catalog triggers it.
 *
 * Through the production seam (`offloadEngineSubstrate` + the real
 * EngineThread worker + wasmoon), against an origin in a separate
 * process: a 1 ms main-thread timer must never run more than 50 ms
 * late while a slow walk / login is in flight.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EngineThread,
  OffloadedInfoService,
  offloadEngineSubstrate,
} from '../../../src/engine/services/engine-thread.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { SyncHostGate } from '../../../src/engine/shims/http-hostgate.js';
import { ModuleStateService, type ModuleSharedState } from '../../../src/engine/state/module-state.js';
import { createModuleRuntime, type ModuleRuntime } from '../../../src/engine/services/module-runtime.js';
import { LoopbackHttpTransport, type RawHttpRequest, type RawHttpResult } from '../../../src/engine/shims/http-transport.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import {
  PROBE_ID,
  probeRegistration,
  startLagProbe,
  startProbeOrigin,
  type ProbeOrigin,
} from './engine-state-fixture.js';

const SLOW_MS = 600;
const MAX_LAG_MS = 50;
const LONG_PAGES = 8;

let origin: ProbeOrigin;
let thread: EngineThread;
let substrate: ModuleRuntime;
let realTransport: LoopbackHttpTransport;
let mainThreadSends = 0;

/** The REAL main-side transport (what the assembly hands every seam),
 * counted: module HTTP must never go through it. */
const mainTransport = {
  send: (request: RawHttpRequest): RawHttpResult => {
    mainThreadSends += 1;
    return realTransport.send(request);
  },
};

beforeAll(async (): Promise<void> => {
  origin = await startProbeOrigin(SLOW_MS);
  thread = new EngineThread({ allowedHosts: [], egressAllow: ['127.0.0.1'] });
  // Spawn the worker before measuring (thread start-up is not module I/O).
  await thread.call('ping');
  realTransport = new LoopbackHttpTransport({ allowedHosts: [] });
  // The production wrapping: the wasmoon substrate behind the offload.
  substrate = offloadEngineSubstrate(createModuleRuntime(), thread);
}, 30_000);

afterAll((): void => {
  thread.dispose();
  realTransport.dispose();
  origin.stop();
});

function common(moduleState: (id: string) => Promise<ModuleSharedState>) {
  return {
    luaRoot: origin.luaRoot,
    hostFactory: createLuaHostFactory(),
    modules: (): readonly RegistrationRecord[] => [probeRegistration(origin.base)],
    transport: mainTransport,
    egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
    moduleState,
  };
}

describe('EngineState F5: walker and login run off the main event loop', (): void => {
  it('a 4-request live-scrape walk at 600 ms/request never delays a 1 ms timer by more than 50 ms', async (): Promise<void> => {
    const states = new ModuleStateService();
    const walker = substrate.createDirectoryWalker({
      ...common((id) => states.forModule(id)),
      hostGate: new SyncHostGate({ limit: 4 }),
    });
    await origin.reset();
    const lag = startLagProbe();
    const started = performance.now();
    const entries = await walker.walk(PROBE_ID);
    const elapsed = performance.now() - started;
    const worst = await lag.stop();

    expect(entries.map((e) => e.title)).toEqual(['Title 0', 'Title 1', 'Title 2']);
    const paths = (await origin.seen()).map((r) => r.path);
    expect(paths).toEqual(['/dir/count', '/dir/page-0', '/dir/page-1', '/dir/page-2']);
    expect(elapsed).toBeGreaterThanOrEqual(4 * SLOW_MS - 50); // the hops really were slow
    expect(worst).toBeLessThan(MAX_LAG_MS);
    expect(mainThreadSends).toBe(0);
  }, 60_000);

  it('head-of-line: an info op queued behind a long walk runs between pages, not after the walk', async (): Promise<void> => {
    const long = await startProbeOrigin(SLOW_MS, LONG_PAGES);
    const states = new ModuleStateService();
    const moduleState = (id: string): Promise<ModuleSharedState> => states.forModule(id);
    (await states.forModule(PROBE_ID)).cookies.set('sid', 'v1');
    const options = {
      ...common(moduleState),
      luaRoot: long.luaRoot,
      modules: (): readonly RegistrationRecord[] => [probeRegistration(long.base)],
    };
    const walker = substrate.createDirectoryWalker(options);
    const info = new OffloadedInfoService(options, thread, {
      allowedHosts: [],
      egressAllow: ['127.0.0.1'],
    });
    let walkDone = 0;
    let seenAtEnd: Array<{ readonly path: string; readonly cookie: string }> = [];
    const walking = walker.walk(PROBE_ID).then((entries): readonly unknown[] => {
      walkDone = performance.now();
      return entries;
    });
    try {
      // Wait until the walk is inside its first slow hop, then ask for info.
      while (!(await long.seen()).some((r) => r.path === '/dir/count')) {
        await new Promise<void>((resolve): void => {
          setTimeout(resolve, 20);
        });
      }
      const asked = performance.now();
      const result = await info.getInfo(PROBE_ID, `${long.base}/manga/quickrot-during-walk`);
      const infoMs = performance.now() - asked;
      expect(result.title).toBe('Probe Title');
      expect(walkDone).toBe(0); // the walk is still running
      // About one page (the hop in flight, <= 600 ms) + the info op's own
      // engine start and hop — not the rest of the walk (8 more pages =
      // 4.8 s; measured ~1.4 s with the yield, 2.6 s+ without it).
      expect(infoMs).toBeLessThan(3 * SLOW_MS);
    } finally {
      await walking.catch((): undefined => undefined);
      seenAtEnd = await long.seen();
      long.stop();
    }
    expect(await walking).toHaveLength(LONG_PAGES);
    // The info op's rotation (sid=v2) interleaved with the walk: the
    // walk's later pages sent it and the walk never reverted it.
    expect(seenAtEnd.at(-1)).toEqual({ path: `/dir/page-${String(LONG_PAGES - 1)}`, cookie: 'sid=v2' });
    expect((await states.forModule(PROBE_ID)).cookies.get('sid')).toBe('v2');
  }, 60_000);

  it('a typed walk failure crosses the thread as the same CatalogFallbackError', async (): Promise<void> => {
    const states = new ModuleStateService();
    const walker = substrate.createDirectoryWalker(common((id) => states.forModule(id)));
    await expect(walker.walk('f'.repeat(32))).rejects.toMatchObject({
      name: 'CatalogFallbackError',
      kind: 'fallback_unavailable',
    });
  }, 30_000);

  it('a login against a 600 ms origin never delays a 1 ms timer by more than 50 ms', async (): Promise<void> => {
    const states = new ModuleStateService();
    const login = substrate.createLoginSession(common((id) => states.forModule(id)));
    await origin.reset();
    const lag = startLagProbe();
    const started = performance.now();
    const outcome = await login.login(PROBE_ID, { enabled: true, username: 'alice', password: 'pw' });
    const elapsed = performance.now() - started;
    const worst = await lag.stop();
    await login.dispose();

    expect(outcome).toEqual({ status: 2, cookies: 'token-alice' });
    expect((await origin.seen()).map((r) => r.path)).toEqual(['/login']);
    expect(elapsed).toBeGreaterThanOrEqual(SLOW_MS - 50);
    expect(worst).toBeLessThan(MAX_LAG_MS);
    expect(mainThreadSends).toBe(0);
    // F4: the session cookie landed in the module's shared jar
    expect((await states.forModule(PROBE_ID)).cookies.get('sid')).toBe('login-session');
  }, 60_000);

  it('a login failure keeps the typed ApiError envelope', async (): Promise<void> => {
    const states = new ModuleStateService();
    const login = substrate.createLoginSession(common((id) => states.forModule(id)));
    await expect(
      login.login('f'.repeat(32), { enabled: true, username: 'a', password: 'b' }),
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
  }, 30_000);
});

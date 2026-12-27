/**
 * tla/EngineState F1/F2/F3/F7 regressions through the REAL engine
 * worker (EngineThread + wasmoon + the probe module + an out-of-process
 * origin): the module cookie jar has no lost updates.
 *
 * Old behaviour (each `it` failed on it): the main thread snapshotted
 * the jar when it POSTED an op and merged the worker's whole jar back
 * (upsert only), so a queued op sent — and then wrote back — a cookie
 * the site had already rotated, and deletions never reached the jar.
 * Now an op reads the jar when it starts executing (a chapter session
 * before every call) and only its own changes are applied, in order.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EngineThread,
  OffloadedInfoService,
  offloadEngineSubstrate,
} from '../../../src/engine/services/engine-thread.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { DeltaCookieJar } from '../../../src/engine/shims/http-cookies.js';
import { ModuleStateService, type ModuleSharedState } from '../../../src/engine/state/module-state.js';
import type { ModuleRuntime } from '../../../src/engine/services/module-runtime.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import type { TaskWriter } from '../../../src/engine/services/download-ports.js';
import { PROBE_ID, probeRegistration, startProbeOrigin, type ProbeOrigin } from './engine-state-fixture.js';

let origin: ProbeOrigin;
let thread: EngineThread;

beforeAll(async (): Promise<void> => {
  origin = await startProbeOrigin(50);
  thread = new EngineThread({ allowedHosts: [], egressAllow: ['127.0.0.1'] });
}, 30_000);

afterAll((): void => {
  thread.dispose();
  origin.stop();
});

function engineOptions(moduleState: (id: string) => Promise<ModuleSharedState>) {
  return {
    luaRoot: origin.luaRoot,
    modules: (): readonly RegistrationRecord[] => [probeRegistration(origin.base)],
    transport: { send: (): never => { throw new Error('main-thread transport must not be used'); } },
    egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
    hostFactory: createLuaHostFactory(),
    moduleState,
  };
}

async function freshJar(entries: Record<string, string>): Promise<{
  states: ModuleStateService;
  info: OffloadedInfoService;
  jar: ModuleSharedState['cookies'];
}> {
  const states = new ModuleStateService();
  const jar = (await states.forModule(PROBE_ID)).cookies;
  for (const [name, value] of Object.entries(entries)) {
    jar.set(name, value);
  }
  const info = new OffloadedInfoService(engineOptions((id) => states.forModule(id)), thread, {
    allowedHosts: [],
    egressAllow: ['127.0.0.1'],
  });
  return { states, info, jar };
}

async function cookieSentTo(path: string): Promise<string | undefined> {
  return (await origin.seen()).find((r) => r.path === path)?.cookie;
}

describe('F1/F7: a queued op never sends or reverts a cookie rotated before it ran', (): void => {
  it('two concurrent GetInfo ops: B sends the rotated sid=v2 and the jar keeps v2', async (): Promise<void> => {
    const { info, jar } = await freshJar({ sid: 'v1' });
    await origin.reset();
    // Both are posted while the jar holds v1; the worker runs A first
    // (the site rotates sid -> v2), B is queued behind it.
    const a = info.getInfo(PROBE_ID, `${origin.base}/manga/rot-a`);
    const b = info.getInfo(PROBE_ID, `${origin.base}/manga/plain-b`);
    await Promise.all([a, b]);
    expect(await cookieSentTo('/manga/rot-a')).toBe('sid=v1');
    expect(await cookieSentTo('/manga/plain-b')).toBe('sid=v2');
    expect(jar.get('sid')).toBe('v2');
    // and the NEXT request carries it too
    await info.getInfo(PROBE_ID, `${origin.base}/manga/plain-c`);
    expect(await cookieSentTo('/manga/plain-c')).toBe('sid=v2');
    expect(jar.get('sid')).toBe('v2');
  }, 30_000);

  it('a failing op still lands the cookie the site set before it failed, and never a stale echo', async (): Promise<void> => {
    const { info, jar } = await freshJar({ sid: 'v1', other: 'keep' });
    await origin.reset();
    // A: the site answers with Set-Cookie sid=v3, then the module fails.
    const a = info.getInfo(PROBE_ID, `${origin.base}/manga/fail-after-a`);
    // B (queued behind A) fails too: connection refused, no cookie.
    const b = info.getInfo(PROBE_ID, 'http://127.0.0.1:9/manga/dead');
    await expect(a).rejects.toMatchObject({ status: 502 });
    await expect(b).rejects.toMatchObject({ status: 502 });
    expect(jar.get('sid')).toBe('v3');
    expect(jar.get('other')).toBe('keep');
  }, 30_000);
});

describe('F3: a long-lived chapter session re-reads the jar before every call', (): void => {
  it('GetPageNumber after a GetInfo rotation sends v2 and does not merge the create-time v1 back', async (): Promise<void> => {
    const { states, info, jar } = await freshJar({ sid: 'v1' });
    const substrate = offloadEngineSubstrate({} as ModuleRuntime, thread);
    const hooks = await substrate.createDownloadHooks(PROBE_ID, engineOptions((id) => states.forModule(id)));
    await info.getInfo(PROBE_ID, `${origin.base}/manga/rot-c`);
    expect(jar.get('sid')).toBe('v2');
    await origin.reset();
    const task: TaskWriter = {
      pageLinks: [],
      pageContainerLinks: [],
      fileNames: [],
      pageNumber: 0,
      link: `${origin.base}/manga/probe/c001`,
    };
    await expect(hooks.getPageNumber(task, task.link)).resolves.toBe(true);
    expect(await cookieSentTo('/manga/probe/c001')).toBe('sid=v2');
    expect(jar.get('sid')).toBe('v2');
    await hooks.dispose();
    expect(jar.get('sid')).toBe('v2');
  }, 30_000);
});

describe('F2: deleted cookies stay deleted', (): void => {
  it('a module-side ClearCookies on the worker reaches the shared jar; a queued stale op does not resurrect it', async (): Promise<void> => {
    const { info, jar } = await freshJar({ sid: 'v1', cf_clearance: 'old' });
    await origin.reset();
    const a = info.getInfo(PROBE_ID, `${origin.base}/manga/logout-a`);
    const b = info.getInfo(PROBE_ID, `${origin.base}/manga/plain-after-logout`);
    await Promise.all([a, b]);
    expect(await cookieSentTo('/manga/logout-a')).toBe('');
    expect(await cookieSentTo('/manga/plain-after-logout')).toBe('');
    expect(jar.size).toBe(0);
  }, 30_000);

  // FMD2: the cookie manager parses Max-Age/Expires (httpcookiemanager.pas:146-155) and drops an
  // expired cookie before building a request (:273-274); synapse stores a response cookie with
  // `Values[sn] := sv` (synapse/httpsend.pas:793), which deletes the entry for an empty value.
  it.each([
    ['Set-Cookie: sid=; Max-Age=0', 'expire'],
    ['PHP: sid=deleted; expires=1970; Max-Age=0', 'phpdel'],
    ['sid=gone; Expires in the past', 'pastdate'],
  ])('a site-deleted cookie (%s) is deleted, never sent again, never resurrected', async (_label, kind): Promise<void> => {
    const { info, jar } = await freshJar({ sid: 'v1', other: 'keep' });
    await origin.reset();
    const a = info.getInfo(PROBE_ID, `${origin.base}/manga/${kind}-a`);
    const b = info.getInfo(PROBE_ID, `${origin.base}/manga/plain-after-${kind}`);
    await Promise.all([a, b]);
    expect(await cookieSentTo(`/manga/${kind}-a`)).toBe('sid=v1; other=keep');
    expect(await cookieSentTo(`/manga/plain-after-${kind}`)).toBe('other=keep');
    expect(jar.snapshotSync().entries).toEqual({ other: 'keep' });
  }, 30_000);
});

describe('DeltaCookieJar + SharedCookieJar.applyDelta (the merge unit)', (): void => {
  it('records only the op\'s own writes and deletions; untouched names are not in the delta', (): void => {
    const jar = new DeltaCookieJar([['sid', 'v1'], ['cf_clearance', 'c1'], ['lang', 'en']]);
    jar.set('sid', 'v2');
    jar.remove('cf_clearance');
    expect(jar.takeDelta()).toEqual({ set: [['sid', 'v2']], removed: ['cf_clearance'] });
    jar.clear();
    jar.addServerCookie('cf_clearance=c2; Path=/');
    expect(jar.takeDelta()).toEqual({ set: [['cf_clearance', 'c2']], removed: ['sid', 'lang'] });
    jar.reseed([['a', '1']]);
    expect(jar.takeDelta()).toEqual({ set: [], removed: [] });
    jar.addServerCookie('a=deleted; Max-Age=0');
    jar.addServerCookie('b=');
    expect(jar.takeDelta()).toEqual({ set: [], removed: ['a', 'b'] });
    expect(jar.size).toBe(0);
  });

  it('the shared jar applies Set-Cookie deletions too (main-side writers)', async (): Promise<void> => {
    const states = new ModuleStateService();
    const jar = (await states.forModule(PROBE_ID)).cookies;
    jar.set('sid', 'v1');
    jar.set('keep', 'k');
    jar.addServerCookie('sid=deleted; expires=Thu, 01-Jan-1970 00:00:01 GMT; Max-Age=0');
    jar.addServerCookie('keep=k2; Max-Age=3600; Expires=Fri, 01 Jan 2100 00:00:00 GMT');
    expect(jar.snapshotSync().entries).toEqual({ keep: 'k2' });
  });

  it('applying a stale op\'s delta never touches names it did not write', async (): Promise<void> => {
    const states = new ModuleStateService();
    const jar = (await states.forModule(PROBE_ID)).cookies;
    jar.set('sid', 'v2');
    jar.set('cf_clearance', 'gone');
    jar.applyDelta({ set: [['lang', 'en']], removed: ['cf_clearance'] });
    expect(jar.snapshotSync().entries).toEqual({ sid: 'v2', lang: 'en' });
  });
});

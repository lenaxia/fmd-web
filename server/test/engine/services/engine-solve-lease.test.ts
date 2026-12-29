/**
 * Story 48 — TLA+ EngineState F6 / FixSolveLease: at most ONE anti-bot
 * solve in flight per module across the engine threads, and the thread
 * that waited reuses the solve's result.
 *
 * Before: each engine worker thread built its own sidecar executor; the
 * executor's one-call-at-a-time guard is per instance, so two threads
 * that hit the same module's challenge (in production: the interactive
 * thread's info/download op and the walk thread's directory walk) each
 * sent a solve — two in flight, two `/v1` calls (MC_P5_solver). Now the
 * module's solve lease (engine/state/bypass-lease.ts, shared memory)
 * admits one; the other blocks on it and takes the published solution.
 *
 * Everything runs through the production seam: real EngineThread
 * workers, the offload substrate, wasmoon, the `subprocess` shim
 * (RunCommandHide → solveSync, the cloudflare.lua webdriver path) and a
 * fake FlareSolverr in its own thread that counts concurrent solves.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { EngineJarLedger, EngineThread, offloadEngineSubstrate } from '../../../src/engine/services/engine-thread.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { ModuleStateService, type ModuleSharedState } from '../../../src/engine/state/module-state.js';
import { createModuleRuntime } from '../../../src/engine/services/module-runtime.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import { bypassLeaseHolder, moduleBypassLeases } from '../../../src/engine/state/bypass-lease.js';

const MODULE_ID = 'b1a5e00000000000000000000000048a';
const MODULE_NAME = 'SolveLeaseProbe';
const SOLVE_MS = 800;
// a private literal, explicitly allow-listed (loopback targets are always refused)
const TARGET = 'http://10.255.255.1/manga/challenged';
/** A second host of the SAME module (a mirror, an API host). */
const OTHER_HOST_TARGET = 'http://10.255.255.2/manga/challenged';

interface SidecarStats {
  readonly v1Calls: number;
  readonly maxInFlight: number;
}

const SIDECAR_SCRIPT = `
(async () => {
  const { parentPort } = await import('node:worker_threads');
  const http = await import('node:http');
  let v1Calls = 0, inFlight = 0, maxInFlight = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      v1Calls++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', solution: {
          url: String(body.url || ''), status: 200, headers: {}, response: '<html>cleared</html>',
          cookies: [{ name: 'cf_clearance', value: 'solve-' + v1Calls + '-for-' + new URL(String(body.url)).hostname, domain: new URL(String(body.url)).hostname, path: '/', expires: 1800000000, httpOnly: true, secure: false, sameSite: 'Lax' }],
          userAgent: 'MockBrowser/1.0',
        } }));
      }, ${String(SOLVE_MS)});
    });
  });
  server.listen(0, '127.0.0.1', () => parentPort.postMessage({ type: 'ready', port: server.address().port }));
  parentPort.on('message', () => parentPort.postMessage({ type: 'stats', stats: { v1Calls, maxInFlight } }));
})();
`;

/** GetInfo runs the cloudflare.lua webdriver shape: RunCommandHide(python, script, URL). */
const MODULE_LUA = `
function Init()
  local m = NewWebsiteModule()
  m.ID = '${MODULE_ID}'
  m.Name = '${MODULE_NAME}'
  m.RootURL = 'http://127.0.0.1:9'
  m.Category = 'English'
  m.OnGetInfo = 'GetInfo'
end

function GetInfo()
  MANGAINFO.URL = URL
  local subprocess = require 'fmd.subprocess'
  local ok, out, err = subprocess.RunCommandHide('python', 'cloudflare.py', URL)
  if ok and string.find(out, 'cf_clearance', 1, true) then
    local s, h = string.match(out, 'solve%-(%d+)%-for%-([%d%.]+)')
    MANGAINFO.Title = 'solved by ' .. tostring(s)
    MANGAINFO.Authors = tostring(h)
    return no_error
  end
  MANGAINFO.Title = 'unsolved: ' .. tostring(err)
  return no_error
end
`;

const registration: RegistrationRecord = {
  id: MODULE_ID,
  name: MODULE_NAME,
  rootURL: 'http://127.0.0.1:9',
  category: 'English',
  accountSupport: false,
  options: [],
  capabilities: {
    requires_subprocess: true,
    requires_browser: true,
    bypass_python_gated: false,
    requires_imagepuzzle: false,
    requires_mangafoxwatermark: false,
    events: ['GetInfo'],
    known_broken_flags: [],
    live_scrape_fallback: false,
  },
  file: `${MODULE_NAME}.lua`,
};

let sidecar: Worker;
let sidecarBase = '';
let luaRoot = '';
let threads: EngineThread[] = [];

async function stats(): Promise<SidecarStats> {
  return new Promise((resolve): void => {
    const onMessage = (m: { type: string; stats?: SidecarStats }): void => {
      if (m.type === 'stats' && m.stats !== undefined) {
        sidecar.off('message', onMessage);
        resolve(m.stats);
      }
    };
    sidecar.on('message', onMessage);
    sidecar.postMessage({ type: 'stats' });
  });
}

beforeAll(async (): Promise<void> => {
  sidecar = new Worker(SIDECAR_SCRIPT, { eval: true });
  const port = await new Promise<number>((resolve, reject): void => {
    sidecar.on('message', (m: { type: string; port?: number }): void => {
      if (m.type === 'ready' && m.port !== undefined) resolve(m.port);
    });
    sidecar.on('error', reject);
  });
  sidecarBase = `http://127.0.0.1:${String(port)}`;
  luaRoot = mkdtempSync(join(tmpdir(), 'solve-lease-'));
  mkdirSync(join(luaRoot, 'modules'), { recursive: true });
  writeFileSync(join(luaRoot, 'modules', `${MODULE_NAME}.lua`), MODULE_LUA);
  const ledger = new EngineJarLedger();
  const options = { allowedHosts: ['127.0.0.1', '10.255.255.1', '10.255.255.2'], egressAllow: ['127.0.0.1'], bypassUrl: sidecarBase, jarLedger: ledger };
  // the production topology: an interactive thread and a walk thread
  threads = [
    new EngineThread({ ...options, name: 'test-engine' }),
    new EngineThread({ ...options, name: 'test-engine-walk' }),
  ];
  await Promise.all(threads.map((t) => t.call('ping')));
}, 30_000);

afterAll(async (): Promise<void> => {
  for (const t of threads) t.dispose();
  await sidecar.terminate();
  rmSync(luaRoot, { recursive: true, force: true });
});

describe('story 48: one anti-bot solve per module across the engine threads (EngineState F6)', (): void => {
  it('two threads hit the same challenge at once: ONE sidecar solve, never two in flight, and the waiter reuses its solution', async (): Promise<void> => {
    const states = new ModuleStateService();
    const opts = {
      luaRoot,
      hostFactory: createLuaHostFactory(),
      modules: (): readonly RegistrationRecord[] => [registration],
      transport: { send: (): never => { throw new Error('main-thread transport must not be used'); } },
      egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
      moduleState: (id: string): Promise<ModuleSharedState> => states.forModule(id),
    };
    const infos = threads.map((t) => offloadEngineSubstrate(createModuleRuntime(), t).createInfoService(opts));
    const results = await Promise.all(infos.map((info) => info.getInfo(MODULE_ID, TARGET)));
    const s = await stats();
    expect(s.maxInFlight).toBe(1);
    expect(s.v1Calls).toBe(1);
    // both threads got THE solve's clearance
    expect(results.map((r) => r.title)).toEqual(['solved by 1', 'solved by 1']);
    expect(bypassLeaseHolder(moduleBypassLeases.cellsFor(MODULE_ID))).toBe(0);
  }, 30_000);

  it('review B2: a solve for host A is never reused for host B of the same module — B solves itself, still one solve at a time', async (): Promise<void> => {
    const states = new ModuleStateService();
    const opts = {
      luaRoot,
      hostFactory: createLuaHostFactory(),
      modules: (): readonly RegistrationRecord[] => [registration],
      transport: { send: (): never => { throw new Error('main-thread transport must not be used'); } },
      egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
      moduleState: (id: string): Promise<ModuleSharedState> => states.forModule(id),
    };
    const before = await stats();
    const infos = threads.map((t) => offloadEngineSubstrate(createModuleRuntime(), t).createInfoService(opts));
    const results = await Promise.all([
      (infos[0] as (typeof infos)[number]).getInfo(MODULE_ID, TARGET),
      (infos[1] as (typeof infos)[number]).getInfo(MODULE_ID, OTHER_HOST_TARGET),
    ]);
    const after = await stats();
    expect(after.v1Calls - before.v1Calls).toBe(2); // each host got its own solve
    expect(after.maxInFlight).toBe(1); // ...one at a time
    // each request carries the clearance solved for ITS host
    expect(results.map((r) => r.authors)).toEqual(['10.255.255.1', '10.255.255.2']);
    expect(new Set(results.map((r) => r.title)).size).toBe(2);
  }, 30_000);

  it('after the solve ends the lease is free again: a later challenge solves anew', async (): Promise<void> => {
    const states = new ModuleStateService();
    const info = offloadEngineSubstrate(createModuleRuntime(), threads[0] as EngineThread).createInfoService({
      luaRoot,
      hostFactory: createLuaHostFactory(),
      modules: (): readonly RegistrationRecord[] => [registration],
      transport: { send: (): never => { throw new Error('main-thread transport must not be used'); } },
      egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
      moduleState: (id: string): Promise<ModuleSharedState> => states.forModule(id),
    });
    const before = (await stats()).v1Calls;
    const result = await info.getInfo(MODULE_ID, TARGET);
    expect(result.title).toBe(`solved by ${String(before + 1)}`);
    expect((await stats()).v1Calls).toBe(before + 1);
  }, 30_000);
});

/**
 * tla/EngineState F4 regression: login cookies reach later module
 * requests, and survive a restart.
 *
 * Old behaviour: the assembly built the login session WITHOUT the
 * module's shared jar, so the session cookie the site set during
 * OnLogin lived in a per-request jar and died with the engine; the
 * sealed account row was the only copy and nothing ever read it back.
 * Login reported success and changed nothing.
 *
 * Now (production wiring: offloaded login over the shared jar, the
 * account service with `moduleStateSessionJar`): the next GetInfo
 * carries `sid=login-session`, and after tearing down the engine thread,
 * the module-state service and the account service and building them
 * again over the same app.db (+ `restoreSessions()`, which buildRuntime
 * runs at boot) it still does.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EngineThread,
  OffloadedInfoService,
  offloadEngineSubstrate,
} from '../../../src/engine/services/engine-thread.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { ModuleStateService, type ModuleSharedState } from '../../../src/engine/state/module-state.js';
import { createModuleRuntime } from '../../../src/engine/services/module-runtime.js';
import { LoopbackHttpTransport } from '../../../src/engine/shims/http-transport.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import { SqliteAccountStore } from '../../../src/accounts/account-store.js';
import { SqliteAccountService } from '../../../src/accounts/account-service.js';
import { openSecret } from '../../../src/accounts/secret-box.js';
import { moduleStateSessionJar } from '../../../src/runtime/account-session-jar.js';
import { PROBE_ID, probeRegistration, startProbeOrigin, type ProbeOrigin } from './engine-state-fixture.js';

const SECRET = 'engine-state-login-secret';

let origin: ProbeOrigin;
let dir: string;

beforeAll(async (): Promise<void> => {
  origin = await startProbeOrigin(50);
  dir = mkdtempSync(join(tmpdir(), 'engine-state-login-'));
}, 30_000);

afterAll((): void => {
  origin.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** One "runtime": the same pieces buildRuntime wires, over one app.db. */
function bootRuntime(): {
  readonly accounts: SqliteAccountService;
  readonly info: OffloadedInfoService;
  readonly jar: () => Promise<ModuleSharedState['cookies']>;
  readonly store: SqliteAccountStore;
  stop(): void;
} {
  const db = new Database(join(dir, 'app.db'));
  const thread = new EngineThread({ allowedHosts: [], egressAllow: ['127.0.0.1'] });
  const states = new ModuleStateService();
  const moduleState = (id: string): Promise<ModuleSharedState> => states.forModule(id);
  const substrate = offloadEngineSubstrate(createModuleRuntime(), thread);
  const transport = new LoopbackHttpTransport({ allowedHosts: [] });
  const common = {
    luaRoot: origin.luaRoot,
    hostFactory: createLuaHostFactory(),
    modules: (): readonly RegistrationRecord[] => [probeRegistration(origin.base)],
    transport,
    egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
    moduleState,
  };
  const store = new SqliteAccountStore(db);
  const accounts = new SqliteAccountService({
    store,
    secret: (): string => SECRET,
    sessionJar: moduleStateSessionJar(moduleState),
    loginDriver: substrate.createLoginSession(common),
  });
  const info = new OffloadedInfoService(common, thread, { allowedHosts: [], egressAllow: ['127.0.0.1'] });
  return {
    accounts,
    info,
    store,
    jar: async () => (await states.forModule(PROBE_ID)).cookies,
    stop: (): void => {
      thread.dispose();
      transport.dispose();
      db.close();
    },
  };
}

async function cookieSentTo(path: string): Promise<string | undefined> {
  return (await origin.seen()).find((r) => r.path === path)?.cookie;
}

describe('EngineState F4: a module login reaches later requests and survives a restart', (): void => {
  it('login → GetInfo carries the login cookie → restart → GetInfo still carries it', async (): Promise<void> => {
    const first = bootRuntime();
    try {
      first.accounts.upsert({ moduleId: PROBE_ID, username: 'alice', password: 'pw' });
      const view = await first.accounts.login(PROBE_ID);
      expect(view.status).toBe('asValid');
      expect((await first.jar()).get('sid')).toBe('login-session');

      await origin.reset();
      await first.info.getInfo(PROBE_ID, `${origin.base}/manga/after-login`);
      expect(await cookieSentTo('/manga/after-login')).toBe('sid=login-session');

      // The durable copy is sealed (no plaintext session in app.db).
      const row = first.store.get(PROBE_ID);
      expect(row?.jarEnc).not.toContain('login-session');
      expect(openSecret(row?.jarEnc ?? '', SECRET)).toBe('sid=login-session');
    } finally {
      first.stop();
    }

    const second = bootRuntime();
    try {
      expect((await second.jar()).get('sid')).toBe(''); // a fresh, empty jar
      expect(await second.accounts.restoreSessions()).toEqual([PROBE_ID]);
      await origin.reset();
      await second.info.getInfo(PROBE_ID, `${origin.base}/manga/after-restart`);
      expect(await cookieSentTo('/manga/after-restart')).toBe('sid=login-session');
    } finally {
      second.stop();
    }
  }, 60_000);

  it('a disabled account is not restored (its jar is sealed, but not merged back)', async (): Promise<void> => {
    const runtime = bootRuntime();
    try {
      runtime.accounts.upsert({ moduleId: PROBE_ID, username: 'alice', password: 'pw', enabled: true });
      await runtime.accounts.login(PROBE_ID);
      expect(runtime.store.get(PROBE_ID)?.jarEnc).not.toBe('');
      expect(await runtime.accounts.restoreSessions()).toEqual([PROBE_ID]);
      runtime.accounts.upsert({ moduleId: PROBE_ID, username: 'alice', enabled: false });
      expect(await runtime.accounts.restoreSessions()).toEqual([]);
    } finally {
      runtime.stop();
    }
  }, 30_000);

  it('buildRuntime wires the login over the shared jar and restores sessions at boot', (): void => {
    const src = readFileSync(
      fileURLToPath(new URL('../../../src/runtime/assembly.ts', import.meta.url)),
      'utf8',
    );
    const start = src.indexOf('const accounts = new SqliteAccountService({');
    const block = src.slice(start, src.indexOf('const services: ApiServices', start));
    expect(block).toContain('sessionJar: moduleStateSessionJar(moduleState)');
    expect(block).toMatch(/createLoginSession\(\{[\s\S]*?\n\s+moduleState,/);
    expect(block).toContain('await accounts.restoreSessions()');
  });
});

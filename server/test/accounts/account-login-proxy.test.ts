/**
 * Account login rides the module's proxy (operator review F4 scope: a
 * login carries credentials, so it is the LAST hop that may go direct).
 * Hermetic: the transport records every hop instead of opening sockets,
 * so the assertion is exactly "which proxy did the engine hand the
 * transport" — the routing itself is pinned by the transport tests.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EgressPolicy } from '../../src/engine/shims/http-egress.js';
import type { HttpTransportPort, RawHttpRequest, RawHttpResult } from '../../src/engine/shims/http-transport.js';
import type { RegistrationRecord } from '../../src/engine/registry/capabilities.js';
import { EngineLoginSession } from '../../src/engine/services/account-session.js';
import { createLuaHostFactory } from '../../src/engine/lua/host.js';

const MOCK_ID = 'feedfacefeedfacefeedfacefeedface';

const MOCK_MODULE = `
function Init()
  local m = NewWebsiteModule()
  m.ID             = 'feedfacefeedfacefeedfacefeedface'
  m.Name           = 'MockProxyLogin'
  m.RootURL        = 'https://mocklogin.example'
  m.Category       = 'Manga'
  m.AccountSupport = true
  m.OnLogin        = 'Login'
end

function Login()
  if HTTP.POST('https://mocklogin.example/login', 'user=' .. MODULE.Account.Username) then
    MODULE.Account.Status = asValid
  else
    MODULE.Account.Status = asInvalid
  end
  return true
end
`;

function registration(): RegistrationRecord {
  return {
    id: MOCK_ID,
    name: 'MockProxyLogin',
    rootURL: 'https://mocklogin.example',
    category: 'Manga',
    accountSupport: true,
    options: [],
    file: 'MockProxyLogin.lua',
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: ['Login'],
      known_broken_flags: [],
      live_scrape_fallback: false,
    },
  };
}

function recordingTransport(): HttpTransportPort & { readonly seen: RawHttpRequest[] } {
  const seen: RawHttpRequest[] = [];
  return {
    seen,
    send(request: RawHttpRequest): RawHttpResult {
      seen.push(request);
      return { ok: true, error: '', status: 200, statusText: 'OK', headers: [], setCookie: [], body: new Uint8Array([0x6f, 0x6b]) };
    },
  };
}

describe('EngineLoginSession honors the settings proxy', (): void => {
  let luaRoot: string;

  beforeAll((): void => {
    luaRoot = mkdtempSync(join(tmpdir(), 'fmd-login-proxy-'));
    mkdirSync(join(luaRoot, 'modules'), { recursive: true });
    writeFileSync(join(luaRoot, 'modules', 'MockProxyLogin.lua'), MOCK_MODULE);
  });

  afterAll((): void => {
    rmSync(luaRoot, { recursive: true, force: true });
  });

  it('every login hop carries the module proxy', async (): Promise<void> => {
    const transport = recordingTransport();
    const session = new EngineLoginSession({
      luaRoot,
      hostFactory: createLuaHostFactory(),
      modules: (): readonly RegistrationRecord[] => [registration()],
      transport,
      egress: new EgressPolicy({ allow: ['mocklogin.example'] }),
      proxyFor: () => ({ type: 'SOCKS5', host: '127.0.0.1', port: '1099', user: '', pass: '' }),
    });
    try {
      const outcome = await session.login(MOCK_ID, { enabled: true, username: 'u', password: 'p' });
      expect(outcome.status).toBe(2);
    } finally {
      await session.dispose();
    }
    expect(transport.seen.map((r) => r.url)).toEqual(['https://mocklogin.example/login']);
    expect(transport.seen[0]?.proxy).toEqual({ type: 'SOCKS5', host: '127.0.0.1', port: '1099', user: '', pass: '' });
  }, 60_000);
});

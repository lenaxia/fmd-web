import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createProxiedFetch,
  OUTBOUND_REFUSED,
  OutboundPolicies,
  OutboundPolicy,
  OutboundRefusedError,
  withEnforcedProxy,
} from '../../../src/engine/shims/outbound-policy.js';
import {
  ALLOW_HOSTS_FIX_HINT,
  allowListRefusal,
  type HttpTransportPort,
  type RawHttpRequest,
  type RawHttpResult,
} from '../../../src/engine/shims/http-transport.js';
import { ModuleImageDownloader } from '../../../src/engine/services/image-fetch.js';
import { transportFor } from '../../../src/engine/services/engine-thread-worker.js';
import {
  deadPort,
  socks5,
  startCountingOrigin,
  startMiniSocks5,
  type CountingOrigin,
  type MiniSocks5,
} from './outbound-fixtures.js';

/**
 * Outbound fails closed (operator review F4 + NEW-3; NORTHSTAR §3
 * "module-validated outbound"). Loopback only: the origin, the dead
 * proxy port and the SOCKS5 proxy all bind 127.0.0.1; off-list hosts are
 * refused before any DNS lookup or socket.
 */

let origin: CountingOrigin;
let proxy: MiniSocks5;
let dead: number;

beforeAll(async (): Promise<void> => {
  origin = await startCountingOrigin();
  proxy = await startMiniSocks5();
  dead = await deadPort();
});

afterAll(async (): Promise<void> => {
  await proxy.close();
  await origin.close();
});

function recording(): HttpTransportPort & { readonly seen: RawHttpRequest[] } {
  const seen: RawHttpRequest[] = [];
  return {
    seen,
    send(request: RawHttpRequest): RawHttpResult {
      seen.push(request);
      return { ok: true, error: '', status: 200, statusText: 'OK', headers: [], setCookie: [], body: new Uint8Array(1) };
    },
  };
}

function request(url: string, extra: Partial<RawHttpRequest> = {}): RawHttpRequest {
  return { method: 'GET', url, headers: {}, body: '', timeoutMs: 5000, ...extra };
}

describe('OutboundPolicy.check (allow-list + SSRF guard)', (): void => {
  it('loopback is always allowed; other hosts need an exact FMD_HTTP_ALLOW_HOSTS entry', (): void => {
    const policy = new OutboundPolicy({ allowedHosts: ['mangapill.com'] });
    expect(policy.check('http://127.0.0.1:9/x').allowed).toBe(true);
    expect(policy.check('https://mangapill.com/manga/1').allowed).toBe(true);
    const refused = policy.check('https://cdn.readdetectiveconan.com/file/1.jpg');
    expect(refused.allowed).toBe(false);
    // [v0.5 integration] the allow-list refusal is the ONE template
    // (allowListRefusal: names the variable AND the fix; its
    // `loopback transport refuses` prefix keeps it a platform refusal
    // for availability); other policy refusals keep OUTBOUND_REFUSED.
    expect(refused.reason).toBe(allowListRefusal('cdn.readdetectiveconan.com'));
    expect(refused.reason).toContain('FMD_HTTP_ALLOW_HOSTS');
    expect(refused.reason).toContain(ALLOW_HOSTS_FIX_HINT);
    expect(policy.check('ftp://mangapill.com/x').reason).toContain(OUTBOUND_REFUSED);
  });

  it('`*` opens public hosts but never private/link-local literals', (): void => {
    const policy = new OutboundPolicy({ allowedHosts: ['*'] });
    expect(policy.check('https://any.example/x').allowed).toBe(true);
    expect(policy.check('http://169.254.169.254/latest/meta-data').allowed).toBe(false);
    expect(policy.check('http://10.0.0.5/x').allowed).toBe(false);
  });

  it('refuses non-http schemes and an off-list proxy host', (): void => {
    expect(new OutboundPolicy().check('file:///etc/passwd').allowed).toBe(false);
    const viaRemoteProxy = new OutboundPolicy({
      allowedHosts: ['site.test'],
      proxy: { type: 'SOCKS5', host: '203.0.113.9', port: '1080', user: '', pass: '' },
    });
    const verdict = viaRemoteProxy.check('https://site.test/x');
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe(allowListRefusal('203.0.113.9', 'proxy host'));
  });
});

describe('OutboundPolicy.enforce (the synchronous §5.4 transport)', (): void => {
  it('pins the settings proxy on every hop, overriding the HTTP object state', (): void => {
    const inner = recording();
    const wrapped = new OutboundPolicy({ proxy: socks5(dead) }).enforce(inner);
    wrapped.send(request('http://127.0.0.1:1/a'));
    wrapped.send(request('http://127.0.0.1:1/b', { proxy: { type: 'HTTP', host: '127.0.0.1', port: '2', user: '', pass: '' } }));
    expect(inner.seen.map((r) => r.proxy)).toEqual([
      { type: 'SOCKS5', host: '127.0.0.1', port: String(dead), user: '', pass: '' },
      { type: 'SOCKS5', host: '127.0.0.1', port: String(dead), user: '', pass: '' },
    ]);
  });

  it('a refused hop never reaches the transport', (): void => {
    const inner = recording();
    const result = new OutboundPolicy({ allowedHosts: ['site.test'] }).enforce(inner).send(request('http://other.test/'));
    expect(result.ok).toBe(false);
    expect(result.error).toBe(allowListRefusal('other.test'));
    // [story 25] typed at the refusal: the failure becomes cause `policy`
    expect(result.refused).toBe(true);
    expect(inner.seen).toHaveLength(0);
  });

  it('withEnforcedProxy (installShims seam): pins when set, passes through when direct', (): void => {
    const inner = recording();
    withEnforcedProxy(inner, socks5(dead)).send(request('http://127.0.0.1:1/'));
    withEnforcedProxy(inner, null).send(request('http://127.0.0.1:1/'));
    withEnforcedProxy(inner, { type: '', host: '', port: '', user: '', pass: '' }).send(request('http://127.0.0.1:1/'));
    expect(inner.seen.map((r) => r.proxy?.port)).toEqual([String(dead), undefined, undefined]);
  });

  it('engine worker transportFor: a dead proxy fails the hop and the origin sees no connection', (): void => {
    // Every worker op (info, chapter hooks, probe — and the walk/login
    // ops story 13 moves onto this thread) builds its transport here.
    const before = origin.connections();
    const transport = transportFor({
      luaRoot: '/nonexistent',
      modules: [],
      allowedHosts: [],
      egressAllow: ['127.0.0.1', 'localhost', '::1'],
      proxy: { type: 'SOCKS5', host: '127.0.0.1', port: String(dead), user: '', pass: '' },
    });
    const result = transport.send(request(`${origin.base}/img/1.png`));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('proxy connect failed');
    expect(result.error).toContain(String(dead));
    expect(origin.connections()).toBe(before);
  });
});

describe('OutboundPolicy.fetch (async: page images, covers)', (): void => {
  it('direct loopback fetch works (control)', async (): Promise<void> => {
    const response = await new OutboundPolicy().fetch(`${origin.base}/img/control.png`);
    expect(response.status).toBe(200);
    expect(origin.paths()).toContain('/img/control.png');
  });

  it('a dead SOCKS5 proxy fails the fetch with a proxy error; nothing goes direct', async (): Promise<void> => {
    const before = origin.connections();
    const policy = new OutboundPolicy({ proxy: socks5(dead) });
    await expect(policy.fetch(`${origin.base}/img/dead.png`)).rejects.toThrow(
      new RegExp(`proxy request failed via SOCKS5 proxy 127\\.0\\.0\\.1:${String(dead)}`),
    );
    expect(origin.connections()).toBe(before);
    expect(origin.paths()).not.toContain('/img/dead.png');
    await policy.close();
  });

  it('a live SOCKS5 proxy carries the fetch', async (): Promise<void> => {
    const policies = new OutboundPolicies({ allowedHosts: [], proxyFor: () => socks5(proxy.port) });
    const response = await policies.forModule('m').fetch(`${origin.base}/img/via-proxy.png`);
    expect(response.status).toBe(200);
    expect(proxy.targets()).toContain(`127.0.0.1:${String(origin.port)}`);
    await policies.dispose();
  });

  it('SOCKS5 resolves the origin name at the PROXY (socks5h semantics): no local lookup, no DNS leak', async (): Promise<void> => {
    const policies = new OutboundPolicies({ allowedHosts: [], proxyFor: () => socks5(proxy.port) });
    const response = await policies.forModule('m').fetch(`http://localhost:${String(origin.port)}/img/remote-dns.png`);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    // DOMAINNAME CONNECT: the proxy got the name, not a locally resolved IP
    expect(proxy.targets()).toContain(`localhost:${String(origin.port)}`);
    await policies.dispose();
  });

  it('every redirect hop is re-checked: an off-list target is refused', async (): Promise<void> => {
    const policy = new OutboundPolicy({ allowedHosts: [] });
    const target = encodeURIComponent('http://cdn.offlist.test/img/1.png');
    await expect(policy.fetch(`${origin.base}/redirect?to=${target}`)).rejects.toBeInstanceOf(OutboundRefusedError);
  });

  it('a cross-origin redirect drops Cookie/Authorization; a same-origin one keeps them (PR #1 review note 1)', async (): Promise<void> => {
    const seen: { path: string; headers: Record<string, string | string[] | undefined> }[] = [];
    const server = createHttpServer((req, res): void => {
      seen.push({ path: req.url ?? '', headers: { ...req.headers } });
      const port = (server.address() as AddressInfo).port;
      if (req.url === '/start') {
        res.writeHead(302, { location: `http://127.0.0.1:${String(port)}/same` }).end();
      } else if (req.url === '/same') {
        // 127.0.0.1 → localhost: same server, DIFFERENT origin.
        res.writeHead(302, { location: `http://localhost:${String(port)}/cross` }).end();
      } else {
        res.writeHead(200).end('ok');
      }
    });
    await new Promise<void>((resolve): void => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await new OutboundPolicy().fetch(`http://127.0.0.1:${String(port)}/start`, {
        headers: { Cookie: 'session=site-a', Authorization: 'Basic eDp5', Referer: 'https://site-a.example/', 'User-Agent': 'fmd' },
      });
      expect(response.status).toBe(200);
      const byPath = Object.fromEntries(seen.map((entry) => [entry.path, entry.headers]));
      expect(byPath['/same']?.['cookie']).toBe('session=site-a');
      expect(byPath['/same']?.['authorization']).toBe('Basic eDp5');
      expect(byPath['/cross']?.['cookie']).toBeUndefined();
      expect(byPath['/cross']?.['authorization']).toBeUndefined();
      expect(byPath['/cross']?.['user-agent']).toBe('fmd');
    } finally {
      await new Promise<void>((resolve): void => {
        server.close((): void => resolve());
      });
    }
  });

  it('redirects are capped at FMD2 FMaxRedirect (5)', async (): Promise<void> => {
    let url = `${origin.base}/img/end.png`;
    for (let i = 0; i < 6; i += 1) {
      url = `${origin.base}/redirect?to=${encodeURIComponent(url)}`;
    }
    await expect(new OutboundPolicy().fetch(url)).rejects.toThrow('too many redirects');
  });
});

describe('ModuleImageDownloader under the policy (NEW-3)', (): void => {
  function downloader(outbound?: OutboundPolicy): ModuleImageDownloader {
    const controller = new AbortController();
    return new ModuleImageDownloader({
      limiter: { acquire: async () => () => undefined },
      cancel: { cancelled: false, reason: undefined, signal: controller.signal, cancel: () => undefined },
      retryCount: 1,
      timeoutMs: 5000,
      ...(outbound !== undefined ? { outbound } : {}),
    });
  }

  it('dead proxy: the image fails with the proxy error and the origin is never contacted', async (): Promise<void> => {
    const before = origin.connections();
    const result = await downloader(new OutboundPolicy({ proxy: socks5(dead) })).download(`${origin.base}/img/p1.png`);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('proxy request failed via SOCKS5');
    expect(origin.connections()).toBe(before);
  });

  it('allow-list excludes the image host: refused once, never retried', async (): Promise<void> => {
    const result = await downloader(new OutboundPolicy({ allowedHosts: ['mangapill.com'] })).download(
      'https://cdn.readdetectiveconan.com/file/mangap/1.jpeg',
    );
    expect(result.ok).toBe(false);
    expect(result.refused).toBe(true);
    expect(result.error).toContain(allowListRefusal('cdn.readdetectiveconan.com'));
  });

  it('unwired default is loopback-only: an external image host is refused', async (): Promise<void> => {
    const result = await downloader().download('https://images.example/1.jpg');
    expect(result.refused).toBe(true);
    const ok = await downloader().download(`${origin.base}/img/default.png`);
    expect(ok.ok).toBe(true);
  });
});

describe('createProxiedFetch (platform sync: GitHub module tree + FMD2-DB catalogs)', (): void => {
  it('a live SOCKS5 proxy carries the request; clearing the proxy goes direct (read per request)', async (): Promise<void> => {
    let current: ReturnType<typeof socks5> | undefined = socks5(proxy.port);
    const platform = createProxiedFetch(() => current);
    try {
      const via = await platform.fetch(`${origin.base}/img/sync-via-proxy.png`, { redirect: 'follow' });
      expect(via.status).toBe(200);
      expect(proxy.targets()).toContain(`127.0.0.1:${String(origin.port)}`);
      const targetsBefore = proxy.targets().length;
      current = undefined;
      const direct = await platform.fetch(`${origin.base}/img/sync-direct.png`, { redirect: 'follow' });
      expect(direct.status).toBe(200);
      expect(proxy.targets().length).toBe(targetsBefore);
    } finally {
      await platform.close();
    }
  });

  it('a dead proxy fails closed with a proxy-named error; the origin sees nothing', async (): Promise<void> => {
    const platform = createProxiedFetch(() => socks5(dead));
    try {
      const before = origin.connections();
      await expect(platform.fetch(`${origin.base}/img/sync-dead.png`, {})).rejects.toThrow(
        `proxy request failed via SOCKS5 proxy 127.0.0.1:${String(dead)}`,
      );
      expect(origin.connections()).toBe(before);
    } finally {
      await platform.close();
    }
  });
});

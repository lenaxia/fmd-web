// @vitest-environment node
/**
 * Required reverse proxy (owner ruling 2026-12-27; story 20). The
 * threat model lives in /workspace/fmd-web-wip/evidence and
 * docs/REVERSE-PROXY.md §Threat model; every row has a test here:
 *
 *   T1 direct exposure          — untrusted peer refused (HTTP + WS), actionable body
 *   T2 cross-site writes        — text/plain + multipart CSRF cannot rotate the token / set the proxy
 *   T3 DNS rebinding            — foreign Host refused (loopback + via proxy, incl. spoofed X-Forwarded-Host)
 *   T4 cross-site WebSocket     — foreign Origin upgrade refused
 *   T5 clickjacking             — frame-ancestors / X-Frame-Options on every response
 *   T6 spoofed X-Forwarded-*    — ignored from any peer that is not a trusted proxy
 *   (T7 secret disclosure via GET /api/settings: settings-secrets.test.ts)
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import {
  NetworkGuard,
  NetworkGuardConfigError,
  loadNetworkGuardConfig,
  normalizePeer,
  type GuardRequest,
  type GuardVerdict,
} from '../../src/api/network-guard.js';
import { buildHarness, expectEnvelope } from './helpers.js';
import { respondAsync } from '../../src/main.js';
import { attachWebSocketHub, type WsAttachment } from '../../src/api/ws/attach.js';
import { wsAdmission } from '../../src/api/network-guard.js';
import { WsHub } from '../../src/api/ws/hub.js';
import { refusalLogger } from '../../src/runtime/assembly.js';
import { buildSettingsJson } from '../import/fmd2-fixtures.js';
import { InMemoryModuleService, InMemorySettingsService } from '../../src/api/services.js';

const PROXY_IP = '172.29.53.10';
const PUBLIC = 'https://fmd.example.com';

function guard(env: Record<string, string> = {}, resolve?: (name: string) => Promise<readonly string[]>): NetworkGuard {
  return new NetworkGuard(loadNetworkGuardConfig(env), resolve !== undefined ? { resolve } : {});
}

function req(over: Partial<GuardRequest> & { headers?: IncomingHttpHeaders } = {}): GuardRequest {
  return {
    remoteAddress: '127.0.0.1',
    method: 'GET',
    url: '/api/settings',
    headers: { host: 'localhost:3000' },
    ...over,
  };
}

function refused(verdict: GuardVerdict): { status: number; reason: string; message: string } {
  expect(verdict.ok).toBe(false);
  if (verdict.ok) {
    throw new Error('admitted');
  }
  return verdict;
}

describe('network guard config (FMD_TRUSTED_PROXIES / FMD_PUBLIC_ORIGIN / FMD_ALLOW_DIRECT)', (): void => {
  it('parses IPs, CIDRs and hostnames; normalizes origins', (): void => {
    const config = loadNetworkGuardConfig({
      FMD_TRUSTED_PROXIES: '10.0.0.5, 172.16.0.0/12 fd00::/8 proxy',
      FMD_PUBLIC_ORIGIN: 'https://FMD.example.com/, http://fmd.lan:8080',
    });
    expect(config.trustedProxyCidrs).toEqual(['10.0.0.5/32', '172.16.0.0/12', 'fd00::/8']);
    expect(config.trustedProxyHosts).toEqual(['proxy']);
    expect(config.publicOrigins).toEqual(['https://fmd.example.com', 'http://fmd.lan:8080']);
    expect(config.allowDirect).toBe(false);
    expect(loadNetworkGuardConfig({}).trustedProxyCidrs).toEqual([]);
    expect(loadNetworkGuardConfig({ FMD_ALLOW_DIRECT: '1' }).allowDirect).toBe(true);
  });

  it('fails closed on malformed or all-trusting values (never silently widens)', (): void => {
    for (const env of [
      { FMD_TRUSTED_PROXIES: '0.0.0.0/0' },
      { FMD_TRUSTED_PROXIES: '::/0' },
      { FMD_TRUSTED_PROXIES: '10.0.0.0/33' },
      { FMD_TRUSTED_PROXIES: '10.0.0.0/x' },
      { FMD_TRUSTED_PROXIES: 'http://proxy' },
      { FMD_PUBLIC_ORIGIN: 'fmd.example.com' },
      { FMD_PUBLIC_ORIGIN: 'https://fmd.example.com/app' },
      { FMD_PUBLIC_ORIGIN: 'ftp://fmd.example.com' },
      { FMD_ALLOW_DIRECT: 'yes' },
    ]) {
      expect((): unknown => loadNetworkGuardConfig(env), JSON.stringify(env)).toThrow(NetworkGuardConfigError);
    }
  });

  it('normalizes IPv4-mapped and zoned peers', (): void => {
    expect(normalizePeer('::ffff:10.1.2.3')).toBe('10.1.2.3');
    expect(normalizePeer('FE80::1%eth0')).toBe('fe80::1');
  });
});

describe('T1 direct exposure — peer admission', (): void => {
  it('refuses a non-loopback, non-trusted peer with a message naming the setting and the docs', async (): Promise<void> => {
    const verdict = refused(await guard().check(req({ remoteAddress: '192.168.1.50', headers: { host: '192.168.1.5:3000' } })));
    expect(verdict.status).toBe(403);
    expect(verdict.reason).toBe('untrusted_peer');
    expect(verdict.message).toContain('FMD_TRUSTED_PROXIES');
    expect(verdict.message).toContain('docs/REVERSE-PROXY.md');
    expect(verdict.message).toContain('192.168.1.50');
  });

  it('admits loopback (v4, v6, v4-mapped) and configured proxies (CIDR + hostname)', async (): Promise<void> => {
    const g = guard({ FMD_TRUSTED_PROXIES: `${PROXY_IP}, proxy`, FMD_PUBLIC_ORIGIN: PUBLIC }, async (name) => (name === 'proxy' ? ['172.29.53.11'] : []));
    for (const remoteAddress of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) {
      expect((await g.check(req({ remoteAddress }))).ok, remoteAddress).toBe(true);
    }
    const pub = { host: 'fmd.example.com' };
    expect((await g.check(req({ remoteAddress: PROXY_IP, headers: pub }))).ok).toBe(true);
    expect((await g.check(req({ remoteAddress: '::ffff:172.29.53.11', headers: pub }))).ok).toBe(true);
    expect(refused(await g.check(req({ remoteAddress: '172.29.53.12', headers: pub }))).reason).toBe('untrusted_peer');
  });

  it('re-resolves a trusted hostname when the proxy container moves; an unresolvable name trusts nobody', async (): Promise<void> => {
    let now = 0;
    let address = '172.29.0.2';
    let failing = false;
    const g = new NetworkGuard(loadNetworkGuardConfig({ FMD_TRUSTED_PROXIES: 'proxy', FMD_PUBLIC_ORIGIN: PUBLIC }), {
      now: (): number => now,
      resolve: async (): Promise<readonly string[]> => {
        if (failing) {
          throw new Error('ENOTFOUND');
        }
        return [address];
      },
    });
    expect((await g.check(req({ remoteAddress: '172.29.0.2', headers: { host: 'fmd.example.com' } }))).ok).toBe(true);
    address = '172.29.0.9';
    now = 5_000; // past the miss-refresh throttle
    expect((await g.check(req({ remoteAddress: '172.29.0.9', headers: { host: 'fmd.example.com' } }))).ok).toBe(true);
    failing = true;
    now = 60_000;
    refused(await g.check(req({ remoteAddress: '172.29.0.9', headers: { host: 'fmd.example.com' } })));
  });

  it('keeps /healthz and /readyz reachable for probes from anywhere (GET/HEAD only)', async (): Promise<void> => {
    const g = guard();
    for (const url of ['/healthz', '/readyz', '/healthz?x=1']) {
      expect((await g.check(req({ remoteAddress: '10.9.8.7', url, headers: { host: 'pod' } }))).ok).toBe(true);
    }
    refused(await g.check(req({ remoteAddress: '10.9.8.7', url: '/healthz', method: 'POST', headers: { host: 'pod' } })));
    refused(await g.check(req({ remoteAddress: '10.9.8.7', url: '/healthz', upgrade: true, headers: { host: 'pod' } })));
  });

  it('FMD_ALLOW_DIRECT=1 admits any peer, flagged as direct; Origin checks still apply', async (): Promise<void> => {
    const g = guard({ FMD_ALLOW_DIRECT: '1' });
    const verdict = await g.check(req({ remoteAddress: '192.168.1.50', headers: { host: '192.168.1.5:3000' } }));
    expect(verdict).toMatchObject({ ok: true, direct: true });
    const csrf = refused(
      await g.check(
        req({
          remoteAddress: '192.168.1.50',
          method: 'POST',
          headers: { host: '192.168.1.5:3000', origin: 'https://evil.example' },
        }),
      ),
    );
    expect(csrf.reason).toBe('cross_origin');
  });

  it('a peer with no address is refused (never treated as loopback)', async (): Promise<void> => {
    refused(await guard().check(req({ remoteAddress: undefined })));
    refused(await guard().check(req({ remoteAddress: 'unknown-peer' })));
  });
});

describe('T3 DNS rebinding — Host validation', (): void => {
  it('a loopback client must use a loopback name (a rebound attacker domain is refused with 421)', async (): Promise<void> => {
    const g = guard();
    for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'fmd.localhost', 'localhost']) {
      expect((await g.check(req({ headers: { host } }))).ok, host).toBe(true);
    }
    const verdict = refused(await g.check(req({ headers: { host: 'attacker.example:3000' } })));
    expect(verdict.status).toBe(421);
    expect(verdict.reason).toBe('host_not_allowed');
    refused(await g.check(req({ headers: {} })));
    refused(await g.check(req({ headers: { host: 'a b' } })));
  });

  it('through a trusted proxy with FMD_PUBLIC_ORIGIN pinned, only the public host is served', async (): Promise<void> => {
    const g = guard({ FMD_TRUSTED_PROXIES: PROXY_IP, FMD_PUBLIC_ORIGIN: PUBLIC });
    const via = (headers: IncomingHttpHeaders): GuardRequest => req({ remoteAddress: PROXY_IP, headers });
    expect((await g.check(via({ host: 'fmd.example.com' }))).ok).toBe(true);
    expect((await g.check(via({ host: 'fmd.example.com:443' }))).ok).toBe(true);
    expect((await g.check(via({ host: 'app:3000', 'x-forwarded-host': 'fmd.example.com' }))).ok).toBe(false);
    expect((await g.check(via({ host: '127.0.0.1:3000', 'x-forwarded-host': 'fmd.example.com' }))).ok).toBe(true);
    const verdict = refused(await g.check(via({ host: 'attacker.example' })));
    expect(verdict.status).toBe(421);
    expect(verdict.message).toContain('FMD_PUBLIC_ORIGIN');
    refused(await g.check(via({ host: 'fmd.example.com', 'x-forwarded-host': 'attacker.example' })));
    refused(await g.check(via({ host: 'fmd.example.com:8443' })));
  });

  it('a rebound page that adds its own X-Forwarded-Host is still refused (raw Host is checked too)', async (): Promise<void> => {
    // Worst case: the proxy runs on the same machine and loopback is trusted.
    const g = guard({ FMD_TRUSTED_PROXIES: '127.0.0.1', FMD_PUBLIC_ORIGIN: PUBLIC });
    const verdict = refused(
      await g.check(req({ headers: { host: 'attacker.example:3000', 'x-forwarded-host': 'fmd.example.com' } })),
    );
    expect(verdict.status).toBe(421);
  });

  it('PR #3 review finding 2: a trusted proxy without FMD_PUBLIC_ORIGIN refuses to boot (no derived host from X-Forwarded-Host)', (): void => {
    for (const env of [
      { FMD_TRUSTED_PROXIES: '127.0.0.1' },
      { FMD_TRUSTED_PROXIES: '172.17.0.1' },
      { FMD_TRUSTED_PROXIES: 'proxy' },
      { FMD_TRUSTED_PROXIES: PROXY_IP, FMD_ALLOW_DIRECT: '1' },
    ]) {
      expect((): unknown => loadNetworkGuardConfig(env), JSON.stringify(env)).toThrow(NetworkGuardConfigError);
      expect((): unknown => loadNetworkGuardConfig(env), JSON.stringify(env)).toThrow(
        /FMD_PUBLIC_ORIGIN is required when FMD_TRUSTED_PROXIES is set .*e\.g\. FMD_PUBLIC_ORIGIN=https:\/\/fmd\.example\.com/,
      );
    }
    // A hand-built config cannot bypass it either.
    expect(
      (): unknown => new NetworkGuard({ trustedProxyCidrs: ['127.0.0.1/32'], trustedProxyHosts: [], publicOrigins: [], allowDirect: false }),
    ).toThrow(NetworkGuardConfigError);
    // Loopback-only (no proxy) still needs no origin.
    expect(loadNetworkGuardConfig({}).publicOrigins).toEqual([]);
  });

  it('PR #3 review finding 2 (regression): a rebound page on a trusted loopback peer cannot pick its own X-Forwarded-Host', async (): Promise<void> => {
    // The review's live repro: loopback trusted, page at attacker.example
    // rebound to 127.0.0.1, sends Host + XFH = attacker.example. With the
    // origin now mandatory, both the read and the rotate are refused.
    const g = guard({ FMD_TRUSTED_PROXIES: '127.0.0.1', FMD_PUBLIC_ORIGIN: 'http://localhost:8080' });
    const rebound = { host: 'attacker.example:3120', 'x-forwarded-host': 'attacker.example:3120' };
    expect(refused(await g.check(req({ url: '/api/settings/api-token', headers: rebound }))).status).toBe(421);
    expect(
      refused(
        await g.check(
          req({
            method: 'POST',
            url: '/api/settings/api-token/regenerate',
            headers: { ...rebound, origin: 'http://attacker.example:3120', 'content-type': 'text/plain' },
          }),
        ),
      ).status,
    ).toBe(421);
    // …and a rebound page that sets XFH to the REAL public host is still refused (raw Host check).
    refused(await g.check(req({ headers: { host: 'attacker.example:3120', 'x-forwarded-host': 'localhost:8080' } })));
    // The real local proxy is served.
    expect((await g.check(req({ headers: { host: 'localhost:8080', 'x-forwarded-host': 'localhost:8080' } }))).ok).toBe(true);
  });

  it('a malformed IPv4-mapped CIDR fails with the config error, not a RangeError (review note 3)', (): void => {
    expect((): unknown => loadNetworkGuardConfig({ FMD_TRUSTED_PROXIES: '::ffff:10.0.0.0/104', FMD_PUBLIC_ORIGIN: PUBLIC })).not.toThrow();
    expect(loadNetworkGuardConfig({ FMD_TRUSTED_PROXIES: '::ffff:10.0.0.0/104', FMD_PUBLIC_ORIGIN: PUBLIC }).trustedProxyCidrs).toEqual(['10.0.0.0/8']);
    expect((): unknown => loadNetworkGuardConfig({ FMD_TRUSTED_PROXIES: '::ffff:10.0.0.0/64', FMD_PUBLIC_ORIGIN: PUBLIC })).toThrow(NetworkGuardConfigError);
  });
});

describe('T6 spoofed X-Forwarded-* from untrusted peers', (): void => {
  it('a loopback client that is NOT a configured proxy cannot pick its host via X-Forwarded-Host', async (): Promise<void> => {
    const g = guard({ FMD_PUBLIC_ORIGIN: PUBLIC });
    // XFH ignored → the raw Host decides: attacker host → refused.
    refused(await g.check(req({ headers: { host: 'attacker.example', 'x-forwarded-host': 'fmd.example.com' } })));
    // XFH ignored → raw loopback Host is fine; the spoofed XFH changes nothing.
    expect((await g.check(req({ headers: { host: 'localhost:3000', 'x-forwarded-host': 'attacker.example' } }))).ok).toBe(true);
  });

  it('under FMD_ALLOW_DIRECT a direct peer’s X-Forwarded-Host is ignored, so it cannot satisfy the Origin check', async (): Promise<void> => {
    const g = guard({ FMD_ALLOW_DIRECT: '1', FMD_PUBLIC_ORIGIN: PUBLIC });
    refused(
      await g.check(
        req({ remoteAddress: '192.168.1.50', headers: { host: 'evil.example', 'x-forwarded-host': 'fmd.example.com' } }),
      ),
    );
  });
});

describe('T2/T4 Origin validation (state-changing requests + WS upgrades)', (): void => {
  const g = guard({ FMD_TRUSTED_PROXIES: PROXY_IP, FMD_PUBLIC_ORIGIN: PUBLIC });
  const post = (headers: IncomingHttpHeaders, method = 'POST'): GuardRequest =>
    req({ remoteAddress: PROXY_IP, method, headers: { host: 'fmd.example.com', ...headers } });

  it('refuses a foreign Origin, Origin: null, and a cross-site/same-site fetch with no Origin', async (): Promise<void> => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      expect(refused(await g.check(post({ origin: 'https://evil.example' }, method))).reason).toBe('cross_origin');
    }
    refused(await g.check(post({ origin: 'null' })));
    refused(await g.check(post({ origin: 'http://fmd.example.com:8080' })));
    refused(await g.check(post({ 'sec-fetch-site': 'cross-site' })));
    refused(await g.check(post({ 'sec-fetch-site': 'same-site' })));
  });

  it('admits the app’s own origin and non-browser clients (no Origin, no fetch metadata)', async (): Promise<void> => {
    expect((await g.check(post({ origin: PUBLIC, 'sec-fetch-site': 'same-origin' }))).ok).toBe(true);
    expect((await g.check(post({}))).ok).toBe(true);
    expect((await g.check(post({ 'sec-fetch-site': 'none' }))).ok).toBe(true);
    // Safe methods are never Origin-gated (a cross-site link navigation is fine).
    expect((await g.check(post({ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, 'GET'))).ok).toBe(true);
  });

  it('a loopback client may write from its own loopback origin, never from another site', async (): Promise<void> => {
    const local = guard();
    const write = (origin: string): GuardRequest =>
      req({ method: 'POST', headers: { host: '127.0.0.1:3000', origin } });
    expect((await local.check(write('http://127.0.0.1:3000'))).ok).toBe(true);
    refused(await local.check(write('http://127.0.0.1:5173')));
    refused(await local.check(write('https://evil.example')));
  });

  it('WS upgrades are Origin-checked even though they are GETs', async (): Promise<void> => {
    const upgrade = (origin?: string): GuardRequest =>
      req({
        remoteAddress: PROXY_IP,
        url: '/ws',
        upgrade: true,
        headers: { host: 'fmd.example.com', ...(origin !== undefined ? { origin } : {}) },
      });
    expect(refused(await g.check(upgrade('https://evil.example'))).reason).toBe('cross_origin');
    expect((await g.check(upgrade(PUBLIC))).ok).toBe(true);
    expect((await g.check(upgrade())).ok).toBe(true);
  });
});

// ── app level (buildApp onRequest hook, fastify.inject with a real peer address) ──

const EVIL = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };

async function multipartBody(): Promise<{ payload: Buffer; headers: Record<string, string> }> {
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(buildSettingsJson({ useProxy: true, proxyType: 'HTTP', proxyHost: '203.0.113.9', proxyPort: '8080' }))]),
    'settings.json',
  );
  form.append('selections', JSON.stringify({ favorites: false, settings: ['proxy'] }));
  const response = new Response(form);
  return {
    payload: Buffer.from(await response.arrayBuffer()),
    headers: { 'content-type': response.headers.get('content-type') ?? '' },
  };
}

function harness(env: Record<string, string> = {}): ReturnType<typeof buildHarness> {
  const modules = new InMemoryModuleService([]);
  const settings = new InMemorySettingsService(modules, '');
  settings.setApiToken('f'.repeat(64));
  return buildHarness({ settings, networkGuard: guard(env) });
}

describe('T2 cross-site writes through the app (text/plain + multipart)', (): void => {
  it('a cross-site text/plain POST cannot rotate the API token', async (): Promise<void> => {
    const h = harness();
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/settings/api-token/regenerate',
      headers: { host: 'localhost:3000', 'content-type': 'text/plain', ...EVIL },
      payload: '',
    });
    expect(res.statusCode).toBe(403);
    expect(expectEnvelope(res.json(), 'forbidden').details).toMatchObject({ reason: 'cross_origin', docs: 'docs/REVERSE-PROXY.md' });
    expect(h.settings.getApiToken()).toBe('f'.repeat(64));
  });

  it('a cross-site multipart import cannot set the global proxy (NEW-1)', async (): Promise<void> => {
    const h = harness();
    const body = await multipartBody();
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/import/fmd2/apply',
      payload: body.payload,
      headers: { host: 'localhost:3000', ...body.headers, ...EVIL },
    });
    expect(res.statusCode).toBe(403);
    expect(h.settings.get().proxy.host).toBe('');
    // Same request without the browser's cross-site markers (a local
    // script) goes through — the refusal above is the Origin check.
    const ok = await h.app.inject({
      method: 'POST',
      url: '/api/import/fmd2/apply',
      payload: body.payload,
      headers: { host: 'localhost:3000', ...body.headers },
    });
    expect(ok.statusCode).toBe(200);
    expect(h.settings.get().proxy.host).toBe('203.0.113.9');
  });

  it('a cross-site PUT /api/settings/* (text/plain, no Origin but Sec-Fetch-Site) changes nothing', async (): Promise<void> => {
    const h = harness();
    const before = h.settings.get();
    const res = await h.app.inject({
      method: 'PUT',
      url: '/api/settings/retention',
      headers: { host: 'localhost:3000', 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' },
      payload: '{"days":1}',
    });
    expect(res.statusCode).toBe(403);
    expect(h.settings.get()).toEqual(before);
  });

  it('a same-origin request through a trusted proxy works (token rotates)', async (): Promise<void> => {
    const h = harness({ FMD_TRUSTED_PROXIES: PROXY_IP, FMD_PUBLIC_ORIGIN: PUBLIC });
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/settings/api-token/regenerate',
      remoteAddress: PROXY_IP,
      headers: { host: 'fmd.example.com', origin: PUBLIC, 'sec-fetch-site': 'same-origin', 'x-forwarded-proto': 'https' },
    });
    expect(res.statusCode).toBe(200);
    expect(h.settings.getApiToken()).not.toBe('f'.repeat(64));
  });

  it('T1 at app level: an untrusted peer gets the actionable 403 even for the SPA/static GETs', async (): Promise<void> => {
    const h = harness();
    for (const url of ['/', '/api/settings', '/api/settings/api-token']) {
      const res = await h.app.inject({ method: 'GET', url, remoteAddress: '203.0.113.7', headers: { host: 'fmd.example.com' } });
      expect(res.statusCode, url).toBe(403);
      expect(res.payload).not.toContain('f'.repeat(64));
      expect(expectEnvelope(res.json(), 'forbidden').message).toContain('FMD_TRUSTED_PROXIES');
    }
  });
});

describe('T5 clickjacking — anti-framing headers on every response', (): void => {
  it('200, 404 and guard refusals all carry frame-ancestors none + X-Frame-Options DENY + nosniff', async (): Promise<void> => {
    const h = harness();
    const responses = [
      await h.app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'localhost' } }),
      await h.app.inject({ method: 'GET', url: '/nope', headers: { host: 'localhost' } }),
      await h.app.inject({ method: 'GET', url: '/api/settings', headers: { host: 'evil.example' } }),
      await h.app.inject({ method: 'GET', url: '/healthz', remoteAddress: '203.0.113.7', headers: { host: 'x' } }),
    ];
    expect(responses.map((r) => r.statusCode)).toEqual([200, 404, 421, 200]);
    for (const res of responses) {
      expect(res.headers['content-security-policy']).toBe("frame-ancestors 'none'");
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
  });
});

describe('refusal log', (): void => {
  it('logs one line per (peer, reason) per window', (): void => {
    const lines: string[] = [];
    let now = 0;
    const log = refusalLogger((line) => lines.push(line), () => now);
    const refusal = { ok: false as const, status: 403 as const, reason: 'untrusted_peer' as const, message: 'm', setting: 'FMD_TRUSTED_PROXIES', peer: '10.0.0.1' };
    log(refusal);
    log(refusal);
    log({ ...refusal, peer: '10.0.0.2' });
    now = 61_000;
    log(refusal);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('untrusted_peer from 10.0.0.1');
  });
});

// ── real sockets: the raw-http bridge + the /ws upgrade path (runtime-entry wiring) ──

/**
 * vitest is offline-guarded (corpus/test/setup/no-network.ts refuses any
 * non-loopback connect, even to this host's own interface), so a real
 * LAN peer cannot dial in here. Instead the client binds a DISTINCT
 * loopback source address and this shim maps it onto a LAN address
 * before the real guard runs: what is proven is that the raw-http
 * bridge and the /ws upgrade hand the guard the REAL TCP peer (not
 * light-my-request's 127.0.0.1 default) and render its refusal. The
 * evidence file records the same check live from a real LAN interface.
 */
const SIMULATED_LAN_SOURCE = '127.0.0.77';
const SIMULATED_LAN_PEER = '198.51.100.77';

class PeerMappingGuard extends NetworkGuard {
  readonly seen: (string | undefined)[] = [];
  override async check(request: GuardRequest): Promise<GuardVerdict> {
    this.seen.push(request.remoteAddress);
    const mapped = normalizePeer(request.remoteAddress ?? '') === SIMULATED_LAN_SOURCE ? SIMULATED_LAN_PEER : request.remoteAddress;
    return super.check({ ...request, remoteAddress: mapped });
  }
}

function mappingGuard(env: Record<string, string> = {}): PeerMappingGuard {
  return new PeerMappingGuard(loadNetworkGuardConfig(env));
}

interface RawServer {
  readonly port: number;
  close(): Promise<void>;
}

let running: RawServer | undefined;
afterEach(async (): Promise<void> => {
  await running?.close();
  running = undefined;
});

/** The runtime-entry shape: createServer → respondAsync, WS via attach + wsAdmission. */
async function startRaw(g: NetworkGuard): Promise<RawServer> {
  const h = buildHarness({ networkGuard: g });
  await h.app.ready();
  const hub = new WsHub({ tickIntervalMs: 0 });
  const server: Server = createServer((rq, rs): void => {
    void respondAsync(h.app, rq, rs);
  });
  const ws: WsAttachment = attachWebSocketHub(server, hub, { admit: wsAdmission(g) });
  await new Promise<void>((resolve): void => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: async (): Promise<void> => {
      ws.dispose();
      await new Promise<void>((resolve): void => {
        server.close((): void => resolve());
      });
      await h.app.close();
    },
  };
}

function get(
  host: string,
  port: number,
  path: string,
  localAddress?: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject): void => {
    const r = httpRequest(
      {
        host,
        port,
        path,
        method: 'GET',
        ...(localAddress !== undefined ? { localAddress } : {}),
        ...(headers !== undefined ? { headers } : {}),
      },
      (res): void => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer): void => {
          chunks.push(c);
        });
        res.on('end', (): void => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    r.on('error', reject);
    r.end();
  });
}

function upgrade(
  url: string,
  opts: { origin?: string; localAddress?: string; headers?: Record<string, string> } = {},
): Promise<{ opened: boolean; status?: number; body?: string }> {
  return new Promise((resolve): void => {
    const ws = new WebSocket(url, {
      ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.localAddress !== undefined ? { localAddress: opts.localAddress } : {}),
    });
    ws.once('open', (): void => {
      ws.close();
      resolve({ opened: true });
    });
    ws.once('unexpected-response', (_rq, res): void => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer): void => {
        chunks.push(c);
      });
      res.on('end', (): void => {
        resolve({ opened: false, status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    ws.once('error', (): void => {
      resolve({ opened: false });
    });
  });
}

describe('real sockets — the bridge hands the TCP peer to the guard', (): void => {
  it('loopback HTTP + WS work; a cross-origin WS upgrade from loopback is refused with the envelope', async (): Promise<void> => {
    running = await startRaw(guard());
    const base = `127.0.0.1:${String(running.port)}`;
    expect((await get('127.0.0.1', running.port, '/api/settings')).status).toBe(200);
    expect((await upgrade(`ws://${base}/ws`)).opened).toBe(true);
    expect((await upgrade(`ws://${base}/ws`, { origin: `http://${base}` })).opened).toBe(true);
    const cross = await upgrade(`ws://${base}/ws`, { origin: 'https://evil.example' });
    expect(cross).toMatchObject({ opened: false, status: 403 });
    expect(JSON.parse(cross.body ?? '{}')).toMatchObject({ error: { code: 'forbidden', details: { reason: 'cross_origin' } } });
  });

  it('the bridge passes the real TCP peer: a LAN peer is refused for HTTP and WS with an actionable message', async (): Promise<void> => {
    const g = mappingGuard();
    running = await startRaw(g);
    const http = await get('127.0.0.1', running.port, '/api/settings', SIMULATED_LAN_SOURCE);
    expect(g.seen.map((a) => normalizePeer(a ?? ''))).toContain(SIMULATED_LAN_SOURCE);
    expect(http.status).toBe(403);
    expect(http.body).toContain('FMD_TRUSTED_PROXIES');
    expect(http.body).toContain(SIMULATED_LAN_PEER);
    expect(JSON.parse(http.body)).toMatchObject({ error: { code: 'forbidden', details: { reason: 'untrusted_peer' } } });
    expect((await get('127.0.0.1', running.port, '/healthz', SIMULATED_LAN_SOURCE)).status).toBe(200);
    const ws = await upgrade(`ws://127.0.0.1:${String(running.port)}/ws`, { localAddress: SIMULATED_LAN_SOURCE });
    expect(ws).toMatchObject({ opened: false, status: 403 });
    expect(ws.body).toContain('FMD_TRUSTED_PROXIES');
  });

  it('the same peer listed in FMD_TRUSTED_PROXIES is admitted (HTTP + WS)', async (): Promise<void> => {
    running = await startRaw(mappingGuard({ FMD_TRUSTED_PROXIES: SIMULATED_LAN_PEER, FMD_PUBLIC_ORIGIN: PUBLIC }));
    const viaProxy = { host: 'app:3000', 'x-forwarded-host': 'fmd.example.com' };
    // The proxy keeps the public Host (Caddy/Traefik) — or rewrites it and sends XFH.
    expect((await get('127.0.0.1', running.port, '/api/settings', SIMULATED_LAN_SOURCE, { host: 'fmd.example.com' })).status).toBe(200);
    expect((await get('127.0.0.1', running.port, '/api/settings', SIMULATED_LAN_SOURCE, { host: '127.0.0.1:3000', 'x-forwarded-host': 'fmd.example.com' })).status).toBe(200);
    // A rewritten non-loopback upstream Host is refused (nginx needs `proxy_set_header Host $host`).
    expect((await get('127.0.0.1', running.port, '/api/settings', SIMULATED_LAN_SOURCE, viaProxy)).status).toBe(421);
    expect(
      (await upgrade(`ws://127.0.0.1:${String(running.port)}/ws`, { localAddress: SIMULATED_LAN_SOURCE, origin: PUBLIC, headers: { host: 'fmd.example.com' } })).opened,
    ).toBe(true);
  });
});

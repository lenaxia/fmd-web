import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * GAP-1 (story 64, acceptance-battery dry run on 32b9c7d): the Authentik
 * snippet had `trusted_proxies private_ranges` in its forward_auth, so
 * Caddy passed a LAN client's own X-Forwarded-Host to the outpost. The
 * outpost picks the application by that header: a client naming another
 * Authentik app it can pass (open paths, its own account) was authorized
 * and reached fmd-web unauthenticated (GET /api/settings → 200).
 *
 * Every SSO recipe, bundled (docker/caddy-auth/) and in
 * docs/REVERSE-PROXY.md, must hand the auth server forwarded headers taken
 * from the real request. The static leg checks the text of every recipe.
 * The live leg runs Caddy (CADDY_BIN or `caddy` on PATH; CI installs the
 * pinned 2.11.9 and sets FMD_REQUIRE_CADDY=1, so it cannot skip there) in
 * front of a stub auth server that, like the real outpost, authorizes by
 * X-Forwarded-Host, with and without a global `trusted_proxies`.
 */

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

type Vendor = 'authelia' | 'authentik' | 'oauth2-proxy';
const VENDORS: readonly Vendor[] = ['authelia', 'authentik', 'oauth2-proxy'];

/** The Caddy blocks of a recipe whose upstream is the auth server. */
function authBlocks(caddyfile: string): string[] {
  const lines = caddyfile.split('\n');
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    const opensAuth =
      line.startsWith('forward_auth ') ||
      /^reverse_proxy .*(authentik-server|oauth2-proxy|FMD_AUTH_UPSTREAM)/.test(line);
    if (!opensAuth) {
      continue;
    }
    if (!line.endsWith('{')) {
      blocks.push(line);
      continue;
    }
    let depth = 0;
    const body: string[] = [];
    for (let j = i; j < lines.length; j++) {
      const l = lines[j] ?? '';
      body.push(l);
      depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
      if (depth === 0) {
        break;
      }
    }
    blocks.push(body.join('\n'));
  }
  return blocks;
}

/** docs/REVERSE-PROXY.md code blocks of one language inside the SSO section. */
function docBlocks(lang: string): string[] {
  const doc = read('docs/REVERSE-PROXY.md');
  const sso = doc.slice(doc.indexOf('## Single sign-on'), doc.indexOf('## Threat model'));
  return [...sso.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map((m): string => m[1] ?? '');
}

function docCaddySnippet(vendor: Vendor): string {
  const uri = { authelia: '/api/authz/forward-auth', authentik: '/outpost.goauthentik.io/auth/caddy', 'oauth2-proxy': '/oauth2/auth' }[vendor];
  const found = docBlocks('caddyfile').filter((b): boolean => b.includes(`uri ${uri}`));
  expect(found, `docs/REVERSE-PROXY.md has one Caddy ${vendor} snippet`).toHaveLength(1);
  return found[0] ?? '';
}

const REQUIRED_FORWARD_AUTH = [
  'header_up X-Forwarded-Host {hostport}',
  'header_up X-Forwarded-Proto {scheme}',
  'header_up X-Forwarded-For {remote_host}',
  'header_up X-Original-URL {scheme}://{hostport}{uri}',
  'header_up X-Original-Method {method}',
];

describe('static: no SSO recipe forwards client-set X-Forwarded-* to the auth server', (): void => {
  const recipes: [string, string][] = [
    ...VENDORS.map((v): [string, string] => [`docker/caddy-auth/${v}.caddy`, read(`docker/caddy-auth/${v}.caddy`)]),
    ...VENDORS.map((v): [string, string] => [`docs/REVERSE-PROXY.md Caddy ${v}`, docCaddySnippet(v)]),
  ];

  for (const [name, text] of recipes) {
    it(`${name}: no trusted_proxies; every auth-server hop sets the forwarded headers`, (): void => {
      const code = text
        .split('\n')
        .filter((l): boolean => !l.trim().startsWith('#'))
        .join('\n');
      expect(code).not.toMatch(/trusted_proxies/);
      const blocks = authBlocks(code);
      expect(blocks.some((b): boolean => b.startsWith('forward_auth') || b.trim().startsWith('forward_auth'))).toBe(true);
      for (const block of blocks) {
        const required = block.trim().startsWith('forward_auth') ? REQUIRED_FORWARD_AUTH : REQUIRED_FORWARD_AUTH.slice(0, 3);
        for (const directive of required) {
          expect(block, `${name}: ${block.split('\n')[0] ?? ''}`).toContain(directive);
        }
      }
    });
  }

  it('docs Traefik forwardAuth never trusts forwarded headers', (): void => {
    const doc = read('docs/REVERSE-PROXY.md');
    expect(doc).not.toMatch(/trustForwardHeader:\s*true/);
    const yaml = docBlocks('yaml').filter((b): boolean => b.includes('forwardAuth:'));
    expect(yaml.length).toBeGreaterThan(0);
    for (const b of yaml) {
      expect(b).toMatch(/trustForwardHeader:\s*false/);
    }
  });

  it('docs nginx auth locations overwrite every forwarded header (auth_request passes the client headers on)', (): void => {
    const authLocations = docBlocks('nginx').flatMap((b): string[] =>
      [...b.matchAll(/location [^{]*\{([^}]*)\}/g)]
        .map((m): string => m[1] ?? '')
        .filter((body): boolean => /proxy_pass http:\/\/(authelia|authentik-server|oauth2-proxy)/.test(body)),
    );
    expect(authLocations.length).toBeGreaterThanOrEqual(2);
    for (const body of authLocations) {
      for (const h of ['X-Forwarded-Host $http_host', 'X-Forwarded-Proto $scheme', 'X-Forwarded-Uri $request_uri', 'X-Forwarded-For $remote_addr', 'X-Original-URL $scheme://$http_host$request_uri']) {
        expect(body, body).toContain(`proxy_set_header ${h};`);
      }
    }
  });
});

// ── live leg ────────────────────────────────────────────────────────────

function caddyBinary(): string | undefined {
  const candidates = [process.env['CADDY_BIN'], 'caddy'].filter((c): c is string => c !== undefined && c !== '');
  for (const bin of candidates) {
    if (spawnSync(bin, ['version'], { encoding: 'utf8' }).status === 0) {
      return bin;
    }
  }
  return undefined;
}

const caddy = caddyBinary();
const requireCaddy = process.env['FMD_REQUIRE_CADDY'] === '1';

it('a caddy binary is present when FMD_REQUIRE_CADDY=1 (CI)', (): void => {
  if (requireCaddy) {
    expect(caddy, 'FMD_REQUIRE_CADDY=1 but no caddy (CADDY_BIN / PATH)').toBeDefined();
  }
});

/** The host of another application the attacker can pass. */
const OPEN_HOST = 'open.fmd.test';

interface Seen {
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
}

/** Stub auth server: the documented forward-auth contracts, authorizing OPEN_HOST like a second, open app. */
function startStubAuth(seen: Seen[]): Promise<http.Server> {
  const server = http.createServer((req, res): void => {
    const path = new URL(req.url ?? '/', 'http://stub').pathname;
    seen.push({ path, headers: req.headers });
    const xfh = String(req.headers['x-forwarded-host'] ?? '');
    const open = xfh.split(':')[0] === OPEN_HOST;
    const reply = (status: number, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'text/plain', ...headers });
      res.end(`stub ${status}`);
    };
    if (path === '/outpost.goauthentik.io/auth/caddy') {
      // The outpost looks the application up by X-Forwarded-Host.
      return open ? reply(200, { 'X-Authentik-Username': 'anonymous-open-app' }) : reply(302, { Location: `http://${xfh}/outpost.goauthentik.io/start` });
    }
    if (path === '/api/authz/forward-auth') {
      // An access_control `policy: bypass` rule for another domain.
      return open ? reply(200, { 'Remote-User': 'anonymous' }) : reply(302, { Location: 'https://auth.fmd.test/' });
    }
    if (path === '/oauth2/auth') {
      return reply(open ? 202 : 401);
    }
    return reply(200);
  });
  return new Promise((resolve): void => {
    server.listen(0, '127.0.0.1', (): void => resolve(server));
  });
}

function startApp(hits: string[]): Promise<http.Server> {
  const server = http.createServer((req, res): void => {
    hits.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"fromApp":true}');
  });
  return new Promise((resolve): void => {
    server.listen(0, '127.0.0.1', (): void => resolve(server));
  });
}

const portOf = (s: http.Server): number => (s.address() as AddressInfo).port;

function freePort(): Promise<number> {
  return new Promise((resolve, reject): void => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', (): void => {
      const port = (s.address() as AddressInfo).port;
      s.close((): void => resolve(port));
    });
  });
}

async function waitListening(port: number, proc: ChildProcess, log: () => string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) {
      throw new Error(`caddy exited ${String(proc.exitCode)}: ${log()}`);
    }
    const up = await new Promise<boolean>((resolve): void => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', (): void => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', (): void => resolve(false));
    });
    if (up) {
      return;
    }
    await new Promise((r): void => {
      setTimeout(r, 50);
    });
  }
  throw new Error(`caddy did not listen on ${String(port)}: ${log()}`);
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

function get(port: number, path: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject): void => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res): void => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string): void => {
        body += c;
      });
      res.on('end', (): void => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** What a LAN client can put on its own request. */
const SPOOF = {
  'X-Forwarded-Host': OPEN_HOST,
  'X-Forwarded-Proto': 'https',
  'X-Forwarded-For': '203.0.113.9',
  'X-Original-URL': `https://${OPEN_HOST}/`,
  'X-Original-Method': 'GET',
};

type Source = 'bundled' | 'docs';
type Globals = 'default' | 'global-trusted_proxies';

const work = caddy !== undefined ? mkdtempSync(join(tmpdir(), 'fmd-sso-xfh-')) : '';

describe.skipIf(caddy === undefined)('live: a client-set X-Forwarded-Host never reaches the auth server (Caddy)', (): void => {
  const seen: Seen[] = [];
  const hits: string[] = [];
  let stub: http.Server | undefined;
  let app: http.Server | undefined;

  beforeAll(async (): Promise<void> => {
    stub = await startStubAuth(seen);
    app = await startApp(hits);
  });
  afterAll(async (): Promise<void> => {
    await Promise.all([stub, app].map((s): Promise<void> => new Promise((r): void => void (s ? s.close((): void => r()) : r()))));
    if (work !== '') {
      rmSync(work, { recursive: true, force: true });
    }
  });

  /** Caddyfile under test: the shipped one (as run-caddy.sh builds it) or the docs snippet, upstreams pointed at the stubs. */
  function config(source: Source, vendor: Vendor, globals: Globals, port: number, dir: string): { file: string; env: NodeJS.ProcessEnv } {
    const stubAddr = `127.0.0.1:${String(portOf(stub as http.Server))}`;
    const appAddr = `127.0.0.1:${String(portOf(app as http.Server))}`;
    const site = `http://fmd.test:${String(port)}`;
    const global = `{\n\tadmin off\n${globals === 'default' ? '' : '\tservers {\n\t\ttrusted_proxies static private_ranges\n\t}\n'}}\n`;
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir };
    let body: string;
    if (source === 'bundled') {
      const auth = join(dir, 'auth');
      cpSync(join(ROOT, 'docker/caddy-auth'), auth, { recursive: true });
      body = read('docker/Caddyfile')
        .replaceAll('/etc/caddy/auth/', `${auth}/`)
        .replace('reverse_proxy app:3000', `reverse_proxy ${appAddr}`);
      Object.assign(env, { FMD_SITE_ADDRESS: site, FMD_AUTH: vendor, FMD_AUTH_UPSTREAM: stubAddr });
    } else {
      body = docCaddySnippet(vendor)
        .replace(/^fmd\.example\.com \{/m, `${site} {`)
        .replace(/(http:\/\/)?(authelia:9091|authentik-server:9000|oauth2-proxy:4180)/g, stubAddr)
        .replace('reverse_proxy app:3000', `reverse_proxy ${appAddr}`);
    }
    const file = join(dir, 'Caddyfile');
    writeFileSync(file, global + body);
    return { file, env };
  }

  const cases: [Source, Vendor, Globals][] = [];
  for (const source of ['bundled', 'docs'] as const) {
    for (const vendor of VENDORS) {
      for (const globals of ['default', 'global-trusted_proxies'] as const) {
        cases.push([source, vendor, globals]);
      }
    }
  }

  for (const [source, vendor, globals] of cases) {
    it(`${source} ${vendor} (${globals}): spoofed X-Forwarded-Host is denied; the auth server sees the real request`, async (): Promise<void> => {
      const dir = mkdtempSync(join(work, `${source}-${vendor}-`));
      const port = await freePort();
      const { file, env } = config(source, vendor, globals, port, dir);
      let log = '';
      const proc = spawn(caddy ?? 'caddy', ['run', '--config', file, '--adapter', 'caddyfile'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      proc.stdout?.on('data', (c: Buffer): void => {
        log += c.toString();
      });
      proc.stderr?.on('data', (c: Buffer): void => {
        log += c.toString();
      });
      try {
        await waitListening(port, proc, (): string => log);
        const hostport = `fmd.test:${String(port)}`;
        seen.length = 0;
        hits.length = 0;

        const res = await get(port, '/api/settings', { Host: hostport, ...SPOOF });
        expect(hits, `the app was reached (${String(res.status)} ${res.body})`).toEqual([]);
        expect([302, 401]).toContain(res.status);

        const check = seen.find((s): boolean => /\/(auth\/caddy|forward-auth|oauth2\/auth)$/.test(s.path));
        expect(check, 'the auth server was asked').toBeDefined();
        const h = check?.headers ?? {};
        expect(h['x-forwarded-host']).toBe(hostport);
        expect(h['x-forwarded-proto']).toBe('http');
        expect(h['x-forwarded-for']).toBe('127.0.0.1');
        expect(h['x-forwarded-uri']).toBe('/api/settings');
        expect(h['x-original-url']).toBe(`http://${hostport}/api/settings`);

        // The auth server's own paths (outpost start/callback, oauth2 sign-in) get the real host too.
        const own = { authelia: undefined, authentik: '/outpost.goauthentik.io/start', 'oauth2-proxy': '/oauth2/sign_in' }[vendor];
        if (own !== undefined) {
          seen.length = 0;
          await get(port, own, { Host: hostport, ...SPOOF });
          expect(seen.map((s): string => s.path)).toEqual([own]);
          expect(seen[0]?.headers['x-forwarded-host']).toBe(hostport);
          expect(seen[0]?.headers['x-forwarded-proto']).toBe('http');
          expect(seen[0]?.headers['x-forwarded-for']).toBe('127.0.0.1');
        }
      } finally {
        proc.kill('SIGTERM');
        await new Promise<void>((r): void => {
          if (proc.exitCode !== null) {
            r();
          } else {
            proc.once('exit', (): void => r());
          }
        });
      }
    }, 30_000);
  }
});

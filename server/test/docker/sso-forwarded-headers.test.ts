import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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
 * The live legs run Caddy (CADDY_BIN or `caddy` on PATH) and nginx
 * (NGINX_BIN or `nginx` on PATH) in front of a stub auth server that, like
 * the real outpost, authorizes by X-Forwarded-Host (Authelia: by the
 * X-Original-URL / X-Forwarded-Host it is handed). CI installs both and
 * sets FMD_REQUIRE_CADDY=1 / FMD_REQUIRE_NGINX=1, so neither can skip
 * there. Each recipe gets the header spoof and the absolute-form spoof
 * (`GET http://<real host>/… HTTP/1.1` + `Host: <other app>`: PR #48
 * review, nginx's `$http_host` carried that Host to the auth server).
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
  'header_up X-Real-IP {remote_host}',
  'header_up -Forwarded',
  'header_up -X-Forwarded-Prefix',
  'header_up -X-Original-URI',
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

  it('docs nginx auth locations overwrite every forwarded header from $host (auth_request passes the client headers on)', (): void => {
    const authLocations = docBlocks('nginx').flatMap((b): string[] =>
      [...b.matchAll(/location [^{]*\{([^}]*)\}/g)]
        .map((m): string => m[1] ?? '')
        .filter((body): boolean => /proxy_pass http:\/\/(authelia|authentik-server|oauth2-proxy)/.test(body)),
    );
    expect(authLocations.length).toBeGreaterThanOrEqual(2);
    for (const body of authLocations) {
      const code = body
        .split('\n')
        .filter((l): boolean => !l.trim().startsWith('#'))
        .join('\n');
      // $http_host is the client's raw Host: an absolute-form request line
      // picks the server block while Host names another application.
      expect(code, code).not.toContain('$http_host');
      for (const h of [
        'X-Forwarded-Host $host',
        'X-Forwarded-Proto $scheme',
        'X-Forwarded-Uri $request_uri',
        'X-Forwarded-For $remote_addr',
        'X-Original-URL $scheme://$host$request_uri',
        'X-Real-IP $remote_addr',
        'Forwarded ""',
        'X-Forwarded-Prefix ""',
        'X-Original-URI ""',
      ]) {
        expect(code, code).toContain(`proxy_set_header ${h};`);
      }
    }
  });

  // PR #48 review (optional): the check above reads only the locations that
  // proxy_pass to the auth server. A sign-in redirect (`rd=$scheme://$http_host…`
  // in a named location) or the app location sits outside them, so scan
  // every SSO nginx block whole.
  it('no docs SSO nginx block uses $http_host anywhere (sign-in redirects and app locations included)', (): void => {
    const blocks = docBlocks('nginx');
    expect(blocks.some((b): boolean => b.includes('@goauthentik_proxy_signin'))).toBe(true);
    for (const b of blocks) {
      const hits = b
        .split('\n')
        .filter((l): boolean => !l.trim().startsWith('#') && l.includes('$http_host'));
      expect(hits).toEqual([]);
    }
  });
});

// ── live legs ───────────────────────────────────────────────────────────

function binary(envName: string, name: string): string | undefined {
  const candidates = [process.env[envName], name, `/usr/sbin/${name}`].filter((c): c is string => c !== undefined && c !== '');
  for (const bin of candidates) {
    if (spawnSync(bin, name === 'nginx' ? ['-v'] : ['version'], { encoding: 'utf8' }).status === 0) {
      return bin;
    }
  }
  return undefined;
}

const caddy = binary('CADDY_BIN', 'caddy');
const nginx = binary('NGINX_BIN', 'nginx');

it('the proxy binaries are present when CI requires them (FMD_REQUIRE_CADDY / FMD_REQUIRE_NGINX)', (): void => {
  if (process.env['FMD_REQUIRE_CADDY'] === '1') {
    expect(caddy, 'FMD_REQUIRE_CADDY=1 but no caddy (CADDY_BIN / PATH)').toBeDefined();
  }
  if (process.env['FMD_REQUIRE_NGINX'] === '1') {
    expect(nginx, 'FMD_REQUIRE_NGINX=1 but no nginx (NGINX_BIN / PATH)').toBeDefined();
  }
});

/** The host of another application the attacker can pass. */
const OPEN_HOST = 'open.fmd.test';

interface Seen {
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
}

const hostname = (hostport: string): string => hostport.replace(/:\d+$/, '').toLowerCase();
const urlHost = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/** Stub auth server: the documented forward-auth contracts, authorizing OPEN_HOST like a second, open app. */
function startStubAuth(seen: Seen[]): Promise<http.Server> {
  const server = http.createServer((req, res): void => {
    const path = new URL(req.url ?? '/', 'http://stub').pathname;
    seen.push({ path, headers: req.headers });
    const xfh = String(req.headers['x-forwarded-host'] ?? '');
    const original = String(req.headers['x-original-url'] ?? '');
    const reply = (status: number, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'text/plain', ...headers });
      res.end(`stub ${String(status)}`);
    };
    if (path === '/outpost.goauthentik.io/auth/caddy') {
      // The outpost looks the application up by X-Forwarded-Host.
      return hostname(xfh) === OPEN_HOST ? reply(200, { 'X-Authentik-Username': 'anonymous-open-app' }) : reply(302, { Location: `http://${xfh}/outpost.goauthentik.io/start` });
    }
    if (path === '/outpost.goauthentik.io/auth/nginx') {
      // nginx flavor: the application by X-Forwarded-Host, else Host.
      const host = xfh !== '' ? xfh : String(req.headers.host ?? '');
      return hostname(host) === OPEN_HOST ? reply(200, { 'X-Authentik-Username': 'anonymous-open-app' }) : reply(401);
    }
    if (path === '/api/authz/forward-auth') {
      // An access_control `policy: bypass` rule for another domain.
      return hostname(xfh) === OPEN_HOST ? reply(200, { 'Remote-User': 'anonymous' }) : reply(302, { Location: 'https://auth.fmd.test/' });
    }
    if (path === '/api/authz/auth-request') {
      const open = urlHost(original) === OPEN_HOST || hostname(xfh) === OPEN_HOST;
      return open ? reply(200, { 'Remote-User': 'anonymous' }) : reply(401, { Location: 'https://auth.fmd.test/' });
    }
    if (path === '/oauth2/auth') {
      return reply(hostname(xfh) === OPEN_HOST ? 202 : 401);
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

const portOf = (s: http.Server | undefined): number => (s?.address() as AddressInfo).port;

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
      throw new Error(`proxy exited ${String(proc.exitCode)}: ${log()}`);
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
  throw new Error(`proxy did not listen on ${String(port)}: ${log()}`);
}

interface ProxyCommand {
  readonly cmd: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  /** Where the proxy also logs (nginx's error_log). */
  readonly logFile?: string;
}

/**
 * Runs a proxy (our own child: killed by its handle) on a free port while
 * `body` runs. freePort() releases the port before the proxy binds it, so
 * another process can take it in between: a proxy that exits with
 * "address already in use" is restarted on a new port.
 */
async function withProxy(start: (port: number) => ProxyCommand, body: (port: number) => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const { cmd, args, env, logFile } = start(port);
    let log = '';
    const proc = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    // 'close': exited and its stdio drained, so `log` is complete.
    const closed = new Promise<void>((r): void => void proc.once('close', (): void => r()));
    proc.stdout?.on('data', (c: Buffer): void => {
      log += c.toString();
    });
    proc.stderr?.on('data', (c: Buffer): void => {
      log += c.toString();
    });
    try {
      await waitListening(port, proc, (): string => log);
      await body(port);
      return;
    } catch (err) {
      // A failed bind also explains a body failure (whatever took the port
      // answered). A passing body cannot come from a squatter: it needs the
      // stub to have seen the request.
      await Promise.race([
        closed,
        new Promise((r): void => {
          setTimeout(r, 2_000);
        }),
      ]);
      const fileLog = logFile !== undefined && existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
      if (attempt >= 5 || !/address already in use/i.test(log + fileLog)) {
        throw err;
      }
    } finally {
      await stop(proc);
    }
  }
}

async function stop(proc: ChildProcess): Promise<void> {
  proc.kill('SIGTERM');
  await new Promise<void>((r): void => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      r();
    } else {
      proc.once('exit', (): void => r());
    }
  });
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

/** `path` may be absolute-form (`http://host/…`): node sends it as the request line. */
function get(port: number, path: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject): void => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers, setHost: false }, (res): void => {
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
  'X-Forwarded-Uri': '/public',
  'X-Original-URL': `https://${OPEN_HOST}/`,
  'X-Original-Method': 'GET',
  'X-Real-IP': '203.0.113.9',
  Forwarded: `for=203.0.113.9;host=${OPEN_HOST};proto=https`,
  'X-Forwarded-Prefix': '/evil',
  'X-Original-URI': '/public',
};

/** The two spoofs: forwarded headers, and an absolute-form line naming the real site with Host naming the open app. */
function spoofs(site: string): { name: string; path: string; headers: Record<string, string> }[] {
  return [
    { name: 'header spoof', path: '/api/settings', headers: { Host: site, ...SPOOF } },
    { name: 'absolute-form + Host spoof', path: `http://${site}/api/settings`, headers: { Host: OPEN_HOST, ...SPOOF } },
  ];
}

const seen: Seen[] = [];
const hits: string[] = [];
let stub: http.Server | undefined;
let app: http.Server | undefined;
const work = caddy !== undefined || nginx !== undefined ? mkdtempSync(join(tmpdir(), 'fmd-sso-xfh-')) : '';

describe.skipIf(caddy === undefined && nginx === undefined)('live', (): void => {
  beforeAll(async (): Promise<void> => {
    stub = await startStubAuth(seen);
    app = await startApp(hits);
  });
  beforeEach((): void => {
    seen.length = 0;
    hits.length = 0;
  });
  afterAll(async (): Promise<void> => {
    await Promise.all([stub, app].map((s): Promise<void> => new Promise((r): void => void (s ? s.close((): void => r()) : r()))));
    if (work !== '') {
      rmSync(work, { recursive: true, force: true });
    }
  });

  /** The check the auth server answered (not its own paths). */
  const authCheck = (): Seen | undefined => seen.find((s): boolean => /\/(auth\/caddy|auth\/nginx|forward-auth|auth-request|oauth2\/auth)$/.test(s.path));

  function expectDeniedWithRealHeaders(res: Reply, forwardedHost: string, originalUrl: string): void {
    expect(hits, `the app was reached (${String(res.status)} ${res.body})`).toEqual([]);
    expect([302, 401]).toContain(res.status);
    const check = authCheck();
    expect(check, 'the auth server was asked').toBeDefined();
    const h = check?.headers ?? {};
    expect(h['x-forwarded-host']).toBe(forwardedHost);
    expect(h['x-forwarded-proto']).toBe('http');
    expect(h['x-forwarded-for']).toBe('127.0.0.1');
    expect(h['x-forwarded-uri']).toBe('/api/settings');
    expect(h['x-original-url']).toBe(originalUrl);
    expect(h['x-real-ip']).toBe('127.0.0.1');
    expect(h['forwarded'] ?? '').toBe('');
    expect(h['x-forwarded-prefix'] ?? '').toBe('');
    expect(h['x-original-uri'] ?? '').toBe('');
  }

  type Source = 'bundled' | 'docs';
  type Globals = 'default' | 'global-trusted_proxies';

  describe.skipIf(caddy === undefined)('Caddy: a client-set host never reaches the auth server', (): void => {
    /** Caddyfile under test: the shipped one (as run-caddy.sh builds it) or the docs snippet, upstreams pointed at the stubs. */
    function config(source: Source, vendor: Vendor, globals: Globals, port: number, dir: string): { file: string; env: NodeJS.ProcessEnv } {
      const stubAddr = `127.0.0.1:${String(portOf(stub))}`;
      const appAddr = `127.0.0.1:${String(portOf(app))}`;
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

    for (const source of ['bundled', 'docs'] as const) {
      for (const vendor of VENDORS) {
        for (const globals of ['default', 'global-trusted_proxies'] as const) {
          it(`${source} ${vendor} (${globals}): both spoofs denied; the auth server sees the real request`, async (): Promise<void> => {
            const start = (port: number): ProxyCommand => {
              const dir = mkdtempSync(join(work, `caddy-${source}-${vendor}-`));
              const { file, env } = config(source, vendor, globals, port, dir);
              return { cmd: caddy ?? 'caddy', args: ['run', '--config', file, '--adapter', 'caddyfile'], env };
            };
            await withProxy(start, async (port): Promise<void> => {
              hits.length = 0;
              const site = `fmd.test:${String(port)}`;
              for (const spoof of spoofs(site)) {
                seen.length = 0;
                const res = await get(port, spoof.path, spoof.headers);
                expectDeniedWithRealHeaders(res, site, `http://${site}/api/settings`);
              }
              // The auth server's own paths (outpost start/callback, oauth2 sign-in) get the real host too.
              const own = { authelia: undefined, authentik: '/outpost.goauthentik.io/start', 'oauth2-proxy': '/oauth2/sign_in' }[vendor];
              if (own !== undefined) {
                seen.length = 0;
                await get(port, own, { Host: site, ...SPOOF });
                expect(seen.map((s): string => s.path)).toEqual([own]);
                expect(seen[0]?.headers['x-forwarded-host']).toBe(site);
                expect(seen[0]?.headers['x-forwarded-proto']).toBe('http');
                expect(seen[0]?.headers['x-forwarded-for']).toBe('127.0.0.1');
              }
            });
          }, 30_000);
        }
      }
    }
  });

  describe.skipIf(nginx === undefined)('nginx (docs auth_request recipes): a client-set host never reaches the auth server', (): void => {
    /** The docs/REVERSE-PROXY.md nginx SSO blocks: [Authelia, Authentik]. */
    const blocks = docBlocks('nginx');

    for (const [index, vendor] of [[0, 'authelia'], [1, 'authentik']] as const) {
      for (const which of [0, 1] as const) {
        it(`docs ${vendor}: ${which === 0 ? 'header spoof' : 'absolute-form + Host spoof'} denied by the auth server; it sees the real host`, async (): Promise<void> => {
          const recipe = blocks[index] ?? '';
          expect(recipe).toContain(vendor === 'authelia' ? '/api/authz/auth-request' : '/outpost.goauthentik.io/auth/nginx');
          const start = (port: number): ProxyCommand => {
            const dir = mkdtempSync(join(work, `nginx-${vendor}-`));
            const locations = recipe
              .replace(/http:\/\/(authelia:9091|authentik-server:9000)/g, `http://127.0.0.1:${String(portOf(stub))}`)
              .replace(/^\s*# … the proxy_pass block from the nginx section above …$/m, `  proxy_pass http://127.0.0.1:${String(portOf(app))};\n  proxy_set_header Host $host;`);
            const conf = [
              `pid ${dir}/nginx.pid;`,
              `error_log ${dir}/error.log;`,
              'daemon off;',
              'master_process off;',
              'events {}',
              'http {',
              '  access_log off;',
              ...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map((t): string => `  ${t}_temp_path ${dir};`),
              // As the docs: anything that is not the site gets no answer.
              `  server { listen 127.0.0.1:${String(port)} default_server; return 444; }`,
              `  server {\n    listen 127.0.0.1:${String(port)};\n    server_name fmd.test;\n${locations}\n  }`,
              '}',
            ].join('\n');
            writeFileSync(join(dir, 'nginx.conf'), conf);
            return { cmd: nginx ?? 'nginx', args: ['-p', dir, '-e', join(dir, 'error.log'), '-c', join(dir, 'nginx.conf')], env: process.env, logFile: join(dir, 'error.log') };
          };
          await withProxy(start, async (port): Promise<void> => {
            hits.length = 0;
            seen.length = 0;
            const spoof = spoofs(`fmd.test:${String(port)}`)[which];
            const res = await get(port, spoof?.path ?? '', spoof?.headers ?? {});
            // $host has no port (the docs: 443, or $host:$server_port).
            expectDeniedWithRealHeaders(res, 'fmd.test', 'http://fmd.test/api/settings');
          });
        }, 30_000);
      }
    }
  });
});

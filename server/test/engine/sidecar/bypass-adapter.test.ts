import { Worker } from 'node:worker_threads';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BYPASS_DEFAULT_TIMEOUT_MS,
  BYPASS_MAX_CONCURRENCY,
  BypassRefusedError,
  BypassTimeoutError,
  BypassUnavailableError,
  BypassUpstreamError,
  FlareSolverrBypassExecutor,
  extractUrl,
  sidecarProxyParam,
  withBypassProxy,
} from '../../../src/engine/sidecar/bypass-adapter.js';
import {
  makeSubprocessShim,
  type SubprocessShim,
} from '../../../src/engine/sidecar/subprocess-stub.js';
import type { BypassExecutorPort } from '../../../src/engine/sidecar/bypass-adapter.js';

/**
 * BypassExecutor sidecar adapter CONTRACT tests (DESIGN §5.11, D2;
 * acceptance: "vs a MOCK flaresolverr: bounded concurrency 2, timeout
 * 60 s, health-gate") — offline: the mock sidecar is a LOCAL node:http
 * server hosted in a worker harness (solveSync blocks the caller in
 * Atomics.wait, so the mock must live on another thread to answer).
 *
 * FlareSolverr v1 wire shape: GET /health → 200; POST /v1 { cmd,
 * url, maxTimeout, session?, postData? } → { status: 'ok', solution:
 * { url, status, headers, response, cookies, userAgent } } | { status:
 * 'error', message }.
 */

/**
 * Every executor is outbound-policy-gated (no unguarded constructor):
 * the contract tests run under `*` with the solve targets' DNS pinned
 * through the resolver seam (offline — no real lookup).
 */
const GUARD = {
  allowedHosts: ['*'],
  resolveOverrides: { 'example.org': ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'] },
} as const;

interface SidecarHarness {
  port: number;
  baseUrl: string;
  setMode(mode: 'ok' | 'unhealthy' | 'error' | 'stall'): Promise<void>;
  stats(): Promise<{ v1Calls: number; maxInFlight: number; healthCalls: number; lastBody: Record<string, unknown> }>;
  close(): Promise<void>;
}

const SIDECAR_SCRIPT = `
(async () => {
  const { parentPort } = await import('node:worker_threads');
  const http = await import('node:http');
  let mode = 'ok';
  let v1Calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let healthCalls = 0;
  let lastBody = {};

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      healthCalls++;
      if (mode === 'unhealthy') { res.writeHead(503); res.end('unhealthy'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        v1Calls++;
        if (mode === 'stall') {
          inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
          setTimeout(() => { inFlight--; res.writeHead(200); res.end('{}'); }, 5000);
          return;
        }
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        setTimeout(() => {
          inFlight--;
          if (mode === 'error') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'error', message: 'challenge not solved' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            status: 'ok',
            solution: {
              url: String(lastBody.url || '') + '#cleared',
              status: 200,
              headers: { 'content-type': 'text/html' },
              response: '<html>cleared</html>',
              cookies: [{ name: 'cf_clearance', value: 'tok', domain: 'example.org', path: '/', expires: 1800000000, httpOnly: true, secure: true, sameSite: 'Lax' }],
              userAgent: 'MockBrowser/1.0',
            },
          }));
        }, 120);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1', () => {
    parentPort.postMessage({ type: 'ready', port: server.address().port });
  });
  parentPort.on('message', (msg) => {
    if (msg.type === 'mode') { mode = msg.mode; parentPort.postMessage({ type: 'modeSet' }); return; }
    if (msg.type === 'stats') {
      parentPort.postMessage({ type: 'stats', stats: { v1Calls, maxInFlight, healthCalls, lastBody } });
    }
  });
})();
`;

let harness: SidecarHarness | undefined;

async function startHarness(): Promise<SidecarHarness> {
  const worker = new Worker(SIDECAR_SCRIPT, { eval: true });
  const port = await new Promise<number>((resolve, reject) => {
    worker.on('message', (msg: { type: string; port?: number }) => {
      if (msg.type === 'ready' && msg.port !== undefined) {
        resolve(msg.port);
      }
    });
    worker.on('error', reject);
  });
  const send = (msg: Record<string, unknown>): Promise<void> =>
    new Promise((resolve) => {
      const onMessage = (m: { type: string }): void => {
        if (m.type === 'modeSet') {
          worker.off('message', onMessage);
          resolve();
        }
      };
      worker.on('message', onMessage);
      worker.postMessage(msg);
    });
  const stats = (): Promise<{ v1Calls: number; maxInFlight: number; healthCalls: number; lastBody: Record<string, unknown> }> =>
    new Promise((resolve) => {
      const onMessage = (m: { type: string; stats?: { v1Calls: number; maxInFlight: number; healthCalls: number; lastBody: Record<string, unknown> } }): void => {
        if (m.type === 'stats' && m.stats !== undefined) {
          worker.off('message', onMessage);
          resolve(m.stats);
        }
      };
      worker.on('message', onMessage);
      worker.postMessage({ type: 'stats' });
    });
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    setMode: async (mode) => {
      await send({ type: 'mode', mode });
    },
    stats,
    close: () =>
      new Promise((resolve) => {
        worker.on('exit', () => resolve());
        void worker.terminate();
      }),
  };
}

describe('FlareSolverrBypassExecutor contract (§5.11)', () => {
  afterAll(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('§5.11 budgets are the defaults: concurrency 2, timeout 60 s', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl });
    expect(executor.budget).toEqual({ timeoutMs: BYPASS_DEFAULT_TIMEOUT_MS, maxConcurrency: BYPASS_MAX_CONCURRENCY });
    expect(BYPASS_DEFAULT_TIMEOUT_MS).toBe(60_000);
    expect(BYPASS_MAX_CONCURRENCY).toBe(2);
    executor.dispose();
  });

  it('health(): true on 200, false on 503', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl, healthTtlMs: 0 });
    expect(await executor.health()).toBe(true);
    await h.setMode('unhealthy');
    expect(await executor.health()).toBe(false);
    await h.setMode('ok');
    executor.dispose();
  });

  it('health-gate: an unhealthy sidecar refuses solve WITHOUT touching /v1', async () => {
    const h = harness ?? (harness = await startHarness());
    await h.setMode('unhealthy');
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl, healthTtlMs: 60_000 });
    await expect(executor.solve({ url: 'https://example.org/challenge' })).rejects.toBeInstanceOf(BypassUnavailableError);
    const stats = await h.stats();
    expect(stats.v1Calls).toBe(0);
    executor.dispose();
    await h.setMode('ok');
  });

  it('solve(): request.get round-trip maps the FlareSolverr solution envelope', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl });
    const solution = await executor.solve({ url: 'https://example.org/page' });
    expect(solution.url).toBe('https://example.org/page#cleared');
    expect(solution.status).toBe(200);
    expect(solution.body).toBe('<html>cleared</html>');
    expect(solution.userAgent).toBe('MockBrowser/1.0');
    expect(solution.headers['content-type']).toBe('text/html');
    expect(solution.cookies).toEqual([
      { name: 'cf_clearance', value: 'tok', domain: 'example.org', path: '/', expires: 1_800_000_000, httpOnly: true, secure: true, sameSite: 'Lax' },
    ]);
    const stats = await h.stats();
    expect(stats.lastBody['cmd']).toBe('request.get');
    expect(stats.lastBody['url']).toBe('https://example.org/page');
    expect(stats.lastBody['maxTimeout']).toBe(60_000);
    executor.dispose();
  });

  it('bounded concurrency 2: five concurrent solves never exceed two in-flight /v1 calls', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl });
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => executor.solve({ url: `https://example.org/p${String(i)}` })),
    );
    expect(results).toHaveLength(5);
    for (const r of results) {
      expect(r.status).toBe(200);
    }
    const stats = await h.stats();
    expect(stats.v1Calls).toBeGreaterThanOrEqual(5);
    expect(stats.maxInFlight).toBe(2); // the §5.11 bound, observed at the sidecar
    executor.dispose();
  });

  it('timeout: a stalled /v1 trips BypassTimeoutError within the configured budget', async () => {
    const h = harness ?? (harness = await startHarness());
    await h.setMode('stall');
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl, timeoutMs: 300, healthTtlMs: 60_000 });
    await expect(executor.solve({ url: 'https://example.org/slow' })).rejects.toBeInstanceOf(BypassTimeoutError);
    executor.dispose();
    await h.setMode('ok');
  });

  it('upstream error outcome: FlareSolverr status=error → BypassUpstreamError with the message', async () => {
    const h = harness ?? (harness = await startHarness());
    await h.setMode('error');
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl, healthTtlMs: 60_000 });
    const err = await executor.solve({ url: 'https://example.org/hard' }).catch((e: unknown): Error => e as Error);
    expect(err).toBeInstanceOf(BypassUpstreamError);
    expect((err as Error).message).toBe('challenge not solved');
    executor.dispose();
    await h.setMode('ok');
  });

  it('solveSync(): the blocking bridge routes through the same pump and unwraps the solution', async () => {
    const h = harness ?? (harness = await startHarness());
    await h.setMode('ok');
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl });
    const solution = executor.solveSync({ url: 'https://example.org/sync' });
    expect(solution.status).toBe(200);
    expect(solution.body).toBe('<html>cleared</html>');
    executor.dispose();
  });

  it('an unreachable sidecar surfaces BypassUnavailableError (and poisons the health cache)', async () => {
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: 'http://127.0.0.1:9', healthTtlMs: 0 });
    await expect(executor.solve({ url: 'https://example.org/x' })).rejects.toBeInstanceOf(BypassUnavailableError);
    executor.dispose();
  });
});

describe('the sidecar fetch rides the module proxy (outbound hardening II)', () => {
  afterAll(async () => {
    await harness?.close();
    harness = undefined;
  });

  const socks = { type: 'SOCKS5', host: 'gluetun', port: '1080', user: '', pass: '' };

  it('solve() forwards the proxy as FlareSolverr request.get `proxy.url`; no proxy = no parameter', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl });
    await executor.solve({ url: 'https://example.org/direct' });
    expect((await h.stats()).lastBody['proxy']).toBeUndefined();
    await executor.solve({ url: 'https://example.org/proxied', proxy: socks });
    expect((await h.stats()).lastBody['proxy']).toEqual({ url: 'socks5://gluetun:1080' });
    executor.dispose();
  });

  it('withBypassProxy (installShims seam) pins the proxy on solveSync — the fmd.subprocess path', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl });
    const pinned = withBypassProxy(executor, { type: 'HTTP', host: '10.0.0.2', port: '', user: '', pass: '' });
    const shim = makeSubprocessShim({ bypass: pinned, logger: null, moduleId: 'm' });
    shim.RunCommandHide('python', 'cloudflare.py', 'https://example.org/challenge');
    expect((await h.stats()).lastBody['proxy']).toEqual({ url: 'http://10.0.0.2:8080' });
    expect(withBypassProxy(executor, { type: '', host: '', port: '', user: '', pass: '' })).toBe(executor);
    executor.dispose();
  });

  it('fail closed: proxy credentials (unsupported by request.get) or a sticky session refuse WITHOUT touching /v1', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ ...GUARD, baseUrl: h.baseUrl });
    const before = (await h.stats()).v1Calls;
    await expect(
      executor.solve({ url: 'https://example.org/a', proxy: { ...socks, user: 'u', pass: 'p' } }),
    ).rejects.toBeInstanceOf(BypassUnavailableError);
    expect(() => executor.solveSync({ url: 'https://example.org/b', proxy: { ...socks, user: 'u', pass: 'p' } })).toThrow(
      /does not support proxy credentials/,
    );
    await expect(executor.solve({ url: 'https://example.org/c', proxy: socks, session: 's1' })).rejects.toThrow(
      /sticky session/,
    );
    expect((await h.stats()).v1Calls).toBe(before);
    executor.dispose();
  });

  it('sidecarProxyParam: scheme per type, default ports, bracketed IPv6', () => {
    expect(sidecarProxyParam(undefined, undefined)).toBeUndefined();
    expect(sidecarProxyParam({ type: 'SOCKS4', host: 'p', port: '', user: '', pass: '' }, undefined)).toEqual({
      url: 'socks4://p:1080',
    });
    expect(sidecarProxyParam({ type: 'HTTP', host: 'fd00::5', port: '3128', user: '', pass: '' }, undefined)).toEqual({
      url: 'http://[fd00::5]:3128',
    });
  });
});

describe('extractUrl + fmd.subprocess stub routing (§5.7/§5.11)', () => {
  it('extractUrl picks the first http(s) URL from a command line', () => {
    expect(extractUrl('cmd.exe /c node fetch.js --out /tmp/a.png https://site.example/pic.jpg?v=2')).toBe(
      'https://site.example/pic.jpg?v=2',
    );
    expect(extractUrl('cmd.exe /c dir')).toBeUndefined();
  });

  it('without the adapter: the denied stub returns nil for RunCommand*', () => {
    const shim: SubprocessShim = makeSubprocessShim({ logger: null, moduleId: 'm' });
    expect(shim.RunCommand('cmd.exe', '/c x')).toBeUndefined();
    expect(shim.RunCommandHide('cmd.exe', '/c x')).toBeUndefined();
  });

  it('with the adapter: RunCommandHide routes to solveSync and returns the LuaSubprocess.pas 4-value contract', () => {
    const calls: string[] = [];
    const adapter: BypassExecutorPort = {
      health: async () => true,
      solve: async () => {
        throw new Error('unused');
      },
      solveSync: (request) => {
        calls.push(request.url);
        return {
          url: request.url,
          status: 200,
          headers: {},
          body: 'ok',
          cookies: [{ name: 'cf_clearance', value: 'solved', domain: '', path: '/', expires: 0, httpOnly: false, secure: false, sameSite: 'Lax' }],
          userAgent: 'UA',
        };
      },
      dispose(): void {},
    };
    const shim = makeSubprocessShim({ bypass: adapter, logger: null, moduleId: 'm' });
    const returned = shim.RunCommandHide('cmd.exe', '/c node fetch.js https://site.example/page');
    const refused = shim.RunCommandHide('cmd.exe', '/c dir');
    expect(calls).toEqual(['https://site.example/page']);
    // (result, OutputString, ErrorString, ExitStatus) — LuaSubprocess.pas _runcommand (Result := 4)
    expect([...returned!]).toEqual([
      true,
      // cloudflare.py stdout shape: flat cookie map + user_agent inside flaresolver_result
      JSON.stringify({
        flaresolver_status_code: 200,
        flaresolver_result: JSON.stringify({ cf_clearance: 'solved', user_agent: 'UA' }),
        rookiepy_status_code: 400,
        rookiepy_result: 'rookiepy did not run',
      }),
      '',
      0,
    ]);
    // no URL in the command line → (false, '', reason, 1) (nothing to route)
    expect([...refused!]).toEqual([false, '', 'no http(s) URL in command line', 1]);
    expect(calls).toHaveLength(1);
  });

  it('with the adapter: a failing sidecar solve → (false, "", error, 1) (and a WARN log record)', () => {
    const records: Array<{ level: string; message: string }> = [];
    const adapter: BypassExecutorPort = {
      health: async () => true,
      solve: async () => {
        throw new Error('unused');
      },
      solveSync: () => {
        throw new BypassTimeoutError('budget exhausted');
      },
      dispose(): void {},
    };
    const shim = makeSubprocessShim({
      bypass: adapter,
      logger: { records: [], write: (r) => records.push({ level: r.level, message: r.message }) },
      moduleId: 'mod',
    });
    const budget = shim.RunCommandHide('cmd.exe', '/c node x.js https://site.example/y');
    expect(budget).toBeDefined();
    expect([...budget!]).toEqual([
      false,
      '',
      'budget exhausted',
      1,
    ]);
    expect(records.some((r) => r.level === 'warn' && r.message.includes('budget exhausted'))).toBe(true);
  });
});

describe('every solve target passes the outbound policy before /v1 (PR #8 review finding 2)', () => {
  afterAll(async () => {
    await harness?.close();
    harness = undefined;
  });

  const resolveOverrides = {
    'example.org': ['93.184.215.14'],
    // compose service names / pod hostnames resolve privately
    app: ['172.18.0.3'],
    // a public-looking name whose TEXT starts with 127. (nip.io-style)
    '127.0.0.1.nip.io': ['127.0.0.1'],
    'rebind.example': ['93.184.215.14', '10.0.0.1'],
    'v6.example': ['2606:4700::1111', 'fd00::5'],
    localhost: ['127.0.0.1', '::1'],
    'empty.example': [],
  };

  it('under `*`: metadata, internal, private, loopback and mapped targets are refused and the sidecar never sees them', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ baseUrl: h.baseUrl, allowedHosts: ['*'], resolveOverrides });
    const before = (await h.stats()).v1Calls;
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://app:3000/api/settings',
      'http://10.0.0.1/admin',
      'http://127.0.0.1.nip.io:3130/admin',
      'http://localhost:8191/v1',
      'http://127.0.0.1:9222/json',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[::7f00:1]/',
      'http://2130706433/',
      'http://0xa9.254.169.254/',
      'http://rebind.example/',
      'http://v6.example/',
    ]) {
      await expect(executor.solve({ url }), url).rejects.toBeInstanceOf(BypassRefusedError);
    }
    await expect(executor.solve({ url: 'file:///etc/passwd' })).rejects.toThrow(/not http\(s\)/);
    await expect(executor.solve({ url: 'http://empty.example/' })).rejects.toThrow(/did not resolve/);
    // the blocking fmd.subprocess path is gated by the same pump
    expect(() => executor.solveSync({ url: 'http://169.254.169.254/latest/meta-data/' })).toThrow(
      /outbound refused: 169\.254\.169\.254 resolved to private/,
    );
    const shim = makeSubprocessShim({ bypass: executor, logger: null, moduleId: 'm' });
    const returned = shim.RunCommandHide('python', 'cloudflare.py', 'http://app:3000/api/settings');
    expect([...returned!][0]).toBe(false);
    expect(String([...returned!][2])).toMatch(/outbound refused: browser sidecar target app is a single-label/);
    expect((await h.stats()).v1Calls).toBe(before);
    // a public answer still solves
    await executor.solve({ url: 'https://example.org/ok' });
    expect((await h.stats()).v1Calls).toBe(before + 1);
    executor.dispose();
  });

  it('a narrow allow-list refuses unlisted hosts (incl. 127.-prefixed names); an exactly-named host / CIDR may be private', async () => {
    const h = harness ?? (harness = await startHarness());
    const narrow = new FlareSolverrBypassExecutor({
      baseUrl: h.baseUrl,
      allowedHosts: ['example.org', 'app', '10.0.0.0/8'],
      resolveOverrides,
    });
    const before = (await h.stats()).v1Calls;
    await expect(narrow.solve({ url: 'http://127.0.0.1.nip.io/' })).rejects.toThrow(/is not allow-listed/);
    await expect(narrow.solve({ url: 'https://other.example/' })).rejects.toThrow(/is not allow-listed/);
    await expect(narrow.solve({ url: 'http://localhost/' })).rejects.toThrow(/is a loopback name/);
    expect((await h.stats()).v1Calls).toBe(before);
    await narrow.solve({ url: 'http://app:3000/page' });
    await narrow.solve({ url: 'https://example.org/page' });
    expect((await h.stats()).v1Calls).toBe(before + 2);
    narrow.dispose();
    const ranged = new FlareSolverrBypassExecutor({ baseUrl: h.baseUrl, allowedHosts: ['*', '10.0.0.0/8'], resolveOverrides });
    await ranged.solve({ url: 'http://10.1.2.3/lan' });
    await expect(ranged.solve({ url: 'http://192.168.1.1/' })).rejects.toBeInstanceOf(BypassRefusedError);
    expect((await h.stats()).v1Calls).toBe(before + 3);
    ranged.dispose();
  });

  it('with a proxy on the solve the proxy resolves the name; IP literals are still range-checked', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ baseUrl: h.baseUrl, allowedHosts: ['*'], resolveOverrides });
    const socks = { type: 'SOCKS5', host: 'gluetun', port: '1080', user: '', pass: '' };
    const before = (await h.stats()).v1Calls;
    await expect(executor.solve({ url: 'http://10.0.0.1/', proxy: socks })).rejects.toBeInstanceOf(BypassRefusedError);
    // empty.example has NO local answer: proxied, it is not resolved here
    await executor.solve({ url: 'https://empty.example/', proxy: socks });
    const stats = await h.stats();
    expect(stats.v1Calls).toBe(before + 1);
    expect(stats.lastBody['url']).toBe('https://empty.example/');
    executor.dispose();
  });
});

describe('the sidecar path refuses loopback and internal names even with a proxy on the solve (PR #8 round-2 finding 1)', () => {
  afterAll(async () => {
    await harness?.close();
    harness = undefined;
  });

  const socks = { type: 'SOCKS5', host: 'gluetun', port: '1080', user: '', pass: '' };
  const resolveOverrides = {
    'example.org': ['93.184.215.14'],
    '127.0.0.1.nip.io': ['127.0.0.1'],
    'private.example': ['192.168.1.1'],
    'listed-loop.example': ['127.0.0.1'],
    'listed-lan.example': ['192.168.1.5'],
  };

  it('with a SOCKS5 proxy under `*`: localhost names, loopback answers, private answers, literals and compose service names never reach /v1', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ baseUrl: h.baseUrl, allowedHosts: ['*'], resolveOverrides });
    const before = (await h.stats()).v1Calls;
    const cases: ReadonlyArray<readonly [string, RegExp]> = [
      ['http://localhost:8191/v1', /localhost is a loopback name/],
      ['http://a.localhost/', /a\.localhost is a loopback name/],
      ['http://LOCALHOST./', /localhost is a loopback name/],
      ['http://x.localhost../', /x\.localhost is a loopback name/],
      ['http://localhost.../', /localhost is a loopback name/],
      ['http://app../', /app is a single-label/],
      ['http://127.0.0.1.nip.io/', /127\.0\.0\.1\.nip\.io resolved to private\/link-local address 127\.0\.0\.1/],
      ['http://private.example/', /private\.example resolved to private\/link-local address 192\.168\.1\.1/],
      ['http://app:3000/api/settings', /app is a single-label/],
      ['http://flaresolverr:8191/v1', /flaresolverr is a single-label/],
      ['http://127.0.0.1:9222/json', /resolved to private/],
      ['http://[::1]/', /resolved to private/],
      ['http://169.254.169.254/latest/meta-data/', /resolved to private/],
    ];
    for (const [url, reason] of cases) {
      const error = await executor.solve({ url, proxy: socks }).catch((e: unknown): unknown => e);
      expect(error, url).toBeInstanceOf(BypassRefusedError);
      expect(String((error as Error).message), url).toMatch(reason);
    }
    // the blocking fmd.subprocess path (withBypassProxy pins the proxy)
    const shim = makeSubprocessShim({ bypass: withBypassProxy(executor, socks), logger: null, moduleId: 'm' });
    for (const url of ['http://localhost:8191/', 'http://app:3000/api/settings', 'http://127.0.0.1.nip.io/']) {
      const returned = [...shim.RunCommandHide('python', 'cloudflare.py', url)!];
      expect(returned[0], url).toBe(false);
      expect(String(returned[2]), url).toContain('outbound refused');
    }
    expect((await h.stats()).v1Calls).toBe(before);
    // control: a public name still rides the proxy
    await executor.solve({ url: 'https://example.org/ok', proxy: socks });
    const stats = await h.stats();
    expect(stats.v1Calls).toBe(before + 1);
    expect(stats.lastBody['proxy']).toEqual({ url: 'socks5://gluetun:1080' });
    executor.dispose();
  });

  it('without a proxy: an unknown single-label name is refused as internal; localhost / a loopback answer are refused even when listed exactly', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({
      baseUrl: h.baseUrl,
      allowedHosts: ['*', 'localhost', 'listed-loop.example', 'listed-lan.example', 'app'],
      resolveOverrides: { ...resolveOverrides, app: ['172.18.0.3'] },
    });
    const before = (await h.stats()).v1Calls;
    await expect(executor.solve({ url: 'http://db:5432/' })).rejects.toThrow(/db is a single-label/);
    await expect(executor.solve({ url: 'http://localhost/' })).rejects.toThrow(/is a loopback name/);
    await expect(executor.solve({ url: 'http://listed-loop.example/' })).rejects.toThrow(/loopback is the sidecar own/);
    expect((await h.stats()).v1Calls).toBe(before);
    // an exactly-listed LAN name / compose service stays admitted (operator choice)
    await executor.solve({ url: 'http://listed-lan.example/' });
    await executor.solve({ url: 'http://app:3000/page' });
    expect((await h.stats()).v1Calls).toBe(before + 2);
    executor.dispose();
  });

  it('the URL sent to /v1 is the normalized href that was checked', async () => {
    const h = harness ?? (harness = await startHarness());
    const executor = new FlareSolverrBypassExecutor({ baseUrl: h.baseUrl, allowedHosts: ['*'], resolveOverrides });
    await executor.solve({ url: 'https://EXAMPLE.org/a b' });
    expect((await h.stats()).lastBody['url']).toBe('https://example.org/a%20b');
    executor.dispose();
  });
});

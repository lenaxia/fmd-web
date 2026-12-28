import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  hostAllowed,
  isLoopbackHost,
  OutboundPolicy,
  OutboundRefusedError,
} from '../../../src/engine/shims/outbound-policy.js';
import { LoopbackHttpTransport, type RawHttpRequest } from '../../../src/engine/shims/http-transport.js';
import {
  checkResolvedAddress,
  isLoopbackName,
  isPrivateAddress,
  type ResolveAll,
} from '../../../src/engine/shims/private-address.js';
import { ModuleImageDownloader } from '../../../src/engine/services/image-fetch.js';
import { causeOfLastHop } from '../../../src/engine/services/failure-cause.js';
import { HttpPipeline } from '../../../src/engine/shims/http-pipeline.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { CookieStore, CookieJar } from '../../../src/engine/shims/http-cookies.js';
import {
  startCountingOrigin,
  startThreadedOrigin,
  type CountingOrigin,
  type ThreadedOrigin,
} from './outbound-fixtures.js';

/**
 * Outbound hardening II — resolve-then-connect (PR #1 review note):
 * under FMD_HTTP_ALLOW_HOSTS=* a hostname whose DNS answer is private
 * used to pass the literal-only SSRF guard and connect. Hermetic: the
 * "DNS" is a scripted resolver (the async path's ResolveAll seam, the
 * worker transport's resolveOverrides seam); every socket that could
 * connect binds 127.0.0.1, and the counting origin proves no refused
 * hop ever reached it.
 */

/** The private answers the criterion names (+ two classic bypass forms). */
const PRIVATE_ANSWERS: readonly string[] = [
  '127.0.0.1',
  '10.1.2.3',
  '169.254.169.254',
  '::1',
  'fc00::1',
  '::ffff:127.0.0.1', // IPv4-mapped loopback
  '100.64.0.1', // CGNAT
];

/** TEST-NET-3: public per the range table, unroutable here (never answers). */
const PUBLIC_UNROUTABLE = '203.0.113.7';

let origin: CountingOrigin;
let threaded: ThreadedOrigin;

beforeAll(async (): Promise<void> => {
  origin = await startCountingOrigin();
  threaded = await startThreadedOrigin();
});

afterAll(async (): Promise<void> => {
  await origin.close();
  await threaded.close();
});

function req(url: string, timeoutMs = 5000): RawHttpRequest {
  return { method: 'GET', url, headers: {}, body: '', timeoutMs };
}

/** A scripted DNS server: successive answers per host, call counter. */
function scripted(answers: Readonly<Record<string, ReadonlyArray<readonly string[]>>>): ResolveAll & {
  calls: (host: string) => number;
} {
  const queues = new Map<string, string[][]>(
    Object.entries(answers).map(([h, a]): [string, string[][]] => [h, a.map((x): string[] => [...x])]),
  );
  const counts = new Map<string, number>();
  const resolve = (host: string): Promise<readonly string[]> => {
    counts.set(host, (counts.get(host) ?? 0) + 1);
    const queue = queues.get(host);
    if (queue === undefined) {
      return Promise.reject(new Error(`getaddrinfo ENOTFOUND ${host}`));
    }
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    return Promise.resolve(answer ?? []);
  };
  return Object.assign(resolve, { calls: (host: string): number => counts.get(host) ?? 0 });
}

describe('range table + exemptions (private-address.ts)', (): void => {
  it('every named private answer is private; a public address is not', (): void => {
    for (const address of PRIVATE_ANSWERS) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
    expect(isPrivateAddress('2606:4700::1111')).toBe(false);
  });

  it("`*` admits no private answer; loopback names and exact allow-list names stay admitted by design", (): void => {
    for (const address of PRIVATE_ANSWERS) {
      expect(checkResolvedAddress('evil.example', address, ['*']), address).toContain('outbound refused');
    }
    expect(checkResolvedAddress('evil.example', '93.184.216.34', ['*'])).toBeUndefined();
    // hermetic posture: localhost → loopback only
    expect(checkResolvedAddress('localhost', '127.0.0.1', [])).toBeUndefined();
    expect(checkResolvedAddress('localhost', '::1', [])).toBeUndefined();
    expect(checkResolvedAddress('localhost', '10.0.0.1', ['*'])).toContain('outbound refused');
    // the operator named the host (compose mock container) / the address
    expect(checkResolvedAddress('e2e-mock', '172.18.0.3', ['e2e-mock'])).toBeUndefined();
    expect(checkResolvedAddress('nas.lan', '192.168.1.5', ['192.168.1.5'])).toBeUndefined();
    expect(checkResolvedAddress('nas.lan', '192.168.1.5', ['*', '192.168.0.0/16'])).toBeUndefined();
    expect(checkResolvedAddress('nas.lan', '10.0.0.5', ['*', '192.168.0.0/16'])).toContain('outbound refused');
  });
});

describe('module fetches (the synchronous §5.4 transport worker) under allow-list `*`', (): void => {
  it('a hostname resolving to 127.0.0.1/10.x/169.254.x/::1/fc00:: (…) is refused; the origin sees nothing', (): void => {
    const overrides: Record<string, string[][]> = {};
    PRIVATE_ANSWERS.forEach((address, i): void => {
      overrides[`evil${String(i)}.test`] = [[address]];
    });
    const transport = new LoopbackHttpTransport({ allowedHosts: ['*'], resolveOverrides: overrides });
    try {
      const before = threaded.connections();
      PRIVATE_ANSWERS.forEach((address, i): void => {
        const result = transport.send(req(`http://evil${String(i)}.test:${String(threaded.port)}/img/m.png`));
        expect(result.ok, address).toBe(false);
        expect(result.error, address).toContain('outbound refused');
        expect(result.error, address).toContain(address.replace(/^\[|\]$/g, ''));
      });
      expect(threaded.connections()).toBe(before);
    } finally {
      transport.dispose();
    }
  });

  it('a mixed answer (public + private) is refused whole', (): void => {
    const transport = new LoopbackHttpTransport({
      allowedHosts: ['*'],
      resolveOverrides: { 'mixed.test': [[PUBLIC_UNROUTABLE, '127.0.0.1']] },
    });
    try {
      const before = threaded.connections();
      const result = transport.send(req(`http://mixed.test:${String(threaded.port)}/img/mix.png`));
      expect(result.error).toContain('outbound refused: mixed.test resolved to private/link-local address 127.0.0.1');
      expect(threaded.connections()).toBe(before);
    } finally {
      transport.dispose();
    }
  });

  it('private IP literals in any WHATWG spelling are refused (167772161 = 10.0.0.1)', (): void => {
    const transport = new LoopbackHttpTransport({ allowedHosts: ['*'] });
    try {
      for (const url of ['http://167772161/x', 'http://0xa9.254.169.254/latest', 'http://[fc00::1]/x', 'http://[::ffff:a9fe:a9fe]/']) {
        const result = transport.send(req(url));
        expect(result.ok, url).toBe(false);
        expect(result.error, url).toContain('outbound refused');
      }
    } finally {
      transport.dispose();
    }
  });

  it('DNS rebinding: the answer changing between check and connect cannot reach the private address', (): void => {
    // A rebinding server answers public first (passes the check), then
    // loopback. The guard resolves ONCE inside the socket's lookup and
    // connects only to the checked address: the first request goes to
    // the (unroutable) public address and never to the origin; the next
    // connection sees the private answer and is refused before connect.
    const transport = new LoopbackHttpTransport({
      allowedHosts: ['*'],
      resolveOverrides: { 'rebind.test': [[PUBLIC_UNROUTABLE], ['127.0.0.1']] },
    });
    try {
      const before = threaded.connections();
      const first = transport.send(req(`http://rebind.test:${String(threaded.port)}/img/r1.png`, 1500));
      expect(first.ok).toBe(false);
      expect(first.error).not.toContain('outbound refused');
      const second = transport.send(req(`http://rebind.test:${String(threaded.port)}/img/r2.png`, 1500));
      expect(second.ok).toBe(false);
      expect(second.error).toContain('outbound refused: rebind.test resolved to private/link-local address 127.0.0.1');
      expect(threaded.connections()).toBe(before);
    } finally {
      transport.dispose();
    }
  });

  it('control: an exactly-listed name resolving to loopback connects (compose mock posture)', (): void => {
    const transport = new LoopbackHttpTransport({
      allowedHosts: ['named-mock.test'],
      resolveOverrides: { 'named-mock.test': [['127.0.0.1']] },
    });
    try {
      const before = threaded.connections();
      const result = transport.send(req(`http://named-mock.test:${String(threaded.port)}/img/named.png`));
      expect(result.error).toBe('');
      expect(result.status).toBe(200);
      // the counter is live: the same origin the refusals never touched
      expect(threaded.connections()).toBe(before + 1);
      // and plain loopback by name/literal keeps working (hermetic suite)
      expect(transport.send(req(`http://127.0.0.1:${String(threaded.port)}/img/literal.png`)).status).toBe(200);
      expect(transport.send(req(`http://localhost:${String(threaded.port)}/img/localhost.png`)).status).toBe(200);
    } finally {
      transport.dispose();
    }
  });

  it('control: an allow-list CIDR re-admits its range for DNS answers (EgressPolicy parity)', (): void => {
    const transport = new LoopbackHttpTransport({
      allowedHosts: ['*', '127.0.0.0/8'],
      resolveOverrides: { 'lan-range.test': [['127.0.0.1']], 'other-range.test': [['10.9.9.9']] },
    });
    try {
      expect(transport.send(req(`http://lan-range.test:${String(threaded.port)}/img/cidr.png`)).status).toBe(200);
      expect(transport.send(req(`http://other-range.test:${String(threaded.port)}/img/cidr.png`)).error).toContain(
        'outbound refused',
      );
    } finally {
      transport.dispose();
    }
  });
});

describe('image fetches (OutboundPolicy.fetch, direct) under allow-list `*`', (): void => {
  function downloader(outbound: OutboundPolicy): ModuleImageDownloader {
    const controller = new AbortController();
    return new ModuleImageDownloader({
      limiter: { acquire: async () => () => undefined },
      cancel: { cancelled: false, reason: undefined, signal: controller.signal, cancel: () => undefined },
      retryCount: 1,
      timeoutMs: 1500,
      outbound,
    });
  }

  it('a hostname resolving to any private answer is refused (typed, not retried); the origin sees nothing', async (): Promise<void> => {
    const answers: Record<string, string[][]> = {};
    PRIVATE_ANSWERS.forEach((address, i): void => {
      answers[`img${String(i)}.test`] = [[address]];
    });
    const policy = new OutboundPolicy({ allowedHosts: ['*'], resolveAll: scripted(answers) });
    try {
      const before = origin.connections();
      for (const [i, address] of PRIVATE_ANSWERS.entries()) {
        const url = `http://img${String(i)}.test:${String(origin.port)}/img/i.png`;
        await expect(policy.fetch(url), address).rejects.toBeInstanceOf(OutboundRefusedError);
        const result = await downloader(policy).download(url);
        expect(result.ok, address).toBe(false);
        expect(result.refused, address).toBe(true);
        expect(result.error, address).toContain('outbound refused');
      }
      expect(origin.connections()).toBe(before);
    } finally {
      await policy.close();
    }
  });

  it('DNS rebinding: one resolution per connection, the socket connects only to the checked answer', async (): Promise<void> => {
    const dns = scripted({ 'rebind-img.test': [[PUBLIC_UNROUTABLE], ['127.0.0.1']] });
    const policy = new OutboundPolicy({ allowedHosts: ['*'], resolveAll: dns });
    try {
      const before = origin.connections();
      const connectSpy = vi.spyOn(net, 'connect');
      const url = `http://rebind-img.test:${String(origin.port)}/img/rb.png`;
      await expect(policy.fetch(url, { signal: AbortSignal.timeout(1500) })).rejects.not.toBeInstanceOf(
        OutboundRefusedError,
      );
      expect(dns.calls('rebind-img.test')).toBe(1);
      // the ONLY socket attempt went to the checked address: pinned,
      // the socket never resolves the name again
      const hosts = connectSpy.mock.calls.map((call): unknown => (call[0] as { host?: unknown }).host);
      connectSpy.mockRestore();
      expect(hosts).toEqual([PUBLIC_UNROUTABLE]);
      await expect(policy.fetch(url)).rejects.toThrow(
        'outbound refused: rebind-img.test resolved to private/link-local address 127.0.0.1',
      );
      expect(origin.connections()).toBe(before);
      expect(origin.paths()).not.toContain('/img/rb.png');
    } finally {
      await policy.close();
    }
  });

  it('control: an exactly-listed name resolving to loopback fetches', async (): Promise<void> => {
    const policy = new OutboundPolicy({
      allowedHosts: ['named-img.test'],
      resolveAll: scripted({ 'named-img.test': [['127.0.0.1']] }),
    });
    try {
      const response = await policy.fetch(`http://named-img.test:${String(origin.port)}/img/named-img.png`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    } finally {
      await policy.close();
    }
  });

  it('dual-stack answer: every checked address is tried in order (localhost → [::1, 127.0.0.1] with a v4-only origin)', async (): Promise<void> => {
    const policy = new OutboundPolicy({ resolveAll: scripted({ localhost: [['::1', '127.0.0.1']] }) });
    try {
      const response = await policy.fetch(`http://localhost:${String(origin.port)}/img/dual-stack.png`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    } finally {
      await policy.close();
    }
  });

  it('private literals in WHATWG spellings are refused before any socket', async (): Promise<void> => {
    const policy = new OutboundPolicy({ allowedHosts: ['*'] });
    for (const url of ['http://167772161/x', 'http://0xa9.254.169.254/latest', 'http://[::ffff:a9fe:a9fe]/']) {
      await expect(policy.fetch(url), url).rejects.toBeInstanceOf(OutboundRefusedError);
    }
    await policy.close();
  });
});

describe('loopback is decided by the parsed address, never by a `127.` text prefix (PR #8 review finding 1)', (): void => {
  /** Public DNS names whose answer is loopback (127.0.0.1.nip.io-style; stubbed resolver, no real DNS). */
  const PREFIXED_NAMES: readonly string[] = ['127.0.0.1.nip.io', '127.evil.test'];

  it('a 127.-prefixed NAME is not a loopback name; real 127/8 / ::1 literals and localhost still are', (): void => {
    for (const name of PREFIXED_NAMES) {
      expect(isLoopbackName(name), name).toBe(false);
      expect(isLoopbackHost(name), name).toBe(false);
      expect(hostAllowed(name, []), name).toBe(false);
      expect(checkResolvedAddress(name, '127.0.0.1', ['*']), name).toContain(
        `outbound refused: ${name} resolved to private/link-local address 127.0.0.1`,
      );
    }
    for (const host of ['127.0.0.1', '127.8.9.10', '::1', '[::1]', 'localhost', 'a.localhost']) {
      expect(isLoopbackName(host), host).toBe(true);
    }
    expect(checkResolvedAddress('127.0.0.1', '127.0.0.1', [])).toBeUndefined();
    // IPv4-compatible ::a.b.c.d (::/96) is in the range table
    expect(isPrivateAddress('::7f00:1')).toBe(true);
    expect(isPrivateAddress('::a00:1')).toBe(true);
  });

  it('module transport: a 127.-prefixed name resolving to 127.0.0.1 is refused under `*` and by a narrow allow-list', (): void => {
    const resolveOverrides = Object.fromEntries(PREFIXED_NAMES.map((n): [string, string[][]] => [n, [['127.0.0.1']]]));
    const wide = new LoopbackHttpTransport({ allowedHosts: ['*'], resolveOverrides });
    const narrow = new LoopbackHttpTransport({ allowedHosts: [], resolveOverrides });
    try {
      const before = threaded.connections();
      for (const name of PREFIXED_NAMES) {
        const url = `http://${name}:${String(threaded.port)}/img/secret.png`;
        const w = wide.send(req(url));
        expect(w.ok, name).toBe(false);
        expect(w.error, name).toContain(`outbound refused: ${name} resolved to private/link-local address 127.0.0.1`);
        const n = narrow.send(req(url));
        expect(n.ok, name).toBe(false);
        expect(n.error, name).toContain(`refuses non-loopback host: ${name}`);
      }
      expect(threaded.connections()).toBe(before);
      // control: the real loopback literal stays admitted by design
      expect(narrow.send(req(`http://127.0.0.1:${String(threaded.port)}/img/ok.png`)).status).toBe(200);
    } finally {
      wide.dispose();
      narrow.dispose();
    }
  });

  it('image/cover fetches: a 127.-prefixed name resolving to 127.0.0.1 is refused under `*` and by a narrow allow-list', async (): Promise<void> => {
    const answers = Object.fromEntries(PREFIXED_NAMES.map((n): [string, string[][]] => [n, [['127.0.0.1']]]));
    const wide = new OutboundPolicy({ allowedHosts: ['*'], resolveAll: scripted(answers) });
    const narrow = new OutboundPolicy({ allowedHosts: [], resolveAll: scripted(answers) });
    try {
      const before = origin.connections();
      for (const name of PREFIXED_NAMES) {
        const url = `http://${name}:${String(origin.port)}/img/secret.png`;
        await expect(wide.fetch(url), name).rejects.toThrow(
          `outbound refused: ${name} resolved to private/link-local address 127.0.0.1`,
        );
        expect(narrow.check(url).allowed, name).toBe(false);
        await expect(narrow.fetch(url), name).rejects.toBeInstanceOf(OutboundRefusedError);
      }
      expect(origin.connections()).toBe(before);
    } finally {
      await wide.close();
      await narrow.close();
    }
  });
});

describe('module fetches: the worker-side refusals classify as `policy` (integration of #8 × #10)', (): void => {
  // Old behaviour: the DNS-answer refusal (EOUTBOUNDREFUSED from the
  // guarded lookup) and the worker's private-literal refusal returned a
  // plain transport failure — no `refused` flag — so the pipeline's
  // synthetic 500 made causeOfLastHop say `network`, and triage filed a
  // configuration refusal as a site outage.
  function pipelineOver(transport: LoopbackHttpTransport, allow: readonly string[] = []): HttpPipeline {
    return new HttpPipeline({
      transport,
      egress: new EgressPolicy({ allow }),
      cookies: new CookieStore(new CookieJar()),
      isTerminated: (): boolean => false,
    });
  }

  it('a hostname whose DNS answer is private → refused flag → failureCause policy', (): void => {
    const transport = new LoopbackHttpTransport({
      allowedHosts: ['*'],
      resolveOverrides: { 'evil-dns.test': [['10.1.2.3']] },
    });
    try {
      const url = `http://evil-dns.test:${String(threaded.port)}/chapter/1`;
      const raw = transport.send(req(url));
      expect(raw.error).toContain('outbound refused');
      expect(raw.refused).toBe(true);
      const pipeline = pipelineOver(transport);
      expect(pipeline.get(url)).toBe(false);
      expect(pipeline.refused).toBe(true);
      expect(causeOfLastHop(pipeline)).toBe('policy');
    } finally {
      transport.dispose();
    }
  });

  it('a private IP literal in a non-dotted spelling (passes the host-side egress) → failureCause policy', (): void => {
    const transport = new LoopbackHttpTransport({ allowedHosts: ['*'] });
    try {
      for (const url of ['http://167772161/x', 'http://0xa9.254.169.254/latest', 'http://[::ffff:a9fe:a9fe]/']) {
        const raw = transport.send(req(url));
        expect(raw.error, url).toContain('outbound refused');
        expect(raw.refused, url).toBe(true);
      }
      // through the module pipeline (the bracketed v6 form never leaves
      // it: the request-URL massaging percent-encodes the brackets)
      for (const url of ['http://167772161/x', 'http://0xa9.254.169.254/latest', 'http://0300.0250.0.1/']) {
        const pipeline = pipelineOver(transport);
        expect(pipeline.get(url), url).toBe(false);
        expect(causeOfLastHop(pipeline), url).toBe('policy');
      }
    } finally {
      transport.dispose();
    }
  });

  it('control: a plain transport failure (connection refused) stays `network`', (): void => {
    const transport = new LoopbackHttpTransport({ allowedHosts: [] });
    try {
      const pipeline = pipelineOver(transport, ['127.0.0.1']);
      expect(pipeline.get('http://127.0.0.1:1/closed')).toBe(false);
      expect(pipeline.refused).toBe(false);
      expect(causeOfLastHop(pipeline)).toBe('network');
    } finally {
      transport.dispose();
    }
  });
});

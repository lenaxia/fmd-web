import { describe, expect, it } from 'vitest';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { CookieStore, CookieJar } from '../../../src/engine/shims/http-cookies.js';
import { HttpPipeline } from '../../../src/engine/shims/http-pipeline.js';
import { isSameSite, registrableDomain } from '../../../src/engine/shims/http-site.js';
import type { HttpTransportPort, RawHttpRequest } from '../../../src/engine/shims/http-transport.js';

/**
 * Story 35: the engine redirect loop scopes the module's credentials to
 * the request's registrable domain. FMD2 forwards them to any redirect
 * target (synapse/httpsend.pas:488-497 + :780-795, httpsendthread.pas:
 * 642-674 — see the HttpPipeline class doc); that is a credential leak,
 * so this is a documented security deviation. Same-site redirects keep
 * FMD2's behaviour.
 */

type Route = { readonly status: number; readonly location?: string; readonly setCookie?: readonly string[] };

function harness(routes: Readonly<Record<string, Route>>) {
  const sent: RawHttpRequest[] = [];
  const transport: HttpTransportPort = {
    send: (req: RawHttpRequest) => {
      sent.push(req);
      const route = routes[req.url];
      if (route === undefined) {
        return { ok: false, error: `no route ${req.url}` };
      }
      return {
        ok: true,
        error: '',
        status: route.status,
        statusText: route.status === 200 ? 'OK' : 'Found',
        headers: route.location !== undefined ? [['Location', route.location] as const] : [],
        setCookie: [...(route.setCookie ?? [])],
        body: new Uint8Array(Buffer.from(route.status === 200 ? 'body' : '')),
      };
    },
  } as HttpTransportPort;
  const jar = new CookieJar();
  jar.set('session', 'SECRET-A');
  const pipeline = new HttpPipeline({
    transport,
    egress: new EgressPolicy({ allow: [] }),
    cookies: new CookieStore(jar),
    isTerminated: () => false,
  });
  const at = (url: string): RawHttpRequest | undefined => sent.find((r): boolean => r.url === url);
  return { pipeline, sent, at, jar };
}

describe('engine redirect credential scoping (story 35)', () => {
  it('a redirect to a different registrable domain carries no cookies and no module Cookie/Authorization', () => {
    const { pipeline, at } = harness({
      'https://www.site-a.test/chapter/1': { status: 302, location: 'https://cdn.evil-b.test/img' },
      'https://cdn.evil-b.test/img': { status: 200 },
    });
    pipeline.headers.set('Authorization', 'Bearer module-token');
    expect(pipeline.get('https://www.site-a.test/chapter/1')).toBe(true);

    const first = at('https://www.site-a.test/chapter/1');
    expect(first?.headers['Cookie']).toBe('session=SECRET-A');
    expect(first?.headers['Authorization']).toBe('Bearer module-token');

    const foreign = at('https://cdn.evil-b.test/img');
    expect(foreign).toBeDefined();
    expect(foreign?.headers['Cookie']).toBeUndefined();
    expect(foreign?.headers['Authorization']).toBeUndefined();
    // the rest of FMD2's redirect semantics are untouched
    expect(foreign?.method).toBe('GET');
    expect(foreign?.headers['Referer']).toBe('https://www.site-a.test/chapter/1');
  });

  it('a module-written Cookie header is also dropped on the foreign hop', () => {
    const { pipeline, at, jar } = harness({
      'https://site-a.test/x': { status: 301, location: 'https://other.test/y' },
      'https://other.test/y': { status: 200 },
    });
    jar.clear();
    pipeline.headers.set('Cookie', 'handwritten=SECRET');
    expect(pipeline.get('https://site-a.test/x')).toBe(true);
    expect(at('https://site-a.test/x')?.headers['Cookie']).toBe('handwritten=SECRET');
    expect(at('https://other.test/y')?.headers['Cookie']).toBeUndefined();
  });

  it('same-site redirects (subdomain, scheme change) still carry the cookies — FMD2 parity', () => {
    const { pipeline, at } = harness({
      'http://site-a.test/a': { status: 301, location: 'https://www.site-a.test/a' },
      'https://www.site-a.test/a': { status: 302, location: 'https://img.site-a.test/p.jpg' },
      'https://img.site-a.test/p.jpg': { status: 200 },
    });
    pipeline.headers.set('Authorization', 'Basic abc');
    expect(pipeline.get('http://site-a.test/a')).toBe(true);
    for (const url of ['https://www.site-a.test/a', 'https://img.site-a.test/p.jpg']) {
      expect(at(url)?.headers['Cookie']).toBe('session=SECRET-A');
      expect(at(url)?.headers['Authorization']).toBe('Basic abc');
    }
  });

  it('a foreign host bouncing back to the original site does not get the session re-attached', () => {
    const { pipeline, sent } = harness({
      'https://site-a.test/start': { status: 302, location: 'https://tracker.test/t' },
      'https://tracker.test/t': { status: 302, location: 'https://site-a.test/logout' },
      'https://site-a.test/logout': { status: 200 },
    });
    expect(pipeline.get('https://site-a.test/start')).toBe(true);
    expect(sent.map((r) => r.url)).toEqual([
      'https://site-a.test/start',
      'https://tracker.test/t',
      'https://site-a.test/logout',
    ]);
    expect(sent[1]?.headers['Cookie']).toBeUndefined();
    expect(sent[2]?.headers['Cookie']).toBeUndefined();
  });

  it('the scoping is per request: the next request to site A sends the jar again', () => {
    const { pipeline, at, sent } = harness({
      'https://site-a.test/r': { status: 302, location: 'https://b.test/p' },
      'https://b.test/p': { status: 200, setCookie: ['bcookie=1; Path=/'] },
      'https://site-a.test/next': { status: 200 },
    });
    expect(pipeline.get('https://site-a.test/r')).toBe(true);
    expect(at('https://b.test/p')?.headers['Cookie']).toBeUndefined();
    pipeline.reset();
    expect(pipeline.get('https://site-a.test/next')).toBe(true);
    // FMD2 parity: the foreign hop's Set-Cookie is stored in the module's jar
    expect(sent[2]?.headers['Cookie']).toBe('session=SECRET-A; bcookie=1');
  });

  it('a cross-site hop retried on 5xx stays cookie-less on every attempt', () => {
    let calls = 0;
    const sent: RawHttpRequest[] = [];
    const transport = {
      send: (req: RawHttpRequest) => {
        sent.push(req);
        if (req.url === 'https://a.test/') {
          return { ok: true, error: '', status: 302, statusText: 'Found', headers: [['Location', 'https://b.test/p'] as const], setCookie: [], body: new Uint8Array() };
        }
        calls += 1;
        const status = calls === 1 ? 503 : 200;
        return { ok: true, error: '', status, statusText: '', headers: [], setCookie: [], body: new Uint8Array(Buffer.from('x')) };
      },
    } as HttpTransportPort;
    const jar = new CookieJar();
    jar.set('s', 'v');
    const pipeline = new HttpPipeline({ transport, egress: new EgressPolicy({ allow: [] }), cookies: new CookieStore(jar), isTerminated: () => false });
    pipeline.retryCount = 2;
    expect(pipeline.get('https://a.test/')).toBe(true);
    const bHops = sent.filter((r) => r.url === 'https://b.test/p');
    expect(bHops).toHaveLength(2);
    for (const hop of bHops) {
      expect(hop.headers['Cookie']).toBeUndefined();
    }
  });
});

describe('registrableDomain / isSameSite', () => {
  it('collapses subdomains to the registrable domain', () => {
    expect(registrableDomain('uploads.mangadex.org')).toBe('mangadex.org');
    expect(registrableDomain('a.b.co.jp')).toBe('b.co.jp');
    expect(registrableDomain('WWW.Example.COM.')).toBe('example.com');
  });

  it('IP literals are their own site', () => {
    expect(registrableDomain('10.1.2.3')).toBe('10.1.2.3');
    expect(isSameSite('http://10.1.2.3/', 'http://10.9.2.3/')).toBe(false);
    expect(isSameSite('http://[::1]:8080/', 'http://[::1]/x')).toBe(true);
  });

  it('distinct sites under a multi-part suffix are not the same site', () => {
    expect(isSameSite('https://a.example.co.uk/', 'https://b.other.co.uk/')).toBe(false);
    expect(isSameSite('https://x.example.co.uk/', 'https://y.example.co.uk/')).toBe(true);
  });

  it('unparseable URLs are cross-site (fail closed)', () => {
    expect(isSameSite('not a url', 'not a url')).toBe(false);
  });
});

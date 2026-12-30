import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * Required reverse proxy (story 20, owner ruling 2026-12-27) — the
 * deployment artifacts, OFFLINE structural pins (the real compose render
 * is asserted by scripts/compose-check.sh on docker/tooling hosts):
 *
 * - docker/compose.yml ships the digest-pinned Caddy `proxy` in front of
 *   `app`; the app publishes NO port and trusts the proxy by name;
 * - docker/Caddyfile forwards to app:3000 for the configured site only;
 * - the e2e overlay goes through the proxy on host port 3000;
 * - the README quickstarts never publish the app port and always pair
 *   the app with a trusted proxy;
 * - docs/REVERSE-PROXY.md covers Caddy, Traefik, nginx, Authelia,
 *   Authentik, PocketID and every guard setting.
 */

const CADDY_PIN = 'caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0';

interface Service {
  readonly image?: string;
  readonly ports?: readonly unknown[];
  readonly expose?: readonly string[];
  readonly environment?: Record<string, string>;
  readonly volumes?: readonly string[];
  readonly depends_on?: unknown;
}

function root(rel: string): string {
  return fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
}

function compose(rel: string): Record<string, Service> {
  // `!override` (compose ≥2.24 merge tag) parses as a plain sequence here.
  const doc = parse(readFileSync(root(rel), 'utf8'), { customTags: [{ tag: '!override', collection: 'seq', resolve: (v: unknown): unknown => v }] }) as {
    services?: Record<string, Service>;
  };
  return doc.services ?? {};
}

describe('docker/compose.yml — the bundled reverse proxy', (): void => {
  const services = compose('docker/compose.yml');

  it('the app publishes no port and trusts only the proxy service', (): void => {
    const app = services['app'];
    expect(app?.ports).toBeUndefined();
    expect(app?.expose).toEqual(['3000']);
    expect(app?.environment?.['FMD_TRUSTED_PROXIES']).toBe('${FMD_TRUSTED_PROXIES:-proxy}');
    // Required with a trusted proxy (the app refuses to boot otherwise);
    // the default is the loopback-only proxy's own URL.
    expect(app?.environment?.['FMD_PUBLIC_ORIGIN']).toBe('${FMD_PUBLIC_ORIGIN:-http://localhost:8080}');
    expect(app?.environment).not.toHaveProperty('FMD_ALLOW_DIRECT');
  });

  it('PR #3 review finding 1: the DEFAULT proxy publish is loopback-only (127.0.0.1:8080), not parameterizable to the LAN', (): void => {
    const proxy = services['proxy'];
    expect(proxy?.image).toBe(CADDY_PIN);
    expect(proxy?.ports).toEqual(['127.0.0.1:${FMD_HTTP_PORT:-8080}:80']);
    for (const port of (proxy?.ports ?? []) as string[]) {
      expect(port.startsWith('127.0.0.1:'), port).toBe(true);
    }
    expect(readFileSync(root('docker/compose.yml'), 'utf8')).not.toContain('FMD_BIND_ADDRESS');
    expect(proxy?.volumes).toContain('./Caddyfile:/etc/caddy/Caddyfile:ro');
    expect(proxy?.volumes).toContain('./caddy-auth:/etc/caddy/auth:ro');
    expect(proxy?.environment?.['FMD_SITE_ADDRESS']).toBe('${FMD_SITE_ADDRESS:-http://localhost}');
    expect(proxy?.environment?.['FMD_AUTH']).toBe('${FMD_AUTH:-none}');
    // null = passed only when set (an empty value would drop the snippet default).
    expect(proxy?.environment?.['FMD_AUTH_UPSTREAM']).toBeNull();
  });

  it('docker/compose.public.yml: LAN exposure REQUIRES site address + public origin + SSO, and refuses FMD_AUTH=none', (): void => {
    const pub = compose('docker/compose.public.yml');
    expect(pub['proxy']?.ports).toEqual([
      '${FMD_BIND_ADDRESS:-0.0.0.0}:${FMD_HTTP_PORT:-80}:80',
      '${FMD_BIND_ADDRESS:-0.0.0.0}:${FMD_HTTPS_PORT:-443}:443',
      '${FMD_BIND_ADDRESS:-0.0.0.0}:${FMD_HTTPS_PORT:-443}:443/udp',
    ]);
    expect(pub['proxy']?.environment?.['FMD_SITE_ADDRESS']).toMatch(/^\$\{FMD_SITE_ADDRESS:\?/);
    expect(pub['proxy']?.environment?.['FMD_AUTH']).toMatch(/^\$\{FMD_AUTH:\?/);
    expect(pub['app']?.environment?.['FMD_PUBLIC_ORIGIN']).toMatch(/^\$\{FMD_PUBLIC_ORIGIN:\?/);
    expect(pub['proxy']?.volumes).toEqual(['./caddy-auth/refuse.caddy:/etc/caddy/auth/none.caddy:ro']);
    expect(readFileSync(root('docker/caddy-auth/refuse.caddy'), 'utf8')).toMatch(/^respond ".*" 403$/m);
  });

  it('docker/Caddyfile serves only the configured site and forwards to app:3000', (): void => {
    const caddyfile = readFileSync(root('docker/Caddyfile'), 'utf8');
    const active = caddyfile
      .split('\n')
      .filter((line): boolean => !line.trim().startsWith('#') && line.trim() !== '');
    expect(active).toEqual([
      '{$FMD_SITE_ADDRESS:http://localhost} {',
      '\tencode zstd gzip',
      '\troute {',
      '\t\t@fmd_auth_unsupported not expression `{env.FMD_AUTH} in ["", "none", "authelia", "authentik", "oauth2-proxy"]`',
      '\t\trespond @fmd_auth_unsupported "fmd-web: unsupported FMD_AUTH value — use none, authelia, authentik or oauth2-proxy (docs/REVERSE-PROXY.md)" 403',
      '\t\trequest_header -Remote-*',
      '\t\trequest_header -X-Authentik-*',
      '\t\trequest_header -X-Auth-Request-*',
      '\t\timport /etc/caddy/auth/{$FMD_AUTH:none}.caddy',
      '\t\treverse_proxy app:3000',
      '\t}',
      '}',
    ]);
    expect(caddyfile).toContain('UNTESTED AGAINST A LIVE IdP');
  });

  it('v0.5.0 audit GAP 5: FMD_AUTH is whitelisted — a glob or unknown value answers 403 before any snippet, so it cannot drop the SSO or the overlay refusal', (): void => {
    const caddyfile = readFileSync(root('docker/Caddyfile'), 'utf8');
    const lines = caddyfile
      .split('\n')
      .map((line): string => line.trim())
      .filter((line): boolean => !line.startsWith('#') && line !== '');
    const guard = lines.find((line): boolean => line.startsWith('@fmd_auth_unsupported '));
    const allowed = [...(guard ?? '').matchAll(/"([^"]*)"/g)].map((m): string => m[1] ?? '');
    // Exactly the shipped snippet names (refuse.caddy is the overlay's mount
    // source, not a value) plus '' (unset → the {$FMD_AUTH:none} default).
    const snippets = readdirSync(root('docker/caddy-auth'))
      .filter((file): boolean => file.endsWith('.caddy') && file !== 'refuse.caddy')
      .map((file): string => file.replace(/\.caddy$/, ''));
    expect([...allowed].sort()).toEqual(['', ...snippets].sort());
    expect(guard).toMatch(/^@fmd_auth_unsupported not expression `\{env\.FMD_AUTH\} in \[/);
    // The guard runs FIRST inside route{} (written order) and terminates.
    const routeStart = lines.indexOf('route {');
    expect(lines[routeStart + 1]).toBe(guard);
    expect(lines[routeStart + 2]).toMatch(/^respond @fmd_auth_unsupported ".*" 403$/);
    // Between the guard and the import only client-header deletions (GAP-4).
    const importAt = lines.indexOf('import /etc/caddy/auth/{$FMD_AUTH:none}.caddy');
    expect(importAt).toBeGreaterThan(routeStart + 2);
    expect(lines.slice(routeStart + 3, importAt).every((line): boolean => line.startsWith('request_header -'))).toBe(true);
    // Every value the docs and compose name is on the list.
    for (const value of ['none', 'authelia', 'authentik', 'oauth2-proxy']) {
      expect(allowed).toContain(value);
    }
  });

  it('acceptance dry run GAP-4: every vendor identity header a snippet copies is stripped from the CLIENT request before any snippet runs', (): void => {
    const lines = readFileSync(root('docker/Caddyfile'), 'utf8')
      .split('\n')
      .map((line): string => line.trim())
      .filter((line): boolean => !line.startsWith('#') && line !== '');
    const importAt = lines.indexOf('import /etc/caddy/auth/{$FMD_AUTH:none}.caddy');
    const stripped = lines
      .slice(0, importAt)
      .filter((line): boolean => line.startsWith('request_header -'))
      .map((line): string => line.slice('request_header -'.length).toLowerCase());
    const strips = (header: string): boolean =>
      stripped.some((field): boolean => (field.endsWith('*') ? header.startsWith(field.slice(0, -1)) : header === field));
    for (const name of ['authelia', 'authentik', 'oauth2-proxy']) {
      const copied = readFileSync(root(`docker/caddy-auth/${name}.caddy`), 'utf8')
        .split('\n')
        .map((line): string => line.trim())
        .filter((line): boolean => line.startsWith('copy_headers '))
        .flatMap((line): string[] => line.slice('copy_headers '.length).split(/\s+/));
      expect(copied.length).toBeGreaterThan(0);
      for (const header of copied) {
        expect({ snippet: name, header, stripped: strips(header.toLowerCase()) }).toEqual({ snippet: name, header, stripped: true });
      }
    }
  });

  it('every SSO snippet is marked untested against a live IdP; Authentik follows the official route{} order', (): void => {
    for (const name of ['authelia', 'authentik', 'oauth2-proxy']) {
      const snippet = readFileSync(root(`docker/caddy-auth/${name}.caddy`), 'utf8');
      expect(snippet, name).toMatch(/UNTESTED AGAINST A LIVE/);
      expect(snippet, name).toContain('forward_auth');
    }
    const authentik = readFileSync(root('docker/caddy-auth/authentik.caddy'), 'utf8')
      .split('\n')
      .filter((line): boolean => !line.trim().startsWith('#') && line.trim() !== '');
    // Outpost path proxied BEFORE forward_auth (the Caddyfile wraps the import in route{}).
    expect(authentik[0]).toMatch(/^reverse_proxy \/outpost\.goauthentik\.io\/\* /);
    // (its block sets the forwarded headers: sso-forwarded-headers.test.ts)
    const forwardAuth = authentik.findIndex((line): boolean => line.startsWith('forward_auth '));
    expect(forwardAuth).toBeGreaterThan(0);
    expect(authentik.slice(1, forwardAuth).every((line): boolean => line.startsWith('\t') || line === '}')).toBe(true);
    expect(readFileSync(root('docker/caddy-auth/none.caddy'), 'utf8').split('\n').every((l) => l.startsWith('#') || l.trim() === '')).toBe(true);
  });

  it('the e2e overlay reaches the app through the proxy on host port 3000 only', (): void => {
    const e2e = compose('docker/compose.e2e.yml');
    expect(e2e['proxy']?.ports).toEqual(['127.0.0.1:3000:3000']);
    expect(e2e['app']?.environment?.['FMD_PUBLIC_ORIGIN']).toBe('http://localhost:3000');
    expect(e2e['proxy']?.environment?.['FMD_SITE_ADDRESS']).toBe('http://:3000');
    expect(e2e['app']?.ports).toBeUndefined();
    expect(readFileSync(root('docker/compose.e2e.yml'), 'utf8')).toContain('ports: !override');
  });
});

describe('README quickstarts + docs/REVERSE-PROXY.md', (): void => {
  const readme = readFileSync(root('README.md'), 'utf8');
  const quickstart = readme.slice(readme.indexOf('## Quickstart'), readme.indexOf('### Screenshots'));

  it('no quickstart publishes the app port; every container form pairs the app with a trusted proxy', (): void => {
    expect(quickstart).not.toMatch(/-p 3000:3000/);
    expect(quickstart).not.toMatch(/"3000:3000"/);
    expect(quickstart).toMatch(/docker run [^`]*--network fmd-web[^`]*-e FMD_TRUSTED_PROXIES=fmd-web-proxy/);
    expect(quickstart).toContain('caddy reverse-proxy --from http://localhost --to fmd-web:3000');
    expect(quickstart).toContain('FMD_TRUSTED_PROXIES: proxy');
    expect(quickstart).toContain('caddy reverse-proxy --from http://localhost --to app:3000');
    expect(quickstart).toContain('docs/REVERSE-PROXY.md');
  });

  it('PR #3 review findings 1+2: every quickstart proxy binds 127.0.0.1 and every trusted proxy comes with FMD_PUBLIC_ORIGIN', (): void => {
    expect(quickstart).toContain('-p 127.0.0.1:8080:80');
    expect(quickstart).not.toMatch(/-p (80|443):/);
    expect(quickstart).toContain('- "127.0.0.1:8080:80"');
    expect(quickstart).not.toMatch(/- "(80|443):(80|443)"/);
    expect(quickstart).toContain('-e FMD_PUBLIC_ORIGIN=http://localhost:8080');
    expect(quickstart).toContain('FMD_PUBLIC_ORIGIN: http://localhost:8080');
    expect(quickstart).toMatch(/FMD_TRUSTED_PROXIES=127\.0\.0\.1 AND FMD_PUBLIC_ORIGIN=/);
    expect(quickstart).toContain('-f docker/compose.public.yml');
    // The Caddy image is digest-pinned in the README too (review note 4).
    expect(quickstart.match(/caddy:2\.11\.9-alpine[^\s]*/g)?.every((ref) => ref === CADDY_PIN)).toBe(true);
  });

  it('the Caddy pin is the same in compose, compose-check and the docs', (): void => {
    expect(readFileSync(root('scripts/compose-check.sh'), 'utf8')).toContain(CADDY_PIN);
    expect(readFileSync(root('docs/docker-pinning.md'), 'utf8')).toContain(CADDY_PIN.split('@')[1] ?? '');
  });

  it('REVERSE-PROXY.md covers every proxy, every SSO and every guard setting', (): void => {
    const path = root('docs/REVERSE-PROXY.md');
    expect(existsSync(path)).toBe(true);
    const doc = readFileSync(path, 'utf8');
    for (const heading of ['### Caddy', '### Traefik', '### nginx', '### Authelia', '### Authentik', '### PocketID', '## Option 2 — behind an existing proxy', '## Threat model']) {
      expect(doc, heading).toContain(heading);
    }
    for (const setting of ['FMD_TRUSTED_PROXIES', 'FMD_PUBLIC_ORIGIN', 'FMD_ALLOW_DIRECT', 'FMD_SITE_ADDRESS']) {
      expect(doc, setting).toContain(`\`${setting}\``);
    }
    // nginx must pass the original host (the app 421s the upstream name otherwise).
    expect(doc).toContain('proxy_set_header Host $host;');
    expect(doc).toContain('proxy_set_header Upgrade $http_upgrade;');
  });
});

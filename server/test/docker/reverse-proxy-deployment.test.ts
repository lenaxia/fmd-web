import { existsSync, readFileSync } from 'node:fs';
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
    expect(app?.environment?.['FMD_PUBLIC_ORIGIN']).toBe('${FMD_PUBLIC_ORIGIN:-}');
    expect(app?.environment).not.toHaveProperty('FMD_ALLOW_DIRECT');
  });

  it('the proxy is digest-pinned Caddy on 80/443 with the repo Caddyfile', (): void => {
    const proxy = services['proxy'];
    expect(proxy?.image).toBe(CADDY_PIN);
    expect(proxy?.ports).toEqual(['${FMD_HTTP_PORT:-80}:80', '${FMD_HTTPS_PORT:-443}:443', '${FMD_HTTPS_PORT:-443}:443/udp']);
    expect(proxy?.volumes).toContain('./Caddyfile:/etc/caddy/Caddyfile:ro');
    expect(proxy?.environment?.['FMD_SITE_ADDRESS']).toBe('${FMD_SITE_ADDRESS:-http://localhost}');
  });

  it('docker/Caddyfile serves only the configured site and forwards to app:3000', (): void => {
    const caddyfile = readFileSync(root('docker/Caddyfile'), 'utf8');
    const active = caddyfile
      .split('\n')
      .filter((line): boolean => !line.trim().startsWith('#') && line.trim() !== '');
    expect(active[0]).toBe('{$FMD_SITE_ADDRESS:http://localhost} {');
    expect(active).toContain('\treverse_proxy app:3000');
    // SSO examples present but disabled by default.
    expect(caddyfile).toContain('# forward_auth authelia:9091 {');
    expect(active.some((line): boolean => line.includes('forward_auth'))).toBe(false);
  });

  it('the e2e overlay reaches the app through the proxy on host port 3000 only', (): void => {
    const e2e = compose('docker/compose.e2e.yml');
    expect(e2e['proxy']?.ports).toEqual(['3000:3000']);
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

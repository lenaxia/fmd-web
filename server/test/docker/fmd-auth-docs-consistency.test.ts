import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * FMD_AUTH docs consistency (story 35, from the v0.5.0 audit + PR #3/#12
 * reviews): the set of supported FMD_AUTH values is defined by the
 * snippet files in docker/caddy-auth/ — every place that LISTS the values
 * must name exactly that set, so adding, renaming or dropping a snippet
 * without updating the docs (or the reverse) fails offline.
 */

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel: string): string => readFileSync(`${ROOT}${rel}`, 'utf8');

/** SSO snippet names: every docker/caddy-auth/*.caddy except none/refuse. */
function ssoSnippets(): string[] {
  return readdirSync(`${ROOT}docker/caddy-auth`)
    .filter((f): boolean => f.endsWith('.caddy'))
    .map((f): string => f.slice(0, -'.caddy'.length))
    .filter((n): boolean => n !== 'none' && n !== 'refuse')
    .sort();
}

const sorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

describe('FMD_AUTH values are named consistently (story 35)', () => {
  const sso = ssoSnippets();

  it('the shipped SSO snippets are authelia, authentik, oauth2-proxy (+ none, refuse)', () => {
    expect(sso).toEqual(['authelia', 'authentik', 'oauth2-proxy']);
  });

  it('each value snippet names itself in its header comment', () => {
    for (const name of [...sso, 'none']) {
      const first = read(`docker/caddy-auth/${name}.caddy`).split('\n')[0] ?? '';
      expect(first.startsWith(`# FMD_AUTH=${name} `), `${name}.caddy header: ${first}`).toBe(true);
    }
  });

  it('docs/REVERSE-PROXY.md settings table lists exactly the snippets', () => {
    const row = read('docs/REVERSE-PROXY.md')
      .split('\n')
      .find((l): boolean => l.startsWith('| `FMD_AUTH` |'));
    expect(row).toBeDefined();
    const description = (row ?? '').split('|')[3] ?? '';
    const named = [...description.matchAll(/`([a-z0-9-]+)`/g)].map((m): string => m[1] ?? '');
    expect(sorted(named)).toEqual(sso);
  });

  it('refuse.caddy points at exactly the snippets', () => {
    const hint = /Pick FMD_AUTH=([a-z0-9|-]+)/.exec(read('docker/caddy-auth/refuse.caddy'));
    expect(hint?.[1]).toBeDefined();
    expect(sorted((hint?.[1] ?? '').split('|'))).toEqual(sso);
  });

  it('the Caddyfile header names none and every snippet', () => {
    const caddyfile = read('docker/Caddyfile');
    const header = caddyfile.slice(caddyfile.indexOf('# FMD_AUTH picks'), caddyfile.indexOf('{$FMD_SITE_ADDRESS'));
    expect(header).toContain('none');
    for (const name of sso) {
      expect(header, `Caddyfile header must name ${name}`).toContain(name);
    }
  });

  it('a Caddyfile value whitelist (when present) admits exactly "", none and the snippets', () => {
    const caddyfile = read('docker/Caddyfile');
    const whitelist = /\{env\.FMD_AUTH\} in \[([^\]]*)\]/.exec(caddyfile);
    if (whitelist === null) {
      return; // pre-whitelist tree (PR #12 adds it); the other pins still hold
    }
    const values = [...(whitelist[1] ?? '').matchAll(/"([^"]*)"/g)].map((m): string => m[1] ?? '');
    expect(sorted(values)).toEqual(sorted(['', 'none', ...sso]));
    const message = /unsupported FMD_AUTH value — use ([^(]*)\(/.exec(caddyfile)?.[1] ?? '';
    for (const name of ['none', ...sso]) {
      expect(message, `403 message must name ${name}`).toContain(name);
    }
  });

  it('every FMD_AUTH=<value> example in the docs is a supported value', () => {
    const supported = new Set(['none', ...sso]);
    for (const rel of ['docs/REVERSE-PROXY.md', 'docs/RELEASE-NOTES.md', 'README.md', 'docker/compose.yml', 'docker/compose.public.yml']) {
      for (const m of read(rel).matchAll(/FMD_AUTH=([A-Za-z0-9_-]+)/g)) {
        const value = m[1] ?? '';
        expect(supported.has(value), `${rel}: FMD_AUTH=${value} is not a shipped snippet`).toBe(true);
      }
    }
  });
});

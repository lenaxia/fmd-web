import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * Live egress default in the shipped deployment artifacts (operator
 * review F1, P0): `FMD_HTTP_ALLOW_HOSTS` was unset in the Dockerfile
 * ENV, docker/compose.yml and every README quickstart, so following any
 * quickstart literally produced an instance that refused EVERY site hop
 * (502 `loopback transport refuses non-loopback host`). OFFLINE
 * structural pins (the real compose render is asserted by
 * scripts/compose-check.sh on docker/tooling hosts):
 *
 * - the image ENV ships `FMD_HTTP_ALLOW_HOSTS=*`;
 * - docker/compose.yml defaults it to `*` (env-overridable);
 * - the e2e overlay pins it back to the mock container explicitly — the
 *   base `environment:` beats the overlay's env_file in compose
 *   precedence, so without the pin the hermetic leg would run with `*`;
 * - every README quickstart (docker run, compose install form, process
 *   twin) carries the setting.
 */

const root = (rel: string): string => fileURLToPath(new URL(`../../../${rel}`, import.meta.url));

interface ComposeService {
  readonly environment?: Record<string, string> | ReadonlyArray<string>;
  readonly env_file?: unknown;
}

function appEnv(file: string): Record<string, string> {
  const doc = parse(readFileSync(root(file), 'utf8'), { customTags: [{ tag: '!override', collection: 'seq', resolve: (v: unknown): unknown => v }] }) as { services?: Record<string, ComposeService> };
  const env: unknown = doc.services?.['app']?.environment ?? {};
  if (Array.isArray(env)) {
    return Object.fromEntries(
      (env as string[]).map((entry): [string, string] => {
        const [key, value = ''] = entry.split('=', 2);
        return [key ?? '', value];
      }),
    );
  }
  return { ...(env as Record<string, string>) };
}

describe('live egress default — Dockerfile / compose / README quickstarts (operator F1)', (): void => {
  it('the image ENV ships FMD_HTTP_ALLOW_HOSTS=* (one ENV instruction with the runtime defaults)', (): void => {
    const dockerfile = readFileSync(root('docker/Dockerfile'), 'utf8');
    const env = /^ENV NODE_ENV=production \\\n((?:[ \t]+\S+ \\\n)*[ \t]+\S+)\n/m.exec(dockerfile);
    expect(env).not.toBeNull();
    const pairs = (env?.[1] ?? '').split('\n').map((line): string => line.replace(/\\$/, '').trim());
    expect(pairs).toContain('FMD_HTTP_ALLOW_HOSTS=*');
  });

  it('docker/compose.yml defaults the app to `*`, overridable from the shell env', (): void => {
    expect(appEnv('docker/compose.yml')['FMD_HTTP_ALLOW_HOSTS']).toBe('${FMD_HTTP_ALLOW_HOSTS:-*}');
  });

  it('the e2e overlay pins the allow-list back to the mock (base environment beats overlay env_file)', (): void => {
    expect(appEnv('docker/compose.e2e.yml')['FMD_HTTP_ALLOW_HOSTS']).toBe('e2e-mock.test');
  });

  it('every README quickstart carries the live setting', (): void => {
    const readme = readFileSync(root('README.md'), 'utf8');
    const quickstart = readme.slice(readme.indexOf('## Quickstart'), readme.indexOf('### Screenshots'));
    // docker run (published image)
    expect(quickstart).toMatch(/docker run [^`]*-e FMD_HTTP_ALLOW_HOSTS='\*'/);
    // compose install form
    expect(quickstart).toContain('FMD_HTTP_ALLOW_HOSTS: "*"');
    // process twin
    expect(quickstart).toMatch(/FMD_HTTP_ALLOW_HOSTS='\*' [^`]*node server\/dist\/src\/runtime-entry\.js/);
  });
});

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The bundled Caddyfile refuses to start on a bad FMD_AUTH, but Caddy's
 * message depends on the value (release-0.5.0 re-audit NEW 2: the docs
 * quoted `File to import not found` for every case). Each case below was
 * observed with Caddy 2.11.9 on the shipped Caddyfile; the docs must
 * name the real message per case.
 *
 * With a caddy binary (CADDY_BIN, or `caddy` on PATH) the cases are also
 * replayed live through `caddy validate`; CI installs the pinned Caddy
 * (gates.yml), elsewhere the leg skips without one.
 */

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

interface RefusalCase {
  readonly value: string;
  /** How REVERSE-PROXY.md's table shows the value. */
  readonly shown: string;
  /** The message prefix Caddy logs (auth-dir path elided). */
  readonly message: string;
}

const CASES: readonly RefusalCase[] = [
  { value: 'autheliaa', shown: '`autheliaa`', message: 'File to import not found' },
  { value: 'authelia ', shown: '`authelia `', message: 'File to import not found' },
  { value: ' authelia', shown: '` authelia`', message: 'Could not import' },
  { value: 'auth[e]lia', shown: '`auth[e]lia`', message: 'Glob pattern may only contain one wildcard' },
];

function caddyBinary(): string | undefined {
  const candidates = [process.env['CADDY_BIN'], 'caddy'].filter((c): c is string => c !== undefined && c !== '');
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['version'], { encoding: 'utf8' });
    if (probe.status === 0) {
      return bin;
    }
  }
  return undefined;
}

describe('docs name the real Caddy refusal message per FMD_AUTH case', (): void => {
  const table = read('docs/REVERSE-PROXY.md')
    .split('\n')
    .filter((line): boolean => line.startsWith('| '));

  for (const c of CASES) {
    it(`REVERSE-PROXY.md: ${JSON.stringify(c.value)} → ${c.message}`, (): void => {
      const row = table.find((line): boolean => line.split('|')[1]?.includes(c.shown) ?? false);
      expect(row, `no table row shows ${c.shown}`).toBeDefined();
      expect(row ?? '').toContain(c.message);
    });
  }

  it('the Caddyfile header names every distinct message', (): void => {
    const caddyfile = read('docker/Caddyfile');
    const header = caddyfile.slice(0, caddyfile.indexOf('{$FMD_SITE_ADDRESS')).replace(/\n#\s*/g, ' ');
    for (const message of new Set(CASES.map((c): string => c.message))) {
      expect(header).toContain(message);
    }
  });
});

const caddy = caddyBinary();
const work = caddy !== undefined ? mkdtempSync(join(tmpdir(), 'fmd-caddy-refusals-')) : '';

afterAll((): void => {
  if (work !== '') {
    rmSync(work, { recursive: true, force: true });
  }
});

describe.skipIf(caddy === undefined)('live: caddy validate on the shipped Caddyfile', (): void => {
  for (const c of [...CASES, { value: 'none', shown: '', message: '' }]) {
    it(`FMD_AUTH=${JSON.stringify(c.value)}`, (): void => {
      const auth = join(work, 'auth');
      cpSync(join(ROOT, 'docker/caddy-auth'), auth, { recursive: true });
      const file = join(work, 'Caddyfile');
      writeFileSync(file, read('docker/Caddyfile').replaceAll('/etc/caddy/auth/', `${auth}/`));
      const run = spawnSync(caddy ?? 'caddy', ['validate', '--config', file, '--adapter', 'caddyfile'], {
        encoding: 'utf8',
        env: { ...process.env, FMD_AUTH: c.value, XDG_DATA_HOME: work, XDG_CONFIG_HOME: work },
      });
      if (c.message === '') {
        expect(run.status).toBe(0);
      } else {
        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain(c.message);
      }
    });
  }
});

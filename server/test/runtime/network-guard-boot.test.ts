import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * PR #3 review finding 2: the REAL runtime entry refuses to boot when a
 * trusted proxy is configured without FMD_PUBLIC_ORIGIN — a clear FATAL
 * line naming the setting, exit 2, before anything listens. Runs the
 * built artifact the image executes (CI builds before tests).
 */

const ENTRY = path.resolve(import.meta.dirname, '../../../server/dist/src/runtime-entry.js');

function boot(env: Record<string, string>): { status: number | null; out: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-guard-boot-'));
  try {
    const result = spawnSync(process.execPath, [ENTRY], {
      env: { ...process.env, PORT: '0', FMD_WEB_DATA_DIR: dataDir, FMD_BOOTSTRAP_DISABLE: '1', ...env },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

describe('runtime entry — network guard boot refusal', (): void => {
  it('a trusted proxy without FMD_PUBLIC_ORIGIN exits 2 with a FATAL line naming FMD_PUBLIC_ORIGIN', (): void => {
    expect(fs.existsSync(ENTRY), `runtime entry not built: ${ENTRY}`).toBe(true);
    for (const proxies of ['127.0.0.1', 'proxy']) {
      const { status, out } = boot({ FMD_TRUSTED_PROXIES: proxies, FMD_PUBLIC_ORIGIN: '' });
      expect(status, out).toBe(2);
      expect(out).toContain(`FATAL: FMD_PUBLIC_ORIGIN is required when FMD_TRUSTED_PROXIES is set (${proxies === 'proxy' ? 'proxy' : '127.0.0.1/32'})`);
      expect(out).toContain('docs/REVERSE-PROXY.md');
      expect(out).not.toContain('listening on port');
    }
  }, 60_000);

  it('a malformed value is the same clean FATAL (never a stack trace)', (): void => {
    const { status, out } = boot({ FMD_TRUSTED_PROXIES: '::ffff:10.0.0.0/64', FMD_PUBLIC_ORIGIN: 'https://fmd.example.com' });
    expect(status, out).toBe(2);
    expect(out).toContain('FATAL: FMD_TRUSTED_PROXIES:');
    expect(out).not.toMatch(/\n\s+at /);
  }, 30_000);
});

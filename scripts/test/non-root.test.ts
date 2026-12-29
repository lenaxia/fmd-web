import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The release gate's non-root assertion (scripts/e2e.sh). `ps -o uid=`
// pads its output ("    0"), and the old string compare `!= "0"` let a
// root server pass as "server uid=    0 (non-root)" (rc1 post-tag audit
// P2-2). The helper is run for real in bash.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB = join(REPO_ROOT, 'scripts', 'lib', 'non-root.sh');
const E2E = join(REPO_ROOT, 'scripts', 'e2e.sh');

function isNonRoot(raw: string): boolean {
  const run = spawnSync('bash', ['-c', '. "$1"; uid_is_non_root "$2"', 'bash', LIB, raw], { encoding: 'utf8' });
  return run.status === 0;
}

function trimmed(raw: string): string {
  const run = spawnSync('bash', ['-c', '. "$1"; uid_trim "$2"', 'bash', LIB, raw], { encoding: 'utf8' });
  return run.stdout;
}

describe('scripts/lib/non-root.sh uid_is_non_root', () => {
  it('fails for root, including the padded `ps -o uid=` form', () => {
    for (const raw of ['0', '    0', '   0', '\t0\n', '00', ' 000 ']) {
      expect(isNonRoot(raw), JSON.stringify(raw)).toBe(false);
    }
  });

  it('fails for output that is not a uid', () => {
    for (const raw of ['', '   ', 'root', '-1', '10 00', '1000x']) {
      expect(isNonRoot(raw), JSON.stringify(raw)).toBe(false);
    }
  });

  it('passes for non-root uids, padded or not', () => {
    for (const raw of ['1000', ' 1000', '  1000\n', '1', '65534', '0100']) {
      expect(isNonRoot(raw), JSON.stringify(raw)).toBe(true);
    }
  });

  it('uid_trim normalizes the logged value', () => {
    expect(trimmed('    0')).toBe('0');
    expect(trimmed(' 1000\n')).toBe('1000');
  });
});

describe('scripts/e2e.sh wiring', () => {
  const source = readFileSync(E2E, 'utf8');

  it('both legs assert through the numeric helper, never a raw string compare', () => {
    expect(source).toContain('. "$ROOT/scripts/lib/non-root.sh"');
    expect(source).toMatch(/uid_is_non_root "\$UID_OUT" \|\| fail/);
    expect(source).toMatch(/uid_is_non_root "\$SERVER_UID" \|\| fail/);
    expect(source).not.toMatch(/\$SERVER_UID" != "0"/);
  });

  it('the process twin drops to an unprivileged user when invoked as root', () => {
    expect(source).toMatch(/if ! uid_is_non_root "\$\(id -u\)"; then/);
    expect(source).toContain('"${RUN_AS[@]}" node server/dist/src/runtime-entry.js');
  });
});

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

/**
 * Story 46 (P3 sweep), two CI-harness pins:
 *  - the docker job's "Run the image" step is hermetic: it boots the
 *    image with the D20 bootstrap disabled, so no PR run syncs live
 *    GitHub modules/catalogs (PR #13 review), and it asserts so;
 *  - scripts/e2e.sh times the SIGTERM drain on a monotonic clock (the
 *    wall clock stepped mid-drain and produced negative drain times).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Step {
  readonly name?: string;
  readonly run?: string;
}

describe('ci.yml: the image-run step makes no upstream calls', () => {
  const ci = parseYaml(readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
    jobs: Record<string, { steps?: Step[] }>;
  };
  const steps = Object.values(ci.jobs).flatMap((job) => job.steps ?? []);
  const run = steps.find((step) => step.name?.startsWith('Run the image') === true)?.run ?? '';

  it('boots the image with FMD_BOOTSTRAP_DISABLE=1 and asserts the disabled log line', () => {
    expect(run).toMatch(/docker run [^\n]*-e FMD_BOOTSTRAP_DISABLE=1[^\n]* fmd-web:ci/);
    expect(run).toContain("grep -q 'bootstrap: disabled (FMD_BOOTSTRAP_DISABLE=1)'");
  });
});

describe('e2e.sh: the drain is timed on a monotonic clock', () => {
  const script = readFileSync(join(REPO_ROOT, 'scripts/e2e.sh'), 'utf8');
  const drain = script.slice(script.indexOf('SIGTERM graceful drain'), script.indexOf('drain-ms.txt'));

  it('never reads the wall clock for DRAIN_MS', () => {
    expect(drain).not.toMatch(/date \+%s/);
    expect(drain).toMatch(/DRAIN_STARTED_MS=\$\(mono_ms\)/);
    expect(drain).toMatch(/DRAIN_MS=\$\(\( \$\(mono_ms\) - DRAIN_STARTED_MS \)\)/);
    expect(drain).toMatch(/time\.monotonic\(\)/);
  });
});

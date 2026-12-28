import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * v0.5.0 release audit GAP 4: the node:24-bookworm-slim pin drifted from
 * the registry and nothing in CI noticed (the gates container has no
 * docker CLI, so scripts/compose-check.sh — the only freshness check —
 * skips there). Freshness stays a docker-host check; this offline pin
 * keeps the five places that record the digest in agreement, so a
 * re-pin cannot update one and miss another.
 */

function root(rel: string): string {
  return fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
}

const SLIM = /node:24-bookworm-slim@(sha256:[0-9a-f]{64})/g;

function digests(rel: string, pattern: RegExp): string[] {
  return [...readFileSync(root(rel), 'utf8').matchAll(pattern)].map((m): string => m[1] ?? '');
}

describe('node:24-bookworm-slim base pin (docs/docker-pinning.md)', (): void => {
  it('Dockerfile (both stages), the e2e mock, compose-check.sh (both checks) and the docs table carry ONE digest', (): void => {
    const dockerfile = digests('docker/Dockerfile', SLIM);
    expect(dockerfile).toHaveLength(2);
    const pin = dockerfile[0] ?? '';
    expect(dockerfile).toEqual([pin, pin]);
    expect(digests('docker/compose.e2e.yml', SLIM)).toEqual([pin]);
    const check = readFileSync(root('scripts/compose-check.sh'), 'utf8');
    expect(check).toContain(`PIN="${pin}"`);
    expect(check).toContain(`image.endswith("${pin}")`);
    const table = readFileSync(root('docs/docker-pinning.md'), 'utf8')
      .split('\n')
      .find((line): boolean => line.startsWith('| `library/node` | `24-bookworm-slim` |'));
    expect(table).toContain(`\`${pin}\``);
    // The docs' short forms name the same digest (no stale example pins).
    for (const short of readFileSync(root('docs/docker-pinning.md'), 'utf8').matchAll(/bookworm-slim@sha256:([0-9a-f]{8})…/g)) {
      expect(pin.startsWith(`sha256:${short[1] ?? ''}`)).toBe(true);
    }
  });
});

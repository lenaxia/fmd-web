import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../../../src/engine/lua/logger.js';
import { FontoXPathQueryEngine } from '../../../src/engine/shims/txquery-shim.js';

/**
 * Operator dry run P2-2 (tsk-marshy-chalk-indicates): every site page goes
 * through linkedom → htmlparser2 (txquery-shim.ts). On main the lock
 * resolved htmlparser2 10.1.0 + domutils 3.2.2 / 4.0.2, which carry the
 * high-severity "deeply nested documents" DoS advisories
 * (GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj,
 * GHSA-42h4-gpjh-8xhf, GHSA-pvqx-4ghw-x6gp). The root package.json
 * `overrides` lift them to htmlparser2 12 / domutils ≥ 4.1.2; CI also
 * runs `npm audit --omit=dev --audit-level=high`.
 */

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

interface LockPackage {
  readonly version?: string;
}

function lockedVersions(name: string): string[] {
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, LockPackage>;
  };
  return Object.entries(lock.packages)
    .filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
    .map(([, pkg]) => pkg.version ?? '');
}

function atLeast(version: string, floor: readonly [number, number, number]): boolean {
  const parts = version.split('.').map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < 3; i += 1) {
    const a = parts[i] ?? 0;
    const b = floor[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

describe('the untrusted-HTML parser chain resolves to patched versions', () => {
  it.each([
    ['htmlparser2', [12, 0, 0]],
    ['domutils', [4, 1, 2]],
  ] as const)('every locked %s is ≥ the fixed release', (name, floor) => {
    const versions = lockedVersions(name);
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      expect(atLeast(version, floor), `${name}@${version}`).toBe(true);
    }
  });

  it('a deeply nested hostile page still parses and queries (no stack overflow)', () => {
    const depth = 20_000;
    const html = `<html><body>${'<div>'.repeat(depth)}<a href="/x">deep</a>${'</div>'.repeat(depth)}</body></html>`;
    const engine = new FontoXPathQueryEngine(createMemoryLogger());
    const doc = engine.parse('html', html);
    const r = engine.evaluate(doc, { id: 'deep', expression: '//a/@href', language: 'xpath', output: 'scalar' });
    expect(r.ok && r.scalar).toBe('/x');
  });
});

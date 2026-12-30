/**
 * Story 61 (PR #36 review): the root `engines.node` said `>=20.10` while
 * runtime dependencies declare higher floors (htmlparser2 12 / css-select 7
 * `>=20.19.0`, undici 8 `>=22.19.0`). A process-twin operator on an older
 * Node got no warning. The root floor must cover every production
 * dependency that declares a plain `>=X[.Y[.Z]]` range.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot: string = fileURLToPath(new URL('../../../', import.meta.url));

interface LockPackage {
  readonly dev?: boolean;
  readonly engines?: { readonly node?: string };
}

function floor(range: string): [number, number, number] | undefined {
  const m = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range.trim());
  if (m === null) return undefined;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

const below = (a: readonly number[], b: readonly number[]): boolean => {
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
};

describe('root engines.node', () => {
  it('is at least every production dependency\'s declared Node floor', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { engines: { node: string } };
    const lock = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, LockPackage>;
    };
    const root = floor(pkg.engines.node);
    expect(root, `root engines.node ${pkg.engines.node} is not a plain >= range`).toBeDefined();
    expect(lock.packages['']?.engines?.node).toBe(pkg.engines.node);
    const higher = Object.entries(lock.packages)
      .filter(([name, entry]) => name !== '' && entry.dev !== true)
      .flatMap(([name, entry]) => {
        const declared = entry.engines?.node;
        const min = declared === undefined ? undefined : floor(declared);
        return min !== undefined && root !== undefined && below(root, min) ? [`${name} ${String(declared)}`] : [];
      });
    expect(higher).toEqual([]);
  });
});

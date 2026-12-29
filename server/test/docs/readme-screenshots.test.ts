/**
 * README screenshots are real and come from the capture script (story
 * 30, docs-vs-reality item 23: the table said `_pending_` since 0.1.x).
 *   - no placeholder is left in the Screenshots section;
 *   - every image the section references exists and is a PNG;
 *   - every PNG in docs/screenshots/ is referenced (no orphans) and is
 *     one the fixture-app script writes (web/e2e/docs-screenshots.spec.ts
 *     `shoot(page, '<name>')`), so a hand-made or live-site capture
 *     cannot slip in under another name.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot: string = fileURLToPath(new URL('../../../', import.meta.url));
const shotsDir: string = join(repoRoot, 'docs', 'screenshots');
const PNG_SIGNATURE: Buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function screenshotsSection(): string {
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const start = readme.indexOf('### Screenshots');
  expect(start, 'README has a Screenshots section').toBeGreaterThanOrEqual(0);
  const end = readme.indexOf('\n## ', start);
  return readme.slice(start, end === -1 ? undefined : end);
}

describe('README screenshots', (): void => {
  const section = screenshotsSection();
  const referenced = [...section.matchAll(/!\[[^\]]*\]\(docs\/screenshots\/([\w-]+\.png)\)/g)].map(
    (m): string => m[1] ?? '',
  );
  const onDisk = readdirSync(shotsDir).filter((f): boolean => f.endsWith('.png'));
  const spec = readFileSync(join(repoRoot, 'web', 'e2e', 'docs-screenshots.spec.ts'), 'utf8');
  const scripted = new Set([...spec.matchAll(/shoot\(page, '([\w-]+)'\)/g)].map((m): string => `${m[1] ?? ''}.png`));

  it('has no placeholder left', (): void => {
    expect(section).not.toMatch(/_pending_|PLACEHOLDER/i);
    expect(referenced.length).toBeGreaterThanOrEqual(4);
  });

  it('every referenced image exists and is a PNG', (): void => {
    for (const name of referenced) {
      const bytes = readFileSync(join(shotsDir, name));
      expect(bytes.subarray(0, 8).equals(PNG_SIGNATURE), `${name} is a PNG`).toBe(true);
    }
  });

  it('every committed screenshot is referenced and written by the fixture-app script', (): void => {
    expect(onDisk.filter((f): boolean => !referenced.includes(f))).toEqual([]);
    expect(onDisk.filter((f): boolean => !scripted.has(f))).toEqual([]);
    expect([...scripted].filter((f): boolean => !onDisk.includes(f))).toEqual([]);
  });
});

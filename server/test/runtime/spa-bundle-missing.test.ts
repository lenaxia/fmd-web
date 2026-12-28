import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { missingSpaBundleWarning } from '../../src/runtime/static.js';

/**
 * Story 35: web/dist-web is no longer committed (it went stale on main
 * repeatedly). A process-mode start without `npm run build -w @fmd/web`
 * must say so at boot instead of silently 500-ing every page load.
 */
describe('missingSpaBundleWarning', () => {
  const dirs: string[] = [];
  afterEach((): void => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the missing bundle and the build command', (): void => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-nodist-'));
    dirs.push(dir);
    const warning = missingSpaBundleWarning(dir);
    expect(warning).toContain(dir);
    expect(warning).toContain('npm run build -w @fmd/web');
    expect(missingSpaBundleWarning(path.join(dir, 'does-not-exist'))).toContain('index.html missing');
  });

  it('is silent when index.html is present', (): void => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-dist-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>');
    expect(missingSpaBundleWarning(dir)).toBeUndefined();
  });
});

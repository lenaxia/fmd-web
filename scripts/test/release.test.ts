import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { computeImageTags, parseSemverTag } from '../release/image-tags';
import {
  extractSection,
  isStableTag,
  renderFallbackBody,
  resolveReleaseBody,
} from '../release/notes';

// The repo root (for spawning the CLI entrypoints the way the release
// workflow does: `node_modules/.bin/tsx scripts/release/…`).
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const REMOTE_TAGS = ['v0.1.0', 'v0.2.0', 'v0.3.0', 'v0.3.1', 'v0.3.2'];

const CHANGELOG_FIXTURE = `# Changelog

All notable changes.

## [Unreleased]

- Unreleased thing.

## [0.3.2] — 2026-11-20

- **The webhook surface** ([token]): body one.
- body two.

## [0.3.1] — 2026-11-18

- older section.

## [0.1.0] — 2026-11-15

- first.
`;

describe('release notes extraction', () => {
  it('extracts the exact section (header verbatim, up to the next ## header)', () => {
    const section = extractSection(CHANGELOG_FIXTURE, '0.3.2');
    expect(section).toBe(
      '## [0.3.2] — 2026-11-20\n\n- **The webhook surface** ([token]): body one.\n- body two.',
    );
  });

  it('extracts the last section without a trailing next-header', () => {
    const section = extractSection(CHANGELOG_FIXTURE, '0.1.0');
    expect(section).toBe('## [0.1.0] — 2026-11-15\n\n- first.');
  });

  it('returns undefined for a version with no section', () => {
    expect(extractSection(CHANGELOG_FIXTURE, '9.9.9')).toBeUndefined();
  });

  it('regex-escapes the version (dots are literal)', () => {
    expect(extractSection(CHANGELOG_FIXTURE, '0.3.1')).toContain('older section');
    expect(extractSection(CHANGELOG_FIXTURE, '0+3+1')).toBeUndefined();
  });

  it('stable tags fail missing sections; prerelease tags fall back', () => {
    expect(isStableTag('v0.3.2')).toBe(true);
    expect(isStableTag('v0.0.0-citest')).toBe(false);
    const stable = resolveReleaseBody(CHANGELOG_FIXTURE, 'v9.9.9');
    expect(stable.missing).toBe(true);
    const pre = resolveReleaseBody(CHANGELOG_FIXTURE, 'v0.0.0-citest');
    expect(pre.missing).toBe(true);
    expect(pre.body).toBe(renderFallbackBody('v0.0.0-citest'));
  });

  it('maps tag → version and resolves a real section through the tag', () => {
    const resolved = resolveReleaseBody(CHANGELOG_FIXTURE, 'v0.3.2');
    expect(resolved.missing).toBe(false);
    expect(resolved.body).toContain('body two');
  });
});

describe('release image tags', () => {
  it('newest stable tag → exact + alias + latest', () => {
    expect(computeImageTags('v0.3.2', REMOTE_TAGS)).toEqual(['v0.3.2', 'v0.3', 'latest']);
  });

  it('older stable tag → exact + alias, NO latest', () => {
    expect(computeImageTags('v0.3.1', REMOTE_TAGS)).toEqual(['v0.3.1', 'v0.3']);
  });

  it('prerelease/test tag → exact only, never latest even when numerically newest', () => {
    expect(computeImageTags('v0.0.0-citest', REMOTE_TAGS)).toEqual(['v0.0.0-citest']);
    expect(computeImageTags('v0.4.0-rc1', REMOTE_TAGS)).toEqual(['v0.4.0-rc1']);
  });

  it('the pushed tag counts as a known tag (alias + latest still computed)', () => {
    expect(computeImageTags('v0.4.0', REMOTE_TAGS)).toEqual(['v0.4.0', 'v0.4', 'latest']);
    expect(computeImageTags('v0.3.2', [...REMOTE_TAGS, 'v0.3.2'])).toEqual([
      'v0.3.2',
      'v0.3',
      'latest',
    ]);
  });

  it('non-semver and malformed tags are exact-only / unparsable', () => {
    expect(computeImageTags('v0.3', REMOTE_TAGS)).toEqual(['v0.3']);
    expect(parseSemverTag('main')).toBeUndefined();
    expect(parseSemverTag('0.3.2')).toBeUndefined();
  });

  it('semver ordering is numeric, not lexical (v0.10.0 > v0.9.0)', () => {
    expect(computeImageTags('v0.10.0', ['v0.9.0', 'v0.2.0'])).toEqual(['v0.10.0', 'v0.10', 'latest']);
    expect(computeImageTags('v0.9.0', ['v0.10.0', 'v0.2.0'])).toEqual(['v0.9.0', 'v0.9']);
  });
});

// CLI-level checks (the exact entrypoints the release workflow runs via
// `node_modules/.bin/tsx`): local spawn-based tool checks, offline.
describe('release CLI end-to-end (tsx)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fmd-release-'));
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('notes.ts prints the section for a tag with one, exits 0', () => {
    const changelog = join(tmp, 'CHANGELOG.md');
    writeFileSync(changelog, CHANGELOG_FIXTURE, 'utf8');
    const stdout = execFileSync(
      'node_modules/.bin/tsx',
      ['scripts/release/notes.ts', 'v0.3.2', '--changelog', changelog],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    expect(stdout.trim()).toBe(
      '## [0.3.2] — 2026-11-20\n\n- **The webhook surface** ([token]): body one.\n- body two.',
    );
  });

  it('notes.ts exits 2 for a STABLE tag with no section', () => {
    const changelog = join(tmp, 'CHANGELOG-missing.md');
    writeFileSync(changelog, CHANGELOG_FIXTURE, 'utf8');
    expect(() =>
      execFileSync(
        'node_modules/.bin/tsx',
        ['scripts/release/notes.ts', 'v9.9.9', '--changelog', changelog],
        { encoding: 'utf8', cwd: REPO_ROOT },
      ),
    ).toThrowError(/exit 2|status 2|no CHANGELOG\.md section/);
  });

  it('notes.ts prints the fallback body for a prerelease tag, exits 0', () => {
    const changelog = join(tmp, 'CHANGELOG-pre.md');
    writeFileSync(changelog, CHANGELOG_FIXTURE, 'utf8');
    const stdout = execFileSync(
      'node_modules/.bin/tsx',
      ['scripts/release/notes.ts', 'v0.0.0-citest', '--changelog', changelog],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    expect(stdout.trim()).toBe(renderFallbackBody('v0.0.0-citest'));
  });

  it('image-tags.ts emits the computed tags one per line', () => {
    const stdout = execFileSync(
      'node_modules/.bin/tsx',
      ['scripts/release/image-tags.ts', 'v0.3.1', ...REMOTE_TAGS],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    expect(stdout.split('\n').filter(Boolean)).toEqual(['v0.3.1', 'v0.3']);
  });
});

// ── Release metadata: version single source of truth + license ──────
// Regression for the 0.1.0 literals (server SERVER_VERSION, Dockerfile
// LABEL, every package.json) that outlived four releases, and the MIT
// license metadata that contradicted the GPLv2 LICENSE (53622ba).

const readRepo = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');
const MANIFESTS = [
  'package.json',
  'contract/package.json',
  'server/package.json',
  'corpus/package.json',
  'web/package.json',
];
const LICENSE_SPDX = 'GPL-2.0-only';

describe('release metadata: license matches LICENSE (GPLv2)', () => {
  it('LICENSE is the GNU GPL version 2', () => {
    const license = readRepo('LICENSE');
    expect(license).toMatch(/GNU GENERAL PUBLIC LICENSE\s+Version 2, June 1991/);
  });

  it('every package.json license field is GPL-2.0-only', () => {
    for (const rel of MANIFESTS) {
      const pkg = JSON.parse(readRepo(rel)) as { license?: string };
      expect({ rel, license: pkg.license }).toEqual({ rel, license: LICENSE_SPDX });
    }
  });

  it('the Dockerfile OCI licenses label is GPL-2.0-only', () => {
    expect(readRepo('docker/Dockerfile')).toMatch(
      /^\s*org\.opencontainers\.image\.licenses="GPL-2\.0-only"/m,
    );
  });
});

describe('release metadata: version single source of truth (root package.json)', () => {
  const dockerfile = readRepo('docker/Dockerfile');
  const rootVersion = (JSON.parse(readRepo('package.json')) as { version: string }).version;

  it('every workspace package.json mirrors the root version', () => {
    for (const rel of MANIFESTS) {
      const pkg = JSON.parse(readRepo(rel)) as { version?: string };
      expect({ rel, version: pkg.version }).toEqual({ rel, version: rootVersion });
    }
  });

  it('the root version has a CHANGELOG section (the released version, not a stale literal)', () => {
    expect(extractSection(readRepo('CHANGELOG.md'), rootVersion)).toMatch(
      new RegExp(`^## \\[${rootVersion.replaceAll('.', '\\.')}\\]`),
    );
  });

  it('the Dockerfile version label is the FMD_WEB_VERSION build arg, never a literal', () => {
    expect(dockerfile).toMatch(
      /^\s*org\.opencontainers\.image\.version="\$\{FMD_WEB_VERSION:-local\}"/m,
    );
    expect(dockerfile).not.toMatch(/image\.version="\d/);
    // Declared in BOTH stages (build-stage guard + runtime-stage label):
    // an ARG does not cross a FROM boundary.
    expect(dockerfile.match(/^ARG FMD_WEB_VERSION=""$/gm)?.length).toBe(2);
  });

  it('the release workflow passes the tag (minus v) as the FMD_WEB_VERSION build arg', () => {
    const workflow = readRepo('.github/workflows/release.yml');
    expect(workflow).toContain('echo "FMD_WEB_VERSION=${TAG#v}"');
    expect(workflow).toMatch(/build-args: \|\n\s+FMD_WEB_VERSION=\$\{\{ env\.FMD_WEB_VERSION \}\}/);
  });

  // Execute the Dockerfile's own guard line (verbatim) against a temp
  // package.json: a tag that disagrees with package.json fails the
  // image build; a matching tag or a local (unset) build passes.
  describe('the Dockerfile build-stage version guard', () => {
    const guard = dockerfile
      .split('\n')
      .find((l) => l.startsWith('RUN node -e') && l.includes('FMD_WEB_VERSION'));
    const dir = mkdtempSync(join(tmpdir(), 'fmd-version-guard-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fmd-web', version: '1.2.3' }));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const run = (version: string): string =>
      execFileSync('sh', ['-c', (guard ?? 'exit 99').replace(/^RUN /, '')], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, FMD_WEB_VERSION: version },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    it('exists', () => {
      expect(guard).toBeDefined();
    });
    it('passes when the tag version equals package.json', () => {
      expect(run('1.2.3')).toContain('version stamp OK: 1.2.3');
    });
    it('passes a local build (arg unset)', () => {
      expect(run('')).toContain('local build (package.json 1.2.3)');
    });
    it('fails the build when the tag disagrees with package.json', () => {
      expect(() => run('1.2.4')).toThrowError(/FMD_WEB_VERSION=1\.2\.4 != package\.json version 1\.2\.3/);
    });
  });
});

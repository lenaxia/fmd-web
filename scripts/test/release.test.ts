import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { computeImageTags, parseSemverTag } from '../release/image-tags';
import {
  extractSection,
  findReleaseSection,
  isStableTag,
  renderFallbackBody,
  resolveReleaseBody,
} from '../release/notes';
import { checkStamp, parseVersion, preflight } from '../release/version-check';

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

  // Execute the Dockerfile's own guard line (verbatim) in a temp tree
  // laid out like the build stage (/app: package.json + the copied
  // scripts/release files), on plain node like the image: a tag whose
  // core version disagrees with package.json fails the image build; a
  // matching tag, a prerelease of it, or a local (unset) build passes.
  describe('the Dockerfile build-stage version guard', () => {
    const lines = dockerfile.split('\n');
    const guard = lines.find((l) => l.startsWith('RUN ') && l.includes('FMD_WEB_VERSION'));
    const copy = lines.find((l) => l.startsWith('COPY scripts/release/'));
    const dir = mkdtempSync(join(tmpdir(), 'fmd-version-guard-'));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'fmd-web', version: '1.2.3', type: 'module' }),
    );
    mkdirSync(join(dir, 'scripts', 'release'), { recursive: true });
    for (const src of (copy ?? '').split(/\s+/).slice(1, -1)) {
      copyFileSync(join(REPO_ROOT, src), join(dir, src));
    }
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const run = (version: string): string =>
      execFileSync('sh', ['-c', (guard ?? 'exit 99').replace(/^RUN /, '')], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, FMD_WEB_VERSION: version },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    it('exists, runs version-check.ts --stamp, and runs before npm ci', () => {
      expect(guard).toBe('RUN node scripts/release/version-check.ts --stamp "$FMD_WEB_VERSION"');
      expect(copy).toBe('COPY scripts/release/version-check.ts scripts/release/notes.ts scripts/release/');
      expect(lines.indexOf(guard as string)).toBeLessThan(lines.indexOf('RUN npm ci --no-audit --no-fund'));
    });
    it('passes when the tag version equals package.json', () => {
      expect(run('1.2.3')).toContain('version stamp OK: 1.2.3');
    });
    it('passes a prerelease of the package.json version (v1.2.3-rc2 on 1.2.3)', () => {
      expect(run('1.2.3-rc2')).toContain('version stamp OK: 1.2.3-rc2 (prerelease of package.json 1.2.3)');
    });
    it('passes a local build (arg unset)', () => {
      expect(run('')).toContain('local build (package.json 1.2.3)');
    });
    it('fails the build when the tag disagrees with package.json', () => {
      expect(() => run('1.2.4')).toThrowError(/FMD_WEB_VERSION=1\.2\.4 != package\.json version 1\.2\.3/);
    });
    it('fails a prerelease of a different core version (1.2.4-rc1, 1.2.2-rc1 on 1.2.3)', () => {
      expect(() => run('1.2.4-rc1')).toThrowError(/core version 1\.2\.4 must equal package\.json/);
      expect(() => run('1.2.2-rc1')).toThrowError(/core version 1\.2\.2 must equal package\.json/);
    });
    it('fails a non-semver arg', () => {
      expect(() => run('1.2')).toThrowError(/not a semver version/);
    });
  });
});

describe('release metadata: OCI revision + source labels', () => {
  const dockerfile = readRepo('docker/Dockerfile');
  const workflow = readRepo('.github/workflows/release.yml');

  it('the runtime stage labels revision (build arg) and source (repo URL)', () => {
    expect(dockerfile).toMatch(/^ARG FMD_WEB_REVISION=""$/m);
    expect(dockerfile).toMatch(
      /^\s*org\.opencontainers\.image\.revision="\$\{FMD_WEB_REVISION:-unknown\}"/m,
    );
    expect(dockerfile).toMatch(
      /^\s*org\.opencontainers\.image\.source="https:\/\/github\.com\/lenaxia\/fmd-web"/m,
    );
    // The label is in the runtime stage (an ARG does not cross FROM).
    const runtime = dockerfile.slice(dockerfile.indexOf(' AS runtime'));
    expect(runtime).toContain('ARG FMD_WEB_REVISION=""');
    expect(runtime).toContain('org.opencontainers.image.revision=');
  });

  it('the image job passes the checked-out tagged commit as FMD_WEB_REVISION', () => {
    expect(workflow).toContain('echo "FMD_WEB_REVISION=$(git rev-parse HEAD)"');
    expect(workflow).toMatch(/\n\s+FMD_WEB_REVISION=\$\{\{ env\.FMD_WEB_REVISION \}\}/);
  });
});

describe('release workflow: the version check runs first (fail fast)', () => {
  const workflow = readRepo('.github/workflows/release.yml');
  const job = (name: string): string => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    const next = workflow.slice(start + 1).search(/\n {2}[a-z]+:\n/);
    return next === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
  };

  it('a preflight job runs version-check.ts on plain node (no npm ci) and gates needs it', () => {
    const pre = job('preflight');
    expect(pre).toContain('run: node scripts/release/version-check.ts "$TAG"');
    expect(pre).not.toContain('npm ci');
    expect(pre).toContain('contents: read');
    expect(pre).not.toContain('write');
    expect(job('gates')).toMatch(/\n\s+needs: preflight\n/);
    expect(job('release')).toContain('needs: [preflight, gates, image]');
  });

  it('the image job re-checks before npm ci and before the docker build', () => {
    const image = job('image');
    const check = image.indexOf('node scripts/release/version-check.ts "$TAG"');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(image.indexOf('run: npm ci'));
    expect(check).toBeLessThan(image.indexOf('docker/build-push-action'));
  });
});

// PR #17 review follow-up: the Dockerfile admits an empty FMD_WEB_VERSION
// (a local build, labelled `local`); a release run must never ship that.
describe('release workflow: the image job refuses an empty version/revision build arg', () => {
  type Step = { name?: string; run?: string; uses?: string };
  const parsed = parseYaml(readRepo('.github/workflows/release.yml')) as {
    jobs: { image: { steps: Step[] } };
  };
  const steps = parsed.jobs.image.steps;
  const guardIndex = steps.findIndex((s) => s.name === 'Refuse an empty version or revision build arg');
  const guard = steps[guardIndex]?.run ?? 'exit 99';
  const rootVersion = (JSON.parse(readRepo('package.json')) as { version: string }).version;
  const run = (env: Record<string, string>): { status: number; output: string } => {
    const base: Record<string, string | undefined> = { ...process.env };
    delete base['FMD_WEB_VERSION'];
    delete base['FMD_WEB_REVISION'];
    try {
      const output = execFileSync('bash', ['-e', '-c', guard], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...base, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, output };
    } catch (error: unknown) {
      const e = error as { status?: number; stdout?: string };
      return { status: e.status ?? 1, output: e.stdout ?? '' };
    }
  };

  it('runs after the build args are resolved and before the build + push', () => {
    expect(guardIndex).toBeGreaterThan(steps.findIndex((s) => (s.run ?? '').includes('FMD_WEB_VERSION=${TAG#v}')));
    expect(guardIndex).toBeLessThan(steps.findIndex((s) => (s.uses ?? '').startsWith('docker/build-push-action')));
  });

  it('fails on an empty FMD_WEB_VERSION (it would build a `local` image)', () => {
    const result = run({ FMD_WEB_VERSION: '', FMD_WEB_REVISION: 'abc123' });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('::error::release image needs both build args');
  });

  it('fails on an unset version and on an empty revision', () => {
    expect(run({ FMD_WEB_REVISION: 'abc123' }).status).not.toBe(0);
    expect(run({ FMD_WEB_VERSION: rootVersion, FMD_WEB_REVISION: '' }).status).not.toBe(0);
  });

  it('passes the tag version of package.json with a revision', () => {
    const result = run({ FMD_WEB_VERSION: rootVersion, FMD_WEB_REVISION: 'abc123' });
    expect(result.status).toBe(0);
    expect(result.output).toContain(`version stamp OK: ${rootVersion}`);
  });
});

// ── Prerelease end to end: tag × package.json 0.5.0 ─────────────────
// The run 52269399575 regression: v0.5.0-rc1 on package.json 0.5.0
// passed every gate, then the image job refused the tag, and notes.ts
// would have shipped the fallback body instead of [0.5.0]. Each piece
// was tested alone; these tests pair them for one tag.
describe('release pipeline: a prerelease and a final tag on package.json 0.5.0', () => {
  const PKG = '0.5.0';
  const KNOWN = ['v0.4.0', 'v0.4.3', 'v0.4.4', 'v0.5.0-rc1'];
  const CHANGELOG_050 = `# Changelog

## [Unreleased]

## [0.5.0] — 2026-12-28

- The 0.5.0 notes.

## [0.4.4] — 2026-12-05

- older.
`;
  const manifests = ['contract', 'server', 'corpus', 'web'].map((w) => ({
    path: `${w}/package.json`,
    version: PKG,
  }));
  const pre = (tag: string, changelog = CHANGELOG_050) =>
    preflight({ tag, rootVersion: PKG, manifests, changelog });

  it('v0.5.0-rc2: version check passes, exact tag only, body = CHANGELOG [0.5.0]', () => {
    expect(checkStamp('0.5.0-rc2', PKG).ok).toBe(true);
    expect(pre('v0.5.0-rc2')).toMatchObject({ ok: true, errors: [], warnings: [] });
    const tags = computeImageTags('v0.5.0-rc2', [...KNOWN, 'v0.5.0-rc2']);
    expect(tags).toEqual(['v0.5.0-rc2']);
    expect(tags).not.toContain('latest');
    expect(tags).not.toContain('v0.5');
    const body = resolveReleaseBody(CHANGELOG_050, 'v0.5.0-rc2');
    expect(body).toEqual({ body: '## [0.5.0] — 2026-12-28\n\n- The 0.5.0 notes.', missing: false });
    expect(findReleaseSection(CHANGELOG_050, 'v0.5.0-rc2')?.version).toBe('0.5.0');
  });

  it('v0.5.0: version check passes, v0.5.0 + v0.5 + latest, body = CHANGELOG [0.5.0]', () => {
    expect(checkStamp('0.5.0', PKG).ok).toBe(true);
    expect(pre('v0.5.0')).toMatchObject({ ok: true, errors: [] });
    expect(computeImageTags('v0.5.0', [...KNOWN, 'v0.5.0'])).toEqual(['v0.5.0', 'v0.5', 'latest']);
    expect(resolveReleaseBody(CHANGELOG_050, 'v0.5.0').body).toContain('The 0.5.0 notes.');
  });

  it('an rc that has its own section uses it ([0.5.0-rc2] before [0.5.0])', () => {
    const withRc = CHANGELOG_050.replace(
      '## [0.5.0] —',
      '## [0.5.0-rc2] — 2026-12-28\n\n- rc notes.\n\n## [0.5.0] —',
    );
    expect(findReleaseSection(withRc, 'v0.5.0-rc2')?.version).toBe('0.5.0-rc2');
    expect(resolveReleaseBody(withRc, 'v0.5.0-rc2').body).toContain('rc notes.');
  });

  it('mismatched core versions still fail (v0.5.1-rc1, v0.5.1, v0.4.9 on 0.5.0)', () => {
    for (const tag of ['v0.5.1-rc1', 'v0.5.1', 'v0.4.9', 'v0.6.0-rc1']) {
      expect(checkStamp(tag.slice(1), PKG).ok).toBe(false);
      const result = pre(tag);
      expect(result.ok).toBe(false);
      expect(result.errors.join('\n')).toMatch(/must equal package\.json/);
    }
  });

  it('preflight fails a stable tag with no section; a prerelease with none warns (fallback body)', () => {
    const noSection = CHANGELOG_050.replace('## [0.5.0] — 2026-12-28', '## [0.4.9] — x');
    expect(pre('v0.5.0', noSection)).toMatchObject({ ok: false });
    expect(pre('v0.5.0', noSection).errors.join()).toMatch(/no CHANGELOG\.md section \[0\.5\.0\]/);
    const rc = pre('v0.5.0-rc2', noSection);
    expect(rc.ok).toBe(true);
    expect(rc.warnings.join()).toMatch(/fallback body/);
    expect(resolveReleaseBody(noSection, 'v0.5.0-rc2')).toMatchObject({ missing: true });
  });

  it('preflight fails a workspace manifest that does not mirror the root', () => {
    const result = preflight({
      tag: 'v0.5.0',
      rootVersion: PKG,
      manifests: [...manifests.slice(1), { path: 'contract/package.json', version: '0.4.4' }],
      changelog: CHANGELOG_050,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(['contract/package.json version 0.4.4 != root package.json version 0.5.0']);
  });

  it('preflight refuses a non-release tag', () => {
    expect(pre('0.5.0').ok).toBe(false);
    expect(pre('v0.5').ok).toBe(false);
    expect(parseVersion('0.5.0-rc.2')).toEqual({ core: '0.5.0', prerelease: 'rc.2' });
  });

  // The workflow's preflight command, verbatim on plain node, against
  // the REPO's own package.json + CHANGELOG (the next tags to cut).
  it('version-check.ts CLI on this repo: an rc of the root version passes, a bumped core fails', () => {
    const rootVersion = (JSON.parse(readRepo('package.json')) as { version: string }).version;
    const cli = (tag: string): string =>
      execFileSync(process.execPath, ['scripts/release/version-check.ts', tag], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const rc = cli(`v${rootVersion}-rc9`);
    expect(rc).toContain(`release body: CHANGELOG.md [${rootVersion}]`);
    expect(rc).toContain('kind: prerelease');
    expect(cli(`v${rootVersion}`)).toContain('kind: stable');
    const [major, minor, patch] = rootVersion.split('.').map(Number);
    expect(() => cli(`v${major}.${minor}.${(patch ?? 0) + 1}-rc1`)).toThrowError(
      /must equal package\.json/,
    );
  });

  it('notes.ts CLI prints the [0.5.0] section for v0.5.0-rc2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fmd-release-rc-'));
    try {
      const changelog = join(dir, 'CHANGELOG.md');
      writeFileSync(changelog, CHANGELOG_050, 'utf8');
      const stdout = execFileSync(
        'node_modules/.bin/tsx',
        ['scripts/release/notes.ts', 'v0.5.0-rc2', '--changelog', changelog],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );
      expect(stdout.trim()).toBe('## [0.5.0] — 2026-12-28\n\n- The 0.5.0 notes.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Expression injection: untrusted contexts never inside run: ──────
// A `${{ … }}` in a run: block is pasted into the script text before
// bash parses it, so a workflow_dispatch input such as
// `v1"; curl … | sh; "` runs as code (release.yml's image job did this
// with inputs.tag until 0.6.0). Untrusted values reach the shell only
// through env: and are quoted there.
type WorkflowStep = { name?: string; run?: string; uses?: string; env?: Record<string, unknown> };
type Workflow = { jobs?: Record<string, { steps?: WorkflowStep[] }> };

const UNTRUSTED_IN_RUN = /\$\{\{[^}]*\b(?:inputs\.|github\.event\.|github\.head_ref\b)/;

function untrustedExpressionsInRun(workflowYaml: string): string[] {
  const parsed = parseYaml(workflowYaml) as Workflow;
  const hits: string[] = [];
  for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
    (job.steps ?? []).forEach((step, i) => {
      if (typeof step.run === 'string' && UNTRUSTED_IN_RUN.test(step.run)) {
        hits.push(`${jobName} step ${i} (${step.name ?? step.uses ?? 'unnamed'})`);
      }
    });
  }
  return hits;
}

describe('workflows: no untrusted ${{ }} expression inside a run: block', () => {
  const dir = join(REPO_ROOT, '.github', 'workflows');
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));

  it('finds the workflows', () => {
    expect(files).toEqual(expect.arrayContaining(['ci.yml', 'gates.yml', 'release.yml']));
  });

  it.each(files)('%s passes inputs.* / github.event.* / github.head_ref through env only', (file) => {
    expect(untrustedExpressionsInRun(readFileSync(join(dir, file), 'utf8'))).toEqual([]);
  });

  it('the scanner fires on a planted inline input (and not on the env form)', () => {
    const planted = [
      'on: workflow_dispatch',
      'jobs:',
      '  a:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: bad',
      '        run: |',
      '          TAG="${{ inputs.tag || github.ref_name }}"',
      '      - name: bad too',
      '        run: echo "${{ github.event.pull_request.title }}"',
      '      - name: good',
      '        env:',
      '          TAG: ${{ inputs.tag }}',
      '        run: echo "$TAG"',
    ].join('\n');
    expect(untrustedExpressionsInRun(planted)).toEqual(['a step 0 (bad)', 'a step 1 (bad too)']);
  });
});

describe('release workflow: the preflight validates the tag before any use', () => {
  const parsed = parseYaml(readRepo('.github/workflows/release.yml')) as {
    jobs: { preflight: { env?: Record<string, string>; steps: WorkflowStep[] } };
  };
  const steps = parsed.jobs.preflight.steps;
  const index = steps.findIndex((s) => s.name === 'Validate the tag name (vX.Y.Z[-pre])');
  const script = steps[index]?.run ?? 'exit 99';
  const run = (tag: string): number => {
    try {
      execFileSync('bash', ['-e', '-c', script], {
        cwd: REPO_ROOT,
        env: { ...process.env, TAG: tag },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return 0;
    } catch (error: unknown) {
      return (error as { status?: number }).status ?? 1;
    }
  };

  it('is the first step, and the job takes TAG from env', () => {
    expect(index).toBe(0);
    expect(parsed.jobs.preflight.env?.['TAG']).toBe('${{ inputs.tag || github.ref_name }}');
  });

  it.each(['v0.6.0', 'v0.6.0-rc1', 'v1.10.3-beta.2'])('accepts %s', (tag) => {
    expect(run(tag)).toBe(0);
  });

  it.each([
    '',
    '0.6.0',
    'v0.6',
    'v0.6.0-',
    'main',
    'v0.6.0"; touch /tmp/opencode/fmd-pwned; "',
    'v0.6.0$(id)',
    'v0.6.0\nFOO=bar',
  ])('rejects %j', (tag) => {
    expect(run(tag)).not.toBe(0);
  });
});

// GitHub retires the Node 20 action runtime: every action is on a major
// whose action.yml says `runs.using: node24` (checked upstream when
// bumped, 2026-12-29). Pinned by major tag, the way this repo pins.
describe('workflows: actions run on Node 24 majors', () => {
  const MIN_MAJOR: Record<string, number> = {
    'actions/checkout': 7,
    'actions/setup-node': 7,
    'actions/upload-artifact': 7,
    'actions/download-artifact': 8,
    'docker/login-action': 4,
    'docker/build-push-action': 7,
  };
  const dir = join(REPO_ROOT, '.github', 'workflows');
  const uses = readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .flatMap((f) =>
      [...readFileSync(join(dir, f), 'utf8').matchAll(/uses:\s*([\w.-]+\/[\w.-]+)@v(\d+)\b/g)].map(
        (m) => ({ file: f, action: m[1] as string, major: Number(m[2]) }),
      ),
    );

  it('every listed action is at or past its Node 24 major', () => {
    expect(uses.length).toBeGreaterThan(0);
    const stale = uses.filter((u) => u.action in MIN_MAJOR && u.major < (MIN_MAJOR[u.action] as number));
    expect(stale).toEqual([]);
  });

  it('no action outside the list (a new one needs its Node 24 major checked here)', () => {
    const known = new Set([...Object.keys(MIN_MAJOR), 'anchore/sbom-action']);
    expect(uses.filter((u) => !known.has(u.action))).toEqual([]);
  });
});

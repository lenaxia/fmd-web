import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FRAGMENT_DIR,
  FragmentError,
  assemble,
  assembleInto,
  parseFragment,
  readFragments,
  renderEntry,
  type Fragment,
} from '../changelog/assemble';
import { evaluateGate, hasOptOut, isFragmentPath, isProductPath, parseLabels, parseNameStatusZ } from '../changelog/gate';
import { resolveReleaseBody } from '../release/notes';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const CHANGELOG = `# Changelog

Intro.

## [Unreleased]

## [0.7.0] — 2026-12-30

- Old entry.
`;

const frag = (name: string, type: string, text: string): string =>
  `---\ntype: ${type}\n---\n${text}\n`;

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureRepo(fragments: Record<string, string>, changelog = CHANGELOG): string {
  const root = tmp('fmd-changelog-');
  mkdirSync(join(root, FRAGMENT_DIR), { recursive: true });
  writeFileSync(join(root, FRAGMENT_DIR, '.gitkeep'), '');
  writeFileSync(join(root, 'CHANGELOG.md'), changelog);
  for (const [name, content] of Object.entries(fragments)) {
    writeFileSync(join(root, FRAGMENT_DIR, name), content);
  }
  return root;
}

function cli(script: string, args: string[], env: Record<string, string> = {}, cwd = REPO_ROOT): {
  status: number;
  stdout: string;
  stderr: string;
} {
  try {
    const stdout = execFileSync('node', [join(REPO_ROOT, script), ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error: unknown) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe('changelog fragments: parsing', () => {
  it('reads type + text', () => {
    expect(parseFragment('story-60.md', frag('story-60', 'fixed', '**A** — b.'))).toEqual({
      name: 'story-60.md',
      type: 'fixed',
      text: '**A** — b.',
    });
  });

  it.each([
    ['an unknown type', 'x.md', frag('x', 'feature', 'text'), /unknown type 'feature'/],
    ['a misspelt key', 'x.md', '---\ntpye: fixed\n---\ntext\n', /unknown front-matter key 'tpye'/],
    ['no type', 'x.md', '---\n---\ntext\n', /no 'type:'/],
    ['two types', 'x.md', '---\ntype: fixed\ntype: added\n---\ntext\n', /given twice/],
    ['no front matter', 'x.md', 'text\n', /must start with a '---'/],
    ['unclosed front matter', 'x.md', '---\ntype: fixed\ntext\n', /not closed/],
    ['an empty entry', 'x.md', frag('x', 'fixed', '  \n'), /entry text is empty/],
    ['a non-.md file', 'x.txt', frag('x', 'fixed', 'text'), /lower-case <story-or-pr-slug>\.md/],
    ['an upper-case name', 'Story.md', frag('x', 'fixed', 'text'), /lower-case/],
  ])('rejects %s', (_what, name, content, message) => {
    expect(() => parseFragment(name, content)).toThrowError(message);
  });

  it('readFragments reports every bad file at once, ignores .gitkeep, sorts by name', () => {
    const root = fixtureRepo({
      'b.md': frag('b', 'fixed', 'B'),
      'a.md': frag('a', 'added', 'A'),
    });
    expect(readFragments(join(root, FRAGMENT_DIR)).map((f) => f.name)).toEqual(['a.md', 'b.md']);
    writeFileSync(join(root, FRAGMENT_DIR, 'c.md'), frag('c', 'nope', 'C'));
    writeFileSync(join(root, FRAGMENT_DIR, 'd.md'), 'no front matter');
    expect(() => readFragments(join(root, FRAGMENT_DIR))).toThrowError(/c\.md[\s\S]*d\.md/);
  });

  it('a missing directory is an empty set', () => {
    expect(readFragments(join(tmp('fmd-changelog-'), 'nope'))).toEqual([]);
  });

  it('renders multi-line text as one indented list item; "- " text verbatim', () => {
    expect(renderEntry('line one\nline two\n\nafter blank')).toBe(
      '- line one\n  line two\n\n  after blank',
    );
    expect(renderEntry('- one\n- two')).toBe('- one\n- two');
  });
});

describe('changelog fragments: assemble', () => {
  const fragments: Fragment[] = [
    { name: 'zeta.md', type: 'fixed', text: 'Zeta fix.' },
    { name: 'known.md', type: 'known-issue', text: 'A known issue.' },
    { name: 'alpha.md', type: 'fixed', text: 'Alpha fix.' },
    { name: 'sec.md', type: 'security', text: 'A security fix.' },
    { name: 'new.md', type: 'added', text: 'A feature.' },
    { name: 'chg.md', type: 'changed', text: 'A change.' },
  ];

  it('groups by type in the fixed order, by file name inside a group, under an empty [Unreleased]', () => {
    const result = assemble({ changelog: CHANGELOG, fragments, version: '0.8.0', date: '2027-01-05' });
    expect(result.kind).toBe('assembled');
    if (result.kind !== 'assembled') return;
    expect(result.changelog).toBe(`# Changelog

Intro.

## [Unreleased]

## [0.8.0] — 2027-01-05

### Added

- A feature.

### Changed

- A change.

### Fixed

- Alpha fix.

- Zeta fix.

### Security

- A security fix.

### Known issues

- A known issue.

## [0.7.0] — 2026-12-30

- Old entry.
`);
  });

  it('the input order of the fragments does not matter', () => {
    const a = assemble({ changelog: CHANGELOG, fragments, version: '0.8.0', date: '2027-01-05' });
    const b = assemble({
      changelog: CHANGELOG,
      fragments: [...fragments].reverse(),
      version: '0.8.0',
      date: '2027-01-05',
    });
    expect(a).toEqual(b);
  });

  it('omits empty groups', () => {
    const result = assemble({
      changelog: CHANGELOG,
      fragments: [{ name: 'a.md', type: 'fixed', text: 'Only a fix.' }],
      version: '0.8.0',
      date: '2027-01-05',
    });
    expect(result.kind === 'assembled' && result.section).toBe(
      '## [0.8.0] — 2027-01-05\n\n### Fixed\n\n- Only a fix.',
    );
  });

  it('text under [Unreleased] becomes the section preamble, above the groups', () => {
    const changelog = CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\nThe summary.\n');
    const result = assemble({
      changelog,
      fragments: [{ name: 'a.md', type: 'added', text: 'X.' }],
      version: '0.8.0',
      date: '2027-01-05',
    });
    expect(result.kind === 'assembled' && result.section).toBe(
      '## [0.8.0] — 2027-01-05\n\nThe summary.\n\n### Added\n\n- X.',
    );
    expect(result.kind === 'assembled' && result.changelog).toContain(
      '## [Unreleased]\n\n## [0.8.0]',
    );
  });

  it('works when [Unreleased] is the last section', () => {
    const result = assemble({
      changelog: '# Changelog\n\n## [Unreleased]\n',
      fragments: [{ name: 'a.md', type: 'added', text: 'X.' }],
      version: '0.1.0',
      date: '2027-01-05',
    });
    expect(result.kind === 'assembled' && result.changelog).toBe(
      '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] — 2027-01-05\n\n### Added\n\n- X.\n',
    );
  });

  it('is idempotent: [X.Y.Z] present and no fragment left → unchanged', () => {
    const first = assemble({ changelog: CHANGELOG, fragments, version: '0.8.0', date: '2027-01-05' });
    if (first.kind !== 'assembled') throw new Error('expected assembled');
    const second = assemble({ changelog: first.changelog, fragments: [], version: '0.8.0', date: '2027-01-05' });
    expect(second.kind).toBe('unchanged');
  });

  it('refuses to append fragments to an existing section', () => {
    expect(() =>
      assemble({ changelog: CHANGELOG, fragments, version: '0.7.0', date: '2026-12-30' }),
    ).toThrowError(/already has a \[0\.7\.0\] section/);
  });

  it('refuses an empty set (no fragment, empty [Unreleased])', () => {
    expect(() =>
      assemble({ changelog: CHANGELOG, fragments: [], version: '0.8.0', date: '2027-01-05' }),
    ).toThrowError(/nothing to assemble/);
  });

  it.each([
    ['v0.8.0', '2027-01-05', /--version/],
    ['0.8', '2027-01-05', /--version/],
    ['0.8.0', '2027-02-30', /--date/],
    ['0.8.0', '05-01-2027', /--date/],
  ])('rejects version %s / date %s', (version, date, message) => {
    expect(() => assemble({ changelog: CHANGELOG, fragments, version, date })).toThrowError(message);
  });

  it('refuses a CHANGELOG without [Unreleased]', () => {
    expect(() =>
      assemble({ changelog: '# Changelog\n', fragments, version: '0.8.0', date: '2027-01-05' }),
    ).toThrowError(FragmentError);
  });

  it('notes.ts extracts the assembled section verbatim as the release body', () => {
    const result = assemble({ changelog: CHANGELOG, fragments, version: '0.8.0', date: '2027-01-05' });
    if (result.kind !== 'assembled') throw new Error('expected assembled');
    expect(resolveReleaseBody(result.changelog, 'v0.8.0')).toEqual({ body: result.section, missing: false });
    expect(resolveReleaseBody(result.changelog, 'v0.8.0-rc1').body).toBe(result.section);
    // The older section is untouched.
    expect(resolveReleaseBody(result.changelog, 'v0.7.0').body).toBe('## [0.7.0] — 2026-12-30\n\n- Old entry.');
  });
});

describe('changelog fragments: assemble --into (release candidates)', () => {
  const RC = `# Changelog

## [Unreleased]

## [0.8.0] — 2027-01-05

Summary.

### Added

- Feature.

### Security

- Hardening.

## [0.7.0] — 2026-12-30

- Old entry.
`;

  it('appends to the end of existing groups and creates missing ones in the fixed order', () => {
    const result = assembleInto({
      changelog: RC,
      fragments: [
        { name: 'b.md', type: 'fixed', text: 'Fix B.' },
        { name: 'a.md', type: 'fixed', text: 'Fix A.' },
        { name: 'c.md', type: 'added', text: 'Feature C.' },
        { name: 'k.md', type: 'known-issue', text: 'Known K.' },
      ],
      version: '0.8.0',
    });
    expect(result.kind === 'assembled' && result.changelog).toBe(`# Changelog

## [Unreleased]

## [0.8.0] — 2027-01-05

Summary.

### Added

- Feature.

- Feature C.

### Fixed

- Fix A.

- Fix B.

### Security

- Hardening.

### Known issues

- Known K.

## [0.7.0] — 2026-12-30

- Old entry.
`);
  });

  it('--date re-dates the header; without it the date is kept', () => {
    const frags: Fragment[] = [{ name: 'a.md', type: 'fixed', text: 'A.' }];
    const kept = assembleInto({ changelog: RC, fragments: frags, version: '0.8.0' });
    expect(kept.kind === 'assembled' && kept.section.split('\n')[0]).toBe('## [0.8.0] — 2027-01-05');
    const redated = assembleInto({ changelog: RC, fragments: frags, version: '0.8.0', date: '2027-01-09' });
    expect(redated.kind === 'assembled' && redated.section.split('\n')[0]).toBe('## [0.8.0] — 2027-01-09');
  });

  it('is idempotent (no fragment = unchanged) and refuses a missing section or a bad date', () => {
    expect(assembleInto({ changelog: RC, fragments: [], version: '0.8.0' }).kind).toBe('unchanged');
    const frags: Fragment[] = [{ name: 'a.md', type: 'fixed', text: 'A.' }];
    expect(() => assembleInto({ changelog: RC, fragments: frags, version: '0.9.0' })).toThrowError(/no \[0\.9\.0\] section/);
    expect(() => assembleInto({ changelog: RC, fragments: frags, version: '0.8.0', date: '2027-13-01' })).toThrowError(/--date/);
  });

  it('notes.ts reads the extended section', () => {
    const result = assembleInto({ changelog: RC, fragments: [{ name: 'a.md', type: 'fixed', text: 'A.' }], version: '0.8.0' });
    if (result.kind !== 'assembled') throw new Error('expected assembled');
    expect(resolveReleaseBody(result.changelog, 'v0.8.0-rc2').body).toBe(result.section);
  });

  it('CLI: --into appends and deletes, a re-run is a no-op, --check --into reports leftovers', () => {
    const root = fixtureRepo({ 'rc-fix.md': frag('r', 'fixed', 'RC fix.') }, RC);
    const check = cli('scripts/changelog/assemble.ts', ['--check', '--into', '0.8.0', '--root', root]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('run npm run changelog:assemble -- --into 0.8.0');
    expect(cli('scripts/changelog/assemble.ts', ['--into', '0.8.0', '--root', root]).status).toBe(0);
    const once = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(once).toContain('### Fixed\n\n- RC fix.\n\n### Security');
    expect(readdirSync(join(root, FRAGMENT_DIR))).toEqual(['.gitkeep']);
    expect(cli('scripts/changelog/assemble.ts', ['--into', '0.8.0', '--root', root]).status).toBe(0);
    expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toBe(once);
    expect(cli('scripts/changelog/assemble.ts', ['--check', '--into', '0.8.0', '--root', root]).status).toBe(0);
    expect(cli('scripts/changelog/assemble.ts', ['--into', '0.8.0', '--version', '0.8.0', '--date', '2027-01-05', '--root', root]).status).toBe(2);
  });

  it('a sub-directory in changes/unreleased/ is a clean error, and the gate does not count it as a fragment', () => {
    const root = fixtureRepo({});
    mkdirSync(join(root, FRAGMENT_DIR, 'sub'));
    const r = cli('scripts/changelog/assemble.ts', ['--check', '--root', root]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('sub: a directory');
    expect(isFragmentPath('changes/unreleased/sub/x.md')).toBe(false);
    expect(isFragmentPath('changes/unreleased/x.md')).toBe(true);
  });
});

describe('changelog:assemble CLI', () => {
  it('writes the section, deletes the fragments (not .gitkeep), and a re-run is a no-op', () => {
    const root = fixtureRepo({
      'story-a.md': frag('a', 'added', 'Feature A.'),
      'story-b.md': frag('b', 'fixed', 'Fix B.'),
    });
    const args = ['--version', '0.8.0', '--date', '2027-01-05', '--root', root];
    const first = cli('scripts/changelog/assemble.ts', args);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('2 fragment(s) moved');
    const assembled = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(assembled).toContain('## [Unreleased]\n\n## [0.8.0] — 2027-01-05\n\n### Added\n\n- Feature A.\n\n### Fixed\n\n- Fix B.\n\n## [0.7.0]');
    expect(readdirSync(join(root, FRAGMENT_DIR))).toEqual(['.gitkeep']);

    const second = cli('scripts/changelog/assemble.ts', args);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('already assembled');
    expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toBe(assembled);

    // notes.ts (the release lane) reads the assembled file.
    const notes = execFileSync(
      'node_modules/.bin/tsx',
      ['scripts/release/notes.ts', 'v0.8.0', '--changelog', join(root, 'CHANGELOG.md')],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    expect(notes).toBe('## [0.8.0] — 2027-01-05\n\n### Added\n\n- Feature A.\n\n### Fixed\n\n- Fix B.\n');
  });

  it('an unknown type fails the run and writes nothing', () => {
    const root = fixtureRepo({ 'x.md': frag('x', 'improved', 'X.') });
    const r = cli('scripts/changelog/assemble.ts', ['--version', '0.8.0', '--date', '2027-01-05', '--root', root]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown type 'improved'");
    expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toBe(CHANGELOG);
    expect(existsSync(join(root, FRAGMENT_DIR, 'x.md'))).toBe(true);
  });

  it('the empty set fails', () => {
    const root = fixtureRepo({});
    const r = cli('scripts/changelog/assemble.ts', ['--version', '0.8.0', '--date', '2027-01-05', '--root', root]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('nothing to assemble');
  });

  it('--check validates fragments and writes nothing; with --version it requires an assembled CHANGELOG', () => {
    const root = fixtureRepo({ 'a.md': frag('a', 'added', 'A.') });
    expect(cli('scripts/changelog/assemble.ts', ['--check', '--root', root]).status).toBe(0);
    const pending = cli('scripts/changelog/assemble.ts', ['--check', '--version', '0.8.0', '--date', '2027-01-05', '--root', root]);
    expect(pending.status).toBe(1);
    expect(pending.stderr).toContain('not assembled for 0.8.0');
    expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toBe(CHANGELOG);
    expect(existsSync(join(root, FRAGMENT_DIR, 'a.md'))).toBe(true);
    expect(cli('scripts/changelog/assemble.ts', ['--version', '0.8.0', '--date', '2027-01-05', '--root', root]).status).toBe(0);
    expect(cli('scripts/changelog/assemble.ts', ['--check', '--version', '0.8.0', '--date', '2027-01-05', '--root', root]).status).toBe(0);
    writeFileSync(join(root, FRAGMENT_DIR, 'bad.md'), frag('bad', 'feature', 'B.'));
    expect(cli('scripts/changelog/assemble.ts', ['--check', '--root', root]).status).toBe(1);
  });

  it('usage errors exit 2', () => {
    expect(cli('scripts/changelog/assemble.ts', []).status).toBe(2);
    expect(cli('scripts/changelog/assemble.ts', ['--version', '0.8.0']).status).toBe(2);
  });

  it("the repository's own fragments are valid", () => {
    expect(() => readFragments(join(REPO_ROOT, FRAGMENT_DIR))).not.toThrow();
  });

  it('package.json wires npm run changelog:assemble', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['changelog:assemble']).toBe('node scripts/changelog/assemble.ts');
  });
});

describe('changelog gate: rules', () => {
  const base = { baseVersion: '0.7.0', headVersion: '0.7.0', labels: [], body: '' };
  const product = { status: 'M', path: 'server/src/api/routes.ts' };
  const fragment = { status: 'A', path: 'changes/unreleased/story-61.md' };
  const changelog = { status: 'M', path: 'CHANGELOG.md' };

  it('product code + a fragment passes', () => {
    expect(evaluateGate({ ...base, changes: [product, fragment] }).ok).toBe(true);
  });

  it('product code without a fragment fails', () => {
    const r = evaluateGate({ ...base, changes: [product] });
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/no fragment was added/);
  });

  it('a deleted fragment does not count', () => {
    expect(evaluateGate({ ...base, changes: [product, { ...fragment, status: 'D' }] }).ok).toBe(false);
  });

  it('editing an existing fragment counts (a follow-up PR to the same story)', () => {
    expect(evaluateGate({ ...base, changes: [product, { ...fragment, status: 'M' }] }).ok).toBe(true);
  });

  it('`changelog: none` (label or description line) lifts the fragment rule', () => {
    expect(evaluateGate({ ...base, changes: [product], labels: ['changelog: none'] }).ok).toBe(true);
    expect(evaluateGate({ ...base, changes: [product], body: 'Refactor.\n\nchangelog: none\n' }).ok).toBe(true);
  });

  it('docs/tests/CI-only changes need no fragment', () => {
    const r = evaluateGate({
      ...base,
      changes: [
        { status: 'M', path: 'docs/runbook.md' },
        { status: 'M', path: 'server/test/api/routes.test.ts' },
        { status: 'M', path: '.github/workflows/ci.yml' },
        { status: 'A', path: 'scripts/changelog/gate.ts' },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('a CHANGELOG.md edit fails outside release prep — even with the opt-out or a fragment', () => {
    expect(evaluateGate({ ...base, changes: [changelog] }).ok).toBe(false);
    expect(evaluateGate({ ...base, changes: [changelog], labels: ['changelog: none'] }).ok).toBe(false);
    expect(evaluateGate({ ...base, changes: [product, fragment, changelog] }).errors.join()).toMatch(
      /CHANGELOG\.md is edited only by release prep/,
    );
    expect(
      evaluateGate({ ...base, changes: [{ status: 'R', path: 'OLD.md', oldPath: 'CHANGELOG.md' }] }).ok,
    ).toBe(false);
  });

  it.each([
    ['server/src/app.ts', true],
    ['server/tools/smoke/run.ts', true],
    ['web/src/pages/Home.tsx', true],
    ['web/index.html', true],
    ['contract/types.ts', true],
    ['contract/test/types.test.ts', false],
    ['corpus/runner/run.ts', true],
    ['corpus/test/x.test.ts', false],
    ['docker/Dockerfile', true],
    ['package.json', true],
    ['web/package.json', true],
    ['package-lock.json', true],
    ['server/test/x.test.ts', false],
    ['web/test/x.test.tsx', false],
    ['web/e2e/smoke.spec.ts', false],
    ['docs/API.md', false],
    ['README.md', false],
    ['scripts/ci.sh', false],
    ['.github/workflows/ci.yml', false],
    ['tla/JobLifecycle.tla', false],
    ['changes/unreleased/x.md', false],
  ])('isProductPath(%s) = %s', (path, expected) => {
    expect(isProductPath(path)).toBe(expected);
  });

  it('opt-out matching is exact (a sentence mentioning it is not an opt-out)', () => {
    expect(hasOptOut(['Changelog:  None'], '')).toBe(true);
    expect(hasOptOut([], 'We considered changelog: none here.')).toBe(false);
    expect(hasOptOut(['changelog'], '')).toBe(false);
  });

  it('parses git name-status -z output, renames included', () => {
    expect(parseNameStatusZ('M\0a.ts\0R100\0old.md\0new.md\0A\0b.ts\0')).toEqual([
      { status: 'M', path: 'a.ts' },
      { status: 'R', path: 'new.md', oldPath: 'old.md' },
      { status: 'A', path: 'b.ts' },
    ]);
  });

  it('parses PR_LABELS (the workflow passes toJSON of the label names)', () => {
    expect(parseLabels(undefined)).toEqual([]);
    expect(parseLabels('["changelog: none","ci"]')).toEqual(['changelog: none', 'ci']);
    expect(() => parseLabels('{"a":1}')).toThrow();
  });
});

describe('changelog gate: release prep and release-candidate assembly', () => {
  const fixFrag: Fragment = { name: 'story-61.md', type: 'fixed', text: 'Fixed a.' };
  const addFrag: Fragment = { name: 'story-62.md', type: 'added', text: 'Added b.' };
  const prepChanges = [
    { status: 'M', path: 'package.json' },
    { status: 'M', path: 'server/package.json' },
    { status: 'M', path: 'package-lock.json' },
    { status: 'M', path: 'server/src/api/openapi.snapshot.json' },
    { status: 'M', path: 'CHANGELOG.md' },
    { status: 'D', path: 'changes/unreleased/story-61.md' },
    { status: 'D', path: 'changes/unreleased/story-62.md' },
    { status: 'M', path: 'docs/RELEASE-NOTES.md' },
  ];
  const assembled = (changelog: string, fragments: Fragment[], version: string, date: string): string => {
    const r = assemble({ changelog, fragments, version, date });
    if (r.kind !== 'assembled') throw new Error('expected assembled');
    return r.changelog;
  };
  const prep = (over: Partial<Parameters<typeof evaluateGate>[0]> & { headChangelog?: string; tags?: string[]; headFragmentNames?: string[]; baseTipFragmentNames?: string[] } = {}) => {
    const { headChangelog, tags, headFragmentNames, baseTipFragmentNames, ...rest } = over;
    return evaluateGate({
      baseVersion: '0.7.0',
      headVersion: '0.8.0',
      labels: [],
      body: '',
      changes: prepChanges,
      ...rest,
      release: {
        tags: tags ?? ['v0.6.0', 'v0.7.0-rc1', 'v0.7.0'],
        baseChangelog: CHANGELOG,
        headChangelog: headChangelog ?? assembled(CHANGELOG, [fixFrag, addFrag], '0.8.0', '2027-01-05'),
        baseFragments: [fixFrag, addFrag],
        headFragmentNames: headFragmentNames ?? [],
        baseTipFragmentNames: baseTipFragmentNames ?? ['story-61.md', 'story-62.md'],
      },
    });
  };

  it('a real release prep passes: next version, all fragments consumed, CHANGELOG = the assembled fragments', () => {
    const r = prep();
    expect(r).toMatchObject({ ok: true, errors: [] });
    expect(r.notes.join()).toMatch(/release prep 0\.7\.0 → 0\.8\.0: CHANGELOG\.md \[0\.8\.0\] — 2027-01-05 is the assembled fragments \(2\)/);
  });

  it('the summary paragraph of the new section is free text', () => {
    const withSummary = assembled(
      CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\nThe 0.8.0 summary.\n'),
      [fixFrag, addFrag],
      '0.8.0',
      '2027-01-05',
    );
    expect(withSummary).toContain('## [0.8.0] — 2027-01-05\n\nThe 0.8.0 summary.\n\n### Added');
    expect(prep({ headChangelog: withSummary }).ok).toBe(true);
  });

  it.each(['0.7.1', '0.8.0', '1.0.0'])('accepts the next version %s', (version) => {
    expect(prep({ headVersion: version, headChangelog: assembled(CHANGELOG, [fixFrag, addFrag], version, '2027-01-05') }).ok).toBe(true);
  });

  it('an accidental bump with a hand edit fails', () => {
    const hand = CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\n- hand-written entry.\n');
    const r = prep({
      changes: [{ status: 'M', path: 'package.json' }, { status: 'M', path: 'CHANGELOG.md' }],
      headChangelog: hand,
      headFragmentNames: ['story-61.md', 'story-62.md'],
    });
    expect(r.ok).toBe(false);
    const errors = r.errors.join('\n');
    expect(errors).toMatch(/fragments left/);
    expect(errors).toMatch(/not a valid release prep .*no \[0\.8\.0\] section/);
  });

  it('a hand edit inside the assembled CHANGELOG fails (re-run assembly differs)', () => {
    const edited = assembled(CHANGELOG, [fixFrag, addFrag], '0.8.0', '2027-01-05').replace('- Old entry.', '- Old entry, rewritten.');
    expect(prep({ headChangelog: edited }).errors.join()).toMatch(/not exactly the assembled fragments/);
    const extra = assembled(CHANGELOG, [fixFrag, addFrag], '0.8.0', '2027-01-05').replace('- Fixed a.', '- Fixed a.\n\n- Smuggled entry.');
    expect(prep({ headChangelog: extra }).ok).toBe(false);
  });

  it.each([
    ['skips a version', '0.9.0', /one of 0\.7\.1, 0\.8\.0, 1\.0\.0/],
    ['downgrades', '0.6.1', /one of 0\.7\.1/],
    ['is a prerelease', '0.8.0-rc1', /plain X\.Y\.Z/],
  ])('a bump that %s fails', (_what, version, message) => {
    const r = prep({ headVersion: version, headChangelog: assembled(CHANGELOG, [fixFrag, addFrag], version, '2027-01-05') });
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(message);
  });

  it('a bump to an already tagged version fails', () => {
    expect(prep({ tags: ['v0.7.0', 'v0.8.0'] }).errors.join()).toMatch(/v0\.8\.0 is already tagged/);
  });

  it('a bump bundled with product code fails (and the opt-out does not help)', () => {
    const r = prep({ changes: [...prepChanges, { status: 'M', path: 'server/src/app.ts' }], labels: ['changelog: none'] });
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/land server\/src\/app\.ts in its own PR/);
  });

  it('a bump without assembling fails', () => {
    const r = prep({ changes: [{ status: 'M', path: 'package.json' }], headChangelog: CHANGELOG, headFragmentNames: ['story-61.md', 'story-62.md'] });
    expect(r.ok).toBe(false);
  });

  it('fragments main gained after the branch point must be assembled too', () => {
    expect(prep({ baseTipFragmentNames: ['story-61.md', 'story-62.md', 'story-63.md'] }).errors.join()).toMatch(
      /main has fragments this branch has not assembled \(story-63\.md\)/,
    );
  });

  // ── release candidates: v0.8.0-rc1 is out, package.json stays 0.8.0 ──
  const RC_BASE = assembled(CHANGELOG, [fixFrag], '0.8.0', '2027-01-05');
  const rcFix: Fragment = { name: 'story-70.md', type: 'fixed', text: 'An rc1 regression fixed.' };
  const into = (changelog: string, fragments: Fragment[], date?: string): string => {
    const r = assembleInto({ changelog, fragments, version: '0.8.0', ...(date === undefined ? {} : { date }) });
    if (r.kind !== 'assembled') throw new Error('expected assembled');
    return r.changelog;
  };
  const rc = (headChangelog: string, tags = ['v0.7.0', 'v0.8.0-rc1'], headFragmentNames: string[] = []) =>
    evaluateGate({
      baseVersion: '0.8.0',
      headVersion: '0.8.0',
      labels: [],
      body: '',
      changes: [{ status: 'M', path: 'CHANGELOG.md' }, { status: 'D', path: 'changes/unreleased/story-70.md' }],
      release: {
        tags,
        baseChangelog: RC_BASE,
        headChangelog,
        baseFragments: [rcFix],
        headFragmentNames,
        baseTipFragmentNames: ['story-70.md'],
      },
    });

  it('rc flow: assembling the fragments into the dated section passes while an rc tag is out', () => {
    const r = rc(into(RC_BASE, [rcFix]));
    expect(r).toMatchObject({ ok: true, errors: [] });
    expect(r.notes.join()).toMatch(/release-candidate assembly: 1 fragment\(s\) into \[0\.8\.0\] \(v0\.8\.0-rc1 tagged\)/);
  });

  it('rc flow: re-dating the header with --date passes', () => {
    expect(rc(into(RC_BASE, [rcFix], '2027-01-09')).ok).toBe(true);
  });

  it('rc flow: fails without an rc tag, after the final tag, with a hand edit, or with fragments left', () => {
    const good = into(RC_BASE, [rcFix]);
    expect(rc(good, ['v0.7.0']).errors.join()).toMatch(/no release candidate v0\.8\.0-rcN is tagged/);
    expect(rc(good, ['v0.7.0', 'v0.8.0-rc1', 'v0.8.0']).errors.join()).toMatch(/v0\.8\.0 is already released/);
    expect(rc(good.replace('An rc1 regression fixed.', 'Something else.')).errors.join()).toMatch(/not exactly changelog:assemble --into 0\.8\.0/);
    expect(rc(good, undefined, ['story-71.md']).errors.join()).toMatch(/fragments left/);
  });
});

describe('changelog gate: CLI against a real git history', () => {
  function repo(): { dir: string; git: (...args: string[]) => string; commit: (files: Record<string, string | null>, msg: string) => void } {
    const dir = tmp('fmd-changelog-gate-');
    const git = (...args: string[]): string =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      });
    const commit = (files: Record<string, string | null>, msg: string): void => {
      for (const [path, content] of Object.entries(files)) {
        if (content === null) {
          rmSync(join(dir, path));
        } else {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), content);
        }
      }
      git('add', '-A');
      git('commit', '-q', '-m', msg);
    };
    git('init', '-q', '-b', 'main');
    commit(
      {
        'package.json': '{"version":"0.7.0"}\n',
        'CHANGELOG.md': CHANGELOG,
        'server/src/a.ts': 'export const a = 1;\n',
        'changes/unreleased/.gitkeep': '',
      },
      'base',
    );
    git('tag', 'v0.7.0');
    git('checkout', '-q', '-b', 'pr');
    return { dir, git, commit };
  }
  const gate = (dir: string, env: Record<string, string> = {}): ReturnType<typeof cli> =>
    cli('scripts/changelog/gate.ts', ['--base', 'main', '--head', 'pr'], env, dir);

  it('fails a product change without a fragment, passes once one is added', () => {
    const r = repo();
    r.commit({ 'server/src/a.ts': 'export const a = 2;\n' }, 'change');
    const red = gate(r.dir);
    expect(red.status).toBe(1);
    expect(red.stderr).toContain('no fragment was added');
    expect(gate(r.dir, { PR_LABELS: '["changelog: none"]' }).status).toBe(0);
    r.commit({ 'changes/unreleased/story-61.md': frag('s', 'fixed', 'Fixed a.') }, 'fragment');
    const green = gate(r.dir);
    expect(green.status).toBe(0);
    expect(green.stdout).toContain('changelog-gate: OK');
  });

  it('a commit on main after the branch point is not attributed to the PR (merge-base diff)', () => {
    const r = repo();
    r.commit({ 'docs/x.md': 'docs\n' }, 'docs only');
    r.git('checkout', '-q', 'main');
    r.commit({ 'CHANGELOG.md': `${CHANGELOG}\n- main moved.\n` }, 'main moves');
    r.git('checkout', '-q', 'pr');
    expect(gate(r.dir).status).toBe(0);
  });

  it('blocks a direct CHANGELOG.md edit, also with an accidental version bump', () => {
    const r = repo();
    r.commit(
      {
        'CHANGELOG.md': CHANGELOG.replace('## [Unreleased]\n', '## [Unreleased]\n\n- direct entry.\n'),
        'changes/unreleased/x.md': frag('x', 'fixed', 'X.'),
        'server/src/a.ts': 'export const a = 3;\n',
      },
      'direct',
    );
    const red = gate(r.dir, { PR_BODY: 'changelog: none' });
    expect(red.status).toBe(1);
    expect(red.stderr).toContain('CHANGELOG.md is edited only by release prep');
    r.commit({ 'package.json': '{"version":"0.8.0"}\n', 'changes/unreleased/x.md': null }, 'bump');
    const bumped = gate(r.dir);
    expect(bumped.status).toBe(1);
    expect(bumped.stderr).toContain('not a valid release prep');
  });

  it('release prep via changelog:assemble passes; then the rc flow via --into passes', () => {
    const r = repo();
    // On main: a fix with its fragment.
    r.git('checkout', '-q', 'main');
    r.commit({ 'server/src/a.ts': 'export const a = 4;\n', 'changes/unreleased/fix-a.md': frag('a', 'fixed', 'Fixed a.') }, 'fix');
    r.git('checkout', '-q', '-B', 'pr', 'main');
    writeFileSync(join(r.dir, 'package.json'), '{"version":"0.8.0"}\n');
    expect(cli('scripts/changelog/assemble.ts', ['--version', '0.8.0', '--date', '2027-01-05', '--root', r.dir]).status).toBe(0);
    r.commit({}, 'release prep 0.8.0');
    const prep = gate(r.dir);
    expect(prep.stderr).toBe('');
    expect(prep.status).toBe(0);
    expect(prep.stdout).toContain('release prep 0.7.0 → 0.8.0');

    // Merge, tag rc1, then an rc fix lands with a fragment.
    r.git('checkout', '-q', 'main');
    r.git('merge', '-q', '--ff-only', 'pr');
    r.git('tag', 'v0.8.0-rc1');
    r.commit({ 'server/src/a.ts': 'export const a = 5;\n', 'changes/unreleased/rc-fix.md': frag('b', 'fixed', 'Fixed an rc1 regression.') }, 'rc fix');
    r.git('checkout', '-q', '-B', 'pr', 'main');
    expect(cli('scripts/changelog/assemble.ts', ['--into', '0.8.0', '--root', r.dir]).status).toBe(0);
    r.commit({}, 'assemble into 0.8.0');
    const changelog = readFileSync(join(r.dir, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('### Fixed\n\n- Fixed a.\n\n- Fixed an rc1 regression.\n\n## [0.7.0]');
    const into = gate(r.dir);
    expect(into.stderr).toBe('');
    expect(into.status).toBe(0);
    expect(into.stdout).toContain('release-candidate assembly');
    // After the final tag, the same edit is refused.
    r.git('tag', 'v0.8.0', 'main');
    expect(gate(r.dir).stderr).toContain('v0.8.0 is already released');
  });
});

describe('changelog workflow', () => {
  it('runs the fragment check and the PR gate with labels/body through env', () => {
    const wf = readFileSync(join(REPO_ROOT, '.github/workflows/changelog.yml'), 'utf8');
    expect(wf).toContain('node scripts/changelog/assemble.ts --check');
    expect(wf).toContain('node scripts/changelog/gate.ts --base "$BASE_SHA" --head "$HEAD_SHA"');
    expect(wf).toMatch(/types: \[opened, synchronize, reopened, labeled, unlabeled, edited\]/);
    expect(wf).toContain('fetch-depth: 0');
  });
});

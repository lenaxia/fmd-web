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
  parseFragment,
  readFragments,
  renderEntry,
  type Fragment,
} from '../changelog/assemble';
import { evaluateGate, hasOptOut, isProductPath, parseLabels, parseNameStatusZ } from '../changelog/gate';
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

  it('release prep (the version bump) may edit CHANGELOG.md and delete the fragments', () => {
    const r = evaluateGate({
      ...base,
      headVersion: '0.8.0',
      changes: [
        { status: 'M', path: 'package.json' },
        { status: 'M', path: 'server/package.json' },
        changelog,
        { ...fragment, status: 'D' },
      ],
    });
    expect(r).toMatchObject({ ok: true, errors: [] });
    expect(r.notes.join()).toMatch(/release prep: package\.json version 0\.7\.0 → 0\.8\.0/);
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

  it('blocks a direct CHANGELOG.md edit; allows it with the version bump', () => {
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
    expect(gate(r.dir).status).toBe(0);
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

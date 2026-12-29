import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// scripts/ci.sh run for real against a stub tree: every gate command
// (npm, the gate scripts, e2e.sh) is a stub that logs its call and
// fails on demand, so the test pins the runner's control flow — the
// fail-fast default the release workflow relies on, and the
// --keep-going mode the PR workflow uses — without running any gate.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const GATE_SCRIPTS = [
  'engine-boundary-gate.sh',
  'engine-boundary-mutate.sh',
  'design-gate.sh',
  'no-chapter-number-parsing-gate.sh',
  'no-channel-adapters-mutate.sh',
  'e2e.sh',
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  calls: string[];
  summary: string;
}

/**
 * FAIL: a call that exits 1 (`npm:<args>` or `script:<name> <args>`).
 * STALE_CORPUS=1 makes `npm run corpus` rewrite docs/COMPAT.md.
 */
function runCi(args: string[], env: Record<string, string> = {}): Run {
  const root = mkdtempSync(join(tmpdir(), 'fmd-ci-sh-'));
  dirs.push(root);
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'docs'));
  copyFileSync(join(REPO_ROOT, 'scripts', 'ci.sh'), join(root, 'scripts', 'ci.sh'));
  for (const name of GATE_SCRIPTS) {
    writeFileSync(
      join(root, 'scripts', name),
      `call="script:${name}\${1:+ $1}"\necho "$call" >> "$CALL_LOG"\n[[ ",$FAIL," == *",$call,"* ]] && exit 1\nexit 0\n`,
    );
  }
  writeFileSync(
    join(root, 'bin', 'npm'),
    '#!/usr/bin/env bash\ncall="npm:$*"\necho "$call" >> "$CALL_LOG"\n' +
      'if [[ "$*" == "run corpus" && "${STALE_CORPUS:-}" == "1" ]]; then echo changed > docs/COMPAT.md; fi\n' +
      '[[ ",$FAIL," == *",$call,"* ]] && exit 1\nexit 0\n',
  );
  chmodSync(join(root, 'bin', 'npm'), 0o755);
  writeFileSync(join(root, 'docs', 'COMPAT.md'), 'compat\n');
  writeFileSync(join(root, 'docs', 'corpus-report.json'), '{}\n');
  const git = (...a: string[]): void => {
    spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root });
  };
  git('init', '-q');
  git('add', 'docs');
  git('commit', '-qm', 'docs');
  const callLog = join(root, 'calls.log');
  const summary = join(root, 'summary.md');
  writeFileSync(callLog, '');
  const r = spawnSync('bash', [join(root, 'scripts', 'ci.sh'), ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
      CALL_LOG: callLog,
      GITHUB_STEP_SUMMARY: summary,
      FAIL: '',
      ...env,
    },
  });
  let summaryText = '';
  try {
    summaryText = readFileSync(summary, 'utf8');
  } catch {
    summaryText = '';
  }
  return {
    status: r.status,
    stdout: r.stdout,
    calls: readFileSync(callLog, 'utf8').split('\n').filter(Boolean),
    summary: summaryText,
  };
}

const ALL_CALLS = [
  'npm:run contract:check',
  'npm:run lint',
  'npm:audit --omit=dev --audit-level=high',
  'npm:run typecheck',
  'script:engine-boundary-gate.sh',
  'script:engine-boundary-mutate.sh',
  'npm:test -- --no-file-parallelism',
  'script:design-gate.sh',
  'script:no-chapter-number-parsing-gate.sh',
  'script:no-channel-adapters-mutate.sh',
  'npm:run e2e -w @fmd/web',
  'npm:run e2e:visual -w @fmd/web',
  'npm:run corpus',
  'script:e2e.sh',
  'script:e2e.sh --phase3',
];

describe('scripts/ci.sh gate runner', () => {
  it('default mode: green runs every gate in order and passes', () => {
    const r = runCi([]);
    expect(r.status).toBe(0);
    expect(r.calls).toEqual(ALL_CALLS);
    expect(r.stdout).toContain('==> CI gate passed');
    expect(r.stdout).not.toContain('gate summary');
    expect(r.summary).toBe('');
  });

  it('default mode stays fail-fast: a red visual gate stops the battery there (the release gate)', () => {
    const r = runCi([], { FAIL: 'npm:run e2e:visual -w @fmd/web' });
    expect(r.status).toBe(1);
    expect(r.calls).toEqual(ALL_CALLS.slice(0, ALL_CALLS.indexOf('npm:run e2e:visual -w @fmd/web') + 1));
    expect(r.stdout).not.toContain('CI gate passed');
  });

  it('default mode: a stale corpus artifact still fails the battery before e2e', () => {
    const r = runCi([], { STALE_CORPUS: '1' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('corpus gate FAILED');
    expect(r.calls).not.toContain('script:e2e.sh');
  });

  it('--keep-going: a red visual gate does not hide the later gates; all results reported; exit 1', () => {
    const r = runCi(['--keep-going'], { FAIL: 'npm:run e2e:visual -w @fmd/web' });
    expect(r.status).toBe(1);
    expect(r.calls).toEqual(ALL_CALLS);
    expect(r.stdout).toContain('FAIL  web e2e: visual regression');
    expect(r.stdout).toContain('PASS  corpus');
    expect(r.stdout).toContain('PASS  e2e phase-3');
    expect(r.stdout).toContain('CI gate FAILED: 1 gate(s) red');
    expect(r.stdout).not.toContain('CI gate passed');
    expect(r.summary).toContain('| FAIL | web e2e: visual regression');
    expect(r.summary).toContain('| PASS | lint |');
    expect(r.summary.match(/^\| (PASS|FAIL) \|/gm)?.length).toBe(15);
  });

  it('--keep-going: multi-step gates keep errexit (a failing first step is a FAIL, not a silent pass)', () => {
    const r = runCi(['--keep-going'], { FAIL: 'npm:run corpus,npm:test -- --no-file-parallelism' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL  test (unit + integration');
    expect(r.stdout).toContain('FAIL  corpus');
    expect(r.stdout).not.toContain('corpus gate FAILED');
    expect(r.calls).toContain('script:e2e.sh --phase3');
    expect(r.stdout).toContain('CI gate FAILED: 2 gate(s) red');
  });

  it('--keep-going: a stale corpus artifact is a FAIL and the e2e gates still run', () => {
    const r = runCi(['--keep-going'], { STALE_CORPUS: '1' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('corpus gate FAILED');
    expect(r.stdout).toContain('FAIL  corpus');
    expect(r.stdout).toContain('PASS  e2e phase-2');
  });

  it('--keep-going: all green exits 0', () => {
    const r = runCi(['--keep-going']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('==> CI gate passed');
    expect(r.summary.match(/\| PASS \|/g)?.length).toBe(15);
  });

  it('rejects unknown args', () => {
    const r = runCi(['--nope']);
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });
});

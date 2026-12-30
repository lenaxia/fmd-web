#!/usr/bin/env node
/**
 * Changelog gate for pull requests (story 60; .github/workflows/changelog.yml).
 *
 * Usage:
 *   node scripts/changelog/gate.ts --base <ref> [--head <ref>]
 *     env PR_LABELS  the PR's label names, JSON array (optional)
 *     env PR_BODY    the PR description (optional)
 *
 * Rules, on `git diff --name-status <base>...<head>`:
 *   1. A PR that changes product code (PRODUCT_PATHS below) adds or edits
 *      a fragment in changes/unreleased/ — unless it opts out with the
 *      label `changelog: none` or a line `changelog: none` in its
 *      description (docs-, test- or CI-only work the user never sees).
 *   2. CHANGELOG.md and the root package.json `version` change only in
 *      one of two PR kinds, each verified by re-running the assembler on
 *      the merge base and comparing the result with the PR's CHANGELOG.md
 *      byte for byte (the opt-out lifts neither):
 *      - release prep: the version moves to the next semver after the
 *        newest stable tag (patch, minor or major), every fragment is
 *        consumed, the only other product files are the versions and the
 *        generated API files, and CHANGELOG.md is exactly
 *        `changelog:assemble --version <new> --date <header date>` (the
 *        new section's summary paragraph is free text);
 *      - release-candidate assembly: no version change, an rc tag of the
 *        current version exists and the final tag does not, every
 *        fragment is consumed, and CHANGELOG.md is exactly
 *        `changelog:assemble --into <version>`.
 *      A version change that is not a valid release prep fails.
 *   3. A fragment is a file directly in changes/unreleased/; an
 *      assembling PR must also include any fragment main gained since its
 *      merge base (rebase first).
 * Fragment syntax itself is checked by `changelog:assemble --check`.
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  FRAGMENT_DIR,
  FragmentError,
  assemble,
  assembleInto,
  parseFragment,
  sectionDate,
  sectionPreamble,
  sectionRange,
  type Fragment,
} from './assemble.ts';

export interface FileChange {
  /** git name-status letter: A, M, D, R, C, T. */
  readonly status: string;
  readonly path: string;
  /** The pre-rename path (R/C only). */
  readonly oldPath?: string;
}

export interface GateInput {
  readonly changes: readonly FileChange[];
  /** Root package.json `version` at the merge base and at the head. */
  readonly baseVersion: string | undefined;
  readonly headVersion: string | undefined;
  readonly labels: readonly string[];
  readonly body: string;
  /** What the CHANGELOG rules need; absent = no tags, no files. */
  readonly release?: ReleaseContext;
}

export interface ReleaseContext {
  /** Every `v*` tag in the repository. */
  readonly tags: readonly string[];
  /** CHANGELOG.md at the merge base and at the head. */
  readonly baseChangelog: string | undefined;
  readonly headChangelog: string | undefined;
  /** The fragments at the merge base (parsed). */
  readonly baseFragments: readonly Fragment[];
  /** Fragment file names at the head, and at the base branch tip. */
  readonly headFragmentNames: readonly string[];
  readonly baseTipFragmentNames: readonly string[];
}

export interface GateResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly notes: readonly string[];
}

export const OPT_OUT = 'changelog: none';

/**
 * Paths that ship to the user: the server, the SPA, the contract, the
 * corpus runtime, the image, and the dependency manifests. Tests, docs,
 * scripts and workflows are not product code.
 */
const PRODUCT_PATHS: readonly RegExp[] = [
  /^server\/src\//,
  /^server\/tools\//,
  /^web\/src\//,
  /^web\/public\//,
  /^web\/index\.html$/,
  /^web\/vite\.config\.ts$/,
  /^contract\/(?!test\/)[^/]+/,
  /^corpus\/harvester\//,
  /^corpus\/runner\//,
  /^docker\//,
  /^(?:[^/]+\/)?package\.json$/,
  /^package-lock\.json$/,
];

/** The product files a release-prep PR changes: versions + the generated API files. */
const RELEASE_PREP_PRODUCT_PATHS: readonly RegExp[] = [
  /^(?:[^/]+\/)?package\.json$/,
  /^package-lock\.json$/,
  /^server\/src\/api\/openapi\.snapshot\.json$/,
  /^web\/src\/api\/openapi\.d\.ts$/,
];

export function isProductPath(path: string): boolean {
  return PRODUCT_PATHS.some((re) => re.test(path));
}

/** A fragment file: directly in changes/unreleased/, ending in .md. */
export function isFragmentPath(path: string): boolean {
  const prefix = `${FRAGMENT_DIR}/`;
  return path.startsWith(prefix) && path.endsWith('.md') && !path.slice(prefix.length).includes('/');
}

export function hasOptOut(labels: readonly string[], body: string): boolean {
  const normalize = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, ' ');
  return (
    labels.some((label) => normalize(label) === OPT_OUT) ||
    /^[ \t]*changelog:[ \t]*none[ \t]*$/im.test(body)
  );
}

type Semver = readonly [number, number, number];

function parseStable(version: string | undefined): Semver | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: Semver, b: Semver): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The versions a release may take after the newest stable tag. */
export function nextVersions(tags: readonly string[]): string[] | undefined {
  const stable = tags
    .map((t) => (t.startsWith('v') ? parseStable(t.slice(1)) : undefined))
    .filter((v): v is Semver => v !== undefined)
    .sort(compareSemver);
  const latest = stable[stable.length - 1];
  if (latest === undefined) {
    return undefined;
  }
  const [major, minor, patch] = latest;
  return [`${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`];
}

const EMPTY_RELEASE: ReleaseContext = {
  tags: [],
  baseChangelog: undefined,
  headChangelog: undefined,
  baseFragments: [],
  headFragmentNames: [],
  baseTipFragmentNames: [],
};

const normalizeText = (text: string): string => {
  const lf = text.replace(/\r\n/g, '\n');
  return lf.endsWith('\n') ? lf : `${lf}\n`;
};

/** Replace the body of `## [Unreleased]` (used to re-run assembly with the PR's summary). */
function withUnreleasedBody(changelog: string, body: string): string {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex((line) => /^## \[Unreleased\]\s*$/.test(line));
  if (at === -1) {
    return changelog;
  }
  let next = lines.findIndex((line, i) => i > at && /^## /.test(line));
  if (next === -1) next = lines.length;
  return [...lines.slice(0, at + 1), ...(body === '' ? [] : ['', body]), '', ...lines.slice(next)].join('\n');
}

/** Checks shared by both CHANGELOG-writing PR kinds: every fragment consumed, none new on main. */
function consumedAll(release: ReleaseContext, errors: string[]): void {
  if (release.headFragmentNames.length > 0) {
    errors.push(
      `fragments left in ${FRAGMENT_DIR}/ (${release.headFragmentNames.join(', ')}): an assembling PR consumes every fragment and adds none`,
    );
  }
  const known = new Set(release.baseFragments.map((f) => f.name));
  const newer = release.baseTipFragmentNames.filter((n) => !known.has(n));
  if (newer.length > 0) {
    errors.push(
      `main has fragments this branch has not assembled (${newer.join(', ')}): rebase onto main and re-run changelog:assemble`,
    );
  }
}

/**
 * Release prep: the version moves to the next semver after the newest
 * stable tag, every fragment is consumed, and CHANGELOG.md equals what
 * `changelog:assemble --version` produces from the base (with the PR's
 * section summary as the [Unreleased] text) — nothing else changed.
 */
function checkReleasePrep(input: GateInput, release: ReleaseContext, errors: string[], notes: string[]): void {
  const head = input.headVersion;
  const before = errors.length;
  const fail = (message: string): void => {
    errors.push(`not a valid release prep (package.json version ${input.baseVersion ?? '(none)'} → ${head ?? '(none)'}): ${message}`);
  };
  const headSemver = parseStable(head);
  if (head === undefined || headSemver === undefined) {
    fail('the new version must be a plain X.Y.Z (release candidates share the final version)');
    return;
  }
  if (release.tags.includes(`v${head}`)) {
    fail(`v${head} is already tagged`);
  }
  const allowed = nextVersions(release.tags);
  if (allowed === undefined) {
    const baseSemver = parseStable(input.baseVersion);
    if (baseSemver !== undefined && compareSemver(headSemver, baseSemver) <= 0) {
      fail('the version must go up');
    }
  } else if (!allowed.includes(head)) {
    fail(`the next version after the newest stable tag is one of ${allowed.join(', ')}`);
  }
  const stray = input.changes
    .flatMap((c) => (c.oldPath === undefined ? [c.path] : [c.path, c.oldPath]))
    .filter((p) => isProductPath(p) && !RELEASE_PREP_PRODUCT_PATHS.some((re) => re.test(p)));
  if (stray.length > 0) {
    fail(`release prep changes only versions and the generated API files; land ${stray.slice(0, 5).join(', ')} in its own PR with a fragment`);
  }
  consumedAll(release, errors);
  const headText = release.headChangelog;
  if (release.baseChangelog === undefined || headText === undefined) {
    fail('CHANGELOG.md is missing');
    return;
  }
  const headLines = normalizeText(headText).split('\n');
  const range = sectionRange(headLines, head);
  if (range === undefined) {
    fail(`CHANGELOG.md has no [${head}] section (run npm run changelog:assemble -- --version ${head} --date YYYY-MM-DD)`);
    return;
  }
  const date = sectionDate(headLines[range.start] as string);
  if (date === undefined) {
    fail(`the [${head}] header is not "## [${head}] — YYYY-MM-DD"`);
    return;
  }
  const summary = sectionPreamble(headLines.slice(range.start, range.end).join('\n'));
  try {
    const expected = assemble({
      changelog: withUnreleasedBody(release.baseChangelog, summary),
      fragments: release.baseFragments,
      version: head,
      date,
    });
    if (expected.kind !== 'assembled' || normalizeText(expected.changelog) !== normalizeText(headText)) {
      fail(
        `CHANGELOG.md is not exactly the assembled fragments: re-running changelog:assemble --version ${head} --date ${date} on the base gives a different file (hand edits belong in fragments, or in the summary under [${head}])`,
      );
    }
  } catch (err) {
    if (!(err instanceof FragmentError)) throw err;
    fail(err.message);
  }
  if (errors.length === before) {
    notes.push(`release prep ${input.baseVersion ?? '(none)'} → ${head}: CHANGELOG.md [${head}] — ${date} is the assembled fragments (${release.baseFragments.length})`);
  }
}

/**
 * Release-candidate flow: no version change; vX.Y.Z-rcN is tagged and
 * vX.Y.Z is not; CHANGELOG.md equals `changelog:assemble --into X.Y.Z`
 * of every base fragment.
 */
function checkIntoRc(input: GateInput, release: ReleaseContext, errors: string[], notes: string[]): void {
  const version = input.headVersion;
  const before = errors.length;
  const fail = (message: string): void => {
    errors.push(
      `CHANGELOG.md is edited only by release prep (the PR that bumps package.json "version" and runs npm run changelog:assemble) or, while a release candidate of the current version is out, by changelog:assemble --into <version>. Add your entry as ${FRAGMENT_DIR}/<story-or-pr-slug>.md instead. (${message})`,
    );
  };
  if (version === undefined || parseStable(version) === undefined) {
    fail(`package.json version ${version ?? '(none)'} is not X.Y.Z`);
    return;
  }
  const rcTags = release.tags.filter((t) => t.startsWith(`v${version}-`));
  if (rcTags.length === 0) {
    fail(`no release candidate v${version}-rcN is tagged`);
    return;
  }
  if (release.tags.includes(`v${version}`)) {
    fail(`v${version} is already released`);
    return;
  }
  if (release.baseChangelog === undefined || release.headChangelog === undefined) {
    fail('CHANGELOG.md is missing');
    return;
  }
  const baseLines = normalizeText(release.baseChangelog).split('\n');
  const headLines = normalizeText(release.headChangelog).split('\n');
  const baseRange = sectionRange(baseLines, version);
  const headRange = sectionRange(headLines, version);
  if (baseRange === undefined || headRange === undefined) {
    fail(`no [${version}] section`);
    return;
  }
  const baseDate = sectionDate(baseLines[baseRange.start] as string);
  const headDate = sectionDate(headLines[headRange.start] as string);
  if (headDate === undefined) {
    fail(`the [${version}] header is not "## [${version}] — YYYY-MM-DD"`);
    return;
  }
  consumedAll(release, errors);
  try {
    const expected = assembleInto({
      changelog: release.baseChangelog,
      fragments: release.baseFragments,
      version,
      ...(headDate === baseDate ? {} : { date: headDate }),
    });
    if (expected.kind !== 'assembled') {
      fail('there is no fragment to assemble');
    } else if (normalizeText(expected.changelog) !== normalizeText(release.headChangelog)) {
      fail(`the diff is not exactly changelog:assemble --into ${version} of the fragments on the base`);
    }
  } catch (err) {
    if (!(err instanceof FragmentError)) throw err;
    fail(err.message);
  }
  if (errors.length === before) {
    notes.push(
      `release-candidate assembly: ${release.baseFragments.length} fragment(s) into [${version}] (${rcTags.join(', ')} tagged)`,
    );
  }
}

export function evaluateGate(input: GateInput): GateResult {
  const errors: string[] = [];
  const notes: string[] = [];
  const release = input.release ?? EMPTY_RELEASE;
  const versionChanged = input.baseVersion !== input.headVersion;
  const optOut = hasOptOut(input.labels, input.body);
  const touched = (change: FileChange): string[] =>
    change.oldPath === undefined ? [change.path] : [change.path, change.oldPath];
  const changelogTouched = input.changes.some((c) => touched(c).includes('CHANGELOG.md'));

  if (versionChanged) {
    // A version change is release prep or nothing: it never just lifts the rules.
    checkReleasePrep(input, release, errors, notes);
    return { ok: errors.length === 0, errors, notes };
  }
  if (changelogTouched) {
    checkIntoRc(input, release, errors, notes);
  }

  const product = input.changes.flatMap(touched).filter(isProductPath);
  const fragments = input.changes
    .filter((c) => c.status !== 'D' && isFragmentPath(c.path))
    .map((c) => c.path);
  if (fragments.length > 0) {
    notes.push(`fragment(s): ${fragments.join(', ')}`);
  }
  if (product.length === 0) {
    notes.push('no product code changed: no fragment required');
  } else if (fragments.length > 0) {
    notes.push(`product code changed (${product.length} file(s)) and a fragment is present`);
  } else if (optOut) {
    notes.push(`product code changed, no fragment: opted out with "${OPT_OUT}"`);
  } else {
    const sample = product.slice(0, 5).join(', ');
    errors.push(
      `product code changed (${sample}${product.length > 5 ? ', …' : ''}) but no fragment was added: add ${FRAGMENT_DIR}/<story-or-pr-slug>.md (front matter "type: added|changed|fixed|security|known-issue", then the entry), or mark a change the user never sees with the label "${OPT_OUT}" or a "${OPT_OUT}" line in the PR description.`,
    );
  }
  return { ok: errors.length === 0, errors, notes };
}

/** Parse `git diff --name-status -z` output. */
export function parseNameStatusZ(output: string): FileChange[] {
  const fields = output.split('\0').filter((f) => f !== '');
  const changes: FileChange[] = [];
  for (let i = 0; i < fields.length; i++) {
    const status = (fields[i] as string).charAt(0);
    if (status === 'R' || status === 'C') {
      const oldPath = fields[i + 1] as string;
      const path = fields[i + 2] as string;
      changes.push({ status, path, oldPath });
      i += 2;
    } else {
      changes.push({ status, path: fields[i + 1] as string });
      i += 1;
    }
  }
  return changes;
}

export function parseLabels(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') {
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((l) => typeof l === 'string')) {
    throw new Error('PR_LABELS must be a JSON array of label names');
  }
  return parsed as string[];
}

function git(args: readonly string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function fileAt(ref: string, path: string): string | undefined {
  try {
    return execFileSync('git', ['show', `${ref}:${path}`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

/** Fragment file names (top level of FRAGMENT_DIR, .md) at a ref. */
function fragmentNamesAt(ref: string): string[] {
  return git(['ls-tree', '--name-only', `${ref}`, `${FRAGMENT_DIR}/`])
    .split('\n')
    .filter((p) => isFragmentPath(p))
    .map((p) => p.slice(FRAGMENT_DIR.length + 1));
}

function versionAt(ref: string): string | undefined {
  const text = fileAt(ref, 'package.json');
  return text === undefined ? undefined : (JSON.parse(text) as { version?: string }).version;
}

function main(): void {
  const args = process.argv.slice(2);
  let base: string | undefined;
  let head = 'HEAD';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const value = args[i + 1];
    if ((arg === '--base' || arg === '--head') && value !== undefined) {
      if (arg === '--base') base = value;
      else head = value;
      i += 1;
    } else {
      console.error(`changelog-gate: unknown or incomplete argument: ${arg}`);
      process.exit(2);
    }
  }
  if (base === undefined) {
    console.error('usage: gate.ts --base <ref> [--head <ref>]');
    process.exit(2);
  }
  const mergeBase = git(['merge-base', base, head]).trim();
  let result: GateResult;
  try {
    result = evaluateGate({
    changes: parseNameStatusZ(git(['diff', '--name-status', '-z', '-M', mergeBase, head])),
    baseVersion: versionAt(mergeBase),
    headVersion: versionAt(head),
    labels: parseLabels(process.env.PR_LABELS),
    body: process.env.PR_BODY ?? '',
    release: {
      tags: git(['tag', '--list', 'v*']).split('\n').filter((t) => t !== ''),
      baseChangelog: fileAt(mergeBase, 'CHANGELOG.md'),
      headChangelog: fileAt(head, 'CHANGELOG.md'),
      baseFragments: fragmentNamesAt(mergeBase).map((name) =>
        parseFragment(name, fileAt(mergeBase, `${FRAGMENT_DIR}/${name}`) ?? ''),
      ),
      headFragmentNames: fragmentNamesAt(head),
      baseTipFragmentNames: fragmentNamesAt(base),
    },
    });
  } catch (err) {
    if (err instanceof FragmentError) {
      console.error(`changelog-gate: ERROR ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  for (const note of result.notes) console.log(`changelog-gate: ${note}`);
  for (const error of result.errors) console.error(`changelog-gate: ERROR ${error}`);
  if (!result.ok) {
    process.exit(1);
  }
  console.log('changelog-gate: OK');
}

// Run only when executed directly (argv[1] is this file), not when a
// test imports the module.
const invokedAs = process.argv[1] !== undefined ? fileURLToPath(import.meta.url) : '';
if (process.argv[1] === invokedAs) {
  main();
}

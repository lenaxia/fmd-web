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
 *   2. CHANGELOG.md is edited only by a release-prep PR, i.e. one that
 *      bumps the root package.json `version` (that PR runs
 *      `npm run changelog:assemble`, which writes CHANGELOG.md and
 *      deletes the fragments). The opt-out does not lift this rule.
 * Fragment syntax itself is checked by `changelog:assemble --check`.
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FRAGMENT_DIR } from './assemble.ts';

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

export function isProductPath(path: string): boolean {
  return PRODUCT_PATHS.some((re) => re.test(path));
}

export function isFragmentPath(path: string): boolean {
  return path.startsWith(`${FRAGMENT_DIR}/`) && path.endsWith('.md');
}

export function hasOptOut(labels: readonly string[], body: string): boolean {
  const normalize = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, ' ');
  return (
    labels.some((label) => normalize(label) === OPT_OUT) ||
    /^[ \t]*changelog:[ \t]*none[ \t]*$/im.test(body)
  );
}

export function evaluateGate(input: GateInput): GateResult {
  const errors: string[] = [];
  const notes: string[] = [];
  const releasePrep = input.baseVersion !== input.headVersion;
  const optOut = hasOptOut(input.labels, input.body);
  const touched = (change: FileChange): string[] =>
    change.oldPath === undefined ? [change.path] : [change.path, change.oldPath];

  if (releasePrep) {
    notes.push(
      `release prep: package.json version ${input.baseVersion ?? '(none)'} → ${input.headVersion ?? '(none)'}`,
    );
  }

  if (input.changes.some((c) => touched(c).includes('CHANGELOG.md'))) {
    if (releasePrep) {
      notes.push('CHANGELOG.md edited by release prep: allowed');
    } else {
      errors.push(
        `CHANGELOG.md is edited only by release prep (the PR that bumps package.json "version" and runs npm run changelog:assemble). Add your entry as ${FRAGMENT_DIR}/<story-or-pr-slug>.md instead.`,
      );
    }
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
  } else if (releasePrep) {
    notes.push('product code changed in release prep: no fragment required');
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

function versionAt(ref: string): string | undefined {
  try {
    return (JSON.parse(git(['show', `${ref}:package.json`])) as { version?: string }).version;
  } catch {
    return undefined;
  }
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
  const result = evaluateGate({
    changes: parseNameStatusZ(git(['diff', '--name-status', '-z', '-M', mergeBase, head])),
    baseVersion: versionAt(mergeBase),
    headVersion: versionAt(head),
    labels: parseLabels(process.env.PR_LABELS),
    body: process.env.PR_BODY ?? '',
  });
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

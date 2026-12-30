#!/usr/bin/env node
/**
 * Changelog fragments → one dated CHANGELOG.md section (story 60).
 *
 * Every change adds ONE file, `changes/unreleased/<slug>.md`, instead of
 * an entry under CHANGELOG.md `## [Unreleased]` — two PRs never touch the
 * same lines, so a merge no longer forces a CHANGELOG rebase (and a CI
 * cycle) on every other open PR. Release prep runs this script once:
 *
 *   npm run changelog:assemble -- --version X.Y.Z --date YYYY-MM-DD
 *     moves every fragment into a new `## [X.Y.Z] — YYYY-MM-DD` section
 *     right below `## [Unreleased]`, grouped by type in a fixed order
 *     (Added, Changed, Fixed, Security, Known issues; fragments sorted by
 *     file name inside a group), deletes the fragments, and leaves the
 *     `## [Unreleased]` heading empty. Text already under [Unreleased]
 *     (a release summary written during release prep) becomes the new
 *     section's preamble, above the groups.
 *     Idempotent: once [X.Y.Z] exists and no fragment is left, a re-run
 *     changes nothing and exits 0. Fragments left while [X.Y.Z] already
 *     exists is an error (use --into for a release candidate's section).
 *   npm run changelog:assemble -- --into X.Y.Z [--date YYYY-MM-DD]
 *     Release-candidate fixes: after vX.Y.Z-rcN is tagged, the fixes that
 *     land before the next rc / the final tag carry fragments as usual;
 *     this appends them to the EXISTING dated [X.Y.Z] section, each at
 *     the end of its type's group (a missing group is created in the
 *     fixed order), and deletes them. --date re-dates the header.
 *     Idempotent: no fragment left = no change, exit 0. The changelog
 *     gate accepts this only while an rc tag of X.Y.Z exists and vX.Y.Z
 *     does not.
 *   npm run changelog:assemble -- --check
 *     CI: every file under changes/unreleased/ must be a valid fragment.
 *     Writes nothing.
 *   npm run changelog:assemble -- --check --version X.Y.Z --date YYYY-MM-DD
 *     Release preflight: also exit 1 unless CHANGELOG.md is already
 *     assembled for X.Y.Z (no fragment left, the section exists).
 *     `--check --into X.Y.Z` is the same check for the rc flow.
 *
 * Fragment format (front matter, then the entry text):
 *
 *   ---
 *   type: fixed
 *   ---
 *   **Short title (story 60, `tsk-…`)** — what changed for the user.
 *
 * `type` is one of added | changed | fixed | security | known-issue; no
 * other key is accepted (a typo must fail, not vanish). The text becomes
 * one list item; a text that already starts with `- ` is used verbatim
 * (several items from one fragment).
 *
 * The section format is the one scripts/release/notes.ts extracts as the
 * GitHub Release body, so the release lane is unchanged.
 */

import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FRAGMENT_TYPES = ['added', 'changed', 'fixed', 'security', 'known-issue'] as const;
export type FragmentType = (typeof FRAGMENT_TYPES)[number];

/** Section headings, in the order they appear in an assembled section. */
export const TYPE_HEADINGS: Readonly<Record<FragmentType, string>> = {
  added: 'Added',
  changed: 'Changed',
  fixed: 'Fixed',
  security: 'Security',
  'known-issue': 'Known issues',
};

/** Where fragments live, relative to the repo root. */
export const FRAGMENT_DIR = 'changes/unreleased';

/** Files in FRAGMENT_DIR that are not fragments. */
const NON_FRAGMENT_FILES = new Set(['.gitkeep']);

const FRAGMENT_NAME_RE = /^[a-z0-9][a-z0-9._-]*\.md$/;

export interface Fragment {
  /** File name inside FRAGMENT_DIR (the sort key inside a group). */
  readonly name: string;
  readonly type: FragmentType;
  /** The entry text, trimmed. */
  readonly text: string;
}

export class FragmentError extends Error {}

function isFragmentType(value: string): value is FragmentType {
  return (FRAGMENT_TYPES as readonly string[]).includes(value);
}

/** Parse one fragment file; throws FragmentError naming the file. */
export function parseFragment(name: string, content: string): Fragment {
  const where = `${FRAGMENT_DIR}/${name}`;
  if (!FRAGMENT_NAME_RE.test(name)) {
    throw new FragmentError(
      `${where}: a fragment is a lower-case <story-or-pr-slug>.md file (a-z, 0-9, '.', '_', '-')`,
    );
  }
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') {
    throw new FragmentError(`${where}: must start with a '---' front-matter line`);
  }
  const end = lines.indexOf('---', 1);
  if (end === -1) {
    throw new FragmentError(`${where}: front matter is not closed by a '---' line`);
  }
  let type: string | undefined;
  for (const line of lines.slice(1, end)) {
    if (line.trim() === '') {
      continue;
    }
    const match = /^([A-Za-z-]+):\s*(.*?)\s*$/.exec(line);
    if (match === null) {
      throw new FragmentError(`${where}: front-matter line is not 'key: value': ${line}`);
    }
    const [, key, value] = match as unknown as [string, string, string];
    if (key !== 'type') {
      throw new FragmentError(`${where}: unknown front-matter key '${key}' (only 'type' is accepted)`);
    }
    if (type !== undefined) {
      throw new FragmentError(`${where}: 'type' is given twice`);
    }
    type = value.replace(/^(['"])(.*)\1$/, '$2');
  }
  if (type === undefined) {
    throw new FragmentError(`${where}: front matter has no 'type:'`);
  }
  if (!isFragmentType(type)) {
    throw new FragmentError(
      `${where}: unknown type '${type}' (one of: ${FRAGMENT_TYPES.join(', ')})`,
    );
  }
  const text = lines
    .slice(end + 1)
    .join('\n')
    .replace(/^\s*\n|\s+$/g, '');
  if (text === '') {
    throw new FragmentError(`${where}: the entry text is empty`);
  }
  return { name, type, text };
}

/** Read and validate every fragment in `dir` (sorted by file name). */
export function readFragments(dir: string): Fragment[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  const errors: string[] = [];
  const fragments: Fragment[] = [];
  for (const name of names.filter((n) => !NON_FRAGMENT_FILES.has(n)).sort(compareNames)) {
    if (statSync(join(dir, name)).isDirectory()) {
      errors.push(`${FRAGMENT_DIR}/${name}: a directory — fragments are files directly in ${FRAGMENT_DIR}/`);
      continue;
    }
    try {
      fragments.push(parseFragment(name, readFileSync(join(dir, name), 'utf8')));
    } catch (err) {
      if (err instanceof FragmentError) {
        errors.push(err.message);
      } else {
        throw err;
      }
    }
  }
  if (errors.length > 0) {
    throw new FragmentError(errors.join('\n'));
  }
  return fragments;
}

/** Code-unit order: the same on every machine and locale. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One fragment as list item(s): `- ` + text, continuation lines indented. */
export function renderEntry(text: string): string {
  if (text.startsWith('- ')) {
    return text;
  }
  return text
    .split('\n')
    .map((line, i) => (i === 0 ? `- ${line}` : line === '' ? '' : `  ${line}`))
    .join('\n');
}

/** The grouped body (no header) for a set of fragments. */
export function renderGroups(fragments: readonly Fragment[]): string {
  const blocks: string[] = [];
  for (const type of FRAGMENT_TYPES) {
    const group = fragments
      .filter((f) => f.type === type)
      .sort((a, b) => compareNames(a.name, b.name));
    if (group.length === 0) {
      continue;
    }
    blocks.push(`### ${TYPE_HEADINGS[type]}`, ...group.map((f) => renderEntry(f.text)));
  }
  return blocks.join('\n\n');
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

export function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export interface AssembleInput {
  readonly changelog: string;
  readonly fragments: readonly Fragment[];
  readonly version: string;
  readonly date: string;
}

export type AssembleResult =
  | { readonly kind: 'assembled'; readonly changelog: string; readonly section: string }
  | { readonly kind: 'unchanged'; readonly reason: string };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Pure assembly. Throws FragmentError on a refusal (bad version/date, no
 * [Unreleased] heading, nothing to assemble, a section that already
 * exists while fragments are left).
 */
export function assemble(input: AssembleInput): AssembleResult {
  const { version, date, fragments } = input;
  if (!VERSION_RE.test(version)) {
    throw new FragmentError(`--version must be X.Y.Z[-pre] without a 'v', got: ${version}`);
  }
  if (!isValidDate(date)) {
    throw new FragmentError(`--date must be a real YYYY-MM-DD date, got: ${date}`);
  }
  const lines = input.changelog.replace(/\r\n/g, '\n').split('\n');
  const sectionRe = new RegExp(`^## \\[${escapeRegExp(version)}\\]`);
  const existing = lines.findIndex((line) => sectionRe.test(line));
  if (existing !== -1) {
    if (fragments.length === 0) {
      return {
        kind: 'unchanged',
        reason: `CHANGELOG.md already has [${version}] and no fragment is left (already assembled)`,
      };
    }
    throw new FragmentError(
      `CHANGELOG.md already has a [${version}] section but ${fragments.length} fragment(s) are left in ${FRAGMENT_DIR}/ — use --into ${version} to append to a release candidate's section, or the next version`,
    );
  }
  const unreleased = lines.findIndex((line) => /^## \[Unreleased\]\s*$/.test(line));
  if (unreleased === -1) {
    throw new FragmentError('CHANGELOG.md has no "## [Unreleased]" heading');
  }
  let next = lines.findIndex((line, i) => i > unreleased && /^## /.test(line));
  if (next === -1) {
    next = lines.length;
  }
  const preamble = lines
    .slice(unreleased + 1, next)
    .join('\n')
    .replace(/^\s+|\s+$/g, '');
  if (fragments.length === 0 && preamble === '') {
    throw new FragmentError(
      `nothing to assemble: ${FRAGMENT_DIR}/ has no fragment and [Unreleased] is empty`,
    );
  }
  const body = [preamble, renderGroups(fragments)].filter((part) => part !== '').join('\n\n');
  const section = `## [${version}] — ${date}\n\n${body}`;
  const tail = lines.slice(next).join('\n');
  const changelog = [
    ...lines.slice(0, unreleased + 1),
    '',
    section,
    ...(tail === '' ? [] : ['', tail]),
  ].join('\n');
  return {
    kind: 'assembled',
    changelog: changelog.endsWith('\n') ? changelog : `${changelog}\n`,
    section,
  };
}

export interface AssembleIntoInput {
  readonly changelog: string;
  readonly fragments: readonly Fragment[];
  readonly version: string;
  /** Re-date the section header (omit = keep its date). */
  readonly date?: string;
}

/** Line range [start, end) of the `## [version]` section, or undefined. */
export function sectionRange(
  lines: readonly string[],
  version: string,
): { readonly start: number; readonly end: number } | undefined {
  const sectionRe = new RegExp(`^## \\[${escapeRegExp(version)}\\]`);
  const start = lines.findIndex((line) => sectionRe.test(line));
  if (start === -1) {
    return undefined;
  }
  const next = lines.findIndex((line, i) => i > start && /^## /.test(line));
  return { start, end: next === -1 ? lines.length : next };
}

/** `## [X.Y.Z] — YYYY-MM-DD` → the date (undefined when not in that form). */
export function sectionDate(header: string): string | undefined {
  return /^## \[[^\]]+\] — (\d{4}-\d{2}-\d{2})\s*$/.exec(header)?.[1];
}

/**
 * The part of a section body above its first type group (`### Added`, …):
 * the release summary that assembly carries over from [Unreleased].
 */
export function sectionPreamble(section: string): string {
  const headings = new Set(Object.values(TYPE_HEADINGS).map((h) => `### ${h}`));
  const lines = section.replace(/\r\n/g, '\n').split('\n').slice(1);
  const first = lines.findIndex((line) => headings.has(line.trimEnd()));
  return (first === -1 ? lines : lines.slice(0, first)).join('\n').replace(/^\s+|\s+$/g, '');
}

/**
 * Release-candidate flow: append fragments to the EXISTING [version]
 * section, each at the end of its type's group; a missing group is
 * inserted before the first later group in the fixed order (else at the
 * end of the section). Everything outside the section is untouched.
 */
export function assembleInto(input: AssembleIntoInput): AssembleResult {
  const { version, date, fragments } = input;
  if (!VERSION_RE.test(version)) {
    throw new FragmentError(`--into must be X.Y.Z[-pre] without a 'v', got: ${version}`);
  }
  if (date !== undefined && !isValidDate(date)) {
    throw new FragmentError(`--date must be a real YYYY-MM-DD date, got: ${date}`);
  }
  const lines = input.changelog.replace(/\r\n/g, '\n').split('\n');
  const range = sectionRange(lines, version);
  if (range === undefined) {
    throw new FragmentError(
      `CHANGELOG.md has no [${version}] section to append to — release prep creates it with --version ${version} --date YYYY-MM-DD`,
    );
  }
  if (fragments.length === 0) {
    return {
      kind: 'unchanged',
      reason: `no fragment left in ${FRAGMENT_DIR}/: [${version}] is up to date`,
    };
  }
  const header =
    date === undefined ? (lines[range.start] as string) : `## [${version}] — ${date}`;
  const body = lines.slice(range.start + 1, range.end);
  // Split the body into a preamble and `### ` blocks (heading + content).
  const preamble: string[] = [];
  const blocks: { heading: string; content: string[] }[] = [];
  for (const line of body) {
    if (/^### /.test(line)) {
      blocks.push({ heading: line.trimEnd(), content: [] });
    } else if (blocks.length === 0) {
      preamble.push(line);
    } else {
      (blocks[blocks.length - 1] as { content: string[] }).content.push(line);
    }
  }
  const trim = (part: readonly string[]): string => part.join('\n').replace(/^\s+|\s+$/g, '');
  const order = (heading: string): number =>
    FRAGMENT_TYPES.findIndex((t) => `### ${TYPE_HEADINGS[t]}` === heading);
  for (const type of FRAGMENT_TYPES) {
    const entries = fragments
      .filter((f) => f.type === type)
      .sort((a, b) => compareNames(a.name, b.name))
      .map((f) => renderEntry(f.text));
    if (entries.length === 0) {
      continue;
    }
    const heading = `### ${TYPE_HEADINGS[type]}`;
    const block = blocks.find((b) => b.heading === heading);
    if (block !== undefined) {
      block.content = [trim(block.content), ...entries].filter((p) => p !== '').join('\n\n').split('\n');
      continue;
    }
    const rank = order(heading);
    const at = blocks.findIndex((b) => order(b.heading) > rank);
    const fresh = { heading, content: entries.join('\n\n').split('\n') };
    blocks.splice(at === -1 ? blocks.length : at, 0, fresh);
  }
  const parts = [trim(preamble), ...blocks.map((b) => [b.heading, trim(b.content)].filter((p) => p !== '').join('\n\n'))];
  const section = [header, ...parts.filter((p) => p !== '')].join('\n\n');
  const tail = lines.slice(range.end).join('\n');
  const changelog = [
    ...lines.slice(0, range.start),
    section,
    ...(tail === '' ? [] : ['', tail]),
  ].join('\n');
  return {
    kind: 'assembled',
    changelog: changelog.endsWith('\n') ? changelog : `${changelog}\n`,
    section,
  };
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function usage(message: string): never {
  console.error(`changelog:assemble: ${message}`);
  console.error(
    'usage: changelog:assemble [--check] [--version X.Y.Z --date YYYY-MM-DD | --into X.Y.Z [--date YYYY-MM-DD]] [--root <dir>]',
  );
  process.exit(2);
}

function main(): void {
  const args = process.argv.slice(2);
  let check = false;
  let version: string | undefined;
  let into: string | undefined;
  let date: string | undefined;
  let root = REPO_ROOT;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const value = args[i + 1];
    if (arg === '--check') {
      check = true;
    } else if (
      (arg === '--version' || arg === '--into' || arg === '--date' || arg === '--root') &&
      value !== undefined
    ) {
      if (arg === '--version') version = value;
      else if (arg === '--into') into = value;
      else if (arg === '--date') date = value;
      else root = value;
      i += 1;
    } else {
      usage(`unknown or incomplete argument: ${arg}`);
    }
  }
  if (version !== undefined && into !== undefined) {
    usage('--version and --into are exclusive');
  }
  if (version !== undefined && date === undefined) {
    usage('--version needs --date');
  }
  if (version === undefined && into === undefined && date !== undefined) {
    usage('--date needs --version or --into');
  }
  if (!check && version === undefined && into === undefined) {
    usage('--version X.Y.Z --date YYYY-MM-DD or --into X.Y.Z is required (or --check)');
  }
  const fragmentDir = join(root, FRAGMENT_DIR);
  const changelogPath = join(root, 'CHANGELOG.md');
  try {
    const fragments = readFragments(fragmentDir);
    const changelog = readFileSync(changelogPath, 'utf8');
    let result: AssembleResult;
    let target: string;
    let rerun: string;
    if (version !== undefined && date !== undefined) {
      result = assemble({ changelog, fragments, version, date });
      target = version;
      rerun = `--version ${version} --date ${date}`;
    } else if (into !== undefined) {
      result = assembleInto({ changelog, fragments, version: into, ...(date === undefined ? {} : { date }) });
      target = into;
      rerun = `--into ${into}`;
    } else {
      console.log(`changelog:assemble: ${fragments.length} valid fragment(s) in ${FRAGMENT_DIR}/`);
      return;
    }
    if (result.kind === 'unchanged') {
      console.log(`changelog:assemble: ${result.reason}`);
      return;
    }
    if (check) {
      console.error(
        `changelog:assemble: CHANGELOG.md is not assembled for ${target}: ${fragments.length} fragment(s) left — run npm run changelog:assemble -- ${rerun}`,
      );
      process.exit(1);
    }
    writeFileSync(changelogPath, result.changelog);
    for (const fragment of fragments) {
      rmSync(join(fragmentDir, fragment.name));
    }
    console.log(
      `changelog:assemble: [${target}]: ${fragments.length} fragment(s) moved into CHANGELOG.md and deleted`,
    );
  } catch (err) {
    if (err instanceof FragmentError) {
      console.error(`changelog:assemble: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

// Run only when executed directly (argv[1] is this file), not when a
// test imports the module.
const invokedAs = process.argv[1] !== undefined ? fileURLToPath(import.meta.url) : '';
if (process.argv[1] === invokedAs) {
  main();
}

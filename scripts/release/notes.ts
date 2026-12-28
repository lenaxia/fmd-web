#!/usr/bin/env node
/**
 * Release-notes extraction (release workflow, job 3).
 *
 * Usage:
 *   node_modules/.bin/tsx scripts/release/notes.ts <tag> [--changelog <path>] [--allow-missing]
 *
 * Prints the CHANGELOG.md section for <tag>'s version (tag "v0.3.2" →
 * section "## [0.3.2] …", verbatim from the header line through the
 * last line before the next `## ` header) to stdout — the GitHub
 * Release body. A prerelease tag uses its exact version's section when
 * one exists, else its core version's (v0.5.0-rc2 → "## [0.5.0] …"):
 * a release candidate ships the notes of the release it is a candidate
 * for.
 *
 * Missing section policy:
 *   - stable tags (vX.Y.Z, no prerelease suffix): FAIL (exit 2) — a
 *     real release without a CHANGELOG section is a discipline break
 *     the release lane must catch, not paper over;
 *   - prerelease/test tags (vX.Y.Z-…) with neither section, or
 *     --allow-missing: a
 *     deterministic fallback body (the tag is still gated + published,
 *     but the notes say honestly that no section exists).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export interface ReleaseBody {
  /** The release body (never empty). */
  readonly body: string;
  /** True when no CHANGELOG section matched (fallback body in use). */
  readonly missing: boolean;
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const VERSION_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

export function isStableTag(tag: string): boolean {
  return /^v\d+\.\d+\.\d+$/.test(tag);
}

export function isVersionTag(tag: string): boolean {
  return VERSION_TAG_RE.test(tag);
}

/** tag "v0.3.2" → "0.3.2" (non-'v' tags pass through unchanged). */
export function tagToVersion(tag: string): string {
  return tag.startsWith('v') ? tag.slice(1) : tag;
}

/**
 * Extract the `## [<version>] …` section from a Keep-a-Changelog text.
 * Returns the section verbatim (header line + body lines, trimmed of
 * surrounding blank lines), or undefined when no header matches.
 */
export function extractSection(changelogText: string, version: string): string | undefined {
  const headerRe = new RegExp(`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`);
  const lines = changelogText.split('\n');
  const start = lines.findIndex((line) => headerRe.test(line));
  if (start === -1) {
    return undefined;
  }
  const section: string[] = [lines[start] as string];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] as string;
    if (/^## /.test(line)) {
      break;
    }
    section.push(line);
  }
  const text = section.join('\n').replace(/^\n+|\n+$/g, '');
  return text.length > 0 ? text : undefined;
}

export function renderFallbackBody(tag: string): string {
  return [
    `## ${tag}`,
    '',
    'No CHANGELOG.md section exists for this version (pre-release or',
    'test tag). The full gate battery ran on this tag before the image',
    'was published — see the workflow run for the gate log, and',
    `[CHANGELOG.md](CHANGELOG.md) for the development`,
    'history.',
  ].join('\n');
}

/**
 * The CHANGELOG section for a tag: its exact version first, then (for
 * a prerelease tag vX.Y.Z-…) its core version X.Y.Z.
 */
export function findReleaseSection(
  changelogText: string,
  tag: string,
): { readonly version: string; readonly section: string } | undefined {
  const version = tagToVersion(tag);
  const candidates = [version];
  const core = /^(\d+\.\d+\.\d+)-/.exec(version)?.[1];
  if (core !== undefined) {
    candidates.push(core);
  }
  for (const candidate of candidates) {
    const section = extractSection(changelogText, candidate);
    if (section !== undefined) {
      return { version: candidate, section };
    }
  }
  return undefined;
}

/**
 * Resolve the release body for a tag from the CHANGELOG text.
 * Stable tags with no matching section are `missing` (the caller
 * decides whether that fails); prerelease tags fall back.
 */
export function resolveReleaseBody(changelogText: string, tag: string): ReleaseBody {
  const found = findReleaseSection(changelogText, tag);
  if (found !== undefined) {
    return { body: found.section, missing: false };
  }
  return { body: renderFallbackBody(tag), missing: true };
}

function fail(message: string): never {
  console.error(`release-notes: ${message}`);
  process.exit(2);
}

function main(): void {
  const args = process.argv.slice(2);
  const tag = args[0];
  if (tag === undefined || !isVersionTag(tag)) {
    fail(`first argument must be the release tag (e.g. v0.3.2), got: ${tag ?? '(none)'}`);
  }
  let changelogPath = join(REPO_ROOT, 'CHANGELOG.md');
  let allowMissing = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--allow-missing') {
      allowMissing = true;
    } else if (arg === '--changelog' && i + 1 < args.length) {
      changelogPath = args[i + 1] as string;
      i += 1;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  const { body, missing } = resolveReleaseBody(readFileSync(changelogPath, 'utf8'), tag);
  if (missing) {
    if (isStableTag(tag) && !allowMissing) {
      fail(
        `no CHANGELOG.md section for stable tag ${tag} — a real release needs its section (or pass --allow-missing deliberately)`,
      );
    }
    console.error(
      `release-notes: WARN no CHANGELOG section for ${tag} — using the fallback body`,
    );
  } else {
    const found = findReleaseSection(readFileSync(changelogPath, 'utf8'), tag);
    console.error(`release-notes: ${tag} — body from CHANGELOG.md [${found?.version ?? '?'}]`);
  }
  process.stdout.write(`${body}\n`);
}

// Run only when executed directly (argv[1] is this file), not when a
// test imports the module.
const invokedAs = process.argv[1] !== undefined ? fileURLToPath(import.meta.url) : '';
if (process.argv[1] === invokedAs) {
  main();
}

#!/usr/bin/env node
/**
 * Release image-tag computation (release workflow, job 2).
 *
 * Usage:
 *   node_modules/.bin/tsx scripts/release/image-tags.ts <pushed-tag> [known-tag ...]
 *   # known tags omitted → resolved live via `git ls-remote --refs --tags origin`
 *
 * Emits the docker tags for ghcr.io/lenaxia/fmd-web, one per line:
 *   - the exact tag always (v0.3.2);
 *   - the branch-style alias vX.Y only for STABLE tags (v0.3);
 *   - `latest` only when the pushed tag is the NEWEST stable version
 *     among the known tags (semver compare) — prerelease tags
 *     (vX.Y.Z-…) and non-semver tags never get aliases or `latest`.
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | undefined;
}

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

export function parseSemverTag(tag: string): Semver | undefined {
  const match = TAG_RE.exec(tag);
  if (match === null) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  };
}

function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Compute the docker tags to push for `pushedTag` given the set of
 * version tags that exist on the remote (the pushed tag included).
 * Deterministic order: exact, alias, latest.
 */
export function computeImageTags(pushedTag: string, knownTags: readonly string[]): string[] {
  const tags: string[] = [pushedTag];
  const pushed = parseSemverTag(pushedTag);
  if (pushed === undefined || pushed.prerelease !== undefined) {
    // Prerelease / non-semver: exact tag only — never a rolling alias,
    // never `latest`.
    return tags;
  }
  tags.push(`v${pushed.major}.${pushed.minor}`);
  const stables = knownTags
    .map((t) => parseSemverTag(t))
    .filter((s): s is Semver => s !== undefined && s.prerelease === undefined);
  const max = stables.reduce((acc, s) => (compareSemver(s, acc) > 0 ? s : acc), pushed);
  if (compareSemver(pushed, max) === 0) {
    tags.push('latest');
  }
  return tags;
}

function listRemoteTags(): string[] {
  const out = execFileSync('git', ['ls-remote', '--refs', '--tags', 'origin'], {
    encoding: 'utf8',
  });
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^.*refs\/tags\//, ''));
}

function main(): void {
  const [tag, ...known] = process.argv.slice(2);
  if (tag === undefined || parseSemverTag(tag) === undefined) {
    console.error(`image-tags: first argument must be a semver tag (vX.Y.Z[-pre]), got: ${tag ?? '(none)'}`);
    process.exit(2);
  }
  const knownTags = known.length > 0 ? known : listRemoteTags();
  const tags = computeImageTags(tag, knownTags);
  console.error(
    `image-tags: ${tag} — known version tags: ${knownTags.length}; pushing: ${tags.join(', ')}`,
  );
  for (const t of tags) {
    process.stdout.write(`${t}\n`);
  }
}

// Run only when executed directly (argv[1] is this file), not when a
// test imports the module.
const invokedAs = process.argv[1] !== undefined ? fileURLToPath(import.meta.url) : '';
if (process.argv[1] === invokedAs) {
  main();
}

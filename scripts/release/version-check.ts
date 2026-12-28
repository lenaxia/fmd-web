#!/usr/bin/env node
/**
 * Release version consistency check: ONE rule, run in two places.
 *
 * Usage:
 *   node scripts/release/version-check.ts <tag>
 *     Release preflight (release workflow, first job): the tag against
 *     the root package.json, every workspace package.json and
 *     CHANGELOG.md. It runs in seconds on plain `node` (Node 24 strips
 *     the types, and nothing here needs npm ci), so a bad tag fails
 *     before the ~11 min gate battery and the image build.
 *   node scripts/release/version-check.ts --stamp <version>
 *     Docker build stage (docker/Dockerfile): the FMD_WEB_VERSION build
 *     arg against ./package.json. An empty version = a local build.
 *
 * The rule: a tag's CORE version (X.Y.Z, its prerelease suffix
 * stripped) must equal package.json `version`. v0.5.0 and v0.5.0-rc2
 * both pass on package.json 0.5.0, and v0.5.1-rc1 fails there. A
 * release candidate is therefore cut from the commit that will become
 * the final release, with no package.json change between rcN and the
 * final tag. The image version label carries the full tag version
 * (0.5.0-rc2) and /healthz carries package.json (0.5.0).
 *
 * The release body comes from the CHANGELOG section of the tag's exact
 * version if one exists, else of its core version (v0.5.0-rc2 →
 * [0.5.0]). A stable tag without a section fails; a prerelease without
 * one warns and the release uses the fallback body (notes.ts).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findReleaseSection } from './notes.ts';

export interface ParsedVersion {
  /** X.Y.Z */
  readonly core: string;
  /** The text after `-`, or undefined for a stable version. */
  readonly prerelease: string | undefined;
}

const VERSION_RE = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

/** "0.5.0-rc2" → { core: "0.5.0", prerelease: "rc2" }; no `v` prefix. */
export function parseVersion(version: string): ParsedVersion | undefined {
  const match = VERSION_RE.exec(version);
  if (match === null) {
    return undefined;
  }
  return { core: match[1] as string, prerelease: match[2] };
}

export interface CheckResult {
  readonly ok: boolean;
  readonly message: string;
}

/**
 * The image stamp rule: `want` (the tag minus its `v`; '' = local
 * build) against `have` (package.json `version`).
 */
export function checkStamp(want: string, have: string): CheckResult {
  if (want === '') {
    return { ok: true, message: `version stamp OK: local build (package.json ${have})` };
  }
  if (want === have) {
    return { ok: true, message: `version stamp OK: ${want}` };
  }
  const parsed = parseVersion(want);
  if (parsed === undefined) {
    return {
      ok: false,
      message: `FMD_WEB_VERSION=${want} is not a semver version X.Y.Z[-pre]`,
    };
  }
  if (parsed.prerelease !== undefined && parsed.core === have) {
    return {
      ok: true,
      message: `version stamp OK: ${want} (prerelease of package.json ${have})`,
    };
  }
  return {
    ok: false,
    message: `FMD_WEB_VERSION=${want} != package.json version ${have} (the tag's core version ${parsed.core} must equal package.json: bump package.json before tagging)`,
  };
}

export interface PreflightInput {
  readonly tag: string;
  readonly rootVersion: string;
  /** Workspace manifests (path → version) that must mirror the root. */
  readonly manifests: readonly { readonly path: string; readonly version: string | undefined }[];
  readonly changelog: string;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  /** Human summary lines (what the release will publish). */
  readonly info: readonly string[];
}

export function preflight(input: PreflightInput): PreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const info: string[] = [];
  const { tag } = input;
  const version = tag.startsWith('v') ? tag.slice(1) : '';
  const parsed = parseVersion(version);
  if (parsed === undefined) {
    errors.push(`tag ${tag} is not a release tag vX.Y.Z[-pre]`);
    return { ok: false, errors, warnings, info };
  }
  const stamp = checkStamp(version, input.rootVersion);
  if (stamp.ok) {
    info.push(stamp.message);
  } else {
    errors.push(stamp.message);
  }
  for (const m of input.manifests) {
    if (m.version !== input.rootVersion) {
      errors.push(
        `${m.path} version ${m.version ?? '(none)'} != root package.json version ${input.rootVersion}`,
      );
    }
  }
  const found = findReleaseSection(input.changelog, tag);
  if (found !== undefined) {
    info.push(`release body: CHANGELOG.md [${found.version}]`);
  } else if (parsed.prerelease === undefined) {
    errors.push(`no CHANGELOG.md section [${parsed.core}] for stable tag ${tag}`);
  } else {
    warnings.push(
      `no CHANGELOG.md section [${version}] or [${parsed.core}]: the release uses the fallback body`,
    );
    info.push('release body: fallback (no CHANGELOG section)');
  }
  info.push(
    parsed.prerelease === undefined
      ? 'kind: stable (GitHub release, image vX.Y.Z + vX.Y, latest if newest stable)'
      : 'kind: prerelease (GitHub prerelease, image exact tag only, never latest)',
  );
  return { ok: errors.length === 0, errors, warnings, info };
}

const WORKSPACE_MANIFESTS = [
  'contract/package.json',
  'server/package.json',
  'corpus/package.json',
  'web/package.json',
];

function readVersion(path: string): string | undefined {
  return (JSON.parse(readFileSync(path, 'utf8')) as { version?: string }).version;
}

function main(): void {
  const args = process.argv.slice(2);
  if (args[0] === '--stamp') {
    const have = readVersion(join(process.cwd(), 'package.json')) ?? '';
    const result = checkStamp(args[1] ?? '', have);
    if (!result.ok) {
      console.error(result.message);
      process.exit(1);
    }
    console.log(result.message);
    return;
  }
  const tag = args[0];
  if (tag === undefined || args.length !== 1) {
    console.error('usage: version-check.ts <tag> | --stamp <version>');
    process.exit(2);
  }
  const root = process.cwd();
  const result = preflight({
    tag,
    rootVersion: readVersion(join(root, 'package.json')) ?? '',
    manifests: WORKSPACE_MANIFESTS.map((path) => ({ path, version: readVersion(join(root, path)) })),
    changelog: readFileSync(join(root, 'CHANGELOG.md'), 'utf8'),
  });
  for (const line of result.info) console.log(`version-check: ${tag}: ${line}`);
  for (const line of result.warnings) console.error(`version-check: ${tag}: WARN ${line}`);
  for (const line of result.errors) console.error(`version-check: ${tag}: ERROR ${line}`);
  if (!result.ok) {
    process.exit(1);
  }
}

// Run only when executed directly (argv[1] is this file), not when a
// test imports the module.
const invokedAs = process.argv[1] !== undefined ? fileURLToPath(import.meta.url) : '';
if (process.argv[1] === invokedAs) {
  main();
}

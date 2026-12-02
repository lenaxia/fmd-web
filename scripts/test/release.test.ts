import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { computeImageTags, parseSemverTag } from '../release/image-tags';
import {
  extractSection,
  isStableTag,
  renderFallbackBody,
  resolveReleaseBody,
} from '../release/notes';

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

/**
 * The README "Environment variables (runtime)" table is the operator's
 * env reference (runbook § Backup/restore: "every other variable in the
 * README table"). It drifted: the operator review found
 * FMD_WEB_API_TOKEN, FMD_WEB_SECRET, FMD_CATALOG_7ZZ,
 * FMD2_TARBALL_API_BASE and FMD_SYNC_AUTO_BUMP read by the server but
 * missing from the table (story 30, docs-vs-reality item 3).
 *
 * This gate derives the set of variables the server ACTUALLY reads by
 * scanning server/src for the three read spellings the code uses
 * (`env['X']` / `process.env['X']`, `process.env.X`, and
 * `envValue(env, 'X')` in sync/modules/config.ts) and compares it with
 * the table, both ways:
 *   - every variable the server reads has a row (or is a documented
 *     process-internal exception below);
 *   - every variable the table names is still read (no stale rows).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot: string = fileURLToPath(new URL('../../../', import.meta.url));
const srcRoot: string = join(repoRoot, 'server', 'src');

/**
 * Read by the server but NOT operator configuration — each with why.
 */
const INTERNAL: ReadonlyMap<string, string> = new Map([
  ['PATH', 'the 7z extractor lookup walks PATH (sync/db/extract.ts)'],
  ['FMD_IMAGE_BRIDGE_ROOT', 'set by the server for its own chromium image-bridge child process'],
  ['FMD_IMAGE_BRIDGE_MODE', 'set by the server for its own chromium image-bridge child process'],
]);

const READ_PATTERNS: readonly RegExp[] = [
  /\benv\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g,
  /\bprocess\.env\.([A-Z][A-Z0-9_]*)/g,
  /\benvValue\(\s*env\s*,\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
];

function collectTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectTs(full, out);
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** Strip comments so a variable named only in prose never counts as read. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function serverEnvReads(): Set<string> {
  const names = new Set<string>();
  for (const file of collectTs(srcRoot)) {
    const code = stripComments(readFileSync(file, 'utf8'));
    for (const pattern of READ_PATTERNS) {
      for (const match of code.matchAll(pattern)) {
        names.add(match[1] ?? '');
      }
    }
  }
  names.delete('');
  return names;
}

/** The variable names in the first column of the README env table. */
function readmeEnvTable(): Set<string> {
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const start = readme.indexOf('## Environment variables (runtime)');
  expect(start, 'README has the env table section').toBeGreaterThanOrEqual(0);
  const end = readme.indexOf('\n## ', start + 1);
  const section = readme.slice(start, end === -1 ? undefined : end);
  const names = new Set<string>();
  for (const line of section.split('\n')) {
    const cell = /^\|([^|]*)\|/.exec(line)?.[1];
    if (cell === undefined) {
      continue;
    }
    for (const match of cell.matchAll(/`([A-Z][A-Z0-9_]*)`/g)) {
      names.add(match[1] ?? '');
    }
  }
  names.delete('');
  return names;
}

describe('README env-var table = the variables the server reads', (): void => {
  const read = serverEnvReads();
  const documented = readmeEnvTable();

  it('the scan finds the known readers (the harness is not vacuous)', (): void => {
    for (const name of ['PORT', 'FMD_WEB_DATA_DIR', 'FMD_HTTP_ALLOW_HOSTS', 'FMD2_LUA_SHA', 'FMD_CATALOG_7ZZ', 'FMD_WEB_SECRET']) {
      expect(read.has(name), `${name} is read by server/src`).toBe(true);
    }
    expect(documented.size).toBeGreaterThan(20);
  });

  it('every variable the server reads has a README row', (): void => {
    const missing = [...read].filter((name): boolean => !documented.has(name) && !INTERNAL.has(name)).sort();
    expect(missing).toEqual([]);
  });

  it('every README row names a variable the server still reads', (): void => {
    const stale = [...documented].filter((name): boolean => !read.has(name)).sort();
    expect(stale).toEqual([]);
  });

  it('the internal exceptions are still read (drop them when the code does)', (): void => {
    for (const name of INTERNAL.keys()) {
      expect(read.has(name), `${name} is no longer read — remove it from INTERNAL`).toBe(true);
    }
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createCatalogDb, fixtureId, type FixtureRow } from './fixtures.js';

/**
 * [v0.4.1 incident regression] The all-sites union search's peak heap
 * must be bounded — INDEPENDENT of catalog count and size.
 *
 * Incident: the first union search after bootstrap OOM-crashed the
 * production main process (FATAL ERROR: Reached heap limit —
 * Mark-Compact ~1 GB under the 2 Gi cgroup, 4 installed catalogs).
 * Root cause: sidecars are built LAZILY by the first search, and the
 * sidecar build materialized the ENTIRE masterlist as a JS array
 * (`.all()`) — plus whole-file readFileSync hashing on the catalog
 * open path. See catalog-store.ts buildSidecar/fileSha256 for the
 * streaming fix this test pins.
 *
 * Method: seed a multi-catalog fixture whose LARGE catalog (350 rows ×
 * 800 KB authors ≈ 281 MB of row text — more than the 256 MB cap the
 * child runs under, so ANY full materialization cannot fit the heap),
 * then run the REAL union-search path (CatalogFileStore +
 * UnionSearchService — sidecar build included) in a SEPARATE node
 * process with `--max-old-space-size=256` in ARGV (never NODE_OPTIONS:
 * wrapper CLIs like tsx re-spawn node and drop it — empirically
 * verified here; the test also asserts the child-reported heap limit
 * so a silently-uncapped child fails loudly instead of passing empty).
 *
 * Pre-fix behavior (verified 3/3 deterministic): the child aborts with
 * V8 SIGABRT + 'FATAL ERROR: Reached heap limit'. Post-fix: exit 0
 * with a full result page. The child body is search-oom-child.ts
 * (compiled to server/dist/test/sync/db/search-oom-child.js — CI
 * builds before tests, the same convention drain.test.ts relies on).
 */

const CHILD = path.resolve(import.meta.dirname, '../../../dist/test/sync/db/search-oom-child.js');
const HEAP_CAP_MB = 256;
/** Child-reported heap limit must be well under the uncapped default (~2 GiB). */
const HEAP_LIMIT_ASSERT_MAX_BYTES = 1024 * 1024 * 1024;

interface ChildOutcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runSearchChild(dataDir: string): Promise<ChildOutcome> {
  return new Promise((resolve): void => {
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${String(HEAP_CAP_MB)}`, CHILD, dataDir],
      // NODE_OPTIONS is stripped on purpose: the cap rides ARGV, and a
      // parent's stray NODE_OPTIONS must not fight the flag.
      { env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer): void => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer): void => {
      stderr += String(chunk);
    });
    child.on('close', (code, signal): void => {
      resolve({ code, signal, stdout, stderr });
    });
    child.on('error', (err: Error): void => {
      stderr += String(err);
      resolve({ code: null, signal: null, stdout, stderr });
    });
  });
}

let dataDir: string;

beforeAll((): void => {
  if (!fs.existsSync(CHILD)) {
    throw new Error(`search-oom-child not built: ${CHILD} (run npm run typecheck first)`);
  }
  dataDir = fs.mkdtempSync('/tmp/opencode/search-oom-');
  // The large catalog: 350 rows × 800 KB of authors text (a non-FTS
  // column — the FTS build itself stays cheap; the OOM driver is the
  // row materialization, exactly the incident's allocation). The big
  // string is a SINGLE shared JS string while seeding: bounded memory.
  const bigAuthors: string = 'a'.repeat(800_000);
  const bigRows: readonly FixtureRow[] = Array.from({ length: 350 }, (_, i): FixtureRow => {
    return {
      link: `/m/big-${String(i)}`,
      title: `Big Title ${String(i)} needle`,
      authors: bigAuthors,
      genres: 'action',
      status: 'Ongoing',
      summary: 'large catalog story',
      numchapter: i,
      jdn: 2460000 + i,
    };
  });
  createCatalogDb(path.join(dataDir, 'catalogs', `${fixtureId('oom-big-catalog')}.db`), bigRows);
  // Three ordinary catalogs: the union is genuinely MULTI-catalog (the
  // incident union ran over 4 installed sites) and the merge/facet
  // paths see real rows from every lane.
  for (let c = 0; c < 3; c += 1) {
    const rows: readonly FixtureRow[] = Array.from({ length: 30 }, (_, i): FixtureRow => {
      return {
        link: `/m/small-${String(c)}-${String(i)}`,
        title: `Small ${String(c)} Title ${String(i)} needle`,
        authors: `Author ${String(c)}-${String(i)}`,
        genres: 'action',
        status: 'Ongoing',
        summary: 'small catalog story',
        numchapter: i,
        jdn: 2460000 + i,
      };
    });
    createCatalogDb(path.join(dataDir, 'catalogs', `${fixtureId(`oom-small-catalog-${String(c)}`)}.db`), rows);
  }
}, 120_000);

afterAll((): void => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('union search heap bound (v0.4.1 OOM regression)', () => {
  it(
    'survives a 256 MB old-space cap over the seeded multi-catalog fixture',
    async (): Promise<void> => {
      const outcome: ChildOutcome = await runSearchChild(dataDir);

      // The whole point: exit 0, no V8 fatal, no abort. A reintroduced
      // unbounded materialization fails HERE with code 134 + the heap
      // trace in stderr (deterministic: the fixture's row text alone
      // exceeds the cap, so a full `.all()` cannot fit).
      expect(
        outcome.code,
        `child must exit 0 under the ${String(HEAP_CAP_MB)} MB cap (V8 fatal tail: ${outcome.stderr.split('\n').slice(-8).join(' | ')})`,
      ).toBe(0);
      expect(outcome.signal).toBeNull();
      expect(
        outcome.stderr.includes('FATAL ERROR'),
        'child hit a V8 heap fatal — the allocation regression is back',
      ).toBe(false);

      // Cap sanity: the child must actually HAVE run under a low heap
      // limit (an uncapped child — e.g. a wrapper dropping the flag —
      // would pass vacuously; ~2 GiB default fails this guard).
      const heapLine = outcome.stdout
        .split('\n')
        .find((line): boolean => line.startsWith('CHILD-HEAP '));
      expect(heapLine).toBeDefined();
      const heapLimitBytes: number = Number.parseInt((heapLine ?? '').split(' ')[2] ?? '', 10);
      expect(Number.isFinite(heapLimitBytes)).toBe(true);
      expect(heapLimitBytes).toBeGreaterThan(0);
      expect(heapLimitBytes).toBeLessThan(HEAP_LIMIT_ASSERT_MAX_BYTES);

      // The search must have actually RUN: full page, every seeded
      // catalog answered (the big catalog's lazy sidecar build is the
      // exact allocation path the incident hit).
      const resultLine = outcome.stdout.split('\n').find((line): boolean => line.startsWith('RESULT '));
      expect(resultLine).toBeDefined();
      const result = JSON.parse((resultLine ?? 'RESULT {}').slice('RESULT '.length)) as {
        entries: number;
        facets: string[];
        warnings: string[];
      };
      expect(result.entries).toBe(5);
      expect(result.facets).toHaveLength(4);
      expect(result.warnings).toEqual([]);
    },
    180_000,
  );
});

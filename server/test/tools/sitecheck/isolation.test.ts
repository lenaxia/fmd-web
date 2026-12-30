import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseListingLine, runListingChild, sweepSites, type AttemptResult, type Listing, type SiteProbe, type SiteRow, type SweepResult } from '../../../tools/sitecheck/run.js';
import { LISTING_LINE_PREFIX } from '../../../tools/sitecheck/list-child.js';

/**
 * Story 70: the weekly site-liveness run (52327837500, 2026-12-28) died
 * with "FATAL ERROR: ... JavaScript heap out of memory" (exit 134). The
 * last site logged at 16:39:13; nothing else was logged for 33 min while
 * the heap grew to 3982 MB. The one synchronous step in the harness is
 * the directory sample (a Lua GetNameAndLink call on the main thread),
 * and nothing could time it out or stop it. Each site's listing now runs
 * in its own process under a deadline and a heap cap, each site has a
 * time budget, and the harness sets the story-40 V8 flag (it never
 * imported runtime/v8-flags.ts).
 */

const LINE = (v: unknown): string => `${LISTING_LINE_PREFIX}${JSON.stringify(v)}`;

describe('sitecheck parseListingLine', () => {
  it('reads the LAST result line, after any amount of engine log output', () => {
    const out = `noise\n${LINE({ error: 'old' })}\nmore noise\n${LINE({ names: ['A'], links: ['/a'] })}\n`;
    expect(parseListingLine(out)).toEqual({ names: ['A'], links: ['/a'] });
  });

  it('an error listing round-trips', () => {
    expect(parseListingLine(`${LINE({ error: 'GetNameAndLink failed' })}\n`)).toEqual({ error: 'GetNameAndLink failed' });
  });

  it('no line, a truncated line or a wrong shape is no listing', () => {
    expect(parseListingLine('just logs\n')).toBeUndefined();
    expect(parseListingLine(`${LISTING_LINE_PREFIX}{"names":["A"],"li`)).toBeUndefined();
    expect(parseListingLine(LINE({ names: 'A' }))).toBeUndefined();
    expect(parseListingLine(LINE(null))).toBeUndefined();
  });
});

describe('sitecheck runListingChild (a listing cannot take the harness down)', () => {
  const script = (code: string): string[] => ['-e', code];

  it('a well-behaved child returns its listing', async () => {
    const r = await runListingChild(
      script(`console.log('engine log'); console.log(${JSON.stringify(LINE({ names: ['S'], links: ['/s'] }))});`),
      { timeoutMs: 20_000 },
    );
    expect(r).toEqual({ names: ['S'], links: ['/s'] });
  }, 30_000);

  it('a child stuck in a synchronous loop is killed at the deadline and reported', async () => {
    const t0 = Date.now();
    const r = await runListingChild(script('for (;;) {}'), { timeoutMs: 1_500 });
    expect(r).toEqual({ error: 'listing timed out after 2s (child killed)' });
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it('a child whose heap blows up dies alone, with the cause named (the 12-28 crash)', async () => {
    const r = await runListingChild(
      ['--max-old-space-size=64', ...script('const a = []; for (;;) a.push(new Array(1e7).fill(a.length));')],
      { timeoutMs: 60_000 },
    );
    expect('error' in r && r.error).toMatch(/^listing child died: (signal SIGABRT|exit code 134) \(heap out of memory\)$/);
  }, 90_000);

  it('a child that exits without a result line is a named failure, not a throw', async () => {
    const r = await runListingChild(script('process.exit(3)'), { timeoutMs: 20_000 });
    expect(r).toEqual({ error: 'listing child died: exit code 3' });
  }, 30_000);
});

function site(name: string): SiteRow {
  return { id: `id-${name}`, name, file: `${name}.lua`, enabled: true, knownBroken: [] };
}

describe('sitecheck sweepSites (bounded per site, checkpointed)', () => {
  it('no new series attempt starts once the site has used its budget', async () => {
    let t = 0;
    const attempted: string[] = [];
    const probe: SiteProbe = {
      list: async (): Promise<Listing> => ({ names: ['s1', 's2', 's3'], links: ['/1', '/2', '/3'] }),
      attempt: async (s, link): Promise<AttemptResult> => {
        attempted.push(`${s.name}${link}`);
        t += 7 * 60_000;
        return { ok: false, error: 'chapter timeout' };
      },
    };
    const r = await sweepSites([site('Slow'), site('Next')], probe, {
      entries: {},
      now: '2026-12-30T00:00:00.000Z',
      tries: 3,
      budgetMs: 60 * 60_000,
      siteBudgetMs: 10 * 60_000,
      rng: (): number => 0,
      log: (): void => undefined,
      clock: (): number => t,
    });
    // 7 min used after the first try (under 10): one more; 14 min: stop.
    expect(attempted).toEqual(['Slow/1', 'Slow/2', 'Next/1', 'Next/2']);
    expect(r.reportSites[0]).toEqual({ site: 'Slow', outcome: 'warn', attempts: 2, error: 'chapter timeout' });
    expect(r.warned).toBe(2);
  });

  it('reports progress after every site (skips included), so a crash loses no finished site', async () => {
    const seen: SweepResult[] = [];
    const probe: SiteProbe = {
      list: async (s): Promise<Listing> => (s.name === 'Skip' ? { error: 'listing timed out after 120s (child killed)' } : { names: ['a'], links: ['/a'] }),
      attempt: async (): Promise<AttemptResult> => ({ ok: true }),
    };
    await sweepSites([site('A'), site('Skip'), site('B')], probe, {
      entries: {},
      now: '2026-12-30T00:00:00.000Z',
      tries: 3,
      budgetMs: 60_000,
      rng: (): number => 0,
      log: (): void => undefined,
      onProgress: (p): void => {
        seen.push(p);
      },
    });
    expect(seen.map((p) => p.reportSites.map((x) => `${x.site}:${x.outcome}`))).toEqual([
      ['A:ok'],
      ['A:ok', 'Skip:skipped'],
      ['A:ok', 'Skip:skipped', 'B:ok'],
    ]);
    expect(Object.keys(seen[1]?.entries ?? {})).toEqual(['id-A', 'id-Skip']);
  });
});

// The probe from server/test/runtime/v8-flags.test.ts: V8 reports how many
// wasm→JS import wrappers are still generic after 5000 calls (budget 1000
// by default): 1 = tier-up off (the story-40 flag is set), 0 = tiered up.
const BYTES = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 8, 2, 0x60, 0, 0, 0x60, 1, 0x7f, 0, 2, 7, 1, 1, 0x65, 1, 0x66, 0, 0,
  3, 2, 1, 1, 7, 7, 1, 3, 0x72, 0x75, 0x6e, 0, 1, 0x0a, 0x12, 1, 0x10, 0, 3, 0x40, 0x10, 0, 0x20, 0, 0x41, 1, 0x6b, 0x22, 0, 0x0d, 0, 0x0b, 0x0b];

function probeAfterImport(modulePath: string | undefined): Promise<{ count: string; out: string }> {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const code = [
    modulePath === undefined ? '' : `await import(${JSON.stringify(pathToFileURL(modulePath).href)});`,
    `const i = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(${JSON.stringify(BYTES)})), { e: { f: () => {} } });`,
    'i.exports.run(5000);',
    'console.log("V8PROBE " + eval("%CountUnoptimizedWasmToJSWrapper(i)"));',
    'process.exit(0);',
  ].join('\n');
  return new Promise((resolve, reject): void => {
    const child = spawn(process.execPath, ['--allow-natives-syntax', '--import', tsx, '--input-type=module', '-e', code], {
      env: { ...process.env, FMD_BOOTSTRAP_DISABLE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c: Buffer): void => { out += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer): void => { out += c.toString('utf8'); });
    const timer = setTimeout((): void => { child.kill('SIGKILL'); }, 60_000);
    child.on('error', reject);
    child.on('close', (): void => {
      clearTimeout(timer);
      const line = out.split('\n').find((l) => l.startsWith('V8PROBE '));
      resolve({ count: line?.slice('V8PROBE '.length) ?? 'none', out });
    });
  });
}

describe('sitecheck processes run with the story-40 V8 mitigation (nodejs/node#67556)', () => {
  const tools = path.resolve(import.meta.dirname, '../../../tools/sitecheck');

  it('control: without the harness, the probe sees tier-up', async () => {
    const { count, out } = await probeAfterImport(undefined);
    expect(count, out).toBe('0');
  }, 90_000);

  it('the harness (run.ts) sets the flag as soon as it is loaded', async () => {
    const { count, out } = await probeAfterImport(path.join(tools, 'run.ts'));
    expect(count, out).toBe('1');
  }, 90_000);

  it('the listing child (list-child.ts) sets it too', async () => {
    const { count, out } = await probeAfterImport(path.join(tools, 'list-child.ts'));
    expect(count, out).toBe('1');
  }, 90_000);
});

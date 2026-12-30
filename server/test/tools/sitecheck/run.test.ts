import { describe, expect, it } from 'vitest';
import {
  apiErrorOf,
  sweepSites,
  type AttemptResult,
  type Listing,
  type SiteProbe,
  type SiteRow,
} from '../../../tools/sitecheck/run.js';
import type { LivenessEntry } from '../../../tools/sitecheck/state.js';

const NOW = '2026-12-27T00:00:00.000Z';

function site(name: string): SiteRow {
  return { id: `id-${name}`, name, file: `${name}.lua`, enabled: true, knownBroken: [] };
}

function sweepOpts(over: { entries?: Record<string, LivenessEntry>; budgetMs?: number; clock?: () => number } = {}) {
  const logs: string[] = [];
  return {
    logs,
    opts: {
      entries: over.entries ?? {},
      now: NOW,
      tries: 3,
      budgetMs: over.budgetMs ?? 60_000,
      rng: (): number => 0,
      log: (m: string): void => {
        logs.push(m);
      },
      ...(over.clock !== undefined ? { clock: over.clock } : {}),
    },
  };
}

describe('sitecheck apiErrorOf (the API error envelope)', () => {
  it('reads { error: { code, message } } as "code: message"', () => {
    expect(apiErrorOf({ error: { code: 'upstream_error', message: 'HTTP 503 from host' } })).toBe(
      'upstream_error: HTTP 503 from host',
    );
  });

  it('success bodies (no error key) are undefined — incl. an empty chapter list', () => {
    expect(apiErrorOf({ chapterLinks: [], chapterNames: [] })).toBeUndefined();
    expect(apiErrorOf({ job: { id: 'j1' } })).toBeUndefined();
  });

  it('non-objects and non-object error values are undefined', () => {
    expect(apiErrorOf(null)).toBeUndefined();
    expect(apiErrorOf(undefined)).toBeUndefined();
    expect(apiErrorOf('error')).toBeUndefined();
    expect(apiErrorOf(42)).toBeUndefined();
    expect(apiErrorOf({ error: null })).toBeUndefined();
    expect(apiErrorOf({ error: 'flat string' })).toBeUndefined();
  });

  it('missing/mistyped code or message degrade, never throw', () => {
    expect(apiErrorOf({ error: {} })).toBe('error: ');
    expect(apiErrorOf({ error: { code: 7, message: 'boom' } })).toBe('error: boom');
    expect(apiErrorOf({ error: { code: 'bad_request' } })).toBe('bad_request: ');
  });

  it('is capped at 160 chars', () => {
    const r = apiErrorOf({ error: { code: 'x', message: 'm'.repeat(500) } });
    expect(r).toHaveLength(160);
  });
});

describe('sitecheck sweepSites (per-site isolation)', () => {
  const okListing: Listing = { names: ['Series A'], links: ['/manga/a'] };

  it('a module without GetNameAndLink and a listing that THROWS are per-site skips; later sites still run', async () => {
    const order: string[] = [];
    const probe: SiteProbe = {
      list: async (s): Promise<Listing> => {
        order.push(`list:${s.name}`);
        if (s.name === '8Muses') return { error: 'no GetNameAndLink handler (module has no directory listing)' };
        if (s.name === 'Thrower') throw new Error('event not bound: GetNameAndLink (module x does not bind a handler)');
        return okListing;
      },
      attempt: async (s): Promise<AttemptResult> => {
        order.push(`attempt:${s.name}`);
        return { ok: true };
      },
    };
    const { logs, opts } = sweepOpts();
    const r = await sweepSites([site('8Muses'), site('Thrower'), site('FanFox')], probe, opts);

    expect(order).toEqual(['list:8Muses', 'list:Thrower', 'list:FanFox', 'attempt:FanFox']);
    expect(r.skipped).toBe(2);
    expect(r.tried).toBe(1);
    expect(r.ok).toBe(1);
    expect(r.reportSites).toEqual([
      { site: '8Muses', outcome: 'skipped', attempts: 0, error: 'no GetNameAndLink handler (module has no directory listing)' },
      {
        site: 'Thrower',
        outcome: 'skipped',
        attempts: 0,
        error: 'listing threw: event not bound: GetNameAndLink (module x does not bind a handler)',
      },
      { site: 'FanFox', outcome: 'ok', attempts: 1, series: 'Series A' },
    ]);
    expect(r.entries['id-8Muses']?.lastOutcome).toBe('skipped');
    expect(r.entries['id-Thrower']?.lastOutcome).toBe('skipped');
    expect(r.entries['id-FanFox']?.status).toBe('ok');
    expect(logs.some((l) => l.startsWith('Thrower: skipped (listing threw:'))).toBe(true);
  });

  it('a non-Error throw (string) is isolated too', async () => {
    const probe: SiteProbe = {
      list: async (s): Promise<Listing> => {
        if (s.name === 'A') throw 'lua: attempt to index a nil value';
        return okListing;
      },
      attempt: async (): Promise<AttemptResult> => ({ ok: true }),
    };
    const r = await sweepSites([site('A'), site('B')], probe, sweepOpts().opts);
    expect(r.reportSites.map((x) => [x.site, x.outcome])).toEqual([
      ['A', 'skipped'],
      ['B', 'ok'],
    ]);
    expect(r.reportSites[0]?.error).toBe('listing threw: lua: attempt to index a nil value');
  });

  it('a skip never moves the warn counters (an existing warn streak is kept)', async () => {
    const prior: LivenessEntry = {
      status: 'warn',
      consecutiveWarnings: 2,
      lastChecked: '2026-12-20T00:00:00.000Z',
      lastOutcome: 'warn',
      lastError: 'old',
      successfulSeries: '',
      attempts: 3,
    };
    const probe: SiteProbe = {
      list: async (): Promise<Listing> => {
        throw new Error('boom');
      },
      attempt: async (): Promise<AttemptResult> => ({ ok: true }),
    };
    const r = await sweepSites([site('A')], probe, sweepOpts({ entries: { 'id-A': prior } }).opts);
    expect(r.entries['id-A']).toMatchObject({ status: 'warn', consecutiveWarnings: 2, lastOutcome: 'skipped', lastChecked: NOW });
    expect(r.warned).toBe(0);
    expect(r.failed).toBe(0);
  });

  it('an attempt that THROWS is a failed attempt; the site warns and the next site still runs', async () => {
    const probe: SiteProbe = {
      list: async (): Promise<Listing> => ({ names: ['s1', 's2', 's3'], links: ['/1', '/2', '/3'] }),
      attempt: async (s): Promise<AttemptResult> => {
        if (s.name === 'A') throw new Error('fetch failed');
        return { ok: true };
      },
    };
    const r = await sweepSites([site('A'), site('B')], probe, sweepOpts().opts);
    expect(r.reportSites[0]).toEqual({ site: 'A', outcome: 'warn', attempts: 3, error: 'fetch failed' });
    expect(r.reportSites[1]).toMatchObject({ site: 'B', outcome: 'ok' });
    expect(r.warned).toBe(1);
    expect(r.ok).toBe(1);
  });

  it('story 73: every attempt blocked by an anti-bot challenge is a BLOCKED week — reported, never a warn', async () => {
    const prior: LivenessEntry = {
      status: 'warn',
      consecutiveWarnings: 2,
      lastChecked: '2026-12-20T00:00:00.000Z',
      lastOutcome: 'warn',
      lastError: 'old',
      successfulSeries: '',
      attempts: 3,
    };
    const probe: SiteProbe = {
      list: async (): Promise<Listing> => ({ names: ['s1', 's2', 's3'], links: ['/1', '/2', '/3'] }),
      attempt: async (s): Promise<AttemptResult> =>
        s.name === 'Mixed'
          ? { ok: false, error: 'GetPageNumber failed: HTTP 404' }
          : { ok: false, error: 'GetPageNumber failed: HTTP 403: Forbidden', blocked: true },
    };
    const { logs, opts } = sweepOpts({ entries: { 'id-Kakalot': prior } });
    const r = await sweepSites([site('Kakalot'), site('Nato'), site('Mixed')], probe, opts);
    expect(r.blocked).toBe(2);
    expect(r.warned).toBe(1);
    expect(r.failed).toBe(0);
    expect(r.reportSites[0]).toEqual({
      site: 'Kakalot',
      outcome: 'blocked',
      attempts: 3,
      error: 'GetPageNumber failed: HTTP 403: Forbidden',
    });
    // the streak is kept: a blocked week neither escalates nor resets it
    expect(r.entries['id-Kakalot']).toMatchObject({ status: 'blocked', consecutiveWarnings: 2, lastOutcome: 'blocked' });
    expect(r.entries['id-Nato']).toMatchObject({ status: 'blocked', consecutiveWarnings: 0 });
    expect(r.entries['id-Mixed']).toMatchObject({ status: 'warn', consecutiveWarnings: 1 });
    expect(logs.some((l) => l.startsWith('Kakalot: blocked') && l.includes('not a warn'))).toBe(true);
  });

  it('story 73: one non-anti-bot failure among blocked attempts keeps the week a warn', async () => {
    let n = 0;
    const probe: SiteProbe = {
      list: async (): Promise<Listing> => ({ names: ['s1', 's2', 's3'], links: ['/1', '/2', '/3'] }),
      attempt: async (): Promise<AttemptResult> => {
        n += 1;
        return n === 2 ? { ok: false, error: 'chapter timeout' } : { ok: false, error: 'HTTP 403', blocked: true };
      },
    };
    const r = await sweepSites([site('A')], probe, sweepOpts().opts);
    expect(r.reportSites[0]).toMatchObject({ outcome: 'warn', attempts: 3 });
    expect(r.blocked).toBe(0);
    expect(r.warned).toBe(1);
  });

  it('an empty directory is a skip with its reason', async () => {
    const probe: SiteProbe = {
      list: async (): Promise<Listing> => ({ names: [''], links: [''] }),
      attempt: async (): Promise<AttemptResult> => ({ ok: true }),
    };
    const r = await sweepSites([site('A')], probe, sweepOpts().opts);
    expect(r.reportSites).toEqual([{ site: 'A', outcome: 'skipped', attempts: 0, error: 'empty directory' }]);
  });

  it('sites past the budget are not-run (never listed)', async () => {
    let t = 0;
    const listed: string[] = [];
    const probe: SiteProbe = {
      list: async (s): Promise<Listing> => {
        listed.push(s.name);
        t += 10_000;
        return okListing;
      },
      attempt: async (): Promise<AttemptResult> => ({ ok: true }),
    };
    const r = await sweepSites([site('A'), site('B')], probe, sweepOpts({ budgetMs: 5_000, clock: () => t }).opts);
    expect(listed).toEqual(['A']);
    expect(r.notRun).toBe(1);
    expect(r.reportSites[1]).toEqual({ site: 'B', outcome: 'not-run', attempts: 0 });
  });
});

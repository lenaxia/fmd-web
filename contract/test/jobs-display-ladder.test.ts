import { describe, expect, it } from 'vitest';
import {
  compareJobDisplayKeys,
  compareJobsByDisplayLadder,
  jobDisplayKey,
  jobDisplayTimestampMs,
  jobDisplayTier,
  type JobDisplayRankInput,
} from '../schemas.js';

/**
 * The v0.4.3 downloads-queue display ladder — ONE definition in this
 * package, mirrored by the server's two `list()` implementations and
 * the SPA's render. These units pin the tier mapping, the
 * newest-first-within-tier key, and the total order (no tie is ever
 * left to map insertion order).
 */

function row(overrides: Partial<JobDisplayRankInput>): JobDisplayRankInput {
  return {
    state: 'queued',
    id: '1',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('jobDisplayTier (the ladder: running > failed > paused > waiting > history)', (): void => {
  it('maps every wire state onto its tier', (): void => {
    expect(jobDisplayTier(row({ state: 'running' }))).toBe(0);
    expect(jobDisplayTier(row({ state: 'failed' }))).toBe(1);
    // paused is a HOLD on a queued row (cbAddAsStopped parity), not a state.
    expect(jobDisplayTier(row({ state: 'queued', paused: true }))).toBe(2);
    expect(jobDisplayTier(row({ state: 'queued' }))).toBe(3);
    expect(jobDisplayTier(row({ state: 'retry' }))).toBe(3);
    expect(jobDisplayTier(row({ state: 'done' }))).toBe(4);
    expect(jobDisplayTier(row({ state: 'cancelled' }))).toBe(4);
  });

  it('treats an explicit undefined hold as unheld', (): void => {
    expect(jobDisplayTier(row({ state: 'queued', paused: undefined }))).toBe(3);
  });
});

describe('jobDisplayTimestampMs (newest-first key: updatedAt, createdAt fallback)', (): void => {
  it('reads updatedAt; falls back to createdAt when unparseable, then 0', (): void => {
    expect(jobDisplayTimestampMs(row({ updatedAt: '2026-12-02T03:04:05.000Z' }))).toBe(
      Date.parse('2026-12-02T03:04:05.000Z'),
    );
    expect(
      jobDisplayTimestampMs(row({ updatedAt: 'garbage', createdAt: '2026-12-02T03:04:05.000Z' })),
    ).toBe(Date.parse('2026-12-02T03:04:05.000Z'));
    expect(jobDisplayTimestampMs(row({ updatedAt: 'garbage', createdAt: 'also garbage' }))).toBe(0);
  });

  it('accepts epoch-ms numbers (the SQLite lane rows) alongside ISO strings', (): void => {
    expect(jobDisplayTimestampMs(row({ updatedAt: 1_000 }))).toBe(1_000);
  });
});

describe('compareJobsByDisplayLadder (total order, deterministic)', (): void => {
  const running = row({ id: '9', state: 'running', updatedAt: '2026-12-01T00:00:00.000Z' });
  const failed = row({ id: '8', state: 'failed', updatedAt: '2026-12-01T00:00:00.000Z' });
  const held = row({ id: '7', state: 'queued', paused: true, updatedAt: '2026-12-01T00:00:00.000Z' });
  const queued = row({ id: '6', state: 'queued', updatedAt: '2026-12-01T00:00:00.000Z' });
  const done = row({ id: '5', state: 'done', updatedAt: '2026-12-01T00:00:00.000Z' });

  it('orders the tiers: running < failed < held < queued < terminal', (): void => {
    expect([done, queued, held, failed, running].sort(compareJobsByDisplayLadder)).toEqual([
      running,
      failed,
      held,
      queued,
      done,
    ]);
  });

  it('within a tier: newest transition first; equal timestamps break by id (desc)', (): void => {
    const older = row({ id: '1', state: 'running', updatedAt: '2026-12-01T00:00:01.000Z' });
    const newer = row({ id: '2', state: 'running', updatedAt: '2026-12-01T00:00:02.000Z' });
    const tieLow = row({ id: '3', state: 'running', updatedAt: '2026-12-01T00:00:02.000Z' });
    const tieHigh = row({ id: '4', state: 'running', updatedAt: '2026-12-01T00:00:02.000Z' });
    expect([older, tieLow, newer, tieHigh].sort(compareJobsByDisplayLadder)).toEqual([
      tieHigh,
      tieLow,
      newer,
      older,
    ]);
  });

  it('is a strict total order: comparator is antisymmetric and never 0 for distinct rows', (): void => {
    const rows = [running, failed, held, queued, done, row({ id: '99' })];
    for (const a of rows) {
      for (const b of rows) {
        const forward = compareJobsByDisplayLadder(a, b);
        const backward = compareJobsByDisplayLadder(b, a);
        // Antisymmetric — with the 0===0 diagonal written out to dodge
        // the -0 sign trap (Math.sign(0) === 0, -0 !== 0 under is).
        expect(forward === 0 ? backward === 0 : Math.sign(forward) === -Math.sign(backward)).toBe(
          true,
        );
        if (a !== b) {
          expect(forward).not.toBe(0);
        } else {
          expect(forward).toBe(0);
        }
      }
    }
  });

  it('sorts a seeded mixed-state queue identically regardless of input order', (): void => {
    const seeded = [
      row({ id: '1', state: 'done', updatedAt: '2026-12-01T10:00:00.000Z' }),
      row({ id: '2', state: 'running', updatedAt: '2026-12-01T09:00:00.000Z' }),
      row({ id: '3', state: 'failed', updatedAt: '2026-12-01T11:00:00.000Z' }),
      row({ id: '4', state: 'queued', paused: true, updatedAt: '2026-12-01T08:00:00.000Z' }),
      row({ id: '5', state: 'queued', updatedAt: '2026-12-01T12:00:00.000Z' }),
      row({ id: '6', state: 'running', updatedAt: '2026-12-01T13:00:00.000Z' }),
      row({ id: '7', state: 'done', updatedAt: '2026-12-01T14:00:00.000Z' }),
    ];
    const expected = ['6', '2', '3', '4', '5', '7', '1'];
    expect([...seeded].sort(compareJobsByDisplayLadder).map((job) => job.id)).toEqual(expected);
    expect([...seeded].reverse().sort(compareJobsByDisplayLadder).map((job) => job.id)).toEqual(expected);
  });

  it('compares keys through compareJobDisplayKeys with the same order', (): void => {
    const key = jobDisplayKey(row({ id: '2', state: 'running', updatedAt: '2026-12-01T09:00:00.000Z' }));
    // A running row with an older transition sorts AFTER the key
    // (keyset-cursor semantics: "strictly after the boundary").
    const after = jobDisplayKey(row({ id: '1', state: 'running', updatedAt: '2026-12-01T08:00:00.000Z' }));
    const before = jobDisplayKey(row({ id: '3', state: 'running', updatedAt: '2026-12-01T10:00:00.000Z' }));
    expect(compareJobDisplayKeys(after, key)).toBeGreaterThan(0);
    expect(compareJobDisplayKeys(before, key)).toBeLessThan(0);
    expect(compareJobDisplayKeys(key, jobDisplayKey(row({ id: '2', state: 'running', updatedAt: '2026-12-01T09:00:00.000Z' })))).toBe(0);
  });
});

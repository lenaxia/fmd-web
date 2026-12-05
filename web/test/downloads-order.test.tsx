// @vitest-environment jsdom
/**
 * Downloads queue display order (v0.4.3 owner pain: the list rendered
 * in raw creation order — a running download buried under newer rows as
 * the queue grew). Pins the full state-priority ladder over a seeded
 * mixed-state queue (running > failed > paused > queued/retry >
 * terminal; newest-transition-first within tiers; id as the final
 * tiebreak) AND the live re-sort: a WS state flip moves the row without
 * any refetch.
 */
import { describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import { DownloadsPage } from '../src/pages/DownloadsPage';
import { dedupeJobsById, sortJobsForDisplay } from '../src/state/jobs-order';
import type { JobT } from '../src/api/hooks';
import type { WsLike } from '../src/state/ws-backfill';
import { autoCleanup, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { jobFixture } from './fixtures';

autoCleanup();

/** The REST list route (page 1, no filters) — raw creation-order body. */
function jobsRoute(jobs: readonly JobT[]): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/jobs' && url.searchParams.get('states') === null,
    respond: (): { body: object } => ({ body: { jobs: [...jobs] } }),
  };
}

/** R5 arrival: the app-level activity query (nav badge source). */
function activityRoute(): MockRoute {
  return {
    method: 'GET',
    match: (url): boolean => url.pathname === '/api/jobs' && url.searchParams.get('states') === 'queued,running',
    respond: (): { body: object } => ({ body: { jobs: [] } }),
  };
}

/** Rendered row order, top to bottom, as data-job-id values. */
function renderedJobOrder(): string[] {
  const list = screen.getByRole('list', { name: 'Download jobs' });
  return within(list)
    .getAllByRole('listitem')
    .map((li): string => (li as HTMLElement).dataset.jobId ?? '');
}

/**
 * A live WS frame for one job (the hub's `event` message: a full job
 * snapshot — the same shape parseServerMessage accepts).
 */
function eventFrame(id: string, job: JobT): string {
  return JSON.stringify({ type: 'event', id, job });
}

describe('sortJobsForDisplay / dedupeJobsById (the client mirror of the ladder)', (): void => {
  it('sorts by the ladder without mutating the input; equal keys break by id desc', (): void => {
    const seed: JobT[] = [
      jobFixture('5', { state: 'done', updatedAt: '2026-12-01T14:00:00Z' }),
      jobFixture('8', { state: 'done', updatedAt: '2026-12-01T13:00:00Z' }),
      jobFixture('6', { state: 'retry', updatedAt: '2026-12-01T09:00:00Z' }),
      jobFixture('4', { state: 'queued', updatedAt: '2026-12-01T12:00:00Z' }),
      jobFixture('3', { state: 'queued', paused: true, updatedAt: '2026-12-01T08:00:00Z' }),
      jobFixture('2', { state: 'failed', updatedAt: '2026-12-01T11:00:00Z' }),
      jobFixture('7', { state: 'running', updatedAt: '2026-12-01T05:00:00Z' }),
      jobFixture('1', { state: 'running', updatedAt: '2026-12-01T05:00:00Z' }),
    ];
    const input = [...seed];
    const ordered = sortJobsForDisplay(seed);
    expect(ordered.map((job): string => job.id)).toEqual(['7', '1', '2', '3', '4', '6', '5', '8']);
    // Deterministic AND side-effect free: the input array keeps its
    // seeded order (no in-place sort, no tie left to map order).
    expect(seed).toEqual(input);
    expect(seed.map((job): string => job.id)).toEqual(['5', '8', '6', '4', '3', '2', '7', '1']);
  });

  it('dedupes by id, keeping the first occurrence (WS prepend hits every page)', (): void => {
    const a = jobFixture('1');
    const b = jobFixture('2');
    expect(dedupeJobsById([a, b, a, b, b]).map((job): string => job.id)).toEqual(['1', '2']);
  });
});

describe('DownloadsPage display order (v0.4.3 state-priority ladder)', (): void => {
  /** The raw creation-order page: the RUNNING row (id 1) renders LAST. */
  const RAW_ORDER: JobT[] = [
    jobFixture('8', { state: 'done', updatedAt: '2026-12-01T13:00:00Z' }),
    jobFixture('7', { state: 'running', updatedAt: '2026-12-01T05:00:00Z' }),
    jobFixture('6', { state: 'retry', updatedAt: '2026-12-01T09:00:00Z' }),
    jobFixture('5', { state: 'done', updatedAt: '2026-12-01T14:00:00Z' }),
    jobFixture('4', { state: 'queued', updatedAt: '2026-12-01T12:00:00Z' }),
    jobFixture('3', { state: 'queued', paused: true, updatedAt: '2026-12-01T08:00:00Z' }),
    jobFixture('2', { state: 'failed', updatedAt: '2026-12-01T11:00:00Z' }),
    jobFixture('1', { state: 'running', updatedAt: '2026-12-01T05:00:00Z' }),
  ];

  it('renders the seeded mixed-state queue by the ladder (running first, ties broken)', async (): Promise<void> => {
    const { fetch } = mockFetch([activityRoute(), jobsRoute(RAW_ORDER)]);
    renderWithProviders(<DownloadsPage />, { fetch });

    // All fixtures share the title; waiting on the plural form settles
    // the render (8 rows) before the order assertion.
    expect(await screen.findAllByText('Fixture Manga · Chapter 1')).toHaveLength(8);
    // running ('7' + '1' — equal updatedAt, id desc) > failed ('2') >
    // paused/held ('3') > queued ('4') then retry ('6') > done ('5'
    // newest finish, then '8').
    expect(renderedJobOrder()).toEqual(['7', '1', '2', '3', '4', '6', '5', '8']);
  });

  it('re-sorts LIVE when a WS state flip lands: the running job finishing drops down', async (): Promise<void> => {
    class ControlledSocket implements WsLike {
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      send(): void {}
      close(): void {}
      static instances: ControlledSocket[] = [];
      constructor() {
        ControlledSocket.instances.push(this);
      }
    }
    vi.stubGlobal('WebSocket', ControlledSocket);
    try {
      const { fetch, requests } = mockFetch([activityRoute(), jobsRoute(RAW_ORDER)]);
      renderWithProviders(<DownloadsPage />, { fetch });

      expect(await screen.findAllByText('Fixture Manga · Chapter 1')).toHaveLength(8);
      expect(renderedJobOrder()).toEqual(['7', '1', '2', '3', '4', '6', '5', '8']);

      // Open the socket (the feed's connect handshake) and count the
      // REST list calls BEFORE the event — the flip must re-sort the
      // rendered rows from the CACHE PATCH alone, never a refetch.
      const socket = ControlledSocket.instances[0];
      expect(socket).toBeDefined();
      act((): void => {
        socket?.onopen?.();
      });
      const listCallsBefore = requests.filter(
        (r): boolean => r.path.startsWith('/api/jobs') && !r.path.includes('states=queued'),
      ).length;

      // The live flip: running job '7' finishes (done, newest finish
      // stamp) — it must drop below everything still moving.
      act((): void => {
        socket?.onmessage?.({
          data: eventFrame('evt-41', {
            ...RAW_ORDER[1]!,
            state: 'done',
            updatedAt: '2026-12-01T15:00:00Z',
          }),
        });
      });

      // '1' (still running) is now alone at the top; '7' fell into the
      // terminal tier, newest finish first.
      expect(renderedJobOrder()).toEqual(['1', '2', '3', '4', '6', '7', '5', '8']);

      // And a second flip — the queued row '4' starts running — lifts it
      // to the top tier without any refetch.
      act((): void => {
        socket?.onmessage?.({
          data: eventFrame('evt-42', {
            ...RAW_ORDER[4]!,
            state: 'running',
            updatedAt: '2026-12-01T16:00:00Z',
          }),
        });
      });
      expect(renderedJobOrder()).toEqual(['4', '1', '2', '3', '6', '7', '5', '8']);

      const listCallsAfter = requests.filter(
        (r): boolean => r.path.startsWith('/api/jobs') && !r.path.includes('states=queued'),
      ).length;
      expect(listCallsAfter).toBe(listCallsBefore);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

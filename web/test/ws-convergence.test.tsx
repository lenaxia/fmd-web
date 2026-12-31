// @vitest-environment jsdom
/**
 * TLA+ WsBackfill model (tla/WsBackfill) — the client-side counterexamples,
 * flipped to the fixed behavior (moved from server/test/tla-repro/
 * ws-backfill-client.test.ts, which asserted the defects). Everything runs
 * through the REAL app wiring: JobsActivityProvider (the one app-level WS
 * feed + the nav badge query), the Downloads list hook `useJobsList`, the
 * WsBackfillController and a real QueryClient. Only the socket and the
 * HTTP responses are hand-driven.
 *
 * Finding IDs are the README's: F1 (a stale refetch overwrites a newer WS
 * patch), F1b (an event before the first page is lost), F4 (a replayed
 * tail rewinds a displayed row), F5 (replays tagged live → false toasts),
 * F2 (the controller's cursor/epoch pairing), F6 (a failed resync
 * refetch is retried), F8 (a delete elsewhere leaves no ghost row).
 */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { createApiClient } from '../src/api/client';
import { ApiClientProvider } from '../src/api/context';
import { EMPTY_JOBS_FILTERS, useJobsList, type JobT } from '../src/api/hooks';
import { JobsActivityProvider, useJobsActivity } from '../src/state/jobs-activity';
import { RESYNC_RETRY_BASE_MS } from '../src/state/use-jobs-feed';
import { WsBackfillController, type WsLike } from '../src/state/ws-backfill';
import { jobFixture } from './fixtures';

vi.mock('sonner', (): { toast: object } => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}));

const T0 = '2026-12-01T00:00:00.000Z';

function jobA(state: JobT['state'], updatedAt: string): JobT {
  return jobFixture('A', { state, createdAt: T0, updatedAt });
}

class MockSocket implements WsLike {
  static all: MockSocket[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly sent: string[] = [];
  constructor() {
    MockSocket.all.push(this);
  }
  static last(): MockSocket {
    const socket = MockSocket.all.at(-1);
    if (socket === undefined) throw new Error('no socket');
    return socket;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
  frame(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

interface Pending {
  readonly url: URL;
  respond(status: number, body: unknown): void;
}

/** Every GET /api/jobs is held until the test answers it. */
function heldFetch(): { fetch: typeof fetch; pending: Pending[] } {
  const pending: Pending[] = [];
  const fetchFn = ((input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return new Promise<Response>((resolve) => {
      pending.push({
        url,
        respond: (status: number, body: unknown): void => {
          resolve(Response.json(body, { status }));
        },
      });
    });
  }) as typeof fetch;
  return { fetch: fetchFn, pending };
}

/** Mount the app shell's feed + badge and the Downloads list query. */
function mountApp(): {
  qc: QueryClient;
  pending: Pending[];
  listState: () => string | undefined;
  activeCount: () => number;
  completionDot: () => boolean;
  resyncCount: () => number;
} {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 } } });
  const { fetch, pending } = heldFetch();
  const client = createApiClient(fetch);
  const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
    <QueryClientProvider client={qc}>
      <ApiClientProvider client={client}>
        <JobsActivityProvider>{children}</JobsActivityProvider>
      </ApiClientProvider>
    </QueryClientProvider>
  );
  const view = renderHook(
    () => ({ list: useJobsList(EMPTY_JOBS_FILTERS), activity: useJobsActivity() }),
    { wrapper },
  );
  return {
    qc,
    pending,
    listState: (): string | undefined =>
      view.result.current.list.data?.pages[0]?.jobs.find((j) => j.id === 'A')?.state,
    activeCount: (): number => view.result.current.activity.activeCount,
    completionDot: (): boolean => view.result.current.activity.completionDot,
    resyncCount: (): number => view.result.current.activity.feed.resyncCount,
  };
}

/**
 * Answer every held request (oldest first) with `jobs`, then wait until
 * every jobs query has settled — the response has really been WRITTEN to
 * the cache (an assertion right after a still-in-flight write would pass
 * vacuously).
 */
async function answerAll(
  app: { readonly pending: Pending[]; readonly qc: QueryClient },
  jobs: readonly JobT[],
  status: number = 200,
): Promise<void> {
  await act(async () => {
    for (const p of app.pending.splice(0)) {
      p.respond(status, status === 200 ? { jobs } : { error: { code: 'unavailable', message: 'down' } });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => expect(app.qc.isFetching({ queryKey: ['jobs'] })).toBe(0));
}

beforeEach((): void => {
  MockSocket.all = [];
  vi.stubGlobal('WebSocket', MockSocket);
  vi.mocked(toast.success).mockClear();
});

afterEach((): void => {
  vi.unstubAllGlobals();
});

describe('WsBackfill F1: a stale refetch never reverts a newer WS patch (list cache AND nav badge)', (): void => {
  it('refetch-vs-patch: the cancelled job stays cancelled in the Downloads list and the badge', async (): Promise<void> => {
    const app = mountApp();
    await waitFor(() => expect(app.pending).toHaveLength(2));
    act(() => {
      MockSocket.last().onopen?.();
    });
    await answerAll(app, [jobA('queued', '2026-12-01T00:00:01.000Z')]);
    await waitFor(() => expect(app.listState()).toBe('queued'));
    expect(app.activeCount()).toBe(1);

    // A job action's onSettled refetches every jobs query; the server
    // serves both GETs while A is still queued …
    act(() => {
      void app.qc.invalidateQueries({ queryKey: ['jobs'] });
    });
    await waitFor(() => expect(app.pending).toHaveLength(2));
    // … A is cancelled; the WS snapshot lands BEFORE the HTTP bodies.
    act(() => {
      MockSocket.last().frame({ type: 'event', id: '1', epoch: 'e1', job: jobA('cancelled', '2026-12-01T00:00:09.000Z') });
    });
    expect(app.listState()).toBe('cancelled');
    expect(app.activeCount()).toBe(0);

    await answerAll(app, [jobA('queued', '2026-12-01T00:00:01.000Z')]);
    expect(app.listState()).toBe('cancelled');
    expect(app.activeCount()).toBe(0);
    // A genuinely newer REST row still wins over the WS one.
    act(() => {
      void app.qc.invalidateQueries({ queryKey: ['jobs'] });
    });
    await waitFor(() => expect(app.pending).toHaveLength(2));
    await answerAll(app, [jobA('running', '2026-12-01T00:00:20.000Z')]);
    expect(app.listState()).toBe('running');
    expect(app.activeCount()).toBe(1);
  });

  it('initial load (F1b): an event that lands before the first page still wins over the older page', async (): Promise<void> => {
    const app = mountApp();
    await waitFor(() => expect(app.pending).toHaveLength(2));
    act(() => {
      MockSocket.last().onopen?.();
      // GET served at t0 (A running); A completes; the live 'done' arrives first.
      MockSocket.last().frame({ type: 'event', id: '7', epoch: 'e1', job: jobA('done', '2026-12-01T00:00:09.000Z') });
    });
    await answerAll(app, [jobA('running', '2026-12-01T00:00:01.000Z')]);
    await waitFor(() => expect(app.listState()).toBe('done'));
    expect(app.activeCount()).toBe(0);
  });

  it('a replayed tail (F4) never rewinds a newer displayed row', async (): Promise<void> => {
    const app = mountApp();
    await waitFor(() => expect(app.pending).toHaveLength(2));
    act(() => {
      MockSocket.last().onopen?.();
    });
    await answerAll(app, [jobA('done', '2026-12-01T00:00:09.000Z')]);
    await waitFor(() => expect(app.listState()).toBe('done'));
    const seen: (string | undefined)[] = [];
    act(() => {
      MockSocket.last().frame({ type: 'resync' });
    });
    await answerAll(app, [jobA('done', '2026-12-01T00:00:09.000Z')]);
    for (const [id, state, at] of [
      ['1', 'queued', '2026-12-01T00:00:01.000Z'],
      ['2', 'running', '2026-12-01T00:00:02.000Z'],
      ['3', 'done', '2026-12-01T00:00:09.000Z'],
    ] as const) {
      act(() => {
        MockSocket.last().frame({ type: 'event', id, epoch: 'e1', replay: true, job: jobA(state, at) });
      });
      seen.push(app.listState());
    }
    expect(seen).toEqual(['done', 'done', 'done']);
  });
});

describe('WsBackfill F5: replayed (backfill) events never fire completion toasts', (): void => {
  it('a replayed done is silent; the same transition seen live toasts once and sets the nav dot', async (): Promise<void> => {
    const app = mountApp();
    await waitFor(() => expect(app.pending).toHaveLength(2));
    act(() => {
      MockSocket.last().onopen?.();
    });
    await answerAll(app, []);
    // The page-load answer: resync + the buffered tail, flagged replay.
    act(() => {
      MockSocket.last().frame({ type: 'resync' });
      MockSocket.last().frame({ type: 'event', id: '4', epoch: 'e1', replay: true, job: jobA('done', '2026-12-01T00:00:04.000Z') });
    });
    await answerAll(app, []);
    expect(toast.success).not.toHaveBeenCalled();
    expect(app.completionDot()).toBe(false);

    // A reconnect backfill (cursor hello) is a replay too.
    act(() => {
      MockSocket.last().onclose?.();
    });
    await waitFor(() => expect(MockSocket.all).toHaveLength(2), { timeout: 3000 });
    act(() => {
      MockSocket.last().onopen?.();
    });
    expect(JSON.parse(MockSocket.last().sent[0] ?? '{}')).toEqual({ type: 'hello', lastEventId: '4', epoch: 'e1' });
    act(() => {
      MockSocket.last().frame({
        type: 'event',
        id: '5',
        epoch: 'e1',
        replay: true,
        job: jobFixture('B', { state: 'done', createdAt: T0, updatedAt: '2026-12-01T00:00:05.000Z' }),
      });
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(app.completionDot()).toBe(false);

    // A live transition still toasts (exactly once) and sets the dot.
    act(() => {
      MockSocket.last().frame({
        type: 'event',
        id: '6',
        epoch: 'e1',
        job: jobFixture('C', { state: 'done', createdAt: T0, updatedAt: '2026-12-01T00:00:06.000Z' }),
      });
    });
    expect(toast.success).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(app.completionDot()).toBe(true));
  });
});

describe('WsBackfill F2 (client half): the cursor travels with its hub epoch', (): void => {
  it('the hello echoes the epoch of the frame that set the cursor; a resync clears both', (): void => {
    const sockets: MockSocket[] = [];
    const controller = new WsBackfillController({
      url: 'ws://test/ws',
      webSocketFactory: (): WsLike => {
        const socket = new MockSocket();
        sockets.push(socket);
        return socket;
      },
      onResync: (): void => {},
      scheduleTimer: (fn): ReturnType<typeof setTimeout> => {
        fn();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      cancelTimer: (): void => {},
    });
    controller.start();
    const hello = (i: number): unknown => JSON.parse(sockets[i]?.sent[0] ?? '{}');
    sockets[0]?.onopen?.();
    expect(hello(0)).toEqual({ type: 'hello' });
    sockets[0]?.frame({ type: 'event', id: '9', epoch: 'epochOne', job: jobA('running', T0) });
    expect(controller.epoch).toBe('epochOne');
    sockets[0]?.onclose?.();
    sockets[1]?.onopen?.();
    expect(hello(1)).toEqual({ type: 'hello', lastEventId: '9', epoch: 'epochOne' });
    // Restarted server: resync, then the new epoch's tail re-seeds the cursor.
    sockets[1]?.frame({ type: 'resync' });
    expect(controller.lastEventId).toBeUndefined();
    expect(controller.epoch).toBeUndefined();
    sockets[1]?.frame({ type: 'event', id: '2', epoch: 'epochTwo', replay: true, job: jobA('done', T0) });
    sockets[1]?.onclose?.();
    sockets[2]?.onopen?.();
    expect(hello(2)).toEqual({ type: 'hello', lastEventId: '2', epoch: 'epochTwo' });
    controller.stop();
  });
});

describe('WsBackfill F6: a failed resync refetch is retried until it loads', (): void => {
  it('a 503 on the resync refetch is retried with backoff and the list converges', async (): Promise<void> => {
    const app = mountApp();
    await waitFor(() => expect(app.pending).toHaveLength(2));
    act(() => {
      MockSocket.last().onopen?.();
    });
    await answerAll(app, [jobA('running', '2026-12-01T00:00:01.000Z')]);
    await waitFor(() => expect(app.listState()).toBe('running'));

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      act(() => {
        MockSocket.last().frame({ type: 'resync' });
      });
      await waitFor(() => expect(app.pending).toHaveLength(2));
      await answerAll(app, [], 503);
      expect(app.listState()).toBe('running'); // stale, errored — not yet recovered
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RESYNC_RETRY_BASE_MS);
      });
      await waitFor(() => expect(app.pending.length).toBeGreaterThan(0));
      await answerAll(app, [jobA('done', '2026-12-01T00:00:09.000Z')]);
      await waitFor(() => expect(app.listState()).toBe('done'));
      expect(app.activeCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WsBackfill F8: a job deleted elsewhere leaves no ghost row', (): void => {
  it('the hub resync refetches; the page omitting the row removes it from the list and the badge, though the WS had seen it', async (): Promise<void> => {
    const app = mountApp();
    await waitFor(() => expect(app.pending).toHaveLength(2));
    act(() => {
      MockSocket.last().onopen?.();
    });
    await answerAll(app, []);
    act(() => {
      MockSocket.last().frame({ type: 'event', id: '1', epoch: 'e1', job: jobA('queued', '2026-12-01T00:00:01.000Z') });
    });
    await waitFor(() => expect(app.listState()).toBe('queued'));
    expect(app.activeCount()).toBe(1);
    // Another tab deletes A: the hub pushes resync (no snapshot exists).
    act(() => {
      MockSocket.last().frame({ type: 'resync' });
    });
    await waitFor(() => expect(app.pending).toHaveLength(2));
    await answerAll(app, []);
    await waitFor(() => expect(app.listState()).toBeUndefined());
    expect(app.activeCount()).toBe(0);
  });
});

// 1.0 battery DSK-14 / MA-13: every fresh Downloads load read "caught up
// after a connection gap" — the hub's page-load resync counted as a gap.
describe('the connection-gap note', (): void => {
  it('the page-load resync is not a gap; a later one is', async (): Promise<void> => {
    const app = mountApp();
    await waitFor(() => expect(app.pending).toHaveLength(2));
    act(() => {
      MockSocket.last().onopen?.();
      MockSocket.last().frame({ type: 'resync' });
      MockSocket.last().frame({ type: 'event', id: '1', epoch: 'e1', replay: true, job: jobA('queued', '2026-12-01T00:00:01.000Z') });
    });
    await answerAll(app, []);
    expect(app.resyncCount()).toBe(0);

    act(() => {
      MockSocket.last().frame({ type: 'resync' });
    });
    await answerAll(app, []);
    expect(app.resyncCount()).toBe(1);
  });
});

/**
 * TLA+ WsBackfill model (tla/WsBackfill) — the hub-side counterexamples,
 * flipped to the fixed behavior (moved from server/test/tla-repro/
 * ws-backfill-hub.test.ts, which asserted the defects). The finding IDs
 * are the README's: F2 (no hub epoch), F3 (a cursor-less hello never
 * resyncs), F7 (a dropped resync re-emitted behind newer events), F8 (a
 * delete/retention prune never reached other clients).
 */
import { describe, expect, it, vi } from 'vitest';
import type { JobT, WsServerMessageT } from '@fmd/contract';
import { WsHub, type HubSocket } from '../../../src/api/ws/hub.js';

function job(id: string, state: JobT['state'], updatedAt: string): JobT {
  return {
    id,
    type: 'download',
    moduleId: 'm',
    payload: {},
    state,
    priority: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt,
  };
}

class FakeSocket implements HubSocket {
  readonly frames: WsServerMessageT[] = [];
  bufferedAmount = 0;
  send(data: string): void {
    this.frames.push(JSON.parse(data) as WsServerMessageT);
  }
  close(): void {}
}

function shape(frames: readonly WsServerMessageT[]): string[] {
  return frames.map((f): string =>
    f.type === 'event' ? `ev${f.id}${f.replay === true ? ':replay' : ''}` : f.type,
  );
}

describe('WsBackfill F2: a cursor from a previous hub epoch always resyncs', (): void => {
  it('server restart: a stale cursor <= the new newest id gets resync (then the new tail), never an exact replay', (): void => {
    // Epoch 1: the client saw ids 1 (A queued) and 2 (B queued).
    const hub1 = new WsHub({ tickIntervalMs: 0 });
    hub1.publish(job('A', 'queued', '2026-12-01T00:00:01.000Z'));
    const last = hub1.publish(job('B', 'queued', '2026-12-01T00:00:02.000Z'));
    expect(last.id).toBe('2');
    expect(last.epoch).toBe(hub1.epoch);
    hub1.close(); // restart

    // Epoch 2 (fresh WsHub, ids restart at 1): both jobs finish before the
    // client's backoff timer fires.
    const hub2 = new WsHub({ tickIntervalMs: 0 });
    expect(hub2.epoch).not.toBe(hub1.epoch);
    hub2.publish(job('A', 'done', '2026-12-01T00:01:00.000Z'));
    hub2.publish(job('B', 'done', '2026-12-01T00:01:01.000Z'));

    const socket = new FakeSocket();
    const sub = hub2.connect(socket);
    hub2.onMessage(sub, JSON.stringify({ type: 'hello', lastEventId: last.id, epoch: last.epoch }));
    expect(shape(socket.frames)).toEqual(['resync', 'ev1:replay', 'ev2:replay']);
    hub2.close();
  });

  it('a cursor WITHOUT an epoch (legacy client) is never replayed against this hub', (): void => {
    const hub = new WsHub({ tickIntervalMs: 0 });
    hub.publish(job('A', 'queued', '2026-12-01T00:00:01.000Z'));
    hub.publish(job('A', 'running', '2026-12-01T00:00:02.000Z'));
    const socket = new FakeSocket();
    hub.onMessage(hub.connect(socket), JSON.stringify({ type: 'hello', lastEventId: '1' }));
    expect(shape(socket.frames)).toEqual(['resync', 'ev1:replay', 'ev2:replay']);
    hub.close();
  });

  it('the same epoch still replays EXACTLY (the fix does not cost the D19 backfill)', (): void => {
    const hub = new WsHub({ tickIntervalMs: 0 });
    hub.publish(job('A', 'queued', '2026-12-01T00:00:01.000Z'));
    hub.publish(job('A', 'running', '2026-12-01T00:00:02.000Z'));
    const socket = new FakeSocket();
    hub.onMessage(hub.connect(socket), JSON.stringify({ type: 'hello', lastEventId: '1', epoch: hub.epoch }));
    expect(shape(socket.frames)).toEqual(['ev2:replay']);
    hub.close();
  });
});

describe('WsBackfill F3: a cursor-less (re)connect always resyncs', (): void => {
  it('after a gap/resync cleared the cursor, an age-evicted terminal event still leads to a refetch', (): void => {
    let now = 0;
    const hub = new WsHub({ tickIntervalMs: 0, maxAgeMs: 1000, now: (): number => now });
    // The client refetched after a resync (cursor undefined) and shows A running.
    hub.publish(job('A', 'running', '2026-12-01T00:00:01.000Z'));
    // Connection drops (laptop sleep). A finishes while the client is away.
    now = 10;
    hub.publish(job('A', 'done', '2026-12-01T00:00:02.000Z'));
    // >15 min (here 1 s) later the sweep evicts the ring.
    now = 5000;
    const socket = new FakeSocket();
    const sub = hub.connect(socket);
    hub.onMessage(sub, JSON.stringify({ type: 'hello' }));
    expect(hub.stats.lastEvictedId).toBe(2);
    // The resync makes the client refetch: A's 'done' is recovered from REST.
    expect(shape(socket.frames)).toEqual(['resync']);
    hub.close();
  });

  it('after a restart (silent boot recovery, nothing buffered) a cursor-less hello resyncs', (): void => {
    const hub = new WsHub({ tickIntervalMs: 0 });
    const socket = new FakeSocket();
    hub.onMessage(hub.connect(socket), JSON.stringify({ type: 'hello' }));
    expect(shape(socket.frames)).toEqual(['resync']);
    hub.close();
  });
});

describe('WsBackfill F7: a dropped resync is re-emitted AHEAD of newer events', (): void => {
  it('with an injected canSend that blocks, the client learns of the hole before any event past it', (): void => {
    vi.useFakeTimers();
    try {
      let open = false;
      const hub = new WsHub({ tickIntervalMs: 10, now: (): number => 0, capacity: 1, queueLimit: 2, canSend: (): boolean => open });
      hub.publish(job('A', 'queued', '2026-12-01T00:00:01.000Z')); // id 1
      hub.publish(job('A', 'running', '2026-12-01T00:00:02.000Z')); // id 2, evicts id 1
      const socket = new FakeSocket();
      const sub = hub.connect(socket);
      hub.onMessage(sub, JSON.stringify({ type: 'hello', lastEventId: '0', epoch: hub.epoch })); // cursor < watermark -> resync
      hub.publish(job('B', 'queued', '2026-12-01T00:00:03.000Z')); // id 3
      hub.publish(job('B', 'running', '2026-12-01T00:00:04.000Z')); // id 4: overflow drops the resync
      open = true;
      vi.advanceTimersByTime(20); // housekeeping tick pumps the parked queue
      const order = shape(socket.frames);
      // The resync arrives first: a connection reset after any later frame
      // can no longer leave the client with a cursor past the hole.
      expect(order[0]).toBe('resync');
      expect(order.filter((f) => f === 'resync')).toHaveLength(1);
      hub.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WsBackfill F8: a delete or retention prune makes every client refetch', (): void => {
  it('live subscribers get ONE resync per burst; a hello with an older cursor resyncs; newer cursors replay exactly', async (): Promise<void> => {
    const hub = new WsHub({ tickIntervalMs: 0 });
    hub.publish(job('A', 'done', '2026-12-01T00:00:01.000Z')); // id 1
    hub.publish(job('Z', 'done', '2026-12-01T00:00:01.500Z')); // id 2 (kept)
    const live = new FakeSocket();
    hub.onMessage(hub.connect(live), JSON.stringify({ type: 'hello', lastEventId: '2', epoch: hub.epoch }));
    expect(shape(live.frames)).toEqual([]);

    // Bulk delete (one synchronous loop: A, then a pruned batch) → one resync.
    hub.invalidate(['A']);
    hub.invalidate([]);
    hub.invalidate([]);
    await Promise.resolve();
    expect(shape(live.frames)).toEqual(['resync']);

    // A tab that was away with cursor 2 learns of the delete on reconnect,
    // and the replayed tail no longer carries the deleted job's snapshot
    // (it would re-insert a ghost row).
    const away = new FakeSocket();
    hub.onMessage(hub.connect(away), JSON.stringify({ type: 'hello', lastEventId: '2', epoch: hub.epoch }));
    expect(shape(away.frames)).toEqual(['resync', 'ev2:replay']);
    const fresh = new FakeSocket();
    hub.onMessage(hub.connect(fresh), JSON.stringify({ type: 'hello' }));
    expect(shape(fresh.frames)).toEqual(['resync', 'ev2:replay']);

    // Events after the delete keep the exact D19 backfill.
    hub.publish(job('B', 'queued', '2026-12-01T00:00:02.000Z')); // id 3
    hub.publish(job('B', 'running', '2026-12-01T00:00:03.000Z')); // id 4
    const later = new FakeSocket();
    hub.onMessage(hub.connect(later), JSON.stringify({ type: 'hello', lastEventId: '3', epoch: hub.epoch }));
    expect(shape(later.frames)).toEqual(['ev4:replay']);
    hub.close();
  });
});

/**
 * Story 25 — the module connection queue (FMD2 `THTTPQueue`,
 * httpsendthread.pas:413-437) as a cross-thread primitive:
 *
 * - holders on the main thread (async) and on a worker thread (blocking)
 *   share ONE limit: the number of granted slots never exceeds N;
 * - limit 0 / absent = no queue at all (the FMD2 fast path, :419-423);
 * - a cancelled waiter fails fast and takes no slot (§4);
 * - the slots of a thread that died holding them are reclaimed;
 * - `currentMaxThread` is `TTaskThread.GetCurrentLimit`
 *   (uDownloadsManager.pas:869-880) verbatim.
 */
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  acquireConnectionAsync,
  acquireConnectionSync,
  connectionQueueActive,
  createConnectionQueueCells,
  ModuleConnectionQueues,
  ownerIdFor,
  releaseOwnerSlots,
} from '../../../src/engine/state/connection-queue.js';
import { currentMaxThread } from '../../../src/jobs/download/site-limiter.js';

const MAIN = ownerIdFor(0);

/** A worker that blocks-acquires `take` slots, reports, then holds them
 * until told to release (or until it is terminated mid-hold). */
const HOLDER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const cells = workerData.cells;
const owner = workerData.owner;
const releases = [];
for (let i = 0; i < workerData.take; i += 1) {
  // the same CAS protocol as acquireConnectionSync (slot cells from index 2)
  for (;;) {
    let got = -1;
    const limit = Atomics.load(cells, 1);
    for (let s = 0; s < limit; s += 1) {
      if (Atomics.compareExchange(cells, 2 + s, 0, owner) === 0) { got = s; break; }
    }
    if (got !== -1) { releases.push(got); break; }
    Atomics.wait(cells, 0, Atomics.load(cells, 0), 20);
  }
}
parentPort.postMessage('held');
parentPort.on('message', () => {
  for (const s of releases) { Atomics.store(cells, 2 + s, 0); }
  Atomics.add(cells, 0, 1);
  Atomics.notify(cells, 0);
  parentPort.postMessage('released');
});
`;

describe('module connection queue (THTTPQueue)', (): void => {
  it('limit 0 / absent means no queue (FMD2 MaxConnections = 0 fast path)', (): void => {
    const queues = new ModuleConnectionQueues();
    expect(queues.cellsFor('m', 0)).toBeUndefined();
    expect(queues.cellsFor('m', undefined)).toBeUndefined();
    expect(queues.cellsFor('m', 3)).toBe(queues.cellsFor('m', 3)); // one queue per module
  });

  it('main-thread waiters and a worker-thread holder share ONE limit', async (): Promise<void> => {
    const cells = createConnectionQueueCells(2);
    const worker = new Worker(HOLDER_SCRIPT, { eval: true, workerData: { cells, owner: 7, take: 1 } });
    await new Promise((resolve) => worker.once('message', resolve)); // worker holds 1 of 2
    let peak = 0;
    let granted = 0;
    const waiters = Array.from({ length: 4 }, async (): Promise<void> => {
      const release = await acquireConnectionAsync(cells, MAIN, () => false);
      granted += 1;
      peak = Math.max(peak, connectionQueueActive(cells));
      await new Promise((resolve) => setTimeout(resolve, 20));
      release?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // while the worker holds its slot only ONE main waiter at a time runs
    expect(peak).toBe(2);
    worker.postMessage('release');
    await new Promise((resolve) => worker.once('message', resolve));
    await Promise.all(waiters);
    expect(granted).toBe(4);
    expect(peak).toBeLessThanOrEqual(2);
    expect(connectionQueueActive(cells)).toBe(0);
    await worker.terminate();
  });

  it('a blocking acquire waits for a slot and gives up when terminated', (): void => {
    const cells = createConnectionQueueCells(1);
    const held = acquireConnectionSync(cells, MAIN, () => false);
    expect(held).not.toBeNull();
    let polls = 0;
    const refused = acquireConnectionSync(cells, MAIN, () => {
      polls += 1;
      return polls > 2;
    });
    expect(refused).toBeNull();
    expect(connectionQueueActive(cells)).toBe(1);
    held?.();
    expect(connectionQueueActive(cells)).toBe(0);
  });

  it('a cancelled async waiter fails fast and takes no slot (§4)', async (): Promise<void> => {
    const cells = createConnectionQueueCells(1);
    const held = await acquireConnectionAsync(cells, MAIN, () => false);
    const controller = new AbortController();
    const waiting = acquireConnectionAsync(cells, MAIN, () => false, controller.signal);
    controller.abort();
    await expect(waiting).resolves.toBeNull();
    expect(connectionQueueActive(cells)).toBe(1);
    held?.();
  });

  it('the slots of a thread that died holding them are reclaimed', async (): Promise<void> => {
    const queues = new ModuleConnectionQueues();
    const cells = queues.cellsFor('dead', 2);
    expect(cells).toBeDefined();
    const worker = new Worker(HOLDER_SCRIPT, { eval: true, workerData: { cells, owner: 9, take: 2 } });
    await new Promise((resolve) => worker.once('message', resolve));
    await worker.terminate(); // dies mid-hold: never releases
    expect(connectionQueueActive(cells as Int32Array)).toBe(2);
    expect(queues.releaseOwner(9)).toBe(2);
    expect(connectionQueueActive(cells as Int32Array)).toBe(0);
    expect(releaseOwnerSlots(cells as Int32Array, 9)).toBe(0);
  });
});

describe('currentMaxThread = TTaskThread.GetCurrentLimit (uDownloadsManager.pas:869-880)', (): void => {
  it.each([
    // [option, module MaxThreadPerTaskLimit, module MaxConnectionLimit, expected]
    [4, undefined, undefined, 4], // option governs
    [4, 2, undefined, 2], // module per-task limit replaces it
    [2, 8, undefined, 2], // …never above the option
    [8, undefined, 3, 3], // MaxConnections caps it (Desu.lua: 3)
    [8, 4, 1, 1], // HDoujin.lua: MaxConnectionLimit = 1
    [0, undefined, undefined, 1], // at least 1
  ])('option %i, perTask %s, maxConnections %s → %i', (option, perTask, maxConn, expected): void => {
    expect(currentMaxThread(option, perTask, maxConn)).toBe(expected);
  });
});

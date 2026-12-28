/**
 * Module connection queue — the FMD2 `THTTPQueue` port
 * (httpsendthread.pas:47-59, :413-437) that a module's
 * `MaxConnectionLimit` drives (LuaWebsiteModules.pas:1003 binds the Lua
 * property straight onto `Module.ConnectionsQueue.MaxConnections`).
 *
 * FMD2 semantics this mirrors:
 * - ONE queue per module container (WebsiteModules.pas:309), handed to
 *   EVERY HTTP object the module prepares (`TModuleContainer.PrepareHTTP`,
 *   WebsiteModules.pas:358) — info, page-list, image downloads, the
 *   directory updater: all of them count against the same limit;
 * - each request takes a slot for its duration
 *   (`THTTPSendThread.HTTPRequest`, httpsendthread.pas:578-590:
 *   `AddConnection` … `DefaultHTTPRequest` … `DoneConnection`);
 * - `MaxConnections = 0` means "no limit" (the `AddConnection` fast path,
 *   httpsendthread.pas:419-423);
 * - a request at the limit WAITS (the `Sleep(HeartBeatRate)` loop,
 *   httpsendthread.pas:428-429) — it is never refused.
 *
 * fmd-web runs the module's Lua HTTP on engine worker threads (the
 * interactive thread and the walk thread) and its image downloads on the
 * main thread, so the queue cannot be a plain object: its state is a
 * SharedArrayBuffer every thread sees. Layout (Int32 cells):
 *
 *   [0]            change counter — bumped + notified on every release
 *                  (waiters `Atomics.wait` on it instead of sleeping a
 *                  fixed heartbeat);
 *   [1]            the limit N (immutable for the cells' lifetime);
 *   [2 .. 2+N)     slot owners: 0 = free, otherwise the owning thread's
 *                  id + 1 (`threadId + 1`: main = 1, workers ≥ 2).
 *
 * A slot is taken with a compare-exchange 0 → owner, so it can never be
 * double-granted, and every slot records its owner, so the main thread
 * can reclaim the slots of an engine worker that died mid-request
 * ({@link releaseOwnerSlots}) — a crashed worker must not shrink a
 * module's limit for the rest of the process lifetime.
 *
 * Divergence (documented): FMD2's spin is not FIFO and neither is this
 * one; abort-awareness is added (a queued request of a cancelled job
 * fails fast instead of waiting for a slot it will never use, §4).
 *
 * Known coupling (documented, not fixed): FMD2 waits on the requesting
 * task's own thread. Here the Lua HTTP call is synchronous on a SHARED
 * engine worker, so a module request waiting for a slot (one held, say,
 * by that module's own image downloads) holds the worker: other sites'
 * ops queued on it wait too, and the wait counts toward the event
 * deadline (DEFAULT_EVENT_DEADLINE_MS). Waits are bounded by the slot
 * holders' request timeouts; yielding would need an async Lua HTTP path.
 */

import type { HttpTransportPort, RawHttpRequest, RawHttpResult } from '../shims/http-transport.js';

const CELL_CHANGE = 0;
const CELL_LIMIT = 1;
const FIRST_SLOT = 2;

/** Poll ceiling while waiting (lost-wakeup guard; FMD2 HeartBeatRate analog). */
const WAIT_CHUNK_MS = 50;

/** The shared cells of one module's queue. */
export type ConnectionQueueCells = Int32Array;

/** Allocate the shared cells for a queue of `limit` (> 0) connections. */
export function createConnectionQueueCells(limit: number): ConnectionQueueCells {
  const n = Math.max(1, Math.trunc(limit));
  const cells = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * (FIRST_SLOT + n)));
  Atomics.store(cells, CELL_LIMIT, n);
  return cells;
}

/** The limit the cells were created for. */
export function connectionQueueLimit(cells: ConnectionQueueCells): number {
  return Atomics.load(cells, CELL_LIMIT);
}

/** Slots currently granted (diagnostics/tests). */
export function connectionQueueActive(cells: ConnectionQueueCells): number {
  let n = 0;
  const limit = connectionQueueLimit(cells);
  for (let i = 0; i < limit; i += 1) {
    if (Atomics.load(cells, FIRST_SLOT + i) !== 0) {
      n += 1;
    }
  }
  return n;
}

/** Try to take one free slot for `owner`; returns its index or -1. */
function tryTake(cells: ConnectionQueueCells, owner: number): number {
  const limit = connectionQueueLimit(cells);
  for (let i = 0; i < limit; i += 1) {
    if (Atomics.compareExchange(cells, FIRST_SLOT + i, 0, owner) === 0) {
      return i;
    }
  }
  return -1;
}

function makeRelease(cells: ConnectionQueueCells, slot: number, owner: number): () => void {
  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    // Only clear the slot if it is still ours (a reclaim may have freed
    // it after this owner was declared dead).
    Atomics.compareExchange(cells, FIRST_SLOT + slot, owner, 0);
    Atomics.add(cells, CELL_CHANGE, 1);
    Atomics.notify(cells, CELL_CHANGE);
  };
}

/** The calling thread's owner id (`threadId + 1`). */
export function ownerIdFor(threadId: number): number {
  return Math.max(0, Math.trunc(threadId)) + 1;
}

/**
 * Blocking acquire (engine worker threads — the Lua HTTP path is
 * synchronous by contract): waits while the module is at its limit,
 * re-checking `isTerminated` every chunk. Returns the release function,
 * or null when the caller was terminated before a slot was granted.
 */
export function acquireConnectionSync(
  cells: ConnectionQueueCells,
  owner: number,
  isTerminated: () => boolean,
): (() => void) | null {
  for (;;) {
    if (isTerminated()) {
      return null;
    }
    const seen = Atomics.load(cells, CELL_CHANGE);
    const slot = tryTake(cells, owner);
    if (slot !== -1) {
      return makeRelease(cells, slot, owner);
    }
    Atomics.wait(cells, CELL_CHANGE, seen, WAIT_CHUNK_MS);
  }
}

/** `Atomics.waitAsync` (ES2024; Node ≥ 16) — typed locally because the
 * project's lib target predates it. */
type WaitAsyncResult =
  | { readonly async: false; readonly value: 'not-equal' | 'timed-out' }
  | { readonly async: true; readonly value: Promise<'ok' | 'timed-out'> };
const waitAsync = (
  Atomics as unknown as {
    waitAsync: (array: Int32Array, index: number, value: number, timeoutMs: number) => WaitAsyncResult;
  }
).waitAsync;

/**
 * Non-blocking acquire (main thread — image downloads): resolves with
 * the release function, or null when `isCancelled` turned true (or
 * `signal` aborted) before a slot was granted.
 */
export async function acquireConnectionAsync(
  cells: ConnectionQueueCells,
  owner: number,
  isCancelled: () => boolean,
  signal?: AbortSignal,
): Promise<(() => void) | null> {
  for (;;) {
    if (isCancelled() || signal?.aborted === true) {
      return null;
    }
    const seen = Atomics.load(cells, CELL_CHANGE);
    const slot = tryTake(cells, owner);
    if (slot !== -1) {
      return makeRelease(cells, slot, owner);
    }
    const waited = waitAsync(cells, CELL_CHANGE, seen, WAIT_CHUNK_MS);
    if (waited.async) {
      if (signal === undefined) {
        await waited.value;
      } else {
        await new Promise<void>((resolve): void => {
          const onAbort = (): void => {
            resolve();
          };
          signal.addEventListener('abort', onAbort, { once: true });
          void waited.value.then((): void => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }
    }
  }
}

/**
 * Reclaim every slot `owner` still holds (the main thread calls this
 * when an engine worker exits: a worker killed mid-request never ran
 * its release). Returns how many slots were freed.
 */
export function releaseOwnerSlots(cells: ConnectionQueueCells, owner: number): number {
  let freed = 0;
  const limit = connectionQueueLimit(cells);
  for (let i = 0; i < limit; i += 1) {
    if (Atomics.compareExchange(cells, FIRST_SLOT + i, owner, 0) === owner) {
      freed += 1;
    }
  }
  if (freed > 0) {
    Atomics.add(cells, CELL_CHANGE, 1);
    Atomics.notify(cells, CELL_CHANGE);
  }
  return freed;
}

/**
 * The process-wide registry of module queues (main thread). One queue
 * per module id, created for the module's declared limit; a registry
 * refresh that changes a module's limit swaps in fresh cells (requests
 * already holding a slot release into the old cells, which then simply
 * drain — the new limit applies to every request that starts after).
 */
export class ModuleConnectionQueues {
  private readonly queues = new Map<string, ConnectionQueueCells>();

  /** The module's cells for `limit`; undefined when unlimited (limit ≤ 0). */
  cellsFor(moduleId: string, limit: number | undefined): ConnectionQueueCells | undefined {
    const n = Math.trunc(limit ?? 0);
    if (!Number.isFinite(n) || n <= 0) {
      this.queues.delete(moduleId);
      return undefined;
    }
    const existing = this.queues.get(moduleId);
    if (existing !== undefined && connectionQueueLimit(existing) === n) {
      return existing;
    }
    const cells = createConnectionQueueCells(n);
    this.queues.set(moduleId, cells);
    return cells;
  }

  /** Reclaim a dead thread's slots across every module queue. */
  releaseOwner(owner: number): number {
    let freed = 0;
    for (const cells of this.queues.values()) {
      freed += releaseOwnerSlots(cells, owner);
    }
    return freed;
  }
}

/** The process's queues (main thread; workers receive cells per op). */
export const moduleConnectionQueues = new ModuleConnectionQueues();

/**
 * The worker-side half: every transport hop (one connection — redirects
 * and retries are separate hops, exactly like synapse's one
 * `HTTPMethod` per `HTTPRequest` iteration) takes a module slot for its
 * duration. Wraps the op's policy-enforced transport, so the info,
 * chapter, walk and login paths all count against the ONE module queue
 * (FMD2 `PrepareHTTP` hands the queue to every HTTP object,
 * WebsiteModules.pas:358). A hop whose caller is terminated while it
 * waits for a slot fails fast with the pipeline's 'Terminated' text and
 * sends nothing.
 */
export class ConnectionQueuedTransport implements HttpTransportPort {
  constructor(
    private readonly inner: HttpTransportPort,
    private readonly cells: ConnectionQueueCells,
    private readonly owner: number,
    private readonly isTerminated: () => boolean = (): boolean => false,
  ) {}

  send(request: RawHttpRequest): RawHttpResult {
    const release = acquireConnectionSync(this.cells, this.owner, this.isTerminated);
    if (release === null) {
      return {
        ok: false,
        error: 'Terminated',
        status: 0,
        statusText: '',
        headers: [],
        setCookie: [],
        body: new Uint8Array(0),
      };
    }
    try {
      return this.inner.send(request);
    } finally {
      release();
    }
  }
}

/**
 * The main-thread view of one module's queue (the jobs layer's image
 * downloads take their slots through this — domain-shaped, no cells).
 */
export interface ModuleConnectionGate {
  /** The module's MaxConnectionLimit (> 0). */
  readonly limit: number;
  /** Slots granted right now, across every thread (diagnostics/tests). */
  active(): number;
  /** Wait for a slot; null when cancelled before one was granted. */
  acquire(isCancelled: () => boolean, signal?: AbortSignal): Promise<(() => void) | null>;
}

const MAIN_OWNER = ownerIdFor(0);

/**
 * The module's connection gate for `limit` (its registry
 * MaxConnectionLimit); undefined when the module declares no limit.
 */
export function moduleConnectionGate(moduleId: string, limit: number | undefined): ModuleConnectionGate | undefined {
  const cells = moduleConnectionQueues.cellsFor(moduleId, limit);
  if (cells === undefined) {
    return undefined;
  }
  return {
    limit: connectionQueueLimit(cells),
    active: (): number => connectionQueueActive(cells),
    acquire: (isCancelled, signal): Promise<(() => void) | null> =>
      acquireConnectionAsync(cells, MAIN_OWNER, isCancelled, signal),
  };
}

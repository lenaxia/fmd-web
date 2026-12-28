/**
 * §10 WS hub (DESIGN.md §10 + D19 + D21): broadcasts job/progress/sync
 * events as `{type:'event', id, job}` snapshots over `/ws`, with the
 * D19 bounded-reconnect protocol:
 *
 *   client → `{type:'hello', lastEventId?, epoch?}` on every open
 *   hub    → backfill replay of every buffered event with
 *            id > lastEventId (across jobs, in id order), then live
 *            events stream
 *   hub    → `{type:'resync'}` + the full buffered tail instead of a
 *            replay when the requested window cannot be reconstructed
 *            exactly (this includes a hello WITHOUT a cursor: the
 *            client cannot know what it missed, so it must refetch)
 *   hub    → `{type:'gap', fromId, toId}` when THIS connection's
 *            outbound queue overflowed (D21 slow-consumer policy)
 *
 * Every event/sync frame carries the hub `epoch` (fresh per instance,
 * i.e. per server start — ids restart at 1 with it), and replayed
 * frames carry `replay: true` so clients never mistake a backfill for
 * a live transition (completion toasts).
 *
 * Storage: one ring buffer per job — the LAST `capacity` events per job
 * (default 1000), entries older than `maxAgeMs` (default 15 min) are
 * swept. Event ids are hub-global and strictly increasing per publish
 * (hence per job); they are the backfill cursor.
 *
 * Reconnect decision for a cursor L (after an age sweep):
 *   - no cursor (first connect, or the client's cursor was cleared by
 *     a resync/gap)                                     → resync
 *   - L arrives without an epoch, or with another epoch than this
 *     hub's (a previous instance, e.g. before a restart) → resync
 *   - hub never emitted an event, or L is ahead of the newest id
 *                                                       → resync
 *   - L < the global eviction watermark (an event at or above L was
 *     evicted from its job's ring: capacity or age)     → resync
 *   - L predates an `invalidate()` (a delete or retention prune — a
 *     state change no snapshot expresses)               → resync
 *   - otherwise replay (L, newest] from the ring buffers
 * Every resync is followed by the full buffered tail (as replays) so the
 * client's cursor is re-seeded in this epoch; snapshots are idempotent
 * and clients apply them version-guarded, so the tail is harmless next
 * to the refetch.
 * The replay and the live-registration happen in one synchronous step,
 * so a subscriber receives the exact missing sequence then live events
 * with no duplicate and no gap at the seam.
 *
 * D21 slow-consumer policy (drop-oldest with gap marker): each
 * subscriber has a bounded outbound queue (`queueLimit`). While a
 * reader stalls (its socket's `bufferedAmount` stays above
 * `bufferedLimitBytes`), events accumulate; at overflow the OLDEST
 * queued messages are dropped and a contiguous `{type:'gap'}` marker
 * naming the dropped id range is queued in their place, so the client
 * can detect the loss and refetch. Dropped `resync` markers are
 * re-emitted at the HEAD (losing one would strand the client on stale
 * state; re-queuing it behind newer events would let the client advance
 * its cursor past the hole before learning of it). The hello/replay step enqueues UNBOUNDED (bounded by the ring
 * capacity itself) — a replay truncated by the connection's own queue
 * would defeat the protocol; once live, the D21 bound covers everything
 * queued, and a dropped backfill prefix is reported by the gap marker
 * like any other loss.
 */
import {
  JobSchema,
  WsEpochSchema,
  WsClientMessageSchema,
  WsServerMessageSchema,
  WS_RING_CAPACITY,
  WS_RING_MAX_AGE_MS,
  CatalogSyncProgressSchema,
  NOTICE_RING_PREFIX,
  OperatorNoticeSchema,
  type CatalogSyncProgressT,
  type OperatorNoticeT,
  type WsJobEventMessageT,
  type WsNoticeMessageT,
  type WsServerMessageT,
  type WsSyncEventMessageT,
  type JobT,
} from '@fmd/contract';
import { randomBytes } from 'node:crypto';
import { JobEventRingBuffer } from './ring-buffer.js';

/**
 * Every buffered stream event (job snapshot or catalog-sync progress)
 * — both share the id/ring/replay machinery, so D19 backfill covers
 * catalog provisioning for free.
 */
export type WsStreamEventT = WsJobEventMessageT | WsSyncEventMessageT | WsNoticeMessageT;

/** Minimal socket surface the hub needs (the `ws` server socket satisfies it). */
export interface HubSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Bytes queued by the transport but not yet flushed to a stalled reader. */
  readonly bufferedAmount: number;
}

export interface WsHubOptions {
  /** Ring capacity per job (D19 default 1000). */
  readonly capacity?: number;
  /** Ring max age in ms (D19 default 15 min). */
  readonly maxAgeMs?: number;
  /** Per-subscriber outbound queue depth before drop-oldest (D21, default 256). */
  readonly queueLimit?: number;
  /** Socket bufferedAmount soft cap that pauses the pump (D21, default 1 MiB). */
  readonly bufferedLimitBytes?: number;
  /**
   * Custom backpressure gate (D21 seam): return true while the socket
   * must NOT be written. Default predicate:
   * `socket.bufferedAmount < bufferedLimitBytes`. Kernels absorb writes
   * into rcvbuf even for paused readers, so deployments with proxy
   * layers can supply a tighter policy (token buckets, app-level
   * acks); tests use it to make the slow-consumer drill deterministic.
   */
  readonly canSend?: (socket: HubSocket) => boolean;
  /** Housekeeping tick (sweep + pump retry); 0 disables (default 250 ms). */
  readonly tickIntervalMs?: number;
  /** Injectable clock for deterministic boundary tests. */
  readonly now?: () => number;
  /**
   * Hub epoch token (default: fresh random per instance). Injectable for
   * deterministic tests only — two hub instances must never share one.
   */
  readonly epoch?: string;
}

export interface WsHubStats {
  readonly subscribers: number;
  /** Subscribers that answered the hello and stream live (D21 fanout set). */
  readonly liveSubscribers: number;
  readonly trackedJobs: number;
  readonly bufferedEvents: number;
  /** This instance's epoch token (echoed in every event/sync frame). */
  readonly epoch: string;
  /** Highest assigned event id (0 when none were ever published). */
  readonly newestEventId: number;
  /** Global eviction watermark (0 when nothing was ever evicted). */
  readonly lastEvictedId: number;
  /** Messages queued-but-unsent across all subscribers (D21 observability). */
  readonly queuedMessages: number;
  /** Cumulative events dropped by the slow-consumer policy (D21). */
  readonly droppedEvents: number;
}

/** Opaque per-connection handle (created by `connect`). */
export interface WsSubscription {
  readonly id: number;
}

interface SubscriberState extends WsSubscription {
  readonly socket: HubSocket;
  /** Outbound wire messages awaiting a pump. */
  queue: WsServerMessageT[];
  /**
   * false until the hello is answered: backfill replays enqueue
   * unbounded (see module doc); live streaming enforces the D21 bound.
   */
  bounded: boolean;
  closed: boolean;
  /** Queued (not yet sent) message count — observability for tests. */
  queued: number;
  /** Dropped event count since connect (D21 observability). */
  dropped: number;
}

export class WsHub {
  private readonly buffers = new Map<string, JobEventRingBuffer<WsStreamEventT>>();
  private readonly subscribers = new Map<number, SubscriberState>();
  private readonly capacity: number;
  private readonly maxAgeMs: number;
  private readonly queueLimit: number;
  private readonly bufferedLimitBytes: number;
  private readonly canSend: ((socket: HubSocket) => boolean) | undefined;
  private readonly clock: () => number;
  private readonly epochValue: string;
  private nextId = 1;
  private nextSubscriberId = 1;
  private evictedWatermark = 0;
  /**
   * Cursors below this id resync (see `invalidate`): job state changed
   * in a way the snapshot stream cannot express (a delete, a retention
   * prune), so no replay up to here is exact any more.
   */
  private resyncFloor = 0;
  private invalidatePending = false;
  private tick: ReturnType<typeof setInterval> | undefined;
  private closedHub = false;

  constructor(options: WsHubOptions = {}) {
    this.capacity = options.capacity ?? WS_RING_CAPACITY;
    this.maxAgeMs = options.maxAgeMs ?? WS_RING_MAX_AGE_MS;
    this.queueLimit = options.queueLimit ?? 256;
    this.bufferedLimitBytes = options.bufferedLimitBytes ?? 1024 * 1024;
    this.canSend = options.canSend;
    this.clock = options.now ?? Date.now;
    this.epochValue = WsEpochSchema.parse(options.epoch ?? randomBytes(9).toString('base64url'));
    if (!Number.isInteger(this.queueLimit) || this.queueLimit < 1) {
      throw new Error('queueLimit must be an integer >= 1');
    }
    const tickIntervalMs = options.tickIntervalMs ?? 250;
    if (tickIntervalMs > 0 && typeof setInterval === 'function') {
      // Housekeeping tick: age sweep + pump retry for readers whose
      // stall ended while no new events were publishing. Unref'd — a
      // live hub never holds the process open.
      this.tick = setInterval((): void => {
        this.sweepAll();
        this.pumpAll();
      }, tickIntervalMs);
      this.tick.unref?.();
    }
  }

  /** Publish one job snapshot: assigns the next event id, buffers it
   * under the job's ring, and fans out to every live subscriber. */
  publish(rawJob: JobT): WsJobEventMessageT {
    if (this.closedHub) {
      throw new Error('hub is closed');
    }
    const job: JobT = JobSchema.parse(rawJob);
    this.sweepAll();
    const id = this.nextId;
    this.nextId += 1;
    const message: WsJobEventMessageT = { type: 'event', id: String(id), job, epoch: this.epochValue };
    this.bufferStreamEvent(job.id, id, message);
    return message;
  }

  /**
   * Publish one catalog-provision progress snapshot (site-first
   * browse): same id assignment, same per-key ring buffering (key =
   * `sync.jobId`, conventionally `catalog-sync:<moduleId>`) and the
   * same live fanout as job events — D19 backfill/replay machinery is
   * shared verbatim.
   */
  publishSync(rawSync: CatalogSyncProgressT): WsSyncEventMessageT {
    if (this.closedHub) {
      throw new Error('hub is closed');
    }
    const sync: CatalogSyncProgressT = CatalogSyncProgressSchema.parse(rawSync);
    this.sweepAll();
    const id = this.nextId;
    this.nextId += 1;
    const message: WsSyncEventMessageT = { type: 'sync', id: String(id), sync, epoch: this.epochValue };
    this.bufferStreamEvent(sync.jobId, id, message);
    return message;
  }

  /**
   * Publish one operator notice (`chapter.new` / `job.failed` — the WS
   * counterpart of the webhook): same id assignment, ring buffering
   * (key `notice:<event>`) and live fanout as job events.
   */
  publishNotice(rawNotice: OperatorNoticeT): WsNoticeMessageT {
    if (this.closedHub) {
      throw new Error('hub is closed');
    }
    const notice: OperatorNoticeT = OperatorNoticeSchema.parse(rawNotice);
    this.sweepAll();
    const id = this.nextId;
    this.nextId += 1;
    const message: WsNoticeMessageT = { type: 'notice', id: String(id), notice, epoch: this.epochValue };
    this.bufferStreamEvent(`${NOTICE_RING_PREFIX}${notice.event}`, id, message);
    return message;
  }

  /**
   * Job state changed WITHOUT a snapshot to publish — a row was deleted
   * (another tab, an API client) or pruned by retention (TLA+ WsBackfill
   * F8). The D19 stream carries snapshots only, so every client must
   * refetch: each live subscriber gets one `resync`, and any hello whose
   * cursor predates this call resyncs too (a disconnected tab learns of
   * the delete on reconnect). The broadcast is coalesced per microtask,
   * so a bulk delete costs each client one refetch, not one per row.
   * The rings of `removedKeys` (deleted job ids) are dropped: the full
   * tail a resync or a page load replays must not resurrect a deleted
   * row from its buffered snapshots.
   */
  invalidate(removedKeys: readonly string[] = []): void {
    if (this.closedHub) {
      return;
    }
    for (const key of removedKeys) {
      this.buffers.delete(key);
    }
    this.resyncFloor = this.nextId;
    if (this.invalidatePending) {
      return;
    }
    this.invalidatePending = true;
    queueMicrotask((): void => {
      this.invalidatePending = false;
      if (this.closedHub) {
        return;
      }
      for (const sub of this.subscribers.values()) {
        if (sub.bounded && !sub.closed) {
          this.enqueueResync(sub);
        }
      }
    });
  }

  /** Assign one stream event into its per-key ring and fan out live. */
  private bufferStreamEvent(jobId: string, id: number, message: WsStreamEventT): void {
    let buffer = this.buffers.get(jobId);
    if (buffer === undefined) {
      buffer = new JobEventRingBuffer<WsStreamEventT>({
        capacity: this.capacity,
        maxAgeMs: this.maxAgeMs,
        now: this.clock,
      });
      this.buffers.set(jobId, buffer);
    }
    buffer.append(id, message);
    this.evictedWatermark = Math.max(this.evictedWatermark, buffer.lastEvictedId);
    for (const sub of this.subscribers.values()) {
      if (sub.bounded && !sub.closed) {
        this.enqueue(sub, message);
      }
    }
  }

  /** Register one accepted socket; the connection idles (unbounded
   * queue, nothing sent) until the D19 hello arrives. */
  connect(socket: HubSocket): WsSubscription {
    const sub: SubscriberState = {
      id: this.nextSubscriberId,
      socket,
      queue: [],
      bounded: false,
      closed: false,
      queued: 0,
      dropped: 0,
    };
    this.nextSubscriberId += 1;
    this.subscribers.set(sub.id, sub);
    return sub;
  }

  /** One inbound text frame. Only the FIRST message (the hello) is
   * acted on; later frames and undecodable payloads are ignored. A
   * malformed FIRST frame (undecodable JSON, wrong shape, non-decimal
   * cursor) answers `resync` — the safe fallback: the client refetches
   * instead of trusting a cursor we could not honor. */
  onMessage(sub: WsSubscription, raw: string): void {
    const state = this.subscribers.get(sub.id);
    if (state === undefined || state.closed) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      if (!state.bounded) {
        this.answerHello(state, undefined, undefined, true);
      }
      return;
    }
    const decoded = WsClientMessageSchema.safeParse(parsed);
    if (!decoded.success) {
      if (!state.bounded) {
        this.answerHello(state, undefined, undefined, true);
      }
      return;
    }
    const hello = decoded.data;
    if (hello.type !== 'hello') {
      return;
    }
    if (state.bounded) {
      // One hello per connection — re-hellos are ignored.
      return;
    }
    this.answerHello(state, hello.lastEventId, hello.epoch, false);
  }

  /** Connection teardown (socket 'close'). */
  onClose(sub: WsSubscription): void {
    const state = this.subscribers.get(sub.id);
    if (state === undefined) {
      return;
    }
    state.closed = true;
    state.queue = [];
    this.subscribers.delete(state.id);
  }

  /** Close every subscriber socket and stop the housekeeping tick.
   * Idempotent; a closed hub refuses further publishes. */
  close(): void {
    if (this.closedHub) {
      return;
    }
    this.closedHub = true;
    if (this.tick !== undefined) {
      clearInterval(this.tick);
      this.tick = undefined;
    }
    for (const sub of this.subscribers.values()) {
      sub.closed = true;
      sub.queue = [];
      try {
        sub.socket.close(1001, 'server shutdown');
      } catch {
        // Socket already dying — nothing to recover.
      }
    }
    this.subscribers.clear();
  }

  /** This instance's epoch token. */
  get epoch(): string {
    return this.epochValue;
  }

  get stats(): WsHubStats {
    let bufferedEvents = 0;
    for (const buffer of this.buffers.values()) {
      bufferedEvents += buffer.size;
    }
    let queuedMessages = 0;
    let droppedEvents = 0;
    let liveSubscribers = 0;
    for (const sub of this.subscribers.values()) {
      queuedMessages += sub.queued;
      droppedEvents += sub.dropped;
      if (sub.bounded && !sub.closed) {
        liveSubscribers += 1;
      }
    }
    return {
      subscribers: this.subscribers.size,
      liveSubscribers,
      trackedJobs: this.buffers.size,
      epoch: this.epochValue,
      bufferedEvents,
      newestEventId: this.nextId - 1,
      lastEvictedId: this.evictedWatermark,
      queuedMessages,
      droppedEvents,
    };
  }

  // ── D19 reconnect protocol ────────────────────────────────────────

  /**
   * Answer the hello: decide resync vs exact replay, queue the reply,
   * then flip the subscriber to bounded live streaming — one
   * synchronous step, so live events can never interleave with the
   * replay (ordering + no-duplicate guarantee at the seam). A resync is
   * followed by the full buffered tail: events published before the
   * hello are absorbed by the ring buffers, so the tail re-seeds the
   * client's cursor exactly however the timing falls.
   */
  private answerHello(
    sub: SubscriberState,
    lastEventId: string | undefined,
    epoch: string | undefined,
    malformed: boolean,
  ): void {
    this.sweepAll();
    const tail = this.bufferedTail();
    const cursor = malformed ? undefined : this.exactCursor(lastEventId, epoch);
    if (cursor === undefined) {
      this.enqueueResync(sub);
    }
    for (const message of tail) {
      if (cursor === undefined || Number(message.id) > cursor) {
        sub.queue.push({ ...message, replay: true });
        sub.queued += 1;
      }
    }
    this.openLive(sub);
  }

  /**
   * The reconnect decision (see module doc): the numeric cursor when
   * `(L, newest]` can be replayed exactly from this hub's rings, or
   * undefined when the client must resync instead.
   */
  private exactCursor(lastEventId: string | undefined, epoch: string | undefined): number | undefined {
    if (lastEventId === undefined || epoch !== this.epochValue) {
      return undefined;
    }
    const cursor = Number(lastEventId);
    const newest = this.nextId - 1;
    if (newest === 0 || cursor > newest || cursor < this.evictedWatermark || cursor < this.resyncFloor) {
      return undefined;
    }
    return cursor;
  }

  /** Every buffered stream event across keys, in id order. */
  private bufferedTail(): WsStreamEventT[] {
    const tail: WsStreamEventT[] = [];
    for (const buffer of this.buffers.values()) {
      for (const entry of buffer.replay(0)) {
        tail.push(entry.value);
      }
    }
    tail.sort((a, b) => Number(a.id) - Number(b.id));
    return tail;
  }

  /** Age sweep across all per-job rings; empty rings are dropped. */
  private sweepAll(): void {
    for (const [jobId, buffer] of this.buffers) {
      buffer.sweep();
      this.evictedWatermark = Math.max(this.evictedWatermark, buffer.lastEvictedId);
      if (buffer.isEmpty) {
        this.buffers.delete(jobId);
      }
    }
  }

  private openLive(sub: SubscriberState): void {
    sub.bounded = true;
    this.pump(sub);
  }

  private enqueueResync(sub: SubscriberState): void {
    this.enqueue(sub, { type: 'resync' });
  }

  // ── D21 slow-consumer policy (drop-oldest + gap marker) ───────────

  /**
   * Queue one outbound message through the contract schema (parse
   * before send — the schemas stay the single source of truth both
   * ways, same discipline as the REST routes) and pump.
   */
  private enqueue(sub: SubscriberState, message: WsServerMessageT): void {
    if (sub.closed) {
      return;
    }
    const wire = WsServerMessageSchema.parse(message);
    if (sub.bounded && sub.queue.length >= this.queueLimit) {
      // ONE drop pass per enqueue: dropOldest makes room by removing
      // the oldest entries, then inserts the gap marker, so the queue
      // may transiently hold limit+1 until the next pass — never
      // re-loop here (the marker insertion would feed itself).
      this.dropOldest(sub);
    }
    sub.queue.push(wire);
    sub.queued += 1;
    this.pump(sub);
  }

  /**
   * Drop the oldest queued message(s) to make room, folding dropped id
   * ranges (and any previously queued gap marker) into ONE contiguous
   * gap range. The range merges into the first marker already queued
   * (it sits ahead of everything newer, so the position stays correct)
   * or is inserted at the queue head — everything still queued is
   * newer than the dropped prefix. A dropped `resync` hint is
   * re-emitted at the head, ahead of every newer event: refetch hints
   * must survive overflow, and the client must learn of the hole before
   * its cursor can move past it.
   */
  private dropOldest(sub: SubscriberState): void {
    let fromId = Number.POSITIVE_INFINITY;
    let toId = Number.NEGATIVE_INFINITY;
    let resyncLost = false;
    let droppedEvents = 0;
    while (sub.queue.length >= this.queueLimit) {
      const dropped = sub.queue.shift();
      if (dropped === undefined) {
        break;
      }
      sub.queued -= 1;
      if (dropped.type === 'gap') {
        fromId = Math.min(fromId, Number(dropped.fromId));
        toId = Math.max(toId, Number(dropped.toId));
      } else if (dropped.type === 'event' || dropped.type === 'notice') {
        fromId = Math.min(fromId, Number(dropped.id));
        toId = Math.max(toId, Number(dropped.id));
        droppedEvents += 1;
      } else {
        resyncLost = true;
      }
    }
    if (fromId <= toId) {
      const merged = sub.queue.find((m): boolean => m.type === 'gap');
      if (merged !== undefined && merged.type === 'gap') {
        merged.fromId = String(Math.min(Number(merged.fromId), fromId));
        merged.toId = String(Math.max(Number(merged.toId), toId));
      } else {
        sub.queue.unshift({ type: 'gap', fromId: String(fromId), toId: String(toId) });
        sub.queued += 1;
      }
    }
    if (resyncLost) {
      sub.queue.unshift({ type: 'resync' });
      sub.queued += 1;
    }
    sub.dropped += droppedEvents;
  }

  /**
   * Drain the queue to the socket while the transport keeps accepting
   * bytes. A stalled reader (bufferedAmount >= cap) parks the rest; the
   * housekeeping tick or the next enqueue retries.
   */
  private pump(sub: SubscriberState): void {
    const canSend = this.canSend ?? ((socket: HubSocket): boolean => socket.bufferedAmount < this.bufferedLimitBytes);
    while (!sub.closed && sub.queue.length > 0 && canSend(sub.socket)) {
      const message = sub.queue.shift();
      if (message === undefined) {
        break;
      }
      sub.queued -= 1;
      try {
        sub.socket.send(JSON.stringify(message));
      } catch {
        // Send failure ≈ dead socket — the 'close' handler cleans up.
        return;
      }
    }
  }

  private pumpAll(): void {
    for (const sub of this.subscribers.values()) {
      if (sub.bounded && !sub.closed) {
        this.pump(sub);
      }
    }
  }
}

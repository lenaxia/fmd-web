/**
 * §10 WS client↔hub message contract (client-side mirror of DESIGN.md
 * §10 + D19/D21). The hub routes are NOT part of the OpenAPI snapshot
 * (WebSocket is not expressible there), so the wire shapes are defined
 * ONCE as zod schemas in `@fmd/contract` — the same source the server
 * hub parses its outbound frames with and the REST routes use for the
 * overlapping `Job` payloads — and re-exported here under their
 * historical client-side names. `web/test/ws-contract-drift.test.ts`
 * pins this mirror to the shared schemas (runtime + type level), so
 * the server and the SPA cannot drift apart.
 */
import type { components } from '../api/openapi';
import type {
  JobT,
  WsGapMessageT,
  WsHelloMessageT,
  WsJobEventMessageT,
  WsResyncMessageT,
  WsServerMessageT,
  WsSyncEventMessageT,
  WsNoticeMessageT,
  CatalogSyncProgressT,
  OperatorNoticeT,
} from '@fmd/contract';

export { catalogSyncJobId, CATALOG_SYNC_JOB_PREFIX } from '@fmd/contract';

/** REST-generated job snapshot shape (drift-pinned to `JobT` by test). */
export type JobWire = components['schemas']['Job'];
export type { JobT, CatalogSyncProgressT, OperatorNoticeT };

/** Client → server, sent on EVERY open (D19 backfill cursor). */
export type HelloMessage = WsHelloMessageT;

/** Server → client: one job-event snapshot (live stream or backfill). */
export type JobEventMessage = WsJobEventMessageT;

/**
 * Server → client: one catalog-provision progress snapshot (site-first
 * browse). Ring-buffered under `sync.jobId` (conventionally
 * `catalog-sync:<moduleId>` via `catalogSyncJobId`) exactly like job
 * events, so D19 backfill covers provisioning for free.
 */
export type SyncEventMessage = WsSyncEventMessageT;

/**
 * Server → client: one operator notice (`chapter.new` / `job.failed`) —
 * the same payload the webhook delivers, ring-buffered under
 * `notice:<event>` like job events.
 */
export type NoticeMessage = WsNoticeMessageT;

/**
 * Server → client: the requested replay window is outside the ring
 * buffer (last 1000 events per job, 15 min max age) — the client must
 * refetch full state and reset its cursor (D19).
 */
export type ResyncMessage = WsResyncMessageT;

/**
 * Server → client (D21 slow-consumer policy): this connection dropped
 * the contiguous id range `fromId..toId` (inclusive) from its outbound
 * queue — same client obligation as `resync`: refetch full state and
 * reset the cursor.
 */
export type GapMessage = WsGapMessageT;

export type WsServerMessage = WsServerMessageT;

/**
 * Contract `JobT` → OpenAPI `Job` projection: strips explicitly-
 * `undefined` optional fields so the snapshot satisfies the generated
 * component type under `exactOptionalPropertyTypes` (same projection
 * discipline as the server's REST `toJobWire`). The shared zod schema
 * stays the source — this only adapts the optional-property typing.
 */
function definedOnly<T extends Record<string, unknown>>(record: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(record).filter(([, value]): boolean => value !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

export function eventJobToWire(event: JobEventMessage): JobWire {
  const job = event.job;
  return {
    id: job.id,
    type: job.type,
    moduleId: job.moduleId,
    ...(job.siteName !== undefined ? { siteName: job.siteName } : {}),
    payload: definedOnly(job.payload),
    state: job.state,
    priority: job.priority,
    ...(job.progress !== undefined ? { progress: definedOnly(job.progress) } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    ...(job.idempotencyKey !== undefined ? { idempotencyKey: job.idempotencyKey } : {}),
    ...(job.paused !== undefined ? { paused: job.paused } : {}),
    ...(job.failureKind !== undefined ? { failureKind: job.failureKind } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

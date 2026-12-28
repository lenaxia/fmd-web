/**
 * WS contract drift test (acceptance: "shared zod types used by both
 * server and (via package import) web client — type-drift test"): the
 * SPA speaks the SAME `/ws` protocol schemas the server hub validates
 * with — imported from `@fmd/contract` (workspace package), NOT
 * redefined here. Runtime level: every contract-valid server frame
 * parses through the client's hand-rolled (bundle-light) narrow, and
 * everything the client accepts satisfies the shared schema. Type
 * level: the client aliases ARE the contract types, and the OpenAPI-
 * generated `Job` projection composes with them (the full chain —
 * contract zod ↔ snapshot ↔ generated client — is pinned server-side
 * in `server/test/api/ws/wire-drift.test.ts` + `api-drift.test.ts`).
 */
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  JobSchema,
  WsHelloMessageSchema,
  WsServerMessageSchema,
  type JobT,
  type WsHelloMessageT,
  type WsJobEventMessageT,
  type WsServerMessageT,
  type WsSyncEventMessageT,
} from '@fmd/contract';
import {
  catalogSyncJobId,
  eventJobToWire,
  type GapMessage,
  type HelloMessage,
  type JobEventMessage,
  type JobWire,
  type SyncEventMessage,
  type WsServerMessage,
} from '../src/state/ws-protocol';
import { parseServerMessage } from '../src/state/ws-backfill';
import { jobFixture } from './fixtures';

function frame(message: unknown): string {
  return JSON.stringify(message);
}

describe('client parser vs the shared contract schemas', (): void => {
  it('every contract-valid server frame round-trips through the client parser', (): Promise<void> => {
    const job = JobSchema.parse(jobFixture('j1', { state: 'running', progress: { page: 2 } })) as JobWire;
    const frames: WsServerMessageT[] = [
      { type: 'event', id: '1', job: job as JobWire } as WsJobEventMessageT,
      // The hub epoch + replay flag ride the envelope (TLA+ WsBackfill F2/F5).
      { type: 'event', id: '2', job: job as JobWire, epoch: 'aB3_-x', replay: true } as WsJobEventMessageT,
      {
        type: 'sync',
        id: '3',
        epoch: 'aB3_-x',
        replay: true,
        sync: { jobId: catalogSyncJobId('a'.repeat(32)), moduleId: 'a'.repeat(32), phase: 'checking' },
      } as WsSyncEventMessageT,
      {
        type: 'notice',
        id: '4',
        epoch: 'aB3_-x',
        notice: {
          event: 'job.failed',
          data: {
            moduleId: 'a'.repeat(32),
            windowStartedAt: '2026-12-28T00:00:00.000Z',
            windowEndedAt: '2026-12-28T00:15:00.000Z',
            failureCount: 2,
            failureKinds: { net: 2 },
            failureCauses: { policy: 1 },
            affectedSeriesCount: 1,
            sample: [
              {
                jobId: '7',
                mangaUrl: 'https://site.example/m',
                chapterLink: 'https://site.example/m/1',
                failureKind: 'net',
                failureCause: 'policy',
                error: 'HTTP 503',
                failedAt: '2026-12-28T00:00:00.000Z',
              },
            ],
            firstError: 'HTTP 503',
            lastError: 'HTTP 503',
          },
        },
      },
      { type: 'resync' },
      { type: 'gap', fromId: '4', toId: '9' },
    ];
    for (const message of frames) {
      const wire = frame(WsServerMessageSchema.parse(message));
      const parsed = parseServerMessage(wire);
      expect(parsed).toEqual(JSON.parse(wire) as WsServerMessage);
      // And whatever the client accepts satisfies the shared schema.
      expect(WsServerMessageSchema.safeParse(parsed).success).toBe(true);
    }
    return Promise.resolve();
  });

  it('catalog-provision sync frames round-trip too (site-first browse)', (): void => {
    const syncFrame: WsServerMessageT = {
      type: 'sync',
      id: '11',
      sync: {
        jobId: catalogSyncJobId('a'.repeat(32)),
        moduleId: 'a'.repeat(32),
        phase: 'downloading',
        percent: 40,
      },
    } as WsSyncEventMessageT;
    const wire = frame(WsServerMessageSchema.parse(syncFrame));
    const parsed = parseServerMessage(wire);
    expect(parsed).toEqual(JSON.parse(wire) as WsServerMessage);
    expect(WsServerMessageSchema.safeParse(parsed).success).toBe(true);
    // A malformed sync payload (no jobId) is dropped, not half-parsed.
    expect(parseServerMessage(frame({ type: 'sync', id: '12', sync: { moduleId: 'm', phase: 'checking' } }))).toBeNull();
  });

  it('the client hello satisfies the shared hello schema', (): void => {
    const firstConnect: HelloMessage = { type: 'hello' };
    const reconnect: HelloMessage = { type: 'hello', lastEventId: '41', epoch: 'aB3_-x' };
    expect(WsHelloMessageSchema.parse(firstConnect)).toEqual(firstConnect);
    expect(WsHelloMessageSchema.parse(reconnect)).toEqual(reconnect);
    expect(WsHelloMessageSchema.safeParse({ type: 'hello', lastEventId: '41', epoch: 'no spaces' }).success).toBe(false);
    expect(WsHelloMessageSchema.safeParse({ type: 'hello', lastEventId: 'nope' }).success).toBe(false);
  });

  it('rejects what the contract rejects (unknown type, non-decimal ids)', (): void => {
    expect(parseServerMessage('not json')).toBeNull();
    expect(parseServerMessage(frame({ type: 'ping' }))).toBeNull();
    expect(parseServerMessage(frame({ type: 'gap', fromId: '4x', toId: '9' }))).toBeNull();
    expect(parseServerMessage(42)).toBeNull();
  });

  it('the REST projection of an event job is a valid generated-client Job', (): void => {
    // Without optionals: the projection leaves them out entirely.
    const plain = jobFixture('j1', { state: 'running' });
    const wire = eventJobToWire({ type: 'event', id: '7', job: plain as JobEventMessage['job'] });
    expect(wire.id).toBe('j1');
    expect(wire.state).toBe('running');
    expect('progress' in wire).toBe(false);
    expect('error' in wire).toBe(false);
    // With optionals present, they are carried onto the wire projection.
    const rich = jobFixture('j2', { progress: { page: 2 }, error: 'x', paused: true, siteName: 'MangaKatana' });
    const richWire = eventJobToWire({ type: 'event', id: '8', job: rich as JobEventMessage['job'] });
    expect(richWire.progress).toEqual({ page: 2 });
    // [error-mapping] the site display name survives a live WS patch
    // (dropping it would flip the row title back to a fallback).
    expect(richWire.siteName).toBe('MangaKatana');
    expect('siteName' in wire).toBe(false);
    expect(richWire.error).toBe('x');
    // The add-as-stopped hold rides the projection too (v0.4.3 ladder:
    // a held row must KEEP tier-2 placement across live WS patches —
    // dropping the flag would demote it to plain queued until refetch).
    expect(richWire.paused).toBe(true);
    // It feeds patchJobsPage directly (typed as the generated Job).
    expect(wire.type).toBe('download');
  });
});

describe('type-level drift pins (compile-time)', (): void => {
  it('client message types ARE the contract types (single source)', (): void => {
    expectTypeOf<JobEventMessage>().toEqualTypeOf<WsJobEventMessageT>();
    expectTypeOf<SyncEventMessage>().toEqualTypeOf<WsSyncEventMessageT>();
    expectTypeOf<HelloMessage>().toEqualTypeOf<WsHelloMessageT>();
    expectTypeOf<WsServerMessage>().toEqualTypeOf<WsServerMessageT>();
    expectTypeOf<GapMessage['fromId']>().toEqualTypeOf<string>();
    // The event payload is the CONTRACT JobT (same zod source as REST),
    // and the projection targets the generated client's Job.
    expectTypeOf<JobEventMessage['job']>().toEqualTypeOf<JobT>();
    expectTypeOf<ReturnType<typeof eventJobToWire>>().toEqualTypeOf<JobWire>();
  });
});

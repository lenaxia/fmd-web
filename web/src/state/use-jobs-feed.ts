/**
 * Downloads-page live feed (D19/D21): bind the WS backfill controller
 * to the React Query jobs caches. Events patch every `['jobs', …]`
 * cache in place, version-guarded (jobs-convergence.ts: an older
 * snapshot never replaces a newer row, whichever path wrote it); a
 * `resync` hint or a `gap` marker (D21) invalidates the jobs queries
 * (full refetch, retried with backoff while it fails) and the
 * connection status is exposed for the UI badge.
 */
import { useEffect, useRef, useState } from 'react';
import type { QueryClient, InfiniteData } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import type { components } from '../api/openapi';
import type { JobsPageT } from '../api/hooks';
import { wsEndpointUrl } from '../api/client';
import {
  WsBackfillController,
  type WsStatus,
  type WebSocketFactory,
} from './ws-backfill';
import { eventJobToWire } from './ws-protocol';
import { knownJobs, patchJobsData } from './jobs-convergence';

export { patchJobsPage } from './jobs-convergence';

/** Backoff for re-running a resync refetch that failed (F6). */
export const RESYNC_RETRY_BASE_MS = 2_000;
export const RESYNC_RETRY_MAX_MS = 30_000;

export interface JobsFeed {
  readonly status: WsStatus;
  readonly lastEventId: string | undefined;
  readonly reconnectAttempt: number;
  readonly resyncCount: number;
}

/** Where an event came from: the live stream, or a reconnect backfill. */
export type JobsEventPhase = 'live' | 'backfill';

export function useJobsFeed(options: {
  enabled: boolean;
  webSocketFactory?: WebSocketFactory;
  /**
   * R5 arrival: per-event tap (post-cache-patch) with the phase —
   * 'backfill' marks frames the hub flagged as replays (a reconnect
   * backfill, or the buffered tail on page load); consumers suppress
   * transient reactions like completion toasts for them; the away
   * summary covers offline gaps instead.
   */
  onJobEvent?: (job: components['schemas']['Job'], phase: JobsEventPhase) => void;
}): JobsFeed {
  const queryClient: QueryClient = useQueryClient();
  const { enabled } = options;
  const factoryRef = useRef<WebSocketFactory | undefined>(options.webSocketFactory);
  const onJobEventRef = useRef(options.onJobEvent);
  onJobEventRef.current = options.onJobEvent;
  const [feed, setFeed] = useState<JobsFeed>({
    status: enabled ? 'connecting' : 'idle',
    lastEventId: undefined,
    reconnectAttempt: 0,
    resyncCount: 0,
  });

  useEffect((): (() => void) => {
    if (!enabled) return (): void => {};
    const known = knownJobs(queryClient);
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;
    // [1.0 battery DSK-14 / MA-13] the hub answers a fresh page load's
    // first hello with a resync too: that one is the initial sync, not
    // a gap, so only a resync after the feed was primed counts.
    let primed = false;
    // A resync/gap refetch that fails (a brief 503) would otherwise
    // leave the missed window unrecovered until some unrelated trigger:
    // retry it with capped backoff until the active jobs queries load.
    const refetchJobs = (): void => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      void queryClient.invalidateQueries({ queryKey: ['jobs'] }).then((): void => {
        if (disposed) return;
        const failed = queryClient
          .getQueryCache()
          .findAll({ queryKey: ['jobs'], type: 'active' })
          .some((query): boolean => query.state.status === 'error');
        if (!failed) {
          retryAttempt = 0;
          return;
        }
        const delay = Math.min(RESYNC_RETRY_BASE_MS * 2 ** Math.min(retryAttempt, 8), RESYNC_RETRY_MAX_MS);
        retryAttempt += 1;
        retryTimer = setTimeout(refetchJobs, delay);
      });
    };
    const controller = new WsBackfillController({
      url: wsEndpointUrl(),
      ...(factoryRef.current !== undefined ? { webSocketFactory: factoryRef.current } : {}),
      onEvent: (event): void => {
        // Infinite-query caches hold InfiniteData — patch every page.
        // A query still loading its first page has no data to patch:
        // the remembered snapshot is merged into that page on arrival.
        primed = true;
        const wire = eventJobToWire(event);
        known.observe(wire);
        queryClient.setQueriesData<InfiniteData<JobsPageT>>({ queryKey: ['jobs'] }, (data) =>
          data === undefined ? data : patchJobsData(data, wire),
        );
        // The hub flags replays (hello backfill, and the tail after a
        // resync — every page load): only unflagged frames are live.
        onJobEventRef.current?.(wire, event.replay === true ? 'backfill' : 'live');
        setFeed((prev) => ({
          ...prev,
          status: controller.status,
          lastEventId: controller.lastEventId,
          reconnectAttempt: controller.reconnectAttempt,
        }));
      },
      onResync: (): void => {
        retryAttempt = 0;
        refetchJobs();
        const gap = primed;
        primed = true;
        setFeed((prev) => ({
          ...prev,
          resyncCount: gap ? prev.resyncCount + 1 : prev.resyncCount,
          status: controller.status,
          lastEventId: controller.lastEventId,
          reconnectAttempt: controller.reconnectAttempt,
        }));
      },
    });
    controller.start();
    const poll = setInterval((): void => {
      setFeed((prev) => {
        const next: JobsFeed = {
          status: controller.status,
          lastEventId: controller.lastEventId,
          reconnectAttempt: controller.reconnectAttempt,
          resyncCount: prev.resyncCount,
        };
        return prev.status === next.status &&
          prev.lastEventId === next.lastEventId &&
          prev.reconnectAttempt === next.reconnectAttempt
          ? prev
          : next;
      });
    }, 500);
    return (): void => {
      disposed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      clearInterval(poll);
      controller.stop();
    };
  }, [enabled, queryClient]);

  return feed;
}

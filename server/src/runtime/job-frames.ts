/**
 * [error-mapping] Job frames carry the site display name: the WS
 * publisher every queue mutation goes through (PublishingJobQueue →
 * hub) joins `siteName` from the registry's O(1) id → name map, the
 * same join the REST job rows use. Hot path by construction — it runs
 * on every progress tick — so it reads ONLY `ModuleService.siteName`
 * (a Map rebuilt when the registry reloads), never `get()` (a full
 * summary build with synchronous catalog-receipt reads).
 */
import type { JobT } from '@fmd/contract';
import type { ModuleService } from '../api/services.js';
import type { QueueJob } from '../jobs/queue/queue.js';
import { toJobWire } from './download-lane.js';

/** The name-only registry seam (no summaries, no I/O). */
export type SiteNameLookup = Pick<ModuleService, 'siteName'>;

/** Add the registry display name to a wire row (absent = not installed). */
export function withSiteName(wire: JobT, names: SiteNameLookup): JobT {
  const siteName = names.siteName(wire.moduleId);
  return siteName !== undefined ? { ...wire, siteName } : wire;
}

/** The PublishingJobQueue callback: queue row → named wire frame → hub. */
export function jobFramePublisher(
  hub: { publish(job: JobT): unknown },
  names: SiteNameLookup,
): (job: QueueJob) => void {
  return (job: QueueJob): void => {
    hub.publish(withSiteName(toJobWire(job), names));
  };
}

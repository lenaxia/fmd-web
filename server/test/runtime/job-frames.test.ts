/**
 * [error-mapping] review R1 + R2: WebSocket job frames carry the site
 * display name, through the REAL publisher path (SqliteJobQueue →
 * PublishingJobQueue → jobFramePublisher → WsHub.publish, whose
 * JobSchema.parse must keep the field), and the lookup is the hot-path
 * O(1) id → name map:
 *
 * - no `ModuleService.get()` per frame (that builds a full summary);
 * - none of the per-summary joins run — `catalogInstalled` is the
 *   production CatalogStore.getMeta receipt stat/read (+ a catalog
 *   SHA-256 when the receipt is missing), `availability` / `preferred`
 *   the other per-row reads — so a progress tick does no filesystem I/O;
 * - the map follows a registry refresh (RefreshableModuleService, the
 *   instance bootRegistry / the module sync refresh() in assembly.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobT, WsJobEventMessageT } from '@fmd/contract';
import { WsHub } from '../../src/api/ws/hub.js';
import { PublishingJobQueue } from '../../src/runtime/download-lane.js';
import { jobFramePublisher } from '../../src/runtime/job-frames.js';
import { RefreshableModuleService } from '../../src/runtime/assembly.js';
import { UNKNOWN_AVAILABILITY } from '../../src/runtime/site-availability.js';
import { makeRegistration } from '../api/helpers.js';
import { downloadPayload, mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

const MODULE_ID = 'a'.repeat(32);

interface Rig {
  readonly queue: PublishingJobQueue;
  readonly frames: () => JobT[];
  readonly modules: RefreshableModuleService;
  readonly joins: { catalogInstalled: ReturnType<typeof vi.fn>; availability: ReturnType<typeof vi.fn>; preferred: ReturnType<typeof vi.fn> };
  readonly close: () => void;
}

const open: Rig[] = [];

function rig(names: Record<string, string>): Rig {
  const dir = mkTmpDir('job-frames-test');
  const sqlite = openHarness(dir).queue;
  const joins = {
    catalogInstalled: vi.fn((): boolean => true),
    availability: vi.fn(() => UNKNOWN_AVAILABILITY),
    preferred: vi.fn((): boolean => false),
  };
  const modules = new RefreshableModuleService(
    Object.entries(names).map(([id, name]) => makeRegistration({ id, name })),
    false,
    joins.catalogInstalled,
    joins.availability,
    joins.preferred,
  );
  const hub = new WsHub();
  const publish = vi.spyOn(hub, 'publish');
  const queue = new PublishingJobQueue(sqlite, jobFramePublisher(hub, modules));
  const r: Rig = {
    queue,
    modules,
    joins,
    frames: (): JobT[] =>
      publish.mock.results.map((result) => (result.value as WsJobEventMessageT).job),
    close: (): void => {
      hub.close();
      sqlite.close();
      rmDir(dir);
    },
  };
  open.push(r);
  return r;
}

afterEach((): void => {
  for (const r of open.splice(0)) {
    r.close();
  }
});

describe('WS job frames carry siteName (real hub/publisher path)', (): void => {
  it('every frame for an installed module carries the registry name (enqueue, claim, progress ticks)', (): void => {
    const { queue, frames } = rig({ [MODULE_ID]: 'MangaKatana' });
    const { job } = queue.enqueue(downloadPayload('https://example.invalid/manga/x/1'));
    queue.claim('download', { workerId: 'test' });
    for (let page = 1; page <= 5; page += 1) {
      queue.updateProgress(job.id, { done: page, total: 5 });
    }
    const published = frames();
    expect(published.length).toBeGreaterThanOrEqual(7);
    // the hub's JobSchema.parse kept the field on every frame
    expect(published.every((frame) => frame.siteName === 'MangaKatana')).toBe(true);
  });

  it('a frame for an uninstalled module omits siteName', (): void => {
    const { queue, frames } = rig({ ['b'.repeat(32)]: 'Other' });
    queue.enqueue(downloadPayload('https://example.invalid/manga/x/2'));
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).not.toHaveProperty('siteName');
  });
});

describe('siteName lookup is the O(1) registry map (review R1)', (): void => {
  it('no ModuleService.get() and no per-summary join (catalog receipt I/O) per frame', (): void => {
    const { queue, modules, joins, frames } = rig({ [MODULE_ID]: 'MangaKatana' });
    const get = vi.spyOn(modules, 'get');
    const list = vi.spyOn(modules, 'list');
    const { job } = queue.enqueue(downloadPayload('https://example.invalid/manga/x/3'));
    queue.claim('download', { workerId: 'test' });
    for (let page = 1; page <= 50; page += 1) {
      queue.updateProgress(job.id, { done: page, total: 50 });
    }
    expect(frames().length).toBeGreaterThanOrEqual(52);
    expect(get).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(joins.catalogInstalled).not.toHaveBeenCalled();
    expect(joins.availability).not.toHaveBeenCalled();
    expect(joins.preferred).not.toHaveBeenCalled();
  });

  it('the map follows a registry refresh: renamed, added and removed modules', (): void => {
    const { queue, modules, frames } = rig({});
    expect(modules.siteName(MODULE_ID)).toBeUndefined();
    queue.enqueue(downloadPayload('https://example.invalid/manga/x/4'));
    expect(frames().at(-1)).not.toHaveProperty('siteName');

    modules.refresh([makeRegistration({ id: MODULE_ID, name: 'MangaKatana' })]);
    expect(modules.siteName(MODULE_ID)).toBe('MangaKatana');
    queue.enqueue(downloadPayload('https://example.invalid/manga/x/5'));
    expect(frames().at(-1)?.siteName).toBe('MangaKatana');

    modules.refresh([makeRegistration({ id: MODULE_ID, name: 'MangaKatana (new)' })]);
    queue.enqueue(downloadPayload('https://example.invalid/manga/x/6'));
    expect(frames().at(-1)?.siteName).toBe('MangaKatana (new)');

    modules.refresh([]);
    expect(modules.siteName(MODULE_ID)).toBeUndefined();
  });
});

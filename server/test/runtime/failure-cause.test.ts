// @vitest-environment node
/**
 * Story 25 — typed failure causes set at the SOURCE, end to end: the
 * REAL download-lane handler under the REAL LaneRunner over a REAL
 * SQLite queue. Each scenario fails a chapter at a different source
 * (the module's hop, the module itself, an anti-bot page, the engine
 * thread, the local disk, an image transport failure exhausting its
 * retries); the `failed` row must carry that cause in `failure_cause`,
 * the wire row must expose it as `failureCause`, and the triage surface
 * must group by it — while a row recorded before the column existed
 * (no cause) still groups by its error text.
 *
 * Old behaviour: the lane wrote kind `net` for nearly everything and no
 * cause at all, so triage could only regex the message (story 05).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { WsHub } from '../../src/api/ws/hub.js';
import { ActiveDownloadRegistry, RuntimeJobService, downloadLane } from '../../src/runtime/download-lane.js';
import type { DownloadLaneDeps } from '../../src/runtime/download-lane.js';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { LaneRunner, type SqliteJobQueue } from '../../src/jobs/queue/queue.js';
import { TriageService } from '../../src/runtime/triage.js';
import type { SiteAvailabilityRecord } from '../../src/runtime/site-availability.js';
import type { ChapterModuleHooks, TaskWriter } from '../../src/jobs/download/types.js';
import type { EngineDownloadOptions, ModuleDownloadHooks } from '../../src/engine/facade.js';
import { CausedError, OutboundPolicy } from '../../src/engine/facade.js';
import type { JobFailureCause } from '@fmd/contract';
import { mkTmpDir, openHarness, rmDir } from '../jobs/helpers.js';

type Scenario = {
  readonly label: string;
  readonly moduleId: string;
  readonly expected: JobFailureCause;
  readonly hooks: () => Promise<ModuleDownloadHooks>;
};

const id = (c: string): string => c.repeat(32);

function hooksOf(partial: Partial<ChapterModuleHooks>): ModuleDownloadHooks {
  return {
    getPageNumber: async (): Promise<boolean> => false,
    getImageURL: async (): Promise<boolean> => false,
    dispose: async (): Promise<void> => undefined,
    ...partial,
  } as ModuleDownloadHooks;
}

const SCENARIOS: readonly Scenario[] = [
  {
    label: 'GetPageNumber returned false after a failed hop → network',
    moduleId: id('1'),
    expected: 'network',
    hooks: async () => hooksOf({ lastFailureCause: () => 'network' }),
  },
  {
    label: 'GetPageNumber returned false over a clean hop → module_error',
    moduleId: id('2'),
    expected: 'module_error',
    hooks: async () => hooksOf({}),
  },
  {
    label: 'a hook threw on an anti-bot page → antibot',
    moduleId: id('3'),
    expected: 'antibot',
    hooks: async () =>
      hooksOf({
        getPageNumber: async (): Promise<boolean> => {
          throw new CausedError('GetPageNumber failed: challenge', 'antibot');
        },
      }),
  },
  {
    label: 'the engine thread died while building the session → engine',
    moduleId: id('4'),
    expected: 'engine',
    hooks: async () => {
      throw new CausedError('engine thread died: exit code 1', 'engine');
    },
  },
  {
    label: 'the module could not load → module_error',
    moduleId: id('5'),
    expected: 'module_error',
    hooks: async () => {
      throw Object.assign(new Error('[string "modules/X.lua"]:3: syntax error near end'), { failureCause: 'module_error' });
    },
  },
  {
    label: 'a local filesystem error → storage',
    moduleId: id('6'),
    expected: 'storage',
    hooks: async () =>
      hooksOf({
        getPageNumber: async (): Promise<boolean> => {
          throw Object.assign(new Error("ENOSPC: no space left on device, write '/data/x'"), {
            code: 'ENOSPC',
            syscall: 'write',
          });
        },
      }),
  },
  {
    label: 'every image fails on the transport until retries are exhausted → network',
    moduleId: id('7'),
    expected: 'network',
    hooks: async () =>
      hooksOf({
        getPageNumber: async (task: TaskWriter): Promise<boolean> => {
          task.pageNumber = 1;
          task.pageLinks[0] = 'http://127.0.0.1:1/img/1.png'; // nothing listens on port 1
          return true;
        },
      }),
  },
  {
    label: 'a page image refused by our own outbound policy (host not allowed) → policy',
    moduleId: id('9'),
    expected: 'policy',
    hooks: async () =>
      hooksOf({
        getPageNumber: async (task: TaskWriter): Promise<boolean> => {
          task.pageNumber = 1;
          task.pageLinks[0] = 'http://not-allowed.invalid/img/1.png'; // refused before any lookup
          return true;
        },
      }),
  },
  {
    label: 'GetPageNumber returned false after its hop was refused by our outbound policy → policy',
    moduleId: id('a'),
    expected: 'policy',
    hooks: async () => hooksOf({ lastFailureCause: () => 'policy' }),
  },
];

async function until(cond: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) {
      throw new Error('timeout waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('typed failure causes: set at the source, persisted, grouped by triage', (): void => {
  let dir = '';
  let queue: SqliteJobQueue;
  let db: InstanceType<typeof Database>;

  beforeEach((): void => {
    dir = mkTmpDir('failure-cause-');
    queue = openHarness(dir).queue;
    db = new Database(path.join(dir, 'lib.db'));
  });

  afterEach((): void => {
    db.close();
    queue.close();
    rmDir(dir);
  });

  it('every failing source writes its cause on the failed row; triage groups by it', async (): Promise<void> => {
    const byModule = new Map(SCENARIOS.map((s) => [s.moduleId, s]));
    const deps: DownloadLaneDeps = {
      queue,
      wsHub: new WsHub(),
      library: new SqliteLibraryStore({ db, libraryRoot: path.join(dir, 'library') }),
      dataDir: dir,
      engine: { modules: (): readonly unknown[] => [] } as never,
      createHooks: (moduleId: string, _engine: EngineDownloadOptions): Promise<ModuleDownloadHooks> => {
        const scenario = byModule.get(moduleId);
        if (scenario === undefined) {
          throw new Error(`no scenario for ${moduleId}`);
        }
        return scenario.hooks();
      },
      active: new ActiveDownloadRegistry(),
      log: (): void => undefined,
      imageRetryBudget: 0,
      // the story-07 page-image policy: loopback only (no FMD_HTTP_ALLOW_HOSTS)
      outbound: (): OutboundPolicy => new OutboundPolicy({ allowedHosts: [] }),
    };
    const runner = new LaneRunner(queue, {
      maxAttempts: 1,
      lanes: { download: { ...downloadLane(deps), pollIntervalMs: 1 } },
    });
    const service = new RuntimeJobService(queue, (): boolean => false);
    const ids = SCENARIOS.map((s) =>
      service.createDownload({ moduleId: s.moduleId, mangaUrl: `https://${s.moduleId.slice(0, 1)}.example/m`, chapterLink: '/c/1' }).job.id);
    runner.start();
    try {
      await until(() => ids.every((jobId) => queue.get(jobId)?.state === 'failed'));
    } finally {
      await runner.stop();
    }

    SCENARIOS.forEach((scenario, i) => {
      const row = queue.get(ids[i] as string);
      expect({ label: scenario.label, cause: row?.failureCause }).toEqual({ label: scenario.label, cause: scenario.expected });
      // the wire row (REST + WS frames) exposes it on failed rows
      expect(service.get(ids[i] as string)?.failureCause).toBe(scenario.expected);
    });

    // A row failed BEFORE the column existed: no cause — triage keeps
    // the text classification for it.
    const legacy = service.createDownload({ moduleId: id('8'), mangaUrl: 'https://8.example/m', chapterLink: '/c/1' }).job;
    queue.transition(legacy.id, 'running');
    queue.transition(legacy.id, 'failed', {
      failureKind: 'net',
      error: "GetPageNumber failed: [string \"X.lua\"]:12: attempt to index a nil value (field 'chapter')",
    });
    expect(queue.get(legacy.id)?.failureCause).toBeUndefined();

    const availability = new Map<string, SiteAvailabilityRecord>([
      // the network failure's site is recorded dead → site_dead
      [id('1'), { status: 'unreachable', checkedAt: new Date(0).toISOString(), reason: 'connect ECONNREFUSED' }],
    ]);
    const triage = new TriageService({ jobs: service, availability: { list: () => availability } });
    const snapshot = triage.snapshot();
    const groupOf = (jobId: string): string | undefined =>
      snapshot.groups.find((g) => g.sites.some((s) => s.jobs.some((j) => j.id === jobId)))?.cause;
    expect(SCENARIOS.map((s, i) => [s.expected, groupOf(ids[i] as string)])).toEqual([
      ['network', 'site_dead'], // network + unreachable record
      ['module_error', 'module_broken'],
      ['antibot', 'antibot'],
      ['engine', 'engine_fault'],
      ['module_error', 'module_broken'],
      ['storage', 'engine_fault'],
      ['network', 'other'], // network, no record, no vocabulary
      ['policy', 'engine_fault'], // our configuration refused the image — never the site
      ['policy', 'engine_fault'], // ...nor the module, when it refused a module hop
    ]);
    expect(groupOf(legacy.id)).toBe('module_broken'); // text fallback
    // v0.6.0 audit P3: the user-visible error of a policy-refused hook
    // names the refusal (it used to read only "GetPageNumber failed").
    expect(queue.get(ids[8] as string)?.error).toMatch(/^GetPageNumber failed: a request was refused by this server's outbound policy/);
    expect(queue.get(ids[1] as string)?.error).toBe('GetPageNumber failed');
    const job = snapshot.groups.flatMap((g) => g.sites.flatMap((s) => s.jobs)).find((j) => j.id === ids[2]);
    expect(job?.failureCause).toBe('antibot');
    expect(snapshot.groups.flatMap((g) => g.sites.flatMap((s) => s.jobs)).find((j) => j.id === legacy.id)?.failureCause).toBeNull();
  }, 60_000);
});

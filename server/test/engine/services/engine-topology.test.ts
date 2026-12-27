/**
 * Story 18 — engine worker topology: a long live-scrape walk never
 * starves interactive engine work (info, chapter steps, logins).
 *
 * Before (story 13): ONE serial engine worker carried walks AND every
 * interactive op; a walk yielded between pages, so a queued info /
 * download step still waited for the page in flight (up to the 15 s hop
 * budget, or a 65 s anti-bot solve) — and a walk could not be
 * cancelled. Now: a dedicated WALK thread runs walks only, the
 * interactive thread runs everything else, both over ONE main-side jar
 * ledger (the module cookie jar stays owned by the main thread; deltas
 * from either thread land in completion order), and a walk stops
 * issuing module HTTP once its browsing client goes away.
 *
 * Everything runs through the production seam (`offloadEngineSubstrate`
 * + real EngineThread workers + wasmoon) against origins in a separate
 * process, so every measured delay is the engine's.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EngineJarLedger,
  EngineThread,
  offloadEngineSubstrate,
} from '../../../src/engine/services/engine-thread.js';
import { createLuaHostFactory } from '../../../src/engine/lua/host.js';
import { EgressPolicy } from '../../../src/engine/shims/http-egress.js';
import { SyncHostGate } from '../../../src/engine/shims/http-hostgate.js';
import { ModuleStateService, type ModuleSharedState } from '../../../src/engine/state/module-state.js';
import { createModuleRuntime, type ModuleRuntime } from '../../../src/engine/services/module-runtime.js';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';
import type { TaskWriter } from '../../../src/engine/services/download-ports.js';
import {
  OTHER_PROBE_ID,
  PROBE_ID,
  probeRegistration,
  startLagProbe,
  startProbeOrigin,
  type ProbeOrigin,
} from './engine-state-fixture.js';

/** The walk's per-page hop (the AC: >= 500 ms). */
const SLOW_MS = 500;
/** The long walk (the AC: >= 20 pages) — 24 pages + the count hop = 12.5 s. */
const LONG_PAGES = 24;
const MAX_LAG_MS = 50;
/** Samples per latency measurement (median: robust to one CPU hiccup on the shared quota). */
const SAMPLES = 5;
/** Gap between during-walk samples so they straddle page boundaries. */
const SAMPLE_GAP_MS = 300;

let walkOrigin: ProbeOrigin;
let otherOrigin: ProbeOrigin;
let ledger: EngineJarLedger;
let interactive: EngineThread;
let walkThread: EngineThread;
let substrate: ModuleRuntime;

const THREAD = { allowedHosts: [] as string[], egressAllow: ['127.0.0.1'] };

beforeAll(async (): Promise<void> => {
  walkOrigin = await startProbeOrigin(SLOW_MS, LONG_PAGES, PROBE_ID);
  otherOrigin = await startProbeOrigin(SLOW_MS, 3, OTHER_PROBE_ID);
  ledger = new EngineJarLedger();
  interactive = new EngineThread({ ...THREAD, jarLedger: ledger, name: 'test-engine' });
  walkThread = new EngineThread({ ...THREAD, jarLedger: ledger, name: 'test-engine-walk' });
  await Promise.all([interactive.call('ping'), walkThread.call('ping')]);
  substrate = offloadEngineSubstrate(createModuleRuntime(), interactive, { walkThread });
}, 30_000);

afterAll((): void => {
  interactive.dispose();
  walkThread.dispose();
  walkOrigin.stop();
  otherOrigin.stop();
});

function optionsFor(origin: ProbeOrigin, id: string, moduleState: (id: string) => Promise<ModuleSharedState>) {
  return {
    luaRoot: origin.luaRoot,
    hostFactory: createLuaHostFactory(),
    modules: (): readonly RegistrationRecord[] => [probeRegistration(origin.base, id)],
    transport: { send: (): never => { throw new Error('main-thread transport must not be used'); } },
    egress: new EgressPolicy({ allow: ['127.0.0.1'] }),
    moduleState,
  };
}

async function until(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await predicate())) {
    if (performance.now() > deadline) {
      throw new Error('condition not reached');
    }
    await new Promise<void>((resolve): void => {
      setTimeout(resolve, 20);
    });
  }
}

const sawPath = (origin: ProbeOrigin, path: string) => async (): Promise<boolean> =>
  (await origin.seen()).some((r) => r.path === path);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

async function timed(op: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  await op();
  return performance.now() - started;
}

describe('story 18: a long walk on the walk thread never blocks interactive ops', (): void => {
  it(`info + a chapter-image op for another module stay within 2x standalone latency during a ${String(LONG_PAGES)}-page x ${String(SLOW_MS)} ms walk`, async (): Promise<void> => {
    const states = new ModuleStateService();
    const moduleState = (id: string): Promise<ModuleSharedState> => states.forModule(id);
    const otherOpts = optionsFor(otherOrigin, OTHER_PROBE_ID, moduleState);
    const info = substrate.createInfoService(otherOpts);
    const hooks = await substrate.createDownloadHooks(OTHER_PROBE_ID, otherOpts);
    const chapter = `${otherOrigin.base}/manga/probe/c001`;
    const task: TaskWriter = { pageLinks: [], pageContainerLinks: [], fileNames: [], pageNumber: 0, link: chapter };
    const infoOp = async (): Promise<void> => {
      const result = await info.getInfo(OTHER_PROBE_ID, `${otherOrigin.base}/manga/plain`);
      expect(result.title).toBe('Probe Title');
    };
    const imageOp = async (): Promise<void> => {
      await expect(hooks.getImageURL(task, 0, chapter)).resolves.toBe(true);
    };
    try {
      // Warm-up (GetPageNumber sizes the chapter's PageLinks), then the
      // standalone baselines (nothing else running).
      await expect(hooks.getPageNumber(task, chapter)).resolves.toBe(true);
      await infoOp();
      await imageOp();
      expect(task.pageLinks[0]).toBe(`${otherOrigin.base}/img/1.png`);
      const infoAlone: number[] = [];
      const imageAlone: number[] = [];
      for (let i = 0; i < SAMPLES; i += 1) {
        infoAlone.push(await timed(infoOp));
        imageAlone.push(await timed(imageOp));
      }

      // The long walk for module A, on the walk thread.
      await walkOrigin.reset();
      const walker = substrate.createDirectoryWalker({
        ...optionsFor(walkOrigin, PROBE_ID, moduleState),
        hostGate: new SyncHostGate({ limit: 4 }),
      });
      let walkDone = 0;
      const walking = walker.walk(PROBE_ID).then((entries): readonly unknown[] => {
        walkDone = performance.now();
        return entries;
      });
      // Measure once the walk is well inside its page loop.
      await until(sawPath(walkOrigin, '/dir/page-0'));
      const lag = startLagProbe();
      const infoDuring: number[] = [];
      const imageDuring: number[] = [];
      // Spread over several page boundaries (where the walk's own engine
      // work runs), not just inside one hop.
      for (let i = 0; i < SAMPLES; i += 1) {
        infoDuring.push(await timed(infoOp));
        imageDuring.push(await timed(imageOp));
        await new Promise<void>((resolve): void => {
          setTimeout(resolve, SAMPLE_GAP_MS);
        });
      }
      const worstLag = await lag.stop();
      expect(walkDone).toBe(0); // every sample ran while the walk was still running
      const pagesSoFar = (await walkOrigin.seen()).length;

      console.info(
        `[engine-topology] info alone=${infoAlone.map((v) => v.toFixed(0)).join('/')} ms `
        + `during=${infoDuring.map((v) => v.toFixed(0)).join('/')} ms; `
        + `image alone=${imageAlone.map((v) => v.toFixed(0)).join('/')} ms `
        + `during=${imageDuring.map((v) => v.toFixed(0)).join('/')} ms; `
        + `walk hops so far=${String(pagesSoFar)}; main-loop worst lag=${worstLag.toFixed(1)} ms`,
      );
      expect(median(infoDuring)).toBeLessThan(2 * median(infoAlone));
      expect(median(imageDuring)).toBeLessThan(2 * median(imageAlone));
      // Not one sample sat behind a whole walk hop (the pre-18 shape
      // waited for the page in flight: >= SLOW_MS each).
      expect(Math.max(...infoDuring, ...imageDuring)).toBeLessThan(SLOW_MS);
      expect(worstLag).toBeLessThan(MAX_LAG_MS);

      const entries = await walking;
      expect(entries).toHaveLength(LONG_PAGES);
    } finally {
      await hooks.dispose();
    }
  }, 90_000);

  it('cookie deltas for ONE module from both threads apply in completion order against the one main-side jar', async (): Promise<void> => {
    const pages = 8;
    const origin = await startProbeOrigin(300, pages, PROBE_ID);
    try {
      const states = new ModuleStateService();
      const moduleState = (id: string): Promise<ModuleSharedState> => states.forModule(id);
      const jar = (await states.forModule(PROBE_ID)).cookies;
      jar.set('sid', 'v1');
      jar.set('keep', 'k');
      const opts = optionsFor(origin, PROBE_ID, moduleState);
      const walker = substrate.createDirectoryWalker(opts);
      const info = substrate.createInfoService(opts);
      let walkDone = 0;
      const walking = walker.walk(PROBE_ID).then((entries): readonly unknown[] => {
        walkDone = performance.now();
        return entries;
      });
      await until(sawPath(origin, '/dir/page-0'));
      // Interactive thread rotates the session cookie mid-walk …
      await info.getInfo(PROBE_ID, `${origin.base}/manga/quickrot-mid-walk`);
      expect(jar.get('sid')).toBe('v2');
      await until(async () => (await origin.seen()).some((r) => r.path.startsWith('/dir/page-') && r.cookie.includes('sid=v2')));
      // … then the site deletes it.
      await info.getInfo(PROBE_ID, `${origin.base}/manga/expire-mid-walk`);
      expect(walkDone).toBe(0);
      expect(await walking).toHaveLength(pages);
      await ledger.settled();
      const seen = await origin.seen();
      const walkPages = seen.filter((r) => r.path.startsWith('/dir/page-'));
      // The walk read the jar between pages: first v1, then v2, then
      // the deletion — never a regression to an older value.
      const order = walkPages.map((r) => (r.cookie.includes('sid=v2') ? 2 : r.cookie.includes('sid=v1') ? 1 : 3));
      expect(order[0]).toBe(1);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(walkPages.at(-1)?.cookie).toBe('keep=k');
      // The walk thread's delta (it wrote nothing) never resurrected v1/v2.
      expect(jar.snapshotSync().entries).toEqual({ keep: 'k' });
    } finally {
      origin.stop();
    }
  }, 60_000);

  it('a cancelled walk stops issuing requests, rejects walk_cancelled and frees the walk thread', async (): Promise<void> => {
    const pages = 20;
    const origin = await startProbeOrigin(SLOW_MS, pages, PROBE_ID);
    try {
      const states = new ModuleStateService();
      const walker = substrate.createDirectoryWalker(optionsFor(origin, PROBE_ID, (id) => states.forModule(id)));
      const controller = new AbortController();
      const walking = walker.walk(PROBE_ID, { signal: controller.signal });
      const settled = walking.then(
        (): string => 'resolved',
        (cause: unknown): unknown => cause,
      );
      await until(sawPath(origin, '/dir/page-1'));
      const atCancel = (await origin.seen()).length;
      const cancelledAt = performance.now();
      controller.abort();
      const outcome = await settled;
      const settleMs = performance.now() - cancelledAt;
      expect(outcome).toMatchObject({ name: 'CatalogFallbackError', kind: 'walk_cancelled' });
      // At most the hop already in flight finishes (synchronous hops are
      // not pre-empted), then the walk ends.
      expect(settleMs).toBeLessThan(SLOW_MS + 1_000);
      // No request after the cancel: wait several hop-lengths and count.
      await new Promise<void>((resolve): void => {
        setTimeout(resolve, 4 * SLOW_MS);
      });
      const after = await origin.seen();
      expect(after.length).toBeLessThanOrEqual(atCancel + 1);
      expect(after.length).toBeLessThan(pages + 1);
      expect(walkThread.inFlight).toBe(0);

      // A cancel before the walk starts issues nothing at all.
      await origin.reset();
      const early = new AbortController();
      early.abort();
      await expect(walker.walk(PROBE_ID, { signal: early.signal })).rejects.toMatchObject({ kind: 'walk_cancelled' });
      expect(await origin.seen()).toEqual([]);
    } finally {
      origin.stop();
    }
  }, 60_000);

  it('an idle walk thread retires (frees its engine) and respawns on the next walk', async (): Promise<void> => {
    const origin = await startProbeOrigin(20, 2, PROBE_ID);
    const retiring = new EngineThread({ ...THREAD, jarLedger: ledger, idleRetireMs: 200 });
    try {
      const sub = offloadEngineSubstrate(createModuleRuntime(), interactive, { walkThread: retiring });
      const states = new ModuleStateService();
      const walker = sub.createDirectoryWalker(optionsFor(origin, PROBE_ID, (id) => states.forModule(id)));
      expect(await walker.walk(PROBE_ID)).toHaveLength(2);
      expect(retiring.running).toBe(true);
      await until(async () => !retiring.running, 5_000);
      expect(await walker.walk(PROBE_ID)).toHaveLength(2);
      expect(retiring.spawns).toBe(2);
    } finally {
      retiring.dispose();
      origin.stop();
    }
  }, 60_000);
});

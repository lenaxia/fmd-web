import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BootstrapRunner,
  bootstrapBackoffMs,
  DEFAULT_BOOTSTRAP_RETRY_INITIAL_MS,
  DEFAULT_BOOTSTRAP_RETRY_MAX_MS,
} from '../../src/runtime/bootstrap.js';

/**
 * Supervised bootstrap retry (operator review F13 / F-bootstrap). Pre-fix
 * runtime-entry.ts tried 3 times 1.5 s apart, logged "giving up — /readyz
 * stays 503" and never tried again — while /healthz (the Docker
 * HEALTHCHECK) stayed green, so `restart: unless-stopped` never kicked
 * in. A transient first-boot outage left the container healthy and
 * permanently unready. `runUntilDone()` retries indefinitely with
 * capped exponential backoff until done or cancel() (SIGTERM), and
 * /readyz carries the last failure + countdown.
 *
 * Every test here fails on the old code (no runUntilDone / no backoff).
 */

interface Harness {
  readonly runner: BootstrapRunner;
  readonly logs: string[];
  /** syncModules invocation count. */
  calls: () => number;
  /** readiness reasons observed INSIDE syncModules (attempt in flight). */
  readonly inFlightReasons: string[];
}

const dirs: string[] = [];

afterEach((): void => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Upstream that fails `failures` times ('fetch failed', the reviewer's
 * ops-review-nonet.log text), then recovers. */
function harness(failures: number): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), 'fmd-bootstrap-retry-'));
  dirs.push(dataDir);
  const logs: string[] = [];
  const inFlightReasons: string[] = [];
  let calls = 0;
  const runner: BootstrapRunner = new BootstrapRunner({
    dataDir,
    syncModules: async () => {
      calls += 1;
      inFlightReasons.push(runner.readiness().reason ?? '');
      if (calls <= failures) {
        throw new Error('fetch failed');
      }
      return { sha: 'a'.repeat(40), report: { modules: 3 } };
    },
    bootRegistry: async () => ({ source: 'sweep', modules: 3 }),
    syncCatalog: async () => ({ state: 'updated' }),
    checkCatalogUpdates: async () => ({ changed: false, headSha: 'b'.repeat(40) }),
    catalogIds: [],
    log: (message): void => {
      logs.push(message);
    },
  });
  return { runner, logs, calls: (): number => calls, inFlightReasons };
}

describe('bootstrapBackoffMs — capped exponential', (): void => {
  it('doubles from the initial delay and never exceeds the cap', (): void => {
    expect(DEFAULT_BOOTSTRAP_RETRY_INITIAL_MS).toBe(1_500);
    expect(DEFAULT_BOOTSTRAP_RETRY_MAX_MS).toBe(60_000);
    const seq = [1, 2, 3, 4, 5, 6, 7, 8, 50, 10_000].map((n) => bootstrapBackoffMs(n));
    expect(seq).toEqual([1_500, 3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000, 60_000]);
  });
});

describe('BootstrapRunner.runUntilDone — retries indefinitely with capped backoff', (): void => {
  it('keeps retrying past the old 3-attempt limit and reaches done when upstream recovers', async (): Promise<void> => {
    // 7 consecutive failures: the old loop gave up after 3.
    const h = harness(7);
    const delays: number[] = [];
    const backoffReasons: string[] = [];
    const done = await h.runner.runUntilDone({
      initialDelayMs: 10,
      maxDelayMs: 80,
      now: (): number => 0,
      sleep: async (ms: number): Promise<void> => {
        delays.push(ms);
        // /readyz while backing off: 503 with the failure + countdown.
        backoffReasons.push(h.runner.readiness().reason ?? '');
        expect(h.runner.readiness().ready).toBe(false);
      },
    });

    expect(done).toBe(true);
    expect(h.runner.isDone).toBe(true);
    expect(h.runner.readiness()).toEqual({ ready: true });
    expect(h.calls()).toBe(8);
    // Capped exponential: 10, 20, 40, 80 then pinned at the cap.
    expect(delays).toEqual([10, 20, 40, 80, 80, 80, 80]);

    // The reason is exposed on /readyz while waiting …
    expect(backoffReasons[0]).toBe(
      'bootstrap failed (attempt 1): fetch failed — retrying in 1s (capped backoff; retries until it succeeds)',
    );
    expect(backoffReasons[6]).toContain('bootstrap failed (attempt 7): fetch failed');
    // … and while the next attempt is in flight (last failure kept).
    expect(h.inFlightReasons[0]).toBe('bootstrap: modules…');
    expect(h.inFlightReasons[7]).toBe('bootstrap: modules… (attempt 8; last failure: fetch failed)');

    expect(h.logs).toContainEqual(
      'bootstrap: attempt 1 failed — retrying in 10ms (capped exponential backoff, max 80ms; /readyz carries the reason)',
    );
    expect(h.logs).toContainEqual('bootstrap: retrying (attempt 8)');
    expect(h.logs).toContainEqual(expect.stringContaining('bootstrap: done'));
    expect(h.logs.some((l) => l.includes('giving up'))).toBe(false);
  });

  it('the /readyz countdown tracks the scheduled retry', async (): Promise<void> => {
    const h = harness(1);
    let clock = 1_000_000;
    const reasons: string[] = [];
    await h.runner.runUntilDone({
      initialDelayMs: 30_000,
      now: (): number => clock,
      sleep: async (): Promise<void> => {
        reasons.push(h.runner.readiness().reason ?? '');
        clock += 12_500;
        reasons.push(h.runner.readiness().reason ?? '');
      },
    });
    expect(reasons[0]).toContain('retrying in 30s');
    expect(reasons[1]).toContain('retrying in 18s');
    expect(h.runner.isDone).toBe(true);
  });

  it('first-try success: no retry, no backoff', async (): Promise<void> => {
    const h = harness(0);
    const delays: number[] = [];
    const done = await h.runner.runUntilDone({
      sleep: async (ms: number): Promise<void> => {
        delays.push(ms);
      },
    });
    expect(done).toBe(true);
    expect(delays).toEqual([]);
    expect(h.calls()).toBe(1);
  });

  it('SIGTERM (cancel) during a backoff wait wakes the sleep and stops retrying', async (): Promise<void> => {
    const h = harness(Number.POSITIVE_INFINITY);
    let sleeping: () => void = (): void => undefined;
    const enteredSleep = new Promise<void>((resolve): void => {
      sleeping = resolve;
    });
    const pending = h.runner.runUntilDone({
      initialDelayMs: 60_000,
      // A sleep that never resolves on its own: only cancel() can end it.
      sleep: (): Promise<void> => {
        sleeping();
        return new Promise<void>((): void => undefined);
      },
    });
    await enteredSleep;
    expect(h.runner.readiness().reason).toContain('retrying in');
    h.runner.cancel();
    await expect(pending).resolves.toBe(false);
    expect(h.calls()).toBe(1);
    expect(h.runner.readiness()).toEqual({ ready: false, reason: 'bootstrap cancelled (shutdown)' });
  });

  it('cancel() before the first attempt: no upstream call at all', async (): Promise<void> => {
    const h = harness(0);
    h.runner.cancel();
    await expect(h.runner.runUntilDone()).resolves.toBe(false);
    expect(h.calls()).toBe(0);
  });

  it('a single run() keeps its pre-existing failure readiness (no retry loop, no countdown)', async (): Promise<void> => {
    const h = harness(1);
    await h.runner.run();
    expect(h.runner.readiness()).toEqual({ ready: false, reason: 'bootstrap failed: fetch failed' });
  });
});

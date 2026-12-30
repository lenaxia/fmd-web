/**
 * Story 68 audit (the "an exception skips re-arming" class) for the
 * download lane's boot gate: the gate re-polls `ready()` on a timer and
 * tells `onHold` / `onOpen` (log hooks). A throw from any of them used
 * to skip the re-poll (or the start) — from a timer tick an uncaught
 * exception — and the lane never claimed a job.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LaneRunner } from '../../src/jobs/queue/queue.js';
import { BootGatedLaneRunner } from '../../src/runtime/download-lane.js';
import { mkTmpDir, openHarness, rmDir, type QueueHarness } from '../jobs/helpers.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let dir = '';
let harness: QueueHarness;

beforeEach((): void => {
  dir = mkTmpDir('lane-gate-seams');
  harness = openHarness(dir);
});

afterEach((): void => {
  vi.restoreAllMocks();
  harness.queue.close();
  rmDir(dir);
});

describe('BootGatedLaneRunner — throwing gate seams never strand the lane (story 68)', (): void => {
  it('a throwing onHold, a throwing ready() and a throwing onOpen: the lane still starts once ready', async (): Promise<void> => {
    const started = vi.spyOn(LaneRunner.prototype, 'start').mockImplementation((): void => undefined);
    let polls = 0;
    const runner = new BootGatedLaneRunner(harness.queue, { lanes: {} }, {
      ready: (): boolean => {
        polls += 1;
        if (polls === 2) {
          throw new Error('ready() blew up');
        }
        return polls >= 4;
      },
      pollMs: 5,
      onHold: (): void => {
        throw new Error('log sink EPIPE');
      },
      onOpen: (): void => {
        throw new Error('log sink EPIPE');
      },
    });
    // on 528c1fd: start() throws "log sink EPIPE" and no re-poll is armed
    expect(() => {
      runner.start();
    }).not.toThrow();
    for (let i = 0; i < 100 && started.mock.calls.length === 0; i += 1) {
      await sleep(10);
    }
    expect(polls).toBeGreaterThanOrEqual(4);
    expect(started).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it('a ready() that keeps throwing is told once per streak, never once per poll (story 75)', async (): Promise<void> => {
    const started = vi.spyOn(LaneRunner.prototype, 'start').mockImplementation((): void => undefined);
    // throw ×3, not ready, throw ×2, ready
    const script: Array<boolean | Error> = [
      new Error('a'),
      new Error('b'),
      new Error('c'),
      false,
      new Error('d'),
      new Error('e'),
      true,
    ];
    let polls = 0;
    const errors: string[] = [];
    const runner = new BootGatedLaneRunner(harness.queue, { lanes: {} }, {
      ready: (): boolean => {
        const step = script[Math.min(polls, script.length - 1)];
        polls += 1;
        if (step instanceof Error) {
          throw step;
        }
        return step === true;
      },
      pollMs: 1,
      onReadyError: (error): void => {
        errors.push((error as Error).message);
        throw new Error('log sink EPIPE');
      },
    });
    runner.start();
    for (let i = 0; i < 200 && started.mock.calls.length === 0; i += 1) {
      await sleep(5);
    }
    expect(started).toHaveBeenCalledTimes(1);
    expect(errors).toEqual(['a', 'd']);
    await runner.stop();
  });
});

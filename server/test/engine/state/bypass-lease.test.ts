/**
 * Story 48 — the per-module anti-bot solve lease (bypass-lease.ts), the
 * edges the two-thread integration test (engine-solve-lease.test.ts)
 * does not reach: a waiter's own bound, a dead holder's reclaim, and a
 * failed solve releasing the lease.
 */
import { describe, expect, it } from 'vitest';
import {
  BypassTimeoutError,
  BypassUpstreamError,
  type BypassExecutorPort,
  type BypassSolution,
} from '../../../src/engine/sidecar/bypass-adapter.js';
import {
  bypassLeaseHolder,
  createBypassLeaseCells,
  ModuleBypassLeases,
  releaseBypassLeaseOwner,
  withSolveLease,
} from '../../../src/engine/state/bypass-lease.js';

const SOLUTION: BypassSolution = {
  url: 'https://site.example/',
  status: 200,
  headers: {},
  body: '<html>page</html>',
  cookies: [],
  userAgent: 'UA/1',
};

function executor(solveSync: () => BypassSolution): BypassExecutorPort & { calls: number } {
  const port = {
    calls: 0,
    health: async (): Promise<boolean> => true,
    solve: async (): Promise<BypassSolution> => SOLUTION,
    solveSync: (): BypassSolution => {
      port.calls += 1;
      return solveSync();
    },
    dispose: (): void => undefined,
  };
  return port;
}

describe('bypass solve lease (EngineState F6)', (): void => {
  it('the holder solves and frees the lease; a solve that throws frees it too', (): void => {
    const cells = createBypassLeaseCells();
    const ok = withSolveLease(executor(() => SOLUTION), cells, { owner: 2, waitMs: 1000 });
    expect(ok.solveSync({ url: 'https://site.example/a' })).toEqual(SOLUTION);
    expect(bypassLeaseHolder(cells)).toBe(0);
    const failing = withSolveLease(
      executor(() => {
        throw new BypassUpstreamError('challenge not solved');
      }),
      cells,
      { owner: 3, waitMs: 1000 },
    );
    expect(() => failing.solveSync({ url: 'https://site.example/b' })).toThrow(BypassUpstreamError);
    expect(bypassLeaseHolder(cells)).toBe(0);
  });

  it('a waiter never waits past its own bound, and never solves while the lease is held', (): void => {
    const cells = createBypassLeaseCells();
    Atomics.store(cells.control, 0, 7); // another thread holds it (and never ends)
    const port = executor(() => SOLUTION);
    const waiter = withSolveLease(port, cells, { owner: 2, waitMs: 120 });
    const started = Date.now();
    expect(() => waiter.solveSync({ url: 'https://site.example/' })).toThrow(BypassTimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(port.calls).toBe(0);
  });

  it("a dead holder's lease is reclaimed (only for that owner) and the next caller solves", (): void => {
    const leases = new ModuleBypassLeases();
    const cells = leases.cellsFor('m');
    expect(leases.cellsFor('m')).toBe(cells);
    Atomics.store(cells.control, 0, 9);
    expect(releaseBypassLeaseOwner(cells, 4)).toBe(false);
    expect(bypassLeaseHolder(cells)).toBe(9);
    expect(leases.releaseOwner(9)).toBe(1);
    expect(bypassLeaseHolder(cells)).toBe(0);
    const port = executor(() => SOLUTION);
    expect(withSolveLease(port, cells, { owner: 2, waitMs: 100 }).solveSync({ url: 'https://site.example/' })).toEqual(SOLUTION);
    expect(port.calls).toBe(1);
  });
});

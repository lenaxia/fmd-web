/**
 * tla/EngineState F9 regression: a worker that exits with code 0 must
 * fail every pending RPC (it used to forget the worker and leave every
 * awaiting info/chapter op — and the job holding it — hanging forever).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { EngineThread } from '../../../src/engine/services/engine-thread.js';
import { connectionQueueActive, moduleConnectionQueues } from '../../../src/engine/state/connection-queue.js';

const dir = mkdtempSync(join(tmpdir(), 'engine-thread-exit-'));
afterAll((): void => {
  rmSync(dir, { recursive: true, force: true });
});

function stubWorker(code: number): string {
  const file = join(dir, `exit-${String(code)}.mjs`);
  writeFileSync(
    file,
    `export function startEngineWorkerThread(port) { port.on('message', () => process.exit(${String(code)})); }\n`,
  );
  return pathToFileURL(file).href;
}

describe('EngineState F9: any worker exit fails the pending RPCs', (): void => {
  it.each([0, 1])('exit code %i rejects the in-flight op (and the next op respawns)', async (code): Promise<void> => {
    const thread = new EngineThread({ allowedHosts: [], egressAllow: [], workerModuleUrl: stubWorker(code) });
    try {
      await expect(thread.call('ping')).rejects.toThrow(`engine thread died: exit code ${String(code)}`);
      await expect(thread.call('ping')).rejects.toThrow('engine thread died');
    } finally {
      thread.dispose();
    }
  }, 30_000);
});

describe('story 25: a worker that dies holding MaxConnectionLimit slots gives them back', (): void => {
  it('the dead worker\'s slots are reclaimed and its ops fail with cause engine', async (): Promise<void> => {
    const file = join(dir, 'die-holding.mjs');
    writeFileSync(
      file,
      `import { threadId } from 'node:worker_threads';
export function startEngineWorkerThread(port) {
  port.on('message', (message) => {
    const cells = message.deps.connectionQueue;
    // take a slot exactly like the transport wrapper (owner = threadId + 1)
    Atomics.compareExchange(cells, 2, 0, threadId + 1);
    process.exit(1); // dies mid-request: never releases
  });
}
`,
    );
    const cells = moduleConnectionQueues.cellsFor('f'.repeat(32), 1) as Int32Array;
    const thread = new EngineThread({ allowedHosts: [], egressAllow: [], workerModuleUrl: pathToFileURL(file).href });
    try {
      await expect(thread.call('info.get', { deps: { connectionQueue: cells } })).rejects.toMatchObject({
        failureCause: 'engine',
        message: expect.stringContaining('engine thread died') as unknown as string,
      });
      expect(connectionQueueActive(cells)).toBe(0);
    } finally {
      thread.dispose();
    }
  }, 30_000);
});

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

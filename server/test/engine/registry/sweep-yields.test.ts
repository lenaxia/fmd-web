import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ModuleSyncService } from '../../../src/engine/registry/module-sync.js';
import type { LuaHostFactory } from '../../../src/engine/contract.js';
import { mkTmpDir, rmDir } from '../../jobs/helpers.js';

/**
 * PR #18 review: the startup registry sweep (~450 Init passes on the
 * main thread) awaited only microtasks between files, so timers, I/O
 * and a SIGTERM waited for the WHOLE sweep (/healthz 3.6 s, SIGTERM at
 * +1.5 s handled at +3.1 s). The sweep now yields one macrotask turn
 * per file. A fake host whose Init pass is 2 ms of synchronous work
 * stands in for wasmoon; a repeating timer counts how often the event
 * loop ran during the sweep.
 */

const FILES = 60;
const dir = mkTmpDir('sweep-yields');
mkdirSync(join(dir, 'modules'), { recursive: true });
for (let i = 0; i < FILES; i += 1) {
  writeFileSync(join(dir, 'modules', `M${String(i).padStart(3, '0')}.lua`), '-- fake\n');
}

afterAll((): void => {
  rmDir(dir);
});

function busyWait(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // synchronous Init work, like a wasmoon DoString
  }
}

const fakeFactory = {
  createHost: () => ({
    registry: {
      loadFile: async (): Promise<never[]> => {
        busyWait(2);
        return [];
      },
    },
    dispose: async (): Promise<void> => undefined,
  }),
  createChunkCache: (): never => {
    throw new Error('not used');
  },
} as unknown as LuaHostFactory;

describe('the registry sweep yields to the event loop between files', (): void => {
  it('timers run during the sweep (a SIGTERM / health probe is not held for the whole sweep)', async (): Promise<void> => {
    const sync = new ModuleSyncService({ luaRoot: dir, hostFactory: fakeFactory });
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      ticks += 1;
      if (running) {
        setTimeout(tick, 0);
      }
    };
    setTimeout(tick, 0);
    const result = await sync.sweep();
    running = false;
    expect(result.files).toHaveLength(FILES);
    // ≥ 2 ms per file → each per-file yield finds the 1 ms timer due;
    // without the yield the loop never turns (0 ticks).
    expect(ticks).toBeGreaterThanOrEqual(FILES / 2);
  });
});

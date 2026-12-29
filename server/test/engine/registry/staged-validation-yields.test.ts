import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { validateStagedLuaTree } from '../../../src/engine/registry/staged-validation.js';
import { createMemoryLogger } from '../../../src/engine/lua/logger.js';
import type { LuaHostFactory } from '../../../src/engine/contract.js';
import { mkTmpDir, rmDir } from '../../jobs/helpers.js';

/**
 * Story 46 (P3): the first-run staged validation runs one synchronous
 * Init pass per module file on the main thread. Like the registry sweep
 * (story 38, sweep-yields.test.ts) it must yield a macrotask turn per
 * file, or /healthz stalls ~3.4 s on first boot. A fake host whose Init
 * pass is 2 ms of synchronous work stands in for wasmoon; a repeating
 * timer counts how often the event loop ran during the validation.
 */

const FILES = 60;
const dir = mkTmpDir('staged-validation-yields');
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
      loadFile: async (file: string): Promise<{ id: string; name: string; sourceFile: string }[]> => {
        busyWait(2);
        return [{ id: file, name: file, sourceFile: file }];
      },
    },
    dispose: async (): Promise<void> => undefined,
  }),
  createChunkCache: () => ({ get: async (): Promise<void> => undefined }),
} as unknown as LuaHostFactory;

describe('the first-run staged validation yields to the event loop between files', (): void => {
  it('timers run during the validation (a health probe is not held for the whole pass)', async (): Promise<void> => {
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      ticks += 1;
      if (running) {
        setTimeout(tick, 0);
      }
    };
    setTimeout(tick, 0);
    const result = await validateStagedLuaTree(dir, createMemoryLogger(), { hostFactory: fakeFactory });
    running = false;
    expect(result.inventory).toHaveLength(FILES);
    // ≥ 2 ms per file → each per-file yield finds the 1 ms timer due;
    // without the yield the loop never turns (0 ticks).
    expect(ticks).toBeGreaterThanOrEqual(FILES / 2);
  });
});

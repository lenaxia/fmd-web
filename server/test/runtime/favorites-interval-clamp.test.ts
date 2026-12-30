/**
 * Story 75 item 3 (1.0-docs-audit.md P2-3): FMD_FAVORITE_INTERVAL_MS is
 * in ms but the setting is whole minutes. A value under 30 s used to
 * round to 0 minutes — "scheduled checks off" — without a word. It is now
 * clamped to the 1-minute minimum with a startup warning. Real assembly,
 * offline stub substrate.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildRuntime } from '../../src/runtime/assembly.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import { BootGatedStub, bootGateConfig, type StubRuntime } from './boot-gated-stub.js';

let dataDir = '';
let rt: StubRuntime | undefined;

afterEach(async (): Promise<void> => {
  await rt?.dispose();
  rt = undefined;
  rmDir(dataDir);
});

async function bootWithEnvInterval(favoriteIntervalMs: number, logs: string[]): Promise<StubRuntime> {
  dataDir = mkTmpDir('fav-interval-clamp');
  rt = await buildRuntime({
    config: { ...bootGateConfig(dataDir), favoriteIntervalMs },
    log: (message: string): void => {
      logs.push(message);
    },
    version: '0.0.0-fav-interval',
    substrate: new BootGatedStub(() => 'http://127.0.0.1:9', { registryReleased: true }),
  });
  return rt;
}

async function intervalMinutes(runtime: StubRuntime): Promise<number> {
  const res = await runtime.app.inject({ method: 'GET', url: '/api/settings' });
  expect(res.statusCode).toBe(200);
  return (res.json() as { favorites: { intervalMinutes: number } }).favorites.intervalMinutes;
}

describe('FMD_FAVORITE_INTERVAL_MS below the 1 min minimum', (): void => {
  it('10 s: clamped to 1 min with a startup warning — scheduled checks stay on', async (): Promise<void> => {
    const logs: string[] = [];
    const runtime = await bootWithEnvInterval(10_000, logs);
    expect(runtime.favoritesScheduler.defaultIntervalMs()).toBe(60_000);
    expect(await intervalMinutes(runtime)).toBe(1);
    expect(logs.filter((line) => line.includes('FMD_FAVORITE_INTERVAL_MS'))).toEqual([
      'favorites: warning: FMD_FAVORITE_INTERVAL_MS=10000 is below the 1 min minimum — using 1 min',
    ]);
  });

  it('5 min: used as is, no warning', async (): Promise<void> => {
    const logs: string[] = [];
    const runtime = await bootWithEnvInterval(5 * 60_000, logs);
    expect(runtime.favoritesScheduler.defaultIntervalMs()).toBe(5 * 60_000);
    expect(logs.some((line) => line.includes('FMD_FAVORITE_INTERVAL_MS'))).toBe(false);
  });
});

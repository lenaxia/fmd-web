/**
 * TLA+ SyncInstall finding F1 (tla/SyncInstall/README.md) — FIXED.
 *
 * The installBlob tmp nonce used to be `${Date.now()}-${process.pid}`: two
 * concurrent syncs of the SAME catalog id whose downloads finished in the
 * same millisecond shared `tmp/<id>.<nonce>.x/`, and worker A hashed +
 * renamed a file worker B's `7zz -aoa` was still truncating/writing — a
 * partial catalog went live with a receipt sha that never matched it.
 *
 * Now (a) syncs of one id are single-flight — the second request joins the
 * in-flight one and no second extractor ever runs — and (b) every install
 * gets a unique temp dir even within one millisecond of one process.
 *
 * The extractor is a deterministic fake standing in for `7zz x -aoa`;
 * Date.now is pinned to force the same-millisecond clock. Offline.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CatalogSync } from '../../../src/sync/db/sync-service.js';
import { fileSha256 } from '../../../src/sync/db/catalog-store.js';
import { isoDateToJdn } from '../../../src/sync/db/jdn.js';
import { createCatalogDb, fixtureId } from './fixtures.js';

const ID: string = fixtureId('tla-nonce-collide');

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('TLA SyncInstall F1: concurrent syncs of one id never share an install', () => {
  let tmp: string;
  let v1: Buffer;

  beforeEach(() => {
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    tmp = fs.mkdtempSync('/tmp/opencode/tla-nonce-');
    const f1 = path.join(tmp, 'src', 'v1.db');
    createCatalogDb(f1, [{ link: '/m/1', title: 'One', jdn: isoDateToJdn('2026-01-01') }]);
    v1 = fs.readFileSync(f1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('a second same-id sync joins the in-flight one (one fetch, one extract, one consistent install)', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const gate = deferred();
    const extractDirs: string[] = [];
    let fetches = 0;

    const service = new CatalogSync({
      dataDir: path.join(tmp, 'data'),
      dbUrl: 'mock://unused',
      fetchImpl: async () => {
        fetches += 1;
        return new Response(Buffer.from('archive-bytes'), { headers: { ETag: '"e"' } });
      },
      extractor: {
        async extract(_archive: string, destDir: string): Promise<void> {
          extractDirs.push(destDir);
          fs.mkdirSync(destDir, { recursive: true });
          fs.writeFileSync(path.join(destDir, `${ID}.db`), v1);
          await gate.promise; // B arrives while A is still extracting
        },
      },
    });

    const pA = service.syncCatalog(ID);
    const pB = service.syncCatalog(ID);
    gate.resolve();
    const [a, b] = await Promise.all([pA, pB]);

    expect(fetches).toBe(1);
    expect(extractDirs).toHaveLength(1);
    expect(a.state).toBe('updated');
    expect(b).toEqual(a);

    const target = path.join(tmp, 'data', 'catalogs', `${ID}.db`);
    expect(fs.readFileSync(target).equals(v1)).toBe(true);
    expect(service.store.latest(ID).entries[0]?.title).toBe('One');
    expect(service.store.getMeta(ID)?.dbSha).toBe(fileSha256(target));
    expect(service.verifyInstalled(ID).ok).toBe(true);

    // after the flight lands a new sync runs again (not a stale join)
    const again = await service.syncCatalog(ID);
    expect(again.state).toBe('updated');
    expect(fetches).toBe(2);
  });

  it('installs within one millisecond of one process get distinct temp dirs', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const extractDirs: string[] = [];
    const service = new CatalogSync({
      dataDir: path.join(tmp, 'data'),
      dbUrl: 'mock://unused',
      fetchImpl: async () => new Response(Buffer.from('archive-bytes'), { headers: { ETag: '"e"' } }),
      extractor: {
        async extract(_archive: string, destDir: string): Promise<void> {
          extractDirs.push(destDir);
          fs.mkdirSync(destDir, { recursive: true });
          fs.writeFileSync(path.join(destDir, `${ID}.db`), v1);
        },
      },
    });
    await service.syncCatalog(ID);
    await service.syncCatalog(ID);
    expect(extractDirs).toHaveLength(2);
    expect(extractDirs[0]).not.toBe(extractDirs[1]);
  });
});

/**
 * TLA+ SyncInstall finding F2 (tla/SyncInstall/README.md) — FIXED.
 *
 * A catalog sync whose blob was fetched BEFORE an upstream change, but whose
 * install completes AFTER checkForUpdates() recorded the new head, used to
 * drop the id from the persisted pending set with the OLD etag — the new
 * head was already marked checked, so syncChanged() without explicit ids
 * never fetched the new version. Now the update check bumps a per-id
 * re-pend generation; an install that started under an older generation
 * records its etag but KEEPS the id pending, and the next drain fetches v2.
 * Offline: injected fetch + fake extractor.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CatalogSync } from '../../../src/sync/db/sync-service.js';
import { isoDateToJdn } from '../../../src/sync/db/jdn.js';
import { createCatalogDb, fixtureId } from './fixtures.js';

const ID: string = fixtureId('tla-lost-pending');

describe('TLA SyncInstall F2: in-flight install drops a freshly re-pended id', () => {
  let tmp: string;
  let dbs: Record<'v1' | 'v2', Buffer>;

  beforeEach(() => {
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    tmp = fs.mkdtempSync('/tmp/opencode/tla-pending-');
    const make = (name: 'v1' | 'v2'): Buffer => {
      const f = path.join(tmp, 'src', `${name}.db`);
      createCatalogDb(f, [{ link: `/m/${name}`, title: name, jdn: isoDateToJdn('2026-01-01') }]);
      return fs.readFileSync(f);
    };
    dbs = { v1: make('v1'), v2: make('v2') };
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('a re-pended id survives the in-flight install and the next drain fetches the new version', async () => {
    const upstream = { head: 'h1', blob: 'v1' as 'v1' | 'v2' };
    let release: () => void = () => undefined;
    const extractGate = new Promise<void>((r) => {
      release = r;
    });
    let extracting: () => void = () => undefined;
    const inExtract = new Promise<void>((r) => {
      extracting = r;
    });
    const blobRequests: string[] = [];

    const service = new CatalogSync({
      dataDir: path.join(tmp, 'data'),
      dbUrl: 'http://mock.invalid/raw',
      apiBase: 'http://mock.invalid/api',
      knownCatalogIds: () => [ID],
      fetchImpl: async (url: string) => {
        if (url.includes('/commits')) {
          return new Response(JSON.stringify([{ sha: upstream.head }]), {
            headers: { ETag: `"c-${upstream.head}"` },
          });
        }
        blobRequests.push(url);
        // body = which version the archive carries
        return new Response(upstream.blob, { headers: { ETag: `"${upstream.blob}"` } });
      },
      extractor: {
        async extract(archive: string, destDir: string): Promise<void> {
          const version = fs.readFileSync(archive, 'utf8') as 'v1' | 'v2';
          fs.mkdirSync(destDir, { recursive: true });
          fs.writeFileSync(path.join(destDir, `${ID}.db`), dbs[version]);
          extracting();
          await extractGate; // a 300 MB catalog takes a while to extract
        },
      },
    });

    // 1. user-triggered sync fetches v1 ...
    const inflight = service.syncCatalog(ID);
    await inExtract;
    // 2. ... upstream moves to v2 and the (bootstrap) update check runs
    upstream.head = 'h2';
    upstream.blob = 'v2';
    const check = await service.checkForUpdates();
    expect(check.changed).toBe(true);
    expect(check.changedIds).toContain(ID);
    // 3. the in-flight v1 install completes
    release();
    const result = await inflight;
    expect(result.state).toBe('updated');

    // The v1 etag is recorded (it describes the installed bytes), but the
    // id stays pending: it was re-pended under head h2 mid-flight.
    const state = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'sync', 'catalog-batch.json'), 'utf8'));
    expect(state.pending).toEqual([ID]);
    expect(state.etags[ID]).toBe('"v1"');
    expect(state.lastCommitSha).toBe('h2');

    const again = await service.checkForUpdates();
    expect(again.changed).toBe(false);
    expect(again.changedIds).toEqual([ID]);
    const before = blobRequests.length;
    const results = await service.syncChanged();
    expect(blobRequests.length).toBe(before + 1);
    expect(results.map((r) => r.state)).toEqual(['updated']);
    expect(service.store.latest(ID).entries[0]?.title).toBe('v2');
    const settled = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'sync', 'catalog-batch.json'), 'utf8'));
    expect(settled.pending).toEqual([]);
    expect(settled.etags[ID]).toBe('"v2"');
  });
});

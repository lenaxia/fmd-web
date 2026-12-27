/**
 * Catalog install integrity (TLA SyncInstall F8, F9, NEW-1 — story 15):
 *
 * - F8: a zero-byte / garbage extracted catalog never replaces the good
 *   installed copy; the sync fails with the typed `invalid-catalog:`
 *   prefix and reads keep working on the old copy.
 * - NEW-1/F9: a deleted or corrupted installed catalog is repaired by the
 *   next re-sync — the stored ETag is dropped and the blob is fetched
 *   unconditionally instead of answering 304 forever.
 *
 * Offline: an ETag-honouring fake upstream (If-None-Match → 304) and a
 * fake extractor that writes whatever payload the "archive" names.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CatalogSync } from '../../../src/sync/db/sync-service.js';
import { INVALID_CATALOG_ERROR_PREFIX } from '../../../src/sync/db/integrity.js';
import { isoDateToJdn } from '../../../src/sync/db/jdn.js';
import { createCatalogDb, fixtureId } from './fixtures.js';

const ID: string = fixtureId('integrity-catalog');

type Payload = 'good-v1' | 'good-v2' | 'zero' | 'garbage' | 'wrong-schema';

interface Upstream {
  payload: Payload;
  etag: string;
  readonly requests: { ifNoneMatch: string | null }[];
}

describe('catalog install integrity (F8 / F9 / NEW-1)', () => {
  let tmp: string;
  let dataDir: string;
  let payloads: Record<Payload, Buffer>;
  let upstream: Upstream;
  let service: CatalogSync;

  beforeEach(() => {
    fs.mkdirSync('/tmp/opencode', { recursive: true });
    tmp = fs.mkdtempSync('/tmp/opencode/cat-integrity-');
    dataDir = path.join(tmp, 'data');
    const good = (name: string, title: string): Buffer => {
      const file = path.join(tmp, 'src', `${name}.db`);
      createCatalogDb(file, [{ link: `/m/${name}`, title, jdn: isoDateToJdn('2026-01-01') }]);
      return fs.readFileSync(file);
    };
    const wrongSchema = path.join(tmp, 'src', 'wrong.db');
    createCatalogDb(wrongSchema, [{ link: '/m/x', title: 'x', jdn: 1 }]);
    {
      // a valid SQLite file that is not an FMD2-DB catalog
      const db = new Database(wrongSchema);
      db.exec('ALTER TABLE masterlist RENAME TO other');
      db.close();
    }
    payloads = {
      'good-v1': good('v1', 'Good One'),
      'good-v2': good('v2', 'Good Two'),
      zero: Buffer.alloc(0),
      garbage: Buffer.from('this is not a database '.repeat(80)),
      'wrong-schema': fs.readFileSync(wrongSchema),
    };
    upstream = { payload: 'good-v1', etag: '"v1"', requests: [] };
    service = new CatalogSync({
      dataDir,
      dbUrl: 'http://mock.invalid/raw',
      fetchImpl: async (_url: string, init: RequestInit): Promise<Response> => {
        const ifNoneMatch = new Headers(init.headers).get('if-none-match');
        upstream.requests.push({ ifNoneMatch });
        if (ifNoneMatch !== null && ifNoneMatch === upstream.etag) {
          return new Response(null, { status: 304, headers: { ETag: upstream.etag } });
        }
        return new Response(upstream.payload, { headers: { ETag: upstream.etag } });
      },
      extractor: {
        async extract(archive: string, destDir: string): Promise<void> {
          const payload = fs.readFileSync(archive, 'utf8') as Payload;
          fs.mkdirSync(destDir, { recursive: true });
          fs.writeFileSync(path.join(destDir, `${ID}.db`), payloads[payload]);
        },
      },
    });
  });

  afterEach(() => {
    (service.store as { closeAll?: () => void }).closeAll?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const target = (): string => path.join(dataDir, 'catalogs', `${ID}.db`);

  async function installGood(): Promise<void> {
    const first = await service.syncCatalog(ID);
    expect(first.state).toBe('updated');
    expect(service.store.latest(ID).entries[0]?.title).toBe('Good One');
  }

  for (const [payload, reason] of [
    ['zero', 'empty'],
    ['garbage', 'not-sqlite'],
    ['wrong-schema', 'schema'],
  ] as const) {
    it(`F8: a ${payload} upstream catalog never replaces the installed good copy`, async () => {
      await installGood();
      const before = fs.readFileSync(target());
      const metaBefore = service.store.getMeta(ID);

      upstream.payload = payload;
      upstream.etag = '"bad"';
      const bad = await service.syncCatalog(ID);

      // typed failure
      expect(bad.state).toBe('failed');
      expect(bad.error?.startsWith(INVALID_CATALOG_ERROR_PREFIX)).toBe(true);
      expect(bad.error).toContain(reason);
      // the good copy, its receipt and reads are untouched
      expect(fs.readFileSync(target()).equals(before)).toBe(true);
      expect(service.store.getMeta(ID)?.dbSha).toBe(metaBefore?.dbSha);
      expect(service.store.latest(ID).entries[0]?.title).toBe('Good One');
      // the bad ETag was not recorded: once upstream is fixed it installs
      upstream.payload = 'good-v2';
      upstream.etag = '"v2"';
      const fixed = await service.syncCatalog(ID);
      expect(fixed.state).toBe('updated');
      expect(service.store.latest(ID).entries[0]?.title).toBe('Good Two');
      // no temp residue from the refused install
      expect(fs.readdirSync(path.join(dataDir, 'tmp'))).toEqual([]);
    });
  }

  it('F8: a garbage first install leaves no catalog at all (typed failure, nothing visible)', async () => {
    upstream.payload = 'garbage';
    const bad = await service.syncCatalog(ID);
    expect(bad.state).toBe('failed');
    expect(bad.error).toMatch(/^invalid-catalog: not-sqlite/);
    expect(fs.existsSync(target())).toBe(false);
    expect(service.store.getMeta(ID)).toBeUndefined();
  });

  it('NEW-1/F9: a deleted installed catalog is re-fetched unconditionally (no 304-forever)', async () => {
    await installGood();
    // control: an intact install still rides the conditional GET
    expect((await service.syncCatalog(ID)).state).toBe('unchanged');
    expect(upstream.requests.at(-1)?.ifNoneMatch).toBe('"v1"');

    (service.store as { closeAll?: () => void }).closeAll?.();
    fs.rmSync(target());
    expect(service.verifyInstalled(ID)).toMatchObject({ ok: false, reason: 'missing' });

    const repaired = await service.syncCatalog(ID);
    expect(upstream.requests.at(-1)?.ifNoneMatch).toBeNull();
    expect(repaired.state).toBe('updated');
    expect(service.store.latest(ID).entries[0]?.title).toBe('Good One');
    expect(service.verifyInstalled(ID).ok).toBe(true);
  });

  it('NEW-1: a corrupted installed catalog (truncated in place) is repaired by the next re-sync', async () => {
    await installGood();
    (service.store as { closeAll?: () => void }).closeAll?.();
    fs.truncateSync(target(), 0);
    expect(service.verifyInstalled(ID).ok).toBe(false);

    const repaired = await service.syncCatalog(ID);
    expect(upstream.requests.at(-1)?.ifNoneMatch).toBeNull();
    expect(repaired.state).toBe('updated');
    expect(service.store.latest(ID).entries[0]?.title).toBe('Good One');
  });

  it('NEW-1: bytes that no longer match the install receipt drop the ETag too', async () => {
    await installGood();
    (service.store as { closeAll?: () => void }).closeAll?.();
    // a valid catalog, but not the bytes the receipt vouches for
    fs.writeFileSync(target(), payloads['good-v2']);
    // same size, and the coarse fs clock may not have ticked: age the
    // mtime like any real later rewrite would
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(target(), later, later);
    expect(service.verifyInstalled(ID)).toMatchObject({ ok: false, reason: 'corrupt' });

    const repaired = await service.syncCatalog(ID);
    expect(upstream.requests.at(-1)?.ifNoneMatch).toBeNull();
    expect(repaired.state).toBe('updated');
    expect(service.store.latest(ID).entries[0]?.title).toBe('Good One');
  });
});

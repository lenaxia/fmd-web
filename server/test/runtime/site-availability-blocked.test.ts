/**
 * Story 25 — the `blocked` availability state (anti-bot challenge
 * answered: the origin is alive, but content needs a bypass) is DISTINCT
 * from `unreachable` (a dead origin), over a REAL app.db:
 *
 * - the store writes/reads `blocked`; the manual Check records it when
 *   the probe hit an anti-bot page;
 * - the migration: a pre-story-25 table (CHECK without 'blocked') is
 *   rebuilt in place, its rows kept, and the rows the old code wrote for
 *   anti-bot pages (`unreachable` + an `anti-bot challenge` reason) are
 *   moved to `blocked`; running the migration twice is a no-op;
 * - triage reads a blocked site as `antibot`, never `site_dead`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openQueueDb } from '../../src/jobs/queue/connection.js';
import {
  SqliteSiteAvailabilityService,
  SqliteSiteAvailabilityStore,
  ensureSiteAvailabilitySchema,
} from '../../src/runtime/site-availability.js';
import { classifyFailedJob } from '../../src/runtime/triage.js';

const dir = mkdtempSync(join(tmpdir(), 'fmd-availability-blocked-'));

afterAll((): void => {
  rmSync(dir, { recursive: true, force: true });
});

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const C = 'c'.repeat(32);

describe("availability 'blocked' (story 25)", (): void => {
  it('the store persists blocked distinct from unreachable', (): void => {
    const store = new SqliteSiteAvailabilityStore(openQueueDb(join(dir, 'fresh.db')));
    store.write(A, 'blocked', 'anti-bot challenge (HTTP 403, Server: cloudflare)', 1000);
    store.write(B, 'unreachable', 'connect ECONNREFUSED', 1000);
    expect(store.read(A)).toMatchObject({ status: 'blocked', reason: 'anti-bot challenge (HTTP 403, Server: cloudflare)' });
    expect(store.read(B).status).toBe('unreachable');
  });

  it('the manual Check records blocked when the probe hit an anti-bot page', async (): Promise<void> => {
    const store = new SqliteSiteAvailabilityStore(openQueueDb(join(dir, 'check.db')));
    const service = new SqliteSiteAvailabilityService(store, async () => ({
      resultCode: 403,
      resultString: 'Forbidden',
      antiBot: 'anti-bot challenge (HTTP 403, Server: cloudflare)',
    }));
    const result = await service.check(A);
    expect(result.verdict).toBe('blocked');
    expect(result.detail).toContain('Blocked');
    expect(result.availability.status).toBe('blocked');
  });

  it('migrates a pre-story-25 table: rows kept, legacy anti-bot rows become blocked, idempotent', (): void => {
    const db = openQueueDb(join(dir, 'legacy.db'));
    // the exact pre-story-25 DDL
    db.exec(`
      CREATE TABLE site_availability (
        module_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('reachable', 'unreachable')),
        reason TEXT,
        checked_at INTEGER NOT NULL
      )
    `);
    const insert = db.prepare('INSERT INTO site_availability VALUES (?, ?, ?, ?)');
    insert.run(A, 'unreachable', 'anti-bot challenge (HTTP 503, Server: cloudflare)', 10);
    insert.run(B, 'unreachable', 'timeout', 20);
    insert.run(C, 'reachable', null, 30);
    expect(() => insert.run('d'.repeat(32), 'blocked', 'x', 1)).toThrow(/CHECK constraint/);

    const store = new SqliteSiteAvailabilityStore(db); // runs the migration
    expect(store.read(A)).toMatchObject({ status: 'blocked', reason: 'anti-bot challenge (HTTP 503, Server: cloudflare)' });
    expect(store.read(B)).toMatchObject({ status: 'unreachable', reason: 'timeout' });
    expect(store.read(C)).toMatchObject({ status: 'reachable', checkedAt: new Date(30).toISOString() });
    store.write('d'.repeat(32), 'blocked', 'x', 40); // the new CHECK admits it
    expect(() => insert.run('e'.repeat(32), 'dead', 'x', 1)).toThrow(/CHECK constraint/);
    ensureSiteAvailabilitySchema(db); // second run: no-op
    expect(store.readAll().size).toBe(4);
  });

  it('triage: a blocked site groups under antibot, never site_dead', (): void => {
    expect(classifyFailedJob({ failureKind: 'net', failureCause: 'network', error: 'download failed (403)', availability: 'blocked' })).toBe('antibot');
    // legacy row (no cause) on a blocked site
    expect(classifyFailedJob({ failureKind: 'net', error: 'GetPageNumber failed', availability: 'blocked' })).toBe('antibot');
    // a module error stays a module error whatever the site's state
    expect(classifyFailedJob({ failureKind: 'net', failureCause: 'module_error', error: 'x', availability: 'blocked' })).toBe('module_broken');
  });
});

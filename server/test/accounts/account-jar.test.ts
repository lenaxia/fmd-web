/**
 * The account row's sealed post-login jar (`jar_enc`, tla/EngineState
 * F4): added in place to databases created before it existed, sealed at
 * rest, and only restored when it opens under the deployment secret.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteAccountStore } from '../../src/accounts/account-store.js';
import { SqliteAccountService, type AccountSessionJar } from '../../src/accounts/account-service.js';

const MODULE = 'c'.repeat(32);
const dirs: string[] = [];

function openDb(): Database.Database {
  const dir = mkdtempSync(join(tmpdir(), 'fmd-account-jar-'));
  dirs.push(dir);
  return new Database(join(dir, 'app.db'));
}

afterEach((): void => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function recordingJar(jarText: string): AccountSessionJar & { restored: Array<[string, string]> } {
  const restored: Array<[string, string]> = [];
  return {
    restored,
    read: (): Promise<string> => Promise.resolve(jarText),
    restore: (moduleId: string, text: string): Promise<void> => {
      restored.push([moduleId, text]);
      return Promise.resolve();
    },
  };
}

describe('account jar_enc', (): void => {
  it('migrates a pre-existing account table in place (rows kept, jar empty)', (): void => {
    const db = openDb();
    db.exec(`
      CREATE TABLE account (
        id INTEGER PRIMARY KEY AUTOINCREMENT, module_id TEXT NOT NULL UNIQUE,
        username_enc TEXT NOT NULL DEFAULT '', password_enc TEXT NOT NULL DEFAULT '',
        cookies_enc TEXT NOT NULL DEFAULT '', status INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
      );
      INSERT INTO account (module_id, updated_at) VALUES ('${MODULE}', 1);
    `);
    const store = new SqliteAccountStore(db);
    expect(store.get(MODULE)?.jarEnc).toBe('');
    new SqliteAccountStore(db); // idempotent
    db.close();
  });

  it('login seals the module jar; restore opens it only under the same secret', async (): Promise<void> => {
    const db = openDb();
    const store = new SqliteAccountStore(db);
    const jar = recordingJar('sid=s1;cf_clearance=c1');
    const service = new SqliteAccountService({
      store,
      secret: (): string => 'secret-one',
      sessionJar: jar,
      loginDriver: { login: () => Promise.resolve({ status: 2, cookies: 'token' }) },
    });
    service.upsert({ moduleId: MODULE, username: 'u', password: 'p' });
    await service.login(MODULE);
    expect(store.get(MODULE)?.jarEnc).not.toContain('sid=s1');
    expect(await service.restoreSessions()).toEqual([MODULE]);
    expect(jar.restored).toEqual([[MODULE, 'sid=s1;cf_clearance=c1']]);

    const rotated = recordingJar('');
    const wrongSecret = new SqliteAccountService({ store, secret: (): string => 'secret-two', sessionJar: rotated });
    expect(await wrongSecret.restoreSessions()).toEqual([]);
    const noSecret = new SqliteAccountService({ store, secret: (): string => '', sessionJar: rotated });
    expect(await noSecret.restoreSessions()).toEqual([]);
    expect(rotated.restored).toEqual([]);
    db.close();
  });
});

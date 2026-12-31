/**
 * 1.0 battery OP-02: a data dir whose app.db is not a SQLite database
 * (8 KiB of random bytes) ended the boot with a raw SqliteError stack.
 * The boot now prints one FATAL line naming the file and the fix. The
 * real better-sqlite3 open is the oracle for the error shape.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { openQueueDb } from '../../src/jobs/queue/connection.js';
import { unreadableDatabaseFatal } from '../../src/runtime/boot-fatal.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';

let dir = '';
afterEach((): void => {
  rmDir(dir);
});

describe('unreadableDatabaseFatal', (): void => {
  it('names the file and the fix for a data dir whose app.db is not a database', (): void => {
    dir = mkTmpDir('boot-fatal-');
    const file = path.join(dir, 'app.db');
    fs.writeFileSync(file, randomBytes(8192));
    let thrown: unknown;
    try {
      openQueueDb(file).close();
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeDefined();
    const line = unreadableDatabaseFatal(thrown, dir);
    expect(line).toMatch(/^FATAL: .*app\.db is not a readable SQLite database \(SQLITE_NOTADB\)\. Nothing was changed\./);
    expect(line).toContain(file);
    expect(line).toContain('Restore the data dir from a backup');
  });

  it('leaves every other boot failure alone', (): void => {
    expect(unreadableDatabaseFatal(new Error('boom'), '/data')).toBeUndefined();
    expect(unreadableDatabaseFatal(Object.assign(new Error('x'), { code: 'EACCES' }), '/data')).toBeUndefined();
  });
});

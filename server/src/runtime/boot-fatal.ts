/**
 * The boot's plain FATAL line for a data dir whose SQLite file cannot
 * be opened (1.0 battery OP-02): a corrupt or foreign `app.db` used to
 * end the process with a raw `SqliteError: file is not a database`
 * stack and no word about which file or what to do. Nothing is
 * overwritten either way — this only names the file and the fix.
 */
import { join } from 'node:path';

const UNREADABLE_DB_CODES: ReadonlySet<string> = new Set(['SQLITE_NOTADB', 'SQLITE_CORRUPT']);

export function unreadableDatabaseFatal(error: unknown, dataDir: string): string | undefined {
  if (error === null || typeof error !== 'object') {
    return undefined;
  }
  const code = (error as { readonly code?: unknown }).code;
  if (typeof code !== 'string' || !UNREADABLE_DB_CODES.has(code)) {
    return undefined;
  }
  const file = join(dataDir, 'app.db');
  return (
    `FATAL: ${file} is not a readable SQLite database (${code}). Nothing was changed. ` +
    'Restore the data dir from a backup, or move the file away to start fresh (docs/runbook.md § Troubleshooting).'
  );
}

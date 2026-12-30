/**
 * The runbook's "What is in the data dir" table is what an operator backs
 * up and restores. Durable runtime state that is not a UI setting must be
 * named in the `app.db` row, so a restore does not surprise anyone
 * (PR #36 review: the pending job.failed windows were missing). The
 * table also quotes the bootstrap's log line for a missing catalog;
 * that quote must match the line the code really writes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { JOB_FAILED_WINDOWS_SETTING } from '../../src/webhook/headless.js';
import { WEBHOOK_PARKED_SETTING } from '../../src/webhook/delivery.js';

const repoRoot: string = fileURLToPath(new URL('../../../', import.meta.url));
const runbook: string = readFileSync(join(repoRoot, 'docs', 'runbook.md'), 'utf8');

function tableRow(firstCell: string): string {
  const row = runbook.split('\n').find((line) => line.startsWith(`| ${firstCell}`));
  if (row === undefined) throw new Error(`runbook data-dir table has no row for ${firstCell}`);
  return row;
}

describe('runbook § What is in the data dir', () => {
  it('the app.db row names the pending job.failed alert windows and what a restore does with them', () => {
    const row = tableRow('`app.db`');
    expect(row).toContain(`\`${JOB_FAILED_WINDOWS_SETTING}\``);
    // [proxy-blame] the webhook deliveries held for a dead proxy, too
    expect(row).toContain(`\`${WEBHOOK_PARKED_SETTING}\``);
    expect(row).toContain('job.failed');
    expect(row).toMatch(/re-arms/);
    // The code clears the stored window before it emits: at most once, never "exactly once".
    expect(row).toContain('at most once');
    expect(row).not.toContain('exactly once');
  });

  it('the catalogs row quotes the bootstrap "not installed" line as the code writes it', () => {
    const row = tableRow('`catalogs/`');
    const quote = /`… ([^`]*?) …/u.exec(row)?.[1];
    expect(quote).toBeDefined();
    const bootstrap = readFileSync(join(repoRoot, 'server', 'src', 'runtime', 'bootstrap.ts'), 'utf8');
    expect(bootstrap).toContain(quote ?? '\u0000');
  });
});

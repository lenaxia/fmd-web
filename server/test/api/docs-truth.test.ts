/**
 * Docs must describe what the server does (story 46, P3 sweep):
 *  - `POST /api/sync/catalog/all` re-syncs the INSTALLED catalogs only
 *    (assembly.ts `catalogIdsToRefresh` = `catalogSync.installedIds()`,
 *    story 43), so neither the OpenAPI summary nor the route table may
 *    say "all known" catalogs;
 *  - the runbook's /readyz section names the `startup:` reasons a
 *    restart reports (bootstrap.ts readiness(): `label = firstRun ?
 *    'bootstrap' : 'startup'`);
 *  - the webhook docs tell consumers that payloads may gain fields.
 */
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { API_ROUTES } from '../../src/api/routes.js';

const read = (rel: string): string => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const snapshot = JSON.parse(read('../../src/api/openapi.snapshot.json')) as {
  paths: Record<string, Record<string, { summary?: string; description?: string }>>;
};

describe('docs tell the truth', (): void => {
  it('sync/catalog/all is documented as installed-only', (): void => {
    const op = snapshot.paths['/api/sync/catalog/all']?.['post'];
    expect(op?.summary).not.toMatch(/all known/i);
    expect(`${op?.summary ?? ''} ${op?.description ?? ''}`).toMatch(/installed/i);
    const route = API_ROUTES.find((r): boolean => r.path === '/api/sync/catalog/all');
    expect(route?.description).toMatch(/installed/i);
    expect(read('../../../docs/API.md')).toMatch(/`sync\/catalog\/all` \([^)]*installed/);
  });

  it('the runbook /readyz section lists the startup: readiness reasons', (): void => {
    const runbook = read('../../../docs/runbook.md');
    const health = runbook.slice(runbook.indexOf('## Health'), runbook.indexOf('GET /api/metrics'));
    for (const reason of ['startup: modules…', 'startup: registry…', 'startup: catalogs…', 'startup failed', 'startup cancelled']) {
      expect(health).toContain(reason);
    }
  });

  it('the webhook docs say payloads may gain fields', (): void => {
    const api = read('../../../docs/API.md');
    const webhook = api.slice(api.indexOf('### Webhook'));
    expect(webhook).toMatch(/ignore fields they do not know/);
  });
});

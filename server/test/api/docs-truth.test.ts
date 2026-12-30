/**
 * Docs must describe what the server does (story 46, P3 sweep):
 *  - `POST /api/sync/catalog/all` re-syncs the INSTALLED catalogs only
 *    (assembly.ts `catalogIdsToRefresh` = `catalogSync.installedIds()`,
 *    story 43), so neither the OpenAPI summary nor the route table may
 *    say "all known" catalogs;
 *  - the runbook's /readyz section names the `startup:` reasons a
 *    restart reports (bootstrap.ts readiness(): `label = firstRun ?
 *    'bootstrap' : 'startup'`);
 *  - the webhook docs tell consumers that payloads may gain fields;
 *  - v0.7.0 audit P3s (story 63): the webhook route + OpenAPI say a
 *    proxy-failed delivery is parked, not dropped (webhook/delivery.ts
 *    PARKED_MAX / PARKED_MAX_AGE_MS); API.md documents the served
 *    `lastCheckFailure`, `options[].caption`, the title-files
 *    `ledger_only` state, that union facet counts are pre-dedup, and
 *    that a foreign-host absolute chapterLink is re-targeted.
 */
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { API_ROUTES } from '../../src/api/routes.js';
import { PARKED_MAX, PARKED_MAX_AGE_MS } from '../../src/webhook/delivery.js';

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

  it('the webhook route + OpenAPI name all five classes and say digests are scheduled-only (story 30)', (): void => {
    const route = API_ROUTES.find((r): boolean => r.method === 'PUT' && r.path === '/api/settings/webhook');
    const op = snapshot.paths['/api/settings/webhook']?.['put'];
    for (const text of [route?.description ?? '', op?.description ?? '']) {
      for (const cls of ['chapter.downloaded', 'chapter.new', 'favorites.digest', 'failure.digest', 'job.failed']) {
        expect(text).toContain(cls);
      }
      expect(text).toMatch(/favorites\.digest[^)]*SCHEDULED/);
      expect(text).toMatch(/never emits? a digest/);
    }
  });

  it('the webhook route + OpenAPI say a proxy-failed delivery is parked, with the real bounds (story 63)', (): void => {
    expect(PARKED_MAX).toBe(100);
    expect(PARKED_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
    const route = API_ROUTES.find((r): boolean => r.method === 'PUT' && r.path === '/api/settings/webhook');
    const op = snapshot.paths['/api/settings/webhook']?.['put'];
    for (const text of [route?.description ?? '', op?.description ?? '']) {
      expect(text).toMatch(/failed on the global proxy is parked/);
      expect(text).toMatch(/at most 100 events, 24 h each/);
    }
  });

  it('API.md documents the served fields the v0.7.0 audit found missing (story 63)', (): void => {
    const api = read('../../../docs/API.md');
    const served = JSON.stringify(snapshot);
    for (const field of ['lastCheckFailure', 'caption', 'ledger_only']) {
      expect(served).toContain(field);
    }
    expect(api).toMatch(/lastCheckFailure[^\n]*\n#? ?\{at, cause, message\}/);
    expect(api).toContain('`options[].caption`');
    expect(api).toMatch(/`ledger_only` \(marked\s+downloaded/);
    expect(api).toMatch(/`facets\[\]\.count`[^.]*counted\s+before duplicates are merged/);
    expect(api).toMatch(/an absolute\s+# chapterLink on another host/);
  });
});

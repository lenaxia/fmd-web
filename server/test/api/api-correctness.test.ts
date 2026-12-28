/**
 * API correctness regressions (validated api-surface findings O1, O6,
 * I4, I5, E1, L1 — story 27). Each block fails on the pre-fix server:
 *
 * - O1: every `{id}` was declared `^[0-9a-f]{32}$`, so real job,
 *   library and favorite ids were "invalid" per the spec;
 * - O6: the spec was not served (GET /api/openapi.json → 404);
 * - I4: GET /api/library (file-state listing) never returned
 *   `nextCursor`, so every client stopped after page 1 (the UI at 50);
 *   filter=missing resumed one row too far and skipped a missing file;
 * - I5: /latest and /title returned a `nextCursor` they ignored —
 *   feeding it back served page 1 again, forever;
 * - E1: malformed JSON / an unsupported Content-Type / an oversized
 *   body was 500 internal_error;
 * - L1: a failed sync answered 200 `{ ok: true, result.state: failed }`.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { SqliteLibraryStore } from '../../src/jobs/library/store.js';
import { SqliteLibraryService } from '../../src/runtime/library-service.js';
import { SqliteLibraryFileStateService } from '../../src/runtime/library-file-state.js';
import { generateOpenApiDocument } from '../../src/api/openapi.js';
import { toErrorBody } from '../../src/api/errors.js';
import type { SyncService } from '../../src/api/services.js';
import { buildHarness, CATALOG_ID, expectEnvelope, MODULE_A_ID, TEST_VERSION, type Harness } from './helpers.js';

let dir = '';

afterEach((): void => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

/** Real sqlite library + file-state seam over a temp root, `count` files (ids 1..count). */
function libraryHarness(count: number, missing: ReadonlySet<number> = new Set()): Harness {
  dir = join(tmpdir(), `fmd-api-correctness-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const root = join(dir, 'library');
  mkdirSync(join(root, 'manga'), { recursive: true });
  const store = new SqliteLibraryStore({ db: new Database(join(dir, 'app.db')), libraryRoot: root });
  for (let n = 1; n <= count; n += 1) {
    const abs = join(root, 'manga', `ch-${String(n).padStart(3, '0')}.cbz`);
    if (!missing.has(n)) {
      writeFileSync(abs, Buffer.alloc(4, 1));
    }
    store.recordLibraryFile({ moduleId: MODULE_A_ID, manga: 'manga', fileName: `ch-${String(n)}.cbz`, path: abs, bytes: 4 });
  }
  return buildHarness({
    library: new SqliteLibraryService(store, root),
    fileState: new SqliteLibraryFileStateService({ store, root }),
  });
}

/** Follow `nextCursor` to the end; returns every id served plus the page count. */
async function walkLibrary(h: Harness, query: string): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const res = await h.app.inject({
      method: 'GET',
      url: `/api/library?${query}${cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { files: Array<{ id: string }>; nextCursor?: string };
    ids.push(...body.files.map((file): string => file.id));
    cursor = body.nextCursor;
    pages += 1;
  } while (cursor !== undefined && pages < 50);
  return { ids, pages };
}

describe('O1: path ids are declared per resource', (): void => {
  const doc = generateOpenApiDocument(TEST_VERSION);
  const idSchema = (path: string, method: string): unknown => {
    const op = (doc.paths[path] as Record<string, { parameters?: Array<{ in: string; schema: unknown }> }>)[method];
    return op?.parameters?.find((p): boolean => p.in === 'path')?.schema;
  };

  it('jobs and library ids are decimal strings, favorites any non-empty id, modules 32-hex', (): void => {
    for (const path of ['/api/jobs/{id}', '/api/jobs/{id}/cancel', '/api/jobs/{id}/action']) {
      const method = path === '/api/jobs/{id}' ? 'get' : 'post';
      expect(idSchema(path, method), path).toEqual({ type: 'string', pattern: '^\\d+$' });
    }
    expect(idSchema('/api/library/{id}/file', 'get')).toEqual({ type: 'string', pattern: '^\\d+$' });
    expect(idSchema('/api/library/{id}', 'delete')).toEqual({ type: 'string', pattern: '^\\d+$' });
    expect(idSchema('/api/favorites/{id}', 'get')).toEqual({ type: 'string', minLength: 1 });
    expect(idSchema('/api/favorites/{id}/check', 'post')).toEqual({ type: 'string', minLength: 1 });
    for (const path of ['/api/modules/{id}', '/api/catalog/{id}/latest', '/api/sync/catalog/{id}']) {
      const method = path.startsWith('/api/modules') ? 'put' : path.startsWith('/api/sync') ? 'post' : 'get';
      expect(idSchema(path, method), path).toEqual({ type: 'string', pattern: '^[0-9a-f]{32}$' });
    }
  });
});

describe('O6: GET /api/openapi.json serves the document', (): void => {
  it('answers the generated document with the running server version', async (): Promise<void> => {
    const h = buildHarness();
    const res = await h.app.inject({ method: 'GET', url: '/api/openapi.json' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.json()).toEqual(JSON.parse(JSON.stringify(generateOpenApiDocument(TEST_VERSION))));
    expect((res.json() as { info: { version: string } }).info.version).toBe(TEST_VERSION);
  });
});

describe('I4: GET /api/library paginates to the end', (): void => {
  it('120 files at the UI page size (50): three pages, every file once, the last page has no cursor', async (): Promise<void> => {
    const h = libraryHarness(120);
    const { ids, pages } = await walkLibrary(h, 'limit=50');
    expect(pages).toBe(3);
    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
    expect(ids[0]).toBe('120');
    expect(ids.at(-1)).toBe('1');
  });

  it('an exact multiple of the page size ends without an empty trailing page', async (): Promise<void> => {
    const h = libraryHarness(4);
    const { ids, pages } = await walkLibrary(h, 'limit=2');
    expect(ids).toEqual(['4', '3', '2', '1']);
    expect(pages).toBe(2);
  });

  it('filter=missing resumes right after the last served row (no skipped missing file)', async (): Promise<void> => {
    const h = libraryHarness(6, new Set([1, 2, 3, 5]));
    const { ids } = await walkLibrary(h, 'limit=1&filter=missing');
    expect(ids).toEqual(['5', '3', '2', '1']);
  });
});

describe('I5: /latest and /title follow their own nextCursor', (): void => {
  for (const mode of ['latest', 'title'] as const) {
    it(`${mode}: ?cursor= walks to the end (5 rows, 2 per page)`, async (): Promise<void> => {
      const h = buildHarness();
      const links: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await h.app.inject({
          method: 'GET',
          url: `/api/catalog/${CATALOG_ID}/${mode}?limit=2${cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as { entries: Array<{ link: string }>; nextCursor?: string };
        links.push(...body.entries.map((entry): string => entry.link));
        cursor = body.nextCursor;
        pages += 1;
      } while (cursor !== undefined && pages < 10);
      expect(pages).toBe(3);
      expect(new Set(links).size).toBe(5);
    });
  }

  it('a cursor wins over page; a garbage cursor is a typed 400', async (): Promise<void> => {
    const h = buildHarness();
    const first = await h.app.inject({ method: 'GET', url: `/api/catalog/${CATALOG_ID}/latest?limit=2` });
    const cursor = (first.json() as { nextCursor: string }).nextCursor;
    const viaCursor = await h.app.inject({
      method: 'GET',
      url: `/api/catalog/${CATALOG_ID}/latest?limit=2&page=1&cursor=${encodeURIComponent(cursor)}`,
    });
    const viaPage = await h.app.inject({ method: 'GET', url: `/api/catalog/${CATALOG_ID}/latest?limit=2&page=2` });
    expect(viaCursor.json()).toEqual(viaPage.json());
    for (const bad of ['%%%', Buffer.from('{"o":-1}').toString('base64url'), Buffer.from('[1]').toString('base64url')]) {
      const res = await h.app.inject({ method: 'GET', url: `/api/catalog/${CATALOG_ID}/latest?cursor=${bad}` });
      expect(res.statusCode, bad).toBe(400);
      expectEnvelope(res.body, 'bad_request');
    }
  });
});

describe('E1: malformed requests are 400, never 500', (): void => {
  const cases: ReadonlyArray<{ name: string; headers: Record<string, string>; payload: string; reason: string }> = [
    { name: 'malformed JSON', headers: { 'content-type': 'application/json' }, payload: '{"url":', reason: 'FST_ERR_CTP_INVALID_JSON_BODY' },
    { name: 'empty JSON body', headers: { 'content-type': 'application/json' }, payload: '', reason: 'FST_ERR_CTP_EMPTY_JSON_BODY' },
    { name: 'urlencoded body', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'url=x', reason: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' },
    // Over Fastify's 1 MiB body limit: the same 400 class as the FMD2
    // import's own upload cap (was 500; never a separate 413).
    { name: 'oversized JSON body', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ url: 'x'.repeat(2 * 1024 * 1024) }), reason: 'FST_ERR_CTP_BODY_TOO_LARGE' },
  ];
  for (const c of cases) {
    it(`${c.name} → 400 bad_request (details.reason ${c.reason})`, async (): Promise<void> => {
      const h = buildHarness();
      for (const [method, url] of [['POST', '/api/info'], ['PUT', '/api/settings/proxy'], ['POST', '/api/jobs/download']] as const) {
        const res = await h.app.inject({ method, url, headers: c.headers, payload: c.payload });
        expect(res.statusCode, `${method} ${url}`).toBe(400);
        const error = expectEnvelope(res.body, 'bad_request');
        expect(error.details).toEqual({ reason: c.reason });
      }
    });
  }

  it('only framework refusals (FST_* with a 4xx statusCode) become 400; anything else stays 500', (): void => {
    const plain = Object.assign(new Error('boom'), { statusCode: 400 });
    expect(toErrorBody(plain).status).toBe(500);
    const tooLarge = Object.assign(new Error('Request body is too large'), { statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE' });
    expect(toErrorBody(tooLarge)).toEqual({
      status: 400,
      body: { error: { code: 'bad_request', message: 'Request body is too large', details: { reason: 'FST_ERR_CTP_BODY_TOO_LARGE' } } },
    });
    const serverSide = Object.assign(new Error('x'), { statusCode: 500, code: 'FST_ERR_SOMETHING' });
    expect(toErrorBody(serverSide).status).toBe(500);
  });
});

describe('L1: a failed sync is never a 200', (): void => {
  function failingSync(over: Partial<SyncService>): SyncService {
    return {
      syncModules: async () => Promise.reject(new Error('codeload: HTTP 503')),
      syncCatalog: async (id: string) => ({ id, state: 'failed', error: 'fetch failed: ECONNRESET' }),
      syncAllCatalogs: async () => [
        { id: CATALOG_ID, state: 'updated', dbSha: 'ab'.repeat(32), bytes: 10 },
        { id: MODULE_A_ID, state: 'failed', error: 'fetch failed: ECONNRESET' },
      ],
      ...over,
    };
  }

  it('one catalog failing transiently → 502 upstream_error, the outcome in details.result', async (): Promise<void> => {
    const h = buildHarness({ sync: failingSync({}) });
    const res = await h.app.inject({ method: 'POST', url: `/api/sync/catalog/${CATALOG_ID}` });
    expect(res.statusCode).toBe(502);
    const error = expectEnvelope(res.body, 'upstream_error');
    expect(error.message).toContain('ECONNRESET');
    expect(error.details).toEqual({ result: { id: CATALOG_ID, state: 'failed', error: 'fetch failed: ECONNRESET' } });
  });

  it('FMD2-DB has no catalog for the id → 404 not_found, reason no_catalog', async (): Promise<void> => {
    const noCatalog = 'no-catalog: FMD2-DB has no catalog for this site (HTTP 404)';
    const h = buildHarness({ sync: failingSync({ syncCatalog: async (id: string) => ({ id, state: 'failed', error: noCatalog }) }) });
    const res = await h.app.inject({ method: 'POST', url: `/api/sync/catalog/${CATALOG_ID}` });
    expect(res.statusCode).toBe(404);
    const error = expectEnvelope(res.body, 'not_found');
    expect(error.details).toEqual({ reason: 'no_catalog', result: { id: CATALOG_ID, state: 'failed', error: noCatalog } });
  });

  it('sync all with ANY failure → 502 listing every outcome', async (): Promise<void> => {
    const h = buildHarness({ sync: failingSync({}) });
    const res = await h.app.inject({ method: 'POST', url: '/api/sync/catalog/all' });
    expect(res.statusCode).toBe(502);
    const error = expectEnvelope(res.body, 'upstream_error');
    expect(error.message).toContain('1 of 2 catalog(s) failed');
    expect((error.details as { results: unknown[] }).results).toHaveLength(2);
  });

  it('a module sync whose fetch throws → 502 upstream_error', async (): Promise<void> => {
    const h = buildHarness({ sync: failingSync({}) });
    const res = await h.app.inject({ method: 'POST', url: '/api/sync/modules' });
    expect(res.statusCode).toBe(502);
    expect(expectEnvelope(res.body, 'upstream_error').message).toContain('codeload: HTTP 503');
  });

  it('successes keep their 200 shapes', async (): Promise<void> => {
    const h = buildHarness();
    expect((await h.app.inject({ method: 'POST', url: `/api/sync/catalog/${CATALOG_ID}` })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'POST', url: '/api/sync/catalog/all' })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'POST', url: '/api/sync/modules' })).statusCode).toBe(200);
  });
});

// @vitest-environment node
/**
 * OpenAPI CONTRACT test (R4: the snapshot is a contract, not a
 * self-pinned file). The snapshot test proves the generator is stable;
 * this one proves the generator tells the TRUTH about the server:
 *
 * - the REAL runtime assembly (SQLite queue, library store, favorites
 *   engine, catalog file store) on the offline stub substrate serves its
 *   own document at GET /api/openapi.json, equal to the committed
 *   snapshot;
 * - every request below is checked against that served document: each
 *   REAL id the server minted (job, library, favorite, module) must
 *   satisfy its declared path-parameter schema (O1: every `{id}` used to
 *   be declared 32-hex, so `"1"` was "invalid"), and each JSON response
 *   must validate (ajv, draft 2020-12) against the schema declared for
 *   the status it came back with — an undeclared status fails too;
 * - jobs, library and catalog listings walk to the end through their
 *   cursors (I4/I5), and strict openapi-typescript generation over the
 *   served document succeeds.
 *
 * Spec/impl drift in either direction fails CI here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { createConfig } from '@redocly/openapi-core';
import openapiTS, { astToString } from 'openapi-typescript';
import type { OpenAPI3 } from 'openapi-typescript';
import { TimestampSchema } from '../../src/api/schemas.js';
import { FixtureMangaSite } from '../jobs/download/fixture-site.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import { createCatalogDb, type FixtureRow } from '../sync/db/fixtures.js';
import {
  BootGatedStub,
  STUB_MANGA_URL,
  STUB_MODULE_ID,
  bootStubRuntime,
  stubChapter,
  waitFor,
  type StubRuntime,
} from '../runtime/boot-gated-stub.js';

const SNAPSHOT_PATH = fileURLToPath(new URL('../../src/api/openapi.snapshot.json', import.meta.url));
const SPEC_ID = 'fmd-web-openapi';

interface OpenApiParameter {
  readonly name: string;
  readonly in: string;
  readonly schema: unknown;
}
interface OpenApiOperation {
  readonly parameters?: readonly OpenApiParameter[];
  readonly responses: Record<string, { content?: Record<string, unknown> }>;
}
type OpenApiDoc = OpenAPI3 & {
  readonly info: { readonly version: string };
  readonly paths: Record<string, Record<string, OpenApiOperation>>;
};

/** JSON-pointer escape of one segment (`/` → `~1`, `~` → `~0`). */
function pointer(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

const CATALOG_ROWS: readonly FixtureRow[] = [1, 2, 3, 4, 5].map((n): FixtureRow => ({
  link: `/m/${String(n)}`,
  title: `Title ${String(n)}`,
  genres: 'action',
  status: 'Ongoing',
  summary: `story ${String(n)}`,
  numchapter: n,
  jdn: 45000 + n,
}));

let site: FixtureMangaSite;
let dataDir = '';
let rt: StubRuntime;
let stub: BootGatedStub;
let doc: OpenApiDoc;
let ajv: Ajv2020;
const validators = new Map<string, ValidateFunction>();
/** Every (template, method, status) the walk exercised — the coverage floor below. */
const exercised = new Set<string>();

function validatorFor(ref: string): ValidateFunction {
  let validate = validators.get(ref);
  if (validate === undefined) {
    validate = ajv.compile({ $ref: `${SPEC_ID}#${ref}` });
    validators.set(ref, validate);
  }
  return validate;
}

function operation(template: string, method: string): OpenApiOperation {
  const op = doc.paths[template]?.[method];
  if (op === undefined) {
    throw new Error(`spec has no ${method.toUpperCase()} ${template}`);
  }
  return op;
}

/** The declared path-parameter schema must accept `value` (a REAL id). */
function expectParamValid(template: string, method: string, name: string, value: string): void {
  const op = operation(template, method);
  const index = (op.parameters ?? []).findIndex((p): boolean => p.in === 'path' && p.name === name);
  expect(index, `${template} declares {${name}}`).toBeGreaterThanOrEqual(0);
  const validate = validatorFor(`/paths/${pointer(template)}/${method}/parameters/${String(index)}/schema`);
  expect(validate(value), `${method.toUpperCase()} ${template} {${name}}=${JSON.stringify(value)}: ${ajv.errorsText(validate.errors)}`).toBe(true);
}

interface CallResult {
  readonly status: number;
  readonly body: unknown;
}

/**
 * One request checked against the served document: path params
 * validated BEFORE the call, the response's status must be declared and
 * its JSON body must validate against that status's schema.
 */
async function call(
  method: 'get' | 'post' | 'put' | 'delete',
  template: string,
  opts: { params?: Record<string, string>; query?: Record<string, string | number>; body?: unknown } = {},
): Promise<CallResult> {
  let url = template;
  for (const [name, value] of Object.entries(opts.params ?? {})) {
    expectParamValid(template, method, name, value);
    url = url.replace(`{${name}}`, encodeURIComponent(value));
  }
  const query = new URLSearchParams(
    Object.entries(opts.query ?? {}).map(([k, v]): [string, string] => [k, String(v)]),
  ).toString();
  const res = await rt.app.inject({
    method: method.toUpperCase() as 'GET',
    url: query === '' ? url : `${url}?${query}`,
    ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
  });
  const status = String(res.statusCode);
  const declared = operation(template, method).responses[status];
  expect(declared, `${method.toUpperCase()} ${template} answered undeclared ${status}: ${res.body}`).toBeDefined();
  exercised.add(`${method} ${template} ${status}`);
  const isJson = (res.headers['content-type'] ?? '').toString().startsWith('application/json');
  const body: unknown = isJson ? (JSON.parse(res.body) as unknown) : res.body;
  if (isJson && declared?.content?.['application/json'] !== undefined) {
    const validate = validatorFor(
      `/paths/${pointer(template)}/${method}/responses/${status}/content/${pointer('application/json')}/schema`,
    );
    expect(validate(body), `${method.toUpperCase()} ${template} ${status}: ${ajv.errorsText(validate.errors)}`).toBe(true);
  }
  return { status: res.statusCode, body };
}

async function enqueue(chapter: number): Promise<string> {
  const res = await call('post', '/api/jobs/download', {
    body: {
      moduleId: STUB_MODULE_ID,
      mangaUrl: STUB_MANGA_URL,
      mangaTitle: 'Contract Manga',
      chapterLink: stubChapter(chapter),
      chapterName: `Chapter ${String(chapter)}`,
      chapterPosition: chapter,
    },
  });
  expect(res.status).toBe(201);
  return (res.body as { job: { id: string } }).job.id;
}

beforeAll(async (): Promise<void> => {
  site = new FixtureMangaSite({ minImageMs: 1 });
  const base = await site.start();
  dataDir = mkTmpDir('openapi-contract');
  createCatalogDb(path.join(dataDir, 'catalogs', `${STUB_MODULE_ID}.db`), CATALOG_ROWS);
  stub = new BootGatedStub(() => base, { registryReleased: true });
  rt = await bootStubRuntime(dataDir, stub);
  await rt.bootstrap.run();

  const served = await rt.app.inject({ method: 'GET', url: '/api/openapi.json' });
  expect(served.statusCode).toBe(200);
  expect(served.headers['content-type']).toMatch(/^application\/json/);
  doc = served.json() as OpenApiDoc;

  ajv = new Ajv2020({ allErrors: true, strict: false });
  // The one format the document uses — checked with the server's own
  // timestamp schema so "valid" means what the server means.
  ajv.addFormat('date-time', (value: string): boolean => TimestampSchema.safeParse(value).success);
  ajv.addSchema(doc as object, SPEC_ID);
}, 60_000);

afterAll(async (): Promise<void> => {
  await rt.dispose();
  await site.stop();
  rmDir(dataDir);
});

describe('GET /api/openapi.json — the served contract', (): void => {
  it('is the committed snapshot (only info.version is the running server\'s)', (): void => {
    const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')) as OpenApiDoc;
    expect(doc.info.version).toBe('0.0.0-boot-gate');
    expect({ ...doc, info: { ...doc.info, version: snapshot.info.version } }).toEqual(snapshot);
  });

  it('strict openapi-typescript generation over the served document succeeds', async (): Promise<void> => {
    // openapi-typescript's default lint is the "minimal" ruleset; here
    // every structural rule that breaks generated clients is an ERROR.
    // (`operation-4xx-response` is deliberately absent: input-less reads
    // like /healthz have no client error to declare.)
    const redocly = await createConfig(
      {
        rules: {
          struct: 'error',
          'no-unresolved-refs': 'error',
          'operation-operationId-unique': 'error',
          'operation-operationId-url-safe': 'error',
          'operation-parameters-unique': 'error',
          'path-parameters-defined': 'error',
          'path-declaration-must-exist': 'error',
          'path-not-include-query': 'error',
          'no-identical-paths': 'error',
          'no-path-trailing-slash': 'error',
          'operation-2xx-response': 'error',
          'no-enum-type-mismatch': 'error',
          'no-schema-type-mismatch': 'error',
          'spec-components-invalid-map-name': 'error',
        },
      },
      { extends: ['minimal'] },
    );
    const ast = await openapiTS(doc, { redocly, silent: true });
    const out = astToString(ast);
    expect(out).toContain('"/api/openapi.json"');
    expect(out).toContain('"/api/jobs/{id}"');
  }, 30_000);

  it('path ids are declared per resource, not as one generic 32-hex id (O1)', (): void => {
    const schemaOf = (template: string, method: string): unknown =>
      operation(template, method).parameters?.find((p): boolean => p.in === 'path')?.schema;
    expect(schemaOf('/api/jobs/{id}', 'get')).toEqual({ type: 'string', pattern: '^\\d+$' });
    expect(schemaOf('/api/library/{id}/file', 'get')).toEqual({ type: 'string', pattern: '^\\d+$' });
    expect(schemaOf('/api/favorites/{id}', 'get')).toEqual({ type: 'string', minLength: 1 });
    expect(schemaOf('/api/modules/{id}', 'put')).toEqual({ type: 'string', pattern: '^[0-9a-f]{32}$' });
    // Negative control: the job id schema refuses a module id and the
    // module id schema refuses a job id — the checks below have teeth.
    const jobId = validatorFor(`/paths/${pointer('/api/jobs/{id}')}/get/parameters/0/schema`);
    expect(jobId(STUB_MODULE_ID.replaceAll('6', 'a'))).toBe(false);
    const moduleId = validatorFor(`/paths/${pointer('/api/modules/{id}')}/put/parameters/0/schema`);
    expect(moduleId('1')).toBe(false);
  });
});

describe('live responses + real ids validate against the served spec', (): void => {
  it('jobs + library: real SQLite ids, every page walked to the end', async (): Promise<void> => {
    const ids = [await enqueue(1), await enqueue(2), await enqueue(3)];
    await waitFor(
      (): boolean =>
        rt.services.jobs.list({ limit: 10 }).jobs.filter((job): boolean => job.state === 'done').length === 3,
      30_000,
    );

    for (const id of ids) {
      const one = await call('get', '/api/jobs/{id}', { params: { id } });
      expect(one.status).toBe(200);
    }
    const missing = await call('get', '/api/jobs/{id}', { params: { id: '999999' } });
    expect(missing.status).toBe(404);

    // Jobs: keyset walk, one row per page.
    const walkedJobs: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const page = await call('get', '/api/jobs', { query: { limit: 1, ...(cursor !== undefined ? { cursor } : {}) } });
      expect(page.status).toBe(200);
      const body = page.body as { jobs: Array<{ id: string }>; nextCursor?: string };
      walkedJobs.push(...body.jobs.map((job): string => job.id));
      cursor = body.nextCursor;
      if (cursor === undefined) {
        break;
      }
    }
    expect(cursor).toBeUndefined();
    expect([...walkedJobs].sort()).toEqual([...ids].sort());

    // Library: the same walk (I4 — `nextCursor` was never sent, so every
    // client stopped after the first page).
    const walkedFiles: string[] = [];
    cursor = undefined;
    for (let i = 0; i < 10; i += 1) {
      const page = await call('get', '/api/library', { query: { limit: 1, ...(cursor !== undefined ? { cursor } : {}) } });
      expect(page.status).toBe(200);
      const body = page.body as { files: Array<{ id: string }>; nextCursor?: string };
      expect(body.files).toHaveLength(1);
      walkedFiles.push(...body.files.map((file): string => file.id));
      cursor = body.nextCursor;
      if (cursor === undefined) {
        break;
      }
    }
    expect(cursor).toBeUndefined();
    expect(walkedFiles).toHaveLength(3);
    expect(new Set(walkedFiles).size).toBe(3);

    const firstFile = walkedFiles[0] as string;
    const file = await call('get', '/api/library/{id}/file', { params: { id: firstFile } });
    expect(file.status).toBe(200);

    const deleted = await call('delete', '/api/jobs/{id}', { params: { id: ids[2] as string } });
    expect(deleted.status).toBe(200);

    // Story 22's delete surface on the same real ids: `?data=true` answers
    // `dataDeleted` (+ `dataNotDeletedReason` when nothing was removed),
    // and DELETE /api/library/{id} takes the decimal library id.
    const withData = await call('delete', '/api/jobs/{id}', { params: { id: ids[1] as string }, query: { data: 'true' } });
    expect(withData.status).toBe(200);
    expect(withData.body).toHaveProperty('dataDeleted');
    const lastFile = walkedFiles[walkedFiles.length - 1] as string;
    const fileGone = await call('delete', '/api/library/{id}', { params: { id: lastFile } });
    expect([200, 404]).toContain(fileGone.status);
    const noArtifact = await call('delete', '/api/jobs/{id}', { params: { id: ids[0] as string }, query: { data: 'true' } });
    expect(noArtifact.status).toBe(200);
    const body = noArtifact.body as { dataDeleted: boolean; dataNotDeletedReason?: string };
    expect(body.dataDeleted || body.dataNotDeletedReason !== undefined).toBe(true);

    // Story 25's triage snapshot (typed failureCause rows) validates too.
    expect((await call('get', '/api/triage')).status).toBe(200);
  }, 60_000);

  it('favorites: the real LowerCase(ModuleID+Link) id round-trips through every {id} route', async (): Promise<void> => {
    const created = await call('post', '/api/favorites', {
      body: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL, autoDownload: false },
    });
    expect(created.status).toBe(201);
    const id = (created.body as { favorite: { id: string } }).favorite.id;
    expect(id).toBe(`${STUB_MODULE_ID}${STUB_MANGA_URL}`.toLowerCase());

    expect((await call('get', '/api/favorites')).status).toBe(200);
    expect((await call('get', '/api/favorites/{id}', { params: { id } })).status).toBe(200);
    expect((await call('put', '/api/favorites/{id}', { params: { id }, body: { title: 'Renamed' } })).status).toBe(200);
    stub.chapters = [stubChapter(1)];
    expect((await call('post', '/api/favorites/{id}/check', { params: { id } })).status).toBe(200);
    expect((await call('delete', '/api/favorites/{id}', { params: { id } })).status).toBe(200);
    expect((await call('get', '/api/favorites/{id}', { params: { id } })).status).toBe(404);
  }, 30_000);

  it('inbox: both views walk to the end with nextCursor; a garbage or cross-view cursor is a declared 400', async (): Promise<void> => {
    const created = await call('post', '/api/favorites', {
      body: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL, autoDownload: false },
    });
    expect(created.status).toBe(201);
    const id = (created.body as { favorite: { id: string } }).favorite.id;
    // Chapters 1-3 are already downloaded (the jobs walk above), so 4-6 are the arrivals.
    stub.chapters = [1, 2, 3, 4, 5, 6].map(stubChapter);
    expect((await call('post', '/api/favorites/{id}/check', { params: { id } })).status).toBe(200);

    const whole = await call('get', '/api/inbox', { query: { view: 'new' } });
    expect(whole.status).toBe(200);
    const all = (whole.body as { entries: Array<{ chapterKey: string }> }).entries.map((e): string => e.chapterKey);
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(whole.body).not.toHaveProperty('nextCursor');

    const walked: string[] = [];
    let cursor: string | undefined;
    let first: string | undefined;
    for (let i = 0; i < 20; i += 1) {
      const page = await call('get', '/api/inbox', { query: { view: 'new', limit: 1, ...(cursor !== undefined ? { cursor } : {}) } });
      expect(page.status).toBe(200);
      const body = page.body as { entries: Array<{ chapterKey: string }>; nextCursor?: string };
      walked.push(...body.entries.map((e): string => e.chapterKey));
      cursor = body.nextCursor;
      first ??= cursor;
      if (cursor === undefined) {
        break;
      }
    }
    expect(cursor).toBeUndefined();
    expect(walked).toEqual(all);

    expect((await call('get', '/api/inbox', { query: { cursor: 'not-a-cursor' } })).status).toBe(400);
    expect((await call('get', '/api/inbox', { query: { view: 'archive', cursor: first as string } })).status).toBe(400);
    expect((await call('get', '/api/inbox', { query: { view: 'archive', limit: 1 } })).status).toBe(200);
    expect((await call('delete', '/api/favorites/{id}', { params: { id } })).status).toBe(200);
  }, 30_000);

  it('catalog: latest and title walk to the end with nextCursor (I5), search pages validate', async (): Promise<void> => {
    expect((await call('get', '/api/modules')).status).toBe(200);
    for (const mode of ['latest', 'title'] as const) {
      const template = `/api/catalog/{id}/${mode}`;
      const links: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      for (; pages < 10; pages += 1) {
        const page = await call('get', template, {
          params: { id: STUB_MODULE_ID },
          query: { limit: 2, ...(cursor !== undefined ? { cursor } : {}) },
        });
        expect(page.status).toBe(200);
        const body = page.body as { entries: Array<{ link: string }>; nextCursor?: string; source: string };
        expect(body.source).toBe('catalog');
        links.push(...body.entries.map((entry): string => entry.link));
        cursor = body.nextCursor;
        if (cursor === undefined) {
          break;
        }
      }
      // 5 rows at 2 per page: exactly 3 pages, every row once, then no cursor.
      expect(pages, mode).toBe(2);
      expect(links.length, mode).toBe(5);
      expect(new Set(links).size, mode).toBe(5);
    }
    const latest = await call('get', '/api/catalog/{id}/latest', { params: { id: STUB_MODULE_ID }, query: { limit: 5 } });
    expect((latest.body as { entries: Array<{ link: string }> }).entries.map((e): string => e.link)).toEqual([
      '/m/5', '/m/4', '/m/3', '/m/2', '/m/1',
    ]);
    const bad = await call('get', '/api/catalog/{id}/latest', { params: { id: STUB_MODULE_ID }, query: { cursor: 'not-a-cursor' } });
    expect(bad.status).toBe(400);

    const search = await call('get', '/api/catalog/{id}/search', { params: { id: STUB_MODULE_ID }, query: { q: 'story', limit: 2 } });
    expect(search.status).toBe(200);
  });

  it('client errors are declared 4xx: malformed JSON, wrong content type, bad ids', async (): Promise<void> => {
    for (const [contentType, payload] of [
      ['application/json', '{"moduleId":'],
      ['application/json', ''],
      ['application/x-www-form-urlencoded', 'moduleId=x'],
    ] as const) {
      const res = await rt.app.inject({
        method: 'POST',
        url: '/api/favorites',
        headers: { 'content-type': contentType },
        payload,
      });
      expect(res.statusCode, `${contentType} ${JSON.stringify(payload)}`).toBe(400);
      expect(operation('/api/favorites', 'post').responses['400']).toBeDefined();
      const body = res.json() as { error: { code: string; details?: { reason?: string } } };
      expect(body.error.code).toBe('bad_request');
      expect(body.error.details?.reason).toMatch(/^FST_ERR_CTP_/);
    }
    const badJob = await rt.app.inject({ method: 'GET', url: '/api/jobs/not-a-number' });
    expect(badJob.statusCode).toBe(400);
  });

  it('every POST/PUT/DELETE declares the 400 its body parser answers (malformed or oversized body)', async (): Promise<void> => {
    const bodies: ReadonlyArray<{ label: string; payload: string; reason: string }> = [
      { label: 'malformed JSON', payload: '{"x":', reason: 'FST_ERR_CTP_INVALID_JSON_BODY' },
      { label: 'oversized JSON', payload: JSON.stringify({ x: 'y'.repeat(2 * 1024 * 1024) }), reason: 'FST_ERR_CTP_BODY_TOO_LARGE' },
    ];
    // A syntactically valid id per declared schema: the body is refused
    // before any handler (or id lookup) runs, so nothing is mutated.
    const sampleId = (schema: unknown): string => {
      const pattern = (schema as { pattern?: string }).pattern;
      return pattern === '^\\d+$' ? '999999' : pattern === '^[0-9a-f]{32}$' ? STUB_MODULE_ID : 'zz';
    };
    let checked = 0;
    for (const [template, ops] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        if (method !== 'post' && method !== 'put' && method !== 'delete') {
          continue;
        }
        let url = template;
        for (const param of op.parameters ?? []) {
          if (param.in === 'path') {
            url = url.replace(`{${param.name}}`, encodeURIComponent(sampleId(param.schema)));
          }
        }
        expect(op.responses['400'], `${method.toUpperCase()} ${template} declares 400`).toBeDefined();
        const validate = validatorFor(
          `/paths/${pointer(template)}/${method}/responses/400/content/${pointer('application/json')}/schema`,
        );
        for (const body of bodies) {
          const res = await rt.app.inject({
            method: method.toUpperCase() as 'POST',
            url,
            headers: { 'content-type': 'application/json' },
            payload: body.payload,
          });
          expect(res.statusCode, `${method.toUpperCase()} ${template} ${body.label}: ${res.body.slice(0, 200)}`).toBe(400);
          const parsed = res.json() as { error: { code: string; details?: { reason?: string } } };
          expect(validate(parsed), `${method.toUpperCase()} ${template}: ${ajv.errorsText(validate.errors)}`).toBe(true);
          expect(parsed.error.code).toBe('bad_request');
          expect(parsed.error.details?.reason, `${method.toUpperCase()} ${template} ${body.label}`).toBe(body.reason);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(80);
    // No operation anywhere declares a 413: the size limit is one 400 class.
    for (const ops of Object.values(doc.paths)) {
      for (const op of Object.values(ops)) {
        expect(op.responses['413']).toBeUndefined();
      }
    }
  }, 60_000);

  it('the walk covered every listing and {id} resource the story names', (): void => {
    for (const key of [
      'get /api/jobs 200',
      'get /api/jobs/{id} 200',
      'get /api/library 200',
      'get /api/library/{id}/file 200',
      'get /api/favorites/{id} 200',
      'get /api/inbox 200',
      'get /api/inbox 400',
      'delete /api/jobs/{id} 200',
      'delete /api/library/{id} 200',
      'get /api/triage 200',
      'get /api/catalog/{id}/latest 200',
      'get /api/catalog/{id}/title 200',
      'get /api/catalog/{id}/search 200',
    ]) {
      expect(exercised.has(key), key).toBe(true);
    }
  });
});

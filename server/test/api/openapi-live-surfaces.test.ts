/**
 * P2-9 / P2-10 (story 55): the spec must describe what scripts actually
 * receive.
 *
 * - Binary responses: GET /api/library/{id}/file streams
 *   application/octet-stream and GET /api/cover streams the upstream
 *   image/* — both were declared `200: application/json`, so generated
 *   clients parsed bytes as JSON.
 * - The `/ws` frames and every webhook delivery body were prose only
 *   (docs/API.md). They are now generated components: the `webhooks`
 *   section (OpenAPI 3.1) with one POST per event class, and an
 *   `x-websocket` entry pointing at the client/server frame unions.
 *
 * Real bodies: the four deliveries the mobile/API dry run's receiver
 * logged (evidence/lens-mobile-api-dryrun/hook.log, verbatim apart from
 * the job.failed sample being trimmed to one job) validate against the
 * SERVED document with ajv 2020-12, the same way the live lens did.
 */
import { describe, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { TimestampSchema, WEBHOOK_ENVELOPE_SCHEMAS } from '@fmd/contract';
import { generateOpenApiDocument } from '../../src/api/openapi.js';

const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, unknown> }> }>>;
  webhooks: Record<string, { post: { requestBody: { content: Record<string, { schema: { $ref: string } }> } } }>;
  'x-websocket': { path: string; clientMessage: { $ref: string }; serverMessage: { $ref: string } };
  components: { schemas: Record<string, unknown> };
};

const SPEC_ID = 'https://fmd-web.invalid/openapi.json';

function validatorFor(ref: string): (value: unknown) => { ok: boolean; errors: string } {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat('date-time', (value: string): boolean => TimestampSchema.safeParse(value).success);
  ajv.addSchema({ ...doc, $id: SPEC_ID } as unknown as Record<string, unknown>);
  const validate = ajv.compile({ $ref: `${SPEC_ID}${ref}` });
  return (value) => ({ ok: validate(value) === true, errors: ajv.errorsText(validate.errors) });
}

const REAL_DELIVERIES: readonly string[] = [
  '{"event":"webhook.test","sentAt":"2026-12-29T21:40:42.563Z","data":{"note":"fmd-web webhook test event — if you can read this, the pipe is wired"}}',
  '{"event":"chapter.downloaded","sentAt":"2026-12-29T21:47:21.704Z","data":{"moduleId":"29826228ef9e4d1bad17f4c22e8d9951","mangaTitle":"One Piece","mangaUrl":"https://mangakatana.com/manga/one-piece.49","chapterLink":"/manga/one-piece.49/c1","chapterName":"Chapter 1: Romance Dawn","chapterPosition":1,"fileName":"0001 Chapter 1 Romance Dawn.cbz","path":"/tmp/opencode/lens-mobile-api-data/library/One Piece/0001 Chapter 1 Romance Dawn.cbz","bytes":12063712,"format":"cbz","jobId":"5"}}',
  '{"event":"chapter.downloaded","sentAt":"2026-12-29T21:54:48.282Z","data":{"moduleId":"29826228ef9e4d1bad17f4c22e8d9951","mangaTitle":"one-piece.49","mangaUrl":"https://mangakatana.com/manga/one-piece.49","chapterLink":"https://mangakatana.com/manga/one-piece.49/c1","fileName":"c1.cbz","path":"/tmp/opencode/lens-mobile-api-data/library/One Piece/c1.cbz","bytes":12063691,"format":"cbz","jobId":"10"}}',
  '{"event":"job.failed","sentAt":"2026-12-29T21:55:54.745Z","data":{"moduleId":"74674292e13c496699b8c5e4efd4b583","siteName":"MangaKakalot","windowStartedAt":"2026-12-29T21:40:54.742Z","windowEndedAt":"2026-12-29T21:55:54.742Z","failureCount":4,"failureKinds":{"net":4},"failureCauses":{"antibot":4},"affectedSeriesCount":1,"sample":[{"jobId":"2","mangaUrl":"https://www.mangakakalot.gg/manga/one-piece-pirate-recipes","chapterLink":"/manga/one-piece-pirate-recipes/chapter-1","failureKind":"net","failureCause":"antibot","error":"GetPageNumber failed","failedAt":"2026-12-29T21:40:54.741Z"}],"firstError":"GetPageNumber failed","lastError":"GetPageNumber failed"}}',
];

describe('OpenAPI: binary responses are not JSON (P2-9)', () => {
  it('GET /api/library/{id}/file declares application/octet-stream; GET /api/cover declares image/*', () => {
    const file = doc.paths['/api/library/{id}/file']?.['get']?.responses['200']?.content ?? {};
    const cover = doc.paths['/api/cover']?.['get']?.responses['200']?.content ?? {};
    expect(Object.keys(file)).toEqual(['application/octet-stream']);
    expect(Object.keys(cover)).toEqual(['image/*']);
  });
});

describe('OpenAPI: webhooks and WS frames are in the contract (P2-10)', () => {
  it('every webhook event class has a webhooks entry whose body is a generated component', () => {
    expect(Object.keys(doc.webhooks).sort()).toEqual(Object.keys(WEBHOOK_ENVELOPE_SCHEMAS).sort());
    for (const [event, hook] of Object.entries(doc.webhooks)) {
      const ref = hook.post.requestBody.content['application/json']?.schema.$ref ?? '';
      const name = ref.slice('#/components/schemas/'.length);
      expect(doc.components.schemas[name], `${event} → ${ref}`).toBeDefined();
    }
  });

  it('the real deliveries the dry run received validate against the served spec', () => {
    for (const raw of REAL_DELIVERIES) {
      const body = JSON.parse(raw) as { event: string };
      const ref = doc.webhooks[body.event]?.post.requestBody.content['application/json']?.schema.$ref ?? '';
      const result = validatorFor(ref)(body);
      expect(result.ok, `${body.event}: ${result.errors}`).toBe(true);
    }
  });

  it('a delivery that breaks its event schema is refused (the schema is not a catch-all)', () => {
    const ref = doc.webhooks['chapter.downloaded']?.post.requestBody.content['application/json']?.schema.$ref ?? '';
    const missingJob = { event: 'chapter.downloaded', sentAt: '2026-12-29T21:47:21.704Z', data: { moduleId: 'x' } };
    expect(validatorFor(ref)(missingJob).ok).toBe(false);
    const wrongEvent = JSON.parse(REAL_DELIVERIES[1] as string) as Record<string, unknown>;
    expect(validatorFor(ref)({ ...wrongEvent, event: 'job.failed' }).ok).toBe(false);
  });

  it('x-websocket names /ws and its client hello + server frames validate', () => {
    const ws = doc['x-websocket'];
    expect(ws.path).toBe('/ws');
    const hello = validatorFor(ws.clientMessage.$ref);
    expect(hello({ type: 'hello', lastEventId: '5', epoch: 'abc' }).ok).toBe(true);
    expect(hello({ type: 'subscribe' }).ok).toBe(false);
    const server = validatorFor(ws.serverMessage.$ref);
    expect(server({ type: 'resync' }).ok).toBe(true);
    expect(server({ type: 'gap', fromId: '1', toId: '4' }).ok).toBe(true);
    const notice = JSON.parse(REAL_DELIVERIES[3] as string) as { event: string; data: unknown };
    expect(server({ type: 'notice', id: '9', notice: { event: notice.event, data: notice.data } }).ok).toBe(true);
  });
});

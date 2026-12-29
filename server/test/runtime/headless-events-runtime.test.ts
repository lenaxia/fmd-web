/**
 * [headless-events] story 23 on the REAL assembly: the production wiring
 * of chapter.new (inbox seam → notifier + WS) and of the terminal-failure
 * path (lane → PublishingJobQueue seam → structured `job_failed` log).
 * The coalesced job.failed window itself (15 min) is pinned with a manual
 * timer in server/test/webhook/headless.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WsServerMessageSchema, type WsServerMessageT } from '@fmd/contract';
import type { EngineDownloadOptions, ModuleDownloadHooks } from '../../src/engine/facade.js';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import {
  BootGatedStub,
  STUB_MANGA_URL,
  STUB_MODULE_ID,
  bootStubRuntime,
  stubChapter,
  waitFor,
  type StubRuntime,
} from './boot-gated-stub.js';

/** Every chapter download fails at the module session. */
class FailingDownloadStub extends BootGatedStub {
  override async createDownloadHooks(_moduleId: string, _options: EngineDownloadOptions): Promise<ModuleDownloadHooks> {
    throw new Error('module session failed: HTTP 503');
  }
}

let dataDir = '';
let rt: StubRuntime | undefined;
let receiver: http.Server;
let receiverUrl = '';
let deliveries: Array<{ event: string; data: Record<string, unknown> }> = [];

beforeEach(async (): Promise<void> => {
  dataDir = mkTmpDir('headless-runtime');
  deliveries = [];
  receiver = http.createServer((req, res): void => {
    let body = '';
    req.on('data', (chunk: Buffer): void => {
      body += chunk.toString('utf8');
    });
    req.on('end', (): void => {
      deliveries.push(JSON.parse(body) as { event: string; data: Record<string, unknown> });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => {
    receiver.listen(0, '127.0.0.1', resolve);
  });
  receiverUrl = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/hook`;
});

afterEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  await rt?.dispose();
  rt = undefined;
  await new Promise<void>((resolve) => {
    receiver.close((): void => resolve());
  });
  rmDir(dataDir);
});

function subscribe(runtime: StubRuntime): WsServerMessageT[] {
  const frames: WsServerMessageT[] = [];
  const sub = runtime.wsHub.connect({
    send: (data: string): void => {
      frames.push(WsServerMessageSchema.parse(JSON.parse(data)));
    },
    close: (): void => undefined,
    bufferedAmount: 0,
  });
  runtime.wsHub.onMessage(sub, JSON.stringify({ type: 'hello' }));
  return frames;
}

describe('headless events on the real runtime', (): void => {
  it('a check finding 2 new chapters delivers ONE chapter.new webhook + ONE WS notice', async (): Promise<void> => {
    const stub = new BootGatedStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const put = await rt.app.inject({ method: 'PUT', url: '/api/settings/webhook', payload: { url: receiverUrl, secret: '' } });
    expect(put.statusCode).toBe(200);
    const frames = subscribe(rt);

    const created = await rt.app.inject({ method: 'POST', url: '/api/favorites', payload: { moduleId: STUB_MODULE_ID, url: STUB_MANGA_URL } });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { favorite: { id: string } }).favorite.id;

    stub.chapters = [stubChapter(1), stubChapter(2), stubChapter(3)];
    const check = await rt.app.inject({ method: 'POST', url: `/api/favorites/${encodeURIComponent(id)}/check` });
    expect(check.statusCode).toBe(200);

    await waitFor(() => deliveries.some((d) => d.event === 'chapter.new'));
    const news = deliveries.filter((d) => d.event === 'chapter.new');
    expect(news).toHaveLength(1);
    expect(news[0]?.data).toMatchObject({ moduleId: STUB_MODULE_ID, chapterCount: 2 });
    expect((news[0]?.data['chapters'] as Array<{ link: string }>).map((c) => c.link)).toEqual([stubChapter(2), stubChapter(3)]);
    const wsNotices = frames.filter((f) => f.type === 'notice');
    expect(wsNotices).toHaveLength(1);
    expect(wsNotices[0]?.type === 'notice' ? wsNotices[0].notice.data : undefined).toEqual(news[0]?.data);

    // The inbox page served alongside carries the cursor field.
    const inbox = await rt.app.inject({ method: 'GET', url: '/api/inbox?limit=1' });
    expect(inbox.json()).toMatchObject({ newCount: 2, nextCursor: expect.any(String) });
  });

  it('a terminal download failure writes ONE structured job_failed log line with its cause', async (): Promise<void> => {
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (text.includes('"job_failed"')) {
        lines.push(text.trim());
        return true;
      }
      return (write as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);

    const stub = new FailingDownloadStub(() => 'http://127.0.0.1:9', { registryReleased: true });
    rt = await bootStubRuntime(dataDir, stub);
    await rt.bootstrap.run();
    const res = await rt.app.inject({
      method: 'POST',
      url: '/api/jobs/download',
      payload: { moduleId: STUB_MODULE_ID, mangaUrl: STUB_MANGA_URL, mangaTitle: 'Boot Gate Manga', chapterLink: stubChapter(1) },
    });
    expect(res.statusCode).toBe(201);
    const jobId = (res.json() as { job: { id: string } }).job.id;
    await waitFor(() => rt?.services.jobs.get(jobId)?.state === 'failed');
    await waitFor(() => lines.length > 0);

    expect(lines).toHaveLength(1);
    // the line carries the row's typed source (story 25) next to the kind
    const recorded = rt.services.jobs.get(jobId)?.failureCause;
    expect(recorded).toBe('engine');
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      level: 'warn',
      event: 'job_failed',
      module: STUB_MODULE_ID,
      jobId,
      failureKind: 'net',
      failureCause: recorded,
      cause: 'module session failed: HTTP 503',
      // stored host-relative (same site as the manga URL — A-P1-2)
      chapterLink: new URL(stubChapter(1)).pathname,
    });
  });
});

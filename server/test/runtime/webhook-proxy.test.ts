/**
 * v0.5 known issue (release-0.5.0 re-audit NEW 1): webhook deliveries
 * went out on Node's global fetch — direct — while every site hop rode
 * the operator's proxy. Now the PRODUCTION notifier (real assembly,
 * POST /api/settings/webhook/test) delivers through the GLOBAL proxy
 * and fails closed when that proxy is down: nothing reaches the
 * receiver directly.
 *
 * Offline: loopback receiver, loopback mini SOCKS5, the boot-gated stub
 * substrate (no Lua, no network).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkTmpDir, rmDir } from '../jobs/helpers.js';
import {
  deadPort,
  socks5,
  startCountingOrigin,
  startMiniSocks5,
  type CountingOrigin,
  type MiniSocks5,
} from '../engine/shims/outbound-fixtures.js';
import { BootGatedStub, bootStubRuntime, type StubRuntime } from './boot-gated-stub.js';

let receiver: CountingOrigin;
let proxy: MiniSocks5;
let dataDir = '';
let rt: StubRuntime;

const NO_PROXY = { type: '', host: '', port: '', user: '', pass: '' };

async function setProxy(body: Record<string, string>): Promise<void> {
  const res = await rt.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: body });
  expect(res.statusCode).toBe(200);
}

async function testSend(): Promise<{ delivered: boolean; attempts: number; error?: string }> {
  const res = await rt.app.inject({ method: 'POST', url: '/api/settings/webhook/test' });
  expect(res.statusCode).toBe(200);
  return res.json() as { delivered: boolean; attempts: number; error?: string };
}

beforeAll(async (): Promise<void> => {
  receiver = await startCountingOrigin();
  proxy = await startMiniSocks5();
  dataDir = mkTmpDir('webhook-proxy');
  rt = await bootStubRuntime(dataDir, new BootGatedStub(() => receiver.base));
  const put = await rt.app.inject({
    method: 'PUT',
    url: '/api/settings/webhook',
    // the counting origin answers 200 under /img/
    payload: { url: `${receiver.base}/img/hook`, secret: '' },
  });
  expect(put.statusCode).toBe(200);
}, 60_000);

afterAll(async (): Promise<void> => {
  await rt.dispose();
  await proxy.close();
  await receiver.close();
  rmDir(dataDir);
});

describe('webhook deliveries ride the global proxy', (): void => {
  it('control: no proxy → delivered directly', async (): Promise<void> => {
    await setProxy(NO_PROXY);
    const before = proxy.targets().length;
    const report = await testSend();
    expect(report).toMatchObject({ delivered: true, attempts: 1 });
    expect(receiver.paths()).toContain('/img/hook');
    expect(proxy.targets().length).toBe(before);
  });

  it('a global SOCKS5 proxy carries the delivery', async (): Promise<void> => {
    await setProxy(socks5(proxy.port));
    const hits = receiver.paths().length;
    const report = await testSend();
    expect(report).toMatchObject({ delivered: true, attempts: 1 });
    expect(proxy.targets()).toContain(`127.0.0.1:${String(receiver.port)}`);
    expect(receiver.paths().length).toBe(hits + 1);
  });

  it('a dead global proxy fails closed: the proxy is named, nothing goes direct', async (): Promise<void> => {
    const dead = await deadPort();
    await setProxy(socks5(dead));
    const connections = receiver.connections();
    const report = await testSend();
    expect(report.delivered).toBe(false);
    expect(report.error ?? '').toContain(`proxy request failed via SOCKS5 proxy 127.0.0.1:${String(dead)}`);
    expect(receiver.connections()).toBe(connections);
  }, 20_000);
});

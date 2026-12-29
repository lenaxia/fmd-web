// @vitest-environment node
/**
 * T7 (story 20, finding S3): GET /api/settings and every settings/module
 * response return NO secret values. The proxy password and the webhook
 * signing secret are write-only (`passSet` / `secretSet`); the API token
 * is never part of the settings snapshot. Omitting a write-only field on
 * PUT keeps the stored value (the M4 "silent secret wipe" is gone), with
 * one guard: a stored proxy password is NOT carried over to a different
 * proxy host or user.
 */
import { describe, expect, it } from 'vitest';
import { buildHarness, MODULE_A_ID } from './helpers.js';

const PASS = 'proxy-pass-0f9e';
const SECRET = 'hmac-secret-7c1d';
const TOKEN = 'e'.repeat(64);

function secretsIn(payload: string): string[] {
  return [PASS, SECRET, TOKEN].filter((value): boolean => payload.includes(value));
}

describe('GET /api/settings returns no secret values', (): void => {
  it('proxy password, webhook secret and API token never appear in any settings or module response', async (): Promise<void> => {
    const h = buildHarness();
    h.settings.setApiToken(TOKEN);
    const writes = [
      await h.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: { type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', pass: PASS } }),
      await h.app.inject({ method: 'PUT', url: '/api/settings/webhook', payload: { url: 'https://hooks.example/x', secret: SECRET } }),
      await h.app.inject({
        method: 'PUT',
        url: `/api/modules/${MODULE_A_ID}`,
        payload: { proxy: { type: 'SOCKS5', host: 's.lan', port: '1080', user: 'm', pass: PASS } },
      }),
    ];
    expect(writes.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const reads = [
      await h.app.inject({ method: 'GET', url: '/api/settings' }),
      await h.app.inject({ method: 'GET', url: '/api/modules' }),
      await h.app.inject({ method: 'GET', url: `/api/modules/${MODULE_A_ID}` }),
    ];
    for (const res of [...writes, ...reads]) {
      expect(secretsIn(res.payload), res.payload.slice(0, 120)).toEqual([]);
    }
    const settings = reads[0]?.json() as { proxy: Record<string, unknown>; webhook: Record<string, unknown> };
    expect(settings.proxy).toEqual({ type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', passSet: true, passState: 'set' });
    expect(settings.proxy).not.toHaveProperty('pass');
    expect(settings.webhook).toMatchObject({ url: 'https://hooks.example/x', secretSet: true, secretState: 'set' });
    expect(settings.webhook).not.toHaveProperty('secret');
    const moduleA = (reads[1]?.json() as { modules: { id: string; proxy: unknown }[] }).modules.find((m) => m.id === MODULE_A_ID);
    expect(moduleA?.proxy).toEqual({ type: 'SOCKS5', host: 's.lan', port: '1080', user: 'm', passSet: true, passState: 'set' });
    // The values are still stored and used (engine/notifier seams).
    expect(h.settings.get().proxy.pass).toBe(PASS);
    expect(h.settings.getWebhookSettings().secret).toBe(SECRET);
  });
});

describe('write-only update semantics', (): void => {
  it('proxy: omitted pass keeps it for the same host+user, drops it for a different host or user; "" clears', async (): Promise<void> => {
    const h = buildHarness();
    const put = (payload: Record<string, unknown>): Promise<unknown> =>
      h.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload });
    await put({ type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', pass: PASS });
    await put({ type: 'HTTP', host: 'p.lan', port: '8080', user: 'op' });
    expect(h.settings.get().proxy).toMatchObject({ port: '8080', pass: PASS });
    await put({ type: 'HTTP', host: 'elsewhere.example', port: '8080', user: 'op' });
    expect(h.settings.get().proxy.pass).toBe('');
    await put({ type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', pass: PASS });
    await put({ type: 'HTTP', host: 'p.lan', port: '3128', user: 'someone-else' });
    expect(h.settings.get().proxy.pass).toBe('');
    await put({ type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', pass: PASS });
    await put({ type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', pass: '' });
    expect(h.settings.get().proxy.pass).toBe('');
    await put({ type: 'HTTP', host: 'p.lan', port: '3128', user: 'op', pass: PASS });
    await put({ type: '', host: '', port: '', user: '' });
    expect(h.settings.get().proxy).toEqual({ type: '', host: '', port: '', user: '', pass: '' });
  });

  it('module proxy override: omitted pass keeps the override’s own stored password', async (): Promise<void> => {
    const h = buildHarness();
    const put = (proxy: Record<string, unknown>): Promise<unknown> =>
      h.app.inject({ method: 'PUT', url: `/api/modules/${MODULE_A_ID}`, payload: { proxy } });
    await put({ type: 'SOCKS5', host: 's.lan', port: '1080', user: 'm', pass: PASS });
    await put({ type: 'SOCKS5', host: 's.lan', port: '1081', user: 'm' });
    expect(h.settings.moduleProxyOverride(MODULE_A_ID)).toMatchObject({ port: '1081', pass: PASS });
  });

  it('webhook: omitted secret keeps it for the same url (no silent wipe, M4); "" makes deliveries unsigned', async (): Promise<void> => {
    const h = buildHarness();
    const put = (payload: Record<string, unknown>): Promise<unknown> =>
      h.app.inject({ method: 'PUT', url: '/api/settings/webhook', payload });
    await put({ url: 'https://hooks.example/x', secret: SECRET });
    await put({ url: 'https://hooks.example/x', events: { failureDigest: false } });
    expect(h.settings.getWebhookSettings()).toMatchObject({ url: 'https://hooks.example/x', secret: SECRET });
    await put({ url: 'https://hooks.example/x', secret: '' });
    expect(h.settings.getWebhookSettings().secret).toBe('');
  });

  it('webhook: a stored secret never follows a NEW url (PR #3 review note 1); a secret sent with the new url is kept', async (): Promise<void> => {
    const h = buildHarness();
    const put = (payload: Record<string, unknown>): Promise<unknown> =>
      h.app.inject({ method: 'PUT', url: '/api/settings/webhook', payload });
    await put({ url: 'https://hooks.example/x', secret: SECRET });
    await put({ url: 'https://attacker.example/x' });
    expect(h.settings.getWebhookSettings()).toMatchObject({ url: 'https://attacker.example/x', secret: '' });
    await put({ url: 'https://hooks.example/z', secret: SECRET });
    expect(h.settings.getWebhookSettings()).toMatchObject({ url: 'https://hooks.example/z', secret: SECRET });
  });
});

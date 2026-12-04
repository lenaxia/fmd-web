// @vitest-environment node
/**
 * Onboarding flag API tests ([salted-pintail-shines]): the ONE
 * server-side completion flag — the `onboarding` group riding GET
 * /api/settings (false by default), the one-way PUT
 * /api/settings/onboarding (`{completed: true}` is the only legal
 * body; a skip and a finish both land here), and the live seam the
 * assembly persists through (seed + write-back sink). Rides the
 * shared §10 offline harness (fastify.inject only).
 */
import { describe, expect, it } from 'vitest';
import { buildHarness } from './helpers.js';
import { InMemorySettingsService } from '../../src/api/services.js';

describe('onboarding flag API', (): void => {
  it('GET /api/settings carries the onboarding group, incomplete by default', async (): Promise<void> => {
    const h = buildHarness();
    const res = await h.app.inject({ method: 'GET', url: '/api/settings' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { onboarding: { completed: boolean } };
    expect(body.onboarding).toEqual({ completed: false });
  });

  it('PUT /api/settings/onboarding completes the flag and round-trips through GET', async (): Promise<void> => {
    const h = buildHarness();
    const put = await h.app.inject({
      method: 'PUT',
      url: '/api/settings/onboarding',
      payload: { completed: true },
    });
    expect(put.statusCode).toBe(200);
    expect((put.json() as { onboarding: { completed: boolean } }).onboarding).toEqual({
      completed: true,
    });
    const get = await h.app.inject({ method: 'GET', url: '/api/settings' });
    expect(((get.json() as { onboarding: { completed: boolean } }).onboarding).completed).toBe(
      true,
    );
  });

  it('the flag is one-way: the only legal body is {completed: true}', async (): Promise<void> => {
    const h = buildHarness();
    for (const payload of [
      { completed: false },
      { completed: 'true' },
      {},
    ]) {
      const res = await h.app.inject({
        method: 'PUT',
        url: '/api/settings/onboarding',
        payload,
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { error: { code: string } };
      expect(body.error.code).toBe('validation_error');
    }
    // Nothing flipped through the refused writes.
    const get = await h.app.inject({ method: 'GET', url: '/api/settings' });
    expect(((get.json() as { onboarding: { completed: boolean } }).onboarding).completed).toBe(
      false,
    );
  });

  it('repeated completion is idempotent', async (): Promise<void> => {
    const h = buildHarness();
    for (let i = 0; i < 2; i += 1) {
      const put = await h.app.inject({
        method: 'PUT',
        url: '/api/settings/onboarding',
        payload: { completed: true },
      });
      expect(put.statusCode).toBe(200);
    }
    const get = await h.app.inject({ method: 'GET', url: '/api/settings' });
    expect(((get.json() as { onboarding: { completed: boolean } }).onboarding).completed).toBe(
      true,
    );
  });

  it('the live seam: the seed carries the persisted flag, the sink fires on completion only', (): void => {
    const settings = new InMemorySettingsService();
    // Absent row → not completed (the fresh-install default).
    expect(settings.getOnboardingStatus()).toEqual({ completed: false });

    let sinkCalls = 0;
    settings.setOnboardingLive(true, (): void => {
      sinkCalls += 1;
    });
    expect(settings.getOnboardingStatus()).toEqual({ completed: true });
    expect(sinkCalls).toBe(0); // the seed never fires the sink

    settings.completeOnboarding();
    expect(sinkCalls).toBe(1); // the write-back fired exactly once
    expect(settings.getOnboardingStatus()).toEqual({ completed: true });
  });
});

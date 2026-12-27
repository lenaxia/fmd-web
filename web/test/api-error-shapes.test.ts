/**
 * [v0.4.1 incident] Malformed error-shape contract — every failure the
 * client can meet when the server dies mid-request (the OOM crash)
 * or a proxy answers instead:
 *
 *   - network errors (fetch rejection — server dropped mid-request),
 *   - empty bodies (server died after headers / CL:0),
 *   - non-JSON bodies (proxy HTML 502/504 pages),
 *   - non-envelope JSON (proxy {message: ...} bodies, bare JSON
 *     strings),
 *   - bodyless / non-envelope gateway statuses 502/504 (a 502 carrying
 *     the app's envelope is upstream_error: the SITE failed),
 *   - and the well-formed §10 envelope (no regression on the typed
 *     path).
 *
 * The pre-fix client read `e.error.message` unconditionally and threw
 * `undefined is not an object` (owner-reported, Safari) on the first
 * four. Contract now: unwrap() NEVER throws a TypeError on any of
 * these — every shape resolves to a typed ApiError whose message is
 * human ('server unreachable' class) and renders in the existing
 * toast/banner surfaces.
 *
 * Driven through the REAL generated client (createApiClient + an
 * injected fetch) so openapi-fetch's actual error path — the code
 * that produces these shapes — is what the assertions pin.
 */
import { describe, expect, it } from 'vitest';
import { createApiClient, type ApiClient } from '../src/api/client';
import { unwrap } from '../src/api/hooks';
import { APP_ERROR_CODES, ApiError, SERVER_UNREACHABLE_MESSAGE, TRANSPORT_RETRY_LIMIT, isAppErrorCode, shouldRetryQuery } from '../src/api/errors';
import { createAppQueryClient } from '../src/api/query-client';

/** Build the real generated client over one canned transport behavior. */
function clientOver(behavior: () => Promise<Response> | never): ApiClient {
  return createApiClient((): Promise<Response> => behavior() as Promise<Response>);
}

/** Assert `unwrap` rejects with an ApiError matching code/status/message. */
async function expectApiError(
  client: ApiClient,
  expected: { code: string; status: number; message?: RegExp },
): Promise<void> {
  let caught: unknown;
  try {
    await unwrap(client.GET('/api/modules'));
  } catch (err: unknown) {
    caught = err;
  }
  // The incident's crash was a TypeError, not a rejection — assert we
  // got a TYPED ApiError rejection on every malformed shape.
  expect(caught, 'unwrap must reject, not throw a TypeError').toBeInstanceOf(ApiError);
  const apiError: ApiError = caught as ApiError;
  expect(apiError.code).toBe(expected.code);
  expect(apiError.status).toBe(expected.status);
  if (expected.message !== undefined) {
    expect(apiError.message).toMatch(expected.message);
  }
}

describe('unwrap: malformed error shapes render a human typed error', () => {
  it('network error (fetch rejection): network_error, human message', async (): Promise<void> => {
    // Safari/Chrome transport failure — the exact "server died
    // mid-request" surface (connection reset before any byte).
    const client = clientOver((): never => {
      throw new TypeError('fetch failed');
    });
    await expectApiError(client, {
      code: 'network_error',
      status: 0,
      message: new RegExp(SERVER_UNREACHABLE_MESSAGE.slice(0, 'Server unreachable'.length)),
    });
  });

  it('proxy 502 with an HTML body: server_unreachable, human message', async (): Promise<void> => {
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(
        new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
      );
    });
    await expectApiError(client, {
      code: 'server_unreachable',
      status: 502,
      message: /^Server unreachable/,
    });
  });

  it('proxy 504 with non-envelope JSON: server_unreachable, human message', async (): Promise<void> => {
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'Gateway Timeout', retry_after: 30 }), {
          status: 504,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    await expectApiError(client, {
      code: 'server_unreachable',
      status: 504,
      message: /^Server unreachable/,
    });
  });

  it('empty body on an error status: server_unreachable, human message', async (): Promise<void> => {
    // Server crashed after sending headers — no envelope, no bytes.
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(new Response('', { status: 502 }));
    });
    await expectApiError(client, {
      code: 'server_unreachable',
      status: 502,
      message: /^Server unreachable/,
    });
  });

  it('non-envelope JSON string body: server_unreachable, human message', async (): Promise<void> => {
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(new Response('"Bad Gateway"', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }));
    });
    await expectApiError(client, {
      code: 'server_unreachable',
      status: 500,
      message: /unreadable error response \(HTTP 500\)/,
    });
  });

  it('502 upstream_error envelope (the APP answered: the SITE failed) renders the upstream message, never the unreachable copy', async (): Promise<void> => {
    // [error-mapping] The app emits 502 upstream_error from 30+ places
    // (GetInfo failed, blocked by an anti-bot page, TLS failure) — the
    // fmd-web server WAS reached; only the site was not.
    const message = 'GetInfo found no title and no chapters for https://site.example/m/1 (HTTP 403) — blocked by anti-bot challenge (HTTP 403, Server: cloudflare)';
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'upstream_error', message } }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    let caught: unknown;
    try {
      await unwrap(client.GET('/api/modules'));
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiError = caught as ApiError;
    expect(apiError.code).toBe('upstream_error');
    expect(apiError.status).toBe(502);
    expect(apiError.message).toBe(message);
    expect(apiError.message).not.toContain('could not be reached');
    expect(apiError.message).not.toContain(SERVER_UNREACHABLE_MESSAGE);
  });

  it('504 with an app envelope keeps the typed code + message too', async (): Promise<void> => {
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'upstream_error', message: 'GetInfo failed: deadline (deadline)' } }), {
          status: 504,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    await expectApiError(client, { code: 'upstream_error', status: 504, message: /^GetInfo failed: deadline/ });
  });

  it('a bare 502 (proxy, no envelope) is STILL the server-unreachable class', async (): Promise<void> => {
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'text/plain' } }));
    });
    await expectApiError(client, { code: 'server_unreachable', status: 502, message: /could not be reached/ });
  });

  it('well-formed §10 envelope: typed passthrough (no hardening regression)', async (): Promise<void> => {
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'not_found', message: 'no such module' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    await expectApiError(client, {
      code: 'not_found',
      status: 404,
      message: /^no such module$/,
    });
  });
});

describe('shouldRetryQuery: no blind retry loop for a deliberate server answer', () => {
  it('upstream_error (and every other typed envelope) is never retried', (): void => {
    expect(shouldRetryQuery(0, new ApiError('GetInfo failed: TLS handshake', 'upstream_error', 502))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError('no such module', 'not_found', 404))).toBe(false);
  });

  it('transport classes retry up to the limit, then stop', (): void => {
    const proxy = new ApiError(SERVER_UNREACHABLE_MESSAGE, 'server_unreachable', 502);
    const network = new ApiError(SERVER_UNREACHABLE_MESSAGE, 'network_error', 0);
    expect(shouldRetryQuery(0, proxy)).toBe(true);
    expect(shouldRetryQuery(1, network)).toBe(true);
    expect(shouldRetryQuery(TRANSPORT_RETRY_LIMIT, proxy)).toBe(false);
  });
});

describe('gateway envelope allowlist (review S1)', () => {
  it('at 502 a proxy envelope with a code the app never emits stays server_unreachable', async (): Promise<void> => {
    const client = clientOver((): Promise<Response> =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'bad_gateway', message: 'upstream connect error' } }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    await expectApiError(client, { code: 'server_unreachable', status: 502, message: /could not be reached/ });
  });

  it('the allowlist is exactly the app codes (prototype keys are not codes)', (): void => {
    for (const code of APP_ERROR_CODES) {
      expect(isAppErrorCode(code)).toBe(true);
    }
    expect(isAppErrorCode('bad_gateway')).toBe(false);
    expect(isAppErrorCode('toString')).toBe(false);
  });
});

describe('createAppQueryClient wiring (review S5)', () => {
  async function callsUntilSettled(responses: ReadonlyArray<() => Response>): Promise<{ calls: number; ok: boolean }> {
    let calls = 0;
    const api = createApiClient((): Promise<Response> => {
      const make = responses[Math.min(calls, responses.length - 1)];
      calls += 1;
      return Promise.resolve(make !== undefined ? make() : new Response('', { status: 500 }));
    });
    const queryClient = createAppQueryClient();
    try {
      await queryClient.fetchQuery({ queryKey: ['modules'], queryFn: () => unwrap(api.GET('/api/modules')), retryDelay: 0 });
      return { calls, ok: true };
    } catch {
      return { calls, ok: false };
    } finally {
      queryClient.clear();
    }
  }

  it('a 502 upstream_error is fetched exactly once (no retry loop against the failing site)', async (): Promise<void> => {
    const result = await callsUntilSettled([
      (): Response => Response.json({ error: { code: 'upstream_error', message: 'GetInfo failed' } }, { status: 502 }),
    ]);
    expect(result).toEqual({ calls: 1, ok: false });
  });

  it('a proxy 502 is retried and recovers', async (): Promise<void> => {
    const result = await callsUntilSettled([
      (): Response => new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } }),
      (): Response => Response.json({ modules: [] }, { status: 200 }),
    ]);
    expect(result).toEqual({ calls: 2, ok: true });
  });
});

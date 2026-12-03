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
 *   - gateway statuses 502/504 whatever their body claims,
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
import { ApiError, SERVER_UNREACHABLE_MESSAGE } from '../src/api/errors';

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

  it('502 with a valid-LOOKING envelope is still the unreachable class', async (): Promise<void> => {
    // A proxy status is never trusted to carry a readable envelope —
    // whatever the body claims, the human class renders.
    const client = clientOver((): Promise<Response> => {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'internal_error', message: 'not really' } }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    await expectApiError(client, {
      code: 'server_unreachable',
      status: 502,
      message: /^Server unreachable/,
    });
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

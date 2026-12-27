/**
 * Typed error raised when a §10 route answers with the error envelope
 * (`components["schemas"]["ApiErrorEnvelope"]`) or the transport fails.
 * React Query surfaces this as the query/mutation error.
 *
 * [v0.4.1 incident] Hardened malformed-error shapes: when the server
 * dies mid-request (the OOM crash), when a reverse proxy answers
 * 502/504 with its own HTML/JSON, or when any non-envelope body
 * arrives, openapi-fetch hands the RAW body (parsed-or-not) to the
 * error path — and the old `throwEnvelope` read `error.error.message`
 * unconditionally, throwing `undefined is not an object` (owner-
 * reported on Safari) instead of rendering feedback. Every malformed
 * shape now resolves to a typed {@link ApiError} with a HUMAN
 * 'server unreachable'-class message — never a TypeError.
 */
import type { components } from './openapi';

export type ApiErrorEnvelopeT = components['schemas']['ApiErrorEnvelope'];

/** Client-side transport codes (never on the wire). */
export type ApiTransportErrorCode = 'network_error' | 'server_unreachable';

export class ApiError extends Error {
  readonly code: ApiErrorEnvelopeT['error']['code'] | ApiTransportErrorCode;
  readonly status: number;

  constructor(message: string, code: ApiError['code'], status: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Statuses that mean "the request never reached a healthy fmd-web
 * server" WHEN they arrive without the app's error envelope: fetch
 * rejection (status 0) and the proxy gateway class (502 Bad Gateway,
 * 504 Gateway Timeout). The app itself DOES emit 502 `upstream_error`
 * (a site fetch failed: TLS, anti-bot page, module error) — always as
 * a §10 envelope, which {@link throwEnvelope} reads first.
 */
export function isServerUnreachableStatus(status: number): boolean {
  return status === 0 || status === 502 || status === 504;
}

/** Human message for the unreachable class (toasts and banners). */
export const SERVER_UNREACHABLE_MESSAGE =
  'Server unreachable — the fmd-web server could not be reached. It may be restarting or under load; retry in a moment.';

/** Type guard: is this error body the typed §10 envelope? */
export function isApiErrorEnvelope(body: unknown): body is ApiErrorEnvelopeT {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  const error: unknown = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { code, message } = error as { code?: unknown; message?: unknown };
  return typeof code === 'string' && typeof message === 'string';
}

/**
 * Malformed/unreachable error body → typed ApiError with a human
 * message: gateway statuses get the 'server unreachable' class; other
 * statuses keep the HTTP code in an equally human line.
 */
export function unreachableResponseError(status: number): ApiError {
  const message = isServerUnreachableStatus(status)
    ? SERVER_UNREACHABLE_MESSAGE
    : `The server returned an unreadable error response (HTTP ${String(status)}). It may be restarting; retry in a moment.`;
  return new ApiError(message, 'server_unreachable', status);
}

/**
 * Flatten a wire error envelope into an ApiError (thrown). An
 * app-shaped envelope wins at EVERY status — a 502 `upstream_error`
 * means the fmd-web server answered and the SITE failed, so its
 * message (the real cause) renders, never the proxy-outage copy.
 * Malformed bodies (empty strings, proxy HTML, non-envelope JSON — the
 * shapes that previously crashed with 'undefined is not an object')
 * fall back to the typed unreachable class instead of throwing a
 * TypeError; only those make a 502/504 read as 'server unreachable'.
 */
export function throwEnvelope(error: unknown, status: number): never {
  if (isApiErrorEnvelope(error)) {
    throw new ApiError(error.error.message, error.error.code, status);
  }
  throw unreachableResponseError(status);
}

/** Retries a query gets for a transport-class failure (React Query `retry`). */
export const TRANSPORT_RETRY_LIMIT = 2;

/**
 * React Query retry policy: only the transport classes (fetch
 * rejection, proxy/unreadable answers — the server may be restarting)
 * are retried. A typed envelope is the server's deliberate answer: a
 * 4xx will not change, and re-sending an `upstream_error` request
 * just hits the failing site again — those surface at once.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= TRANSPORT_RETRY_LIMIT) {
    return false;
  }
  if (error instanceof ApiError) {
    return error.code === 'network_error' || error.code === 'server_unreachable';
  }
  return true;
}

/**
 * Transport-level failure (fetch rejection): typed network error with
 * a HUMAN message — the browser's own cause text ('fetch failed',
 * 'network error') is technical noise for a toast, so it is kept as a
 * trailing parenthetical only.
 */
export function throwNetwork(cause: unknown): never {
  const detail = cause instanceof Error ? cause.message : String(cause);
  throw new ApiError(`${SERVER_UNREACHABLE_MESSAGE} (${detail})`, 'network_error', 0);
}

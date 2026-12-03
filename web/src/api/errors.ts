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
 * server": fetch rejection (status 0) and the proxy gateway class
 * (502 Bad Gateway, 504 Gateway Timeout). The app server itself never
 * emits these — when they appear, something BETWEEN the client and
 * the app answered (or nothing did).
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
 * Flatten a wire error envelope into an ApiError (thrown). Malformed
 * bodies (empty strings, proxy HTML, non-envelope JSON — the shapes
 * that previously crashed with 'undefined is not an object') fall
 * back to the typed unreachable class instead of throwing a
 * TypeError. Gateway statuses (502/504) are never trusted to carry a
 * readable envelope, whatever their body claims to be.
 */
export function throwEnvelope(error: unknown, status: number): never {
  if (isServerUnreachableStatus(status)) {
    throw unreachableResponseError(status);
  }
  if (isApiErrorEnvelope(error)) {
    throw new ApiError(error.error.message, error.error.code, status);
  }
  throw unreachableResponseError(status);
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

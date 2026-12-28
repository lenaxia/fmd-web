/**
 * Typed API error envelope (DESIGN.md §10): every non-2xx response uses
 * ONE shape — `{ error: { code, message, details? } }` — produced by the
 * Fastify error handler in `app.ts`. Handlers and services throw
 * {@link ApiError}; everything else falls through as `internal_error`.
 *
 * `ApiError`/`ApiErrorCode`/`ApiErrorBody` are DEFINED in @fmd/contract
 * (engine-boundary story): engine-side module services throw the SAME
 * typed domain error, so the envelope rendering below recognizes every
 * typed failure in the app without the engine importing the api layer.
 * Re-exported here so existing api-layer imports stay untouched.
 */
import { ApiError, type ApiErrorBody, type ApiErrorCode } from '@fmd/contract';

export { ApiError };
export type { ApiErrorBody, ApiErrorCode };

/** 400 with the zod issue list as details. */
export function validationError(message: string, issues: readonly unknown[]): ApiError {
  return new ApiError(400, 'validation_error', message, { issues });
}

/**
 * 409 for a create/resume/retry of a FINISHED chapter (its library file
 * on record) when no retained job row stands for it (NORTHSTAR §3 "no
 * re-downloads"): only an explicit redownload fetches it again.
 */
export function alreadyDownloaded(moduleId: string, chapterLink: string): ApiError {
  return new ApiError(
    409,
    'conflict',
    `chapter already downloaded: ${chapterLink} — request an explicit redownload to fetch it again`,
    { reason: 'already_downloaded', moduleId, chapterLink },
  );
}

/** Whether `err` is the {@link alreadyDownloaded} 409. */
export function isAlreadyDownloaded(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status === 409 &&
    typeof err.details === 'object' &&
    err.details !== null &&
    (err.details as { reason?: unknown }).reason === 'already_downloaded'
  );
}

/** 404 for an unknown resource of the given kind. */
export function notFound(kind: string, id: string): ApiError {
  return new ApiError(404, 'not_found', `unknown ${kind}: ${id}`);
}

/**
 * A request the HTTP framework refused before any handler ran: Fastify's
 * body parsing (malformed JSON, an empty JSON body, an unsupported
 * Content-Type, a body over the 1 MiB limit) and the multipart plugin
 * throw errors carrying a 4xx `statusCode` and an `FST_*` code. Those
 * are CLIENT errors — never `internal_error` — rendered as 400.
 */
function frameworkClientError(err: unknown): { status: number; reason: string; message: string } | undefined {
  if (!(err instanceof Error)) {
    return undefined;
  }
  const { statusCode, code } = err as Error & { statusCode?: unknown; code?: unknown };
  if (typeof statusCode !== 'number' || statusCode < 400 || statusCode > 499) {
    return undefined;
  }
  if (typeof code !== 'string' || !code.startsWith('FST_')) {
    return undefined;
  }
  // Every refused request — bad JSON, a wrong or missing content type,
  // a body over the size limit (Fastify's 413) — is a plain 400, the
  // same class the FMD2 import's own 100 MB upload cap answers, so
  // scripts key on one status; `details.reason` names the refusal.
  return { status: 400, reason: code, message: err.message };
}

/** Render any thrown value into the envelope (error handler input). */
export function toErrorBody(err: unknown): { status: number; body: ApiErrorBody } {
  const refused = frameworkClientError(err);
  if (refused !== undefined) {
    return {
      status: refused.status,
      body: { error: { code: 'bad_request', message: refused.message, details: { reason: refused.reason } } },
    };
  }
  if (err instanceof ApiError) {
    const details = err.details;
    return {
      status: err.status,
      body: {
        error:
          details === undefined
            ? { code: err.code, message: err.message }
            : { code: err.code, message: err.message, details },
      },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    status: 500,
    body: { error: { code: 'internal_error', message } },
  };
}

/**
 * [plain-errors] (lens L-05/L-08) The words a person reads for an API
 * error. The banner used to lead with the raw envelope code
 * (`upstream_error`) and the server's text, which named a synthetic
 * "HTTP 500" for failures where no HTTP exchange happened. Here:
 *
 * - a site failure (`upstream_error`) reads by its typed cause
 *   (`details.cause`, set server-side): the proxy, our own outbound
 *   policy, an anti-bot page, the module, or the site/network — with the
 *   REAL status (`details.httpStatus`) only when the site answered;
 * - every other code reads as a short plain sentence;
 * - the server's own text stays available as the detail line (it names
 *   the host, the DNS error, the status line — the actual evidence).
 */
import { ApiError } from './errors';

/** The `upstream_error` cause vocabulary (contract `ErrorCause`). */
export type ErrorCauseT = 'module_error' | 'network' | 'antibot' | 'engine' | 'storage' | 'policy' | 'proxy';

export interface PlainError {
  /** One plain sentence: what went wrong. */
  readonly title: string;
  /** What to do about it (absent when there is nothing specific). */
  readonly hint?: string;
  /** The real HTTP status the site answered with (never invented). */
  readonly httpStatus?: number;
  /** The server's own text (the evidence), when it adds anything. */
  readonly detail?: string;
  /** Whether trying again can help (transient causes). */
  readonly retryable: boolean;
}

const CAUSES: ReadonlySet<string> = new Set(['module_error', 'network', 'antibot', 'engine', 'storage', 'policy', 'proxy']);

function detailsRecord(details: unknown): Record<string, unknown> | undefined {
  return typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : undefined;
}

/** The typed cause of an upstream_error envelope, when the server sent one. */
export function upstreamCauseOf(error: unknown): ErrorCauseT | undefined {
  if (!(error instanceof ApiError)) {
    return undefined;
  }
  const cause = detailsRecord(error.details)?.['cause'];
  return typeof cause === 'string' && CAUSES.has(cause) ? (cause as ErrorCauseT) : undefined;
}

function httpStatusOf(error: ApiError): number | undefined {
  const status = detailsRecord(error.details)?.['httpStatus'];
  return typeof status === 'number' && Number.isInteger(status) && status > 0 ? status : undefined;
}

/** Plain words for one failure cause (shared with favorites check failures). */
export function causeCopy(cause: ErrorCauseT | null | undefined, httpStatus?: number): Omit<PlainError, 'detail'> {
  switch (cause) {
    case 'proxy':
      return {
        title: 'The proxy is not answering, so the site was not reached.',
        hint: 'Check the proxy in Settings → Proxy (or clear it to connect directly). The site itself is not marked down.',
        retryable: true,
      };
    case 'policy':
      return {
        title: "This server's outbound rules blocked the request before it was sent.",
        hint: 'Allow the host (FMD_HTTP_ALLOW_HOSTS) or check the proxy host; the server log names it.',
        retryable: false,
      };
    case 'antibot':
      return {
        title: 'The site answered with an anti-bot check instead of the page.',
        hint: 'A browser sidecar (FMD_WEB_BROWSER_SIDECAR_URL, see the runbook) can pass these checks; or retry later.',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        retryable: true,
      };
    case 'module_error':
      return {
        title: "fmd-web could not read this site's page.",
        hint: 'The site may have changed its layout; an update to its site support usually fixes it.',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        retryable: true,
      };
    case 'engine':
    case 'storage':
      return { title: 'This server failed while handling the request.', retryable: true };
    case 'network':
      return httpStatus !== undefined
        ? { title: 'The site answered with an error.', httpStatus, retryable: true }
        : {
            title: 'The site could not be reached.',
            hint: 'It may be down, or its address may not resolve right now.',
            retryable: true,
          };
    case null:
    case undefined:
      return { title: 'The site request failed.', ...(httpStatus !== undefined ? { httpStatus } : {}), retryable: true };
  }
}

const CODE_TITLES: Readonly<Record<string, { title: string; retryable: boolean }>> = {
  validation_error: { title: 'That input was not accepted.', retryable: false },
  bad_request: { title: 'The request was not accepted.', retryable: false },
  not_found: { title: 'Not found.', retryable: false },
  conflict: { title: 'That conflicts with the current state.', retryable: true },
  internal_error: { title: 'The server hit an unexpected error.', retryable: true },
  no_site_match: { title: 'No installed site matches that address.', retryable: false },
  ambiguous_site: { title: 'More than one site matches that address.', retryable: false },
  path_outside_library_root: { title: 'That path is outside the library folder.', retryable: false },
  forbidden: { title: 'This request is not allowed from here.', retryable: false },
  misdirected_request: { title: 'This request reached the wrong host name.', retryable: false },
  server_unreachable: { title: 'The fmd-web server could not be reached.', retryable: true },
  network_error: { title: 'The fmd-web server could not be reached.', retryable: true },
};

/** The plain-words reading of any error a hook surfaces. */
export function plainError(error: unknown): PlainError {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof ApiError)) {
    return { title: 'Something went wrong.', ...(message !== '' ? { detail: message } : {}), retryable: true };
  }
  if (error.code === 'upstream_error') {
    const copy = causeCopy(upstreamCauseOf(error), httpStatusOf(error));
    return { ...copy, ...(message !== '' ? { detail: message } : {}) };
  }
  const entry = CODE_TITLES[error.code];
  if (entry === undefined) {
    return { title: message !== '' ? message : 'Something went wrong.', retryable: true };
  }
  // the unreachable class's own message is already the full human copy
  if (error.code === 'server_unreachable' || error.code === 'network_error') {
    return { title: message !== '' ? message : entry.title, retryable: true };
  }
  return { title: entry.title, ...(message !== '' ? { detail: message } : {}), retryable: entry.retryable };
}

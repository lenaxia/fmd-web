/**
 * Typed failure causes, set at the SOURCE (story 25): the engine knows
 * why a download step failed — the module's last HTTP hop, a missing
 * handler, a dead engine thread — at the moment it fails, so it says so
 * in a typed field instead of leaving triage to re-derive the cause
 * from error text later (story 05: the lane recorded nearly every
 * failure as kind `net`, and triage regex-matched the message).
 *
 * The vocabulary is the contract's `JobFailureCause`
 * (module_error | network | antibot | engine | storage | policy). A cause rides
 * a thrown Error as the `failureCause` property ({@link CausedError}),
 * survives the engine-thread boundary in the serialized error envelope,
 * and is read back with {@link failureCauseOf}.
 */
import type { JobFailureCause } from '@fmd/contract';
import { checkAntiBot } from '../state/antibot.js';

export type { JobFailureCause };

/** An Error that carries its typed cause. */
export class CausedError extends Error {
  public readonly failureCause: JobFailureCause;

  public constructor(message: string, failureCause: JobFailureCause) {
    super(message);
    this.name = 'CausedError';
    this.failureCause = failureCause;
  }
}

const CAUSES: readonly JobFailureCause[] = ['module_error', 'network', 'antibot', 'engine', 'storage', 'policy'];

/** Type guard for the cause vocabulary. */
export function isJobFailureCause(value: unknown): value is JobFailureCause {
  return typeof value === 'string' && (CAUSES as readonly string[]).includes(value);
}

/** The typed cause an error carries, if any. */
export function failureCauseOf(error: unknown): JobFailureCause | undefined {
  if (error === null || typeof error !== 'object') {
    return undefined;
  }
  const cause = (error as { readonly failureCause?: unknown }).failureCause;
  return isJobFailureCause(cause) ? cause : undefined;
}

/** Attach a cause to an existing error (keeps message + stack). */
export function withFailureCause<E extends Error>(error: E, cause: JobFailureCause): E & { failureCause: JobFailureCause } {
  return Object.assign(error, { failureCause: cause });
}

/** The pipeline's surviving view of the last hop (http-pipeline.ts). */
export interface LastHopView {
  readonly resultCode: number;
  readonly resultString: string;
  readonly lastResponse?: { readonly resultCode: number; readonly contentType: string; readonly server: string } | undefined;
  /** fmd-web's own outbound policy refused the hop (set at the refusal). */
  readonly refused?: boolean;
}

/**
 * What the module's LAST hop says about a failed step:
 * - refused by fmd-web's own outbound policy (allow-list, private-target
 *   guard, proxy host — the pipeline's `refused` flag, set where the
 *   refusal happened) → `policy`: nothing reached the site, the fix is
 *   configuration;
 * - an anti-bot page (FMD2 `____CheckAntiBot`, checkantibot.lua:5-12:
 *   403/429/503 + text/html + cloudflare/ddos-guard) → `antibot`;
 * - a transport failure (the pipeline's synthetic 500 with the
 *   transport's text) or any HTTP error status ≥ 400 → `network`;
 * - a clean hop (or no hop at all, or a cancelled one) → undefined: the
 *   step failed for the module's own reasons.
 */
export function causeOfLastHop(hop: LastHopView | undefined): JobFailureCause | undefined {
  if (hop === undefined) {
    return undefined;
  }
  if (hop.refused === true) {
    return 'policy';
  }
  if (hop.lastResponse !== undefined && checkAntiBot(hop.lastResponse)) {
    return 'antibot';
  }
  const code = Math.trunc(hop.resultCode);
  if (!Number.isFinite(code) || code === 0) {
    return undefined; // no hop / a header refused at the wire boundary / cancelled before sending
  }
  if (hop.resultString.trim() === 'Terminated') {
    return undefined; // our own cancellation, not the origin
  }
  return code >= 400 ? 'network' : undefined;
}

/**
 * Local-filesystem failures (Node fs errors) → `storage`. Errno codes
 * are read from the error object, never guessed from text: a
 * `connect EACCES` (egress firewall) is a network fault, so only
 * errors raised by a filesystem syscall count.
 */
const FS_SYSCALLS = new Set([
  'open', 'mkdir', 'rename', 'write', 'unlink', 'copyfile', 'scandir', 'access', 'rmdir', 'symlink',
  'chmod', 'utime', 'close', 'fsync', 'ftruncate', 'read', 'stat', 'lstat', 'readdir', 'link',
]);
const FS_ONLY_CODES = new Set(['ENOSPC', 'EROFS', 'EDQUOT', 'EISDIR', 'ENOTDIR', 'EXDEV']);

export function isStorageError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }
  const { code, syscall } = error as { readonly code?: unknown; readonly syscall?: unknown };
  if (typeof code === 'string' && FS_ONLY_CODES.has(code)) {
    return true;
  }
  return typeof code === 'string' && typeof syscall === 'string' && FS_SYSCALLS.has(syscall);
}

/**
 * [plain-errors] The last hop's failure in words, for a job's error text
 * (lens L-05/L-08: "GetPageNumber failed" alone hid the DNS / proxy
 * reason): the transport's own text when no HTTP exchange happened
 * ("getaddrinfo EAI_AGAIN …", "proxy unreachable (…): connect
 * ECONNREFUSED …") — never a made-up "HTTP 500" — else the real status
 * of an error answer. Undefined for a clean, absent or cancelled hop.
 */
export function detailOfLastHop(
  hop: LastHopView | undefined,
): string | undefined {
  if (hop === undefined || hop.resultString.trim() === 'Terminated') {
    return undefined;
  }
  const text = hop.resultString.trim().replace(/\s+/g, ' ').slice(0, 200);
  if (hop.lastResponse === undefined) {
    return text === '' ? undefined : text;
  }
  const code = Math.trunc(hop.lastResponse.resultCode);
  if (code < 400) {
    return undefined;
  }
  return text === '' ? `HTTP ${String(code)}` : `HTTP ${String(code)}: ${text}`;
}

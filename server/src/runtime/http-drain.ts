import type { Server } from 'node:http';

export interface CloseHttpServerOptions {
  /** How long in-flight requests may run before their sockets are destroyed. */
  readonly graceMs: number;
  /** How often idle keep-alive sockets are swept while waiting. */
  readonly pollMs?: number;
}

export interface CloseHttpServerResult {
  /** True when sockets were still open at the grace and were destroyed. */
  readonly forced: boolean;
  readonly elapsedMs: number;
}

/**
 * Stop accepting and wait until every connection is gone — the drain's
 * first step (runtime-entry.ts).
 *
 * `server.close()` stops listening at once, but its callback fires only
 * when the LAST connection closes. Node closes keep-alive sockets that are
 * idle at that moment and no others. A socket with a request in flight, a
 * half-sent request, or one that has connected but not yet sent anything
 * (what a reverse proxy's connection pool holds) stays open, and so does a
 * socket that goes idle only after the call. The drain therefore sweeps
 * idle sockets every `pollMs`. In-flight requests get `graceMs` to finish;
 * after that every remaining socket is destroyed (`closeAllConnections`).
 * The returned promise resolves only once the server has really closed.
 */
export function closeHttpServer(server: Server, options: CloseHttpServerOptions): Promise<CloseHttpServerResult> {
  const startedAt = Date.now();
  return new Promise((resolve): void => {
    let forced = false;
    const sweep = setInterval((): void => {
      server.closeIdleConnections();
    }, options.pollMs ?? 50);
    const grace = setTimeout((): void => {
      forced = true;
      server.closeAllConnections();
    }, options.graceMs);
    server.close((): void => {
      clearInterval(sweep);
      clearTimeout(grace);
      resolve({ forced, elapsedMs: Date.now() - startedAt });
    });
    server.closeIdleConnections();
  });
}

import type { Server } from 'node:http';
import type { Socket } from 'node:net';

/**
 * Every TCP socket the server accepted that is still open, including
 * ones upgraded to WebSocket. The HTTP layer stops tracking those, so
 * `closeAllConnections()` cannot reach them. Attach at server creation,
 * before the first connection.
 */
export interface SocketTracker {
  readonly open: ReadonlySet<Socket>;
}

export function trackSockets(server: Server): SocketTracker {
  const open = new Set<Socket>();
  server.on('connection', (socket: Socket): void => {
    open.add(socket);
    socket.once('close', (): void => {
      open.delete(socket);
    });
  });
  return { open };
}

export interface CloseHttpServerOptions {
  /** How long in-flight requests / closing WebSockets may take before their sockets are destroyed. */
  readonly graceMs: number;
  /** How often idle keep-alive sockets are swept while waiting. */
  readonly pollMs?: number;
  /** After the grace, how long to wait for the close callback before giving up on it. */
  readonly settleMs?: number;
  /** The server's socket tracker (trackSockets at creation): what the grace destroys. */
  readonly sockets: SocketTracker;
}

export interface CloseHttpServerResult {
  /** Sockets still open at the grace that were destroyed (0 = all closed on their own). */
  readonly destroyed: number;
  /** True when server.close() reported closed; false = the wait was capped. */
  readonly closed: boolean;
  readonly elapsedMs: number;
}

/**
 * The drain's connection step (runtime-entry.ts): the listener closes at
 * once, then the function waits, with a bound, for the open connections.
 *
 * `server.close()` stops listening immediately, but its callback fires
 * only when the LAST socket closes, and Node closes only the keep-alive
 * sockets that are idle at that instant. While waiting, idle sockets are
 * re-swept every `pollMs`. At `graceMs`, every socket still open is
 * destroyed: HTTP ones via `closeAllConnections()`, and tracked ones
 * directly. Tracked sockets include WebSocket peers that never answered
 * the close frame (a sleeping tab, a half-open TCP connection behind a
 * proxy), which no HTTP-level call reaches. The close callback then
 * normally fires at once. The wait is still CAPPED at
 * `graceMs + settleMs`, so the caller's flush never depends on it.
 */
export function closeHttpServer(server: Server, options: CloseHttpServerOptions): Promise<CloseHttpServerResult> {
  const startedAt = Date.now();
  return new Promise((resolve): void => {
    let destroyed = 0;
    let settled = false;
    const finish = (closed: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearInterval(sweep);
      clearTimeout(grace);
      clearTimeout(cap);
      resolve({ destroyed, closed, elapsedMs: Date.now() - startedAt });
    };
    const sweep = setInterval((): void => {
      server.closeIdleConnections();
    }, options.pollMs ?? 50);
    const grace = setTimeout((): void => {
      const lingering = [...options.sockets.open];
      destroyed = lingering.length;
      server.closeAllConnections();
      for (const socket of lingering) {
        socket.destroy();
      }
    }, options.graceMs);
    const cap = setTimeout((): void => {
      finish(false);
    }, options.graceMs + (options.settleMs ?? 500));
    server.close((): void => {
      finish(true);
    });
    server.closeIdleConnections();
  });
}

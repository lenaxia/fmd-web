/**
 * `/ws` transport wiring (DESIGN.md §10): attaches the D19 hub to any
 * node http(s) server via the `upgrade` event — no @fastify/websocket
 * dependency; `WebSocketServer({ noServer: true })` completes the
 * handshake for matching requests and everything else is rejected with
 * a plain-HTTP 404 so the socket never leaks.
 *
 * Frame flow: text frames → `hub.onMessage`, `close` → `hub.onClose`,
 * send/close/bufferedAmount adapt onto the hub's `HubSocket` seam (so
 * hub tests run without sockets at all).
 */
import type { Server } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { WsHub, type HubSocket, type WsSubscription } from './hub.js';
import { refusalBody, SECURITY_HEADERS, type GuardRefusal } from '../network-guard.js';

export const DEFAULT_WS_PATH = '/ws';

export interface WsAttachOptions {
  /** Upgrade path handled by this hub (default `/ws`). */
  readonly path?: string;
  /**
   * Optional gate run BEFORE the handshake completes (default: allow
   * all); returning false (or rejecting) responds 401 and destroys the
   * socket. Unused by the app itself since the optional-password mode
   * was removed (owner decision 2026-11) — the hub is open — but kept
   * as a seam for embedders/tests that need an upgrade gate.
   */
  readonly authenticate?: (req: IncomingMessage) => boolean | Promise<boolean>;
  /**
   * Network-guard admission (api/network-guard.ts — required reverse
   * proxy): runs FIRST; a refusal answers the upgrade with the guard's
   * status (403/421) and the §10 envelope body naming the setting, and
   * the socket is destroyed before any handshake.
   */
  readonly admit?: (req: IncomingMessage) => Promise<GuardRefusal | undefined>;
}

function adaptSocket(ws: WebSocket): HubSocket {
  return {
    send: (data: string): void => {
      ws.send(data);
    },
    close: (code?: number, reason?: string): void => {
      ws.close(code, reason);
    },
    get bufferedAmount(): number {
      return ws.bufferedAmount;
    },
  };
}

function rejectUpgrade(socket: import('node:net').Socket, status: number, text: string, body?: string): void {
  if (body === undefined) {
    socket.write(`HTTP/1.1 ${String(status)} ${text}\r\nConnection: close\r\n\r\n`);
  } else {
    const headers = Object.entries(SECURITY_HEADERS)
      .map(([name, value]): string => `${name}: ${value}\r\n`)
      .join('');
    socket.write(
      `HTTP/1.1 ${String(status)} ${text}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\n` +
        `Content-Length: ${String(Buffer.byteLength(body))}\r\n${headers}\r\n${body}`,
    );
  }
  socket.destroy();
}

export interface WsAttachment {
  /** Detach the upgrade handler, close all subscriber sockets + the hub. */
  dispose(): void;
}

/**
 * Wire `hub` onto `server`'s upgrade event. Returns a disposer (also
 * registered nowhere automatically — callers own the lifecycle; the
 * app-level wiring hooks Fastify's `onClose`).
 */
export function attachWebSocketHub(
  server: Server,
  hub: WsHub,
  options: WsAttachOptions = {},
): WsAttachment {
  const path = options.path ?? DEFAULT_WS_PATH;
  const wss = new WebSocketServer({ noServer: true });

  const onUpgrade = (req: IncomingMessage, socket: import('node:net').Socket, head: Buffer): void => {
    const url = req.url ?? '';
    const pathname = url.split('?')[0] ?? '';
    if (pathname !== path) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    void Promise.resolve()
      .then(async (): Promise<boolean> => {
        const refusal = await options.admit?.(req);
        if (refusal !== undefined) {
          rejectUpgrade(
            socket,
            refusal.status,
            refusal.status === 421 ? 'Misdirected Request' : 'Forbidden',
            JSON.stringify(refusalBody(refusal)),
          );
          return false;
        }
        return (await options.authenticate?.(req)) ?? true;
      })
      .then((allowed: boolean) => {
        if (socket.destroyed) {
          return;
        }
        if (!allowed) {
          rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws: WebSocket): void => {
          const sub: WsSubscription = hub.connect(adaptSocket(ws));
          ws.on('message', (data: unknown): void => {
            hub.onMessage(sub, String(data));
          });
          ws.on('close', (): void => {
            hub.onClose(sub);
          });
          ws.on('error', (): void => {
            ws.close();
          });
        });
      })
      .catch(() => {
        rejectUpgrade(socket, 500, 'Internal Server Error');
      });
  };

  server.on('upgrade', onUpgrade);

  return {
    dispose(): void {
      server.off('upgrade', onUpgrade);
      wss.close();
      hub.close();
    },
  };
}

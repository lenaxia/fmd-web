import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { closeHttpServer, trackSockets, type SocketTracker } from '../../src/runtime/http-drain.js';

/**
 * closeHttpServer: stop accepting and resolve only once every connection
 * is gone. Idle keep-alive sockets are swept repeatedly, including ones
 * that become idle after the call. In-flight requests get the grace;
 * whatever is left after it is destroyed.
 */

const open: net.Socket[] = [];
afterEach((): void => {
  for (const s of open.splice(0)) {
    s.destroy();
  }
});

async function serve(): Promise<{ server: http.Server; port: number; sockets: SocketTracker }> {
  const server = http.createServer((req, res): void => {
    if (req.url === '/slow') {
      setTimeout((): void => {
        res.end('slow');
      }, 300);
      return;
    }
    res.end('ok');
  });
  const sockets = trackSockets(server);
  await new Promise<void>((resolve): void => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, port: (server.address() as net.AddressInfo).port, sockets };
}

async function connect(port: number, request?: string): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', (): void => undefined);
  open.push(socket);
  await new Promise<void>((resolve): void => {
    socket.on('connect', (): void => {
      resolve();
    });
  });
  if (request !== undefined) {
    socket.write(request);
  }
  return socket;
}

describe('closeHttpServer', (): void => {
  it('a request in flight finishes, then its keep-alive socket is closed — not forced, well before the grace', async (): Promise<void> => {
    const { server, port, sockets } = await serve();
    // Event-driven: close only once the server holds the request in
    // flight (a fixed sleep raced the request under CPU load).
    const arrived = new Promise<void>((resolve): void => {
      server.once('request', (): void => {
        resolve();
      });
    });
    const socket = await connect(port, 'GET /slow HTTP/1.1\r\nHost: x\r\n\r\n');
    let body = '';
    socket.on('data', (chunk: Buffer): void => {
      body += String(chunk);
    });
    await arrived;
    const ended = new Promise<void>((resolve): void => {
      socket.once('close', (): void => {
        resolve();
      });
    });
    const result = await closeHttpServer(server, { graceMs: 5_000, pollMs: 20, sockets });
    // the server side is closed; the client may not have read the response yet
    await ended;
    expect(body).toContain('slow');
    expect(result).toMatchObject({ destroyed: 0, closed: true });
    expect(result.elapsedMs).toBeLessThan(2_000);
  });

  it('a connected socket that never sends a request is destroyed at the grace', async (): Promise<void> => {
    const { server, port, sockets } = await serve();
    await connect(port);
    const result = await closeHttpServer(server, { graceMs: 300, pollMs: 20, sockets });
    expect(result).toMatchObject({ destroyed: 1, closed: true });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(290);
    expect(result.elapsedMs).toBeLessThan(2_000);
  });

  it('an upgraded socket that never answers is destroyed at the grace (closeAllConnections alone cannot reach it)', async (): Promise<void> => {
    const { server, port, sockets } = await serve();
    server.on('upgrade', (_req, socket: net.Socket): void => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    const peer = await connect(port, 'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    await new Promise<void>((resolve): void => {
      peer.once('data', (): void => {
        resolve();
      });
    });
    const result = await closeHttpServer(server, { graceMs: 300, pollMs: 20, settleMs: 2_000, sockets });
    expect(result).toMatchObject({ destroyed: 1, closed: true });
    expect(result.elapsedMs).toBeLessThan(1_500);
  });

  it('the wait is CAPPED when close() cannot complete (an untracked upgraded socket)', async (): Promise<void> => {
    const { server, port } = await serve();
    server.on('upgrade', (_req, socket: net.Socket): void => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    const peer = await connect(port, 'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    await new Promise<void>((resolve): void => {
      peer.once('data', (): void => {
        resolve();
      });
    });
    // empty tracker: nothing destroys the upgraded socket, so only the cap ends the wait
    const result = await closeHttpServer(server, { graceMs: 100, pollMs: 20, settleMs: 200, sockets: { open: new Set() } });
    expect(result).toMatchObject({ destroyed: 0, closed: false });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(290);
    expect(result.elapsedMs).toBeLessThan(1_000);
  });

  it('no connections → resolves at once', async (): Promise<void> => {
    const { server, sockets } = await serve();
    const result = await closeHttpServer(server, { graceMs: 5_000, sockets });
    expect(result).toMatchObject({ destroyed: 0, closed: true });
    expect(result.elapsedMs).toBeLessThan(500);
  });
});

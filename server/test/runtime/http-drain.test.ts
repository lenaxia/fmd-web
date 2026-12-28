import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { closeHttpServer } from '../../src/runtime/http-drain.js';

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

async function serve(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res): void => {
    if (req.url === '/slow') {
      setTimeout((): void => {
        res.end('slow');
      }, 300);
      return;
    }
    res.end('ok');
  });
  await new Promise<void>((resolve): void => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, port: (server.address() as net.AddressInfo).port };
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
    const { server, port } = await serve();
    const socket = await connect(port, 'GET /slow HTTP/1.1\r\nHost: x\r\n\r\n');
    let body = '';
    socket.on('data', (chunk: Buffer): void => {
      body += String(chunk);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const result = await closeHttpServer(server, { graceMs: 5_000, pollMs: 20 });
    expect(body).toContain('slow');
    expect(result.forced).toBe(false);
    expect(result.elapsedMs).toBeLessThan(2_000);
  });

  it('a connected socket that never sends a request is destroyed at the grace', async (): Promise<void> => {
    const { server, port } = await serve();
    await connect(port);
    const result = await closeHttpServer(server, { graceMs: 300, pollMs: 20 });
    expect(result.forced).toBe(true);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(290);
    expect(result.elapsedMs).toBeLessThan(2_000);
  });

  it('no connections → resolves at once', async (): Promise<void> => {
    const { server } = await serve();
    const result = await closeHttpServer(server, { graceMs: 5_000 });
    expect(result).toMatchObject({ forced: false });
    expect(result.elapsedMs).toBeLessThan(500);
  });
});

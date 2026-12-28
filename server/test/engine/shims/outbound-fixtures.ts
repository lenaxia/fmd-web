import * as http from 'node:http';
import * as net from 'node:net';
import { Worker } from 'node:worker_threads';

/**
 * Loopback-only fixtures for the outbound-policy tests: an origin that
 * counts every TCP connection and request, a port with nothing listening
 * (a dead proxy), and a minimal SOCKS5 proxy (no auth, CONNECT) that
 * records its targets.
 */

/** 1x1 PNG. */
export const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export interface CountingOrigin {
  readonly base: string;
  readonly port: number;
  connections(): number;
  paths(): readonly string[];
  close(): Promise<void>;
}

/** `/img/*` → PNG; `/redirect?to=<url>` → 302; everything else 404. */
export async function startCountingOrigin(): Promise<CountingOrigin> {
  let connections = 0;
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    paths.push(url.pathname + url.search);
    if (url.pathname.startsWith('/img/')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(PNG_BYTES.length) });
      res.end(PNG_BYTES);
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { Location: url.searchParams.get('to') ?? '/' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    base: `http://127.0.0.1:${String(port)}`,
    port,
    connections: () => connections,
    paths: () => [...paths],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A loopback port with nothing listening (bind, read the port, close). */
export async function deadPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface MiniSocks5 {
  readonly port: number;
  targets(): readonly string[];
  close(): Promise<void>;
}

/** RFC 1928 subset: no-auth method, CONNECT to IPv4 or DOMAINNAME. */
export async function startMiniSocks5(): Promise<MiniSocks5> {
  const targets: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    client.once('data', (greeting: Buffer) => {
      if (greeting[0] !== 5) {
        client.destroy();
        return;
      }
      client.write(Buffer.from([5, 0]));
      client.once('data', (req: Buffer) => {
        const atyp = req[3];
        let host = '';
        let offset = 4;
        if (atyp === 1) {
          host = [req[4], req[5], req[6], req[7]].join('.');
          offset = 8;
        } else if (atyp === 3) {
          const len = req[4] ?? 0;
          host = req.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else {
          client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const port = req.readUInt16BE(offset);
        targets.push(`${host}:${String(port)}`);
        const upstream = net.connect({ host, port }, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', () => client.destroy());
        client.on('close', () => upstream.destroy());
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    targets: () => [...targets],
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) {
          s.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

export function socks5(port: number): { type: string; host: string; port: string; user: string; pass: string } {
  return { type: 'SOCKS5', host: '127.0.0.1', port: String(port), user: '', pass: '' };
}

export interface ThreadedOrigin {
  readonly port: number;
  /** TCP connections accepted so far — readable while the caller is blocked. */
  connections(): number;
  close(): Promise<void>;
}

const THREADED_ORIGIN_SCRIPT = `
(async () => {
  const { workerData, parentPort } = await import('node:worker_threads');
  const http = await import('node:http');
  const counter = new Int32Array(workerData.counter);
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
  server.on('connection', () => { Atomics.add(counter, 0, 1); });
  server.listen(0, '127.0.0.1', () => parentPort.postMessage({ port: server.address().port }));
  parentPort.on('message', () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
})();
`;

/**
 * An origin on its OWN thread: the synchronous §5.4 transport blocks the
 * calling thread in Atomics.wait, so a same-thread origin could neither
 * answer nor count a connection until the send returned. The counter is
 * a SharedArrayBuffer cell, current at every synchronous read.
 */
export async function startThreadedOrigin(): Promise<ThreadedOrigin> {
  const counterBuf = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const counter = new Int32Array(counterBuf);
  const worker = new Worker(THREADED_ORIGIN_SCRIPT, { eval: true, workerData: { counter: counterBuf } });
  const port = await new Promise<number>((resolve, reject) => {
    worker.once('message', (m: { port: number }) => resolve(m.port));
    worker.once('error', reject);
  });
  return {
    port,
    connections: () => Atomics.load(counter, 0),
    close: () =>
      new Promise<void>((resolve) => {
        worker.once('exit', () => resolve());
        worker.postMessage('close');
      }),
  };
}

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * PR #18 delta review (round 3 regression): a WebSocket peer that
 * completes the /ws upgrade and then never answers the close frame (a
 * sleeping tab, a half-open TCP connection behind Caddy) kept
 * server.close() open. closeAllConnections() does not reach upgraded
 * sockets, and the drain awaited close() before flushing, so SIGTERM →
 * exit took the full 25 s bound with NO flush and no
 * "stopped accepting" line (exit code 0 anyway). The drain now destroys
 * every socket still open at the 5 s connection grace, upgraded ones
 * included, and flushes.
 *
 * Real built entry, bootstrap disabled, a raw-socket WS client that
 * reads nothing after the 101.
 */

const ENTRY = path.resolve(import.meta.dirname, '../../../server/dist/src/runtime-entry.js');
// runtime-entry CONNECTION_GRACE_MS (5 s) + a small margin.
const EXIT_BOUND_MS = 5_000 + 1_500;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject): void => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', (): void => {
      const port = (server.address() as net.AddressInfo).port;
      server.close((): void => {
        resolve(port);
      });
    });
    server.on('error', reject);
  });
}

let child: ChildProcess | undefined;
let dataDir = '';
const sockets: net.Socket[] = [];

afterEach((): void => {
  for (const s of sockets.splice(0)) {
    s.destroy();
  }
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
  child = undefined;
  if (dataDir !== '') {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

describe('SIGTERM drain with a WebSocket peer that never answers the close frame', (): void => {
  it('destroys it at the grace, flushes, logs every drain line and exits 0 within grace + margin', async (): Promise<void> => {
    expect(fs.existsSync(ENTRY), `runtime entry not built: ${ENTRY}`).toBe(true);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-drain-ws-mute-'));
    const port = await freePort();
    let stdout = '';
    const proc = spawn(process.execPath, [ENTRY], {
      env: { ...process.env, NODE_ENV: 'production', PORT: String(port), FMD_WEB_DATA_DIR: dataDir, FMD_BOOTSTRAP_DISABLE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    proc.stdout?.on('data', (chunk: Buffer): void => {
      stdout += String(chunk);
    });
    const deadline = Date.now() + 60_000;
    while (!stdout.includes('ready: bootstrap complete')) {
      if (Date.now() > deadline || proc.exitCode !== null) {
        throw new Error(`app never became ready:\n${stdout}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // The mute peer: a real RFC 6455 upgrade, then silence. It never
    // reads or answers frames, and never ends the socket.
    const peer = net.connect(port, '127.0.0.1');
    peer.on('error', (): void => undefined);
    sockets.push(peer);
    await new Promise<void>((resolve): void => {
      peer.on('connect', (): void => {
        resolve();
      });
    });
    peer.write(
      'GET /ws HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${String(port)}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    const head = await new Promise<string>((resolve): void => {
      peer.once('data', (chunk: Buffer): void => {
        resolve(String(chunk));
      });
    });
    expect(head).toMatch(/^HTTP\/1\.1 101 /);
    peer.pause(); // read nothing more: the close frame is never answered

    const startedAt = Date.now();
    const exited = new Promise<{ code: number | null; elapsedMs: number }>((resolve): void => {
      proc.on('exit', (code): void => {
        resolve({ code, elapsedMs: Date.now() - startedAt });
      });
    });
    proc.kill('SIGTERM');
    const result = await exited;

    expect(result.code, stdout).toBe(0);
    expect(result.elapsedMs, stdout).toBeLessThan(EXIT_BOUND_MS);
    const lines = [
      'SIGTERM received — beginning graceful drain',
      'drain: stopped accepting connections',
      'drain: destroyed 1 lingering connection(s)',
      'drain: all connections closed',
      'drain: flushing state',
      'flush complete',
      'drain: complete in',
    ];
    let at = -1;
    for (const line of lines) {
      const next = stdout.indexOf(line);
      expect(next, `missing or out of order: ${line}\n${stdout}`).toBeGreaterThan(at);
      at = next;
    }
    expect(stdout).not.toContain('timeout bound reached');
  }, 90_000);
});

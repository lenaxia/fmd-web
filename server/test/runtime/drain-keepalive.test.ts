import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Main CI run 52385075544 (compose mode, app behind Caddy): the drain
 * logged SIGTERM → flushing → flush complete → exiting 0 with NO
 * 'drain: stopped accepting connections'. That line was server.close()'s
 * callback. It fires only when the last connection closes, and the
 * process exited first while a proxy-held socket was still open. Node
 * closes only the sockets that are idle at the moment close() is called.
 * A socket that has connected but not sent a request (a pooled proxy
 * connection), or one whose request is still in flight, keeps the
 * server open.
 *
 * Real built entry (like drain.test.ts), bootstrap disabled (no sweep,
 * fast), loopback client: one keep-alive connection that finished a
 * request (idle) and one connected socket with no request yet, both held
 * open through the SIGTERM.
 */

// runtime-entry CONNECTION_GRACE_MS (5 s) + margin for boot-free exit.
const EXIT_BOUND_MS = 10_000;
const ENTRY = path.resolve(import.meta.dirname, '../../../server/dist/src/runtime-entry.js');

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

describe('SIGTERM drain with keep-alive connections held open', (): void => {
  it('closes them, logs "stopped accepting connections" BEFORE the flush, and exits 0 within the connection grace', async (): Promise<void> => {
    expect(fs.existsSync(ENTRY), `runtime entry not built: ${ENTRY}`).toBe(true);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-drain-keepalive-'));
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

    // 1) a keep-alive connection that served a request and now idles
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const status = await new Promise<number>((resolve, reject): void => {
      http
        .get({ host: '127.0.0.1', port, path: '/healthz', agent }, (res): void => {
          res.resume();
          res.on('end', (): void => {
            resolve(res.statusCode ?? 0);
          });
        })
        .on('error', reject);
    });
    expect(status).toBe(200);
    // 2) a connected socket that has not sent a request yet (a proxy's pooled dial)
    const pooled = net.connect(port, '127.0.0.1');
    pooled.on('error', (): void => undefined);
    sockets.push(pooled);
    await new Promise<void>((resolve): void => {
      pooled.on('connect', (): void => {
        resolve();
      });
    });

    const startedAt = Date.now();
    const exited = new Promise<{ code: number | null; elapsedMs: number }>((resolve): void => {
      proc.on('exit', (code): void => {
        resolve({ code, elapsedMs: Date.now() - startedAt });
      });
    });
    proc.kill('SIGTERM');
    const result = await exited;
    agent.destroy();

    expect(result.code).toBe(0);
    expect(result.elapsedMs).toBeLessThan(EXIT_BOUND_MS);
    const stopped = stdout.indexOf('drain: stopped accepting connections');
    expect(stopped, stdout).toBeGreaterThan(-1);
    expect(stopped).toBeLessThan(stdout.indexOf('drain: flushing state'));
    expect(stopped).toBeLessThan(stdout.indexOf('drain: complete in'));
  }, 90_000);
});

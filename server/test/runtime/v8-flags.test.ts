import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WASM_WRAPPER_TIERING_BUDGET_FLAG } from '../../src/runtime/v8-flags.js';

/**
 * Story 40 (nodejs/node#67556): the shipped server process runs with
 * wasm→JS wrapper tier-up OFF, on its main thread and in worker threads
 * (engine threads). NODE_OPTIONS rejects the flag, so runtime-entry sets
 * it with v8.setFlagsFromString as its first import. These tests prove
 * V8 honours that runtime setting.
 *
 * The probe is preloaded with `--import` into the BUILT entry that the
 * image runs (CI builds before tests). It waits for the entry's
 * `listening on port` line, so the entry's whole import graph has
 * evaluated. Then it builds a tiny wasm module whose export calls a JS
 * import 5000 times (the default budget is 1000). V8's own
 * `%CountUnoptimizedWasmToJSWrapper` reports how many import wrappers
 * are still generic: 1 = no tier-up, 0 = tiered up. A control run
 * without the entry shows that tier-up does happen and that the probe
 * can see it.
 */

const ENTRY = path.resolve(import.meta.dirname, '../../../server/dist/src/runtime-entry.js');

// (module (import "e" "f" (func)) (func (export "run") (param i32)
//   (loop (call 0) (br_if 0 (local.tee 0 (i32.sub (local.get 0) (i32.const 1)))))))
const PROBE = `
import { Worker } from 'node:worker_threads';
const BYTES = [0,0x61,0x73,0x6d,1,0,0,0, 1,8,2,0x60,0,0,0x60,1,0x7f,0, 2,7,1,1,0x65,1,0x66,0,0,
  3,2,1,1, 7,7,1,3,0x72,0x75,0x6e,0,1, 0x0a,0x12,1,0x10,0,3,0x40,0x10,0,0x20,0,0x41,1,0x6b,0x22,0,0x0d,0,0x0b,0x0b];
const CHECK = 'const i = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(BYTES)), { e: { f: () => {} } });'
  + 'i.exports.run(5000); return eval("%CountUnoptimizedWasmToJSWrapper(i)");';
const check = new Function('BYTES', CHECK);
let done = false;
function probe() {
  if (done) return;
  done = true;
  const main = check(BYTES);
  const w = new Worker('const { parentPort, workerData } = require("node:worker_threads");'
    + 'parentPort.postMessage(new Function("BYTES", workerData)(' + JSON.stringify(BYTES) + '));',
    { eval: true, workerData: CHECK });
  w.once('message', (worker) => {
    process.stdout.write('V8PROBE ' + JSON.stringify({ main, worker }) + '\\n');
    process.exit(0);
  });
}
const log = console.log;
console.log = (...args) => {
  log(...args);
  if (String(args[0]).includes('listening on port')) setImmediate(probe);
};
`;

interface ProbeResult {
  readonly main: number;
  readonly worker: number;
}

async function runProbe(args: readonly string[], env: Record<string, string>): Promise<{ result: ProbeResult | undefined; out: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-v8-flags-'));
  const probeFile = path.join(dir, 'probe.mjs');
  fs.writeFileSync(probeFile, PROBE);
  try {
    return await new Promise((resolve, reject): void => {
      const child = spawn(process.execPath, ['--allow-natives-syntax', '--import', probeFile, ...args], {
        env: { ...process.env, PORT: '0', FMD_WEB_DATA_DIR: path.join(dir, 'data'), FMD_BOOTSTRAP_DISABLE: '1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (chunk: Buffer): void => { out += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk: Buffer): void => { out += chunk.toString('utf8'); });
      const timer = setTimeout((): void => { child.kill('SIGKILL'); }, 45_000);
      child.on('error', reject);
      child.on('close', (): void => {
        clearTimeout(timer);
        const line = out.split('\n').find((l) => l.startsWith('V8PROBE '));
        resolve({ result: line === undefined ? undefined : (JSON.parse(line.slice('V8PROBE '.length)) as ProbeResult), out });
      });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('V8 wasm wrapper tier-up mitigation (story 40, nodejs/node#67556)', (): void => {
  it('control: without the entry, 5000 wasm→JS calls DO tier the import wrapper up (the probe sees tier-up)', async (): Promise<void> => {
    const { result, out } = await runProbe(['-e', "console.log('fmd: listening on port 0')"], {});
    expect(result, out).toEqual({ main: 0, worker: 0 });
  }, 60_000);

  it('the built runtime entry boots with tier-up OFF on the main thread and in worker threads, and logs the flag', async (): Promise<void> => {
    expect(fs.existsSync(ENTRY), `runtime entry not built: ${ENTRY}`).toBe(true);
    const { result, out } = await runProbe([ENTRY], {});
    expect(result, out).toEqual({ main: 1, worker: 1 });
    expect(out).toContain(`fmd: v8: ${WASM_WRAPPER_TIERING_BUDGET_FLAG.slice(2)} (nodejs/node#67556 mitigation)`);
  }, 60_000);

  it('vitest forks run with the same flag the server sets (one value, two places)', (): void => {
    expect(process.execArgv).toContain(WASM_WRAPPER_TIERING_BUDGET_FLAG);
  });
});

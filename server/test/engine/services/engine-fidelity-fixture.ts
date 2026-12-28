/**
 * Shared fixture for story 25 (engine fidelity): a synthetic FMD2-format
 * module that declares `MaxConnectionLimit` and a loopback origin, run in
 * a SEPARATE PROCESS, that measures what the engine really does on the
 * wire — the peak number of simultaneously open requests and the arrival
 * time of every request — so the assertions are about connections the
 * origin saw, not about counters inside the code under test.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';

export const LIMIT_PROBE_ID = 'e57a7e00000000000000000000000025';

/**
 * Paths:
 * - /chapter/<n>        the chapter page (GetPageNumber) — fast
 * - /pl/<n>/<workid>    a page-link hop (GetImageURL) — SLOW_MS
 * - /img/<n>/<workid>   an image (main-side download) — SLOW_MS, image/png
 * - /loop/<i>           the cancel-test hops (GetPageNumber loop) — LOOP_MS
 * - /_stats, /_reset    the measurement surface (never counted)
 */
const ORIGIN_SCRIPT = `
const http = require('node:http');
let active = 0;
let peak = 0;
const seen = [];
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const server = http.createServer((req, res) => {
  const path = req.url || '';
  if (path === '/_stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ peak, active, seen }));
    return;
  }
  if (path === '/_reset') {
    peak = 0;
    seen.length = 0;
    res.end('ok');
    return;
  }
  active += 1;
  peak = Math.max(peak, active);
  seen.push({ path, at: Date.now() });
  let delay = 5;
  let headers = { 'content-type': 'text/html' };
  let body = '<html><body>ok</body></html>';
  if (path.startsWith('/pl/')) {
    delay = Number(process.env.SLOW_MS);
  } else if (path.startsWith('/img/')) {
    delay = Number(process.env.SLOW_MS);
    headers = { 'content-type': 'image/png' };
    body = PNG;
  } else if (path.startsWith('/loop/')) {
    delay = Number(process.env.LOOP_MS);
  } else if (path.startsWith('/challenge')) {
    headers = { 'content-type': 'text/html; charset=UTF-8', server: 'cloudflare' };
    body = '<html><head><title>Just a moment...</title></head><body>challenge</body></html>';
  }
  setTimeout(() => {
    res.writeHead(path.startsWith('/challenge') ? 403 : 200, headers);
    res.end(body, () => {
      active -= 1;
    });
  }, delay);
});
server.keepAliveTimeout = 1;
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(String(server.address().port) + '\\n');
});
`;

function limitModule(base: string, limit: number, pages: number): string {
  return `
function Init()
  local m = NewWebsiteModule()
  m.ID = '${LIMIT_PROBE_ID}'
  m.Name = 'ConnLimitProbe'
  m.RootURL = '${base}'
  m.Category = 'English'
  m.MaxConnectionLimit = ${String(limit)}
  m.OnGetPageNumber = 'GetPageNumber'
  m.OnGetImageURL = 'GetImageURL'
end

local function chapterOf(url)
  return string.match(url, '/chapter/(%d+)') or '0'
end

function GetPageNumber()
  -- the cancel probe: a long run of sequential module requests (each
  -- LOOP_MS) inside ONE GetPageNumber event — a cancel must stop the
  -- worker from sending the rest
  if string.find(URL, '/loop', 1, true) then
    for i = 1, 60 do
      HTTP.Reset()
      HTTP.GET(MODULE.RootURL .. '/loop/' .. tostring(i))
    end
    return false
  end
  if string.find(URL, '/challenge', 1, true) then
    return HTTP.GET(URL)
  end
  if HTTP.GET(URL) then
    TASK.PageNumber = ${String(pages)}
    return true
  end
  return false
end

function GetImageURL()
  local n = chapterOf(URL)
  if HTTP.GET(MODULE.RootURL .. '/pl/' .. n .. '/' .. tostring(WORKID)) then
    TASK.PageLinks[WORKID - 1] = MODULE.RootURL .. '/img/' .. n .. '/' .. tostring(WORKID)
    return true
  end
  return false
end
`;
}

export function limitRegistration(base: string, limit: number | undefined): RegistrationRecord {
  return {
    id: LIMIT_PROBE_ID,
    name: 'ConnLimitProbe',
    rootURL: base,
    category: 'English',
    accountSupport: false,
    options: [],
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: ['GetPageNumber', 'GetImageURL'],
      known_broken_flags: [],
      live_scrape_fallback: false,
    },
    file: 'ConnLimitProbe.lua',
    ...(limit !== undefined ? { maxConnectionLimit: limit } : {}),
  };
}

export interface LimitOrigin {
  readonly base: string;
  readonly luaRoot: string;
  stats(): Promise<{ peak: number; active: number; seen: Array<{ path: string; at: number }> }>;
  reset(): Promise<void>;
  stop(): void;
}

export async function startLimitOrigin(options: {
  readonly limit: number;
  readonly pages: number;
  readonly slowMs: number;
  readonly loopMs: number;
}): Promise<LimitOrigin> {
  const child: ChildProcess = spawn(process.execPath, ['-e', ORIGIN_SCRIPT], {
    env: { ...process.env, SLOW_MS: String(options.slowMs), LOOP_MS: String(options.loopMs) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise<string>((resolve, reject): void => {
    let buffered = '';
    child.stdout?.on('data', (chunk: Buffer): void => {
      buffered += chunk.toString('utf8');
      const nl = buffered.indexOf('\n');
      if (nl !== -1) {
        resolve(buffered.slice(0, nl).trim());
      }
    });
    child.on('exit', (code): void => reject(new Error(`origin exited early: ${String(code)}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const luaRoot = mkdtempSync(join(tmpdir(), 'engine-fidelity-probe-'));
  mkdirSync(join(luaRoot, 'modules'), { recursive: true });
  writeFileSync(join(luaRoot, 'modules', 'ConnLimitProbe.lua'), limitModule(base, options.limit, options.pages));
  return {
    base,
    luaRoot,
    stats: async () =>
      (await fetch(`${base}/_stats`)).json() as Promise<{
        peak: number;
        active: number;
        seen: Array<{ path: string; at: number }>;
      }>,
    reset: async (): Promise<void> => {
      await fetch(`${base}/_reset`);
    },
    stop: (): void => {
      child.kill();
      rmSync(luaRoot, { recursive: true, force: true });
    },
  };
}

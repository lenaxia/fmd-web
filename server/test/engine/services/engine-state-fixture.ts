/**
 * Shared fixture for the engine-state regression tests (tla/EngineState
 * F1-F5): a synthetic FMD2-format module that exercises every engine
 * seam that makes module HTTP (GetInfo, GetPageNumber, the §6.8
 * directory events, OnLogin), and a loopback origin that runs in a
 * SEPARATE PROCESS — so a blocked main event loop in the test process
 * cannot also stall the origin, and every measured delay is the
 * engine's, not the server's.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RegistrationRecord } from '../../../src/engine/registry/capabilities.js';

export const PROBE_ID = 'e57a7e00000000000000000000000001';

/** Per-path origin behavior (delay ms + an optional Set-Cookie). */
const ORIGIN_SCRIPT = `
const http = require('node:http');
const seen = [];
const server = http.createServer((req, res) => {
  const path = req.url || '';
  if (path === '/_seen') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(seen));
    return;
  }
  if (path === '/_reset') {
    seen.length = 0;
    res.end('ok');
    return;
  }
  seen.push({ path, cookie: String(req.headers.cookie || '') });
  let delay = 10;
  const headers = { 'content-type': 'text/html' };
  if (path.startsWith('/dir/') || path.startsWith('/login')) {
    delay = Number(process.env.SLOW_MS);
  }
  if (['rot', 'logout', 'expire', 'phpdel', 'pastdate', 'fail-after'].some((p) => path.startsWith('/manga/' + p))) {
    delay = 300;
  }
  if (path.startsWith('/manga/rot')) headers['set-cookie'] = 'sid=v2; Path=/';
  if (path.startsWith('/manga/quickrot')) headers['set-cookie'] = 'sid=v2; Path=/';
  if (path.startsWith('/manga/fail-after')) headers['set-cookie'] = 'sid=v3; Path=/';
  if (path.startsWith('/manga/expire')) headers['set-cookie'] = 'sid=; Max-Age=0; Path=/';
  // PHP setcookie() deletion shape
  if (path.startsWith('/manga/phpdel')) {
    headers['set-cookie'] = 'sid=deleted; expires=Thu, 01-Jan-1970 00:00:01 GMT; Max-Age=0; path=/';
  }
  if (path.startsWith('/manga/pastdate')) headers['set-cookie'] = 'sid=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/';
  if (path.startsWith('/login')) headers['set-cookie'] = 'sid=login-session; Path=/; HttpOnly';
  const body = path === '/dir/count'
    ? String(process.env.PAGES)
    : path.includes('/c001')
    ? '<html><body><div id="pages"><a href="/page/1"></a></div></body></html>'
    : '<html><body><h1 id="manga-title">Probe Title</h1>'
      + '<ul id="chapters"><li><a href="/manga/probe/c001">Ch.001</a></li></ul></body></html>';
  setTimeout(() => {
    res.writeHead(200, headers);
    res.end(body);
  }, delay);
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(String(server.address().port) + '\\n');
});
`;

/** A second module id (story 18: "an op for ANOTHER module"). */
export const OTHER_PROBE_ID = 'e57a7e00000000000000000000000002';

function moduleName(id: string): string {
  return id === PROBE_ID ? 'EngineStateProbe' : `EngineStateProbe${id.slice(-4)}`;
}

function probeModule(base: string, id: string): string {
  return `
function Init()
  local m = NewWebsiteModule()
  m.ID = '${id}'
  m.Name = '${moduleName(id)}'
  m.RootURL = '${base}'
  m.Category = 'English'
  m.AccountSupport = true
  m.OnGetInfo = 'GetInfo'
  m.OnGetPageNumber = 'GetPageNumber'
  m.OnGetImageURL = 'GetImageURL'
  m.OnGetDirectoryPageNumber = 'GetDirectoryPageNumber'
  m.OnGetNameAndLink = 'GetNameAndLink'
  m.OnLogin = 'Login'
end

function GetInfo()
  MANGAINFO.URL = URL
  -- a module-side logout (FMD2 Madokami.lua:40 / SoftKomik.lua:135 shape)
  if string.find(URL, '/logout', 1, true) then MODULE.ClearCookies() end
  -- the site answers (and sets a cookie), then the module gives up
  if string.find(URL, '/fail-after', 1, true) then
    HTTP.GET(URL)
    return net_problem
  end
  if HTTP.GET(URL) then
    local x = CreateTXQuery(HTTP.Document)
    MANGAINFO.Title = x.XPathString('//*[@id="manga-title"]')
    x.XPathHREFAll('//*[@id="chapters"]/li/a', MANGAINFO.ChapterLinks, MANGAINFO.ChapterNames)
    return no_error
  end
  return net_problem
end

function GetPageNumber()
  if HTTP.GET(URL) then
    TASK.PageNumber = CreateTXQuery(HTTP.Document).XPathCount('//*[@id="pages"]//a')
    return true
  end
  return false
end

function GetImageURL()
  if HTTP.GET(URL .. '/image-' .. tostring(WORKID)) then
    TASK.PageLinks[WORKID - 1] = MODULE.RootURL .. '/img/' .. tostring(WORKID) .. '.png'
    return true
  end
  return false
end

function GetDirectoryPageNumber()
  if not HTTP.GET(MODULE.RootURL .. '/dir/count') then return net_problem end
  PAGENUMBER = tonumber(HTTP.Document.ToString())
  return no_error
end

function GetNameAndLink()
  if not HTTP.GET(MODULE.RootURL .. '/dir/page-' .. URL) then return net_problem end
  NAMES.Add('Title ' .. URL)
  LINKS.Add(MODULE.RootURL .. '/manga/title-' .. URL)
  return no_error
end

function Login()
  MODULE.Account.Status = asChecking
  if HTTP.POST(MODULE.RootURL .. '/login', 'u=' .. MODULE.Account.Username) then
    MODULE.Account.Status = asValid
    MODULE.Account.Cookies = 'token-' .. MODULE.Account.Username
  else
    MODULE.Account.Status = asInvalid
  end
  return true
end
`;
}

export function probeRegistration(base: string, id: string = PROBE_ID): RegistrationRecord {
  return {
    id,
    name: moduleName(id),
    rootURL: base,
    category: 'English',
    accountSupport: true,
    options: [],
    capabilities: {
      requires_subprocess: false,
      requires_browser: false,
      bypass_python_gated: false,
      requires_imagepuzzle: false,
      requires_mangafoxwatermark: false,
      events: ['GetInfo', 'GetPageNumber', 'GetImageURL', 'GetDirectoryPageNumber', 'GetNameAndLink', 'Login'],
      known_broken_flags: [],
      live_scrape_fallback: true,
    },
    file: `${moduleName(id)}.lua`,
  };
}

export interface ProbeOrigin {
  readonly base: string;
  readonly luaRoot: string;
  /** Requests the origin received (path + Cookie header), in order. */
  seen(): Promise<Array<{ readonly path: string; readonly cookie: string }>>;
  reset(): Promise<void>;
  stop(): void;
}

/** Start the out-of-process origin (`slowMs` = /dir/* and /login delay;
 * `pages` = the directory page count /dir/count reports; `id` = the
 * probe module's id) and write the probe module into a fresh lua tree. */
export async function startProbeOrigin(slowMs: number, pages = 3, id: string = PROBE_ID): Promise<ProbeOrigin> {
  const child: ChildProcess = spawn(process.execPath, ['-e', ORIGIN_SCRIPT], {
    env: { ...process.env, SLOW_MS: String(slowMs), PAGES: String(pages) },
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
  const luaRoot = mkdtempSync(join(tmpdir(), 'engine-state-probe-'));
  mkdirSync(join(luaRoot, 'modules'), { recursive: true });
  writeFileSync(join(luaRoot, 'modules', `${moduleName(id)}.lua`), probeModule(base, id));
  return {
    base,
    luaRoot,
    seen: async () => (await fetch(`${base}/_seen`)).json() as Promise<Array<{ path: string; cookie: string }>>,
    reset: async (): Promise<void> => {
      await fetch(`${base}/_reset`);
    },
    stop: (): void => {
      child.kill();
      rmSync(luaRoot, { recursive: true, force: true });
    },
  };
}

/**
 * Main-loop lag probe: a 1 ms timer re-armed back to back; `stop()`
 * waits for the pending tick (a loop frozen until just before `stop()`
 * only shows on that tick) and resolves the worst lateness observed —
 * how long the loop could not run a due timer.
 */
export function startLagProbe(): { stop(): Promise<number> } {
  let worst = 0;
  let stopping: ((worst: number) => void) | undefined;
  let armedAt = performance.now();
  const tick = (): void => {
    const now = performance.now();
    worst = Math.max(worst, now - armedAt - 1);
    if (stopping !== undefined) {
      stopping(worst);
      return;
    }
    armedAt = performance.now();
    setTimeout(tick, 1);
  };
  setTimeout(tick, 1);
  return {
    stop: (): Promise<number> =>
      new Promise<number>((resolve): void => {
        stopping = resolve;
      }),
  };
}

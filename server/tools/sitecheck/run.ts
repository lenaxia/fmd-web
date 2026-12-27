#!/usr/bin/env node
/**
 * Weekly site-liveness harness: for every enabled site, pick a random
 * series, download one chapter through the REAL pipeline (in-process
 * server: /api/info → /api/jobs/download → terminal), discard the
 * artifacts (temp data dir), and fold the outcome into
 * server/tools/sitecheck/liveness.json.
 *
 * Try policy: up to --tries (default 3) random series per site; a site
 * whose week has zero successes is WARNED; --weeks-to-fail (default 3)
 * consecutive warn weeks mark it FAILED (a flag only — nothing gates on
 * it; a later ok week self-heals).
 *
 * NETWORK GATE (smoke-tool convention): without --live the CLI prints
 * the plan only — no server, no sockets. CI passes --live.
 *
 * Usage:
 *   node_modules/.bin/tsx server/tools/sitecheck/run.ts                 # plan
 *   node_modules/.bin/tsx server/tools/sitecheck/run.ts --live          # full run
 *   node_modules/.bin/tsx server/tools/sitecheck/run.ts --live --site FanFox
 *   node_modules/.bin/tsx server/tools/sitecheck/run.ts --live --limit 5
 *
 * Exit codes: 0 = plan or report written (site health lives IN the
 * state file, the exit code does not gate); 2 = usage error.
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadRuntimeConfig, buildRuntime } from '../../src/runtime/assembly.js';
import { respondAsync } from '../../src/main.js';
import { attachWebSocketHub } from '../../src/api/ws/attach.js';
import { createLuaHostFactory } from '../../src/engine/lua/host.js';
import { DeadlineAbortHandle, createDeadlineCells } from '../../src/engine/lua/abort.js';
import { createMemoryLogger } from '../../src/engine/lua/logger.js';
import { initShimsHook, installShims, loadRealModuleFile } from '../../src/engine/shims/install.js';
import { RecordedResponseResolver } from '../../src/engine/shims/http-shim.js';
import { LoopbackHttpTransport } from '../../src/engine/shims/http-transport.js';
import {
  DEFAULT_MAX_TRIES,
  DEFAULT_WEEKS_TO_FAILED,
  mergeWeek,
  weekOutcome,
  type LivenessEntry,
  type LivenessState,
  type SeriesAttempt,
} from './state.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEFAULT_STATE_PATH = join(ROOT, 'server', 'tools', 'sitecheck', 'liveness.json');

function dirname(p: string): string {
  return p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')));
}

// ── seeded RNG (reproducible runs; --seed prints in the report) ────────
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return (): number => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

// ── CLI ────────────────────────────────────────────────────────────────
export interface SitecheckArgs {
  readonly live: boolean;
  readonly sites: readonly string[];
  readonly limit: number;
  readonly tries: number;
  readonly seed: number;
  readonly includeKnownBroken: boolean;
  readonly statePath: string;
  readonly chapterTimeoutMs: number;
  readonly budgetMs: number;
}

export function parseArgs(argv: readonly string[]): SitecheckArgs | { error: string } {
  const a: { -readonly [K in keyof SitecheckArgs]: SitecheckArgs[K] } = {
    live: false,
    sites: [],
    limit: Number.MAX_SAFE_INTEGER,
    tries: DEFAULT_MAX_TRIES,
    seed: (Date.now() ^ (process.pid << 8)) >>> 0,
    includeKnownBroken: false,
    statePath: DEFAULT_STATE_PATH,
    chapterTimeoutMs: 300_000,
    budgetMs: 300 * 60_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      i += 1;
      return v;
    };
    try {
      if (arg === '--live') a.live = true;
      else if (arg === '--site') a.sites = [...a.sites, next()];
      else if (arg === '--limit') a.limit = Number.parseInt(next(), 10);
      else if (arg === '--tries') a.tries = Number.parseInt(next(), 10);
      else if (arg === '--seed') a.seed = Number.parseInt(next(), 10) >>> 0;
      else if (arg === '--include-known-broken') a.includeKnownBroken = true;
      else if (arg === '--state') a.statePath = next();
      else if (arg === '--chapter-timeout-ms') a.chapterTimeoutMs = Number.parseInt(next(), 10);
      else if (arg === '--budget-minutes') a.budgetMs = Number.parseInt(next(), 10) * 60_000;
      else return { error: `unknown argument: ${arg}` };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }
  return a;
}

export interface SiteRow {
  id: string;
  name: string;
  file: string;
  enabled: boolean;
  knownBroken: readonly string[];
}

// ── the live runner ────────────────────────────────────────────────────
interface RunnerDeps {
  readonly port: number;
  readonly base: string;
  readonly dataDir: string;
  readonly luaRoot: string;
}

async function bootServer(log: (m: string) => void): Promise<RunnerDeps> {
  const dataDir = mkdtempSync(join(tmpdir(), 'sitecheck-'));
  const port = 21_000 + Math.floor(Math.random() * 20_000);
  process.env['FMD_WEB_DATA_DIR'] = dataDir;
  process.env['PORT'] = String(port);
  process.env['FMD_HTTP_ALLOW_HOSTS'] = '*';
  delete process.env['FMD_STATIC_DIR'];
  const config = loadRuntimeConfig();
  const runtime = await buildRuntime({ config, log, version: 'sitecheck' });
  const server = createServer((req, res): void => {
    void respondAsync(runtime.app, req, res);
  });
  attachWebSocketHub(server, runtime.wsHub, { authenticate: (): boolean => true });
  await new Promise<void>((resolve): void => {
    server.listen(port, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${String(port)}`;
  // D20 bootstrap driver (runtime-entry parity): sync modules+catalogs
  // into the temp dir, with the same small retry ladder.
  const boot = (async (): Promise<void> => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await runtime.bootstrap.run();
      if (runtime.bootstrap.isDone) {
        log('bootstrap complete');
        return;
      }
      await new Promise((r): void => {
        setTimeout(r, 1500);
      });
    }
    log('bootstrap gave up');
  })();
  for (let i = 0; i < 300; i += 1) {
    const r = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(2000) }).catch((): undefined => undefined);
    if (r?.ok) {
      await boot.catch((): void => undefined);
      log(`server ready on ${base} (temp data ${dataDir})`);
      return { port, base, dataDir, luaRoot: join(dataDir, 'lua') };
    }
    await new Promise((r2): void => {
      setTimeout(r2, 1000);
    });
  }
  throw new Error('server failed to become ready within 300s');
}

/** The one listing event the harness samples (FMD2 TModuleContainer.OnGetNameAndLink). */
export const LISTING_EVENT = 'GetNameAndLink';

/**
 * Directory walk: the module's own GetNameAndLink, FIRST page. May
 * throw (Lua load error, shim failure, unbound event) — the sweep's
 * per-site guard turns any throw into that site's skip.
 */
async function listSeries(
  deps: RunnerDeps,
  site: SiteRow,
): Promise<Listing> {
  const inner = new LoopbackHttpTransport({ allowedHosts: ['*'] });
  const logger = createMemoryLogger();
  const host = createLuaHostFactory().createHost(logger);
  try {
    const abort = new DeadlineAbortHandle(createDeadlineCells());
    const resolver = new RecordedResponseResolver([]);
    const hook = initShimsHook({ resolver, abort, logger, moduleId: site.file, luaRoot: deps.luaRoot });
    const descriptors = await loadRealModuleFile(host, deps.luaRoot, `modules/${site.file}`, hook);
    const descriptor = descriptors[0];
    if (descriptor === undefined) return { error: 'module produced no descriptor' };
    // FMD2 only walks a directory when the module assigned the handler
    // (uUpdateThread.pas:233 `if Assigned(...OnGetNameAndLink)`); a
    // module without one (8Muses, URL-only sites) has no series listing
    // to sample — a skip with that reason, not a sweep abort (the
    // dispatcher would throw EventNotBoundError).
    const handler = descriptor.eventHandlers[LISTING_EVENT];
    if (handler === undefined || handler === '') return { error: `no ${LISTING_EVENT} handler (module has no directory listing)` };
    const engine = await host.createEngine();
    let installed: ReturnType<typeof installShims> | undefined;
    await engine.loadModule(`modules/${site.file}`, (a, b): void => {
      installed = installShims(a, b, { resolver, abort, logger, moduleId: descriptor.id, luaRoot: deps.luaRoot, transport: inner });
    });
    if (installed === undefined) return { error: 'shim install did not run' };
    const dispatcher = host.createDispatcher(engine, abort, undefined, { makeHTTP: installed.makeHTTP });
    // URL = the 0-based directory page index: FMD2 passes
    // IntToStr(FWorkPtr) (uUpdateThread.pas:234) and the directory-page
    // walk starts workPtr at 0 (uUpdateThread.pas:695). '1' sampled the
    // SECOND page, which single-page directories do not have.
    const result = dispatcher.dispatch(descriptor, LISTING_EVENT, { url: '0' });
    if (result.kind !== 'code' || result.value !== 0) {
      return { error: `${LISTING_EVENT} failed: ${JSON.stringify(result).slice(0, 80)}` };
    }
    const count = Number(engine.doStringSync('return LINKS.Count'));
    const links: string[] = [];
    const names: string[] = [];
    for (let i = 0; i < count; i += 1) {
      links.push(String(engine.doStringSync(`return LINKS[${String(i)}]`)));
      names.push(String(engine.doStringSync(`return NAMES[${String(i)}]`)));
    }
    return { names, links };
  } finally {
    inner.dispose();
    await host.dispose().catch((): void => undefined);
  }
}

async function apiJson<T>(base: string, path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(120_000),
  });
  return (await r.json()) as T;
}

/** `code: message` of an API error envelope, or undefined for a success body. */
export function apiErrorOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const error = (body as { error: unknown }).error;
  if (typeof error !== 'object' || error === null) return undefined;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return `${typeof code === 'string' ? code : 'error'}: ${typeof message === 'string' ? message : ''}`.slice(0, 160);
}

/** One series attempt: info → random chapter → download → terminal. */
async function trySeries(
  deps: RunnerDeps,
  site: SiteRow,
  link: string,
  rng: () => number,
  chapterTimeoutMs: number,
): Promise<AttemptResult> {
  try {
    const info = await apiJson<Record<string, unknown>>(deps.base, '/api/info', {
      method: 'POST',
      body: JSON.stringify({ moduleId: site.id, url: link }),
    });
    // The API's ONE error envelope ({ error: { code, message } }) is a
    // failed attempt WITH its reason — reading it as an empty chapter
    // list reported every upstream/engine failure as "no chapters".
    const apiError = apiErrorOf(info);
    if (apiError !== undefined) return { ok: false, error: `info: ${apiError}` };
    const chapterLinks = (info['chapterLinks'] ?? []) as string[];
    // The link rides along: a site whose every sampled series parses to
    // zero chapters is a module/markup drift to chase, and the operator
    // needs the URL to reproduce it.
    if (chapterLinks.length === 0) return { ok: false, error: `series has no chapters (${link.slice(0, 100)})` };
    const idx = Math.floor(rng() * Math.min(chapterLinks.length, 100));
    const chapterLink = chapterLinks[idx] as string;
    const chapterNames = (info['chapterNames'] ?? []) as string[];
    const created = await apiJson<{ job?: { id?: string } }>(deps.base, '/api/jobs/download', {
      method: 'POST',
      body: JSON.stringify({
        moduleId: site.id,
        mangaUrl: link,
        chapterLink,
        ...(chapterNames[idx] !== undefined ? { chapterName: chapterNames[idx] } : {}),
      }),
    });
    const jobId = created.job?.id;
    if (jobId === undefined) {
      const createError = apiErrorOf(created);
      return { ok: false, error: createError !== undefined ? `job create: ${createError}` : 'job create failed' };
    }
    const deadline = Date.now() + chapterTimeoutMs;
    for (;;) {
      if (Date.now() > deadline) {
        await apiJson(deps.base, `/api/jobs/${jobId}/cancel`, { method: 'POST', body: '{}' }).catch((): unknown => undefined);
        return { ok: false, error: 'chapter timeout' };
      }
      const j = await apiJson<{ job?: { state?: string; error?: string } }>(deps.base, `/api/jobs/${jobId}`);
      const state = j.job?.state;
      if (state === 'done') return { ok: true };
      if (state === 'failed') return { ok: false, error: (j.job?.error ?? 'download failed').slice(0, 120) };
      await new Promise((r): void => {
        setTimeout(r, 1500);
      });
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 120) : String(e).slice(0, 120) };
  }
}

export interface SitecheckReport {
  readonly ranAt: string;
  readonly seed: number;
  readonly tried: number;
  readonly skipped: number;
  readonly notRun: number;
  readonly ok: number;
  readonly warned: number;
  readonly failed: number;
  readonly sites: ReadonlyArray<{
    site: string;
    outcome: string;
    attempts: number;
    series?: string;
    error?: string;
  }>;
}

export type Listing = { names: string[]; links: string[] } | { error: string };
export type AttemptResult = { ok: true } | { ok: false; error: string };

/** The per-site live operations the sweep drives (injected — tests stub them). */
export interface SiteProbe {
  /** The site's directory sample. May throw: the sweep isolates it. */
  readonly list: (site: SiteRow) => Promise<Listing>;
  /** One series attempt (info → chapter → download). May throw: isolated too. */
  readonly attempt: (site: SiteRow, link: string) => Promise<AttemptResult>;
}

export type ReportSite = SitecheckReport['sites'][number];

export interface SweepResult {
  readonly entries: Record<string, LivenessEntry>;
  readonly reportSites: ReportSite[];
  readonly tried: number;
  readonly skipped: number;
  readonly notRun: number;
  readonly ok: number;
  readonly warned: number;
  readonly failed: number;
}

function messageOf(error: unknown, max: number): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, max);
}

/**
 * The sweep over the (already filtered + shuffled) candidates. Per-site
 * isolation is THE invariant: a site whose listing fails, returns an
 * error, or THROWS is that site's 'skipped' week (counters untouched —
 * state.ts) and the loop moves on; an attempt that throws is a failed
 * attempt. Nothing one site does can abort the run.
 */
export async function sweepSites(
  candidates: readonly SiteRow[],
  probe: SiteProbe,
  opts: {
    readonly entries: Readonly<Record<string, LivenessEntry>>;
    readonly now: string;
    readonly tries: number;
    readonly budgetMs: number;
    readonly rng: () => number;
    readonly log: (m: string) => void;
    readonly clock?: () => number;
  },
): Promise<SweepResult> {
  const clock = opts.clock ?? Date.now;
  const { now, rng, log } = opts;
  let entries: Record<string, LivenessEntry> = { ...opts.entries };
  const reportSites: ReportSite[] = [];
  const startMs = clock();
  let ok = 0;
  let warned = 0;
  let failed = 0;
  let skipped = 0;
  let notRun = 0;
  let tried = 0;

  const skip = (site: SiteRow, reason: string): void => {
    skipped += 1;
    entries = mergeWeek(entries, site.id, { outcome: 'skipped', attempts: 0 }, now, DEFAULT_WEEKS_TO_FAILED);
    reportSites.push({ site: site.name, outcome: 'skipped', attempts: 0, error: reason });
    log(`${site.name}: skipped (${reason})`);
  };

  for (const site of candidates) {
    if (clock() - startMs > opts.budgetMs) {
      notRun += 1;
      reportSites.push({ site: site.name, outcome: 'not-run', attempts: 0 });
      continue;
    }
    let listing: Listing;
    try {
      listing = await probe.list(site);
    } catch (error: unknown) {
      listing = { error: `listing threw: ${messageOf(error, 160)}` };
    }
    if ('error' in listing) {
      skip(site, listing.error);
      continue;
    }
    const pairs = listing.links
      .map((l, i): { link: string; name: string } => ({ link: l, name: listing.names[i] ?? '' }))
      .filter((p): boolean => p.link !== '');
    if (pairs.length === 0) {
      skip(site, 'empty directory');
      continue;
    }
    tried += 1;
    const attempts: SeriesAttempt[] = [];
    const usedIdx = new Set<number>();
    for (let t = 0; t < opts.tries && attempts.length < opts.tries; t += 1) {
      let idx = Math.floor(rng() * pairs.length);
      for (let guard = 0; guard < pairs.length && usedIdx.has(idx); guard += 1) {
        idx = (idx + 1) % pairs.length;
      }
      usedIdx.add(idx);
      const series = pairs[idx] as { link: string; name: string };
      let r: AttemptResult;
      try {
        r = await probe.attempt(site, series.link);
      } catch (error: unknown) {
        r = { ok: false, error: messageOf(error, 120) };
      }
      attempts.push({ series: series.name !== '' ? series.name : series.link, ok: r.ok, ...(r.ok ? {} : { error: r.error }) });
      if (r.ok) break;
    }
    const week = weekOutcome(attempts, opts.tries);
    entries = mergeWeek(entries, site.id, week, now, DEFAULT_WEEKS_TO_FAILED);
    const status = entries[site.id]?.status ?? 'ok';
    if (week.outcome === 'ok') ok += 1;
    else if (status === 'failed') failed += 1;
    else warned += 1;
    reportSites.push({
      site: site.name,
      outcome: week.outcome,
      attempts: week.attempts,
      ...(week.outcome === 'ok' ? { series: week.successfulSeries } : { error: week.lastError }),
    });
    log(`${site.name}: ${week.outcome}${week.outcome === 'ok' ? ` (${week.successfulSeries})` : ` — ${week.lastError}`}`);
  }
  return { entries, reportSites, tried, skipped, notRun, ok, warned, failed };
}

export async function runSitecheck(
  args: SitecheckArgs,
  log: (m: string) => void,
): Promise<{ state: LivenessState; report: SitecheckReport }> {
  const now = new Date().toISOString();
  const rng = makeRng(args.seed);
  const prev: LivenessState = existsSync(args.statePath)
    ? (JSON.parse(readFileSync(args.statePath, 'utf8')) as LivenessState)
    : { updatedAt: now, entries: {} };
  const deps = await bootServer(log);
  const rows = (await apiJson<{ modules?: SiteRow[] }>(deps.base, '/api/modules')).modules ?? [];
  let candidates = rows.filter((r): boolean => r.enabled);
  if (!args.includeKnownBroken) candidates = candidates.filter((r): boolean => (r.knownBroken ?? []).length === 0);
  if (args.sites.length > 0) {
    const want = new Set(args.sites);
    candidates = candidates.filter((r): boolean => want.has(r.name) || want.has(r.id));
  }
  if (candidates.length > args.limit) candidates = candidates.slice(0, args.limit);
  // deterministic shuffle so a budget cap cuts a random-ish subset
  candidates = candidates
    .map((c): { r: number; c: SiteRow } => ({ r: rng(), c }))
    .sort((x, y): number => x.r - y.r)
    .map((x): SiteRow => x.c);

  let swept: SweepResult;
  try {
    swept = await sweepSites(
      candidates,
      {
        list: (site): Promise<Listing> => listSeries(deps, site),
        attempt: (site, link): Promise<AttemptResult> => trySeries(deps, site, link, rng, args.chapterTimeoutMs),
      },
      { entries: prev.entries, now, tries: args.tries, budgetMs: args.budgetMs, rng, log },
    );
  } finally {
    // discard: the temp data dir held every download
    rmSync(deps.dataDir, { recursive: true, force: true });
  }
  const { entries, reportSites, ok, warned, failed, skipped, notRun, tried } = swept;

  const report: SitecheckReport = {
    ranAt: now,
    seed: args.seed,
    tried,
    skipped,
    notRun,
    ok,
    warned,
    failed,
    sites: reportSites,
  };
  return { state: { updatedAt: now, entries }, report };
}

// ── CLI main ───────────────────────────────────────────────────────────
async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if ('error' in parsed) {
    console.error(`sitecheck: ${parsed.error}`);
    return 2;
  }
  const log = (m: string): void => {
    console.log(`sitecheck: ${m}`);
  };
  if (!parsed.live) {
    console.log('sitecheck: PLAN (offline — pass --live to execute; CI passes --live)');
    console.log(`  tries/site:    ${String(parsed.tries)}`);
    console.log(`  state file:   ${parsed.statePath}`);
    console.log(`  sites:        ${parsed.sites.length > 0 ? parsed.sites.join(', ') : 'all enabled (known-broken excluded)'}`);
    return 0;
  }
  const { state, report } = await runSitecheck(parsed, log);
  writeFileSync(parsed.statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  writeFileSync(
    parsed.statePath.replace(/\.json$/, '.report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
  log(`state written: ${parsed.statePath}`);
  log(`ok ${String(report.ok)} | warn ${String(report.warned)} | failed ${String(report.failed)} | skipped ${String(report.skipped)} | not-run ${String(report.notRun)}`);
  return 0;
}

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  const code = await main();
  // The in-process server (listener + engine + workers) holds the event
  // loop open past the work — exit explicitly so CI steps complete.
  process.exit(code);
}

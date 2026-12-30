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
 * it; a later ok week self-heals). A week whose every attempt failed
 * with the typed `antibot` cause (a challenge page from the runner's
 * datacenter IP) is BLOCKED: reported, never a warn (state.ts).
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
 * Bounds (story 70): --listing-timeout-ms (each site's directory sample,
 * run in its own process: list-child.ts), --site-budget-minutes (no new
 * series attempt after it), --budget-minutes (no new site after it).
 *
 * Exit codes: 0 = plan or report written (site health lives IN the
 * state file, the exit code does not gate); 2 = usage error.
 */
// First import: the process-wide V8 mitigation for nodejs/node#67556
// (story 40). runtime-entry.ts sets it for the server; this harness runs
// the same runtime (wasmoon engines included) in its own process, so it
// has to set it too (story 70).
import '../../src/runtime/v8-flags.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadRuntimeConfig, buildRuntime } from '../../src/runtime/assembly.js';
import { respondAsync } from '../../src/main.js';
import { attachWebSocketHub } from '../../src/api/ws/attach.js';
import { LISTING_LINE_PREFIX, type Listing } from './list-child.js';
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
  /** Wall-clock cap on one site's directory sample (child process). */
  readonly listingTimeoutMs: number;
  /** No new series attempt starts once a site has used this much time. */
  readonly siteBudgetMs: number;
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
    listingTimeoutMs: DEFAULT_LISTING_TIMEOUT_MS,
    siteBudgetMs: DEFAULT_SITE_BUDGET_MS,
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
      else if (arg === '--listing-timeout-ms') a.listingTimeoutMs = Number.parseInt(next(), 10);
      else if (arg === '--site-budget-minutes') a.siteBudgetMs = Number.parseInt(next(), 10) * 60_000;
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

/** Wall-clock cap on one site's directory sample (its own process). */
export const DEFAULT_LISTING_TIMEOUT_MS = 120_000;
/** Per-site time after which no further series attempt starts. */
export const DEFAULT_SITE_BUDGET_MS = 10 * 60_000;
/** Heap cap of the listing child: a runaway module dies alone, early. */
export const LISTING_CHILD_HEAP_MB = 1024;
/** Kept tail of the child's stdout (the result line is last) / stderr. */
const LISTING_STDOUT_CAP = 16 * 1024 * 1024;
const LISTING_STDERR_CAP = 4096;

function appendCapped(buf: string, chunk: string, cap: number): string {
  const next = buf + chunk;
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** The last `SITECHECK_LISTING {json}` line of the child's stdout, if well-formed. */
export function parseListingLine(stdout: string): Listing | undefined {
  const at = stdout.lastIndexOf(LISTING_LINE_PREFIX);
  if (at < 0) return undefined;
  const line = stdout.slice(at + LISTING_LINE_PREFIX.length).split('\n')[0] ?? '';
  try {
    const v = JSON.parse(line) as unknown;
    if (typeof v !== 'object' || v === null) return undefined;
    if ('error' in v && typeof v.error === 'string') return { error: v.error };
    if ('links' in v && 'names' in v && Array.isArray(v.links) && Array.isArray(v.names)) {
      return { links: v.links.map(String), names: v.names.map(String) };
    }
  } catch {
    // fall through: a truncated/garbled line is no listing
  }
  return undefined;
}

/**
 * Run one listing child (`node <nodeArgs>`) under a wall-clock deadline.
 * Whatever the child does (hang, loop, exhaust its heap, abort in V8)
 * comes back as a Listing: the result line, or an `{ error }` naming
 * the timeout, signal or exit code. Never throws, never outlives
 * `timeoutMs` by more than the kill.
 */
export function runListingChild(
  nodeArgs: readonly string[],
  opts: { readonly timeoutMs: number; readonly cwd?: string },
): Promise<Listing> {
  return new Promise((resolve): void => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [...nodeArgs], {
        cwd: opts.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (error: unknown) {
      resolve({ error: `listing child failed to start: ${messageOf(error, 120)}` });
      return;
    }
    const timer = setTimeout((): void => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string): void => {
      stdout = appendCapped(stdout, c, LISTING_STDOUT_CAP);
    });
    child.stderr?.on('data', (c: string): void => {
      stderr = appendCapped(stderr, c, LISTING_STDERR_CAP);
    });
    child.once('error', (error: Error): void => {
      clearTimeout(timer);
      resolve({ error: `listing child failed: ${error.message.slice(0, 120)}` });
    });
    child.once('close', (code, signal): void => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ error: `listing timed out after ${String(Math.round(opts.timeoutMs / 1000))}s (child killed)` });
        return;
      }
      const listing = parseListingLine(stdout);
      if (listing !== undefined) {
        resolve(listing);
        return;
      }
      const oom = /heap out of memory/i.test(stderr) ? ' (heap out of memory)' : '';
      const how = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`;
      resolve({ error: `listing child died: ${how}${oom}` });
    });
  });
}

/** node argv that runs list-child for one module: from source (tsx) or the built .js. */
function listingChildArgs(luaRoot: string, file: string): string[] {
  const here = fileURLToPath(import.meta.url);
  const fromSource = here.endsWith('.ts');
  const childPath = join(dirname(here), fromSource ? 'list-child.ts' : 'list-child.js');
  return [
    `--max-old-space-size=${String(LISTING_CHILD_HEAP_MB)}`,
    ...(fromSource ? ['--import', import.meta.resolve('tsx')] : []),
    childPath,
    luaRoot,
    file,
  ];
}

/**
 * Directory sample in a child process (list-child.ts says why). Any
 * failure there is this site's skip; the harness process is untouched.
 */
function listSeriesIsolated(deps: RunnerDeps, site: SiteRow, timeoutMs: number): Promise<Listing> {
  return runListingChild(listingChildArgs(deps.luaRoot, site.file), { timeoutMs, cwd: ROOT });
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
      const j = await apiJson<{ job?: { state?: string; error?: string; failureCause?: string | null } }>(
        deps.base,
        `/api/jobs/${jobId}`,
      );
      const state = j.job?.state;
      if (state === 'done') return { ok: true };
      if (state === 'failed') {
        const error = (j.job?.error ?? 'download failed').slice(0, 120);
        return j.job?.failureCause === 'antibot' ? { ok: false, error, blocked: true } : { ok: false, error };
      }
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
  /** Sites whose every attempt met an anti-bot challenge (not a warn). */
  readonly blocked: number;
  readonly sites: ReadonlyArray<{
    site: string;
    outcome: string;
    attempts: number;
    series?: string;
    error?: string;
  }>;
}

export type { Listing } from './list-child.js';
export type AttemptResult = { ok: true } | { ok: false; error: string; blocked?: true };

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
  readonly blocked: number;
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
    /** Per-site: no new series attempt starts past this (default: no cap). */
    readonly siteBudgetMs?: number;
    readonly rng: () => number;
    readonly log: (m: string) => void;
    readonly clock?: () => number;
    /** After every site: the state so far (the CLI checkpoints it to disk). */
    readonly onProgress?: (partial: SweepResult) => void;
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
  let blocked = 0;
  let skipped = 0;
  let notRun = 0;
  let tried = 0;

  const siteBudgetMs = opts.siteBudgetMs ?? Number.POSITIVE_INFINITY;
  const progress = (): void => {
    opts.onProgress?.({ entries, reportSites: [...reportSites], tried, skipped, notRun, ok, warned, failed, blocked });
  };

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
      progress();
      continue;
    }
    const pairs = listing.links
      .map((l, i): { link: string; name: string } => ({ link: l, name: listing.names[i] ?? '' }))
      .filter((p): boolean => p.link !== '');
    if (pairs.length === 0) {
      skip(site, 'empty directory');
      progress();
      continue;
    }
    tried += 1;
    const siteStartMs = clock();
    const attempts: SeriesAttempt[] = [];
    const usedIdx = new Set<number>();
    for (let t = 0; t < opts.tries && attempts.length < opts.tries; t += 1) {
      // Bounded per site and overall: a slow site uses at most its
      // budget (plus the one attempt in flight), never the run's.
      if (t > 0 && (clock() - siteStartMs > siteBudgetMs || clock() - startMs > opts.budgetMs)) break;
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
      attempts.push({
        series: series.name !== '' ? series.name : series.link,
        ok: r.ok,
        ...(r.ok ? {} : { error: r.error, ...(r.blocked === true ? { blocked: true } : {}) }),
      });
      if (r.ok) break;
    }
    const week = weekOutcome(attempts, opts.tries);
    entries = mergeWeek(entries, site.id, week, now, DEFAULT_WEEKS_TO_FAILED);
    const status = entries[site.id]?.status ?? 'ok';
    if (week.outcome === 'ok') ok += 1;
    else if (week.outcome === 'blocked') blocked += 1;
    else if (status === 'failed') failed += 1;
    else warned += 1;
    reportSites.push({
      site: site.name,
      outcome: week.outcome,
      attempts: week.attempts,
      ...(week.outcome === 'ok' ? { series: week.successfulSeries } : { error: week.lastError }),
    });
    log(
      `${site.name}: ${week.outcome}${week.outcome === 'ok' ? ` (${week.successfulSeries})` : ` — ${week.lastError}`}` +
        (week.outcome === 'blocked' ? ' (anti-bot challenge from this network; reported, not a warn)' : ''),
    );
    progress();
  }
  return { entries, reportSites, tried, skipped, notRun, ok, warned, failed, blocked };
}

/** The report written beside liveness.json — per checkpoint and at the end. */
export function reportOf(now: string, seed: number, swept: SweepResult): SitecheckReport {
  const { reportSites, ok, warned, failed, blocked, skipped, notRun, tried } = swept;
  return { ranAt: now, seed, tried, skipped, notRun, ok, warned, failed, blocked, sites: reportSites };
}

export async function runSitecheck(
  args: SitecheckArgs,
  log: (m: string) => void,
  onCheckpoint?: (state: LivenessState, report: SitecheckReport) => void,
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
  log(`seed ${String(args.seed)}: ${String(candidates.length)} sites, budget ${String(Math.round(args.budgetMs / 60_000))} min, per site ${String(Math.round(args.siteBudgetMs / 60_000))} min, listing ${String(Math.round(args.listingTimeoutMs / 1000))} s`);

  let swept: SweepResult;
  try {
    swept = await sweepSites(
      candidates,
      {
        list: (site): Promise<Listing> => listSeriesIsolated(deps, site, args.listingTimeoutMs),
        attempt: (site, link): Promise<AttemptResult> => trySeries(deps, site, link, rng, args.chapterTimeoutMs),
      },
      {
        entries: prev.entries,
        now,
        tries: args.tries,
        budgetMs: args.budgetMs,
        siteBudgetMs: args.siteBudgetMs,
        rng,
        log,
        onProgress: (partial): void => {
          const done = partial.reportSites.length;
          if (done % 25 === 0) {
            log(`progress: ${String(done)}/${String(candidates.length)} sites, heap ${String(Math.round(process.memoryUsage().heapUsed / 1048576))} MB`);
          }
          onCheckpoint?.({ updatedAt: now, entries: partial.entries }, reportOf(now, args.seed, partial));
        },
      },
    );
  } finally {
    // discard: the temp data dir held every download
    rmSync(deps.dataDir, { recursive: true, force: true });
  }
  return { state: { updatedAt: now, entries: swept.entries }, report: reportOf(now, args.seed, swept) };
}

function writeStateFiles(statePath: string, state: LivenessState, report: SitecheckReport): void {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  writeFileSync(statePath.replace(/\.json$/, '.report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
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
  // Checkpoint after every site: whatever ends the run early, the
  // sites already checked are on disk for the commit step.
  const { state, report } = await runSitecheck(parsed, log, (s, r): void => {
    writeStateFiles(parsed.statePath, s, r);
  });
  writeStateFiles(parsed.statePath, state, report);
  log(`state written: ${parsed.statePath}`);
  log(`ok ${String(report.ok)} | warn ${String(report.warned)} | failed ${String(report.failed)} | blocked ${String(report.blocked)} | skipped ${String(report.skipped)} | not-run ${String(report.notRun)}`);
  return 0;
}

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  const code = await main();
  // The in-process server (listener + engine + workers) holds the event
  // loop open past the work — exit explicitly so CI steps complete.
  process.exit(code);
}

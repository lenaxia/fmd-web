/**
 * Per-module anti-bot solve lease (TLA+ EngineState F6 / FixSolveLease,
 * story 48): at most ONE browser-sidecar solve in flight per module
 * across every engine thread, and a thread that hits the same challenge
 * while a solve runs REUSES that solve's result instead of starting its
 * own.
 *
 * Why: production runs two engine worker threads (`fmd-engine` for info,
 * download hooks and login; `fmd-engine-walk` for directory walks), each
 * with its own `FlareSolverrBypassExecutor`. The executor's `syncBusy`
 * guard is per instance, so a favorites check and a browse walk that both
 * hit a module's challenge each sent a solve to the sidecar: duplicated
 * work (up to 60 + 5 s each), and one solve could rotate the clearance
 * the other was about to use.
 *
 * FMD2: one `TWebsiteBypass.Guardian` critical section per module,
 * taken with `TryEnterCriticalsection` (LuaWebsiteBypass.pas:14-18,
 * :159-191). The winner solves and stores the cookies + user agent on
 * the module settings; a loser does NOT wait — it re-sends its request
 * at once (:193-196), usually into the same challenge. Divergence
 * (documented): here the loser waits for the winner (bounded by the
 * solve budget + margin) and takes its solution, which is what the
 * Guardian was for; FMD2's loser gets the cookies only on a later
 * request.
 *
 * The lease lives in shared memory every thread sees (like the module
 * connection queue, connection-queue.ts). Layout, Int32 cells:
 *
 *   [0] holder: 0 = free, else the holder thread's owner id (threadId + 1)
 *   [1] generation: bumped (and notified) whenever a solve ends or a dead
 *       holder's lease is reclaimed
 *   [2] result generation: the generation the published result belongs to
 *   [3] result length in bytes (0 = no result: the solve failed to publish)
 *
 * and a result buffer holding the JSON of the last outcome:
 * `{ ok: true, solution }` (the page body dropped — a waiter reuses the
 * clearance, not the winner's page) or `{ ok: false, kind, message }`.
 */
import {
  BypassRefusedError,
  BypassTimeoutError,
  BypassUnavailableError,
  BypassUpstreamError,
  type BypassExecutorPort,
  type BypassRequest,
  type BypassSolution,
} from '../sidecar/bypass-adapter.js';

const CELL_HOLDER = 0;
const CELL_GEN = 1;
const CELL_RESULT_GEN = 2;
const CELL_RESULT_LEN = 3;
const CELLS = 4;

/** Result buffer size: cookies + headers + user agent of one solve. */
const RESULT_BYTES = 256 * 1024;

/**
 * A waiter waits the holder's whole blocking budget: solveSync gives up
 * after its timeout + a 5 s client margin (bypass-adapter.ts), so the
 * waiter adds 1 s on top of that.
 */
export const BYPASS_LEASE_WAIT_MARGIN_MS = 6_000;

/** Poll ceiling while waiting (lost-wakeup guard). */
const WAIT_CHUNK_MS = 50;

/** The shared lease of one module. */
export interface BypassLeaseCells {
  readonly control: Int32Array;
  readonly result: SharedArrayBuffer;
}

export function createBypassLeaseCells(): BypassLeaseCells {
  return {
    control: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * CELLS)),
    result: new SharedArrayBuffer(RESULT_BYTES),
  };
}

/** The current holder's owner id (0 = free; diagnostics/tests). */
export function bypassLeaseHolder(cells: BypassLeaseCells): number {
  return Atomics.load(cells.control, CELL_HOLDER);
}

type ErrorKind = 'timeout' | 'unavailable' | 'refused' | 'upstream';

type PublishedResult = { readonly host: string } & (
  | { readonly ok: true; readonly solution: BypassSolution }
  | { readonly ok: false; readonly kind: ErrorKind; readonly message: string }
);

/**
 * The cookie scope a solve's result may be reused in: the request's
 * host (review B2). A clearance (`cf_clearance` & co.) is set for the
 * solved host; cloudflare.lua `applyCookies` (:240-266) writes the
 * solution's whole cookie map as a raw `Cookie` header on the caller's
 * own HTTP object, so a solve for host A reused by a request to host B
 * would send A's cookies to B. FMD2 stores a solve on the module it
 * locates BY THE REQUEST HOST (`Modules.LocateModuleByHost(host)`,
 * LuaWebsiteBypass.pas:171-173). '' = unparseable: never reused.
 */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function kindOf(error: unknown): ErrorKind {
  if (error instanceof BypassTimeoutError) return 'timeout';
  if (error instanceof BypassRefusedError) return 'refused';
  if (error instanceof BypassUpstreamError) return 'upstream';
  return 'unavailable';
}

function errorOf(kind: ErrorKind, message: string): Error {
  switch (kind) {
    case 'timeout':
      return new BypassTimeoutError(message);
    case 'refused':
      return new BypassRefusedError(message);
    case 'upstream':
      return new BypassUpstreamError(message);
    case 'unavailable':
      return new BypassUnavailableError(message);
  }
}

function publish(cells: BypassLeaseCells, generation: number, result: PublishedResult): void {
  const bytes = Buffer.from(JSON.stringify(result), 'utf8');
  // invalidate first: a reader that overlaps this write sees the result
  // generation change and drops what it read (seqlock, review S3)
  Atomics.store(cells.control, CELL_RESULT_GEN, -1);
  if (bytes.length <= RESULT_BYTES) {
    new Uint8Array(cells.result).set(bytes);
    Atomics.store(cells.control, CELL_RESULT_LEN, bytes.length);
  } else {
    // too large to share: waiters find no result and solve themselves
    // (still one at a time)
    Atomics.store(cells.control, CELL_RESULT_LEN, 0);
  }
  Atomics.store(cells.control, CELL_RESULT_GEN, generation);
}

function readResult(cells: BypassLeaseCells, generation: number): PublishedResult | undefined {
  if (Atomics.load(cells.control, CELL_RESULT_GEN) !== generation) {
    return undefined;
  }
  const len = Atomics.load(cells.control, CELL_RESULT_LEN);
  if (len <= 0) {
    return undefined;
  }
  const text = Buffer.from(new Uint8Array(cells.result, 0, len)).toString('utf8');
  // seqlock: a newer solve may have overwritten the buffer while we read
  if (
    Atomics.load(cells.control, CELL_GEN) !== generation ||
    Atomics.load(cells.control, CELL_RESULT_GEN) !== generation
  ) {
    return undefined;
  }
  try {
    return JSON.parse(text) as PublishedResult;
  } catch {
    return undefined;
  }
}

function endSolve(cells: BypassLeaseCells, owner: number): void {
  if (Atomics.compareExchange(cells.control, CELL_HOLDER, owner, 0) === owner) {
    Atomics.add(cells.control, CELL_GEN, 1);
    Atomics.notify(cells.control, CELL_GEN);
  }
}

/**
 * Reclaim a dead thread's lease (main thread, on engine worker exit): a
 * worker that died mid-solve never released it. Waiters wake, find no
 * result for the new generation and solve themselves.
 */
export function releaseBypassLeaseOwner(cells: BypassLeaseCells, owner: number): boolean {
  if (Atomics.compareExchange(cells.control, CELL_HOLDER, owner, 0) !== owner) {
    return false;
  }
  Atomics.add(cells.control, CELL_GEN, 1);
  Atomics.notify(cells.control, CELL_GEN);
  return true;
}

export interface SolveLeaseOptions {
  /** The calling thread's owner id (`ownerIdFor(threadId)`). */
  readonly owner: number;
  /** How long a waiter waits for the holder's solve (the solve budget + margin). */
  readonly waitMs: number;
  /** Told when a waiter reused another thread's solve (diagnostics/tests). */
  readonly onReuse?: (request: BypassRequest) => void;
  readonly now?: () => number;
}

/**
 * The single-flight view of a thread's executor for ONE module: every
 * `solveSync` goes through the module's lease. Async `solve`, `health`
 * and `dispose` pass through (only the blocking Lua path solves on the
 * engine threads; the executor itself is owned elsewhere).
 */
export function withSolveLease(
  bypass: BypassExecutorPort,
  cells: BypassLeaseCells,
  options: SolveLeaseOptions,
): BypassExecutorPort {
  const now = options.now ?? Date.now;
  const solveSync = (request: BypassRequest): BypassSolution => {
    const deadline = now() + options.waitMs;
    for (;;) {
      const seen = Atomics.load(cells.control, CELL_GEN);
      const host = hostOf(request.url);
      if (Atomics.compareExchange(cells.control, CELL_HOLDER, 0, options.owner) === 0) {
        let outcome: PublishedResult | undefined;
        try {
          const solution = bypass.solveSync(request);
          outcome = { host, ok: true, solution: { ...solution, body: '' } };
          return solution;
        } catch (error: unknown) {
          outcome = {
            host,
            ok: false,
            kind: kindOf(error),
            message: error instanceof Error ? error.message : String(error),
          };
          throw error;
        } finally {
          // only the holder bumps the generation, so the next one is ours
          publish(cells, Atomics.load(cells.control, CELL_GEN) + 1, outcome ?? { host, ok: false, kind: 'unavailable', message: 'solve aborted' });
          endSolve(cells, options.owner);
        }
      }
      // Another thread solves this module now: wait for it to end.
      while (Atomics.load(cells.control, CELL_GEN) === seen) {
        const remaining = deadline - now();
        if (remaining <= 0) {
          throw new BypassTimeoutError(
            `waited ${String(options.waitMs)}ms for another engine thread's solve of this site`,
          );
        }
        Atomics.wait(cells.control, CELL_GEN, seen, Math.min(WAIT_CHUNK_MS, remaining));
      }
      const result = readResult(cells, Atomics.load(cells.control, CELL_GEN));
      if (result !== undefined && (host === '' || result.host !== host)) {
        // another host of this module: never reuse its cookies (review
        // B2) — solve for our own host, still one solve at a time
        continue;
      }
      if (result !== undefined) {
        if (result.ok) {
          options.onReuse?.(request);
          return result.solution;
        }
        throw errorOf(result.kind, `the concurrent solve of this site failed: ${result.message}`);
      }
      // no result (holder died, result too large, or a newer solve took
      // the buffer): try to take the lease and solve ourselves
      if (now() >= deadline) {
        throw new BypassTimeoutError(
          `waited ${String(options.waitMs)}ms for another engine thread's solve of this site`,
        );
      }
    }
  };
  return {
    health: (): Promise<boolean> => bypass.health(),
    solve: (request: BypassRequest): Promise<BypassSolution> => bypass.solve(request),
    solveSync,
    dispose: (): void => undefined,
  };
}

/** The process-wide leases, one per module id (main thread; workers receive cells per op). */
export class ModuleBypassLeases {
  private readonly leases = new Map<string, BypassLeaseCells>();

  cellsFor(moduleId: string): BypassLeaseCells {
    let cells = this.leases.get(moduleId);
    if (cells === undefined) {
      cells = createBypassLeaseCells();
      this.leases.set(moduleId, cells);
    }
    return cells;
  }

  /** Reclaim a dead thread's leases across every module. */
  releaseOwner(owner: number): number {
    let freed = 0;
    for (const cells of this.leases.values()) {
      if (releaseBypassLeaseOwner(cells, owner)) {
        freed += 1;
      }
    }
    return freed;
  }
}

export const moduleBypassLeases = new ModuleBypassLeases();

import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReadinessStatus } from '@fmd/contract';
import { recoverModuleTree } from '../sync/modules/swap.js';

/**
 * D20 first-run bootstrap (DESIGN.md D20): with an EMPTY data dir the
 * server auto-triggers module sync + catalog sync at boot, before it
 * reports ready. The stages are surfaced three ways:
 *
 * 1. log lines (`fmd: bootstrap: …`) — compose log assertions;
 * 2. `/readyz` 503 + a human `reason` while running (wait-on gates on
 *    the flip to 200);
 * 3. the SPA bootstrap banner, which polls /readyz and shows `reason`.
 *
 * Stage order: modules (lua tree sync) → registry (Init sweep) →
 * catalogs (7z fetch + atomic install). Every stage is SKIPPED when its
 * artifact is already installed, so restarts over a populated data dir
 * (or a partially completed bootstrap) resume instead of re-syncing.
 * "Installed" is verified, not presumed: the module tree must be at the
 * CONFIGURED pin (a bumped FMD2_LUA_SHA re-syncs — runbook "redeploy;
 * the runtime syncs only the new pin"), and a catalog counts only when
 * its db verifies (a receipt without a valid db is not an install). A
 * `lua/` lost between the swap's two renames is restored from its
 * backup before the stage decides anything.
 *
 * Explicit opt-out (D20 disable switch): `FMD_BOOTSTRAP_DISABLE=1`
 * (wired as `BootstrapDeps.disabled`) skips the ENTIRE first-run sync —
 * `run()` short-circuits to `done` without touching module sync, the
 * registry sweep or the catalog syncs; readiness reports ready and the
 * operator owns provisioning (sync via POST /api/sync/modules +
 * /api/sync/catalog/… afterwards). The runtime pairs the flag with
 * dropping the lua-tree readiness check, so /readyz is green on an
 * empty data dir.
 *
 * Starter catalogs are a FIRST-RUN-ONLY install (story 43, the v0.6.0
 * pre-tag audit GAP 1). Pre-fix every boot synced each configured id
 * without a receipt, so changing the default list (story 29) made the
 * first 0.6.0 boot on a 0.5.0 data dir download the new starters — and
 * with FMD2-DB unreachable /readyz stayed 503 forever. The decision is
 * persisted in `bootstrap-state.json` (BOOTSTRAP_STATE_FILE):
 * - no marker + a genuinely empty data dir (no lua tree, no
 *   sync-state.json, no catalog receipt or db) → `pending` is written
 *   BEFORE any sync, so an interrupted first bootstrap still installs
 *   the starters on the next attempt or boot; a completed catalogs
 *   stage flips it to `complete`;
 * - no marker + anything installed (every data dir from 0.5.0 or older,
 *   which never wrote one) → adopted as `complete`; nothing installed;
 * - `complete` → the configured ids are never auto-installed again,
 *   including after a defaults-list change. Only REPAIR remains: a
 *   configured id whose receipt or db is on disk but does not verify is
 *   re-synced (TLA SyncInstall F9). New catalogs are installed from
 *   Settings → Sites.
 */

/** Data-dir file that records whether the first-run bootstrap finished. */
export const BOOTSTRAP_STATE_FILE = 'bootstrap-state.json';

interface BootstrapStateFile {
  readonly state: 'pending' | 'complete';
  readonly updatedAt: string;
  /** true when an existing pre-marker data dir was adopted as bootstrapped. */
  readonly adopted?: boolean;
}

export interface BootstrapDeps {
  /** Data dir (receipt/tree existence = the empty-dir test). */
  readonly dataDir: string;
  /** Module sync (fetch → stage → validate → atomic swap). */
  readonly syncModules: () => Promise<{
    sha: string;
    report: {
      modules: number;
      /** Tolerated upstream-broken files (surfaced as bootstrap warnings). */
      failures?: readonly { file: string; firstError: string }[];
    };
  }>;
  /** Registry boot (Init sweep, SHA-gated). */
  readonly bootRegistry: () => Promise<{ source: string; modules: number }>;
  /** Catalog sync for one id (fetch 7z → extract → install). */
  readonly syncCatalog: (id: string) => Promise<{ state: string; error?: string }>;
  /** Catalog ids the bootstrap installs (FMD_BOOTSTRAP_CATALOGS) — on the
   * data dir's first run only; later boots only repair them. */
  readonly catalogIds: readonly string[];
  /**
   * Does the installed catalog verify (db exists, opens, matches its
   * receipt)? Defaults to "receipt AND db file exist" — never the
   * receipt alone (TLA SyncInstall F9).
   */
  readonly catalogInstalled?: (id: string) => boolean;
  /**
   * Module pin check (operator F12): the configured pin and the sha the
   * installed tree was recorded at (sync_state). A mismatch on a
   * populated data dir runs module sync. Omitted = presence-only check.
   */
  readonly modulePin?: {
    readonly configured: string;
    readonly installed: () => Promise<string | undefined>;
  };
  /**
   * §6.1 update check (commits API) before the per-id blob syncs —
   * the real pipeline's ONE-call check; the bootstrap asserts it ran.
   */
  readonly checkCatalogUpdates: () => Promise<{ changed: boolean; headSha: string }>;
  /** Log sink (the entry point prefixes `fmd: `). */
  readonly log: (message: string) => void;
  /** Cancelled flag check between stages (SIGTERM drain). */
  readonly isCancelled?: () => boolean;
  /**
   * D20 disable switch (`FMD_BOOTSTRAP_DISABLE=1`, wired from
   * RuntimeConfig): `run()` short-circuits to `done` — module sync,
   * registry sweep and catalog syncs never fire (zero upstream
   * traffic, zero enqueued work) and readiness reports ready. The
   * operator provisions the data dir (or syncs via the API) afterwards.
   */
  readonly disabled?: boolean;
  /**
   * Demo/e2e affordance: minimum wall time per stage (ms, default 0).
   * Real module/catalog syncs take minutes; local fixture syncs finish
   * in milliseconds, which would leave the D20 progress banner and the
   * compose bootstrap logs unobservable. scripts/e2e.sh sets this so
   * the progress surfaces are exercised; production leaves it 0.
   */
  readonly stageDelayMs?: number;
  /**
   * First-run-only user-setting seeds (catalog-defaults.ts
   * FIRST_RUN_MODULE_OPTIONS): called once per run() while the data dir
   * is on its first run, before any sync — never on an existing or
   * adopted data dir. Must keep any value the user already stored.
   */
  readonly seedFirstRunSettings?: () => void;
}

type Stage = 'idle' | 'modules' | 'registry' | 'catalogs' | 'done' | 'failed' | 'cancelled';

/**
 * Supervised-retry policy for {@link BootstrapRunner.runUntilDone}
 * (operator review F13 / F-bootstrap). Pre-fix the entry point gave up
 * after 3 attempts 1.5 s apart and left /readyz 503 FOREVER while
 * /healthz (the Docker HEALTHCHECK target) stayed green — so
 * `restart: unless-stopped` never restarted the container and a
 * transient first-boot network blip meant a permanently unready
 * deployment. Now: retry indefinitely (until done or SIGTERM) with
 * capped exponential backoff, and /readyz carries the last failure
 * plus the next-retry countdown.
 */
export interface BootstrapRetryPolicy {
  /** First retry delay (ms). Default 1500 — the pre-fix fixed pause,
   * which still covers the compose start-order race (mock upstream
   * coming up concurrently). */
  readonly initialDelayMs?: number;
  /** Backoff cap (ms). Default 60000: at most one upstream attempt per
   * minute once the outage is long, never a tight loop. */
  readonly maxDelayMs?: number;
  /** Sleep injection (tests record the delays); cancel() always wakes. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Clock injection for the /readyz countdown. */
  readonly now?: () => number;
}

export const DEFAULT_BOOTSTRAP_RETRY_INITIAL_MS = 1_500;
export const DEFAULT_BOOTSTRAP_RETRY_MAX_MS = 60_000;

/** Delay before retry number `failures` (1-based): initial·2^(n-1), capped. */
export function bootstrapBackoffMs(
  failures: number,
  initialDelayMs: number = DEFAULT_BOOTSTRAP_RETRY_INITIAL_MS,
  maxDelayMs: number = DEFAULT_BOOTSTRAP_RETRY_MAX_MS,
): number {
  const exponent = Math.min(Math.max(0, failures - 1), 30);
  return Math.min(maxDelayMs, initialDelayMs * 2 ** exponent);
}

function unrefSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve): void => {
    // unref'd: a pending retry never holds the process open (drain
    // calls process.exit anyway; tests and embedders get a clean loop).
    setTimeout(resolve, ms).unref();
  });
}

export class BootstrapRunner {
  private stage: Stage = 'idle';
  private failure: string | undefined;
  /** Failed attempts so far (runUntilDone). */
  private failedAttempts = 0;
  /** Epoch ms of the next scheduled retry while backing off. */
  private retryAt: number | undefined;
  private retryNow: () => number = Date.now;
  /** Wakes a pending backoff sleep (cancel()). */
  private wake: (() => void) | undefined;
  private cancelRequested = false;
  /**
   * Is this the data dir's first-run bootstrap (starter catalogs are
   * installed)? Read-only guess at construction (so /readyz words the
   * very first probe right), settled — and persisted — by run().
   */
  private firstRun: boolean;

  constructor(private readonly deps: BootstrapDeps) {
    const marker = this.readStateFile();
    this.firstRun = marker !== undefined ? marker.state === 'pending' : this.dataDirEmpty();
  }

  /** True while this boot is the data dir's first-run bootstrap. */
  get isFirstRun(): boolean {
    return this.firstRun;
  }

  /** The /readyz probe input while bootstrap runs. */
  readiness(): ReadinessStatus {
    // A restart / upgrade is not a "first run": its reasons say
    // `startup` so neither the operator nor the SPA banner reads it as one.
    const label = this.firstRun ? 'bootstrap' : 'startup';
    switch (this.stage) {
      case 'idle':
      case 'modules':
      case 'registry':
      case 'catalogs': {
        const base = `${label}: ${this.stage === 'idle' ? 'starting' : this.stage}…`;
        // A retry in flight keeps the previous failure visible — the
        // operator sees WHY it is on attempt N, not just a stage name.
        return this.failedAttempts > 0
          ? {
              ready: false,
              reason: `${base} (attempt ${String(this.failedAttempts + 1)}; last failure: ${this.failure ?? 'unknown error'})`,
            }
          : { ready: false, reason: base };
      }
      case 'failed': {
        if (this.retryAt !== undefined) {
          const seconds = Math.max(0, Math.ceil((this.retryAt - this.retryNow()) / 1000));
          return {
            ready: false,
            reason:
              `${label} failed (attempt ${String(this.failedAttempts)}): ${this.failure ?? 'unknown error'}` +
              ` — retrying in ${String(seconds)}s (capped backoff; retries until it succeeds)`,
          };
        }
        return { ready: false, reason: `${label} failed: ${this.failure ?? 'unknown error'}` };
      }
      case 'cancelled':
        return { ready: false, reason: `${label} cancelled (shutdown)` };
      case 'done':
        return { ready: true };
    }
  }

  get isDone(): boolean {
    return this.stage === 'done';
  }

  /** Run all stages. Never throws — failures flip readiness to failed. */
  async run(): Promise<void> {
    if (this.deps.disabled === true) {
      // D20 disable switch (FMD_BOOTSTRAP_DISABLE=1): the ENTIRE
      // first-run sync is skipped — no module sync, no registry sweep,
      // no catalog sync (zero upstream traffic, zero enqueued work).
      this.stage = 'done';
      this.deps.log(
        'bootstrap: disabled (FMD_BOOTSTRAP_DISABLE=1) — first-run sync skipped; operator owns provisioning',
      );
      return;
    }
    try {
      this.firstRun = this.settleFirstRun();
      if (this.firstRun) {
        this.deps.seedFirstRunSettings?.();
      }
      this.enter('modules');
      await this.pace();
      // F3: a crash between the swap's two renames leaves no lua/ and the
      // previous tree in a backup — put it back before deciding anything.
      const recovery = recoverModuleTree(this.deps.dataDir, { sweepLeftovers: false });
      if (recovery.restored !== undefined) {
        this.deps.log(`bootstrap: lua tree missing — restored the interrupted swap's backup (${recovery.restored})`);
      }
      const decision = await this.moduleSyncDecision();
      if (decision.kind === 'skip') {
        this.deps.log('bootstrap: lua tree already installed — module sync skipped');
      } else if (decision.kind === 'pin-changed') {
        this.deps.log(
          `bootstrap: module pin changed (installed ${decision.installed?.slice(0, 10) ?? 'unknown'} → ` +
            `configured ${decision.configured.slice(0, 10)}) — running module sync`,
        );
        try {
          this.logModuleSync(await this.deps.syncModules());
        } catch (error: unknown) {
          // The sync never mutates lua/ on refusal (staged validation,
          // over-threshold, fetch failure): keep serving the installed
          // tree LOUDLY rather than take a working instance down. The
          // next boot (or POST /api/sync/modules) retries the pin.
          if (!this.luaTreePresent()) {
            throw error;
          }
          this.deps.log(
            `bootstrap: WARNING — module sync to the configured pin failed; keeping the installed tree ` +
              `(${decision.installed?.slice(0, 10) ?? 'unknown'}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        this.deps.log('bootstrap: empty data dir — running module sync (D20)');
        this.logModuleSync(await this.deps.syncModules());
      }
      this.checkCancelled();

      this.enter('registry');
      await this.pace();
      const boot = await this.deps.bootRegistry();
      this.deps.log(
        `bootstrap: registry ready (${boot.source} sweep, ${String(boot.modules)} modules)`,
      );
      this.checkCancelled();

      this.enter('catalogs');
      await this.pace();
      // Only ids without a verified install are synced — and the §6.1
      // update check fires once, before the first blob sync (a fully
      // populated data dir makes zero upstream traffic). After the first
      // run a configured id is never INSTALLED, only REPAIRED (receipt
      // or db on disk that does not verify): see BOOTSTRAP_STATE_FILE.
      const toSync: string[] = [];
      const notInstalled: string[] = [];
      for (const id of this.deps.catalogIds) {
        if (this.catalogInstalled(id)) {
          this.deps.log(`bootstrap: catalog ${id} already installed — sync skipped`);
          continue;
        }
        if (!this.firstRun && !this.catalogOnDisk(id)) {
          notInstalled.push(id);
          continue;
        }
        toSync.push(id);
      }
      if (notInstalled.length > 0) {
        this.deps.log(
          `bootstrap: ${String(notInstalled.length)} optional starter catalog(s) not installed on this data dir ` +
            `(${notInstalled.join(', ')}) — not an error: starter catalogs install on the first run only, ` +
            'this data dir keeps the catalogs it has; add these from Settings → Sites if you want them',
        );
      }
      if (toSync.length > 0) {
        const check = await this.deps.checkCatalogUpdates();
        this.deps.log(
          `bootstrap: catalog update check — head ${check.headSha.slice(0, 10)} (${check.changed ? 'changed' : 'unchanged'})`,
        );
      }
      for (const id of toSync) {
        this.deps.log(`bootstrap: syncing catalog ${id}`);
        const result = await this.deps.syncCatalog(id);
        // F7: a SIGTERM that landed during this sync must not be
        // overwritten by the next stage / `done`.
        this.checkCancelled();
        if (result.state === 'failed') {
          throw new Error(`catalog ${id} failed to install: ${result.error ?? 'unknown error'}`);
        }
        this.deps.log(`bootstrap: catalog ${id} ${result.state}`);
      }
      this.checkCancelled();
      if (this.firstRun) {
        this.writeStateFile({ state: 'complete', updatedAt: new Date().toISOString() });
      }
      this.stage = 'done';
      this.deps.log(`bootstrap: done (${String(this.deps.catalogIds.length)} catalog(s) configured)`);
    } catch (error: unknown) {
      if (this.stage === 'cancelled') {
        return;
      }
      this.failure = error instanceof Error ? error.message : String(error);
      this.stage = 'failed';
      this.deps.log(`bootstrap: FAILED — ${this.failure}`);
    }
  }

  /**
   * Supervised run (the production entry point's loop): `run()` until
   * done, retrying after every failure with capped exponential backoff
   * — indefinitely, until it succeeds or {@link cancel} (SIGTERM).
   * Each retry re-enters at the first stage; completed stages skip on
   * their installed artifacts, so a retry resumes rather than re-syncs.
   * Resolves true when done, false when cancelled. Never throws.
   */
  async runUntilDone(policy: BootstrapRetryPolicy = {}): Promise<boolean> {
    const initialDelayMs = Math.max(1, policy.initialDelayMs ?? DEFAULT_BOOTSTRAP_RETRY_INITIAL_MS);
    const maxDelayMs = Math.max(initialDelayMs, policy.maxDelayMs ?? DEFAULT_BOOTSTRAP_RETRY_MAX_MS);
    const sleep = policy.sleep ?? unrefSleep;
    this.retryNow = policy.now ?? Date.now;
    for (;;) {
      if (this.cancelRequested) {
        return false;
      }
      await this.run();
      if (this.stage === 'done') {
        return true;
      }
      if (this.stage !== 'failed' || this.cancelRequested) {
        return false;
      }
      this.failedAttempts += 1;
      const delayMs = bootstrapBackoffMs(this.failedAttempts, initialDelayMs, maxDelayMs);
      this.retryAt = this.retryNow() + delayMs;
      this.deps.log(
        `bootstrap: attempt ${String(this.failedAttempts)} failed — retrying in ${String(delayMs)}ms ` +
          `(capped exponential backoff, max ${String(maxDelayMs)}ms; /readyz carries the reason)`,
      );
      await Promise.race([
        sleep(delayMs),
        new Promise<void>((resolve): void => {
          this.wake = resolve;
        }),
      ]);
      this.wake = undefined;
      this.retryAt = undefined;
      if (this.cancelRequested) {
        return false;
      }
      this.deps.log(`bootstrap: retrying (attempt ${String(this.failedAttempts + 1)})`);
    }
  }

  /** SIGTERM during bootstrap: mark cancelled; stages stop between steps
   * and a pending backoff retry is woken and abandoned. */
  cancel(): void {
    this.cancelRequested = true;
    const backingOff = this.stage === 'failed' && this.wake !== undefined;
    if ((this.stage !== 'done' && this.stage !== 'failed') || backingOff) {
      this.stage = 'cancelled';
      this.retryAt = undefined;
      this.deps.log('bootstrap: cancelled by shutdown');
    }
    this.wake?.();
  }

  private enter(stage: Stage): void {
    if (this.stage === 'cancelled') {
      this.deps.log('bootstrap: cancelled by shutdown');
      throw new Error('shutdown requested');
    }
    this.stage = stage;
    this.deps.log(`bootstrap: ${stage}…`);
  }

  /** The stage-delay affordance (cancellation-aware sleep). */
  private async pace(): Promise<void> {
    const delayMs = this.deps.stageDelayMs ?? 0;
    if (delayMs <= 0) {
      return;
    }
    await new Promise<void>((resolve): void => {
      setTimeout(resolve, delayMs);
    });
    this.checkCancelled();
  }

  private checkCancelled(): void {
    if (this.stage === 'cancelled') {
      throw new Error('shutdown requested');
    }
    if (this.deps.isCancelled?.() === true) {
      this.stage = 'cancelled';
      this.deps.log('bootstrap: cancelled by shutdown');
      throw new Error('shutdown requested');
    }
  }

  private logModuleSync(result: Awaited<ReturnType<BootstrapDeps['syncModules']>>): void {
    this.deps.log(
      `bootstrap: module sync installed sha ${result.sha.slice(0, 10)} (${String(result.report.modules)} modules)`,
    );
    // Tolerated upstream-broken files are WARNED, never silent: the
    // tree installed, but these files registered nothing (excluded
    // from the registry) — the sync-state report carries the same
    // list for the Settings surface.
    const failures = result.report.failures ?? [];
    if (failures.length > 0) {
      this.deps.log(
        `bootstrap: WARNING — module sync tolerated ${String(failures.length)} upstream-broken file(s):`,
      );
      for (const failure of failures) {
        this.deps.log(`bootstrap:   - ${failure.file}: ${failure.firstError}`);
      }
    }
  }

  private luaTreePresent(): boolean {
    return existsSync(join(this.deps.dataDir, 'lua', 'modules'));
  }

  private async moduleSyncDecision(): Promise<
    | { kind: 'skip' }
    | { kind: 'empty' }
    | { kind: 'pin-changed'; configured: string; installed: string | undefined }
  > {
    if (!this.luaTreePresent() || !existsSync(join(this.deps.dataDir, 'sync-state.json'))) {
      return { kind: 'empty' };
    }
    const pin = this.deps.modulePin;
    if (pin === undefined) {
      return { kind: 'skip' };
    }
    let installed: string | undefined;
    try {
      installed = await pin.installed();
    } catch {
      installed = undefined; // unreadable sync_state = unknown pin → re-sync
    }
    if (installed?.toLowerCase() === pin.configured.toLowerCase()) {
      return { kind: 'skip' };
    }
    return { kind: 'pin-changed', configured: pin.configured, installed };
  }

  private catalogInstalled(id: string): boolean {
    if (this.deps.catalogInstalled !== undefined) {
      return this.deps.catalogInstalled(id);
    }
    const catalogs = join(this.deps.dataDir, 'catalogs');
    return existsSync(join(catalogs, `${id}.meta.json`)) && existsSync(join(catalogs, `${id}.db`));
  }

  /** A receipt or a db for `id` is on disk (installed once, maybe broken). */
  private catalogOnDisk(id: string): boolean {
    const catalogs = join(this.deps.dataDir, 'catalogs');
    return existsSync(join(catalogs, `${id}.meta.json`)) || existsSync(join(catalogs, `${id}.db`));
  }

  /**
   * Never bootstrapped: no lua tree, no module sync state, no catalog
   * receipt or db. app.db does not count — the runtime opens it before
   * the bootstrap runs, on every boot.
   */
  private dataDirEmpty(): boolean {
    const dir = this.deps.dataDir;
    if (existsSync(join(dir, 'lua', 'modules')) || existsSync(join(dir, 'sync-state.json'))) {
      return false;
    }
    let names: string[];
    try {
      names = readdirSync(join(dir, 'catalogs'));
    } catch {
      return true;
    }
    return !names.some((name) => name.endsWith('.meta.json') || name.endsWith('.db'));
  }

  /** Decide (once per data dir) and persist whether this is the first run. */
  private settleFirstRun(): boolean {
    const marker = this.readStateFile();
    if (marker !== undefined) {
      return marker.state === 'pending';
    }
    const now = new Date().toISOString();
    if (this.dataDirEmpty()) {
      // Written BEFORE any sync: an interrupted first bootstrap stays a
      // first run on the next attempt (and the next boot).
      this.writeStateFile({ state: 'pending', updatedAt: now });
      return true;
    }
    this.writeStateFile({ state: 'complete', updatedAt: now, adopted: true });
    this.deps.log(
      'bootstrap: existing data dir (bootstrapped before this version) — recorded as bootstrapped; ' +
        'starter catalogs are not auto-installed on it',
    );
    return false;
  }

  private readStateFile(): BootstrapStateFile | undefined {
    let raw: string;
    try {
      raw = readFileSync(join(this.deps.dataDir, BOOTSTRAP_STATE_FILE), 'utf8');
    } catch {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null) {
        const state = (parsed as { state?: unknown }).state;
        if (state === 'pending' || state === 'complete') {
          return parsed as BootstrapStateFile;
        }
      }
    } catch {
      // unreadable → decided again from the data dir's contents
    }
    return undefined;
  }

  private writeStateFile(state: BootstrapStateFile): void {
    const file = join(this.deps.dataDir, BOOTSTRAP_STATE_FILE);
    const tmp = `${file}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(state)}\n`);
      renameSync(tmp, file);
    } catch (error: unknown) {
      this.deps.log(
        `bootstrap: WARNING — could not record the bootstrap state in ${BOOTSTRAP_STATE_FILE}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
}
